import { CONTRACT_JOB_NAME_PATTERN, CRON_SCHEDULE_PATTERN } from '@fabrika/app/build'
import { appSchemaSchema } from '@fabrika/auth'
import { type AppSchema, type ContractArtifact, contractDigest, isDigest } from '@fabrika/auth-core'
import type { OperationsSourceMapBuildUpload } from '@fabrika/operations-contract/releases'
import type { JsonValue, ProviderCodec, ProviderDeployInput, ProviderEnvironment } from '@fabrika/provider-contract'
import { proxyEndpointRowSchema } from '@fabrika/proxy-core/manifest'
import { z } from 'zod'
import { compileImport, ENV_ISOLATION, OVERRIDE, renderYaml } from './compile'
import { assertOwnRunWhenExtending, executionZeropsDocument, parseZeropsDescriptor, selectZeropsDescriptorSetup } from './descriptor'
import {
	assertScanMemory,
	CONTRACT_DIGEST_PATTERN,
	FABRIKA_CHECK_VERSION,
	LOCKED_APP_ID_PATTERN,
	lockedAuthoredBuild,
	ownedAuthoredBuild,
	READINESS_PATH_PATTERN,
	ZEROPS_RUNTIME_PACKAGES,
	zeropsAssetRoots,
	type ZeropsContractRun,
	zeropsContractRun,
	type ZeropsLockedExecution,
	type ZeropsOwnedExecution,
	type ZeropsRuntimePackage,
} from './execution'
import { assertAuthoredManagedDocument, assertAuthoredManagedInputs, environmentEntries } from './managed-env'
import { assertOwnedBootHostnameFree, assertOwnedDatabaseNamesUnused, loginPasswordVariable, ownedRuntimeSchema } from './owned-database'
import { assertNoAuthoredPlainCredential } from './plain-credentials'
import {
	allowedReferenceHosts,
	foreignReferenceHost,
	platformOnlyServiceReference,
	zeropsDirectDatabaseUrl,
	zeropsProvisioningDatabaseUrl,
} from './service-references'
import type { ZeropsAppConfig, ZeropsNamespaceResourceRequirement, ZeropsOwnedRuntime, ZeropsProxySpec, ZeropsSharedPostgresBinding } from './types'

export const FABRIKA_MANIFEST_VERSION = 3
export const ZEROPS_SOURCE_DESCRIPTOR_MAX_BYTES = 256 * 1024
export const ZEROPS_SERVICE_HOSTNAME_PATTERN = /^[a-z0-9]{1,25}$/
const SHA256_PATTERN = /^[0-9a-f]{64}$/

/**
 * The one reference an app may declare for the namespace-owned PostgreSQL service.
 *
 * Restated here rather than imported from `./namespace` — that module imports THIS one, and the
 * literal is part of the manifest's parse contract, so it belongs on the parsing side. The reasoning
 * for the port, the database path and the TLS mode lives with `ZEROPS_SHARED_POSTGRES_CONNECTION_STRING`;
 * a test asserts the two never diverge.
 */
const SHARED_POSTGRES_CONNECTION_STRING: ZeropsSharedPostgresBinding['connectionString'] =
	'${postgres_connectionString}/${postgres_dbName}?sslmode=disable'
/** The form an artifact built before the binding moved to the direct port carries: still decoded, as the current form. */
const LEGACY_SHARED_POSTGRES_CONNECTION_STRING = '${postgres_connectionTlsString}/${postgres_dbName}?sslmode=require'

export interface FabrikaImportDocument {
	readonly project?: { readonly [key: string]: JsonValue }
	readonly services: ReadonlyArray<{ readonly [key: string]: JsonValue }>
}

export interface ZeropsArtifactSourceDescriptor {
	readonly path: 'zerops.yaml'
	readonly contents: string
	readonly sha256: string
}

export interface FabrikaManifest {
	manifestVersion: typeof FABRIKA_MANIFEST_VERSION
	app: {
		id: string
		env: string
		schema?: AppSchema
		pipeline: {
			secrets: string[]
			vars: string[]
		}
	}
	target: {
		platform: 'zerops'
		/** The exact repository-root build descriptor used for this artifact. */
		sourceDescriptor: ZeropsArtifactSourceDescriptor
		/** The canonical document used both for resource claims and the Zerops API payload. */
		importDocument: FabrikaManifestImportDocument
		deployService: string
		zeropsSetup?: string
		proxy?: ZeropsProxySpec
		namespaceResources?: ZeropsNamespaceResourceRequirement[]
		/** Present for a contract application, whose run section and server build the platform generates. */
		contract?: ZeropsContractRun
		runtimePackages?: ZeropsRuntimePackage[]
		/** Present for an application that owns its database: its own commands run instead of the generated chain. */
		owned?: ZeropsOwnedRuntime
	}
}

export interface ManifestExpectation {
	appId?: string
	env?: string
}

