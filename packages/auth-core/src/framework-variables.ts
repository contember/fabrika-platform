import { FABRIKA_IAM_APP_ID } from './app-environment'
import { FABRIKA_CONTRACT_DIGEST } from './endpoint-digest'
import { FABRIKA_IAM_ISSUER } from './environment'
import { sha256Hex } from './sha256'
import type { WorkloadKind } from './types'
import { FABRIKA_PROXY_SECRET } from './wire'

/** Where a platform build uploads its source maps: the destination without its bearer, and the asset roots (JSON). */
export const FABRIKA_SOURCE_MAP_UPLOAD = 'FABRIKA_SOURCE_MAP_UPLOAD'
/** The run-scoped bearer of that upload. */
export const FABRIKA_SOURCE_MAP_UPLOAD_KEY = 'FABRIKA_SOURCE_MAP_UPLOAD_KEY'
/**
 * The keys an application environment signs and verifies its signed tokens with: `<kid>:<secret>` entries joined by `,`,
 * the signing key first, then each retired key still verifying. Written only for a contract that declares token purposes.
 */
export const FABRIKA_TOKEN_KEYS = 'FABRIKA_TOKEN_KEYS'
/**
 * The environment's Web Push (VAPID) keys, ADR-0088 §9: `<public key>:<private key>` entries joined by `,`, each part an
 * unpadded base64url P-256 key (the uncompressed point, the scalar), the current key first, then each retired one the
 * sender still signs older subscriptions with. Written only for a contract that declares notifications.
 */
export const FABRIKA_PUSH_KEYS = 'FABRIKA_PUSH_KEYS'
/**
 * The keys an environment signs with what an open page may hear about (ADR-0105): 32 random bytes each, base64url
 * without padding, joined by `,`, the signing key first, then each retired key that grants still in use were signed
 * with. Written only for a contract that declares realtime.
 */
export const FABRIKA_LIVE_KEYS = 'FABRIKA_LIVE_KEYS'
/**
 * Names the live triggers (ADR-0106) that the deploy of this version put in place, where the platform does that and not
 * the application's own release: the two may make other triggers of one contract.
 */
export const FABRIKA_LIVE_TRIGGERS = 'FABRIKA_LIVE_TRIGGERS'
/** The environment's canonical origin (`https://crm.example`), which `ctx.url` builds absolute links on. */
export const FABRIKA_APP_ORIGIN = 'FABRIKA_APP_ORIGIN'
/** The digests of the environment's ops keys, which the object checks Control's key against (`parseOpsKeyDigests`, ADR-0069). */
export const FABRIKA_OPS_KEY_DIGESTS = 'FABRIKA_OPS_KEY_DIGESTS'
/**
 * The installation's own hosts, which a cron job's public egress refuses (ADR-0075): Control's, IAM's, Operations' and
 * every application environment's domain, normalized and joined by `,`. Written only for a contract with such a job.
 */
export const FABRIKA_EGRESS_REFUSED_HOSTS = 'FABRIKA_EGRESS_REFUSED_HOSTS'
/** The name of the object that serves an environment's ordinary traffic on Cloudflare; `application` without it. */
export const FABRIKA_APPLICATION_OBJECT = 'FABRIKA_APPLICATION_OBJECT'
/** The object names an ops request may target, all in the environment's own namespace (`parseApplicationObjects`). */
export const FABRIKA_APPLICATION_OBJECTS = 'FABRIKA_APPLICATION_OBJECTS'
/**
 * Where the environment's files bucket lies on Cloudflare (`parseApplicationLocationHint`), which the Worker passes
 * whenever it asks for one of the environment's objects. Cloudflare applies it only when it creates the object.
 */
export const FABRIKA_APPLICATION_LOCATION_HINT = 'FABRIKA_APPLICATION_LOCATION_HINT'

/**
 * The data jurisdiction every Durable Object of the environment lies in on Cloudflare (`parseApplicationJurisdiction`,
 * ADR-0113): `eu`, or `none`. A platform that knows no jurisdiction writes nothing, which reads as `none`.
 */
