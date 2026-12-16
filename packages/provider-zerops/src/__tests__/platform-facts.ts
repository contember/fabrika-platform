// ONE table of Zerops platform facts, and the runner both consumers drive it with.
//
// WHY IT EXISTS. Every `### Verified live` section of `docs/reference/zerops-platform.md` was produced by
// hand and re-checked by nobody, and the local double encoded what someone BELIEVED about the platform.
// Twice in one day the double was wrong in a way no unit test could see, and both were found by a failed
// live deploy. A fact is a ROW here from now on: the emulator test asserts every row it models
// (`emulator: true`), the opt-in live suite asserts every row it can probe (`live !== 'not-probed'`), and
// a wrong row fails BOTH — which is the whole point of one table.
//
// NOTHING IS EXPORTED FROM THE PACKAGE. This file lives under `src/__tests__/`, which
// `package.json#files` excludes, so it never ships and adds no public API. `@fabrika/local-stack` (private)
// imports it by relative path; the reverse edge is forbidden by `scripts/release.ts`.
//
// THE ROWS RUN IN TABLE ORDER on both sides, and some depend on the row before: the import row captures
// the service ids every later row substitutes, and the deleted-service rows read what the delete row
// removed. Adding a row in the middle is fine; reordering is not.
//
// SECURITY. `transport.token` is a Zerops access token. It is written into one header and never logged,
// never asserted on, and never put in a failure message. The values the rows write are literals, not
// credentials, and are still not printed.

/** How much a row costs to probe against a real account. */
export type FactLiveClass =
	/** Needs only the throwaway project. Seconds. */
	| 'fast'
	/** Needs the imported throwaway service the table's import row creates. Seconds. */
	| 'service'
	/** Needs a real build. Minutes, and opt-in behind `FABRIKA_LIVE_ZEROPS_SLOW=1`. */
	| 'build'
	/** Recorded, deliberately not probed — `liveNote` says why. */
	| 'not-probed'

export type FactMethod = 'GET' | 'POST' | 'PUT' | 'DELETE'

/**
 * One assertion about a single field of a response body.
 *
 * `equals` and `oneOf` values pass through placeholder substitution, so a row can say "this field is the
 * id we imported" without the runner knowing what an id is.
 */
export type FactFieldCheck =
	| { kind: 'string' }
	| { kind: 'nonEmptyString' }
	/** Present and a string, and the value is NEVER rendered into a failure message — for a field that may carry a credential. */
	| { kind: 'presentUnrendered' }
	| { kind: 'equals'; value: string }
	| { kind: 'oneOf'; values: readonly string[] }
	| { kind: 'boolean'; value: boolean }
	| { kind: 'number'; value: number }
	| { kind: 'array' }
	| { kind: 'emptyArray' }
	| { kind: 'nonEmptyArray' }
	| { kind: 'absent' }

/** What a call must answer. `code` is the platform's own error identifier, which is what a client branches on. */
export interface FactExpectation {
	status: number
	/** `error.code` in the platform's envelope. */
	code?: string
	/** A substring `error.message` must contain. Never a whole message — the platform quotes rejected values. */
	messageContains?: string
	/** Field path → check on the FIRST match. Paths are dotted; see `resolvePath` for the two bracket forms. */
	bodyShape?: Readonly<Record<string, FactFieldCheck>>
	/**
	 * Field path → how many values it must match. This is the question `bodyShape` cannot ask: a filtered
	 * path like `processes[actionName=stack.deploy]` is about how many entries there are, not what the first one is.
	 */
	bodyCounts?: Readonly<Record<string, number>>
}

/** One request in a row's sequence. */
export interface FactStep {
	method: FactMethod
	/** Path under the API base, with `{name}` placeholders the context fills. */
	path: string
	/** JSON body; every string inside it is substituted too. */
	body?: unknown
	/** What this step must answer. Absent on a setup step whose only job is to arrange state. */
	expect?: FactExpectation
	/**
	 * A path to the process id (or ids) this step's response names; the runner polls each to a terminal
	 * status before continuing. `'id'` for a single process, `'serviceStacks[*].processes[*].id'` for an import.
	 */
	awaitProcess?: string
	/** Context name → path in this step's response body. Later steps and rows substitute the captured value. */
	capture?: Readonly<Record<string, string>>
}

/**
 * One platform fact.
 *
 * `section` names the heading in `docs/reference/zerops-platform.md` the fact was recorded under, with the
 * line it started on when the row was written — a line number drifts, a heading does not, so both are given.
 */
export interface PlatformFact {
	id: string
	section: string
	/** Steps that arrange the state the fact needs. A failure here is reported as a setup failure. */
	setup?: readonly FactStep[]
	/** The call the fact is about. */
	request: { method: FactMethod; path: string; body?: unknown }
	expect: FactExpectation
	/** Further calls that are part of the same fact, each with its own expectation. */
	then?: readonly FactStep[]
	/** Poll the process the request's response names before running `then`. */
	awaitProcess?: string
	capture?: Readonly<Record<string, string>>
	live: FactLiveClass
	/** Why the account is not probed. Required when `live` is `'not-probed'`. */
	liveNote?: string
	emulator: boolean
	/** Why the double does not model it. Required when `emulator` is false. */
	emulatorNote?: string
	/**
	 * Names a probe the generic runner cannot express (an upload, an archive, a build). The consumer
	 * supplies it; a row naming a script the consumer did not supply is an error, never a silent pass.
	 */
	script?: string
}

// ── the table ───────────────────────────────────────────────────────────────────

const SECTION_2026_08_03 = 'Verified live (2026-08-03, account `prg1`) — docs/reference/zerops-platform.md:210'
const SECTION_2026_08_05 = 'Verified live (2026-08-05) — the user-data write path — docs/reference/zerops-platform.md:245'
const SECTION_OVERRIDE = '`override` is a name-collision escape, not an update — docs/reference/zerops-platform.md:298'
const SECTION_SUBDOMAIN = 'An import document cannot establish a subdomain — docs/reference/zerops-platform.md:429'
const SECTION_SUBDOMAIN_NAME = '`zeropsSubdomain` is a NAME, not a state — docs/reference/zerops-platform.md:461'
const SECTION_SERVICES_IMPORT =
	'Verified live (2026-08-10) — a services-only import into an operator-created project — docs/reference/zerops-platform.md:505'
const SECTION_BUILD_SOURCE = 'Verified live (2026-08-11) — where a build source lives — docs/reference/zerops-platform.md:543'
const SECTION_NAMESPACE = 'Verified live (2026-08-18) — provisioning an app namespace — docs/reference/zerops-platform.md:684'
const SECTION_TOKEN_CAPABILITIES =
	'Verified live (2026-08-21) — an integration token can read its own capabilities — docs/reference/zerops-platform.md:706'
const SECTION_BY_NAME = 'Verified live (2026-08-21) — a missing service by name is a 400 — docs/reference/zerops-platform.md:724'
const SECTION_UNPACKER = 'Verified live (2026-08-21) — the unpacker needs directory entries — docs/reference/zerops-platform.md:739'
const SECTION_DELETE = 'Verified live (2026-08-21) — deleting a service, and what an absent id answers — docs/reference/zerops-platform.md:758'
const SECTION_USER_DATA_PROCESS = 'Verified live (2026-08-19) — a user-data write is an asynchronous process — docs/reference/zerops-platform.md:817'
const SECTION_POSTGRES_TLS = 'Verified live (2026-08-19) — PostgreSQL TLS is per service type — docs/reference/zerops-platform.md:837'
const SECTION_POSTGRES_ROLES =
	"Verified live (2026-10-15) — an application's database roles and the two ports — docs/reference/zerops-platform.md:1259"
const SECTION_UNVERIFIED_HA_NEW_ROLE =
	'UNVERIFIED: a role fabrika creates connects on the direct port of `postgresql:ha@18` — docs/reference/zerops-platform.md:1293'
const SECTION_POSTGRES_MIN_RAM =
	"Verified live (2026-10-16) — the autoscaling API raises a PostgreSQL service's minimum RAM and its `max_connections` — docs/reference/zerops-platform.md"
const SECTION_BACKUP_SCHEDULE = "UNVERIFIED: a managed service's backup schedule, set through the API — docs/reference/zerops-platform.md"
const SECTION_BACKUP_BEFORE_MIGRATION =
	'Verified live (2026-11-17) — a tagged backup before migrations that may change stored data — docs/reference/zerops-platform.md'
const SECTION_BACKUP_UNVERIFIED = 'UNVERIFIED: a backup that runs in the background — docs/reference/zerops-platform.md'
/** The 24 characters a backup tag may hold at most, the length of the tag a deploy writes. */
const BACKUP_TAG = 'run-0123456789abcdefghij'
const SECTION_REST_API = 'REST API — docs/reference/zerops-platform.md:149'
const SECTION_HIERARCHY = 'Hierarchy and isolation — docs/reference/zerops-platform.md:28'
const SECTION_AUTHORIZATION_FORWARDED =
	'Verified live (2026-10-16) — the balancer forwards `Authorization` unchanged — docs/reference/zerops-platform.md'
const SECTION_ACTIVATION_GATES =
	'Verified live (2026-10-16) — an exec readiness check and a failed init command each stop an activation — docs/reference/zerops-platform.md'
const SECTION_READINESS_AFTER_INIT =
	'Verified live (2026-10-21): the readiness window opens with `run.start`, after the init commands (docs/reference/zerops-platform.md)'
const SECTION_CORRECTIONS = 'Verified live (2026-08-21) — what the first automated run corrected — docs/reference/zerops-platform.md:785'
const SECTION_VALUE_SIZE = 'Verified live (2026-10-15) — a service variable value over ~32 KB is a bare 500 — docs/reference/zerops-platform.md:767'
const SECTION_USER_DATA_SENSITIVE_DEFAULT =
	'Verified live (2026-10-15) — a sensitive value is `REDACTED` outside sudo mode — docs/reference/zerops-platform.md'
