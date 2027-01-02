// The static contract reader: every form it refuses, with its position, and the refusals it shares with the runtime.

import { compileContract, ContractError, defineContract } from '@fabrika/app/contract'
import type { TablePolicyArtifact } from '@fabrika/auth-core'
import { describe, expect, test } from 'bun:test'
import { z } from 'zod/v4'
import { CONTRACT_LIMITS, ContractSourceError, readContract, readContractSource, readTablesSource } from '../contract'
import { check } from './helpers'

const BASE = `import { defineContract } from '@fabrika/app/contract'
import { z } from 'zod/v4'
import { Note } from './src/schemas'

export const contract = defineContract({
	app: 'notes',
	dimensions: { workspace: { creator: 'owner' }, note: { in: 'workspace' } },
	actions: { 'notes.read': 'Read notes', 'notes.write': 'Write notes' },
	roles: { owner: { grants: ['notes.read', 'notes.write'], member: { scope: 'workspace', assignableBy: ['owner'] } } },
}, (c) => ({
	api: c.rpc('/api', { callers: ['human'] }, {
		get: c.query({ input: z.strictObject({ id: z.uuid() }), output: Note, access: { action: 'notes.read', on: 'note', from: 'id' } }),
	}),
	health: c.health('/healthz'),
}))
`

const SCHEMAS = `import { z } from 'zod/v4'

export const Note = z.strictObject({ id: z.uuid(), title: z.string() })
`

const edited = (search: string, replacement: string, text = BASE): string => {
	if (!text.includes(search)) throw new Error(`the base has no '${search}'`)
	return text.replace(search, replacement)
}

const application = (contract: string, schemas = SCHEMAS): ReadonlyMap<string, string> =>
	new Map([['fabrika.contract.ts', contract], ['src/schemas.ts', schemas]])

/** The findings of a refused read, as `file:line:col rule message`. */
const refusal = (files: ReadonlyMap<string, string>): string[] => {
	try {
		readContract(files)
	} catch (error) {
		if (error instanceof ContractSourceError) {
			return error.findings.map((finding) => `${finding.file}:${finding.line}:${finding.column} ${finding.rule} ${finding.message}`)
		}
		throw error
	}
	return []
}