export const FABRIKA_APPLICATION_JURISDICTION = 'FABRIKA_APPLICATION_JURISDICTION'

/** The value for objects in no jurisdiction. */
export const NO_APPLICATION_JURISDICTION = 'none'

/** The jurisdictions this release can keep an environment's objects in. */
export const APPLICATION_JURISDICTIONS = ['eu'] as const

export type ApplicationJurisdiction = (typeof APPLICATION_JURISDICTIONS)[number]

/**
 * `FABRIKA_APPLICATION_JURISDICTION`, or `null` for none. Any other value throws, unlike a location hint: ignoring it
 * would open another object, with an empty database, outside the jurisdiction.
 */
export function parseApplicationJurisdiction(value: unknown): ApplicationJurisdiction | null {
	if (value === undefined || value === NO_APPLICATION_JURISDICTION) return null
	const known = APPLICATION_JURISDICTIONS.find((jurisdiction) => jurisdiction === value)
	if (known === undefined) {
		throw new Error(`${FABRIKA_APPLICATION_JURISDICTION} names no jurisdiction this framework release knows; upgrade the application's framework`)
	}
	return known
}

/**
 * Set on the Worker of an application environment that Control took offline where its object's maintenance cannot (on
 * Cloudflare, an environment on Postgres through Hyperdrive, ADR-0065 §10): the Worker answers every request but its
 * static files 503 and its job object runs nothing. Control writes it as `SUSPENDED_VALUE`; a deploy writes it again
 * while the suspension is recorded, and removes it otherwise.
 */
export const FABRIKA_SUSPENDED = 'FABRIKA_SUSPENDED'

/** The value Control writes under `FABRIKA_SUSPENDED`. */
export const SUSPENDED_VALUE = '1'

/**
 * Whether the environment holds a suspension: any value but an absent or empty one, so a value this release does not
 * know keeps the environment offline rather than serving it.
 */
export function isSuspended(value: unknown): boolean {
	return typeof value === 'string' ? value.trim() !== '' : value !== undefined && value !== null
}

/** The location hints a Durable Object takes (`locationHint`), a superset of R2's. */
export const APPLICATION_LOCATION_HINTS = ['wnam', 'enam', 'sam', 'weur', 'eeur', 'apac', 'oc', 'afr', 'me'] as const

export type ApplicationLocationHint = (typeof APPLICATION_LOCATION_HINTS)[number]

const isApplicationLocationHint = (value: string): value is ApplicationLocationHint => APPLICATION_LOCATION_HINTS.some((hint) => hint === value)

/** `FABRIKA_APPLICATION_LOCATION_HINT`, or `null` when it is absent or names no hint this release knows. */
export function parseApplicationLocationHint(value: unknown): ApplicationLocationHint | null {
	return typeof value === 'string' && isApplicationLocationHint(value) ? value : null
}

/**
 * How many days a removed file's object outlives its row on Cloudflare (`parseFileRetentionDays`): the installation's
 * setting, which the deploy writes on every release that runs in the Durable Object.
 */
export const FABRIKA_FILE_RETENTION_DAYS = 'FABRIKA_FILE_RETENTION_DAYS'

/** Cloudflare's point-in-time recovery window plus a backup's retention, so a rewound backup's files outlive the backup. */
export const FILE_RETENTION_DEFAULT_DAYS = 60
/** Cloudflare's point-in-time recovery window: an in-place rewind reaches this far back and must still find its files. */
export const FILE_RETENTION_MIN_DAYS = 30

/**
 * A file retention in whole days as the application reads it: `FILE_RETENTION_DEFAULT_DAYS` when unset or empty, `null`
 * when it is no integer of at least `FILE_RETENTION_MIN_DAYS`. No upper bound: that is the platform's to set and widen,
 * and a reader that refused a wider value would stop an older framework's object from booting (ADR-0062).
 */