const SECTION_START_MEMORY = "Verified live (2026-10-15) — a deploy raises the deploy service's minimum RAM — docs/reference/zerops-platform.md"
const SECTION_CONTAINER_ENV_WRITE = 'Verified live (2026-11-23) — a container writes its own variables — docs/reference/zerops-platform.md'
const SECTION_ENV_ACTIVATION = 'Verified live (2026-09-23) — service variables across activation and rollback — docs/reference/zerops-platform.md:874'

/** The keys the rows write. Literals, not credentials — nothing here is a secret and nothing is printed. */
const KEY_PROCESS = 'FABRIKA_FACT_PROCESS'
const KEY_DUPLICATE = 'FABRIKA_FACT_DUPLICATE'
const KEY_SENSITIVE = 'FABRIKA_FACT_SENSITIVE'
const KEY_REPLACE = 'FABRIKA_FACT_REPLACE'
const KEY_DELETE = 'FABRIKA_FACT_DELETE'
const KEY_LARGE_CREATED = 'FABRIKA_FACT_LARGE_CREATED'
const KEY_LARGE_REFUSED = 'FABRIKA_FACT_LARGE_REFUSED'

/** A `zerops.yaml` the compiler would refuse to emit: it names a setup with no build source. */
const IMPORT_ZEROPS_SETUP_WITHOUT_SOURCE = [
	'services:',
	'  - hostname: {setupProbeHostname}',
	'    type: alpine/bun@1.3',
	'    envIsolation: service',
	'    zeropsSetup: {setupProbeHostname}',
	'',
].join('\n')

/** The provisioning document the table's own throwaway services come from. */
const importDocument = (options: { override: boolean; maxContainers?: number }): string =>
	[
		'services:',
		'  - hostname: {hostname}',
		'    type: alpine/bun@1.3',
		'    envIsolation: service',
		'    startWithoutCode: true',
		...(options.override ? ['    override: true'] : []),
		...(options.maxContainers === undefined ? [] : [`    maxContainers: ${options.maxContainers}`]),
		'  - hostname: {deleteHostname}',
		'    type: alpine/bun@1.3',
		'    envIsolation: service',
		'    startWithoutCode: true',
		...(options.override ? ['    override: true'] : []),
		'',
	].join('\n')

/**
 * One runtime service WITHOUT `startWithoutCode`, which is the precondition every no-op fact needs.
 *
 * Measured 2026-08-21: `startWithoutCode: true` makes an import start an EMPTY DEPLOY as well as a create,
 * and every later re-apply starts that deploy again — so a document carrying it is never a no-op, however
 * unchanged it is. Without the flag an import starts one `stack.create`, the service settles at
 * `READY_TO_DEPLOY`, and a re-apply really does nothing.
 */
const noopImportDocument = (options: { maxContainers?: number }): string =>
	[
		'services:',
		'  - hostname: {noopHostname}',
		'    type: alpine/bun@1.3',
		'    envIsolation: service',
		'    override: true',
		...(options.maxContainers === undefined ? [] : [`    maxContainers: ${options.maxContainers}`]),
		'',
	].join('\n')

/** One runtime service WITH `startWithoutCode`, so a create response can be counted on its own. */
const COUNT_IMPORT_DOCUMENT = [
	'services:',
	'  - hostname: {countHostname}',
	'    type: alpine/bun@1.3',
	'    envIsolation: service',
	'    startWithoutCode: true',
	'    override: true',
	'',
].join('\n')

/** The custom autoscaling a deploy sends for a service with none: the minimum RAM its start needs, everything else inherited. */
const RAISED_MIN_RAM_GB = 0.5
const inheritedResource = { cpuCoreCount: null, memoryGBytes: null, diskGBytes: null }
const raisedVertical = {
	cpuMode: null,
	minResource: { ...inheritedResource, memoryGBytes: RAISED_MIN_RAM_GB },
	maxResource: inheritedResource,
	minFreeResource: { cpuCoreCount: null, cpuCorePercent: null, memoryGBytes: null, memoryPercent: null },
	startCpuCoreCount: null,
	swapEnabled: null,
}
const inheritedHorizontal = { minContainerCount: null, maxContainerCount: null }
const RAISED_MIN_RAM_AUTOSCALING = { customAutoscaling: { verticalAutoscaling: raisedVertical, horizontalAutoscaling: inheritedHorizontal } }
/** The keys of the published OpenAPI's `BaseCustomAutoscaling`, which the platform does not read. */
const NULLABLE_KEYS_AUTOSCALING = {
	customAutoscaling: { verticalAutoscalingNullable: raisedVertical, horizontalAutoscalingNullable: inheritedHorizontal },
}

/** The same document with the flag the platform accepts and drops. */
const IMPORT_WITH_SUBDOMAIN_FLAG = [
	'services:',
	'  - hostname: {hostname}',
	'    type: alpine/bun@1.3',
	'    envIsolation: service',
	'    startWithoutCode: true',
	'    override: true',
	'    enableSubdomainAccess: true',
	'',
].join('\n')

/**
 * Every fact a client's behaviour depends on, in the order the two consumers run them.
 *
 * The classes: `fast` needs the project alone, `service` needs the services the import row creates,
 * `build` needs a real build and is opt-in, `not-probed` is recorded with the reason it cannot be a probe.
 */
