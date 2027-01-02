import {
	type AccessTokenClaims,
	accessTokenPayload,
	DEFAULT_TOKEN_TTL_SECONDS,
	isExternalPerson,
	MAX_ACCESS_TOKEN_BYTES,
	MAX_APPLICATION_TOKEN_BYTES,
	parseAccessClaims,
	permits,
	satisfies,
} from '@fabrika/auth-core'
import { describe, expect, spyOn, test } from 'bun:test'
import { createLocalJWKSet, decodeJwt, exportJWK, generateKeyPair, jwtVerify } from 'jose'
import { hashToken } from '../secret'
import { getSigner } from '../signing'
import { boundedToken, mintFromKey, mintToken, signAccessToken } from '../tokens'
import { createHarness, seedGrant, seedInlineGrant, seedService, seedUser } from './helpers/harness'

const ENV = { FABRIKA_IAM_SIGNING_KEYS: '', ENVIRONMENT: 'local' }
const FUTURE = Math.floor(Date.now() / 1000) + 3600

/** Stand up a user + session + grant, returning what mint needs. */
async function setup(action = 'project.read', app = 'example-app') {
	const h = createHarness()
	const principalId = seedUser(h.sqlite, { sub: 'g-1', email: 'a@b.cz' })
	seedInlineGrant(h.sqlite, principalId, [action], null, app)
	const sessionToken = 'sess-cookie-value'
	await h.repositories.sessions.createSession({
		tokenHash: await hashToken(sessionToken),
		principalId,
		idpSub: 'g-1',
		email: 'a@b.cz',
		expiresAt: FUTURE,
	})
	return { h, principalId, sessionToken }
}

