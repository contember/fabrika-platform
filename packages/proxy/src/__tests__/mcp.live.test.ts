// An application's tools behind a real Caddy and the real authorization service (ADR-0109): the request a tool's call
// becomes is the one the same call sent directly becomes, hop headers and all. Skips without a binary, as
// `caddy.live.test.ts` does.

import { ENDPOINT_HEADER, type MintFromGrantResult, PROXY_SECRET_HEADER, proxySecretVariable, VIA_HEADER } from '@fabrika/auth-core'
import { CLIENT_ADDRESS_HEADER, createVerifyService, PROXY_TOKEN_HEADER, REQUEST_ID_HEADER } from '@fabrika/proxy-core'
import { appHeaderPolicy } from '@fabrika/proxy-core/headers'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { contractAppWith, FakeIam, HOST, ISSUER } from '../../../proxy-core/src/__tests__/helpers'
import {
	agentToken,
	comparable,
	ERAS,
	EVERYTHING,
	exchanged,
	FORGED,
	LIST,
	message,
	PROXY_ONLY_HEADERS,
	ROWS,
	SAVE,
	TOOLS,
} from '../../../proxy-core/src/__tests__/mcp-helpers'
import { buildCaddyConfig } from '../caddy'
import { createForwarder } from '../forward'

const CADDY = process.env['FABRIKA_TEST_CADDY_BIN'] ?? ''
if (CADDY === '') {
	console.warn('mcp.live.test.ts skipped: set FABRIKA_TEST_CADDY_BIN to a caddy 2.10.2 binary to run it')
}

const SECRET = 'live-proxy-secret-0123456789abcdef0123456789'

interface Received {
	readonly method: string
	readonly path: string
	readonly headers: Headers
	readonly body: string
}

function freePort(): number {
	const listener = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
	const port = listener.port
	listener.stop(true)
	return port
}

