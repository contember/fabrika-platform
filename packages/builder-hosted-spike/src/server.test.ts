import { createIam, HttpIamRpc, PROXY_TOKEN_HEADER } from '@fabrika/auth'
import { createDockerExecutionProvider } from '@fabrika/provider-execution-docker'
import { CallToolResultSchema, DiscoverResultSchema, JSONRPCResultResponseSchema } from '@modelcontextprotocol/core'
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { bindingView, type BuilderBinding } from './bindings'
import { parseServerConfiguration } from './consumer/config'
import { admitRequestOrigin, previewRequestHeaders, previewResponseHeaders, readJsonBody, requireBrowserOrigin } from './consumer/http'
import { consumerHarness, publicJobSchema, testAuth, testBinding, testDefinition, testPlan, testProject } from './consumer/test-harness'
import { CHECK_RECIPE, RECIPE_DIGEST } from './persistence/contracts'
import { BUILDER_APP_ID } from './schema'
import { createBuilderHandler, createConfiguredNodeBuilder } from './server'

test('browser mutations require exact configured Origin and protocol requests reject foreign origins', () => {
	const origin = 'https://builder.example.test'
	for (const value of [null, 'https://hostile.example.test', `${origin}:443`, 'null']) {
		const request = new Request(`${origin}/api/reviews`, { method: 'POST', headers: value === null ? {} : { origin: value } })
		expect(() => requireBrowserOrigin(request, origin)).toThrow()
	}
	expect(() => requireBrowserOrigin(new Request(`${origin}/api/reviews`, { headers: { origin } }), origin)).not.toThrow()
	expect(() => admitRequestOrigin(new Request(`${origin}/mcp`), origin)).not.toThrow()
	expect(() => admitRequestOrigin(new Request(`${origin}/mcp`, { headers: { origin: 'https://hostile.test' } }), origin)).toThrow()
})

function streamedRequest(chunks: Uint8Array[], headers: Record<string, string> = {}): Request {
	return new Request('https://builder.example.test/api/reviews', {
		method: 'POST',
		headers: { 'content-type': 'application/json', ...headers },
		body: new ReadableStream<Uint8Array>({
			start(controller) {
				for (const chunk of chunks) controller.enqueue(chunk)
				controller.close()
			},
		}),
	})
}

test('JSON input is bounded by actual streamed UTF-8 bytes, not Content-Length or character count', async () => {
	const bytes = new TextEncoder().encode('{"note":"ě"}')
	expect(await readJsonBody(streamedRequest([bytes.slice(0, 10), bytes.slice(10)]), bytes.length)).toEqual({ note: 'ě' })
	await expect(readJsonBody(streamedRequest([bytes], { 'content-length': '1' }), bytes.length - 1)).rejects.toMatchObject({ status: 413 })
	await expect(readJsonBody(streamedRequest([bytes], { 'content-length': '999' }), 20)).rejects.toMatchObject({ status: 413 })
	await expect(readJsonBody(streamedRequest([bytes], { 'content-length': '-1' }))).rejects.toMatchObject({ status: 400 })
})

test('JSON boundary rejects invalid encoding, malformed JSON and non-JSON media types', async () => {
	for (
		const request of [
			streamedRequest([new Uint8Array([0xff])]),
			streamedRequest([new TextEncoder().encode('{')]),
			streamedRequest([new TextEncoder().encode('{}')], { 'content-type': 'application/json-malicious' }),
		]
	) await expect(readJsonBody(request)).rejects.toMatchObject({ status: 400 })
})

test('generated requests receive an explicit application-header allowlist without authentication or proxy context', () => {
	const headers = previewRequestHeaders(
		new Request('https://p1.preview.test/', {
			headers: {
				authorization: 'Bearer test-sentinel',
				cookie: '__Host-px_session=test-sentinel',
				[PROXY_TOKEN_HEADER]: 'test-sentinel',
				'x-fabrika-client-address': 'private-context',
				'x-forwarded-authorization': 'test-sentinel',
				origin: 'https://builder.test',
				referer: 'https://builder.test/projects/private',
				accept: 'text/html',
				'content-type': 'application/json',
			},
		}),
	)
	expect([...headers]).toEqual([['accept', 'text/html'], ['content-type', 'application/json']])
})

