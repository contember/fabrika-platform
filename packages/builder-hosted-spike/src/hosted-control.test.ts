import { TokenVerifier } from '@fabrika/auth'
import { type DownstreamDelegationGrant, PROXY_TOKEN_HEADER, uuidv7 } from '@fabrika/auth-core'
import { expect, setSystemTime, test } from 'bun:test'
import { z } from 'zod'
import { createIamDelegationRpc } from '../../iam/src/delegation'
import { Authorizer, compileGates, type ResolvedApp } from '../../proxy-core/src/index'
import { tokenSchema } from '../e2e/connected-auth'
import { connectedBuilder } from '../e2e/connected-builder'
import { HostedControlConnector } from './hosted-control'
import { SqlBuilderStore } from './persistence/repository'
import { BUILDER_APP_ID } from './schema'

test('hosted Control uses exact real IAM reauthorization and the public proxy, retaining no credential or refresh authority', async () => {
	const resource = 'https://control.example.test/api/automation/rpc'
	const h = await connectedBuilder(binding => {
		const actions = ['delivery.decide', 'source.pull-request.create']
		const grant: DownstreamDelegationGrant = {
			app: 'vozka',
			resource,
			permissions: actions.map(action => ({ action, scope: { type: 'app', value: binding.application.appId } })),
			targets: actions.map(action => ({ action, target: { appId: binding.application.appId, env: binding.application.environment } })),
		}
		return { issuer: 'https://iam.example.test', downstream: [grant] }
	})
	const proxy = new Authorizer({ iam: h.auth.rpc, issuer: h.auth.fixture.env.ISSUER, cache: null })
	const gates = { rules: [{ kind: 'oauth', path: '/api/automation/rpc', resource, scopes: ['builder'] }] } satisfies ResolvedApp['app']['gates']
	const control: ResolvedApp = {
		app: {
			id: 'vozka',
			hosts: ['control.example.test'],
			upstream: 'control',
			scheme: 'http',
			gates,
			oauthResources: [{
				resource,
				resourceMetadata: 'https://control.example.test/.well-known/oauth-protected-resource/api/automation/rpc',
				authorizationServers: [h.auth.fixture.env.ISSUER],
				scopesSupported: ['builder'],
			}],
		},
		gates: compileGates(gates),
	}
	let upstream = 0
	const server = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch: async request => {
			const decision = await proxy.authorize(control, { url: new URL(resource), method: request.method, headers: request.headers, requestId: uuidv7() })
			if (decision.outcome !== 'allow') return new Response(null, { status: 401 })
			upstream++
			return Response.json({ error: { type: 'test', message: 'Reached authenticated Control' } }, { status: 409 })
		},
	})
	try {
		const authentication = await h.auth.mcpIam.authenticate(
			new Request(`${h.server.url.origin}/mcp`, { headers: { [PROXY_TOKEN_HEADER]: h.issued.access_token } }),
		)
		if (!authentication.ok) throw new Error('Verified source fixture unavailable')
		const rpc = createIamDelegationRpc(h.auth.fixture.env)
		const requests: { requestId: string; permissions: string[] }[] = []
		let lose = true
		const options = {
			store: h.store,
			bindings: [h.binding],
			sourceApp: BUILDER_APP_ID,
			controlApp: 'vozka',
			controlResource: resource,
			verifier: new TokenVerifier(h.auth.rpc, h.auth.fixture.env.ISSUER, { kind: 'resource', app: 'vozka', resource }),
			delegation: {
				delegateAccess: async (input: Parameters<typeof rpc.delegateAccess>[0]) => {
					requests.push({ requestId: input.requestId, permissions: input.permissions.map(permission => permission.action) })
					const result = await rpc.delegateAccess(input)
					if (lose) {
						lose = false
						throw new Error('Lost IAM response')
					}
					return result
				},
			},
			fetch: async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
				const request = new Request(input, init)
				expect(request.url).toBe(resource)
				expect(request.headers.has(PROXY_TOKEN_HEADER)).toBe(false)
				expect(request.headers.get('authorization')).toMatch(/^Bearer /)
				return fetch(new Request(`${server.url.origin}/api/automation/rpc`, request))
			},
		}
		const connector = new HostedControlConnector(options)
		const flow = { publicationOperationId: uuidv7() }
		await expect(connector.connect(authentication.context, h.binding, 'publication', flow, h.issued.access_token)).rejects.toThrow('outcome unknown')
		const resumed = await new HostedControlConnector(options).connect(authentication.context, h.binding, 'publication', flow, h.issued.access_token)
		const again = await connector.connect(authentication.context, h.binding, 'pull-request', flow, h.issued.access_token)
		expect(resumed.actor).toEqual(again.actor)
		expect(new Set(requests.map(request => request.requestId)).size).toBe(1)
		for (const request of requests) expect(request.permissions).toEqual(['delivery.decide', 'source.pull-request.create'])
		await expect(again.status({ operationId: uuidv7() })).rejects.toThrow('Reached authenticated Control')
		expect(upstream).toBe(1)
		expect(
			(await fetch(`${server.url.origin}/api/automation/rpc`, { method: 'POST', headers: { [PROXY_TOKEN_HEADER]: h.issued.access_token } })).status,
		).toBe(401)
		expect(upstream).toBe(1)
		await expect(connector.connect(authentication.context, h.binding, 'merge', flow, h.issued.access_token)).rejects.toThrow('not consented')
		await expect(connector.connect(authentication.context, h.binding, 'deploy', flow, h.issued.access_token)).rejects.toThrow('not consented')
		await expect(connector.connect(authentication.context, h.binding, 'publication', flow)).rejects.toThrow('request source credential')
		expect(requests).toHaveLength(3)
		const journal = JSON.stringify(h.sqlite.query('SELECT * FROM builder_hosted_delegations').all())
		expect(journal).not.toContain(h.issued.access_token)
		expect(journal).not.toContain('refresh')
		expect(journal).toContain(resumed.actor.delegationId)
		const mutationRows = h.sqlite.query("SELECT * FROM builder_hosted_delegations WHERE purpose = 'mutation'").all()
		const observerFlow = { ...flow, observer: true }
		const observer = await connector.connect(authentication.context, h.binding, 'status', observerFlow, h.issued.access_token)
		const observedAgain = await new HostedControlConnector(options).connect(
			authentication.context,
			h.binding,
			'status',
			observerFlow,
			h.issued.access_token,
		)
		expect(observedAgain.actor).toEqual(observer.actor)
		expect(observer.actor.principalId).toBe(resumed.actor.principalId)
		expect(observer.actor.actorId).toBe(resumed.actor.actorId)
		expect(observer.actor.delegationId).not.toBe(resumed.actor.delegationId)
		expect(requests.slice(3).map(request => request.permissions)).toEqual([
			['delivery.decide', 'source.pull-request.create'],
			['delivery.decide', 'source.pull-request.create'],
		])
		expect(new Set(requests.slice(3).map(request => request.requestId)).size).toBe(1)
		await expect(observer.status({ operationId: uuidv7() })).rejects.toThrow('Reached authenticated Control')
		expect(upstream).toBe(2)
		await expect(observer.deploy({ appId: h.binding.application.appId, env: h.binding.application.environment })).rejects.toThrow(
			'An observation grant cannot admit delivery effects',
		)
		for (
			const capability of ['publication', 'decision', 'publish', 'pull-request', 'merge', 'deploy'] satisfies Parameters<typeof connector.connect>[2][]
		) {
			await expect(connector.connect(authentication.context, h.binding, capability, observerFlow, h.issued.access_token)).rejects.toThrow(
				'An observation grant cannot admit delivery effects',
			)
		}
		expect(upstream).toBe(2)
		expect(h.sqlite.query("SELECT * FROM builder_hosted_delegations WHERE purpose = 'mutation'").all()).toEqual(mutationRows)
		const observedJournal = JSON.stringify(h.sqlite.query('SELECT * FROM builder_hosted_delegations').all())
		expect(observedJournal).not.toContain(h.issued.access_token)
		expect(observedJournal).not.toContain('refresh_token')
		await h.auth.revoke()
		await expect(connector.connect(authentication.context, h.binding, 'publication', flow, h.issued.access_token)).rejects.toThrow(
			'Live IAM delegation refused',
		)
		expect(requests).toHaveLength(6)
		expect(new Set([...requests.slice(0, 3), ...requests.slice(5)].map(request => request.requestId)).size).toBe(1)
	} finally {
		await server.stop(true)
		await h.close()
	}
}, 60_000)

