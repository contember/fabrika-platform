// The `defineContract(…)` value as the evaluated module holds it: the vocabulary, and the surface each `c.*` builder
// builds. Every builder copies the fields `@fabrika/app`'s kit copies and records its other option keys in
// `unknownOptions`, so `buildArtifact` refuses them with the runtime's own words.

import {
	type AccessDeclaration,
	type ActionDef,
	actionsOf,
	type AnyContract,
	type AnyMount,
	attachmentOutput,
	type Builder,
	type CallerDeclaration,
	type CapabilityDeclaration,
	type CronJob,
	type CspDeclaration,
	type DeclaredDeclaration,
	declaredOf,
	type DimensionDef,
	type Export,
	type ExportAccessDeclaration,
	type FileKind,
	type ImportDeclaration,
	type InputSchema,
	isPath,
	isSurfaceSection,
	type KitImportDeclaration,
	kitImportsSection,
	kitUnknownOptions,
	type LinkAccessDeclaration,
	parseCallerDeclaration,
	type ProcedureDeclaration,
	type ProcedureType,
	type QueryTree,
	redirect,
	type RelayMount,
	type RelayStep,
	type RelaySteps,
	type RoleDef,
	type RoomDeclaration,
	type Schema,
	type ServiceOptions,
	type SpaAccessDeclaration,
	type Surface,
	type TerminalDeclaration,
	type TokenPurpose,
	type TokenPurposes,
	unknownOptions,
	type Vocabulary,
	withCaller,
} from '@fabrika/app/contract'
import { DataObject } from '@fabrika/app/schema'
import {
	type CspFeature,
	type CspSource,
	type DimensionValue,
	isLocale,
	isMessageKind,
	type Locale,
	LOCALES,
	type MailTemplate,
	mailTemplateProblems,
	type MailTemplates,
	MESSAGE_KINDS,
	type MessageKind,
	RELAY_METHODS,
	type RelayMethod,
	type RpcCaller,
} from '@fabrika/auth-core'
import { z } from 'zod/v4'
import type { Located } from '../graph'
import { CONTRACT_LIMITS } from '../limits'
import type { ReaderProblems } from './problems'
import { type AppValue, describeKind, type Kit, kitName, type LiteralValue, schemaLimits } from './value'

/** A refused value; thrown inside this module and recorded where the reader can go on with the next entry. */
class Refused {
	readonly at: Located
	readonly message: string
	readonly allowed: string

	constructor(at: Located, message: string, allowed: string) {
		this.at = at
		this.message = message
		this.allowed = allowed
	}
}

const MAIL_ALLOWED =
	"a one-line subject, a text with {{actionUrl}} and an optional HTML body of the e-mail subset, naming only the message's placeholders"

const MOUNT_BUILDERS = ['rpc', 'link', 'spa', 'health', 'webhook'] as const
const MOUNT_ALLOWED = `one of c.${MOUNT_BUILDERS.join(', c.')}(…)`
const KIT_MOUNT_ALLOWED = 'one of c.rpc, c.spa, c.health(…), or a const of app.link(…), app.webhook(…) or app.relay(…)'
const STEP_ALLOWED = 'app.step({ input, output }).handle(…), in place or as a const'
const RELAY_METHODS_ALLOWED = `methods: ['GET', 'POST'], of ${RELAY_METHODS.join(', ')}`
const CONTRACT_ALLOWED = 'export const contract = app.contract((c) => ({ … })), or defineContract(vocabulary, (c) => ({ … }))'

/** Which builders a surface is written with: `defineContract`'s `c`, or the staged kit's (`app.*` and its `c`). */
type Form = 'surface' | 'kit'
const ACCESS_ALLOWED =
	"{ member: true }, { action, over }, { action, in, from }, { action, on, from }, { action, creates }, { action, app: true }, { anyOf: ['<action>', …], app: true }, { capabilities: { <name>: … } } or { public: true }"
const CAPABILITY_ALLOWED = '{ action, over }, { action, in, from } or { action, on, from }'

type Entries = ReadonlyMap<string, LiteralValue>

interface Tree<Leaf> {
	readonly [name: string]: Leaf | Tree<Leaf>
}

/** Reads a `defineContract(…)` value into the contract `defineContract` returns; `null` after recording why not. */
export function readContractValue(value: LiteralValue, problems: ReaderProblems): AnyContract | null {
	return new SurfaceReader(problems).contract(value)
}

class SurfaceReader {
	readonly #problems: ReaderProblems
	#complete = true
	#schemaNodes = 0

	constructor(problems: ReaderProblems) {
		this.#problems = problems
	}

	contract(value: LiteralValue): AnyContract | null {
		const read = this.#attempt(() => {
			if (value.kind === 'kit-contract') {
				return { ...this.#kitContract(value.app, value), caller: this.#attempt(() => kitCaller(value.app.options)) ?? undefined }
			}
			if (value.kind !== 'contract') {
				throw new Refused(value.at, `the contract is a ${describeKind(value)}`, CONTRACT_ALLOWED)
			}
			const [vocabularyValue, callback] = args(value, 'defineContract', 2, 2)
			if (callback?.kind !== 'callback' || vocabularyValue === undefined) {
				throw new Refused(value.at, 'defineContract takes the vocabulary and a builder callback', 'defineContract(vocabulary, (c) => ({ … }))')
			}
			return { vocabulary: this.#vocabulary(vocabularyValue, 'surface'), surface: this.#surface(callback.result, 'surface'), caller: undefined }
		})
		if (read === null || !this.#complete) {
			return null
		}
		const contract = { vocabulary: read.vocabulary, dimensions: read.vocabulary.dimensions, surface: read.surface }
		return read.caller === undefined ? contract : withCaller(contract, read.caller)
	}

