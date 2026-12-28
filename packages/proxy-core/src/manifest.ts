import {
	AGENT_CALLER,
	ANY_ORIGIN_KINDS,
	APP_ENVIRONMENT_SEPARATOR,
	type BodyAdmission,
	type Caller,
	compileEndpointTable,
	type ContractArtifact,
	contractDigest,
	type CredentialedEndpoint,
	CROSS_ORIGIN_KINDS,
	type CrossOriginForm,
	type EndpointDelegation,
	endpointDelegation,
	type EndpointRow,
	EndpointTableError,
	FILE_RESPONSE_KINDS,
	type InstallationEndpointRow,
	type InstallationEndpointTable,
	isAnyOfList,
	isDigest,
	isRelayPath,
	LIVE_SOCKET_PATH,
	MAX_ANY_OF,
	MAX_CACHE_AGE_SECONDS,
	mayRequireLiveSession,
	MCP_LIMITS,
	MCP_TOOL_NAME,
	type McpToolDefinition,
	mcpToolDefinitions,
	OPS_CONTENT_TYPE,
	OPS_METHOD,
	OPS_PREFIX,
	OPS_ROW_ID,
	OPS_ROW_PATH,
	parseAppEnvironmentId,
	RELAY_CONTENT_TYPE,
	RELAY_MAX_BYTES,
	RELAY_METHODS,
	requirementDigest,
	type UntrustedMarks,
} from '@fabrika/auth-core'
import { z } from 'zod'
import { type InstallationBrand, installationBrandSchema } from './brand'
import { type CspOrigins, cspOrigins, isCrossOrigin, isPolicyOrigin, MAX_CROSS_ORIGINS, MAX_CSP_ORIGINS, WORKER_BLOB_SOURCE } from './headers'
import { type OAuthProtectedResource, oauthProtectedResourceSchema, oauthRowScopesSchema } from './oauth-resource'

export * from './oauth-resource'

export const FABRIKA_PROXY_MANIFEST_JSON = 'FABRIKA_PROXY_MANIFEST_JSON'

interface ProxyAppBase {
	/** The IAM app id, used as the minted token audience: `<app>@<env>` for an application, a plain id for a platform service. */
	id: string
	/** Literal hostnames, lower-cased on parse; never patterns or host:port pairs. */
	hosts: string[]
	/** Private upstream dial address, for example `app:3000`. */
	upstream: string
	/** Browser-facing scheme used for login and handoff URLs, defaulting to https. */
	scheme: 'http' | 'https'
}

/** A contract application: its endpoint table, from which the proxy selects one endpoint per request (ADR-0022 rule 3). */
export interface ContractProxyApp extends ProxyAppBase {
	/** Array order carries no meaning; `planEndpoint` selects the most specific row. */
	endpoints: ProxyEndpointRow[]
	/** Literal prefixes reserved for procedures; a path under one reaches only an endpoint declared under it. */
	reservedPrefixes: string[]
	/** The digest of the contract the table was compiled from (`contractDigest`). */
	snapshot: string
	/** The contract's named CSP origins, which the proxy's header policy adds to their directives. */
	csp: CspOrigins
	/** The installation's Operations ingest origin, admitted by `connect-src`; absent when the producer knows none. */
	operationsOrigin?: string
	/**
	 * The origins the environment lists for its `crossOrigin: 'environment'` endpoints (ADR-0022 "Cross-origin
	 * endpoints"), from Control's registry, never from the contract; absent when it lists none.
	 */
	crossOrigins?: string[]
	/** The IAM app id `<app>@<env>` a dev sandbox entry (`dev:<app>:<workspace>`) mints for; absent on every other entry. */
	audience?: string
	/** The `Host` the proxy sends upstream in place of the client's; absent, the client's passes. */
	upstreamHost?: string
	/**
	 * The environment is taken offline: every request to its hosts answers 503 and nothing reaches its upstream. Absent on
	 * an entry that serves. Older proxies' strict parsers refuse it; a producer sends it only to a proxy that reads it.
	 */
	suspended?: true
	/**
	 * What the proxy serves at `/mcp` (ADR-0109). Present only when the contract declares a tool, so the path is the
	 * proxy's; absent, it is the application's as any other. Older proxies' strict parsers refuse it; a producer sends it
	 * only to a proxy that reads it.
	 */
	mcp?: ProxyMcp
}

/** An application's MCP server. Without a tool the environment serves none, and `/mcp` answers 404. */
export interface ProxyMcp {
	/** The contract's `displayName`, which a client may show; absent without one. */
	title?: string
	tools: McpToolDefinition[]
}

/** The IAM app id an entry's tokens are minted for and verified against: its `audience`, or else its id. */
export function audienceOf(entry: Pick<ContractProxyApp, 'id' | 'audience'>): string {
	return entry.audience ?? entry.id
}