describe('the reader refuses what it cannot read, with the position and the allowed form', () => {
	test('a missing contract module, a contract export of another name, and a contract that is no defineContract call', () => {
		expect(refusal(new Map([['src/schemas.ts', SCHEMAS]]))).toEqual(['fabrika.contract.ts:1:1 contract the application has no fabrika.contract.ts'])
		expect(refusal(application(edited('export const contract', 'export const surface')))).toEqual([
			"fabrika.contract.ts:1:1 contract 'fabrika.contract.ts' exports no const 'contract'",
		])
		expect(refusal(application("export const contract = { app: 'notes' }\n"))).toEqual(['fabrika.contract.ts:1:25 contract the contract is a object'])
	})

	test("an installation service's contract and an installation-only caller are no application contract (ADR-0022)", () => {
		const service = `import { defineServiceContract } from '@fabrika/app/service'

export const contract = defineServiceContract('vozka', (s) => ({ mcp: s.oauth('/mcp', { scopes: ['authoring'] }) }))
`
		expect(refusal(application(service))).toEqual([
			'fabrika.contract.ts:3:25 literal call of a function that is not c.*, z.*, define* or the kit of defineApp',
			"fabrika.contract.ts:1:10 literal value import of 'defineServiceContract' from the package '@fabrika/app/service'",
		])
		expect(refusal(application(edited("callers: ['human']", "callers: ['oauth']")))).toEqual([
			"fabrika.contract.ts:11:32 contract 'oauth' is not a caller of an RPC mount",
		])
	})

	test('a source the parser rejects, and an import of a module the caller did not supply', () => {
		expect(refusal(application(BASE, 'export const Note = {\n'))).toEqual(['src/schemas.ts:2:1 parse-error Unexpected token (2:0)'])
		expect(refusal(new Map([['fabrika.contract.ts', BASE]]))).toEqual(["fabrika.contract.ts:3:10 literal unresolved module './src/schemas'"])
	})

	test('every form the literal rule refuses is refused before anything is read', () => {
		expect(refusal(application(edited("app: 'notes'", 'app: process.env.APP')))).toEqual([
			'fabrika.contract.ts:6:7 literal MemberExpression is not a literal',
		])
	})

	test('a hand-written mount, a job among the mounts, and a mount that is a plain value', () => {
		const contract = edited(
			"health: c.health('/healthz'),",
			"health: { kind: 'health', path: '/healthz' },\n\tpurge: c.cron('0 3 * * *', { actions: ['notes.write'] }),\n\tlabel: 'notes',",
		)
		expect(refusal(application(contract))).toEqual([
			'fabrika.contract.ts:14:10 contract a object where a builder call stands',
			'fabrika.contract.ts:15:9 contract a c.cron(…) where a builder call stands',
			'fabrika.contract.ts:16:9 contract a string where a builder call stands',
		])
	})

	test('a builder of the wrong kit, a procedure that is a plain value, and a builder with extra arguments', () => {
		const contract = edited(
			"health: c.health('/healthz'),",
			"health: c.health('/healthz', 'extra'),\n"
				+ "\tshared: c.link('/s', { spa: 'dist/s', dimension: 'note', grants: ['notes.read'], issuedBy: 'notes.write', maxDays: 7, procedures: (l) => ({\n"
				+ "\t\tnested: l.rpc('/x', { callers: ['human'] }, {}),\n"
				+ "\t\tlabel: 'x',\n"
				+ '\t}) }),',
		)
		expect(refusal(application(contract))).toEqual([
			'fabrika.contract.ts:14:10 contract c.health takes 1 arguments, not 2',
			'fabrika.contract.ts:16:11 contract l.rpc(…) is not a procedure here',
		])
	})

	test('a vocabulary field the contract does not have, a value of the wrong type, and a missing field', () => {
		expect(refusal(application(edited("app: 'notes',", "app: 'notes',\n\tlimits: { maxDays: 30 },")))).toEqual([
			"fabrika.contract.ts:7:10 contract 'limits' is not a field of the vocabulary",
		])
		expect(refusal(application(edited("callers: ['human']", "callers: 'human'")))).toEqual(['fabrika.contract.ts:11:32 contract callers is a string'])
		expect(refusal(application(edited("output: Note, access: { action: 'notes.read', on: 'note', from: 'id' } ", 'output: Note ')))).toEqual([
			'fabrika.contract.ts:12:8 contract access is missing',
		])
	})

	test("an action held through a relation only is read as { label, held: 'relation' }, and any other form is refused at its value", () => {
		const declared = (written: string) =>
			application(
				edited("'notes.write': 'Write notes'", `'notes.write': 'Write notes', 'notes.own': ${written}`)
					.replace("health: c.health('/healthz'),", "health: c.health('/healthz'),\n\tjobs: { tidy: c.cron('0 3 * * *', { actions: ['notes.own'] }) },"),
			)
		const artifact = readContractSource(declared("{ label: 'Read own notes', held: 'relation' }"))
		expect(artifact.relationActions).toEqual(['notes.own'])
		expect(artifact.actions['notes.own']).toBe('Read own notes')
		expect(refusal(declared("{ label: 'Read own notes', held: 'grant' }"))).toEqual(["fabrika.contract.ts:8:117 contract held is 'grant'"])
		expect(refusal(declared("{ label: 'Read own notes' }"))).toHaveLength(1)
		expect(refusal(declared("{ held: 'relation' }"))).toHaveLength(1)
		expect(refusal(declared("{ label: 'Read own notes', held: 'relation', admin: true }"))).toHaveLength(1)
	})

	test("an action an agent holds only by name is read as { label, consent: 'explicit' }, beside held or alone", () => {
		const declared = (written: string) => application(edited("'notes.write': 'Write notes'", `'notes.write': ${written}`))
		const artifact = readContractSource(declared("{ label: 'Write notes', consent: 'explicit' }"))
		expect(artifact.consentActions).toEqual(['notes.write'])
		expect(artifact.relationActions).toBeUndefined()
		expect(artifact.actions['notes.write']).toBe('Write notes')
		expect(refusal(declared("{ label: 'Write notes', consent: 'implicit' }"))).toEqual(["fabrika.contract.ts:8:89 contract consent is 'implicit'"])
		expect(refusal(declared("{ label: 'Write notes', consent: true }"))).toHaveLength(1)
	})

	test('notifications: true is read with the service worker and subscription rows (ADR-0088); false is refused at its value', () => {
		const artifact = readContractSource(application(edited("app: 'notes',", "app: 'notes',\n\tnotifications: true,")))
		expect(artifact.notifications).toBe(true)
		expect(artifact.endpoints.filter((row) => row.source.kind === 'push').map((row) => row.id).sort()).toEqual([
			'__fabrika.push.inbox',
			'__fabrika.push.subscription',
			'__fabrika.push.worker',
		])
		expect(refusal(application(edited("app: 'notes',", "app: 'notes',\n\tnotifications: false,")))).toEqual([
			'fabrika.contract.ts:7:17 contract notifications is false',
		])
	})

	test('realtime: true is read with the rows of the live connection (ADR-0105); false is refused at its value', () => {
		const page = edited(
			"health: c.health('/healthz'),",
			"health: c.health('/healthz'),\n\tapp: c.spa('/', { dir: 'dist/app', access: { member: true } }),",
		)
		const declared = application(edited("app: 'notes',", "app: 'notes',\n\trealtime: true,", page))
		const tables: Readonly<Record<string, TablePolicyArtifact>> = {
			notes: {
				scope: { mode: 'dimension', dimension: 'note', key: 'id', container: { dimension: 'workspace', column: 'workspace_id' } },
				actions: { read: 'notes.read', insert: null, update: null, delete: null },
				insert: [],
				update: [],
				version: null,
				createdBy: null,
				columns: {},
			},
		}
		const artifact = readContractSource(declared, tables)
		expect(artifact.realtime).toBe(true)
		expect(artifact.endpoints.filter((row) => row.source.kind === 'live').map((row) => row.id).sort()).toEqual([
			'__fabrika.live.renew',
			'__fabrika.live.socket',
		])
		expect(refusal(application(edited("app: 'notes',", "app: 'notes',\n\trealtime: false,")))).toEqual([
			'fabrika.contract.ts:7:12 contract realtime is false',
		])
		expect('realtime' in readContractSource(application(page), tables)).toBe(false)
		// There is nothing to hear of without a table, and nobody to hear of it without a page of a signed-in person.
		expect(() => readContractSource(declared)).toThrow('realtime_needs_spa')
		expect(() => readContractSource(application(edited("app: 'notes',", "app: 'notes',\n\trealtime: true,")), tables)).toThrow('realtime_needs_spa')
	})

	test('rooms and online are read as the compiled contract has them (ADR-0112)', () => {
		const sections = (more = '') =>
			"health: c.health('/healthz'),\n\tapp: c.spa('/', { dir: 'dist/app', access: { member: true } }),\n"
			+ "\trooms: { note: { on: 'note', action: 'notes.read', state: z.strictObject({ typing: z.boolean() }), expires: { typing: 5 }"
			+ `${more} } },\n\tonline: { action: 'notes.read' },`
		const read = (more?: string) =>
			readContractSource(
				application(edited("app: 'notes',", "app: 'notes',\n\trealtime: true,", edited("health: c.health('/healthz'),", sections(more)))),
				{
					notes: {
						scope: { mode: 'dimension', dimension: 'note', key: 'id', container: { dimension: 'workspace', column: 'workspace_id' } },
						actions: { read: 'notes.read', insert: null, update: null, delete: null },
						insert: [],
						update: [],
						version: null,
						createdBy: null,
						columns: {},
					},
				},
			)
		const room = {
			on: 'note',
			action: 'notes.read',
			state: { type: 'object', fields: { typing: { type: 'boolean' } } },
			expires: { typing: 5 },
		}
		expect(read()).toMatchObject({ rooms: { note: room }, online: { action: 'notes.read' } })
		expect(read(", showToExternal: 'active'").rooms).toEqual(JSON.parse(JSON.stringify({ note: { ...room, showToExternal: 'active' } })))
		expect(() => read(", showToExternal: 'always'")).toThrow("showToExternal is 'always'")
		expect(() => read(', shows: true')).toThrow("'shows' is not a field of room 'note'")
		expect(() => readContractSource(application(edited("health: c.health('/healthz'),", "online: { action: 'notes.read', all: true },"))))
			.toThrow("'all' is not a field of online")
		// A mount of that name was one before there were rooms.
		const mounted = readContractSource(application(edited("health: c.health('/healthz'),", "rooms: c.health('/healthz'),")))
		expect([Object.keys(mounted.mounts).includes('rooms'), mounted.rooms]).toEqual([true, undefined])
	})

	test('an e-mail template is refused at the string it is wrong in, and read when it is right', () => {
		const mail = (text: string) =>
			edited("app: 'notes',", `app: 'notes',\n\tmail: { reset: { cs: {\n\t\tsubject: 'Heslo pro {{displayName}}',\n\t\ttext: '${text}',\n\t} } },`)
		expect(refusal(application(mail('Nové heslo: {{link}}')))).toEqual([
			'fabrika.contract.ts:9:9 contract mail.reset.cs: the text names {{link}}, which the reset message does not fill (allowed: {{displayName}}, {{recipient}}, {{actionUrl}}, {{appUrl}}, {{expiry}})',
			'fabrika.contract.ts:9:9 contract mail.reset.cs: the text has no {{actionUrl}}: IAM puts the one-time link there',
		])
		expect(refusal(application(edited("app: 'notes',", "app: 'notes',\n\tmail: { welcome: {} },")))).toEqual([
			"fabrika.contract.ts:7:19 contract 'welcome' is not a field of mail",
		])
		const artifact = readContractSource(application(mail('Nové heslo: {{actionUrl}}')))
		expect(artifact.mail).toEqual({ reset: { cs: { subject: 'Heslo pro {{displayName}}', text: 'Nové heslo: {{actionUrl}}' } } })
	})

	test('an HTML body of an e-mail is refused at its string for anything outside the subset, and read when it is inside', () => {
		const mail = (html: string) =>
			edited(
				"app: 'notes',",
				`app: 'notes',\n\tmail: { reset: { cs: {\n\t\tsubject: 'Heslo pro {{displayName}}',\n\t\ttext: 'Nové heslo: {{actionUrl}}',\n\t\thtml: '${html}',\n\t} } },`,
			)
		expect(refusal(application(mail('<p><a href="{{actionUrl}}">Nové heslo</a></p><img src="https://track.test/p.png">')))).toEqual([
			'fabrika.contract.ts:10:9 contract mail.reset.cs: the HTML has <img>, which an e-mail body may not use (allowed: <a>, <b>, <blockquote>, <br>, <div>, <em>, <h1>, <h2>, <h3>, <hr>, <i>, <li>, <ol>, <p>, <span>, <strong>, <u>, <ul>)',
		])
		expect(refusal(application(mail('<p><a href="https://evil.test">Nové heslo</a></p>')))).toEqual([
			'fabrika.contract.ts:10:9 contract mail.reset.cs: the HTML links somewhere else: a link goes only to {{actionUrl}}, {{appUrl}} or a mailto: address',
		])
		const html = '<p><a href="{{actionUrl}}">Nové heslo</a> · <a href="{{appUrl}}">Portál</a></p>'
		expect(readContractSource(application(mail(html))).mail?.reset?.cs?.html).toBe(html)
	})

	test("a group of a person's agent alone, or of a script and an agent, is read as declared (ADR-0090)", () => {
		for (const callers of [['agent'], ['agent', 'machine']]) {
			const source = edited("callers: ['human']", `callers: [${callers.map((caller) => `'${caller}'`).join(', ')}]`)
			const row = readContractSource(application(source)).endpoints.find((endpoint) => endpoint.id === 'api.get')
			expect(row?.callers.join(', ')).toBe(callers.join(', '))
		}
	})

	test('callers outside the RPC callers, an empty caller list, and an access that mixes two forms', () => {
		expect(refusal(application(edited("callers: ['human']", "callers: ['human', 'link']")))).toEqual([
			"fabrika.contract.ts:11:32 contract 'link' is not a caller of an RPC mount",
		])
		expect(refusal(application(edited("callers: ['human']", 'callers: []')))).toEqual(['fabrika.contract.ts:11:32 contract callers is empty'])
		expect(refusal(application(edited("on: 'note', from: 'id'", "on: 'note', from: 'id', over: 'workspace'")))).toEqual([
			'fabrika.contract.ts:12:81 contract access is not one access form',
		])
	})

	test('a webhook scheme is read as written, for the build to check, and a link without its procedures callback is refused', () => {
		const contract = edited(
			"health: c.health('/healthz'),",
			"hook: c.webhook('/hook', { scheme: 'acme', boundTo: 'app', actions: ['notes.write'], input: Note }),\n"
				+ "\tshared: c.link('/s', { spa: 'dist/s', dimension: 'note', grants: ['notes.read'], issuedBy: 'notes.write', maxDays: 7 }),",
		)
		expect(refusal(application(contract))).toEqual([
			'fabrika.contract.ts:15:10 contract c.link needs procedures as a builder callback',
		])
	})

	test('schema arguments of the wrong type or count, an option the contract does not read, and a check on the wrong schema', () => {
		const schemas = `import { z } from 'zod/v4'

export const Note = z.strictObject({
	a: z.string().min('1'),
	b: z.string().min(1, { abort: true }),
	c: z.string().positive(),
	d: z.number().min(),
	e: z.uuid({ version: 'v9' }),
	f: z.string().includes('x', 'message'),
})
`
		expect(refusal(application(BASE, schemas))).toEqual([
			'src/schemas.ts:4:5 contract .min() takes a number, not a string',
			"src/schemas.ts:5:5 contract 'abort' is not an option the contract reads for .min()",
			'src/schemas.ts:6:5 contract .positive() is not a method of a string schema in the contract subset',
			'src/schemas.ts:7:5 contract .min() takes 1 to 2 arguments, not 0',
			"src/schemas.ts:8:5 contract 'v9' is not a UUID version",
			'src/schemas.ts:9:5 contract .includes() takes its options as an object',
		])
	})

	test('a schema zod itself refuses while building it', () => {
		const schemas = "import { z } from 'zod/v4'\n\nexport const Note = z.strictObject({ id: z.uuid() }).pick({ title: true })\n"
		expect(refusal(application(BASE, schemas))).toEqual(['src/schemas.ts:3:21 contract zod refuses this schema: Unrecognized key: "title"'])
	})

	test('defineTables in the contract graph, and a __proto__ key', () => {
		const tables = "import { defineTables } from '@fabrika/db/tables'\n\nexport const contract = defineTables()({})\n"
		expect(refusal(application(tables))).toEqual(['fabrika.contract.ts:3:25 contract defineTables in the contract graph'])
		expect(refusal(application(edited("app: 'notes',", "app: 'notes',\n\t__proto__: { roles: {} },")))).toEqual([
			'fabrika.contract.ts:7:2 literal a __proto__ key sets the prototype instead of a field',
		])
	})
})