	/** `app.contract((c) => ({ … }))`: the kit's vocabulary, the surface, and the imports section the kit derives. */
	#kitContract(
		app: AppValue,
		value: Extract<LiteralValue, { kind: 'kit-contract' }>,
	): { vocabulary: Vocabulary<string, string, string>; surface: Surface } {
		const [callback] = args(value, 'app.contract', 1, 1)
		if (callback?.kind !== 'callback') {
			throw new Refused(value.at, 'app.contract takes a builder callback', 'app.contract((c) => ({ … }))')
		}
		const vocabulary = this.#vocabulary(app.vocabulary, 'kit')
		const imports = this.#attempt(() => kitImports(app.options)) ?? undefined
		const tokens = this.#attempt(() => kitTokens(app.options)) ?? undefined
		const surface = this.#surface(callback.result, 'kit')
		const withImports = imports === undefined ? surface : { ...surface, imports: kitImportsSection(imports, surface) }
		return { vocabulary, surface: tokens === undefined ? withImports : { ...withImports, tokens } }
	}

	/** Runs one entry's read; a refusal is recorded and the reader goes on, so one read reports every entry. */
	#attempt<T>(read: () => T): T | null {
		try {
			return read()
		} catch (error) {
			if (!(error instanceof Refused)) {
				throw error
			}
			this.#problems.add(error.at, error.message, error.allowed)
			this.#complete = false
			return null
		}
	}

	/**
	 * A schema where the contract places it. `compileContract` describes each placement apart, so the expanded nodes of
	 * every placement count towards one budget for the whole contract.
	 */
	#schema(value: LiteralValue | undefined, owner: Owner, field: string): Schema {
		const read = schema(value, owner, field)
		this.#schemaNodes += value?.kind === 'schema' ? value.nodes : 0
		if (this.#schemaNodes > CONTRACT_LIMITS.schemaNodes) {
			throw new Refused(owner.at, `the contract's schemas expand to over ${CONTRACT_LIMITS.schemaNodes} nodes`, schemaLimits())
		}
		return read
	}

	/** A procedure's output: a schema, or `attachment({ … })`, built as `@fabrika/app`'s `attachment` builds it. */
	#output(value: LiteralValue | undefined, owner: BuilderValue): Schema {
		if (value?.kind === 'redirect') {
			const [definition] = args(value, 'redirect', 0, 1)
			const options = definition === undefined ? new Map<string, LiteralValue>() : builderOptions(definition, value, 'redirect')
			const origins = options.get('origins')
			return redirect(origins === undefined ? {} : { origins: texts(origins, value, 'origins') })
		}
		if (value?.kind !== 'attachment') {
			return this.#schema(value, owner, 'output')
		}
		const [definition] = args(value, 'attachment', 1, 1)
		const options = builderOptions(definition, value, 'attachment')
		const row = this.#schema(options.get('row'), value, 'row')
		if (!(row instanceof z.ZodObject || row instanceof DataObject)) {
			throw new Refused(options.get('row')?.at ?? value.at, 'the row is not an object schema', 'row: z.strictObject({ … })')
		}
		const maxRows = optionalNumber(options.get('maxRows'), 'maxRows')
		return attachmentOutput(row, {
			format: text(options.get('format'), value, 'format'),
			filename: text(options.get('filename'), value, 'filename'),
			maxBytes: numeric(options.get('maxBytes'), value, 'maxBytes'),
			...(maxRows === undefined ? {} : { maxRows }),
			unknownOptions: optionKeys(options, 'attachment'),
		})
	}

	#each<T>(entries: Entries, read: (name: string, value: LiteralValue) => T): Record<string, T> {
		const result: Record<string, T> = {}
		for (const [name, value] of entries) {
			const entry = this.#attempt(() => read(name, value))
			if (entry !== null) {
				result[name] = entry
			}
		}
		return result
	}

	// ── Vocabulary ──────────────────────────────────────────────────────────────────────────────

	/** `defineContract`'s vocabulary, or the staged kit's (`form: 'kit'`), which declares no `database`, as its builder copies none. */
	#vocabulary(value: LiteralValue, form: Form): Vocabulary<string, string, string> {
		const fields = strictFields(value, 'the vocabulary', ['app', 'dimensions', 'actions', 'roles'], [
			'locale',
			'displayName',
			'mail',
			'members',
			'directory',
			'terminal',
			'notifications',
			'realtime',
			'relations',
			...(form === 'surface' ? ['database'] : []),
		])
		const relations = fields.get('relations')
		const locale = fields.get('locale')
		const displayName = fields.get('displayName')
		const mail = fields.get('mail')
		const members = fields.get('members')
		const memberFields = members === undefined ? undefined : strictFields(members, 'the vocabulary members', ['manage', 'list'], ['signOut'])
		const signOut = memberFields?.get('signOut')
		const directory = fields.get('directory')
		const terminal = fields.get('terminal')
		const notifications = fields.get('notifications')
		const realtime = fields.get('realtime')
		const database = fields.get('database')
		return {
			app: text(fields.get('app'), value, 'app'),
			...(locale === undefined ? {} : { locale: localeOf(locale, value) }),
			...(displayName === undefined ? {} : { displayName: text(displayName, value, 'displayName') }),
			...(mail === undefined ? {} : { mail: this.#mail(mail) }),
			...(memberFields === undefined
				? {}
				: {
					members: {
						manage: text(memberFields.get('manage'), value, 'manage'),
						list: text(memberFields.get('list'), value, 'list'),
						...(signOut === undefined ? {} : { signOut: text(signOut, value, 'signOut') }),
					},
				}),
			...(directory === undefined ? {} : { directory: directoryOf(directory, value) }),
			...(terminal === undefined ? {} : { terminal: terminalOf(terminal) }),
			...(notifications === undefined ? {} : { notifications: onlyTrue(notifications, 'notifications') }),
			...(realtime === undefined ? {} : { realtime: onlyTrue(realtime, 'realtime') }),
			...(database === undefined ? {} : { database: databaseOf(database) }),
			dimensions: this.#each(entries(fields.get('dimensions'), value, 'dimensions'), (name, dimension) => this.#dimension(name, dimension)),
			...actionsOf({ actions: this.#each(entries(fields.get('actions'), value, 'actions'), actionOf) }),
			roles: this.#each(entries(fields.get('roles'), value, 'roles'), (name, role) => this.#role(name, role)),
			...(relations === undefined
				? {}
				: {
					relations: this.#each(entries(relations, value, 'relations'), (name, relation) => ({
						dimension: text(strictFields(relation, `relation '${name}'`, ['dimension'], []).get('dimension'), relation, 'dimension'),
					})),
				}),
		}
	}

	/** The vocabulary's `mail`: message → language → `{ subject, text }`, each refused at the string it is wrong in. */
	#mail(value: LiteralValue): MailTemplates {
		const templates: { [K in MessageKind]?: { [L in Locale]?: MailTemplate } } = {}
		for (const [kind, byLocale] of strictFields(value, 'mail', [], MESSAGE_KINDS)) {
			if (!isMessageKind(kind)) continue
			const declared: { [L in Locale]?: MailTemplate } = {}
			for (const [locale, entry] of strictFields(byLocale, `mail.${kind}`, [], LOCALES)) {
				if (!isLocale(locale)) continue
				const fields = strictFields(entry, `mail.${kind}.${locale}`, ['subject', 'text'], ['html'])
				const html = fields.get('html')
				const template = {
					subject: text(fields.get('subject'), entry, 'subject'),
					text: text(fields.get('text'), entry, 'text'),
					...(html === undefined ? {} : { html: text(html, entry, 'html') }),
				}
				for (const problem of mailTemplateProblems(kind, template)) {
					const at = problem.startsWith('the subject') ? fields.get('subject') : problem.startsWith('the HTML') ? html : fields.get('text')
					this.#problems.add(at?.at ?? entry.at, `mail.${kind}.${locale}: ${problem}`, MAIL_ALLOWED)
					this.#complete = false
				}
				declared[locale] = template
			}
			templates[kind] = declared
		}
		return templates
	}

	#dimension(name: string, value: LiteralValue): DimensionDef<string, string, string> {
		const fields = strictFields(value, `dimension '${name}'`, [], ['in', 'creator', 'members', 'directory', 'values', 'valuesFrom'])
		const members = fields.get('members')
		const memberFields = members === undefined ? undefined : strictFields(members, `dimension '${name}' members`, ['manage', 'list'], [])
		const directory = fields.get('directory')
		const values = fields.get('values')
		const valuesFrom = fields.get('valuesFrom')
		return {
			in: optionalText(fields.get('in'), 'in'),
			creator: optionalText(fields.get('creator'), 'creator'),
			members: memberFields === undefined
				? undefined
				: { manage: text(memberFields.get('manage'), value, 'manage'), list: text(memberFields.get('list'), value, 'list') },
			...(directory === undefined ? {} : { directory: directoryOf(directory, value) }),
			...(values === undefined ? {} : { values: dimensionValuesOf(name, values) }),
			...(valuesFrom === undefined ? {} : { valuesFrom: text(valuesFrom, value, 'valuesFrom') }),
		}
	}

	#role(name: string, value: LiteralValue): RoleDef<string, string, string> {
		const fields = strictFields(value, `role '${name}'`, ['grants'], ['member', 'external', 'via'])
		const member = fields.get('member')
		const memberFields = member === undefined ? undefined : strictFields(member, `role '${name}' member`, ['scope', 'assignableBy'], [])
		const external = fields.get('external')
		const via = fields.get('via')
		return {
			grants: texts(fields.get('grants'), value, 'grants'),
			member: memberFields === undefined
				? undefined
				: { scope: text(memberFields.get('scope'), value, 'scope'), assignableBy: texts(memberFields.get('assignableBy'), value, 'assignableBy') },
			...(external === undefined ? {} : { external: externalOf(external) }),
			...(via === undefined ? {} : { via: this.#each(entries(via, value, 'via'), (_, actions) => texts(actions, value, 'via')) }),
		}
	}

	// ── Surface ─────────────────────────────────────────────────────────────────────────────────

	#surface(value: LiteralValue, form: Form): Surface {
		if (value.kind !== 'object') {
			throw new Refused(
				value.at,
				`the builder callback returns a ${describeKind(value)}`,
				'(c) => ({ <mount>: c.rpc(…), …, files: { … }, jobs: { … } })',
			)
		}
		const mounts: Record<string, AnyMount> = {}
		for (const [name, entry] of value.entries) {
			if (isSection(name, entry)) {
				continue
			}
			const mount = this.#attempt(() => (form === 'kit' ? this.#kitMount(entry) : this.#mount(entry)))
			if (mount !== null) {
				mounts[name] = mount
			}
		}
		const section = (name: string): Entries | undefined => {
			const entry = value.entries.get(name)
			return entry === undefined || !isSection(name, entry) ? undefined : (this.#attempt(() => entries(entry, entry, name)) ?? undefined)
		}
		const files = section('files')
		const jobs = section('jobs')
		const exports = section('exports')
		const importsEntry = value.entries.get('imports')
		if (form === 'kit' && importsEntry !== undefined) {
			this.#attempt(() => {
				throw new Refused(importsEntry.at, 'the imports section of the kit contract', 'defineApp(vocabulary, tables, { imports }); remove the section')
			})
		}
		const imports = form === 'kit' ? undefined : section('imports')
		const csp = value.entries.get('csp')
		const services = section('services')
		const rooms = section('rooms')
		const online = value.entries.get('online')
		const seers = online === undefined || !isSection('online', online) ? undefined : this.#attempt(() => strictFields(online, 'online', ['action'], []))
		return {
			...mounts,
			files: files === undefined ? undefined : this.#each(files, (_, entry) => this.#files(entry, form)),
			jobs: jobs === undefined ? undefined : this.#each(jobs, (_, entry) => (form === 'kit' ? this.#kitCron(entry) : this.#cron(entry))),
			exports: exports === undefined ? undefined : this.#each(exports, (_, entry) => (form === 'kit' ? this.#kitExport(entry) : this.#export(entry))),
			imports: imports === undefined ? undefined : this.#each(imports, (name, entry) => importDeclaration(name, entry)),
			csp: csp === undefined ? undefined : (this.#attempt(() => cspDeclaration(csp)) ?? undefined),
			services: services === undefined ? undefined : this.#each(services, (name, entry) => serviceOptions(name, entry)),
			...(rooms === undefined ? {} : { rooms: this.#each(rooms, (name, entry) => this.#room(name, entry)) }),
			...(seers == null ? {} : { online: { action: text(seers.get('action'), value, 'action') } }),
		}
	}

	/** A room as written (ADR-0112); `buildArtifact` checks its values. */
	#room(name: string, value: LiteralValue): RoomDeclaration<Schema> {
		const fields = strictFields(value, `room '${name}'`, ['on', 'action', 'state'], ['expires', 'showToExternal'])
		const expires = fields.get('expires')
		const shown = fields.get('showToExternal')
		const showToExternal = shown === undefined ? undefined : text(shown, value, 'showToExternal')
		if (showToExternal !== undefined && showToExternal !== 'never' && showToExternal !== 'active') {
			throw new Refused(shown?.at ?? value.at, `showToExternal is '${showToExternal}'`, "showToExternal: 'never' | 'active'")
		}
		return {
			on: text(fields.get('on'), value, 'on'),
			action: text(fields.get('action'), value, 'action'),
			state: this.#schema(fields.get('state'), value, 'state'),
			...(expires === undefined
				? {}
				: { expires: Object.fromEntries([...entries(expires, value, 'expires')].map(([field, seconds]) => [field, numeric(seconds, seconds, field)])) }),
			...(showToExternal === undefined ? {} : { showToExternal }),
		}
	}

	#mount(value: LiteralValue): AnyMount {
		const builder = surfaceBuilder(value, MOUNT_BUILDERS, MOUNT_ALLOWED)
		const at = builder.value
		switch (builder.name) {
			case 'rpc': {
				const [prefix, optionsValue, procedures] = args(at, 'c.rpc', 3, 3)
				const options = builderOptions(optionsValue, at, 'c.rpc')
				return {
					kind: 'rpc',
					prefix: text(prefix, at, 'the prefix'),
					callers: rpcCallers(options.get('callers'), at),
					procedures: this.#tree(procedures, at, 'surface', (leaf) => this.#procedure(leaf, 'surface', accessDeclaration)),
					unknownOptions: optionKeys(options, 'rpc'),
				}
			}
			case 'link': {
				const [prefix, optionsValue] = args(at, 'c.link', 2, 2)
				const options = builderOptions(optionsValue, at, 'c.link')
				const callback = options.get('procedures')
				if (callback?.kind !== 'callback') {
					throw new Refused(callback?.at ?? at.at, 'c.link needs procedures as a builder callback', 'procedures: (l) => ({ <name>: l.query({ … }) })')
				}
				return {
					kind: 'link',
					prefix: text(prefix, at, 'the prefix'),
					spa: text(options.get('spa'), at, 'spa'),
					dimension: text(options.get('dimension'), at, 'dimension'),
					grants: texts(options.get('grants'), at, 'grants'),
					issuedBy: text(options.get('issuedBy'), at, 'issuedBy'),
					maxDays: numeric(options.get('maxDays'), at, 'maxDays'),
					procedures: this.#tree(callback.result, at, 'link', (leaf) => this.#procedure(leaf, 'link', linkAccessDeclaration)),
					unknownOptions: optionKeys(options, 'link'),
				}
			}
			case 'spa': {
				const [prefix, optionsValue] = args(at, 'c.spa', 2, 2)
				const options = builderOptions(optionsValue, at, 'c.spa')
				return {
					kind: 'spa',
					prefix: text(prefix, at, 'the prefix'),
					dir: text(options.get('dir'), at, 'dir'),
					access: spaAccessDeclaration(options.get('access'), at),
					browserConfig: options.has('browserConfig') ? texts(options.get('browserConfig'), at, 'browserConfig') : undefined,
					unknownOptions: optionKeys(options, 'spa'),
				}
			}
			case 'health': {
				const [path] = args(at, 'c.health', 1, 1)
				return { kind: 'health', path: text(path, at, 'the path') }
			}
			case 'webhook': {
				const [path, optionsValue] = args(at, 'c.webhook', 2, 2)
				const options = builderOptions(optionsValue, at, 'c.webhook')
				const scheme = options.get('scheme')
				if (scheme === undefined) {
					throw new Refused(at.at, 'c.webhook needs a scheme', "scheme: 'github-sha256', a preset, or { hmac: { … } }")
				}
				return {
					kind: 'webhook',
					path: text(path, at, 'the path'),
					scheme: plain(scheme),
					boundTo: text(options.get('boundTo'), at, 'boundTo'),
					actions: texts(options.get('actions'), at, 'actions'),
					input: this.#schema(options.get('input'), at, 'input'),
					...limitsOption(options),
					unknownOptions: optionKeys(options, 'webhook'),
				}
			}
		}
	}

	/** A mount of the kit contract: `c.rpc(prefix, groups)`, a shell mount, or an `app.link`, `app.webhook` or `app.relay` const. */
	#kitMount(value: LiteralValue): AnyMount {
		const builder = value.kind === 'builder' ? { name: value.name, kit: value.kit, args: value.args, at: value.at } : undefined
		if (builder?.kit === 'shell' && builder.name === 'rpc') {
			const [prefix, groupsValue, optionsValue] = args(builder, 'c.rpc', 2, 3)
			const options = optionsValue === undefined ? new Map<string, LiteralValue>() : builderOptions(optionsValue, builder, 'c.rpc')
			const compatibility = options.get('compatibility')
			const unknown = [...options.keys()].filter((key) => key !== 'compatibility')
			if (unknown.length > 0) {
				throw new Refused(
					optionsValue?.at ?? builder.at,
					`c.rpc('${text(prefix, builder, 'the prefix')}') takes no option '${unknown[0]}'`,
					'compatibility',
				)
			}
			const path = text(prefix, builder, 'the prefix')
			const read = this.#groups(groupsValue, builder)
			const [first] = read.groups
			if (first === undefined) {
				throw new Refused(groupsValue?.at ?? builder.at, `c.rpc('${path}') mounts no group`, `c.rpc('${path}', { <name>: <group> })`)
			}
			const credentialed = read.groups.filter((group) => group.callers.length > 0)
			const callers = credentialed[0]?.callers ?? []
			if (credentialed.some((group) => !sameCallers(group.callers, callers))) {
				throw new Refused(
					builder.at,
					'every group of one RPC mount that names callers names the same ones, in the same order',
					"callers: ['human'] in each group",
				)
			}
			return {
				kind: 'rpc',
				prefix: path,
				callers,
				procedures: read.procedures,
				...(compatibility === undefined ? {} : { compatibility: plain(compatibility) }),
				unknownOptions: [...new Set(read.groups.flatMap((group) => group.unknownOptions))],
			}
		}
		if (builder?.kit === 'shell' && (builder.name === 'spa' || builder.name === 'health')) {
			return this.#mount(asSurface(builder))
		}
		if (builder?.kit === 'app' && builder.name === 'link') {
			const [prefix, optionsValue] = args(builder, 'app.link', 2, 2)
			const options = builderOptions(optionsValue, builder, 'app.link')
			const callback = options.get('procedures')
			if (callback?.kind !== 'callback') {
				throw new Refused(
					callback?.at ?? builder.at,
					'app.link needs procedures as a builder callback',
					'procedures: (l) => ({ <name>: l.query({ … }) })',
				)
			}
			return {
				kind: 'link',
				prefix: text(prefix, builder, 'the prefix'),
				spa: text(options.get('spa'), builder, 'spa'),
				dimension: text(options.get('dimension'), builder, 'dimension'),
				grants: texts(options.get('grants'), builder, 'grants'),
				issuedBy: text(options.get('issuedBy'), builder, 'issuedBy'),
				maxDays: numeric(options.get('maxDays'), builder, 'maxDays'),
				procedures: this.#tree(callback.result, builder, 'endpoints', (leaf) => this.#procedure(leaf, 'endpoints', linkAccessDeclaration)),
				unknownOptions: optionKeys(options, 'link'),
			}
		}
		if (builder?.kit === 'app' && builder.name === 'webhook') {
			const mount = this.#mount(asSurface(builder))
			if (mount.kind !== 'webhook') {
				throw new Refused(builder.at, 'app.webhook(…) read as another mount', 'app.webhook(path, { … })')
			}
			const options = builderOptions(builder.args[1], builder, 'app.webhook')
			return { ...mount, declared: declared(options), unknownOptions: kitOptionKeys(options, 'webhook') }
		}
		if (builder?.kit === 'app' && builder.name === 'relay') {
			return this.#relay(builder)
		}
		throw new Refused(value.at, `a ${describeKind(value)} where a mount of the kit stands`, KIT_MOUNT_ALLOWED)
	}

	/** `app.relay(prefix, { methods, actions, steps, limits?, issuers? })`, whose `.handle(…)` the slice removed, as the kit copies it. */
	#relay(builder: BuilderValue): RelayMount<RelayMethod, string, RelaySteps> {
		const [prefix, optionsValue] = args(builder, 'app.relay', 2, 2)
		const options = builderOptions(optionsValue, builder, 'app.relay')
		return {
			kind: 'relay',
			prefix: text(prefix, builder, 'the prefix'),
			methods: relayMethods(options.get('methods'), builder),
			actions: texts(options.get('actions'), builder, 'actions'),
			steps: this.#each(entries(options.get('steps'), builder, 'steps'), (name, step) => this.#step(name, step)),
			...limitsOption(options),
			...issuersOption(options),
			declared: declared(options),
			unknownOptions: kitOptionKeys(options, 'relay'),
		}
	}

	/** A relay's step: `app.step({ input, output, limits? })`; every other key is unknown, a declared field included. */
	#step(name: string, value: LiteralValue): RelayStep<InputSchema, Schema> {
		if (value.kind !== 'builder' || value.kit !== 'app' || value.name !== 'step') {
			throw new Refused(value.at, `step '${name}' is a ${describeKind(value)}`, STEP_ALLOWED)
		}
		const at = { name: value.name, kit: value.kit, args: value.args, at: value.at }
		const [definition] = args(at, 'app.step', 1, 1)
		const options = builderOptions(definition, at, 'app.step')
		const input = this.#schema(options.get('input'), at, 'input')
		if (!(input instanceof z.ZodObject || input instanceof DataObject)) {
			throw new Refused(options.get('input')?.at ?? at.at, `the input of step '${name}' is not an object schema`, 'input: z.strictObject({ … })')
		}
		return {
			input,
			output: this.#schema(options.get('output'), at, 'output'),
			...limitsOption(options),
			unknownOptions: optionKeys(options, 'step'),
		}
	}

	/** The groups `c.rpc` mounts: one `app.group(…)`, or groups by name, nested; the procedures nest by the same names. */
	#groups(
		value: LiteralValue | undefined,
		owner: BuilderValue,
	): { readonly groups: readonly ReadGroup[]; readonly procedures: Tree<ProcedureDeclaration<Schema>> } {
		if (value?.kind === 'builder' && value.kit === 'app' && value.name === 'group') {
			const at = { name: value.name, kit: value.kit, args: value.args, at: value.at }
			const [optionsValue, callback] = args(at, 'app.group', 2, 2)
			const options = builderOptions(optionsValue, at, 'app.group')
			if (callback?.kind !== 'callback') {
				throw new Refused(
					callback?.at ?? at.at,
					'app.group takes its endpoints as a builder callback',
					'app.group({ callers }, (r) => ({ <name>: r.query({ … }) }))',
				)
			}
			const callers = options.has('callers') ? rpcCallers(options.get('callers'), at) : []
			const procedures = this.#tree(callback.result, at, 'endpoints', (leaf) => {
				const procedure = this.#procedure(leaf, 'endpoints', accessDeclaration)
				if (callers.length === 0 && !('public' in procedure.access)) {
					throw new Refused(
						leaf.at,
						'a group without callers holds public procedures only',
						"app.group({ callers: ['human'] }, …), or access: { public: true }",
					)
				}
				return procedure
			})
			return { groups: [{ callers, unknownOptions: optionKeys(options, 'rpc') }], procedures }
		}
		if (value?.kind !== 'object') {
			throw new Refused(
				value?.at ?? owner.at,
				`a ${value === undefined ? 'missing value' : describeKind(value)} where a group stands`,
				'app.group(…), or { <name>: <group> }',
			)
		}
		const groups: ReadGroup[] = []
		const procedures: Record<string, Tree<ProcedureDeclaration<Schema>>> = {}
		for (const [name, entry] of value.entries) {
			const read = this.#groups(entry, owner)
			groups.push(...read.groups)
			procedures[name] = read.procedures
		}
		return { groups, procedures }
	}

	#tree<Leaf>(value: LiteralValue | undefined, owner: BuilderValue, kit: Kit, leaf: (builder: BuilderValue) => Leaf): Tree<Leaf> {
		if (value?.kind !== 'object') {
			throw new Refused(value?.at ?? owner.at, 'procedures are not an object', `{ <name>: ${kitName(kit)}.query({ … }), <group>: { … } }`)
		}
		const tree: Record<string, Leaf | Tree<Leaf>> = {}
		for (const [name, node] of value.entries) {
			if (node.kind === 'builder') {
				tree[name] = leaf({ name: node.name, kit: node.kit, args: node.args, at: node.at })
			} else if (node.kind === 'object') {
				tree[name] = this.#tree(node, owner, kit, leaf)
			} else {
				throw new Refused(
					node.at,
					`procedure '${name}' is a ${describeKind(node)}`,
					`${kitName(kit)}.query({ … }), ${kitName(kit)}.mutation({ … }) or a group { … }`,
				)
			}
		}
		return tree
	}

	/** `http` as the kit holds it: its `query` a schema, every other field a plain value; `buildArtifact` checks them. */
	#http(value: LiteralValue | undefined, owner: BuilderValue): { readonly http?: unknown } {
		if (value === undefined) return {}
		if (value.kind !== 'object') return { http: plain(value) }
		const http: Record<string, unknown> = {}
		for (const [key, entry] of value.entries) {
			http[key] = key === 'query' ? this.#schema(entry, owner, 'http.query') : plain(entry)
		}
		return { http }
	}

	#procedure<Access>(
		builder: BuilderValue,
		kit: Kit,
		access: (value: LiteralValue | undefined, at: BuilderValue) => Access,
	): ProcedureDeclaration<Schema, Access> {
		const call = `${kitName(builder.kit)}.${builder.name}`
		if (builder.kit !== kit || (builder.name !== 'query' && builder.name !== 'mutation')) {
			throw new Refused(builder.at, `${call}(…) is not a procedure here`, `${kitName(kit)}.query({ … }) or ${kitName(kit)}.mutation({ … })`)
		}
		const type: ProcedureType = builder.name
		const [definition] = args(builder, call, 1, 1)
		const options = builderOptions(definition, builder, call)
		const input = options.get('input')
		return {
			'~kind': 'procedure',
			type,
			input: input === undefined || input.kind === 'null' ? null : this.#schema(input, builder, 'input'),
			output: this.#output(options.get('output'), builder),
			access: access(options.get('access'), builder),
			...plainOptions(options, ['actions', 'admission', 'limits', 'mcp', 'session']),
			...this.#http(options.get('http'), builder),
			...(kit === 'endpoints'
				? { declared: declared(options), unknownOptions: kitOptionKeys(options, 'procedure') }
				: { unknownOptions: optionKeys(options, 'procedure') }),
		}
	}

	// ── Sections ────────────────────────────────────────────────────────────────────────────────

	/**
	 * `c.files({ … })`: a kind of stored file. Every option but `types`, `maxBytes`, `scan` and `inline` is unknown, as the kit
	 * records it, so `buildArtifact` refuses a file collection's `owner` in its own words.
	 */
	#files(value: LiteralValue, form: Form): FileKind {
		const at =
			surfaceBuilder(form === 'kit' && value.kind === 'builder' && value.kit === 'shell' ? asSurface(value) : value, ['files'], 'c.files({ … })').value
		const [kind] = args(at, 'c.files', 1, 1)
		const options = builderOptions(kind, at, 'c.files')
		const scan = options.get('scan')
		const inline = options.get('inline')
		return {
			kind: 'file-kind',
			types: texts(options.get('types'), at, 'types'),
			maxBytes: numeric(options.get('maxBytes'), at, 'maxBytes'),
			scan: scan === undefined ? undefined : boolean(scan, 'scan'),
			inline: inline === undefined ? undefined : boolean(inline, 'inline'),
			unknownOptions: optionKeys(options, 'fileKind'),
		}
	}

	#cron(value: LiteralValue): CronJob<string> {
		const at = surfaceBuilder(value, ['cron'], "c.cron('<schedule>', { … })").value
		const [schedule, optionsValue] = args(at, 'c.cron', 2, 2)
		const options = builderOptions(optionsValue, at, 'c.cron')
		return {
			kind: 'cron',
			schedule: text(schedule, at, 'the schedule'),
			actions: texts(options.get('actions'), at, 'actions'),
			...limitsOption(options),
			retries: optionalNumber(options.get('retries'), 'retries'),
			unknownOptions: optionKeys(options, 'cron'),
		}
	}

	/** A job of the kit: a const of `app.cron(schedule, { … })`, whose `.handle(…)` the slice removed. */
	#kitCron(value: LiteralValue): CronJob<string> {
		if (value.kind !== 'builder' || value.kit !== 'app' || value.name !== 'cron') {
			throw new Refused(value.at, `a ${describeKind(value)} where a job stands`, "a const of app.cron('<schedule>', { … })")
		}
		const job = this.#cron(asSurface(value))
		const options = builderOptions(value.args[1], { name: value.name, kit: value.kit, args: value.args, at: value.at }, 'app.cron')
		return { ...job, declared: declared(options), unknownOptions: kitOptionKeys(options, 'cron') }
	}

	/** An export of the kit: a const of `app.export({ …, procedures: (e) => ({ … }) })`. */
	#kitExport(value: LiteralValue): Export<QueryTree> {
		if (value.kind !== 'builder' || value.kit !== 'app' || value.name !== 'export') {
			throw new Refused(value.at, `a ${describeKind(value)} where an export stands`, 'a const of app.export({ … })')
		}
		const at = { name: value.name, kit: value.kit, args: value.args, at: value.at }
		const [definition] = args(at, 'app.export', 1, 1)
		const options = builderOptions(definition, at, 'app.export')
		const callback = options.get('procedures')
		if (callback?.kind !== 'callback') {
			throw new Refused(callback?.at ?? at.at, 'app.export needs procedures as a builder callback', 'procedures: (e) => ({ <name>: e.query({ … }) })')
		}
		return {
			kind: 'export',
			version: numeric(options.get('version'), at, 'version'),
			consumers: texts(options.get('consumers'), at, 'consumers'),
			audience: text(options.get('audience'), at, 'audience'),
			procedures: this.#tree(callback.result, at, 'endpoints', (leaf) => {
				const procedure = this.#procedure(leaf, 'endpoints', exportAccessDeclaration)
				if (procedure.type !== 'query') {
					throw new Refused(leaf.at, 'an export serves queries only', 'e.query')
				}
				return { ...procedure, type: procedure.type }
			}),
			unknownOptions: optionKeys(options, 'export'),
		}
	}

	#export(value: LiteralValue): Export<QueryTree> {
		const at = surfaceBuilder(value, ['export'], 'c.export({ … })').value
		const [definition] = args(at, 'c.export', 1, 1)
		const options = builderOptions(definition, at, 'c.export')
		return {
			kind: 'export',
			version: numeric(options.get('version'), at, 'version'),
			consumers: texts(options.get('consumers'), at, 'consumers'),
			audience: text(options.get('audience'), at, 'audience'),
			procedures: this.#tree(options.get('procedures'), at, 'surface', (leaf) => {
				const procedure = this.#procedure(leaf, 'surface', exportAccessDeclaration)
				if (procedure.type !== 'query') {
					throw new Refused(leaf.at, 'an export serves queries only', 'c.query')
				}
				return { ...procedure, type: procedure.type }
			}),
			unknownOptions: optionKeys(options, 'export'),
		}
	}
}

