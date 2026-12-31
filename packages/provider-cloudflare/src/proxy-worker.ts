import {
	answersFile,
	type EndpointCache,
	type IamGrantRpc,
	type IamRevocationRpc,
	MCP_PATH,
	parseEndpointHeader,
	rawRequestTarget,
	recordRequestId,
} from '@fabrika/auth-core'
import type { DelegationIssuer, IamGateway, ProxyLogger, VerifyService } from '@fabrika/proxy-core'
import {
	admitsAgent,
	AGENT_METADATA_PATH,
	CLIENT_ADDRESS_HEADER,
	consoleLogger,
	createVerifyService,
	DEFAULT_VERIFY_PATH,
	ENDPOINT_HEADER,
	errorAnswer,
	type ErrorPageStatus,
	FORWARDED_HOST_HEADER,
	FORWARDED_METHOD_HEADER,
	FORWARDED_PROTO_HEADER,
	FORWARDED_URI_HEADER,
	isPageNavigation,
	MCP_SERVICE_PATH,
	MemoryTokenCache,
	newRequestId,
	OAUTH_METADATA_VERIFY_PATH,
	PREFLIGHT_HEADER,
	REQUEST_ID_HEADER,
	SERVER_TIMING_HEADER,
	serverTiming,
	servesMcp,
	stripClientAsserted,
	upstreamHeaders,
} from '@fabrika/proxy-core'
import {
	appFileTreatment,
	appHeaderPolicy,
	applyAnswerCache,
	applyCrossOriginHeaders,
	applyFileTreatment,
	applyHeaderPolicy,
	crossOriginHeaders,
	type HeaderPolicy,
	inlineFileTypes,
	withResponseHeaders,
} from '@fabrika/proxy-core/headers'
import { type ContractProxyApp, isApplicationEntry, parseProxyManifestJson, type ProxyApp, type ProxyManifest } from '@fabrika/proxy-core/manifest'

/**
 * Cloudflare's managed client address — this composition's answer to "who is the client".
 *
 * The edge writes it on every request it forwards and replaces a caller-supplied one, which is what
 * makes it usable as a limiter key and is why a Worker has no need of `X-Forwarded-For`. It stays a
 * LOCAL constant rather than moving into `@fabrika/auth-core`: it is a fact about one provider's edge,
 * and the shared kernel must not name a provider (ADR-0011).
 *
 * Absent — a `wrangler dev`-style local run, or a request arriving over a service binding rather than
 * the edge — means this hop cannot see the client, so nothing is injected and the upstream falls back
 * to its deployment-wide bucket.
 */
const CLOUDFLARE_CLIENT_ADDRESS_HEADER = 'CF-Connecting-IP'

export interface CloudflareProxyEnv {
	readonly IAM?: unknown
	/** The manifest JSON the handler serves; the deployed Worker passes the one baked into its bundle. */
	readonly FABRIKA_PROXY_MANIFEST_JSON?: string
	readonly FABRIKA_IAM_ISSUER?: string
	readonly [binding: string]: unknown
}

interface WorkerService {
	fetch(request: Request): Promise<Response>
}

/** `context` is the invocation's execution context, read only for its tracing (`recordRequestId`). */
type ProxyFetch = (request: Request, context?: unknown) => Promise<Response>

/**
 * A failure the Worker answers itself: the status's page to a navigation that does not select a download endpoint
 * (whose file treatment would save the page as a file), its fixed text to everything else.
 */
function failure(status: ErrorPageStatus, text: string, request: Request, download: boolean, manifest: ProxyManifest | null): Response {
	return errorAnswer(status, text, !download && isPageNavigation(request.headers), manifest?.brand ?? null)
}

let cached: {
	readonly manifestJson: string
	readonly iam: IamGateway
	readonly issuer: string
	readonly handler: ProxyFetch
} | undefined

/**
 * The issuer in the form the token's `iss` is compared against — `new URL(...).origin`, http(s) only.
 * Null when it is unusable, which must refuse to serve rather than boot: jose compares `iss`
 * byte-for-byte, so an absent or unparseable issuer does not degrade, it fails EVERY verification as
 * if the token were forged. The Bun composition gets this from `readProxyEnv`, which this Worker does
 * not run — the check has to exist on both or the invariant only holds on one provider.
 */
function canonicalIssuer(raw: string | undefined): string | null {
	if (raw === undefined || raw.trim() === '') return null
	try {
		const url = new URL(raw.trim())
		return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null
	} catch {
		return null
	}
}