export const PLATFORM_FACTS: readonly PlatformFact[] = [
	// ── the project alone ────────────────────────────────────────────────────────
	{
		id: 'service-by-name-absent-is-400',
		section: SECTION_BY_NAME,
		request: { method: 'GET', path: '/service-stack-by-name/{projectId}/{absentHostname}' },
		expect: { status: 400, code: 'serviceStackNotFound', messageContains: 'Service stack not found' },
		live: 'fast',
		emulator: true,
	},
	{
		id: 'error-envelope-shape',
		section: SECTION_2026_08_05,
		request: { method: 'GET', path: '/service-stack-by-name/{projectId}/{absentHostname}' },
		expect: {
			status: 400,
			bodyShape: { 'error.code': { kind: 'nonEmptyString' }, 'error.message': { kind: 'nonEmptyString' } },
		},
		live: 'fast',
		emulator: true,
	},
	{
		id: 'project-env-isolation-is-write-only',
		section: SECTION_HIERARCHY,
		request: { method: 'GET', path: '/project/{projectId}' },
		expect: { status: 200, bodyShape: { id: { kind: 'nonEmptyString' }, envIsolation: { kind: 'absent' } } },
		live: 'fast',
		emulator: true,
	},
	{
		id: 'project-log-grant-shape',
		section: SECTION_REST_API,
		request: { method: 'GET', path: '/project/{projectId}/log' },
		expect: {
			status: 200,
			bodyShape: {
				url: { kind: 'string' },
				urlPlain: { kind: 'string' },
				urlInfo: { kind: 'string' },
				urlUi: { kind: 'string' },
				// A short-lived bearer for the log service: asserted present, never rendered into a failure.
				accessToken: { kind: 'presentUnrendered' },
				expiration: { kind: 'string' },
			},
		},
		live: 'fast',
		emulator: true,
	},
	{
		id: 'app-version-missing-id-is-400',
		section: SECTION_USER_DATA_PROCESS,
		request: { method: 'GET', path: '/app-version/{absentAppVersionId}' },
		// Status only: the absence code a client branches on is the deleted-reservation row's job.
		expect: { status: 400 },
		live: 'fast',
		emulator: true,
	},
	{
		id: 'import-zerops-setup-needs-build-from-git',
		section: SECTION_2026_08_03,
		request: {
			method: 'POST',
			path: '/project/{projectId}/service-stack/import',
			body: { yaml: IMPORT_ZEROPS_SETUP_WITHOUT_SOURCE },
		},
		expect: { status: 400, code: 'projectImportInvalidParameter' },
		live: 'fast',
		emulator: true,
	},
	{
		id: 'user-info-is-readable',
		section: SECTION_TOKEN_CAPABILITIES,
		request: { method: 'GET', path: '/user/info' },
		expect: { status: 200, bodyShape: { id: { kind: 'nonEmptyString' } } },
		live: 'fast',
		emulator: false,
		emulatorNote: 'only `platform install` reads `/user/info`, and it never runs against the double',
	},

	// ── one import, and the services every later row uses ────────────────────────
	{
		id: 'import-creates-a-service-and-returns-its-processes',
		section: SECTION_SERVICES_IMPORT,
		request: { method: 'POST', path: '/project/{projectId}/service-stack/import', body: { yaml: importDocument({ override: true }) } },
		expect: {
			status: 200,
			bodyShape: {
				'serviceStacks[name={hostname}].id': { kind: 'nonEmptyString' },
				'serviceStacks[name={hostname}].processes': { kind: 'nonEmptyArray' },
				'serviceStacks[name={deleteHostname}].id': { kind: 'nonEmptyString' },
			},
		},
		awaitProcess: 'serviceStacks[*].processes[*].id',
		capture: {
			serviceId: 'serviceStacks[name={hostname}].id',
			deleteServiceId: 'serviceStacks[name={deleteHostname}].id',
		},
		live: 'service',
		emulator: true,
	},
	{
		id: 'import-process-count-per-service',
		section: SECTION_CORRECTIONS,
		// Its OWN service: the count is a property of a CREATE response, and the row above already consumed
		// the only other create this run makes.
		request: { method: 'POST', path: '/project/{projectId}/service-stack/import', body: { yaml: COUNT_IMPORT_DOCUMENT } },
		// TWO for a runtime service imported `startWithoutCode: true`, and the two are the create and the
		// EMPTY DEPLOY that flag asks for — not two halves of one creation. A runtime service imported without
		// the flag gets ONE (the row below), and a MANAGED service gets one, which needs a database service
		// this suite will not provision and so stays prose in the reference doc.
		expect: {
			status: 200,
			bodyCounts: {
				'serviceStacks[name={countHostname}].processes[*]': 2,
				'serviceStacks[name={countHostname}].processes[actionName=stack.create]': 1,
				'serviceStacks[name={countHostname}].processes[actionName=stack.deploy]': 1,
			},
		},
		awaitProcess: 'serviceStacks[*].processes[*].id',
		capture: { countServiceId: 'serviceStacks[name={countHostname}].id' },
		live: 'service',
		emulator: false,
		emulatorNote:
			'the double creates one `stack.create` and models no empty deploy on create; splitting managed from runtime would also need a service catalog nobody has written down, and guessing one is what this table exists to stop',
	},
	{
		id: 'reimport-of-start-without-code-redeploys',
		section: SECTION_OVERRIDE,
		// The setup CREATES the service where it does not exist and RE-APPLIES it where it does, so both sides
		// reach the same state and the request below is a re-apply either way.
		setup: [{
			method: 'POST',
			path: '/project/{projectId}/service-stack/import',
			body: { yaml: COUNT_IMPORT_DOCUMENT },
			awaitProcess: 'serviceStacks[*].processes[*].id',
			capture: { countServiceId: 'serviceStacks[name={countHostname}].id' },
		}],
		// `override` is a no-op only for a document that does NOT carry `startWithoutCode`. This one does, so
		// every re-apply activates an empty version again — the destructive case, seen from the other side.
		request: { method: 'POST', path: '/project/{projectId}/service-stack/import', body: { yaml: COUNT_IMPORT_DOCUMENT } },
		expect: {
			status: 200,
			bodyCounts: {
				'serviceStacks[name={countHostname}].processes[*]': 1,
				'serviceStacks[name={countHostname}].processes[actionName=stack.deploy]': 1,
			},
		},
		awaitProcess: 'serviceStacks[*].processes[*].id',
		live: 'service',
		emulator: true,
	},
	{
		id: 'import-without-start-without-code-is-one-process',
		section: SECTION_CORRECTIONS,
		request: { method: 'POST', path: '/project/{projectId}/service-stack/import', body: { yaml: noopImportDocument({}) } },
		expect: {
			status: 200,
			bodyCounts: {
				'serviceStacks[name={noopHostname}].processes[*]': 1,
				'serviceStacks[name={noopHostname}].processes[actionName=stack.create]': 1,
			},
		},
		awaitProcess: 'serviceStacks[*].processes[*].id',
		capture: { noopServiceId: 'serviceStacks[name={noopHostname}].id' },
		live: 'service',
		emulator: true,
	},
	{
		id: 'service-without-code-reads-ready-to-deploy',
		section: SECTION_CORRECTIONS,
		request: { method: 'GET', path: '/service-stack/{noopServiceId}' },
		expect: { status: 200, bodyShape: { status: { kind: 'equals', value: 'READY_TO_DEPLOY' } } },
		live: 'service',
		emulator: false,
		emulatorNote:
			'the double creates every service `ACTIVE` and models no pre-deploy lifecycle state — the same divergence as `import-returns-before-services-exist`',
	},
	{
		id: 'service-by-name-present-is-200',
		section: SECTION_BY_NAME,
		request: { method: 'GET', path: '/service-stack-by-name/{projectId}/{hostname}' },
		expect: { status: 200, bodyShape: { id: { kind: 'equals', value: '{serviceId}' }, name: { kind: 'equals', value: '{hostname}' } } },
		live: 'service',
		emulator: true,
	},
	{
		id: 'import-unchanged-is-a-noop',
		section: SECTION_OVERRIDE,
		// The NO-startWithoutCode service, and that is the whole precondition: see `noopImportDocument`.
		request: { method: 'POST', path: '/project/{projectId}/service-stack/import', body: { yaml: noopImportDocument({}) } },
		expect: { status: 200, bodyShape: { 'serviceStacks[name={noopHostname}].processes': { kind: 'emptyArray' } } },
		live: 'service',
		emulator: true,
	},
	{
		id: 'import-ignores-changed-fields',
		section: SECTION_OVERRIDE,
		request: {
			method: 'POST',
			path: '/project/{projectId}/service-stack/import',
			body: { yaml: noopImportDocument({ maxContainers: 3 }) },
		},
		// Zero processes IS the fact: a changed sizing field starts nothing, so the re-apply reconciles nothing.
		// The read-back stays at the platform default too (measured 2026-08-21:
		// `horizontalAutoscaling.maxContainerCount` unmoved at 10), which the reference doc records — a row
		// cannot assert a default without asserting the default itself.
		expect: { status: 200, bodyShape: { 'serviceStacks[name={noopHostname}].processes': { kind: 'emptyArray' } } },
		live: 'service',
		emulator: true,
	},
	{
		id: 'custom-autoscaling-raises-min-ram',
		section: SECTION_START_MEMORY,
		request: { method: 'PUT', path: '/service-stack/{noopServiceId}/autoscaling', body: RAISED_MIN_RAM_AUTOSCALING },
		expect: { status: 200 },
		awaitProcess: 'process.id',
		then: [
			{
				method: 'GET',
				path: '/service-stack/{noopServiceId}',
				expect: {
					status: 200,
					bodyShape: {
						'customAutoscaling.verticalAutoscaling.minResource.memoryGBytes': { kind: 'number', value: RAISED_MIN_RAM_GB },
						'currentAutoscaling.verticalAutoscaling.minResource.memoryGBytes': { kind: 'number', value: RAISED_MIN_RAM_GB },
						'currentAutoscaling.verticalAutoscaling.maxResource.memoryGBytes': { kind: 'number', value: 48 },
					},
				},
			},
			// The OpenAPI's request keys answer 200 and reset the custom autoscaling: the platform reads neither.
			{ method: 'PUT', path: '/service-stack/{noopServiceId}/autoscaling', body: NULLABLE_KEYS_AUTOSCALING, expect: { status: 200 } },
			{
				method: 'GET',
				path: '/service-stack/{noopServiceId}',
				expect: {
					status: 200,
					bodyShape: {
						'customAutoscaling.verticalAutoscaling.minResource.memoryGBytes': { kind: 'absent' },
						'currentAutoscaling.verticalAutoscaling.minResource.memoryGBytes': { kind: 'number', value: 0.125 },
					},
				},
			},
		],
		live: 'service',
		emulator: true,
	},
	{
		id: 'import-without-override-is-400',
		section: SECTION_OVERRIDE,
		request: { method: 'POST', path: '/project/{projectId}/service-stack/import', body: { yaml: importDocument({ override: false }) } },
		expect: { status: 400, code: 'serviceStackNameUnavailable' },
		live: 'service',
		emulator: true,
	},
	{
		id: 'import-drops-enable-subdomain-access',
		section: SECTION_SUBDOMAIN,
		request: { method: 'POST', path: '/project/{projectId}/service-stack/import', body: { yaml: IMPORT_WITH_SUBDOMAIN_FLAG } },
		expect: { status: 200 },
		// It carries `startWithoutCode`, so the re-apply starts an empty deploy; read the flag back after it.
		awaitProcess: 'serviceStacks[*].processes[*].id',
		then: [{
			method: 'GET',
			path: '/service-stack/{serviceId}',
			expect: { status: 200, bodyShape: { subdomainAccess: { kind: 'boolean', value: false } } },
		}],
		live: 'service',
		emulator: true,
	},
	{
		id: 'enable-subdomain-before-deploy-400',
		section: SECTION_SUBDOMAIN,
		request: { method: 'PUT', path: '/service-stack/{serviceId}/enable-subdomain-access' },
		expect: { status: 400, code: 'serviceStackIsNotHttp', messageContains: 'not http' },
		live: 'service',
		emulator: true,
	},
	{
		id: 'trigger-pipeline-needs-a-source',
		section: SECTION_BUILD_SOURCE,
		// STATUS ONLY. The platform's refusal is shaped by which fields the body carries (`Service stack not
		// found` for an empty body, `Invalid parameter provided` with only `zeropsSetup`), and neither code was
		// ever read off the wire — so the row asserts what was measured and no more.
		request: { method: 'PUT', path: '/service-stack/{serviceId}/trigger-pipeline', body: {} },
		expect: { status: 400 },
		live: 'service',
		emulator: true,
	},
	{
		id: 'env-list-is-the-read-path',
		section: SECTION_2026_08_05,
		request: { method: 'GET', path: '/service-stack/{serviceId}/env' },
		expect: { status: 200, bodyShape: { items: { kind: 'array' } } },
		live: 'service',
		emulator: true,
	},
	{
		id: 'user-data-write-is-a-process',
		section: SECTION_USER_DATA_PROCESS,
		request: {
			method: 'POST',
			path: '/service-stack/{serviceId}/user-data',
			body: { key: KEY_PROCESS, content: 'fact-one', sensitive: true },
		},
		// 200, not 201, and the PROCESS rather than the record it created.
		expect: {
			status: 200,
			bodyShape: {
				id: { kind: 'nonEmptyString' },
				actionName: { kind: 'equals', value: 'stack.updateUserData' },
				status: { kind: 'oneOf', values: ['PENDING', 'RUNNING', 'FINISHED'] },
			},
		},
		awaitProcess: 'id',
		live: 'service',
		emulator: true,
	},
	{
		id: 'user-data-list-is-a-200-list',
		section: SECTION_CORRECTIONS,
		// SUPERSEDES the 2026-08-03 and 2026-08-05 measurements, which recorded an unconditional
		// `400 serviceStackNotFound` here. Measured 2026-08-21: 200 with `{ list, total }` on a service
		// with code and without. The client still reads `/env` — that is where the record ids it writes with
		// come from, and this endpoint's paging terms were never verified.
		request: { method: 'GET', path: '/service-stack/{serviceId}/user-data' },
		expect: {
			status: 200,
			bodyShape: {
				list: { kind: 'array' },
				// The key the row above wrote, so the item shape is read off a record this run owns.
				[`list[key=${KEY_PROCESS}].id`]: { kind: 'nonEmptyString' },
				[`list[key=${KEY_PROCESS}].serviceStackId`]: { kind: 'equals', value: '{serviceId}' },
				[`list[key=${KEY_PROCESS}].content`]: { kind: 'nonEmptyString' },
				[`list[key=${KEY_PROCESS}].type`]: { kind: 'nonEmptyString' },
			},
		},
		live: 'service',
		emulator: true,
	},
	{
		id: 'user-data-post-duplicate-key',
		section: SECTION_2026_08_05,
		setup: [{
			method: 'POST',
			path: '/service-stack/{serviceId}/user-data',
			body: { key: KEY_DUPLICATE, content: 'fact-one', sensitive: true },
			awaitProcess: 'id',
		}],
		request: {
			method: 'POST',
			path: '/service-stack/{serviceId}/user-data',
			body: { key: KEY_DUPLICATE, content: 'fact-two', sensitive: true },
		},
		expect: { status: 400, code: 'userDataDuplicateKey' },
		live: 'service',
		emulator: true,
	},
	{
		id: 'user-data-write-without-sensitive-is-readable',
		section: SECTION_USER_DATA_SENSITIVE_DEFAULT,
		// Until 2026-08-21 this was `400 invalidUserInput`, `{"sensitive":["field is required"]}`. Now the platform
		// accepts it and stores the value NOT sensitive, so a client that drops the flag publishes a secret.
		request: { method: 'POST', path: '/service-stack/{serviceId}/user-data', body: { key: KEY_SENSITIVE, content: 'fact-one' } },
		expect: { status: 200, bodyShape: { actionName: { kind: 'equals', value: 'stack.updateUserData' } } },
		awaitProcess: 'id',
		then: [{
			method: 'GET',
			path: '/service-stack/{serviceId}/env',
			expect: { status: 200, bodyShape: { [`items[key=${KEY_SENSITIVE}].sensitive`]: { kind: 'boolean', value: false } } },
		}],
		live: 'service',
		emulator: true,
	},
	{
		id: 'zerops-prefix-forbidden',
		section: SECTION_2026_08_03,
		request: {
			method: 'POST',
			path: '/service-stack/{serviceId}/user-data',
			body: { key: 'ZEROPS_FABRIKA_FACT', content: 'fact-one', sensitive: true },
		},
		expect: { status: 400, code: 'userDataZeropsPrefixForbidden' },
		live: 'service',
		emulator: true,
	},
	{
		id: 'put-user-data-needs-key-and-content',
		section: SECTION_2026_08_05,
		setup: [
			{
				method: 'POST',
				path: '/service-stack/{serviceId}/user-data',
				body: { key: KEY_REPLACE, content: 'fact-one', sensitive: true },
				awaitProcess: 'id',
			},
			{
				method: 'GET',
				path: '/service-stack/{serviceId}/env',
				capture: { replaceEnvId: `items[key=${KEY_REPLACE}].id` },
			},
		],
		request: { method: 'PUT', path: '/user-data/{replaceEnvId}', body: { content: 'fact-two', sensitive: true } },
		expect: { status: 400, code: 'invalidUserInput' },
		live: 'service',
		emulator: true,
	},
	{
		id: 'put-user-data-replaces-in-place',
		section: SECTION_2026_08_05,
		request: {
			method: 'PUT',
			path: '/user-data/{replaceEnvId}',
			body: { key: KEY_REPLACE, content: 'fact-two', sensitive: true },
		},
		expect: { status: 200, bodyShape: { actionName: { kind: 'equals', value: 'stack.updateUserData' } } },
		awaitProcess: 'id',
		then: [{
			method: 'GET',
			path: '/service-stack/{serviceId}/env',
			expect: {
				status: 200,
				bodyShape: {
					[`items[key=${KEY_REPLACE}].id`]: { kind: 'equals', value: '{replaceEnvId}' },
					[`items[key=${KEY_REPLACE}].content`]: { kind: 'equals', value: 'fact-two' },
				},
			},
		}],
		live: 'service',
		emulator: true,
	},
	{
		id: 'delete-user-data-is-a-process',
		section: SECTION_USER_DATA_PROCESS,
		setup: [
			{
				method: 'POST',
				path: '/service-stack/{serviceId}/user-data',
				body: { key: KEY_DELETE, content: 'fact-one', sensitive: true },
				awaitProcess: 'id',
			},
			{ method: 'GET', path: '/service-stack/{serviceId}/env', capture: { deleteEnvId: `items[key=${KEY_DELETE}].id` } },
		],
		request: { method: 'DELETE', path: '/user-data/{deleteEnvId}' },
		expect: { status: 200, bodyShape: { actionName: { kind: 'equals', value: 'stack.updateUserData' } } },
		awaitProcess: 'id',
		live: 'service',
		emulator: true,
	},
	{
		id: 'user-data-value-of-32000-bytes-is-created',
		section: SECTION_VALUE_SIZE,
		request: {
			method: 'POST',
			path: '/service-stack/{serviceId}/user-data',
			body: { key: KEY_LARGE_CREATED, content: 'x'.repeat(32_000), sensitive: true },
		},
		expect: { status: 200, bodyShape: { actionName: { kind: 'equals', value: 'stack.updateUserData' } } },
		awaitProcess: 'id',
		live: 'service',
		emulator: true,
	},
	{
		id: 'user-data-value-of-32768-bytes-is-a-bare-500',
		section: SECTION_VALUE_SIZE,
		request: {
			method: 'POST',
			path: '/service-stack/{serviceId}/user-data',
			body: { key: KEY_LARGE_REFUSED, content: 'x'.repeat(32_768), sensitive: true },
		},
		expect: { status: 500 },
		live: 'service',
		emulator: true,
	},
	{
		id: 'user-data-update-to-32768-bytes-is-a-bare-500',
		section: SECTION_VALUE_SIZE,
		setup: [{ method: 'GET', path: '/service-stack/{serviceId}/env', capture: { largeEnvId: `items[key=${KEY_LARGE_CREATED}].id` } }],
		request: { method: 'PUT', path: '/user-data/{largeEnvId}', body: { key: KEY_LARGE_CREATED, content: 'x'.repeat(32_768), sensitive: true } },
		expect: { status: 500 },
		live: 'service',
		emulator: true,
	},
	{
		// The ADR-0044 barrier: a deleted reservation is absent to a read and refuses a build.
		id: 'deleted-reservation-reports-app-version-not-found',
		section: 'Deleted-version upload race witness, 2026-10-03 — docs/reference/zerops-platform.md',
		setup: [{
			method: 'POST',
			path: '/service-stack/{serviceId}/app-version',
			body: { name: 'fact-deleted-reservation' },
			capture: { deletedAppVersionId: 'id' },
		}],
		request: { method: 'DELETE', path: '/app-version/{deletedAppVersionId}' },
		expect: { status: 200, bodyShape: { success: { kind: 'boolean', value: true } } },
		then: [
			{
				method: 'GET',
				path: '/app-version/{deletedAppVersionId}',
				expect: { status: 400, bodyShape: { 'error.meta[*].code': { kind: 'equals', value: 'appVersionNotFound' } } },
			},
			{
				method: 'PUT',
				path: '/app-version/{deletedAppVersionId}/build-and-deploy',
				body: { zeropsYaml: 'zerops:\n  - setup: api\n', zeropsYamlSetup: 'api' },
				expect: { status: 400, bodyShape: { 'error.meta[*].code': { kind: 'equals', value: 'appVersionNotFound' } } },
			},
		],
		live: 'service',
		emulator: true,
	},
	{
		id: 'subdomain-name-absent-before-any-deploy',
		section: SECTION_CORRECTIONS,
		// The service imported WITHOUT `startWithoutCode`, so nothing has ever deployed on it. Measured
		// 2026-08-21: the key is not there at all — a reader must treat its absence as "no name yet", never as
		// an empty name.
		request: { method: 'GET', path: '/service-stack/{noopServiceId}/env' },
		expect: { status: 200, bodyShape: { items: { kind: 'array' }, 'items[key=zeropsSubdomain].key': { kind: 'absent' } } },
		live: 'service',
		// The double writes no platform variables of its own, so it agrees here by construction.
		emulator: true,
	},
	{
		id: 'subdomain-name-after-empty-deploy',
		section: SECTION_CORRECTIONS,
		// The `startWithoutCode` service, whose EMPTY version has deployed — that deploy is the precondition,
		// not the import. Measured 2026-08-21: present, one line, no port segment, and `type: SYSTEM`
		// (the 2026-08-08 note called it `READ_ONLY`).
		request: { method: 'GET', path: '/service-stack/{countServiceId}/env' },
		expect: {
			status: 200,
			bodyShape: {
				'items[key=zeropsSubdomain].content': { kind: 'nonEmptyString' },
				'items[key=zeropsSubdomain].type': { kind: 'equals', value: 'SYSTEM' },
			},
		},
		live: 'service',
		emulator: false,
		emulatorNote:
			"the double's `/env` returns only records it was told to write; generating the platform's own variables would change what the local stack publishes",
	},

	// ── the build-length probe ───────────────────────────────────────────────────
	{
		id: 'unpacker-flat-archive-fails-the-build',
		section: SECTION_UNPACKER,
		request: { method: 'PUT', path: '/app-version/{appVersionId}/build-and-deploy' },
		expect: { status: 200 },
		script: 'unpacker-flat-archive',
		live: 'build',
		emulator: false,
		emulatorNote: 'the double has none of the three upload routes and runs no build',
	},
	{
		id: 'unpacker-directory-entries-build-active',
		section: SECTION_UNPACKER,
		request: { method: 'PUT', path: '/app-version/{appVersionId}/build-and-deploy' },
		expect: { status: 200 },
		script: 'unpacker-directory-entries',
		live: 'build',
		emulator: false,
		emulatorNote: 'the double has none of the three upload routes and runs no build',
	},

	// ── activation gates the generated run section does not rely on ─────
	{
		id: 'exec-readiness-gates-a-deploy',
		section: SECTION_ACTIVATION_GATES,
		request: { method: 'PUT', path: '/app-version/{appVersionId}/build-and-deploy' },
		expect: { status: 200 },
		script: 'failing-exec-readiness',
		live: 'build',
		emulator: false,
		emulatorNote: 'the double runs no build and no readiness check',
	},
	{
		id: 'failed-init-command-stops-activation',
		section: SECTION_ACTIVATION_GATES,
		request: { method: 'PUT', path: '/app-version/{appVersionId}/build-and-deploy' },
		expect: { status: 200 },
		script: 'failing-init-command',
		live: 'build',
		emulator: false,
		emulatorNote: 'the double runs no build and no init command',
	},
	{
		id: 'slow-init-command-precedes-the-readiness-window',
		section: SECTION_READINESS_AFTER_INIT,
		request: { method: 'PUT', path: '/app-version/{appVersionId}/build-and-deploy' },
		expect: { status: 200 },
		script: 'slow-init-command',
		live: 'build',
		emulator: false,
		emulatorNote: 'the double runs no build, no init command and no readiness check',
	},

	// ── what a connector's call over the public balancer relies on ─────
	{
		id: 'balancer-forwards-authorization',
		section: SECTION_AUTHORIZATION_FORWARDED,
		request: { method: 'PUT', path: '/service-stack/{serviceId}/enable-subdomain-access' },
		expect: { status: 200 },
		script: 'authorization-forwarded',
		live: 'build',
		emulator: false,
		emulatorNote: 'the double runs no build and serves no public subdomain',
	},

	// ── deleting, and what an absent id answers ──────────────────────────────────
	{
		id: 'delete-service-is-a-process',
		section: SECTION_DELETE,
		request: { method: 'DELETE', path: '/service-stack/{deleteServiceId}' },
		expect: {
			status: 200,
			bodyShape: {
				id: { kind: 'nonEmptyString' },
				status: { kind: 'equals', value: 'PENDING' },
				actionName: { kind: 'equals', value: 'stack.delete' },
				serviceStackId: { kind: 'equals', value: '{deleteServiceId}' },
				projectId: { kind: 'equals', value: '{projectId}' },
			},
		},
		awaitProcess: 'id',
		live: 'service',
		emulator: true,
	},
	{
		id: 'deleted-service-reads-400',
		section: SECTION_DELETE,
		request: { method: 'GET', path: '/service-stack/{deleteServiceId}' },
		expect: { status: 400, code: 'serviceStackNotFound' },
		then: [
			{
				method: 'GET',
				path: '/service-stack-by-name/{projectId}/{deleteHostname}',
				expect: { status: 400, code: 'serviceStackNotFound' },
			},
			{ method: 'DELETE', path: '/service-stack/{deleteServiceId}', expect: { status: 400, code: 'serviceStackNotFound' } },
		],
		live: 'service',
		emulator: true,
	},
	{
		id: 'user-data-list-absent-service-is-400',
		section: SECTION_DELETE,
		request: { method: 'GET', path: '/service-stack/{deleteServiceId}/user-data' },
		expect: { status: 400, code: 'serviceStackNotFound' },
		live: 'service',
		emulator: true,
	},
	{
		id: 'user-data-post-absent-service-is-400',
		section: SECTION_DELETE,
		request: {
			method: 'POST',
			path: '/service-stack/{deleteServiceId}/user-data',
			body: { key: KEY_PROCESS, content: 'fact-one', sensitive: true },
		},
		expect: { status: 400, code: 'serviceStackNotFound' },
		live: 'service',
		emulator: true,
	},

	// ── recorded, deliberately not probed ────────────────────────────────────────
	{
		id: 'descriptor-env-references-follow-version-activation',
		section: 'Verified live (2026-09-23) — version-selected environment references — docs/reference/zerops-platform.md',
		request: { method: 'PUT', path: '/app-version/{appVersionId}/deploy', body: {} },
		expect: { status: 200 },
		live: 'not-probed',
		liveNote:
			'manually verified with immutable synthetic service values; init and HTTP runtime preserve version pairing after failed build/restart and rollback',
		emulator: false,
		emulatorNote: 'the double has no init or runtime environment resolution',
	},
	{
		id: 'descriptor-env-literal-follows-version-activation',
		section: 'Verified live (2026-09-23) — version-selected environment references — docs/reference/zerops-platform.md',
		request: { method: 'PUT', path: '/app-version/{appVersionId}/deploy', body: {} },
		expect: { status: 200 },
		live: 'not-probed',
		liveNote:
			'manual witness pending: a literal `run.envVariables` value (`FABRIKA_RELEASE`, ADR-0044) is expected to follow activation, rollback and cancellation as the 2026-09-23 references did; it needs two builds',
		emulator: false,
		emulatorNote: 'the double replaces ENV records on activation by construction, which is no evidence about the platform',
	},
	{
		id: 'native-committed-archive-preserves-bytes-and-relative-symlinks',
		section: 'Native committed-archive witness, 2026-10-02 — docs/reference/zerops-platform.md',
		request: { method: 'PUT', path: '/app-version/{appVersionId}/build-and-deploy' },
		expect: { status: 200 },
		live: 'not-probed',
		liveNote:
			'manually verified native snapshot/PUT and canonical descriptor; runtime blob digest matched Git, LF and literal $Id$ survived attributes, relative symlink preserved',
		emulator: false,
		emulatorNote: 'the double does not unpack archives or execute uploaded source',
	},
	{
		id: 'fresh-import-creation-process-identifies-service',
		section: 'Fresh creation provenance witness, 2026-10-02 — docs/reference/zerops-platform.md',
		request: { method: 'POST', path: '/project/{projectId}/service-stack/import' },
		expect: { status: 200 },
		live: 'not-probed',
		liveNote:
			'manual create-only import: serviceStacks process association and polled FINISHED stack.create retained exact serviceStackId and process ID',
		emulator: false,
		emulatorNote: 'creation provenance is a manual witness, not covered by this fact runner',
	},
	{
		id: 'managed-sensitive-record-is-user-with-sensitive-flag',
		section: 'Managed bootstrap and sensitive-record witness, 2026-10-02 — docs/reference/zerops-platform.md',
		request: { method: 'GET', path: '/service-stack/{serviceId}/env' },
		expect: { status: 200 },
		live: 'not-probed',
		liveNote:
			'manual create-only sensitive:true write with 63-character managed key: readback type USER, sensitive true, exact record/service IDs and dummy content',
		emulator: false,
		emulatorNote: 'sensitive record representation is a manual witness, not covered by this fact runner',
	},
	{
		id: 'platform-source-stream-preserves-pinned-bytes-and-links',
		section: 'Live source transport/extraction witness, 2026-10-02 — docs/reference/zerops-platform.md',
		request: { method: 'PUT', path: '/app-version/{appVersionId}/build-and-deploy' },
		expect: { status: 200 },
		live: 'not-probed',
		liveNote:
			'manual public-commit source stream/gzip/PUT witness: completed archive verdict before build, fresh runtime nonce, package and relative symlink content matched pinned Git blobs',
		emulator: false,
		emulatorNote: 'the double does not execute or unpack uploaded source archives',
	},
	{
		id: 'explicit-false-override-refuses-mixed-registration-collision',
		section: SECTION_OVERRIDE,
		request: { method: 'POST', path: '/project/{projectId}/service-stack/import' },
		expect: { status: 400 },
		live: 'not-probed',
		liveNote:
			'manually verified 2026-09-28; explicit override:false rejected a new/existing pair, left the new name absent and the existing service stopped',
		emulator: false,
		emulatorNote: 'manual collision witness is not automated',
	},
	{
		id: 'descriptor-env-references-survive-cancelled-build-and-restart',
		section: 'Verified live (2026-09-28) — version-selected environment references — docs/reference/zerops-platform.md',
		request: { method: 'PUT', path: '/service-stack/{serviceId}/restart' },
		expect: { status: 200 },
		live: 'not-probed',
		liveNote: 'manually verified; after cancellation settled during BUILDING, restarted code and init retained the previous version references',
		emulator: false,
		emulatorNote: 'the double has no application process or version-selected init environment',
	},
	{
		id: 'legacy-env-to-descriptor-reference-rollback-loses-canonical-values',
		section: 'Verified live (2026-09-23) — version-selected environment references — docs/reference/zerops-platform.md',
		request: { method: 'PUT', path: '/app-version/{appVersionId}/deploy', body: {} },
		expect: { status: 200 },
		live: 'not-probed',
		liveNote: 'manually verified; rollback from descriptor references to the legacy version left canonical release and DSN absent',
		emulator: false,
		emulatorNote: 'the double does not model canonical service-variable ownership transitions',
	},
	{
		id: 'native-pipeline-env-secrets-do-not-provide-rollback-binding',
		section: 'Verified live (2026-09-23) — version-selected environment references — docs/reference/zerops-platform.md',
		request: { method: 'PUT', path: '/app-version/{appVersionId}/deploy', body: {} },
		expect: { status: 200 },
		live: 'not-probed',
		liveNote: 'manually verified; pipeline envSecretsFile persisted service values and rollback after a later upload build used newer values',
		emulator: false,
		emulatorNote: 'the double does not reproduce native pipeline environment snapshots',
	},
	{
		id: 'build-from-git-at-suffix-does-not-pin-requested-revision',
		section: 'Verified live (2026-09-28) — buildFromGit revision suffixes — docs/reference/zerops-platform.md',
		request: { method: 'PUT', path: '/service-stack/{serviceId}/trigger-pipeline' },
		expect: { status: 200 },
		live: 'not-probed',
		liveNote: 'manually verified with deployed file hashes; @tag and @SHA built default-branch content, including @SHA on a fresh service',
		emulator: false,
		emulatorNote: 'the double does not clone a repository or build its source',
	},
	{
		id: 'service-env-write-does-not-restart-running-process',
		section: SECTION_ENV_ACTIVATION,
		request: { method: 'PUT', path: '/user-data/{userDataId}', body: { key: KEY_REPLACE, content: 'next-release' } },
		expect: { status: 200 },
		live: 'not-probed',
		liveNote: 'manually verified; needs a deployed HTTP probe to compare process boot time and environment before and after the write',
		emulator: false,
		emulatorNote: 'the double runs no application process and cannot observe its boot-time environment',
	},
	{
		id: 'service-env-survives-failed-and-cancelled-builds',
		section: SECTION_ENV_ACTIVATION,
		request: { method: 'PUT', path: '/service-stack/{serviceId}/restart' },
		expect: { status: 200 },
		live: 'not-probed',
		liveNote: 'manually verified; needs failed and cancelled builds plus HTTP observations proving old code boots with the new service values',
		emulator: false,
		emulatorNote: 'the double does not model application process environments across build failure, cancellation and restart',
	},
	{
		id: 'successful-deploy-uses-current-service-env',
		section: SECTION_ENV_ACTIVATION,
		request: { method: 'PUT', path: '/app-version/{appVersionId}/build-and-deploy' },
		expect: { status: 200 },
		live: 'not-probed',
		liveNote: 'manually verified; needs a successful build and an HTTP probe that reports both code version and process environment',
		emulator: false,
		emulatorNote: 'the double runs no built application and cannot observe which environment it receives',
	},
	{
		id: 'archived-version-deploy-does-not-restore-service-env',
		section: SECTION_ENV_ACTIVATION,
		request: { method: 'PUT', path: '/app-version/{appVersionId}/deploy', body: {} },
		expect: { status: 200 },
		live: 'not-probed',
		liveNote: 'manually verified; needs two successful versions, changed service values and an HTTP probe after explicit rollback',
		emulator: false,
		emulatorNote: 'the double does not model archived-version activation or runtime environment snapshots',
	},
	{
		id: 'import-returns-before-services-exist',
		section: SECTION_SERVICES_IMPORT,
		request: { method: 'GET', path: '/project/{projectId}/service-stack' },
		expect: { status: 200, bodyShape: { 'list[name={hostname}].status': { kind: 'equals', value: 'NEW' } } },
		live: 'not-probed',
		liveNote: "the reading is a race against the platform's own ~15 s sequencing; a probe would be flaky, not wrong",
		emulator: false,
		emulatorNote: 'the double creates services `ACTIVE` at once, and making it sequential would change every local bring-up',
	},
	{
		id: 'build-and-deploy-refused-during-sync',
		section: SECTION_USER_DATA_PROCESS,
		request: { method: 'PUT', path: '/app-version/{appVersionId}/build-and-deploy' },
		expect: { status: 400, code: 'userDataSyncRunning' },
		live: 'not-probed',
		liveNote: 'needs a built app version AND a race against a user-data process that finishes in ~3 s',
		emulator: false,
		emulatorNote: 'the double has no `build-and-deploy` route',
	},
	{
		id: 'env-omits-zerops-yaml-vars',
		section: SECTION_2026_08_05,
		request: { method: 'GET', path: '/service-stack/{serviceId}/env' },
		expect: { status: 200 },
		live: 'not-probed',
		// SUPERSEDED 2026-10-13: `/env` lists those variables as `USER` records now, and deleting one answers
		// 400 `userDataDeleteForbidden` (docs/reference/zerops-platform.md).
		liveNote: 'needs a deployed service whose `zerops.yaml` declares `run.envVariables`, which is a build',
		emulator: false,
		emulatorNote: 'the double stores no `type: ENV` records, so it cannot omit them',
	},
	{
		id: 'enable-subdomain-readback-lag',
		section: SECTION_SUBDOMAIN,
		request: { method: 'GET', path: '/service-stack/{serviceId}' },
		expect: { status: 200 },
		live: 'not-probed',
		liveNote: 'the fact is "the read-back can still be false" — one run needed a second read 3 s later, so no assertion can hold either way',
		emulator: false,
		emulatorNote: 'the double sets `subdomainAccess` synchronously',
	},
	{
		id: 'enable-subdomain-twice-fails-its-process',
		section: SECTION_SUBDOMAIN,
		request: { method: 'PUT', path: '/service-stack/{serviceId}/enable-subdomain-access' },
		expect: { status: 200 },
		live: 'not-probed',
		liveNote: 'needs a service with a deployed HTTP port and an established subdomain, which is a build',
		emulator: false,
		emulatorNote: "the double's process always reaches FINISHED, where the platform's FAILS",
	},
	{
		id: 'subdomain-name-is-not-a-state',
		section: SECTION_SUBDOMAIN_NAME,
		request: { method: 'GET', path: '/service-stack/{serviceId}/env' },
		expect: { status: 200 },
		live: 'not-probed',
		liveNote: 'needs a deployed service, an enable and a disable — a build plus a public host the suite must not leave behind',
		emulator: false,
		emulatorNote: 'the double generates no `zeropsSubdomain`',
	},
	{
		id: 'subdomain-reference-resolves-in-first-port-deploy',
		section: SECTION_SUBDOMAIN_NAME,
		request: { method: 'PUT', path: '/app-version/{appVersionId}/deploy', body: {} },
		expect: { status: 200 },
		live: 'not-probed',
		liveNote:
			'manually verified 2026-12-16 on a one-port service: its start log carried the port-bearing URL before the subdomain was enabled; needs a build and an enable',
		emulator: false,
		emulatorNote: 'the double generates no `zeropsSubdomain`',
	},
	{
		id: 'import-start-without-code-is-destructive',
		section: SECTION_OVERRIDE,
		request: { method: 'POST', path: '/project/{projectId}/service-stack/import' },
		expect: { status: 200 },
		live: 'not-probed',
		liveNote: 'needs a service carrying code, and the probe destroys it — the fact is why a provisioning document is first-bring-up only',
		emulator: false,
		emulatorNote: 'the double activates no app version from an import',
	},
	{
		id: 'app-version-status-enum',
		section: SECTION_REST_API,
		request: { method: 'GET', path: '/app-version/{appVersionId}' },
		expect: { status: 200 },
		live: 'not-probed',
		liveNote: 'an app version exists only after a build; the two unpacker rows assert two members of the enum and nothing asserts closure',
		emulator: false,
		emulatorNote: 'the double models three of the thirteen statuses',
	},
	{
		id: 'project-delete-is-a-process',
		section: SECTION_DELETE,
		request: { method: 'DELETE', path: '/project/{projectId}' },
		expect: { status: 200, bodyShape: { actionName: { kind: 'equals', value: 'project.delete' } } },
		live: 'not-probed',
		liveNote: 'the suite never deletes a project — it is given one and leaves it standing',
		emulator: false,
		emulatorNote: 'the double has no project delete, because nothing in fabrika deletes a project',
	},
	{
		id: 'project-import-needs-can-create-projects',
		section: SECTION_NAMESPACE,
		request: { method: 'POST', path: '/client/{clientId}/project/import' },
		expect: { status: 403, code: 'insufficientPermissions' },
		live: 'not-probed',
		liveNote: 'needs a SECOND token with a different grant set, and its success half creates a project outside the throwaway one',
		emulator: false,
		emulatorNote: 'the double enforces no scope at all — its one bearer opens everything',
	},
	{
		id: 'integration-token-reads-its-own-capabilities',
		section: SECTION_TOKEN_CAPABILITIES,
		request: { method: 'GET', path: '/client/{clientId}/integration-token/{tokenId}' },
		expect: { status: 200 },
		live: 'not-probed',
		liveNote: 'needs a minted integration token, an account-level credential a test must not create',
		emulator: false,
		emulatorNote: 'the double mints a label and has no read-back route for it',
	},
	{
		id: 'postgres-tls-is-per-service-type',
		section: SECTION_POSTGRES_TLS,
		request: { method: 'GET', path: '/service-stack/{serviceId}' },
		expect: { status: 200 },
		live: 'not-probed',
		liveNote: "not an API fact: it needs a PostgreSQL service and a client inside the project's VXLAN",
		emulator: false,
		emulatorNote: 'the double serves no database',
	},
	{
		id: 'postgres-service-user-cannot-create-roles',
		section: SECTION_POSTGRES_ROLES,
		request: { method: 'GET', path: '/service-stack/{serviceId}' },
		expect: { status: 200 },
		live: 'not-probed',
		liveNote: "not an API fact: it needs a PostgreSQL service and a client inside the project's VXLAN",
		emulator: false,
		emulatorNote: 'the double serves no database',
	},
	{
		id: 'postgres-database-owned-by-superuser',
		section: SECTION_POSTGRES_ROLES,
		request: { method: 'GET', path: '/service-stack/{serviceId}' },
		expect: { status: 200 },
		live: 'not-probed',
		liveNote: "not an API fact: it needs a PostgreSQL service and a client inside the project's VXLAN",
		emulator: false,
		emulatorNote: 'the double serves no database',
	},
	{
		id: 'postgres-new-role-only-on-direct-port',
		section: SECTION_POSTGRES_ROLES,
		request: { method: 'GET', path: '/service-stack/{serviceId}' },
		expect: { status: 200 },
		live: 'not-probed',
		liveNote: "not an API fact: it needs a PostgreSQL service and a client inside the project's VXLAN",
		emulator: false,
		emulatorNote: 'the double serves no database',
	},
	{
		id: 'postgres-superuser-logs-in-on-both-ports',
		section: SECTION_POSTGRES_ROLES,
		request: { method: 'GET', path: '/service-stack/{serviceId}' },
		expect: { status: 200 },
		live: 'not-probed',
		liveNote: "not an API fact: it needs a PostgreSQL service and a client inside the project's VXLAN",
		emulator: false,
		emulatorNote: 'the double serves no database',
	},
	{
		id: 'unverified-postgres-ha-new-role-on-direct-port',
		section: SECTION_UNVERIFIED_HA_NEW_ROLE,
		request: { method: 'GET', path: '/service-stack/{serviceId}' },
		expect: { status: 200 },
		live: 'not-probed',
		liveNote: "not an API fact: it needs a PostgreSQL service and a client inside the project's VXLAN",
		emulator: false,
		emulatorNote: 'the double serves no database',
	},
	{
		id: 'postgres-custom-autoscaling-raises-min-ram',
		section: SECTION_POSTGRES_MIN_RAM,
		// The import of a `postgresql:single@18` and of an SQL client beside it, the client's build, and the raise
		// through the deploy step's own `raiseMinRam` all happen in the script; the request is what the raise sends.
		request: { method: 'PUT', path: '/service-stack/{postgresServiceId}/autoscaling' },
		expect: { status: 200 },
		script: 'postgres-raise-min-ram',
		live: 'build',
		emulator: false,
		emulatorNote: 'the double keeps a minimum RAM of any service and models no PostgreSQL configuration',
	},
	{
		id: 'postgres-max-connections-follow-min-ram',
		section: SECTION_POSTGRES_MIN_RAM,
		// Reads what the SQL client sampled every second since the row above raised the database.
		request: { method: 'GET', path: '/service-stack/{postgresServiceId}' },
		expect: { status: 200 },
		script: 'postgres-max-connections-follow',
		live: 'build',
		emulator: false,
		emulatorNote: 'the double serves no database',
	},
	{
		id: 'postgres-backup-period-round-trips',
		section: SECTION_BACKUP_SCHEDULE,
		// The import of its own `postgresql:single@18`, the read, the change through the deploy step's own
		// `ensureBackupPeriod` and the read-back all happen in the script. No build, but a managed import takes minutes.
		request: { method: 'PUT', path: '/service-stack/{backupServiceId}/backup-config' },
		expect: { status: 200 },
		script: 'postgres-backup-period',
		live: 'build',
		emulator: false,
		emulatorNote: 'the double keeps no backup schedule',
	},
	{
		id: 'postgres-tagged-backup-is-finished-and-listed-at-once',
		section: SECTION_BACKUP_BEFORE_MIGRATION,
		// On the empty database the row before imported: `async: false` answers a finished backup, which the very next list
		// shows under its tag in a JSON array, with snake_case metadata keys. The retention it reads is why a run's tag is
		// not protected: an unprotected manual backup goes only past 50 files or 5 GiB.
		request: { method: 'POST', path: '/service-stack/{backupServiceId}/backup', body: { tags: [BACKUP_TAG] } },
		expect: { status: 200, bodyShape: { success: { kind: 'boolean', value: true }, async: { kind: 'boolean', value: false } } },
		then: [
			{
				method: 'GET',
				path: '/service-stack/{backupServiceId}/backup',
				expect: {
					status: 200,
					bodyShape: {
						'files[*].metadata.file_name': { kind: 'nonEmptyString' },
						'files[*].metadata.stack_name': { kind: 'equals', value: '{backupHostname}' },
						'files[*].metadata.filename': { kind: 'absent' },
						'defaultRetentionPolicy.maxTotalFiles': { kind: 'number', value: 50 },
						'defaultRetentionPolicy.maxTotalGiB': { kind: 'number', value: 5 },
						'defaultRetentionPolicy.protectedTags': { kind: 'emptyArray' },
					},
					bodyCounts: { [`files[*].metadata.tags[=${BACKUP_TAG}]`]: 1 },
				},
			},
		],
		live: 'build',
		emulator: true,
	},
	{
		id: 'postgres-backup-tag-over-24-characters-is-refused',
		section: SECTION_BACKUP_BEFORE_MIGRATION,
		request: { method: 'POST', path: '/service-stack/{backupServiceId}/backup', body: { tags: [`${BACKUP_TAG}k`] } },
		expect: { status: 400, code: 'backupTagNameFormat', messageContains: 'must be between 1 and 24 characters' },
		live: 'build',
		emulator: true,
	},
	{
		id: 'unverified-background-backup-is-listed-before-it-completes',
		section: SECTION_BACKUP_UNVERIFIED,
		// What `backup-database` would rely on if it did not wait: a backup answered `async: true` is not listed until stored.
		request: { method: 'GET', path: '/service-stack/{backupServiceId}/backup' },
		expect: { status: 200 },
		live: 'not-probed',
		liveNote: "needs a database whose backup runs past the platform's 10 s window; the table seeds none",
		emulator: false,
		emulatorNote: 'the double answers every backup finished, `async: false`',
	},
	{
		id: 'container-env-write-resolves-a-cross-service-reference',
		section: SECTION_CONTAINER_ENV_WRITE,
		// `zsc set-env KEY '${postgres_superUserPassword}'` from a runtime container is a USER record holding the literal; the
		// next container start resolves it under `envIsolation: service`, and `zsc fail-me` starts that container (backlog 198).
		request: { method: 'PUT', path: '/service-stack/{serviceId}/restart' },
		expect: { status: 200 },
		live: 'not-probed',
		liveNote: 'manually verified; it needs a deployed runtime that runs `zsc` in its start command and a second service to reference',
		emulator: false,
		emulatorNote: 'the double has no container, no `zsc` and no start-time resolution',
	},
	{
		id: 'build-container-env-write-fails-the-build',
		section: SECTION_CONTAINER_ENV_WRITE,
		// `zsc setSecretEnv` in a build command answers `serviceStackIsSystemNotSupported`, and the version goes BUILD_FAILED.
		request: { method: 'PUT', path: '/app-version/{appVersionId}/build-and-deploy' },
		expect: { status: 200 },
		live: 'not-probed',
		liveNote: 'manually verified; it needs a build whose command runs `zsc`',
		emulator: false,
		emulatorNote: 'the double runs no build commands',
	},
	{
		id: 'runtime-sudo-reads-an-undumpable-environ',
		section: SECTION_CONTAINER_ENV_WRITE,
		// The runtime user `zerops` has passwordless sudo, which reads `/proc/<pid>/environ` of a process after
		// `prctl(PR_SET_DUMPABLE, 0)`; another `zerops` process cannot.
		request: { method: 'PUT', path: '/app-version/{appVersionId}/build-and-deploy' },
		expect: { status: 200 },
		live: 'not-probed',
		liveNote: 'manually verified on `ubuntu/bun@1.3` and `alpine/bun@1.3`; it is a fact of the running container, not of the API',
		emulator: false,
		emulatorNote: 'the double runs no containers',
	},
]

