// The execution descriptor of a CONTRACT application (ADR-0043): the platform, not the repository, decides what
// runs. Of the authored setup only `build.base`, `build.os` and the SPA's `build.buildCommands` survive; the rest of
// the build, the deploy gate and the whole `run` section are generated here. An application that owns its database
// (ADR-0098 rule 8) gets the owned branch instead: its own commands inside the generated setup. PURE — no network, no
// filesystem.

import { contractChecks, type ContractRecipe, contractRecipe } from '@fabrika/app/build'
import {
	type ContractArtifact,
	FABRIKA_CONTRACT_DIGEST,
	FABRIKA_SOURCE_MAP_UPLOAD,
	FABRIKA_SOURCE_MAP_UPLOAD_KEY,
	type FrameworkVariableName,
	memberChangesJob,
	releaseFrom,
} from '@fabrika/auth-core'
import type { OperationsAssetRoot, OperationsSourceMapBuildUpload } from '@fabrika/operations-contract/releases'
import type { JsonValue } from '@fabrika/provider-contract'
import packageManifest from '../package.json'
import { renderYaml } from './compile'
import { parseZeropsDescriptor, type PreparedZeropsDescriptor, selectZeropsDescriptorSetup } from './descriptor'
import { assertAuthoredManagedDocument } from './managed-env'
import { FABRIKA_BOOTSTRAP_DATABASE_URL, loginPasswordVariables, ownedBootHostname, stripMigratingEnvironmentLines } from './owned-database'
import { zeropsProvisioningDatabaseUrl } from './service-references'
import type { ZeropsOwnedRuntime } from './types'

/** The port the generated entrypoint listens on (`PORT`), and the one the proxy dials. */
export const ZEROPS_APPLICATION_PORT = 3000

/** The runtime every contract application runs on: the generated entrypoint is a Bun program. */
export const ZEROPS_APPLICATION_RUNTIME = 'alpine/bun@1.3'

/**
 * This package's own version. Control runs the git checkout of its release tag, so this reads the source version,
 * which `release:validate` holds equal to the tag; the public packages are released together, so it is the checker
 * release of the installation. A build checks with the application's own release instead (`checkRelease`).
 */
export const FABRIKA_CHECK_VERSION: string = packageManifest.version

export { PLATFORM_TYPESCRIPT_VERSION } from '@fabrika/app/build'

/** System packages an application may add to its runtime image, installed by the generated `run.prepareCommands`. */
export const ZEROPS_RUNTIME_PACKAGES = ['ffmpeg', 'ghostscript', 'imagemagick', 'poppler-utils', 'vips'] as const

export type ZeropsRuntimePackage = (typeof ZEROPS_RUNTIME_PACKAGES)[number]

export interface ZeropsContractJob {
	readonly name: string
	readonly schedule: string
}

/**
 * The RAM in GB a container of a scanning application starts with: one `clamscan` over a batch peaks at about 1 GB
 * resident while it loads its signatures (measured with ClamAV 1.4), beside the application's own process.
 */
export const ZEROPS_SCAN_MIN_RAM_GB = 2

/**
 * The RAM in GB a container of an application with a database starts with. Zerops' 0.125 GB floor is below what the
 * started container holds: the Notes example's held 115 MiB anonymous at rest on Zerops (2026-11-27), its init
 * commands about 40 MiB before it (measured locally, 2026-11-21). Load beyond the start is vertical autoscaling's.
 */
export const ZEROPS_START_MIN_RAM_GB = 0.25

/** The minimum RAM in GB the deploy service's containers need to start, or null when Zerops' floor suffices. */
export function zeropsStartMinRam(execution: ZeropsLockedExecution): number | null {
	if (execution.contract.scan === true) return ZEROPS_SCAN_MIN_RAM_GB
	return execution.databaseUrl === null && execution.owned === null ? null : ZEROPS_START_MIN_RAM_GB
}

/**
 * The minimum RAM in GB the boot service of an application that owns its database starts with: the deploy service's
 * declared minimum, and at least `ZEROPS_START_MIN_RAM_GB`, because its init command runs the application's code too.
 */
export function ownedBootMinRam(services: readonly { readonly [key: string]: JsonValue }[], deployService: string): number {
	const scaling = services.find((candidate) => candidate['hostname'] === deployService)?.['verticalAutoscaling']
	const declared = isMapping(scaling) ? scaling['minRam'] : undefined
	return typeof declared === 'number' && declared > ZEROPS_START_MIN_RAM_GB ? declared : ZEROPS_START_MIN_RAM_GB
}

/** What a scanning application adds: ClamAV in the image with its first signatures, refreshed at start and daily. */
const SCANNER_PACKAGE = 'clamav'
const FRESHCLAM = 'sudo freshclam --stdout --quiet'
const FRESHCLAM_SCHEDULE = '17 4 * * *'

