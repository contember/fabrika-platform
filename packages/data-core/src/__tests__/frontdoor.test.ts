import { type AccessTokenClaims, buildResourceAccessClaims, type DataAuthoritySnapshot, parseAccessClaims } from '@fabrika/auth-core'
import type { DataCommand } from '@fabrika/data-contract'
import { afterEach, describe, expect, test } from 'bun:test'
import type { AuthorityPort } from '../authority-port.js'
import { createTrustedCandidateHealthFrontdoor, createTrustedFrontdoor, type FrontdoorOptions, type FrontdoorRoute } from '../frontdoor.js'
import { createGeneratedDataClient, createGeneratedDataEntrypoint, type GeneratedRuntime, type GeneratedRuntimeInput } from '../generated-runtime.js'
import { createCapability, type DataBinding } from '../invocation-schema.js'
import { DataService } from '../invocation.js'
import type { TrustedIntegration } from '../outbox-schema.js'
import { compileDefinitionInstall } from '../sql-schema.js'
import { DataKernelError } from '../sql-seam.js'
import { cursorKey, equipmentCreate, equipmentDefinition, id, query, SqliteTestDatabase } from './sql-harness.js'

const databases: SqliteTestDatabase[] = []
afterEach(() => {
	for (const database of databases.splice(0)) database.sqlite.close()
})

export async function frontdoorFixture() {
	const database = new SqliteTestDatabase()
	databases.push(database)
	const definition = equipmentDefinition()
	const write = definition.actions[0]
	if (!write) throw new Error('Missing fixture action')
	write.integrationIds = [id(70)]
	definition.actions.push({
		...structuredClone(write),
		id: id(41),
		name: 'Read',
		mode: 'read',
		transitionIds: [],
		integrationIds: [],
		access: write.access.map(access => ({ ...access, operations: ['read'], writeFields: [] })),
	})
	definition.actions.push({
		...structuredClone(write),
		id: id(42),
		name: 'Input',
		transitionIds: [],
		input: [{ name: 'quantity', scalar: { type: 'integer', min: 0, max: 5 }, nullable: false }],
	})
	const binding: DataBinding = {
		projectId: id(300),
		appId: 'equipment',
		environment: 'preview',
		datasetId: id(200),
		revisionId: id(201),
		generation: 'a'.repeat(64),
		constraintsDigest: 'c'.repeat(64),
		executionFence: 1,
	}
	const integration: TrustedIntegration = {
		id: id(70),
		targetId: id(71),
		url: 'https://integration.example/notify',
		method: 'POST',
		headers: [],
		maxPayloadBytes: 65536,
		timeoutMs: 1000,
		maxAttempts: 3,
		maxAgeSeconds: 600,
	}
	const authority: DataAuthoritySnapshot = {
		authorityRef: createCapability(),
		actorId: 'alice',
		principalType: 'user',
		provenance: { kind: 'session', sessionId: 'source-session' },
		grantIds: ['grant'],
		permissions: [{ action: write.permission }],
		authorityGeneration: 'b'.repeat(64),
		expiresAt: Math.floor(Date.now() / 1000) + 60,
	}
	let denied = false
	const proofs: string[] = []
	const coordinates: { sourceApp: string; sourceAudience: string; targetApp: string }[] = []
	const authorizer: AuthorityPort = {
		async establish(input) {
			proofs.push(input.sourceJwt)
			coordinates.push({ sourceApp: input.sourceApp, sourceAudience: input.sourceAudience, targetApp: input.target.appId })
			return denied ? { ok: false, code: 'forbidden' } : { ok: true, authority: structuredClone(authority) }
		},
		async refresh() {
			return denied ? { ok: false, code: 'forbidden' } : { ok: true, authority: structuredClone(authority) }
		},
		async prepareDispatch(input) {
			return { ok: true, authority: { ...structuredClone(authority), authorityRef: createCapability(), expiresAt: input.expiresAt } }
		},
	}
	const plan = await compileDefinitionInstall({ definition, dialect: 'sqlite', ...binding })
	await database.batch(plan.statements.map(statement => database.prepare(statement.text).bind(...statement.values)))
	const service = new DataService({
		database,
		binding,
		definition,
		operatorPolicy: { owner: 'actor', scopes: null, entityAccess: write.access, integrationIds: [id(70)] },
		cursorKey: await cursorKey(),
		authorizer,
		integrations: [integration],
	})
	await service.initializeCustody()
	const claims: AccessTokenClaims = {
		iss: 'https://iam.example',
		aud: 'equipment',
		app: 'equipment',
		sub: 'alice',
		ptype: 'user',
		iat: Math.floor(Date.now() / 1000) - 1,
		exp: Math.floor(Date.now() / 1000) + 60,
		label: 'Alice',
		perms: [],
		authentication: { kind: 'session', sessionId: 'source-session' },
	}
	const routes: FrontdoorRoute[] = [
		{ path: '/write', method: 'POST', actionId: id(40) },
		{ path: '/read', method: 'GET', actionId: id(41) },
		{ path: '/read', method: 'HEAD', actionId: id(41) },
		{ path: '/input', method: 'POST', actionId: id(42) },
	]
	let captured: GeneratedRuntimeInput | undefined
	const runtime: GeneratedRuntime = {
		async invoke(input) {
			captured = input
			return new Response('business result')
		},
	}
	const options: FrontdoorOptions = {
		definition,
		routes,
		sourceApp: 'equipment',
		sourceAudience: 'equipment',
		dataService: service,
		runtime,
		allowedOrigins: ['https://app.example'],
		verifier: {
			async verify(token) {
				return token === 'source-jwt-secret' ? parseAccessClaims(claims) : null
			},
		},
	}
	return {
		database,
		service,
		options,
		claims,
		authority,
		proofs,
		coordinates,
		captured: () => captured,
		deny: () => {
			denied = true
		},
		client: (input: GeneratedRuntimeInput) =>
			createGeneratedDataClient({
				invocationId: input.invocation.id,
				capability: input.invocation.capability,
				transport: createGeneratedDataEntrypoint(service),
			}),
		withEffect(): DataCommand {
			const command = equipmentCreate()
			if (command.type !== 'mutate') throw new Error('Missing mutation')
			return { ...command, effects: [{ integrationId: id(70), payload: { message: 'committed' } }] }
		},
	}
}

