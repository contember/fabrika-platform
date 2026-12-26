/**
 * The live connection's rows (ADR-0105): one row takes a WebSocket upgrade, from a signed-in person on the
 * application's own origin; every other row and the proxy's own addresses refuse one; and a renewal is decided exactly
 * as any other request of that session is.
 */

import {
	LIVE_JOIN_PATH,
	LIVE_PREFIX,
	LIVE_RENEW_PATH,
	LIVE_SOCKET_PATH,
	type MintTokenResult,
	type PermissionEntry,
	requirementDigest,
} from '@fabrika/auth-core'
import { describe, expect, test } from 'bun:test'
import { MemoryTokenCache } from '../cache'
import { DECIDED_AT_HEADER, PROXY_TOKEN_HEADER } from '../constants'
import { proxyEndpointRowSchema } from '../manifest'
import { admitsAgent, AGENT_METADATA_PATH, OAUTH_METADATA_VERIFY_PATH } from '../oauth'
import { REVOCATION_FEED_INTERVAL_SECONDS } from '../revocations'
import { createVerifyService } from '../service'
import {
	anonymousRow,
	CapturingLogger,
	contractAppWith,
	endpointRow,
	FakeIam,
	type FakeIamOptions,
	HOST,
	installationAppWith,
	ISSUER,
	PERMS,
	serviceRow,
	signToken,
	verifyRequest,
	type VerifyRequestOptions,
} from './helpers'

const SOCKET = endpointRow({
	id: '__fabrika.live.socket',
	kind: 'live',
	method: 'GET',
	path: LIVE_SOCKET_PATH,
	callers: ['human'],
	requirement: { kind: 'member' },
	admission: null,
})
const RENEW = endpointRow({
	id: '__fabrika.live.renew',
	kind: 'mutation',
	method: 'POST',
	path: LIVE_RENEW_PATH,
	callers: ['human'],
	requirement: { kind: 'member' },
	admission: { contentTypes: ['application/json'], maxBytes: 4096 },
})
const JOIN = endpointRow({
	id: '__fabrika.live.join',
	kind: 'mutation',
	method: 'POST',
	path: LIVE_JOIN_PATH,
	callers: ['human'],
	requirement: { kind: 'member' },
	admission: { contentTypes: ['application/json'], maxBytes: 1024 },
})
const LIST = endpointRow({
	id: 'api.list',
	kind: 'query',
	method: 'GET',
	path: '/api/list',
	callers: ['human', 'machine'],
	requirement: { kind: 'member' },
	admission: null,
})
const SPA = endpointRow({ id: 'web', kind: 'spa', method: 'GET', path: '/*', callers: ['human'], requirement: { kind: 'member' }, admission: null })
const HEALTH = anonymousRow({ id: 'health', kind: 'health', method: 'GET', path: '/healthz', admission: null })
const TABLE = [SOCKET, RENEW, JOIN, LIST, SPA, HEALTH]

const ORIGIN = `https://${HOST}`
const SESSION = '__Host-px_session=s'
const HANDSHAKE = { Connection: 'Upgrade', Upgrade: 'websocket', Origin: ORIGIN, 'Sec-Fetch-Mode': 'websocket' }
/** The auth service's allow; the application then answers. */
const ALLOWED = 204
const soon = () => Math.floor(Date.now() / 1000) + 300

async function person(permissions: PermissionEntry[] = PERMS): Promise<MintTokenResult> {
	return { ok: true, token: await signToken({ type: 'user', permissions }), expiresAt: soon() }
}

function run(iam: FakeIam, scheme: 'https' | 'http' = 'https', now?: () => number) {
	const logger = new CapturingLogger()
	const service = createVerifyService({
		manifest: { apps: [contractAppWith(TABLE, [LIVE_PREFIX, '/api'], { scheme })] },
		iam,
		issuer: ISSUER,
		cache: new MemoryTokenCache(),
		revocations: iam,
		logger,
		...(now === undefined ? {} : { now }),
	})
	return { logger, ask: (options: VerifyRequestOptions) => service(verifyRequest(options)) }
}

async function ask(options: VerifyRequestOptions, iam: FakeIamOptions = {}, scheme: 'https' | 'http' = 'https') {
	const fake = new FakeIam(iam)
	const { ask: handle, logger } = run(fake, scheme)
	const response = await handle(options)
	return { response, iam: fake, reason: logger.lines.at(-1)?.fields['reason'] }
}