export const assertFabrikaManifestCoordinates = (app: Pick<FabrikaManifest['app'], 'id' | 'env'>, expected: ManifestExpectation): void => {
	if (expected.appId !== undefined && expected.appId !== app.id) {
		throw new Error(`manifest app drift: expected \`${expected.appId}\`, got \`${app.id}\``)
	}
	if (expected.env !== undefined && expected.env !== app.env) {
		throw new Error(`manifest environment drift: expected \`${expected.env}\`, got \`${app.env}\``)
	}
}

const manifestJsonSchema: z.ZodType<JsonValue, z.ZodTypeDef, unknown> = z.lazy(() =>
	z.union([
		z.null(),
		z.string(),
		z.number(),
		z.nan(),
		z.boolean(),
		z.array(manifestJsonSchema),
		z.preprocess((value) =>
			typeof value === 'object' && value !== null && !Array.isArray(value)
				? Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined))
				: value, z.record(manifestJsonSchema)),
	])
)
const jsonValue = (value: unknown): JsonValue => {
	const parsed = manifestJsonSchema.safeParse(value)
	if (!parsed.success) throw new Error('Fabrika manifest contains a non-JSON value')
	return parsed.data
}

const nonEmptyStringsSchema = z.array(z.string().min(1))
// An application is protected by its contract's endpoint table; a `gates` key is refused, never ignored.
const manifestProxySchema = z.object({
	upstream: z.string().min(1),
	endpoints: z.array(proxyEndpointRowSchema),
	reservedPrefixes: z.array(z.string()),
	snapshot: z.string().refine(isDigest),
	gates: z.undefined(),
}).transform(({ gates: _gates, ...proxy }) => proxy) satisfies z.ZodType<ZeropsProxySpec, z.ZodTypeDef, unknown>
const namespaceResourcesSchema = z.array(z.object({
	resourceKey: z.literal('service:postgres'),
	hostname: z.literal('postgres'),
	connectionString: z.union([z.literal(SHARED_POSTGRES_CONNECTION_STRING), z.literal(LEGACY_SHARED_POSTGRES_CONNECTION_STRING)])
		.transform((): ZeropsSharedPostgresBinding['connectionString'] => SHARED_POSTGRES_CONNECTION_STRING),
})).max(1)

const manifestAppSchema = z.object({
	id: z.string().min(1),
	env: z.string().min(1),
	schema: appSchemaSchema.optional(),
	pipeline: z.object({ secrets: nonEmptyStringsSchema, vars: nonEmptyStringsSchema }),
})
const manifestEnvelopeSchema = z.object({ manifestVersion: z.literal(FABRIKA_MANIFEST_VERSION), app: manifestAppSchema, target: z.unknown() })

export const zeropsArtifactSourceDescriptorSchema = z.object({
	path: z.literal('zerops.yaml'),
	contents: z.string().min(1).refine((contents) => new TextEncoder().encode(contents).byteLength <= ZEROPS_SOURCE_DESCRIPTOR_MAX_BYTES),
	sha256: z.string().regex(SHA256_PATTERN),
}).strict()

/** Refuse fields fabrika owns, so an authored document can never set them. */
const forbidFields = (fields: readonly string[], message: string) => (record: Record<string, JsonValue>, ctx: z.RefinementCtx): void => {
	for (const field of fields) {
		if (Object.hasOwn(record, field)) ctx.addIssue({ code: 'custom', path: [field], message })
	}
}

interface RefusedServiceField {
	readonly field: string
	readonly accepts: (value: JsonValue) => boolean
	readonly reason: string
	readonly allowedForm: string
}

const refusedOutright = (): boolean => false

/**
 * Import fields an APPLICATION service may not set, with no approval path (ADR-0043). The installation and
 * the namespace proxy compile their own documents and never pass through this manifest, so they keep them.
 */
const REFUSED_APPLICATION_SERVICE_FIELDS: readonly RefusedServiceField[] = [
	{
		field: 'objectStoragePolicy',
		accepts: (value) => value === 'private',
		reason: 'a bucket that is not private is read past the namespace proxy',
		allowedForm: 'omit it or set `private`',
	},
	{
		field: 'objectStorageRawPolicy',
		accepts: refusedOutright,
		reason: 'a raw bucket policy cannot be checked to be private',
		allowedForm: 'omit it',
	},
	{
		field: 'enableSubdomainAccess',
		accepts: (value) => value === false,
		reason: 'a `.zerops.app` subdomain reaches the service past the namespace proxy',
		allowedForm: 'omit it or set `false`',
	},
	{
		field: 'buildFromGit',
		accepts: refusedOutright,
		reason: "the platform builds the run's recorded commit, never a repository the import names",
		allowedForm: 'omit it',
	},
	{
		field: 'zeropsYaml',
		accepts: refusedOutright,
		reason: "the build descriptor is the repository's `zerops.yaml`, never an inline copy",
		allowedForm: 'omit it',
	},
	{
		field: 'mount',
		accepts: refusedOutright,
		reason: 'a shared-storage mount reaches a volume outside the application',
		allowedForm: 'omit it',
	},
	{
		field: 'startWithoutCode',
		accepts: refusedOutright,
		reason: 'an import that carries it activates an empty version, replacing the running code before any read-back',
		allowedForm: 'omit it; the platform provisions a new service without code itself',
	},
	{
		field: 'enableCdn',
		accepts: (value) => value === false,
		reason: 'a CDN serves the service past the namespace proxy',
		allowedForm: 'omit it or set `false`',
	},
]

