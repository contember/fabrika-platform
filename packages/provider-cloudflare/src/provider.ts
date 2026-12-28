import {
	CLOUDFLARE_APPLICATION_BINDING,
	CLOUDFLARE_APPLICATION_CLASS,
	CLOUDFLARE_DATABASE_BINDING,
	CLOUDFLARE_FILES_BINDING,
	CLOUDFLARE_LIVE_BINDING,
	CLOUDFLARE_LIVE_CLASS,
	CLOUDFLARE_SERVICE_BINDING,
	CLOUDFLARE_VERSION_BINDING,
	type ContractCheck,
	contractChecks,
	GENERATED_ENTRY_FILE,
	printedSchemaTypes,
	SCHEMA_TYPES_CHECK,
	SCHEMA_TYPES_FILE,
	SCHEMA_TYPES_UNWRITTEN,
	SCHEMA_TYPES_WRITE,
} from '@fabrika/app/build'
import {
	API_KEY_PREFIX,
	type AppEnvironment,
	appEnvironmentId,
	type ApplicationObjects,
	type AppSchema,
	connectVariables,
	type ContractArtifact,
	contractDigest,
	DEFAULT_APPLICATION_OBJECT,
	FABRIKA_APPLICATION_JURISDICTION,
	FABRIKA_APPLICATION_LOCATION_HINT,
	FABRIKA_APPLICATION_OBJECT,
	FABRIKA_APPLICATION_OBJECTS,
	FABRIKA_CONTRACT_DIGEST,
	FABRIKA_FILE_RETENTION_DAYS,
	FABRIKA_IAM_APP_ID,
	FABRIKA_IAM_ISSUER,
	FABRIKA_LIVE_TRIGGERS,
	FABRIKA_PROXY_SECRET,
	isFrameworkVariableName,
	isManagedCredential,
	managedValue,
	OPS_REHEARSAL_OBJECT,
	parseManagedEnvironment,
} from '@fabrika/auth-core'
import { liveStanding } from '@fabrika/db/live-triggers'
import { contractLiveTables } from '@fabrika/db/tables'
import {
	APPLICATION_CODE_UPDATE_DELAY_S,
	type DeployStepResult,
	type ProviderManagedEnvironment,
	runSteps,
	type SchemaReconciler,
} from '@fabrika/provider-contract'
import { appBuildDatabaseArgument } from '@fabrika/provider-contract/app-cli'
import { isPolicyOrigin } from '@fabrika/proxy-core/headers'
import { contractProxyMcp, contractProxyTable, FABRIKA_PROXY_MANIFEST_JSON } from '@fabrika/proxy-core/manifest'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, mkdtemp, open, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path'
import { DurableObject, type GeneratedConfig, R2Bucket, ServiceReference, VersionMetadata, Worker } from 'oblaka-iac'
import { assertHeldGeneration, assertHeldResources, heldWorker } from './application-jurisdiction'
import { assertLiteralAssets } from './assets'
import { type CloudflareAppConfig, type CloudflarePostgresDatabase, configDatabase } from './authoring'
import { assertObjectsKept } from './bound-objects'
import {
	type ApplicationRuntime,
	assertDeclaredBuckets,
	assertGeneratedConfigs,
	assertGeneration,
	assertStateNamespace,
	CTX_EXPORTS_FLAG,
	ctxExportsByDate,
	type DatabaseRuntime,
	type DeploymentBounds,
	frameworkValues,
	type GeneratedResource,
	generateWranglerConfigs,
	type NameReference,
	nameReferences,
	type StateNamespaceOwner,
} from './bounds'
import { runnerWorkerGraph } from './checkout'
import { deferredCodeUpdateArgs } from './code-update'
import { type CloudflareCollaborators, type CommandOutput, type CommandResult, defaultCloudflareCollaborators } from './collaborators'
import { configSchema } from './config-schema'
import {
	assertCloudflareContract,
	capsJobSegments,
	checksSqliteSchema,
	namesSchemaCheckConfig,
	needsMinuteTick,
	pinsGeneratedEntry,
	recordsMigrationBookmark,
	runsInObject,
	servesAlarms,
	servesLive,
	servesOps,
	servesPostgresDatabase,
	servesRawSql,
	servesServices,
	sizesVerifySteps,
} from './contract-support'
import { assertCustomDomainsOwned } from './custom-domains'
import { type DataJurisdictionSetting, isDataJurisdiction } from './data-jurisdiction'
import { assertProvisioningCredentialKept, hyperdriveConfigName, PENDING_HYPERDRIVE_ID, SMART_PLACEMENT } from './database'
import { deployOrder } from './deploy-order'
import { filesBucketName, filesBucketRemote, type FilesLocation, hintOf } from './files-bucket'
import { assertNoForeignReferences, type ForeignReferenceReads, foreignReferenceReads } from './foreign-references'
import type { PrebuiltMigrations } from './isolated-deploy'
import { askedIn, assertObjectJurisdiction, type JurisdictionGuard, type JurisdictionReport } from './jurisdiction-guard'
import { localWorkloadKeyVariables } from './local-workload-keys'
import { parseSecretNames, splitManagedEnvironment, staleManagedSecrets, withSecretsFile } from './managed-secrets'
import { buildPlan, type CloudflareStep, findMigratableDatabases } from './plan'
import { assertHeldMail, assertSettingKept, markedGraph } from './platform-jurisdiction'
import { isNamePrefix, isUnderPrefix, remoteEnvironment, serviceContainerName, STATE_NAMESPACE_SUFFIX } from './platform-names'
import { APPLICATION_MIGRATIONS_DIR, readFrameworkPostgresMigrations } from './postgres-bundle'
import { type DatabaseMigrations, platformDatabaseProvisioner, provisionDatabase, retireDatabaseStandby } from './provision-database'
import {
	CLOSED_ENVIRONMENT_FLAGS,
	CLOUDFLARE_PROXY_WORKER_DIR,
	createCloudflareProxyWorker,
	IamApplicationReference,
	PROXY_MANIFEST_DEFINE,
	proxyManifestJson,
} from './proxy'
import { awaitQueuesListed } from './queue-visibility'
import { assertResourcesOwned } from './resource-ownership'
import { CHECKOUT_INSTALL_ARGS, isWorkerName, type LocationHint, type RunnerApprovedAccess, workerTraces } from './runner-protocol'
import { defaultReconcileSchema } from './schema'
import { ServiceObjectBinding, type ServiceRuntime, serviceRuntime } from './service-container'
import { assertClassesKept, assertServiceContainerOwned, deleteOwnServiceContainer, type ServiceContainerTarget } from './service-ownership'
import { type AssetMount, assetMounts, SPA_ASSETS, SPA_ASSETS_DIRECTORY, stageSpaAssets } from './spa-assets'
import { postgresServerDirectories, THROWAWAY_POSTGRES_MAJOR, type ThrowawayPostgresOptions, withThrowawayPostgres } from './throwaway-postgres'
import { assertApplicationWorkerKept, assertWorkersOwned, type OwnScripts } from './worker-ownership'
import { proxyScriptName } from './worker-secrets'

const CANCELLED = 'deploy cancelled'

/** The account token the platform deploys with. */
const CLOUDFLARE_ACCOUNT_TOKEN = 'CLOUDFLARE_API_TOKEN'

/** Every credential the platform hands the executor. The checkout's own build step must inherit none of them. */
export const PLATFORM_CREDENTIAL_NAMES: readonly string[] = [CLOUDFLARE_ACCOUNT_TOKEN, 'CLOUDFLARE_ACCOUNT_ID', 'FABRIKA_IAM_PROVISIONING_KEY']

/**
 * The names `pipeline.build` never gets, inherited or handed: the platform's credentials, and on Postgres the secret that
 * holds the environment's provisioning URL, which a local deploy reads from the operator's environment (ADR-0065 §10).
 */
export const withheldFromBuild = (database: Pick<CloudflarePostgresDatabase, 'provisioningSecret'> | null): readonly string[] =>
	database === null ? PLATFORM_CREDENTIAL_NAMES : [...PLATFORM_CREDENTIAL_NAMES, database.provisioningSecret]

/**
 * What the checkout's build step gets of the run's values, over what it inherits: the secrets and vars the checkout's
 * config declares and the managed environment, as the runner once handed them through the executor's environment. An
 * undeclared name a secret's author chose never reaches it, and no value replaces a `withheld` name.
 */
const buildEnvironment = (run: CloudflareDeployRun, withheld: readonly string[]): Record<string, string> => {
	const env: Record<string, string> = {}
	for (const [name, value] of Object.entries(run.secrets)) env[name] = value
	for (const [name, value] of Object.entries(run.vars)) env[name] = value
	for (const name of Object.keys(run.managedEnvironment)) {
		const value = managedValue(run.managedEnvironment, name)
		if (value !== null) env[name] = value
	}
	for (const name of withheld) delete env[name]
	return env
}

export const workerDir = (config: CloudflareAppConfig, cwd: string): string => resolve(cwd, config.pipeline?.workerDir ?? '.')

/**
 * The KV namespace oblaka keeps deploy state in, before the installation's prefix. One definition, so the check and the
 * call cannot drift. An empty CLOUDFLARE_STATE_NAMESPACE means unset, never an empty oblaka state namespace.
 */
const baseStateNamespace = (config: CloudflareAppConfig, run: CloudflareDeployRun): string =>
	run.stateNamespace === undefined || run.stateNamespace === '' ? `${config.id}${STATE_NAMESPACE_SUFFIX}` : run.stateNamespace

/** The state namespace the run provisions with: two installations in one account keep their state apart. */
const stateNamespace = (config: CloudflareAppConfig, run: CloudflareDeployRun): string => `${namePrefixOf(run)}${baseStateNamespace(config, run)}`

/** The installation's resource-name prefix of a run; absent (a local deploy, an older Control) is none. */
const namePrefixOf = (run: Pick<CloudflareDeployRun, 'namePrefix'>): string => run.namePrefix ?? ''

/** The env oblaka provisions the run into: `<prefix><env>`, so every remote name is `<prefix><env>-<name>`. */
const runRemoteEnv = (run: Pick<CloudflareDeployRun, 'namePrefix' | 'env'>): string => remoteEnvironment(namePrefixOf(run), run.env)

const wranglerEnv = (credentials: CloudflareCredentials): Record<string, string> => ({
	CLOUDFLARE_API_TOKEN: credentials.apiToken,
	CLOUDFLARE_ACCOUNT_ID: credentials.accountId,
})

const commandError = (label: string, result: { exitCode: number; stdout: string; stderr: string }): Error => {
	const detail = (result.stderr.trim() || result.stdout.trim() || '(no output)').slice(0, 2000)
	return new Error(`${label} failed (exit ${result.exitCode}): ${detail}`)
}

const assertRunning = (signal: AbortSignal): void => {
	if (signal.aborted) {
		throw new Error(CANCELLED)
	}
}

/** What composing an application's Worker graph reads of a run; a local run (`composeLocalApplication`) supplies it too. */
type ApplicationTarget = Pick<
	CloudflareDeployRun,
	| 'appId'
	| 'env'
	| 'namePrefix'
	| 'domain'
	| 'crossOrigins'
	| 'mcp'
	| 'operationsOrigin'
	| 'iamService'
	| 'traceSampling'
	| 'locationHint'
	| 'fileRetentionDays'
	| 'filesLocation'
	| 'managedEnvironment'
	| 'vars'
	| 'secrets'
	| 'applicationObjects'
	| 'approved'
>

/** The bindings the platform writes into a contract application's Worker (ADR-0065). */
const PLATFORM_BINDINGS: ReadonlySet<string> = new Set([
	CLOUDFLARE_APPLICATION_BINDING,
	CLOUDFLARE_FILES_BINDING,
	CLOUDFLARE_SERVICE_BINDING,
	CLOUDFLARE_LIVE_BINDING,
	CLOUDFLARE_VERSION_BINDING,
	CLOUDFLARE_DATABASE_BINDING,
])

/**
 * A local deploy refuses the account token's name as an application's secret or variable: it reads declared values from
 * the process environment, where that name finds the operator's token, and would upload it into the Worker. A deploy
 * Control approved reads them from the run's own values, so an application that declares the name keeps deploying
 * (ADR-0062: a platform upgrade asks no application to change).
 */
export const assertNoAccountToken = (declared: { readonly secrets: readonly string[]; readonly vars: readonly string[] }): void => {
	if (declared.secrets.includes(CLOUDFLARE_ACCOUNT_TOKEN) || declared.vars.includes(CLOUDFLARE_ACCOUNT_TOKEN)) {
		throw new Error(
			`cloudflare: \`${CLOUDFLARE_ACCOUNT_TOKEN}\` is the name of the account token the platform deploys with; an application's secret or variable takes another name`,
		)
	}
}

/** An application never names a variable only the platform writes, whether or not this deploy writes it. */
const assertNoFrameworkVariables = (config: CloudflareAppConfig, application: Worker, run: ApplicationTarget): void => {
	const authored = [
		...(config.pipeline?.vars ?? []),
		...(config.pipeline?.secrets ?? []),
		...Object.keys(application.options.vars ?? {}),
		...Object.keys(application.options.bindings ?? {}),
		...Object.keys(run.vars),
		...Object.keys(run.secrets),
	]
	const reserved = authored.find((name) => isFrameworkVariableName(name) || PLATFORM_BINDINGS.has(name))
	if (reserved !== undefined) {
		throw new Error(`cloudflare: application variable \`${reserved}\` is managed by Fabrika`)
	}
	// A Worker holds one version metadata binding, so an authored one under another name would be replaced by the platform's.
	const version = Object.entries(application.options.bindings ?? {}).find(([, binding]) => binding instanceof VersionMetadata)
	if (version !== undefined) {
		throw new Error(
			`cloudflare: application Worker binds version metadata as \`${version[0]}\`; only the platform binds it, as \`${CLOUDFLARE_VERSION_BINDING}\``,
		)
	}
	if (application.options.triggers !== undefined) {
		throw new Error(`cloudflare: application Worker \`${application.options.name}\` sets \`triggers\`; the platform writes its cron triggers`)
	}
}