// ── Builders and their options ──────────────────────────────────────────────────────────────────

interface BuilderValue {
	readonly name: string
	readonly kit: Kit
	readonly args: readonly LiteralValue[]
	readonly at: Located
}

function surfaceBuilder<const Name extends string>(
	value: LiteralValue,
	names: readonly Name[],
	allowed: string,
): { readonly name: Name; readonly value: BuilderValue } {
	const name = value.kind === 'builder' && value.kit === 'surface' ? names.find((known) => known === value.name) : undefined
	if (value.kind !== 'builder' || name === undefined) {
		throw new Refused(value.at, `a ${describeKind(value)} where a builder call stands`, allowed)
	}
	return { name, value: { name: value.name, kit: value.kit, args: value.args, at: value.at } }
}

function args(
	builder: BuilderValue | Extract<LiteralValue, { kind: 'contract' | 'kit-contract' | 'attachment' | 'redirect' }>,
	call: string,
	min: number,
	max: number,
): readonly (LiteralValue | undefined)[] {
	if (builder.args.length < min || builder.args.length > max) {
		throw new Refused(
			builder.at,
			`${call} takes ${min === max ? min : `${min} to ${max}`} arguments, not ${builder.args.length}`,
			`${call}(…) as its type declares`,
		)
	}
	return Array.from({ length: max }, (_, index) => builder.args[index])
}