describe('a contract whose schemas are held as data', () => {
	const asData = (text: string): string => text.replaceAll("import { z } from 'zod/v4'", "import { z } from '@fabrika/app/schema'")

	test('reads to the artifact of the same contract written with zod', () => {
		const schemas =
			`${SCHEMAS}export const Status = z.enum(['open', 'done']).describe('state')\nexport const Moved = Note.extend({ status: Status }).pick({ id: true, status: true })\n`
		const contract = edited(
			"import { Note } from './src/schemas'",
			"import { Moved } from './src/schemas'",
			edited('output: Note,', 'output: z.strictObject({ moved: Moved, tags: z.array(z.string().min(1)).nullable() }),'),
		)
		expect(readContractSource(application(asData(contract), asData(schemas)), {})).toEqual(readContractSource(application(contract, schemas), {}))
	})

	test('refuses what the zod contract refuses, in the same words', () => {
		const loose = edited('input: z.strictObject({ id: z.uuid() })', "input: z.strictObject({ id: z.uuid() }).extend({ id: z.string().regex('x') })")
		expect(refusal(application(asData(loose), asData(SCHEMAS)))).toEqual(refusal(application(loose)))
		expect(refusal(application(loose)).length).toBeGreaterThan(0)
	})
})

describe('a schema method on a literal schema const', () => {
	const SCHEMAS_WITH_STATUS = `${SCHEMAS}export const Status = z.enum(['open', 'done'])\n`
	const INPUT = 'z.strictObject({ id: z.uuid(), status: Status.optional(), any: Status.nullable().array() })'
	const withStatus = (input: string): string =>
		edited("import { Note } from './src/schemas'", "import { Note, Status } from './src/schemas'", edited('z.strictObject({ id: z.uuid() })', input))

	test('reads as zod applies it at runtime: .optional(), .nullable() and .array() of an imported schema', () => {
		const Status = z.enum(['open', 'done'])
		const Note = z.strictObject({ id: z.uuid(), title: z.string() })
		const runtime = defineContract({
			app: 'notes',
			dimensions: { workspace: { creator: 'owner' }, note: { in: 'workspace' } },
			actions: { 'notes.read': 'Read notes', 'notes.write': 'Write notes' },
			roles: { owner: { grants: ['notes.read', 'notes.write'], member: { scope: 'workspace', assignableBy: ['owner'] } } },
		}, (c) => ({
			api: c.rpc('/api', { callers: ['human'] }, {
				get: c.query({
					input: z.strictObject({ id: z.uuid(), status: Status.optional(), any: Status.nullable().array() }),
					output: Note,
					access: { action: 'notes.read', on: 'note', from: 'id' },
				}),
			}),
			health: c.health('/healthz'),
		}))
		expect(readContractSource(application(withStatus(INPUT), SCHEMAS_WITH_STATUS), {})).toEqual(compileContract(runtime, {}))
	})

	test('a string check whose order matters is refused at the call that adds it, written out or on an imported const', () => {
		const direct = edited('z.strictObject({ id: z.uuid() })', 'z.strictObject({ id: z.uuid(), link: z.url().max(80) })')
		expect(refusal(application(direct))).toEqual([
			'fabrika.contract.ts:12:62 literal z.url() rewrites the value, so another string check depends on its order',
		])
		const schemas = `${SCHEMAS}export const Url = z.url()\n`
		const imported = edited(
			"import { Note } from './src/schemas'",
			"import { Note, Url } from './src/schemas'",
			edited('z.strictObject({ id: z.uuid() })', 'z.strictObject({ id: z.uuid(), link: Url.max(80) })'),
		)
		expect(refusal(application(imported, schemas))).toEqual([
			'fabrika.contract.ts:12:62 contract z.url() rewrites the value, so another string check depends on its order',
		])
	})

	test('a method outside the subset is refused at its call, and a method on a value that is no schema at the call', () => {
		expect(refusal(application(withStatus('z.strictObject({ id: z.uuid(), status: Status.transform((value) => value) })'), SCHEMAS_WITH_STATUS)))
			.toEqual(["fabrika.contract.ts:12:64 literal '.transform()' makes the schema unserializable"])
		const limits = `${SCHEMAS}export const Status = { max: 3 }\n`
		expect(refusal(application(withStatus('z.strictObject({ id: z.uuid(), status: Status.optional() })'), limits))).toEqual([
			"fabrika.contract.ts:12:64 contract 'Status' is not a schema, so it takes no .optional()",
		])
	})
})

