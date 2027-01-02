// Every default and every generated path of the contract, in one place. `buildArtifact` applies them; a reader of
// source reaches them only through `buildArtifact`, so both producers emit the same artifact.

import { type BodyAdmission, type ChallengeProvider, type EndpointRow, LIVE_RENEW_PATH, LIVE_SOCKET_PATH, RELAY_MAX_BYTES } from '@fabrika/auth-core'
import { WORKER_BLOB_SOURCE } from '@fabrika/proxy-core/headers'

export const CONTRACT_DEFAULTS = {
	/** A failed job run is not retried unless the job asks for it: a retry repeats work. */
	jobRetries: 0,
	importTimeoutMs: null,
} as const

/**
 * A procedure's bounds: its body (`maxBytes`, without files) and its handler's time (`timeoutMs`, counted after the last
 * body byte), each with its default and its ceiling, and the most calls a bucket admits per minute.
 */
export const PROCEDURE_LIMITS = {
	maxBytes: 64 * 1024,
	maxMaxBytes: 1024 * 1024,
	timeoutMs: 10_000,
	maxTimeoutMs: 60_000,
	maxPerMinute: 10_000,
	maxBytesPerHour: 64 * 1024 * 1024 * 1024,
	/** The body of a procedure with file fields: its default adds each field's files at its kind's `maxBytes`. */
	maxFileBodyBytes: 48 * 1024 * 1024,
	/** The files one request carries, at most: each field's `.max(n)` together. */
	maxFiles: 20,
	/** The headers of one part of a multipart body, at most. */
	maxPartHeaderBytes: 8 * 1024,
} as const

/**
 * The slowest body a procedure or a webhook waits for: its deadline is `maxBytes` at `bytesPerSecond`, `minMs` at least.
 * The handler's own `timeoutMs` starts after the last byte, so the approval diff names both.
 */
export const BODY_DEADLINE = { bytesPerSecond: 16 * 1024, minMs: 30_000 } as const

/** How long a body of at most `maxBytes` may take to arrive. */
export function bodyDeadlineMs(maxBytes: number): number {
	return Math.max(BODY_DEADLINE.minMs, Math.ceil((maxBytes / BODY_DEADLINE.bytesPerSecond) * 1000))
}

/**
 * A procedure with file fields is `multipart/form-data`: its JSON input travels in the first part, named `input`, and
 * each file in a part named after its field. A field of several files sends one part per file, under its name.
 */
export const FILE_INPUT_PART = 'input'

/**
 * A webhook's bounds: a provider's body, by default the most a procedure without files takes, since providers send
 * whole objects; up to what a procedure with file fields takes, since an inbound e-mail carries its attachments in the
 * body for the handler to `put`; and its handler's time, a procedure's.
 */
export const WEBHOOK_LIMITS = {
	maxBytes: PROCEDURE_LIMITS.maxMaxBytes,
	maxMaxBytes: PROCEDURE_LIMITS.maxFileBodyBytes,
	timeoutMs: PROCEDURE_LIMITS.timeoutMs,
} as const

/**
 * A relay's bounds (ADR-0100): the body it streams and the time its handler runs, the body's streaming included, each
 * with its default and its ceiling; and a step's time in its transaction, whose ceiling is the most a Cloudflare object
 * runs one handler, so a contract that runs on Bun also runs on Cloudflare.
 */
export const RELAY_LIMITS = {
	defaultMaxBytes: 10 * 1024 * 1024,
	maxMaxBytes: RELAY_MAX_BYTES,
	defaultTimeoutMs: 60_000,
	// Bun caps a request's idle timeout at 255 s, so a longer relay would lose its connection on Bun.
	maxTimeoutMs: 240_000,
	step: { defaultTimeoutMs: 10_000, maxTimeoutMs: 25_000 },
} as const

/** A relay step's name: one segment of the step's header (`<mount>.<step>`). An issuer's name follows it too. */
export const RELAY_STEP_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/

/**
 * A relay's external token issuers (ADR-0100 "Issuers"): how many one relay trusts, what an issuer signs with unless it
 * says, and the oldest `iat` its tokens may carry, by default and at most.
 */
export const RELAY_ISSUER_LIMITS = {
	maxIssuers: 4,
	defaultAlgorithms: ['RS256'],
	defaultMaxAgeMs: 600_000,
	maxMaxAgeMs: 3_600_000,
} as const

/**
 * The longest job segment on Cloudflare: setup, one attempt and its finish. A framework policy inside the 15 minutes
 * `waitUntil` keeps an object alive, not a platform guarantee; longer work chunks through claims.
 */
