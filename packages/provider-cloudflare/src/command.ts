import { type AppEnvironment, type ApplicationObjects, parseAppEnvironmentId, parseManagedEnvironment } from '@fabrika/auth-core'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import { type CloudflareAppConfig, configDatabase } from './authoring'
import type { StateNamespaceOwner } from './bounds'
import { type CloudflareCollaborators, type CommandOutput, defaultCloudflareCollaborators, loadCloudflareConfig } from './collaborators'
import type { DataJurisdictionSetting } from './data-jurisdiction'
import { type FilesLocation, isFilesLocation } from './files-bucket'
import { buildCloudflareBundle, type CloudflareBuildResult, fetchCheckTools, parseBuildValues } from './isolated-build'
import { openPrebuiltApplication, type PrebuiltMigrations } from './isolated-deploy'
import { type CloudflareDeployResult, type CloudflareDeployRun, createCloudflareDeployer, type PlatformIamTarget } from './provider'
import {
	APPLICATION_OBJECTS_ENV,
	applicationObjectsSchema,
	APPROVED_ACCESS_FILE_ENV,
	CROSS_ORIGINS_ENV,
	DEPLOY_VALUES_FILE_ENV,
	FILE_RETENTION_ENV,
	FILES_LOCATION_ENV,
	IAM_SERVICE_ENV,
	INSTALLATION_APPS_ENV,
	isWorkerName,
	LOCATION_HINT_ENV,
	MCP_CLIENTS_ENV,
	OPERATIONS_ORIGIN_ENV,
	parseFileRetention,
	parseLocationHint,
	parseTraceSampling,
	type RunnerApprovedAccess,
	runnerApprovedAccessSchema,
	STATE_NAMESPACES_ENV,
	TRACE_SAMPLING_ENV,
	VERIFIES_DUMP_ENV,
} from './runner-protocol'

const requiredEnvironmentValue = (name: string): string => {
	const value = environmentValue(name)
	if (value === undefined || value === '') {
		throw new Error(`Missing ${name} environment variable`)
	}
	return value
}

/** Where the executor looks up an application-authored name: the runner's values file, or the environment outside a runner. */
export type DeployValueLookup = (name: string) => string | undefined

const declaredValues = (names: readonly string[] | undefined, lookup: DeployValueLookup): Record<string, string> => {
	const values: Record<string, string> = {}
	for (const name of names ?? []) {
		const value = lookup(name)
		if (value !== undefined && value !== '') {
			values[name] = value
		}
	}
	return values
}

const environmentValue = (name: string): string | undefined => process.env[name]

const requiredValues = (names: readonly string[] | undefined, lookup: DeployValueLookup): Record<string, string> => {
	const values: Record<string, string> = {}
	for (const name of names ?? []) {
		const value = lookup(name)
		if (value === undefined || value === '') throw new Error(`Missing ${name} value`)
		values[name] = value
	}
	return values
}

/**
 * Decode `FABRIKA_IAM_RETURN_ORIGINS`, the comma-separated set the installation's workflow hands the
 * platform's own deploy (ADR-0022). Undefined for an absent or empty value, so a deploy with nothing to
 * project leaves IAM's registry alone rather than clearing it. Part of the executor's environment
 * contract, exported for the test that pins it; not part of the package's public surface.
 */
export const parseReturnOrigins = (raw: string | undefined): readonly string[] | undefined => {
	const origins = (raw ?? '').split(',').map((entry) => entry.trim()).filter((entry) => entry !== '')
	return origins.length === 0 ? undefined : origins
}

const installationAppsSchema = z.array(z.string())
const stateNamespacesSchema = z.array(z.object({ deployment: z.string(), namespace: z.string().min(1) }))
const crossOriginsSchema = z.array(z.string())

/**
 * Decode `FABRIKA_CROSS_ORIGINS`, the environment's cross-origin list as the runner writes it. Undefined when absent or
 * empty; anything malformed fails the deploy, and the proxy manifest's own parser judges each origin.
 */
export const parseCrossOrigins = (raw: string | undefined): readonly string[] | undefined => {
	if (raw === undefined || raw === '') return undefined
	let decoded: unknown
	try {
		decoded = JSON.parse(raw)
	} catch {
		throw new Error(`${CROSS_ORIGINS_ENV} is not a JSON array`)
	}
	const origins = crossOriginsSchema.safeParse(decoded)
	if (!origins.success) throw new Error(`${CROSS_ORIGINS_ENV} is not a JSON array of strings`)
	return origins.data.length === 0 ? undefined : origins.data
}