describe.skipIf(CADDY === '')('the tools behind a running Caddy', () => {
	const received: Received[] = []
	/** What the application waits for before it answers. */
	let hold: ((request: Request) => Promise<void>) | null = null
	const app = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		async fetch(request) {
			const { pathname, search } = new URL(request.url)
			received.push({ method: request.method, path: `${pathname}${search}`, headers: new Headers(request.headers), body: await request.text() })
			await hold?.(request)
			if (pathname === '/api/notes.search') return new Response(null, { status: 302, headers: { Location: new URL('/followed', request.url).href } })
			return Response.json({ result: [{ id: 'n1', text: 'x' }] }, { headers: { 'Content-Security-Policy': 'default-src *' } })
		},
	})
	const upstream = `127.0.0.1:${app.port}`
	const served = contractAppWith(ROWS, [], { upstream, mcp: TOOLS })
	const sandbox = contractAppWith(ROWS, [], {
		id: 'sandbox@dev',
		hosts: ['sandbox.example.com'],
		upstream,
		upstreamHost: '3000-sbx',
		mcp: TOOLS,
	})
	const without = contractAppWith(ROWS, [], { id: 'plain@prod', hosts: ['plain.example.com'], upstream })
	const manifest = { apps: [served, sandbox, without] }
	/** One token for each audience, so two requests differ in nothing IAM signed. */
	const minted = new Map<string, MintFromGrantResult>()
	const tokenOf = (audience: string): string => {
		const answer = minted.get(audience)
		if (answer?.ok !== true) throw new Error('the exchange answers a token')
		return answer.token
	}
	const port = freePort()
	const dir = mkdtempSync(join(tmpdir(), 'fabrika-caddy-mcp-'))
	const running: ReturnType<typeof Bun.spawn>[] = []
	const secrets = { [proxySecretVariable(served.id)]: SECRET, [proxySecretVariable(sandbox.id)]: SECRET, [proxySecretVariable(without.id)]: SECRET }
	let auth: ReturnType<typeof Bun.serve> | undefined

	const send = (
		path: string,
		init: { method?: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
		host = HOST,
		at = port,
	): Promise<Response> =>
		fetch(`http://127.0.0.1:${at}${path}`, { method: 'POST', redirect: 'manual', ...init, headers: { ...init.headers, Host: host } })
	const call = async (name: string, args: Record<string, unknown>, headers: Record<string, string> = {}): Promise<Response> => {
		const sent = message('tools/call', { name, arguments: args })
		return await send('/mcp', { body: sent.body, headers: { ...sent.headers, Authorization: `Bearer ${await agentToken()}`, ...headers } })
	}

	/** One Caddy of the test's applications, ended with the suite. */
	const startCaddy = async (at: number, authPort: number | undefined, trustedProxies: readonly string[] = []): Promise<void> => {
		const config = buildCaddyConfig(manifest, {
			authUpstream: `127.0.0.1:${authPort}`,
			listen: [`127.0.0.1:${at}`],
			healthListen: [`127.0.0.1:${freePort()}`],
			trustedProxies,
		})
		const file = join(dir, `caddy-${at}.json`)
		writeFileSync(file, JSON.stringify(config))
		running.push(Bun.spawn([CADDY, 'run', '--config', file], {
			env: { ...process.env, HOME: dir, XDG_DATA_HOME: dir, XDG_CONFIG_HOME: dir, ...secrets },
			stdout: 'ignore',
			stderr: 'ignore',
		}))
		for (let attempt = 0; attempt < 100; attempt++) {
			try {
				await fetch(`http://127.0.0.1:${at}/api/none`, { headers: { Host: HOST } })
				break
			} catch {
				await Bun.sleep(50)
			}
		}
	}

	beforeAll(async () => {
		for (const { id } of manifest.apps) minted.set(id, await exchanged('write', EVERYTHING, 'grant-1', id))
		const verify = createVerifyService({
			manifest,
			iam: new FakeIam(),
			issuer: ISSUER,
			grants: { mintFromGrant: ({ app: audience }) => Promise.resolve(minted.get(audience) ?? { ok: false, reason: 'invalid_grant' }) },
			forward: createForwarder(secrets),
		})
		auth = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: verify })
		await startCaddy(port, auth.port)
		received.length = 0
	}, 15_000)

	afterAll(() => {
		for (const caddy of running) caddy.kill()
		void auth?.stop(true)
		void app.stop(true)
		rmSync(dir, { recursive: true, force: true })
	})

	test('a client of either protocol version lists the tools', async () => {
		for (const era of ERAS) {
			const { headers, body } = message('tools/list', {}, { era })
			const answer = await send('/mcp', { body, headers: { ...headers, Authorization: `Bearer ${await agentToken()}` } })
			expect(answer.status).toBe(200)
			expect(answer.headers.get('content-type')).toContain('application/json')
			for (const [name, value] of appHeaderPolicy(served)) expect([name, answer.headers.get(name)]).toEqual([name, value])
			const listed: { result: { tools: { name: string }[] } } = await answer.json()
			expect(listed.result.tools.map((tool) => tool.name)).toEqual(TOOLS.tools.map((tool) => tool.name))
		}
	})

	test('a call reaches the application as the same request sent directly does', async () => {
		received.length = 0
		const common = { 'User-Agent': 'client/1', 'Accept-Language': 'cs', 'Accept-Encoding': 'identity' }
		expect((await call('save_note', { text: 'x' }, common)).status).toBe(200)
		const direct = await send('/api/notes.save', {
			body: '{"text":"x"}',
			headers: { ...common, 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${await agentToken()}` },
		})
		expect(direct.status).toBe(200)
		const [through, straight] = received
		if (through === undefined || straight === undefined) throw new Error('the application was called twice')
		expect([through.method, through.path, through.body]).toEqual([straight.method, straight.path, straight.body])
		const names = new Set([...through.headers.keys(), ...straight.headers.keys()])
		const differing = [...names].filter((name) => through.headers.get(name) !== straight.headers.get(name)).sort()
		// The hop's own headers aside, which are HTTP's: only the id of the request and the way it came.
		expect(differing.filter((name) => !['accept-encoding', 'connection', 'via'].includes(name))).toEqual(
			[VIA_HEADER.toLowerCase(), REQUEST_ID_HEADER.toLowerCase()].sort(),
		)
		expect(through.headers.get(VIA_HEADER)).toBe('mcp')
		expect(through.headers.get(PROXY_SECRET_HEADER)).toBe(SECRET)
		expect(through.headers.get('Host')).toBe(HOST)
	})

	test('behind a trusted balancer both ways name the same client and the same balancer', async () => {
		const behind = freePort()
		await startCaddy(behind, auth?.port, ['127.0.0.1/32'])
		received.length = 0
		const { headers, body } = message('tools/call', { name: 'save_note', arguments: { text: 'x' } })
		const common = { Authorization: `Bearer ${await agentToken()}`, 'X-Forwarded-For': '198.51.100.7' }
		expect((await send('/mcp', { body, headers: { ...headers, ...common } }, HOST, behind)).status).toBe(200)
		const direct = { ...common, 'Content-Type': 'application/json', Accept: 'application/json' }
		expect((await send('/api/notes.save', { body: '{"text":"x"}', headers: direct }, HOST, behind)).status).toBe(200)
		const addresses = received.map((request) => [request.headers.get(CLIENT_ADDRESS_HEADER), request.headers.get('X-Forwarded-For')])
		expect(addresses).toEqual([['198.51.100.7', '127.0.0.1'], ['198.51.100.7', '127.0.0.1']])
	}, 15_000)

	test('a client asserts neither how the call came nor who it is: its forged headers change nothing the application receives', async () => {
		const token = tokenOf(served.id)
		for (const [name, args, endpoint] of [['save_note', { text: 'x' }, SAVE.id], ['list_notes', { state: 'open' }, LIST.id]] as const) {
			received.length = 0
			expect((await call(name, args)).status).toBe(200)
			expect((await call(name, args, FORGED)).status).toBe(200)
			const [plain, forged] = received
			if (plain === undefined || forged === undefined) throw new Error('the application was called twice')
			expect(forged.path).toBe(plain.path)
			expect(comparable(forged.headers)).toEqual(comparable(plain.headers))
			// Who calls is what IAM's exchange answered, and the agent's own token stays at the proxy.
			expect(forged.headers.get(PROXY_TOKEN_HEADER)).toBe(token)
			expect(forged.headers.get('Authorization')).toBe(`Bearer ${token}`)
			expect(forged.headers.get(ENDPOINT_HEADER)).toStartWith(`${endpoint}@`)
			expect(forged.headers.get(VIA_HEADER)).toBe('mcp')
			expect(forged.headers.get(PROXY_SECRET_HEADER)).toBe(SECRET)
			expect(forged.headers.get(CLIENT_ADDRESS_HEADER)).toBe('127.0.0.1')
			expect(forged.headers.get('X-Forwarded-For')).toBe('127.0.0.1')
			expect(JSON.stringify([...forged.headers])).not.toContain('forged')
		}
	})

	test('a client that goes away ends its call at the application', async () => {
		const sent = message('tools/call', { name: 'save_note', arguments: { text: 'x' } })
		const client = new AbortController()
		const ended = Promise.withResolvers<void>()
		hold = (request) => {
			request.signal.addEventListener('abort', () => ended.resolve())
			client.abort()
			return ended.promise
		}
		const answer = send('/mcp', { body: sent.body, headers: { ...sent.headers, Authorization: `Bearer ${await agentToken()}` }, signal: client.signal })
		await expect(answer).rejects.toThrow()
		await ended.promise
		hold = null
	})

	test("a direct request says it came through a tool in no way, whatever the client's own headers say", async () => {
		received.length = 0
		await send('/api/notes.list', {
			method: 'GET',
			headers: { ...FORGED, 'Idempotency-Key': 'message-2026-1', Authorization: `Bearer ${await agentToken()}` },
		})
		const [seen] = received
		// Its own key is the application's to read: only a tool's key is made of the grant and the tool.
		expect(seen?.headers.get('Idempotency-Key')).toBe('message-2026-1')
		expect(seen?.headers.get(PROXY_TOKEN_HEADER)).toBe(tokenOf(served.id))
		for (const name of [...PROXY_ONLY_HEADERS, 'Cookie']) expect(seen?.headers.get(name) ?? '').not.toContain('forged')
		expect(seen?.headers.has(VIA_HEADER)).toBe(false)
	})

	test("a redirect of the application is not followed: the proxy's secret goes to its own upstream only", async () => {
		received.length = 0
		const answer: { result: { isError: boolean } } = await (await call('search_notes', {})).json()
		expect(answer.result.isError).toBe(true)
		expect(received.map((seen) => seen.path)).toEqual(['/api/notes.search'])
	})

	test("a sandbox's application reads its upstreamHost and no X-Forwarded-For, as on Caddy's own hop", async () => {
		received.length = 0
		const { headers, body } = message('tools/call', { name: 'list_notes', arguments: {} })
		const token = await agentToken({ resource: 'https://sandbox.example.com', app: sandbox.id })
		await send('/mcp', { body, headers: { ...headers, Authorization: `Bearer ${token}` } }, 'sandbox.example.com')
		expect(received[0]?.headers.get('Host') ?? null).toBe('3000-sbx')
		expect(received[0]?.headers.get('X-Forwarded-For') ?? null).toBeNull()
	})

	test('an application that declares no tool answers its own path as before', async () => {
		received.length = 0
		const { headers, body } = message('tools/list')
		const token = await agentToken({ resource: 'https://plain.example.com', app: without.id })
		// This one serves nothing there, so it is the 403 of every path without an endpoint.
		expect((await send('/mcp', { body, headers: { ...headers, Authorization: `Bearer ${token}` } }, 'plain.example.com')).status).toBe(403)
		expect(received).toEqual([])
	})
})