const refuseApplicationExposure = (service: { readonly hostname: string } & Record<string, JsonValue>, ctx: z.RefinementCtx): void => {
	for (const { field, accepts, reason, allowedForm } of REFUSED_APPLICATION_SERVICE_FIELDS) {
		const value = service[field]
		if (value === undefined || accepts(value)) continue
		ctx.addIssue({
			code: 'custom',
			path: [field],
			message: `invalid fabrika manifest: Zerops service \`${service.hostname}\` sets \`${field}\`; ${reason} (${allowedForm})`,
		})
	}
}

const OBJECT_STORAGE_TYPES: ReadonlySet<string> = new Set(['object-storage', 'objectstorage'])

/** Nothing establishes what Zerops does with an omitted policy, so an application bucket always says `private`. */
const withExplicitPrivateStorage = <Service extends { readonly type: string } & Record<string, JsonValue>>(service: Service): Service =>
	OBJECT_STORAGE_TYPES.has(service.type) && service['objectStoragePolicy'] === undefined
		? { ...service, objectStoragePolicy: 'private' }
		: service

const importServiceSchema = z.intersection(
	z.record(manifestJsonSchema),
	z.object({
		hostname: z.string().regex(ZEROPS_SERVICE_HOSTNAME_PATTERN),
		type: z.string().min(1),
		envIsolation: z.literal(ENV_ISOLATION),
		override: z.literal(OVERRIDE),
	}),
)
	.superRefine(forbidFields(['envSecrets', 'dotEnvSecrets'], 'invalid fabrika manifest: Zerops import contains a forbidden environment field'))
	.superRefine(refuseApplicationExposure)
	.transform(withExplicitPrivateStorage)
const importProjectSchema = z.intersection(z.record(manifestJsonSchema), z.object({ envIsolation: z.literal(ENV_ISOLATION) }))
	.superRefine(forbidFields(['envVariables'], 'invalid fabrika manifest: Zerops import contains a forbidden project environment field'))

/** The first match of `find` in any string leaf OR key of `value`, however deeply nested. */
const firstInValue = (value: unknown, find: (text: string) => string | null): string | null => {
	if (typeof value === 'string') {
		return find(value)
	}
	if (Array.isArray(value)) {
		for (const entry of value) {
			const found = firstInValue(entry, find)
			if (found !== null) return found
		}
		return null
	}
	if (typeof value === 'object' && value !== null) {
		for (const [key, entry] of Object.entries(value)) {
			const found = find(key) ?? firstInValue(entry, find)
			if (found !== null) return found
		}
	}
	return null
}

/** The first foreign host referenced by any string leaf OR key of `value`, however deeply nested. */
const foreignReferenceInValue = (value: unknown, allowed: ReadonlySet<string>): string | null =>
	firstInValue(value, (text) => foreignReferenceHost(text, allowed))

/**
 * Where in `value` a platform-only reference first stands, as `a.b[0].c`, or null. A key holding one is named by the
 * mapping that holds it, so the refusal names the field and never repeats the reference.
 */
const platformOnlyField = (value: unknown, path = ''): string | null => {
	if (typeof value === 'string') return platformOnlyServiceReference(value) === null ? null : `\`${path}\``
	if (Array.isArray(value)) {
		for (const [index, entry] of value.entries()) {
			const found = platformOnlyField(entry, `${path}[${index}]`)
			if (found !== null) return found
		}
		return null
	}
	if (typeof value === 'object' && value !== null) {
		for (const [key, entry] of Object.entries(value)) {
			if (platformOnlyServiceReference(key) !== null) return path === '' ? 'a top-level key' : `a key of \`${path}\``
			const found = platformOnlyField(entry, path === '' ? key : `${path}.${key}`)
			if (found !== null) return found
		}
	}
	return null
}

const platformOnlyReferenceMessage = (where: string, field: string): string =>
	`invalid fabrika manifest: ${field} of ${where} references the PostgreSQL superuser's password, which only the platform uses (ADR-0017)`