/** Decode `FABRIKA_MCP_CLIENTS` as the runner writes it. Undefined when absent; a value this release does not know fails the deploy. */
export const parseMcpClients = (raw: string | undefined): 'cli' | undefined => {
	if (raw === undefined || raw === '') return undefined
	if (raw !== 'cli') throw new Error(`${MCP_CLIENTS_ENV} names no clients this release knows`)
	return raw
}

/**
 * Decode `FABRIKA_RUNNER_APPLICATION_OBJECTS`, the pointer Control recorded, as the runner writes it. Undefined when
 * absent, and the deployer writes its defaults; anything malformed fails the deploy rather than move ordinary traffic.
 */
export const parseApplicationObjectsEnvironment = (raw: string | undefined): ApplicationObjects | undefined => {
	if (raw === undefined || raw === '') return undefined
	let decoded: unknown
	try {
		decoded = JSON.parse(raw)
	} catch {
		throw new Error(`${APPLICATION_OBJECTS_ENV} is not JSON`)
	}
	const objects = applicationObjectsSchema.safeParse(decoded)
	if (!objects.success) throw new Error(`${APPLICATION_OBJECTS_ENV} is not a serving object and its object list`)
	return objects.data
}

/**
 * Decode `FABRIKA_RUNNER_FILES_LOCATION`, where a relocation moved the files bucket, as the runner writes it. Undefined
 * when absent, and the deployer binds the bucket the environment was created with; anything else fails the deploy rather
 * than bind the wrong bucket.
 */
export const parseFilesLocationEnvironment = (raw: string | undefined): FilesLocation | undefined => {
	if (raw === undefined || raw === '') return undefined
	if (!isFilesLocation(raw)) throw new Error(`${FILES_LOCATION_ENV} is neither an R2 location hint nor a data jurisdiction`)
	return raw
}

/**
 * Decode `FABRIKA_INSTALLATION_APPS`, the Cloudflare deployments Control registered, as the runner writes it.
 * Undefined when absent; anything malformed fails the deploy rather than dropping the refusal it feeds.
 */
export const parseInstallationApps = (raw: string | undefined): readonly AppEnvironment[] | undefined => {
	if (raw === undefined || raw === '') return undefined
	let decoded: unknown
	try {
		decoded = JSON.parse(raw)
	} catch {
		throw new Error(`${INSTALLATION_APPS_ENV} is not a JSON array`)
	}
	const ids = installationAppsSchema.safeParse(decoded)
	if (!ids.success) throw new Error(`${INSTALLATION_APPS_ENV} is not a JSON array of strings`)
	return ids.data.map((id) => {
		const deployment = parseAppEnvironmentId(id)
		if (deployment === null) throw new Error(`${INSTALLATION_APPS_ENV} holds \`${id.slice(0, 80)}\`, which is not \`<app>@<env>\``)
		return deployment
	})
}

/**
 * Decode `FABRIKA_INSTALLATION_STATE_NAMESPACES`, the custom state namespaces of the deployments Control registered, as
 * the runner writes it. Undefined when absent; anything malformed fails the deploy rather than dropping the refusal it feeds.
 */
export const parseStateNamespaces = (raw: string | undefined): readonly StateNamespaceOwner[] | undefined => {
	if (raw === undefined || raw === '') return undefined
	let decoded: unknown
	try {
		decoded = JSON.parse(raw)
	} catch {
		throw new Error(`${STATE_NAMESPACES_ENV} is not a JSON array`)
	}
	const entries = stateNamespacesSchema.safeParse(decoded)
	if (!entries.success) throw new Error(`${STATE_NAMESPACES_ENV} is not a JSON array of \`{ deployment, namespace }\``)
	return entries.data.map(({ deployment, namespace }) => {
		const parsed = parseAppEnvironmentId(deployment)
		if (parsed === null) throw new Error(`${STATE_NAMESPACES_ENV} holds \`${deployment.slice(0, 80)}\`, which is not \`<app>@<env>\``)
		return { app: parsed.app, namespace }
	})
}