test('generated responses cannot establish credentials or clear trusted site state', () => {
	const headers = previewResponseHeaders(
		new Response('app', {
			headers: {
				'set-cookie': 'session=forged; Domain=example.test',
				[PROXY_TOKEN_HEADER]: 'test-sentinel',
				'www-authenticate': 'Bearer realm=forged',
				'clear-site-data': '"cookies"',
				refresh: '0;url=https://builder.test',
				'content-type': 'text/html',
				'content-security-policy': "default-src 'self'",
			},
		}),
	)
	for (const name of ['set-cookie', PROXY_TOKEN_HEADER, 'www-authenticate', 'clear-site-data', 'refresh']) expect(headers.has(name)).toBe(false)
	expect(headers.get('content-type')).toBe('text/html')
	expect(headers.get('cache-control')).toBe('no-store')
	expect(headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
	expect(headers.get('content-security-policy')).toContain("default-src 'self'")
})

const protocolVersion = '2026-07-28'
const builderOrigin = 'http://builder.localhost'

function httpHarness(bindings: readonly BuilderBinding[] = [], auth = testAuth()) {
	const h = consumerHarness(builderOrigin, bindings)
	if (bindings.length) h.sqlite.exec(readFileSync(`${import.meta.dir}/persistence/migrations/0003_project_bindings.sql`, 'utf8'))
	const handler = createBuilderHandler({
		service: h.service,
		builderIam: { authenticate: async () => ({ ok: true, context: testAuth('session') }) },
		mcpIam: { authenticate: async () => ({ ok: true, context: auth }) },
		runtimeIam: { authenticate: async () => ({ ok: true, context: testAuth('session') }) },
		previewOrigins: ['http://preview.example.test'],
	})
	const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: handler })
	const send = (path: string, init: RequestInit = {}) => {
		const headers = new Headers(init.headers)
		headers.set('host', new URL(builderOrigin).host)
		return fetch(new URL(path, server.url), { ...init, headers })
	}
	async function rpc(method: string, params: object = {}, version = protocolVersion) {
		const headers = new Headers({
			'content-type': 'application/json',
			accept: 'application/json, text/event-stream',
			'MCP-Protocol-Version': version,
			'Mcp-Method': method,
		})
		if (method === 'tools/call') headers.set('Mcp-Name', z.object({ name: z.string() }).parse(params).name)
		return send('/mcp', {
			method: 'POST',
			headers,
			body: JSON.stringify({
				jsonrpc: '2.0',
				id: 1,
				method,
				params: {
					_meta: {
						'io.modelcontextprotocol/protocolVersion': version,
						'io.modelcontextprotocol/clientInfo': { name: 'consumer-http-test', version: '1.0.0' },
						'io.modelcontextprotocol/clientCapabilities': {},
					},
					...params,
				},
			}),
		})
	}
	async function tool(name: string, args: object) {
		const response = await rpc('tools/call', { name, arguments: args })
		expect(response.status).toBe(200)
		return CallToolResultSchema.parse(JSONRPCResultResponseSchema.parse(await response.json()).result)
	}
	return {
		...h,
		server,
		send,
		rpc,
		tool,
		async close() {
			h.execution.release()
			await server.stop(true)
			h.sqlite.close()
		},
	}
}