/** A builder's options object; its keys are not checked here, `optionKeys` records the unknown ones. */
function builderOptions(value: LiteralValue | undefined, at: Owner, call: string): Entries {
	if (value?.kind !== 'object') {
		throw new Refused(value?.at ?? at.at, `${call} takes an options object`, `${call}(…, { … })`)
	}
	return value.entries
}

function optionKeys(options: Entries, builder: Builder): string[] {
	return unknownOptions(Object.fromEntries([...options.keys()].map((key) => [key, true])), builder)
}

function kitOptionKeys(options: Entries, builder: Builder): string[] {
	return kitUnknownOptions(Object.fromEntries([...options.keys()].map((key) => [key, true])), builder)
}

/** What a site of the kit declares, copied as `declaredOf` copies it; `buildArtifact` checks it. */
function declared(options: Entries): DeclaredDeclaration {
	return declaredOf({
		sql: plain(options.get('sql')),
		unscoped: plain(options.get('unscoped')),
		connect: plain(options.get('connect')),
		issues: plain(options.get('issues')),
		mailer: plain(options.get('mailer')),
		kicks: plain(options.get('kicks')),
		binds: plain(options.get('binds')),
		signs: plain(options.get('signs')),
		egress: plain(options.get('egress')),
		clientCertificates: plain(options.get('clientCertificates')),
		services: plain(options.get('services')),
		signsOut: plain(options.get('signsOut')),
	})
}