/** Decode `FABRIKA_IAM_SERVICE`, IAM's Worker as Control names it. Undefined when absent; a malformed one fails the deploy. */
export const parseIamService = (raw: string | undefined): string | undefined => {
	if (raw === undefined || raw === '') return undefined
	if (!isWorkerName(raw)) throw new Error(`${IAM_SERVICE_ENV} is not a Worker name`)
	return raw
}

/**
 * Read the access Control approved for this run from the file at `FABRIKA_APPROVED_ACCESS_FILE`, as the runner
 * writes it. Undefined when no runner set it (a local deploy); a file that is unreadable or malformed fails the deploy
 * rather than falling back to the checkout.
 */
export const readApprovedAccess = async (path: string | undefined): Promise<RunnerApprovedAccess | undefined> => {
	if (path === undefined || path === '') return undefined
	let decoded: unknown
	try {
		decoded = JSON.parse(await readFile(path, 'utf8'))
	} catch {
		throw new Error(`${APPROVED_ACCESS_FILE_ENV} does not name a readable JSON file`)
	}
	const access = runnerApprovedAccessSchema.safeParse(decoded)
	if (!access.success) throw new Error(`${APPROVED_ACCESS_FILE_ENV} does not hold the access Control approved`)
	return access.data
}

/**
 * The lookup for application-authored names. A runner names its values file in `FABRIKA_DEPLOY_VALUES_FILE`, and then
 * every secret, var and managed value comes from that file alone, never from the process environment; a deploy outside a
 * runner reads them from the environment. A file that is unreadable or malformed fails the deploy. Values never reach
 * an error message.
 */
export const readDeployValues = async (path: string | undefined): Promise<DeployValueLookup> => {
	if (path === undefined || path === '') return environmentValue
	let decoded: unknown
	try {
		decoded = JSON.parse(await readFile(path, 'utf8'))
	} catch {
		throw new Error(`${DEPLOY_VALUES_FILE_ENV} does not name a readable JSON file`)
	}
	if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) {
		throw new Error(`${DEPLOY_VALUES_FILE_ENV} does not hold an object of names to values`)
	}
	// A Map, so a name such as `__proto__` stays a name.
	const values = new Map<string, string>()
	for (const [name, value] of Object.entries(decoded)) {
		if (typeof value !== 'string') throw new Error(`${DEPLOY_VALUES_FILE_ENV} does not hold an object of names to values`)
		values.set(name, value)
	}
	return (name) => values.get(name)
}

/** The approved access as the deployer takes it: the contract Control read at the commit, and its application's digest. */
const approvedRun = (access: RunnerApprovedAccess | undefined): { readonly approved?: RunnerApprovedAccess } =>
	access === undefined ? {} : { approved: access }

export interface LoadedCloudflareCommandConfig {
	readonly config: CloudflareAppConfig
	readonly absolutePath: string
	readonly cwd: string
}

export const loadCloudflareCommandConfig = async (configPath: string, cwd: string): Promise<LoadedCloudflareCommandConfig> =>
	loadCloudflareConfig(cwd, configPath)

export interface CloudflareCommandDeployOptions {
	readonly env: string
	/** The installation's resource-name prefix (`--name-prefix`, or `NAME_PREFIX_ENV` on a platform deploy); absent, none. */
	readonly namePrefix?: string
	readonly configPath?: string
	readonly cwd?: string
	readonly dryRun?: boolean
	readonly stateNamespace?: string
	/** The platform deploy's namespace per component, by the config's app id; `stateNamespace` wins over it. */
	readonly stateNamespaces?: Readonly<Record<string, string>>
	readonly managedVarNames?: readonly string[]
	/** Defaults to `refuse`: only fabrika deploying its own components may name a platform resource. */
	readonly platformResources?: 'refuse' | 'allow'
	/** Where a platform deploy registers a component's schema (ADR-0058); only the installation sets it. */
	readonly platformIam?: PlatformIamTarget
	/** What the installation's `data-jurisdiction.json` states (`CloudflareDeployerOptions.dataJurisdiction`). */
	readonly dataJurisdiction?: DataJurisdictionSetting
	/** A platform component's deferred Durable Object code update, in seconds (`CloudflareDeployerOptions.codeUpdateDelay`). */
	readonly codeUpdateDelay?: number
	readonly signal?: AbortSignal
	readonly log?: (line: string) => void
}