// ── the runner ──────────────────────────────────────────────────────────────────

export type FactFetch = (
	url: string,
	init?: { method?: string; headers?: Record<string, string>; body?: string | ArrayBuffer; signal?: AbortSignal },
) => Promise<Response>

/** Everything a row needs to reach an API — the emulator handler and a real account differ only here. */
export interface FactTransport {
	/** API base without a trailing slash. */
	baseUrl: string
	/** Bearer for every call. NEVER logged and never put in a failure message. */
	token: string
	fetch: FactFetch
	/** How the runner waits between process polls. */
	sleep: (ms: number) => Promise<void>
	signal: AbortSignal
}

/** Named values the rows substitute. Captures write into it, so running the rows in order provisions them. */
export type FactContext = Map<string, string>

/** A probe the generic runner cannot express. It gets the same transport, so it is the same code path. */
export type FactScript = (input: { transport: FactTransport; context: FactContext; fact: PlatformFact }) => Promise<void>

/** How long a row's own process poll may take. Generous: an import's `stack.create` runs ~15 s per service. */
const PROCESS_POLL_INTERVAL_MS = 2_000
const PROCESS_POLL_ATTEMPTS = 90
const PROCESS_TERMINAL = new Set(['FINISHED', 'FAILED', 'CANCELED'])

