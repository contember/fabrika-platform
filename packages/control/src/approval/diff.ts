// The conservative classification of an access change (ADR-0050 §3). Pure: it compares the candidate snapshot with the
// environment's active one and answers plain-language lines for the approver. Anything it cannot show to narrow
// access widens it.

import { bodyDeadlineMs } from '@fabrika/app/contract'
import {
	type AccessArtifact,
	type AdmissionRate,
	APP_CALLER_PREFIX,
	type AttachmentShape,
	canonicalizeArtifact,
	canonicalJson,
	CLIENT_CERTIFICATE_FIELDS,
	type ClientCertificateVariables,
	type ColumnPolicyArtifact,
	type CompiledEndpointTable,
	compileEndpointTable,
	type ContractArtifact,
	type CrossOriginForm,
	type DeclaredEgress,
	type DeclaredReach,
	type DimensionArtifact,
	type DimensionValue,
	type EndpointAuthorization,
	type EndpointCache,
	endpointDelegation,
	type EndpointDirectory,
	endpointMembers,
	type EndpointRequirement,
	type EndpointRow,
	type EndpointSession,
	type FileCollectionArtifact,
	type FileKindArtifact,
	type FileShape,
	type FormMountArtifact,
	isAttachmentShape,
	isFileShape,
	isRedirectShape,
	isSchemaOutput,
	JOB_SITE_PREFIX,
	type JobMailer,
	type LiveStreamArtifact,
	type LiveTableArtifact,
	LOCALES,
	MAX_SIGN_OUTS_PER_HOUR,
	type McpToolArtifact,
	MESSAGE_KINDS,
	type MountArtifact,
	type MountCompatibility,
	type NumberShape,
	type OutputShape,
	parseEgressEntry,
	planEndpoint,
	type ProcedureArtifact,
	type ProcedureChallenge,
	PUBLIC_EGRESS,
	READ_ANY,
	type RedirectShape,
	type RelayIssuerArtifact,
	type RelayMountArtifact,
	relaySite,
	type RevealsArtifact,
	type RoleArtifact,
	type RoomArtifact,
	type SchemaShape,
	type ServiceArtifact,
	type SignOutReach,
	type StringShape,
	type TableActionArtifact,
	tableActions,
	type TablePolicyArtifact,
	type TupleShape,
	type UntrustedMarks,
	type WebhookScheme,
} from '@fabrika/auth-core'
import {
	type ChangeAudienceDto,
	type ChangeConsequenceDto,
	type ChangeStatementDto,
	type ChangeSubjectDto,
	type ChangeSubjectKind,
	type DeviationSubjectDto,
	type ReviewReason,
	SURFACE_REACHES,
	type SurfaceNoteTopic,
	type SurfaceReach,
} from '@fabrika/control-contract'
import type { MigrationDataLoss, MigrationDeviation } from '@fabrika/platform-node/sql'
import { type AccessSnapshot, compareText, deviationKey, type SqlStatementEntry } from './snapshot'

/**
 * What one line does to access: `widens` when it can grant access the baseline did not, `narrows` when it can only take
 * access away, `neutral` when it admits no one new and takes nothing away, but changes what the approver should know
 * (a path answered by another endpoint for the same callers, a job a form starts).
 */
export type AccessEffect = 'widens' | 'narrows' | 'neutral'

/**
 * One plain-language line before it is placed: its effect and words. `review: 'closer'` marks a line the approver reads
 * the code behind, not only the line (a step off the paved road, a call anyone sets off, …), and `reason` says which. `environmentOrigins` marks a line that opens an endpoint to the pages on the origins
 * the environment lists (`crossOrigin: 'environment'`): the list is the environment's, not the contract's, so the
 * approval page shows it beside this line.
 */
type Line =
	& {
		readonly effect: AccessEffect
		readonly line: string
		readonly environmentOrigins?: true
		readonly consequence?: ChangeConsequenceDto
		/** The words in a row that already names the endpoint, its route and its audience (`AccessChangeDto.inRow`). */
		readonly inRow?: string
		/** The surface notes of the endpoint the line already says (`AccessChangeDto.states`). */
		readonly states?: SurfaceNoteTopic[]
		/** The SQL statement the line is about (`AccessChangeDto.statement`). */
		readonly statement?: ChangeStatementDto
	}
	& ({ readonly review?: undefined; readonly reason?: undefined } | { readonly review: 'closer'; readonly reason: ReviewReason })

/** A line and the comparison that produced it, a stable code (`endpoint.body-limit`). */
type RuledLine = Line & { readonly rule: string }

/**
 * One line of an access change, placed (ADR-0050 §3): its words, the comparison that produced it and what it is about.
 * An endpoint's line also says who reaches the endpoint. A line is built where its words are, so the two never drift.
 */
export type AccessChange = RuledLine & { readonly subject: ChangeSubjectDto; readonly audience?: ChangeAudienceDto }

/**
 * `none`: no line at all. `no-widening`: lines, none of which widens (they narrow or leave access unchanged).
 * `widening`: a line widens. Whether a run waits is not the outcome: on a protected environment a change with a line
 * that needs closer review waits for a human (`waitsForApproval`), whatever its outcome.
 */
export type AccessOutcome = 'none' | 'no-widening' | 'widening'

export interface AccessClassification {
	readonly outcome: AccessOutcome
	readonly changes: readonly AccessChange[]
}

export function classifyAccess(baseline: AccessSnapshot, candidate: AccessSnapshot): AccessClassification {
	const changes = new Changes()
	compareContracts(changes, baseline.contract, candidate.contract)
	// A changed file that the environment's last succeeded run applied is refused before this (`AppliedMigrationsChanged`):
	// a `changes` line is a file published but never run, as when the deploy that published it failed.
	compareKeyed(changes, 'migration', byName(baseline.migrations), byName(candidate.migrations), {
		added: (name) => `New migration \`${name}\``,
		removed: (name) => `Migration \`${name}\` is removed`,
		changed: (
			name,
			before,
			after,
		) => (before.checksum === after.checksum ? [] : ruled('migration.changed', [widening(`Migration \`${name}\` changes`)])),
	})
	compareDatabaseCode(changes, baseline, candidate)
	compareFileAdoptions(changes, baseline, candidate)
	compareDataLoss(changes, baseline, candidate)
	compareSqlStatements(changes, baseline, candidate)
	compareStorage(changes, baseline, candidate)
	// The candidate's row of an endpoint, or the baseline's for a removed one.
	const rows = new Map([...baseline.contract?.endpoints ?? [], ...candidate.contract?.endpoints ?? []].map((row) => [row.id, row]))
	const list = changes.list.map((change) => withAudience(change, changes.reaching.get(subjectKey(change.subject)), rows))
	return { outcome: list.length === 0 ? 'none' : list.some((change) => change.effect === 'widens') ? 'widening' : 'no-widening', changes: list }
}

/** The lines of a classification, each placed on its subject. Only a ruled line is placed. */
class Changes {
	readonly list: AccessChange[] = []
	/** The audience of each subject whose removal widens, by `subjectKey`: every line of that subject is placed there. */
	readonly reaching = new Map<string, ChangeAudienceDto>()

	add(subject: ChangeSubjectDto, ...changes: readonly RuledLine[]): void {
		this.list.push(...changes.map((change) => ({ ...change, subject })))
	}

	/**
	 * A removal whose paths now reach a more exposed endpoint: its lines, and every other line of its subject, stand with
	 * whoever reaches it now, so one subject is never in two caller groups.
	 */
	addReaching(subject: ChangeSubjectDto, audience: ChangeAudienceDto, ...changes: readonly RuledLine[]): void {
		this.reaching.set(subjectKey(subject), audience)
		this.add(subject, ...changes)
	}
}

const widening = (line: string): Line => ({ effect: 'widens', line })
const neutral = (line: string): Line => ({ effect: 'neutral', line })
const narrowing = (line: string): Line => ({ effect: 'narrows', line })
/** A line the approver reads the code behind; it widens unless it can only take access away. */
const closer = (reason: ReviewReason, line: string, effect: AccessEffect = 'widens'): Line => ({ effect, line, review: 'closer', reason })

/** The browser capabilities a contract opts into in its `csp` section, in the approval's words. */
const CSP_FEATURES = [
	['camera', "use the camera on the application's own origin (`Permissions-Policy: camera=(self)`)"],
	['wasm', "compile WebAssembly in any script they run (`script-src 'wasm-unsafe-eval'`)"],
] as const

/** The lines one comparison produced, under its rule. */
function ruled(rule: string, lines: readonly Line[]): RuledLine[] {
	return lines.map((line) => ({ ...line, rule }))
}

const subjectOf = (kind: ChangeSubjectKind, name: string): ChangeSubjectDto => ({ kind, name })
const subjectKey = (subject: ChangeSubjectDto): string => `${subject.kind}:${subject.name}`

/**
 * An endpoint's route and audience, read from its row: the approval page groups an endpoint's lines by who reaches it.
 * A subject whose removal widens has the audience its paths reach now (`reaching`) instead.
 */
function withAudience(change: AccessChange, reaching: ChangeAudienceDto | undefined, rows: ReadonlyMap<string, EndpointRow>): AccessChange {
	const placed = reaching === undefined ? change : { ...change, audience: reaching }
	const row = change.subject.kind === 'endpoint' ? rows.get(change.subject.name) : undefined
	if (row === undefined) return placed
	// A relay's `PUT`, `PATCH` and `DELETE` stay out: a Control released before them could not read the stored line.
	const method = row.method === 'GET' || row.method === 'POST' ? { method: row.method } : {}
	return { ...placed, subject: { ...change.subject, ...method, path: row.path }, audience: reaching ?? audienceOf(row) }
}

/** Words that follow a subject, as a sentence of their own: `gains caller \`machine\`` → `Gains caller \`machine\``. */
function sentence(rest: string): string {
	return `${rest.charAt(0).toUpperCase()}${rest.slice(1)}`
}

/**
 * The lines a comparison built as `${name} …` from the `name` it handed its builders, each with its words for a row
 * that names the endpoint already (`AccessChangeDto.inRow`). Only a comparison that builds its lines that way calls it,
 * so no other line gets a shorter form nobody wrote; a line that does not start with `name` keeps none.
 */
function named(name: string, lines: readonly RuledLine[]): RuledLine[] {
	const prefix = `${name} `
	return lines.map((
		line,
	) => (line.inRow === undefined && line.line.startsWith(prefix) ? { ...line, inRow: sentence(line.line.slice(prefix.length)) } : line))
}

/** Who reaches a row, in the surface's terms. */
function audienceOf(row: EndpointRow): ChangeAudienceDto {
	const reach = endpointReach(row)
	return {
		reach,
		...(reach === 'link' && row.source.kind === 'mount' ? { mount: row.source.name } : {}),
		requirement: row.requirement === null ? null : requirementPhrase(row.requirement),
		callers: [...row.callers].sort(compareText),
	}
}

/** The most exposed of the rows, the first among equals. */
function mostExposed(rows: readonly EndpointRow[]): EndpointRow | undefined {
	const rank = (row: EndpointRow) => SURFACE_REACHES.indexOf(endpointReach(row))
	return rows.reduce<EndpointRow | undefined>((best, row) => (best === undefined || rank(row) < rank(best) ? row : best), undefined)
}

/**
 * The audience of a removal that widens: the most exposed endpoint its paths reach now, so the approval page places the
 * line with whoever gains access. A removal that does not widen keeps the removed row's.
 */
function wideningAudience(fates: readonly Fate[]): ChangeAudienceDto | undefined {
	const exposed = mostExposed(fates.filter((fate) => fate.effect === 'widens').flatMap((fate) => fate.answering))
	return exposed === undefined ? undefined : audienceOf(exposed)
}

/** Who reaches an endpoint, its most exposed caller: anyone for an anonymous kind, `app` for an `app:<id>` caller. */
export function endpointReach(row: EndpointRow): SurfaceReach {
	if (row.requirement === null) return 'anyone'
	if (row.callers.includes('link')) return 'link'
	if (row.callers.some((caller) => caller.startsWith(APP_CALLER_PREFIX))) return 'app'
	return row.callers.includes('machine') ? 'machine' : 'human'
}

function compareContracts(changes: Changes, before: ContractArtifact | null, after: ContractArtifact | null): void {
	if (before === null && after === null) return
	if (after === null) {
		const app = before === null ? '' : before.app
		changes.add(
			subjectOf('application', app),
			...ruled('application.contract', [widening('The contract is removed: the proxy no longer applies an endpoint table to this application')]),
		)
		return
	}
	const candidate = canonicalizeArtifact(after)
	const baseline = before === null ? emptyArtifact(candidate) : canonicalizeArtifact(before)
	const application = subjectOf('application', candidate.app)
	if (before === null) {
		changes.add(application, ...ruled('application.contract', [widening(`The application becomes the contract application \`${candidate.app}\``)]))
	} else if (baseline.app !== candidate.app) {
		changes.add(
			application,
			...ruled('application.contract', [widening(`The contract's application changes from \`${baseline.app}\` to \`${candidate.app}\``)]),
		)
	}
	changes.add(application, ...presentationChanges(baseline, candidate))
	changes.add(application, ...peopleChanges(baseline, candidate))
	changes.add(application, ...terminalChanges(baseline, candidate))
	changes.add(application, ...notificationsChanges(baseline, candidate))
	changes.add(application, ...realtimeChanges(baseline, candidate))
	changes.add(application, ...presenceChanges(baseline, candidate))
	for (const [name, lines] of liveTableChanges(baseline, candidate)) changes.add(subjectOf('table', name), ...lines)
	changes.add(application, ...databaseChanges(baseline, candidate))
	const mountsShown = compareEndpoints(changes, baseline, candidate)
	changes.add(
		application,
		...ruled(
			'application.reserved-prefix',
			setLines(baseline.reservedPrefixes, candidate.reservedPrefixes, {
				// A reserved prefix restricts which endpoints compete under it, so losing one widens where another takes its paths.
				added: (prefix) => narrowing(`Reserved prefix \`${prefix}\` is added`),
				removed: (prefix) =>
					takesReservedPaths(prefix, candidate)
						? widening(`Reserved prefix \`${prefix}\` is removed`)
						: neutral(`Reserved prefix \`${prefix}\` is removed; no endpoint declared outside it answers its paths`),
			}),
		),
	)
	compareKeyed(changes, 'dimension', record(baseline.dimensions), record(candidate.dimensions), {
		added: (name) => `New dimension \`${name}\``,
		removed: (name) => `Dimension \`${name}\` is removed`,
		changed: dimensionChanges,
	})
	for (const [name, dimension] of Object.entries(candidate.dimensions)) {
		if (!Object.hasOwn(baseline.dimensions, name)) {
			changes.add(
				subjectOf('dimension', name),
				...directoryChange(name, undefined, dimension.directory),
				...valuesChange(name, undefined, dimension.values),
			)
		}
	}
	for (const name of union(opaqueRoots(baseline), opaqueRoots(candidate))) {
		changes.add(subjectOf('dimension', name), ...opaqueRootChange(name, baseline, candidate))
	}
	compareKeyed(changes, 'action', record(baseline.actions), record(candidate.actions), {
		added: (name) =>
			`New action \`${name}\`${candidate.relationActions?.includes(name) === true ? ', held through a relation only' : ''}${
				candidate.consentActions?.includes(name) === true ? ', which an agent holds only when a person allows it by name' : ''
			}`,
		removed: (name) => `Action \`${name}\` is removed`,
		// The words of a marked action are what a person consents to on IAM's page.
		changed: (name, before, after) =>
			candidate.consentActions?.includes(name) !== true || before === after
				? []
				: ruled('action.label', [neutral(`Action \`${name}\`, which a person allows by name, is now labelled ${quoted(after)}, not ${quoted(before)}`)]),
	})
	for (const [name, line] of heldChanges(baseline, candidate)) {
		changes.add(subjectOf('action', name), ...ruled('action.held', [line]))
	}
	for (const [name, line] of consentChanges(baseline, candidate)) {
		changes.add(subjectOf('action', name), ...ruled('action.consent', [line]))
	}
	compareKeyed(changes, 'role', record(baseline.roles), record(candidate.roles), {
		added: (name, role) => `New role \`${name}\` with ${listOf(role.grants, 'no actions')}`,
		removed: (name) => `Role \`${name}\` is removed`,
		changed: roleChanges,
	})
	for (const [name, role] of Object.entries(candidate.roles)) {
		if (!Object.hasOwn(baseline.roles, name)) {
			changes.add(subjectOf('role', name), ...externalChange(name, undefined, role.external), ...viaChanges(name, undefined, role.via))
		}
	}
	changes.add(application, ...relationChanges(baseline.relations, candidate.relations))
	compareKeyed(changes, 'mount', record(baseline.mounts), record(candidate.mounts), {
		added: (name, mount) => `New ${mount.kind} mount \`${name}\`${mountPhrase(mount)}`,
		removed: (name) => (mountsShown.has(name) ? [] : `Mount \`${name}\` is removed`),
		changed: mountChanges,
	})
	for (const [name, mount] of Object.entries(candidate.mounts)) {
		if (mount.kind === 'relay' && !Object.hasOwn(baseline.mounts, name)) {
			changes.add(subjectOf('mount', name), ...issuerChanges(name, {}, mount.issuers ?? {}))
		}
	}
	compareKeyed(changes, 'file-collection', record(baseline.files), record(candidate.files), {
		added: (name, files) => `New file collection \`${name}\`${files.link === false ? '' : `, reachable through ${linkReach(files.link)}`}`,
		removed: (name) => `File collection \`${name}\` is removed`,
		changed: fileChanges,
	})
	// A file kind adds no authority of its own: who writes and reads its files is the reach of the columns that hold them.
	compareKeyed(changes, 'file-kind', record(baseline.fileKinds ?? {}), record(candidate.fileKinds ?? {}), {
		added: (name, kind) => neutral(`New file kind \`${name}\`: ${fileKindPhrase(kind)}`),
		removed: (name) => `File kind \`${name}\` is removed`,
		changed: fileKindChanges,
	})
	compareKeyed(changes, 'job', record(baseline.jobs), record(candidate.jobs), {
		added: (name, job) => `New job \`${name}\` with ${listOf(job.actions, 'no actions')}, running at most ${seconds(job.timeoutMs)}`,
		removed: (name) => `Job \`${name}\` is removed`,
		changed: (name, from, to) => [
			...ruled('job.actions', setChanges(`Job \`${name}\``, from.actions, to.actions, 'gains action', 'loses action')),
			...ruled('job.scope', valueChange(`Job \`${name}\` scope`, from.scope, to.scope)),
			...ruled('job.time-limit', timeLimitChange(`Job \`${name}\``, from.timeoutMs, to.timeoutMs)),
		],
	})
	for (const [name, action] of relationOnlyHolds(candidate)) {
		if (relationOnlyHolds(baseline).some(([job, held]) => job === name && held === action)) continue
		changes.add(
			subjectOf('job', name),
			...ruled('job.relation-action', [
				widening(`Job \`${name}\` holds the relation-only action \`${action}\`: it runs without a person, so it reaches the rows of everyone`),
			]),
		)
	}
	compareKeyed(changes, 'export', record(baseline.exports), record(candidate.exports), {
		added: (name, declaration) => `New export \`${name}\` for ${listOf(declaration.consumers, 'no consumers')}${ownedExport(candidate)}`,
		removed: (name) => `Export \`${name}\` is removed`,
		changed: (name, from, to) => [
			...ruled('export.consumers', setChanges(`Export \`${name}\``, from.consumers, to.consumers, 'gains consumer', 'loses consumer')),
			...ruled('export.audience', valueChange(`Export \`${name}\` audience`, from.audience, to.audience)),
			...ruled('export.version', valueChange(`Export \`${name}\` version`, from.version, to.version)),
		],
	})
	compareKeyed(changes, 'import', record(baseline.imports), record(candidate.imports), {
		added: (name, declaration) => `New import \`${name}\` of \`${declaration.app}\`'s export \`${declaration.export}\``,
		removed: (name) => `Import \`${name}\` is removed`,
		changed: (name, from, to) => [
			...ruled('import.procedures', setChanges(`Import \`${name}\``, from.procedures, to.procedures, 'gains procedure', 'loses procedure')),
			...ruled('import.used-by', setChanges(`Import \`${name}\``, from.usedBy, to.usedBy, 'is used by', 'is no longer used by')),
			...ruled(
				'import.declaration',
				valueChange(`Import \`${name}\``, { ...from, procedures: [], usedBy: [], timeoutMs: null }, {
					...to,
					procedures: [],
					usedBy: [],
					timeoutMs: null,
				}),
			),
		],
	})
	for (const directive of ['connectSrc', 'imgSrc', 'frameAncestors', 'scriptSrc', 'frameSrc', 'styleSrc', 'fontSrc', 'workerSrc'] as const) {
		changes.add(
			subjectOf('csp', directive),
			...ruled(
				'csp.source',
				setLines(
					(baseline.csp[directive] ?? []).map((source) => source.origin),
					(candidate.csp[directive] ?? []).map((source) => source.origin),
					{
						added: (origin) => widening(`CSP \`${directive}\` allows \`${origin}\``),
						removed: (origin) => narrowing(`CSP \`${directive}\` no longer allows \`${origin}\``),
					},
				),
			),
		)
	}
	for (const [feature, what] of CSP_FEATURES) {
		const before = baseline.csp[feature]
		const after = candidate.csp[feature]
		const lines = before === undefined && after !== undefined
			? [widening(`The pages may ${what}, for ${shown(JSON.stringify(after.purpose))}`)]
			: before !== undefined && after === undefined
			? [narrowing(`The pages may no longer ${what}`)]
			: []
		changes.add(subjectOf('csp', feature), ...ruled('csp.feature', lines))
	}
	compareKeyed(changes, 'table', record(baseline.tables), record(candidate.tables), {
		added: (name, table) => newTableLine(name, table),
		removed: (name) => `Table policy \`${name}\` is removed`,
		changed: tableChanges,
	})
	for (const [name, table] of Object.entries(candidate.tables)) {
		const before = Object.hasOwn(baseline.tables, name) ? baseline.tables[name] : undefined
		const shown = new Set(before === undefined ? [] : fileColumnLines(name, before).map((change) => change.line))
		changes.add(subjectOf('table', name), ...ruled('table.file-writers', fileColumnLines(name, table).filter((change) => !shown.has(change.line))))
		if (before === undefined) {
			changes.add(
				subjectOf('table', name),
				...ruled('table.confers', confersChanges(name, undefined, table.confers)),
				...ruled('table.when', whenChanges(name, undefined, table.when)),
				...ruled('table.relation-when', relationWhenChanges(name, undefined, table.relationWhen)),
				...ruled('table.reveals', revealsChanges(name, undefined, table.reveals)),
				...ruled('table.read-through', readThroughChanges(name, undefined, table.readThrough)),
				...ruled('table.write-through', writeThroughChanges(name, table.readThrough, undefined, table.writeThrough)),
				...ruled('table.member-reveals', memberRevealsChanges(name, table.readThrough, undefined, table.memberReveals)),
				...ruled('table.access', accessChanges(name, undefined, table.access)),
			)
		}
	}
	compareKeyed(changes, 'token', record(baseline.tokens ?? {}), record(candidate.tokens ?? {}), {
		added: (name, purpose) => `New token purpose \`${name}\`, a token of it valid up to ${purpose.maxDays} days`,
		removed: (name) => `Token purpose \`${name}\` is removed`,
		changed: (name, from, to) => [
			...ruled(
				'token.lifetime',
				from.maxDays === to.maxDays
					? []
					: [(to.maxDays > from.maxDays ? widening : narrowing)(`Token purpose \`${name}\` lifetime changes from ${from.maxDays} to ${to.maxDays} days`)],
			),
			...ruled('token.claims', schemaChanges({ endpoint: `Token purpose \`${name}\` claims`, side: 'input', path: '' }, from.claims, to.claims)),
		],
	})
	compareServices(changes, baseline.services ?? {}, candidate.services ?? {})
	compareDeclared(changes, application, baseline.declared, candidate.declared, new Set([...relaySites(baseline), ...relaySites(candidate)]))
	compareProcedures(changes, baseline, candidate)
	compareTools(changes, baseline, candidate)
	compareDirectories(changes, baseline, candidate)
}