describe('a contract the reader reads but that does not compile fails with the runtime problems', () => {
	test('an option a builder sets itself, a typo in an action, and an option that changes a format', () => {
		const contract = edited(
			"health: c.health('/healthz'),",
			"health: c.health('/healthz'),\n\tsite: c.spa('/', { dir: 'dist', access: { action: 'notes.raed', over: 'workspace' }, prefix: '/x' }),",
		)
		const schemas = "import { z } from 'zod/v4'\n\nexport const Note = z.strictObject({ id: z.uuid({ version: 'v4' }), title: z.string() })\n"
		const runtime = defineContract({
			app: 'notes',
			dimensions: { workspace: { creator: 'owner' }, note: { in: 'workspace' } },
			actions: { 'notes.read': 'Read notes', 'notes.write': 'Write notes' },
			roles: { owner: { grants: ['notes.read', 'notes.write'], member: { scope: 'workspace', assignableBy: ['owner'] } } },
		}, (c) => ({
			api: c.rpc('/api', { callers: ['human'] }, {
				get: c.query({
					input: z.strictObject({ id: z.uuid() }),
					output: z.strictObject({ id: z.uuid({ version: 'v4' }), title: z.string() }),
					access: { action: 'notes.read', on: 'note', from: 'id' },
				}),
			}),
			health: c.health('/healthz'),
		}))
		const problems = (compile: () => unknown): readonly string[] => {
			try {
				compile()
			} catch (error) {
				if (error instanceof ContractError) return error.problems
				throw error
			}
			return []
		}

		expect(problems(() => readContractSource(application(BASE, schemas), {}))).toEqual(problems(() => compileContract(runtime, {})))
		expect(problems(() => readContractSource(application(contract), {}))).toEqual([
			"mount 'site': 'prefix' is set by c.spa itself and cannot be an option; remove it",
			"mount 'site': 'notes.raed' is not an action of the contract — did you mean 'notes.read'?",
		])
	})
})