/**
 * Write the managed values into the application Worker: the public ones as vars, and the credentials as Worker secrets
 * the deploy uploads with the version (`withSecretsFile`), never as plain text in a generated config.
 */
const withManagedEnvironment = (
	config: CloudflareAppConfig,
	authored: Worker,
	run: ApplicationTarget,
	managed: ProviderManagedEnvironment,
): { readonly worker: Worker; readonly secrets: Readonly<Record<string, string>> } => {
	const declared = new Set([...(config.pipeline?.vars ?? []), ...(config.pipeline?.secrets ?? [])])
	const application = applicationWorker(authored)
	for (const name of Object.keys(managed)) {
		if (
			declared.has(name) || application.options.vars?.[name] !== undefined || run.vars[name] !== undefined || run.secrets[name] !== undefined
		) {
			throw new Error(`cloudflare: application variable \`${name}\` is managed by Fabrika`)
		}
	}
	const { vars, secrets } = splitManagedEnvironment(managed)
	if (Object.keys(vars).length === 0) return { worker: authored, secrets }
	const configured = new Worker({
		...application.options,
		vars: {
			...application.options.vars,
			...vars,
		},
	})
	return { worker: replaceApplicationWorker(authored, configured), secrets }
}

/** The remote name oblaka gives the run's files bucket: the relocated one when Control records a location. */
const runFilesBucket = (run: ApplicationTarget): string => {
	const remote = filesBucketRemote(run.appId, runRemoteEnv(run), run.filesLocation ?? null)
	if (remote === null) {
		throw new Error(
			`cloudflare: the files bucket \`${runRemoteEnv(run)}-${
				filesBucketName(run.appId, run.filesLocation ?? null)
			}\` of \`${run.appId}@${run.env}\` is not a valid R2 bucket name; shorten the app id or the environment`,
		)
	}
	return remote
}

/** The files bucket the application Worker binds; a relocated one is created at the location it was moved to. */
const filesBucketBinding = (run: ApplicationTarget): R2Bucket => {
	const locationHint = hintOf(run.filesLocation) ?? run.locationHint
	// An environment created in a jurisdiction has its bucket there too, also after the installation's setting ended.
	const jurisdiction = run.approved?.objectJurisdiction
	// The files and the objects move together (ADR-0113 §5); one without the other is a fault in the record.
	if (run.filesLocation !== undefined && isDataJurisdiction(run.filesLocation) && run.filesLocation !== jurisdiction) {
		throw new Error(
			`cloudflare: the files of \`${run.appId}@${run.env}\` were moved into \`${run.filesLocation}\`, and its objects are recorded elsewhere`,
		)
	}
	return new R2Bucket({
		name: filesBucketName(run.appId, run.filesLocation ?? null),
		...(jurisdiction === undefined ? {} : { jurisdiction }),
		...(locationHint === undefined ? {} : { locationHint }),
	})
}

const MINUTE_TICK = '* * * * *'

/**
 * The hourly repair tick of an environment that serves alarms, at a minute derived from `<env>-<app>`: stable across
 * deploys, and spread so the fleet's environments do not all wake at once.
 */
const repairTick = (run: ApplicationTarget): string => {
	const minute = createHash('sha256').update(`${run.env}-${run.appId}`).digest().readUInt32BE(0) % 60
	return `${minute} * * * *`
}

/**
 * What the platform gives a contract application's Worker; the deployer writes exactly this and the bounds check it.
 * Only a release Control names serves alarms; a local deploy keeps the minute tick.
 */
const applicationRuntime = (
	run: ApplicationTarget,
	contract: ContractArtifact,
	entry: string | null,
	alarms: boolean,
	version: boolean,
	services: boolean,
	guard: JurisdictionGuard | null,
	live: boolean,
): ApplicationRuntime => ({
	filesBucket: runFilesBucket(run),
	crons: needsMinuteTick(contract) ? [alarms ? repairTick(run) : MINUTE_TICK] : [],
	entry,
	version,
	service: services ? applicationService(run, contract, guard) : null,
	live,
})

const applicationService = (run: ApplicationTarget, contract: ContractArtifact, guard: JurisdictionGuard | null): ServiceRuntime => {
	const container = remoteName(runRemoteEnv(run), serviceContainerName(run.appId))
	return serviceRuntime(contract, container, guard === null ? null : askedIn(guard, `container:${container}`))
}

/** Where the check step works: the application directory, beside its config and contract, and the config it reads. */
export interface CheckTarget {
	readonly cwd: string
	readonly config: string
	/** The directory the runner installed the checkout's dependencies in; the CLI is looked for no higher. */
	readonly root: string
	/** The release pins the generated entry: after the tests the deploy reinstalls, regenerates it and checks it. */
	readonly regeneratesEntry: boolean
	/** The contract declares a table, so the application commits its schema types (`SCHEMA_TYPES_CHECK`). */
	readonly tables: boolean
	/** The environment runs on Postgres through Hyperdrive: the application's CLI builds the entry for it (`--database=postgres`). */
	readonly postgres?: boolean
}

/** The application's own CLI, where the checkout's `bun install` links it, as the Zerops build runs it. */
const APPLICATION_CLI = ['node_modules', '.bin', 'fabrika']

const ENTRY_BUILD_ARGS = ['app', 'build', '--provider=cloudflare']

/** The application CLI's arguments that apply the framework's migrations and `db/migrations`. */
const DATABASE_MIGRATE = ['db', 'migrate']

/** The config the application CLI reads when it is named nothing else; an older `fabrika db` takes no `--config`. */
const DEFAULT_CONFIG = 'fabrika.config.ts'

/** All a checkout command gets of the executor's environment: what Bun needs to run. */
const ENTRY_BUILD_VARIABLES: readonly string[] = ['PATH', 'HOME', 'TMPDIR']

const isFile = async (path: string): Promise<boolean> => {
	try {
		return (await stat(path)).isFile()
	} catch {
		return false
	}
}

/** The directories from the application directory up to `root`, where the CLI is looked for, nearest first. */
const cliSearchPath = ({ cwd, root }: CheckTarget): readonly string[] => {
	const dirs: string[] = []
	for (let dir = cwd; isWithin(root, dir); dir = dirname(dir)) {
		dirs.push(dir)
		if (dir === root) break
	}
	return dirs
}

/** The first `node_modules/.bin/fabrika` from the application directory up to `root`: a workspace links it at its root. */
const applicationCli = async (target: CheckTarget): Promise<string> => {
	const { cwd, root } = target
	for (const dir of cliSearchPath(target)) {
		const candidate = resolve(dir, ...APPLICATION_CLI)
		if (await isFile(candidate)) return candidate
	}
	throw new Error(
		`fabrika app build: no \`${APPLICATION_CLI.join('/')}\` from \`${cwd}\` up to \`${root}\`; the application installs \`@fabrika/cli\``,
	)
}

const isWithin = (root: string, dir: string): boolean => {
	const path = relative(root, dir)
	return path === '' || (!path.startsWith('..') && !isAbsolute(path))
}

/**
 * The executor holds the platform credentials in its environment and the run's application and managed secrets in
 * memory, and every check runs checkout code whose failed output reaches the log: it inherits nothing and gets only
 * `ENTRY_BUILD_VARIABLES`.
 */
export const entryBuildEnvironment = (
	extra: Readonly<Record<string, string>> = {},
): { readonly env: Record<string, string>; readonly omitEnv: readonly string[] } => {
	const env: Record<string, string> = { ...extra }
	for (const name of ENTRY_BUILD_VARIABLES) {
		const value = process.env[name]
		if (value !== undefined) env[name] = value
	}
	return { env, omitEnv: Object.keys(process.env) }
}

/** What a failed check names: the check, as the step error says it. */
type CheckSubject = 'tests' | 'tsc' | 'fabrika-check' | 'fabrika db migrate' | 'schema types are stale'

/** The last 2,000 characters of a failed check's output: a test run or a type check reports its failures last. */
const checkError = (subject: CheckSubject, result: { exitCode: number; stdout: string; stderr: string }): Error => {
	const detail = (result.stderr.trim() || result.stdout.trim() || '(no output)').slice(-2000)
	return new Error(`check failed: ${subject} (exit ${result.exitCode}): ${detail}`)
}

/** What the check step reads of a run: the build half of an isolated deploy has no other part of one. */
export type CheckRun = Pick<CloudflareDeployRun, 'approved' | 'dryRun' | 'log' | 'signal'> & {
	/** Where each command's output goes while it runs; without it the output is read only when the command ends. */
	readonly output?: CommandOutput
}

/** One checkout command in `cwd`, with only what `entryBuildEnvironment` passes on, over `extra`. */
const runCheckoutCommand = async (
	cf: Pick<CloudflareCollaborators, 'runCommand'>,
	run: CheckRun,
	cwd: string,
	command: string,
	args: readonly string[],
	extra: Readonly<Record<string, string>> = {},
): Promise<CommandResult> => {
	assertRunning(run.signal)
	return await cf.runCommand({
		command,
		args: [...args],
		cwd,
		...entryBuildEnvironment(extra),
		signal: run.signal,
		...(run.output === undefined ? {} : { onOutput: run.output }),
	})
}

/** The largest schema types file a failed check prints. */
const MAX_PRINTED_SCHEMA_BYTES = 1024 * 1024

/** A regular file's text, never through a link, or null for anything else or a file over `maxBytes`. */
const readRegularFile = async (path: string, maxBytes: number): Promise<string | null> => {
	const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null)
	if (handle === null) return null
	try {
		const stats = await handle.stat()
		if (!stats.isFile() || stats.size > maxBytes) return null
		return await handle.readFile('utf8')
	} finally {
		await handle.close()
	}
}

/**
 * After a failed schema check the application's CLI writes the schema types afresh in the build sandbox, and the log
 * prints them (`printedSchemaTypes`), so an author without a shell (an MCP workspace) commits the file from the run's
 * log. The caller decides whether the run fails; the committed file is put back either way, so a run that goes on
 * bundles the commit Control approved.
 */
const printRegeneratedSchemaTypes = async (
	cf: Pick<CloudflareCollaborators, 'runCommand'>,
	run: CheckRun,
	target: CheckTarget,
	cli: string,
	config: readonly string[],
	database: Readonly<Record<string, string>>,
): Promise<void> => {
	const path = resolve(target.cwd, SCHEMA_TYPES_FILE)
	const aside = await mkdtemp(resolve(target.cwd, '.fabrika-schema-'))
	const kept = resolve(aside, basename(path))
	// Moved aside, so a link the tests left in its place is neither written through nor read.
	const moved = await rename(path, kept).then(() => true, () => false)
	try {
		const written = await runCheckoutCommand(cf, run, target.cwd, cli, [...SCHEMA_TYPES_WRITE, ...config], database)
		const source = written.exitCode === 0 ? await readRegularFile(path, MAX_PRINTED_SCHEMA_BYTES) : null
		for (const line of source === null ? [SCHEMA_TYPES_UNWRITTEN] : printedSchemaTypes(source)) run.log(line)
	} finally {
		await rm(path, { force: true })
		if (moved) await rename(kept, path)
		await rm(aside, { recursive: true, force: true })
	}
}

/** Whether the application directory holds a migration: `fabrika db codegen` reads `db/migrations`. */
const holdsMigrations = async (cwd: string): Promise<boolean> => {
	const entries = await readdir(resolve(cwd, 'db', 'migrations'), { withFileTypes: true }).catch(() => [])
	return entries.some((entry) => entry.isFile() && entry.name.endsWith('.sql'))
}

/** Why the CLI of `release` cannot run the schema checks of the config `config`, or null when it can (ADR-0062). */
const schemaCheckGap = (release: string | undefined, config: string): string | null => {
	if (release === undefined || !checksSqliteSchema(release)) return `the CLI of framework ${release ?? '(unnamed)'} does not check a SQLite schema`
	if (config !== DEFAULT_CONFIG && !namesSchemaCheckConfig(release)) {
		return `the CLI of framework ${release} takes no \`--config\`, so it cannot read \`${config}\``
	}
	return null
}

/**
 * The Zerops build's order, for a run Control approved. The application's tests run first, and what they may leave
 * behind by accident is reinstalled, regenerated or written afresh after them; this does not stop a hostile test, since
 * Bun hardlinks installed files to its cache, so a dependency edited in place comes back with the reinstall. For a
 * release that pins the generated entry that is a frozen install into emptied `node_modules`, the entry (`fabrika app
 * build`), the platform tsconfig, then `tsc`, the checker and the schema checks; an older release keeps its authored
 * `main`, and only the checker follows, which reads no entry. The checker is the release Control approved the access
 * with; without one the step fails rather than deploy unchecked code.
 *
 * On Postgres the CLI reads the schema types from a live database, so the schema checks run on a throwaway cluster of this
 * build, migrated from scratch with `fabrika db migrate` (`withThrowawayPostgres`): the environment's own database URL
 * never reaches the build (ADR-0086).
 */