export class PlatformFactError extends Error {
	constructor(readonly factId: string, readonly section: string, detail: string) {
		super(`zerops platform fact ${factId} (${section}): ${detail}`)
		this.name = 'PlatformFactError'
	}
}

/** Fill `{name}` holes from the context. An unknown name is an error, never an empty string. */
export const substitute = (template: string, context: FactContext): string =>
	template.replace(/\{([A-Za-z0-9_]+)\}/g, (_match, name: string) => {
		const value = context.get(name)
		if (value === undefined) {
			throw new Error(`platform-facts: no value for {${name}}`)
		}
		return value
	})

const substituteBody = (value: unknown, context: FactContext): unknown => {
	if (typeof value === 'string') return substitute(value, context)
	if (Array.isArray(value)) return value.map((entry) => substituteBody(entry, context))
	if (typeof value === 'object' && value !== null) {
		return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, substituteBody(entry, context)]))
	}
	return value
}

const SEGMENT = /^([A-Za-z0-9_]+)(?:\[(\*|[A-Za-z0-9_]*=[^\]]*)\])?$/

const member = (value: unknown, key: string): unknown =>
	typeof value === 'object' && value !== null && key in value ? Reflect.get(value, key) : undefined

/**
 * Resolve a dotted path to every value it matches.
 *
 * Two bracket forms, which is all the rows need: `name[*]` walks every element of an array, and
 * `name[field=value]` selects the elements of an array whose `field` equals `value` (`name[=value]`: that are `value`).
 */