/**
 * An installation service protected by an endpoint table (ADR-0022 "Installation entries"). Only trusted platform
 * composition writes `installation: true`; its rows may use the forms no application may declare, and its hop keeps
 * `Authorization`, sets no proxy secret but IAM's on the platform proxy, for attribution only, and leaves the service's
 * answers untouched.
 */
export interface InstallationProxyApp extends ProxyAppBase {
	installation: true
	/** Array order carries no meaning; `planEndpoint` selects the most specific row. */
	endpoints: InstallationProxyEndpointRow[]
	reservedPrefixes: string[]
	/** The resources a row that admits `oauth` is bound to, by the resource URI's path. */
	oauthResources?: OAuthProtectedResource[]
}

/** What a producer adds to a contract app's placement: the output of `contractProxyTable`. */
export type ContractProxyTable = Pick<ContractProxyApp, 'endpoints' | 'reservedPrefixes' | 'snapshot' | 'csp'>

/** Every entry is protected by an endpoint table: an application's, or an installation service's. */
export type ProxyApp = ContractProxyApp | InstallationProxyApp

/**
 * Whether an entry is an application: its hop carries the proxy secret, its answers get the header policy, and an
 * anonymous endpoint's request loses `Authorization`. Every other entry is an installation service.
 */
export function isApplicationEntry(app: ProxyApp): app is ContractProxyApp {
	return 'endpoints' in app && !('installation' in app)
}

interface ProxyEndpointExtras {
	/** `requirementDigest` of the row's rules and delegation; the proxy sends it as `X-Fabrika-Endpoint: <id>@<digest>`. */
	digest: string
	delegation: EndpointDelegation | null
}

/** A row a contract declares, as the proxy applies it: the rules without the schemas, plus the digest and the delegation. */
export type DeclaredProxyEndpointRow =
	| (
		& Pick<CredentialedEndpoint, 'id' | 'kind' | 'method' | 'path' | 'callers' | 'requirement' | 'admission' | 'crossOrigin' | 'response' | 'session'>
		& ProxyEndpointExtras
	)
	| (
		& Pick<
			Extract<EndpointRow, { requirement: null }>,
			'id' | 'kind' | 'method' | 'path' | 'callers' | 'requirement' | 'admission' | 'crossOrigin' | 'response' | 'cache' | 'authorization'
		>
		& {
			digest: string
			delegation: null
		}
	)

/** An endpoint row of an application table: a declared row, or the ops row that only platform composition adds. */
export type ProxyEndpointRow = DeclaredProxyEndpointRow | OpsProxyEndpointRow

/**
 * The canonical ops row (ADR-0069): Control's channel to an environment's object, which platform composition adds to an
 * application's table for a framework release that serves it. The parser admits only `opsProxyRow()`, field for field.
 */
export interface OpsProxyEndpointRow {
	id: string
	kind: 'protocol'
	method: typeof OPS_METHOD
	path: string
	callers: []
	requirement: null
	admission: BodyAdmission
	delegation: null
	digest: string
}

/** The ops row's body limit: every ops request is a small JSON object. */
export const OPS_ROW_MAX_BYTES = 64 * 1024

/** The ops row, digested like every row; the provider composes it and the framework checks `X-Fabrika-Endpoint` against it. */
export function opsProxyRow(): OpsProxyEndpointRow {
	const rules = {
		kind: 'protocol',
		method: OPS_METHOD,
		path: OPS_ROW_PATH,
		callers: [],
		requirement: null,
		admission: { contentTypes: [OPS_CONTENT_TYPE], maxBytes: OPS_ROW_MAX_BYTES },
		delegation: null,
	} satisfies Omit<OpsProxyEndpointRow, 'id' | 'digest'>
	return { id: OPS_ROW_ID, ...rules, digest: requirementDigest({ ...rules, oauth: null }) }
}

/** An installation row as the proxy applies it: the row with its digest and no delegation. */
export type InstallationProxyEndpointRow = InstallationEndpointRow & { digest: string; delegation: null }

/** Any row an endpoint table of the manifest holds. */
export type ManifestEndpointRow = ProxyEndpointRow | InstallationProxyEndpointRow

export interface ProxyManifest {
	apps: ProxyApp[]
	/**
	 * The installation's client logo for the pages the proxy answers with (ADR-0066). Absent, a page draws the fabrika
	 * mark. A producer sends it only to a proxy whose source parses it: an older parser refuses the key.
	 */
	brand?: InstallationBrand
}

const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/

/** Literal LDH hostnames only: Caddy reads wildcard labels and placeholders as routing patterns. */
export function isProxyHost(host: string): boolean {
	return host.length > 0 && host.length <= 253 && host.split('.').every((label) => label.length <= 63 && HOST_LABEL.test(label))
}