export const runChecks = async (
	target: CheckTarget,
	run: CheckRun,
	cf: Pick<CloudflareCollaborators, 'runCommand' | 'postgresServerDirectories'>,
): Promise<void> => {
	const { approved } = run
	const checker = approved?.checker
	if (approved === undefined || checker === undefined) {
		throw new Error(
			'check: Control named no `@fabrika/check` release for this run, so the application cannot be checked; upgrade Control to the release of its runner, then deploy again',
		)
	}
	const { tsconfig, checks: [tests, tsc, check] } = contractChecks(target.cwd, checker)
	const release = approved.framework
	const gap = target.regeneratesEntry ? schemaCheckGap(release, target.config) : null
	const schema = target.regeneratesEntry && gap === null
	// An older `fabrika db` refuses any argument, so the default config is not named.
	const config = target.config === DEFAULT_CONFIG ? [] : [`--config=${target.config}`]
	const schemaTypes = schema && target.tables ? [...SCHEMA_TYPES_CHECK, ...config] : null
	const entryArgs = [...ENTRY_BUILD_ARGS, `--config=${target.config}`, ...(target.postgres === true ? [appBuildDatabaseArgument('postgres')] : [])]
	if (run.dryRun) {
		const steps = target.regeneratesEntry
			? [
				tests.name,
				`bun ${CHECKOUT_INSTALL_ARGS.join(' ')} into an empty node_modules`,
				`fabrika ${entryArgs.join(' ')}`,
				tsc.name,
				check.name,
				...(schemaTypes === null
					? []
					: target.postgres === true
					? [`fabrika ${DATABASE_MIGRATE.join(' ')} and fabrika ${schemaTypes.join(' ')} on a throwaway PostgreSQL ${THROWAWAY_POSTGRES_MAJOR}`]
					: [`fabrika ${schemaTypes.join(' ')}`]),
			]
			: [tests.name, check.name]
		run.log(`  [dry-run] would run the checks in ${target.cwd}: ${steps.join(', ')}`)
		return
	}
	const shell = async (step: ContractCheck): Promise<void> => {
		run.log(`  check: ${step.name}`)
		const result = await runCheckoutCommand(cf, run, target.cwd, 'sh', ['-c', step.command])
		if (result.exitCode !== 0) throw checkError(step.name, result)
	}
	await shell(tests)
	if (!target.regeneratesEntry) {
		await shell(check)
		return
	}
	// Every `node_modules` the CLI is looked for in, so none the tests left on the way wins the lookup.
	for (const dir of cliSearchPath(target)) await rm(resolve(dir, 'node_modules'), { recursive: true, force: true })
	run.log(`  check: bun ${CHECKOUT_INSTALL_ARGS.join(' ')} into an empty node_modules`)
	const installed = await runCheckoutCommand(cf, run, target.root, 'bun', CHECKOUT_INSTALL_ARGS)
	if (installed.exitCode !== 0) throw commandError(`bun ${CHECKOUT_INSTALL_ARGS.join(' ')}`, installed)
	const cli = await applicationCli(target)
	run.log(`  check: fabrika ${entryArgs.join(' ')}`)
	const built = await runCheckoutCommand(cf, run, target.cwd, cli, entryArgs)
	if (built.exitCode !== 0) throw commandError('fabrika app build', built)
	// Written afresh, so a file or link the tests left under that name is never what `tsc` reads or what is written through.
	const tsconfigPath = resolve(target.cwd, tsconfig.write)
	await mkdir(dirname(tsconfigPath), { recursive: true })
	await rm(tsconfigPath, { force: true })
	await writeFile(tsconfigPath, `${tsconfig.lines.join('\n')}\n`, { flag: 'wx' })
	await shell(tsc)
	await shell(check)
	if (gap !== null) {
		run.log(`  ${gap}; the schema types are not checked`)
		return
	}
	if (schemaTypes === null) {
		run.log('  the contract declares no table, so there are no schema types to check')
		// A migration lands before the policy of its table, which needs the table's schema types: print them, failing nothing.
		if (!(await holdsMigrations(target.cwd))) return
	}
	const checkSchemaTypes = async (during: CheckRun, database: Readonly<Record<string, string>>): Promise<void> => {
		const result = await runCheckoutCommand(cf, during, target.cwd, cli, [...SCHEMA_TYPES_CHECK, ...config], database)
		if (result.exitCode === 0) return
		await printRegeneratedSchemaTypes(cf, during, target, cli, config, database)
		if (schemaTypes !== null) throw checkError('schema types are stale', result)
		run.log('  commit these schema types with the first table policy')
	}
	if (target.postgres !== true) return checkSchemaTypes(run, {})
	run.log(`  check: fabrika ${DATABASE_MIGRATE.join(' ')} and the schema types on a throwaway PostgreSQL ${THROWAWAY_POSTGRES_MAJOR}`)
	const server: ThrowawayPostgresOptions = {
		directories: cf.postgresServerDirectories ?? postgresServerDirectories(),
		command: (command, args) => cf.runCommand({ command, args: [...args], cwd: target.cwd, ...entryBuildEnvironment() }),
		signal: run.signal,
	}
	await withThrowawayPostgres(server, async (url, signal) => {
		const during: CheckRun = { ...run, signal }
		const database = { FABRIKA_APP_ID: approved.contract.app, FABRIKA_APP_DATABASE_URL: url }
		const migrated = await runCheckoutCommand(cf, during, target.cwd, cli, DATABASE_MIGRATE, database)
		// Also for a contract without a table: a migration that fails here would fail on the environment's own database.
		if (migrated.exitCode !== 0) throw checkError('fabrika db migrate', migrated)
		await checkSchemaTypes(during, database)
	})
}

/**
 * Every secret `pipeline.secrets` declares that the run has no value for, refused before any step runs: found at
 * `deploy-worker`, it would fail the run after resources were provisioned and migrated. Names only, never a value.
 */
const assertDeclaredSecrets = (config: CloudflareAppConfig, run: CloudflareDeployRun, platformResources: 'refuse' | 'allow'): void => {
	// An own property only: `constructor` or `toString` would otherwise read as set.
	const missing = [...new Set(config.pipeline?.secrets ?? [])].filter((name) => {
		if (!Object.hasOwn(run.secrets, name)) return true
		const value: unknown = run.secrets[name]
		return typeof value !== 'string' || value === ''
	})
	if (missing.length === 0) return
	const names = missing.map((name) => `\`${name}\``).join(', ')
	const where = platformResources === 'allow' ? "in the deploy's environment" : 'in the console'
	const declared = `declared in ${basename(run.configPath)}`
	throw new Error(
		missing.length === 1
			? `cloudflare: secret ${names} is ${declared} but has no value on environment \`${run.env}\`; set it ${where} before deploying`
			: `cloudflare: secrets ${names} are ${declared} but have no value on environment \`${run.env}\`; set them ${where} before deploying`,
	)
}

/**
 * The secrets the config's own Worker's version is uploaded with: the managed credentials and every value `pipeline.secrets`
 * declares (`withManagedEnvironment` refuses a name in both). One upload, because a deployment a secret write creates
 * after it drops the deploy's code update delay. A `pipeline.secrets` value loses its trailing whitespace, as
 * `wrangler secret put` trimmed it (`trimEnd`), so an upgraded deploy writes the value the Worker already holds.
 */
const versionSecrets = (
	managed: Readonly<Record<string, string>>,
	config: CloudflareAppConfig,
	run: CloudflareDeployRun,
): Readonly<Record<string, string>> => {
	const secrets: Record<string, string> = { ...managed }
	for (const name of config.pipeline?.secrets ?? []) {
		const value = run.secrets[name]
		// Unreachable after `assertDeclaredSecrets`; kept so no absent value is uploaded.
		if (value === undefined) throw new Error(`cloudflare: missing value for secret \`${name}\` (not in run.secrets)`)
		secrets[name] = value.trimEnd()
	}
	return secrets
}

/**
 * The objects of a release that serves ops (ADR-0069) when Control names none: ordinary traffic reaches `application`,
 * and ops requests reach it and the object a backup is rehearsed in (ADR-0070).
 */
const DEFAULT_OBJECTS: ApplicationObjects = { object: DEFAULT_APPLICATION_OBJECT, objects: [DEFAULT_APPLICATION_OBJECT, OPS_REHEARSAL_OBJECT] }

/**
 * The CPU time a request gets while a restore verifies a dump on a release whose step is bounded by rows alone: as long
 * as Control waits for the answer. Any other deploy writes no limit, and Cloudflare's default of 30 seconds holds.
 */
const VERIFY_CPU_MS = 120_000

/** The object variables written from the pointer Control records, so a deploy keeps one a side restore moved (ADR-0070 §9). */
const objectVariables = (objects: ApplicationObjects): Readonly<Record<string, string>> => ({
	[FABRIKA_APPLICATION_OBJECT]: objects.object,
	[FABRIKA_APPLICATION_OBJECTS]: objects.objects.join(','),
})

/**
 * Bind the application's Durable Object, which runs the application over its SQLite, the environment's files bucket,
 * and its cron trigger (ADR-0065), and on a release that serves ops name its objects. With the files bucket's location (a
 * relocation's, else the installation's hint), the Worker asks for its objects there (`FABRIKA_APPLICATION_LOCATION_HINT`). The object is bound first, so
 * oblaka numbers its migration `v0001` whatever else the application binds, and the tag never moves. With `assets`,
 * the Worker also gets the Workers Assets the deploy stages the mounts' files into (`SPA_ASSETS`). A release that
 * records a migration bookmark gets its version metadata, which names the version in the record (ADR-0069 §3). A Postgres
 * environment's Worker binds its Hyperdrive config as `FABRIKA_DATABASE` and runs with Smart Placement (ADR-0065 §10):
 * both are the platform's, so an authored one is refused. The config's id is `PENDING_HYPERDRIVE_ID` until
 * `provision-database` writes the real one into the generated config.
 */
const withApplicationRuntime = (
	authored: Worker,
	run: ApplicationTarget,
	runtime: ApplicationRuntime,
	ops: boolean,
	assets: boolean,
): Worker => {
	const application = applicationWorker(authored)
	const flags = application.options.compatibility_flags ?? []
	const database = runtime.database ?? null
	for (const key of ['hyperdrive', 'placement'] as const) {
		if (database !== null && application.options[key] !== undefined) {
			throw new Error(
				`cloudflare: application Worker \`${application.options.name}\` sets \`${key}\`, which the platform writes for an environment on Postgres`,
			)
		}
	}
	// The bounds refuse it on any other deploy; here the platform's own value would hide it from them.
	if (runtime.cpuMs !== undefined && application.options.limits !== undefined) {
		throw new Error(`cloudflare: application Worker \`${application.options.name}\` sets \`limits\`, which an app may not configure`)
	}
	// Where the files bucket lies, so a new object is created beside the bucket it reads at every cold start.
	const objectLocation = hintOf(run.filesLocation) ?? run.locationHint
	const objectJurisdiction = run.approved?.objectJurisdiction
	const vars = {
		...(ops ? objectVariables(run.applicationObjects ?? DEFAULT_OBJECTS) : {}),
		...(objectJurisdiction !== undefined
			? { [FABRIKA_APPLICATION_JURISDICTION]: objectJurisdiction }
			: objectLocation === undefined
			? {}
			: { [FABRIKA_APPLICATION_LOCATION_HINT]: objectLocation }),
		...(run.fileRetentionDays === undefined ? {} : { [FABRIKA_FILE_RETENTION_DAYS]: String(run.fileRetentionDays) }),
	}
	const configured = new Worker({
		...application.options,
		...(Object.keys(vars).length === 0 ? {} : { vars: { ...application.options.vars, ...vars } }),
		...(assets ? { assets: { ...SPA_ASSETS } } : {}),
		...(runtime.cpuMs === undefined ? {} : { limits: { cpu_ms: runtime.cpuMs } }),
		...(database === null
			? {}
			: { hyperdrive: [{ binding: CLOUDFLARE_DATABASE_BINDING, id: PENDING_HYPERDRIVE_ID }], placement: { mode: SMART_PLACEMENT.mode } }),
		...(runtime.service !== null && !flags.includes(CTX_EXPORTS_FLAG) && !ctxExportsByDate(application.options.compatibility_date)
			? { compatibility_flags: [...flags, CTX_EXPORTS_FLAG] }
			: {}),
		bindings: {
			[CLOUDFLARE_APPLICATION_BINDING]: new DurableObject({ name: `${run.appId}-application`, className: CLOUDFLARE_APPLICATION_CLASS }),
			// Second, so oblaka numbers its migration `v0002` (ADR-0097 §5).
			...(runtime.service === null ? {} : { [CLOUDFLARE_SERVICE_BINDING]: new ServiceObjectBinding(runtime.service) }),
			// Third, so `v0003` (ADR-0105).
			...(runtime.live ? { [CLOUDFLARE_LIVE_BINDING]: new DurableObject({ name: CLOUDFLARE_LIVE_CLASS, className: CLOUDFLARE_LIVE_CLASS }) } : {}),
			...application.options.bindings,
			[CLOUDFLARE_FILES_BINDING]: filesBucketBinding(run),
			...(runtime.version ? { [CLOUDFLARE_VERSION_BINDING]: new VersionMetadata() } : {}),
		},
		// Always written: wrangler leaves a Worker's schedules alone when `triggers` is absent, and clears them on `[]`.
		triggers: { crons: [...runtime.crons] },
	})
	return replaceApplicationWorker(authored, configured)
}

/**
 * Keep the Worker's environment out of module scope (`CLOSED_ENVIRONMENT_FLAGS`). Under `nodejs_compat` from
 * compatibility date 2025-04-01, or with `nodejs_compat_populate_process_env`, workerd fills `process.env` at module
 * evaluation with every text variable and secret, the framework's included, before the object's boot captures them
 * (`nodejs_compat_v2` alone leaves it empty); and the `env` of `cloudflare:workers` is every binding unless
 * `disallow_importable_env` is set (measured in workerd 1.20260312.1). The platform therefore always adds each opt-out,
 * and refuses an authored opt-in.
 */