describe('the checker reports what the reader refuses', () => {
	test('a schema the runtime refuses is a contract finding at the contract, with the allowed form', async () => {
		const schemas = "import { z } from 'zod/v4'\n\nexport const Note = z.strictObject({ id: z.uuid(), title: z.string().regex(/^[a-z]+$/i) })\n"
		const findings = await check({ 'fabrika.contract.ts': BASE, 'src/schemas.ts': schemas })
		expect(findings).toEqual([{
			file: 'fabrika.contract.ts',
			line: 5,
			column: 25,
			severity: 'refusal',
			rule: 'contract',
			message: "mount 'api' procedure 'get' output.title: the pattern /^[a-z]+$/ has flags",
			allowed: 'a pattern without flags',
		}])
	})

	test('an e-mail template without {{actionUrl}} is a contract finding at its text', async () => {
		const contract = edited("app: 'notes',", "app: 'notes',\n\tmail: { invitation: { en: { subject: 'Join {{displayName}}', text: 'Join us.' } } },")
		expect(await check({ 'fabrika.contract.ts': contract, 'src/schemas.ts': SCHEMAS })).toEqual([{
			file: 'fabrika.contract.ts',
			line: 7,
			column: 69,
			severity: 'refusal',
			rule: 'contract',
			message: 'mail.invitation.en: the text has no {{actionUrl}}: IAM puts the one-time link there',
			allowed: "a one-line subject, a text with {{actionUrl}} and an optional HTML body of the e-mail subset, naming only the message's placeholders",
		}])
	})

	test('a contract the reader reads is clean, error messages included', async () => {
		const schemas =
			"import { z } from 'zod/v4'\n\nexport const Note = z.strictObject({ id: z.uuid('bad id'), title: z.string({ error: 'text' }).min(1, { message: 'short' }) })\n"
		expect(await check({ 'fabrika.contract.ts': BASE, 'src/schemas.ts': schemas })).toEqual([])
	})
})

describe('a configuration that can redirect a trusted package is refused', () => {
	const withConfig = (path: string, text: string): ReadonlyMap<string, string> => new Map([...application(BASE), [path, text]])

	test('paths patterns that can match a trusted specifier, in any tsconfig.json, and patterns that cannot', () => {
		expect(refusal(withConfig('tsconfig.json', '{ "compilerOptions": { "paths": { "*": ["./vendor/*"] } } }'))).toEqual([
			"tsconfig.json:1:35 unchecked-import the paths entry '*' can redirect a package the platform trusts by name",
		])
		expect(refusal(withConfig('src/tsconfig.json', '{ "compilerOptions": { "paths": { "@fab*": ["./x/*"] } } }'))).toEqual([
			"src/tsconfig.json:1:35 unchecked-import the paths entry '@fab*' can redirect a package the platform trusts by name",
		])
		expect(refusal(withConfig('tsconfig.json', '{ "compilerOptions": { "paths": { "~/*": ["./src/*"], "zodiac": ["./z.ts"] } } }'))).toEqual([])
	})

	test('an extends the reader cannot follow, a tsconfig that does not parse, and an extended file with paths', () => {
		expect(refusal(withConfig('tsconfig.json', '{ "extends": "@tsconfig/bun" }'))).toEqual([
			"tsconfig.json:1:3 unchecked-import tsconfig.json extends '@tsconfig/bun', a configuration outside what the platform reads",
		])
		expect(refusal(withConfig('tsconfig.json', '{ "extends": "../base.json" }'))).toEqual([
			"tsconfig.json:1:3 unchecked-import tsconfig.json extends '../base.json', which is not a file inside the application",
		])
		expect(refusal(withConfig('tsconfig.json', '{ "compilerOptions": '))).toEqual([
			'tsconfig.json:1:1 unchecked-import tsconfig.json is not JSON with comments, so its import mappings cannot be checked',
		])
		const extended = new Map([
			...withConfig('tsconfig.json', '{\n\t// shared settings\n\t"extends": "./config/base",\n}'),
			['config/base.json', '{ "compilerOptions": { "paths": { "zod/v4": ["../fake.ts"] } } }'],
		])
		expect(refusal(extended)).toEqual([
			"config/base.json:1:35 unchecked-import the paths entry 'zod/v4' can redirect a package the platform trusts by name",
		])
	})

	test('a runtime preload in bunfig.toml; a test preload is not refused', () => {
		expect(refusal(withConfig('bunfig.toml', 'preload = ["./plugin.ts"]\n'))).toEqual([
			'bunfig.toml:1:1 unchecked-import a runtime preload can register a plugin that redirects any import, trusted packages included',
		])
		expect(refusal(withConfig('bunfig.toml', '[test]\npreload = ["./setup.ts"]\n'))).toEqual([])
	})
})