export function parseFileRetentionDays(raw: string | undefined): number | null {
	const value = raw?.trim() ?? ''
	if (value === '') return FILE_RETENTION_DEFAULT_DAYS
	const days = /^\d{1,6}$/.test(value) ? Number(value) : Number.NaN
	return days >= FILE_RETENTION_MIN_DAYS ? days : null
}

/** Why `parseFileRetentionDays` refused the value of `name`. */
export function fileRetentionProblem(name: string): string {
	return `${name} must be a whole number of days, at least ${FILE_RETENTION_MIN_DAYS}: an in-place rewind reaches ${FILE_RETENTION_MIN_DAYS} days back and must still find the files its rows reference`
}

/**
 * The environment names only the platform writes into an application
 * ([ADR-0043](../../../docs/decisions/0043-validate-and-render-one-zerops-descriptor-meaning.md)). Control refuses an
 * application variable or secret under one of them, and so does every provider, for every surface that writes one.
 * A work unit that gives an application a new credential adds its name here.
 */
export const FRAMEWORK_VARIABLE_NAMES = [
	'FABRIKA_RELEASE',
	FABRIKA_CONTRACT_DIGEST,
	FABRIKA_IAM_ISSUER,
	FABRIKA_IAM_APP_ID,
	'FABRIKA_OPERATIONS_DSN',
	'FABRIKA_APP_ID',
	'FABRIKA_ENVIRONMENT',
	'FABRIKA_SERVICE_KEY',
	'FABRIKA_APP_DATABASE_URL',
	'FABRIKA_APP_RUNTIME_DATABASE_URL',
	'FABRIKA_APP_DATABASE_CONNECTIONS',
	'FABRIKA_APP_STORAGE_ENDPOINT',
	'FABRIKA_APP_STORAGE_BUCKET',
	'FABRIKA_APP_STORAGE_ACCESS_KEY_ID',
	'FABRIKA_APP_STORAGE_SECRET_ACCESS_KEY',
	'FABRIKA_APP_STORAGE_REGION',
	// `path` or `virtual`, and `static`, `container`, `managed-identity` or `workload-identity`: how a container cloud's
	// storage is addressed and reached. The third is Azure's, with the client id of the identity; the last Google Cloud's.
	'FABRIKA_APP_STORAGE_ADDRESSING',
	'FABRIKA_APP_STORAGE_CREDENTIALS',
	'FABRIKA_APP_STORAGE_CLIENT_ID',
	'FABRIKA_STORAGE_PROVENANCE',
	// Who schedules the jobs, and the deploy that keeps the schedule (ADR-0080). Not `FABRIKA_JOB_*`: that family is the
	// jobs' keys, and a deploy removes a member of it that Control no longer hands it.
	'FABRIKA_JOBS_SCHEDULE',
	'FABRIKA_JOBS_SCHEDULE_GENERATION',
	// Where a container cloud runs the contract's private services (ADR-0097): a JSON object of origins by service name.
	'FABRIKA_SERVICE_ORIGINS',
	FABRIKA_PROXY_SECRET,
	'FABRIKA_IAM_RPC_URL',
	'FABRIKA_IAM_RPC_KEY',
	FABRIKA_SOURCE_MAP_UPLOAD,
	FABRIKA_SOURCE_MAP_UPLOAD_KEY,
	FABRIKA_TOKEN_KEYS,
	FABRIKA_PUSH_KEYS,
	FABRIKA_LIVE_KEYS,
	FABRIKA_LIVE_TRIGGERS,
	FABRIKA_APP_ORIGIN,
	FABRIKA_OPS_KEY_DIGESTS,
	FABRIKA_EGRESS_REFUSED_HOSTS,
	FABRIKA_APPLICATION_OBJECT,
	FABRIKA_APPLICATION_OBJECTS,
	FABRIKA_APPLICATION_LOCATION_HINT,
	FABRIKA_APPLICATION_JURISDICTION,
	FABRIKA_FILE_RETENTION_DAYS,
	FABRIKA_SUSPENDED,
] as const

export type FrameworkVariableName = (typeof FRAMEWORK_VARIABLE_NAMES)[number]