/** Segments split on `.` — but never inside a bracket, where a filter value may hold one. */
const segmentsOf = (path: string): string[] => path.match(/[^.[\]]+(?:\[[^\]]*\])?/g) ?? []

export const resolvePath = (value: unknown, path: string): unknown[] => {
	let current: unknown[] = [value]
	for (const segment of segmentsOf(path)) {
		const parsed = SEGMENT.exec(segment)
		if (parsed === null) {
			throw new Error(`platform-facts: unreadable path segment \`${segment}\``)
		}
		const name = parsed[1] ?? ''
		const filter = parsed[2]
		const next: unknown[] = []
		for (const entry of current) {
			const found = member(entry, name)
			if (filter === undefined) {
				if (found !== undefined) next.push(found)
				continue
			}
			if (!Array.isArray(found)) continue
			if (filter === '*') {
				next.push(...found)
				continue
			}
			const separator = filter.indexOf('=')
			const field = filter.slice(0, separator)
			const wanted = filter.slice(separator + 1)
			next.push(...found.filter((item) => (field === '' ? item : member(item, field)) === wanted))
		}
		current = next
	}
	return current
}

const single = (value: unknown, path: string): unknown => {
	const found = resolvePath(value, path)
	return found.length === 0 ? undefined : found[0]
}