describe('initialization order', () => {
	test('a const used before its declaration is refused even when nothing reads it', () => {
		const contract = edited('export const contract', "const early = { title: late }\nconst late = 'x'\n\nexport const contract")
		expect(refusal(application(contract))).toEqual([
			"fabrika.contract.ts:5:24 literal 'late' is used before its declaration, where the module cannot read it yet",
		])
	})
})

describe("a schema module's type declarations", () => {
	test('a type alias or an interface between consts leaves the contract as it was', () => {
		const typed = SCHEMAS.replace('export const Note', 'export type Id = string\ninterface Row { id: Id }\nexport const Note')
		expect(typed).not.toBe(SCHEMAS)
		expect(readContractSource(application(BASE, typed), {})).toEqual(readContractSource(application(BASE), {}))
	})

	test('an enum, a declare module and an export of a type are still refused where they are', () => {
		expect(refusal(application(BASE, `${SCHEMAS}enum E { A }\n`))).toEqual(['src/schemas.ts:4:1 literal top-level TSEnumDeclaration'])
		expect(refusal(application(BASE, `${SCHEMAS}declare module 'm' {}\n`))).toEqual(['src/schemas.ts:4:1 literal top-level TSModuleDeclaration'])
		expect(refusal(application(BASE, `${SCHEMAS}type T = string\nexport { T }\n`))).toEqual([
			"src/schemas.ts:5:10 literal exports 'T', which is not a const of this module",
		])
	})
})