/**
 * The name families only the platform writes: one variable per job, webhook or public procedure, named after it
 * (`workloadKeyVariable`), a connector import's address, key and Worker binding (`connectVariables`), the
 * installation's mail transport (`isEmailTransportVariable`), and a platform receiver's address and key
 * (`platformTransportVariables`). Every name under one is framework-only. A public procedure's family is
 * `FABRIKA_PROCEDURE_`, because `FABRIKA_PUBLIC_*` names an application's public build values.
 */
export const FRAMEWORK_VARIABLE_PREFIXES = [
	'FABRIKA_JOB_',
	'FABRIKA_WEBHOOK_',
	'FABRIKA_PROCEDURE_',
	'FABRIKA_CONNECT_',
	'FABRIKA_EMAIL_',
	'FABRIKA_PLATFORM_',
] as const

const FRAMEWORK_VARIABLES: ReadonlySet<string> = new Set(FRAMEWORK_VARIABLE_NAMES)

/** Whether only the platform may write `name`. */
export function isFrameworkVariableName(name: string): boolean {
	return FRAMEWORK_VARIABLES.has(name) || FRAMEWORK_VARIABLE_PREFIXES.some((prefix) => name.length > prefix.length && name.startsWith(prefix))
}

/** A contract name as one segment of a variable name: `nightlyDigest` → `NIGHTLY_DIGEST`. */
export function variableSegment(name: string): string {
	return name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase()
}

const WORKLOAD_KEY_VARIABLE = /^FABRIKA_(?:JOB|WEBHOOK|PROCEDURE)_[A-Z0-9][A-Z0-9_]*_KEY$/

/** Whether `name` is the variable of a job's, a webhook's or a public procedure's credential, as `workloadKeyVariable` names one. */
export function isWorkloadKeyVariable(name: string): boolean {
	return WORKLOAD_KEY_VARIABLE.test(name)
}

/** The workload kinds an application holds its own key of; an `app` key is a connector's (`connectVariables`). */
export type OwnWorkloadKind = Exclude<WorkloadKind, 'app'>

/**
 * The variable a workload's credential travels under: `FABRIKA_JOB_NIGHTLY_DIGEST_KEY`. A public procedure's endpoint id
 * has dots and may differ from another only by case or `_`, so its readable segment carries the first 8 hex digits of
 * the id's SHA-256 as well: `api.stats.cta` → `FABRIKA_PROCEDURE_API_STATS_CTA_<8 hex>_KEY`.
 */
export function workloadKeyVariable(kind: OwnWorkloadKind, name: string): string {
	if (kind === 'public') {
		return `FABRIKA_PROCEDURE_${variableSegment(name.replaceAll('.', '_'))}_${sha256Hex(name).slice(0, 8).toUpperCase()}_KEY`
	}
	return `FABRIKA_${kind.toUpperCase()}_${variableSegment(name)}_KEY`
}

/** The variables that carry one connector import, and the Cloudflare service binding that carries its calls. */
export interface ConnectVariables {
	/** The owner's origin, `https://<owner host>`; on Cloudflare also the URL a binding request carries. */
	readonly url: string
	/** The consumer's `app` key at the owner. */
	readonly key: string
	/** The service binding to the owner's proxy Worker. */
	readonly binding: string
}

/** `catalog` → `FABRIKA_CONNECT_CATALOG_URL`, `_KEY` and the binding `FABRIKA_CONNECT_CATALOG`. */
export function connectVariables(importName: string): ConnectVariables {
	const binding = `FABRIKA_CONNECT_${variableSegment(importName)}`
	return { url: `${binding}_URL`, key: `${binding}_KEY`, binding }
}

const CONNECT_KEY_VARIABLE = /^FABRIKA_CONNECT_[A-Z0-9][A-Z0-9_]*_KEY$/
const CONNECT_URL_VARIABLE = /^FABRIKA_CONNECT_[A-Z0-9][A-Z0-9_]*_URL$/