export const CLOUDFLARE_MAX_JOB_SEGMENT_MS = 14 * 60_000

/**
 * A job attempt's time limit (`limits.timeoutMs`) and its ceiling, which keeps a lease and a timer within a day. The
 * default is one Cloudflare segment, so a job that declares no limit deploys on either provider.
 */
export const JOB_LIMITS = {
	timeoutMs: CLOUDFLARE_MAX_JOB_SEGMENT_MS,
	maxTimeoutMs: 24 * 60 * 60_000,
} as const

/** A public mutation's buckets per minute unless it declares its own: per client and for the endpoint. */
export const PUBLIC_MUTATION_RATE = { perClient: 10, perEndpoint: 100 } as const

/** What a widget's `action` may be: at most 32 letters, digits, `_` and `-`, what Turnstile admits, and a path segment. */
export const CHALLENGE_ACTION = /^[A-Za-z0-9_-]{1,32}$/

/**
 * The challenge widget's `action` of a public procedure that declares none (`challenge.action`): its endpoint id with
 * `_` for `.`.
 */
export function challengeAction(endpoint: string): string {
	return endpoint.replaceAll('.', '_')
}

/** The input field that carries a challenge token; a procedure with a challenge declares it as a string. */
export const CHALLENGE_FIELD = 'challengeToken'

/** A procedure with file fields reads `multipart/form-data`; the proxy admits that type for its row. */
export { FORM_MULTIPART_TYPE } from '@fabrika/auth-core'

/**
 * Each challenge provider's fixed browser sources: the origins of its widget's script and frame, and `blob:` for workers
 * when the widget starts its own. ALTCHA's widget is bundled with the page and solves in workers built from `Blob`s.
 */
export const CHALLENGE_ORIGINS: Readonly<
	Record<ChallengeProvider, { readonly scriptSrc: readonly string[]; readonly frameSrc: readonly string[]; readonly workerSrc: readonly string[] }>
> = {
	turnstile: { scriptSrc: ['https://challenges.cloudflare.com'], frameSrc: ['https://challenges.cloudflare.com'], workerSrc: [] },
	altcha: { scriptSrc: [], frameSrc: [], workerSrc: [WORKER_BLOB_SOURCE] },
}

/**
 * An ALTCHA challenge: PBKDF2/SHA-256 attempts of `cost` iterations each, counted up to a number drawn per challenge
 * between `minCounter` and `maxCounter`, so a browser makes that many attempts, about half of `maxCounter` on average.
 * The draw starts at 1: a solver that knew a higher floor would skip the attempts below it, which the widget makes.
 * `cost` and `maxAgeMs` are the contract's (`challenge.cost`, `challenge.maxAgeMs`), each with its default and its
 * bounds, and together they must leave a slow phone time to solve (`altchaSolvable`). The HMAC key is at least
 * `minKeyLength` characters: every issued challenge publishes a signature a short key could be guessed from. A solved
 * payload is base64 JSON of the challenge and its solution, at most `maxTokenLength` characters.
 */
export const ALTCHA_LIMITS = {
	algorithm: 'PBKDF2/SHA-256',
	cost: 5000,
	minCost: 1000,
	maxCost: 18_000,
	minCounter: 1,
	maxCounter: 10_000,
	maxAgeMs: 10 * 60_000,
	minMaxAgeMs: 60_000,
	maxMaxAgeMs: 60 * 60_000,
	maxTokenLength: 4096,
	minKeyLength: 32,
	/** What a slow phone's widget runs over its workers, PBKDF2 iterations a second: the rate the worst case is sized by. */
	slowIterationsPerSecond: 2_000_000,
	/** How long the widget tries before it gives up. */
	solveTimeoutMs: 90_000,
} as const

/** How long a slow phone takes for the worst draw of a challenge of `cost`, in ms. */
export function altchaWorstSolveMs(cost: number): number {
	return Math.ceil((cost * ALTCHA_LIMITS.maxCounter * 1000) / ALTCHA_LIMITS.slowIterationsPerSecond)
}

/** Whether a slow phone solves the worst draw before the widget gives up and within half the challenge's lifetime. */
export function altchaSolvable(cost: number, maxAgeMs: number): boolean {
	return altchaWorstSolveMs(cost) <= Math.min(ALTCHA_LIMITS.solveTimeoutMs, maxAgeMs / 2)
}