const DEV_SANDBOX_ID_PREFIX = 'dev'
/** The contract's application id rule (`CONTRACT_APP_ID_PATTERN` of `@fabrika/app`), which this module cannot import. */
const DEV_SANDBOX_APP_ID = /^[a-z0-9][a-z0-9-]*$/
const DEV_SANDBOX_WORKSPACE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export interface DevSandboxEntryId {
	readonly appId: string
	readonly workspaceId: string
}

/** The entry id of one workspace's dev sandbox, `dev:<appId>:<workspaceId>`. Throws on a part that would not parse back. */
export function devSandboxEntryId(appId: string, workspaceId: string): string {
	const id = `${DEV_SANDBOX_ID_PREFIX}:${appId}:${workspaceId}`
	if (parseDevSandboxEntryId(id) === null) throw new Error('a dev sandbox entry id needs a contract application id and a workspace UUID')
	return id
}

/** The parts of `dev:<appId>:<workspaceId>`, or null for any other string. */
export function parseDevSandboxEntryId(id: string): DevSandboxEntryId | null {
	const parts = id.split(':')
	if (parts.length !== 3) return null
	const [prefix = '', appId = '', workspaceId = ''] = parts
	return prefix === DEV_SANDBOX_ID_PREFIX && DEV_SANDBOX_APP_ID.test(appId) && DEV_SANDBOX_WORKSPACE_ID.test(workspaceId)
		? { appId, workspaceId }
		: null
}

/**
 * A dev sandbox entry names its application's audience, and only it does: the id itself is no IAM app id. An `@` id is
 * already its own audience, and a plain id is a platform audience.
 */
function checkAudience(app: Pick<ContractProxyApp, 'id' | 'audience'>, ctx: z.RefinementCtx): void {
	const sandbox = parseDevSandboxEntryId(app.id)
	if (sandbox === null) {
		if (app.audience !== undefined) ctx.addIssue({ code: 'custom', path: ['audience'], message: 'only a dev sandbox entry names an audience' })
		return
	}
	if (app.audience === undefined || parseAppEnvironmentId(app.audience)?.app !== sandbox.appId) {
		ctx.addIssue({ code: 'custom', path: ['audience'], message: "a dev sandbox entry's audience is its application's environment" })
	}
}

/** An id that holds `@` must be a whole `<app>@<env>`; a malformed one would mint for an app IAM never registered. */
const proxyAppIdSchema = z.string().min(1).refine((id) => !id.includes(APP_ENVIRONMENT_SEPARATOR) || parseAppEnvironmentId(id) !== null)

const proxyAppScheme = z.preprocess((value) => typeof value === 'string' ? value : undefined, z.enum(['http', 'https']).default('https'))
const proxyAppFields = {
	id: proxyAppIdSchema,
	hosts: z.array(z.string().toLowerCase().refine(isProxyHost)).min(1),
	upstream: z.string().min(1),
}

/** Each resource once, on one of the entry's own hosts and its scheme. */
function checkOAuthResources(app: Pick<InstallationProxyApp, 'hosts' | 'scheme' | 'oauthResources'>, ctx: z.RefinementCtx): void {
	const resources = new Set<string>()
	const metadata = new Set<string>()
	for (const resource of app.oauthResources ?? []) {
		const url = new URL(resource.resource)
		if (
			resources.has(resource.resource) || metadata.has(resource.resourceMetadata) || !app.hosts.includes(url.hostname)
			|| url.protocol !== `${app.scheme}:`
		) {
			ctx.addIssue({ code: 'custom', message: 'invalid OAuth resource binding' })
		}
		resources.add(resource.resource)
		metadata.add(resource.resourceMetadata)
	}
}

const nameSchema = z.string().min(1)
const callerSchema = z.custom<Caller>((value) =>
	value === 'human' || value === 'machine' || value === 'agent' || value === 'link' || (typeof value === 'string' && /^app:[^\s@]+$/.test(value))
)
const accessFormSchema = z.discriminatedUnion('form', [
	z.object({ form: z.literal('over'), dimension: nameSchema }).strict(),
	z.object({ form: z.literal('in'), dimension: nameSchema, from: nameSchema }).strict(),
	z.object({ form: z.literal('on'), dimension: nameSchema, from: nameSchema.nullable() }).strict(),
	z.object({ form: z.literal('creates'), dimension: nameSchema }).strict(),
	z.object({ form: z.literal('app') }).strict(),
])
const capabilityFormSchema = z.discriminatedUnion('form', [
	z.object({ form: z.literal('over'), dimension: nameSchema }).strict(),
	z.object({ form: z.literal('in'), dimension: nameSchema, from: nameSchema }).strict(),
	z.object({ form: z.literal('on'), dimension: nameSchema, from: nameSchema }).strict(),
])
const capabilitySchema = z.object({ action: nameSchema, access: capabilityFormSchema }).strict()
const requirementSchema = z.discriminatedUnion('kind', [
	z.object({ kind: z.literal('member') }).strict(),
	z.object({ kind: z.literal('action'), action: nameSchema, access: accessFormSchema }).strict(),
	z.object({
		kind: z.literal('anyOf'),
		actions: z.tuple([nameSchema, nameSchema]).rest(nameSchema).refine(isAnyOfList, `two to ${MAX_ANY_OF} distinct actions, sorted`),
		access: z.object({ form: z.literal('app') }).strict(),
	}).strict(),
	z.object({
		kind: z.literal('capabilities'),
		capabilities: z.record(nameSchema, capabilitySchema).refine((capabilities) => Object.keys(capabilities).length >= 2, 'at least two capabilities'),
	}).strict(),
])
// `*/*` admits any media type, so only a relay row's own admission may name it.
const admissionSchema = z.object({
	contentTypes: z.array(nameSchema.refine((type) => type !== RELAY_CONTENT_TYPE)).nonempty(),
	maxBytes: z.number().int().positive().nullable(),
}).strict()