// ── Private services ────────────────────────────────────────────────────────────────────────────

/**
 * The private services the application runs (ADR-0097 §8). An image is code no check reads, so a new service, another
 * image, port, size or instance cap is a `service` line, which a person approves on a protected environment; a new
 * origin one calls is a step off the paved road, as a site's is. A removed service narrows.
 */
function compareServices(
	changes: Changes,
	before: Readonly<Record<string, ServiceArtifact>>,
	after: Readonly<Record<string, ServiceArtifact>>,
): void {
	for (const name of union(Object.keys(before), Object.keys(after))) {
		const from = Object.hasOwn(before, name) ? before[name] : undefined
		const to = Object.hasOwn(after, name) ? after[name] : undefined
		const subject = subjectOf('service', name)
		const service = `Service \`${name}\``
		if (to === undefined) {
			if (from !== undefined) changes.add(subject, ...ruled('service.removed', [narrowing(`${service} is removed`)]))
			continue
		}
		const lines: RuledLine[] = from === undefined
			? ruled('service.added', [
				closer(
					'service',
					`New service \`${name}\` runs image \`${to.image}\`, served on port ${to.port}, ${sizePhrase(to)}, at most ${
						instances(to.maxInstances)
					} at once, with no internet access but the origins it lists`,
				),
			])
			: [
				...ruled(
					'service.image',
					from.image === to.image ? [] : [closer('service', `${service} runs image \`${to.image}\` instead of \`${from.image}\``)],
				),
				...ruled(
					'service.port',
					from.port === to.port ? [] : [closer('service', `${service} is served on port ${to.port} instead of ${from.port}`, 'neutral')],
				),
				...ruled('service.size', serviceSizeChanges(service, from, to)),
				...ruled('service.instances', serviceInstancesChange(service, from.maxInstances, to.maxInstances)),
			]
		const egress = ruled(
			'service.egress',
			setLines(from?.egress ?? [], to.egress, {
				added: (origin) => closer('off-road', `${service} calls ${origin}: whatever the application sends the service may go there`),
				removed: (origin) => narrowing(`${service} no longer calls ${origin}`),
			}),
		)
		changes.add(subject, ...lines, ...egress)
	}
}

/** `on the provider's smallest size`, or `with at least 0.5 vCPU and 4096 MiB of memory`. */
function sizePhrase(service: ServiceArtifact): string {
	const parts = [
		...(service.vcpu === null ? [] : [`${service.vcpu} vCPU`]),
		...(service.memoryMib === null ? [] : [`${service.memoryMib} MiB of memory`]),
	]
	return parts.length === 0 ? "on the provider's smallest size" : `with at least ${parts.join(' and ')}`
}

function instances(count: number): string {
	return `${count} instance${count === 1 ? '' : 's'}`
}

/** A changed vCPU or memory floor: more widens, less narrows, one of each is neither; unset is the provider's smallest. */
function serviceSizeChanges(service: string, from: ServiceArtifact, to: ServiceArtifact): Line[] {
	if (from.vcpu === to.vcpu && from.memoryMib === to.memoryMib) return []
	const vcpu = Math.sign((to.vcpu ?? 0) - (from.vcpu ?? 0))
	const memory = Math.sign((to.memoryMib ?? 0) - (from.memoryMib ?? 0))
	const effect = vcpu >= 0 && memory >= 0 ? 'widens' : vcpu <= 0 && memory <= 0 ? 'narrows' : 'neutral'
	return [closer('service', `${service} runs ${sizePhrase(to)}, before ${sizePhrase(from)}`, effect)]
}

/** A changed instance cap: a higher one widens what the service may spend, a lower one narrows it. */
function serviceInstancesChange(service: string, from: number, to: number): Line[] {
	if (from === to) return []
	return [closer('service', `${service} runs at most ${instances(to)} at once instead of ${from}`, to > from ? 'widens' : 'narrows')]
}

// ── Procedure admission and limits ──────────────────────────────────────────────────────────────

/**
 * Each procedure's admission and time limit (ADR-0050): a procedure whose rules the baseline does not record (a new one,
 * or every one of an older release's contract) is shown with its effective values; a changed bound widens when it
 * admits more or runs longer, and narrows otherwise.
 */
function compareProcedures(changes: Changes, baseline: ContractArtifact, candidate: ContractArtifact): void {
	const before = baseline.procedures ?? {}
	for (const [id, rules] of Object.entries(candidate.procedures ?? {})) {
		const row = candidate.endpoints.find((endpoint) => endpoint.id === id)
		const from = Object.hasOwn(before, id) ? before[id] : undefined
		const subject = subjectOf('endpoint', id)
		const name = `\`${id}\``
		if (from === undefined) {
			changes.add(
				subject,
				...named(name, [
					...ruled('procedure.admission', [{
						...neutral(`${name} admits ${ratePhrase(rules.rate)}${challengePhrase(rules.challenge)}; it ${runPhrase(row, rules.timeoutMs)}`),
						states: ['guards', 'limits'],
					}]),
					...ruled('procedure.get-mutation', rules.changesStateOnGet === true ? [closer('get-mutation', stateOnGet(name))] : []),
				]),
			)
			continue
		}
		changes.add(subject, ...named(name, procedureChanges(name, from, rules)))
	}
}

/**
 * The procedures an agent calls as MCP tools (ADR-0109). Whoever holds the endpoint's action reaches the same data with
 * or without the tool, but a tool hands its answers to the model of whichever client the person works in, so a new one
 * widens. Its description is what that model reads, so the line holds all of it, never a shortened form.
 *
 * What leaves the application for somebody else's model is a step off the paved road, as an origin a site calls is
 * (`egress`), so a new tool and every change of what a model reads of one need closer review, a change that widens nothing
 * too: a protected environment waits for them. The reason stands on the stored line, which a Control released before the
 * tools reads the same way.
 *
 * No line of a tool has `states`: a stored line outlives a rollback of Control, and the parser of the release before
 * refuses a topic it does not know, with the whole list of approvals. The page tells by the rule instead.
 */
function compareTools(changes: Changes, baseline: ContractArtifact, candidate: ContractArtifact): void {
	const before = baseline.mcpTools ?? {}
	const after = candidate.mcpTools ?? {}
	for (const id of union(Object.keys(before), Object.keys(after))) {
		const from = Object.hasOwn(before, id) ? before[id] : undefined
		const to = Object.hasOwn(after, id) ? after[id] : undefined
		const name = `Endpoint \`${id}\``
		const lines = to === undefined
			? from === undefined ? [] : [narrowing(`${name} is no longer the tool \`${from.name}\` for agents`)]
			: from === undefined
			? [closer('off-road', `${name} becomes callable by agents as the tool \`${to.name}\`${toolPhrase(candidate, id, to)}`)]
			: toolChanges(name, from, to, inputPhrase(baseline, id), inputPhrase(candidate, id))
		changes.add(subjectOf('endpoint', id), ...named(name, ruled('endpoint.tool', lines)))
	}
}

function toolChanges(name: string, from: McpToolArtifact, to: McpToolArtifact, inputBefore: string, inputAfter: string): Line[] {
	const lines: string[] = []
	if (from.name !== to.name) lines.push(`${name} is called by agents as the tool \`${to.name}\` instead of \`${from.name}\``)
	if (from.description !== to.description) {
		lines.push(`${name} describes its tool to a model as ${quoted(to.description)} instead of ${quoted(from.description)}`)
	}
	if (inputBefore !== inputAfter) lines.push(`${name} tells a model that its tool ${inputAfter}`)
	if (hintPhrase(from) !== hintPhrase(to)) lines.push(`${name} says of its tool that it ${hintPhrase(to)}`)
	if (untrustedPhrase(from.untrusted) !== untrustedPhrase(to.untrusted)) {
		lines.push(`${name} ${untrustedPhrase(to.untrusted)} in its tool's results`)
	}
	return lines.map((line) => closer('off-road', line, 'neutral'))
}

/**
 * `, which only reads and takes \`task\`. It is described to a model as "…"`, with the texts its results label and what it
 * calls outside the application, which no hint says.
 */
export function toolPhrase(contract: ContractArtifact, id: string, tool: McpToolArtifact): string {
	const reach = contract.declared?.[id]
	const calls = [
		...(reach?.egress === undefined ? [] : reach.egress === PUBLIC_EGRESS ? ['any public host'] : reach.egress.map((origin) => `\`${origin}\``)),
		...(reach?.services ?? []).map((service) => `service \`${service}\``),
	]
	const parts = [
		hintPhrase(tool),
		inputPhrase(contract, id),
		...(calls.length === 0 ? [] : [`calls ${andList(calls)}`]),
		...(tool.untrusted === undefined ? [] : [untrustedPhrase(tool.untrusted)]),
	]
	return `, which ${parts.slice(0, -1).join(', ')}${parts.length > 2 ? ',' : ''} and ${parts.at(-1)}. It is described to a model as ${
		quoted(tool.description)
	}`
}

/**
 * What the tool says it does to data. Nothing checks what a mutation says of itself, so the line gives it as its author's
 * word. A client may ask its person before a destructive call; no hint decides anything.
 */
function hintPhrase(tool: McpToolArtifact): string {
	if (tool.destructive === undefined) return 'only reads'
	const said = [
		...(tool.destructive ? [] : ['overwrites and removes nothing']),
		...(tool.idempotent === true ? ['does the same again when repeated'] : []),
	]
	return `${tool.destructive ? 'may overwrite or remove data' : 'changes data'}${
		said.length === 0 ? '' : ` (its author says that it ${said.join(' and ')})`
	}`
}

/** `takes \`task\` and \`state\` (one of "done", "open")`: every name and text of the input that its author wrote and a model reads. */
function inputPhrase(contract: ContractArtifact, id: string): string {
	const input = contract.endpoints.find((row) => row.id === id)?.input ?? null
	const places = new Map<string, Set<string>>()
	if (input !== null) inputPlaces(input, '', places)
	// In order of their paths, as the marks are.
	const texts = [...places].sort(([a], [b]) => compareText(a, b)).map(([path, rules]) => {
		const place = path === '' ? 'one value' : `\`${path}\``
		return rules.size === 0 ? place : `${place} (${[...rules].join('; ')})`
	})
	return texts.length === 0 ? 'takes no input' : `takes ${andList(texts)}`
}

/** The texts the author wrote at each place of an input: a length, a range and a format are the platform's own words. */
function inputPlaces(shape: SchemaShape, path: string, places: Map<string, Set<string>>): void {
	const says = (...rules: readonly string[]) => {
		const held = places.get(path) ?? new Set<string>()
		for (const rule of rules) held.add(rule)
		places.set(path, held)
	}
	switch (shape.type) {
		case 'object':
			for (const [name, field] of Object.entries(shape.fields)) inputPlaces(field, fieldPath(path, name), places)
			if (path !== '' && Object.keys(shape.fields).length === 0) says()
			return
		case 'array':
			return inputPlaces(shape.items, `${path}[]`, places)
		case 'tuple':
			shape.items.forEach((item, position) => inputPlaces(item, `${path}[${position}]`, places))
			if (shape.rest !== null) inputPlaces(shape.rest, `${path}[${shape.items.length}...]`, places)
			return
		case 'record':
			inputPlaces(shape.key, `${path}.<key>`, places)
			return inputPlaces(shape.value, `${path}.*`, places)
		case 'optional':
		case 'nullable':
			return inputPlaces(shape.inner, path, places)
		case 'union':
			for (const option of shape.options) inputPlaces(option, path, places)
			return
		case 'enum':
			return says(`one of ${shape.values.map(quoted).join(', ')}`)
		case 'literal':
			return says(`one of ${quoted(shape.value)}`)
		case 'string':
			return says(
				...(shape.pattern === null ? [] : [`matches ${quoted(shape.pattern)}`]),
				...(shape.startsWith === null ? [] : [`starts with ${quoted(shape.startsWith)}`]),
				...(shape.endsWith === null ? [] : [`ends with ${quoted(shape.endsWith)}`]),
				...(shape.includes === null ? [] : [`contains ${quoted(shape.includes)}`]),
			)
		default:
			return says()
	}
}

/** A field's path under another; a name that is no identifier stands in brackets, so two paths never read alike. */
function fieldPath(path: string, name: string): string {
	if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return `${path}[${quoted(name)}]`
	return path === '' ? name : `${path}.${name}`
}

function untrustedPhrase(marks: UntrustedMarks | undefined): string {
	// In order of their paths: the order an output declares its fields in says nothing.
	const places = marks === undefined ? [] : untrustedPlaces(marks, '').sort(compareText)
	return places.length === 0 ? 'labels no text as written by outsiders' : `labels ${andList(places)} as written by outsiders`
}

/** `\`items[].brief\` (email)` for each marked text; the whole answer has no path. Two places never read alike. */
function untrustedPlaces(marks: UntrustedMarks, path: string): string[] {
	const elements = marks.elements ?? []
	return [
		...(marks.source === undefined ? [] : [`${path === '' ? 'its whole answer' : `\`${path}\``} (${marks.source})`]),
		...Object.entries(marks.fields ?? {}).flatMap(([name, inner]) => untrustedPlaces(inner, fieldPath(path, name))),
		...elements.flatMap((inner, position) => (inner === null ? [] : untrustedPlaces(inner, `${path}[${position}]`))),
		...(marks.items === undefined ? [] : untrustedPlaces(marks.items, elements.length === 0 ? `${path}[]` : `${path}[${elements.length}...]`)),
		...(marks.values === undefined ? [] : untrustedPlaces(marks.values, path === '' ? '*' : `${path}.*`)),
	]
}

/**
 * A text, or another literal, in full, its line breaks, quotes and backticks escaped, so it cannot pass for the words around it nor for a name
 * the dashboard sets as code.
 */
function quoted(value: string | number | boolean | null): string {
	return JSON.stringify(value).replaceAll('`', '\\`')
}

const BUCKETS = [
	['perClient', 'per client'],
	['perCaller', 'per caller'],
	['perEndpoint', 'in all'],
	['bytesPerHour', 'bytes per hour'],
] as const

/**
 * A procedure's buckets as bounds, `at most 10 calls a minute per client`: the approval's line and the environment's
 * surface say them alike.
 */
export function bucketBounds(rate: AdmissionRate): string[] {
	return BUCKETS.flatMap(([bucket, words]) => {
		const value = rate[bucket]
		if (value === null) return []
		if (bucket === 'bytesPerHour') return [`at most ${value} bytes an hour`]
		// On Zerops the proxy sees the balancer, not the visitor, until its range is trusted: every visitor is one client.
		return [`at most ${value} calls a minute ${words}${bucket === 'perClient' ? ' (one client on Zerops)' : ''}`]
	})
}

/** `at most 10 calls a minute per client and at most 100 calls a minute in all`, or `any number of calls`. */
function ratePhrase(rate: AdmissionRate): string {
	const bounds = bucketBounds(rate)
	return bounds.length === 0 ? 'any number of calls' : andList(bounds)
}

function challengePhrase(challenge: ProcedureChallenge | null): string {
	if (challenge === null) return ''
	// The work and the lifetime are what an ALTCHA challenge costs a visitor and how long a solution may be used.
	return challenge.provider === 'altcha'
		? `, after an altcha challenge of ${challenge.cost} iterations per attempt, solvable within ${seconds(challenge.maxAgeMs)}`
		: `, after a ${challenge.provider} challenge`
}

/**
 * How long a call may take: the body's deadline, which the runtime derives from its limit, then the handler's time
 * limit, which starts after the last byte. The deadline is the platform's own release's. Procedures start at 0.7, and a
 * test fails once a bundled release from 0.7 on derives it otherwise; that release is then read with its own (ADR-0062).
 */
export function runPhrase(row: EndpointRow | undefined, timeoutMs: number): string {
	const limit = row?.admission?.maxBytes ?? null
	const runs = `runs at most ${seconds(timeoutMs)}`
	return limit === null ? runs : `waits at most ${seconds(bodyDeadlineMs(limit))} for a body of at most ${bytes(limit)}, then ${runs}`
}

export function seconds(ms: number): string {
	return ms % 1000 === 0 ? `${ms / 1000} s` : `${ms} ms`
}

/** A longer time limit widens: the site holds its connection, its lease or its claim longer. */
function timeLimitChange(name: string, before: number, after: number): Line[] {
	if (before === after) return []
	return [(after > before ? widening : narrowing)(`${name} time limit changes from ${seconds(before)} to ${seconds(after)}`)]
}

function procedureChanges(name: string, from: ProcedureArtifact, to: ProcedureArtifact): RuledLine[] {
	const buckets = BUCKETS.flatMap(([bucket, words]): Line[] => {
		const before = from.rate[bucket]
		const after = to.rate[bucket]
		if (before === after) return []
		// A bucket removed or raised admits more calls.
		const more = after === null || (before !== null && after > before)
		return [(more ? widening : narrowing)(`${name} bucket ${words} changes from ${before ?? 'none'} to ${after ?? 'none'}`)]
	})
	const challenge = canonicalJson(from.challenge) === canonicalJson(to.challenge)
		? []
		: to.challenge === null
		? [widening(`${name} no longer asks for a challenge`)]
		: from.challenge === null
		? [narrowing(`${name} asks for a ${to.challenge.provider} challenge`)]
		: valueChange(`${name} challenge`, from.challenge, to.challenge)
	const time = timeLimitChange(name, from.timeoutMs, to.timeoutMs)
	const query = schemaChanges({ endpoint: `${name} URL query`, side: 'input', path: '' }, from.query ?? null, to.query ?? null)
	const onGet = from.changesStateOnGet === to.changesStateOnGet
		? []
		: to.changesStateOnGet === true
		? [closer('get-mutation', stateOnGet(name))]
		: [narrowing(`${name} no longer changes state on GET`)]
	return [
		...ruled('procedure.bucket', buckets),
		...ruled('procedure.challenge', challenge),
		...ruled('procedure.time-limit', time),
		...ruled('procedure.query', query),
		...ruled('procedure.get-mutation', onGet),
	]
}

/** What a public mutation served on `GET` means: whoever follows its URL, a mail client's link scanner too, changes state. */
function stateOnGet(name: string): string {
	return `${name} changes state on GET; link scanners may trigger it`
}

// ── Member directories ──────────────────────────────────────────────────────────────────────────

type Directories = Readonly<Record<string, EndpointDirectory>>

/**
 * The directory reach of the baseline: what it records, or, for an artifact compiled before it recorded any, the one
 * reach the runtime gave then: `list()` of an endpoint whose action is its own dimension's `members.list`.
 */
function baselineDirectories(artifact: ContractArtifact): Directories {
	if (artifact.directories !== undefined) return artifact.directories
	const implied: Record<string, EndpointDirectory> = {}
	for (const row of artifact.endpoints) {
		if (row.requirement?.kind === 'action' && row.requirement.access.form !== 'app' && endpointMembers(artifact, row) === 'list') {
			implied[row.id] = { dimension: row.requirement.access.dimension, lists: true }
		}
	}
	return implied
}

/**
 * The member directory each endpoint may read through `ctx.members`: the runtime grants it by the endpoint's access
 * form alone, so the line says what the handler can do, not what it does. A new reach widens: an endpoint that looks a
 * member up learns whether a person it names is a member, one that lists learns them all; where the dimension shows
 * labels, the approver reads the code behind it, because a label spells an email address. A removed reach narrows.
 *
 * A reach the approved baseline already gives another endpoint shows no one anything new: IAM answers a directory by the
 * action held live on the dimension's value (the dimension's `members.list` for a list, the endpoint's own action among
 * the dimension's lookups for one member), so an endpoint of the same action, reaching the same directory as far, for
 * the same callers, adds a handler but no person who learns who the members are. Such a line is neutral; it names the
 * endpoint that already reached the directory. The endpoint's own lines (a new endpoint, a changed requirement) still
 * widen as they always do.
 *
 * Who is checked is every caller kind the endpoint admits, its own approved row counted among the peers: an endpoint
 * that keeps its reach but gains a caller kind no approved endpoint of that reach admitted widens too, naming the kinds,
 * because a caller of that kind learns of members it could not before.
 */
function compareDirectories(changes: Changes, baseline: ContractArtifact, candidate: ContractArtifact): void {
	const before = baselineDirectories(baseline)
	const after = candidate.directories ?? {}
	const reachAfter = (id: string): EndpointDirectory | undefined => (Object.hasOwn(after, id) ? after[id] : undefined)
	const reachOf = (reach: EndpointDirectory): string =>
		reach.lists ? `can list the members of \`${reach.dimension}\`` : `can look up one member of \`${reach.dimension}\``
	const candidateRows = endpointMap(candidate.endpoints)
	for (const endpoint of union(Object.keys(before), Object.keys(after))) {
		const from = before[endpoint]
		const to = after[endpoint]
		const place = (line: Line, rest: string) =>
			changes.add(subjectOf('endpoint', endpoint), ...ruled('endpoint.directory', [{ ...line, inRow: sentence(rest) }]))
		const say = (rest: string) => `Endpoint \`${endpoint}\` ${rest}`
		if (to === undefined) {
			const rest = `no longer reads the members of \`${from?.dimension ?? ''}\``
			if (from !== undefined) place(narrowing(say(rest)), rest)
			continue
		}
		const row = candidateRows.get(endpoint)
		const peers = row === undefined ? [] : approvedPeers(baseline, before, row, to)
		const admitted = new Set(peers.flatMap((other) => other.callers))
		const unadmitted = (row?.callers ?? []).filter((caller) => !admitted.has(caller))
		const kept = from !== undefined && from.dimension === to.dimension && (from.lists || !to.lists)
		if (kept && unadmitted.length === 0) {
			const rest = `no longer lists the members of \`${to.dimension}\``
			if (from.lists && !to.lists) place(narrowing(say(rest)), rest)
			continue
		}
		if (unadmitted.length === 0) {
			// A peer the candidate keeps at that reach, so the line does not name a reach this change takes away.
			const stays = peers.filter((other) => {
				const held = reachAfter(other.id)
				return held !== undefined && held.dimension === to.dimension && (held.lists || !to.lists)
			})
			const precedent = (stays.length > 0 ? stays : peers).map((other) => other.id).sort(compareText)[0] ?? ''
			const rest = `${reachOf(to)}, as the approved \`${precedent}\` ${stays.length > 0 ? 'already can' : 'could'} for the same callers`
			place(neutral(say(rest)), rest)
			continue
		}
		// Some caller kinds an approved endpoint of that reach already admitted: name the ones it gains.
		const whom = peers.length === 0 ? '' : ` for ${andList(unadmitted.map((caller) => `\`${caller}\``))} callers too`
		const labels = candidate.dimensions[to.dimension]?.directory === 'labels'
		const rest = labels ? `${reachOf(to)}${whom}, with their labels, which spell users' email addresses` : `${reachOf(to)}${whom}`
		place(labels ? closer('people', say(rest)) : widening(say(rest)), rest)
	}
}