const withoutProcessEnvironment = (authored: Worker): Worker => {
	const application = applicationWorker(authored)
	const flags = application.options.compatibility_flags ?? []
	for (const { opened, what } of CLOSED_ENVIRONMENT_FLAGS) {
		if (flags.includes(opened)) {
			throw new Error(
				`cloudflare: application Worker \`${application.options.name}\` sets \`${opened}\`, which would put the platform's secrets in ${what}; drop it and read the application's own values through the framework`,
			)
		}
	}
	const missing = CLOSED_ENVIRONMENT_FLAGS.map(({ closed }) => closed).filter((closed) => !flags.includes(closed))
	if (missing.length === 0) return authored
	return replaceApplicationWorker(authored, new Worker({ ...application.options, compatibility_flags: [...flags, ...missing] }))
}

/**
 * The head sampling rate of an application Worker's logs when its config names none. Cloudflare's default of 1 writes an
 * invocation log per request; errors reach Operations through the framework, not through Workers logs.
 */
export const DEFAULT_LOG_SAMPLING = 0.1

/**
 * The application Worker's observability: traces at the installation's rate, its object's included, and logs sampled at
 * `DEFAULT_LOG_SAMPLING` unless the config sets a rate of its own. A Worker that authors no observability keeps none.
 */
const withObservability = (authored: Worker, traceRate: number | undefined): Worker => {
	const application = applicationWorker(authored)
	const own = application.options.observability
	const sampled = own === undefined || own.head_sampling_rate !== undefined || own.logs?.head_sampling_rate !== undefined
		? own
		: { ...own, logs: { ...own.logs, head_sampling_rate: DEFAULT_LOG_SAMPLING } }
	const observability = traceRate === undefined ? sampled : { ...sampled, traces: workerTraces(traceRate) }
	if (observability === own) return authored
	return replaceApplicationWorker(authored, new Worker({ ...application.options, observability }))
}

/**
 * An environment on Postgres is taken offline by a switch on its application Worker, which Control finds through the
 * proxy and writes only when its name is the application's own (`applicationScript`). Under another name `suspend` would
 * fail in an incident, and `resume` could not clear the suspension it recorded.
 */
const assertSwitchableName = (run: Pick<CloudflareDeployRun, 'namePrefix' | 'env' | 'appId'>, name: string): void => {
	const remote = remoteName(runRemoteEnv(run), name)
	if (isUnderPrefix(name, run.appId) && isWorkerName(remote)) return
	throw new Error(
		`cloudflare: the application Worker \`${name}\` would run as \`${remote}\`; an environment on Postgres is taken offline through its Worker, which Control finds only under the application's own name, so name it \`${run.appId}\` or \`${run.appId}-…\`, in lower-case letters, digits and \`-\`, at most 63 characters with the environment before it`,
	)
}

/** The proxy Worker the platform builds for application `appId`, before oblaka's environment prefix. */
const proxyWorkerName = (appId: string): string => `${appId}-proxy`

/** The remote name oblaka gives a Worker named `name` in `env`. */
const remoteName = (env: string, name: string): string => (env === 'local' ? name : `${env}-${name}`)

/**
 * Each connector import's `FABRIKA_CONNECT_<IMPORT>` service binding, to the owner's proxy Worker in the same
 * environment, by binding name; the owner's proxy enforces the export (ADR-0022), so no binding reaches its application.
 */
const connectorBindings = (contract: ContractArtifact | null): Readonly<Record<string, string>> =>
	Object.fromEntries(
		Object.entries(contract?.imports ?? {}).map(([name, imported]) => [connectVariables(name).binding, proxyWorkerName(imported.app)]),
	)

/** The application Worker's `IAM` binding, written by the deployer so that it names this deployment (ADR-0067 §3). */
const withIamIdentity = (authored: Worker, iamAppId: string, iamService: string | undefined): Worker => {
	const application = applicationWorker(authored)
	const declared = application.options.bindings?.['IAM']
	// A skipped binding or a resource under the name is no IAM binding; oblaka provisions it, and the bounds check whatever it emits.
	if (!declared || 'getId' in declared) return authored
	const configured = new Worker({
		...application.options,
		bindings: { ...application.options.bindings, IAM: new IamApplicationReference(iamAppId, 'application', declared, iamService) },
	})
	return replaceApplicationWorker(authored, configured)
}

const withConnectorBindings = (authored: Worker, bindings: Readonly<Record<string, string>>): Worker => {
	if (Object.keys(bindings).length === 0) return authored
	const application = applicationWorker(authored)
	const configured = new Worker({
		...application.options,
		bindings: {
			...application.options.bindings,
			...Object.fromEntries(Object.entries(bindings).map(([binding, worker]) => [binding, new ServiceReference(worker)])),
		},
	})
	return replaceApplicationWorker(authored, configured)
}

/** The contract a deployment serves, and the digest the application's own framework release computes for it. */
interface ServedContract {
	readonly contract: ContractArtifact
	readonly digest: string
}

/**
 * A contract application starts only as the contract it was deployed with (ADR-0022 rule 5), so the platform writes its
 * digest. Control never hands one: `parseManagedEnvironment` refuses the name. On Postgres (`provisions`) it writes which
 * live triggers `provision-database` puts in place beside it, since the application's own release may make others of the
 * same contract (ADR-0106).
 */
const contractEnvironment = (managed: ProviderManagedEnvironment, served: ServedContract | null, provisions: boolean): ProviderManagedEnvironment => {
	if (served === null) return managed
	const written = {
		[FABRIKA_CONTRACT_DIGEST]: served.digest,
		...(provisions && served.contract.realtime === true ? { [FABRIKA_LIVE_TRIGGERS]: liveStanding(contractLiveTables(served.contract)) } : {}),
	}
	return {
		...managed,
		...Object.fromEntries(Object.entries(written).map(([name, value]) => [name, { value, credential: isManagedCredential(name) }])),
	}
}

/**
 * The lock-down follows the contract, not the config: a contract whose IAM schema does not say `contract: true`, or a
 * platform service's schema that does, would leave the proxy and IAM deciding under different rules. An application
 * (`refuse`) may declare no schema, because Control writes the approved contract's own (ADR-0050); a platform deploy
 * (`allow`) registers the schema itself (ADR-0058), so it must declare one.
 */
const assertContractSchema = (schema: AppSchema | null, contract: ContractArtifact | null, platformResources: 'refuse' | 'allow'): void => {
	const declared = schema?.contract === true
	if (contract === null && declared) {
		throw new Error('cloudflare: the IAM schema says `contract: true`, but the checkout has no `fabrika.contract.ts`')
	}
	if (contract !== null && !declared && (schema !== null || platformResources === 'allow')) {
		throw new Error('cloudflare: this deployment serves a contract, so its IAM schema is `schemaFromContract(artifact)` (`contract: true`)')
	}
}

/**
 * The proxy Worker is the platform's (ADR-0048): built here, from this package's own entrypoint, around the
 * application Worker the config returns, never taken from the checkout. A config that returns a proxy is refused.
 * `ops` adds Control's ops row to the table.
 */
const platformProxied = (authored: Worker, served: ServedContract, run: ApplicationTarget, ops: boolean): Worker => {
	if (authored.options.bindings?.['APP']) {
		throw new Error(
			`cloudflare: \`resources\` returns the Worker \`${authored.options.name}\` binding \`APP\`, a proxy of its own; return the application Worker, and the platform builds the proxy Worker from its contract`,
		)
	}
	const name = proxyWorkerName(run.appId)
	if (authored.options.name === name) {
		throw new Error(`cloudflare: application Worker \`${name}\` takes the name of the proxy Worker the platform builds; rename it`)
	}
	const mcp = contractProxyMcp(served.contract, run.mcp !== undefined)
	return createCloudflareProxyWorker({
		name,
		app: authored,
		appId: appEnvironmentId(run.appId, run.env),
		appHost: run.domain ?? 'localhost',
		...(run.domain === undefined ? {} : { domain: run.domain }),
		...(run.crossOrigins === undefined ? {} : { crossOrigins: run.crossOrigins }),
		endpoints: contractProxyTable(served.contract, served.digest, { ops }),
		...(mcp === undefined ? {} : { mcp }),
		...operationsOrigin(run),
		...(run.iamService === undefined ? {} : { iamRemoteService: run.iamService }),
		...(run.traceSampling === undefined ? {} : { traceSampling: run.traceSampling }),
		iamUrl: managedValue(run.managedEnvironment, FABRIKA_IAM_ISSUER) ?? '',
	})
}

/** The origin of the environment's Operations ingest, which the proxy's `connect-src` admits, as the framework's does. */
const operationsOrigin = (run: ApplicationTarget): { readonly operationsOrigin?: string } => {
	if (run.operationsOrigin !== undefined) return { operationsOrigin: run.operationsOrigin }
	// A job from an older Control names no origin; derive it from the DSN until no release in the window omits it.
	const dsn = managedValue(run.managedEnvironment, 'FABRIKA_OPERATIONS_DSN')
	if (dsn === null) return {}
	let origin: string
	try {
		origin = new URL(dsn).origin
	} catch {
		origin = ''
	}
	// The DSN carries the ingest key, so the message names the variable and never its value.
	if (!isPolicyOrigin(origin, ['https:', 'http:'])) throw new Error('cloudflare: FABRIKA_OPERATIONS_DSN is not an http(s) URL with a literal host')
	return { operationsOrigin: origin }
}

const applicationWorker = (worker: Worker): Worker => {
	const child = worker.options.bindings?.['APP']
	return child instanceof Worker ? applicationWorker(child) : worker
}

const replaceApplicationWorker = (worker: Worker, replacement: Worker): Worker => {
	const child = worker.options.bindings?.['APP']
	if (!(child instanceof Worker)) return replacement
	return new Worker({
		...worker.options,
		bindings: {
			...worker.options.bindings,
			APP: replaceApplicationWorker(child, replacement),
		},
	})
}

/** Every Worker of the graph held to the data jurisdiction: the proxy and the Worker it binds. */
const heldGraph = (worker: Worker, remoteEnv: string, guard: JurisdictionGuard): Worker => {
	const child = worker.options.bindings?.['APP']
	const held = heldWorker(worker, remoteEnv, guard)
	if (!(child instanceof Worker)) return held
	return new Worker({ ...held.options, bindings: { ...held.options.bindings, APP: heldGraph(child, remoteEnv, guard) } })
}

const databaseOwnerDir = (worker: Worker, binding: string, rootDir: string): string => {
	const parts = binding.split('.')
	let current = worker
	for (let index = 0; index < parts.length - 1; index++) {
		const part = parts[index]
		if (part === undefined) return rootDir
		const child = current.options.bindings?.[part]
		if (!(child instanceof Worker)) return rootDir
		current = child
	}
	return resolve(rootDir, current.options.dir)
}

const migrationBinding = (binding: string): string => {
	const parts = binding.split('.')
	return parts[parts.length - 1] ?? binding
}

interface StepEnv {
	readonly config: CloudflareAppConfig
	/** The IAM schema read before the checkout's `resources()` ran (`configSchema`). */
	readonly schema: AppSchema | null
	readonly run: CloudflareDeployRun
	readonly credentials: CloudflareCredentials
	readonly worker: Worker
	readonly dir: string
	readonly cf: CloudflareCollaborators
	readonly platformResources: 'refuse' | 'allow'
	readonly platformIam: PlatformIamTarget | undefined
	readonly reconcileSchema: SchemaReconciler
	readonly bounds: DeploymentBounds
	/** The installation's data jurisdiction (ADR-0113), or null when it states none. */
	readonly guard: JurisdictionGuard | null
	/** A platform deploy that found no `data-jurisdiction.json`, unlike one whose file ends the setting. */
	readonly settingAbsent: boolean
	/** Every Worker the run uploads, by remote name. */
	readonly scripts: readonly string[]
	/** The secrets the config's own Worker's version is uploaded with (`versionSecrets`): never written after its deploy. */
	readonly versionSecrets: Readonly<Record<string, string>>
	/** What the check step checks: an application deploy Control approved; null for a local or a platform deploy. */
	readonly checks: CheckTarget | null
	/**
	 * The mounts whose files the deploy stages into the application Worker's assets, from the application's root; null
	 * when the Worker declares its own `assets` or no mount serves files.
	 */
	readonly spaAssets: { readonly mounts: readonly AssetMount[]; readonly root: string } | null
	/**
	 * The application was built in the build sandbox (ADR-0086): its bundle, at \`main\` (absolute), is uploaded as it is, and
	 * its files are staged. Null for a deploy that builds its Worker itself.
	 */
	readonly prebuilt: { readonly main: string } | null
	/** How late, in seconds, the deployment of the config's own Worker lets its objects take up the new code; null: wrangler's default. */
	readonly codeUpdateDelay: number | null
	/** Every resource the run applies, from the generation checked before any step. */
	readonly resources: readonly GeneratedResource[]
	/** The Workers and queues the generation binds by name alone (`nameReferences`); none outside an application deploy. */
	readonly references: readonly NameReference[]
	/** The account reads the foreign-reference checks of the run share, each made once. */
	readonly foreignReads: ForeignReferenceReads
	/** A Postgres environment's database, which `provision-database` provisions and binds; null on the object's SQLite. */
	readonly database: StepDatabase | null
	/** What the run shows at its end, after its steps (`CloudflareDeployResult.notices`). */
	readonly notices: string[]
	generatedConfigs: readonly GeneratedConfig[]
}

/** What `provision-database` provisions: the declared secret, the Hyperdrive config the Worker binds, and the migrations. */
interface StepDatabase {
	readonly declared: CloudflarePostgresDatabase
	/** The holder `bounds.application.database` reads: the config's id, once written. */
	readonly runtime: DatabaseRuntime
	/**
	 * The runtime slot `provision-database` wrote the config with, which `retire-database-role` leaves logging in, and
	 * whether this deploy moved the config there (created it, or a rotation), when the other slot is not retired yet.
	 */
	readonly written: { runtimeRole: string | null; moved: boolean }
	readonly migrations: DatabaseMigrations
	readonly contract: ContractArtifact
	/** The schema marker's installation: the host of the installation's IAM issuer, absent outside an installation. */
	readonly installation: string | undefined
}

