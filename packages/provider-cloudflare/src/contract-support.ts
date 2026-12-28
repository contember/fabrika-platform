import { CLOUDFLARE_MAX_JOB_SEGMENT_MS } from '@fabrika/app/contract'
import {
	type ContractArtifact,
	FABRIKA_TOKEN_KEYS,
	isEmailTransportVariable,
	isPlatformTransportVariable,
	isWorkloadKeyVariable,
	managedValue,
	releaseAtLeast,
	releaseFrom,
} from '@fabrika/auth-core'
import type { ProviderManagedEnvironment } from '@fabrika/provider-contract'
import { OBJECT_JURISDICTION_SINCE } from './jurisdiction-gate'
import { LIVE_SINCE } from './live-gate'
import { MIGRATION_BOOKMARK_SINCE } from './migration-bookmark-gate'
import { POSTGRES_DATABASE_SINCE } from './postgres-gate'
import { SERVICES_SINCE } from './service-gate'

// Imported by `./control` (the `./runner` entry), so it stays clear of `oblaka-iac`.

/**
 * The longest a procedure's, a webhook's or a relay step's handler may run on Cloudflare. It runs inside the object's
 * transaction, and workerd resets an object whose transaction runs about 30 s (docs/reference/cloudflare-platform.md).
 * A relay's own handler runs in the Worker, outside any transaction, and is not capped here (ADR-0100).
 */
export const CLOUDFLARE_MAX_HANDLER_MS = 25_000

/** What the release a caller runs a contract as decides about it; each caller reads them off that release. */
export interface CloudflareContractGates {
	/** The release caps a job at one segment (`capsJobSegments`). */
	readonly capsSegments: boolean
	/** The release runs `ctx.sql` on the object's SQLite (`servesRawSql`). */
	readonly servesSql: boolean
	/** The release exports the private service's class (`servesServices`, ADR-0097). */
	readonly servesServices: boolean
}

/**
 * Refuse what a contract declares that an application on Cloudflare cannot run yet (ADR-0065): a file kind that scans
 * its uploads, a handler (a relay's step included) allowed to outlive the object's transaction limit, and, by the release it runs as, a job longer
 * than one segment, raw SQL (`ctx.sql`) and a private service.
 */
export const assertCloudflareContract = (contract: ContractArtifact, { capsSegments, servesSql, servesServices }: CloudflareContractGates): void => {
	const handlers: [string, number][] = [
		...Object.entries(contract.procedures ?? {}).map(([id, procedure]): [string, number] => [`procedure \`${id}\``, procedure.timeoutMs]),
		...Object.entries(contract.mounts).flatMap(([name, mount]): [string, number][] => {
			if (mount.kind === 'webhook') return [[`webhook \`${name}\``, mount.timeoutMs]]
			if (mount.kind !== 'relay') return []
			return Object.entries(mount.steps).map(([step, { timeoutMs }]): [string, number] => [`relay \`${name}\` step \`${step}\``, timeoutMs])
		}),
	]
	for (const [subject, timeoutMs] of handlers) {
		if (timeoutMs > CLOUDFLARE_MAX_HANDLER_MS) {
			throw new Error(
				`cloudflare: ${subject} runs up to ${timeoutMs} ms, and a handler on Cloudflare runs at most ${CLOUDFLARE_MAX_HANDLER_MS} ms: it holds its Durable Object's transaction`,
			)
		}
	}
	if (capsSegments) {
		for (const [name, job] of Object.entries(contract.jobs)) {
			if (job.timeoutMs > CLOUDFLARE_MAX_JOB_SEGMENT_MS) {
				throw new Error(
					`cloudflare: job \`${name}\` runs up to ${job.timeoutMs} ms, and a job segment on Cloudflare runs at most ${CLOUDFLARE_MAX_JOB_SEGMENT_MS} ms: claim a bounded batch per run and let the next run take the rest; a Workflow for one longer run is planned (backlog 230)`,
				)
			}
		}
	}
	for (const [name, kind] of Object.entries(contract.fileKinds ?? {})) {
		if (kind.scan === true) {
			throw new Error(`cloudflare: file kind \`${name}\` scans its uploads (\`scan: true\`), and no scanner runs on Cloudflare yet`)
		}
	}
	for (const [name, collection] of Object.entries(contract.files)) {
		if (collection.scan === true) {
			throw new Error(`cloudflare: file collection \`${name}\` scans its uploads (\`scan: true\`), and no scanner runs on Cloudflare yet`)
		}
	}
	if (!servesSql) {
		for (const [site, reach] of Object.entries(contract.declared ?? {})) {
			if (reach.sql !== null) {
				throw new Error(
					`cloudflare: \`${site}\` declares raw SQL (\`ctx.sql\`), which an application on Cloudflare runs from framework ${RAW_SQL_SINCE} on; upgrade its framework`,
				)
			}
		}
	}
	const [service] = Object.keys(contract.services ?? {})
	if (!servesServices && service !== undefined) {
		throw new Error(
			`cloudflare: the contract declares the private service \`${service}\`, which an application on Cloudflare runs from framework ${SERVICES_SINCE} on, deployed through Control; upgrade its framework`,
		)
	}
}