/** What the generated run section needs from a contract; derived from the artifact by `zeropsContractRun`. */
export interface ZeropsContractRun {
	/** The contract digest the application compares at startup (`FABRIKA_CONTRACT_DIGEST`). */
	readonly digest: string
	/** The path of the contract's health endpoint, which the readiness and health checks request. */
	readonly readinessPath: string
	readonly jobs: readonly ZeropsContractJob[]
	/** Present when the contract declares a file collection: the crontab runs the sweep of removed files. */
	readonly files?: true
	/** Present when a file collection scans its uploads: the build installs ClamAV and the crontab runs the scan. */
	readonly scan?: true
	/** Present when a job declares `memberChanges`: the crontab reads whose access changed every minute (ADR-0111). */
	readonly memberChanges?: true
	/** Present when the contract declares `database: 'owned'`: the application's own commands run (ADR-0098 rule 8). */
	readonly owned?: true
	/** Present when the contract declares `realtime`: each process holds a live line beside its pool (ADR-0105). */
	readonly realtime?: true
}

/** The run of an application that owns its database: its commands, and its two logins' URLs as `${…}` references. */
export interface ZeropsOwnedExecution {
	readonly runtime: ZeropsOwnedRuntime
	/** The application's own PostgreSQL service, which the bootstrap runs on. */
	readonly databaseHostname: string
	/** `FABRIKA_APP_DATABASE_URL`: the migrating login on the application's own PostgreSQL service. */
	readonly migrateDatabaseUrl: string
	/** `FABRIKA_APP_RUNTIME_DATABASE_URL`: the serving login on the same service. */
	readonly serveDatabaseUrl: string
}

/** Everything one locked execution descriptor is rendered from. */
export interface ZeropsLockedExecution {
	readonly appId: string
	readonly contract: ZeropsContractRun
	/**
	 * The release of the reader that read the application (`ProviderApprovedAccess.checker`), the newest patch of the
	 * framework minor it pins: the build runs `fabrika-check` and `fabrika-source-maps` of `@fabrika/check` at it.
	 */
	readonly checkRelease: string
	/**
	 * The `@fabrika/app` release the application pins (`ProviderApprovedAccess.framework`), which the schema checks' gate
	 * reads; null when Control approved the access before it recorded the pin.
	 */
	readonly framework: string | null
	/** A `${host_…}` reference to the application's PostgreSQL service, or null when it has none or owns its database. */
	readonly databaseUrl: string | null
	/**
	 * The most connections each process of the application opens (`FABRIKA_APP_DATABASE_CONNECTIONS`), as the deploy's
	 * `size-database` step sized it from the database's limit; null until then, and without a database.
	 */
	readonly databaseConnections: number | null
	/** The hostname of the application's one object-storage service, or null when it has none. */
	readonly storageHostname: string | null
	readonly runtimePackages: readonly ZeropsRuntimePackage[]
	/** Where the build uploads its source maps, without the bearer; null when Control minted no upload for the run. */
	readonly sourceMaps: OperationsSourceMapBuildUpload | null
	/** The application's own chain when the approved contract owns its database, else null: the generated chain runs. */
	readonly owned: ZeropsOwnedExecution | null
}

/** The application ids the generated scripts may name: the contract's own id rule, so a script needs no quoting. */
export { CONTRACT_APP_ID_PATTERN as LOCKED_APP_ID_PATTERN } from '@fabrika/app/build'

export const CONTRACT_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/

/** A literal path of unreserved characters: it is written into the generated probes unquoted by any shell. */
export const READINESS_PATH_PATTERN = /^(?:\/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)+$/

const byName = <T extends { readonly name: string }>(left: T, right: T): number => left.name < right.name ? -1 : left.name > right.name ? 1 : 0

/**
 * The run facts of a contract, with the digest the application's own release computes for it. A contract without a
 * health endpoint has nothing a readiness check can request.
 */
export function zeropsContractRun(artifact: ContractArtifact, digest: string): ZeropsContractRun {
	const health = artifact.endpoints.filter((row) => row.kind === 'health').sort((left, right) => left.id < right.id ? -1 : 1)[0]
	if (health === undefined) {
		throw new Error(
			"fabrika app build: a contract application on Zerops needs a health endpoint for its readiness check (allowed form: health: c.health('/healthz'))",
		)
	}
	const fileKinds = Object.values(artifact.fileKinds ?? {})
	return {
		digest,
		readinessPath: health.path,
		jobs: Object.entries(artifact.jobs).map(([name, job]) => ({ name, schedule: job.schedule })).sort(byName),
		...(Object.keys(artifact.files).length > 0 || fileKinds.length > 0 ? { files: true } : {}),
		...([...Object.values(artifact.files), ...fileKinds].some((declared) => declared.scan === true) ? { scan: true } : {}),
		...(memberChangesJob(artifact) === null ? {} : { memberChanges: true }),
		...(artifact.database === 'owned' ? { owned: true } : {}),
		...(artifact.realtime === true ? { realtime: true } : {}),
	}
}

