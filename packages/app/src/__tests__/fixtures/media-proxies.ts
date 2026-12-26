// The two proxies in front of the media application, each with the real decision over the contract's endpoint table: the
// Cloudflare Worker's handler in process, and Caddy with the generated configuration in a process of its own.

import { compileContract } from '@fabrika/app/contract'
import type { PermissionEntry } from '@fabrika/auth-core'
import { createVerifyService, silentLogger } from '@fabrika/proxy-core'
import { contractProxyEntry, contractProxyTable, type ProxyManifest } from '@fabrika/proxy-core/manifest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCloudflareProxyHandler } from '../../../../provider-cloudflare/src/proxy-worker'
import { FakeIam } from '../../../../proxy-core/src/__tests__/helpers'
import { buildCaddyConfig } from '../../../../proxy/src/caddy'
import { contract } from '../media-fixture/fabrika.contract'
import { tables } from '../media-fixture/src/db/tables'
import { APP_ID, ISSUER, keySource, ORIGIN, token } from './implement/harness'
import type { MediaRequest } from './media-ranges'

export const CADDY = process.env['FABRIKA_TEST_CADDY_BIN'] ?? ''
const HOST = new URL(ORIGIN).host

const withdrawn = new Set<string>()
const sessionOf = (perms: readonly PermissionEntry[]): string => Buffer.from(JSON.stringify(perms)).toString('base64url')

/** From now on the session that `perms` stand for may do nothing, in every proxy of this file. */
export function withdraw(perms: readonly PermissionEntry[]): void {
	withdrawn.add(sessionOf(perms))
}

/**
 * IAM as a proxy asks it. A session's cookie is what its person may do, so each request mints exactly that. Its
 * revocation feed answers nothing, so a proxy keeps no token and what `withdraw` says counts at once; how long a cached
 * one may live is `proxy-core`'s to test.
 */
class SessionIam extends FakeIam {
	override async revocations(): Promise<never> {
		throw new Error('no revocation feed')
	}

	override async mintToken({ session }: { app: string; session: string | null }) {
		if (session === null) return { ok: false as const, reason: 'no_session' as const }
		const perms: PermissionEntry[] = withdrawn.has(session) ? [] : JSON.parse(Buffer.from(session, 'base64url').toString())
		return { ok: true as const, token: await token('user', perms), expiresAt: Math.floor(Date.now() / 1000) + 300 }
	}
}

function manifest(upstream: string): ProxyManifest {
	const table = contractProxyTable(compileContract(contract, tables))
	return { apps: [contractProxyEntry({ id: APP_ID, hosts: [HOST], upstream, scheme: 'https', table })] }
}

/** What the browser sends: the session in its cookie, on the application's own origin. */
function browserHeaders({ perms, headers }: MediaRequest): Headers {
	const sent = new Headers(headers)
	sent.set('Sec-Fetch-Site', 'same-origin')
	if (perms !== null) sent.set('Cookie', `__Host-px_session=${sessionOf(perms)}`)
	return sent
}

type Send = (path: string, request: MediaRequest) => Promise<Response>

export async function behindWorkerProxy(app: (request: Request) => Promise<Response>): Promise<Send> {
	const handler = createCloudflareProxyHandler({
		IAM: new SessionIam({ jwks: await keySource.getJwks() }),
		FABRIKA_IAM_ISSUER: ISSUER,
		FABRIKA_PROXY_MANIFEST_JSON: JSON.stringify(manifest('APP')),
		APP: { fetch: app },
	}, silentLogger)
	return async (path, request) =>
		await handler(
			new Request(`${ORIGIN}${path}`, {
				method: request.method ?? 'GET',
				headers: browserHeaders(request),
				body: request.body ?? null,
				signal: request.signal ?? null,
			}),
		)
}

function freePort(): number {
	const listener = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
	const { port } = listener
	listener.stop(true)
	return port
}

export async function behindCaddy(app: (request: Request) => Response | Promise<Response>): Promise<{ readonly send: Send; close(): Promise<void> }> {
	const upstream = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app })
	const served = manifest(`127.0.0.1:${upstream.port}`)
	const iam = new SessionIam({ jwks: await keySource.getJwks() })
	const auth = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch: createVerifyService({ manifest: served, iam, revocations: iam, issuer: ISSUER, delegations: null, logger: silentLogger }),
	})
	const port = freePort()
	const dir = mkdtempSync(join(tmpdir(), 'fabrika-caddy-ranges-'))
	const config = buildCaddyConfig(served, {
		authUpstream: `127.0.0.1:${auth.port}`,
		listen: [`127.0.0.1:${port}`],
		healthListen: [`127.0.0.1:${freePort()}`],
	})
	writeFileSync(join(dir, 'caddy.json'), JSON.stringify(config))
	const caddy = Bun.spawn([CADDY, 'run', '--config', join(dir, 'caddy.json')], {
		env: { ...process.env, HOME: dir, XDG_DATA_HOME: dir, XDG_CONFIG_HOME: dir },
		stdout: 'ignore',
		stderr: 'ignore',
	})
	const send: Send = async (path, request) => {
		const headers = browserHeaders(request)
		headers.set('Host', HOST)
		return await fetch(`http://127.0.0.1:${port}${path}`, {
			method: request.method ?? 'GET',
			headers,
			body: request.body ?? null,
			signal: request.signal ?? null,
			redirect: 'manual',
		})
	}
	for (let attempt = 0; attempt < 100; attempt++) {
		if (await send('/healthz', { perms: null }).then((answer) => answer.status === 200, () => false)) break
		await Bun.sleep(50)
	}
	return {
		send,
		close: async () => {
			caddy.kill()
			await caddy.exited
			await Promise.all([auth.stop(true), upstream.stop(true)])
			rmSync(dir, { recursive: true, force: true })
		},
	}
}