const importDocumentSchema = z.object({ project: importProjectSchema.optional(), services: z.array(importServiceSchema).min(1) })
	.strict()
	.superRefine(({ services }, ctx) => {
		const hostnames = services.map((service) => service.hostname)
		const duplicate = hostnames.find((hostname, index) => hostnames.indexOf(hostname) !== index)
		if (duplicate !== undefined) {
			ctx.addIssue({ code: 'custom', message: `invalid fabrika manifest: duplicate Zerops service hostname \`${duplicate}\`` })
			return
		}
		// A `${host_KEY}` reference crosses `envIsolation: service` by design, so the declared hostnames are the
		// boundary. They are never rewritten at deploy: a shared namespace's app prefix is authored INTO the
		// hostname (`service-names.ts`), which `registrationResourceClaims` then enforces.
		const allowed = allowedReferenceHosts(hostnames)
		for (const service of services) {
			const foreign = foreignReferenceInValue(service, allowed)
			if (foreign !== null) {
				ctx.addIssue({
					code: 'custom',
					message: `invalid fabrika manifest: Zerops service \`${service.hostname}\` references service \`${foreign}\`, which this app does not own`,
				})
				return
			}
			const platformOnly = platformOnlyField(service)
			if (platformOnly !== null) {
				ctx.addIssue({ code: 'custom', message: platformOnlyReferenceMessage(`Zerops service \`${service.hostname}\``, platformOnly) })
				return
			}
		}
	})

/** The import document a manifest carries: every service already holds the ADR-0004 invariants. */
export type FabrikaManifestImportDocument = z.infer<typeof importDocumentSchema>

const contractRunSchema = z.object({
	digest: z.string().regex(CONTRACT_DIGEST_PATTERN),
	readinessPath: z.string().regex(READINESS_PATH_PATTERN),
	jobs: z.array(z.object({ name: z.string().regex(CONTRACT_JOB_NAME_PATTERN), schedule: z.string().regex(CRON_SCHEDULE_PATTERN) }).strict()),
	files: z.literal(true).optional(),
	scan: z.literal(true).optional(),
	memberChanges: z.literal(true).optional(),
	owned: z.literal(true).optional(),
	realtime: z.literal(true).optional(),
}).strict()

const runtimePackagesSchema = z.array(z.enum(ZEROPS_RUNTIME_PACKAGES)).refine((packages) => new Set(packages).size === packages.length)

const manifestTargetSchema = z.object({
	sourceDescriptor: zeropsArtifactSourceDescriptorSchema,
	platform: z.literal('zerops'),
	deployService: z.string().min(1),
	importDocument: importDocumentSchema,
	zeropsSetup: z.string().min(1).optional(),
	proxy: manifestProxySchema.optional(),
	namespaceResources: namespaceResourcesSchema.optional(),
	contract: contractRunSchema.optional(),
	runtimePackages: runtimePackagesSchema.optional(),
	owned: ownedRuntimeSchema.optional(),
})

const importDocumentError = (issue: z.ZodIssue, path: readonly (string | number)[]): string => {
	const [section, index, field] = path
	if (issue.code === 'custom') return issue.message
	if (issue.code === 'unrecognized_keys' && section === undefined) return `invalid fabrika manifest Zerops import document field \`${issue.keys[0]}\``
	if (section === 'project') {
		return index === 'envIsolation'
			? 'invalid fabrika manifest: Zerops import contains a forbidden project environment field'
			: 'invalid fabrika manifest Zerops import project'
	}
	if (typeof index !== 'number') return 'invalid fabrika manifest Zerops import services'
	if (field === 'hostname') return `invalid fabrika manifest Zerops service hostname at index ${index}`
	return `invalid fabrika manifest Zerops service ${field === 'type' ? 'type' : 'invariants'} at index ${index}`
}

const targetError = (issue: z.ZodIssue | undefined): string => {
	const [section, ...rest] = issue?.path ?? []
	if (issue === undefined) return 'invalid fabrika manifest Zerops target'
	switch (section) {
		case 'sourceDescriptor':
			return issue.code === 'unrecognized_keys' && rest.length === 0
				? `invalid fabrika manifest Zerops source descriptor field \`${issue.keys[0]}\``
				: 'invalid fabrika manifest Zerops source descriptor'
		case 'importDocument':
			return importDocumentError(issue, rest)
		case 'zeropsSetup':
			return 'invalid fabrika manifest zeropsSetup'
		case 'proxy':
			return rest[0] === 'gates'
				? 'invalid fabrika manifest proxy: `gates` is gone; an application is protected by its endpoint table (`contractProxyTable(artifact)`)'
				: 'invalid fabrika manifest proxy declaration'
		case 'namespaceResources':
			return 'invalid fabrika manifest namespace resources'
		case 'contract':
			return 'invalid fabrika manifest contract run'
		case 'runtimePackages':
			return `invalid fabrika manifest runtime packages (allowed: ${ZEROPS_RUNTIME_PACKAGES.join(', ')}, each once)`
		case 'owned':
			return issue.code === 'custom' ? issue.message : 'invalid fabrika manifest runtime.owned (fields: bootstrap, build, migrate, start, logins, drain)'
		default:
			return 'invalid fabrika manifest Zerops target'
	}
}

