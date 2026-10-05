/**
 * The Bun entrypoint — what `bun build --compile` turns into the `fabrika-proxy` binary that ships
 * next to the Caddy binary in `deployFiles`.
 *
 * It binds to LOOPBACK on purpose. The auth service must never be publicly routable: it answers
 * "is this request allowed" and hands back a signed token, so a reachable one is a token oracle.
 * Caddy is the only thing that may dial it.
 */

import { parseProxyManifest } from '@fabrika/proxy-contract'
import { consoleLogger, createVerifyService, HttpIamGateway, MemoryTokenCache } from '@fabrika/proxy-core'
import { readProxyEnv } from './env'
import { type BakedProxyArtifact, createHostedProxyService } from './hosted-artifact'

export async function startProxy(artifact?: BakedProxyArtifact) {
	const env = readProxyEnv(Bun.env)
	if (artifact !== undefined && env.port !== artifact.authPort) throw new Error('proxy auth listener does not match the compiled artifact')

	const raw: unknown = artifact === undefined ? await Bun.file(env.manifestPath).json() : JSON.parse(artifact.manifestJson)
	const manifest = parseProxyManifest(raw)
	if (manifest === null) {
		// A manifest we do not fully understand is a gate list nobody wrote. Refuse to start; Caddy then
		// gets connection-refused on /verify and denies every request with a 502.
		consoleLogger.error('invalid proxy manifest', { path: env.manifestPath })
		process.exit(1)
	}

	const service = createVerifyService({
		manifest,
		iam: new HttpIamGateway({ origin: env.iamUrl, timeoutMs: env.iamTimeoutMs, key: env.iamKey }),
		issuer: env.iamUrl,
		cache: env.cacheEnabled ? new MemoryTokenCache() : null,
		logger: consoleLogger,
	})

	Bun.serve({
		port: env.port,
		hostname: '127.0.0.1',
		fetch: artifact === undefined ? service : createHostedProxyService(artifact, service),
	})

	consoleLogger.info('proxy auth service listening', { port: env.port, apps: manifest.apps.length, cache: env.cacheEnabled })
}

if (import.meta.main) await startProxy()