/**
 * The `action` a procedure's challenge expects back: the declared one, else the endpoint id with `_` for `.`. The build
 * and the typed client both read it here, so the client's challenge path is the artifact's.
 */
export function declaredChallengeAction(endpoint: string, declared: unknown): string {
	return typeof declared === 'string' ? declared : challengeAction(endpoint)
}

/** Where an ALTCHA challenge is issued: one path per procedure, under its action. */
export const CHALLENGE_PREFIX = '/__fabrika/challenge'

/**
 * Web Push (ADR-0088): the reserved prefix of the framework's push rows, which no authored row and no root SPA answers
 * under, the service worker's row and path, and the scope it registers with, where no page lives.
 */
export const PUSH_PREFIX = '/__fabrika/push'
export const PUSH_WORKER_ROW_ID = '__fabrika.push.worker'
export const PUSH_WORKER_PATH = `${PUSH_PREFIX}/worker.js`
export const PUSH_WORKER_SCOPE = `${PUSH_PREFIX}/`
/** The page's own row: it asks whose a subscription is, records or replaces it, or removes it, as the caller. */
export const PUSH_SUBSCRIPTION_ROW_ID = '__fabrika.push.subscription'
export const PUSH_SUBSCRIPTION_PATH = `${PUSH_PREFIX}/subscription`
/** The subscription row's limits: its body, and its bucket per caller (a page load asks once or twice). */
export const PUSH_SUBSCRIPTION_LIMITS = { maxBytes: 4 * 1024, perCaller: 30 } as const
/** The worker's row: it names its subscription and gets the caller's unread notifications for it, recorded as read. */
export const PUSH_INBOX_ROW_ID = '__fabrika.push.inbox'
export const PUSH_INBOX_PATH = `${PUSH_PREFIX}/inbox`
/** The inbox row's limits: its body (one endpoint), its bucket per caller, and the rows one read answers at most. */
export const PUSH_INBOX_LIMITS = { maxBytes: 2 * 1024, perCaller: 60, rows: 20 } as const
/**
 * What `ctx.notify` stores (ADR-0088 §6), in characters (code points): a title and a body of plain text, the body's
 * lines apart; the path a click opens; the person's principal id and the key of the object it is about.
 */
export const NOTIFY_LIMITS = { title: 120, body: 500, path: 512, principal: 256, key: 256 } as const
/**
 * The push services a subscription may name (ADR-0088 §8): Google's (Chrome, Edge on Android, Opera), Mozilla's,
 * Apple's and Microsoft's (Edge on Windows). Any other endpoint is refused at the subscription row, so the sender never
 * posts a signed request to a URL the page chose. A new push service joins in a framework release.
 */
export const PUSH_SERVICE_ORIGINS: readonly string[] = Object.freeze([
	'https://fcm.googleapis.com',
	'https://updates.push.services.mozilla.com',
	'https://web.push.apple.com',
	'https://*.notify.windows.com',
])

/** The live connection's rows (ADR-0105): the one a page opens it at, and the one it has the proxy decide it again at. */
export const LIVE_SOCKET_ROW_ID = '__fabrika.live.socket'
export const LIVE_RENEW_ROW_ID = '__fabrika.live.renew'
/** The renewal's body: `{ connection }`, one id. */
export const LIVE_RENEW_MAX_BYTES = 1024

/**
 * Every row a contract with `realtime` gets, sorted by id: `buildArtifact` writes these, and an artifact holds exactly
 * these. Only a signed-in person opens a connection, with any permission here; what they hear of is decided by query.
 */
export const LIVE_ROWS: readonly EndpointRow[] = Object.freeze([
	{
		id: LIVE_RENEW_ROW_ID,
		source: { kind: 'live', name: 'renew' },
		kind: 'mutation',
		method: 'POST',
		path: LIVE_RENEW_PATH,
		callers: ['human'],
		requirement: { kind: 'member' },
		admission: { contentTypes: ['application/json'], maxBytes: LIVE_RENEW_MAX_BYTES },
		input: null,
		output: null,
	},
	{
		id: LIVE_SOCKET_ROW_ID,
		source: { kind: 'live', name: 'socket' },
		kind: 'live',
		method: 'GET',
		path: LIVE_SOCKET_PATH,
		callers: ['human'],
		requirement: { kind: 'member' },
		admission: null,
		input: null,
		output: null,
	},
])

export function challengePath(action: string): string {
	return `${CHALLENGE_PREFIX}/${action}`
}