/**
 * The object runs due jobs and the file sweep of file kinds, a framework job, from the Worker's cron trigger: the minute
 * tick, or from `servesAlarms` its alarm with an hourly repair tick (ADR-0065 §5). Legacy `files` collections do not
 * count: the object schedules no sweep of theirs.
 */
export const needsMinuteTick = (contract: ContractArtifact): boolean =>
	Object.keys(contract.jobs).length > 0 || Object.keys(contract.fileKinds ?? {}).length > 0

/** The first framework minor whose Cloudflare entry exports the application's Durable Object (ADR-0065). */
const OBJECT_RUNTIME_SINCE = { major: 0, minor: 9 }

/**
 * Whether an application on framework release `release` runs in its Durable Object. An older release's entry is a
 * stateless Worker, which the platform keeps deploying in its old shape (ADR-0062).
 */
export const runsInObject = (release: string): boolean => releaseAtLeast(release, OBJECT_RUNTIME_SINCE)

/** The first framework minor whose Cloudflare deploy pins the generated entry. */
const PINNED_ENTRY_SINCE = { major: 0, minor: 9 }

/** Whether the Cloudflare deploy of release `release` accepts only the generated entry and regenerates it. */
export const pinsGeneratedEntry = (release: string): boolean => releaseAtLeast(release, PINNED_ENTRY_SINCE)

/** The first framework minor whose application object serves Control's ops row (ADR-0069). */
const SERVES_OPS_SINCE = { major: 0, minor: 9 }

/** Whether an environment on release `release` gets the ops row, the ops key digests and the object variables. */
export const servesOps = (release: string): boolean => releaseAtLeast(release, SERVES_OPS_SINCE)

/**
 * The first framework release whose application object holds the maintenance barrier (`state`, `migrate`) and serves
 * the data operations, runs its jobs from its alarm, and whose deploy caps a job at one segment. The 0.9.0 prereleases
 * published before it (`dev.0`–`dev.4`, `cloudflare.1`–`cloudflare.2`) run in the object without any of that and answer
 * `state` and `migrate` 501, so these gates compare the whole version where `releaseAtLeast` counts a prerelease as
 * its minor. A prerelease of another channel sorts by its name, below every `dev.<n>`, so one built on a dev release
 * is read as that release (`objectRelease`).
 */
const OBJECT_OPERATIONS_SINCE = '0.9.0-dev.5'

/**
 * The channel releases on npm whose object is a dev release's, by that release: `0.9.0-cloudflare.3` merged main at
 * `0.9.0-dev.8` (both tags are its ancestors, `dev.9` is not). `cloudflare.1` and `cloudflare.2` predate `dev.5`.
 */
const CHANNEL_OBJECT_RELEASES: ReadonlyMap<string, string> = new Map([['0.9.0-cloudflare.3', '0.9.0-dev.8']])

/** The release whose object `release` runs, for the gates on `OBJECT_OPERATIONS_SINCE`. */
const objectRelease = (release: string): string => CHANNEL_OBJECT_RELEASES.get(release) ?? release

/**
 * Whether the object of release `release` holds the maintenance barrier and serves Control's data operations: the
 * backups, the migration phase and the side restore (ADR-0069 §3, ADR-0070).
 */
export const servesDataOperations = (release: string): boolean => releaseFrom(objectRelease(release), OBJECT_OPERATIONS_SINCE)

/**
 * Whether the Worker of release `release` gets the hourly repair tick instead of the minute tick: an older object runs
 * its jobs only from the minute tick and has no alarm.
 */
export const servesAlarms = (release: string): boolean => releaseFrom(objectRelease(release), OBJECT_OPERATIONS_SINCE)

/**
 * Whether the Cloudflare deploy of release `release` refuses a job whose `timeoutMs` exceeds one segment
 * (`CLOUDFLARE_MAX_JOB_SEGMENT_MS`). An older release deploys as it did (ADR-0062).
 */
export const capsJobSegments = (release: string): boolean => releaseFrom(objectRelease(release), OBJECT_OPERATIONS_SINCE)

/**
 * The first framework release whose object runs `ctx.sql` on its SQLite (ADR-0065 decision 7). An older one refuses a
 * site that declares `sql` at boot, so the deploy refuses it first.
 */