export const createZeropsArtifactSourceDescriptor = async (contents: string): Promise<ZeropsArtifactSourceDescriptor> => {
	const bytes = new TextEncoder().encode(contents)
	if (bytes.byteLength === 0) {
		throw new Error('Zerops source descriptor must not be empty')
	}
	if (bytes.byteLength > ZEROPS_SOURCE_DESCRIPTOR_MAX_BYTES) {
		throw new Error(`Zerops source descriptor exceeds ${ZEROPS_SOURCE_DESCRIPTOR_MAX_BYTES} bytes`)
	}
	const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
	const sha256 = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')
	return { path: 'zerops.yaml', contents, sha256 }
}

export const verifyZeropsArtifactSourceDescriptor = async (descriptor: ZeropsArtifactSourceDescriptor): Promise<void> => {
	const actual = await createZeropsArtifactSourceDescriptor(descriptor.contents)
	if (actual.sha256 !== descriptor.sha256) {
		throw new Error('Zerops artifact source descriptor digest mismatch')
	}
}

const isDescriptorSetup = (value: JsonValue, setup: string): value is { readonly [key: string]: JsonValue } =>
	typeof value === 'object' && value !== null && !Array.isArray(value) && value['setup'] === setup

/** The PostgreSQL service a contract application uses: its own, or the namespace's shared one. */
export interface ApplicationDatabaseService {
	readonly hostname: string
	/** The namespace's `postgres`, which every application of a `cheap` namespace shares and the namespace sizes. */
	readonly shared: boolean
}

/**
 * The PostgreSQL service `FABRIKA_APP_DATABASE_URL` is generated for: the namespace's shared one, or the application's
 * one PostgreSQL service. Two candidates would make the generated migration pick one.
 */
const applicationDatabase = (
	services: FabrikaManifestImportDocument['services'],
	namespaceResources: readonly ZeropsNamespaceResourceRequirement[] | undefined,
): ApplicationDatabaseService | null => {
	const own = services.filter((service) => service.type.startsWith('postgresql')).map((service) => service.hostname)
	const shared = namespaceResources?.find((resource) => resource.resourceKey === 'service:postgres')
	if (own.length + (shared === undefined ? 0 : 1) > 1) {
		throw new Error('invalid fabrika manifest: a contract application has one PostgreSQL database; it declares more than one')
	}
	if (shared !== undefined) return { hostname: shared.hostname, shared: true }
	const [hostname] = own
	return hostname === undefined ? null : { hostname, shared: false }
}

const applicationDatabaseUrl = (
	services: FabrikaManifestImportDocument['services'],
	namespaceResources: readonly ZeropsNamespaceResourceRequirement[] | undefined,
): string | null => {
	const database = applicationDatabase(services, namespaceResources)
	return database === null ? null : zeropsProvisioningDatabaseUrl(database.hostname)
}

/** The PostgreSQL service of the application this manifest deploys, or null when it has none. */
export const applicationDatabaseOf = (manifest: FabrikaManifest): ApplicationDatabaseService | null =>
	applicationDatabase(manifest.target.importDocument.services, manifest.target.namespaceResources)

/** The hostname the `FABRIKA_APP_STORAGE_*` references name: the application's one object-storage service. */
const applicationStorageHostname = (services: FabrikaManifestImportDocument['services']): string | null => {
	const own = services.filter((service) => OBJECT_STORAGE_TYPES.has(service.type)).map((service) => service.hostname)
	if (own.length > 1) {
		throw new Error('invalid fabrika manifest: a contract application has one object storage; it declares more than one')
	}
	return own[0] ?? null
}

/** The PostgreSQL service an application that owns its database runs on: one of its own, never the namespace's. */
const ownedDatabaseHostname = (
	services: FabrikaManifestImportDocument['services'],
	namespaceResources: readonly ZeropsNamespaceResourceRequirement[] | undefined,
): string => {
	const database = applicationDatabase(services, namespaceResources)
	if (database === null || database.shared) {
		throw new Error(
			"invalid fabrika manifest: an application that owns its database declares one PostgreSQL service of its own; a namespace's shared PostgreSQL cannot hold its cluster-level roles (ADR-0098 rule 8)",
		)
	}
	return database.hostname
}

/**
 * The application's own chain, when its contract owns its database. Each login's URL names the service on the direct
 * port, as the provisioning URL does, with the password the login's service variable holds: no superuser reference.
 */
const ownedExecution = (manifest: FabrikaManifest, runtime: ZeropsOwnedRuntime): ZeropsOwnedExecution => {
	const host = ownedDatabaseHostname(manifest.target.importDocument.services, manifest.target.namespaceResources)
	const url = (login: string): string => zeropsDirectDatabaseUrl(host, login, `\${${loginPasswordVariable(login)}}`)
	return { runtime, databaseHostname: host, migrateDatabaseUrl: url(runtime.logins.migrate), serveDatabaseUrl: url(runtime.logins.serve) }
}