/** What a deploy reads of its application: the config, the directory it runs in, and the path messages name. */
interface DeploySource {
	readonly config: CloudflareAppConfig
	readonly cwd: string
	readonly configPath: string
	readonly collaborators?: CloudflareCollaborators
	readonly prebuilt?: { readonly main: string; readonly postgres?: PrebuiltMigrations }
}

type ControlValues = Pick<
	CloudflareDeployRun,
	| 'domain'
	| 'crossOrigins'
	| 'mcp'
	| 'operationsOrigin'
	| 'returnOrigins'
	| 'installationApps'
	| 'stateNamespaces'
	| 'applicationObjects'
	| 'iamService'
	| 'traceSampling'
	| 'locationHint'
	| 'fileRetentionDays'
	| 'filesLocation'
	| 'verifiesDump'
>

/** What Control handed the run, from the executor's environment, parsed where it enters; an unset value is absent. */
export const controlValues = (): ControlValues => {
	const domain = environmentValue('FABRIKA_CONTROL_DOMAIN')
	const returnOrigins = parseReturnOrigins(environmentValue('FABRIKA_IAM_RETURN_ORIGINS'))
	const installationApps = parseInstallationApps(environmentValue(INSTALLATION_APPS_ENV))
	const stateNamespaces = parseStateNamespaces(environmentValue(STATE_NAMESPACES_ENV))
	const crossOrigins = parseCrossOrigins(environmentValue(CROSS_ORIGINS_ENV))
	const mcp = parseMcpClients(environmentValue(MCP_CLIENTS_ENV))
	const operationsOrigin = environmentValue(OPERATIONS_ORIGIN_ENV)
	const applicationObjects = parseApplicationObjectsEnvironment(environmentValue(APPLICATION_OBJECTS_ENV))
	const iamService = parseIamService(environmentValue(IAM_SERVICE_ENV))
	const traceSampling = parseTraceSampling(environmentValue(TRACE_SAMPLING_ENV))
	const locationHint = parseLocationHint(environmentValue(LOCATION_HINT_ENV))
	const fileRetentionDays = parseFileRetention(environmentValue(FILE_RETENTION_ENV))
	const filesLocation = parseFilesLocationEnvironment(environmentValue(FILES_LOCATION_ENV))
	const verifiesDump = environmentValue(VERIFIES_DUMP_ENV) === 'true'
	return {
		...(domain === undefined ? {} : { domain }),
		...(crossOrigins === undefined ? {} : { crossOrigins }),
		...(mcp === undefined ? {} : { mcp }),
		...(operationsOrigin === undefined ? {} : { operationsOrigin }),
		...(returnOrigins === undefined ? {} : { returnOrigins }),
		...(installationApps === undefined ? {} : { installationApps }),
		...(stateNamespaces === undefined ? {} : { stateNamespaces }),
		...(applicationObjects === undefined ? {} : { applicationObjects }),
		...(iamService === undefined ? {} : { iamService }),
		...(traceSampling === undefined ? {} : { traceSampling }),
		...(locationHint === undefined ? {} : { locationHint }),
		fileRetentionDays,
		...(filesLocation === undefined ? {} : { filesLocation }),
		...(verifiesDump ? { verifiesDump: true } : {}),
	}
}

