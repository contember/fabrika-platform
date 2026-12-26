// The live connection (ADR-0105) through a real Caddy, in front of the real decision: `forward_auth` decides the
// handshake, `reverse_proxy` passes the 101 and then the bytes. Skips without a binary, like `caddy.live.test.ts`.

import { DECIDED_AT_HEADER, ENDPOINT_HEADER, LIVE_PREFIX, LIVE_SOCKET_PATH } from '@fabrika/auth-core'
import { createVerifyService, MemoryTokenCache, PROXY_TOKEN_HEADER } from '@fabrika/proxy-core'
import { parseProxyManifest } from '@fabrika/proxy-core/manifest'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { type IncomingHttpHeaders, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { contractAppWith, endpointRow, FakeIam, ISSUER, signToken } from '../../../proxy-core/src/__tests__/helpers'
import { buildCaddyConfig } from '../caddy'

const CADDY = process.env['FABRIKA_TEST_CADDY_BIN'] ?? ''
if (CADDY === '') {
	console.warn('caddy-websocket.live.test.ts skipped: set FABRIKA_TEST_CADDY_BIN to a caddy 2.10.2 binary to run it')
}

const SOCKET = endpointRow({
	id: '__fabrika.live.socket',
	kind: 'live',
	method: 'GET',
	path: LIVE_SOCKET_PATH,
	callers: ['human'],
	requirement: { kind: 'member' },
	admission: null,
})
const SPA = endpointRow({ id: 'web', kind: 'spa', method: 'GET', path: '/*', callers: ['human'], requirement: { kind: 'member' }, admission: null })

function freePort(): number {
	const listener = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
	const port = listener.port
	listener.stop(true)
	return port
}

describe.skipIf(CADDY === '')('the live connection in a running Caddy', () => {
	const seenByApp: Headers[] = []
	const app = Bun.serve<{ readonly cookie: string | null }>({
		hostname: '127.0.0.1',
		port: 0,
		fetch(incoming, server) {
			seenByApp.push(new Headers(incoming.headers))
			const upgraded = server.upgrade(incoming, {
				data: { cookie: incoming.headers.get('Cookie') },
				headers: { 'Content-Security-Policy': 'none', 'X-App': '1' },
			})
			return upgraded ? undefined : new Response('page')
		},
		websocket: {
			open(socket) {
				socket.send(`cookie ${socket.data.cookie}`)
			},
			message(socket, message) {
				if (message === 'bye') socket.close(4401, 'signed out')
				else socket.send(`echo ${String(message)}`)
			},
		},
	})
	const manifest = parseProxyManifest({
		apps: [contractAppWith([SOCKET, SPA], [LIVE_PREFIX], { hosts: ['localhost'], scheme: 'http', upstream: `127.0.0.1:${app.port}` })],
	})
	if (manifest === null) throw new Error('the manifest does not parse')
	let auth: ReturnType<typeof Bun.serve> | undefined
	let caddy: ReturnType<typeof Bun.spawn> | undefined
	const port = freePort()
	const dir = mkdtempSync(join(tmpdir(), 'fabrika-caddy-ws-'))
	const origin = `http://localhost:${port}`

	beforeAll(async () => {
		const token = await signToken({ type: 'user' })
		const iam = new FakeIam({ mintToken: { ok: true, token, expiresAt: Math.floor(Date.now() / 1000) + 300 } })
		const verify = createVerifyService({ manifest, iam, revocations: iam, issuer: ISSUER, cache: new MemoryTokenCache() })
		auth = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: verify })
		const config = buildCaddyConfig(manifest, {
			authUpstream: `127.0.0.1:${auth.port}`,
			listen: [`127.0.0.1:${port}`],
			healthListen: [`127.0.0.1:${freePort()}`],
		})
		writeFileSync(join(dir, 'caddy.json'), JSON.stringify(config))
		caddy = Bun.spawn([CADDY, 'run', '--config', join(dir, 'caddy.json')], {
			env: { ...process.env, HOME: dir, XDG_DATA_HOME: dir, XDG_CONFIG_HOME: dir },
			stdout: 'ignore',
			stderr: 'ignore',
		})
		for (let attempt = 0; attempt < 100; attempt++) {
			try {
				await fetch(`http://127.0.0.1:${port}/`, { redirect: 'manual' })
				break
			} catch {
				await Bun.sleep(50)
			}
		}
		seenByApp.length = 0
	}, 15_000)

	afterAll(() => {
		caddy?.kill()
		void auth?.stop(true)
		void app.stop(true)
		rmSync(dir, { recursive: true, force: true })
	})

	const handshake = (overrides: Record<string, string> = {}): Record<string, string> => ({
		Origin: origin,
		Cookie: '__Host-px_session=good; theme=dark',
		...overrides,
	})

	function upgrade(path: string, headers: Record<string, string>): Promise<{ status: number; headers: IncomingHttpHeaders }> {
		return new Promise((resolve, reject) => {
			const outgoing = request({
				hostname: '127.0.0.1',
				port,
				path,
				headers: {
					Host: `localhost:${port}`,
					Connection: 'Upgrade',
					Upgrade: 'websocket',
					'Sec-WebSocket-Version': '13',
					'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
					...headers,
				},
			})
			outgoing.on('upgrade', (answer, socket) => {
				socket.destroy()
				resolve({ status: answer.statusCode ?? 0, headers: answer.headers })
			})
			outgoing.on('response', (answer) => {
				answer.resume()
				resolve({ status: answer.statusCode ?? 0, headers: answer.headers })
			})
			outgoing.on('error', reject)
			outgoing.end()
		})
	}

	test('an admitted handshake is a 101 from the application under our headers, and it got the token and none of our cookies', async () => {
		seenByApp.length = 0
		const before = Date.now()
		const answer = await upgrade(LIVE_SOCKET_PATH, handshake({ [DECIDED_AT_HEADER]: '1' }))
		expect(answer.status).toBe(101)
		expect(answer.headers['upgrade']).toBe('websocket')
		expect(answer.headers['x-app']).toBe('1')
		expect(answer.headers['content-security-policy']).toContain("default-src 'self'")
		expect(answer.headers['cache-control']).toBe('no-store')
		const [seen] = seenByApp
		expect(seen?.get(PROXY_TOKEN_HEADER)).toBeTruthy()
		expect(seen?.get(ENDPOINT_HEADER)).toBe(`${SOCKET.id}@${SOCKET.digest}`)
		expect(seen?.get('Cookie')).toBe('theme=dark')
		// When the proxy decided, not what the client says of it.
		expect(Number(seen?.get(DECIDED_AT_HEADER))).toBeGreaterThanOrEqual(before)
	})

	test('messages pass both ways, and so does the close code', async () => {
		const received: string[] = []
		const closed = await new Promise<{ code: number; reason: string }>((resolve, reject) => {
			const socket: unknown = Reflect.construct(WebSocket, [`ws://localhost:${port}${LIVE_SOCKET_PATH}`, { headers: handshake() }])
			if (!(socket instanceof WebSocket)) throw new Error('no WebSocket')
			socket.addEventListener('error', () => reject(new Error('the socket failed')))
			socket.addEventListener('close', (event) => resolve({ code: event.code, reason: event.reason }))
			socket.addEventListener('message', (event) => {
				received.push(String(event.data))
				if (received.length === 1) socket.send('hello')
				if (received.length === 2) socket.send('bye')
			})
		})
		expect(received).toEqual(['cookie theme=dark', 'echo hello'])
		expect(closed).toEqual({ code: 4401, reason: 'signed out' })
	})

	test('a refused handshake is the decision, and never reaches the application', async () => {
		seenByApp.length = 0
		const answers = [
			await upgrade(LIVE_SOCKET_PATH, handshake({ Origin: 'https://evil.test' })),
			await upgrade(LIVE_SOCKET_PATH, handshake({ Cookie: 'theme=dark' })),
			await upgrade('/page', handshake()),
			await upgrade(LIVE_SOCKET_PATH, handshake({ Upgrade: 'h2c' })),
		]
		expect(answers.map(({ status }) => status)).toEqual([403, 401, 400, 426])
		expect(answers.every(({ headers }) => String(headers['content-security-policy']).includes("default-src 'self'"))).toBe(true)
		expect(seenByApp).toEqual([])
	})
})