/** A relay's methods; one no relay serves is refused here, as the types refuse it. `buildArtifact` checks the list. */
function relayMethods(value: LiteralValue | undefined, owner: Owner): RelayMethod[] {
	const items = value?.kind === 'array' ? value.items : []
	return texts(value, owner, 'methods').map((method, index) => {
		const known = RELAY_METHODS.find((allowed) => allowed === method)
		if (known === undefined) {
			throw new Refused(items[index]?.at ?? owner.at, `'${method}' is not a relay method`, RELAY_METHODS_ALLOWED)
		}
		return known
	})
}

/** A webhook's, a job's, a relay's or a step's `limits` as the plain value the builder copies, only when written. */
function limitsOption(options: Entries): { readonly limits?: unknown } {
	const limits = options.get('limits')
	return limits === undefined ? {} : { limits: plain(limits) }
}

/** A relay's `issuers` as the plain value the builder copies, only when written; `buildArtifact` checks it. */
function issuersOption(options: Entries): { readonly issuers?: unknown } {
	const issuers = options.get('issuers')
	return issuers === undefined ? {} : { issuers: plain(issuers) }
}

/** The procedure options that hold plain values, each only when written, as the kit copies them. */
function plainOptions(
	options: Entries,
	keys: readonly ('actions' | 'admission' | 'limits' | 'http' | 'mcp' | 'session')[],
): Partial<Record<(typeof keys)[number], unknown>> {
	const read: Partial<Record<(typeof keys)[number], unknown>> = {}
	for (const key of keys) {
		const value = options.get(key)
		if (value !== undefined) {
			read[key] = plain(value)
		}
	}
	return read
}