const endpointRuleFields = {
	id: nameSchema,
	method: z.enum(['GET', 'POST']),
	path: z.string().startsWith('/'),
	admission: admissionSchema.nullable(),
	digest: z.string().refine(isDigest),
}
/**
 * One row a contract declares, of a contract app's endpoint table; it refuses a digest that does not describe the row's
 * rules. It never admits the ops row, which only `contractProxyAppSchema` reads.
 */
export const proxyEndpointRowSchema = z.union([
	z.object({
		...endpointRuleFields,
		kind: z.enum(['query', 'mutation', 'spa', 'upload', 'download']),
		callers: z.array(callerSchema).nonempty(),
		requirement: requirementSchema,
		delegation: z.enum(['members', 'creates']).nullable(),
		crossOrigin: z.literal('environment').optional(),
		response: z.enum(['file', 'inline-file']).optional(),
		session: z.literal('live').optional(),
	}).strict(),
	z.object({
		...endpointRuleFields,
		kind: z.enum(['health', 'form', 'webhook', 'link-spa', 'public']),
		callers: z.tuple([]),
		requirement: z.null(),
		delegation: z.null(),
		crossOrigin: z.enum(['environment', 'any']).optional(),
		response: z.enum(['file', 'inline-file']).optional(),
		cache: z.union([z.literal('immutable'), z.object({ maxAgeSeconds: z.number().int().min(1).max(MAX_CACHE_AGE_SECONDS) }).strict()]).optional(),
		authorization: z.literal('forward').optional(),
	}).strict(),
	// The live connection's row (ADR-0105): one fixed path, a person who holds the application, no body and no other origin.
	z.object({
		...endpointRuleFields,
		kind: z.literal('live'),
		method: z.literal('GET'),
		path: z.literal(LIVE_SOCKET_PATH),
		admission: z.null(),
		callers: z.tuple([z.literal('human')]),
		requirement: z.object({ kind: z.literal('member') }).strict(),
		delegation: z.null(),
	}).strict(),
	// A relay row (ADR-0100): any media type up to its bound, below a terminal wildcard, the caller's own Authorization
	// forwarded; the only row of the methods PUT, PATCH and DELETE.
	z.object({
		...endpointRuleFields,
		kind: z.literal('relay'),
		method: z.enum(RELAY_METHODS),
		path: endpointRuleFields.path.refine(isRelayPath),
		admission: z.object({
			contentTypes: z.tuple([z.literal(RELAY_CONTENT_TYPE)]),
			maxBytes: z.number().int().positive().max(RELAY_MAX_BYTES),
		}).strict(),
		callers: z.tuple([]),
		requirement: z.null(),
		delegation: z.null(),
		authorization: z.literal('forward'),
	}).strict(),
	// A public SPA is a fixed static row: it serves GET only and admits no body.
	z.object({
		...endpointRuleFields,
		kind: z.literal('public-spa'),
		method: z.literal('GET'),
		admission: z.null(),
		callers: z.tuple([]),
		requirement: z.null(),
		delegation: z.null(),
	}).strict(),
]).refine(
	(row) => crossOriginAllowed(row.kind, 'crossOrigin' in row ? row.crossOrigin : undefined),
	'this endpoint kind cannot be called cross-origin',
).refine(
	(row) => !('response' in row) || row.response === undefined || FILE_RESPONSE_KINDS.includes(row.kind),
	'only a procedure answers a stored file',
).refine(
	(row) => !('cache' in row) || row.cache === undefined || (row.kind === 'public' && row.method === 'GET'),
	'only a public GET query caches its answer',
).refine(
	(row) => !('authorization' in row) || row.authorization === undefined || row.kind === 'webhook' || row.kind === 'relay',
	"only a webhook or a relay forwards the request's Authorization",
).refine(
	(row) => !('session' in row) || row.session === undefined || mayRequireLiveSession(row),
	"only a query or a mutation whose one caller is 'human', called from its own origin, requires a live session",
).refine(
	(row) => row.digest === requirementDigest(row),
	'endpoint digest does not match its rules',
) satisfies z.ZodType<
	DeclaredProxyEndpointRow,
	z.ZodTypeDef,
	unknown
