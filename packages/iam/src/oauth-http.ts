import { uuidv7 } from '@fabrika/auth-core'
import {
	type OAuthAuthorizationCoordinates,
	parseOAuthAuthorizationAttempt,
	parseOAuthAuthorizationRequest,
	parseOAuthRevocationRequest,
	parseOAuthTokenRequest,
} from '@fabrika/iam-contract'
import { readCookie, serializeCookie } from './auth/cookies'
import { authError, readForm, redirectHeaders, sameOrigin } from './auth/http'
import { currentSession } from './auth/sessions'
import { principalStatus } from './db'
import type { Env } from './env'
import { parseJsonOrNull } from './json'
import { authorizationContext, authorizationDetails, consentGrant, exchangeOAuthToken, oauthGrantDto, revokeOAuthToken } from './oauth'
import { managedClient } from './oauth-client'
import { DEFAULT_OAUTH_ADMISSION } from './oauth-config'
import { serializeConsentSnapshot } from './oauth-consent'
import { escapeHtml, htmlPage } from './password-pages'
import { unixNow } from './repositories/sql'
import { generateToken, hashToken, timingSafeEqualHex } from './secret'
import type { Services } from './services'

const BROWSER_COOKIE = '__Host-px_oauth'

function fields(params: URLSearchParams, maxBytes = 16_384): Record<string, string> | null {
	if (params.toString().length > maxBytes) return null
	const result: Record<string, string> = {}
	for (const [name, value] of params) {
		if (Object.hasOwn(result, name)) return null
		result[name] = value
	}
	return result
}

export async function handleOAuth(request: Request, services: Services, env: Env, clientAddress: string | null = null): Promise<Response> {
	const url = new URL(request.url)
	if (url.pathname === '/.well-known/oauth-authorization-server') {
		if (request.method !== 'GET') return methodNotAllowed('GET')
		const issuer = services.config.issuer
		return Response.json({
			issuer,
			authorization_endpoint: `${issuer}/oauth/authorize`,
			token_endpoint: `${issuer}/oauth/token`,
			revocation_endpoint: `${issuer}/oauth/revoke`,
			jwks_uri: `${issuer}/.well-known/jwks.json`,
			response_types_supported: ['code'],
			grant_types_supported: ['authorization_code', 'refresh_token'],
			code_challenge_methods_supported: ['S256'],
			token_endpoint_auth_methods_supported: ['none'],
			client_id_metadata_document_supported: true,
			authorization_response_iss_parameter_supported: true,
		}, { headers: { 'cache-control': 'no-store' } })
	}
	if (url.pathname === '/oauth/authorize') {
		if (request.method !== 'GET') return methodNotAllowed('GET')
		const attempt = parseOAuthAuthorizationAttempt(fields(url.searchParams))
		if (attempt.kind === 'invalid_request') return protocolError('invalid_request')
		if (attempt.kind === 'invalid_scope') {
			const context = await authorizationContext(services, attempt.coordinates)
			return context.ok ? authorizationRedirect(services, attempt.coordinates, { error: 'invalid_scope' }) : protocolError(context.error)
		}
		const input = attempt.request
		const details = await authorizationDetails(services, input)
		if (!details.ok) {
			return details.error === 'invalid_scope'
				? authorizationRedirect(services, input, { error: details.error })
				: protocolError(details.error)
		}
		const browser = readCookie(request.headers.get('cookie'), BROWSER_COOKIE) ?? generateToken()
		const id = uuidv7()
		const csrf = await hashToken(`${browser}:${id}`)
		const admitted = await services.repositories.oauth.startRequest({
			id,
			browser_hash: await hashToken(browser),
			csrf_hash: await hashToken(csrf),
			request_json: JSON.stringify(input),
			expires_at: unixNow() + 600,
		}, {
			clientHash: clientAddress === null ? null : await hashToken(clientAddress),
			limits: services.config.oauth?.admission ?? DEFAULT_OAUTH_ADMISSION,
		})
		if (!admitted) return Response.json({ error: 'temporarily_unavailable' }, { status: 429, headers: { 'cache-control': 'no-store' } })
		const headers = redirectHeaders(`${services.config.issuer}/oauth/consent?request=${encodeURIComponent(id)}`)
		headers.append('set-cookie', serializeCookie(BROWSER_COOKIE, browser, { path: '/', secure: true, httpOnly: true, sameSite: 'Lax', maxAge: 600 }))
		return new Response(null, { status: 302, headers })
	}
	if (url.pathname === '/oauth/consent') return consent(request, services)
	if (url.pathname === '/oauth/grants') return grants(request, services)
	if (url.pathname !== '/oauth/token' && url.pathname !== '/oauth/revoke') return authError('not found', 404)
	if (request.method !== 'POST') return methodNotAllowed('POST')
	const limit = url.pathname === '/oauth/revoke' ? 65_536 : 16_384
	const form = await readForm(request, limit)
	const input = form === null ? null : fields(form, limit)
	if (input === null) return protocolError('invalid_request')
	if (url.pathname === '/oauth/token') {
		const tokenRequest = parseOAuthTokenRequest(input)
		if (tokenRequest === null) return protocolError('invalid_request')
		const response = await exchangeOAuthToken(services, env, tokenRequest)
		return response === null
			? protocolError('invalid_grant')
			: Response.json(response, { headers: { 'cache-control': 'no-store', pragma: 'no-cache' } })
	}
	const revocation = parseOAuthRevocationRequest(input)
	const config = services.config.oauth
	if (revocation === null || config === undefined || await managedClient(config, revocation.client_id) === null) {
		return protocolError('invalid_request')
	}
	await revokeOAuthToken(services, env, revocation.client_id, revocation.token)
	return new Response(null, { status: 200, headers: { 'cache-control': 'no-store' } })
}