export function sourceRequest(path = '/write', body = '{}', method = 'POST', signal?: AbortSignal): Request {
	return new Request(`https://app.example${path}`, {
		method,
		body: method === 'GET' || method === 'HEAD' ? null : body,
		signal,
		headers: {
			'content-type': 'application/json',
			origin: 'https://app.example',
			'X-Fabrika-Token': 'source-jwt-secret',
			authorization: 'Bearer raw-browser-secret',
			cookie: '__Host-px_session=private-cookie',
			'X-Fabrika-Actor': 'forged-admin',
			'X-Fabrika-Invocation': 'forged-capability',
			'Proxy-Authorization': 'proxy-secret',
			'X-Forwarded-For': 'spoof',
			'X-OAuth-Token': 'oauth-secret',
			'X-User-Jwt': 'user-secret',
		},
	})
}

function bearerClaims(native: AccessTokenClaims, kind: 'oauth' | 'delegation' | 'credential'): AccessTokenClaims {
	if (kind === 'credential') {
		return {
			...native,
			perms: [{ action: 'equipment.manage', scope: null, source: 'grant' }],
			authentication: { kind, credentialId: 'user-credential' },
		}
	}
	const action = 'equipment.manage'
	return buildResourceAccessClaims({
		iss: native.iss,
		app: 'equipment',
		resource: 'https://equipment.example/api',
		subject: native.sub,
		type: 'user',
		label: native.label,
		permissions: [{ action, scope: { type: 'app', value: 'equipment' }, source: 'grant' }],
		issuedAt: native.iat,
		expiresAt: native.exp,
		clientId: kind === 'oauth' ? 'https://client.example/client.json' : 'fabrika:builder',
		scopes: [action],
		tokenId: 'access-token-id',
		authentication: kind === 'oauth'
			? { kind, clientId: 'https://client.example/client.json', grantId: 'oauth-grant', scopes: [action], downstream: [] }
			: {
				kind,
				delegationId: 'delegation-id',
				sourceApp: 'builder',
				source: { kind: 'session', sessionId: 'builder-session' },
				targets: [{ action, target: { appId: 'equipment', env: 'preview' } }],
			},
	})
}