/** The endpoint id of the row that issues the challenge of public procedure `endpoint`. */
export function challengeRowId(endpoint: string): string {
	return `${endpoint}.challenge`
}

/**
 * The buckets per minute of the endpoint that issues a challenge: a visitor fetches one per form shown and one more per
 * expiry, and every issue costs the server one attempt's work. Each is at least this, and at least twice the
 * procedure's own bucket, so the issuer never admits fewer submissions than the procedure declares. A bucket the
 * procedure turns off (`null`) is this one on the issuer: the procedure's handler may be cheap, the issue never is.
 */
export const CHALLENGE_ISSUE_RATE = { perClient: 30, perEndpoint: 600 } as const

/** The issuer's bucket for the procedure's `own`, within the ceiling of every bucket. */
export function challengeIssueBucket(own: number | null, floor: number): number {
	return Math.min(PROCEDURE_LIMITS.maxPerMinute, Math.max(floor, 2 * (own ?? 0)))
}

/**
 * The bounds of a file kind: the largest file a `scan: true` kind admits (the scanner reads at most this much of one
 * file, so a larger one could never be given a clean verdict).
 */
export const FILE_LIMITS = {
	maxScannedBytes: 100 * 1024 * 1024,
	/**
	 * Sniffable types a `scan: true` kind refuses, each with the reason: the scan rejects a file that is no ZIP and holds a
	 * ZIP signature (`files/archive.ts`), and deletes it, so a type whose good files hold one would lose them.
	 */
	unscannedTypes: new Map([
		[
			'application/gzip',
			'an archive the framework does not open, so no scan can vouch for its contents (allowed: application/zip, which the framework checks entry by entry)',
		],
		...['application/msword', 'application/vnd.ms-excel'].map((type) =>
			[
				type,
				'a document Office saves often with a ZIP inside, which the scan rejects, so it would delete good files (allowed: the Office Open XML types, or a kind without scan)',
			] as const
		),
		...['video/mp4', 'video/quicktime', 'video/webm', 'audio/mp4', 'audio/x-m4a', 'audio/mpeg', 'audio/wav', 'audio/x-wav'].map((type) =>
			[
				type,
				'a recording, whose bytes hold a ZIP signature by chance once in about 1,400 MB, which the scan rejects, so it would delete about 3.5 % of good files of 48 MiB (allowed: a kind without scan)',
			] as const
		),
	]) as ReadonlyMap<string, string>,
} as const

/**
 * The bounds of an `attachment()` output. `maxBytes` and `maxRows` are each attachment's own, at most these; a cell holds
 * at most `maxCellLength` UTF-16 code units, the most a spreadsheet cell keeps.
 */
export const ATTACHMENT_LIMITS = {
	maxBytes: 16 * 1024 * 1024,
	maxRows: 100_000,
	defaultMaxRows: 10_000,
	maxCellLength: 32_767,
} as const

/** The type each attachment format answers with. */
export const CSV_CONTENT_TYPE = 'text/csv; charset=utf-8'
export const XLSX_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

/** Export procedures are served here, one path per procedure, and each export's description at its own path. */
export { CONNECT_PREFIX } from '@fabrika/auth-core'

/**
 * Every connector call has a deadline; it bounds the retries too. Queries are safe to retry. An answer and a
 * description are read under a byte budget, so another application cannot make the consumer buffer without bound.
 */
export const CONNECT_LIMITS = {
	defaultTimeoutMs: 3000,
	maxTimeoutMs: 10_000,
	retries: 2,
	maxAnswerBytes: 1024 * 1024,
	maxDescriptionBytes: 256 * 1024,
} as const

/** `products` version 1 → `products.v1`: the description's endpoint id, and the prefix of each procedure's. */
export function exportBase(name: string, version: number): string {
	return `${name}.v${version}`
}

/** A link mount serves its procedures under `<prefix>/api`; everything else under the prefix is its SPA. */
export const LINK_API_SEGMENT = 'api'

/** The path segment a webhook appends for the binding a delivery addresses. */
export const WEBHOOK_BINDING_PARAMETER = 'bindingId'

/**
 * The share SPA's bootstrap, served by the framework under the link prefix and loaded before any other script: it
 * takes the key out of the URL fragment and keeps it in a closure behind `SHARE_KEY_GLOBAL`.
 */
export const LINK_BOOTSTRAP_FILE = '__fabrika-share.js'
export const SHARE_KEY_GLOBAL = '__fabrikaShareKey'

/** What every `c.spa` mount serves under its prefix: the browser's Operations DSN and the release, as JSON. */
export const BROWSER_CONFIG_FILE = '__fabrika-config.json'