/** Factory exported for Lopata and unit tests; production uses the default Worker fetch below. */
export function createCloudflareProxyHandler(env: CloudflareProxyEnv, logger: ProxyLogger = consoleLogger): ProxyFetch {
	const manifestJson = env.FABRIKA_PROXY_MANIFEST_JSON ?? ''
	const parsed = manifestJson === '' ? null : parseProxyManifestJson(manifestJson)
	const manifest = parsed !== null && validManifest(parsed) ? parsed : null
	const canonical = canonicalIssuer(env.FABRIKA_IAM_ISSUER)
	if (!isIamGateway(env.IAM) || manifest === null || canonical === null) return unavailable(manifest)
	const issuer = canonical

	if (cached?.manifestJson === manifestJson && cached.iam === env.IAM && cached.issuer === issuer) {
		return cached.handler
	}

	const verify = createVerifyService({
		manifest,
		iam: env.IAM,
		issuer,
		cache: new MemoryTokenCache(),
		logger,
		// Until IAM's binding serves `requestDelegation`, no delegation grant is obtained here.
		delegations: isDelegationIssuer(env.IAM) ? env.IAM : null,
		// A service binding stub answers every method name; one IAM does not serve rejects, and `callIam` makes that a 503.
		grants: isGrantExchanger(env.IAM) ? env.IAM : null,
		// The same holds for the revocation feed: an IAM without it rejects, and the proxy then serves no cached token.
		revocations: isRevocationFeed(env.IAM) ? env.IAM : null,
		forward: async (app, request) => {
			const upstream = env[app.upstream]
			if (!isWorkerService(upstream)) throw new Error('the application has no service binding')
			return await upstream.fetch(request)
		},
	})
	const handler = proxyHandler(env, manifest, verify)
	cached = { manifestJson, iam: env.IAM, issuer, handler }
	return handler
}

/**
 * The fixed 503 of a Worker that cannot serve. A host the manifest still names as an application gets that
 * application's treatment, its transport header included; without a usable manifest no host is known.
 */
function unavailable(manifest: ProxyManifest | null): ProxyFetch {
	return (request) => {
		const app = manifest === null ? null : findApp(manifest, new URL(request.url))
		const answer = failure(503, 'proxy unavailable', request, false, manifest)
		return Promise.resolve(
			app === null || !isApplicationEntry(app) ? answer : withResponseHeaders(answer, contractAnswerHeaders(app)(null, answer.status)),
		)
	}
}