/**
 * The owned chain the approved contract selects (ADR-0098 rule 8): the artifact's `runtime.owned` exactly when the
 * contract declares `database: 'owned'`, so neither the configuration alone nor the contract alone selects it.
 */
const selectOwnedExecution = (manifest: FabrikaManifest, contract: ZeropsContractRun): ZeropsOwnedExecution | null => {
	const runtime = manifest.target.owned
	if (contract.owned === true && runtime === undefined) {
		throw new Error(
			"zerops: the approved contract owns its database (database: 'owned'), and the artifact declares no runtime.owned; declare runtime: { owned } in fabrika.config.ts",
		)
	}
	if (contract.owned !== true && runtime !== undefined) {
		throw new Error("zerops: the artifact declares runtime.owned, and the approved contract does not declare database: 'owned'")
	}
	return runtime === undefined ? null : ownedExecution(manifest, runtime)
}

/**
 * What the platform renders a contract application's execution descriptor from, or null for any other application.
 * The manifest is the one this release's `fabrika app build` wrote, so its build checks with this release.
 */
export const lockedExecutionOf = (manifest: FabrikaManifest): ZeropsLockedExecution | null => {
	const { contract } = manifest.target
	if (contract === undefined) return null
	const owned = selectOwnedExecution(manifest, contract)
	return {
		appId: manifest.app.id,
		contract,
		checkRelease: FABRIKA_CHECK_VERSION,
		framework: FABRIKA_CHECK_VERSION,
		databaseUrl: owned === null ? applicationDatabaseUrl(manifest.target.importDocument.services, manifest.target.namespaceResources) : null,
		databaseConnections: null,
		storageHostname: applicationStorageHostname(manifest.target.importDocument.services),
		runtimePackages: manifest.target.runtimePackages ?? [],
		sourceMaps: null,
		owned,
	}
}

/** What Control lets a provider publish for one environment (`ProviderEnvironment.access`). */
export type ZeropsAccess = Pick<ProviderEnvironment, 'access'>

/**
 * The execution descriptor's lock-down at deploy (ADR-0050): Control's approved contract decides it, not the artifact,
 * so a configuration cannot drop it. Without an approved contract nothing deploys outside a dry run.
 */
export function lockedExecutionFor(
	manifest: FabrikaManifest,
	granted: ZeropsAccess,
	dryRun: boolean,
	artifactUpload?: ProviderDeployInput['artifactUpload'],
): ZeropsLockedExecution | null {
	const access = granted.access
	if (access === undefined) {
		if (dryRun) return null
		throw new Error('zerops: Control approved no access for this environment')
	}
	if (!LOCKED_APP_ID_PATTERN.test(manifest.app.id)) throw new Error('zerops: a contract application id must match [a-z0-9][a-z0-9-]*')
	const contract = zeropsContractRun(access.contract, access.contractDigest)
	assertScanMemory(manifest.target.importDocument.services, manifest.target.deployService, contract)
	const owned = selectOwnedExecution(manifest, contract)
	return {
		appId: manifest.app.id,
		contract,
		checkRelease: access.checker,
		framework: access.framework ?? null,
		databaseUrl: owned === null ? applicationDatabaseUrl(manifest.target.importDocument.services, manifest.target.namespaceResources) : null,
		databaseConnections: null,
		storageHostname: applicationStorageHostname(manifest.target.importDocument.services),
		runtimePackages: manifest.target.runtimePackages ?? [],
		sourceMaps: artifactUpload === undefined ? null : sourceMapUpload(artifactUpload, access.contract),
		owned,
	}
}

/** The build's upload: Control's destination without its bearer, and the approved contract's asset roots. */
const sourceMapUpload = (upload: NonNullable<ProviderDeployInput['artifactUpload']>, contract: ContractArtifact): OperationsSourceMapBuildUpload => ({
	destination: {
		url: upload.url,
		appId: upload.appId,
		environment: upload.environment,
		serviceKey: upload.serviceKey,
		release: upload.release,
		runId: upload.runId,
	},
	assetRoots: zeropsAssetRoots(contract),
})

export const manifestServiceHostnames = (manifest: FabrikaManifest): string[] =>
	manifest.target.importDocument.services.map((service) => service.hostname)

export const renderFabrikaImportYaml = (manifest: FabrikaManifest): string => renderYaml(manifest.target.importDocument)

/** Render the codeless import used before registration has a deploy-service id. */
export const renderFabrikaProvisioningYaml = (manifest: FabrikaManifest): string =>
	renderYaml({
		...(manifest.target.importDocument.project === undefined ? {} : { project: manifest.target.importDocument.project }),
		services: manifest.target.importDocument.services.map((service) => ({ ...service, override: false, startWithoutCode: true })),
	})