/** What every `c.spa` mount serves under its prefix to the person its access admitted: label, mailbox and actions. */
export const PAGE_CALLER_FILE = '__fabrika-me.json'

/**
 * What every credentialed `c.spa` mount serves under its prefix so a browser can install it as an application: the web
 * app manifest and its icons, under the mount's own access (ADR-0087). The page links the manifest with
 * `crossorigin="use-credentials"`, without which a browser fetches it without the session.
 */
export const APP_MANIFEST_FILE = '__fabrika-app.webmanifest'

/** The sizes of the icon the framework draws for an installed SPA mount: Apple's touch icon, and the manifest's two. */
export const APP_ICON_SIZES = [180, 192, 512] as const

export type AppIconSize = (typeof APP_ICON_SIZES)[number]

/** The file of one size of an installed SPA mount's icon, under its prefix. */
export function appIconFile(size: AppIconSize): string {
	return `__fabrika-icon-${size}.png`
}

/**
 * The files the framework answers under an SPA mount's prefix before its asset server: every mount its browser config
 * and caller document, a credentialed one also its installable files. `buildArtifact` refuses a contract in which
 * another endpoint would take one of their paths.
 */
export function spaMountFiles(credentialed: boolean): readonly string[] {
	const files = [BROWSER_CONFIG_FILE, PAGE_CALLER_FILE]
	return credentialed ? [...files, APP_MANIFEST_FILE, ...APP_ICON_SIZES.map(appIconFile)] : files
}

/** The row of an SPA mount's bare prefix (`GET /admin`), which redirects to the mount (`/admin/`). */
export function spaPrefixRowId(mount: string): string {
	return `${mount}.prefix`
}

/**
 * The value an endpoint access case sends in an input field that names a member the handler looks up
 * (`LeakSweepOptions.inputs`, or a case's own input); the endpoint access kit replaces it with a real member of the directory.
 */
export const GENERATED_MEMBER = 'fabrika:member'

/**
 * The value an endpoint access case sends in an input field that names an invitation the handler cancels
 * (`LeakSweepOptions.inputs`, or a case's own input); the endpoint access kit replaces it with one open in the target's value.
 */
export const GENERATED_INVITATION = 'fabrika:invitation'

/**
 * The value an endpoint access case sends in an input field that names a share link the handler revokes
 * (`LeakSweepOptions.inputs`, or a case's own input); the endpoint access kit replaces it with one the case's caller issued.
 */
export const GENERATED_LINK = 'fabrika:link'

/**
 * The prefix of the value an endpoint access case sends in an input field that names a row lying in its object
 * or its list (`LeakSweepOptions.inputs`, or a case's own input), followed by the row's table: `fabrika:row:note_comments`. The
 * endpoint access kit seeds one such row in each scope and sends that scope's key.
 */
export const GENERATED_ROW_PREFIX = 'fabrika:row:'

/** What follows a row's table when the row lies in the scope of one capability of an endpoint of several: `@<name>`. */
export const GENERATED_ROW_CAPABILITY = '@'

/**
 * The prefix of the value an endpoint access case sends in a file field, followed by the field's file kind:
 * `fabrika:file:attachments`. The endpoint access kit sends a small file of the kind's first type it can write in its place.
 */
export const GENERATED_FILE_PREFIX = 'fabrika:file:'

/**
 * The value of a column of a caller row (`EndpointAccessOptions.callerRows`): the endpoint access kit writes
 * the id of the case's caller there, so a handler that looks up the caller's own record (`ctx.principal.id`) finds it.
 */
export const GENERATED_CALLER = 'fabrika:caller'

export const JSON_ADMISSION: BodyAdmission = { contentTypes: ['application/json'], maxBytes: null }

/** `/api` + `notes.list` → `/api/notes.list`; a root prefix does not double the `/`. */
export function joinPath(prefix: string, rest: string): string {
	return prefix === '/' ? `/${rest}` : `${prefix}/${rest}`
}

/**
 * The path of an RPC mount's procedure: its own `http.path` when it declares one (a public procedure only, which
 * `buildArtifact` checks), else `<prefix>/<dotted.path>`. The typed client calls the path the artifact's row carries.
 */
export function procedurePath(prefix: string, dotted: string, http: unknown): string {
	const own: unknown = typeof http === 'object' && http !== null ? Reflect.get(http, 'path') : undefined
	return typeof own === 'string' ? own : joinPath(prefix, dotted)
}