/**
 * A scanning application's deploy service must start its containers with `ZEROPS_SCAN_MIN_RAM_GB`: below it the
 * scanner is killed for memory, and every upload stays quarantined. Zerops ignores a changed `verticalAutoscaling` of
 * an existing service on a re-import, so the deploy's `raise-start-memory` step raises an existing service.
 */
export function assertScanMemory(services: readonly { readonly [key: string]: JsonValue }[], deployService: string, run: ZeropsContractRun): void {
	if (run.scan !== true) return
	const service = services.find((candidate) => candidate['hostname'] === deployService)
	const scaling = service?.['verticalAutoscaling']
	const minRam = isMapping(scaling) ? scaling['minRam'] : undefined
	if (typeof minRam !== 'number' || minRam < ZEROPS_SCAN_MIN_RAM_GB) {
		throw new Error(
			`fabrika app build: a contract with scan: true scans uploads with ClamAV, which needs ${ZEROPS_SCAN_MIN_RAM_GB} GB of RAM; set verticalAutoscaling: { minRam: ${ZEROPS_SCAN_MIN_RAM_GB} } on the service \`${deployService}\``,
		)
	}
}

// ── Refusals ─────────────────────────────────────────────────────────────────────────────────────

const LOCKED_BUILD_FORM = 'only `build.base`, `build.os` and the SPA commands in `build.buildCommands`'

const RUN_REASON = 'the platform generates the run section: the entrypoint, `fabrika db migrate`, the readiness check and the crontab'

/** Every key the authored selected setup may not carry, with why. Any key not listed and not authorable is refused too. */
const REFUSED_KEYS: Readonly<Record<string, string>> = {
	extends: 'an inherited setup brings keys the platform generates',
	deploy: 'the platform generates the deploy gate',
	'deploy.temporaryShutdown': 'the platform decides how a version replaces the running one',
	'deploy.readinessCheck': 'the platform generates the readiness check against the contract health endpoint',
	'build.addToRunPrepare': 'a file copied into the runtime image skips the build checks',
	'build.deployFiles': 'the platform deploys the checked build',
	'build.deploy': 'the platform deploys the checked build',
	'build.prepareCommands': 'a build-image command runs before the checks and outside them',
	'build.cache': 'a cached path survives into the next build unchecked',
	'build.envVariables': 'a build variable can redirect the generated checks',
}

const AUTHORED_SETUP_KEYS: ReadonlySet<string> = new Set(['setup', 'build'])
const AUTHORED_BUILD_KEYS: ReadonlySet<string> = new Set(['base', 'os', 'buildCommands'])

const isMapping = (value: JsonValue | undefined): value is { readonly [key: string]: JsonValue } =>
	typeof value === 'object' && value !== null && !Array.isArray(value)

const isStringList = (value: JsonValue): value is string[] => Array.isArray(value) && value.every((entry) => typeof entry === 'string')

const refuse = (setup: string, key: string, reason: string): never => {
	throw new Error(`invalid fabrika manifest: zerops.yaml setup \`${setup}\` sets \`${key}\`; ${reason} (allowed form: ${LOCKED_BUILD_FORM})`)
}

/** The directories a contract serves its pages from: each SPA mount's and each share link's SPA, by URL prefix. */
export function zeropsAssetRoots(artifact: ContractArtifact): OperationsAssetRoot[] {
	const roots: OperationsAssetRoot[] = []
	for (const mount of Object.values(artifact.mounts)) {
		if (mount.kind === 'spa') roots.push({ prefix: mount.prefix, dir: mount.dir })
		if (mount.kind === 'link') roots.push({ prefix: mount.prefix, dir: mount.spa })
	}
	return roots.sort((left, right) => left.prefix < right.prefix ? -1 : left.prefix > right.prefix ? 1 : 0)
}

export interface AuthoredBuild {
	readonly base: string | string[] | null
	readonly os: string | null
	readonly commands: string[]
}