describe('mintToken', () => {
	test('mints a per-app token carrying the resolved permissions; the JWKS verifies it', async () => {
		const { h, principalId, sessionToken } = await setup()
		const services = h.makeServices({ issuer: 'https://iam.test' })

		const { result, principalId: loggedId } = await mintToken(services, ENV, { app: 'example-app', session: sessionToken, requestId: 'r1' })
		expect(result.ok).toBe(true)
		expect(loggedId).toBe(principalId)
		if (!result.ok) {
			throw new Error('expected ok')
		}

		// Verify EXACTLY as the SDK will: local JWKS from the issuer's published keys, checking aud.
		const signer = await getSigner(ENV)
		const { payload } = await jwtVerify(result.token, createLocalJWKSet(signer.jwks()), {
			issuer: 'https://iam.test',
			audience: 'example-app',
		})
		const claims = parseAccessClaims(payload)
		expect(claims?.ptype).toBe('user')
		if (!claims) {
			throw new Error('expected access claims')
		}
		expect(claims.sub).toBe(principalId)
		// The granted action is authorized by the same matcher the SDK's can() uses.
		expect(permits(claims.perms, 'project.read')).toBe(true)
		expect(permits(claims.perms, 'project.delete')).toBe(false)
	})

	test('resolves permissions PER APP — a grant on another app does not leak', async () => {
		const { h, sessionToken } = await setup('project.read', 'app-a')
		const services = h.makeServices({ issuer: 'https://iam.test' })
		const { result } = await mintToken(services, ENV, { app: 'app-b', session: sessionToken, requestId: 'r' })
		expect(result.ok).toBe(true)
		if (!result.ok) {
			throw new Error('expected ok')
		}
		const claims = parseAccessClaims(
			(await jwtVerify(result.token, createLocalJWKSet((await getSigner(ENV)).jwks()), { issuer: 'https://iam.test', audience: 'app-b' })).payload,
		)
		expect(claims?.perms).toEqual([])
	})

	test('the token never outlives the SESSION it was minted from', async () => {
		// A session with 90 seconds left must not mint a token that lives the full TTL: logging out or
		// letting a session expire would leave a valid token in the app's hands for the remainder (SEC-27).
		const h = createHarness()
		const principalId = seedUser(h.sqlite, { sub: 'g-clamp', email: 'clamp@b.cz' })
		const sessionToken = 'about-to-expire'
		const expiresAt = Math.floor(Date.now() / 1000) + 90
		await h.repositories.sessions.createSession({
			tokenHash: await hashToken(sessionToken),
			principalId,
			idpSub: 'g-clamp',
			email: 'clamp@b.cz',
			expiresAt,
		})
		const { result } = await mintToken(h.makeServices(), ENV, { app: 'a', session: sessionToken, requestId: 'r' })
		if (!result.ok) throw new Error('expected ok')
		expect(result.expiresAt).toBe(expiresAt)

		// A long-lived session still gets the ordinary TTL, so the clamp is a bound and not a rewrite.
		const longLived = 'plenty-of-time-left'
		await h.repositories.sessions.createSession({
			tokenHash: await hashToken(longLived),
			principalId,
			idpSub: 'g-clamp',
			email: 'clamp@b.cz',
			expiresAt: Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60,
		})
		const long = await mintToken(h.makeServices(), ENV, { app: 'a', session: longLived, requestId: 'r' })
		if (!long.result.ok) throw new Error('expected ok')
		expect(long.result.expiresAt).toBe(Math.floor(Date.now() / 1000) + DEFAULT_TOKEN_TTL_SECONDS)
	})

	test('the token never outlives the grants it carries', async () => {
		const h = createHarness()
		const principalId = seedUser(h.sqlite, { sub: 'g-grant-clamp', email: 'grant-clamp@b.cz' })
		const grantEnds = Math.floor(Date.now() / 1000) + 60
		const grant = seedInlineGrant(h.sqlite, principalId, ['project.read'], null, 'a')
		h.sqlite.run('UPDATE grants SET expires_at = ? WHERE id = ?', [grantEnds, grant])
		const sessionToken = 'grant-bound-session'
		await h.repositories.sessions.createSession({
			tokenHash: await hashToken(sessionToken),
			principalId,
			idpSub: 'g-grant-clamp',
			email: 'grant-clamp@b.cz',
			expiresAt: FUTURE,
		})
		const fromSession = await mintToken(h.makeServices(), ENV, { app: 'a', session: sessionToken, requestId: 'r' })
		if (!fromSession.result.ok) throw new Error('expected ok')
		expect(fromSession.result.expiresAt).toBe(grantEnds)

		const key = 'px_grant-bound-personal-key'
		await h.repositories.credentials.createCredential({ tokenHash: await hashToken(key), principalId, issuedBy: principalId, app: 'a', grants: [] })
		const fromKey = await mintFromKey(h.makeServices(), ENV, { app: 'a', key, requestId: 'r' })
		if (!fromKey.result.ok) throw new Error('expected ok')
		expect(fromKey.result.expiresAt).toBe(grantEnds)

		// A second grant of the same action without expiry keeps the action held: the latest support counts.
		seedInlineGrant(h.sqlite, principalId, ['project.read'], null, 'a')
		const renewed = await mintToken(h.makeServices(), ENV, { app: 'a', session: sessionToken, requestId: 'r' })
		if (!renewed.result.ok) throw new Error('expected ok')
		expect(renewed.result.expiresAt).toBe(Math.floor(Date.now() / 1000) + DEFAULT_TOKEN_TTL_SECONDS)
	})

	test('no session → no_session', async () => {
		const h = createHarness()
		const { result } = await mintToken(h.makeServices(), ENV, { app: 'a', session: null, requestId: 'r' })
		expect(result).toEqual({ ok: false, reason: 'no_session' })
	})

	test('unknown/expired session → invalid_session', async () => {
		const h = createHarness()
		const { result } = await mintToken(h.makeServices(), ENV, { app: 'a', session: 'never-issued', requestId: 'r' })
		expect(result).toEqual({ ok: false, reason: 'invalid_session' })
	})

	test('disabled principal → disabled', async () => {
		const h = createHarness()
		const principalId = seedUser(h.sqlite, { sub: 'g-9', email: 'z@b.cz', disabled: true })
		const sessionToken = 'disabled-sess'
		await h.repositories.sessions.createSession({ tokenHash: await hashToken(sessionToken), principalId, idpSub: 'g-9', expiresAt: FUTURE })
		const { result, principalId: loggedId } = await mintToken(h.makeServices(), ENV, { app: 'a', session: sessionToken, requestId: 'r' })
		expect(result).toEqual({ ok: false, reason: 'disabled' })
		expect(loggedId).toBe(principalId)
	})
})