test('a refreshed OAuth credential cannot extend an expired publication flow but can start a new bounded flow', async () => {
	const resource = 'https://control.example.test/api/automation/rpc'
	const h = await connectedBuilder(binding => ({
		issuer: 'https://iam.example.test',
		downstream: [{
			app: 'vozka',
			resource,
			permissions: ['delivery.decide', 'source.pull-request.create'].map(action => ({
				action,
				scope: { type: 'app', value: binding.application.appId },
			})),
			targets: ['delivery.decide', 'source.pull-request.create'].map(action => ({
				action,
				target: { appId: binding.application.appId, env: binding.application.environment },
			})),
		}],
	}))
	try {
		const authenticate = async (token: string) => {
			const result = await h.auth.mcpIam.authenticate(new Request(`${h.server.url.origin}/mcp`, { headers: { [PROXY_TOKEN_HEADER]: token } }))
			if (!result.ok) throw new Error('Source authentication failed')
			return result.context
		}
		const rpc = createIamDelegationRpc(h.auth.fixture.env)
		let mints = 0
		const connector = new HostedControlConnector({
			store: new SqlBuilderStore(h.store.db, h.store.limits, () => Date.now()),
			bindings: [h.binding],
			sourceApp: BUILDER_APP_ID,
			controlApp: 'vozka',
			controlResource: resource,
			verifier: new TokenVerifier(h.auth.rpc, h.auth.fixture.env.ISSUER, { kind: 'resource', app: 'vozka', resource }),
			delegation: {
				async delegateAccess(input) {
					mints++
					return rpc.delegateAccess(input)
				},
			},
		})
		const flow = { publicationOperationId: uuidv7() }
		const original = await connector.connect(await authenticate(h.issued.access_token), h.binding, 'publication', flow, h.issued.access_token)
		const saved = z.object({ expires_at: z.number(), request: z.string() }).parse(
			h.sqlite.query('SELECT expires_at, request FROM builder_hosted_delegations').get(),
		)
		setSystemTime(new Date((saved.expires_at + 1) * 1000))
		const response = await h.auth.token({
			grant_type: 'refresh_token',
			client_id: h.auth.fixture.clientId,
			resource: `${h.server.url.origin}/mcp`,
			refresh_token: h.issued.refresh_token,
		})
		expect(response.status).toBe(200)
		const refreshed = tokenSchema.parse(await response.json())
		const auth = await authenticate(refreshed.access_token)
		await expect(connector.connect(auth, h.binding, 'pull-request', flow, refreshed.access_token)).rejects.toThrow(
			'Original publication delegation expired',
		)
		expect(mints).toBe(1)
		const next = await connector.connect(auth, h.binding, 'publication', { publicationOperationId: uuidv7() }, refreshed.access_token)
		expect(next.actor.principalId).toBe(original.actor.principalId)
		expect(next.actor.delegationId).not.toBe(original.actor.delegationId)
		expect(mints).toBe(2)
		const rows = z.array(z.object({ expires_at: z.number(), request: z.string() })).parse(
			h.sqlite.query('SELECT expires_at, request FROM builder_hosted_delegations ORDER BY rowid').all(),
		)
		expect(rows[0]).toEqual(saved)
		expect(rows[1]?.expires_at).toBeGreaterThan(saved.expires_at)
		expect(JSON.stringify(rows)).not.toContain(refreshed.access_token)
	} finally {
		setSystemTime()
		await h.close()
	}
}, 60_000)