const render = (value: unknown): string => (value === undefined ? 'absent' : JSON.stringify(value).slice(0, 120))

const checkField = (found: unknown, check: FactFieldCheck, context: FactContext): string | null => {
	switch (check.kind) {
		case 'string':
			return typeof found === 'string' ? null : `expected a string, found ${render(found)}`
		case 'nonEmptyString':
			return typeof found === 'string' && found !== '' ? null : `expected a non-empty string, found ${render(found)}`
		case 'presentUnrendered':
			// Deliberately says nothing about the value: this check exists for fields that carry a credential.
			return typeof found === 'string' ? null : 'expected a string; the value is not rendered because it may be a credential'
		case 'equals': {
			const wanted = substitute(check.value, context)
			return found === wanted ? null : `expected ${JSON.stringify(wanted)}, found ${render(found)}`
		}
		case 'oneOf':
			return check.values.some((value) => value === found) ? null : `expected one of ${check.values.join(', ')}, found ${render(found)}`
		case 'boolean':
			return found === check.value ? null : `expected ${String(check.value)}, found ${render(found)}`
		case 'number':
			return found === check.value ? null : `expected ${check.value}, found ${render(found)}`
		case 'array':
			return Array.isArray(found) ? null : `expected an array, found ${render(found)}`
		case 'emptyArray':
			return Array.isArray(found) && found.length === 0 ? null : `expected an empty array, found ${render(found)}`
		case 'nonEmptyArray':
			return Array.isArray(found) && found.length > 0 ? null : `expected a non-empty array, found ${render(found)}`
		case 'absent':
			return found === undefined ? null : `expected the field to be absent, found ${render(found)}`
	}
}