/**
 * The application Worker's generated config, written again with the Hyperdrive config's id in place of
 * `PENDING_HYPERDRIVE_ID`, as oblaka writes a config: what `wrangler deploy` reads in `deploy-worker`, which the bounds
 * check there against the id.
 */
const withHyperdriveId = async (env: StepEnv, id: string): Promise<void> => {
	const application = `${runRemoteEnv(env.run)}-${applicationWorker(env.worker).options.name}`
	env.generatedConfigs = await Promise.all(env.generatedConfigs.map(async (generated) => {
		if (generated.config.name !== application) return generated
		const config = {
			...generated.config,
			hyperdrive: (generated.config.hyperdrive ?? []).map((entry) => entry.binding === CLOUDFLARE_DATABASE_BINDING ? { ...entry, id } : entry),
		}
		const content = `/**\n * File is auto generated DO NOT EDIT\n */\n${JSON.stringify(config, null, '\t')}\n`
		await writeFile(resolve(env.dir, generated.path), content)
		return { ...generated, config, content }
	}))
}

/**
 * A prebuilt deploy uploads two Workers: the application, whose \`main\` is the copied bundle and which wrangler does not
 * bundle, and the platform's proxy, bundled from this package. A config that is neither (a renamed application) would
 * be bundled by wrangler as root, beside the token, so it fails the deploy whatever wrote it.
 */
const assertPrebuiltConfig = (generated: GeneratedConfig, generatedDir: string, isApplication: boolean, main: string): void => {
	const worker = generated.config.name ?? generated.path
	if (!isApplication) {
		if (generatedDir === CLOUDFLARE_PROXY_WORKER_DIR) return
		throw new Error(`cloudflare: Worker \`${worker}\` is neither the application the build described nor its proxy`)
	}
	const declared: unknown = generated.config.main
	if (typeof declared !== 'string' || resolve(generatedDir, declared) !== main) {
		throw new Error(`cloudflare: application Worker \`${worker}\` runs something other than the bundle the build produced`)
	}
}

/**
 * `wrangler deploy`, with the secrets uploaded in the same version when there are any, so the version never serves
 * without them, and a plain var of the same name an older release wrote goes with the old version. With a
 * `codeUpdateDelay`, the deployment names its deferred Durable Object code update instead of taking wrangler's default.
 */
const wranglerDeploy = async (
	env: StepEnv,
	cwd: string,
	secrets: Readonly<Record<string, string>>,
	noBundle: boolean,
	codeUpdateDelay: number | null,
): Promise<void> => {
	const { run, credentials, cf } = env
	const names = Object.keys(secrets)
	// A prebuilt bundle is uploaded as the build left it: wrangler bundles nothing, so it reads no source of the checkout.
	// Source maps stay out of the upload, as before wrangler 4.150 made them a default; Operations holds the application's.
	const deploy = [
		'deploy',
		...(noBundle ? ['--no-bundle'] : []),
		'--no-upload-source-maps',
		...(codeUpdateDelay === null ? [] : deferredCodeUpdateArgs(codeUpdateDelay)),
	]
	if (run.dryRun) {
		run.log(`  [dry-run] would run: wrangler ${deploy.join(' ')}${names.length === 0 ? '' : ` with the secrets ${names.join(', ')}`} in ${cwd}`)
		return
	}
	assertRunning(run.signal)
	await withSecretsFile(secrets, async (path) => {
		const args = path === null ? deploy : [...deploy, '--secrets-file', path]
		const result = await cf.runCommand({ command: 'wrangler', args, cwd, env: wranglerEnv(credentials), signal: run.signal })
		if (result.exitCode !== 0) throw commandError('wrangler deploy', result)
	})
}

/**
 * Refuse the environment's domain when another Worker or a DNS record holds it, which wrangler would take over. Only the
 * proxy Worker is routed, and only on the run's domain (`assertGeneratedConfigs`).
 */
const assertOwnedDomain = async (env: StepEnv): Promise<void> => {
	const { run } = env
	if (run.domain === undefined || run.domain === '') return
	const hostname = run.domain.toLowerCase()
	if (run.dryRun) {
		run.log(`  [dry-run] would check that no other Worker or DNS record holds ${hostname}`)
		return
	}
	assertRunning(run.signal)
	const api = { accountId: env.credentials.accountId, apiToken: env.credentials.apiToken, fetch: env.cf.cloudflareApi, signal: run.signal }
	await assertCustomDomainsOwned(api, proxyScriptName(run.appId, runRemoteEnv(run)), [hostname])
}

const applicationScriptName = ({ run, worker }: StepEnv): string => `${runRemoteEnv(run)}-${applicationWorker(worker).options.name}`

/** The Workers an application deploy uploads: the application Worker and its proxy, by remote name. */
const ownScripts = (env: StepEnv): readonly string[] => [applicationScriptName(env), ...(env.bounds.proxy === null ? [] : [env.bounds.proxy])]

/** The application Worker and its container application, by remote name (ADR-0097 §5). */
const serviceTarget = (env: StepEnv): ServiceContainerTarget => ({
	script: applicationScriptName(env),
	container: remoteName(runRemoteEnv(env.run), serviceContainerName(env.run.appId)),
})

/**
 * Before any upload: a release below a gate does not replace a Worker that already carries the class the gate's release
 * added, and a declared service takes no container application of its name that another namespace holds (ADR-0097 §7).
 */
const assertAccountTakesRelease = async (env: StepEnv): Promise<void> => {
	const { run, bounds } = env
	const service = bounds.application?.service ?? null
	const live = bounds.application?.live ?? false
	const target = serviceTarget(env)
	if (run.dryRun) {
		if (!live) run.log(`  [dry-run] would check that ${target.script} does not already carry a class of a later release`)
		if (service !== null && service.container !== null) {
			run.log(`  [dry-run] would check that no other namespace holds the container application ${target.container}`)
		}
		return
	}
	assertRunning(run.signal)
	const api = { accountId: env.credentials.accountId, apiToken: env.credentials.apiToken, fetch: env.cf.cloudflareApi }
	if (!live) await assertClassesKept(api, target.script, service === null ? 1 : 2, run.signal)
	if (service !== null && service.container !== null) await assertServiceContainerOwned(api, target, run.signal)
}

/**
 * After every Worker deployed: a release that serves services and declares none deletes its own container application,
 * which Cloudflare keeps when the entry is gone. A failed deploy never reaches it, so the running version keeps its container.
 */
const deleteRemovedService = async (env: StepEnv): Promise<void> => {
	const service = env.bounds.application?.service ?? null
	if (service === null || service.container !== null) return
	const { run } = env
	const target = serviceTarget(env)
	if (run.dryRun) {
		run.log(`  [dry-run] would delete the container application ${target.container} if this environment's service object holds it`)
		return
	}
	assertRunning(run.signal)
	const api = { accountId: env.credentials.accountId, apiToken: env.credentials.apiToken, fetch: env.cf.cloudflareApi }
	if (await deleteOwnServiceContainer(api, target, run.signal) !== null) {
		run.log(`  deleted the container application ${target.container}: the contract declares no service`)
	}
}

/**
 * Before any resource: the run takes over no Worker of another application or installation and leaves none that holds its
 * data, references no Worker or dead-letter queue of another installation, and adopts no D1 database, KV namespace, R2
 * bucket or queue the installation does not own (`worker-ownership.ts`, `foreign-references.ts`, `resource-ownership.ts`).
 */
const assertOwnedWorkersAndResources = async (env: StepEnv, stateNamespace: string): Promise<void> => {
	const { run, bounds } = env
	const scripts = ownScripts(env)
	if (run.dryRun) {
		run.log(
			`  [dry-run] would check that this application owns any existing Worker of ${
				scripts.join(', ')
			}, that a new Worker name leaves no data behind, and that this installation owns any resource it adopts`,
		)
		if (env.references.length > 0) {
			const named = [...new Set(env.references.map((reference) => reference.remote))].join(', ')
			run.log(`  [dry-run] would check that none of ${named}, which it binds by name, belongs to another installation`)
		}
		if (env.guard !== null) run.log(`  [dry-run] would check that every store it binds lies in \`${env.guard.setting.jurisdiction}\``)
		return
	}
	assertRunning(run.signal)
	const api = { accountId: env.credentials.accountId, apiToken: env.credentials.apiToken, fetch: env.cf.cloudflareApi }
	const issuer = managedValue(run.managedEnvironment, FABRIKA_IAM_ISSUER) ?? ''
	const own: OwnScripts = { application: applicationScriptName(env), proxy: bounds.proxy }
	const owner = { issuer, self: { app: run.appId, env: run.env }, installation: bounds.installation }
	const state = { namespace: stateNamespace, env: runRemoteEnv(run) }
	const marked = await assertWorkersOwned(api, owner, own, state, run.signal)
	assertObjectsKept(marked, run.approved?.objectJurisdiction, run.approved?.objectsMovedFrom)
	const proxied = own.proxy === null ? undefined : marked.get(own.proxy)
	if (proxied !== undefined) await assertApplicationWorkerKept(api, owner, own.application, proxied, run.signal)
	await assertNoForeignReferences(env.foreignReads, env.references, scripts, bounds)
	// The files bucket the platform gives a contract application is named by Control's pointer, which records it, and a
	// relocated one Control created itself. An application without a contract has none, so its own bucket of that name is checked.
	const filesBucket = `r2_bucket:${filesBucketName(run.appId, run.filesLocation ?? null)}`
	const platformOwned = new Set(bounds.application === null ? [] : [filesBucket])
	await assertResourcesOwned(api, { resources: env.resources, state, marked, platformOwned }, run.signal)
	if (env.guard === null) return
	const queues = env.references.flatMap((reference) => reference.kind === 'queue' ? [reference.remote] : [])
	const container = bounds.application?.service?.container == null ? null : serviceTarget(env).container
	tell(env, await assertHeldResources(api, { guard: env.guard, resources: env.resources, queues, container, state }, run.signal))
}

/** Fabrika's own component: its stores held to the installation's file, or, without one, no Worker that was held before. */
const assertPlatformJurisdiction = async (env: StepEnv, stateNamespace: string): Promise<void> => {
	const { run, guard } = env
	if (run.dryRun) {
		if (guard !== null) run.log(`  [dry-run] would check that every store it binds lies in \`${guard.setting.jurisdiction}\``)
		return
	}
	assertRunning(run.signal)
	const api = { accountId: env.credentials.accountId, apiToken: env.credentials.apiToken, fetch: env.cf.cloudflareApi }
	if (guard === null) {
		if (env.settingAbsent) await assertSettingKept(api, env.scripts, run.signal)
		return
	}
	const container = env.resources.find((resource) => resource.kind === 'container')?.remote ?? null
	const state = { namespace: stateNamespace, env: runRemoteEnv(run) }
	tell(env, await assertHeldResources(api, { guard, resources: env.resources, queues: [], container, state }, run.signal))
}

const tell = ({ run, notices }: Pick<StepEnv, 'run' | 'notices'>, report: JurisdictionReport): void => {
	for (const line of report.lines) run.log(`  ${line}`)
	notices.push(...report.notices)
}

/**
 * Delete the framework secrets the application Worker holds that this deploy no longer writes, as Zerops removes them,
 * and answer how many it deleted. Each delete creates a deployment of its own, without the deploy's code update delay.
 */
const deleteStaleSecrets = async (env: StepEnv, cwd: string): Promise<number> => {
	const { run, credentials, cf } = env
	if (run.dryRun) {
		run.log(`  [dry-run] would delete the managed secrets this deploy no longer writes in ${cwd}`)
		return 0
	}
	assertRunning(run.signal)
	const listed = await cf.runCommand({
		command: 'wrangler',
		args: ['secret', 'list', '--format', 'json'],
		cwd,
		env: wranglerEnv(credentials),
		signal: run.signal,
	})
	if (listed.exitCode !== 0) throw commandError('wrangler secret list', listed)
	const stale = staleManagedSecrets(parseSecretNames(listed.stdout), env.versionSecrets)
	for (const name of stale) {
		assertRunning(run.signal)
		// A piped stdin keeps wrangler non-interactive, so its confirmation takes its fallback answer.
		const result = await cf.runCommand({
			command: 'wrangler',
			args: ['secret', 'delete', name],
			cwd,
			env: wranglerEnv(credentials),
			stdin: '',
			signal: run.signal,
		})
		if (result.exitCode !== 0) throw commandError(`wrangler secret delete ${name}`, result)
		run.log(`  deleted the managed secret ${name}, which this deploy no longer writes`)
	}
	return stale.length
}

/** Stage the mounts' files beside the application Worker's generated config, where its `assets.directory` points. */
const stageAssets = async (env: StepEnv, assets: NonNullable<StepEnv['spaAssets']>, generatedDir: string): Promise<void> => {
	const mounts = assets.mounts.map((mount) => `${mount.prefix} from ${mount.dir}`).join(', ')
	if (env.run.dryRun) {
		env.run.log(`  [dry-run] would stage the SPA files into ${SPA_ASSETS_DIRECTORY}: ${mounts}`)
		return
	}
	assertRunning(env.run.signal)
	const staged = await stageSpaAssets(assets.mounts, assets.root, generatedDir)
	env.run.log(`  staged ${staged} SPA files into ${SPA_ASSETS_DIRECTORY}: ${mounts}`)
}

/**
 * The secrets stored for the environment that `fabrika.config.ts` does not name in `pipeline.secrets`, by name. The deploy
 * writes only declared ones, so these never reach the Worker; the run log says so, as an author would otherwise wonder.
 */