/** Refuse every key of a contract application's setup the platform owns, and return what it keeps. */
export function lockedAuthoredBuild(entry: { readonly [key: string]: JsonValue }, setup: string): AuthoredBuild {
	for (const key of Object.keys(entry)) {
		if (key === 'run') {
			const run = entry[key]
			const first = isMapping(run) ? Object.keys(run)[0] : undefined
			refuse(setup, first === undefined ? 'run' : `run.${first}`, RUN_REASON)
		}
		if (key === 'deploy') {
			const deploy = entry[key]
			const first = isMapping(deploy) ? Object.keys(deploy)[0] : undefined
			const path = first === undefined ? 'deploy' : `deploy.${first}`
			refuse(setup, path, REFUSED_KEYS[path] ?? REFUSED_KEYS['deploy'] ?? '')
		}
		if (!AUTHORED_SETUP_KEYS.has(key)) refuse(setup, key, REFUSED_KEYS[key] ?? 'the platform generates every other setup key')
	}
	const build = entry['build']
	if (build === undefined) return { base: null, os: null, commands: [] }
	if (!isMapping(build)) return refuse(setup, 'build', 'a build is a mapping')
	for (const key of Object.keys(build)) {
		if (!AUTHORED_BUILD_KEYS.has(key)) refuse(setup, `build.${key}`, REFUSED_KEYS[`build.${key}`] ?? 'the platform generates every other build key')
	}
	const base = build['base']
	const os = build['os']
	const commands = build['buildCommands']
	if (base !== undefined && typeof base !== 'string' && !isStringList(base)) refuse(setup, 'build.base', 'a base is a name or a list of names')
	if (os !== undefined && typeof os !== 'string') refuse(setup, 'build.os', 'an os is a name')
	if (commands !== undefined && !isStringList(commands)) refuse(setup, 'build.buildCommands', 'build commands are a list of strings')
	return {
		base: typeof base === 'string' || (base !== undefined && isStringList(base)) ? base : null,
		os: typeof os === 'string' ? os : null,
		commands: commands !== undefined && isStringList(commands) ? commands : [],
	}
}

// ── Generation ───────────────────────────────────────────────────────────────────────────────────

const SOURCE_ROOT = '/build/source'
const RUNTIME_ROOT = '/var/www'

/** One `printf` writing `lines` to `path`. Each line is single-quoted, so it may hold neither `'` nor an expansion. */
const writeFileCommand = (path: string, lines: readonly string[]): string => {
	for (const line of lines) {
		if (line.includes("'") || line.includes('$')) throw new Error('zerops: a generated file line must not contain a quote or an expansion')
	}
	return `printf '%s\\n' ${lines.map((line) => `'${line}'`).join(' ')} > ${path}`
}

/**
 * The upload's build variables: the destination and asset roots as a literal, and the bearer lifted from the service
 * variable the deploy wrote sensitive, so the descriptor never holds it.
 */
const sourceMapBuildVariables = (upload: OperationsSourceMapBuildUpload): Record<string, string> => {
	const value = JSON.stringify(upload)
	// Zerops resolves `${…}` in a build variable, so an SPA directory carrying one would read another variable.
	if (value.includes('${')) throw new Error('zerops: an SPA directory or prefix must not contain `${`')
	return { [FABRIKA_SOURCE_MAP_UPLOAD]: value, [FABRIKA_SOURCE_MAP_UPLOAD_KEY]: `\${RUNTIME_${FABRIKA_SOURCE_MAP_UPLOAD_KEY}}` }
}

// The readiness check is retried no sooner than every 10 s (the platform's floor), and a server is rarely listening at
// the first attempt, one second after `run.start`. So one attempt waits for the health endpoint itself, for less than
// the retry period; it passes only on a 2xx, like the `httpGet` it replaces.
const readinessCommand = (path: string): string => {
	if (!READINESS_PATH_PATTERN.test(path)) throw new Error('zerops: a readiness path must be a literal path of unreserved characters')
	const url = `http://127.0.0.1:${ZEROPS_APPLICATION_PORT}${path}`
	return `bun -e "const end = Date.now() + 9000; while (Date.now() < end) { try { if ((await fetch('${url}', { signal: AbortSignal.timeout(2000) })).ok) process.exit(0) } catch {} await Bun.sleep(200) } process.exit(1)"`
}

/** Where an application with a database runs its schema checks: in the build, or at container start. */
export type ZeropsSchemaChecks = 'build' | 'init'

/**
 * The build bases whose image is known to be Alpine 3.23 or later, where `apk` carries `postgresql18`: verified live
 * (`alpine/bun@1.3` is Alpine 3.23.5, 2026-11-17, `docs/reference/zerops-platform.md`). Alpine 3.22 has no
 * `postgresql18`, and an image's Alpine release cannot be read from its name, so a base is added here only once verified.
 */
const POSTGRES18_BUILD_BASES: ReadonlySet<string> = new Set([ZEROPS_APPLICATION_RUNTIME])

/**
 * The first framework release whose `fabrika db migrate` checks the schema against every migration's declarations on
 * each run, also with nothing to apply. `codegen --verify` at start did that before; from it the init command keeps that
 * live check, so `codegen --verify` may move into the build. An older CLI's `migrate` checks only a file it applies.
 */