describe('mintFromKey', () => {
	/**
	 * The per-app isolation assertion `mintToken` has had since day one, for the OTHER mint front. Its
	 * absence is why an anonymous `px_` credential stayed unbound to an app for so long: delegation at
	 * issue time is app-scoped, so authority granted at one app was spendable at every other one behind
	 * the proxy (SEC-2). Mirrors `mintToken`'s "resolves permissions PER APP" test.
	 */
	async function shareLink(app: string | null, action = 'report.read') {
		const h = createHarness()
		const issuer = seedUser(h.sqlite, { sub: 'g-issuer', email: 'issuer@b.cz' })
		seedInlineGrant(h.sqlite, issuer, [action], null, app)
		const key = `px_link-for-${app ?? 'nowhere'}`
		await h.repositories.credentials.createCredential({
			tokenHash: await hashToken(key),
			issuedBy: issuer,
			...(app === null ? {} : { app }),
			grants: [{ action }],
		})
		return { h, key }
	}

	test('an anonymous key mints ONLY for the app it was issued for', async () => {
		const { h, key } = await shareLink('app-a')
		const services = h.makeServices({ issuer: 'https://iam.test' })

		const mine = await mintFromKey(services, ENV, { app: 'app-a', key, requestId: 'r' })
		expect(mine.result.ok).toBe(true)
		if (!mine.result.ok) throw new Error('expected ok')
		const claims = parseAccessClaims(
			(await jwtVerify(mine.result.token, createLocalJWKSet((await getSigner(ENV)).jwks()), {
				issuer: 'https://iam.test',
				audience: 'app-a',
			})).payload,
		)
		expect(permits(claims?.perms ?? [], 'report.read')).toBe(true)

		// Another app: refused outright, and reported as `invalid_key` so the holder learns nothing about
		// whether the credential exists.
		const elsewhere = await mintFromKey(services, ENV, { app: 'app-b', key, requestId: 'r' })
		expect(elsewhere.result).toEqual({ ok: false, reason: 'invalid_key' })
	})

	test('an anonymous key mints only while its issuer is enabled and still holds what it delegated (S8)', async () => {
		const h = createHarness()
		const issuer = seedUser(h.sqlite, { sub: 'g-delegator', email: 'delegator@b.cz' })
		const grant = seedInlineGrant(h.sqlite, issuer, ['report.read'], null, 'app-a')
		const key = 'px_link-of-a-delegator'
		await h.repositories.credentials.createCredential({
			tokenHash: await hashToken(key),
			issuedBy: issuer,
			app: 'app-a',
			grants: [{ action: 'report.read' }],
		})
		const services = h.makeServices({ issuer: 'https://iam.test' })
		const mint = () => mintFromKey(services, ENV, { app: 'app-a', key, requestId: 'r' })

		// The token ends when the issuer's grant does.
		const grantEnds = Math.floor(Date.now() / 1000) + 120
		h.sqlite.run('UPDATE grants SET expires_at = ? WHERE id = ?', [grantEnds, grant])
		const capped = await mint()
		if (!capped.result.ok) throw new Error('expected ok')
		expect(capped.result.expiresAt).toBe(grantEnds)

		h.sqlite.run('UPDATE principals SET disabled_at = ? WHERE id = ?', [Math.floor(Date.now() / 1000), issuer])
		expect((await mint()).result).toEqual({ ok: false, reason: 'invalid_key' })
		h.sqlite.run('UPDATE principals SET disabled_at = NULL WHERE id = ?', [issuer])
		expect((await mint()).result.ok).toBe(true)

		h.sqlite.run('DELETE FROM grants WHERE id = ?', [grant])
		expect((await mint()).result).toEqual({ ok: false, reason: 'invalid_key' })
	})

	test('an anonymous key without an issuer mints nothing', async () => {
		const h = createHarness()
		const issuer = seedUser(h.sqlite, { sub: 'g-gone', email: 'gone@b.cz' })
		seedInlineGrant(h.sqlite, issuer, ['report.read'], null, 'app-a')
		const key = 'px_link-of-nobody'
		const id = await h.repositories.credentials.createCredential({
			tokenHash: await hashToken(key),
			issuedBy: issuer,
			app: 'app-a',
			grants: [{ action: 'report.read' }],
		})
		h.sqlite.run('UPDATE credentials SET issued_by = NULL WHERE id = ?', [id])
		const services = h.makeServices({ issuer: 'https://iam.test' })
		expect((await mintFromKey(services, ENV, { app: 'app-a', key, requestId: 'r' })).result).toEqual({ ok: false, reason: 'invalid_key' })
	})

	test('an anonymous key with NO app is dead everywhere — the hard cutover', async () => {
		const { h, key } = await shareLink(null)
		const services = h.makeServices({ issuer: 'https://iam.test' })
		for (const app of ['app-a', 'app-b']) {
			expect((await mintFromKey(services, ENV, { app, key, requestId: 'r' })).result).toEqual({ ok: false, reason: 'invalid_key' })
		}
	})

	test('a principal-bound key with no app is CROSS-APP, and still resolves per app through its grants', async () => {
		// The other half of the rule: a bound credential carries no frozen authority, so a null app is a
		// real choice rather than an omission — its permissions come from `grants`, which are app-filtered.
		const h = createHarness()
		const principalId = seedUser(h.sqlite, { sub: 'g-bound', email: 'bound@b.cz' })
		seedInlineGrant(h.sqlite, principalId, ['project.read'], null, 'app-a')
		const key = 'px_cross-app-personal-key'
		await h.repositories.credentials.createCredential({ tokenHash: await hashToken(key), principalId, issuedBy: principalId, grants: [] })
		const services = h.makeServices({ issuer: 'https://iam.test' })

		const atA = await mintFromKey(services, ENV, { app: 'app-a', key, requestId: 'r' })
		expect(atA.result.ok).toBe(true)
		const atB = await mintFromKey(services, ENV, { app: 'app-b', key, requestId: 'r' })
		expect(atB.result.ok).toBe(true)
		if (!atB.result.ok) throw new Error('expected ok')
		const claims = parseAccessClaims(
			(await jwtVerify(atB.result.token, createLocalJWKSet((await getSigner(ENV)).jwks()), {
				issuer: 'https://iam.test',
				audience: 'app-b',
			})).payload,
		)
		// It mints, but it carries nothing: the grant belongs to app-a.
		expect(claims?.perms).toEqual([])
	})
})