/**
 * The approved endpoints that already read `reach`'s directory at least as far with the same action as `row`, the
 * endpoint's own approved row among them. Every caller kind `row` admits is compared with theirs; a `link` caller never
 * reaches a directory (`directoryReach`), so one would only ever count as unadmitted, the safe side.
 */
function approvedPeers(baseline: ContractArtifact, before: Directories, row: EndpointRow, reach: EndpointDirectory): EndpointRow[] {
	if (row.requirement?.kind !== 'action') return []
	const action = row.requirement.action
	return baseline.endpoints.filter((other) => {
		const held = Object.hasOwn(before, other.id) ? before[other.id] : undefined
		return other.requirement?.kind === 'action' && other.requirement.action === action && held !== undefined && held.dimension === reach.dimension
			&& (held.lists || !reach.lists)
	})
}

// ── Steps off the paved road ────────────────────────────────────────────────────────────────────

/**
 * The reach each site declares (`sql`, `unscoped`, `connect`, link issuing, a job's mail transport, a public procedure's
 * workload actions, the token purposes it signs, the origins it calls, the client certificates it presents). A site is keyed by its endpoint id or job, so a handler that moves keeps its site; each effect is
 * compared on its own. A new site, table, connector, mount or workload action and `read` → `write` widen with closer
 * review; a removal and `write` → `read` narrow. A mutation's kick (`then`) is shown and widens nothing.
 */
function compareDeclared(
	changes: Changes,
	application: ChangeSubjectDto,
	before: Readonly<Record<string, DeclaredReach>> | undefined,
	after: Readonly<Record<string, DeclaredReach>> | undefined,
	relays: ReadonlySet<string>,
): void {
	if (before !== undefined && after === undefined) {
		// A `defineContract` contract records no reach: its sites reach what the handlers say, unreviewed.
		changes.add(
			application,
			...ruled('application.staged-kit', [
				closer('off-road', "The contract leaves the staged kit: its sites' reach off the paved road is no longer declared"),
			]),
		)
		return
	}
	if (after === undefined) return
	if (before === undefined) {
		changes.add(
			application,
			...ruled('application.staged-kit', [narrowing('The contract moves to the staged kit: each site reaches only what it declares')]),
		)
	}
	const sites = before ?? {}
	for (const site of union(Object.keys(sites), Object.keys(after))) {
		const name = siteName(site, relays)
		changes.add(
			siteSubject(site),
			...named(name, [
				...reachChanges(name, sites[site] ?? NO_REACH, after[site] ?? NO_REACH),
				...endpointKickChange(name, sites[site]?.then, after[site]?.then),
				...kicksChanges(name, sites[site]?.kicks ?? [], after[site] ?? NO_REACH),
				...workloadActionChanges(name, sites[site]?.actions ?? [], after[site]?.actions ?? []),
				...bindsChange(name, sites[site]?.binds, after[site]?.binds),
				...signsChanges(name, sites[site]?.signs ?? [], after[site]?.signs ?? []),
				...signsOutChange(name, sites[site]?.signsOut, after[site]?.signsOut),
				...egressChanges(name, sites[site]?.egress ?? [], after[site]?.egress ?? []),
				...clientCertificateChanges(name, sites[site]?.clientCertificates ?? {}, after[site]?.clientCertificates ?? {}),
			]),
		)
	}
}

/**
 * The origins a site's code calls (`egress`): a new one is a place the site's data may go, so it widens with closer
 * review; a dropped one narrows. A pattern is spelled out as every host one label under its domain, a wider grant than
 * one origin, so the approver judges who controls those names. Beside a job's `'public'`, which reaches every public
 * origin, a dropped origin is no change, and `reachSteps` shows the move to it. Leaving `'public'` widens by every listed
 * origin: the origin guard admits what public egress refuses (an IP address, a port, the installation's hosts, a name
 * that resolves privately), so no listed origin is provably within it.
 */
function egressChanges(name: string, before: DeclaredEgress, after: DeclaredEgress): RuledLine[] {
	if (after === PUBLIC_EGRESS) return []
	const from: readonly string[] = before === PUBLIC_EGRESS ? [] : before
	const to: readonly string[] = after
	return ruled(
		'reach.egress',
		union(from, to).flatMap((origin) => {
			if (!from.includes(origin)) return [closer('off-road', `${name} calls ${egressReach(origin)}`)]
			if (!to.includes(origin)) return [narrowing(`${name} no longer calls ${egressReach(origin)}`)]
			return []
		}),
	)
}

/**
 * The client certificates a site presents (`clientCertificates`, ADR-0093), each its own line beside the origin's
 * `egress` line: the origin then authenticates the request as the application, under whatever the partner granted that
 * certificate, so a new one, or one read from other variables, widens with closer review. A dropped one narrows.
 */
function clientCertificateChanges(
	name: string,
	before: Readonly<Record<string, ClientCertificateVariables>>,
	after: Readonly<Record<string, ClientCertificateVariables>>,
): RuledLine[] {
	return ruled(
		'reach.client-certificate',
		union(Object.keys(before), Object.keys(after)).flatMap((origin) => {
			const from = Object.hasOwn(before, origin) ? before[origin] : undefined
			const to = Object.hasOwn(after, origin) ? after[origin] : undefined
			if (to === undefined) return from === undefined ? [] : [narrowing(`${name} no longer presents a client certificate to ${origin}`)]
			if (from !== undefined && certificateVariables(from) === certificateVariables(to)) return []
			return [
				closer(
					'off-road',
					`${name} presents a client certificate to ${origin} (mutual TLS, ${
						certificateVariables(to)
					}): ${origin} authenticates its requests as this application`,
				),
			]
		}),
	)
}

/** The application variables of a client certificate, as the approver reads them. */
function certificateVariables(variables: ClientCertificateVariables): string {
	return CLIENT_CERTIFICATE_FIELDS.flatMap((field) => {
		const variable = variables[field]
		return variable === undefined ? [] : [`${field} from \`${variable}\``]
	}).join(', ')
}

/** An `egress` entry as the approver reads it: an exact origin as itself, a pattern by what it admits. */
function egressReach(value: string): string {
	const parsed = parseEgressEntry(value)
	if (!parsed.ok || parsed.entry.kind === 'origin') return value
	const { domain, port } = parsed.entry
	return `every host one label under ${domain}${port === '' ? '' : ` on port ${port}`} (pattern ${value}, wider than one origin)`
}

/**
 * The token purposes a site signs (`signs`): whoever holds a token it signs may call what verifies one, a public
 * procedure included, so a new purpose widens; a dropped one narrows, while the tokens already signed stay valid.
 */
function signsChanges(name: string, from: readonly string[], to: readonly string[]): RuledLine[] {
	return ruled(
		'reach.signs',
		union(from, to).flatMap((purpose) => {
			if (!from.includes(purpose)) return [widening(`${name} signs \`${purpose}\` tokens`)]
			if (!to.includes(purpose)) return [narrowing(`${name} no longer signs \`${purpose}\` tokens`)]
			return []
		}),
	)
}

/**
 * Whose sessions a site ends (`signsOut`, ADR-0104 §6). It reaches past the application: the person is signed out of
 * every application of the installation, so another person's is closer review. So is the job that finishes such requests:
 * the framework hands it only what a person asked for, and IAM has nothing but the application's word for that.
 */
function signsOutChange(name: string, before: SignOutReach | undefined, after: SignOutReach | undefined): RuledLine[] {
	if (before === after) return []
	const gained = after === undefined ? [] : [
		after === 'members'
			? closer('people', `${name} signs another person of the application out of every application of the installation`)
			: after === 'self'
			? widening(`${name} signs its caller out of every application of the installation`)
			: closer(
				'people',
				`${name} finishes sign-outs IAM did not answer: on the application's word that a person asked, it signs one of the application's people out of every application of the installation, at most ${MAX_SIGN_OUTS_PER_HOUR} times an hour each`,
			),
	]
	const lost = before === undefined ? [] : [
		before === 'members'
			? narrowing(`${name} no longer signs another person out`)
			: before === 'self'
			? narrowing(`${name} no longer signs its caller out of the installation`)
			: narrowing(`${name} no longer finishes sign-outs IAM did not answer`),
	]
	return ruled('reach.signs-out', [...gained, ...lost])
}

/**
 * The webhook whose bindings a mutation creates and removes (`binds`): each binding it creates admits a provider's
 * deliveries, which run as the webhook's workload, and the mutation sees the binding's secret once or sets the one the
 * provider issued.
 */
function bindsChange(name: string, before: string | undefined, after: string | undefined): RuledLine[] {
	if (before === after) return []
	return ruled('reach.binds', [
		...(after === undefined
			? []
			: [
				closer(
					'off-road',
					`${name} binds webhook \`${after}\`: it creates and removes its bindings, replaces a binding's secret with one the provider issued, and sees each new binding's secret`,
				),
			]),
		...(before === undefined ? [] : [narrowing(`${name} no longer binds webhook \`${before}\``)]),
	])
}

/**
 * A public procedure's workload actions: what its handler holds through the key Control issues for the endpoint, for
 * anyone who calls it. A gained action widens with closer review; a lost one narrows. They are no step off the paved
 * road, so `snapshotDeviations` does not list them.
 */
function workloadActionChanges(name: string, from: readonly string[], to: readonly string[]): RuledLine[] {
	return ruled(
		'reach.actions',
		union(from, to).flatMap((action) => {
			if (!from.includes(action)) return [closer('anyone-calls', `${name} runs as its own workload with \`${action}\`, for anyone who calls it`)]
			if (!to.includes(action)) return [narrowing(`${name} no longer runs with \`${action}\``)]
			return []
		}),
	)
}

const NO_REACH: DeclaredReach = { sql: null, unscoped: {}, connect: [], issues: null }

function reachChanges(name: string, from: DeclaredReach, to: DeclaredReach): RuledLine[] {
	return reachSteps(from, to).map((step) => ({ ...step, line: `${name} ${step.line}` }))
}

/** The changes of one site's declared reach, each line phrased to follow the site's name. */
function reachSteps(from: DeclaredReach, to: DeclaredReach): RuledLine[] {
	const changes: RuledLine[] = [...ruled('reach.sql', modeChange('raw SQL', from.sql, to.sql))]
	for (const table of union(Object.keys(from.unscoped), Object.keys(to.unscoped))) {
		changes.push(...ruled('reach.unscoped', modeChange(`table \`${table}\` unscoped`, from.unscoped[table] ?? null, to.unscoped[table] ?? null)))
	}
	const connect: Line[] = []
	for (const connector of union(from.connect, to.connect)) {
		if (!from.connect.includes(connector)) connect.push(closer('off-road', `calls connector \`${connector}\``))
		else if (!to.connect.includes(connector)) connect.push(narrowing(`no longer calls connector \`${connector}\``))
	}
	changes.push(...ruled('reach.connect', connect))
	changes.push(
		...ruled(
			'reach.services',
			setLines(from.services ?? [], to.services ?? [], {
				added: (service) => closer('off-road', `calls service \`${service}\`: the service receives whatever the site sends it`),
				removed: (service) => narrowing(`no longer calls service \`${service}\``),
			}),
		),
	)
	if (from.issues !== to.issues) {
		const issues: Line[] = []
		if (to.issues !== null) issues.push(closer('off-road', `issues share links of mount \`${to.issues}\``))
		if (from.issues !== null) issues.push(narrowing(`no longer issues share links of mount \`${from.issues}\``))
		changes.push(...ruled('reach.issues', issues))
	}
	changes.push(...ruled('reach.mailer', mailerChange(from.mailer, to.mailer)))
	changes.push(...ruled('reach.public-egress', publicEgressChange(from.egress, to.egress)))
	return changes
}

/**
 * A job's `egress: 'public'` (ADR-0075): its code may send what it holds to any public host, wherever an operator, a row
 * or a page it fetched points it, so gaining it widens with closer review. Losing it narrows; `egressChanges` shows
 * each origin the job calls instead as a widening of its own. The guard keeps it off private addresses and the
 * installation's own hosts, as listed at the environment's deploy.
 */
function publicEgressChange(from: DeclaredEgress | undefined, to: DeclaredEgress | undefined): Line[] {
	if ((from === PUBLIC_EGRESS) === (to === PUBLIC_EGRESS)) return []
	if (to === PUBLIC_EGRESS) return [closer('off-road', PUBLIC_EGRESS_LINE)]
	return [narrowing('no longer calls any public website')]
}

/** What a job with `egress: 'public'` reaches, as the approver reads it. */
export const PUBLIC_EGRESS_LINE =
	"calls any public website over HTTPS or HTTP (`egress: 'public'`): whoever can write the rows it reads, or the pages it fetches, can make it fetch any public URL and read the answer. The installation's hosts are refused as listed at this environment's deploy; a domain added later is refused from its next deploy"

/** Undeclared reaches no transport, `own` the application's, and `installation` the installation's credentials. */
function mailerChange(from: JobMailer | undefined, to: JobMailer | undefined): Line[] {
	if (from === to) return []
	if (to === undefined) return [narrowing('no longer sends e-mail')]
	if (to === 'installation') return [closer('off-road', "sends e-mail through the installation's mail transport")]
	if (from === undefined) return [widening('sends e-mail through its own transport')]
	return [narrowing("sends e-mail through its own transport, no longer the installation's")]
}

/** A kick starts a job the contract already schedules, so it widens nothing, like a form's `then`. */
function endpointKickChange(name: string, before: string | undefined, after: string | undefined): RuledLine[] {
	if (before === after) return []
	return ruled('reach.then', [
		after === undefined
			? neutral(`${name} no longer starts job \`${before}\` after a call`)
			: startsJob(neutral(`${name} starts job \`${after}\` after each committed call, beside its schedule`), after),
	])
}

/** A line that says a call sets off a job. */
function startsJob(line: Line, job: string): Line {
	return { ...line, consequence: { kind: 'starts-job', job } }
}

/**
 * The jobs a site kicks after its commit (`kicks`). A job runs under its own approved actions, so a kick widens nothing,
 * except from a public procedure: anyone who calls it then decides when the job runs, which widens with closer review.
 */
function kicksChanges(name: string, from: readonly string[], to: DeclaredReach): RuledLine[] {
	const kicks = to.kicks ?? []
	return ruled(
		'reach.kicks',
		union(from, kicks).flatMap((job) => {
			if (!from.includes(job)) {
				return [
					startsJob(
						to.actions === undefined
							? neutral(`${name} starts job \`${job}\` after each committed run, beside its schedule`)
							: closer('anyone-calls', `${name} starts job \`${job}\` whenever anyone calls it`),
						job,
					),
				]
			}
			if (!kicks.includes(job)) return [narrowing(`${name} no longer starts job \`${job}\``)]
			return []
		}),
	)
}

/** `null` is undeclared; `write` reaches more than `read`. */
function modeChange(reach: string, from: 'read' | 'write' | null, to: 'read' | 'write' | null): Line[] {
	if (from === to) return []
	if (to === null) return [narrowing(`no longer declares ${reach}`)]
	if (from === null) return [closer('off-road', `declares ${reach} (\`${to}\`)`)]
	return [
		to === 'write'
			? closer('off-road', `${reach} changes from \`read\` to \`write\``)
			: narrowing(`${reach} changes from \`write\` to \`read\``),
	]
}

/** A site as the approver reads it: a job, a relay by its mount (its site is `<mount>.relay`), or an endpoint. */
function siteName(site: string, relays: ReadonlySet<string>): string {
	if (site.startsWith(JOB_SITE_PREFIX)) return `Job \`${site.slice(JOB_SITE_PREFIX.length)}\``
	return relays.has(site) ? `Relay \`${site.slice(0, -RELAY_SITE_SUFFIX.length)}\`` : `Endpoint \`${site}\``
}

const RELAY_SITE_SUFFIX = relaySite('')

/** The sites of an artifact's relays in `declared`. */
function relaySites(artifact: ContractArtifact | null): string[] {
	return Object.entries(artifact?.mounts ?? {}).flatMap(([name, mount]) => (mount.kind === 'relay' ? [relaySite(name)] : []))
}

/**
 * A site is an endpoint by its id, or a job (`job:<name>`). A relay's site stays an endpoint subject: an approval plan
 * binds it by the endpoint fragment, which holds `declared[<site>]`.
 */
function siteSubject(site: string): ChangeSubjectDto {
	return site.startsWith(JOB_SITE_PREFIX) ? subjectOf('job', site.slice(JOB_SITE_PREFIX.length)) : subjectOf('endpoint', site)
}

/**
 * The database code the migrations declare, keyed by file, kind and object. New code widens with closer review, and so
 * does code in a file whose text changed, since the diff cannot tell what changed in it; removed code narrows.
 */
function compareDatabaseCode(changes: Changes, baseline: AccessSnapshot, candidate: AccessSnapshot): void {
	const decides = accessViewsOf(candidate.contract)
	const declares = (deviation: MigrationDeviation) => `${databaseObject(deviation)}${decidedBy(decides, deviation)}`
	const newlyDecided = viewsNewlyDeciding(baseline.contract, candidate.contract)
	const before = new Map((baseline.databaseCode ?? []).map((deviation) => [deviationKey(deviation), deviation]))
	const after = new Map((candidate.databaseCode ?? []).map((deviation) => [deviationKey(deviation), deviation]))
	const beforeFiles = byName(baseline.migrations)
	const afterFiles = byName(candidate.migrations)
	for (const key of union([...before.keys()], [...after.keys()])) {
		const from = before.get(key)
		const to = after.get(key)
		const place = (file: string, line: Line) => changes.add(subjectOf('migration', file), ...ruled('migration.database-code', [line]))
		if (to === undefined) {
			if (from !== undefined) place(from.file, narrowing(`${migrationName(from.file)} no longer declares ${databaseObject(from)}`))
		} else if (from === undefined) place(to.file, closer('off-road', `${migrationName(to.file)} declares ${declares(to)}`))
		else if (beforeFiles.get(to.file)?.checksum !== afterFiles.get(to.file)?.checksum) {
			place(to.file, closer('off-road', `${migrationName(to.file)} changes, and declares ${declares(to)}`))
		} else if (to.kind === 'view' && newlyDecided.has(to.object)) {
			// SQL approved before it decided anything is read again once an access entry makes it decide (ADR-0076).
			place(to.file, closer('off-road', `${migrationName(to.file)} declares ${declares(to)}, which a new access entry names`))
		}
	}
}

/**
 * The SQL statements of the server modules, matched by file and text. A site's `sql` declaration says only that it runs
 * raw SQL; the statements say what, and nothing else checks them, so a new, changed or removed one needs closer review:
 * a removed one may have been the check that kept a row out. A side without statements recorded (read before they were,
 * or with no site declaring `sql`, which is its own closer-review line) shows none.
 */
function compareSqlStatements(changes: Changes, baseline: AccessSnapshot, candidate: AccessSnapshot): void {
	const app = candidate.contract?.app
	if (baseline.sqlStatements === undefined || candidate.sqlStatements === undefined || app === undefined) return
	const before = byFile(baseline.sqlStatements)
	const after = byFile(candidate.sqlStatements)
	for (const file of union([...before.keys()], [...after.keys()])) {
		const unmatched = [...before.get(file) ?? []]
		const added: SqlStatementEntry[] = []
		for (const entry of after.get(file) ?? []) {
			const index = unmatched.findIndex((was) => was.digest === entry.digest)
			if (index === -1) added.push(entry)
			else unmatched.splice(index, 1)
		}
		const lines = [
			...added.map((entry, index) => {
				const replaced = unmatched[index]
				return replaced === undefined
					? statementLine(file, entry, { file, digest: entry.digest, change: 'added' }, 'is new')
					: statementLine(file, entry, { file, digest: entry.digest, change: 'added', replaces: replaced.digest }, 'changes')
			}),
			...unmatched.slice(added.length).map((entry) => statementLine(file, entry, { file, digest: entry.digest, change: 'removed' }, 'is removed')),
		]
		changes.add(subjectOf('application', app), ...ruled('application.sql-statement', lines))
	}
}

function statementLine(file: string, entry: SqlStatementEntry, statement: ChangeStatementDto, words: string): Line {
	return { ...closer('off-road', `${statementPlace(file, entry)} ${words}`), statement }
}

function statementPlace(file: string, entry: SqlStatementEntry): string {
	return entry.line === 0
		? `\`${file}\`, which Control cannot parse for its SQL statements,`
		: `The tagged template at \`${file}:${entry.line}\`, which may run SQL,`
}

function byFile(entries: readonly SqlStatementEntry[]): Map<string, SqlStatementEntry[]> {
	const files = new Map<string, SqlStatementEntry[]>()
	for (const entry of entries) {
		const list = files.get(entry.file)
		if (list === undefined) files.set(entry.file, [entry])
		else list.push(entry)
	}
	return files
}

/** The views an access entry the candidate adds or changes names: their SQL now decides access it did not decide before. */
function viewsNewlyDeciding(before: ContractArtifact | null, after: ContractArtifact | null): ReadonlySet<string> {
	const views = new Set<string>()
	for (const [table, policy] of Object.entries(after?.tables ?? {})) {
		for (const [relation, access] of Object.entries(policy.access ?? {})) {
			const was = before?.tables[table]?.access?.[relation]
			if (was === undefined || !sameAccess(was, access)) views.add(access.view)
		}
	}
	return views
}

function sameAccess(left: AccessArtifact, right: AccessArtifact): boolean {
	return left.view === right.view && left.row === right.row && left.principal === right.principal && left.member === right.member
}

/**
 * The adoption steps of a migration file that is new or changed (ADR-0061). An adopted file is read under its table's
 * policy from then on, and a release deletes every file of the collection no column adopted, so each needs closer
 * review. A file the baseline holds unchanged has run already: the classifier may only have learned to report it.
 */
function compareFileAdoptions(changes: Changes, baseline: AccessSnapshot, candidate: AccessSnapshot): void {
	const beforeFiles = byName(baseline.migrations)
	const afterFiles = byName(candidate.migrations)
	for (const adoption of candidate.fileAdoptions ?? []) {
		if (beforeFiles.get(adoption.file)?.checksum === afterFiles.get(adoption.file)?.checksum) continue
		const name = migrationName(adoption.file)
		changes.add(
			subjectOf('migration', adoption.file),
			...(adoption.step === 'adopt'
				? ruled('migration.adopt', [
					closer(
						'adoption',
						`${name} adopts the files of collection \`${adoption.collection}\` into \`${adoption.table}\`: whoever the policy of \`${adoption.table}\` lets read a row reads its file`,
					),
				])
				: ruled('migration.release', [
					closer(
						'adoption',
						`${name} releases file collection \`${adoption.collection}\`: its table is dropped, with every file no column adopted`,
						'narrows',
					),
				])),
		)
	}
}

/**
 * The statements of a new or changed migration file that delete or overwrite stored data, or that are not known to keep
 * every stored value, each its own line: access is unchanged, but no later deploy brings the data back, so a person approves it on a
 * protected environment, and the platform backs an environment that holds data up, or records a restore point, before it
 * runs. A file the baseline holds unchanged has run already.
 */