function proxyHandler(env: CloudflareProxyEnv, manifest: ProxyManifest, verify: VerifyService): ProxyFetch {
	const answerHeaders = new Map<string, AnswerHeaders>()
	for (const app of manifest.apps) {
		if (isApplicationEntry(app)) answerHeaders.set(app.id, contractAnswerHeaders(app))
	}
	return async (request, context) => {
		const url = new URL(request.url)
		const app = findApp(manifest, url)
		const isMetadata = app !== null && isOAuthMetadataPath(app, url)
		const isMcp = app !== null && isMcpPath(app, url)
		const clientAddress = request.headers.get(CLOUDFLARE_CLIENT_ADDRESS_HEADER)
		const headers = new Headers(request.headers)
		// The same strips the generated Caddy route does: a client may assert neither the injected token,
		// nor the request id that lands in IAM's audit trail, nor the client address an upstream limits
		// on. The first two come back from the decision; the third is re-derived below from the edge.
		stripClientAsserted(headers)
		headers.set(FORWARDED_METHOD_HEADER, request.method)
		// The RAW target, so the decision's canonical-path check sees what the upstream will receive:
		// `url.pathname` has already had its dot segments resolved.
		const target = rawRequestTarget(request.url)
		headers.set(FORWARDED_URI_HEADER, `${target.pathname}${target.search}`)
		headers.set(FORWARDED_HOST_HEADER, url.host)
		headers.set(FORWARDED_PROTO_HEADER, url.protocol === 'http:' ? 'http' : 'https')
		if (clientAddress !== null && clientAddress !== '') headers.set(CLIENT_ADDRESS_HEADER, clientAddress)

		// The tools' answer is the whole answer, and only their request keeps its method and its body (ADR-0109).
		if (isMcp) {
			// The id is made here, because the application's request is the service's: this Worker never sees it.
			const requestId = newRequestId()
			headers.set(REQUEST_ID_HEADER, requestId)
			recordRequestId(context, requestId)
			return await verify(new Request(new Request(`${SERVICE_ORIGIN}${MCP_SERVICE_PATH}`, request), { headers }))
		}
		const verification = await verify(
			new Request(`${SERVICE_ORIGIN}${isMetadata ? OAUTH_METADATA_VERIFY_PATH : DEFAULT_VERIFY_PATH}`, { method: 'GET', headers }),
		)
		if (!verification.ok || isMetadata) return verification
		// The application's trace records the same id: the hop below carries no trace context.
		recordRequestId(context, verification.headers.get(REQUEST_ID_HEADER))
		// An admitted preflight: the decision's 2xx is the whole answer, and the application never sees the request.
		if (verification.headers.get(PREFLIGHT_HEADER) === '1') return withResponseHeaders(verification, (headers) => headers.delete(PREFLIGHT_HEADER))

		if (app === null) return failure(404, 'not found', request, false, manifest)
		const treatment = answerHeaders.get(app.id)
		const endpoint = verification.headers.get(ENDPOINT_HEADER)
		const download = selectsDownload(app, endpoint)
		const upstream = env[app.upstream]
		if (!isWorkerService(upstream)) {
			const unavailable = failure(503, 'proxy unavailable', request, download, manifest)
			return treatment === undefined ? unavailable : withResponseHeaders(unavailable, treatment(endpoint, unavailable.status))
		}

		// Built from the ORIGINAL headers: the strips above were applied to the verify subrequest, not to this one.
		const forwarded = upstreamHeaders(request.headers, { decision: verification.headers, clientAddress, application: isApplicationEntry(app) })

		// The decision measured itself only for a person signed in by the session, and only their answer says how long the wait was.
		const timing = verification.headers.get(SERVER_TIMING_HEADER)
		const started = performance.now()
		let answer: Response
		try {
			// `manual`, as an incoming request already is: the application's own redirect is the answer, passed to the caller.
			answer = await upstream.fetch(new Request(request, { headers: forwarded, redirect: 'manual' }))
		} catch {
			// Nothing of the error is answered or logged: it can carry the upstream request, a token header included.
			answer = failure(502, 'bad gateway', request, download, manifest)
		}
		const waited = serverTiming('app', performance.now() - started)
		// Appended, so an upstream's own metrics stay. A WebSocket's handshake keeps its headers as they are.
		const timed = (headers: Headers): void => {
			if (timing === null || answer.status === 101) return
			headers.append(SERVER_TIMING_HEADER, timing)
			if (waited !== null) headers.append(SERVER_TIMING_HEADER, waited)
		}
		if (treatment === undefined) return timing === null ? answer : withResponseHeaders(answer, timed)
		// The treatment deleted the application's own `Access-Control-*`; only the origin the decision admitted is set.
		const allowOrigin = verification.headers.get(ALLOW_ORIGIN_HEADER)
		return withResponseHeaders(answer, (headers) => {
			treatment(endpoint, answer.status)(headers)
			if (allowOrigin !== null) applyCrossOriginHeaders(headers, crossOriginHeaders(allowOrigin))
			timed(headers)
		})
	}
}

/** The service's own origin, which nothing dials: it runs in this Worker. */
const SERVICE_ORIGIN = 'https://fabrika-proxy.internal'

const ALLOW_ORIGIN_HEADER = 'Access-Control-Allow-Origin'

/**
 * What a contract application's answer is given, replacing whatever the application set (ADR-0022): the file
 * treatment for the download endpoint the decision asserted, the policy otherwise. The decision's own answers carry
 * them already.
 */
type AnswerHeaders = (endpoint: string | null, status: number) => (headers: Headers) => void

function contractAnswerHeaders(app: ContractProxyApp): AnswerHeaders {
	const policy: HeaderPolicy = appHeaderPolicy(app)
	const fileTreatment: HeaderPolicy = appFileTreatment(app)
	// A download's inline types, by row: an `inline-file` row also shows the XML documents.
	const downloads = new Map(app.endpoints.filter(answersFile).map((row) => [row.id, inlineFileTypes('response' in row ? row.response : undefined)]))
	const cached = new Map<string, EndpointCache>()
	for (const row of app.endpoints) {
		if ('cache' in row && row.cache !== undefined) cached.set(row.id, row.cache)
	}
	return (endpoint, status) => {
		const id = endpoint === null ? null : (parseEndpointHeader(endpoint)?.id ?? null)
		return (headers) => {
			const inline = id === null ? undefined : downloads.get(id)
			if (inline !== undefined) applyFileTreatment(headers, fileTreatment, inline)
			else applyHeaderPolicy(headers, policy)
			const cache = id === null ? undefined : cached.get(id)
			if (cache !== undefined) applyAnswerCache(headers, { cache }, status)
		}
	}
}