export function parseFabrikaManifest(value: unknown, expected: ManifestExpectation = {}): FabrikaManifest {
	const envelope = manifestEnvelopeSchema.safeParse(value)
	if (!envelope.success) {
		const [section, field] = envelope.error.issues[0]?.path ?? []
		if (section !== 'app') throw new Error(`unsupported fabrika manifest version (expected ${FABRIKA_MANIFEST_VERSION})`)
		throw new Error(field === 'schema' ? 'invalid fabrika manifest schema' : 'invalid fabrika manifest app metadata')
	}
	const { id, env, schema, pipeline: { secrets, vars } } = envelope.data.app
	assertFabrikaManifestCoordinates({ id, env }, expected)

	const target = manifestTargetSchema.safeParse(envelope.data.target)
	if (!target.success) {
		// A refused `gates` key is the answer to give, whatever else the stale proxy declaration lacks.
		const gates = target.error.issues.find((issue) => issue.path[0] === 'proxy' && issue.path[1] === 'gates')
		throw new Error(targetError(gates ?? target.error.issues[0]))
	}
	const { sourceDescriptor, deployService, importDocument, zeropsSetup, proxy, namespaceResources, contract, runtimePackages, owned } = target.data
	assertAuthoredManagedDocument(importDocument.services)
	if (importDocument.project !== undefined) assertAuthoredManagedDocument(importDocument.project)
	assertAuthoredManagedInputs({ variableNames: vars, secretNames: secrets })
	const parsedDescriptor = parseZeropsDescriptor(sourceDescriptor.contents)
	assertAuthoredManagedDocument(parsedDescriptor.document)
	const serviceHostnames = importDocument.services.map((service) => service.hostname)
	if (!serviceHostnames.includes(deployService)) {
		throw new Error('invalid fabrika manifest Zerops deploy service')
	}
	const selectedSetup = selectZeropsDescriptorSetup(parsedDescriptor, zeropsSetup)
	if (contract !== undefined) {
		// Refused first: a contract application's setup may not extend another, so its executed setup is the selected one alone.
		const entries = parsedDescriptor.document['zerops']
		const entry = Array.isArray(entries) ? entries.find((candidate) => isDescriptorSetup(candidate, selectedSetup)) : undefined
		if (entry !== undefined && owned === undefined) lockedAuthoredBuild(entry, selectedSetup)
		if (entry !== undefined && owned !== undefined) ownedAuthoredBuild(entry, selectedSetup)
	} else {
		assertOwnRunWhenExtending(parsedDescriptor, selectedSetup)
	}
	// Only the selected setup and what it extends reach this app's service, so a sibling setup for another
	// placement may reference services this app does not own.
	const executed = executionZeropsDocument(parsedDescriptor, selectedSetup)
	const foreignInDescriptor = foreignReferenceInValue(executed, allowedReferenceHosts(serviceHostnames))
	if (foreignInDescriptor !== null) {
		throw new Error(`invalid fabrika manifest: zerops.yaml references service \`${foreignInDescriptor}\`, which this app does not own`)
	}
	const platformOnlyInDescriptor = platformOnlyField(executed)
	if (platformOnlyInDescriptor !== null) throw new Error(platformOnlyReferenceMessage('zerops.yaml', platformOnlyInDescriptor))
	if (contract === undefined && (proxy !== undefined || schema?.contract === true)) {
		// An endpoint table without the contract would deploy a contract application with an authored run section.
		throw new Error('invalid fabrika manifest: a contract application carries its contract (`target.contract`), which locks its setup down')
	}
	if (contract !== undefined && proxy?.snapshot !== contract.digest) {
		throw new Error(
			'invalid fabrika manifest: a contract application is served behind the endpoint table of the same contract (`proxy: { upstream, ...contractProxyTable(artifact) }`)',
		)
	}
	if (owned !== undefined && contract?.owned !== true) {
		throw new Error("invalid fabrika manifest: runtime.owned runs only with a contract that declares database: 'owned'")
	}
	if (contract?.owned === true && owned === undefined) {
		throw new Error(
			"invalid fabrika manifest: a contract that declares database: 'owned' runs the application's own commands; declare runtime: { owned }",
		)
	}
	if (owned !== undefined) {
		ownedDatabaseHostname(importDocument.services, namespaceResources)
		assertOwnedDatabaseNamesUnused([
			...vars,
			...secrets,
			...environmentEntries(importDocument.services).map(([name]) => name),
			...(importDocument.project === undefined ? [] : environmentEntries(importDocument.project).map(([name]) => name)),
			...environmentEntries(parsedDescriptor.document).map(([name]) => name),
		])
	}
	if (contract !== undefined) {
		if (!LOCKED_APP_ID_PATTERN.test(id)) throw new Error('invalid fabrika manifest: a contract application id must match [a-z0-9][a-z0-9-]*')
		applicationDatabaseUrl(importDocument.services, namespaceResources)
		applicationStorageHostname(importDocument.services)
		assertScanMemory(importDocument.services, deployService, contract)
	} else if (runtimePackages !== undefined) {
		throw new Error('invalid fabrika manifest: runtime packages are generated for a contract application only')
	}
	if (proxy !== undefined) {
		const separator = proxy.upstream.indexOf(':')
		const upstreamHostname = separator === -1 ? proxy.upstream : proxy.upstream.slice(0, separator)
		if (!serviceHostnames.includes(upstreamHostname)) {
			throw new Error(`invalid fabrika manifest: proxy upstream service \`${upstreamHostname}\` is not owned by this app`)
		}
	}
	if (namespaceResources?.some((resource) => serviceHostnames.includes(resource.hostname)) === true) {
		throw new Error('invalid fabrika manifest: an app cannot declare a namespace-owned service')
	}

	return {
		manifestVersion: FABRIKA_MANIFEST_VERSION,
		app: {
			id,
			env,
			...(schema !== undefined ? { schema } : {}),
			pipeline: { secrets, vars },
		},
		target: {
			platform: 'zerops',
			sourceDescriptor,
			importDocument,
			deployService,
			...(zeropsSetup !== undefined ? { zeropsSetup } : {}),
			...(proxy !== undefined ? { proxy } : {}),
			...(namespaceResources !== undefined ? { namespaceResources } : {}),
			...(contract !== undefined ? { contract } : {}),
			...(runtimePackages !== undefined ? { runtimePackages } : {}),
			...(owned !== undefined ? { owned } : {}),
		},
	}
}