describe('trusted frontdoor and real invocation custody', () => {
	test('private candidate factory refuses mutating methods and write actions at construction', async () => {
		const fixture = await frontdoorFixture()
		const mutatingRoutes: FrontdoorRoute[] = [
			{ path: '/health', method: 'POST', actionId: id(41) },
			{ path: '/health', method: 'PUT', actionId: id(41) },
			{ path: '/health', method: 'PATCH', actionId: id(41) },
			{ path: '/health', method: 'DELETE', actionId: id(41) },
		]
		for (const route of mutatingRoutes) {
			expect(() => createTrustedCandidateHealthFrontdoor({ ...fixture.options, routes: [route] })).toThrow(new DataKernelError('invalid_input'))
		}
		for (const method of ['GET', 'HEAD']) {
			const readRoute: FrontdoorRoute = { path: '/health', method: method === 'GET' ? 'GET' : 'HEAD', actionId: id(41) }
			expect(() => createTrustedCandidateHealthFrontdoor({ ...fixture.options, routes: [readRoute] })).not.toThrow()
			expect(() => createTrustedCandidateHealthFrontdoor({ ...fixture.options, routes: [{ ...readRoute, actionId: id(40) }] }))
				.toThrow(new DataKernelError('invalid_input'))
		}
	})

	test('uses live permission grants even with an empty JWT snapshot; strips all inbound headers and query credentials', async () => {
		const fixture = await frontdoorFixture()
		const frontdoor = createTrustedFrontdoor(fixture.options)
		const route = fixture.options.routes[0]
		if (!route) throw new Error('Missing route')
		route.path = '/evil'
		const response = await frontdoor.fetch(sourceRequest('/write?jwt=source-jwt-secret&actionId=other'))
		expect(response.status).toBe(200)
		const input = fixture.captured()
		if (!input) throw new Error('Runtime was not invoked')
		expect(input.request.url).toBe('https://generated.invalid/write')
		expect(Array.from(input.request.headers.keys())).toEqual(['content-type'])
		expect(await input.request.text()).toBe('{}')
		expect(input.action.id).toBe(id(40))
		expect(fixture.proofs).toEqual(['source-jwt-secret'])
		const rows = await fixture.database.prepare('SELECT state, actor_id FROM data_invocations').all()
		expect(rows.results).toEqual([{ state: 'completed', actor_id: 'alice' }])
		await expect(fixture.client(input).query(query())).rejects.toEqual(new DataKernelError('forbidden'))
	})

	test('rejects live IAM denial even when the token snapshot permits; no generated invocation runs', async () => {
		const fixture = await frontdoorFixture()
		fixture.claims.perms = [{ action: '*', scope: null, source: 'grant' }]
		fixture.deny()
		expect((await createTrustedFrontdoor(fixture.options).fetch(sourceRequest())).status).toBe(403)
		expect(fixture.captured()).toBeUndefined()
	})

	test('rejects anonymous, legacy, wrong audience and wrong app identities', async () => {
		const fixture = await frontdoorFixture()
		const original = structuredClone(fixture.claims)
		const invalid = [
			{ ...original, ptype: undefined },
			{ ...original, authentication: undefined },
			{ ...original, aud: 'other' },
			{ ...original, app: 'other' },
		]
		for (const claims of invalid) {
			fixture.options.verifier = {
				async verify() {
					return parseAccessClaims(claims)
				},
			}
			expect((await createTrustedFrontdoor(fixture.options).fetch(sourceRequest())).status).toBe(403)
		}
		expect(fixture.proofs).toEqual([])
	})

	test('requires operator origins and exact routes; cannot choose actions or forge identity via JSON', async () => {
		const fixture = await frontdoorFixture()
		const frontdoor = createTrustedFrontdoor(fixture.options)
		const wrongOrigin = sourceRequest()
		wrongOrigin.headers.set('origin', 'https://evil.example')
		expect((await frontdoor.fetch(wrongOrigin)).status).toBe(403)
		expect((await frontdoor.fetch(sourceRequest('/write', '{}', 'GET'))).status).toBe(404)
		expect((await frontdoor.fetch(sourceRequest('/input', '{"quantity":2,"actorId":"admin"}'))).status).toBe(400)
		expect((await frontdoor.fetch(sourceRequest('/input', '{"quantity":"2"}'))).status).toBe(400)
		expect((await frontdoor.fetch(sourceRequest('/input', '{"quantity":6}'))).status).toBe(400)
		expect((await frontdoor.fetch(sourceRequest('/input', '{"quantity":2}'))).status).toBe(200)
	})

	test('accepts a configured OAuth source app while the kernel remains bound to its own target app', async () => {
		const fixture = await frontdoorFixture()
		const claims = buildResourceAccessClaims({
			iss: 'https://iam.example',
			app: 'builder',
			resource: 'https://builder.example/mcp',
			subject: 'alice',
			type: 'user',
			label: 'Alice',
			permissions: [],
			issuedAt: fixture.claims.iat,
			expiresAt: fixture.claims.exp,
			clientId: 'https://client.example/client.json',
			scopes: ['builder.invoke'],
			tokenId: 'access-token-id',
			authentication: {
				kind: 'oauth',
				clientId: 'https://client.example/client.json',
				grantId: 'oauth-grant',
				scopes: ['builder.invoke'],
				downstream: [],
			},
		})
		fixture.options.sourceApp = 'builder'
		fixture.options.sourceAudience = claims.aud
		fixture.options.verifier = {
			async verify() {
				return parseAccessClaims(claims)
			},
		}
		const request = sourceRequest()
		request.headers.delete('origin')
		expect((await createTrustedFrontdoor(fixture.options).fetch(request)).status).toBe(200)
		expect(fixture.proofs).toEqual(['source-jwt-secret'])
		expect(fixture.coordinates).toEqual([{ sourceApp: 'builder', sourceAudience: 'https://builder.example/mcp', targetApp: 'equipment' }])
	})

	for (const kind of ['oauth', 'delegation', 'credential'] satisfies ('oauth' | 'delegation' | 'credential')[]) {
		test(`verified ${kind} writes without Origin still establish live IAM authority and execute the configured action`, async () => {
			const fixture = await frontdoorFixture()
			const claims = bearerClaims(fixture.claims, kind)
			if (!claims.authentication) throw new Error('Missing bearer provenance')
			fixture.authority.provenance = claims.authentication
			fixture.options.sourceAudience = claims.aud
			fixture.options.allowedOrigins = []
			fixture.options.verifier = {
				async verify(token) {
					return token === 'source-jwt-secret' ? parseAccessClaims(claims) : null
				},
			}
			fixture.options.runtime = {
				async invoke(input) {
					expect(input.action.id).toBe(id(40))
					const command = equipmentCreate()
					if (command.type !== 'mutate') throw new Error('Missing mutation')
					await fixture.client(input).mutate(command)
					expect((await fixture.client(input).query(query())).page.rows).toHaveLength(1)
					return new Response('committed')
				},
			}
			const request = sourceRequest()
			request.headers.delete('origin')
			request.headers.delete('authorization')
			request.headers.delete('cookie')
			expect((await createTrustedFrontdoor(fixture.options).fetch(request)).status).toBe(200)
			expect(fixture.proofs).toEqual(['source-jwt-secret'])
			expect(fixture.coordinates).toEqual([{ sourceApp: 'equipment', sourceAudience: claims.aud, targetApp: 'equipment' }])
			expect((await fixture.database.prepare('SELECT state, actor_id, action_id FROM data_invocations').all()).results)
				.toEqual([{ state: 'completed', actor_id: 'alice', action_id: id(40) }])
		})

		test(`verified ${kind} without Origin cannot bypass live IAM denial or the configured action permission`, async () => {
			const fixture = await frontdoorFixture()
			const claims = bearerClaims(fixture.claims, kind)
			fixture.options.sourceAudience = claims.aud
			fixture.options.verifier = {
				async verify() {
					return parseAccessClaims(claims)
				},
			}
			const frontdoor = createTrustedFrontdoor(fixture.options)
			const denied = sourceRequest()
			denied.headers.delete('origin')
			fixture.deny()
			expect((await frontdoor.fetch(denied)).status).toBe(403)
			expect(fixture.proofs).toEqual(['source-jwt-secret'])
			expect(fixture.captured()).toBeUndefined()
			const insufficient = await frontdoorFixture()
			insufficient.options.sourceAudience = claims.aud
			insufficient.options.verifier = fixture.options.verifier
			insufficient.authority.permissions = [{ action: 'other.action' }]
			const request = sourceRequest()
			request.headers.delete('origin')
			expect((await createTrustedFrontdoor(insufficient.options).fetch(request)).status).toBe(403)
			expect(insufficient.proofs).toEqual(['source-jwt-secret'])
			expect(insufficient.captured()).toBeUndefined()
			expect((await insufficient.database.prepare('SELECT state FROM data_invocations').all()).results).toEqual([])
		})
	}

	test('every session write action requires an exact configured Origin despite forged bearer and authentication markers', async () => {
		const fixture = await frontdoorFixture()
		const frontdoor = createTrustedFrontdoor(fixture.options)
		for (const [path, body] of [['/write', '{}'], ['/input', '{"quantity":2}']]) {
			if (!path || !body) throw new Error('Missing fixture route')
			for (const origin of [undefined, 'https://evil.example', 'https://app.example.evil', 'null']) {
				const request = sourceRequest(path, body)
				if (origin === undefined) request.headers.delete('origin')
				else request.headers.set('origin', origin)
				request.headers.set('authorization', 'Bearer verified-oauth-looking-token')
				request.headers.set('X-Fabrika-Authentication', 'oauth')
				request.headers.set('X-Fabrika-Principal-Type', 'user')
				request.headers.set('X-OAuth-Token', 'forged-delegation-token')
				request.headers.set('sec-fetch-site', 'same-origin')
				expect((await frontdoor.fetch(request)).status).toBe(403)
			}
			const crossSite = sourceRequest(path, body)
			crossSite.headers.set('sec-fetch-site', 'cross-site')
			expect((await frontdoor.fetch(crossSite)).status).toBe(403)
		}
		expect(fixture.proofs).toEqual([])
		expect(fixture.captured()).toBeUndefined()
		expect((await frontdoor.fetch(sourceRequest())).status).toBe(200)
		expect(fixture.proofs).toEqual(['source-jwt-secret'])
	})

	test('credential provenance cannot exempt anonymous, unsupported or wrongly bound source identities', async () => {
		const fixture = await frontdoorFixture()
		const credential = bearerClaims(fixture.claims, 'credential')
		for (
			const value of [
				{ ...credential, ptype: undefined },
				{ ...credential, app: 'other', aud: 'other' },
				{ ...credential, authentication: undefined },
				{ ...credential, authentication: { kind: 'legacy' } },
				{ ...credential, authentication: { kind: 'capability', tokenId: 'anonymous-capability' } },
				{ ...credential, authentication: { kind: 'unknown', credentialId: 'user-credential' } },
			]
		) {
			fixture.options.verifier = {
				async verify() {
					return parseAccessClaims(value)
				},
			}
			const request = sourceRequest()
			request.headers.delete('origin')
			expect((await createTrustedFrontdoor(fixture.options).fetch(request)).status).toBe(403)
		}
		expect(fixture.proofs).toEqual([])
		expect(fixture.captured()).toBeUndefined()
	})

	test('GET/HEAD are read-only in the kernel; write actions cannot be mapped to GET', async () => {
		const fixture = await frontdoorFixture()
		fixture.options.routes = [...fixture.options.routes, { path: '/write', method: 'GET', actionId: id(40) }]
		fixture.options.runtime = {
			async invoke(input) {
				const command = equipmentCreate()
				if (command.type !== 'mutate') throw new Error('Missing mutation')
				await expect(fixture.client(input).mutate(command)).rejects.toEqual(new DataKernelError('forbidden'))
				expect((await fixture.client(input).query(query())).page.rows).toEqual([])
				return new Response('read response')
			},
		}
		const frontdoor = createTrustedFrontdoor(fixture.options)
		expect((await frontdoor.fetch(sourceRequest('/write', '{}', 'GET'))).status).toBe(403)
		expect((await frontdoor.fetch(sourceRequest('/read?access_token=secret', '{}', 'GET'))).status).toBe(200)
		expect(await (await frontdoor.fetch(sourceRequest('/read', '{}', 'HEAD'))).text()).toBe('')
	})

	test('normal completion preserves committed outbox authority and strips reserved response headers/cookies', async () => {
		const fixture = await frontdoorFixture()
		fixture.options.runtime = {
			async invoke(input) {
				const command = fixture.withEffect()
				if (command.type !== 'mutate') throw new Error('Missing mutation')
				await fixture.client(input).mutate(command)
				return new Response('<p>business HTML</p>', {
					headers: {
						'set-cookie': '__Host-px_session=forged',
						'X-Fabrika-Invocation': input.invocation.capability,
						authorization: 'secret',
						connection: 'x-private',
						'x-private': 'secret',
						'content-type': 'text/html',
					},
				})
			},
		}
		const response = await createTrustedFrontdoor(fixture.options).fetch(sourceRequest())
		expect(response.status).toBe(200)
		expect(Array.from(response.headers.keys())).toEqual(['content-type'])
		expect(await response.text()).toBe('<p>business HTML</p>')
		const rows = await fixture.database.prepare('SELECT status, cancel_requested FROM data_outbox_events').all()
		expect(rows.results).toEqual([{ status: 'pending', cancel_requested: 0 }])
	})

	test('deadline during streaming cancels the invocation and committed pending outbox, fencing late data calls', async () => {
		const fixture = await frontdoorFixture()
		let invocation: GeneratedRuntimeInput | undefined
		fixture.options.timeoutMs = 80
		fixture.options.runtime = {
			async invoke(input) {
				invocation = input
				const command = fixture.withEffect()
				if (command.type !== 'mutate') throw new Error('Missing mutation')
				await fixture.client(input).mutate(command)
				return new Response(
					new ReadableStream({
						start(controller) {
							controller.enqueue(new TextEncoder().encode('partial'))
						},
					}),
				)
			},
		}
		const response = await createTrustedFrontdoor(fixture.options).fetch(sourceRequest())
		expect(response.status).toBe(503)
		expect(await response.text()).toBe('{"code":"unavailable"}')
		if (!invocation) throw new Error('Missing invocation')
		expect(invocation.signal.aborted).toBe(true)
		await expect(fixture.client(invocation).query(query())).rejects.toEqual(new DataKernelError('forbidden'))
		const rows = await fixture.database.prepare('SELECT status, cancel_requested FROM data_outbox_events').all()
		expect(rows.results).toEqual([{ status: 'cancelled', cancel_requested: 1 }])
	})

	test('client disconnect during response consumption cancels before returning', async () => {
		const fixture = await frontdoorFixture()
		const controller = new AbortController()
		fixture.options.runtime = {
			async invoke() {
				return new Response(
					new ReadableStream({
						start(stream) {
							stream.enqueue(new Uint8Array([1]))
							setTimeout(() => controller.abort(), 10)
						},
					}),
				)
			},
		}
		expect((await createTrustedFrontdoor(fixture.options).fetch(sourceRequest('/write', '{}', 'POST', controller.signal))).status).toBe(503)
		expect((await fixture.database.prepare('SELECT state FROM data_invocations').all()).results).toEqual([{ state: 'cancelled' }])
	})

	test('the deadline also bounds a stalled inbound JSON body before any invocation opens', async () => {
		const fixture = await frontdoorFixture()
		fixture.options.timeoutMs = 10
		const original = sourceRequest()
		const request = new Request(original.url, {
			method: original.method,
			headers: original.headers,
			body: new ReadableStream({
				start(controller) {
					controller.enqueue(new TextEncoder().encode('{'))
				},
			}),
		})
		expect((await createTrustedFrontdoor(fixture.options).fetch(request)).status).toBe(503)
		expect(fixture.proofs).toEqual([])
		expect((await fixture.database.prepare('SELECT state FROM data_invocations').all()).results).toEqual([])
	})

	test('bounds actual request/response bytes and hides raw runtime errors', async () => {
		const fixture = await frontdoorFixture()
		const frontdoor = createTrustedFrontdoor(fixture.options)
		expect((await frontdoor.fetch(sourceRequest('/write', ' '.repeat(65537)))).status).toBe(413)
		expect((await frontdoor.fetch(sourceRequest('/write', '{bad'))).status).toBe(400)
		fixture.options.runtime = {
			async invoke() {
				return new Response('é'.repeat(131073))
			},
		}
		expect((await createTrustedFrontdoor(fixture.options).fetch(sourceRequest())).status).toBe(413)
		fixture.options.runtime = {
			async invoke() {
				throw new Error('source-jwt-secret DB=password stack')
			},
		}
		const response = await createTrustedFrontdoor(fixture.options).fetch(sourceRequest())
		expect(response.status).toBe(503)
		expect(await response.text()).toBe('{"code":"unavailable"}')
	})

	test('closes an invocation that finishes opening after the request deadline', async () => {
		const fixture = await frontdoorFixture()
		fixture.options.timeoutMs = 10
		let resolveOpen = () => {}
		const release = new Promise<void>(resolve => {
			resolveOpen = resolve
		})
		let resolveClosed = () => {}
		const closed = new Promise<void>(resolve => {
			resolveClosed = resolve
		})
		fixture.options.dataService = {
			async open(source, actionId, input) {
				await release
				return fixture.service.open(source, actionId, input)
			},
			async close(invocationId, reason) {
				await fixture.service.close(invocationId, reason)
				resolveClosed()
			},
		}
		expect((await createTrustedFrontdoor(fixture.options).fetch(sourceRequest())).status).toBe(503)
		resolveOpen()
		await closed
		expect(fixture.captured()).toBeUndefined()
		expect((await fixture.database.prepare('SELECT state FROM data_invocations').all()).results).toEqual([{ state: 'cancelled' }])
	})

	test('rejects WebSocket upgrades and cancels generated error responses', async () => {
		const fixture = await frontdoorFixture()
		const request = sourceRequest()
		request.headers.set('upgrade', 'websocket')
		expect((await createTrustedFrontdoor(fixture.options).fetch(request)).status).toBe(503)
		expect(fixture.proofs).toEqual([])
		fixture.options.runtime = {
			async invoke() {
				return new Response('failed business action', { status: 500 })
			},
		}
		expect((await createTrustedFrontdoor(fixture.options).fetch(sourceRequest())).status).toBe(500)
		expect((await fixture.database.prepare('SELECT state FROM data_invocations').all()).results).toEqual([{ state: 'cancelled' }])
		fixture.options.runtime = {
			async invoke() {
				return new Response('unsupported', { headers: { upgrade: 'websocket' } })
			},
		}
		expect((await createTrustedFrontdoor(fixture.options).fetch(sourceRequest())).status).toBe(503)
	})
})