test('native PR-only delegation needs only the exact PR ceiling and independently refuses merge and deploy', async () => {
	const resource = 'https://control.example.test/api/automation/rpc'
	const h = await connectedBuilder(binding => ({
		issuer: 'https://iam.example.test',
		downstream: [{
			app: 'vozka',
			resource,
			permissions: ['delivery.decide', 'source.pull-request.create'].map(action => ({
				action,
				scope: { type: 'app', value: binding.application.appId },
			})),
			targets: ['delivery.decide', 'source.pull-request.create'].map(action => ({
				action,
				target: { appId: binding.application.appId, env: binding.application.environment },
			})),
		}],
	}))
	try {
		const token = await h.auth.humanToken()
		const result = await h.auth.builderIam.authenticate(new Request(`${h.server.url.origin}/api`, { headers: { [PROXY_TOKEN_HEADER]: token } }))
		if (!result.ok || result.context.authentication?.kind !== 'session' || !result.context.principal) throw new Error('Native authentication failed')
		h.auth.fixture.config.nativeCeilings.push({
			sourceApp: BUILDER_APP_ID,
			principalId: result.context.principal.id,
			authentication: result.context.authentication,
			downstream: h.auth.fixture.config.resources[0]?.scopeGrants[0]?.downstream ?? [],
		})
		h.auth.fixture.env.OAUTH_CONFIG = JSON.stringify(h.auth.fixture.config)
		const rpc = createIamDelegationRpc(h.auth.fixture.env)
		const permissions: string[][] = []
		const connector = new HostedControlConnector({
			store: h.store,
			bindings: [h.binding],
			sourceApp: BUILDER_APP_ID,
			controlApp: 'vozka',
			controlResource: resource,
			verifier: new TokenVerifier(h.auth.rpc, h.auth.fixture.env.ISSUER, { kind: 'resource', app: 'vozka', resource }),
			delegation: {
				async delegateAccess(input) {
					permissions.push(input.permissions.map(value => value.action))
					return rpc.delegateAccess(input)
				},
			},
		})
		const flow = { publicationOperationId: uuidv7(), capabilities: ['pull-request'] } satisfies Parameters<typeof connector.connect>[3]
		const publication = await connector.connect(result.context, h.binding, 'publication', flow, token)
		const pr = await connector.connect(result.context, h.binding, 'pull-request', flow, token)
		expect(pr.actor).toEqual(publication.actor)
		await expect(connector.connect(result.context, h.binding, 'merge', flow, token)).rejects.toThrow('not consented')
		await expect(connector.connect(result.context, h.binding, 'deploy', flow, token)).rejects.toThrow('not consented')
		expect(permissions).toEqual([['delivery.decide', 'source.pull-request.create'], ['delivery.decide', 'source.pull-request.create']])
	} finally {
		await h.close()
	}
}, 60_000)