export function compileFabrikaManifest(config: ZeropsAppConfig, env: string, sourceDescriptor: ZeropsArtifactSourceDescriptor): FabrikaManifest {
	if (config.target.services === undefined) {
		throw new Error('fabrika app build requires a source Zerops config')
	}
	if (config.target.contract !== undefined && config.target.contract.app !== config.id) {
		throw new Error(`fabrika app build: the contract declares app \`${config.target.contract.app}\`, but the config is app \`${config.id}\``)
	}
	const declaredVars = config.pipeline?.vars ?? []
	const prior: Record<string, string | undefined> = {}
	for (const name of declaredVars) {
		prior[name] = process.env[name]
		process.env[name] = `\${${name}}`
	}
	try {
		const document = compileImport({ target: config.target, ctx: { env } })
		const serviceHostnames = document.services.map((service) => service.hostname)
		const deployService = config.target.deployService ?? (serviceHostnames.length === 1 ? serviceHostnames[0] : undefined)
		if (deployService === undefined || !serviceHostnames.includes(deployService)) {
			throw new Error('fabrika app build: a multi-service Zerops app must name a valid deployService')
		}
		const candidate = {
			manifestVersion: FABRIKA_MANIFEST_VERSION,
			app: { id: config.id, env, schema: config.schema, pipeline: { secrets: config.pipeline?.secrets ?? [], vars: declaredVars } },
			target: {
				platform: 'zerops',
				sourceDescriptor,
				importDocument: document,
				deployService,
				zeropsSetup: config.target.zeropsSetup,
				proxy: config.target.proxy,
				namespaceResources: config.target.namespaceResources,
				contract: config.target.contract === undefined
					? undefined
					: zeropsContractRun(config.target.contract, contractDigest(config.target.contract)),
				runtimePackages: config.target.runtimePackages,
				owned: config.target.runtime?.owned,
			},
		}
		// The JSON copy is the artifact's own form: authored objects lose inherited fields and undefined keys once, here.
		const manifest = parseFabrikaManifest(jsonValue(candidate), { appId: config.id, env })
		if (manifest.target.owned !== undefined) assertOwnedBootHostnameFree(deployService, serviceHostnames)
		// After the parse, whose refusals are more precise (a Fabrika-managed name), and at build only: a stored manifest is
		// never refused for it when decoded, so an application built by an older release keeps deploying.
		assertNoAuthoredPlainCredential(
			jsonValue(manifest.target.importDocument),
			parseZeropsDescriptor(manifest.target.sourceDescriptor.contents).document,
			config.target.notSecret ?? [],
		)
		return manifest
	} finally {
		for (const name of declaredVars) {
			const value = prior[name]
			if (value === undefined) {
				delete process.env[name]
			} else {
				process.env[name] = value
			}
		}
	}
}

/** Provider artifact codec. Its envelope version and manifest payload version advance independently. */
export const zeropsArtifactCodec: ProviderCodec<FabrikaManifest> = {
	version: 3,
	encode: jsonValue,
	decode: (payload) => parseFabrikaManifest(payload),
}

/** Hash the original validated artifact, never an interpolated import or execution overlay. */
export async function hashFabrikaManifest(manifest: FabrikaManifest): Promise<string> {
	const canonical = (value: JsonValue): JsonValue => {
		if (Array.isArray(value)) return value.map(canonical)
		if (typeof value !== 'object' || value === null) return value
		return Object.fromEntries(
			Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0).map(([key, entry]) => [key, canonical(entry)]),
		)
	}
	const bytes = new TextEncoder().encode(JSON.stringify(canonical(zeropsArtifactCodec.encode(manifest))))
	return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (byte) => byte.toString(16).padStart(2, '0')).join('')
}