>

const OPS_ROW = opsProxyRow()

/** The ops row exactly as `opsProxyRow()` builds it: every field a literal, its digest included. */
const opsProxyEndpointRowSchema = z.object({
	id: z.literal(OPS_ROW_ID),
	kind: z.literal('protocol'),
	method: z.literal(OPS_METHOD),
	path: z.literal(OPS_ROW_PATH),
	callers: z.tuple([]),
	requirement: z.null(),
	admission: z.object({ contentTypes: z.tuple([z.literal(OPS_CONTENT_TYPE)]), maxBytes: z.literal(OPS_ROW_MAX_BYTES) }).strict(),
	delegation: z.null(),
	digest: z.literal(OPS_ROW.digest),
}).strict() satisfies z.ZodType<OpsProxyEndpointRow, z.ZodTypeDef, unknown>

/** Only an RPC procedure, a public procedure and a form open to another origin, and only the anonymous two to any (ADR-0022). */
function crossOriginAllowed(kind: DeclaredProxyEndpointRow['kind'], form: CrossOriginForm | undefined): boolean {
	return form === undefined || (CROSS_ORIGIN_KINDS.includes(kind) && (form !== 'any' || ANY_ORIGIN_KINDS.includes(kind)))
}

/** Exact origins, each once, never one of the entry's own hosts: its own pages are not cross-origin. */
function checkCrossOrigins(app: Pick<ContractProxyApp, 'hosts' | 'crossOrigins'>, ctx: z.RefinementCtx): void {
	const origins = app.crossOrigins ?? []
	// A refinement runs over an origin its element check already refused, so the host is read without throwing.
	if (new Set(origins).size !== origins.length || origins.some((origin) => !isCrossOrigin(origin) || app.hosts.includes(new URL(origin).hostname))) {
		ctx.addIssue({ code: 'custom', message: 'invalid cross-origin list' })
	}
}

const cspOriginSchema = z.string().refine((value) => isPolicyOrigin(value))
const cspDirectiveSchema = z.array(cspOriginSchema).max(MAX_CSP_ORIGINS)
const cspOriginsSchema = z.object({
	connectSrc: cspDirectiveSchema,
	imgSrc: cspDirectiveSchema,
	frameAncestors: cspDirectiveSchema,
	// A manifest written before these four directives existed names none of them.
	scriptSrc: cspDirectiveSchema.default([]),
	frameSrc: cspDirectiveSchema.default([]),
	styleSrc: cspDirectiveSchema.default([]),
	fontSrc: cspDirectiveSchema.default([]),
	// Only a challenge widget's workers need it, and its one source is `blob:`; absent everywhere else.
	workerSrc: z.tuple([z.literal(WORKER_BLOB_SOURCE)]).optional(),
	// Only a contract that declares them; absent everywhere else. An older proxy's parser refuses the whole manifest.
	camera: z.literal(true).optional(),
	wasm: z.literal(true).optional(),
}).strict() satisfies z.ZodType<CspOrigins, z.ZodTypeDef, unknown>

const untrustedMarksSchema: z.ZodType<UntrustedMarks> = z.lazy(() =>
	z.object({
		source: z.enum(['call', 'chat', 'email', 'file', 'form', 'web', 'mixed']).optional(),
		fields: z.record(untrustedMarksSchema).optional(),
		elements: z.array(untrustedMarksSchema.nullable()).optional(),
		items: untrustedMarksSchema.optional(),
		values: untrustedMarksSchema.optional(),
	}).strict()
)
const jsonSchemaSchema = z.record(z.unknown()).refine((schema) => schema['type'] === 'object', 'a tool takes and answers an object')
const mcpSchema = z.object({
	title: nameSchema.optional(),
	tools: z.array(
		z.object({
			name: z.string().regex(MCP_TOOL_NAME),
			description: nameSchema,
			endpoint: nameSchema,
			inputSchema: jsonSchemaSchema,
			outputSchema: jsonSchemaSchema,
			annotations: z.object({
				readOnlyHint: z.boolean(),
				destructiveHint: z.boolean().optional(),
				idempotentHint: z.boolean().optional(),
			}).strict(),
			keyed: z.literal(true).optional(),
			wrapped: z.literal(true).optional(),
			untrusted: untrustedMarksSchema.optional(),
		}).strict(),
	).max(MCP_LIMITS.tools),
}).strict() satisfies z.ZodType<ProxyMcp, z.ZodTypeDef, unknown>

