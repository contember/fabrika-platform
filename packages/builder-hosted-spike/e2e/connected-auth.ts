import { createIam, HttpIamDelegationRefreshRpc } from '@fabrika/auth'
import { type DelegatedPermission, type DownstreamDelegationGrant, PROXY_TOKEN_HEADER, uuidv7 } from '@fabrika/auth-core'
import { spyOn } from 'bun:test'
import { z } from 'zod'
import { exportJWK, generateKeyPair } from '../../auth/node_modules/jose'
import { createHarness } from '../../iam/src/__tests__/helpers/harness'
import { fetchImplementation, oauthFixture } from '../../iam/src/__tests__/helpers/oauth'
import { handleDataAuthorityHttp } from '../../iam/src/data-authority-http'
import { handleDataAuthorityInspectionHttp } from '../../iam/src/data-authority-inspection-http'
import { handleDataAuthorityProvisioningHttp } from '../../iam/src/data-authority-provisioning-http'
import { createIamDelegationRpc, delegateAccess } from '../../iam/src/delegation'
import { handleDelegationHttp } from '../../iam/src/delegation-http'
import { handleDelegationRefreshHttp } from '../../iam/src/delegation-refresh-http'
import { handleOAuth } from '../../iam/src/oauth-http'
import { createIamRpc } from '../../iam/src/rpc'
import { handleRpcHttp } from '../../iam/src/rpc-http'
import { hashToken } from '../../iam/src/secret'
import { buildServices } from '../../iam/src/services'
import { mintToken } from '../../iam/src/tokens'
import { Authorizer, compileGates, type ResolvedApp } from '../../proxy-core/src/index'
import { BUILDER_APP_ID, createBuilderGates, RUNTIME_APP_ID } from '../src/schema'

export const tokenSchema = z.object({ access_token: z.string(), refresh_token: z.string(), expires_in: z.number() })

export interface ConnectedAuthOptions {
	downstream?: DownstreamDelegationGrant[]
	issuer?: string
}