describe('the access token size bound', () => {
	/** A user in enough workspaces that the token would not fit in one proxy header. */
	async function memberOfManyWorkspaces(count = 400, contract = false) {
		const h = createHarness()
		if (contract) {
			await h.repositories.appSchema.reconcileAppSchema({ app: 'example-app', scopes: [], actions: [], roles: [], contract: true })
		}
		const principalId = seedUser(h.sqlite, { sub: 'g-wide', email: 'wide@b.cz' })
		for (let index = 0; index < count; index++) {
			seedInlineGrant(h.sqlite, principalId, ['note.read', 'note.write'], { type: 'workspace', value: `workspace-${index}` }, 'example-app')
		}
		return { h, principalId }
	}

	test('mintToken refuses a token above MAX_ACCESS_TOKEN_BYTES with its own reason', async () => {
		const { h, principalId } = await memberOfManyWorkspaces()
		const services = h.makeServices({ issuer: 'https://iam.test' })
		const session = await h.signSession(principalId)
		const { result } = await mintToken(services, ENV, { app: 'example-app', session, requestId: 'wide' })
		expect(result).toEqual({ ok: false, reason: 'token_too_large' })
	})

	test("a person's token that has no room for the session id is signed without it, as before the claim existed", async () => {
		const services = createHarness().makeServices({ issuer: 'https://iam.test' })
		const person = {
			app: 'example-app',
			subject: 'user-1',
			type: 'user' as const,
			label: 'a@b.cz',
			session: true as const,
			permissions: [],
			issuedAt: 1000,
			expiresAt: 1300,
		}
		const before = await signAccessToken(services, ENV, person, MAX_ACCESS_TOKEN_BYTES)
		const warn = spyOn(console, 'warn').mockImplementation(() => {})
		try {
			const named = await signAccessToken(services, ENV, { ...person, sessionId: 'session-1' }, MAX_ACCESS_TOKEN_BYTES)
			expect(parseAccessClaims(decodeJwt(named))).toMatchObject({ sid: 'session-1' })
			expect(warn).not.toHaveBeenCalled()
			const tight = await signAccessToken(services, ENV, { ...person, sessionId: 'session-1' }, before.length)
			expect(parseAccessClaims(decodeJwt(tight))).toEqual(parseAccessClaims(decodeJwt(before)))
			expect(warn.mock.calls.flat().join()).toContain('has no room for its session id')
		} finally {
			warn.mockRestore()
		}
	})

	test('the bound counts an RSA signature: a token that fits under an EC key may be refused under an RSA one', async () => {
		const services = createHarness().makeServices({ issuer: 'https://iam.test' })
		const { privateKey } = await generateKeyPair('RS256', { extractable: true, modulusLength: 3072 })
		const rsaEnv = { ENVIRONMENT: 'stage', FABRIKA_IAM_SIGNING_KEYS: JSON.stringify([await exportJWK(privateKey)]) }
		const person = { app: 'example-app', subject: 'user-1', type: 'user' as const, label: 'a@b.cz', permissions: [], issuedAt: 1000, expiresAt: 1300 }
		const bytes = (await signAccessToken(services, ENV, person, MAX_ACCESS_TOKEN_BYTES)).length
		const warn = spyOn(console, 'warn').mockImplementation(() => {})
		try {
			expect(await boundedToken(signAccessToken(services, ENV, person, bytes), { app: 'example-app', subject: 'user-1', bytes })).not.toBeNull()
			expect(await boundedToken(signAccessToken(services, rsaEnv, person, bytes), { app: 'example-app', subject: 'user-1', bytes })).toBeNull()
		} finally {
			warn.mockRestore()
		}
	})

	test('mintFromKey refuses the same token for a key of that principal', async () => {
		const { h, principalId } = await memberOfManyWorkspaces()
		const key = 'px_wide-key'
		await h.repositories.credentials.createCredential({
			tokenHash: await hashToken(key),
			principalId,
			app: 'example-app',
			issuedBy: principalId,
			grants: [],
		})
		const services = h.makeServices({ issuer: 'https://iam.test' })
		const { result } = await mintFromKey(services, ENV, { app: 'example-app', key, requestId: 'wide-key' })
		expect(result).toEqual({ ok: false, reason: 'token_too_large' })
	})

	test('at an installation service the bound stays MAX_ACCESS_TOKEN_BYTES', async () => {
		const { h, principalId } = await memberOfManyWorkspaces(80)
		const services = h.makeServices({ issuer: 'https://iam.test' })
		const { result } = await mintToken(services, ENV, { app: 'example-app', session: await h.signSession(principalId), requestId: 'svc' })
		expect(result).toEqual({ ok: false, reason: 'token_too_large' })
	})

	test('at a contract application a token above MAX_APPLICATION_TOKEN_BYTES is refused', async () => {
		const { h, principalId } = await memberOfManyWorkspaces(400, true)
		const services = h.makeServices({ issuer: 'https://iam.test' })
		const { result } = await mintToken(services, ENV, { app: 'example-app', session: await h.signSession(principalId), requestId: 'app-wide' })
		expect(result).toEqual({ ok: false, reason: 'token_too_large' })
	})

	test('at a contract application a token between 8 KiB and MAX_APPLICATION_TOKEN_BYTES is signed, and verifies with every entry', async () => {
		const { h, principalId } = await memberOfManyWorkspaces(80, true)
		const services = h.makeServices({ issuer: 'https://iam.test' })
		const session = await h.signSession(principalId)
		const { result } = await mintToken(services, ENV, { app: 'example-app', session, requestId: 'wide-fits' })
		if (!result.ok) throw new Error(`expected a token: ${result.reason}`)
		expect(result.token.length).toBeGreaterThan(MAX_ACCESS_TOKEN_BYTES)
		expect(result.token.length).toBeLessThanOrEqual(MAX_APPLICATION_TOKEN_BYTES)
		const { payload } = await jwtVerify(result.token, createLocalJWKSet((await getSigner(ENV)).jwks()), {
			issuer: 'https://iam.test',
			audience: 'example-app',
		})
		const perms = parseAccessClaims(payload)?.perms ?? []
		expect(perms).toHaveLength(160)
		expect(permits(perms, 'note.write', { type: 'workspace', value: 'workspace-79' })).toBe(true)
	})

	test('a token at the bound still mints', async () => {
		const { h, principalId } = await setup()
		const services = h.makeServices({ issuer: 'https://iam.test' })
		const session = await h.signSession(principalId)
		const { result } = await mintToken(services, ENV, { app: 'example-app', session, requestId: 'narrow' })
		expect(result.ok).toBe(true)
		if (result.ok) expect(result.token.length).toBeLessThanOrEqual(MAX_ACCESS_TOKEN_BYTES)
	})
})