export const MIGRATE_CHECKS_DATABASE_CODE_SINCE = '0.9.0-dev.23'

/**
 * Where the schema checks of an application with a database run: in the build only when the application's `migrate`
 * keeps the live database-code check (`MIGRATE_CHECKS_DATABASE_CODE_SINCE`) and every build base is a known one (a bare
 * name such as `bun@1.3` is the `alpine/` image of the default `os`); any other keeps them in the init commands (ADR-0062).
 */
export function zeropsSchemaChecks(authored: Pick<AuthoredBuild, 'base' | 'os'>, framework: string | null): ZeropsSchemaChecks {
	if (framework === null || !releaseFrom(framework, MIGRATE_CHECKS_DATABASE_CODE_SINCE)) return 'init'
	if (authored.os !== null && authored.os !== 'alpine') return 'init'
	const bases = authored.base === null ? [ZEROPS_APPLICATION_RUNTIME] : typeof authored.base === 'string' ? [authored.base] : authored.base
	const known = bases.length > 0 && bases.every((base) => POSTGRES18_BUILD_BASES.has(base.includes('/') ? base : `alpine/${base}`))
	return known ? 'build' : 'init'
}

/** `@fabrika/app/build`'s recipe at this installation's paths. */
const recipeOf = (execution: ZeropsLockedExecution, schemaChecks: ZeropsSchemaChecks): ContractRecipe =>
	contractRecipe({
		appId: execution.appId,
		checkRelease: execution.checkRelease,
		sourceRoot: SOURCE_ROOT,
		runtimeRoot: RUNTIME_ROOT,
		// A container's init commands run the migrations, and the schema check when the build cannot; the readiness window
		// opens only with `run.start`, after them (both verified live), so a long migration does not race it.
		database: execution.databaseUrl === null ? false : { schemaChecks },
		sourceMaps: execution.sourceMaps !== null,
		jobs: execution.contract.jobs,
		files: execution.contract.files === true,
		scan: execution.contract.scan === true,
		memberChanges: execution.contract.memberChanges === true,
	})

/** The generated build commands, in order; the authored SPA commands run before all of them. */
export function generatedBuildCommands(execution: ZeropsLockedExecution, schemaChecks: ZeropsSchemaChecks): readonly string[] {
	return recipeOf(execution, schemaChecks).build.map((step) => 'run' in step ? step.run : writeFileCommand(step.write, step.lines))
}

const sortedUnique = (values: readonly string[]): string[] => [...new Set(values)].sort()

/**
 * Zerops' object storage signs with the framework's default region, takes path-style requests and the service's key
 * pair, so a deploy here writes no region, addressing, credential source or identity.
 */
type StorageVariable = Exclude<
	Extract<FrameworkVariableName, `FABRIKA_APP_STORAGE_${string}`>,
	| 'FABRIKA_APP_STORAGE_REGION'
	| 'FABRIKA_APP_STORAGE_ADDRESSING'
	| 'FABRIKA_APP_STORAGE_CREDENTIALS'
	| 'FABRIKA_APP_STORAGE_CLIENT_ID'
>

/** The file collections' object storage, as references Zerops resolves at runtime: no credential passes through Fabrika. */
const storageVariables = (hostname: string): Record<StorageVariable, string> => ({
	FABRIKA_APP_STORAGE_ENDPOINT: `\${${hostname}_apiUrl}`,
	FABRIKA_APP_STORAGE_BUCKET: `\${${hostname}_bucketName}`,
	FABRIKA_APP_STORAGE_ACCESS_KEY_ID: `\${${hostname}_accessKeyId}`,
	FABRIKA_APP_STORAGE_SECRET_ACCESS_KEY: `\${${hostname}_secretAccessKey}`,
})

/** The crontab lines that run a job of the contract or of the framework, each on one container. */
const jobCrontab = (execution: ZeropsLockedExecution): { readonly timing: string; readonly command: string; readonly allContainers: boolean }[] =>
	// The jobs do not depend on where the schema checks run.
	recipeOf(execution, 'build').jobs.map((job) => ({ timing: job.schedule, command: job.command, allContainers: false }))

/** How many job processes the crontab may run at once, each opening the application's database. */
export const zeropsJobProcesses = (execution: ZeropsLockedExecution): number => jobCrontab(execution).length

/** The commands every container runs before `run.start`, in order; any failure stops the activation. */
export function generatedInitCommands(execution: ZeropsLockedExecution, schemaChecks: ZeropsSchemaChecks): string[] {
	return [
		// A container starts from the prepared image, whose signatures are as old as its build; a failed refresh leaves
		// them to the daily one, and the scanner refuses signatures older than three days, so the scan fails closed.
		...(execution.contract.scan === true ? [`${FRESHCLAM} || echo 'fabrika: freshclam did not refresh the malware signatures'`] : []),
		...recipeOf(execution, schemaChecks).init.map((path) => `sh ${RUNTIME_ROOT}/${path}`),
	]
}