export async function connectedAuth(resource: string, permissions: DelegatedPermission[], options: ConnectedAuthOptions = {}) {
	const harness = createHarness()
	const fixture = await oauthFixture(harness.repositories)
	fixture.config.resources = [{
		app: BUILDER_APP_ID,
		resource,
		defaultScopes: ['builder'],
		scopeGrants: [{ scope: 'builder', permissions, downstream: options.downstream ?? [] }],
	}]
	fixture.config.delegationRoutes = (options.downstream ?? []).map(grant => ({
		sourceApp: BUILDER_APP_ID,
		sourceResource: resource,
		targetApp: grant.app,
		resource: grant.resource,
	}))
	if (options.issuer) {
		const { privateKey } = await generateKeyPair('ES256', { extractable: true })
		fixture.env.FABRIKA_IAM_SIGNING_KEYS = JSON.stringify([{ ...await exportJWK(privateKey), alg: 'ES256', kid: 'connected-iam' }])
		fixture.env.ISSUER = options.issuer
		fixture.env.ENVIRONMENT = 'stage'
	}
	fixture.env.OAUTH_CONFIG = JSON.stringify(fixture.config)
	const grants: string[] = []
	for (const permission of permissions) {
		const grant = await harness.repositories.grants.createGrant({
			principalId: fixture.principal.id,
			app: BUILDER_APP_ID,
			permissions: [permission.action],
			scopeType: permission.scope?.type,
			scopeValue: permission.scope?.value,
		})
		grants.push(grant.id)
	}
	for (const downstream of options.downstream ?? []) {
		for (const permission of downstream.permissions) {
			await harness.repositories.grants.createGrant({
				principalId: fixture.principal.id,
				app: downstream.app,
				permissions: [permission.action],
				scopeType: permission.scope.type,
				scopeValue: permission.scope.value,
			})
		}
	}
	const refreshCaller = { registrationId: 'connected-control-refresh', secret: 'connected-private-refresh-key-32-bytes' }
	fixture.env.DELEGATION_REFRESH_CONFIG = JSON.stringify(
		(options.downstream ?? []).map(grant => ({
			...refreshCaller,
			sourceApps: [BUILDER_APP_ID],
			targetApp: grant.app,
			resource: grant.resource,
			targets: grant.targets,
			maxTokenSeconds: 300,
		})),
	)
	const nativeFetch = globalThis.fetch
	const metadataTransport = spyOn(globalThis, 'fetch').mockImplementation(fetchImplementation(async (input, init) => {
		if (input === fixture.clientId) return Response.json(fixture.metadata)
		const url = new URL(input instanceof Request ? input.url : input.toString())
		if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') throw new Error('Acceptance tests prohibit external HTTP requests')
		return nativeFetch(input, init)
	}))
	const audits: Promise<unknown>[] = []
	const rpc = createIamRpc(fixture.env, {
		waitUntil: promise => {
			audits.push(promise)
		},
	})
	const rpcKey = 'connected-private-iam-rpc-key'
	const delegationKey = 'connected-private-iam-delegation-key-32-bytes'
	const delegation = createIamDelegationRpc(fixture.env)
	const iamServer = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch: async request => {
			const path = new URL(request.url).pathname
			if (path.startsWith('/rpc/')) return handleRpcHttp(request, rpc, rpcKey)
			if (path.startsWith('/delegation/')) return handleDelegationHttp(request, delegation, delegationKey)
			if (path === '/delegation-refresh') return handleDelegationRefreshHttp(request, fixture.env)
			if (path.startsWith('/data-authority/')) return handleDataAuthorityHttp(request, fixture.env)
			if (path.startsWith('/data-authority-provisioning')) return handleDataAuthorityProvisioningHttp(request, fixture.env)
			if (path.startsWith('/data-authority-inspection/')) return handleDataAuthorityInspectionHttp(request, fixture.env)
			return new Response(null, { status: 404 })
		},
	})
	const refreshRpc = new HttpIamDelegationRefreshRpc({ origin: iamServer.url.origin })
	const env = { IAM: rpc, FABRIKA_IAM_ISSUER: fixture.env.ISSUER }
	const authorizer = new Authorizer({ iam: rpc, issuer: fixture.env.ISSUER, cache: null })
	const origin = new URL(resource).origin
	const app: ResolvedApp = {
		app: {
			id: BUILDER_APP_ID,
			hosts: [new URL(resource).host],
			upstream: 'builder',
			scheme: 'http',
			gates: createBuilderGates(resource),
			oauthResources: [{
				resource,
				resourceMetadata: `${origin}/.well-known/oauth-protected-resource/mcp`,
				authorizationServers: [fixture.env.ISSUER],
				scopesSupported: ['builder'],
			}],
		},
		gates: compileGates(createBuilderGates(resource)),
	}

	async function oauthRequest(path: string, init?: RequestInit) {
		return handleOAuth(new Request(`${fixture.env.ISSUER}${path}`, init), buildServices(fixture.env), fixture.env)
	}
	async function approve(session = fixture.sessionToken) {
		const authorization = { ...fixture.authorization, resource, scope: 'builder' }
		const started = await oauthRequest(`/oauth/authorize?${new URLSearchParams(authorization)}`)
		const location = started.headers.get('location')
		const browser = started.headers.get('set-cookie')?.split(';')[0]
		if (started.status !== 302 || !location || !browser) throw new Error(`OAuth authorize failed (${started.status})`)
		const cookie = `${browser}; __Host-px_session=${session}`
		const page = await handleOAuth(new Request(location, { headers: { cookie } }), buildServices(fixture.env), fixture.env)
		const html = await page.text()
		const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1]
		const request = new URL(location).searchParams.get('request')
		if (page.status !== 200 || !csrf || !request) throw new Error(`OAuth consent page failed (${page.status})`)
		const consent = await oauthRequest('/oauth/consent', {
			method: 'POST',
			headers: { cookie, origin: fixture.env.ISSUER, 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({ request, csrf, decision: 'approve' }),
		})
		const redirect = consent.headers.get('location')
		const code = redirect ? new URL(redirect).searchParams.get('code') : null
		if (consent.status !== 302 || !code) throw new Error(`OAuth consent failed (${consent.status})`)
		const exchange = {
			grant_type: 'authorization_code',
			client_id: fixture.clientId,
			code,
			redirect_uri: fixture.redirectUri,
			code_verifier: fixture.verifier,
			resource,
		}
		const response = await token(exchange)
		if (response.status !== 200) throw new Error(`OAuth token failed (${response.status}): ${await response.text()}`)
		return { ...tokenSchema.parse(await response.json()), exchange, html }
	}
	async function token(input: Record<string, string>) {
		return oauthRequest('/oauth/token', {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams(input),
		})
	}
	async function proxy(request: Request, downstream: (request: Request) => Promise<Response>) {
		const decision = await authorizer.authorize(app, {
			url: new URL(request.url),
			method: request.method,
			headers: request.headers,
			requestId: uuidv7(),
		})
		if (decision.outcome === 'deny' || decision.outcome === 'login') return Response.json({ error: decision.reason }, { status: decision.status })
		if (decision.outcome === 'handoff') return Response.redirect(decision.location, decision.status)
		const headers = new Headers(request.headers)
		headers.delete(PROXY_TOKEN_HEADER)
		if (decision.token) headers.set(PROXY_TOKEN_HEADER, decision.token)
		return downstream(new Request(request, { headers }))
	}
	async function humanToken() {
		return sessionToken(BUILDER_APP_ID)
	}
	async function sessionToken(app: string, session = fixture.sessionToken) {
		const minted = await mintToken(buildServices(fixture.env), fixture.env, { app, session, requestId: uuidv7() })
		if (!minted.result.ok) throw new Error('Human token mint failed')
		return minted.result.token
	}
	return {
		harness,
		fixture,
		grants,
		origin,
		rpc,
		approve,
		token,
		proxy,
		humanToken,
		sessionToken,
		iamServer,
		rpcKey,
		delegationKey,
		refreshCaller,
		refreshRpc,
		async delegate(credential: string, downstream: DownstreamDelegationGrant, requestId = uuidv7()) {
			const result = await delegateAccess(buildServices(fixture.env), fixture.env, {
				sourceApp: BUILDER_APP_ID,
				credential,
				targetApp: downstream.app,
				resource: downstream.resource,
				permissions: downstream.permissions,
				targets: downstream.targets,
				requestId,
			})
			if (!result.ok) throw new Error(`IAM delegation failed: ${result.reason}`)
			return result
		},
		builderIam: createIam(env, { appId: BUILDER_APP_ID }),
		mcpIam: createIam(env, { appId: BUILDER_APP_ID, tokenAudience: { kind: 'resource', app: BUILDER_APP_ID, resource } }),
		runtimeIam: createIam(env, { appId: RUNTIME_APP_ID }),
		async revoke() {
			await harness.repositories.sessions.revokeSessionByHash(await hashToken(fixture.sessionToken))
		},
		async close() {
			await iamServer.stop(true)
			metadataTransport.mockRestore()
			await Promise.all(audits)
			harness.sqlite.close()
		},
	}
}