/** Each tool once by its name, each an RPC procedure of the entry that admits `agent`. */
function checkMcp(app: Pick<ContractProxyApp, 'endpoints' | 'mcp'>, ctx: z.RefinementCtx): void {
	const tools = app.mcp?.tools ?? []
	const callable = new Set(
		app.endpoints.filter((row) =>
			(row.kind === 'query' || row.kind === 'mutation') && row.response === undefined && row.callers.some((caller) => caller === AGENT_CALLER)
		)
			.map((row) => row.id),
	)
	if (new Set(tools.map((tool) => tool.name)).size !== tools.length || tools.some((tool) => !callable.has(tool.endpoint))) {
		ctx.addIssue({ code: 'custom', path: ['mcp'], message: 'a tool is a procedure an agent may call, under a name of its own' })
	}
}

// Strict: a key the proxy does not read (`gates`, or an installation entry's field) is refused, never ignored.
export const contractProxyAppSchema = z.object({
	...proxyAppFields,
	scheme: proxyAppScheme,
	endpoints: z.array(z.union([proxyEndpointRowSchema, opsProxyEndpointRowSchema])),
	reservedPrefixes: z.array(z.string()),
	snapshot: z.string().refine(isDigest),
	csp: cspOriginsSchema,
	operationsOrigin: z.string().refine((value) => isPolicyOrigin(value, ['https:', 'http:'])).optional(),
	crossOrigins: z.array(z.string().refine(isCrossOrigin)).nonempty().max(MAX_CROSS_ORIGINS).optional(),
	audience: z.string().refine((value) => parseAppEnvironmentId(value) !== null).optional(),
	upstreamHost: z.string().refine(isProxyHost).optional(),
	suspended: z.literal(true).optional(),
	mcp: mcpSchema.optional(),
}).strict().superRefine((app, ctx) => {
	checkAudience(app, ctx)
	checkCrossOrigins(app, ctx)
	checkMcp(app, ctx)
	// Only the ops row lies under the ops prefix: another row there would be an application route at a platform path.
	if (app.endpoints.some((row) => row.path.startsWith(OPS_PREFIX) && row.kind !== 'protocol')) {
		ctx.addIssue({ code: 'custom', message: 'only the ops row serves the ops prefix' })
	}
	// A method the relay does not declare is refused under its prefix, never served by a root SPA (ADR-0100).
	if (app.endpoints.some((row) => row.kind === 'relay' && !app.reservedPrefixes.includes(row.path.slice(0, -'/*'.length)))) {
		ctx.addIssue({ code: 'custom', path: ['reservedPrefixes'], message: 'a relay row reserves its prefix' })
	}
	checkEndpointTable(app, ctx)
}) satisfies z.ZodType<ContractProxyApp, z.ZodTypeDef, unknown>

function checkEndpointTable(app: Pick<ContractProxyApp | InstallationProxyApp, 'endpoints' | 'reservedPrefixes'>, ctx: z.RefinementCtx): void {
	try {
		compileEndpointTable<ManifestEndpointRow>(app)
	} catch (error) {
		if (!(error instanceof EndpointTableError)) throw error
		ctx.addIssue({ code: 'custom', message: 'ambiguous or invalid endpoint table' })
	}
}

const installationRuleFields = {
	id: nameSchema,
	method: z.enum(['GET', 'POST', '*']),
	path: z.string().startsWith('/'),
	admission: admissionSchema.nullable(),
	delegation: z.null(),
	digest: z.string().refine(isDigest),
}
/** One row of an installation entry: the installation forms, and no application form but `health`. */
export const installationProxyEndpointRowSchema = z.union([
	z.object({
		...installationRuleFields,
		kind: z.literal('service'),
		callers: z.array(z.enum(['human', 'machine', 'oauth'])).nonempty(),
		requirement: z.object({ kind: z.literal('authenticated') }).strict(),
		oauth: z.object({ scopes: oauthRowScopesSchema }).strict().nullable(),
	}).strict().refine((row) => row.callers.includes('oauth') === (row.oauth !== null), 'oauth scopes belong to a row that admits oauth'),
	z.object({
		...installationRuleFields,
		kind: z.enum(['protocol', 'health']),
		callers: z.tuple([]),
		requirement: z.null(),
		oauth: z.null(),
	}).strict(),
]).refine((row) => row.digest === requirementDigest(row), 'endpoint digest does not match its rules') satisfies z.ZodType<
	InstallationProxyEndpointRow,
	z.ZodTypeDef,
	unknown
>

/** The registered resource a row that admits `oauth` is bound to: the one whose URI path is the row's path. */
export function oauthResourceOfRow(
	app: Pick<InstallationProxyApp, 'oauthResources'>,
	row: Pick<InstallationProxyEndpointRow, 'path'>,
): OAuthProtectedResource | null {
	return app.oauthResources?.find((resource) => new URL(resource.resource).pathname === row.path) ?? null
}

