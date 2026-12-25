/**
 * The Bun entrypoint — what `bun build --compile` turns into the `fabrika-proxy` binary that ships
 * next to the Caddy binary in `deployFiles`.
 *
 * It binds to LOOPBACK on purpose. The auth service must never be publicly routable: it answers
 * "is this request allowed" and hands back a signed token, so a reachable one is a token oracle.
 * Caddy is the only thing that may dial it.
 */

import { consoleLogger, createVerifyService, HttpIamGateway, MCP_SERVICE_PATH, MemoryTokenCache } from '@fabrika/proxy-core'
import { parseProxyManifest } from '@fabrika/proxy-core/manifest'
import { appsWithoutProxySecret, readProxyEnv } from './env'
import { createForwarder, TOOL_IDLE_SECONDS } from './forward'

const env = readProxyEnv(Bun.env)

const raw: unknown = await Bun.file(env.manifestPath).json()
const manifest = parseProxyManifest(raw)
if (manifest === null) {
	// A manifest we do not fully understand is an endpoint table nobody wrote. Refuse to start; Caddy then
	// gets connection-refused on /verify and denies every request with a 502.
	consoleLogger.error('invalid proxy manifest', { path: env.manifestPath })
	process.exit(1)
}

for (const app of appsWithoutProxySecret(manifest, Bun.env)) {
	consoleLogger.warn('no proxy secret for a contract application; it refuses every request', { app })
}

const iam = new HttpIamGateway({ origin: env.iamUrl, timeoutMs: env.iamTimeoutMs, key: env.iamKey })
const service = createVerifyService({
	manifest,
	iam,
	// The same proxy surface serves the single-use grants of membership and scope-creating endpoints.
	delegations: iam,
	// And the exchange of an agent's resource token for the person's application token (ADR-0090).
	grants: iam,
	// And the revocation feed, without which no cached token is served (ADR-0022).
	revocations: iam,
	issuer: env.iamUrl,
	cache: env.cacheEnabled ? new MemoryTokenCache() : null,
	logger: consoleLogger,
	forward: createForwarder(Bun.env),
})

Bun.serve({
	port: env.port,
	hostname: '127.0.0.1',
	fetch: (request, server) => {
		// Every other answer is the decision's own; a tool answers when the application does.
		if (new URL(request.url).pathname === MCP_SERVICE_PATH) server.timeout(request, TOOL_IDLE_SECONDS)
		return service(request)
	},
})

consoleLogger.info('proxy auth service listening', { port: env.port, apps: manifest.apps.length, cache: env.cacheEnabled })