/** The generated selected setup: the authored build kept, everything else the platform's. */
export function renderLockedSetup(
	setup: string,
	authored: AuthoredBuild,
	release: string | null,
	execution: ZeropsLockedExecution,
): { readonly [key: string]: JsonValue } {
	const { contract } = execution
	if (!CONTRACT_DIGEST_PATTERN.test(contract.digest)) throw new Error('zerops: a contract digest must be sha256:<64 hex digits>')
	const probe = { port: ZEROPS_APPLICATION_PORT, path: contract.readinessPath }
	const envVariables: Record<string, string> = {
		PORT: String(ZEROPS_APPLICATION_PORT),
		[FABRIKA_CONTRACT_DIGEST]: contract.digest,
		...(release === null ? {} : { FABRIKA_RELEASE: release }),
		...(execution.databaseUrl === null ? {} : { FABRIKA_APP_DATABASE_URL: execution.databaseUrl }),
		...(execution.databaseConnections === null ? {} : { FABRIKA_APP_DATABASE_CONNECTIONS: String(execution.databaseConnections) }),
		...(execution.storageHostname === null ? {} : storageVariables(execution.storageHostname)),
	}
	const scan = contract.scan === true
	const packages = sortedUnique([...execution.runtimePackages, ...(scan ? [SCANNER_PACKAGE] : [])])
	// Every container keeps its own signatures; one scan pass at a time holds the job's lease.
	const crontab = [...jobCrontab(execution), ...(scan ? [{ timing: FRESHCLAM_SCHEDULE, command: FRESHCLAM, allContainers: true }] : [])]
	const schemaChecks = zeropsSchemaChecks(authored, execution.framework)
	const initCommands = generatedInitCommands(execution, schemaChecks)
	const prepareCommands = packages.length === 0 ? [] : [`sudo apk add --no-cache ${packages.join(' ')}`, ...(scan ? [FRESHCLAM] : [])]
	return {
		setup,
		build: {
			base: authored.base ?? [ZEROPS_APPLICATION_RUNTIME],
			...(authored.os === null ? {} : { os: authored.os }),
			buildCommands: [...authored.commands, ...generatedBuildCommands(execution, schemaChecks)],
			...(execution.sourceMaps === null ? {} : { envVariables: sourceMapBuildVariables(execution.sourceMaps) }),
			deployFiles: ['./'],
			cache: ['node_modules'],
		},
		deploy: {
			readinessCheck: {
				exec: { command: readinessCommand(contract.readinessPath) },
				retryPeriod: '10s',
				failureTimeout: '180s',
			},
		},
		run: {
			base: ZEROPS_APPLICATION_RUNTIME,
			...(prepareCommands.length === 0 ? {} : { prepareCommands }),
			...(initCommands.length === 0 ? {} : { initCommands }),
			start: `sh ${RUNTIME_ROOT}/${recipeOf(execution, schemaChecks).start}`,
			ports: [{ port: ZEROPS_APPLICATION_PORT, httpSupport: true }],
			healthCheck: { httpGet: probe, execPeriod: '10s', disconnectTimeout: '30s', recoveryTimeout: '10s', failureTimeout: '120s' },
			...(crontab.length === 0 ? {} : { crontab }),
			envVariables,
		},
	}
}

/** The authored setup the source descriptor selects, checked for managed names. */
const selectedSetupEntry = (contents: string, setup: string | undefined): { selected: string; entry: { readonly [key: string]: JsonValue } } => {
	const parsed = parseZeropsDescriptor(contents)
	assertAuthoredManagedDocument(parsed.document)
	const selected = selectZeropsDescriptorSetup(parsed, setup)
	const entries = parsed.document['zerops']
	const entry = Array.isArray(entries) ? entries.find((candidate) => isMapping(candidate) && candidate['setup'] === selected) : undefined
	if (!isMapping(entry)) throw new Error('zerops: descriptor requires setup entries')
	return { selected, entry }
}

/**
 * The execution descriptor of a contract application: only the selected setup, generated. The source descriptor's
 * bytes and digest stay the artifact's identity; this document is what the build request carries.
 */
export function renderLockedExecutionDescriptor(
	contents: string,
	setup: string | undefined,
	release: string | null,
	execution: ZeropsLockedExecution,
): PreparedZeropsDescriptor {
	if (release?.includes('${') === true) throw new Error('zerops: a release name must not contain `${`')
	const { selected, entry } = selectedSetupEntry(contents, setup)
	const { owned } = execution
	const rendered = owned === null
		? renderLockedSetup(selected, lockedAuthoredBuild(entry, selected), release, execution)
		: renderOwnedSetup(selected, ownedAuthoredBuild(entry, selected), release, execution, owned)
	return { contents: renderYaml({ zerops: [rendered] }), setup: selected }
}