describe('a WebSocket upgrade', () => {
	test('of a signed-in person on the own origin reaches the live row with their token', async () => {
		const { response } = await ask({ path: LIVE_SOCKET_PATH, cookie: SESSION, headers: HANDSHAKE }, { mintToken: await person() })
		expect(response.status).toBe(ALLOWED)
		expect(response.headers.get(PROXY_TOKEN_HEADER)).not.toBeNull()
	})

	test('and a renewal say when they were decided, before IAM was asked; no other request does', async () => {
		const token = await person()
		const renewal = {
			path: LIVE_RENEW_PATH,
			method: 'POST',
			cookie: SESSION,
			headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
		}
		for (const options of [{ path: LIVE_SOCKET_PATH, cookie: SESSION, headers: HANDSHAKE }, renewal]) {
			const before = Date.now()
			let asked = 0
			const { response } = await ask(options, {
				mintToken: () => {
					Bun.sleepSync(20)
					asked = Date.now()
					return token
				},
			})
			const decided = Number(response.headers.get(DECIDED_AT_HEADER))
			expect(decided).toBeGreaterThanOrEqual(before)
			expect(decided).toBeLessThan(asked)
		}
		for (const path of ['/api/list', '/']) {
			const { response } = await ask({ path, cookie: SESSION }, { mintToken: token })
			expect([response.status, response.headers.get(DECIDED_AT_HEADER)]).toEqual([ALLOWED, null])
		}
	})

	test('is refused on every other row, anonymous ones included, before any credential is read', async () => {
		for (const path of ['/api/list', '/', '/some/page', '/healthz', '/api/unknown']) {
			for (const upgrade of ['websocket', 'WebSocket', ' websocket ', 'h2c, websocket', 'h2c', 'TLS/1.0']) {
				const { response, iam, reason } = await ask(
					{ path, cookie: SESSION, headers: { ...HANDSHAKE, Upgrade: upgrade } },
					{ mintToken: await person() },
				)
				expect([response.status, reason]).toEqual([400, 'upgrade_not_allowed'])
				expect(iam.mintTokenCalls).toBe(0)
				expect(response.headers.get(PROXY_TOKEN_HEADER)).toBeNull()
			}
		}
	})

	test('is refused at an installation entry too', async () => {
		const iam = new FakeIam({ mintToken: await person() })
		const service = createVerifyService({
			manifest: { apps: [installationAppWith([serviceRow('/*', ['human'])])] },
			iam,
			issuer: ISSUER,
			logger: new CapturingLogger(),
		})
		expect((await service(verifyRequest({ path: '/x', cookie: SESSION, headers: HANDSHAKE }))).status).toBe(400)
		expect(iam.mintTokenCalls).toBe(0)
	})

	test('from another origin, a sibling host, another scheme, `null` or without Origin is a 403 that asks IAM nothing', async () => {
		const withoutOrigin = { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-Fetch-Mode': 'websocket' }
		const foreign = ['https://evil.test', 'https://other.example.com', `http://${HOST}`, `https://${HOST}:8443`, `https://${HOST}/`, 'null', '']
		for (const headers of [withoutOrigin, ...foreign.map((origin) => ({ ...withoutOrigin, Origin: origin }))]) {
			const { response, iam, reason } = await ask({ path: LIVE_SOCKET_PATH, cookie: SESSION, headers }, { mintToken: await person() })
			expect([response.status, reason]).toEqual([403, 'cross_site'])
			expect(iam.mintTokenCalls).toBe(0)
		}
	})

	test("the own origin follows the entry's scheme and the port of the request", async () => {
		const host = `${HOST}:5180`
		const local = { path: LIVE_SOCKET_PATH, host, cookie: SESSION, headers: { ...HANDSHAKE, Origin: `http://${host}` } }
		expect((await ask(local, { mintToken: await person() }, 'http')).response.status).toBe(ALLOWED)
		expect((await ask(local, { mintToken: await person() }, 'https')).response.status).toBe(403)
	})

	test('without a session, or with one that ended, is a 401 with no redirect and no sign-in cookie', async () => {
		for (const [cookie, mode] of [[undefined, 'websocket'], [SESSION, 'websocket'], [SESSION, 'navigate'], [SESSION, '']] as const) {
			const { response } = await ask(
				{ path: LIVE_SOCKET_PATH, ...(cookie === undefined ? {} : { cookie }), headers: { ...HANDSHAKE, 'Sec-Fetch-Mode': mode } },
				{ mintToken: { ok: false, reason: 'invalid_session' } },
			)
			expect(response.status).toBe(401)
			expect(response.headers.get('location')).toBeNull()
			expect(response.headers.get('set-cookie')).toBeNull()
		}
	})

	test('of a person who holds nothing here is a 403', async () => {
		const stranger = await ask({ path: LIVE_SOCKET_PATH, cookie: SESSION, headers: HANDSHAKE }, { mintToken: await person([]) })
		expect([stranger.response.status, stranger.reason]).toEqual([403, 'insufficient_permission'])
	})

	test('is refused at the addresses the proxy answers itself, which then do nothing', async () => {
		for (
			const path of ['/__fabrika/auth/signout?redirect=%2F', '/__fabrika/auth/switch-account?redirect=%2F', '/__fabrika/auth/callback?code=c&state=s']
		) {
			const headers = { ...HANDSHAKE, 'Sec-Fetch-Site': 'same-origin' }
			const { response, reason, iam } = await ask({ path, cookie: SESSION, headers }, { mintToken: await person() })
			expect([response.status, reason]).toEqual([400, 'upgrade_not_allowed'])
			expect(response.headers.get('set-cookie')).toBeNull()
			expect(iam.mintTokenCalls).toBe(0)
		}
		// Nor where it says who protects a resource, of an application and of an installation entry.
		const metadata = { endpoint: OAUTH_METADATA_VERIFY_PATH, path: '/.well-known/oauth-protected-resource/mcp' }
		const read = endpointRow({
			id: 'api.read',
			kind: 'query',
			method: 'GET',
			path: '/api/read',
			callers: ['human', 'agent'],
			requirement: { kind: 'member' },
			admission: null,
		})
		const agent = contractAppWith([SOCKET, read], [LIVE_PREFIX, '/api'])
		expect(admitsAgent(agent)).toBe(true)
		for (const app of [installationAppWith([serviceRow('/*', ['human'])]), agent]) {
			const service = createVerifyService({ manifest: { apps: [app] }, iam: new FakeIam({}), issuer: ISSUER, logger: new CapturingLogger() })
			for (const options of [metadata, { ...metadata, path: AGENT_METADATA_PATH }, { path: AGENT_METADATA_PATH }]) {
				expect((await service(verifyRequest({ ...options, headers: HANDSHAKE }))).status).toBe(400)
				expect((await service(verifyRequest(options))).status).not.toBe(400)
			}
		}
	})

	test('while IAM is unreachable is a 503', async () => {
		expect((await ask({ path: LIVE_SOCKET_PATH, cookie: SESSION, headers: HANDSHAKE }, { unreachable: true })).response.status).toBe(503)
	})
})

describe('the live row without an upgrade', () => {
	test('is a 426 for a fetch and for a navigation, and asks IAM nothing', async () => {
		const plain: Record<string, string>[] = [{}, { Upgrade: 'h2c' }, { Upgrade: 'h2c, websocket' }, { 'Sec-Fetch-Mode': 'navigate' }]
		for (const headers of plain) {
			const { response, iam, reason } = await ask({ path: LIVE_SOCKET_PATH, cookie: SESSION, headers: { Origin: ORIGIN, ...headers } }, {
				mintToken: await person(),
			})
			expect([response.status, reason]).toEqual([426, 'upgrade_required'])
			expect(iam.mintTokenCalls).toBe(0)
		}
	})
})

describe('who may open and renew a connection', () => {
	const list: VerifyRequestOptions = { path: '/api/list', cookie: SESSION, headers: { 'Sec-Fetch-Mode': 'cors' } }
	const socket: VerifyRequestOptions = { path: LIVE_SOCKET_PATH, cookie: SESSION, headers: HANDSHAKE }
	const renew: VerifyRequestOptions = {
		path: LIVE_RENEW_PATH,
		method: 'POST',
		cookie: SESSION,
		headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'cors' },
	}

	const join: VerifyRequestOptions = { ...renew, path: LIVE_JOIN_PATH }

	test('is decided as for any other request: from the cached token while the revocation feed vouches for it, by IAM otherwise', async () => {
		let mint: MintTokenResult = await person()
		let revoked: { subject: string; at: number }[] = []
		const now = Math.floor(Date.now() / 1000)
		let clock = now
		const iam = new FakeIam({ mintToken: () => mint, revocations: () => ({ ok: true, now: clock, complete: true, subjects: revoked }) })
		const { ask: handle } = run(iam, 'https', () => clock)
		for (const options of [list, socket, renew, renew, join]) expect((await handle(options)).status).toBe(ALLOWED)
		expect(iam.mintTokenCalls).toBe(1)

		// The session ends. Every request of it, a renewal included, is refused once the proxy reads the feed again.
		mint = { ok: false, reason: 'invalid_session' }
		revoked = [{ subject: 'user-1', at: clock }]
		clock += REVOCATION_FEED_INTERVAL_SECONDS - 1
		for (const options of [list, renew, join]) expect((await handle(options)).status).toBe(ALLOWED)
		clock += 1
		for (const options of [renew, join, socket, list]) expect((await handle(options)).status).toBe(401)
	})

	test('and nobody is sent to sign in from there, whatever the request says it is', async () => {
		for (const { path, method, headers } of [socket, renew, join]) {
			for (const mode of ['navigate', '', undefined]) {
				const { response } = await ask({
					path,
					...(method === undefined ? {} : { method }),
					headers: { ...headers, ...(mode === undefined ? {} : { 'Sec-Fetch-Mode': mode }) },
				})
				expect(response.status).toBe(401)
				expect(response.headers.get('location')).toBeNull()
				expect(response.headers.get('set-cookie')).toBeNull()
			}
		}
	})

	test('and a key opens and renews nothing, because a connection ends with a session', async () => {
		const bearer = `px_${'k'.repeat(43)}`
		for (const options of [{ ...socket, bearer }, { ...renew, bearer }, { ...join, bearer }, { path: LIVE_SOCKET_PATH, bearer, headers: HANDSHAKE }]) {
			for (const type of ['user', 'service'] as const) {
				const { response, reason, iam } = await ask(options, {
					mintToken: await person(),
					mintFromKey: { ok: true, token: await signToken({ type, permissions: PERMS }), expiresAt: soon() },
				})
				expect([response.status, reason]).toEqual([401, 'no_credential'])
				expect(iam.mintFromKeyCalls + iam.mintTokenCalls).toBe(0)
			}
		}
	})

	test('and a renewal no page of the application sends is refused', async () => {
		const json = 'application/json'
		for (
			const [headers, refusal] of [
				[{ 'Content-Type': json, 'Sec-Fetch-Site': 'cross-site' }, [403, 'cross_site']],
				[{ 'Content-Type': json, 'Sec-Fetch-Site': 'same-site' }, [403, 'cross_site']],
				[{ 'Content-Type': json }, [403, 'cross_site']],
				[{ 'Content-Type': 'text/plain', 'Sec-Fetch-Site': 'same-origin' }, [400, 'content_type']],
			] as const
		) {
			for (const row of [renew, join]) {
				const { response, reason } = await ask({ ...row, headers }, { mintToken: await person() })
				expect([response.status, reason]).toEqual([...refusal])
			}
		}
	})
})