function compareDataLoss(changes: Changes, baseline: AccessSnapshot, candidate: AccessSnapshot): void {
	// On Postgres through Hyperdrive no platform backup runs first (ADR-0065 §10): the line says whose backups there are.
	const backups = candidate.storage === 'postgres' ? `; ${OPERATOR_BACKUPS}` : ''
	for (const loss of dataLossBeyond(baseline.migrations, candidate)) {
		const { does, what } = dataLossWords(loss)
		changes.add(
			subjectOf('migration', loss.file),
			...ruled('migration.deletes-data', [closer('deletes-data', `${migrationName(loss.file)} ${does}: ${what}${backups}`, 'neutral')]),
		)
	}
}

/** What a data change on Postgres through Hyperdrive runs behind: its cluster operator's backups, never the platform's. */
const OPERATOR_BACKUPS = "the platform takes no backup before it, because the environment's Postgres is its operator's, who keeps its backups"

/**
 * The storage the application chose in `fabrika.config.ts` (Postgres through Hyperdrive on Cloudflare, ADR-0065). It
 * admits no one, so the line is neutral, but whoever approves should know where the environment's data lives and who
 * backs it up. A storage never changes once a run deployed: the deploy, the pull request check and a plan then refuse a
 * candidate whose storage differs from the publication before they classify (`storageChangeRefusal` in `publish.ts`), so
 * the line stands on a first publication, or on one after publications whose deploys all failed, and no data ever moves
 * between two stores.
 */
function compareStorage(changes: Changes, baseline: AccessSnapshot, candidate: AccessSnapshot): void {
	if (candidate.storage !== 'postgres' || baseline.storage === 'postgres') return
	const application = subjectOf('application', candidate.contract?.app ?? baseline.contract?.app ?? '')
	const line =
		`The application keeps its data in Postgres through Hyperdrive, not in its Durable Object's SQLite: ${OPERATOR_BACKUPS}, and Control serves no data operation of it`
	changes.add(application, ...ruled('application.database', [neutral(line)]))
}

/**
 * The candidate's `dataLoss` statements of every kind, each one not known to keep every stored value, in the migration
 * files `held` does not hold unchanged. What the backup and the approval line both count, so neither filters by kind.
 */
export function dataLossBeyond(held: AccessSnapshot['migrations'], candidate: AccessSnapshot): MigrationDataLoss[] {
	const heldFiles = byName(held)
	const candidateFiles = byName(candidate.migrations)
	return (candidate.dataLoss ?? []).filter((loss) => heldFiles.get(loss.file)?.checksum !== candidateFiles.get(loss.file)?.checksum)
}

function dataLossWords(loss: MigrationDataLoss): { readonly does: string; readonly what: string } {
	const deletes = (what: string) => ({ does: 'deletes data', what })
	const overwrites = (what: string) => ({ does: 'overwrites data', what })
	switch (loss.statement) {
		case 'DROP TABLE':
			return deletes(`drops table \`${loss.object}\` with every row`)
		case 'DROP COLUMN':
			return deletes(`drops column \`${loss.object}\` with its values`)
		case 'DROP CASCADE':
			return deletes(`drops \`${loss.object}\` with CASCADE, which also removes what depends on it, stored columns included`)
		case 'TRUNCATE':
			return deletes(`empties table \`${loss.object}\``)
		case 'TRUNCATE CASCADE':
			return deletes(`empties table \`${loss.object}\` and every table that references it`)
		case 'DELETE':
			return deletes(`deletes rows of \`${loss.object}\``)
		case 'UPDATE':
			return overwrites(updateWords(loss))
		case 'UPDATE OR REPLACE':
			return overwrites(`${updateWords(loss)}, and may delete the rows it conflicts with`)
		case 'UPSERT':
			return overwrites(`overwrites rows of \`${loss.object}\` that already exist`)
		case 'ALTER COLUMN TYPE':
			return overwrites(`converts \`${loss.object}\` to a new type, which may change its values`)
		case 'CALL':
			return { does: 'may change data', what: `calls database code \`${loss.object}\`` }
		case 'UNPROVEN':
			return { does: 'may change data', what: `\`${loss.object}\` at line ${loss.line}` }
	}
}

function updateWords(loss: MigrationDataLoss): string {
	return loss.columns === undefined
		? `overwrites values of \`${loss.object}\` in every row it matches`
		: `overwrites ${loss.columns.map((column) => `\`${loss.object}.${column}\``).join(', ')} in every row it matches`
}

/** View → the table and relation pairs whose reach it decides (ADR-0076), in the candidate's contract. */
function accessViewsOf(contract: ContractArtifact | null): ReadonlyMap<string, readonly string[]> {
	const views = new Map<string, string[]>()
	for (const [table, policy] of Object.entries(contract?.tables ?? {})) {
		for (const [relation, access] of Object.entries(policy.access ?? {})) {
			views.set(access.view, [...(views.get(access.view) ?? []), `relation \`${relation}\` on \`${table}\``])
		}
	}
	return views
}

/** The access a view's SQL decides, so the approver knows the code they read is an access rule. */
function decidedBy(views: ReadonlyMap<string, readonly string[]>, deviation: MigrationDeviation): string {
	const decided = deviation.kind === 'view' ? views.get(deviation.object) : undefined
	return decided === undefined ? '' : `, an access view: its SQL decides who ${decided.join(' and who ')} reaches`
}

function migrationName(file: string): string {
	return `Migration \`${file}\``
}

function databaseObject(deviation: MigrationDeviation): string {
	if (deviation.kind === 'do') return `a \`DO\` block (\`${deviation.object}\`)`
	if (deviation.kind === 'expression') return `an expression that calls database code (\`${deviation.object}\`)`
	return `${deviation.kind} \`${deviation.object}\``
}

/**
 * Every step off the paved road a snapshot holds, grouped by the site or migration that takes it: the reach its sites
 * declare and the database code its migrations declare. The environment page lists them for the published snapshot.
 */