describe('the resource budget', () => {
	/** `S0 = z.string()`, then each `Si` holds the previous one twice: 2^depth nodes once expanded. */
	const exponential = (depth: number): string => {
		const lines = ["import { z } from 'zod/v4'", '', 'export const S0 = z.string()']
		for (let level = 1; level <= depth; level++) {
			lines.push(`export const S${level} = z.strictObject({ left: S${level - 1}, right: S${level - 1} })`)
		}
		return `${lines.join('\n')}\nexport const Note = S${depth}\n`
	}

	// No clock: the read is synchronous, so a clock fails only once it returns, and expanding depth 30 (2^30 nodes) never does.
	for (const depth of [16, 30]) {
		test(`a schema that doubles at each of ${depth} levels is refused at the level that crosses the budget, unexpanded`, () => {
			const findings = refusal(application(BASE, exponential(depth)))
			expect(findings).toEqual([`src/schemas.ts:18:20 contract the schema expands to 65535 nodes nested 16 deep`])
		})
	}

	test('a schema nested to the limit is read, one level deeper is refused', () => {
		// One const per level, so the syntax stays shallow and only the schema nests.
		const nested = (levels: number): string => {
			const consts = Array.from({ length: levels - 1 }, (_, index) => `const L${index + 1} = z.array(L${index})\n`).join('')
			return `import { z } from 'zod/v4'\n\nconst L0 = z.string()\n${consts}export const Note = L${levels - 1}\n`
		}
		const limit = CONTRACT_LIMITS.schemaDepth
		expect(refusal(application(BASE, nested(limit)))).toEqual([])
		expect(refusal(application(BASE, nested(limit + 1)))).toEqual([
			`src/schemas.ts:${limit + 3}:${`const L${limit} = `.length + 1} contract the schema expands to ${limit + 1} nodes nested ${limit + 1} deep`,
		])
	})

	test('placements that together expand past the budget, though each schema fits', () => {
		// exponential(9) is 1023 nodes, so the 59th placement crosses the budget of 60 000; `get` places it once more.
		const placed = (count: number): string =>
			edited(
				'\t\tget: c.query(',
				`${
					Array.from({ length: count }, (_, index) => `\t\tq${index}: c.query({ output: Note, access: { member: true } }),\n`).join('')
				}\t\tget: c.query(`,
			)
		expect(refusal(application(placed(57), exponential(9)))).toEqual([])
		const findings = refusal(application(placed(70), exponential(9)))
		expect(findings[0]).toBe(`fabrika.contract.ts:70:8 contract the contract's schemas expand to over ${CONTRACT_LIMITS.schemaNodes} nodes`)
	})

	/** The contract importing one more module per body, `src/p<i>.ts`, whose body exports `P<i>`. */
	const importing = (bodies: readonly string[]): ReadonlyMap<string, string> => {
		const imports = bodies.map((_, index) => `import { P${index} } from './src/p${index}'\n`).join('')
		const modules = bodies.map((body, index): [string, string] => [`src/p${index}.ts`, body])
		return new Map([...application(imports + BASE), ...modules])
	}

	/** The contract importing `count` more modules, each a const and a comment of `chars` characters. */
	const padded = (count: number, chars: number): ReadonlyMap<string, string> =>
		importing(Array.from({ length: count }, (_, index) => `export const P${index} = 1\n// ${'x'.repeat(chars)}\n`))

	// A test that parses a full node budget takes seconds on a CI runner and can pass bun's default of 5 s.
	const DENSE_READ_MS = 30_000

	/** `count` modules of one array literal each, `elements` syntax nodes apiece: under the byte limits, dense in nodes. */
	const dense = (count: number, elements: number, declaration: 'const' | 'type'): ReadonlyMap<string, string> =>
		importing(
			Array.from({ length: count }, (_, index) => {
				const literal = `[${'0,'.repeat(elements)}]`
				return declaration === 'const' ? `export const P${index} = ${literal}\n` : `export const P${index} = 1\nexport type D${index} = ${literal}\n`
			}),
		)

	test('source over the former 2 MiB limit reads as the same contract', () => {
		expect(CONTRACT_LIMITS.sourceBytes).toBe(4 * 1024 * 1024)
		expect(readContractSource(padded(6, 400 * 1024))).toEqual(readContractSource(application(BASE)))
	})

	test('source over the byte limit, a module over its own, and syntax nested deeper than the limit', () => {
		const count = Math.floor(CONTRACT_LIMITS.sourceBytes / (CONTRACT_LIMITS.moduleBytes - 1024)) + 1
		expect(refusal(padded(count, CONTRACT_LIMITS.moduleBytes - 1024))).toEqual([
			`src/p${count - 1}.ts:1:1 contract fabrika.contract.ts and its modules are over ${CONTRACT_LIMITS.sourceBytes} bytes`,
		])
		const padding = `// ${'x'.repeat(CONTRACT_LIMITS.moduleBytes)}\n`
		const bytes = new TextEncoder().encode(padding + SCHEMAS).byteLength
		expect(refusal(application(BASE, padding + SCHEMAS))).toEqual([
			`src/schemas.ts:1:1 contract the module is ${bytes} bytes, over ${CONTRACT_LIMITS.moduleBytes} for one module`,
		])
		const deep = `export const Deep = ${'['.repeat(CONTRACT_LIMITS.astDepth)}${']'.repeat(CONTRACT_LIMITS.astDepth)}\n`
		expect(refusal(application(BASE, SCHEMAS + deep))).toEqual([
			`src/schemas.ts:1:1 contract the syntax nests deeper than ${CONTRACT_LIMITS.astDepth} levels`,
		])
	})

	test('modules within the byte limits that hold more syntax nodes than the budget, in the reader and the checker', async () => {
		// One module of `0,` elements under moduleBytes holds fewer nodes than astNodes, so two share the budget.
		const files = dense(2, CONTRACT_LIMITS.astNodes / 2 + 1, 'const')
		const sizes = [...files.values()].map((text) => new TextEncoder().encode(text).byteLength)
		expect(sizes.every((size) => size < CONTRACT_LIMITS.moduleBytes)).toBe(true)
		expect(sizes.reduce((total, size) => total + size, 0)).toBeLessThan(CONTRACT_LIMITS.sourceBytes)
		expect(refusal(files)).toEqual([
			`src/p1.ts:1:1 contract fabrika.contract.ts and its modules hold over ${CONTRACT_LIMITS.astNodes} syntax nodes`,
		])
		const findings = await check(Object.fromEntries(files))
		const budget = findings.filter((finding) => finding.rule === 'contract').map((finding) => `${finding.file} ${finding.message}`)
		expect(budget).toHaveLength(1)
		const held = /^fabrika\.contract\.ts fabrika\.contract\.ts and its modules hold (\d+) syntax nodes, over the budget of (\d+)$/.exec(budget[0] ?? '')
		expect([Number(held?.[1]) > CONTRACT_LIMITS.astNodes, Number(held?.[2])]).toEqual([true, CONTRACT_LIMITS.astNodes])
	}, DENSE_READ_MS)

	test('modules just under the node budget are read', () => {
		expect(readContractSource(dense(2, CONTRACT_LIMITS.astNodes / 2 - 1000, 'const'))).toEqual(readContractSource(application(BASE)))
	}, DENSE_READ_MS)

	test('the checker refuses a tables graph over the budget, as the reader does', async () => {
		const tables = `export const tables = 1\n// ${'x'.repeat(CONTRACT_LIMITS.moduleBytes)}\n`
		const bytes = new TextEncoder().encode(tables).byteLength
		const findings = await check({ 'fabrika.contract.ts': BASE, 'src/schemas.ts': SCHEMAS, 'src/db/tables.ts': tables })
		expect(findings.filter((finding) => finding.rule === 'contract').map((finding) => `${finding.file} ${finding.message}`)).toEqual([
			`src/db/tables.ts the module is ${bytes} bytes, over ${CONTRACT_LIMITS.moduleBytes} for one module`,
		])
		expect(() => readTablesSource(new Map([...application(BASE), ['src/db/tables.ts', tables]]))).toThrow(
			`over ${CONTRACT_LIMITS.moduleBytes} for one module`,
		)
	})

	test('top-level type declarations are not counted against the node budget', () => {
		expect(readContractSource(dense(2, CONTRACT_LIMITS.astNodes / 2 + 1, 'type'))).toEqual(readContractSource(application(BASE)))
	}, DENSE_READ_MS)
})