const RAW_SQL_SINCE = '0.9.0-dev.5'

/** Whether an application on release `release` may declare `sql` on Cloudflare. */
export const servesRawSql = (release: string): boolean => releaseFrom(release, RAW_SQL_SINCE)

/**
 * The first framework release whose CLI runs `fabrika db codegen --verify` on a Cloudflare application's SQLite; an
 * older one asks for a database URL. Every `cloudflare.<n>` sorts below it.
 */
const SQLITE_SCHEMA_CHECKS_SINCE = '0.9.0-dev.5'

/** Whether the deploy's `check` step runs the schema checks of an application on release `release`. */
export const checksSqliteSchema = (release: string): boolean => releaseFrom(release, SQLITE_SCHEMA_CHECKS_SINCE)

/**
 * The first framework release whose `fabrika db codegen` takes `--config=<file>`; an older one refuses any argument, so
 * it reads only `fabrika.config.ts`.
 */
export const SCHEMA_CHECK_CONFIG_SINCE = '0.9.0-dev.23'

/** Whether the deploy may name a config of another name to the schema checks of an application on release `release`. */
export const namesSchemaCheckConfig = (release: string): boolean => releaseFrom(release, SCHEMA_CHECK_CONFIG_SINCE)

/**
 * Whether the Worker of release `release` binds its version metadata, and whether Control migrates it without a
 * read-only window and a backup: its object records a bookmark it can be rewound to instead (ADR-0069 §3).
 */
export const recordsMigrationBookmark = (release: string): boolean => releaseFrom(release, MIGRATION_BOOKMARK_SINCE)

/**
 * Whether the Worker of release `release` binds the private service's object (`FABRIKA_SERVICE`, its `v0002` migration and
 * `enable_ctx_exports`), and may run a declared service (ADR-0097). A one-way door: an older entry lacks the class.
 */
export const servesServices = (release: string): boolean => releaseFrom(release, SERVICES_SINCE)

/** The first framework release whose importer bounds a verification step by size, not by rows alone (ADR-0070 §6). */
const SIZED_VERIFY_STEP_SINCE = '0.9.0-dev.114'

/** Whether one step of verifying a dump fits a request's default CPU time on release `release`, however large the rows. */
export const sizesVerifySteps = (release: string): boolean => releaseFrom(release, SIZED_VERIFY_STEP_SINCE)

/** Whether release `release` keeps its objects in the data jurisdiction the platform names (ADR-0113). */
export const servesObjectJurisdiction = (release: string): boolean => releaseFrom(release, OBJECT_JURISDICTION_SINCE)

/**
 * Whether the Worker of release `release` binds the hub of its live connections (`FABRIKA_LIVE`, with its `v0003`
 * migration), and gets the environment's keys when its contract declares `realtime` (ADR-0105). A one-way door too.
 */
export const servesLive = (release: string): boolean => releaseFrom(release, LIVE_SINCE)

/**
 * The application runs on Postgres through Hyperdrive from `POSTGRES_DATABASE_SINCE` (`src/postgres-gate.ts`): an
 * older release has no entry that reads `FABRIKA_DATABASE`, so its Worker would run on the object's SQLite beside an
 * empty database. Every prerelease before it lacks the runtime, so the whole version counts (`releaseFrom`).
 */
export const servesPostgresDatabase = (release: string): boolean => releaseFrom(release, POSTGRES_DATABASE_SINCE)

/**
 * Refuse what a stateless Worker of an older release cannot run: a job, a webhook, a public procedure, installation
 * mail and token purposes all need the object's database or a Worker secret it never reads.
 */
export const assertStatelessEnvironment = (managed: ProviderManagedEnvironment, release: string): void => {
	const names = Object.keys(managed)
	const workloadKey = names.find(isWorkloadKeyVariable)
	if (workloadKey !== undefined) {
		throw new Error(
			`cloudflare: the contract declares a job, a webhook or a public procedure (${workloadKey}), which an application on framework ${release} cannot run on Cloudflare; upgrade its framework`,
		)
	}
	const mailVariable = names.find((name) => isEmailTransportVariable(name) || isPlatformTransportVariable(name))
	if (mailVariable !== undefined) {
		throw new Error(
			`cloudflare: the contract declares a job that sends mail through the installation (${mailVariable}), which an application on framework ${release} cannot run on Cloudflare; upgrade its framework`,
		)
	}
	if (managedValue(managed, FABRIKA_TOKEN_KEYS) !== null) {
		throw new Error(
			`cloudflare: the contract declares token purposes, which an application on framework ${release} cannot sign on Cloudflare; upgrade its framework`,
		)
	}
}