test('HTTP modern MCP accepts durable checks, validates retry keys and polls actual completion', async () => {
	const h = httpHarness()
	try {
		const state = await testProject(h.service)
		const args = { projectId: state.project.id, revisionId: state.revision.id, idempotencyKey: 'http-check-1' }
		const accepted = await h.tool('check_revision', args)
		expect(accepted.isError).not.toBe(true)
		const job = publicJobSchema.strict().parse(accepted.structuredContent)
		expect(job.status).toBe('queued')
		const retried = await h.tool('check_revision', args)
		expect(publicJobSchema.parse(retried.structuredContent).id).toBe(job.id)
		const pending = h.runtime.execute({ operationId: job.id })
		await h.execution.admitted
		const running = await h.tool('get_job', { projectId: state.project.id, jobId: job.id })
		expect(publicJobSchema.parse(running.structuredContent).status).toBe('running')
		h.execution.release()
		await pending
		const finished = await h.tool('get_job', { projectId: state.project.id, jobId: job.id })
		expect(publicJobSchema.parse(finished.structuredContent).status).toBe('passed')
		expect(JSON.stringify(finished.structuredContent)).not.toContain('artifact')
		expect(h.execution.dispatches).toBe(1)
		for (const key of [undefined, '', 'a'.repeat(201)]) {
			const rejected = await h.rpc('tools/call', { name: 'check_revision', arguments: { ...args, idempotencyKey: key } })
			const body = await rejected.text()
			expect(body).not.toContain('"status":"queued"')
			expect(body).toMatch(/error|isError/)
		}
		const discovery = DiscoverResultSchema.parse(JSONRPCResultResponseSchema.parse(await (await h.rpc('server/discover')).json()).result)
		expect(discovery.supportedVersions).toEqual([protocolVersion])
		expect((await h.rpc('tools/list', {}, '2025-11-25')).status).not.toBe(200)
	} finally {
		await h.close()
	}
})

test('HTTP feedback persists only through the interactive origin-safe route and UI escapes source', async () => {
	const h = httpHarness()
	try {
		const state = await testProject(h.service)
		const body = JSON.stringify({
			projectId: state.project.id,
			revisionId: state.revision.id,
			decision: 'approve',
			note: '<script>private-token</script>',
		})
		const denied = await h.send('/api/reviews', { method: 'POST', headers: { 'content-type': 'application/json' }, body })
		expect(denied.status).toBe(403)
		const accepted = await h.send('/api/reviews', { method: 'POST', headers: { 'content-type': 'application/json', origin: builderOrigin }, body })
		expect(accepted.status).toBe(200)
		expect((await h.service.get(testAuth(), state.project.id)).latestReview?.note).toBe('<script>private-token</script>')
		const page = await h.send(`/projects/${state.project.id}`)
		expect(page.status).toBe(200)
		const html = await page.text()
		expect(html).toContain('&lt;script&gt;private-token&lt;/script&gt;')
		expect(html).not.toContain('<script>private-token')
		expect(html).toContain('data-revision=')
		expect(page.headers.get('content-security-policy')).toContain("script-src 'self'")
		const preview = await h.tool('start_preview', { projectId: state.project.id, revisionId: state.revision.id, idempotencyKey: 'preview-1' })
		expect(preview.isError).toBe(true)
		expect(preview.content).toEqual([{ type: 'text', text: 'Hosted preview and private Control delivery are not configured.' }])
		const forwarding = await fetch(new URL(`/p/${state.project.id}/`, h.server.url), { headers: { host: 'preview.example.test' } })
		expect(forwarding.status).toBe(503)
		expect(await forwarding.text()).not.toContain('private-token')
	} finally {
		await h.close()
	}
})

test('server authenticates the proxy token with separate audiences; raw bearer headers do not authenticate', async () => {
	const h = consumerHarness(builderOrigin)
	const iamEnv = {
		IAM: new HttpIamRpc({ origin: 'http://iam.example.test', key: 'unused-rpc-test-key' }),
		FABRIKA_IAM_ISSUER: 'http://iam.example.test',
	}
	const appIam = createIam(iamEnv, { appId: BUILDER_APP_ID })
	const resourceIam = createIam(iamEnv, {
		appId: BUILDER_APP_ID,
		tokenAudience: { kind: 'resource', app: BUILDER_APP_ID, resource: `${builderOrigin}/mcp` },
	})
	const handler = createBuilderHandler({ service: h.service, builderIam: appIam, mcpIam: resourceIam, runtimeIam: appIam, previewOrigins: [] })
	try {
		for (const path of ['/', '/mcp']) {
			const response = await handler(new Request(`${builderOrigin}${path}`, { headers: { authorization: 'Bearer raw-test-sentinel' } }))
			expect(response.status).toBe(401)
			expect(z.object({ error: z.string() }).strict().parse(await response.json())).toEqual({ error: 'no_token' })
		}
	} finally {
		h.sqlite.close()
	}
})