describe('a person holding the built-in admin at a contract application with 300 actions', () => {
	const APP = 'catalog-app'
	const ACTIONS = Array.from({ length: 300 }, (_, index) => `orders.row${String(index).padStart(3, '0')}.edit`)
	const PUBLIC_ACTION = ACTIONS[0] ?? ''
	const WORKSPACE = { type: 'workspace', value: 'workspace-1' }

	async function adminToken() {
		const h = createHarness()
		await h.repositories.appSchema.reconcileAppSchema({
			app: APP,
			scopes: [{ scopeType: 'workspace' }],
			actions: ACTIONS.map((action) => ({ action })),
			roles: [],
			contract: true,
			// A public procedure's action is not the admin's, so the token holds 299 of the 300 globally.
			workloads: [{ kind: 'public', name: 'site.forms.submit', actions: [PUBLIC_ACTION] }],
		})
		const principalId = seedUser(h.sqlite, { sub: 'g-admin', email: 'admin@b.cz' })
		seedGrant(h.sqlite, principalId, 'admin', null, APP)
		seedInlineGrant(h.sqlite, principalId, ['orders.row001.edit'], WORKSPACE, APP)
		const services = h.makeServices({ issuer: 'https://iam.test' })
		const { result } = await mintToken(services, ENV, { app: APP, session: await h.signSession(principalId), requestId: 'admin' })
		if (!result.ok) throw new Error(`expected a token: ${result.reason}`)
		const signer = await getSigner(ENV)
		const { payload } = await jwtVerify(result.token, createLocalJWKSet(signer.jwks()), { issuer: 'https://iam.test', audience: APP })
		const claims = parseAccessClaims(payload)
		if (claims === null) throw new Error('expected access claims')
		return { token: result.token, payload, claims, signer }
	}

	/** Every decision a consumer takes from the claims: each action globally, in a scope, and as an application-wide requirement. */
	function decisions(claims: AccessTokenClaims): boolean[] {
		return [...ACTIONS, 'orders.unknown.edit'].flatMap((action) => [
			permits(claims.perms, action),
			permits(claims.perms, action, WORKSPACE),
			satisfies({ kind: 'action', action, access: { form: 'app' } }, claims.perms),
		])
	}

	test('its token carries the global grants as names and stays under 60 % of MAX_APPLICATION_TOKEN_BYTES', async () => {
		const { token, payload, signer } = await adminToken()
		expect(token.length).toBeLessThan(MAX_APPLICATION_TOKEN_BYTES * 0.6)
		expect(payload['gperms']).toHaveLength(299)
		// The scoped entry keeps its full form.
		expect(payload['perms']).toEqual([{ action: 'orders.row001.edit', scope: WORKSPACE, source: 'grant' }])
		// The same claims in the entries layout are above the bound: IAM refused this person before the compact layout.
		const claims = parseAccessClaims(payload)
		if (claims === null) throw new Error('expected access claims')
		expect((await signer.sign(accessTokenPayload(claims, 'entries'))).length).toBeGreaterThan(MAX_APPLICATION_TOKEN_BYTES)
	})

	test('a consumer allows and denies from it exactly as from the entries layout', async () => {
		const { claims, signer } = await adminToken()
		const entries = parseAccessClaims(
			(await jwtVerify(await signer.sign(accessTokenPayload(claims, 'entries')), createLocalJWKSet(signer.jwks()), { audience: APP })).payload,
		)
		if (entries === null) throw new Error('expected access claims')
		expect(entries.perms.filter((entry) => entry.scope === null)).toHaveLength(299)
		expect(decisions(claims)).toEqual(decisions(entries))
		expect(permits(claims.perms, 'orders.row299.edit')).toBe(true)
		expect(permits(claims.perms, PUBLIC_ACTION)).toBe(false)
		expect(permits(claims.perms, PUBLIC_ACTION, WORKSPACE)).toBe(false)
		expect(permits(claims.perms, 'orders.row001.edit', WORKSPACE)).toBe(true)
	})

	test('a token whose entries fit the bound keeps them, from a session and from a key, so an older reader still reads it', async () => {
		// 150 global grants sign between 8 KiB and the application bound: compacting them would hide them from a reader
		// older than `gperms`, which accepts this token today.
		const h = createHarness()
		const fitting = ACTIONS.slice(0, 150)
		await h.repositories.appSchema.reconcileAppSchema({
			app: APP,
			scopes: [],
			actions: fitting.map((action) => ({ action })),
			roles: [],
			contract: true,
		})
		const principalId = seedUser(h.sqlite, { sub: 'g-fits', email: 'fits@b.cz' })
		seedInlineGrant(h.sqlite, principalId, fitting, null, APP)
		const key = 'px_fitting-key'
		await h.repositories.credentials.createCredential({ tokenHash: await hashToken(key), principalId, app: APP, issuedBy: principalId, grants: [] })
		const services = h.makeServices({ issuer: 'https://iam.test' })
		const fromSession = await mintToken(services, ENV, { app: APP, session: await h.signSession(principalId), requestId: 'fits' })
		const fromKey = await mintFromKey(services, ENV, { app: APP, key, requestId: 'fits-key' })
		const signer = await getSigner(ENV)
		for (const { result } of [fromSession, fromKey]) {
			if (!result.ok) throw new Error(`expected a token: ${result.reason}`)
			expect(result.token.length).toBeGreaterThan(MAX_ACCESS_TOKEN_BYTES)
			const { payload } = await jwtVerify(result.token, createLocalJWKSet(signer.jwks()), { issuer: 'https://iam.test', audience: APP })
			expect(payload).not.toHaveProperty('gperms')
			expect(payload['perms']).toHaveLength(150)
		}
	})

	test('a global grant removed from the names is denied, and only that one', async () => {
		const { claims: minted, signer } = await adminToken()
		const compact = accessTokenPayload(minted, 'compact')
		const { payload: narrowed } = await jwtVerify(
			await signer.sign({ ...compact, gperms: (compact.gperms ?? []).filter((name) => name !== 'orders.row150.edit') }),
			createLocalJWKSet(signer.jwks()),
			{ audience: APP },
		)
		const claims = parseAccessClaims(narrowed)
		if (claims === null) throw new Error('expected access claims')
		expect(permits(claims.perms, 'orders.row150.edit')).toBe(false)
		expect(ACTIONS.filter((action) => !permits(claims.perms, action))).toEqual([PUBLIC_ACTION, 'orders.row150.edit'])
	})
})