/** Run the deployer over a loaded source, with the credentials, the job's values and Control's values from the environment. */
const deploySource = async (
	options: CloudflareCommandDeployOptions,
	source: DeploySource,
	approved: { readonly approved?: RunnerApprovedAccess },
	authored: DeployValueLookup,
): Promise<CloudflareDeployResult> => {
	// A Postgres environment's provisioning URL, by the secret its config names: from the runner's values file, which holds
	// every secret Control stores for the environment, never from `pipeline.secrets`, which reach the Worker. Under Control
	// the name is the one it approved, which the runner checked no variable of the job carries, so the value is a secret's.
	const database = configDatabase(source.config.database, source.config.pipeline)
	const approvedSecret = approved.approved?.provisioningSecret
	if (database !== null && approved.approved !== undefined && approvedSecret !== database.provisioningSecret) {
		throw new Error(
			`cloudflare: the config names the provisioning secret \`${database.provisioningSecret}\`, and Control approved ${
				approvedSecret === undefined ? 'none' : `\`${approvedSecret}\``
			}: Control reads it statically from the \`fabrika.config.ts\` at the application's root`,
		)
	}
	const deploy = createCloudflareDeployer({
		accountId: requiredEnvironmentValue('CLOUDFLARE_ACCOUNT_ID'),
		apiToken: requiredEnvironmentValue('CLOUDFLARE_API_TOKEN'),
		platformResources: options.platformResources ?? 'refuse',
		...(options.platformIam === undefined ? {} : { platformIam: options.platformIam }),
		...(options.dataJurisdiction === undefined ? {} : { dataJurisdiction: options.dataJurisdiction }),
		...(options.codeUpdateDelay === undefined ? {} : { codeUpdateDelay: options.codeUpdateDelay }),
		...(source.collaborators === undefined ? {} : { collaborators: source.collaborators }),
		...(source.prebuilt === undefined ? {} : { prebuilt: source.prebuilt }),
	})
	const stateNamespace = options.stateNamespace ?? options.stateNamespaces?.[source.config.id]
	const provisioningUrl = database === null ? undefined : authored(database.provisioningSecret)
	return deploy({
		appId: source.config.id,
		env: options.env,
		...(options.namePrefix === undefined || options.namePrefix === '' ? {} : { namePrefix: options.namePrefix }),
		...controlValues(),
		...approved,
		cwd: source.cwd,
		configPath: source.configPath,
		...(stateNamespace === undefined ? {} : { stateNamespace }),
		secrets: declaredValues(source.config.pipeline?.secrets, authored),
		vars: declaredValues(source.config.pipeline?.vars, authored),
		...(provisioningUrl === undefined || provisioningUrl === '' ? {} : { databaseProvisioningUrl: provisioningUrl }),
		// The runner hands what Control handed its job; parsed here, where it enters the executor.
		managedEnvironment: parseManagedEnvironment(requiredValues(options.managedVarNames, authored)),
		dryRun: options.dryRun ?? false,
		signal: options.signal ?? new AbortController().signal,
		log: options.log ?? ((line) => console.log(line)),
	})
}

/**
 * Deploy one config with the account credentials from the environment, and declared secrets and vars from
 * `readDeployValues`. Loading the config runs its code in this process, beside the credential: this is the path of a
 * local deploy and of the installation's own components. A runner deploys an application with `deployCloudflareBundle`.
 */
export const deployCloudflareConfig = async (options: CloudflareCommandDeployOptions): Promise<CloudflareDeployResult> => {
	const cwd = options.cwd ?? process.cwd()
	// Before the config runs: loading it executes the checkout's code.
	const approved = approvedRun(await readApprovedAccess(environmentValue(APPROVED_ACCESS_FILE_ENV)))
	const authored = await readDeployValues(environmentValue(DEPLOY_VALUES_FILE_ENV))
	const loaded = await loadCloudflareCommandConfig(options.configPath ?? './fabrika.config.ts', cwd)
	return deploySource(options, { config: loaded.config, cwd: loaded.cwd, configPath: loaded.absolutePath }, approved, authored)
}

export interface CloudflareBundleDeployOptions
	extends Omit<CloudflareCommandDeployOptions, 'configPath' | 'cwd' | 'platformResources' | 'platformIam' | 'dataJurisdiction' | 'codeUpdateDelay'>
{
	/** The runner's own copy of the build's output (`copyBuildOutput`), never the directory the build wrote. */
	readonly bundleDir: string
}

/**
 * Deploy an application the build sandbox built (ADR-0086): the config is rebuilt from the build's manifest, the Worker
 * is the build's bundle, uploaded as it is. Nothing of the build is imported or evaluated, so the credential in this
 * process never meets the checkout's code. The approved access and the values come from the runner's files, as for any
 * deploy.
 */