export function snapshotDeviations(snapshot: AccessSnapshot): DeviationSubjectDto[] {
	const sites = Object.entries(snapshot.contract?.declared ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
	const relays = new Set(relaySites(snapshot.contract))
	const declared = sites.map(([site, reach]) => ({
		subject: siteName(site, relays),
		steps: reachSteps(NO_REACH, reach).map((change) => change.line),
	}))
	const migrations = new Map<string, string[]>()
	for (const deviation of snapshot.databaseCode ?? []) {
		const steps = migrations.get(deviation.file) ?? []
		steps.push(`declares ${databaseObject(deviation)}`)
		migrations.set(deviation.file, steps)
	}
	const databaseCode = [...migrations].map(([file, steps]) => ({ subject: migrationName(file), steps }))
	return [...declared, ...databaseCode].filter((subject) => subject.steps.length > 0)
}

// ── Endpoints ───────────────────────────────────────────────────────────────────────────────────

/**
 * Endpoints by id, and where the paths of a removed one go. Answers the removed mounts whose rows it already showed,
 * so the mount comparison does not show them a second time.
 */
function compareEndpoints(changes: Changes, baseline: ContractArtifact, candidate: ContractArtifact): ReadonlySet<string> {
	compareKeyed(changes, 'endpoint', endpointMap(baseline.endpoints), endpointMap(candidate.endpoints), {
		added: (id, row) => {
			const details = `${answersFile(row)}${callableFrom(row)}${reusedFor(row.cache)}${row.kind === 'relay' ? `, admitting ${relayAdmission(row)}` : ''}`
			const line = `New endpoint \`${id}\` (${route(row)}) ${audience(row)}${details}`
			// Code anyone can call gets a closer review than code a signed-in caller reaches.
			const words = row.kind === 'public' || row.kind === 'relay' ? closer('anyone-calls', line) : widening(line)
			// Its row names the endpoint, its route and its audience; the file it answers and the origins it opens to are
			// said here, so the row's notes leave them out.
			const states: SurfaceNoteTopic[] = []
			if (row.output !== null && (isFileShape(row.output) || isAttachmentShape(row.output))) states.push('answers-file')
			if (row.crossOrigin !== undefined) states.push('cross-origin')
			if (row.kind === 'relay') states.push('body-limit')
			const change = { ...words, inRow: `New endpoint${details}`, ...(states.length === 0 ? {} : { states }) }
			return row.crossOrigin === 'environment' ? { ...change, environmentOrigins: true } : change
		},
		removed: () => [],
		changed: endpointChanges,
	})
	const remaining = endpointMap(candidate.endpoints)
	// A removed mount takes all its rows with it: one line for the mount says where each of its paths goes.
	const removedMounts = new Map<string, EndpointRow[]>()
	for (const row of baseline.endpoints) {
		if (remaining.has(row.id)) continue
		if (row.source.kind === 'mount' && Object.hasOwn(baseline.mounts, row.source.name) && !Object.hasOwn(candidate.mounts, row.source.name)) {
			removedMounts.set(row.source.name, [...(removedMounts.get(row.source.name) ?? []), row])
			continue
		}
		const fate = fallThrough(row, baseline, candidate)
		const lines = ruled('endpoint.removed', [
			withOrigins({ effect: fate.effect, line: `Endpoint \`${row.id}\` (${route(row)}) is removed; its paths ${fate.words(true)}` }, fate),
		])
		const exposed = wideningAudience([fate])
		if (exposed === undefined) changes.add(subjectOf('endpoint', row.id), ...lines)
		else changes.addReaching(subjectOf('endpoint', row.id), exposed, ...lines)
	}
	for (const [mount, rows] of removedMounts) {
		const removal = removedMountChange(mount, rows, baseline, candidate)
		const lines = ruled('mount.removed', [removal.line])
		if (removal.audience === undefined) changes.add(subjectOf('mount', mount), ...lines)
		else changes.addReaching(subjectOf('mount', mount), removal.audience, ...lines)
	}
	return new Set(removedMounts.keys())
}

/**
 * One line for a removed mount: its routes, grouped by where they go now and by their effect, so two routes worded
 * alike but classified apart never share a group. The strongest effect of any route is the line's. The mount takes
 * more than its routes with it (the public variables its pages read, a form's admission, a link mount's grants), so
 * only an SPA mount that served no public variable can leave access unchanged; any other narrows at least.
 */
function removedMountChange(
	mount: string,
	rows: readonly EndpointRow[],
	baseline: ContractArtifact,
	candidate: ContractArtifact,
): { readonly line: Line; readonly audience?: ChangeAudienceDto } {
	const artifact: MountArtifact | undefined = baseline.mounts[mount]
	const groups = new Map<string, { readonly fate: Fate; readonly routes: string[] }>()
	for (const row of rows) {
		const fate = fallThrough(row, baseline, candidate)
		const key = `${fate.effect} ${fate.words(true)}`
		const group = groups.get(key)
		if (group === undefined) groups.set(key, { fate, routes: [route(row)] })
		else group.routes.push(route(row))
	}
	const parts = [...groups.values()].map(({ fate, routes }) => ({ effect: fate.effect, text: `${andList(routes)} ${fate.words(routes.length > 1)}` }))
	const served = artifact === undefined ? [] : servedNames(artifact)
	if (served.length > 0) {
		parts.push({ effect: 'narrows', text: `its pages no longer get the public variable${served.length === 1 ? '' : 's'} ${listOf(served, 'none')}` })
	}
	const keepsAccess = artifact?.kind === 'spa' && served.length === 0
	const effect = parts.some((part) => part.effect === 'widens')
		? 'widens'
		: !keepsAccess || parts.some((part) => part.effect === 'narrows')
		? 'narrows'
		: 'neutral'
	const line = `Mount \`${mount}\` is removed: ${parts.map((part) => part.text).join('; ')}`
	const audience = wideningAudience([...groups.values()].map(({ fate }) => fate))
	return {
		line: withOrigins({ effect, line }, { environmentOrigins: [...groups.values()].some(({ fate }) => fate.environmentOrigins) }),
		...(audience === undefined ? {} : { audience }),
	}
}

/** A change, marked when its paths now reach an endpoint open to the environment's cross-origin list. */
function withOrigins(change: Line, fate: Pick<Fate, 'environmentOrigins'>): Line {
	return fate.environmentOrigins ? { ...change, environmentOrigins: true } : change
}

/**
 * Where a removed endpoint's paths go: the effect, the words that follow the routes (for one route or several), and
 * whether the paths now reach an endpoint open to the environment's cross-origin list that the removed one was not.
 */
interface Fate {
	readonly effect: AccessEffect
	words(plural: boolean): string
	readonly environmentOrigins: boolean
	/** The endpoints that answer the paths now. */
	readonly answering: readonly EndpointRow[]
}

/**
 * Where the paths of a removed endpoint go. The proxy selects the most specific endpoint, so a removed one may have
 * shadowed a broader one (ADR-0050 §3), which then answers all of its paths, some or none. The canonical matcher says
 * which endpoint each path reaches before and after (`probePaths`), so an endpoint that only ever answered its own paths
 * is never taken for one that answers the removed one's. The paths answer the callers the endpoints that reach them
 * admit: no endpoint narrows, endpoints that admit exactly the removed one's callers change nothing, endpoints that
 * admit no caller more narrow, and any other widens. Paths of which some are denied narrow at least.
 */
function fallThrough(row: EndpointRow, baseline: ContractArtifact, candidate: ContractArtifact): Fate {
	const before = compiledTable(baseline)
	const after = compiledTable(candidate)
	const reached = new Map<string, EndpointRow>()
	let denied = false
	for (const path of probePaths(row.path, [...baseline.endpoints, ...candidate.endpoints].map((other) => other.path))) {
		const then = planEndpoint(before, row.method, path)
		if (then.outcome !== 'endpoint' || then.endpoint.id !== row.id) continue
		const now = planEndpoint(after, row.method, path)
		if (now.outcome === 'endpoint') reached.set(now.endpoint.id, now.endpoint)
		else denied = true
	}
	if (reached.size === 0) {
		return { effect: 'narrows', words: (plural) => (plural ? 'are denied' : 'is denied'), environmentOrigins: false, answering: [] }
	}
	const answering = [...reached.values()]
	const reach = (plural: boolean) => (plural ? 'now reach' : 'now reaches')
	const rest = (plural: boolean) => (denied ? `, and ${plural ? 'are' : 'is'} otherwise denied` : '')
	const was = audience(row)
	const environmentOrigins = row.crossOrigin === undefined && answering.some((other) => other.crossOrigin === 'environment')
	const removed = { row, artifact: baseline }
	const sided = answering.map((other) => ({ row: other, artifact: candidate }))
	const fewer = sided.every((other) => admitsNoMoreThan(other, removed))
	const same = fewer && sided.every((other) => admitsNoMoreThan(removed, other))
	const effect: AccessEffect = !fewer ? 'widens' : same && !denied ? 'neutral' : 'narrows'
	if (same && answering.every((other) => audience(other) === was)) {
		const ids = listOf(answering.map((other) => other.id), 'none')
		return { effect, words: (plural) => `${reach(plural)} ${ids} ${was}, as before${rest(plural)}`, environmentOrigins, answering }
	}
	const answers = answering.map((other) => `\`${other.id}\` ${audience(other)}`).join(', ')
	return {
		effect,
		words: (plural) => `${reach(plural)} ${answers}, where ${plural ? 'they were' : 'it was'} ${was}${rest(plural)}`,
		environmentOrigins,
		answering,
	}
}

/**
 * Whether an endpoint declared outside a removed reserved prefix now answers a path below it, by any method: the
 * reservation kept such an endpoint from competing there. The endpoints declared under it competed before as well.
 */
function takesReservedPaths(prefix: string, candidate: ContractArtifact): boolean {
	const table = compiledTable(candidate)
	const under = `${prefix}/`
	const methods = [...new Set(candidate.endpoints.map((row) => row.method))]
	return probePaths(`${prefix}/*`, candidate.endpoints.map((row) => row.path))
		.filter((path) => path.startsWith(under))
		.some((path) =>
			methods.some((method) => {
				const plan = planEndpoint(table, method, path)
				return plan.outcome === 'endpoint' && !plan.endpoint.path.startsWith(under)
			})
		)
}

const COMPILED = new WeakMap<ContractArtifact, CompiledEndpointTable>()

/** An artifact's endpoint table for the canonical matcher, compiled once per artifact. */
function compiledTable(artifact: ContractArtifact): CompiledEndpointTable {
	const known = COMPILED.get(artifact)
	if (known !== undefined) return known
	const table = compileEndpointTable(artifact)
	COMPILED.set(artifact, table)
	return table
}

/**
 * Request paths that stand for every path `pattern` matches, as finely as `patterns` tell paths apart. A segment matters
 * only where a pattern that may still match has a literal: each such literal is tried, one fresh value stands for every
 * other segment, and an empty last segment (a trailing `/`) for itself. Once every pattern that may still match has
 * passed its wildcard, longer paths behave alike, so the path goes no deeper. The paths only enumerate: which endpoint
 * one reaches is the canonical matcher's to say (`planEndpoint`), so they may include paths `pattern` does not match.
 */
export function probePaths(pattern: string, patterns: readonly string[]): string[] {
	const own = segmentsOf(pattern)
	const all = [own, ...patterns.map(segmentsOf)]
	const literals = new Set(all.flat().filter(isLiteral))
	let fresh = 'x'
	while (literals.has(fresh)) fresh += 'x'
	const paths: string[] = []
	const extend = (prefix: readonly string[], live: readonly (readonly string[])[]): void => {
		paths.push(`/${prefix.join('/')}`)
		const index = prefix.length
		const mine = own[index]
		const pastWildcard = own.at(-1) === '*' && index >= own.length - 1
		// A trailing `/` ends the path; past the end of `pattern`, or of every pattern that may still match, nothing differs.
		if (prefix.at(-1) === '' || (mine === undefined && !pastWildcard)) return
		if (live.every((segments) => segments.at(-1) === '*' && segments.length <= index)) return
		const values = mine !== undefined && isLiteral(mine) ? [mine] : [
			...new Set(live.flatMap((segments) => {
				const segment = segments[index]
				return segment !== undefined && isLiteral(segment) && (segment !== '' || pastWildcard) ? [segment] : []
			})),
			fresh,
			...(pastWildcard && index > 0 ? [''] : []),
		]
		for (const value of new Set(values)) extend([...prefix, value], live.filter((segments) => mayMatch(segments, index, value)))
	}
	extend([], all)
	return [...new Set(paths)]
}

/** Whether a pattern that may match a path's first `index` segments may still match it with `value` as the next one. */
function mayMatch(segments: readonly string[], index: number, value: string): boolean {
	const segment = segments[index]
	if (segment === undefined) return segments.at(-1) === '*' && segments.length <= index
	if (segment === '*') return true
	return segment.startsWith(':') ? value !== '' : segment === value
}

function isLiteral(segment: string): boolean {
	return segment !== '*' && !segment.startsWith(':')
}

/** A row and the artifact it is read from, for what the proxy derives from the artifact (its delegation). */
interface SidedRow {
	readonly row: EndpointRow
	readonly artifact: ContractArtifact
}

/**
 * Whether `after` admits only callers `before` admitted on the same paths. Conservative: any difference it cannot show
 * to admit no one more admits more. Every field of the row has its say (`ADMITS_NO_MORE`), and so does the one input of
 * the proxy's decision a row does not carry: its delegation, derived from the artifact (`endpointDelegation`). The
 * delegation is compared only after a signed-in endpoint: after one anyone opens, no delegation admits more.
 */
function admitsNoMoreThan(after: SidedRow, before: SidedRow): boolean {
	if (!Object.values(ADMITS_NO_MORE).every((admits) => admits(after.row, before.row))) return false
	if (before.row.requirement === null) return true
	return canonicalJson(endpointDelegation(after.artifact, after.row)) === canonicalJson(endpointDelegation(before.artifact, before.row))
}

/**
 * How each field of an endpoint row bears on who may call it: whether `after` admits no one `before` did not, as far as
 * that field goes. The record is total over the row's fields, so a field auth-core adds to `EndpointRow` fails this
 * file's typecheck until it is placed here. A field the proxy applies (ADR-0022; `requirementDigest` covers them) is
 * compared, never waved through: a removal it would let pass unapproved must not slip in through a new field.
 *
 * - An anonymous endpoint anyone opens (a health check, a public SPA) admits no one more than any endpoint does after
 *   it: a signed-in one admits fewer, another one anyone opens the same. A form and a webhook turn callers away
 *   themselves (a challenge, a signature), so no other endpoint is shown to admit no one more than they did.
 * - A signed-in endpoint: the same kind and requirement and no caller kind more. A requirement whose scope is read from
 *   a path parameter (`from`) is read from another segment of a broader route, so it is never the same. A `link`
 *   caller holds one link mount's keys, so it is the same caller only on a row of the same mount.
 * - Neither may admit a body or another origin `before` refused.
 */
const ADMITS_NO_MORE: { readonly [Field in keyof EndpointRow]-?: (after: EndpointRow, before: EndpointRow) => boolean } = {
	// Applied by the proxy.
	kind: (after, before) =>
		before.requirement === null ? opensToAnyone(before) && (after.requirement !== null || opensToAnyone(after)) : after.kind === before.kind,
	requirement: (after, before) => {
		if (before.requirement === null) return opensToAnyone(before)
		if (after.requirement === null || readsPathParameter(after) || readsPathParameter(before)) return false
		return requirementAdmitsNoMore(after.requirement, before.requirement)
	},
	callers: (after, before) => {
		if (before.requirement === null) return opensToAnyone(before)
		const sameMount = after.source.kind === before.source.kind && after.source.name === before.source.name
		return after.callers.every((caller: string) => (caller !== 'link' || sameMount) && before.callers.some((other: string) => other === caller))
	},
	admission: (after, before) => after.admission === null || canonicalJson(after.admission) === canonicalJson(before.admission),
	crossOrigin: (after, before) => crossOriginRank(after.crossOrigin) <= crossOriginRank(before.crossOrigin),
	// The file treatment the proxy gives every answer of a file procedure, denials included.
	response: (after, before) => after.response === before.response,
	// A cache keeps a copy of a public answer beyond a change: a row that caches where the removed one did not is shown.
	cache: (after, before) => canonicalJson(after.cache ?? null) === canonicalJson(before.cache ?? null),
	// A forwarded `Authorization` reaches application code: a row that forwards where the removed one did not is shown.
	authorization: (after, before) => after.authorization === undefined || after.authorization === before.authorization,
	// A row that asks for a browser session turns a person's own key and a terminal away.
	session: (after, before) => before.requirement === null || before.session === undefined || after.session === before.session,
	// The rows that answer the removed row's paths now were selected by its method; the paths are the removed row's.
	method: (after, before) => after.method === before.method,
	path: () => true,
	// Not applied by the proxy. The id names the row; its mount matters only to a `link` caller (`callers`). The
	// handler of the answering row, schemas included, was approved for its whole route.
	id: () => true,
	source: () => true,
	input: () => true,
	output: () => true,
}

/**
 * Whether requirement `after` admits only callers `before` admits. The same requirement does; so does, under an `anyOf`
 * `before`, the `app` form of an action it lists, or an `anyOf` whose list its own contains. Total over the kinds of
 * `before`, so a new one fails the typecheck here until it is decided.
 */
export function requirementAdmitsNoMore(after: EndpointRequirement, before: EndpointRequirement): boolean {
	switch (before.kind) {
		case 'member':
		case 'action':
		case 'capabilities':
			return canonicalJson(after) === canonicalJson(before)
		case 'anyOf':
			if (after.kind === 'anyOf') return after.actions.every((action) => before.actions.includes(action))
			return after.kind === 'action' && after.access.form === 'app' && before.actions.includes(after.action)
	}
}

/** An anonymous endpoint that turns no caller away: anyone who asks gets the answer. */
function opensToAnyone(row: EndpointRow): boolean {
	return row.kind === 'health' || row.kind === 'public-spa' || row.kind === 'public'
}

/** Whether the row's requirement takes its scope from one of the row's path parameters. */
function readsPathParameter(row: EndpointRow): boolean {
	if (row.requirement?.kind !== 'action') return false
	const { access } = row.requirement
	if (access.form !== 'in' && access.form !== 'on') return false
	return access.from !== null && segmentsOf(row.path).includes(`:${access.from}`)
}

/** No other origin, the environment's list, any origin: each admits every page the one before it does. */
function crossOriginRank(form: CrossOriginForm | undefined): number {
	return form === undefined ? 0 : form === 'environment' ? 1 : 2
}

function route(row: EndpointRow): string {
	return `${row.method} ${row.path}`
}

function andList(values: readonly string[]): string {
	return values.length < 2 ? values.join('') : `${values.slice(0, -1).join(', ')} and ${values.at(-1)}`
}

function endpointChanges(id: string, from: EndpointRow, to: EndpointRow): RuledLine[] {
	const name = `Endpoint \`${id}\``
	// Any anonymous kind but a public SPA runs code for whoever asks (a relay's row among them), so it is reviewed closer.
	const becomesPublic = from.requirement !== null && to.requirement === null
	return named(name, [
		...ruled(
			'endpoint.public',
			!becomesPublic ? [] : to.kind === 'public-spa'
				? [widening(`${name} becomes public: anyone opens it without signing in`)]
				: [closer('anyone-calls', `${name} becomes public: anyone calls it without signing in`)],
		),
		...ruled('endpoint.kind', valueChange(`${name} kind`, from.kind, to.kind)),
		...ruled('endpoint.route', valueChange(`${name} route`, `${from.method} ${from.path}`, `${to.method} ${to.path}`)),
		...ruled('endpoint.callers', setChanges(name, from.callers, to.callers, 'gains caller', 'loses caller')),
		...ruled('endpoint.requirement', requirementChanges(name, from.requirement, to.requirement)),
		// Where people no longer call, or anyone does, the line of the callers says it: the session went with the person.
		...ruled('endpoint.session', to.requirement === null || !to.callers.includes('human') ? [] : sessionChange(name, from.session, to.session)),
		...admissionChanges(name, from, to),
		...ruled('endpoint.cross-origin', crossOriginChanges(name, from.crossOrigin, to.crossOrigin)),
		...ruled('endpoint.cache', cacheChange(name, from.cache, to.cache)),
		...ruled('endpoint.authorization', authorizationChange(name, from.authorization, to.authorization)),
		...ruled('endpoint.input', schemaChanges({ endpoint: name, side: 'input', path: '' }, from.input, to.input)),
		...ruled('endpoint.output', outputChanges(name, from.output, to.output)),
	])
}

/**
 * A requirement's change. Between the `app` form of one action and `anyOf`, or two `anyOf` lists, each action whose
 * global holders it now admits widens and each it no longer admits narrows; any other change widens as a whole.
 */
function requirementChanges(name: string, from: EndpointRequirement | null, to: EndpointRequirement | null): Line[] {
	const before = globalActions(from)
	const after = globalActions(to)
	if (before === null || after === null || (from?.kind !== 'anyOf' && to?.kind !== 'anyOf')) {
		return valueChange(`${name} requirement`, from, to)
	}
	return setLines(before, after, {
		added: (action) => widening(`${name} admits callers holding \`${action}\` globally`),
		removed: (action) => narrowing(`${name} no longer admits callers holding \`${action}\` globally`),
	})
}

/** The actions a requirement admits a caller for, any one held as a global grant: an `app`-form action, an `anyOf` list. */
function globalActions(requirement: EndpointRequirement | null): readonly string[] | null {
	if (requirement?.kind === 'anyOf') return requirement.actions
	return requirement?.kind === 'action' && requirement.access.form === 'app' ? [requirement.action] : null
}

/** `session: 'live'` (ADR-0104): without it a person's own `px_` key, and so a script that holds it, calls the endpoint too. */
function sessionChange(name: string, from: EndpointSession | undefined, to: EndpointSession | undefined): Line[] {
	if (from === to) return []
	return to === undefined
		? [widening(`${name} no longer needs a signed-in browser session: a person's own key calls it too`)]
		: [narrowing(`${name} needs a signed-in browser session: a person's own key no longer calls it`)]
}

/**
 * `, callable from …` for an endpoint a page on another origin may call (ADR-0022 "Cross-origin endpoints"): the
 * approver sees which pages the contract lets in, the environment's list or every site.
 */
function callableFrom(row: EndpointRow): string {
	return row.crossOrigin === undefined ? '' : `, callable from ${crossOriginReach(row.crossOrigin)}`
}

export function crossOriginReach(form: CrossOriginForm): string {
	return form === 'any' ? 'a page on any origin' : 'a page on an origin the environment lists'
}

/** Opening an endpoint to another origin widens, and so does `environment` → `any`; the reverse narrows. */
function crossOriginChanges(name: string, from: CrossOriginForm | undefined, to: CrossOriginForm | undefined): Line[] {
	if (from === to) return []
	if (to === undefined) return [narrowing(`${name} is no longer callable from another origin`)]
	const line = from === 'any'
		? narrowing(`${name} is callable only from ${crossOriginReach(to)}`)
		: widening(`${name} becomes callable from ${crossOriginReach(to)}`)
	return [to === 'environment' ? { ...line, environmentOrigins: true } : line]
}

/**
 * `, whose answers … may reuse` for a public query that declares `http.cache`: a copy outlives a change the application
 * makes, and `immutable` is right only when the input names a value that never changes, which the approver checks.
 */
function reusedFor(cache: EndpointCache | undefined): string {
	if (cache === undefined) return ''
	return cache === 'immutable'
		? ', whose successful answers a browser or a CDN reuses for a year: its input must name a value that never changes'
		: `, whose successful answers a browser or a CDN reuses for ${seconds(cache.maxAgeSeconds * 1000)}`
}

/** A changed `http.cache` reaches no data: the line shows how long a copy may outlive a change. */
function cacheChange(name: string, from: EndpointCache | undefined, to: EndpointCache | undefined): Line[] {
	if (canonicalJson(from ?? null) === canonicalJson(to ?? null)) return []
	return [neutral(to === undefined ? `${name} answers are no longer reused` : `${name}${reusedFor(to)}`)]
}

/** A webhook row that forwards the sender's `Authorization` hands application code a credential the proxy never reads. */
function authorizationChange(name: string, from: EndpointAuthorization | undefined, to: EndpointAuthorization | undefined): Line[] {
	if (from === to) return []
	return to === undefined
		? [narrowing(`${name} no longer receives the sender's own Authorization header`)]
		: [widening(`${name} receives the sender's own Authorization header, unless it carries a platform key`)]
}

/**
 * What a relay's row lets reach its handler (ADR-0100): whatever a client sends up to its bound, with the client's own
 * `Authorization`.
 */
export function relayAdmission(row: EndpointRow): string {
	return `a body of any media type of at most ${bytes(row.admission?.maxBytes ?? null)} and the caller's own Authorization header`
}

/** `, answering the file …` for an endpoint whose output is an attachment: the approver sees that data leaves as a file. */
function answersFile(row: EndpointRow): string {
	if (row.output !== null && isRedirectShape(row.output)) return `, answering ${redirectReach(row.output)}`
	if (row.output !== null && isFileShape(row.output)) return `, answering ${storedFileName(row.output)}`
	const file = attachmentName(row)
	return file === null ? '' : `, answering ${file}`
}

/** `the CSV file \`notes.csv\`` for an endpoint whose output is an attachment, otherwise null. */
export function attachmentName(row: EndpointRow): string | null {
	return row.output !== null && isAttachmentShape(row.output) ? `the ${row.output.format.toUpperCase()} file \`${row.output.filename}\`` : null
}

/**
 * An output: two schemas compare as schemas; two attachments by their limits and columns; a change between a JSON
 * answer and a file widens. A file's name and its column order grant nothing, so they narrow at most.
 */
function outputChanges(name: string, from: OutputShape | null, to: OutputShape | null): Line[] {
	if (from !== null && isFileShape(from) && to !== null && isFileShape(to)) {
		return valueChange(`${name} file kind`, from.kind, to.kind)
	}
	if (from !== null && isAttachmentShape(from) && to !== null && isAttachmentShape(to)) {
		return attachmentChanges(name, from, to)
	}
	if (from !== null && isRedirectShape(from) && to !== null && isRedirectShape(to)) {
		// A redirect may go to more places: an added origin widens, a dropped one narrows.
		return setChanges(`${name} redirect`, from.origins, to.origins, 'may go to', 'no longer goes to')
	}
	if ((from === null || isSchemaOutput(from)) && (to === null || isSchemaOutput(to))) {
		return schemaChanges({ endpoint: name, side: 'output', path: '' }, from, to)
	}
	return [widening(`${name} output changes from ${outputKind(from)} to ${outputKind(to)}`)]
}

function outputKind(shape: OutputShape | null): string {
	if (shape === null) return 'none'
	if (isRedirectShape(shape)) return redirectReach(shape)
	if (isFileShape(shape)) return storedFileName(shape)
	return isAttachmentShape(shape) ? `the ${shape.format.toUpperCase()} file \`${shape.filename}\`` : 'JSON'
}

/** `a stored file of kind \`attachments\``: a file a handler wrote or read, streamed. */
export function storedFileName(shape: FileShape): string {
	return `a stored file of kind \`${shape.kind}\``
}

/** `a redirect to its own origin` or `… or https://partner.example`: where anyone who calls it may be sent. */
function redirectReach(shape: RedirectShape): string {
	return shape.origins.length === 0 ? 'a redirect to its own origin' : `a redirect to its own origin or ${listOf(shape.origins, '')}`
}

function attachmentChanges(name: string, from: AttachmentShape, to: AttachmentShape): Line[] {
	const file = `${name} file`
	const renamed = from.filename === to.filename ? [] : [narrowing(`${file} name changes from \`${from.filename}\` to \`${to.filename}\``)]
	const columns = (shape: AttachmentShape) => Object.fromEntries(shape.columns.map((column) => [column.name, column.shape]))
	return [
		...valueChange(`${file} format`, from.format, to.format),
		...renamed,
		...limitChange(`${file} size limit`, from.maxBytes, to.maxBytes),
		...limitChange(`${file} row limit`, from.maxRows, to.maxRows),
		...fieldChanges({ endpoint: name, side: 'output', path: '' }, columns(from), columns(to)),
	]
}

function admissionChanges(name: string, from: EndpointRow, to: EndpointRow): RuledLine[] {
	const before = from.admission
	const after = to.admission
	if (before === null || after === null) {
		if (before === after) return []
		return ruled('endpoint.body', [
			after === null ? narrowing(`${name} no longer admits a body`) : widening(`${name} admits a body of ${after.contentTypes.join(', ')}`),
		])
	}
	const bigger = after.maxBytes === null ? before.maxBytes !== null : before.maxBytes !== null && after.maxBytes > before.maxBytes
	const sizeChange = before.maxBytes === after.maxBytes
		? []
		: [(bigger ? widening : narrowing)(`${name} body limit changes from ${bytes(before.maxBytes)} to ${bytes(after.maxBytes)}`)]
	return [
		...ruled('endpoint.body-types', setChanges(name, before.contentTypes, after.contentTypes, 'admits', 'no longer admits')),
		...ruled('endpoint.body-limit', sizeChange),
	]
}

// ── Schemas ─────────────────────────────────────────────────────────────────────────────────────

/**
 * Where a schema change lies: the endpoint, its input or output, and the field path (`items[].stage`). The two sides
 * differ only for a removed required field: an input without it was refused before, an output without it tells less.
 */
interface SchemaSite {
	readonly endpoint: string
	readonly side: 'input' | 'output'
	readonly path: string
}

function siteLabel(site: SchemaSite): string {
	return site.path === '' ? `${site.endpoint} ${site.side}` : `${site.endpoint} ${site.side} \`${site.path}\``
}

function fieldSite(site: SchemaSite, field: string): SchemaSite {
	return { ...site, path: site.path === '' ? field : `${site.path}.${field}` }
}

function itemsSite(site: SchemaSite): SchemaSite {
	return { ...site, path: `${site.path}[]` }
}

/**
 * The values a schema admits, compared structurally: a change that can only admit fewer values narrows, any other
 * change widens. No logical implication between schemas is attempted, so an equivalent rewrite widens too.
 */
function schemaChanges(site: SchemaSite, from: SchemaShape | null, to: SchemaShape | null): Line[] {
	if (canonicalJson(from) === canonicalJson(to)) return []
	if (from === null || to === null) return shapeChange(siteLabel(site), from, to)
	const before = unwrapped(from)
	const after = unwrapped(to)
	const label = siteLabel(site)
	return [
		...flagChange(before.optional, after.optional, widening(`${label} becomes optional`), narrowing(`${label} becomes required`)),
		...flagChange(before.nullable, after.nullable, widening(`${label} admits null`), narrowing(`${label} no longer admits null`)),
		...coreChanges(site, before.core, after.core),
	]
}

interface Unwrapped {
	readonly optional: boolean
	readonly nullable: boolean
	readonly core: SchemaShape
}

function unwrapped(shape: SchemaShape): Unwrapped {
	let optional = false
	let nullable = false
	let core = shape
	for (;;) {
		if (core.type === 'optional') optional = true
		else if (core.type === 'nullable') nullable = true
		else return { optional, nullable, core }
		core = core.inner
	}
}

function flagChange(before: boolean, after: boolean, gained: Line, lost: Line): Line[] {
	return before === after ? [] : [after ? gained : lost]
}

function coreChanges(site: SchemaSite, from: SchemaShape, to: SchemaShape): Line[] {
	if (canonicalJson(from) === canonicalJson(to)) return []
	const label = siteLabel(site)
	const fromValues = finiteValues(from)
	const toValues = finiteValues(to)
	if (fromValues !== null && toValues !== null) return valueSetChanges(label, fromValues, toValues)
	if (from.type === 'object' && to.type === 'object') return fieldChanges(site, from.fields, to.fields)
	if (from.type === 'string' && to.type === 'string') return stringChanges(label, from, to)
	if (from.type === 'number' && to.type === 'number') return numberChanges(label, from, to)
	if (from.type === 'array' && to.type === 'array') {
		return [
			...lowerLimitChange(`${label} minimum items`, from.minItems, to.minItems),
			...limitChange(`${label} maximum items`, from.maxItems, to.maxItems),
			...schemaChanges(itemsSite(site), from.items, to.items),
		]
	}
	if (from.type === 'union' || to.type === 'union') {
		// The first option that accepts a value decides what projection keeps of it, so another option can pass on fields the
		// old one stripped: a removed or reordered option widens too.
		return countedAsWidening(label, 'union', optionChanges(site, optionsOf(from), optionsOf(to)))
	}
	if (from.type === 'record' && to.type === 'record') {
		return countedAsWidening(label, 'record', [
			...schemaChanges({ ...site, path: `${site.path}[key]` }, from.key, to.key),
			...schemaChanges({ ...site, path: `${site.path}[value]` }, from.value, to.value),
		])
	}
	if (from.type === 'tuple' && to.type === 'tuple') return countedAsWidening(label, 'tuple', tupleChanges(site, from, to))
	return shapeChange(label, from, to)
}

/**
 * The lines of a change inside a shape whose every change widens: each names its own path, and one that only takes
 * something away says why it widens. A rewrite the comparison finds no difference in widens too.
 */
function countedAsWidening(label: string, shape: 'record' | 'tuple' | 'union', lines: readonly Line[]): Line[] {
	if (lines.length === 0) return [widening(`${label} declares its ${shape} in another form`)]
	return lines.map((change) => change.effect === 'widens' ? change : widening(`${change.line} (any change inside a ${shape} counts as widening)`))
}

function optionsOf(shape: SchemaShape): readonly SchemaShape[] {
	return shape.type === 'union' ? shape.options : [shape]
}

/** Two tuples, position by position, then the values admitted after the last one. */
function tupleChanges(site: SchemaSite, from: TupleShape, to: TupleShape): Line[] {
	const label = siteLabel(site)
	const at = (position: string): SchemaSite => ({ ...site, path: `${site.path}[${position}]` })
	const shared = Math.min(from.items.length, to.items.length)
	const rest = from.rest !== null && to.rest !== null
		? schemaChanges(at('rest'), from.rest, to.rest)
		: from.rest !== null
		? [narrowing(`${label} no longer admits further items ${shapeText(from.rest)}`)]
		: to.rest !== null
		? [widening(`${label} admits any number of further items ${shapeText(to.rest)}`)]
		: []
	return [
		...from.items.slice(0, shared).flatMap((item, index) => schemaChanges(at(`${index}`), item, to.items[index] ?? null)),
		...from.items.slice(shared).map((item, index) => narrowing(`${label} loses item \`[${shared + index}]\` ${shapeText(item)}`)),
		...to.items.slice(shared).map((item, index) => widening(`${label} gains item \`[${shared + index}]\` ${shapeText(item)}`)),
		...rest,
	]
}

/**
 * Two unions, option by option: an option is the same one when it is equal, else when it has the same type and literal
 * fields (a discriminated union's `kind`), else the next one left of its type. Any other is a removed or a new option.
 */
function optionChanges(site: SchemaSite, from: readonly SchemaShape[], to: readonly SchemaShape[]): Line[] {
	const pairs = new Map<number, number>()
	const taken = new Set<number>()
	for (const identity of [canonicalJson, optionIdentity, (option: SchemaShape) => unwrapped(option).core.type]) {
		for (const [index, option] of from.entries()) {
			if (pairs.has(index)) continue
			const match = to.findIndex((candidate, at) => !taken.has(at) && identity(candidate) === identity(option))
			if (match === -1) continue
			pairs.set(index, match)
			taken.add(match)
		}
	}
	const label = siteLabel(site)
	const order = from.flatMap((_, index) => pairs.get(index) ?? [])
	return [
		...from.flatMap((option, index) => {
			const match = pairs.get(index)
			return match === undefined
				? [narrowing(`${label} loses option \`${optionName(from, index)}\` ${shapeText(option)}`)]
				: schemaChanges({ ...site, path: `${site.path}${optionName(from, index)}` }, option, to[match] ?? null)
		}),
		...to.flatMap((option, index) => taken.has(index) ? [] : [widening(`${label} gains option \`${optionName(to, index)}\` ${shapeText(option)}`)]),
		...(order.some((match, index) => match < (order[index - 1] ?? 0)) ? [widening(`${label} tries its options in another order`)] : []),
	]
}

/** The fields of an option that hold one literal each, as `kind: "a"`: what tells it from the other options. */
function literalFields(option: SchemaShape): string[] {
	const { core } = unwrapped(option)
	if (core.type !== 'object') return []
	return union(Object.keys(core.fields), []).flatMap((field) => {
		const shape = core.fields[field]
		return shape?.type === 'literal' ? [`${field}: ${canonicalJson(shape.value)}`] : []
	})
}

function optionIdentity(option: SchemaShape): string {
	return canonicalJson([unwrapped(option).core.type, ...literalFields(option)])
}

/** `(kind: "a")`; `(option 2)` by its position when no literal names it, and `(option 2, kind: "a")` when another shares them. */
function optionName(options: readonly SchemaShape[], index: number): string {
	const names = options.map((option) => literalFields(option).join(', '))
	const name = names[index] ?? ''
	const unique = name !== '' && names.filter((other) => other === name).length === 1
	return `(${unique ? name : [`option ${index + 1}`, ...(name === '' ? [] : [name])].join(', ')})`
}

/** A value of one kind that becomes another, both in the notation of `typeText`, without their bounds and patterns. */
function shapeChange(label: string, from: SchemaShape | null, to: SchemaShape | null): Line[] {
	const [before, after] = [from, to].map((shape) => shape === null ? 'none' : typeText(shape))
	return [widening(`${label} changes from ${shownPair(before ?? '', after ?? '', SHAPE_MAX)}`)]
}

/** The longest text of one whole shape on a line; a longer one ends in `…`. */
const SHAPE_MAX = 400

function shapeText(shape: SchemaShape): string {
	return shown(typeText(shape), 0, SHAPE_MAX)
}

/** A schema as a TypeScript-like type, with every field at any depth: `{ id: uuid, tags?: string[] }`. */
function typeText(shape: SchemaShape): string {
	switch (shape.type) {
		case 'string':
			return shape.format ?? 'string'
		case 'number':
			return shape.int ? 'integer' : 'number'
		case 'boolean':
		case 'null':
			return shape.type
		case 'literal':
			return canonicalJson(shape.value)
		case 'enum':
			return `(${shape.values.map((value) => canonicalJson(value)).join(' | ')})`
		case 'array':
			return `${typeText(shape.items)}[]`
		case 'tuple':
			return `[${[...shape.items.map(typeText), ...(shape.rest === null ? [] : [`...${typeText(shape.rest)}[]`])].join(', ')}]`
		case 'record':
			return `{ [${typeText(shape.key)}]: ${typeText(shape.value)} }`
		case 'object': {
			const fields = [...record(shape.fields)].map(([field, value]) =>
				value.type === 'optional' ? `${field}?: ${typeText(value.inner)}` : `${field}: ${typeText(value)}`
			)
			return fields.length === 0 ? '{}' : `{ ${fields.join(', ')} }`
		}
		case 'optional':
			return `(${typeText(shape.inner)} | undefined)`
		case 'nullable':
			return `(${typeText(shape.inner)} | null)`
		case 'union':
			return `(${shape.options.map(typeText).join(' | ')})`
		case 'token':
			return `signedToken(${canonicalJson(shape.purpose)})`
		case 'file':
			return `file(${canonicalJson(shape.kind)})`
	}
}

function fieldChanges(site: SchemaSite, from: Readonly<Record<string, SchemaShape>>, to: Readonly<Record<string, SchemaShape>>): Line[] {
	const label = siteLabel(site)
	const changes: Line[] = []
	for (const field of union(Object.keys(from), Object.keys(to))) {
		const before = from[field]
		const after = to[field]
		if (before === undefined) changes.push(widening(`${label} gains field \`${field}\``))
		else if (after === undefined) {
			const required = site.side === 'input' && !unwrapped(before).optional
			changes.push(required ? widening(`${label} loses required field \`${field}\``) : narrowing(`${label} loses field \`${field}\``))
		} else changes.push(...schemaChanges(fieldSite(site, field), before, after))
	}
	return changes
}

/** The values of a literal or an enum, as canonical JSON; `null` for a schema that admits more than a listed set. */
function finiteValues(shape: SchemaShape): string[] | null {
	if (shape.type === 'literal') return [canonicalJson(shape.value)]
	if (shape.type === 'enum') return shape.values.map((value) => canonicalJson(value))
	return null
}

function valueSetChanges(label: string, from: readonly string[], to: readonly string[]): Line[] {
	return setLines(from, to, {
		added: (value) => widening(`${label} admits ${shownValue(value)}`),
		removed: (value) => narrowing(`${label} no longer admits ${shownValue(value)}`),
	})
}

function stringChanges(label: string, from: StringShape, to: StringShape): Line[] {
	return [
		...constraintChange(`${label} format`, from.format, to.format),
		...lowerLimitChange(`${label} minimum length`, from.minLength, to.minLength),
		...limitChange(`${label} maximum length`, from.maxLength, to.maxLength),
		...constraintChange(`${label} pattern`, from.pattern, to.pattern),
		...constraintChange(`${label} prefix`, from.startsWith, to.startsWith),
		...constraintChange(`${label} suffix`, from.endsWith, to.endsWith),
		...constraintChange(`${label} required substring`, from.includes, to.includes),
	]
}

function numberChanges(label: string, from: NumberShape, to: NumberShape): Line[] {
	const integer = flagChange(from.int, to.int, narrowing(`${label} admits only integers`), widening(`${label} admits non-integers`))
	return [
		...integer,
		...boundChange(`${label} minimum`, { value: from.min, exclusive: from.exclusiveMin }, { value: to.min, exclusive: to.exclusiveMin }, 1),
		...boundChange(`${label} maximum`, { value: from.max, exclusive: from.exclusiveMax }, { value: to.max, exclusive: to.exclusiveMax }, -1),
		...constraintChange(`${label} multiple`, from.multipleOf, to.multipleOf),
	]
}

/** A constraint added where there was none narrows; any other change of it widens. */
function constraintChange(subject: string, before: string | number | null, after: string | number | null): Line[] {
	if (before === after) return []
	return [
		(before === null ? narrowing : widening)(`${subject} changes from ${shownValue(canonicalJson(before))} to ${shownValue(canonicalJson(after))}`),
	]
}

interface Bound {
	readonly value: number | null
	readonly exclusive: boolean
}

/**
 * A numeric bound: `direction` is 1 for a minimum (a higher one narrows) and -1 for a maximum. At the same value an
 * exclusive bound is the tighter one.
 */
function boundChange(subject: string, before: Bound, after: Bound, direction: 1 | -1): Line[] {
	if (before.value === after.value && before.exclusive === after.exclusive) return []
	const tighter = after.value !== null && (before.value === null || (after.value - before.value) * direction > 0
		|| (after.value === before.value && after.exclusive))
	return [(tighter ? narrowing : widening)(`${subject} changes from ${boundText(before)} to ${boundText(after)}`)]
}

function boundText(bound: Bound): string {
	return bound.value === null ? 'none' : `${bound.value}${bound.exclusive ? ' (exclusive)' : ''}`
}

/** A higher minimum narrows; a lower or removed one widens. `null` is no limit. */
function lowerLimitChange(subject: string, before: number | null, after: number | null): Line[] {
	if (before === after) return []
	const higher = after !== null && (before === null || after > before)
	return [(higher ? narrowing : widening)(`${subject} changes from ${before ?? 'none'} to ${after ?? 'none'}`)]
}

/** A string value bare, any other JSON value as written. */
function shownValue(json: string): string {
	const value: unknown = JSON.parse(json)
	return typeof value === 'string' ? `\`${value}\`` : shown(json)
}

function segmentsOf(path: string): string[] {
	return path === '/' ? [] : path.slice(1).split('/')
}

function audience(row: EndpointRow): string {
	if (row.kind === 'public-spa' || row.kind === 'public') return 'for anyone, without signing in'
	if (row.requirement === null) return `for anonymous ${row.kind} requests`
	return `for ${row.callers.join(', ')} callers ${requirementPhrase(row.requirement)}${row.session === undefined ? '' : ', signed in to a browser'}`
}

/** What a credentialed caller must hold: `who are members`, or `` with `notes.read` (on `note`) ``. */
export function requirementPhrase(requirement: EndpointRequirement): string {
	if (requirement.kind === 'member') return 'who are members'
	if (requirement.kind === 'anyOf') return `holding any of ${requirement.actions.map((action) => `\`${action}\``).join(', ')} globally`
	if (requirement.kind === 'capabilities') {
		const each = Object.entries(requirement.capabilities).map(([name, { action, access }]) =>
			`\`${action}\` (${access.form} \`${access.dimension}\`, as \`${name}\`)`
		)
		return `with each of ${andList(each)}`
	}
	const { action, access } = requirement
	return access.form === 'app' ? `with \`${action}\` (app-wide: a global grant)` : `with \`${action}\` (${access.form} \`${access.dimension}\`)`
}