/**
 * An installation entry. Only platform composition writes the marker; the parser refuses one whose id holds `@`,
 * that carries what only an application has, or whose `oauth` row is bound to no registered resource.
 */
export const installationProxyAppSchema = z.object({
	...proxyAppFields,
	scheme: proxyAppScheme,
	installation: z.literal(true),
	endpoints: z.array(installationProxyEndpointRowSchema),
	reservedPrefixes: z.array(z.string()),
	oauthResources: z.array(oauthProtectedResourceSchema).min(1).optional(),
}).strict().superRefine((app, ctx) => {
	if (app.id.includes(APP_ENVIRONMENT_SEPARATOR)) {
		ctx.addIssue({ code: 'custom', message: 'an installation entry is no application environment' })
	}
	checkOAuthResources(app, ctx)
	const paths = (app.oauthResources ?? []).map((resource) => new URL(resource.resource).pathname)
	if (new Set(paths).size !== paths.length) {
		ctx.addIssue({ code: 'custom', message: 'two OAuth resources on one path' })
	}
	for (const row of app.endpoints) {
		if (row.oauth === null) continue
		const resource = oauthResourceOfRow(app, row)
		if (resource === null || !row.oauth.scopes.every((scope) => resource.scopesSupported.includes(scope))) {
			ctx.addIssue({ code: 'custom', message: 'unregistered OAuth row' })
		}
	}
	checkEndpointTable(app, ctx)
}) satisfies z.ZodType<InstallationProxyApp, z.ZodTypeDef, unknown>

export const proxyAppSchema = z.union([contractProxyAppSchema, installationProxyAppSchema]) satisfies z.ZodType<
	ProxyApp,
	z.ZodTypeDef,
	unknown
>

/**
 * The manifest form of a compiled contract: every endpoint's rules with their digest and delegation, the reserved
 * prefixes, the contract digest and the named CSP origins. Producers call this; they never assemble rows by hand.
 * `digest` is the one the application's own release computes; Control passes it for an artifact it upcast from an
 * older release's (ADR-0062). `ops` adds the ops row, which only platform composition asks for and the artifact never
 * carries.
 */
export function contractProxyTable(
	artifact: ContractArtifact,
	digest: string = contractDigest(artifact),
	options: { readonly ops?: boolean } = {},
): ContractProxyTable {
	return {
		endpoints: artifact.endpoints.map((row): ProxyEndpointRow => {
			const rules = {
				id: row.id,
				method: row.method,
				path: row.path,
				admission: row.admission,
				...(row.crossOrigin === undefined ? {} : { crossOrigin: row.crossOrigin }),
				...(row.response === undefined ? {} : { response: row.response }),
			}
			if (row.requirement === null) {
				const cache = row.cache === undefined ? {} : { cache: row.cache }
				const authorization = row.authorization === undefined ? {} : { authorization: row.authorization }
				const anonymous = { ...rules, ...cache, ...authorization, kind: row.kind, callers: row.callers, requirement: null, delegation: null }
				return { ...anonymous, digest: requirementDigest(anonymous) }
			}
			const credentialed = {
				...rules,
				kind: row.kind,
				callers: row.callers,
				requirement: row.requirement,
				delegation: endpointDelegation(artifact, row),
				...(row.session === undefined ? {} : { session: row.session }),
			}
			return { ...credentialed, digest: requirementDigest(credentialed) }
		}).concat(options.ops === true ? [opsProxyRow()] : []),
		reservedPrefixes: [...artifact.reservedPrefixes],
		snapshot: digest,
		csp: cspOrigins(artifact.csp),
	}
}

/**
 * What an environment serves at `/mcp`: the contract's tools, or none of them when it is switched off. `undefined` for a
 * contract that declares no tool, whose `/mcp` stays the application's own path.
 */
export function contractProxyMcp(artifact: ContractArtifact, served: boolean): ProxyMcp | undefined {
	if (artifact.mcpTools === undefined) return undefined
	return { ...(artifact.displayName === undefined ? {} : { title: artifact.displayName }), tools: served ? mcpToolDefinitions(artifact) : [] }
}

/** Where and how a producer serves one contract application. */
export interface ContractEntryPlacement {
	readonly id: string
	readonly hosts: readonly string[]
	readonly upstream: string
	readonly scheme: 'http' | 'https'
	/** The approved contract's table, from `contractProxyTable`. */
	readonly table: ContractProxyTable
	readonly operationsOrigin?: string
	/** The environment's list from Control's registry; an empty one is omitted. */
	readonly crossOrigins?: readonly string[]
	/** A dev sandbox entry's `<app>@<env>`; see `ContractProxyApp.audience`. */
	readonly audience?: string
	readonly upstreamHost?: string
	/** See `ContractProxyApp.suspended`; false or absent serves the entry. */
	readonly suspended?: boolean
	/** `contractProxyMcp`'s, for a proxy that reads it; see `ContractProxyApp.mcp`. */
	readonly mcp?: ProxyMcp
}