export const deployCloudflareBundle = async (options: CloudflareBundleDeployOptions): Promise<CloudflareDeployResult> => {
	const approved = approvedRun(await readApprovedAccess(environmentValue(APPROVED_ACCESS_FILE_ENV)))
	// The manifest names the secrets and vars the deploy looks up, so they come from the runner's values file and never
	// from this environment, where a name such as `CLOUDFLARE_API_TOKEN` would find the credential and upload it.
	const valuesFile = environmentValue(DEPLOY_VALUES_FILE_ENV)
	if (valuesFile === undefined || valuesFile === '') {
		throw new Error(`cloudflare: a deploy of a build's output reads its values from ${DEPLOY_VALUES_FILE_ENV}`)
	}
	// Only a dry run goes without the access Control approved: it is what pins the application the manifest may name.
	if (approved.approved === undefined && options.dryRun !== true) {
		throw new Error(`cloudflare: a deploy of a build's output needs the access Control approved (${APPROVED_ACCESS_FILE_ENV})`)
	}
	const authored = await readDeployValues(valuesFile)
	const prebuilt = await openPrebuiltApplication(resolve(options.bundleDir), options.env)
	// The application is the one Control approved the contract of (it refuses a contract of another app), whatever the
	// build's manifest claims: the id names every resource and the IAM identity of the deploy.
	if (approved.approved !== undefined && approved.approved.contract.app !== prebuilt.config.id) {
		throw new Error(
			`cloudflare: the build describes application \`${prebuilt.config.id.slice(0, 63)}\`, but Control approved \`${approved.approved.contract.app}\``,
		)
	}
	const collaborators: CloudflareCollaborators = {
		...defaultCloudflareCollaborators,
		loadConfig: async () => ({ config: prebuilt.config, cwd: prebuilt.appDir }),
		// Only a run without approved access (a dry run) reads it: the contract the build read without running it.
		readContract: async () => prebuilt.contract,
	}
	return deploySource(
		{ ...options, platformResources: 'refuse' },
		{
			config: prebuilt.config,
			cwd: prebuilt.appDir,
			configPath: join(prebuilt.appDir, prebuilt.manifest.configFile),
			collaborators,
			prebuilt: { main: prebuilt.main, ...(prebuilt.postgres === null ? {} : { postgres: prebuilt.postgres }) },
		},
		approved,
		authored,
	)
}

export interface CloudflareBuildCommandOptions {
	readonly env: string
	/** The installation's resource-name prefix (`--name-prefix`); absent, none. */
	readonly namePrefix?: string
	readonly configPath?: string
	readonly cwd?: string
	readonly outDir: string
	readonly domain?: string
	/** The runner's copy of the approved access, readable in the sandbox; absent for a dry run without one. */
	readonly accessFile?: string
	/** The build values the runner wrote (`buildValuesOf`); absent, the build gets none. */
	readonly valuesFile?: string
	readonly dryRun?: boolean
	readonly signal?: AbortSignal
	readonly log?: (line: string) => void
	/** Where the output of `pipeline.build` and the checks goes as it arrives; by default the executor's own stdout and stderr. */
	readonly output?: CommandOutput
}

/** The tools the checks run, fetched while the sandbox still has network; run outside the checkout. */
export const fetchCheckToolsCommand = async (
	options: { readonly accessFile?: string; readonly cwd?: string; readonly log?: (line: string) => void },
): Promise<void> => {
	await fetchCheckTools({
		approved: await readApprovedAccess(options.accessFile),
		cwd: options.cwd ?? process.cwd(),
		signal: new AbortController().signal,
		log: options.log ?? ((line) => console.log(line)),
	})
}

/** The build half, as the runner's sandbox runs it: no credential is read, and none is needed. */
export const buildCloudflareCommand = async (options: CloudflareBuildCommandOptions): Promise<CloudflareBuildResult> => {
	const approved = await readApprovedAccess(options.accessFile)
	const values = options.valuesFile === undefined || options.valuesFile === ''
		? { vars: {}, managed: {} }
		: parseBuildValues(await readFile(options.valuesFile, 'utf8'))
	return buildCloudflareBundle({
		env: options.env,
		...(options.namePrefix === undefined || options.namePrefix === '' ? {} : { namePrefix: options.namePrefix }),
		configPath: options.configPath ?? './fabrika.config.ts',
		cwd: options.cwd ?? process.cwd(),
		outDir: resolve(options.outDir),
		...(options.domain === undefined || options.domain === '' ? {} : { domain: options.domain }),
		...(approved === undefined ? {} : { approved }),
		values,
		dryRun: options.dryRun ?? false,
		signal: options.signal ?? new AbortController().signal,
		// One writer for the log lines and the streamed output, so a `check:` line never overtakes the output before it.
		log: options.log ?? ((line) => process.stdout.write(`${line}\n`)),
		output: options.output ?? ((stream, text) => (stream === 'stdout' ? process.stdout : process.stderr).write(text)),
	})
}