async function consent(request: Request, services: Services): Promise<Response> {
	if (request.method !== 'GET' && request.method !== 'POST') return methodNotAllowed('GET, POST')
	if (request.method === 'POST' && !sameOrigin(request, services.config)) return authError('invalid request origin', 403)
	const url = new URL(request.url)
	const params = request.method === 'GET' ? url.searchParams : await readForm(request)
	const input = params === null ? null : fields(params)
	const id = input?.['request']
	const browser = readCookie(request.headers.get('cookie'), BROWSER_COOKIE)
	if (id === undefined || browser === null) return authError('invalid authorization request', 400)
	const row = await services.repositories.oauth.request(id)
	if (row === null || !timingSafeEqualHex(row.browser_hash, await hashToken(browser))) return authError('invalid authorization request', 400)
	const authorization = parseOAuthAuthorizationRequest(parseJsonOrNull(row.request_json))
	if (authorization === null) return authError('invalid authorization request', 400)
	const details = await authorizationDetails(services, authorization)
	if (!details.ok) return authError('authorization no longer available', 400)
	const session = await currentSession(request, services)
	if (session === null) {
		if (request.method !== 'GET') return authError('sign in required', 401)
		const continuation = `${services.config.issuer}/oauth/consent?request=${encodeURIComponent(id)}`
		return new Response(null, {
			status: 302,
			headers: redirectHeaders(`${services.config.issuer}/auth/login?redirect=${encodeURIComponent(continuation)}`),
		})
	}
	const grant = await consentGrant(services, authorization, session)
	if (grant === null) return authError('requested authority is not available', 403)
	if (row.consent_json !== null && row.consent_json !== serializeConsentSnapshot(grant)) {
		return authError('consent authority changed; restart authorization', 403)
	}
	const csrf = await hashToken(`${browser}:${id}`)
	if (request.method === 'GET') {
		if (!await services.repositories.oauth.bindConsent(id, row.browser_hash, session.id, grant)) return authError('consent session changed', 403)
		return htmlPage(
			'Authorize application',
			`<h1>Authorize application</h1>
			<p>Client: ${escapeHtml(details.metadata.client_name ?? authorization.client_id)}</p>
			<p>Client ID: ${escapeHtml(authorization.client_id)}</p><p>Redirect: ${escapeHtml(authorization.redirect_uri)}</p>
			<p>Resource: ${escapeHtml(authorization.resource)}</p><p>Scopes: ${escapeHtml(details.scopes.join(' '))}</p>
			<ul>${
				details.permissions.map((entry) => `<li>${escapeHtml(entry.action)} — ${escapeHtml(entry.scope.type)}: ${escapeHtml(entry.scope.value)}</li>`)
					.join('')
			}</ul>
			${
				details.downstream.map((entry) =>
					`<h2>Delegation to ${escapeHtml(entry.app)}</h2><p>${escapeHtml(entry.resource)}</p><ul>${
						entry.permissions.map((permission) =>
							`<li>${escapeHtml(permission.action)} — ${escapeHtml(permission.scope.type)}: ${escapeHtml(permission.scope.value)}</li>`
						).join('')
					}${
						entry.targets.map((target) =>
							`<li>${escapeHtml(target.action)} — app ${escapeHtml(target.target.appId)}, environment ${escapeHtml(target.target.env)}</li>`
						).join('')
					}</ul>`
				).join('')
			}
			<p>Access ends with this IAM session. No offline access.</p>
			<form method="post" action="/oauth/consent"><input type="hidden" name="request" value="${escapeHtml(id)}">
			<input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><button name="decision" value="approve">Allow access</button>
			<button name="decision" value="deny">Deny</button></form>`,
			200,
			new URL(authorization.redirect_uri).origin,
		)
	}
	if (row.session_id !== session.id) return authError('consent session changed', 403)
	if (input?.['csrf'] !== csrf || !timingSafeEqualHex(row.csrf_hash, await hashToken(input['csrf']))) return authError('invalid CSRF proof', 403)
	if (Object.keys(input).some((name) => !['request', 'csrf', 'decision'].includes(name))) return authError('invalid consent fields', 400)
	if (input['decision'] === 'deny') {
		if (!await services.repositories.oauth.denyRequest(id, row.browser_hash, row.csrf_hash)) return authError('request already used', 400)
		return authorizationRedirect(services, authorization, { error: 'access_denied' })
	}
	if (input['decision'] !== 'approve') return authError('invalid consent decision', 400)
	const code = generateToken()
	const approved = await services.repositories.oauth.consent({
		requestId: id,
		browserHash: row.browser_hash,
		csrfHash: row.csrf_hash,
		grant,
		codeHash: await hashToken(code),
		redirectUri: authorization.redirect_uri,
		challenge: authorization.code_challenge,
	})
	if (!approved) return authError('request already used', 400)
	return authorizationRedirect(services, authorization, { code })
}