test('HTTP feedback pagination exposes the newest note beyond the first bounded page and follows an escaped next link', async () => {
	const h = httpHarness()
	try {
		const state = await testProject(h.service)
		for (let i = 0; i < 51; i++) {
			await h.service.review(
				testAuth('session'),
				state.project.id,
				state.revision.id,
				'changes_requested',
				i === 50 ? '<script>newest-feedback</script>' : `feedback-${i}`,
			)
		}
		const first = await h.send(`/projects/${state.project.id}`)
		expect(first.status).toBe(200)
		const html = await first.text()
		expect(html).toContain('Latest feedback for this revision')
		expect(html).toContain('&lt;script&gt;newest-feedback&lt;/script&gt;')
		expect(html).not.toContain('<script>newest-feedback')
		const href = html.match(/href="([^"]+)">Next feedback page<\/a>/)?.[1]
		if (!href) throw new Error('Feedback continuation link missing')
		expect(href).toContain('&amp;feedbackLimit=50')
		const second = await h.send(href.replaceAll('&amp;', '&'))
		expect(second.status).toBe(200)
		const continued = await second.text()
		expect(continued).not.toContain('Latest feedback for this revision')
		expect(continued.match(/newest-feedback/g)?.length).toBe(1)
		expect(continued).not.toContain('Next feedback page')
		for (const query of ['feedbackLimit=101', 'feedbackAfter=not-a-uuid', 'feedbackLimit=1&feedbackLimit=2', 'unknown=1']) {
			const invalid = await h.send(`/projects/${state.project.id}?${query}`)
			expect(invalid.status).toBe(400)
			expect(z.object({ error: z.string() }).strict().parse(await invalid.json())).toEqual({ error: 'Invalid request input.' })
		}
	} finally {
		await h.close()
	}
})

