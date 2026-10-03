import { type DownstreamDelegationGrant, uuidv7 } from '@fabrika/auth-core'
import type { IamRepositories } from '../../db'
import type { Env } from '../../env'
import type { OAuthConfig } from '../../oauth-config'
import { handleOAuth } from '../../oauth-http'
import { pkceChallenge, randomToken } from '../../oidc'
import { generateToken, hashToken } from '../../secret'
import { makeServicesFor } from './harness'

const nativeFetch = globalThis.fetch

export function fetchImplementation(
	handler: (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => Promise<Response>,
): typeof fetch {
	return Object.assign(handler, { preconnect: nativeFetch.preconnect })
}

export async function oauthFixture(repositories: IamRepositories) {
	const principal = await repositories.principals.createUser(uuidv7(), `${uuidv7()}@example.test`)
	const sourceGrant = await repositories.grants.createGrant({
		principalId: principal.id,
		app: 'builder',
		permissions: ['project.write'],
		scopeType: 'project',
		scopeValue: 'alpha',
		expiresAt: Math.floor(Date.now() / 1000) + 1800,
	})
	const targetGrant = await repositories.grants.createGrant({
		principalId: principal.id,
		app: 'control',
		permissions: ['deploy.trigger'],
		scopeType: 'app',
		scopeValue: 'alpha',
		expiresAt: Math.floor(Date.now() / 1000) + 900,
	})
	await repositories.grants.createGrant({
		principalId: principal.id,
		app: 'control',
		permissions: ['deploy.trigger'],
		scopeType: 'app',
		scopeValue: 'beta',
		expiresAt: Math.floor(Date.now() / 1000) + 900,
	})
	const sessionToken = generateToken()
	const sessionId = await repositories.sessions.createSession({
		principalId: principal.id,
		tokenHash: await hashToken(sessionToken),
		authenticationMethod: 'password',
		expiresAt: Math.floor(Date.now() / 1000) + 1200,
	})
	const clientId = `https://managed.example.test/cimd/${uuidv7()}`
	const redirectUri = 'https://managed.example.test/callback'
	const downstream: DownstreamDelegationGrant = {
		app: 'control',
		resource: 'https://control.example.test/api',
		permissions: [{ action: 'deploy.trigger', scope: { type: 'app', value: 'alpha' } }, {
			action: 'deploy.trigger',
			scope: { type: 'app', value: 'beta' },
		}],
		targets: [{ action: 'deploy.trigger', target: { appId: 'alpha', env: 'stage' } }, {
			action: 'deploy.trigger',
			target: { appId: 'beta', env: 'prod' },
		}],
	}
	const config: OAuthConfig = {
		clients: [{ provider: 'claude', clientId, metadataUrl: clientId, redirectUris: [redirectUri] }],
		resources: [{
			app: 'builder',
			resource: 'https://builder.example.test/mcp',
			defaultScopes: ['project.write'],
			scopeGrants: [{
				scope: 'project.write',
				permissions: [{ action: 'project.write', scope: { type: 'project', value: 'alpha' } }],
				downstream: [downstream],
			}],
		}],
		delegationRoutes: [{
			sourceApp: 'builder',
			sourceResource: 'https://builder.example.test/mcp',
			targetApp: 'control',
			resource: downstream.resource,
		}],
		nativeCeilings: [],
	}
	const base = makeServicesFor(repositories, { issuer: 'http://localhost:18191', authentication: { oidc: false, password: true } })
	const services = { ...base, config: { ...base.config, oauth: config } }
	const env: Env = {
		DB: {
			prepare() {
				throw new Error('unused database port')
			},
			batch() {
				throw new Error('unused database port')
			},
		},
		REPOSITORIES: repositories,
		HUMAN_EMAIL_DOMAINS: '[]',
		HUMAN_EMAILS: '[]',
		IAM_BOOTSTRAP_ADMINS: '[]',
		ADMIN_ORIGINS: '[]',
		ENVIRONMENT: 'local',
		ISSUER: services.config.issuer,
		FABRIKA_IAM_SIGNING_KEYS: '',
		FABRIKA_IAM_PROVISIONING_KEY: '',
		OIDC_ENABLED: 'false',
		PASSWORD_ENABLED: 'true',
		OAUTH_CONFIG: JSON.stringify(config),
	}
	const metadata = {
		client_id: clientId,
		client_name: '<Managed client>',
		redirect_uris: [redirectUri],
		token_endpoint_auth_method: 'none',
		grant_types: ['authorization_code', 'refresh_token'],
		response_types: ['code'],
	}
	const verifier = randomToken(32)
	const authorization = {
		response_type: 'code',
		client_id: clientId,
		redirect_uri: redirectUri,
		resource: config.resources[0]?.resource ?? '',
		scope: 'project.write',
		state: 'opaque-state',
		code_challenge: await pkceChallenge(verifier),
		code_challenge_method: 'S256',
	}
	async function begin(overrides: Record<string, string> = {}) {
		const response = await handleOAuth(
			new Request(`${env.ISSUER}/oauth/authorize?${new URLSearchParams({ ...authorization, ...overrides })}`),
			services,
			env,
		)
		if (response.status !== 302) throw new Error('authorization start failed')
		const location = response.headers.get('location')
		const browserCookie = response.headers.get('set-cookie')?.split(';')[0]
		if (location === null || browserCookie === undefined) throw new Error('missing continuation')
		const cookie = `${browserCookie}; __Host-px_session=${sessionToken}`
		const page = await handleOAuth(new Request(location, { headers: { cookie } }), services, env)
		const html = await page.text()
		const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1]
		if (csrf === undefined) throw new Error('missing consent form')
		const requestId = new URL(location).searchParams.get('request')
		if (requestId === null) throw new Error('missing request id')
		const form = { request: requestId, csrf, decision: 'approve' }
		return { cookie, html, form, location }
	}
	async function approve() {
		const pending = await begin()
		const response = await handleOAuth(
			new Request(`${env.ISSUER}/oauth/consent`, {
				method: 'POST',
				headers: { cookie: pending.cookie, origin: env.ISSUER, 'content-type': 'application/x-www-form-urlencoded' },
				body: new URLSearchParams(pending.form),
			}),
			services,
			env,
		)
		if (response.status !== 302) throw new Error('consent failed')
		const location = response.headers.get('location')
		const code = location === null ? null : new URL(location).searchParams.get('code')
		if (code === null) throw new Error('missing code')
		return {
			...pending,
			code,
			exchange: {
				grant_type: 'authorization_code',
				client_id: clientId,
				code,
				redirect_uri: redirectUri,
				code_verifier: verifier,
				resource: authorization.resource,
			},
			response,
		}
	}
	return {
		repositories,
		services,
		env,
		principal,
		sourceGrant,
		targetGrant,
		sessionId,
		sessionToken,
		metadata,
		config,
		authorization,
		verifier,
		clientId,
		redirectUri,
		downstream,
		begin,
		approve,
	}
}