function endpointMap(rows: readonly EndpointRow[]): Map<string, EndpointRow> {
	return new Map(rows.map((row) => [row.id, row]))
}

// ── Roles, files, tables ────────────────────────────────────────────────────────────────────────

function roleChanges(name: string, from: RoleArtifact, to: RoleArtifact): RuledLine[] {
	const role = `Role \`${name}\``
	const external = [...externalChange(name, from.external, to.external), ...viaChanges(name, from.via, to.via)]
	const grants = ruled('role.grants', setChanges(role, from.grants, to.grants, 'gains', 'loses'))
	if (from.member === null || to.member === null || from.member.scope !== to.member.scope) {
		return [...grants, ...ruled('role.membership', valueChange(`${role} membership`, from.member, to.member)), ...external]
	}
	return [
		...grants,
		...ruled(
			'role.assignable-by',
			setChanges(role, from.member.assignableBy, to.member.assignableBy, 'can be assigned by', 'can no longer be assigned by'),
		),
		...external,
	]
}

/**
 * The actions of both contracts that change how they are held (ADR-0103). One no longer held through a relation only is
 * one more action of every administrator of the application, and any role, grant or key may carry it.
 */
function heldChanges(baseline: ContractArtifact, candidate: ContractArtifact): [action: string, line: Line][] {
	const before = baseline.relationActions ?? []
	const after = candidate.relationActions ?? []
	return Object.keys(candidate.actions).filter((action) => Object.hasOwn(baseline.actions, action)).flatMap((action): [string, Line][] => {
		if (before.includes(action) === after.includes(action)) return []
		const line = after.includes(action)
			? narrowing(`Action \`${action}\` is held through a relation only: IAM takes it from every grant, policy and key that names it`)
			: widening(
				`Action \`${action}\` is no longer held through a relation only: the application's administrators hold it, and a grant may give it to anyone`,
			)
		return [[action, line]]
	})
}

/**
 * The actions of both contracts that change whether an agent's grant must name them (ADR-0109). One that need not be named
 * any more is in every grant that names no action, but for those given while it had to be named, which say that they lack it.
 */
function consentChanges(baseline: ContractArtifact, candidate: ContractArtifact): [action: string, line: Line][] {
	const before = baseline.consentActions ?? []
	const after = candidate.consentActions ?? []
	return Object.keys(candidate.actions).filter((action) => Object.hasOwn(baseline.actions, action)).flatMap((action): [string, Line][] => {
		if (before.includes(action) === after.includes(action)) return []
		return [[
			action,
			after.includes(action)
				? narrowing(`Action \`${action}\` is held by an agent only when a person allows it by name: an agent whose grant names no action loses it`)
				: widening(
					`Action \`${action}\` no longer has to be allowed by name: an agent whose grant names no action holds it for its person, unless the grant was given while the name was asked for`,
				),
		]]
	})
}

/** Each job of `contract` with an action held through a relation only: the only holder that needs no row (ADR-0103). */
function relationOnlyHolds(contract: ContractArtifact): [job: string, action: string][] {
	return Object.entries(contract.jobs).flatMap(([job, { actions }]) =>
		actions.filter((action) => contract.relationActions?.includes(action)).map((action): [string, string] => [job, action])
	)
}

/** A relation a role holds actions through: each action held where a row names the holder widens, as a grant does. */
function viaChanges(
	name: string,
	before: Readonly<Record<string, readonly string[]>> | undefined,
	after: Readonly<Record<string, readonly string[]>> | undefined,
): RuledLine[] {
	const from = before ?? {}
	const to = after ?? {}
	return ruled(
		'role.via',
		union(Object.keys(from), Object.keys(to)).flatMap((relation) =>
			setChanges(`Role \`${name}\` through relation \`${relation}\``, from[relation] ?? [], to[relation] ?? [], 'gains', 'loses')
		),
	)
}

/**
 * The relations of the vocabulary: one grants nothing until a role holds actions through it (`role.via`), so a new one is
 * neutral; another dimension moves every row's reach.
 */
function relationChanges(before: ContractArtifact['relations'], after: ContractArtifact['relations']): RuledLine[] {
	const from = before ?? {}
	const to = after ?? {}
	return ruled(
		'application.relation',
		union(Object.keys(from), Object.keys(to)).flatMap((relation): Line[] => {
			const was = from[relation]
			const is = to[relation]
			if (was === undefined) return is === undefined ? [] : [neutral(`New relation \`${relation}\` at a ${is.dimension}`)]
			if (is === undefined) return [narrowing(`Relation \`${relation}\` is removed`)]
			return valueChange(`Relation \`${relation}\` dimension`, was.dimension, is.dimension)
		}),
	)
}

/**
 * What a table's rows confer: a new source makes every row it holds a grant, and every insert a delegation, so it widens;
 * a longer or open-ended delegation, or one a writer may make to itself, widens too.
 */
function confersChanges(name: string, before: TablePolicyArtifact['confers'], after: TablePolicyArtifact['confers']): Line[] {
	const from = before ?? {}
	const to = after ?? {}
	return union(Object.keys(from), Object.keys(to)).flatMap((relation): Line[] => {
		const subject = `Table \`${name}\` relation \`${relation}\``
		const was = from[relation]
		const is = to[relation]
		if (was === undefined) {
			if (is === undefined) return []
			const assign = is.assign === null
				? 'no handler inserts a row'
				: `an insert delegates it${is.assign.maxDays === null ? '' : ` for at most ${is.assign.maxDays} days`}${
					is.assign.self ? ', to its writer too' : ''
				}`
			return [widening(`Table \`${name}\` confers relation \`${relation}\` on \`${is.principal}\` at \`${is.node}\`; ${assign}`)]
		}
		if (is === undefined) return [narrowing(`Table \`${name}\` no longer confers relation \`${relation}\``)]
		const lines: Line[] = [
			...valueChange(`${subject} principal`, was.principal, is.principal),
			...valueChange(`${subject} node`, was.node, is.node),
			...(was.expires !== null && is.expires === null
				? [widening(`${subject} no longer expires`)]
				: valueChange(`${subject} expiry`, was.expires, is.expires)),
			...(was.when === undefined && is.when !== undefined
				? [narrowing(`${subject} is conferred only by a row its condition holds`)]
				: valueChange(`${subject} condition`, was.when, is.when)),
		]
		if (was.assign === null || is.assign === null) return [...lines, ...valueChange(`${subject} assignment`, was.assign, is.assign)]
		return [
			...lines,
			...limitChange(`${subject} delegation days`, was.assign.maxDays, is.assign.maxDays),
			...(was.assign.self === is.assign.self
				? []
				: [(is.assign.self ? widening : narrowing)(`${subject} ${is.assign.self ? 'may' : 'may no longer'} be delegated by a writer to itself`)]),
		]
	})
}

/**
 * What a table's rows reveal: a new reveal, a new action or a higher node widens what a relation reaches; a lost one,
 * or an added condition, narrows; any other change of the condition widens.
 */
function revealsChanges(name: string, before: TablePolicyArtifact['reveals'], after: TablePolicyArtifact['reveals']): Line[] {
	const from = before ?? {}
	const to = after ?? {}
	return union(Object.keys(from), Object.keys(to)).flatMap((relation): Line[] => {
		const subject = `Table \`${name}\` reveals to relation \`${relation}\``
		const was = from[relation]
		const is = to[relation]
		if (was === undefined) {
			if (is === undefined) return []
			return [
				widening(`${subject} its \`${is.to}\` for ${is.actions.map((action) => `\`${action}\``).join(', ')}`),
				...revealAssignChanges(subject, name, undefined, is.assign),
			]
		}
		if (is === undefined) return [narrowing(`${subject} nothing any more`)]
		const added = is.actions.filter((action) => !was.actions.includes(action))
		const removed = was.actions.filter((action) => !is.actions.includes(action))
		return [
			...valueChange(`${subject} node`, was.to, is.to),
			...(added.length === 0 ? [] : [widening(`${subject} its \`${is.to}\` also for ${added.map((action) => `\`${action}\``).join(', ')}`)]),
			...(removed.length === 0 ? [] : [narrowing(`${subject} its \`${is.to}\` no longer for ${removed.map((action) => `\`${action}\``).join(', ')}`)]),
			...(was.when === undefined && is.when !== undefined
				? [narrowing(`${subject} only a row its condition holds`)]
				: valueChange(`${subject} condition`, was.when, is.when)),
			...revealAssignChanges(subject, name, was.assign, is.assign),
		]
	})
}

/**
 * What a table's rows reveal to a grant at their node, or at the node their path names: a new reveal, a new action or
 * another node widens what a member reads; a lost one, or an added condition, narrows; any other change of the condition
 * widens. Through a path the insert picks the node, so its `assign` is shown as a reveal's.
 */
function memberRevealsChanges(
	name: string,
	paths: TablePolicyArtifact['readThrough'],
	before: TablePolicyArtifact['memberReveals'],
	after: TablePolicyArtifact['memberReveals'],
): Line[] {
	const from = before ?? {}
	const to = after ?? {}
	return union(Object.keys(from), Object.keys(to)).flatMap((dimension): Line[] => {
		const column = paths?.[dimension]
		const subject = column === undefined
			? `Table \`${name}\` reveals to a member of its \`${dimension}\``
			: `Table \`${name}\` reveals to a member of the \`${dimension}\` its path \`${column}\` names`
		const was = from[dimension]
		const is = to[dimension]
		if (was === undefined) {
			if (is === undefined) return []
			return [
				widening(`${subject} its \`${is.to}\` for ${is.actions.map((action) => `\`${action}\``).join(', ')}`),
				...revealAssignChanges(subject, name, undefined, is.assign),
			]
		}
		if (is === undefined) return [narrowing(`${subject} nothing any more`)]
		const added = is.actions.filter((action) => !was.actions.includes(action))
		const removed = was.actions.filter((action) => !is.actions.includes(action))
		return [
			...valueChange(`${subject} node`, was.to, is.to),
			...(added.length === 0 ? [] : [widening(`${subject} its \`${is.to}\` also for ${added.map((action) => `\`${action}\``).join(', ')}`)]),
			...(removed.length === 0 ? [] : [narrowing(`${subject} its \`${is.to}\` no longer for ${removed.map((action) => `\`${action}\``).join(', ')}`)]),
			...(was.when === undefined && is.when !== undefined
				? [narrowing(`${subject} only a row its condition holds`)]
				: valueChange(`${subject} condition`, was.when, is.when)),
			...revealAssignChanges(subject, name, was.assign, is.assign),
		]
	})
}

/** A secondary read path: a new one, or another column, widens what a `Within` of its dimension reads; a lost one narrows. */
function readThroughChanges(name: string, before: TablePolicyArtifact['readThrough'], after: TablePolicyArtifact['readThrough']): Line[] {
	const from = before ?? {}
	const to = after ?? {}
	return union(Object.keys(from), Object.keys(to)).flatMap((dimension): Line[] => {
		const was = from[dimension]
		const is = to[dimension]
		const subject = `A read of \`${dimension}\` reaches table \`${name}\``
		if (was === undefined) return is === undefined ? [] : [widening(`${subject} through \`${is}\``)]
		if (is === undefined) return [narrowing(`${subject} no longer: its path through \`${was}\` is removed`)]
		return was === is ? [] : [widening(`${subject} through \`${is}\` instead of \`${was}\``)]
	})
}

/**
 * The actions a Ref holds through a secondary path: a new one widens who acts on the table's rows, and hands the action
 * to whoever inserts the path's column, bounded by the writer's own; a lost one narrows.
 */
function writeThroughChanges(
	name: string,
	paths: TablePolicyArtifact['readThrough'],
	before: TablePolicyArtifact['writeThrough'],
	after: TablePolicyArtifact['writeThrough'],
): Line[] {
	const from = before ?? {}
	const to = after ?? {}
	const list = (actions: readonly string[]) => actions.map((action) => `\`${action}\``).join(', ')
	return union(Object.keys(from), Object.keys(to)).flatMap((dimension): Line[] => {
		const was = from[dimension] ?? []
		const is = to[dimension] ?? []
		const added = is.filter((action) => !was.includes(action))
		const removed = was.filter((action) => !is.includes(action))
		const column = paths?.[dimension]
		const subject = `A grant at a \`${dimension}\` that table \`${name}\`'s path${column === undefined ? '' : ` \`${column}\``} names`
		return [
			...(added.length === 0 ? [] : [
				widening(
					`${subject} also holds ${
						list(added)
					} on its rows, writes included; whoever inserts the path's column must hold each there, and rows written before keep the node they name`,
				),
			]),
			...(removed.length === 0 ? [] : [narrowing(`${subject} no longer holds ${list(removed)} on its rows`)]),
		]
	})
}

/** An insert that picks the node a reveal holds at delegates: a new bound widens, `self` widens, losing either narrows. */
function revealAssignChanges(subject: string, name: string, was: RevealsArtifact['assign'], is: RevealsArtifact['assign']): Line[] {
	if (was?.self === is?.self) return []
	if (is === undefined) return [narrowing(`${subject} no longer at a node an insert into \`${name}\` picks`)]
	if (is.self) return [widening(`${subject} at a node an insert into \`${name}\` picks, its writer's own included`)]
	if (was === undefined) return [widening(`${subject} at a node an insert into \`${name}\` picks, never its writer's own`)]
	return [narrowing(`${subject} at a node an insert into \`${name}\` picks no longer its writer's own`)]
}

/** An action's condition narrows every grant of it on the table: a new one narrows, a lost one widens, any change widens. */
function whenChanges(name: string, before: TablePolicyArtifact['when'], after: TablePolicyArtifact['when']): Line[] {
	const from = before ?? {}
	const to = after ?? {}
	return union(Object.keys(from), Object.keys(to)).flatMap((action): Line[] => {
		const was = from[action]
		const is = to[action]
		if (was === undefined) return is === undefined ? [] : [narrowing(`\`${action}\` holds a row of \`${name}\` only under its condition`)]
		if (is === undefined) return [widening(`\`${action}\` holds every row of \`${name}\` its grant reaches: its condition is removed`)]
		return valueChange(`\`${action}\` condition on \`${name}\``, was, is)
	})
}

/**
 * An access view's SQL decides which rows of the table a relation reaches (ADR-0076), and its writers are bound by
 * nothing: a new or changed one widens with closer review, a removed one narrows.
 */
function accessChanges(name: string, before: TablePolicyArtifact['access'], after: TablePolicyArtifact['access']): Line[] {
	const from = before ?? {}
	const to = after ?? {}
	return union(Object.keys(from), Object.keys(to)).flatMap((relation): Line[] => {
		const was = from[relation]
		const is = to[relation]
		if (is === undefined) {
			return was === undefined ? [] : [narrowing(`Relation \`${relation}\` no longer reaches the rows of \`${name}\` that view \`${was.view}\` lists`)]
		}
		const reach = `Relation \`${relation}\` reaches the rows of \`${name}\` that view \`${is.view}\` lists for ${accessBindings(is)}`
		if (was === undefined) return [closer('off-road', reach)]
		if (sameAccess(was, is)) return []
		return [closer('off-road', `${reach}, instead of view \`${was.view}\` for ${accessBindings(was)}`)]
	})
}

function accessBindings(access: AccessArtifact): string {
	const bound: string[] = []
	if (access.principal !== null) bound.push(`the caller in \`${access.principal}\``)
	if (access.member !== null) bound.push(`the nodes it is held inside in \`${access.member}\``)
	return bound.join(' and ')
}

/** A relation's condition narrows only that relation's terms of an action: a new one narrows, a lost or changed one widens. */
function relationWhenChanges(name: string, before: TablePolicyArtifact['relationWhen'], after: TablePolicyArtifact['relationWhen']): Line[] {
	const from = before ?? {}
	const to = after ?? {}
	return union(Object.keys(from), Object.keys(to)).flatMap((relation): Line[] => {
		const was = from[relation] ?? {}
		const is = to[relation] ?? {}
		return union(Object.keys(was), Object.keys(is)).flatMap((action): Line[] => {
			const old = was[action]
			const now = is[action]
			const subject = `\`${action}\` through relation \`${relation}\``
			if (old === undefined) return now === undefined ? [] : [narrowing(`${subject} holds a row of \`${name}\` only under its condition`)]
			if (now === undefined) return [widening(`${subject} holds every row of \`${name}\` the relation reaches: its condition is removed`)]
			return valueChange(`${subject} condition on \`${name}\``, old, now)
		})
	})
}

/** An external role may be held by a person from outside the organization (ADR-0051). */
function externalChange(name: string, before: true | undefined, after: true | undefined): RuledLine[] {
	if (before === after) return []
	return ruled('role.external', [
		after === true
			? widening(`Role \`${name}\` may be held by external principals, people from outside the organization`)
			: narrowing(`Role \`${name}\` may no longer be held by external principals`),
	])
}

/** `image/png, at most 262144 bytes, served only after a clean scan`, and `, shown inline` for an inline kind. */
function fileKindPhrase(kind: FileKindArtifact): string {
	return `${listOf(kind.types, 'no types')}, at most ${bytes(kind.maxBytes)}${kind.scan === true ? ', served only after a clean scan' : ''}${
		kind.inline === true ? ', shown inline' : ''
	}`
}

function fileKindChanges(name: string, from: FileKindArtifact, to: FileKindArtifact): RuledLine[] {
	const kind = `File kind \`${name}\``
	return [
		...ruled('file-kind.types', setChanges(kind, from.types, to.types, 'admits', 'no longer admits')),
		...ruled('file-kind.size-limit', limitChange(`${kind} size limit`, from.maxBytes, to.maxBytes)),
		...ruled(
			'file-kind.scan',
			flagChange(
				from.scan === true,
				to.scan === true,
				narrowing(`${kind} serves a file only after a clean scan`),
				widening(`${kind} no longer waits for a scan`),
			),
		),
		...ruled(
			'file-kind.inline',
			flagChange(
				from.inline === true,
				to.inline === true,
				widening(`${kind} shows its files inline instead of as downloads`),
				narrowing(`${kind} serves its files as downloads`),
			),
		),
	]
}

/**
 * `` `deals.write` writes `deal_attachments.file` (attachments) ``, for each action that inserts or updates the column: a
 * file's reach is the reach of the column that holds it.
 */
