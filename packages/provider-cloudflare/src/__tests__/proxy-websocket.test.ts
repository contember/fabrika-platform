// A WebSocket through the deployed proxy Worker (ADR-0105), in workerd: only there does an answer carry a socket. The
// proxy is its own bundle with a baked manifest, IAM and the application are Workers it reaches over service bindings.

import { LIVE_PREFIX, LIVE_SOCKET_PATH } from '@fabrika/auth-core'
import { encodeProxyManifestJson } from '@fabrika/proxy-core/manifest'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { type IncomingHttpHeaders, request } from 'node:http'
import { join } from 'node:path'
import { bundleWorker, openSocket, serveWorkerd, type WorkerdServer } from '../../../app/src/__tests__/workerd-server'
import { contractAppWith, endpointRow, ISSUER, PUBLIC_JWKS, signToken } from '../../../proxy-core/src/__tests__/helpers'
import { CLOUDFLARE_PROXY_WORKER_DIR, CLOUDFLARE_PROXY_WORKER_MAIN, PROXY_MANIFEST_DEFINE } from '../proxy'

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

const CONFIG = `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
	services = [(name = "proxy", worker = .proxy), (name = "iam", worker = .iam), (name = "app", worker = .app)],
	sockets = [(name = "http", http = (), service = "proxy")],
);
const proxy :Workerd.Worker = (
	modules = [(name = "proxy.mjs", esModule = embed "proxy.mjs")],
	compatibilityDate = "2025-05-25",
	compatibilityFlags = ["nodejs_compat"],
	bindings = [
		(name = "IAM", service = (name = "iam", entrypoint = "Iam")),
		(name = "APP", service = "app"),
		(name = "FABRIKA_IAM_ISSUER", text = "${ISSUER}"),
	],
);
const iam :Workerd.Worker = (
	modules = [(name = "iam.mjs", esModule = embed "iam.mjs")],
	compatibilityDate = "2025-05-25",
	bindings = [(name = "TOKEN", text = embed "token.txt"), (name = "JWKS", json = embed "jwks.json")],
);
const app :Workerd.Worker = (
	modules = [(name = "app.mjs", esModule = embed "app.mjs")],
	compatibilityDate = "2025-10-01",
);
`

/** IAM as the proxy reaches it: a session `good` is a person, any other ended. */
const IAM = `import { WorkerEntrypoint } from 'cloudflare:workers'
export class Iam extends WorkerEntrypoint {
	mintToken({ session }) {
		return session === 'good'
			? { ok: true, token: this.env.TOKEN, expiresAt: Math.floor(Date.now() / 1000) + 300 }
			: { ok: false, reason: 'invalid_session' }
	}
	mintFromKey() { return { ok: false, reason: 'invalid_key' } }
	exchangeAuthCode() { return { ok: false, reason: 'invalid_code' } }
	getJwks() { return this.env.JWKS }
	revocations() { return { ok: true, now: Math.floor(Date.now() / 1000), complete: true, subjects: [] } }
}
export default { fetch: () => new Response('not here', { status: 404 }) }
`

/** The application: it accepts the socket itself, echoes, and says what reached it. */
const APP = `export default {
	fetch(request) {
		if (request.headers.get('Upgrade') !== 'websocket') return new Response('page')
		const [client, server] = Object.values(new WebSocketPair())
		server.accept()
		server.addEventListener('message', (event) => {
			if (event.data === 'bye') server.close(4401, 'signed out')
			else server.send('echo ' + event.data)
		})
		server.send(JSON.stringify({
			token: request.headers.has('X-Fabrika-Token'),
			cookie: request.headers.get('Cookie'),
			decided: Date.now() - Number(request.headers.get('X-Fabrika-Decided-At')) < 60000,
		}))
		return new Response(null, { status: 101, webSocket: client, headers: { 'Content-Security-Policy': 'none', 'X-App': '1', 'Set-Cookie': 'a=b' } })
	},
}
`

let server: WorkerdServer