export const undeclaredSecrets = (config: CloudflareAppConfig, run: Pick<CloudflareDeployRun, 'secrets'>): string[] => {
	const declared = new Set(config.pipeline?.secrets ?? [])
	return Object.keys(run.secrets).filter((name) => !declared.has(name)).sort()
}

/**
 * What `deploy-worker` checks of the generated configs and the bundle before its first upload, none of which depends on
 * the database or on the Hyperdrive config's id: the configs oblaka wrote (not the generation checked before the run: a
 * stateful binding can emit differently twice), the declared buckets, the references to Workers outside the
 * application, a prebuilt bundle's configs, the Worker the secrets belong to and, unless `literalAssets` is false, the
 * assets directories. `provision-database` runs it before its migration too; the application's SPA assets are staged
 * only in `deploy-worker`, so there (`stagedAssetsPending`) their directory is left to that step's own check.
 */
const assertDeployable = async (
	env: StepEnv,
	options: { readonly stagedAssetsPending: boolean; readonly literalAssets?: boolean },
): Promise<void> => {
	const { run, worker, dir } = env
	const configs = env.generatedConfigs
	assertGeneratedConfigs(configs, env.bounds)
	if (env.guard !== null) assertHeldGeneration(configs, env.resources, env.guard)
	if (env.platformResources === 'refuse') assertDeclaredBuckets(configs, env.resources)
	if (env.platformResources === 'refuse' && !run.dryRun) {
		assertRunning(run.signal)
		await assertNoForeignReferences(env.foreignReads, nameReferences(configs, env.bounds), ownScripts(env), env.bounds)
	}
	if (configs.length === 0) return
	const application = `${runRemoteEnv(run)}-${applicationWorker(worker).options.name}`
	// Every config before the first upload, so a refused one leaves nothing half deployed.
	const prebuilt = env.prebuilt
	if (prebuilt !== null) {
		for (const generated of configs) {
			assertPrebuiltConfig(generated, dirname(resolve(dir, generated.path)), generated.config.name === application, prebuilt.main)
		}
	}
	// Only the config's own Worker gets the secrets and the delay: without it, both would be dropped without a word.
	const carries = Object.keys(env.versionSecrets).length > 0 || env.codeUpdateDelay !== null
	if (carries && !configs.some((generated) => generated.config.name === application)) {
		throw new Error(`cloudflare: no generated config is the Worker \`${application}\` its secrets and code update delay belong to`)
	}
	if (options.literalAssets === false || env.platformResources !== 'refuse') return
	for (const generated of configs) {
		const staged = generated.config.name === application && env.spaAssets !== null && env.prebuilt === null
		if (staged && options.stagedAssetsPending) continue
		await assertLiteralAssets(generated, dirname(resolve(dir, generated.path)))
	}
}

const runStep = async (spec: CloudflareStep, env: StepEnv): Promise<void> => {
	const { config, run, credentials, worker, dir, cf } = env
	const { signal, dryRun } = run

	switch (spec.kind) {
		case 'build': {
			const build = config.pipeline?.build
			if (build !== undefined && dryRun) {
				run.log(`  [dry-run] would run build: \`${build}\` in ${dir}`)
			} else if (build !== undefined) {
				assertRunning(signal)
				const withheld = withheldFromBuild(env.database?.declared ?? null)
				const result = await cf.runCommand({
					command: 'sh',
					args: ['-c', build],
					cwd: dir,
					env: buildEnvironment(run, withheld),
					omitEnv: withheld,
					signal,
				})
				if (result.exitCode !== 0) throw commandError(`build (\`${build}\`)`, result)
			}
			return
		}
		case 'check': {
			if (env.checks === null) throw new Error('check: the deploy checks only an application deploy Control approved')
			await runChecks(env.checks, { approved: run.approved, dryRun: run.dryRun, log: run.log, signal: run.signal }, cf)
			return
		}
		case 'provision-resources': {
			// Before any resource or migration: an application takes over no Worker of another application or installation or
			// outside Fabrika, and no hostname another Worker or a DNS record holds.
			if (env.platformResources === 'refuse') {
				await assertOwnedWorkersAndResources(env, stateNamespace(config, run))
				await assertAccountTakesRelease(env)
				await assertOwnedDomain(env)
			} else {
				await assertPlatformJurisdiction(env, stateNamespace(config, run))
			}
			assertRunning(signal)
			const result = await cf.provision({
				definition: worker,
				accountId: credentials.accountId,
				apiToken: credentials.apiToken,
				env: runRemoteEnv(run),
				cwd: dir,
				stateNamespace: stateNamespace(config, run),
				dryRun,
			})
			env.generatedConfigs = result.wranglerConfigs
			if (!dryRun) {
				const api = { accountId: credentials.accountId, apiToken: credentials.apiToken, fetch: cf.cloudflareApi }
				const queues = env.resources.flatMap((resource) => resource.kind === 'queue' ? [resource.remote] : [])
				await awaitQueuesListed(api, queues, signal, run.log)
			}
			const names = result.wranglerConfigs.map((item) => item.config.name ?? '(unnamed)').join(', ')
			run.log(dryRun ? `  [dry-run] provisioned (plan-only): ${names}` : `  provisioned: ${names}`)
			return
		}
		case 'migrate': {
			const binding = spec.id.slice('migrate:'.length)
			const database = findMigratableDatabases(worker).find((item) => item.binding === binding)
			if (database === undefined) throw new Error(`migrate: no migratable D1 database for binding \`${binding}\``)
			const commandBinding = migrationBinding(database.binding)
			const migrationDir = databaseOwnerDir(worker, database.binding, dir)
			if (dryRun) {
				run.log(`  [dry-run] would run: wrangler d1 migrations apply ${commandBinding} --remote in ${migrationDir}`)
				return
			}
			assertRunning(signal)
			const result = await cf.runCommand({
				command: 'wrangler',
				args: ['d1', 'migrations', 'apply', commandBinding, '--remote'],
				cwd: migrationDir,
				env: wranglerEnv(credentials),
				signal,
			})
			if (result.exitCode !== 0) throw commandError(`wrangler d1 migrations apply ${commandBinding}`, result)
			return
		}
		case 'provision-database': {
			const database = env.database
			if (database === null) throw new Error('provision-database: the environment runs on no Postgres database')
			// A migration cannot be taken back: every check `deploy-worker` makes of the configs and the bundle alone runs here
			// first, so a deploy that would be refused there migrates nothing and writes no Hyperdrive config.
			await assertDeployable(env, { stagedAssetsPending: true })
			const written = await provisionDatabase({
				appId: run.appId,
				env: run.env,
				roleScope: runRemoteEnv(run),
				...(database.installation === undefined ? {} : { installation: database.installation }),
				name: database.runtime.name,
				secret: database.declared.provisioningSecret,
				provisioningUrl: run.databaseProvisioningUrl,
				migrations: database.migrations,
				contract: database.contract,
				api: { accountId: credentials.accountId, apiToken: credentials.apiToken, fetch: cf.cloudflareApi },
				provisioner: cf.databaseProvisioner ?? platformDatabaseProvisioner,
				dryRun,
				signal,
				log: run.log,
			})
			if (written === null) return
			database.runtime.hyperdrive.id = written.id
			database.written.runtimeRole = written.runtimeRole
			database.written.moved = written.moved
			await withHyperdriveId(env, written.id)
			return
		}
		case 'retire-database-role': {
			const database = env.database
			if (database === null) throw new Error('retire-database-role: the environment runs on no Postgres database')
			const notice = await retireDatabaseStandby({
				appId: run.appId,
				roleScope: runRemoteEnv(run),
				secret: database.declared.provisioningSecret,
				provisioningUrl: run.databaseProvisioningUrl,
				written: database.written,
				provisioner: cf.databaseProvisioner ?? platformDatabaseProvisioner,
				dryRun,
				signal,
				log: run.log,
			})
			if (notice !== null) env.notices.push(notice)
			return
		}
		case 'deploy-worker': {
			if (!dryRun && env.database !== null && env.database.runtime.hyperdrive.id === null) {
				throw new Error('deploy-worker: no Hyperdrive config was written for the database; `provision-database` runs first')
			}
			for (const name of undeclaredSecrets(config, run)) {
				run.log(`  the secret ${name} is stored for this environment but not named in pipeline.secrets, so the Worker does not get it`)
			}
			const configs = env.generatedConfigs
			await assertDeployable(env, { stagedAssetsPending: false, literalAssets: false })
			if (configs.length === 0) {
				await wranglerDeploy(env, dir, env.versionSecrets, env.prebuilt !== null, env.codeUpdateDelay)
				return
			}
			const application = `${runRemoteEnv(run)}-${applicationWorker(worker).options.name}`
			let applicationDir: string | undefined
			for (const generated of deployOrder(configs)) {
				const generatedDir = dirname(resolve(dir, generated.path))
				const isApplication = generated.config.name === application
				// The checkout's build has written the mounts' directories; the walk below checks the staged copy. A prebuilt
				// application's build staged them in the sandbox, and the runner copied them file by file.
				if (isApplication && env.spaAssets !== null && env.prebuilt === null) await stageAssets(env, env.spaAssets, generatedDir)
				// The checkout's own build step has run by now, so this is the last moment the tree is still ours to check.
				if (env.platformResources === 'refuse') await assertLiteralAssets(generated, generatedDir)
				await wranglerDeploy(
					env,
					generatedDir,
					isApplication ? env.versionSecrets : {},
					isApplication && env.prebuilt !== null,
					isApplication ? env.codeUpdateDelay : null,
				)
				if (isApplication) applicationDir = generatedDir
			}
			// Swept only once every Worker is deployed: a failed sweep must not leave the new application behind the old proxy.
			// A platform component's own secrets carry framework names (IAM's mail transport), so only an application's are swept.
			if (applicationDir === undefined || env.platformResources !== 'refuse') return
			await deleteRemovedService(env)
			if (await deleteStaleSecrets(env, applicationDir) === 0) return
			// `wrangler deploy` keeps every secret its file does not name, so a delete cannot ride in the upload. Deployed
			// again, the application's last deployment carries the delay Control waits for, not Cloudflare's default.
			run.log('  deploying the application Worker again, so its last deployment names its code update delay')
			await wranglerDeploy(env, applicationDir, env.versionSecrets, env.prebuilt !== null, env.codeUpdateDelay)
			return
		}
		case 'reconcile-schema': {
			const schema = env.schema
			if (schema === null) return
			const returnOrigins = run.returnOrigins !== undefined && run.returnOrigins.length > 0 ? run.returnOrigins : undefined
			if (dryRun) {
				run.log(
					env.platformResources === 'allow'
						? `  [dry-run] would reconcile the authz schema for \`${config.id}\` with IAM`
						: `  [dry-run] would report the authz schema for \`${config.id}\` to the control plane`,
				)
				if (returnOrigins !== undefined) {
					run.log(`  [dry-run] would register return origins for \`${config.id}\`: ${returnOrigins.join(', ')}`)
				}
				return
			}
			assertRunning(signal)
			// The installation deploying its own component holds IAM's provisioning key and registers the schema itself.
			if (env.platformResources === 'allow') {
				if (env.platformIam === undefined) {
					throw new Error('reconcile-schema: a platform deploy registers its schema with IAM; set FABRIKA_IAM_ISSUER and FABRIKA_IAM_PROVISIONING_KEY')
				}
				await env.reconcileSchema({
					url: env.platformIam.url,
					app: config.id,
					schema,
					...(returnOrigins === undefined ? {} : { returnOrigins }),
					adminKey: env.platformIam.adminKey,
					signal,
				})
				return
			}
			// The reconcile itself happens in the CONTROL plane, which holds IAM's admin key; this
			// container runs the checkout's own code and never sees it (ADR-0022).
			await cf.writeOutcome({ iamReconcile: { app: config.id, schemaJson: JSON.stringify(schema) } })
			return
		}
	}
}

type CloudflareCredentials = Pick<CloudflareDeployerOptions, 'accountId' | 'apiToken'>

export interface CloudflareDeployerOptions {
	readonly accountId: string
	readonly apiToken: string
	readonly collaborators?: CloudflareCollaborators
	/**
	 * `refuse` (the default) rejects a config that names one of fabrika's own resources. Only the
	 * operator deploying fabrika itself passes `allow`; a checkout is never trusted with it.
	 */
	readonly platformResources?: 'refuse' | 'allow'
	/** Where a platform deploy (`allow`) registers a component's schema. Never set for an application deploy. */
	readonly platformIam?: PlatformIamTarget
	/** What the installation's `data-jurisdiction.json` states, for a platform deploy (`allow`) only; absent, it has none. */
	readonly dataJurisdiction?: DataJurisdictionSetting
	/** Replaces the HTTP reconcile with IAM (tests). */
	readonly reconcileSchema?: SchemaReconciler
	/**
	 * The application was built in the build sandbox (ADR-0086), and the config is the one its manifest describes: the
	 * Worker's `main` is the bundle at `main` (absolute), which the deploy uploads with `wrangler deploy --no-bundle`. There
	 * is no build or check step, and the SPA files are already staged. Only an application deploy (`refuse`) takes it.
	 * `postgres` is where the build copied a Postgres environment's migrations.
	 */
	readonly prebuilt?: { readonly main: string; readonly postgres?: PrebuiltMigrations }
	/**
	 * How late, in seconds, a platform component's own Worker lets its Durable Objects take up a deploy's code (the runner:
	 * `RUNNER_ROLLOUT_GRACE_S`). Absent, the deployment takes wrangler's default (deferred 300 s in 4.170). Only a platform deploy (`allow`) takes
	 * it: an application Worker always deploys at `APPLICATION_CODE_UPDATE_DELAY_S`.
	 */
	readonly codeUpdateDelay?: number
}

/** IAM's origin and the installation's provisioning key, as the installation's own deploy holds them. */
export interface PlatformIamTarget {
	readonly url: string
	readonly adminKey: string
}

