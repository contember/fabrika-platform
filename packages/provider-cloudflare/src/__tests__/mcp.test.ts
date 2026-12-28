// An application's tools behind the Cloudflare proxy Worker (ADR-0109): the request a tool's call becomes is the one the
// same call sent directly becomes, hop headers and all.

import { ENDPOINT_HEADER, type IamGrantRpc, type MintFromGrantResult, REQUEST_ID_SPAN_ATTRIBUTE, VIA_HEADER } from '@fabrika/auth-core'
import { CLIENT_ADDRESS_HEADER, PROXY_TOKEN_HEADER, REQUEST_ID_HEADER } from '@fabrika/proxy-core'
import { appHeaderPolicy } from '@fabrika/proxy-core/headers'
import { encodeProxyManifestJson, type ProxyMcp } from '@fabrika/proxy-core/manifest'
import { describe, expect, test } from 'bun:test'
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
import { createCloudflareProxyHandler } from '../proxy-worker'

interface Received {
	readonly method: string
	readonly url: string
	readonly headers: Headers
	readonly body: string
}

const minted = await exchanged('write', EVERYTHING)
if (!minted.ok) throw new Error('the exchange answers a token')

/** IAM's binding: the gateway and the exchange of a grant on one stub. */
class Iam extends FakeIam implements IamGrantRpc {
	mintFromGrant(): Promise<MintFromGrantResult> {
		return Promise.resolve(minted)
	}
}

const NOTES = (): Promise<Response> => Promise.resolve(Response.json({ result: [{ id: 'n1', text: 'x' }] }))

function worker(mcp: ProxyMcp | null, answer: (request: Request) => Promise<Response> = NOTES) {
	const received: Received[] = []
	const app = contractAppWith(ROWS, [], { upstream: 'APP', ...(mcp === null ? {} : { mcp }) })
	const handler = createCloudflareProxyHandler({
		IAM: new Iam(),
		FABRIKA_IAM_ISSUER: ISSUER,
		FABRIKA_PROXY_MANIFEST_JSON: encodeProxyManifestJson({ apps: [app] }),
		APP: {
			fetch: async (request: Request) => {
				received.push({ method: request.method, url: request.url, headers: new Headers(request.headers), body: await request.text() })
				return await answer(request)
			},
		},
	})
	const send = async (
		path: string,
		{ context, ...init }: { method?: string; headers: Record<string, string>; body?: string; signal?: AbortSignal; context?: unknown },
	): Promise<Response> =>
		await handler(
			new Request(`https://${HOST}${path}`, {
				method: 'POST',
				...init,
				headers: { ...init.headers, 'CF-Connecting-IP': '192.0.2.1', Authorization: `Bearer ${await agentToken()}` },
			}),
			context,
		)
	const call = (name: string, args: Record<string, unknown>, headers: Record<string, string> = {}): Promise<Response> => {
		const sent = message('tools/call', { name, arguments: args })
		return send('/mcp', { body: sent.body, headers: { ...sent.headers, ...headers } })
	}
	return { app, received, send, call }
}

