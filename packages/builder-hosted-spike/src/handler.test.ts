import { expect, test } from 'bun:test'
import { consumerHarness, testAuth } from './consumer/test-harness'
import { createBuilderHandler } from './handler'

test('portable handler authenticates and admits browser assets before invoking the injected asset port', async () => {
	const h = consumerHarness('https://builder.example.test')
	const requests: Request[] = []
	let allowed = false
	const handler = createBuilderHandler({
		service: h.service,
		builderIam: { authenticate: async () => allowed ? { ok: true, context: testAuth('session') } : { ok: false, reason: 'no_token', status: 401 } },
		mcpIam: { authenticate: async () => ({ ok: true, context: testAuth() }) },
		runtimeIam: { authenticate: async () => ({ ok: true, context: testAuth('session') }) },
		previewOrigins: [],
		assets: {
			fetch: async (request) => {
				requests.push(request)
				return new Response('native asset')
			},
		},
	})
	try {
		expect((await handler(new Request('https://builder.example.test/style.css'))).status).toBe(401)
		expect(requests).toEqual([])
		allowed = true
		expect((await handler(new Request('https://foreign.example.test/style.css'))).status).toBe(400)
		expect((await handler(new Request('https://builder.example.test/style.css', { headers: { origin: 'https://foreign.example.test' } }))).status).toBe(
			403,
		)
		expect(requests).toEqual([])
		for (const path of ['/style.css', '/ui.js']) {
			const response = await handler(new Request(`https://builder.example.test${path}`))
			expect(await response.text()).toBe('native asset')
		}
		expect(requests.map((request) => new URL(request.url).pathname)).toEqual(['/style.css', '/ui.js'])
		expect((await handler(new Request('https://builder.example.test/server.ts'))).status).toBe(404)
		expect(requests).toHaveLength(2)
	} finally {
		h.sqlite.close()
	}
})