test('a lost original mint response cannot reopen an expired flow with a fresh source JWT', async () => {
	const resource = 'https://control.example.test/api/automation/rpc'
	const h = await connectedBuilder(binding => ({
		issuer: 'https://iam.example.test',
		downstream: [{
			app: 'vozka',
			resource,
			permissions: ['delivery.decide', 'source.pull-request.create'].map(action => ({
				action,
				scope: { type: 'app', value: binding.application.appId },
			})),
			targets: ['delivery.decide', 'source.pull-request.create'].map(action => ({
				action,
				target: { appId: binding.application.appId, env: binding.application.environment },
			})),
		}],
	}))
	try {
		const authenticate = async (token: string) => {
			const result = await h.auth.mcpIam.authenticate(new Request(`${h.server.url.origin}/mcp`, { headers: { [PROXY_TOKEN_HEADER]: token } }))
			if (!result.ok) throw new Error('Source authentication failed')
			return result.context
		}
		const rpc = createIamDelegationRpc(h.auth.fixture.env)
		const requests: string[] = []
		let lose = true
		const connector = new HostedControlConnector({
			store: new SqlBuilderStore(h.store.db, h.store.limits, () => Date.now()),
			bindings: [h.binding],
			sourceApp: BUILDER_APP_ID,
			controlApp: 'vozka',
			controlResource: resource,
			verifier: new TokenVerifier(h.auth.rpc, h.auth.fixture.env.ISSUER, { kind: 'resource', app: 'vozka', resource }),
			delegation: {
				async delegateAccess(input) {
					requests.push(input.requestId)
					const result = await rpc.delegateAccess(input)
					if (lose) {
						lose = false
						throw new Error('Lost original mint response')
					}
					return result
				},
			},
		})
		const flow = { publicationOperationId: uuidv7() }
		await expect(connector.connect(await authenticate(h.issued.access_token), h.binding, 'publication', flow, h.issued.access_token)).rejects.toThrow(
			'outcome unknown',
		)
		const saved = z.object({ id: z.string(), expires_at: z.null() }).parse(
			h.sqlite.query('SELECT id, expires_at FROM builder_hosted_delegations').get(),
		)
		const original = z.object({ expires_at: z.number() }).parse(
			h.auth.harness.sqlite.query('SELECT expires_at FROM iam_delegations WHERE request_id = ?').get(saved.id),
		)
		setSystemTime(new Date((original.expires_at + 1) * 1000))
		const response = await h.auth.token({
			grant_type: 'refresh_token',
			client_id: h.auth.fixture.clientId,
			resource: `${h.server.url.origin}/mcp`,
			refresh_token: h.issued.refresh_token,
		})
		expect(response.status).toBe(200)
		const refreshed = tokenSchema.parse(await response.json())
		await expect(connector.connect(await authenticate(refreshed.access_token), h.binding, 'publication', flow, refreshed.access_token)).rejects.toThrow(
			'Live IAM delegation refused',
		)
		expect(requests).toEqual([saved.id, saved.id])
		expect(
			z.object({ status: z.string(), expires_at: z.null() }).parse(h.sqlite.query('SELECT status, expires_at FROM builder_hosted_delegations').get())
				.status,
		).toBe('unknown')
	} finally {
		setSystemTime()
		await h.close()
	}
}, 60_000)