/** Whether `name` carries a connector import's key, as `connectVariables` names it. */
export function isConnectKeyVariable(name: string): boolean {
	return CONNECT_KEY_VARIABLE.test(name)
}

/** Whether `name` carries a connector import's owner origin, as `connectVariables` names it. */
export function isConnectUrlVariable(name: string): boolean {
	return CONNECT_URL_VARIABLE.test(name)
}

const EMAIL_VARIABLE = /^FABRIKA_EMAIL_[A-Z0-9][A-Z0-9_]*$/

/** Whether `name` belongs to the installation's mail transport, which only Control hands an application. */
export function isEmailTransportVariable(name: string): boolean {
	return EMAIL_VARIABLE.test(name)
}

/** A Zerops reference: `${NAME}`, `${RUNTIME_NAME}`, `${<host>_NAME}` or `${RUNTIME_<host>_NAME}`. */
const REFERENCE = /\$\{([^}]*)\}?/g
const RUNTIME_PREFIX = /^RUNTIME_/
const HOST_PREFIX = /^[a-z0-9]{1,25}_/

/**
 * The first reference in `text` to a framework-only variable, or `null`. A value that references one copies a
 * platform credential into a variable the application controls, so every surface that writes authored values refuses
 * it. A reference nested in another is refused too, because its name is only known once Zerops resolves it.
 */
export function frameworkVariableReference(text: string): string | null {
	for (const match of text.matchAll(REFERENCE)) {
		const inner = match[1] ?? ''
		if (inner.includes('${')) return match[0]
		const local = inner.replace(RUNTIME_PREFIX, '')
		for (const name of [inner, local, local.replace(HOST_PREFIX, '')]) {
			if (isFrameworkVariableName(name)) return match[0]
		}
	}
	return null
}

/**
 * The platform's receivers an application reaches over the platform transport: `mail`, the relay of its jobs' mail, and
 * `source`, which hands the launcher of a `dev` environment the files of the workspace bound to it (ADR-0064).
 */
export const PLATFORM_RECEIVERS = ['mail', 'source'] as const

export type PlatformReceiver = (typeof PLATFORM_RECEIVERS)[number]

/** The variables that carry one platform receiver: its base URL, which is public, and the application's key, which is secret. */
export interface PlatformTransportVariables {
	readonly url: string
	readonly key: string
}

/** `mail` → `FABRIKA_PLATFORM_MAIL_URL` and `FABRIKA_PLATFORM_MAIL_KEY`. */
export function platformTransportVariables(receiver: PlatformReceiver): PlatformTransportVariables {
	const prefix = `FABRIKA_PLATFORM_${variableSegment(receiver)}`
	return { url: `${prefix}_URL`, key: `${prefix}_KEY` }
}

const PLATFORM_TRANSPORT_VARIABLES: ReadonlySet<string> = new Set(
	PLATFORM_RECEIVERS.flatMap((receiver) => Object.values(platformTransportVariables(receiver))),
)

/** Whether `name` carries a platform receiver's URL or key, as `platformTransportVariables` names them. */
export function isPlatformTransportVariable(name: string): boolean {
	return PLATFORM_TRANSPORT_VARIABLES.has(name)
}

/**
 * The name of the application secret that holds a Postgres database's provisioning URL (`database.provisioningSecret` of
 * a Cloudflare `defineApp`), as a stored access snapshot and a runner job carry it: upper case, digits and `_`, at most
 * 128 characters. Both parse it with this pattern, so a name that fails it must never be written: see
 * `isProvisioningSecretName`.
 */
export const PROVISIONING_SECRET_NAME = /^[A-Z][A-Z0-9_]{0,127}$/

/**
 * Whether `name` may name the provisioning secret: it matches `PROVISIONING_SECRET_NAME` and is not the framework's
 * `FABRIKA_*`. The config, the static read and Control's snapshot refuse any other name before it is published.
 */
export function isProvisioningSecretName(name: string): boolean {
	return PROVISIONING_SECRET_NAME.test(name) && !name.startsWith('FABRIKA_')
}