function authorizationRedirect(
	services: Services,
	input: Pick<OAuthAuthorizationCoordinates, 'redirect_uri' | 'state'>,
	parameters: Record<string, string>,
): Response {
	const url = new URL(input.redirect_uri)
	for (const [key, value] of Object.entries(parameters)) url.searchParams.set(key, value)
	if (input.state !== undefined) url.searchParams.set('state', input.state)
	url.searchParams.set('iss', services.config.issuer)
	return new Response(null, { status: 302, headers: redirectHeaders(url.href) })
}

async function grants(request: Request, services: Services): Promise<Response> {
	if (request.method !== 'GET' && request.method !== 'POST') return methodNotAllowed('GET, POST')
	const session = await currentSession(request, services)
	if (session === null) return authError('sign in required', 401)
	const principal = await services.repositories.principals.getPrincipalById(session.principal_id)
	if (principal === null || principal.type !== 'user' || principalStatus(principal) !== 'active') return authError('sign in required', 401)
	const browser = readCookie(request.headers.get('cookie'), BROWSER_COOKIE) ?? generateToken()
	const csrf = await hashToken(`${browser}:${session.id}:grants`)
	if (request.method === 'POST') {
		if (!sameOrigin(request, services.config)) return authError('invalid request origin', 403)
		const form = await readForm(request)
		const input = form === null ? null : fields(form)
		if (input?.['csrf'] !== csrf || input['grant'] === undefined || Object.keys(input).some((name) => !['csrf', 'grant'].includes(name))) {
			return authError('invalid revoke request', 403)
		}
		await services.repositories.oauth.revokeGrant(input['grant'], session.principal_id)
		return new Response(null, { status: 302, headers: redirectHeaders(`${services.config.issuer}/oauth/grants`) })
	}
	const before = new URL(request.url).searchParams.get('before')
	const rows = await services.repositories.oauth.list(session.principal_id, before, 51)
	const items = rows.slice(0, 50).map(oauthGrantDto).filter((entry) => entry !== null)
	if (request.headers.get('accept')?.includes('application/json')) {
		const response = Response.json({ grants: items, nextCursor: rows.length > 50 ? rows[49]?.id ?? null : null, csrf }, {
			headers: { 'cache-control': 'no-store' },
		})
		response.headers.append(
			'set-cookie',
			serializeCookie(BROWSER_COOKIE, browser, { path: '/', secure: true, httpOnly: true, sameSite: 'Lax', maxAge: 600 }),
		)
		return response
	}
	const response = htmlPage(
		'Connected applications',
		`<h1>Connected applications</h1>${
			items.map((grant) =>
				`<section><h2>${escapeHtml(grant.clientId)}</h2>
		<p>${escapeHtml(grant.resource)}</p><p>${escapeHtml(grant.scopes.join(' '))}</p><p>${grant.revokedAt === null ? 'Authorized' : 'Revoked'}</p>
		<form method="post" action="/oauth/grants"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
		<input type="hidden" name="grant" value="${escapeHtml(grant.id)}"><button>Revoke access</button></form></section>`
			).join('')
		}
		${rows.length > 50 ? `<a href="/oauth/grants?before=${encodeURIComponent(items.at(-1)?.id ?? '')}">Next page</a>` : ''}`,
	)
	response.headers.append(
		'set-cookie',
		serializeCookie(BROWSER_COOKIE, browser, { path: '/', secure: true, httpOnly: true, sameSite: 'Lax', maxAge: 600 }),
	)
	return response
}

function methodNotAllowed(allow: string): Response {
	return new Response(null, { status: 405, headers: { allow, 'cache-control': 'no-store' } })
}

function protocolError(error: string): Response {
	return Response.json({ error }, { status: 400, headers: { 'cache-control': 'no-store', pragma: 'no-cache' } })
}