/** A literal as the plain value the evaluated module holds; a declared field holds no schema or builder. */
function plain(value: LiteralValue | undefined): unknown {
	if (value === undefined) {
		return undefined
	}
	switch (value.kind) {
		case 'string':
		case 'number':
		case 'boolean':
			return value.value
		case 'null':
			return null
		case 'array':
			return value.items.map(plain)
		case 'object':
			return Object.fromEntries([...value.entries].map(([key, entry]) => [key, plain(entry)]))
		default:
			throw new Refused(value.at, `a ${describeKind(value)} in a declared field`, DECLARED_ALLOWED)
	}
}

const DECLARED_ALLOWED =
	"sql: 'read' | 'write', unscoped: { <table>: 'read' | 'write' }, connect: ['<import>'], issues: '<link mount>', mailer: 'installation' | 'own', kicks: ['<cron job>'], binds: '<webhook>', signs: ['<token purpose>'], egress: ['https://<host>' | 'https://*.<domain>'] | 'public' (a cron job), clientCertificates: { 'https://<host>': { cert: '<VARIABLE>', key: '<VARIABLE>', passphrase?: '<VARIABLE>', ca?: '<VARIABLE>' } }, services: ['<service>'], signsOut: 'self' | 'members' (a mutation with session: 'live') | 'finish' (a cron job)"

/** A builder of the kit read as the `defineContract` builder of the same name, which builds the same declaration. */
const asSurface = (builder: BuilderValue): LiteralValue => ({
	kind: 'builder',
	kit: 'surface',
	name: builder.name,
	args: builder.args,
	at: builder.at,
})

interface ReadGroup {
	/** None for a group of public procedures only. */
	readonly callers: readonly RpcCaller[]
	readonly unknownOptions: readonly string[]
}

const sameCallers = (left: readonly string[], right: readonly string[]): boolean =>
	left.length === right.length && left.every((caller, index) => caller === right[index])

/** `defineApp`'s option fields. */
const KIT_OPTIONS = ['imports', 'tokens', 'caller']

/**
 * The kit's `caller`: the runtime's alone (`ctx.caller`), so the artifact names it nowhere. With `realtime` the triggers of
 * its table end the live connections of a person it no longer admits.
 */
function kitCaller(options: LiteralValue | undefined): CallerDeclaration | undefined {
	const caller = options === undefined ? undefined : strictFields(options, "defineApp's options", [], KIT_OPTIONS).get('caller')
	if (caller === undefined) return undefined
	const declaration = parseCallerDeclaration(plain(caller))
	if (Array.isArray(declaration)) throw new Refused(caller.at, declaration.join('; '), '{ table, principal, missing, refuse? }')
	return declaration
}

/**
 * The kit's imports from `defineApp`'s options: each snapshot's identity, the procedures it calls, its deadline;
 * `undefined` without options, where the contract has no imports section.
 */
function kitImports(options: LiteralValue | undefined): Record<string, KitImportDeclaration> | undefined {
	if (options === undefined) {
		return undefined
	}
	const imports = strictFields(options, "defineApp's options", [], KIT_OPTIONS).get('imports')
	if (imports === undefined) {
		return undefined
	}
	return Object.fromEntries([...entries(imports, options, 'imports')].map(([name, value]) => {
		const where = `import '${name}'`
		const declaration = strictFields(value, where, ['snapshot', 'procedures'], ['timeoutMs'])
		const snapshotValue = declaration.get('snapshot')
		const snapshot = entries(snapshotValue, value, 'snapshot')
		const owner = snapshotValue ?? value
		const timeoutMs = optionalNumber(declaration.get('timeoutMs'), 'timeoutMs')
		return [name, {
			app: text(snapshot.get('app'), owner, 'the snapshot app'),
			export: text(snapshot.get('export'), owner, 'the snapshot export'),
			version: numeric(snapshot.get('version'), owner, 'the snapshot version'),
			digest: text(snapshot.get('digest'), owner, 'the snapshot digest'),
			procedures: texts(declaration.get('procedures'), value, 'procedures'),
			...(timeoutMs === undefined ? {} : { timeoutMs }),
		}]
	}))
}

/** The token purposes of `defineApp`'s options, each `token(Claims, { maxDays })`; `undefined` without any. */
function kitTokens(options: LiteralValue | undefined): TokenPurposes | undefined {
	const tokens = options === undefined ? undefined : strictFields(options, "defineApp's options", [], KIT_OPTIONS).get('tokens')
	if (options === undefined || tokens === undefined) {
		return undefined
	}
	return Object.fromEntries([...entries(tokens, options, 'tokens')].map(([purpose, value]): [string, TokenPurpose] => {
		if (value.kind !== 'token') {
			throw new Refused(value.at, `token purpose '${purpose}' is not built with token`, `${purpose}: token(Claims, { maxDays: 400 })`)
		}
		const [claims, definition] = value.args
		if (claims?.kind !== 'schema' || definition === undefined || value.args.length !== 2) {
			throw new Refused(value.at, `token purpose '${purpose}' takes its claims schema and its options`, `${purpose}: token(Claims, { maxDays: 400 })`)
		}
		const maxDays = numeric(strictFields(definition, `token '${purpose}'`, ['maxDays'], []).get('maxDays'), definition, 'maxDays')
		return [purpose, { '~kind': 'token', claims: claims.schema, maxDays }]
	}))
}

/** A mount is built by a builder; `rooms` and `online` are sections as plain objects only. */
const isSection = (name: string, entry: LiteralValue): boolean => isSurfaceSection(name, entry.kind === 'builder' ? { kind: entry.name } : undefined)

// ── Plain fields ────────────────────────────────────────────────────────────────────────────────

type Owner = BuilderValue | LiteralValue

function entries(value: LiteralValue | undefined, owner: Owner, field: string): Entries {
	if (value?.kind !== 'object') {
		throw new Refused(value?.at ?? owner.at, `${field} is not an object`, `${field}: { … }`)
	}
	return value.entries
}

/** An object whose keys are exactly `required` plus any of `optional`. */
function strictFields(value: LiteralValue, where: string, required: readonly string[], optional: readonly string[]): Entries {
	if (value.kind !== 'object') {
		throw new Refused(value.at, `${where} is a ${describeKind(value)}`, `${where} as an object literal`)
	}
	const allowed = [...required, ...optional]
	for (const [key, entry] of value.entries) {
		if (!allowed.includes(key)) {
			throw new Refused(entry.at, `'${key}' is not a field of ${where}`, `the fields ${allowed.join(', ')}`)
		}
	}
	for (const key of required) {
		if (!value.entries.has(key)) {
			throw new Refused(value.at, `${where} has no '${key}'`, `the fields ${allowed.join(', ')}`)
		}
	}
	return value.entries
}

function text(value: LiteralValue | undefined, owner: Owner, field: string): string {
	if (value?.kind !== 'string') {
		throw new Refused(
			value?.at ?? owner.at,
			value === undefined ? `${field} is missing` : `${field} is a ${describeKind(value)}`,
			`${field} as a string`,
		)
	}
	return value.value
}