describe('the manifest', () => {
	const signed = (rules: Parameters<typeof requirementDigest>[0] & { readonly id: string }): unknown => ({
		...rules,
		digest: requirementDigest(rules),
	})

	test('reads the live row, and refuses every other form of it', () => {
		const row: unknown = proxyEndpointRowSchema.parse(SOCKET)
		expect(row).toEqual(SOCKET)
		const base = { id: SOCKET.id, kind: 'live', method: 'GET', path: LIVE_SOCKET_PATH, callers: ['human'], delegation: null, admission: null } as const
		const member = { kind: 'member' } as const
		expect(proxyEndpointRowSchema.safeParse(signed({ ...base, requirement: member })).success).toBe(true)
		for (
			const row of [
				signed({ ...base, requirement: member, path: '/socket' }),
				signed({ ...base, requirement: member, path: LIVE_RENEW_PATH }),
				signed({ ...base, requirement: member, method: 'POST' }),
				signed({ ...base, requirement: member, callers: ['human', 'machine'] }),
				signed({ ...base, requirement: member, callers: ['link'] }),
				signed({ ...base, requirement: member, callers: [] }),
				signed({ ...base, requirement: member, admission: { contentTypes: ['application/json'], maxBytes: 1 } }),
				signed({ ...base, requirement: member, crossOrigin: 'environment' }),
				signed({ ...base, requirement: { kind: 'action', action: 'notes.read', access: { form: 'app' } } }),
			]
		) {
			expect(proxyEndpointRowSchema.safeParse(row).success).toBe(false)
		}
	})
})