export interface CloudflareDeployRun {
	readonly appId: string
	readonly env: string
	/**
	 * The installation's resource-name prefix (`NAME_PREFIX_ENV`), as Control or the installation's deploy names it: every
	 * remote name is `<prefix><env>-<name>` and the state namespace `<prefix><namespace>`. Absent, none.
	 */
	readonly namePrefix?: string
	readonly domain?: string
	/** The environment's cross-origin list from Control's registry (ADR-0022); the proxy Worker's manifest entry lists it. */
	readonly crossOrigins?: readonly string[]
	/** The clients the environment serves its MCP tools to, from Control's registry (ADR-0109); absent, none. */
	readonly mcp?: 'cli'
	/** The origin of the environment's Operations ingest, from Control; the proxy Worker's `connect-src` admits it. */
	readonly operationsOrigin?: string
	/** Every origin IAM may hand this environment a session at, registered under `<app>@<env>`. */
	readonly returnOrigins?: readonly string[]
	readonly cwd: string
	readonly configPath: string
	readonly stateNamespace?: string
	readonly secrets: Readonly<Record<string, string>>
	readonly vars: Readonly<Record<string, string>>
	/** Platform-owned runtime configuration, separate from operator-managed application vars. */
	readonly managedEnvironment: ProviderManagedEnvironment
	/**
	 * The contract Control approved for this run (ADR-0050), with the digest the application's release computes. Absent
	 * outside Control (a local deploy), the deployer reads `fabrika.contract.ts` from the checkout, as Control does.
	 */
	readonly approved?: RunnerApprovedAccess
	/** Every Cloudflare deployment of the installation in Control's registry; a name of another application is refused. */
	readonly installationApps?: readonly AppEnvironment[]
	/** The custom state namespace of each deployment Control records one for, by its name before the installation's prefix. */
	readonly stateNamespaces?: readonly StateNamespaceOwner[]
	/**
	 * IAM's Worker by its remote name, as Control names the installation's; the application and its proxy bind it whatever
	 * env they deploy in. Absent (a local deploy, an older Control), they bind `${env}-propustka-worker`.
	 */
	readonly iamService?: string
	/**
	 * The installation's trace head sampling rate, as Control names it: the platform writes `observability.traces` on the
	 * application Worker and its proxy, over an authored one. Absent (a local deploy, an older Control, the variable
	 * unset), neither gets `traces`, which Cloudflare reads as off.
	 */
	readonly traceSampling?: number
	/**
	 * The installation's R2 location hint, as Control names it: the files bucket is created near it. oblaka applies it
	 * only when it creates the bucket, so an existing bucket stays where it is. Absent (a local deploy, an older Control,
	 * the variable unset), R2 places a new bucket itself.
	 */
	readonly locationHint?: LocationHint
	/**
	 * The installation's file retention in days, as Control names it: written on a release that runs in the object as
	 * `FABRIKA_FILE_RETENTION_DAYS`. Absent (a local deploy), the framework's default.
	 */
	readonly fileRetentionDays?: number
	/** The serving object and the listed objects Control records (ADR-0070 §9); absent, `application` and `rehearsal`. */
	readonly applicationObjects?: ApplicationObjects
	/** A restore's deploy, whose version verifies a dump: a release without `sizesVerifySteps` gets `VERIFY_CPU_MS`. */
	readonly verifiesDump?: true
	/**
	 * A Postgres environment's provisioning URL, read from the application secret its config names
	 * (`database.provisioningSecret`) through the run's values, never declared for the Worker. A credential: only
	 * `provision-database` connects with it, and nothing logs it.
	 */
	readonly databaseProvisioningUrl?: string
	/**
	 * Where a relocation moved the files bucket, as Control records it (ADR-0070 §12): the application Worker binds
	 * `<env>-<app>-files-<location>`. Absent (a local deploy, an environment never relocated), the bucket it was created with.
	 */
	readonly filesLocation?: FilesLocation
	readonly dryRun: boolean
	readonly signal: AbortSignal
	readonly log: (line: string) => void
}

export interface CloudflareDeployResult {
	readonly appId: string
	readonly env: string
	readonly status: 'succeeded' | 'failed'
	readonly steps: readonly DeployStepResult[]
	/**
	 * What needs the operator although the run went on: a rotation of the database credential that a later deploy, or
	 * a statement by hand, finishes, or the warning of a step that never fails the run. The executor prints them after
	 * the steps on stderr, so the run's log in the console and `fabrika control runs log` end with them.
	 */
	readonly notices?: readonly string[]
}

const servedContract = async (
	cf: CloudflareCollaborators,
	cwd: string,
	approved: RunnerApprovedAccess | undefined,
): Promise<ServedContract | null> => {
	if (approved !== undefined) return { contract: approved.contract, digest: approved.contractDigest }
	const read = await cf.readContract(cwd)
	return read === null ? null : { contract: read, digest: contractDigest(read) }
}

/**
 * The database an application deploy runs on: the config's `database`, read once and validated (checkout code), which must
 * agree with what Control approved from its static read in both directions. Postgres needs a contract application on the
 * object runtime and, for a release Control names, `servesPostgresDatabase`; a local deploy runs as this release.
 */
const deploymentDatabase = (config: CloudflareAppConfig, run: CloudflareDeployRun, application: boolean): CloudflarePostgresDatabase | null => {
	const database = configDatabase(config.database, config.pipeline)
	if (run.approved !== undefined && (run.approved.storage === 'postgres') !== (database !== null)) {
		throw new Error(
			database === null
				? 'cloudflare: Control approved Postgres for this environment, and the config this deploy loaded declares no `database`'
				: "cloudflare: the config declares a Postgres `database`, and Control approved none: Control reads it statically from the `fabrika.config.ts` at the application's root",
		)
	}
	if (database === null) return null
	if (!application) throw new Error('cloudflare: only a contract application on its Durable Object runtime runs on Postgres through Hyperdrive')
	const release = run.approved?.framework
	if (run.approved !== undefined && (release === undefined || !servesPostgresDatabase(release))) {
		throw new Error(
			`cloudflare: the application runs on Postgres, which an application on framework ${
				release ?? '(a release Control does not name)'
			} cannot run on Cloudflare; upgrade its framework`,
		)
	}
	return database
}

/** The schema marker's installation (`<installation>/<app>@<env>`): the host of the installation's IAM issuer. */
const markerInstallation = (run: CloudflareDeployRun): string | undefined => {
	const issuer = managedValue(run.managedEnvironment, FABRIKA_IAM_ISSUER)
	if (issuer === null || issuer === undefined) return undefined
	let host = ''
	try {
		host = new URL(issuer).hostname
	} catch {
		host = ''
	}
	// A DNS name is at most 253 characters; the marker's installation component takes as many (`environmentMarker`).
	if (!/^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/.test(host)) {
		throw new Error(`cloudflare: the IAM issuer's host cannot name this installation in the database's environment marker`)
	}
	return host
}

/** Where `provision-database` reads the migrations: the build's copy, or a local deploy's checkout at the application's release. */
const databaseMigrations = async (
	prebuilt: CloudflareDeployerOptions['prebuilt'],
	appDir: string,
	cf: CloudflareCollaborators,
): Promise<DatabaseMigrations> => {
	if (prebuilt !== undefined) {
		if (prebuilt.postgres === undefined) throw new Error("cloudflare: the build's output carries no migrations for the Postgres database")
		return { app: prebuilt.postgres.app, framework: prebuilt.postgres.framework }
	}
	const framework = await (cf.frameworkMigrations ?? readFrameworkPostgresMigrations)(appDir)
	return { app: { directory: resolve(appDir, APPLICATION_MIGRATIONS_DIR) }, framework: { migrations: framework } }
}

/** The setting a deploy is held to; null for an installation that states none, or ended it. */
const jurisdictionGuard = (setting: DataJurisdictionSetting | undefined): JurisdictionGuard | null =>
	setting === undefined || setting.jurisdiction === null
		? null
		: { setting: { jurisdiction: setting.jurisdiction, exceptions: setting.exceptions }, now: new Date() }