test('observer grants retain consented merge observation without deploy authority for OAuth and human sessions', async () => {
	const resource = 'https://control.example.test/api/automation/rpc'
	const actions = ['delivery.decide', 'source.pull-request.create', 'source.pull-request.merge', 'deploy.trigger']
	const h = await connectedBuilder(binding => ({
		issuer: 'https://iam.example.test',
		downstream: [{
			app: 'vozka',
			resource,
			permissions: actions.map(action => ({ action, scope: { type: 'app', value: binding.application.appId } })),
			targets: actions.map(action => ({ action, target: { appId: binding.application.appId, env: binding.application.environment } })),
		}],
	}))
	try {
		const humanToken = await h.auth.humanToken()
		const human = await h.auth.builderIam.authenticate(
			new Request(`${h.server.url.origin}/api`, {
				headers: { [PROXY_TOKEN_HEADER]: humanToken },
			}),
		)
		if (!human.ok || !human.context.principal || human.context.authentication?.kind !== 'session') throw new Error('Source authentication failed')
		h.auth.fixture.config.nativeCeilings.push({
			sourceApp: BUILDER_APP_ID,
			principalId: human.context.principal.id,
			authentication: human.context.authentication,
			downstream: h.auth.fixture.config.resources[0]?.scopeGrants[0]?.downstream ?? [],
		})
		h.auth.fixture.env.OAUTH_CONFIG = JSON.stringify(h.auth.fixture.config)
		const rpc = createIamDelegationRpc(h.auth.fixture.env)
		const requests: { permissions: string[]; targets: string[] }[] = []
		const connector = new HostedControlConnector({
			store: h.store,
			bindings: [h.binding],
			sourceApp: BUILDER_APP_ID,
			controlApp: 'vozka',
			controlResource: resource,
			verifier: new TokenVerifier(h.auth.rpc, h.auth.fixture.env.ISSUER, { kind: 'resource', app: 'vozka', resource }),
			delegation: {
				async delegateAccess(input) {
					requests.push({ permissions: input.permissions.map(value => value.action), targets: input.targets.map(value => value.action) })
					return rpc.delegateAccess(input)
				},
			},
		})
		for (const kind of ['oauth', 'session']) {
			const token = kind === 'oauth' ? h.issued.access_token : humanToken
			const iam = kind === 'oauth' ? h.auth.mcpIam : h.auth.builderIam
			const result = await iam.authenticate(
				new Request(`${h.server.url.origin}/${kind === 'oauth' ? 'mcp' : 'api'}`, {
					headers: { [PROXY_TOKEN_HEADER]: token },
				}),
			)
			if (!result.ok || !result.context.principal || result.context.authentication?.kind !== kind) throw new Error('Source authentication failed')
			const flow = {
				publicationOperationId: uuidv7(),
				capabilities: ['merge', 'deploy'],
				observer: true,
			} satisfies Parameters<typeof connector.connect>[3]
			const observer = await connector.connect(result.context, h.binding, 'status', flow, token)
			await expect(observer.deploy({ appId: h.binding.application.appId, env: h.binding.application.environment })).rejects.toThrow(
				'An observation grant cannot admit delivery effects',
			)
		}
		expect(requests).toEqual([{
			permissions: actions.slice(0, 3),
			targets: actions.slice(0, 3),
		}, {
			permissions: actions.slice(0, 3),
			targets: actions.slice(0, 3),
		}])
	} finally {
		await h.close()
	}
}, 60_000)