function fileColumnLines(name: string, table: TablePolicyArtifact): Line[] {
	return Object.entries(table.files ?? {}).map(([column, kind]) => {
		const writers = [
			...(table.insert.includes(column) ? tableActions(table.actions.insert) : []),
			...(table.update.includes(column) ? tableActions(table.actions.update) : []),
			...tableActions(table.columns[column]?.write ?? null),
		]
		const holder = `\`${name}.${column}\` (${kind})`
		return neutral(
			writers.length === 0 ? `No action writes ${holder}` : `${[...new Set(writers)].map((action) => `\`${action}\``).join(' and ')} writes ${holder}`,
		)
	})
}

function fileChanges(name: string, from: FileCollectionArtifact, to: FileCollectionArtifact): RuledLine[] {
	const files = `File collection \`${name}\``
	const linkChange = fileLinkChanges(files, from.link, to.link)
	// Without scanning, an upload is served the moment it is written.
	const scanChange = (from.scan === true) === (to.scan === true)
		? []
		: [
			to.scan === true
				? narrowing(`${files} scans every upload for malware before serving it`)
				: widening(`${files} stops scanning uploads for malware`),
		]
	return [
		...ruled('file-collection.owner', valueChange(`${files} owner`, from.owner, to.owner)),
		...ruled('file-collection.read', valueChange(`${files} read action`, from.read, to.read)),
		...ruled('file-collection.write', valueChange(`${files} write action`, from.write, to.write)),
		...ruled('file-collection.delete', valueChange(`${files} delete action`, from.delete, to.delete)),
		...ruled('file-collection.size-limit', limitChange(`${files} size limit`, from.maxBytes, to.maxBytes)),
		...ruled('file-collection.per-owner', limitChange(`${files} limit per owner`, from.maxPerOwner, to.maxPerOwner)),
		...ruled('file-collection.types', setChanges(files, from.types, to.types, 'accepts', 'no longer accepts')),
		...ruled('file-collection.link', linkChange),
		...ruled('file-collection.scan', scanChange),
	]
}

/** The share links a collection's `link` reaches it through: every link mount of its owner, or the named ones. */
function linkReach(link: true | readonly string[]): string {
	return link === true ? 'share links' : `the share links of mount ${listOf(link, 'none')}`
}

function fileLinkChanges(files: string, from: boolean | readonly string[], to: boolean | readonly string[]): Line[] {
	if (from === to) return []
	if (to === false) return [narrowing(`${files} is no longer reachable through share links`)]
	if (from === false) return [widening(`${files} becomes reachable through ${linkReach(to)}`)]
	if (to === true) return [widening(`${files} becomes reachable through the share links of every link mount bound to its owner`)]
	if (from === true) return [narrowing(`${files} is reachable only through ${linkReach(to)}`)]
	return setChanges(files, from, to, 'becomes reachable through the share links of mount', 'is no longer reachable through the share links of mount')
}

/**
 * A new table's line. An application table names its reason and every action, because each one reaches every row of
 * it for a global holder.
 */
/** The actions besides the read action with which an `app` endpoint reads every row, or counts it only. */
function appReachClauses(table: TablePolicyArtifact): string {
	const { appRead = [], appCount = [] } = table.actions
	return [
		...(appRead.length === 0 ? [] : [`, read app-wide with ${listOf(appRead, '')}`]),
		...(appCount.length === 0 ? [] : [`, counted app-wide with ${listOf(appCount, '')}`]),
	].join('')
}

/** One operation's actions as the approver reads them: `` `a` `` or `` `a` or `b` ``, and who a read of `'any'` admits. */
function actionsText(actions: TableActionArtifact): string {
	if (actions === READ_ANY) return `\`${READ_ANY}\` (every app endpoint, job and webhook)`
	return tableActions(actions).map((action) => `\`${action}\``).join(' or ')
}

function newTableLine(name: string, table: TablePolicyArtifact): string {
	// A view's rows lie where its SQL puts them: the approver reads the view's query beside its policy (ADR-0072).
	if (table.view === true) {
		const scope = table.scope.mode === 'child' ? `under \`${table.scope.parent}\` by \`${table.scope.column}\`` : 'by every site'
		return `New view policy \`${name}\`, read ${scope} with ${actionsText(table.actions.read)}${appReachClauses(table)}`
	}
	if (table.scope.mode !== 'app') return `New table policy \`${name}\` read with ${actionsText(table.actions.read)}${appReachClauses(table)}`
	const { read, insert, update, delete: remove } = table.actions
	const writes = [
		...(insert === null ? [] : [`inserted with ${actionsText(insert)}`]),
		...(update === null ? [] : [`updated with ${actionsText(update)}`]),
		...(remove === null ? [] : [`removed with ${actionsText(remove)}`]),
	]
	return `New application table \`${name}\` (${table.scope.reason}), read with ${actionsText(read)}${writes.map((write) => `, ${write}`).join('')}`
}

/**
 * One operation's actions: a single action replaced by another reads as the change it always was; otherwise each action
 * the operation gains widens and each it loses narrows.
 */
function operationChanges(table: string, operation: string, from: TableActionArtifact | null, to: TableActionArtifact | null): Line[] {
	// Either way it widens: `'any'` reaches every app endpoint, job and webhook, and a list a public procedure and a scoped site.
	if (operation === 'read' && from !== null && to !== null && (from === READ_ANY) !== (to === READ_ANY)) {
		return [widening(`${table} is read with ${actionsText(to)} instead of ${actionsText(from)}`)]
	}
	if ((from === null || typeof from === 'string') && (to === null || typeof to === 'string')) {
		return valueChange(`${table} ${operation} action`, from, to)
	}
	const verb = operation === 'read' ? 'read' : operation === 'delete' ? 'removed' : `${operation}d`
	return setChanges(table, tableActions(from), tableActions(to), `is ${verb} with`, `is no longer ${verb} with`)
}

function tableChanges(name: string, from: TablePolicyArtifact, to: TablePolicyArtifact): RuledLine[] {
	const table = `Table \`${name}\``
	const columns: RuledLine[] = []
	for (const column of union(Object.keys(from.columns), Object.keys(to.columns))) {
		const subject = `Column \`${name}.${column}\``
		const before: ColumnPolicyArtifact = from.columns[column] ?? {}
		const after: ColumnPolicyArtifact = to.columns[column] ?? {}
		if (before.read === undefined && after.read !== undefined) {
			columns.push(
				...ruled('table.column-read', [narrowing(`${subject} is read with ${actionsText(after.read)} instead of ${actionsText(from.actions.read)}`)]),
			)
		} else if (before.read !== undefined && after.read === undefined) {
			// Without its own policy the column falls back to the table's read action (ADR-0050 §3).
			columns.push(
				...ruled('table.column-read', [
					widening(`${subject} loses its read policy ${actionsText(before.read)} and is read with ${actionsText(to.actions.read)}`),
				]),
			)
		} else if (typeof before.read === 'string' && typeof after.read === 'string') {
			columns.push(...ruled('table.column-read', valueChange(`${subject} read action`, before.read, after.read)))
		} else if (before.read !== undefined && after.read !== undefined) {
			// A list: each action the column gains widens, each it loses narrows.
			columns.push(
				...ruled('table.column-read', setChanges(subject, tableActions(before.read), tableActions(after.read), 'is read with', 'is no longer read with')),
			)
		}
		// A column's own write actions update the table too; the update list's lines cover the rest.
		if (before.write === undefined && after.write !== undefined) {
			columns.push(...ruled('table.column-write', [widening(`${subject} is updated with its own write action ${actionsText(after.write)}`)]))
		} else if (before.write !== undefined && after.write === undefined) {
			columns.push(...ruled('table.column-write', [narrowing(`${subject} is no longer updated with its own write action ${actionsText(before.write)}`)]))
		} else if (typeof before.write === 'string' && typeof after.write === 'string') {
			columns.push(...ruled('table.column-write', valueChange(`${subject} write action`, before.write, after.write)))
		} else if (before.write !== undefined && after.write !== undefined) {
			// A list: each action the column gains widens, each it loses narrows.
			columns.push(
				...ruled(
					'table.column-write',
					setChanges(
						subject,
						tableActions(before.write),
						tableActions(after.write),
						'is updated with its own write action',
						'is no longer updated with its own write action',
					),
				),
			)
		}
	}
	return [
		...ruled('table.view', from.view === to.view ? [] : [neutral(to.view === true ? `${table} becomes a view` : `${table} is no longer a view`)]),
		...ruled('table.scope', valueChange(`${table} scope`, from.scope, to.scope)),
		...ruled('table.read', operationChanges(table, 'read', from.actions.read, to.actions.read)),
		...ruled('table.insert', operationChanges(table, 'insert', from.actions.insert, to.actions.insert)),
		...ruled('table.update', operationChanges(table, 'update', from.actions.update, to.actions.update)),
		...ruled('table.delete', operationChanges(table, 'delete', from.actions.delete, to.actions.delete)),
		// An appRead action reads every row app-wide and an appCount action counts it: each new one widens.
		...ruled(
			'table.app-read',
			setChanges(table, from.actions.appRead ?? [], to.actions.appRead ?? [], 'is read app-wide with', 'is no longer read app-wide with'),
		),
		...ruled(
			'table.app-count',
			setChanges(table, from.actions.appCount ?? [], to.actions.appCount ?? [], 'is counted app-wide with', 'is no longer counted app-wide with'),
		),
		...ruled('table.insert-columns', setChanges(table, from.insert, to.insert, 'accepts inserts of', 'no longer accepts inserts of')),
		...ruled('table.update-columns', setChanges(table, from.update, to.update, 'accepts updates of', 'no longer accepts updates of')),
		...ruled('table.version', valueChange(`${table} version column`, from.version, to.version)),
		...ruled('table.creator', valueChange(`${table} creator column`, from.createdBy, to.createdBy)),
		...columns,
		...ruled('table.file-column', fileColumnChanges(name, from.files ?? {}, to.files ?? {})),
		...ruled('table.confers', confersChanges(name, from.confers, to.confers)),
		...ruled('table.when', whenChanges(name, from.when, to.when)),
		...ruled('table.relation-when', relationWhenChanges(name, from.relationWhen, to.relationWhen)),
		...ruled('table.reveals', revealsChanges(name, from.reveals, to.reveals)),
		...ruled('table.read-through', readThroughChanges(name, from.readThrough, to.readThrough)),
		...ruled('table.write-through', writeThroughChanges(name, to.readThrough, from.writeThrough, to.writeThrough)),
		...ruled('table.member-reveals', memberRevealsChanges(name, to.readThrough, from.memberReveals, to.memberReveals)),
		...ruled('table.access', accessChanges(name, from.access, to.access)),
	]
}

/** A column that starts or stops holding files, or holds another kind; who writes it is `fileColumnLines`'. */
function fileColumnChanges(name: string, from: Readonly<Record<string, string>>, to: Readonly<Record<string, string>>): Line[] {
	return union(Object.keys(from), Object.keys(to)).flatMap((column): Line[] => {
		const subject = `Column \`${name}.${column}\``
		const before = from[column]
		const after = to[column]
		if (before === undefined) return after === undefined ? [] : [neutral(`${subject} holds files of kind \`${after}\``)]
		if (after === undefined) return [neutral(`${subject} no longer holds files`)]
		return valueChange(`${subject} file kind`, before, after)
	})
}

// ── Generic comparisons ─────────────────────────────────────────────────────────────────────────

interface KeyedLines<T> {
	added(key: string, value: T): string | Line
	removed(key: string, value: T): string | readonly Line[]
	changed(key: string, before: T, after: T): readonly RuledLine[]
}

/**
 * A new key widens, a removed key narrows; a key in both is compared by `changed` unless the two are equal. Each line is
 * placed on the key as a subject of `kind`; an added or removed key's line is under `<kind>.added` or `<kind>.removed`.
 */
function compareKeyed<T>(
	changes: Changes,
	kind: ChangeSubjectKind,
	before: ReadonlyMap<string, T>,
	after: ReadonlyMap<string, T>,
	lines: KeyedLines<T>,
): void {
	for (const key of union([...before.keys()], [...after.keys()])) {
		const from = before.get(key)
		const to = after.get(key)
		const subject = subjectOf(kind, key)
		if (from === undefined && to !== undefined) {
			const added = lines.added(key, to)
			changes.add(subject, ...ruled(`${kind}.added`, [typeof added === 'string' ? widening(added) : added]))
		} else if (from !== undefined && to === undefined) {
			const removed = lines.removed(key, from)
			changes.add(subject, ...ruled(`${kind}.removed`, typeof removed === 'string' ? [narrowing(removed)] : removed))
		} else if (from !== undefined && to !== undefined && canonicalJson(from) !== canonicalJson(to)) {
			changes.add(subject, ...lines.changed(key, from, to))
		}
	}
}

/** The values one list gains and loses, in order. */
function setLines(
	before: readonly string[],
	after: readonly string[],
	lines: { added(value: string): Line; removed(value: string): Line },
): Line[] {
	return union(before, after).flatMap((value) => {
		if (!before.includes(value)) return [lines.added(value)]
		if (!after.includes(value)) return [lines.removed(value)]
		return []
	})
}

function setChanges(subject: string, before: readonly string[], after: readonly string[], gains: string, loses: string): Line[] {
	return setLines(before, after, {
		added: (value) => widening(`${subject} ${gains} \`${value}\``),
		removed: (value) => narrowing(`${subject} ${loses} \`${value}\``),
	})
}

/**
 * The words IAM shows a person signing in, setting a password or accepting an invitation of this application, and the
 * wording of its e-mails, which carry IAM's one-time links. They grant nothing, but the approver reads every change.
 */
function presentationChanges(baseline: ContractArtifact, candidate: ContractArtifact): RuledLine[] {
	const changes: RuledLine[] = []
	if (baseline.displayName !== candidate.displayName) {
		changes.push(...ruled('application.display-name', [
			widening(
				candidate.displayName === undefined
					? 'IAM no longer names the application on its sign-in, password and invitation pages and e-mails'
					: `IAM names the application ${shown(JSON.stringify(candidate.displayName))} on its sign-in, password and invitation pages and e-mails`,
			),
		]))
	}
	if (baseline.locale !== candidate.locale) {
		changes.push(
			...ruled('application.locale', [
				widening(`IAM speaks \`${candidate.locale ?? 'its default language'}\` on the application's sign-in, password and invitation pages and e-mails`),
			]),
		)
	}
	const changed = MESSAGE_KINDS.flatMap((kind) =>
		LOCALES.filter((locale) => canonicalJson(baseline.mail?.[kind]?.[locale] ?? null) !== canonicalJson(candidate.mail?.[kind]?.[locale] ?? null))
			.map((locale) => `\`${kind}\` in \`${locale}\``)
	)
	if (changed.length > 0) {
		changes.push(...ruled('application.mail', [widening(`The application's wording of IAM's e-mails changes: ${changed.join(', ')}`)]))
	}
	return changes
}

/**
 * The application's own people: who administers its global roles in IAM's console, who lists everyone holding one of
 * its roles, whether that list shows labels, which spell users' addresses, and who signs one of them out.
 */
function peopleChanges(baseline: ContractArtifact, candidate: ContractArtifact): RuledLine[] {
	const changes: RuledLine[] = []
	const before = baseline.members
	const after = candidate.members
	if (before?.manage !== after?.manage || before?.list !== after?.list) {
		changes.push(
			...ruled('application.people', [
				after === undefined
					? narrowing('The application no longer declares its own people: only an IAM administrator grants its roles, and nobody lists them')
					: closer(
						'people',
						`Holders of \`${after.manage}\` grant and revoke the application's global roles in IAM's console, and holders of \`${after.list}\` list everyone holding one of its roles`,
					),
			]),
		)
	}
	if (before?.signOut !== after?.signOut) {
		changes.push(
			...ruled('application.sign-out', [
				after?.signOut === undefined
					? narrowing('The application no longer signs its people out of the installation for anybody else')
					: closer(
						'people',
						`Holders of \`${after.signOut}\` in the whole application sign any person holding one of its roles out of every application of the installation`,
					),
			]),
		)
	}
	if (baseline.directory !== candidate.directory) {
		changes.push(
			...ruled('application.directory', [
				candidate.directory === 'labels'
					? closer('people', "Holders of the application's members.list action see each person's label, which spells a user's email address")
					: narrowing("Holders of the application's members.list action no longer see labels"),
			]),
		)
	}
	return changes
}

/**
 * The terminal identification page (ADR-0067): with it, an administrator may list the application on an enrolled
 * terminal, and the application then names which person signs in there, within the terminal's ceiling.
 */
function terminalChanges(baseline: ContractArtifact, candidate: ContractArtifact): RuledLine[] {
	const before = baseline.terminal?.identify
	const after = candidate.terminal?.identify
	if (before === after) return []
	if (after === undefined) return ruled('application.terminal', [narrowing('The application no longer identifies people at enrolled terminals')])
	return ruled('application.terminal', [
		closer(
			'terminal',
			`The application identifies people at enrolled terminals on \`${after}\` and asserts who signs in there, within each terminal's ceiling`,
		),
	])
}

/**
 * Web Push (ADR-0088): the declaration gives the application the framework's push rows under `/__fabrika/push`, and
 * with them the browsers' push services as the places its notifications are announced to.
 */
function notificationsChanges(baseline: ContractArtifact, candidate: ContractArtifact): RuledLine[] {
	const before = baseline.notifications === true
	const after = candidate.notifications === true
	if (before === after) return []
	return ruled('application.notifications', [
		after
			? widening(
				"The application notifies people through Web Push: it gains the push rows under `/__fabrika/push`, and announces notifications through the browsers' push services",
			)
			: narrowing('The application no longer notifies people through Web Push'),
	])
}

/**
 * A live connection (ADR-0105): the declaration gives the application the framework's rows under `/__fabrika/live`. Its
 * open pages hear that something they show changed, and read it again under the same access.
 */
function realtimeChanges(baseline: ContractArtifact, candidate: ContractArtifact): RuledLine[] {
	const before = baseline.realtime === true
	const after = candidate.realtime === true
	if (before === after) return []
	return ruled('application.realtime', [
		after
			? widening(
				"A signed-in person's open page holds a live connection (`/__fabrika/live`) and hears when something it shows changed, never what",
			)
			: narrowing("People's open pages no longer hold a live connection"),
		...(after && Object.values(candidate.tables).some((table) => table.live !== undefined)
			? [neutral(
				'The deploy puts triggers in the database that write down which tables changed. A Postgres application goes back to framework release 0.9.0-dev.115 or older only after a deploy without `realtime`, which takes them away',
			)]
			: []),
	])
}

/**
 * Who sees who else is there (ADR-0112): each room with what it takes to join it, what one says of oneself there, and
 * whether a person from outside is shown anybody; and who sees who has the application open.
 */
function presenceChanges(baseline: ContractArtifact, candidate: ContractArtifact): RuledLine[] {
	const lines = union(Object.keys(baseline.rooms ?? {}), Object.keys(candidate.rooms ?? {})).flatMap((name) => {
		const [was, is] = [ownRoom(baseline, name), ownRoom(candidate, name)]
		if (is === undefined) return [narrowing(`Room \`${name}\` is removed: nobody sees who else is there`)]
		const who = `Whoever holds \`${is.action}\` on a \`${is.on}\` sees who else has it open (room \`${name}\`)`
		const said = `, and of each ${listOf(fieldsOf(is), 'nothing more')}`
		if (was === undefined) return [widening(`${who}${said}`), ...(is.showToExternal === 'active' ? [widening(activeLine(name))] : [])]
		const gained = !alike(was.state, is.state)
		return [
			...(was.on !== is.on || was.action !== is.action
				? [widening(`${who}${said}`)]
				: gained
				? [widening(`In room \`${name}\` people say ${listOf(fieldsOf(is), 'nothing')} of themselves`)]
				: []),
			...(was.showToExternal === is.showToExternal
				? (is.showToExternal === 'active' && !alike(was.expires, is.expires) ? [widening(activeLine(name))] : [])
				: [is.showToExternal === 'active' ? widening(activeLine(name)) : narrowing(`Room \`${name}\` no longer shows anybody to a person from outside`)]),
			...(alike(was.expires, is.expires) ? [] : [neutral(`In room \`${name}\` ${expiresPhrase(is)}`)]),
		]
	})
	const [saw, sees] = [baseline.online?.action, candidate.online?.action]
	if (saw !== sees) {
		lines.push(
			sees === undefined
				? narrowing('Nobody sees any more who has the application open')
				: widening(`Whoever of the organisation's own people holds \`${sees}\` in the whole application sees who of them has it open`),
		)
	}
	return ruled('application.presence', lines)
}

const alike = (one: unknown, other: unknown): boolean => canonicalJson(one ?? null) === canonicalJson(other ?? null)
const ownRoom = ({ rooms = {} }: ContractArtifact, name: string): RoomArtifact | undefined => Object.hasOwn(rooms, name) ? rooms[name] : undefined
const fieldsOf = ({ state }: RoomArtifact): readonly string[] => state.type === 'object' ? Object.keys(state.fields).sort(compareText) : []
const activeLine = (name: string): string => `Room \`${name}\` shows a person from outside whoever is active there right now, by their id`
const expiresPhrase = ({ expires = {} }: RoomArtifact): string => {
	const fields = Object.entries(expires).map(([field, seconds]) => `\`${field}\` turns off after ${seconds} s`)
	return fields.length === 0 ? 'nothing turns off by itself' : fields.join(', ')
}

/**
 * Who hears of a table's changes (ADR-0106). Whoever may read a row there does, so only an exception has a line: a table
 * nobody hears of, and one whose rows for one person are told to that person alone. Between two contracts with `realtime`,
 * a step to more people widens.
 */
function liveTableChanges(baseline: ContractArtifact, candidate: ContractArtifact): readonly (readonly [string, RuledLine[]])[] {
	if (candidate.realtime !== true) return []
	return Object.entries(candidate.tables).flatMap(([name, table]) => {
		if (table.view === true) return []
		const known = baseline.realtime === true && Object.hasOwn(baseline.tables, name)
		return [[name, ruled('table.live', liveChanges(name, known ? baseline.tables[name] : undefined, table))]]
	})
}

function liveChanges(name: string, from: TablePolicyArtifact | undefined, to: TablePolicyArtifact): Line[] {
	const [was, live] = [toldOf(from), toldOf(to)]
	const kept = keptAccess(name, from, to)
	const silent = `No open page hears that \`${name}\` changed`
	if (live === undefined) return [...kept, ...(from === undefined ? [neutral(silent)] : was === undefined ? [] : [narrowing(silent)])]
	const lines = [
		...kept,
		...(from !== undefined && was === undefined ? [widening(`An open page hears that a row of \`${name}\` it may read changed`)] : []),
		...publishedChanges(name, publishedOf(was), publishedOf(live)),
		...readerChanges(name, was, live),
	]
	const before = was?.person ?? null
	if (live.person === before) return lines
	const filled = `A change of a row of \`${name}\` with \`${live.person ?? before}\` filled is told to`
	if (live.person === null) return [...lines, widening(`${filled} everybody who may read the row, not to that person alone`)]
	return [...lines, (from === undefined ? neutral : before === null ? narrowing : widening)(`${filled} that person alone`)]
}

/**
 * A loss of access that a row said before, and that nothing says any more: the person's open pages hear of changes until
 * their grants end. A relation's own line says that its row confers something else, so that is none of these.
 */
function keptAccess(name: string, from: TablePolicyArtifact | undefined, to: TablePolicyArtifact): Line[] {
	const now = to.live?.access ?? []
	const conferred = Object.values(from?.confers ?? {})
	const same = (one: unknown, other: unknown) => canonicalJson(one) === canonicalJson(other)
	const lost = (from?.live?.access ?? []).flatMap((rule) => {
		const { person, through, when, columns, expires } = rule
		const relation = conferred.some(({ principal, node, expires: until }) =>
			principal.split('.')[0] === person && same(columns, [node]) && until === expires
		)
		const alike = now.filter((other) => other.person === person && same(other.through, through) && other.expires === expires && same(other.when, when))
		const unsaid = columns.filter((column) => !alike.some((other) => other.columns.includes(column)))
		if (relation || (alike.length > 0 && unsaid.length === 0)) return []
		if (alike.length > 0) return [`a change of ${listOf(unsaid, '')} in a row of \`${name}\``]
		return [`a row of \`${name}\`${now.length === 0 || when === null ? '' : ` that stops to have ${shown(canonicalJson(when))}`}`]
	})
	return [...new Set(lost)].map((by) => widening(`Whoever loses access by ${by} hears of changes on an open page until what it read expires`))
}

/** What is told of the table. The triggers of one that nobody hears of may still tell who lost access by its rows. */
const toldOf = (table: TablePolicyArtifact | undefined): LiveTableArtifact | undefined => table?.live?.streams.length === 0 ? undefined : table?.live

const publishedOf = (live: TablePolicyArtifact['live']): LiveStreamArtifact | undefined => live?.streams.find((stream) => stream.kind === 'published')

/** `live.published`: who learns of these changes need not read the table, so more of it told is more shown. */
function publishedChanges(name: string, was: LiveStreamArtifact | undefined, is: LiveStreamArtifact | undefined): Line[] {
	if (is === undefined) {
		return was === undefined
			? []
			: [narrowing(`An open page whose reader may not read \`${name}\` no longer hears that what the application shows of it changed`)]
	}
	const rows = is.when === null ? 'any row' : `a row with ${shown(canonicalJson(is.when))}`
	const line = `An open page hears that ${
		listOf(is.columns, 'nothing')
	} of ${rows} of \`${name}\` changed, also where its reader may not read the table`
	if (was === undefined) return [widening(line)]
	const same = canonicalJson(was.when) === canonicalJson(is.when)
	const gained = is.columns.some((column) => !was.columns.includes(column))
	if (same && !gained) return was.columns.length === is.columns.length ? [] : [narrowing(line)]
	return [widening(line)]
}

/** `live.readers`: whom the view lists is the relation's own line; here that they now hear of a write, and when it was. */
function readerChanges(name: string, from: TablePolicyArtifact['live'], to: LiveTableArtifact): Line[] {
	// Relations may share a view and read other columns of it, or be told of other rows.
	const views = (live: TablePolicyArtifact['live']): ReadonlyMap<string, readonly [view: string, rows: string]> =>
		new Map((live?.streams ?? []).flatMap(({ readers, when }) =>
			readers === null ? [] : [[
				canonicalJson([readers.view, readers.principal, readers.row, when]),
				[
					`\`${readers.view}\` lists in \`${readers.principal}\` for \`${readers.row}\``,
					`${when === null ? 'a row' : `a row with ${shown(canonicalJson(when))}`} of \`${name}\``,
				],
			]]
		))
	const [before, after] = [views(from), views(to)]
	const only = (one: typeof before, other: typeof before) => [...one].filter(([key]) => !other.has(key)).map(([, told]) => told).sort()
	return [
		...only(after, before).map(([view, rows]) =>
			widening(`An open page of whoever view ${view} hears at once that ${rows} changed; the view is asked after each write`)
		),
		...only(before, after).map(([view, rows]) => narrowing(`An open page of whoever view ${view} asks by the clock whether ${rows} changed`)),
	]
}

/**
 * `database: 'owned'` (ADR-0098 rule 3): the line that says, once, that the platform reads none of the application's data
 * layer, on the deploy that declares it and on the one that drops it. A step off the paved road either way.
 */
function databaseChanges(baseline: ContractArtifact, candidate: ContractArtifact): RuledLine[] {
	const before = baseline.database === 'owned'
	const after = candidate.database === 'owned'
	if (before === after) return []
	return ruled('application.database', [
		after
			? closer('off-road', 'This application owns its database; its data reach is not read')
			: closer('off-road', 'This application no longer owns its database; its data reach is read from now on'),
	])
}

/** An owned application's export reads data the platform does not read: read-only only by the owner's own declaration. */
function ownedExport(candidate: ContractArtifact): string {
	return candidate.database === 'owned' ? ", read-only by the owner's own declaration: the platform does not read its data layer" : ''
}

/**
 * The root dimensions no table owns (S3). The application establishes such a value only by the caller's own grant on
 * it: an application-wide grant admits any well-formed value, which nothing checks to exist. Derived from the artifact
 * as the runtime derives the dimensions it locates (`boot`), so every reader's artifact states it without a new field.
 */
export function opaqueRoots(artifact: ContractArtifact): string[] {
	const owned = new Set(Object.values(artifact.tables).flatMap((table) => (table.scope.mode === 'dimension' ? [table.scope.dimension] : [])))
	return Object.entries(artifact.dimensions)
		.filter(([name, dimension]) => dimension.in === null && !owned.has(name))
		.map(([name]) => name)
}

function opaqueRootChange(name: string, baseline: ContractArtifact, candidate: ContractArtifact): RuledLine[] {
	const before = opaqueRoots(baseline).includes(name)
	const after = opaqueRoots(candidate).includes(name)
	if (before === after) return []
	if (after) {
		return ruled('dimension.opaque-root', [widening(`Dimension \`${name}\` is an opaque root: an application-wide grant admits any value, unchecked`)])
	}
	return ruled('dimension.opaque-root', [
		Object.hasOwn(candidate.dimensions, name)
			? narrowing(`Dimension \`${name}\` is no longer an opaque root: a value is read from its table`)
			: narrowing(`Dimension \`${name}\` is no longer an opaque root`),
	])
}

function dimensionChanges(name: string, from: DimensionArtifact, to: DimensionArtifact): RuledLine[] {
	const { directory: before, values: valuesBefore, ...fromRest } = from
	const { directory: after, values: valuesAfter, ...toRest } = to
	return [
		...ruled('dimension.declaration', valueChange(`Dimension \`${name}\``, fromRest, toRest)),
		...directoryChange(name, before, after),
		...valuesChange(name, valuesBefore, valuesAfter),
	]
}

/** The values a dimension lists are what the console offers an administrator who grants there (ADR-0085): they decide nothing. */
function valuesChange(name: string, before: readonly DimensionValue[] | undefined, after: readonly DimensionValue[] | undefined): RuledLine[] {
	if (canonicalJson(before ?? null) === canonicalJson(after ?? null)) return []
	const listed = (values: readonly DimensionValue[]): string => {
		const shown = values.slice(0, 10).map((entry) => `\`${entry.value}\``).join(', ')
		return values.length > 10 ? `${shown} and ${values.length - 10} more` : shown
	}
	return ruled('dimension.values', [
		neutral(
			after === undefined
				? `The console takes any value of \`${name}\` as free text again`
				: `The console offers these values of \`${name}\` when an administrator grants there: ${listed(after)}`,
		),
	])
}

/**
 * A directory that shows labels lets every `members.list` holder read each member's label, which spells an address, and
 * every endpoint on, in or below the dimension read the label of a member it looks up (`ctx.members.get`).
 */
function directoryChange(name: string, before: 'labels' | undefined, after: 'labels' | undefined): RuledLine[] {
	if (before === after) return []
	return ruled('dimension.directory', [
		after === 'labels'
			? closer(
				'people',
				`Holders of the members.list action of \`${name}\` see each member's label, and every endpoint on, in or below \`${name}\` reads the label of a member it looks up; a label spells a user's email address`,
			)
			: narrowing(`Holders of the members.list action of \`${name}\` and the endpoints below \`${name}\` no longer see member labels`),
	])
}

/** The collections a new form puts an anonymous visitor's files into. */
function takenFiles(mount: MountArtifact): string {
	const files = mount.kind === 'form' ? Object.entries(mount.files ?? {}) : []
	return files.length === 0
		? ''
		: `, taking files from anyone: ${files.map(([field, file]) => `\`${field}\` into files \`${file.collection}\``).join(', ')}`
}

/** How a new webhook verifies a delivery, what one binding of it reaches, and how long its handler runs. */
function webhookPhrase(mount: MountArtifact): string {
	if (mount.kind !== 'webhook') return ''
	const bound = mount.boundTo.kind === 'app' ? 'once for the whole application' : `to one \`${mount.boundTo.dimension}\` each`
	return `, verified by ${schemeName(mount.scheme)}, its bindings ${bound}, running at most ${seconds(mount.timeoutMs)}`
}