/** Whether the decision selected a download endpoint of a contract application. */
function selectsDownload(app: ProxyApp, endpoint: string | null): boolean {
	if (!isApplicationEntry(app) || endpoint === null) return false
	const id = parseEndpointHeader(endpoint)?.id
	return app.endpoints.some((row) => row.kind === 'download' && row.id === id)
}

function findApp(manifest: ProxyManifest, url: URL): ProxyApp | null {
	const host = url.host.toLowerCase()
	const hostname = url.hostname.toLowerCase()
	return manifest.apps.find((app) => app.hosts.includes(host) || app.hosts.includes(hostname)) ?? null
}

/**
 * Mirrors the generated Caddy metadata route, whose `path` matcher ignores case: such a request is
 * answered by the metadata endpoint, which compares exactly and 404s a mismatch, and never reaches the endpoint table.
 */
function isOAuthMetadataPath(app: ProxyApp, url: URL): boolean {
	const path = url.pathname.toLowerCase()
	if (isApplicationEntry(app)) return admitsAgent(app) && path === AGENT_METADATA_PATH
	return app.oauthResources?.some((resource) => new URL(resource.resourceMetadata).pathname.toLowerCase() === path) ?? false
}

/** Mirrors the generated Caddy route of an application's tools, for the same reason. */
function isMcpPath(app: ProxyApp, url: URL): boolean {
	return servesMcp(app) && url.pathname.toLowerCase() === MCP_PATH
}

function validManifest(manifest: ProxyManifest): boolean {
	const hosts = new Set<string>()
	for (const app of manifest.apps) {
		if (app.upstream === '' || app.hosts.length === 0) return false
		for (const host of app.hosts) {
			if (hosts.has(host)) return false
			hosts.add(host)
		}
	}
	return manifest.apps.length > 0
}

function isIamGateway(value: unknown): value is IamGateway {
	return isObject(value)
		&& typeof value['mintToken'] === 'function'
		&& typeof value['mintFromKey'] === 'function'
		&& typeof value['exchangeAuthCode'] === 'function'
		&& typeof value['getJwks'] === 'function'
}

function isDelegationIssuer(value: unknown): value is DelegationIssuer {
	return isObject(value) && typeof value['requestDelegation'] === 'function'
}

function isGrantExchanger(value: unknown): value is IamGrantRpc {
	return isObject(value) && typeof value['mintFromGrant'] === 'function'
}

function isRevocationFeed(value: unknown): value is IamRevocationRpc {
	return isObject(value) && typeof value['revocations'] === 'function'
}

function isWorkerService(value: unknown): value is WorkerService {
	return isObject(value) && typeof value['fetch'] === 'function'
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null
}

/** Replaced with the manifest's string literal when wrangler bundles the Worker (`PROXY_MANIFEST_DEFINE` in `./proxy`). */
declare const __FABRIKA_PROXY_MANIFEST__: string | undefined

// `typeof` reads an identifier no bundle defined without throwing: an unbaked bundle has none.
const BAKED_MANIFEST_JSON: string | undefined = typeof __FABRIKA_PROXY_MANIFEST__ === 'string' ? __FABRIKA_PROXY_MANIFEST__ : undefined

/**
 * The deployed Worker serves the manifest baked into its bundle and never a variable. An unbaked bundle, which only a
 * local run builds (`composeLocalApplication`: Lopata applies no `define`), serves `FABRIKA_PROXY_MANIFEST_JSON`.
 */
export const proxyWorkerEnv = (env: CloudflareProxyEnv, baked: string | undefined): CloudflareProxyEnv =>
	baked === undefined ? env : { ...env, FABRIKA_PROXY_MANIFEST_JSON: baked }

export default {
	fetch(request: Request, env: CloudflareProxyEnv, context?: unknown): Promise<Response> {
		return createCloudflareProxyHandler(proxyWorkerEnv(env, BAKED_MANIFEST_JSON))(request, context)
	},
}