describe("a user token carries the person's affiliation (ADR-0105)", () => {
	test('from a session and from their own key, internal and external', async () => {
		for (const affiliation of ['internal', 'external'] as const) {
			const h = createHarness()
			const person = await h.repositories.principals.inviteUser(`${affiliation}@b.cz`, affiliation, undefined, affiliation)
			const key = `px_${affiliation}-key`
			await h.repositories.credentials.createCredential({ tokenHash: await hashToken(key), principalId: person.id, issuedBy: person.id, grants: [] })
			const services = h.makeServices({ issuer: 'https://iam.test' })
			for (
				const { result } of [
					await mintToken(services, ENV, { app: 'example-app', session: await h.signSession(person.id), requestId: 'r' }),
					await mintFromKey(services, ENV, { app: 'example-app', key, requestId: 'r' }),
				]
			) {
				const claims = result.ok ? parseAccessClaims(decodeJwt(result.token)) : null
				expect([claims?.ptype, claims?.aff]).toEqual(['user', affiliation])
			}
		}
	})

	test("a service's token has none, and is not an external person's", async () => {
		const h = createHarness()
		const issuer = seedUser(h.sqlite, { sub: 'g-issuer', email: 'issuer@b.cz' })
		const machine = seedService(h.sqlite, { commonName: 'ci' })
		await h.repositories.credentials.createCredential({ tokenHash: await hashToken('px_ci'), principalId: machine, issuedBy: issuer, grants: [] })
		const { result } = await mintFromKey(h.makeServices({ issuer: 'https://iam.test' }), ENV, { app: 'example-app', key: 'px_ci', requestId: 'r' })
		const claims = result.ok ? parseAccessClaims(decodeJwt(result.token)) : null
		expect(claims?.ptype).toBe('service')
		expect(claims?.aff).toBeUndefined()
		expect(claims !== null && isExternalPerson(claims)).toBe(false)
	})
})