// ── The owned branch (ADR-0098 rule 8) ───────────────────────────────────────────────────────────

const OWNED_MIGRATE_SCRIPT = 'fabrika/owned-migrate.generated.sh'
const OWNED_START_SCRIPT = 'fabrika/owned-start.generated.sh'

const refuseOwned = (setup: string, key: string, reason: string): never => {
	throw new Error(
		`invalid fabrika manifest: zerops.yaml setup \`${setup}\` sets \`${key}\`; ${reason} (allowed form: only \`build.base\`, one name, and \`build.os\`)`,
	)
}

/**
 * The authored setup of an application that owns its database: of the locked form it keeps `build.base`, one name the run
 * section starts on too, and `build.os`. Its build is `runtime.owned.build`, so no authored command is kept.
 */
export function ownedAuthoredBuild(entry: { readonly [key: string]: JsonValue }, setup: string): AuthoredBuild {
	const authored = lockedAuthoredBuild(entry, setup)
	if (authored.commands.length > 0) {
		refuseOwned(setup, 'build.buildCommands', 'an application that owns its database builds with `runtime.owned.build` of fabrika.config.ts')
	}
	if (Array.isArray(authored.base)) refuseOwned(setup, 'build.base', 'the run section starts on the build base, so it is one name')
	return authored
}

const ownedScript = (lines: readonly string[]): readonly string[] => ['#!/bin/sh', 'set -eu', `cd ${RUNTIME_ROOT}`, ...lines]

/** The package-replacement check of the application's pinned `@fabrika/check` (ADR-0098 rule 9). */
const packageReplacementCheck = (checkRelease: string): string => {
	const [, , check] = contractChecks(SOURCE_ROOT, checkRelease).checks
	return check.command
}

/**
 * The build of an application that owns its database: its own build, then the package-replacement check of the pinned
 * `@fabrika/check` (ADR-0098 rule 9), then the platform's scripts. No authored command runs after the check.
 */
export function ownedBuildCommands(execution: ZeropsLockedExecution, owned: ZeropsOwnedExecution): readonly string[] {
	const { runtime } = owned
	return [
		runtime.build,
		packageReplacementCheck(execution.checkRelease),
		'mkdir -p fabrika',
		writeFileCommand(OWNED_MIGRATE_SCRIPT, ownedScript([`exec ${runtime.migrate}`])),
		// The server holds the serving login only: the migrating login and every login password leave its environment.
		writeFileCommand(OWNED_START_SCRIPT, ownedScript([...stripMigratingEnvironmentLines(runtime), `exec ${runtime.start}`])),
	]
}

/**
 * The generated setup of an application that owns its database: its build, then its migrate in every container's init
 * commands and its start, behind the contract's health endpoint. A release that drains requests
 * `deploy.temporaryShutdown`, which asks Zerops to stop the old containers before the new ones start; that they have
 * stopped before a new container's migrate runs is UNVERIFIED (`docs/reference/zerops-platform.md`). No command or
 * variable generated here holds the PostgreSQL superuser: the bootstrap runs on a throwaway service of its own
 * (`renderOwnedBootstrapDescriptor`), which the deploy's `bootstrap-database` step deletes before a version is reserved.
 */
export function renderOwnedSetup(
	setup: string,
	authored: AuthoredBuild,
	release: string | null,
	execution: ZeropsLockedExecution,
	owned: ZeropsOwnedExecution,
): { readonly [key: string]: JsonValue } {
	const { contract } = execution
	if (!CONTRACT_DIGEST_PATTERN.test(contract.digest)) throw new Error('zerops: a contract digest must be sha256:<64 hex digits>')
	const probe = { port: ZEROPS_APPLICATION_PORT, path: contract.readinessPath }
	const base = typeof authored.base === 'string' ? authored.base : ZEROPS_APPLICATION_RUNTIME
	const envVariables: Record<string, string> = {
		PORT: String(ZEROPS_APPLICATION_PORT),
		[FABRIKA_CONTRACT_DIGEST]: contract.digest,
		...(release === null ? {} : { FABRIKA_RELEASE: release }),
		FABRIKA_APP_DATABASE_URL: owned.migrateDatabaseUrl,
		FABRIKA_APP_RUNTIME_DATABASE_URL: owned.serveDatabaseUrl,
		...(execution.storageHostname === null ? {} : storageVariables(execution.storageHostname)),
	}
	const packages = sortedUnique(execution.runtimePackages)
	return {
		setup,
		build: {
			base: [base],
			...(authored.os === null ? {} : { os: authored.os }),
			buildCommands: [...ownedBuildCommands(execution, owned)],
			deployFiles: ['./'],
		},
		deploy: {
			readinessCheck: {
				exec: { command: readinessCommand(contract.readinessPath) },
				retryPeriod: '10s',
				failureTimeout: '180s',
			},
			...(owned.runtime.drain === true ? { temporaryShutdown: true } : {}),
		},
		run: {
			base,
			...(packages.length === 0 ? {} : { prepareCommands: [`sudo apk add --no-cache ${packages.join(' ')}`] }),
			initCommands: [`sh ${RUNTIME_ROOT}/${OWNED_MIGRATE_SCRIPT}`],
			start: `sh ${RUNTIME_ROOT}/${OWNED_START_SCRIPT}`,
			ports: [{ port: ZEROPS_APPLICATION_PORT, httpSupport: true }],
			healthCheck: { httpGet: probe, execPeriod: '10s', disconnectTimeout: '30s', recoveryTimeout: '10s', failureTimeout: '120s' },
			envVariables,
		},
	}
}