/** An action of the vocabulary: its description, or `{ label }` with `held: 'relation'`, `consent: 'explicit'` or both. */
function actionOf(name: string, value: LiteralValue): ActionDef {
	if (value.kind !== 'object') {
		return text(value, value, 'an action description')
	}
	const fields = strictFields(value, `action '${name}'`, ['label'], ['held', 'consent'])
	const label = text(fields.get('label'), value, 'label')
	const held = mark(fields, 'held', 'relation')
	const consent = mark(fields, 'consent', 'explicit')
	if (consent !== undefined) return { label, consent, ...(held === undefined ? {} : { held }) }
	if (held !== undefined) return { label, held }
	throw new Refused(
		value.at,
		`action '${name}' is an object that says nothing but its label`,
		"the label alone, held: 'relation' or consent: 'explicit'",
	)
}

/** The one value the field `name` may hold, or `undefined` without the field. */
function mark<const V extends string>(fields: Entries, name: string, only: V): V | undefined {
	const field = fields.get(name)
	if (field === undefined) return undefined
	const value = text(field, field, name)
	if (value !== only) throw new Refused(field.at, `${name} is '${value}'`, `${name}: '${only}'`)
	return only
}

/** The vocabulary's `locale`: one of the languages IAM speaks. */
function localeOf(value: LiteralValue, owner: Owner): Locale {
	const locale = text(value, owner, 'locale')
	if (!isLocale(locale)) {
		throw new Refused(value.at, `locale is '${locale}'`, LOCALES.map((allowed) => `locale: '${allowed}'`).join(' or '))
	}
	return locale
}

/** A role's `external`, which only `true` is. */
function externalOf(value: LiteralValue): true {
	if (!boolean(value, 'external')) {
		throw new Refused(value.at, 'external is false', 'external: true, or no external')
	}
	return true
}

/** A dimension's `directory`, which only `'labels'` is. */
function directoryOf(value: LiteralValue, owner: Owner): 'labels' {
	const directory = text(value, owner, 'directory')
	if (directory !== 'labels') {
		throw new Refused(value.at, `directory is '${directory}'`, "directory: 'labels'")
	}
	return directory
}

/** A dimension's `values: [{ value, label? }]`, copied as the kit copies them; `buildArtifact` checks the list. */
function dimensionValuesOf(name: string, value: LiteralValue): DimensionValue[] {
	if (value.kind !== 'array') {
		throw new Refused(value.at, `values of dimension '${name}' is a ${describeKind(value)}`, "values: [{ value: '…', label: '…' }]")
	}
	return value.items.map((item) => {
		const fields = strictFields(item, `a value of dimension '${name}'`, ['value'], ['label'])
		const label = fields.get('label')
		return { value: text(fields.get('value'), item, 'value'), ...(label === undefined ? {} : { label: text(label, item, 'label') }) }
	})
}

/** The vocabulary's `terminal: { identify: '/path' }`; `buildArtifact` checks the path itself. */
function terminalOf(value: LiteralValue): TerminalDeclaration {
	const identify = strictFields(value, 'the vocabulary terminal', ['identify'], []).get('identify')
	const path = text(identify, value, 'terminal.identify')
	if (!isPath(path)) {
		throw new Refused(identify?.at ?? value.at, `terminal.identify is '${path}'`, "terminal: { identify: '/identify' }")
	}
	return { identify: path }
}

/**
 * The vocabulary's `notifications: true` (ADR-0088) or `realtime: true` (ADR-0105); `false` and every other value are
 * refused here, as the types refuse them.
 */
function onlyTrue(value: LiteralValue, field: 'notifications' | 'realtime'): true {
	if (value.kind !== 'boolean' || !value.value) {
		throw new Refused(
			value.at,
			`${field} is ${value.kind === 'boolean' ? 'false' : `a ${describeKind(value)}`}`,
			`${field}: true, or no ${field} field`,
		)
	}
	return true
}

/** The vocabulary's `database: 'owned'` (ADR-0098); every other value is refused here, as the types refuse it. */
function databaseOf(value: LiteralValue): 'owned' {
	if (value.kind !== 'string' || value.value !== 'owned') {
		throw new Refused(
			value.at,
			`database is ${value.kind === 'string' ? `'${value.value}'` : `a ${describeKind(value)}`}`,
			"database: 'owned', or no database field",
		)
	}
	return 'owned'
}

function optionalText(value: LiteralValue | undefined, field: string): string | undefined {
	return value === undefined ? undefined : text(value, value, field)
}

function texts(value: LiteralValue | undefined, owner: Owner, field: string): string[] {
	if (value?.kind !== 'array') {
		throw new Refused(value?.at ?? owner.at, value === undefined ? `${field} is missing` : `${field} is a ${describeKind(value)}`, `${field}: ['…']`)
	}
	return value.items.map((item) => text(item, item, `an item of ${field}`))
}

function numeric(value: LiteralValue | undefined, owner: Owner, field: string): number {
	if (value?.kind !== 'number') {
		throw new Refused(
			value?.at ?? owner.at,
			value === undefined ? `${field} is missing` : `${field} is a ${describeKind(value)}`,
			`${field} as a number`,
		)
	}
	return value.value
}

function optionalNumber(value: LiteralValue | undefined, field: string): number | undefined {
	return value === undefined ? undefined : numeric(value, value, field)
}

function boolean(value: LiteralValue, field: string): boolean {
	if (value.kind !== 'boolean') {
		throw new Refused(value.at, `${field} is a ${describeKind(value)}`, `${field}: true or false`)
	}
	return value.value
}

function schema(value: LiteralValue | undefined, owner: Owner, field: string): Schema {
	if (value?.kind !== 'schema') {
		throw new Refused(
			value?.at ?? owner.at,
			value === undefined ? `${field} is missing` : `${field} is a ${describeKind(value)}`,
			`${field}: z.<schema>`,
		)
	}
	return value.schema
}

function isRpcCaller(caller: string): caller is RpcCaller {
	return caller === 'human' || caller === 'machine' || caller === 'agent'
}

function rpcCallers(value: LiteralValue | undefined, at: BuilderValue): readonly [RpcCaller, ...RpcCaller[]] {
	const [first, ...rest] = texts(value, at, 'callers')
	const allowed = "callers: one or more of 'human', 'machine' and 'agent', such as ['human', 'agent']; another application reaches only an export"
	if (first === undefined) {
		throw new Refused(value?.at ?? at.at, 'callers is empty', allowed)
	}
	const callers: RpcCaller[] = []
	for (const caller of [first, ...rest]) {
		if (!isRpcCaller(caller)) {
			throw new Refused(value?.at ?? at.at, `'${caller}' is not a caller of an RPC mount`, allowed)
		}
		callers.push(caller)
	}
	const [head, ...tail] = callers
	if (head === undefined) {
		throw new Refused(at.at, 'callers is empty', allowed)
	}
	return [head, ...tail]
}

// ── Access ──────────────────────────────────────────────────────────────────────────────────────

function accessFields(value: LiteralValue | undefined, at: BuilderValue, allowed: string): Entries {
	if (value?.kind !== 'object') {
		throw new Refused(value?.at ?? at.at, value === undefined ? 'access is missing' : `access is a ${describeKind(value)}`, allowed)
	}
	return value.entries
}

function hasKeys(fields: Entries, keys: readonly string[]): boolean {
	return fields.size === keys.length && keys.every((key) => fields.has(key))
}

function isMember(fields: Entries): boolean {
	const member = fields.get('member')
	return hasKeys(fields, ['member']) && member?.kind === 'boolean' && member.value
}

/** `{ action, app: true }`: `app` is the literal `true`, as `buildArtifact` reads it. */
function isApp(fields: Entries): boolean {
	const app = fields.get('app')
	return hasKeys(fields, ['action', 'app']) && app?.kind === 'boolean' && app.value
}

/** `{ anyOf: [...], app: true }`: `app` is the literal `true`; `buildArtifact` checks the list. */
function isAnyOf(fields: Entries): boolean {
	const app = fields.get('app')
	return hasKeys(fields, ['anyOf', 'app']) && app?.kind === 'boolean' && app.value
}

/** `{ public: true }`: `public` is the literal `true`. */
function isPublic(fields: Entries): boolean {
	const open = fields.get('public')
	return hasKeys(fields, ['public']) && open?.kind === 'boolean' && open.value
}