beforeAll(async () => {
	const app = contractAppWith([SOCKET, SPA], [LIVE_PREFIX], { hosts: ['localhost'], scheme: 'http', upstream: 'APP' })
	const manifest = encodeProxyManifestJson({ apps: [app] })
	server = await serveWorkerd({
		'config.capnp': CONFIG,
		'proxy.mjs': bundleWorker(join(CLOUDFLARE_PROXY_WORKER_DIR, CLOUDFLARE_PROXY_WORKER_MAIN), {
			define: { [PROXY_MANIFEST_DEFINE]: JSON.stringify(manifest) },
		}),
		'iam.mjs': IAM,
		'token.txt': await signToken({ type: 'user' }),
		'jwks.json': JSON.stringify(PUBLIC_JWKS),
		'app.mjs': APP,
	})
})

afterAll(async () => {
	await server.stop()
})

const authority = () => `localhost:${server.host.split(':')[1]}`
const handshake = () => ({ Origin: `http://${authority()}`, Cookie: '__Host-px_session=good; theme=dark' })

/** The handshake's answer, socket or not. */
function upgrade(path: string, headers: Record<string, string>): Promise<{ status: number; headers: IncomingHttpHeaders }> {
	return new Promise((resolve, reject) => {
		const [hostname, port] = server.host.split(':')
		const outgoing = request({
			hostname,
			port,
			path,
			headers: {
				Host: authority(),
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

describe('a WebSocket through the proxy Worker', () => {
	test("is answered 101 with the proxy's security headers in place of the application's", async () => {
		const answer = await upgrade(LIVE_SOCKET_PATH, handshake())
		expect(answer.status).toBe(101)
		expect(answer.headers['content-security-policy']).toContain("connect-src 'self'")
		expect(answer.headers['cache-control']).toBe('no-store')
		expect(answer.headers['x-content-type-options']).toBe('nosniff')
		expect(answer.headers['x-app']).toBe('1')
		// The same person's page carries the metrics; a socket has no answer a browser would show them on.
		expect(answer.headers['server-timing']).toBeUndefined()
		const page = await fetch(`http://${authority()}/page`, { headers: { Cookie: '__Host-px_session=good' } })
		expect(page.headers.get('server-timing')).toContain('fabrika-auth;dur=')
	})

	test('carries messages both ways and the close code of the application', async () => {
		const received: string[] = []
		const closed = await new Promise<{ code: number; reason: string }>((resolve, reject) => {
			const socket = openSocket(`ws://${authority()}${LIVE_SOCKET_PATH}`, { ...handshake(), 'X-Fabrika-Decided-At': '1' })
			socket.addEventListener('error', () => reject(new Error('the socket failed')))
			socket.addEventListener('close', (event) => resolve({ code: event.code, reason: event.reason }))
			socket.addEventListener('message', (event) => {
				received.push(String(event.data))
				if (received.length === 1) socket.send('hello')
				if (received.length === 2) socket.send('bye')
			})
		})
		// The application got the minted token, none of the platform's cookies, and when the proxy decided, not what the client says of it.
		expect(received).toEqual([JSON.stringify({ token: true, cookie: 'theme=dark', decided: true }), 'echo hello'])
		expect(closed).toEqual({ code: 4401, reason: 'signed out' })
	})

	test('is refused as the decision says, without the application', async () => {
		const answers = [
			await upgrade(LIVE_SOCKET_PATH, { ...handshake(), Origin: 'https://evil.test' }),
			await upgrade(LIVE_SOCKET_PATH, { ...handshake(), Cookie: '__Host-px_session=ended' }),
			await upgrade('/page', handshake()),
			await upgrade(LIVE_SOCKET_PATH, { ...handshake(), Upgrade: 'h2c' }),
		]
		expect(answers.map(({ status }) => status)).toEqual([403, 401, 400, 426])
		expect(answers.every(({ headers }) => headers['x-app'] === undefined)).toBe(true)
	})
})