/**
 * What the proxy of one older platform release parses of an application's manifest entry: a row, and the entry's CSP
 * directives, each by that release's own parser (ADR-0062); and whether it serves the sign-out (ADR-0067 §5).
 */
export interface OlderProxyReader {
	readonly row: (row: ProxyEndpointRow) => boolean
	readonly csp: (csp: CspOrigins) => boolean
	readonly signsOut: boolean
}

/**
 * The proxies of the older releases a pin may run whose parsers Control holds. A pin's release is not recorded, so what
 * any of them reads is what the pin may read.
 */
export type OlderProxyReaders = readonly [OlderProxyReader, ...OlderProxyReader[]]

/**
 * A contract application's manifest entry: the one form every producer builds. Refused when the proxy's own parser
 * would refuse it, naming the fields and never their values, because an origin with userinfo may carry a key.
 */
export function contractProxyEntry(placement: ContractEntryPlacement): ContractProxyApp {
	const { table, operationsOrigin, crossOrigins = [], audience, upstreamHost, suspended = false, mcp } = placement
	const entry: ContractProxyApp = {
		id: placement.id,
		hosts: [...placement.hosts],
		upstream: placement.upstream,
		scheme: placement.scheme,
		endpoints: table.endpoints,
		reservedPrefixes: table.reservedPrefixes,
		snapshot: table.snapshot,
		csp: table.csp,
		...(operationsOrigin === undefined ? {} : { operationsOrigin }),
		...(crossOrigins.length === 0 ? {} : { crossOrigins: [...crossOrigins] }),
		...(audience === undefined ? {} : { audience }),
		...(upstreamHost === undefined ? {} : { upstreamHost }),
		...(suspended ? { suspended: true } : {}),
		...(mcp === undefined ? {} : { mcp }),
	}
	const parsed = contractProxyAppSchema.safeParse(entry)
	if (!parsed.success) {
		const fields = new Set(parsed.error.issues.map((issue) => issue.path.length === 0 ? issue.message : issue.path.join('.')))
		throw new Error(`proxy entry \`${placement.id}\` is one the proxy manifest refuses (${[...fields].join('; ')})`)
	}
	return entry
}

/** What a producer adds to an installation service's placement: the output of `serviceProxyTable`. */
export type InstallationProxyTable = Pick<InstallationProxyApp, 'installation' | 'endpoints' | 'reservedPrefixes'>

/**
 * The manifest form of a service contract: every row with its digest. Without an authorization server (`oauth:
 * false`) every row that admits `oauth` is dropped, because the parser refuses such a row without its registered
 * resource; the service must then serve the same table, or the dropped path answers 503 there.
 */
export function serviceProxyTable(service: InstallationEndpointTable, options: { readonly oauth: boolean }): InstallationProxyTable {
	return {
		installation: true,
		endpoints: service.endpoints
			.filter((row) => options.oauth || row.oauth === null)
			.map((row): InstallationProxyEndpointRow => {
				const rules = { ...row, delegation: null }
				return { ...rules, digest: requirementDigest(rules) }
			}),
		reservedPrefixes: [...service.reservedPrefixes],
	}
}

/** The first host two apps (or one app twice) claim, or null. A host belongs to exactly one app. */
export function findDuplicateProxyHost(apps: readonly Pick<ProxyApp, 'hosts'>[]): string | null {
	const hosts = new Set<string>()
	for (const host of apps.flatMap((app) => app.hosts)) {
		if (hosts.has(host)) return host
		hosts.add(host)
	}
	return null
}

export const proxyManifestSchema = z.object({
	apps: z.array(proxyAppSchema),
	brand: installationBrandSchema.optional(),
}).strict().superRefine(({ apps }, ctx) => {
	if (new Set(apps.map((app) => app.id)).size !== apps.length) ctx.addIssue({ code: 'custom', message: 'duplicate proxy app id' })
	if (findDuplicateProxyHost(apps) !== null) ctx.addIssue({ code: 'custom', message: 'duplicate proxy host' })
}) satisfies z.ZodType<ProxyManifest, z.ZodTypeDef, unknown>

export function parseProxyManifest(value: unknown): ProxyManifest | null {
	const result = proxyManifestSchema.safeParse(value)
	return result.success ? result.data : null
}

export function parseProxyManifestJson(value: string): ProxyManifest | null {
	let parsed: unknown
	try {
		parsed = JSON.parse(value)
	} catch {
		return null
	}
	return parseProxyManifest(parsed)
}

export function encodeProxyManifestJson(manifest: ProxyManifest): string {
	return JSON.stringify(manifest)
}