export interface StepOutcome {
	status: number
	body: unknown
}

/** One authenticated call. Exported so a scripted probe reaches the API the same way a row does. */
export const callApi = async (transport: FactTransport, method: FactMethod, path: string, body?: unknown): Promise<StepOutcome> => {
	const headers: Record<string, string> = { authorization: `Bearer ${transport.token}`, accept: 'application/json' }
	if (body !== undefined) headers['content-type'] = 'application/json'
	const response = await transport.fetch(`${transport.baseUrl}${path}`, {
		method,
		headers,
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
		signal: transport.signal,
	})
	let payload: unknown = null
	try {
		payload = await response.json()
	} catch {
		payload = null
	}
	return { status: response.status, body: payload }
}

/** Poll one process to a terminal status. The runner's own loop, so both consumers wait the same way. */
export const awaitProcessTerminal = async (transport: FactTransport, processId: string): Promise<void> => {
	for (let attempt = 0;; attempt += 1) {
		const outcome = await callApi(transport, 'GET', `/process/${processId}`, undefined)
		const status = single(outcome.body, 'status')
		if (typeof status === 'string' && PROCESS_TERMINAL.has(status)) {
			if (status !== 'FINISHED') {
				throw new Error(`platform-facts: process ${processId} finished as ${status}`)
			}
			return
		}
		if (attempt >= PROCESS_POLL_ATTEMPTS) {
			throw new Error(`platform-facts: process ${processId} did not finish in time`)
		}
		await transport.sleep(PROCESS_POLL_INTERVAL_MS)
	}
}

const assertExpectation = (fact: PlatformFact, label: string, outcome: StepOutcome, expect: FactExpectation, context: FactContext): void => {
	if (outcome.status !== expect.status) {
		const code = single(outcome.body, 'error.code')
		throw new PlatformFactError(
			fact.id,
			fact.section,
			`${label} answered ${outcome.status}${typeof code === 'string' ? ` ${code}` : ''}, expected ${expect.status}`,
		)
	}
	if (expect.code !== undefined) {
		const code = single(outcome.body, 'error.code')
		if (code !== expect.code) {
			throw new PlatformFactError(fact.id, fact.section, `${label} answered error code ${render(code)}, expected ${expect.code}`)
		}
	}
	if (expect.messageContains !== undefined) {
		const message = single(outcome.body, 'error.message')
		if (typeof message !== 'string' || !message.includes(expect.messageContains)) {
			throw new PlatformFactError(
				fact.id,
				fact.section,
				`${label} answered a message that does not contain ${JSON.stringify(expect.messageContains)}`,
			)
		}
	}
	for (const [path, count] of Object.entries(expect.bodyCounts ?? {})) {
		const resolved = substitute(path, context)
		const matched = resolvePath(outcome.body, resolved)
		if (matched.length !== count) {
			throw new PlatformFactError(fact.id, fact.section, `${label} \`${resolved}\` matched ${matched.length} value(s), expected ${count}`)
		}
	}
	for (const [path, check] of Object.entries(expect.bodyShape ?? {})) {
		const resolved = substitute(path, context)
		const failure = checkField(single(outcome.body, resolved), check, context)
		if (failure !== null) {
			throw new PlatformFactError(fact.id, fact.section, `${label} field \`${resolved}\`: ${failure}`)
		}
	}
}

const runStep = async (
	transport: FactTransport,
	fact: PlatformFact,
	label: string,
	step: FactStep,
	context: FactContext,
): Promise<void> => {
	const path = substitute(step.path, context)
	const outcome = await callApi(transport, step.method, path, step.body === undefined ? undefined : substituteBody(step.body, context))
	if (step.expect !== undefined) {
		assertExpectation(fact, `${label} ${step.method} ${path}`, outcome, step.expect, context)
	}
	captureInto(fact, step.capture, outcome, context)
	await awaitProcesses(transport, step.awaitProcess, outcome, context)
}

const captureInto = (
	fact: PlatformFact,
	capture: Readonly<Record<string, string>> | undefined,
	outcome: StepOutcome,
	context: FactContext,
): void => {
	for (const [name, path] of Object.entries(capture ?? {})) {
		const found = single(outcome.body, substitute(path, context))
		if (typeof found !== 'string' || found === '') {
			throw new PlatformFactError(fact.id, fact.section, `nothing to capture as {${name}} at \`${path}\``)
		}
		context.set(name, found)
	}
}

const awaitProcesses = async (
	transport: FactTransport,
	path: string | undefined,
	outcome: StepOutcome,
	context: FactContext,
): Promise<void> => {
	if (path === undefined) return
	for (const id of resolvePath(outcome.body, substitute(path, context))) {
		if (typeof id === 'string' && id !== '') {
			await awaitProcessTerminal(transport, id)
		}
	}
}

/**
 * Run ONE row against ONE transport. Throws `PlatformFactError` naming the row, the section it came from
 * and what differed; a setup step that fails throws too, labelled as setup so it is never read as the fact.
 */
export const runFact = async (input: {
	transport: FactTransport
	fact: PlatformFact
	context: FactContext
	scripts?: Readonly<Record<string, FactScript>>
}): Promise<void> => {
	const { transport, fact, context } = input
	if (fact.script !== undefined) {
		const script = input.scripts?.[fact.script]
		if (script === undefined) {
			throw new PlatformFactError(fact.id, fact.section, `needs the scripted probe \`${fact.script}\`, which this consumer did not supply`)
		}
		await script({ transport, context, fact })
		return
	}
	for (const [index, step] of (fact.setup ?? []).entries()) {
		await runStep(transport, fact, `setup ${index + 1}:`, step, context)
	}
	const path = substitute(fact.request.path, context)
	const outcome = await callApi(
		transport,
		fact.request.method,
		path,
		fact.request.body === undefined ? undefined : substituteBody(fact.request.body, context),
	)
	assertExpectation(fact, `${fact.request.method} ${path}`, outcome, fact.expect, context)
	captureInto(fact, fact.capture, outcome, context)
	await awaitProcesses(transport, fact.awaitProcess, outcome, context)
	for (const [index, step] of (fact.then ?? []).entries()) {
		await runStep(transport, fact, `then ${index + 1}:`, step, context)
	}
}

/**
 * A path no live run may DELETE: the account gives the suite a project, and deleting one would take
 * everything in it with it. `project-delete-is-a-process` keeps the request shape as documentation, and this
 * is what stops a later edit from flipping it to a probe and running it.
 */
const PROJECT_PATH = /^\/project\/[^/]+$/

/**
 * Refuse a row the live consumer must never execute, before anything reaches the transport. Defensive on
 * purpose: the table is data, and data is easy to change without noticing what it now authorises.
 */
export const assertLiveRowIsSafe = (fact: PlatformFact): void => {
	const steps = [...(fact.setup ?? []), { method: fact.request.method, path: fact.request.path }, ...(fact.then ?? [])]
	const destructive = steps.find((step) => step.method === 'DELETE' && PROJECT_PATH.test(step.path))
	if (destructive !== undefined) {
		throw new PlatformFactError(fact.id, fact.section, `refused: a live run must never DELETE ${destructive.path}`)
	}
}

/** Rows one consumer must run. `'emulator'` takes the modelled ones, `'live'` everything it can probe. */
export const factsFor = (side: 'emulator' | 'live', options: { slow?: boolean } = {}): readonly PlatformFact[] =>
	PLATFORM_FACTS.filter((fact) =>
		side === 'emulator'
			? fact.emulator
			: fact.live !== 'not-probed' && (fact.live !== 'build' || options.slow === true)
	)