export const createCloudflareDeployer = (options: CloudflareDeployerOptions) => async (run: CloudflareDeployRun): Promise<CloudflareDeployResult> => {
	const cf = options.collaborators ?? defaultCloudflareCollaborators
	const loaded = await cf.loadConfig(run.cwd, run.configPath)
	if (loaded.config.id !== run.appId) {
		throw new Error(`Cloudflare config declares app "${loaded.config.id}", expected "${run.appId}"`)
	}
	const platformResources = options.platformResources ?? 'refuse'
	if (options.dataJurisdiction !== undefined && platformResources === 'refuse') {
		throw new Error('cloudflare: an application gets the data jurisdiction from Control, with the access it approved')
	}
	// Every remote name derives from it, so a malformed one stops the deploy before any name is.
	if (!isNamePrefix(namePrefixOf(run))) throw new Error(`cloudflare: \`${namePrefixOf(run)}\` is not a resource-name prefix`)
	// Before the declared values are read: a local deploy finds the account token under its name in the environment.
	if (platformResources === 'refuse' && run.approved === undefined) {
		assertNoAccountToken({ secrets: loaded.config.pipeline?.secrets ?? [], vars: loaded.config.pipeline?.vars ?? [] })
	}
	assertDeclaredSecrets(loaded.config, run, platformResources)
	const served = await servedContract(cf, loaded.cwd, run.approved)
	const contract = served?.contract ?? null
	// Fabrika's own components (`allow`) are its trusted installation path; an application needs a contract.
	if (platformResources === 'refuse' && served === null) {
		throw new Error('cloudflare: the checkout has no `fabrika.contract.ts`; Fabrika deploys an application only with a contract')
	}
	// A local deploy reads the contract with this release and runs it in the object, so it is gated as this release is.
	const framework = run.approved === undefined ? undefined : run.approved.framework
	// A private service runs only on a release Control names: a local deploy writes no container (ADR-0097).
	const gates = run.approved === undefined
		? { capsSegments: true, servesSql: true, servesServices: false }
		: {
			capsSegments: framework !== undefined && capsJobSegments(framework),
			servesSql: framework !== undefined && servesRawSql(framework),
			servesServices: framework !== undefined && servesServices(framework),
		}
	if (platformResources === 'refuse' && contract !== null) assertCloudflareContract(contract, gates)
	// An older release's entry exports no object, and a Control older than the runner names no release (ADR-0062).
	const objectRuntime = run.approved === undefined || (run.approved.framework !== undefined && runsInObject(run.approved.framework))
	const database = deploymentDatabase(loaded.config, run, platformResources === 'refuse' && contract !== null && objectRuntime)
	// ADR-0098 rule 8: the platform migrates the Postgres it provisions, so no contract owns it.
	if (database !== null && contract?.database === 'owned') {
		throw new Error('cloudflare: the contract owns its database (`database: owned`), which an application on Postgres through Hyperdrive cannot run')
	}
	const guard = jurisdictionGuard(platformResources === 'allow' ? options.dataJurisdiction : run.approved?.dataJurisdiction)
	const placedObjects = platformResources === 'allow' ? null : assertObjectJurisdiction({
		guard,
		self: { app: run.appId, env: run.env },
		recorded: run.approved?.objectJurisdiction,
		release: framework,
		postgres: database !== null,
	})
	// A private service is not served beside Postgres (ADR-0065 §10).
	const [service] = Object.keys(contract?.services ?? {})
	if (database !== null && service !== undefined) {
		throw new Error(`cloudflare: the contract declares the private service \`${service}\`, which an environment on Postgres does not run yet`)
	}
	// Read once, before `resources()` runs the checkout's code again: nothing below reads the config's schema.
	const schema = configSchema(loaded.config)
	assertContractSchema(schema, contract, platformResources)
	const authored = runnerWorkerGraph(loaded.config.resources({ env: run.env, domain: run.domain }))
	if (database !== null) assertSwitchableName(run, applicationWorker(authored).options.name)
	// Only a release Control named pins the entry or serves ops; a local deploy names none and keeps its authored `main`.
	const release = run.approved?.framework
	// A Postgres environment has no ops channel (ADR-0065 §10); its migrations run in `provision-database`, before the Worker deploys.
	const opsRelease = release !== undefined && servesOps(release) && database === null
	// Fabrika's own components compose their own proxies; every application gets the platform's. Without a domain no
	// Custom Domain carries the ops channel, so the proxy gets no ops row (ADR-0069).
	const proxied = platformResources === 'refuse' && served !== null
		? platformProxied(authored, served, run, opsRelease && run.domain !== undefined)
		: authored
	if (platformResources === 'refuse') assertNoFrameworkVariables(loaded.config, applicationWorker(proxied), run)
	const connectors = platformResources === 'refuse' ? connectorBindings(contract) : {}
	if (options.prebuilt !== undefined && platformResources !== 'refuse') throw new Error('cloudflare: only an application deploy is prebuilt')
	if (options.codeUpdateDelay !== undefined && platformResources === 'refuse') {
		throw new Error("cloudflare: an application Worker deploys at the platform's code update delay")
	}
	// A prebuilt Worker runs its bundle, whose source the build regenerated from the generated entry in the sandbox.
	const pinnedEntry = options.prebuilt === undefined ? resolve(loaded.cwd, GENERATED_ENTRY_FILE) : options.prebuilt.main
	const entry = release !== undefined && pinsGeneratedEntry(release) ? pinnedEntry : null
	const alarms = release !== undefined && servesAlarms(release)
	const version = release !== undefined && recordsMigrationBookmark(release)
	const services = release !== undefined && servesServices(release)
	const longVerify = run.verifiesDump === true && opsRelease && !sizesVerifySteps(release)
	const live = release !== undefined && servesLive(release)
	const databaseRuntime: DatabaseRuntime | null = database === null
		? null
		: { name: hyperdriveConfigName(namePrefixOf(run), { app: run.appId, env: run.env }), hyperdrive: { id: null } }
	const runtime = platformResources === 'refuse' && contract !== null && objectRuntime
		? {
			...applicationRuntime(run, contract, entry, alarms, version, services, guard, live),
			database: databaseRuntime,
			...(longVerify ? { cpuMs: VERIFY_CPU_MS } : {}),
		}
		: null
	const managed = withManagedEnvironment(loaded.config, proxied, run, contractEnvironment(run.managedEnvironment, served, database !== null))
	const identified = platformResources === 'refuse'
		? withIamIdentity(managed.worker, appEnvironmentId(run.appId, run.env), run.iamService)
		: managed.worker
	const connected = withConnectorBindings(identified, connectors)
	// An application Worker that declares its own `assets` keeps them; otherwise the platform stages the mounts' files.
	const mounts = runtime !== null && contract !== null ? assetMounts(contract) : []
	const spaAssets = mounts.length > 0 && applicationWorker(connected).options.assets === undefined ? { mounts, root: loaded.cwd } : null
	const composed = runtime === null ? connected : withApplicationRuntime(connected, run, runtime, opsRelease, spaAssets !== null)
	const observed = platformResources === 'refuse' ? withObservability(withoutProcessEnvironment(composed), run.traceSampling) : composed
	const held = guard === null ? observed : heldGraph(observed, runRemoteEnv(run), guard)
	const worker = options.dataJurisdiction === undefined ? held : markedGraph(held, options.dataJurisdiction.jurisdiction)
	if (database !== null) {
		// Refused before any step, as a declared secret without a value is (`assertDeclaredSecrets`).
		if (!run.dryRun && (run.databaseProvisioningUrl === undefined || run.databaseProvisioningUrl === '')) {
			throw new Error(
				`cloudflare: the application secret \`${database.provisioningSecret}\` (\`database.provisioningSecret\`) is not set for environment \`${run.env}\`; set it in the console before deploying`,
			)
		}
		const application = applicationWorker(worker)
		assertProvisioningCredentialKept({
			secret: database.provisioningSecret,
			provisioningUrl: run.databaseProvisioningUrl,
			secrets: run.secrets,
			vars: run.vars,
			workerVars: application.options.vars ?? {},
			bindings: Object.keys(application.options.bindings ?? {}),
		})
	}
	const dir = workerDir(loaded.config, loaded.cwd)
	const bounds: DeploymentBounds = {
		env: run.env,
		namePrefix: namePrefixOf(run),
		stateNamespace: stateNamespace(loaded.config, run),
		stateNamespaces: (run.stateNamespaces ?? []).map((owner) => ({ app: owner.app, namespace: `${namePrefixOf(run)}${owner.namespace}` })),
		...(run.domain === undefined ? {} : { domain: run.domain }),
		cwd: dir,
		platformResources,
		iamAppId: appEnvironmentId(run.appId, run.env),
		installation: run.installationApps ?? [],
		...(run.iamService === undefined ? {} : { iamService: run.iamService }),
		proxy: proxied === authored ? null : proxyScriptName(run.appId, runRemoteEnv(run)),
		connectors: Object.fromEntries(Object.entries(connectors).map(([binding, owner]) => [binding, remoteName(runRemoteEnv(run), owner)])),
		frameworkVariables: {
			application: frameworkValues(applicationWorker(worker).options.vars),
			proxy: proxied === authored ? null : frameworkValues(worker.options.vars),
		},
		proxyManifest: proxied === authored ? null : (worker.options.define?.[PROXY_MANIFEST_DEFINE] ?? null),
		application: runtime,
	}
	// The name before the prefix: a platform namespace is refused whatever installation the run belongs to.
	assertStateNamespace(baseStateNamespace(loaded.config, run), platformResources)
	const generation = await generateWranglerConfigs(worker, runRemoteEnv(run))
	assertGeneration(generation, bounds)
	const heldGeneration = guard === null ? null : assertHeldGeneration(generation.configs, generation.resources, guard)
	const env: StepEnv = {
		config: loaded.config,
		schema,
		run,
		credentials: { accountId: options.accountId, apiToken: options.apiToken },
		worker,
		dir,
		cf,
		platformResources,
		platformIam: options.platformIam,
		reconcileSchema: options.reconcileSchema ?? defaultReconcileSchema,
		bounds,
		guard,
		settingAbsent: platformResources === 'allow' && options.dataJurisdiction === undefined,
		scripts: generation.configs.flatMap(({ config }) => config.name === undefined ? [] : [config.name]),
		versionSecrets: versionSecrets(managed.secrets, loaded.config, run),
		// A local deploy and fabrika's own components are not checked: only a run Control approved names a checker. A
		// prebuilt application was checked in the build sandbox, which ran the same checks.
		checks: platformResources === 'refuse' && run.approved !== undefined && options.prebuilt === undefined
			? {
				cwd: loaded.cwd,
				config: basename(resolve(run.cwd, run.configPath)),
				root: resolve(run.cwd),
				regeneratesEntry: runtime !== null && runtime.entry !== null,
				tables: Object.keys(run.approved.contract.tables).length > 0,
				postgres: database !== null,
			}
			: null,
		spaAssets,
		prebuilt: options.prebuilt ?? null,
		codeUpdateDelay: platformResources === 'refuse' ? APPLICATION_CODE_UPDATE_DELAY_S : (options.codeUpdateDelay ?? null),
		resources: generation.resources,
		references: platformResources === 'refuse' ? nameReferences(generation.configs, bounds) : [],
		foreignReads: foreignReferenceReads(
			{ accountId: options.accountId, apiToken: options.apiToken, fetch: cf.cloudflareApi },
			managedValue(run.managedEnvironment, FABRIKA_IAM_ISSUER) ?? '',
			run.signal,
		),
		database: databaseRuntime === null || database === null || contract === null
			? null
			: {
				declared: database,
				runtime: databaseRuntime,
				written: { runtimeRole: null, moved: false },
				migrations: await databaseMigrations(options.prebuilt, loaded.cwd, cf),
				contract,
				installation: markerInstallation(run),
			},
		notices: [],
		generatedConfigs: [],
	}
	if (placedObjects !== null) tell(env, placedObjects)
	if (guard !== null && platformResources === 'allow') tell(env, assertHeldMail(applicationWorker(worker).options.vars ?? {}, guard))
	if (heldGeneration !== null) tell(env, heldGeneration)
	const result = await runSteps(buildPlan(loaded.config, worker, env.checks, env.database !== null), run, (step) => runStep(step, env))
	return { appId: run.appId, env: run.env, ...result, ...(env.notices.length === 0 ? {} : { notices: [...env.notices] }) }
}

/** The SPA files `stageLocalAssets` staged for a local run: the mounts it copied, in the order a deploy stages them. */
export interface StagedLocalAssets {
	readonly mounts: readonly AssetMount[]
	readonly files: number
}

/**
 * Stage the contract's SPA and link mounts for a local run, with the code a deploy stages them with: each mount's
 * built directory under `root` into `root/fabrika/assets`, where the generated `wrangler.jsonc` beside the config points
 * its `ASSETS`. Run it before oblaka generates the config (`await` at the top of `oblaka.ts`) and after the SPA build.
 */
export const stageLocalAssets = async (contract: ContractArtifact, root: string): Promise<StagedLocalAssets> => {
	const mounts = assetMounts(contract)
	return { mounts, files: mounts.length === 0 ? 0 : await stageSpaAssets(mounts, root, root) }
}

const sameMounts = (left: readonly AssetMount[], right: readonly AssetMount[]): boolean =>
	left.length === right.length && left.every((mount, index) => mount.prefix === right[index]?.prefix && mount.dir === right[index]?.dir)

/** What `composeLocalApplication` needs: the config, the contract it serves, and the IAM a local run reaches. */
export interface LocalApplicationOptions {
	readonly config: CloudflareAppConfig
	readonly contract: ContractArtifact
	/** What `stageLocalAssets` staged; required when the contract has an SPA or link mount and the Worker no `assets`. */
	readonly assets?: StagedLocalAssets
	/** IAM's origin, the issuer of the local run's tokens. */
	readonly iamOrigin: string
	readonly env: string
	readonly domain?: string
	/**
	 * The key of every job, webhook and public procedure by its variable (`issueLocalWorkloadKeys`), which Control
	 * writes into a deploy. Without it the run supplies them itself (`.dev.vars`), or the application does not boot.
	 * They are written as plain vars, like the proxy secret, so the generated config must stay out of version control.
	 */
	readonly workloadKeys?: Readonly<Record<string, string>>
}

/** The local run's workload keys: exactly the contract's variables, each a `px_` key. */
const localWorkloadKeys = (contract: ContractArtifact, keys: Readonly<Record<string, string>> | undefined): Readonly<Record<string, string>> => {
	if (keys === undefined) return {}
	const expected = localWorkloadKeyVariables(contract)
	const missing = expected.filter((name) => keys[name] === undefined)
	const unknown = Object.keys(keys).filter((name) => !expected.includes(name)).sort()
	if (missing.length > 0 || unknown.length > 0) {
		const named = [...missing.map((name) => `missing ${name}`), ...unknown.map((name) => `${name} names no workload of the contract`)]
		throw new Error(`composeLocalApplication: \`workloadKeys\` must hold the key of every workload: ${named.join(', ')}`)
	}
	const malformed = expected.filter((name) => !(keys[name] ?? '').startsWith(API_KEY_PREFIX))
	if (malformed.length > 0) throw new Error(`composeLocalApplication: ${malformed.join(', ')} is not a ${API_KEY_PREFIX} key`)
	return keys
}

/**
 * The proxy Worker of a local run with its manifest as the `FABRIKA_PROXY_MANIFEST_JSON` variable instead of a baked
 * `define`, which Lopata does not apply; an unbaked proxy Worker reads the variable. Locally no 5 KB cap applies.
 */
const withManifestVariable = (proxy: Worker): Worker => {
	const manifest = proxyManifestJson(proxy)
	if (manifest === null) throw new Error('composeLocalApplication: the proxy Worker carries no manifest')
	const { define: _baked, ...options } = proxy.options
	return new Worker({ ...options, vars: { ...options.vars, [FABRIKA_PROXY_MANIFEST_JSON]: manifest } })
}

/**
 * The proxy Worker and the application Worker of a local run (`oblaka.ts`, lopata), composed by the code a deploy runs:
 * the platform's proxy over the contract's endpoint table, and the application's object, files bucket and repair tick,
 * as a release that serves alarms gets them. No deploy takes it. With no Control to write them, the framework values
 * come from here, and the proxy secret, which a deploy uploads as a Worker secret, is drawn anew on each call and
 * written as a variable into the ignored `wrangler.jsonc`, with the workload keys it is given. The proxy's manifest is a
 * variable, not the deploy's baked `define`.
 */
export const composeLocalApplication = (options: LocalApplicationOptions): Worker => {
	const { config, contract, env } = options
	const domain = options.domain === undefined ? {} : { domain: options.domain }
	const iamAppId = appEnvironmentId(config.id, env)
	const target: ApplicationTarget = {
		appId: config.id,
		env,
		...domain,
		// A local run serves the tools the contract declares: its data is on the developer's own machine.
		mcp: 'cli',
		vars: {},
		secrets: {},
		managedEnvironment: parseManagedEnvironment({
			[FABRIKA_IAM_ISSUER]: options.iamOrigin,
			[FABRIKA_IAM_APP_ID]: iamAppId,
			[FABRIKA_PROXY_SECRET]: `${crypto.randomUUID()}${crypto.randomUUID()}`.replaceAll('-', ''),
			...localWorkloadKeys(contract, options.workloadKeys),
		}),
	}
	// The local run reads the contract with this release and binds the service as a deploy does; Lopata starts no instance.
	assertCloudflareContract(contract, { capsSegments: true, servesSql: true, servesServices: true })
	const [service] = Object.keys(contract.services ?? {})
	if (service !== undefined) {
		console.info(
			`composeLocalApplication: the private service \`${service}\` does not start locally: Lopata's container cannot run it without network, so its calls answer unavailable (ADR-0097)`,
		)
	}
	assertContractSchema(configSchema(config), contract, 'refuse')
	const served: ServedContract = { contract, digest: contractDigest(contract) }
	const proxied = platformProxied(config.resources({ env, ...domain }), served, target, false)
	assertNoFrameworkVariables(config, applicationWorker(proxied), target)
	const managed = withManagedEnvironment(config, proxied, target, contractEnvironment(target.managedEnvironment, served, false))
	const application = applicationWorker(managed.worker)
	const withSecrets = replaceApplicationWorker(
		managed.worker,
		new Worker({ ...application.options, vars: { ...application.options.vars, ...managed.secrets } }),
	)
	const identified = withIamIdentity(withSecrets, iamAppId, undefined)
	const connected = withConnectorBindings(identified, connectorBindings(contract))
	// As a deploy: a Worker that declares its own `assets` keeps them; otherwise the staged mounts are bound as `ASSETS`.
	const mounts = assetMounts(contract)
	const authoredAssets = applicationWorker(connected).options.assets !== undefined
	if (authoredAssets && options.assets !== undefined) {
		throw new Error('composeLocalApplication: the application Worker declares its own `assets`, so nothing is staged; drop `assets`')
	}
	const spaAssets = mounts.length > 0 && !authoredAssets
	if (spaAssets && (options.assets === undefined || !sameMounts(options.assets.mounts, mounts))) {
		throw new Error(
			'composeLocalApplication: the contract serves SPA files; stage them first with `await stageLocalAssets(contract, <application root>)` and pass its result as `assets`',
		)
	}
	const runtime = applicationRuntime(target, contract, null, true, false, true, null, true)
	return withManifestVariable(withApplicationRuntime(connected, target, runtime, false, spaAssets))
}