test('operator configuration requires Postgres, S3 and exact approved execution coordinates', async () => {
	const binding = {
		...testBinding(),
		executionTarget: { provider: 'docker-execution', version: 1, payload: { operatorPresetReference: '01900000-0000-7000-8000-000000000002' } },
	}
	const env = {
		FABRIKA_BUILDER_BINDINGS: JSON.stringify([binding]),
		FABRIKA_BUILDER_DATABASE_URL: 'postgres://operator:secret@localhost/builder',
		FABRIKA_BUILDER_S3_BUCKET: 'builder-artifacts',
		FABRIKA_BUILDER_S3_ACCESS_KEY_ID: 'test-access',
		FABRIKA_BUILDER_S3_SECRET_ACCESS_KEY: 'test-secret',
		FABRIKA_BUILDER_S3_ENDPOINT: 'http://127.0.0.1:9000',
		FABRIKA_BUILDER_S3_REGION: 'test-region',
		FABRIKA_BUILDER_INSTALLATION_ID: '01900000-0000-7000-8000-000000000001',
		FABRIKA_BUILDER_OPERATOR_PRESET_REFERENCE: '01900000-0000-7000-8000-000000000002',
		FABRIKA_BUILDER_DATA_ROOT: '/workspace/checks',
		FABRIKA_BUILDER_HOST_DATA_ROOT: '/host/checks',
		FABRIKA_BUILDER_DOCKER_HOST: 'unix:///var/run/docker.sock',
		FABRIKA_BUILDER_UID: '1000',
		FABRIKA_BUILDER_GID: '1000',
		FABRIKA_BUILDER_ORIGIN: builderOrigin,
		FABRIKA_BUILDER_PREVIEW_ORIGIN: 'http://preview.example.test',
		FABRIKA_BUILDER_STAGING_ORIGIN: 'http://staging.example.test',
		FABRIKA_IAM_ISSUER: 'http://iam.example.test',
		FABRIKA_IAM_RPC_ORIGIN: 'http://iam:18080',
		FABRIKA_IAM_RPC_KEY: 'test-rpc-key',
	}
	const parsed = parseServerConfiguration(env)
	if (parsed.executionConfiguration.provider !== 'docker-execution') throw new Error('Expected the legacy local Docker selection')
	expect(parsed.env.FABRIKA_BUILDER_BINDINGS).toHaveLength(1)
	expect(Object.isFrozen(parsed.env.FABRIKA_BUILDER_BINDINGS[0])).toBe(true)
	const h = consumerHarness(builderOrigin)
	try {
		const provider = createDockerExecutionProvider({ database: h.db, config: parsed.executionConfiguration.config })
		expect(provider.encodeTarget({ operatorPresetReference: parsed.executionConfiguration.config.operatorPresetReference })).toEqual({
			provider: 'docker-execution',
			version: 1,
			payload: { operatorPresetReference: env.FABRIKA_BUILDER_OPERATOR_PRESET_REFERENCE },
		})
	} finally {
		h.sqlite.close()
	}
	const coordinates = z.object({ installationId: z.string(), operatorPresetReference: z.string(), uid: z.number(), gid: z.number() }).parse(
		parsed.execution,
	)
	expect(coordinates).toMatchObject({
		installationId: env.FABRIKA_BUILDER_INSTALLATION_ID,
		operatorPresetReference: env.FABRIKA_BUILDER_OPERATOR_PRESET_REFERENCE,
		uid: 1000,
		gid: 1000,
	})
	for (
		const patch of [
			{ FABRIKA_BUILDER_BINDINGS: undefined },
			{ FABRIKA_BUILDER_BINDINGS: '{}' },
			{ FABRIKA_BUILDER_BINDINGS: '[{"id":"unknown"}]' },
			{ FABRIKA_BUILDER_BINDINGS: '{malformed' },
			{ FABRIKA_BUILDER_DATABASE_URL: 'file:///builder.sqlite' },
			{ FABRIKA_BUILDER_S3_ACCESS_KEY_ID: undefined },
			{ FABRIKA_BUILDER_INSTALLATION_ID: '${installationId}' },
			{ FABRIKA_BUILDER_UID: '0' },
			{ FABRIKA_BUILDER_DOCKER_HOST: 'tcp://docker:2375' },
		]
	) expect(() => parseServerConfiguration({ ...env, ...patch })).toThrow()
	for (const bindings of [[binding, binding], [{ ...binding, administrativeCredential: 'not-allowed' }]]) {
		expect(() => parseServerConfiguration({ ...env, FABRIKA_BUILDER_BINDINGS: JSON.stringify(bindings) })).toThrow()
	}
	expect(parseServerConfiguration({ ...env, FABRIKA_BUILDER_BINDINGS: '[]' }).env.FABRIKA_BUILDER_BINDINGS).toEqual([])
	const poolBindingReference = '01900000-0000-7000-8000-000000000003'
	const swarm = {
		provider: 'swarmvm-execution',
		config: {
			installationId: env.FABRIKA_BUILDER_INSTALLATION_ID,
			poolBindingReference,
			apiOrigin: 'https://swarm.example.test',
			apiToken: 'offline-swarm-operator-key',
			encryptionKey: Buffer.alloc(32, 7).toString('base64'),
			brokerPath: '/opt/fabrika/swarmvm-broker',
			brokerSha256: 'a'.repeat(64),
			brokerProtocol: 1,
			recipe: CHECK_RECIPE,
			recipeDigest: RECIPE_DIGEST,
		},
	}
	const swarmEnv = {
		...env,
		FABRIKA_BUILDER_EXECUTION_CONFIG: JSON.stringify(swarm),
		FABRIKA_BUILDER_BINDINGS: JSON.stringify([{
			...binding,
			executionTarget: { provider: 'swarmvm-execution', version: 1, payload: { poolBindingReference } },
		}]),
		FABRIKA_BUILDER_OPERATOR_PRESET_REFERENCE: undefined,
		FABRIKA_BUILDER_DATA_ROOT: undefined,
		FABRIKA_BUILDER_HOST_DATA_ROOT: undefined,
		FABRIKA_BUILDER_DOCKER_HOST: undefined,
		FABRIKA_BUILDER_UID: undefined,
		FABRIKA_BUILDER_GID: undefined,
	}
	const configuration = parseServerConfiguration(swarmEnv)
	expect(configuration.executionConfiguration.provider).toBe('swarmvm-execution')
	const sw = consumerHarness(builderOrigin)
	try {
		let externalCalls = 0
		const builder = await createConfiguredNodeBuilder({
			configuration,
			database: sw.db,
			blobs: sw.blobs,
			swarmFetch: async () => {
				externalCalls++
				throw new Error('Startup must not call Swarm')
			},
		})
		expect(builder.execution.target).toEqual({ provider: 'swarmvm-execution', version: 1, payload: { poolBindingReference } })
		expect(externalCalls).toBe(0)
		expect((await builder.handler(new Request(`${builderOrigin}/healthz`))).status).toBe(200)
	} finally {
		sw.sqlite.close()
	}
	const { command, ...remainingRecipe } = CHECK_RECIPE
	for (
		const config of [
			{ ...swarm.config, recipe: { ...CHECK_RECIPE, memory: '512m' } },
			{ ...swarm.config, recipe: { command, ...remainingRecipe } },
			{ ...swarm.config, encryptionKey: 'invalid-key' },
			{ ...swarm.config, poolBindingReference: '01900000-0000-7000-8000-000000000004' },
		]
	) expect(() => parseServerConfiguration({ ...swarmEnv, FABRIKA_BUILDER_EXECUTION_CONFIG: JSON.stringify({ ...swarm, config }) })).toThrow()
})

