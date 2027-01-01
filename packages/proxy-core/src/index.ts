// @fabrika/proxy-core — the auth enforcement decision, as a library.
//
// ADR-0022 makes the proxy the ONLY enforcement point, and there are two of them: a Bun service
// answering Caddy's `forward_auth` subrequest on Zerops, and the Cloudflare proxy Worker calling the
// same code in-process. This package is what they share — take a forwarded request, decide, and mint
// or refuse. It is runtime-neutral by construction: no Caddy, no filesystem, no process.
//
// The deployment that fronts it on Zerops — the Caddy configuration and the compiled binary — is
// `@fabrika/proxy`, which is private because it is an artifact rather than an API. The manifest wire
// contract and its strict parser are the `./manifest` subpath; the endpoint planner and the token claims
// are `@fabrika/auth-core`.

export { Authorizer } from './authorize'
export type { AuthorizerOptions, Decision, DenyReason, ForwardedRequest, ResolvedApp } from './authorize'
export { cacheKey, MemoryTokenCache } from './cache'
export type { CachedToken, TokenCache } from './cache'
export {
	APP_QUERY_PARAM,
	AUTH_SIGNOUT_PATH,
	AUTH_SWITCH_ACCOUNT_PATH,
	CLIENT_ADDRESS_HEADER,
	DECIDED_AT_HEADER,
	DEFAULT_HEALTH_PATH,
	DEFAULT_IAM_TIMEOUT_MS,
	DEFAULT_VERIFY_PATH,
	DELEGATION_HEADER,
	ENDPOINT_HEADER,
	FORWARD_AUTHORIZATION_HEADER,
	FORWARDED_HOST_HEADER,
	FORWARDED_METHOD_HEADER,
	FORWARDED_PROTO_HEADER,
	FORWARDED_URI_HEADER,
	JWKS_TTL_SECONDS,
	LOGIN_REDIRECT_PARAM,
	PREFLIGHT_HEADER,
	PROXY_ASSERTED_HEADERS,
	PROXY_TOKEN_HEADER,
	REQUEST_ID_HEADER,
	SIGNOUT_RELEASE_PATH,
	UNTRUSTED_FORWARD_HEADERS,
} from './constants'
export { carriesPlatformKey, readBearer, readCookie } from './credentials'
export { stripFabrikaCookies } from './handoff'
export { newRequestId, stripClientAsserted, upstreamHeaders, type UpstreamHop } from './hop'
export { HttpIamGateway, IamUnavailableError } from './iam'
export type { DelegationIssuer, DelegationRequest, HttpIamGatewayOptions, IamGateway } from './iam'
export { consoleLogger, redactPath, redactUrl, silentLogger } from './log'
export type { LogFields, LogValue, ProxyLogger } from './log'
export { type ForwardToUpstream, MCP_SERVICE_LIMITS, MCP_SERVICE_PATH, type McpProxyApp, servesMcp } from './mcp'
export { admitsAgent, AGENT_METADATA_PATH, agentResourceOf, findOAuthMetadata, OAUTH_METADATA_VERIFY_PATH, oauthMetadataResponse } from './oauth'
export { errorAnswer, errorPage, FETCH_MODE_HEADER, isPageNavigation, PAGE_CONTENT_TYPE, pageResponse, renderPage } from './pages'
export type { ErrorPageStatus, PageAction, PageContent } from './pages'
export { REVOCATION_FEED_INTERVAL_SECONDS, RevocationFeed } from './revocations'
export { SERVER_TIMING_HEADER, serverTiming, type ServerTimingMetric } from './server-timing'
export { createVerifyService } from './service'
export type { VerifyService, VerifyServiceConfig } from './service'
export { TokenVerifier } from './verifier'
export type { VerifyResult } from './verifier'