describe("a user token carries the principal's mailbox", () => {
	async function claimsOf(token: string, app: string) {
		const { payload } = await jwtVerify(token, createLocalJWKSet((await getSigner(ENV)).jwks()), { issuer: 'https://iam.test', audience: app })
		return parseAccessClaims(payload)
	}

	test('a session mints the mailbox IAM stores beside the spelling it labels the person with', async () => {
		const h = createHarness()
		const principalId = seedUser(h.sqlite, { sub: 'g-ann', email: 'ann@b.cz', label: 'Ann@B.cz' })
		const services = h.makeServices({ issuer: 'https://iam.test' })
		const { result } = await mintToken(services, ENV, { app: 'example-app', session: await h.signSession(principalId), requestId: 'r' })
		if (!result.ok) throw new Error('expected ok')
		const claims = await claimsOf(result.token, 'example-app')
		expect(claims?.email).toBe('ann@b.cz')
		expect(claims?.label).toBe('Ann@B.cz')
	})

	test('a mailbox whose normalization is not idempotent mints from a session and from a key', async () => {
		const h = createHarness()
		const principal = await h.repositories.principals.createUser('g-caron', 'J\u030C@example.test')
		const stored = principal.email
		expect(stored).toBe('j\u030C@example.test')
		const key = 'px_caron-key'
		await h.repositories.credentials.createCredential({
			tokenHash: await hashToken(key),
			principalId: principal.id,
			issuedBy: principal.id,
			grants: [],
		})
		const services = h.makeServices({ issuer: 'https://iam.test' })
		const session = await mintToken(services, ENV, { app: 'example-app', session: await h.signSession(principal.id), requestId: 'r' })
		const personal = await mintFromKey(services, ENV, { app: 'example-app', key, requestId: 'r' })
		if (!session.result.ok || !personal.result.ok) throw new Error('expected ok')
		expect((await claimsOf(session.result.token, 'example-app'))?.email).toBe(stored ?? '')
		expect((await claimsOf(personal.result.token, 'example-app'))?.email).toBe(stored ?? '')
	})

	test("a key bound to the person carries it too, and a service's key none", async () => {
		const h = createHarness()
		const person = seedUser(h.sqlite, { sub: 'g-key', email: 'key@b.cz' })
		const machine = seedService(h.sqlite, { commonName: 'ci' })
		for (const [principalId, key] of [[person, 'px_person-key'], [machine, 'px_service-key']] as const) {
			await h.repositories.credentials.createCredential({ tokenHash: await hashToken(key), principalId, issuedBy: person, grants: [] })
		}
		const services = h.makeServices({ issuer: 'https://iam.test' })
		const personal = await mintFromKey(services, ENV, { app: 'example-app', key: 'px_person-key', requestId: 'r' })
		const scripted = await mintFromKey(services, ENV, { app: 'example-app', key: 'px_service-key', requestId: 'r' })
		if (!personal.result.ok || !scripted.result.ok) throw new Error('expected ok')
		expect((await claimsOf(personal.result.token, 'example-app'))?.email).toBe('key@b.cz')
		const service = await claimsOf(scripted.result.token, 'example-app')
		expect(service?.ptype).toBe('service')
		expect(service?.email).toBeUndefined()
	})
})