test('HTTP binding selection creates a durable model and retries the same project without exposing operator references', async () => {
	const preset = testBinding()
	const hidden = testBinding('unselected-application')
	const global = testAuth()
	const caller = {
		...global,
		can: (action: string, scope?: import('@fabrika/auth').Scope) =>
			action === 'project.create' ? scope?.type === 'binding' && scope.value === preset.id : global.can(action, scope),
	}
	const h = httpHarness([preset, hidden], caller)
	try {
		const listed = await h.tool('list_bindings', {})
		expect(listed.structuredContent).toEqual({ bindings: [bindingView(preset)] })
		const definition = testDefinition()
		const args = {
			name: 'Bound application',
			brief: 'Review the declared model.',
			plan: testPlan,
			bindingId: preset.id,
			definition,
			idempotencyKey: 'http-create-1',
		}
		const created = await h.tool('create_project', args)
		expect(created.isError).not.toBe(true)
		const stateSchema = z.object({
			project: z.object({ id: z.string().uuid(), createdBy: z.string(), bindingId: z.string().uuid(), organizationId: z.string() }),
			revision: z.object({ id: z.string().uuid(), definition: z.unknown() }),
		})
		const state = stateSchema.parse(created.structuredContent)
		expect(state.project.createdBy).toBe('test-actor')
		expect(state.project.bindingId).toBe(preset.id)
		expect(state.project.organizationId).toBe(preset.organizationId)
		expect(state.revision.definition).toEqual(definition)
		expect(stateSchema.parse((await h.tool('create_project', args)).structuredContent).project.id).toBe(state.project.id)
		expect((await h.store.projects()).items).toHaveLength(1)
		const denied = await h.tool('create_project', { ...args, bindingId: hidden.id, idempotencyKey: 'forbidden' })
		expect(denied.isError).toBe(true)
		expect(denied.content).toEqual([{ type: 'text', text: 'Binding not found.' }])
		for (const key of ['connectionId', 'sourceBindingId', 'executionTarget', 'dataRegistrationId', 'dataConstraintsDigest']) {
			expect(JSON.stringify(created.structuredContent)).not.toContain(key)
		}
		const job = publicJobSchema.parse(
			(await h.tool('check_revision', { projectId: state.project.id, revisionId: state.revision.id, idempotencyKey: 'bound-check' })).structuredContent,
		)
		h.execution.release()
		await h.runtime.execute({ operationId: job.id })
		expect((await h.store.job(job.id)).status).toBe('passed')
	} finally {
		await h.close()
	}
})

test('empty operator configuration exposes no bindings and cannot create an unbound project', async () => {
	const h = httpHarness()
	try {
		expect((await h.tool('list_bindings', {})).structuredContent).toEqual({ bindings: [] })
		const created = await h.tool('create_project', {
			name: 'Unavailable',
			brief: 'Brief',
			plan: testPlan,
			bindingId: testBinding().id,
			definition: testDefinition(),
			idempotencyKey: 'empty-config',
		})
		expect(created.isError).toBe(true)
		expect((await h.store.projects()).items).toEqual([])
	} finally {
		await h.close()
	}
})