/**
 * Where a new relay serves, how long its handler runs outside any transaction, and its steps, each the only way it
 * reaches the data, each in a transaction of its own (ADR-0100).
 */
/** What a mount of its kind hands anyone, as a new mount's line says it. */
function mountPhrase(mount: MountArtifact): string {
	return `${servedVariables(mount)}${takenFiles(mount)}${webhookPhrase(mount)}${relayPhrase(mount)}`
}

function relayPhrase(mount: MountArtifact): string {
	if (mount.kind !== 'relay') return ''
	const steps = Object.entries(mount.steps)
		.sort(([a], [b]) => compareText(a, b))
		.map(([step, { timeoutMs }]) => `\`${step}\` (at most ${seconds(timeoutMs)})`)
	return `, serving ${andList([...mount.methods])} below \`${mount.prefix}\` with a handler that runs outside any transaction for at most ${
		seconds(mount.timeoutMs)
	} and reaches the data only through its step${steps.length === 1 ? '' : 's'} ${andList(steps)}`
}

function schemeName(scheme: WebhookScheme): string {
	if (typeof scheme === 'string') return `the \`${scheme}\` preset`
	if ('hmac' in scheme) return `an HMAC-${scheme.hmac.algorithm.toUpperCase()} in \`${scheme.hmac.header}\``
	return 'basic' in scheme ? "the binding's secret as a Basic password" : "the binding's secret as a bearer token"
}

/** The public variables a new mount hands its pages: an SPA's own list, a challenge's site key. */
function servedVariables(mount: MountArtifact): string {
	const names = servedNames(mount)
	return names.length === 0 ? '' : `, serving the public variable${names.length === 1 ? '' : 's'} ${listOf(names, 'none')} to every page`
}

/** The public variables a mount hands its pages: an SPA's own list, a challenge's site key. */
function servedNames(mount: MountArtifact): readonly string[] {
	return mount.kind === 'spa' ? (mount.public ?? []) : mount.kind === 'form' ? siteKeyOf(mount) : []
}

/**
 * A form's `then` reaches only a job of the same approved contract, which runs under its own declared actions and
 * coalesces on its lease, so a change of it alone widens nothing. An SPA's public variables and a form's site key
 * get a line each, by name. The rest of a mount is compared as a value.
 */
function mountChanges(name: string, from: MountArtifact, to: MountArtifact): RuledLine[] {
	const declaration = (before: unknown, after: unknown) => ruled('mount.declaration', valueChange(`Mount \`${name}\``, before, after))
	if (from.kind !== to.kind && (from.kind === 'relay' || to.kind === 'relay')) {
		return [
			...ruled('mount.kind', [
				narrowing(
					from.kind === 'relay'
						? `Mount \`${name}\` is no longer a relay: its handler and its step${Object.keys(from.steps).length === 1 ? '' : 's'} ${
							listOf(Object.keys(from.steps).sort(compareText), 'none')
						} no longer run`
						: `Mount \`${name}\` is no longer a ${from.kind} mount`,
				),
				widening(`Mount \`${name}\` becomes a ${to.kind} mount${mountPhrase(to)}`),
			]),
			...(to.kind === 'relay' ? issuerChanges(name, {}, to.issuers ?? {}) : []),
		]
	}
	if (from.kind === 'rpc' && to.kind === 'rpc') {
		const { compatibility: before, ...fromRest } = from
		const { compatibility: after, ...toRest } = to
		return [...declaration(fromRest, toRest), ...ruled('mount.compatibility', compatibilityChange(name, before, after))]
	}
	if (from.kind === 'webhook' && to.kind === 'webhook') {
		const { timeoutMs: before, ...fromRest } = from
		const { timeoutMs: after, ...toRest } = to
		return [...declaration(fromRest, toRest), ...ruled('mount.time-limit', timeLimitChange(`Webhook \`${name}\``, before, after))]
	}
	if (from.kind === 'relay' && to.kind === 'relay') return relayChanges(name, from, to)
	if (from.kind === 'spa' && to.kind === 'spa') {
		const { public: before = [], ...fromRest } = from
		const { public: after = [], ...toRest } = to
		return [
			...declaration(fromRest, toRest),
			...ruled(
				'mount.public-variables',
				setChanges(`Mount \`${name}\``, before, after, 'serves its pages the public variable', 'no longer serves the public variable'),
			),
		]
	}
	if (from.kind !== 'form' || to.kind !== 'form') return declaration(from, to)
	const { then: before, files: filesBefore = {}, ...fromRest } = withoutSiteKey(from)
	const { then: after, files: filesAfter = {}, ...toRest } = withoutSiteKey(to)
	return [
		...declaration(fromRest, toRest),
		...ruled('mount.form-files', formFileChanges(name, filesBefore, filesAfter)),
		...ruled(
			'mount.public-variables',
			setChanges(
				`Form \`${name}\``,
				siteKeyOf(from),
				siteKeyOf(to),
				'serves every page its challenge site key from',
				'no longer serves its site key from',
			),
		),
		...ruled('mount.then', kickChange(name, before, after)),
	]
}

/**
 * A relay's prefix, methods, time limit and steps. Its body bound is each row's admission, its actions and egress its
 * site's, which the endpoint and site comparisons show. A step reaches the data under the relay's actions for anyone who
 * calls the relay: a new one, a wider input or output and a longer time limit widen; a removed one narrows.
 */
function relayChanges(name: string, from: RelayMountArtifact, to: RelayMountArtifact): RuledLine[] {
	const relay = `Relay \`${name}\``
	const steps: RuledLine[] = []
	for (const step of union(Object.keys(from.steps), Object.keys(to.steps))) {
		const before = Object.hasOwn(from.steps, step) ? from.steps[step] : undefined
		const after = Object.hasOwn(to.steps, step) ? to.steps[step] : undefined
		const subject = `${relay} step \`${step}\``
		if (after === undefined) {
			steps.push(...ruled('mount.relay-step', [narrowing(`${relay} no longer has step \`${step}\``)]))
		} else if (before === undefined) {
			steps.push(
				...ruled('mount.relay-step', [
					widening(`${relay} gains step \`${step}\`, which reaches the data under its actions for at most ${seconds(after.timeoutMs)}`),
				]),
			)
		} else {
			steps.push(
				...ruled('mount.relay-step-input', schemaChanges({ endpoint: subject, side: 'input', path: '' }, before.input, after.input)),
				...ruled('mount.relay-step-output', schemaChanges({ endpoint: subject, side: 'output', path: '' }, before.output, after.output)),
				...ruled('mount.relay-step-time-limit', timeLimitChange(subject, before.timeoutMs, after.timeoutMs)),
			)
		}
	}
	return [
		...ruled('mount.relay-prefix', valueChange(`${relay} prefix`, from.prefix, to.prefix)),
		...ruled('mount.relay-methods', setChanges(relay, from.methods, to.methods, 'serves', 'no longer serves')),
		...ruled('mount.time-limit', timeLimitChange(relay, from.timeoutMs, to.timeoutMs)),
		...steps,
		...issuerChanges(name, from.issuers ?? {}, to.issuers ?? {}),
	]
}

/**
 * The external token issuers a relay trusts (ADR-0100 "Issuers"): whoever holds a token of a new authority reaches its
 * handler as that issuer's subject, so a new issuer, another `iss`, key set or algorithm widens with closer review. A
 * longer token age widens; a removed issuer and a shorter age narrow.
 * `keysUnavailable: 'refuse'` added narrows; removed, it widens: keys over an hour old verify again for up to 24 h more.
 */
function issuerChanges(
	name: string,
	from: Readonly<Record<string, RelayIssuerArtifact>>,
	to: Readonly<Record<string, RelayIssuerArtifact>>,
): RuledLine[] {
	const relay = `Relay \`${name}\``
	return union(Object.keys(from), Object.keys(to)).flatMap((issuer) => {
		const before = Object.hasOwn(from, issuer) ? from[issuer] : undefined
		const after = Object.hasOwn(to, issuer) ? to[issuer] : undefined
		const subject = `${relay} issuer \`${issuer}\``
		if (after === undefined) return ruled('mount.relay-issuer', [narrowing(`${relay} no longer accepts tokens of issuer \`${issuer}\``)])
		if (before === undefined) {
			return ruled('mount.relay-issuer', [closer('anyone-calls', `${relay} accepts tokens of issuer \`${issuer}\`: ${issuerPhrase(after)}`)])
		}
		const trust = (field: string, was: string, now: string): Line[] =>
			was === now ? [] : [closer('anyone-calls', `${subject} ${field} changes from ${was} to ${now}`)]
		return [
			...ruled('mount.relay-issuer', [
				...trust('`iss`', before.issuer, after.issuer),
				...trust('key set', before.jwks, after.jwks),
				...trust('algorithms', andList([...before.algorithms]), andList([...after.algorithms])),
				...(before.keysUnavailable === after.keysUnavailable ? [] : [
					after.keysUnavailable === 'refuse'
						? narrowing(`${subject} refuses tokens once its stored key set is older than an hour and cannot be refreshed`)
						: widening(`${subject} accepts tokens on its stored keys for up to 24 h more once they are older than an hour and cannot be refreshed`),
				]),
			]),
			...ruled(
				'mount.relay-issuer-age',
				before.maxAgeMs === after.maxAgeMs ? [] : [
					(after.maxAgeMs > before.maxAgeMs ? widening : narrowing)(
						`${subject} oldest token changes from ${seconds(before.maxAgeMs)} to ${seconds(after.maxAgeMs)}`,
					),
				],
			),
		]
	})
}

/** What a relay trusts of an issuer, as one phrase. */
function issuerPhrase(issuer: RelayIssuerArtifact): string {
	return `\`iss\` ${issuer.issuer}, keys from ${issuer.jwks}, signed with ${andList([...issuer.algorithms])}, issued at most ${
		seconds(issuer.maxAgeMs)
	} before use${issuer.keysUnavailable === 'refuse' ? ', refused once its stored key set is older than an hour and cannot be refreshed' : ''}`
}

const siteKeyOf = (form: FormMountArtifact): readonly string[] => (form.challenge?.siteKey === undefined ? [] : [form.challenge.siteKey])

type FormFiles = NonNullable<FormMountArtifact['files']>

/**
 * A form's file field lets an anonymous visitor put a file into a collection, which its readers then open: a new or
 * moved field widens, a field a submission must now carry is shown, a removed one narrows.
 */
function formFileChanges(name: string, before: FormFiles, after: FormFiles): Line[] {
	const changes: Line[] = []
	for (const [field, file] of Object.entries(after)) {
		const was = before[field]
		if (was === undefined || was.collection !== file.collection) {
			changes.push(widening(`Form \`${name}\` takes a file \`${field}\` from anyone into files \`${file.collection}\``))
		} else if (was.required !== file.required) {
			// A required file refuses the submissions without one; no longer requiring it admits them.
			changes.push(
				file.required
					? narrowing(`Form \`${name}\` requires its file \`${field}\``)
					: widening(`Form \`${name}\` no longer requires its file \`${field}\``),
			)
		}
	}
	for (const [field, file] of Object.entries(before)) {
		if (after[field] === undefined) {
			changes.push(narrowing(`Form \`${name}\` no longer takes a file \`${field}\` into files \`${file.collection}\``))
		}
	}
	return changes
}

/** A form without its challenge's site key, which `mountChanges` shows on a line of its own. */
function withoutSiteKey(form: FormMountArtifact): FormMountArtifact {
	if (form.challenge === undefined) return form
	const { siteKey: _siteKey, ...challenge } = form.challenge
	return { ...form, challenge }
}

/**
 * Whether a line is one `kickChange` or `endpointKickChange` words: a job a form or a mutation starts, or no longer
 * starts. A run stored before lines carried an effect reads these as leaving access unchanged (`./publish`).
 */
export function isJobStartLine(line: string): boolean {
	return /^(Form|Endpoint) `[^`]+` (no longer )?starts job `/.test(line)
}

function kickChange(name: string, before: string | undefined, after: string | undefined): Line[] {
	if (before === after) return []
	return [
		after === undefined
			? neutral(`Form \`${name}\` no longer starts job \`${before}\` after a submission`)
			: startsJob(neutral(`Form \`${name}\` starts job \`${after}\` after each accepted submission, beside its schedule`), after),
	]
}

/** Any change of a value the diff does not order widens. */
/** A mount's promise to its callers reaches no data: it is shown, and Control enforces it at publication. */
function compatibilityChange(name: string, before: MountCompatibility | undefined, after: MountCompatibility | undefined): Line[] {
	if (before === after) return []
	return [
		neutral(
			after === 'backward'
				? `Mount \`${name}\` promises its callers backward compatibility: a deploy that breaks one of its procedures is refused`
				: `Mount \`${name}\` no longer promises backward compatibility; this deploy is the last one held to it`,
		),
	]
}

function valueChange(subject: string, before: unknown, after: unknown): Line[] {
	const from = canonicalJson(before)
	const to = canonicalJson(after)
	return from === to ? [] : [widening(`${subject} changes from ${shownPair(from, to, SHOWN_MAX)}`)]
}

/** A larger or removed limit widens; a smaller one narrows. `null` is no limit. */
function limitChange(subject: string, before: number | null, after: number | null): Line[] {
	if (before === after) return []
	const larger = after === null || (before !== null && after > before)
	return [(larger ? widening : narrowing)(`${subject} changes from ${before ?? 'none'} to ${after ?? 'none'}`)]
}

const SHOWN_MAX = 120
/** How much of what both values share stays before the first difference of a cut value. */
const SHOWN_BEFORE = 40

/** `\`a\` to \`b\``: two different texts, each longer one cut around where they first differ. */
function shownPair(before: string, after: string, max: number): string {
	let same = 0
	while (same < before.length && before[same] === after[same]) same++
	return `${shown(before, same, max)} to ${shown(after, same, max)}`
}

/** A text longer than `max` is cut to that length around `at`, the start by default. */
function shown(text: string, at = 0, max = SHOWN_MAX): string {
	if (text.length <= max) return `\`${text}\``
	const start = Math.max(0, at - SHOWN_BEFORE)
	const end = start + max
	return `\`${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}\``
}

function bytes(value: number | null): string {
	return value === null ? 'none' : `${value} bytes`
}

function listOf(values: readonly string[], none: string): string {
	return values.length === 0 ? none : values.map((value) => `\`${value}\``).join(', ')
}

function union(a: readonly string[], b: readonly string[]): string[] {
	return [...new Set([...a, ...b])].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0))
}

function record<T>(value: Readonly<Record<string, T>>): Map<string, T> {
	return new Map(Object.entries(value))
}

function byName(migrations: AccessSnapshot['migrations']): Map<string, AccessSnapshot['migrations'][number]> {
	return new Map(migrations.map((migration) => [migration.name, migration]))
}

/** The baseline of a first contract; a staged-kit candidate is compared with sites that declare nothing. */
function emptyArtifact(candidate: ContractArtifact): ContractArtifact {
	return {
		format: candidate.format,
		app: candidate.app,
		dimensions: {},
		actions: {},
		roles: {},
		mounts: {},
		files: {},
		jobs: {},
		exports: {},
		imports: {},
		csp: { connectSrc: [], imgSrc: [], frameAncestors: [] },
		tables: {},
		endpoints: [],
		reservedPrefixes: [],
		...(candidate.declared === undefined ? {} : { declared: {} }),
	}
}