describe('the tools behind the proxy Worker', () => {
	test('a client of either protocol version lists the tools', async () => {
		const { app, send } = worker(TOOLS)
		for (const era of ERAS) {
			const answer = await send('/mcp', message('tools/list', {}, { era }))
			expect(answer.status).toBe(200)
			for (const [name, value] of appHeaderPolicy(app)) expect([name, answer.headers.get(name)]).toEqual([name, value])
			const listed: { result: { tools: { name: string }[] } } = await answer.json()
			expect(listed.result.tools.map((tool) => tool.name)).toEqual(TOOLS.tools.map((tool) => tool.name))
		}
	})

	test('a call reaches the application as the same request sent directly does', async () => {
		const { received, send, call } = worker(TOOLS)
		const common = { 'User-Agent': 'client/1', 'Accept-Language': 'cs' }
		expect((await call('save_note', { text: 'x' }, common)).status).toBe(200)
		await send('/api/notes.save', { body: '{"text":"x"}', headers: { ...common, 'Content-Type': 'application/json', Accept: 'application/json' } })
		const [through, straight] = received
		if (through === undefined || straight === undefined) throw new Error('the application was called twice')
		expect([through.method, through.url, through.body]).toEqual([straight.method, straight.url, straight.body])
		const names = new Set([...through.headers.keys(), ...straight.headers.keys()])
		const differing = [...names].filter((name) => through.headers.get(name) !== straight.headers.get(name)).sort()
		expect(differing).toEqual([VIA_HEADER.toLowerCase(), REQUEST_ID_HEADER.toLowerCase()].sort())
		expect(through.headers.get(VIA_HEADER)).toBe('mcp')
		expect(through.headers.get(CLIENT_ADDRESS_HEADER)).toBe('192.0.2.1')
	})

	test('a client asserts neither how the call came nor who it is: its forged headers change nothing the application receives', async () => {
		const { received, call } = worker(TOOLS)
		for (const [name, args, endpoint] of [['save_note', { text: 'x' }, SAVE.id], ['list_notes', { state: 'open' }, LIST.id]] as const) {
			received.length = 0
			expect((await call(name, args)).status).toBe(200)
			expect((await call(name, args, FORGED)).status).toBe(200)
			const [plain, forged] = received
			if (plain === undefined || forged === undefined) throw new Error('the application was called twice')
			expect(forged.url).toBe(plain.url)
			expect(comparable(forged.headers)).toEqual(comparable(plain.headers))
			// Who calls is what IAM's exchange answered, and the agent's own token stays at the proxy.
			expect(forged.headers.get(PROXY_TOKEN_HEADER)).toBe(minted.token)
			expect(forged.headers.get('Authorization')).toBe(`Bearer ${minted.token}`)
			expect(forged.headers.get(ENDPOINT_HEADER)).toStartWith(`${endpoint}@`)
			expect(forged.headers.get(VIA_HEADER)).toBe('mcp')
			expect(forged.headers.get(CLIENT_ADDRESS_HEADER)).toBe('192.0.2.1')
			expect(JSON.stringify([...forged.headers])).not.toContain('forged')
		}
	})

	test('a client that goes away ends its call at the application, as it ends a direct request', async () => {
		const sent = message('tools/call', { name: 'save_note', arguments: { text: 'x' } })
		for (const [path, init] of [['/mcp', sent], ['/api/notes.save', { body: '{}', headers: { 'Content-Type': 'application/json' } }]] as const) {
			const client = new AbortController()
			const ended = Promise.withResolvers<void>()
			const to = worker(TOOLS, (request) => {
				request.signal.addEventListener('abort', () => ended.resolve())
				client.abort()
				return ended.promise.then(NOTES)
			})
			await to.send(path, { ...init, signal: client.signal })
			await ended.promise
			expect(to.received).toHaveLength(1)
		}
	})

	test('the trace of a tool call names the request the application received, as the trace of a direct one does', async () => {
		const recorded: unknown[] = []
		const span = { setAttribute: (key: string, value: unknown) => void recorded.push([key, value]) }
		const context = { waitUntil: () => {}, tracing: { getActiveSpan: () => span } }
		const { received, send } = worker(TOOLS)
		const sent = message('tools/call', { name: 'save_note', arguments: { text: 'x' } })
		await send('/mcp', { ...sent, context })
		await send('/api/notes.list', { method: 'GET', headers: {}, context })
		expect(received).toHaveLength(2)
		expect(recorded).toEqual(received.map(({ headers }) => [REQUEST_ID_SPAN_ATTRIBUTE, headers.get(REQUEST_ID_HEADER)]))
	})

	test("a direct request says it came through a tool in no way, whatever the client's own headers say", async () => {
		const { received, send } = worker(TOOLS)
		await send('/api/notes.list', { method: 'GET', headers: { ...FORGED, 'Idempotency-Key': 'message-2026-1' } })
		const [seen] = received
		// Its own key is the application's to read: only a tool's key is made of the grant and the tool.
		expect(seen?.headers.get('Idempotency-Key')).toBe('message-2026-1')
		expect(seen?.headers.get(PROXY_TOKEN_HEADER)).toBe(minted.token)
		for (const name of [...PROXY_ONLY_HEADERS, 'Cookie']) expect(seen?.headers.get(name) ?? '').not.toContain('forged')
		expect(seen?.headers.has(VIA_HEADER)).toBe(false)
	})

	test('an environment that serves no tool answers 404, and one without a declared tool passes the path on', async () => {
		const off = worker({ tools: [] })
		expect((await off.send('/mcp', message('tools/list'))).status).toBe(404)
		expect((await off.send('/MCP', message('tools/list'))).status).toBe(404)
		// This application serves nothing there, so it is the 403 of every path without an endpoint.
		const none = worker(null)
		expect((await none.send('/mcp', message('tools/list'))).status).toBe(403)
		expect([...off.received, ...none.received]).toEqual([])
	})
})