// ── The bootstrap's throwaway service (ADR-0098 rule 8) ──────────────────────────────────────────

const OWNED_BOOTSTRAP_SCRIPT = 'fabrika/owned-bootstrap.generated.sh'

/** A `${<host>_<KEY>}` reference, the only thing besides the URL's punctuation a bootstrap variable may hold. */
const BOOTSTRAP_REFERENCE = /\$\{([a-z0-9]{1,25})_[A-Za-z0-9_]+\}/g
const BOOTSTRAP_URL_PUNCTUATION = 'postgresql://:@:/?sslmode=disable'

/** Refuse a bootstrap variable that holds anything but references to `hosts`, so the descriptor carries no value. */
const assertReferencesOnly = (envVariables: Readonly<Record<string, string>>, hosts: readonly string[]): void => {
	for (const [key, value] of Object.entries(envVariables)) {
		const named = [...value.matchAll(BOOTSTRAP_REFERENCE)].map((match) => match[1])
		const literal = value.replace(BOOTSTRAP_REFERENCE, '')
		if (
			named.length === 0 || named.some((host) => host === undefined || !hosts.includes(host))
			|| (literal !== '' && literal !== BOOTSTRAP_URL_PUNCTUATION)
		) {
			throw new Error(`zerops: the bootstrap variable \`${key}\` holds something other than references to the database and the deploy service`)
		}
	}
}

/**
 * The descriptor of the bootstrap's throwaway service, built from the same commit and authored setup as the deploy: the
 * application's build, the package-replacement check of the application's `@fabrika/check` release (`checkRelease`,
 * ADR-0098 rule 9) before anything runs with the superuser, then a script that runs `runtime.owned.bootstrap` as the one
 * init command, so a failed bootstrap fails the version. Its variables are Zerops references only: the PostgreSQL superuser and the deploy service's login
 * passwords, resolved inside the container. This is the only document that references the superuser.
 */
export function renderOwnedBootstrapDescriptor(
	contents: string,
	setup: string | undefined,
	deployService: string,
	owned: ZeropsOwnedExecution,
	checkRelease: string,
): PreparedZeropsDescriptor {
	const { selected, entry } = selectedSetupEntry(contents, setup)
	const authored = ownedAuthoredBuild(entry, selected)
	const base = typeof authored.base === 'string' ? authored.base : ZEROPS_APPLICATION_RUNTIME
	const { runtime, databaseHostname } = owned
	const envVariables: Record<string, string> = {
		[FABRIKA_BOOTSTRAP_DATABASE_URL]: zeropsProvisioningDatabaseUrl(databaseHostname),
		...Object.fromEntries(loginPasswordVariables(runtime).map((key) => [key, `\${${deployService}_${key}}`])),
	}
	assertReferencesOnly(envVariables, [databaseHostname, deployService])
	const hostname = ownedBootHostname(deployService)
	const rendered = {
		setup: hostname,
		build: {
			base: [base],
			...(authored.os === null ? {} : { os: authored.os }),
			buildCommands: [
				runtime.build,
				packageReplacementCheck(checkRelease),
				'mkdir -p fabrika',
				// Not `exec`ed: the bootstrap may be a shell list, and as the last line its exit status is the script's.
				writeFileCommand(OWNED_BOOTSTRAP_SCRIPT, ownedScript([runtime.bootstrap])),
			],
			deployFiles: ['./'],
		},
		run: {
			base,
			initCommands: [`sh ${RUNTIME_ROOT}/${OWNED_BOOTSTRAP_SCRIPT}`],
			// Keeps the container idle until the step deletes the service; it serves nothing, so it has no port or check.
			start: 'zsc noop --silent',
			envVariables,
		},
	}
	return { contents: renderYaml({ zerops: [rendered] }), setup: hostname }
}