describe('the reader reads src/db/tables.ts into the policies @fabrika/db parses', () => {
	const SCHEMA_GENERATED = `import type { TypedColumnList } from '@fabrika/db'

export interface DB {
	notes: { id: string; workspace_id: string; title: string }
}

export const columns: TypedColumnList<DB> = { 'notes': { columns: ['id', 'workspace_id', 'title'], foreignKeys: [] } }
`
	const VOCABULARY = `import { defineVocabulary } from '@fabrika/app/contract'

export const vocabulary = defineVocabulary({
	app: 'notes',
	dimensions: { workspace: { creator: 'owner' }, note: { in: 'workspace' } },
	actions: { 'notes.read': 'Read notes', 'notes.write': 'Write notes' },
	roles: { owner: { grants: ['notes.read', 'notes.write'], member: { scope: 'workspace', assignableBy: ['owner'] } } },
})
`
	const TABLES = `import { defineTables } from '@fabrika/db/tables'
import { vocabulary } from '../vocabulary'
import { columns } from './schema.generated'

export const tables = defineTables(vocabulary, columns)({
	notes: {
		scope: { dimension: 'note', in: { column: 'workspace_id' } },
		actions: { read: 'notes.read', insert: 'notes.write' },
		insert: ['title'],
	},
})
`
	const withTables = (tables: string, schema = SCHEMA_GENERATED): ReadonlyMap<string, string> =>
		new Map([...application(BASE), ['src/vocabulary.ts', VOCABULARY], ['src/db/tables.ts', tables], ['src/db/schema.generated.ts', schema]])

	const tableRefusal = (files: ReadonlyMap<string, string>): string[] => {
		try {
			readTablesSource(files)
		} catch (error) {
			if (error instanceof ContractSourceError) {
				return error.findings.map((finding) => `${finding.file}:${finding.line}:${finding.column} ${finding.rule} ${finding.message}`)
			}
			throw error
		}
		return []
	}

	test('the policies of the module land in the artifact, and no tables.ts means no policies', () => {
		const artifact = readContractSource(withTables(TABLES))
		expect(artifact.tables).toEqual({
			notes: {
				scope: { mode: 'dimension', dimension: 'note', key: 'id', container: { dimension: 'workspace', column: 'workspace_id' } },
				actions: { read: 'notes.read', insert: 'notes.write', update: null, delete: null },
				insert: ['title'],
				update: [],
				version: null,
				createdBy: null,
				columns: {},
			},
		})
		expect(readTablesSource(application(BASE))).toEqual({})
	})

	test('defineTables from the browser-safe @fabrika/db/tables reads the same policies', () => {
		const subpath = TABLES.replace("from '@fabrika/db'", "from '@fabrika/db/tables'")
		expect(readTablesSource(withTables(subpath))).toEqual(readTablesSource(withTables(TABLES)))
	})

	test('a policy the runtime refuses is refused from source, at the defineTables call', () => {
		expect(tableRefusal(withTables(TABLES.replace("insert: ['title'],", "insrt: ['title'],")))).toEqual([
			'src/db/tables.ts:5:23 contract notes: the policy: insrt is not a field here (allowed: scope, actions, insert, update, version, createdBy, columns, queue, files, json, confers, when, relationWhen, reveals, readThrough, writeThrough, memberReveals, access, live)',
		])
		expect(tableRefusal(withTables(TABLES.replace("column: 'workspace_id'", "column: 'workspace'")))).toEqual([
			'src/db/tables.ts:5:23 contract notes: scope.in.column names workspace, which is not a column (columns: id, workspace_id, title)',
		])
		expect(
			tableRefusal(
				withTables(TABLES, SCHEMA_GENERATED.replace('foreignKeys: [] }', "foreignKeys: [] }, 'audit': { columns: ['id'], foreignKeys: [] }")),
			),
		).toEqual([
			'src/db/tables.ts:5:23 contract audit: every table needs a policy in tables.ts',
		])
	})

	test('a tables module of another shape, a non-literal and a schema in a policy', () => {
		expect(tableRefusal(withTables(TABLES.replace('export const tables', 'export const policies')))).toEqual([
			"src/db/tables.ts:1:1 contract src/db/tables.ts exports no const 'tables'",
		])
		const allowed = (files: ReadonlyMap<string, string>): unknown[] => {
			try {
				readTablesSource(files)
			} catch (error) {
				if (error instanceof ContractSourceError) return error.findings.map((finding) => finding.allowed)
				throw error
			}
			return []
		}
		expect(allowed(withTables(TABLES.replace('export const tables', 'export const policies')))).toEqual([
			'export const tables = defineTables(vocabulary, columns)({ … })',
		])
		expect(tableRefusal(withTables(TABLES.replace('(vocabulary, columns)({', '(vocabulary, columns, columns)({')))).toEqual([
			"src/db/tables.ts:5:23 contract 'tables' is not one call of defineTables with the vocabulary and the column list, then the policies",
		])
		expect(tableRefusal(withTables(TABLES.replace('(vocabulary, columns)({', '(columns, columns)({')))).toEqual([
			'src/db/tables.ts:5:36 contract the first argument of defineTables is not the vocabulary',
		])
		expect(tableRefusal(withTables(TABLES.replace("insert: ['title'],", 'insert: [`${"title"}`],'))).map((line) => line.split(' ')[1])).toEqual([
			'literal',
		])
		const schema = TABLES.replace(
			"import { columns } from './schema.generated'",
			"import { columns } from './schema.generated'\nimport { z } from 'zod/v4'",
		)
			.replace("insert: ['title'],", 'insert: [z.string()],')
		expect(tableRefusal(withTables(schema))).toEqual(['src/db/tables.ts:10:12 contract a schema in a table policy'])
	})

	test("a JSON column's schema in json is read and checked by the policy parse, and the artifact leaves it out", () => {
		const jsonColumns = SCHEMA_GENERATED.replace('title: string }', 'title: string; meta: unknown }')
			.replace(
				"columns: ['id', 'workspace_id', 'title'], foreignKeys: []",
				"columns: ['id', 'workspace_id', 'title', 'meta'], foreignKeys: [], json: ['meta']",
			)
		const declared = (json: string) =>
			withTables(
				TABLES.replace("import { columns } from './schema.generated'", "import { columns } from './schema.generated'\nimport { z } from 'zod/v4'")
					.replace("insert: ['title'],", `insert: ['title'],\n\t\tjson: ${json},`),
				jsonColumns,
			)
		const plain = readContractSource(withTables(TABLES, jsonColumns))
		expect(readContractSource(declared("{ meta: z.strictObject({ kind: z.enum(['a', 'b']), n: z.number().int() }) }")).tables).toEqual(plain.tables)
		expect(tableRefusal(declared('{ title: z.string() }'))).toEqual([
			'src/db/tables.ts:6:23 contract notes: json names title, which is not a JSON column (jsonb, or JSONB on SQLite; JSON columns: meta)',
		])
		const dataSchema = withTables(
			TABLES.replace(
				"import { columns } from './schema.generated'",
				"import { columns } from './schema.generated'\nimport { z } from '@fabrika/app/schema'",
			)
				.replace("insert: ['title'],", "insert: ['title'],\n\t\tjson: { meta: z.strictObject({ n: z.number() }).optional() },"),
			jsonColumns,
		)
		expect(tableRefusal(dataSchema)).toEqual(["src/db/tables.ts:11:17 contract a schema of @fabrika/app/schema's z in json"])
		// The contract's schema subset holds no Date or transform, so the literal rule refuses one before the parse does.
		expect(tableRefusal(declared('{ meta: z.date() }'))).toEqual(["src/db/tables.ts:11:17 literal 'date' is not in the supported schema subset"])
	})
})