/** The one access form the object spells, with exactly its keys, as `buildArtifact` reads it. */
function accessDeclaration(value: LiteralValue | undefined, at: BuilderValue): AccessDeclaration {
	const fields = accessFields(value, at, ACCESS_ALLOWED)
	const field = (key: string): string => text(fields.get(key), value ?? at, `access.${key}`)
	if (isMember(fields)) {
		return { member: true }
	}
	if (hasKeys(fields, ['action', 'over'])) {
		return { action: field('action'), over: field('over') }
	}
	if (hasKeys(fields, ['action', 'in', 'from'])) {
		return { action: field('action'), in: field('in'), from: field('from') }
	}
	if (hasKeys(fields, ['action', 'on', 'from'])) {
		return { action: field('action'), on: field('on'), from: field('from') }
	}
	if (hasKeys(fields, ['action', 'creates'])) {
		return { action: field('action'), creates: field('creates') }
	}
	if (isApp(fields)) {
		return { action: field('action'), app: true }
	}
	if (isAnyOf(fields)) {
		return { anyOf: texts(fields.get('anyOf'), value ?? at, 'access.anyOf'), app: true }
	}
	if (isPublic(fields)) {
		return { public: true }
	}
	if (hasKeys(fields, ['capabilities'])) {
		return { capabilities: capabilityDeclarations(fields.get('capabilities'), value ?? at) }
	}
	throw new Refused(value?.at ?? at.at, 'access is not one access form', ACCESS_ALLOWED)
}

/** `capabilities: { <name>: <form>, … }`: each one capability's form, by its name; `buildArtifact` checks the rest. */
function capabilityDeclarations(value: LiteralValue | undefined, owner: Owner): Readonly<Record<string, CapabilityDeclaration>> {
	const declared: Record<string, CapabilityDeclaration> = {}
	for (const [name, form] of entries(value, owner, 'access.capabilities')) {
		const fields = entries(form, owner, `access.capabilities.${name}`)
		const field = (key: string): string => text(fields.get(key), form, `access.capabilities.${name}.${key}`)
		if (hasKeys(fields, ['action', 'over'])) {
			declared[name] = { action: field('action'), over: field('over') }
		} else if (hasKeys(fields, ['action', 'in', 'from'])) {
			declared[name] = { action: field('action'), in: field('in'), from: field('from') }
		} else if (hasKeys(fields, ['action', 'on', 'from'])) {
			declared[name] = { action: field('action'), on: field('on'), from: field('from') }
		} else {
			throw new Refused(form.at, `capability '${name}' is not one capability`, CAPABILITY_ALLOWED)
		}
	}
	return declared
}

/**
 * An export procedure names its action in a dimension: the consumer's key holds exactly the actions, so `member` would
 * hold none, and a v1 export declares one dimension, which `app` names none of.
 */
function exportAccessDeclaration(value: LiteralValue | undefined, at: BuilderValue): ExportAccessDeclaration {
	const access = accessDeclaration(value, at)
	if ('member' in access) {
		throw new Refused(value?.at ?? at.at, 'an export procedure names its action', '{ action, over } (or in, on, creates)')
	}
	if ('app' in access) {
		throw new Refused(value?.at ?? at.at, 'an export procedure reads in one dimension', '{ action, over } (or in, on)')
	}
	if ('capabilities' in access || 'public' in access) {
		throw new Refused(value?.at ?? at.at, 'an export procedure names one action', '{ action, over } (or in, on)')
	}
	return access
}

function linkAccessDeclaration(value: LiteralValue | undefined, at: BuilderValue): LinkAccessDeclaration {
	const fields = accessFields(value, at, "{ action: <one of the link's grants> }")
	if (!hasKeys(fields, ['action'])) {
		throw new Refused(value?.at ?? at.at, 'access is not a link access', "{ action: <one of the link's grants> }")
	}
	return { action: text(fields.get('action'), value ?? at, 'access.action') }
}

const SPA_ACCESS_ALLOWED = '{ member: true }, { action, over }, { action, app: true } or { public: true }'

function spaAccessDeclaration(value: LiteralValue | undefined, at: BuilderValue): SpaAccessDeclaration {
	const fields = accessFields(value, at, SPA_ACCESS_ALLOWED)
	if (isMember(fields)) {
		return { member: true }
	}
	const open = fields.get('public')
	if (hasKeys(fields, ['public']) && open?.kind === 'boolean' && open.value) {
		return { public: true }
	}
	if (hasKeys(fields, ['action', 'over'])) {
		return { action: text(fields.get('action'), value ?? at, 'access.action'), over: text(fields.get('over'), value ?? at, 'access.over') }
	}
	if (isApp(fields)) {
		return { action: text(fields.get('action'), value ?? at, 'access.action'), app: true }
	}
	throw new Refused(value?.at ?? at.at, 'access is not an SPA access', SPA_ACCESS_ALLOWED)
}

// ── Imports and CSP ─────────────────────────────────────────────────────────────────────────────

function importDeclaration(name: string, value: LiteralValue): ImportDeclaration {
	const where = `import '${name}'`
	const fields = strictFields(value, where, ['app', 'export', 'version', 'digest', 'procedures', 'usedBy'], ['timeoutMs'])
	return {
		app: text(fields.get('app'), value, 'app'),
		export: text(fields.get('export'), value, 'export'),
		version: numeric(fields.get('version'), value, 'version'),
		digest: text(fields.get('digest'), value, 'digest'),
		procedures: texts(fields.get('procedures'), value, 'procedures'),
		usedBy: texts(fields.get('usedBy'), value, 'usedBy'),
		timeoutMs: optionalNumber(fields.get('timeoutMs'), 'timeoutMs'),
	}
}

/** A service of the `services` section as written; `buildArtifact` checks its values (ADR-0097). */
function serviceOptions(name: string, value: LiteralValue): ServiceOptions {
	const fields = strictFields(value, `service '${name}'`, ['image', 'port', 'maxInstances'], ['vcpu', 'memoryMib', 'egress'])
	const vcpu = optionalNumber(fields.get('vcpu'), 'vcpu')
	const memoryMib = optionalNumber(fields.get('memoryMib'), 'memoryMib')
	const egress = fields.get('egress')
	return {
		image: text(fields.get('image'), value, 'image'),
		port: numeric(fields.get('port'), value, 'port'),
		maxInstances: numeric(fields.get('maxInstances'), value, 'maxInstances'),
		...(vcpu === undefined ? {} : { vcpu }),
		...(memoryMib === undefined ? {} : { memoryMib }),
		...(egress === undefined ? {} : { egress: texts(egress, value, 'egress') }),
	}
}

function cspDeclaration(value: LiteralValue): CspDeclaration {
	const fields = strictFields(value, 'csp', [], [
		'connectSrc',
		'imgSrc',
		'frameAncestors',
		'scriptSrc',
		'frameSrc',
		'styleSrc',
		'fontSrc',
		'camera',
		'wasm',
	])
	const sources = (key: string): CspSource[] | undefined => {
		const list = fields.get(key)
		if (list === undefined) {
			return undefined
		}
		if (list.kind !== 'array') {
			throw new Refused(list.at, `csp ${key} is a ${describeKind(list)}`, `${key}: [{ origin: 'https://…', purpose: '…' }]`)
		}
		return list.items.map((item) => {
			const source = strictFields(item, `a csp ${key} source`, ['origin', 'purpose'], [])
			return { origin: text(source.get('origin'), item, 'origin'), purpose: text(source.get('purpose'), item, 'purpose') }
		})
	}
	const feature = (key: string): CspFeature | undefined => {
		const declared = fields.get(key)
		if (declared === undefined) {
			return undefined
		}
		const declaration = strictFields(declared, `csp ${key}`, ['purpose'], [])
		return { purpose: text(declaration.get('purpose'), declared, 'purpose') }
	}
	return {
		connectSrc: sources('connectSrc'),
		imgSrc: sources('imgSrc'),
		frameAncestors: sources('frameAncestors'),
		scriptSrc: sources('scriptSrc'),
		frameSrc: sources('frameSrc'),
		styleSrc: sources('styleSrc'),
		fontSrc: sources('fontSrc'),
		camera: feature('camera'),
		wasm: feature('wasm'),
	}
}
