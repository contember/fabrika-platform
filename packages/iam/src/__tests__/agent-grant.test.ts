// An agent's device grant at an application environment (ADR-0090), on both engines: the device start and its refusals,
// the device page's application case, the resource token, and the exchange for the person's narrowed token with `act`.
// Postgres runs when FABRIKA_TEST_POSTGRES_URL is set and skips cleanly otherwise.

import {
	AGENT_CLIENT_ID,
	type AgentScope,
	type AgentScopeMode,
	buildResourceAccessClaims,
	MAX_AGENT_GRANT_SCOPE_LENGTH,
	OAUTH_CLI_CLIENT_ID,
	parseAccessClaims,
	parseAgentScope,
	permits,
} from '@fabrika/auth-core'
import type { AgentWriteGate } from '@fabrika/iam-contract'
import { uuidv7 } from '@fabrika/platform'
import { afterAll, afterEach, beforeAll, describe, expect, setSystemTime, test } from 'bun:test'
import { decodeJwt } from 'jose'
import { IAM_APP } from '../admin/router'
import { mintFromGrant } from '../agent-grant'
import { createPostgresIamRepositories, type IamRepositories, type OAuthGrantRow } from '../db'
import { prop } from '../json'
import { mintForGrant } from '../oauth'
import { normalizeUserCode, startDeviceAuthorization, userCodeHash } from '../oauth-device'
import type { AuditEventInput } from '../repositories/audit'
import { unixNow } from '../repositories/sql'
import { resolveAuthorityAt } from '../resolve'
import { hashToken } from '../secret'
import { getSigner } from '../signing'
import { createHarness } from './helpers/harness'
import { ISSUER, oauthFixture, SIGNING_ENV } from './helpers/oauth'
import { assertionOptionsOf, type Ceremony, ceremonyOf, registerTestPasskey } from './helpers/passkey-pages'
import { createPostgres, hasPostgres, type PostgresFixture, skipReason } from './helpers/postgres'
import { TestAuthenticator } from './helpers/webauthn'

if (!hasPostgres) {
	console.warn(`agent-grant.test.ts ${skipReason}`)
}

const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code'
const ACTIONS = ['task.read', 'task.write', 'task.list', 'task.archive']
const AGENT_MODES: readonly AgentScopeMode[] = ['read', 'write']

let postgres: PostgresFixture | null = null
let active: Awaited<ReturnType<typeof oauthFixture>> | null = null

beforeAll(async () => {
	if (hasPostgres) postgres = await createPostgres('iam_agent_grant')
})
afterEach(() => {
	active?.restoreFetch()
	active = null
})
afterAll(async () => {
	await postgres?.close()
})

const engines: { name: string; repositories: () => IamRepositories; skip: boolean }[] = [
	{ name: 'SQLite', repositories: () => createHarness().repositories, skip: false },
	{
		name: 'Postgres',
		repositories: () => {
			if (postgres === null) throw new Error('postgres')
			return createPostgresIamRepositories(postgres.db)
		},
		skip: !hasPostgres,
	},
]

async function reconcile(
	repositories: IamRepositories,
	app: string,
	options: { agentCallers: boolean; project?: boolean; actions?: readonly string[]; consent?: readonly string[] },
): Promise<void> {
	await repositories.appSchema.reconcileAppSchema({
		app,
		scopes: options.project === false ? [] : [{ scopeType: 'project', label: 'Project', values: [{ value: 'a', label: 'Alpha' }] }],
		actions: (options.actions ?? ACTIONS).map((action) => ({
			action,
			...(action === 'task.read' ? { description: 'Read a task' } : {}),
			...(options.consent?.includes(action) === true ? { consent: 'explicit' as const } : {}),
		})),
		roles: [],
		contract: true,
		agentCallers: options.agentCallers,
	})
}

/**
 * A person with a global `task.list`, `task.read` and `task.write` in project `a` and `task.read` in project `b` at an
 * application environment whose schema admits `agent` and whose origin is registered for it alone.
 */
async function agentFixture(repositories: IamRepositories, options: { sessionSeconds?: number } = {}) {
	const f = await oauthFixture(repositories, options)
	active = f
	const tag = uuidv7().slice(-12)
	const app = `tasks-${tag}@prod`
	const origin = `https://tasks-${tag}.example.test`
	await reconcile(repositories, app, { agentCallers: true })
	await repositories.handoff.setReturnOrigins(app, [origin])
	await repositories.grants.createGrant({ principalId: f.principal.id, app, permissions: ['task.list'] })
	await repositories.grants.createGrant({
		principalId: f.principal.id,
		app,
		permissions: ['task.read', 'task.write'],
		scopeType: 'project',
		scopeValue: 'a',
	})
	await repositories.grants.createGrant({ principalId: f.principal.id, app, permissions: ['task.read'], scopeType: 'project', scopeValue: 'b' })

	const form = (path: string, fields: [string, string][], headers: Record<string, string> = {}) =>
		f.call(
			new Request(`${ISSUER}${path}`, {
				method: 'POST',
				headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
				body: new URLSearchParams(fields),
			}),
		)
	const start = (fields: Record<string, string>, resources: string[] = [origin], clientId = AGENT_CLIENT_ID) =>
		form('/oauth/device_authorization', [
			['client_id', clientId],
			...Object.entries(fields),
			...resources.map((resource): [string, string] => ['resource', resource]),
		])
	const page = (fields: Record<string, string>, actions: readonly string[] = []) =>
		form('/oauth/device', [...Object.entries(fields), ...actions.map((action): [string, string] => ['action', action])], {
			cookie: f.cookie,
			origin: 'null',
			'sec-fetch-site': 'same-origin',
		})
	const poll = (deviceCode: string) =>
		form('/oauth/token', [['grant_type', DEVICE_GRANT], ['client_id', AGENT_CLIENT_ID], ['device_code', deviceCode], ['resource', origin]])

	async function started(fields: Record<string, string>): Promise<{ deviceCode: string; userCode: string }> {
		const response = await start(fields)
		expect(response.status).toBe(200)
		const body: unknown = await response.json()
		const deviceCode = Reflect.get(Object(body), 'device_code')
		const userCode = Reflect.get(Object(body), 'user_code')
		if (typeof deviceCode !== 'string' || typeof userCode !== 'string') throw new Error('no device codes')
		return { deviceCode, userCode }
	}

	/** A grant of the agent client as the device flow records one, and the resource token it mints now. */
	async function directGrant(
		scope: string,
		options: {
			sessionId?: string
			label?: string | null
			createdAt?: number
			expiresAt?: number
			passkey?: { at: number; credentialId: string | null }
		} = {},
	) {
		const now = options.createdAt ?? unixNow()
		const grant: OAuthGrantRow = {
			id: uuidv7(),
			principal_id: f.principal.id,
			session_id: options.sessionId ?? f.sessionId,
			client_id: AGENT_CLIENT_ID,
			app,
			resource: origin,
			resources: JSON.stringify([origin]),
			scopes: JSON.stringify(scope.split(' ')),
			created_at: now,
			expires_at: options.expiresAt ?? now + 1800,
			revoked_at: null,
			agent_label: options.label === undefined ? 'release bot' : options.label,
			passkey_confirmed_at: options.passkey?.at ?? null,
			passkey_credential_id: options.passkey?.credentialId ?? null,
			named_actions: null,
			withheld_actions: null,
		}
		await repositories.oauth.createGrant(grant, {
			token_hash: uuidv7(),
			redirect_uri: 'https://unused.example.test/callback',
			challenge: 'c'.repeat(43),
			expires_at: now + 60,
		})
		const access = await mintForGrant(f.services, SIGNING_ENV, grant, origin, now)
		if (access === null) throw new Error('the grant minted no resource token')
		return { grant, token: access.access_token }
	}

	/** A resource token of the agent client for `grant` that lives five minutes, whatever the grant and its login allow. */
	async function fiveMinuteToken(grant: OAuthGrantRow, scope: string): Promise<string> {
		const now = unixNow()
		return (await getSigner(SIGNING_ENV)).signResourceToken(buildResourceAccessClaims({
			iss: ISSUER,
			app,
			resource: origin,
			subject: f.principal.id,
			label: f.principal.label,
			permissions: [],
			issuedAt: now,
			expiresAt: now + 300,
			clientId: AGENT_CLIENT_ID,
			scopes: [scope],
			grantId: grant.id,
			tokenId: uuidv7(),
		}))
	}

	/** The device flow through approval of `scope`: the first resource token, its refresh token and the grant id. */
	async function approved(scope: string): Promise<{ access: string; refresh: string; grantId: string }> {
		const { deviceCode, userCode } = await started({ scope })
		expect((await page({ user_code: userCode, decision: 'approve', lifetime: '3600', scope })).status).toBe(200)
		const tokens: unknown = await (await poll(deviceCode)).json()
		const access = Reflect.get(Object(tokens), 'access_token')
		const refresh = Reflect.get(Object(tokens), 'refresh_token')
		const grantId = typeof access === 'string' ? parseAccessClaims(decodeJwt(access))?.oauth?.grantId : undefined
		if (typeof access !== 'string' || typeof refresh !== 'string' || grantId === undefined) throw new Error('no tokens')
		return { access, refresh, grantId }
	}

	const exchange = (token: string, overrides: { app?: string; resource?: string } = {}) =>
		mintFromGrant(f.services, SIGNING_ENV, { app, resource: origin, token, requestId: 'req-agent', ...overrides }).then((outcome) => outcome.result)

	/** Mirror the environment's `agent-write` gate, as Control does under the next protection revision. */
	let revision = 0
	async function gate(agentWrite: AgentWriteGate): Promise<void> {
		revision += 1
		await repositories.grantRequests.setGates(app, { required: false, credentials: 'off', agentWrite }, revision, unixNow(), {
			requestId: 'req-gate',
			principalId: null,
			principalLabel: 'control',
			app: IAM_APP,
			action: 'iam.grant_approval.set',
			resourceType: 'app',
			resourceId: app,
		})
	}

	return { f, repositories, app, origin, start, page, poll, started, approved, directGrant, fiveMinuteToken, exchange, gate }
}

/** The records an administrator's passkey reset of `principalId` writes: the reset's, and one per grant it revokes. */
function resetRecords(principalId: string): { reset: AuditEventInput; revocation: (grant: OAuthGrantRow) => AuditEventInput } {
	const by = { requestId: 'req-reset', principalId: null, principalLabel: 'admin', app: IAM_APP }
	return {
		reset: { ...by, action: 'iam.passkey.reset', resourceType: 'principal', resourceId: principalId },
		revocation: (grant) => ({
			...by,
			action: 'iam.oauth.grant.revoke',
			resourceType: 'oauth_grant',
			resourceId: grant.id,
			metadata: { reason: 'passkey_reset' },
		}),
	}
}

/** How an IAM from before `action:` tokens read a stored grant: a frozen copy, so what it does with a newer row stays tested. */
function scopeOfAnOlderIam(stored: string | undefined): AgentScope | null {
	const tokens: unknown = JSON.parse(stored ?? 'null')
	const [token] = Array.isArray(tokens) ? tokens : []
	return Array.isArray(tokens) && tokens.length === 1 && typeof token === 'string' ? parseAgentScope(token) : null
}

/** The page of an attempt, and the answer its form carries for the list of actions it showed. */
async function shown(response: Promise<Response>): Promise<{ html: string; asked: string }> {
	const html = await (await response).text()
	return { html, asked: /name="asked" value="([0-9a-f]*)"/.exec(html)?.[1] ?? 'no field' }
}

async function json(response: Response): Promise<unknown> {
	return response.json()
}

function field(value: unknown, name: string): unknown {
	return Reflect.get(Object(value), name)
}

for (const engine of engines) {
	describe.skipIf(engine.skip)(`an agent's device grant at an application (${engine.name})`, () => {
		test('the device flow gives a grant narrowed to one project, and the exchange gives the person narrowed, with act', async () => {
			const a = await agentFixture(engine.repositories())
			const { deviceCode, userCode } = await a.started({ scope: 'read:project=a', agent_label: 'release bot' })

			const consent = await a.page({ user_code: userCode })
			const html = await consent.text()
			expect(consent.status).toBe(200)
			expect(html).toContain(`<p class="user-code">Check that your terminal shows this code: <code>${userCode}</code></p>`)
			expect(html).toContain('<q>release bot</q>')
			expect(html).toContain('These are its own words')
			expect(html).toContain('<strong>Alpha</strong> (<code>a</code>)')
			expect(html).toContain('environment <strong>prod</strong>')
			expect(html).toContain(a.origin)
			expect(html).toContain('name="scope" value="read:project=a"')
			// The actions it would get: the person's set narrowed to project a, the global grant moved there.
			expect(html).toContain('<code>task.list</code> <span>project a</span>')
			expect(html).not.toContain('project b')

			const approved = await a.page({ user_code: userCode, decision: 'approve', lifetime: '3600', scope: 'read:project=a' })
			expect(approved.status).toBe(200)
			const tokens = await json(await a.poll(deviceCode))
			expect(field(tokens, 'scope')).toBe('read:project=a')
			const access = field(tokens, 'access_token')
			const refresh = field(tokens, 'refresh_token')
			if (typeof access !== 'string' || typeof refresh !== 'string') throw new Error('no tokens')

			// The resource token names the origin and the environment and carries no permission (ADR-0090 §1).
			const resourceClaims = parseAccessClaims(decodeJwt(access))
			expect(resourceClaims?.aud).toBe(a.origin)
			expect(resourceClaims?.perms).toEqual([])
			expect(resourceClaims?.oauth).toMatchObject({ app: a.app, clientId: AGENT_CLIENT_ID, scopes: ['read:project=a'] })
			const grantId = resourceClaims?.oauth?.grantId ?? ''
			expect((await a.repositories.oauth.grant(grantId))?.agent_label).toBe('release bot')
			const [created] = await a.repositories.audit.listAuditEvents({ resourceType: 'oauth_grant', resourceId: grantId, limit: 5 })
			expect(JSON.parse(created?.metadata ?? 'null')).toMatchObject({
				clientId: AGENT_CLIENT_ID,
				agentLabel: 'release bot',
				sessionId: a.f.sessionId,
				expiresAt: expect.any(Number),
			})

			const exchanged = await a.exchange(access)
			if (!exchanged.ok) throw new Error(`refused: ${exchanged.reason}`)
			const claims = parseAccessClaims(decodeJwt(exchanged.token))
			expect(claims?.aud).toBe(a.app)
			// An agent is no session of its person (ADR-0104), although the grant was approved in one.
			expect(claims).not.toHaveProperty('session')
			expect(claims).not.toHaveProperty('sid')
			expect(claims?.aff).toBe('internal')
			expect(claims?.act).toEqual({
				sub: AGENT_CLIENT_ID,
				grant: grantId,
				scope: { mode: 'read', within: { type: 'project', value: 'a' } },
				label: 'release bot',
			})
			expect(exchanged.expiresAt).toBeLessThanOrEqual(resourceClaims?.exp ?? 0)
			const perms = claims?.perms ?? []
			expect(perms.map((entry) => `${entry.action}@${entry.scope?.type}=${entry.scope?.value}`).sort()).toEqual([
				'task.list@project=a',
				'task.read@project=a',
				'task.write@project=a',
			])
			// Isolation: the person holds task.read at b and task.list everywhere; the token holds neither outside a.
			expect(permits(perms, 'task.read', { type: 'project', value: 'a' })).toBe(true)
			expect(permits(perms, 'task.read', { type: 'project', value: 'b' })).toBe(false)
			expect(permits(perms, 'task.list', { type: 'project', value: 'b' })).toBe(false)
			expect(permits(perms, 'task.list')).toBe(false)

			// The agent client refreshes, and RFC 7009 revocation ends the grant at its next exchange.
			const refreshed = await a.f.post('/oauth/token', {
				grant_type: 'refresh_token',
				client_id: AGENT_CLIENT_ID,
				refresh_token: refresh,
				resource: a.origin,
			})
			expect(refreshed.status).toBe(200)
			const next = field(await json(refreshed), 'refresh_token')
			if (typeof next !== 'string') throw new Error('no refresh token')
			expect((await a.f.post('/oauth/revoke', { client_id: AGENT_CLIENT_ID, token: next })).status).toBe(200)
			expect(await a.exchange(access)).toEqual({ ok: false, reason: 'invalid_grant' })
			const records = await a.repositories.audit.listAuditEvents({ action: 'iam.oauth.grant.revoke', resourceId: grantId, limit: 5 })
			expect(JSON.parse(records[0]?.metadata ?? 'null')).toMatchObject({ agentLabel: 'release bot', sessionId: a.f.sessionId })
		})

		test('the device start gives the person thirty minutes to decide, polled every five seconds', async () => {
			const a = await agentFixture(engine.repositories())
			const response = await a.start({ scope: 'read' })
			const body: unknown = await response.json()
			expect(field(body, 'expires_in')).toBe(1800)
			expect(field(body, 'interval')).toBe(5)
			const deviceCode = field(body, 'device_code')
			const userCode = field(body, 'user_code')
			if (typeof deviceCode !== 'string' || typeof userCode !== 'string') throw new Error('no device codes')
			// Twenty-nine minutes on, the code still reaches its attempt and the approval still gives a grant.
			setSystemTime(new Date(Date.now() + 29 * 60_000))
			try {
				expect((await a.page({ user_code: userCode, decision: 'approve', lifetime: '3600', scope: 'read' })).status).toBe(200)
				expect(typeof field(await json(await a.poll(deviceCode)), 'access_token')).toBe('string')
			} finally {
				setSystemTime()
			}
		})

		test('a 30-day grant, read or write, refreshes past day 7 within its sign-in and ends on day 30', async () => {
			const DAY = 86_400
			const a = await agentFixture(engine.repositories(), { sessionSeconds: 40 * DAY })
			await a.gate('open')
			const refresh = (refreshToken: string) =>
				a.f.post('/oauth/token', { grant_type: 'refresh_token', client_id: AGENT_CLIENT_ID, refresh_token: refreshToken, resource: a.origin })
			const startedAt = Date.now()
			const at = (days: number) => setSystemTime(new Date(startedAt + days * DAY * 1000))
			try {
				for (const scope of AGENT_MODES) {
					at(0)
					const { deviceCode, userCode } = await a.started({ scope })
					const consent = await (await a.page({ user_code: userCode })).text()
					expect(consent).toContain('<input type="radio" name="lifetime" value="2592000"> 30 days</label>')
					expect(consent).toContain('Access ends earlier if this sign-in ends first')
					const before = unixNow()
					expect((await a.page({ user_code: userCode, decision: 'approve', lifetime: '2592000', scope })).status).toBe(200)
					const after = unixNow()
					const tokens = await json(await a.poll(deviceCode))
					expect(field(tokens, 'scope')).toBe(scope)
					const first = field(tokens, 'refresh_token')
					const grantId = parseAccessClaims(decodeJwt(String(field(tokens, 'access_token'))))?.oauth?.grantId ?? ''
					const endsAt = (await a.repositories.oauth.grant(grantId))?.expires_at ?? 0
					expect(endsAt).toBeGreaterThanOrEqual(before + 30 * DAY)
					expect(endsAt).toBeLessThanOrEqual(after + 30 * DAY)
					if (typeof first !== 'string') throw new Error('no refresh token')

					// Day 8 and day 29: the rotating refresh token still gives a token, and the exchange the person's.
					let current = first
					for (const day of [8, 29]) {
						at(day)
						const refreshed = await json(await refresh(current))
						const access = field(refreshed, 'access_token')
						const next = field(refreshed, 'refresh_token')
						if (typeof access !== 'string' || typeof next !== 'string') throw new Error(`no tokens on day ${day}`)
						const exchanged = await a.exchange(access)
						if (!exchanged.ok) throw new Error(`refused on day ${day}: ${exchanged.reason}`)
						expect(parseAccessClaims(decodeJwt(exchanged.token))?.act?.scope.mode).toBe(scope)
						current = next
					}

					// Thirty days after the approval the grant has ended.
					setSystemTime(new Date((endsAt + 1) * 1000))
					expect(field(await json(await refresh(current)), 'error')).toBe('invalid_grant')
				}
			} finally {
				setSystemTime()
			}
		})

		test('a requested week is preselected, nothing longer is offered or approved, and the grant lasts the week', async () => {
			const DAY = 86_400
			const a = await agentFixture(engine.repositories(), { sessionSeconds: 40 * DAY })
			const { deviceCode, userCode } = await a.started({ scope: 'read', lifetime: '604800' })
			const consent = await (await a.page({ user_code: userCode })).text()
			expect(consent).toContain('<p>It asks for access for <strong>7 days</strong>. You can allow that or a shorter time.</p>')
			expect(consent).toContain('<input type="radio" name="lifetime" value="604800" checked> 7 days</label>')
			expect(consent).not.toContain('value="2592000"')
			const month = await a.page({ user_code: userCode, decision: 'approve', lifetime: '2592000', scope: 'read' })
			expect(month.status).toBe(400)
			expect(await month.text()).toContain('This access lasts 7 days at most.')

			const before = unixNow()
			expect((await a.page({ user_code: userCode, decision: 'approve', lifetime: '604800', scope: 'read' })).status).toBe(200)
			const after = unixNow()
			const access = field(await json(await a.poll(deviceCode)), 'access_token')
			const grantId = parseAccessClaims(decodeJwt(String(access)))?.oauth?.grantId ?? ''
			const endsAt = (await a.repositories.oauth.grant(grantId))?.expires_at ?? 0
			expect(endsAt).toBeGreaterThanOrEqual(before + 7 * DAY)
			expect(endsAt).toBeLessThanOrEqual(after + 7 * DAY)
		})

		test('an approval longer than the request, as an older IAM writes one, is redeemed for no longer than requested', async () => {
			const DAY = 86_400
			const a = await agentFixture(engine.repositories(), { sessionSeconds: 40 * DAY })
			const { deviceCode, userCode } = await a.started({ scope: 'read', lifetime: '3600' })
			const now = unixNow()
			// An older IAM's page ignores the requested lifetime and approves a week.
			const approved = await a.repositories.oauth.approveDeviceAuthorization(
				await userCodeHash(normalizeUserCode(userCode) ?? ''),
				{ principalId: a.f.principal.id, sessionId: a.f.sessionId, grantExpiresAt: now + 7 * DAY },
				now,
			)
			expect(approved).toBe(true)
			const access = field(await json(await a.poll(deviceCode)), 'access_token')
			const grantId = parseAccessClaims(decodeJwt(String(access)))?.oauth?.grantId ?? ''
			expect((await a.repositories.oauth.grant(grantId))?.expires_at).toBeLessThanOrEqual(unixNow() + 3600)
		})

		test('a grant written for longer than thirty days mints nothing, however it was written', async () => {
			const DAY = 86_400
			const a = await agentFixture(engine.repositories(), { sessionSeconds: 40 * DAY })
			const now = unixNow()
			expect((await a.directGrant('read', { createdAt: now, expiresAt: now + 30 * DAY })).token).toBeString()
			await expect(a.directGrant('read', { createdAt: now, expiresAt: now + 30 * DAY + 1 })).rejects.toThrow('the grant minted no resource token')
		})

		test('a 30-day grant ends with its sign-in when that ends first', async () => {
			const before = unixNow()
			const a = await agentFixture(engine.repositories(), { sessionSeconds: 10 * 86_400 })
			const { deviceCode, userCode } = await a.started({ scope: 'read' })
			const shown = /Access ends earlier if this sign-in ends first, at <strong>([^<]+)<\/strong>/.exec(
				await (await a.page({ user_code: userCode })).text(),
			)
			const signInEnds = Date.parse(shown?.[1] ?? '') / 1000
			expect(signInEnds).toBeGreaterThanOrEqual(before + 10 * 86_400)
			expect(signInEnds).toBeLessThanOrEqual(unixNow() + 10 * 86_400)
			expect((await a.page({ user_code: userCode, decision: 'approve', lifetime: '2592000', scope: 'read' })).status).toBe(200)
			const access = field(await json(await a.poll(deviceCode)), 'access_token')
			const grantId = parseAccessClaims(decodeJwt(String(access)))?.oauth?.grantId ?? ''
			// The page named the sign-in's end, and the grant ends there rather than 30 days out.
			expect((await a.repositories.oauth.grant(grantId))?.expires_at).toBe(signInEnds)
		})

		test('the device start refuses what is no application resource, a scope it cannot hold and a malformed label', async () => {
			const a = await agentFixture(engine.repositories())
			const error = async (response: Promise<Response>) => field(await json(await response), 'error')
			const tag = uuidv7().slice(-12)
			// An environment whose schema admits no agent, and an origin registered for two environments.
			const plain = `https://plain-${tag}.example.test`
			await reconcile(a.repositories, `plain-${tag}@prod`, { agentCallers: false })
			await a.repositories.handoff.setReturnOrigins(`plain-${tag}@prod`, [plain])
			const shared = `https://shared-${tag}.example.test`
			for (const env of ['stage', 'prod']) {
				await reconcile(a.repositories, `shared-${tag}@${env}`, { agentCallers: true })
				await a.repositories.handoff.setReturnOrigins(`shared-${tag}@${env}`, [shared])
			}

			for (
				const resources of [
					[plain],
					[shared],
					[`https://unknown-${tag}.example.test`],
					[`${a.origin}/api`],
					[`${a.origin}/`],
					[a.origin, plain],
					// The console's own resource is never served to the agent client.
					[a.f.config.resources[0]?.resource ?? ''],
				]
			) {
				expect(await error(a.start({ scope: 'read' }, resources))).toBe('invalid_target')
			}
			for (const scope of ['read write', 'admin', 'read:org=x', 'read:project=', 'deploy:alpha']) {
				expect(await error(a.start({ scope }))).toBe('invalid_scope')
			}
			for (const label of ['x'.repeat(65), ' padded', 'line\nbreak', '']) {
				expect(await error(a.start({ scope: 'read', agent_label: label }))).toBe('invalid_request')
			}
			// The console's command-line client keeps its own resources and still names a scope.
			expect(await error(a.start({}, [a.origin], OAUTH_CLI_CLIENT_ID))).toBe('invalid_request')
			expect(await error(a.start({ scope: 'read' }, [a.origin], OAUTH_CLI_CLIENT_ID))).toBe('invalid_target')

			// No scope asks for read, and so does an empty one (RFC 6749 §3.1); the label is optional.
			const { deviceCode } = await a.started({})
			const attempt = await a.repositories.oauth.deviceAuthorization(await hashToken(deviceCode))
			expect(attempt?.scopes).toBe('["read"]')
			expect(attempt?.agent_label).toBeNull()
			expect(attempt?.app).toBe(a.app)
			const empty = await a.repositories.oauth.deviceAuthorization(await hashToken((await a.started({ scope: '' })).deviceCode))
			expect(empty?.scopes).toBe('["read"]')
			expect(await error(a.start({ scope: '' }, [a.origin], OAUTH_CLI_CLIENT_ID))).toBe('invalid_request')
		})

		test('a flood of refused targets from one address is throttled before the targets are looked up', async () => {
			const a = await agentFixture(engine.repositories())
			const address = `address-${uuidv7()}`
			const bogus = { client_id: AGENT_CLIENT_ID, scope: [], resources: [`https://bogus-${uuidv7().slice(-12)}.example.test`] }
			const outcomes: string[] = []
			for (let attempt = 0; attempt < 31; attempt++) {
				const outcome = await startDeviceAuthorization(a.f.services, a.f.config, bogus, address)
				outcomes.push(outcome.ok ? 'ok' : outcome.error)
			}
			expect(outcomes.slice(0, 30).every((error) => error === 'invalid_target')).toBe(true)
			expect(outcomes[30]).toBe('temporarily_unavailable')
			// The spent bucket refuses a valid target from that address too, and no other address.
			const valid = { client_id: AGENT_CLIENT_ID, scope: [], resources: [a.origin] }
			expect(await startDeviceAuthorization(a.f.services, a.f.config, valid, address)).toEqual({ ok: false, error: 'temporarily_unavailable' })
			expect((await startDeviceAuthorization(a.f.services, a.f.config, valid, `${address}-other`)).ok).toBe(true)
		})

		test('the page offers read for a write request, keeps the narrowing, and says that nothing checks an unlisted value', async () => {
			const a = await agentFixture(engine.repositories())
			const { deviceCode, userCode } = await a.started({ scope: 'write:project=b' })
			const html = await (await a.page({ user_code: userCode })).text()
			expect(html).toContain('This environment does not let agents write.')
			expect(html).toContain('name="scope" value="read:project=b"')
			expect(html).not.toContain('value="write:project=b"')
			expect(html).toContain('Nothing checks that this value exists')
			expect(html).toContain('The agent gave no name for itself.')

			for (const scope of ['write:project=b', 'read', 'read:project=a', 'nonsense']) {
				const refused = await a.page({ user_code: userCode, decision: 'approve', lifetime: '3600', scope })
				expect(refused.status).toBe(400)
			}
			expect((await a.page({ user_code: userCode, decision: 'approve', lifetime: '3600' })).status).toBe(400)
			const approved = await a.page({ user_code: userCode, decision: 'approve', lifetime: '3600', scope: 'read:project=b' })
			expect(approved.status).toBe(200)
			const tokens = await json(await a.poll(deviceCode))
			expect(field(tokens, 'scope')).toBe('read:project=b')
		})

		test("an environment serves write only where Control's `agent-write` gate is `open`, at the approval and at every exchange", async () => {
			const a = await agentFixture(engine.repositories())
			const gate = a.gate
			await gate('open')
			const open = await a.started({ scope: 'write:project=b' })
			const html = await (await a.page({ user_code: open.userCode })).text()
			expect(html).toContain('name="scope" value="write:project=b"')
			expect(html).not.toContain('role="alert"')
			expect((await a.page({ user_code: open.userCode, decision: 'approve', lifetime: '3600', scope: 'write:project=b' })).status).toBe(200)
			expect(field(await json(await a.poll(open.deviceCode)), 'scope')).toBe('write:project=b')
			const write = await a.directGrant('write:project=a')
			expect((await a.exchange(write.token)).ok).toBe(true)

			// Under a passkey gate, a person without a passkey is offered read, and a write grant no passkey confirmed is refused.
			await gate('passkey')
			const passkey = await a.started({ scope: 'write' })
			const offered = await (await a.page({ user_code: passkey.userCode })).text()
			expect(offered).toContain('only after a passkey confirmation, and you have no passkey')
			expect(offered).toContain('<a href="/auth/account#passkeys">account page</a>')
			expect(offered).toContain('name="scope" value="read"')
			expect((await a.page({ user_code: passkey.userCode, decision: 'approve', lifetime: '3600', scope: 'write' })).status).toBe(400)
			expect(await a.exchange(write.token)).toEqual({ ok: false, reason: 'write_refused' })

			await gate('refuse')
			expect(await a.exchange(write.token)).toEqual({ ok: false, reason: 'write_refused' })
			const read = await a.directGrant('read')
			expect((await a.exchange(read.token)).ok).toBe(true)
		})

		test('under a passkey gate, write is approved after a passkey bound to the attempt, scope and lifetime, and served while the gate holds', async () => {
			const a = await agentFixture(engine.repositories())
			const authenticator = await TestAuthenticator.create()
			await registerTestPasskey(a.repositories, ISSUER, a.f.principal.id, authenticator)
			await a.gate('passkey')
			await reconcile(a.repositories, a.app, { agentCallers: true, consent: ['task.archive'] })
			const { deviceCode, userCode } = await a.started({ scope: 'write:project=a' })
			const { html: consent, asked } = await shown(a.page({ user_code: userCode }))
			expect(consent).toContain('name="scope" value="write:project=a"')
			expect(consent).toContain('Allow asks you to confirm with one of your passkeys')
			expect(consent).not.toContain('role="alert"')

			const decision = { user_code: userCode, decision: 'approve', lifetime: '3600', scope: 'write:project=a', asked }
			const ask = async () => {
				const page = await ceremonyOf(await a.page(decision))
				expect(page.fields).toEqual({
					...decision,
					user_code: page.fields['user_code'] ?? '',
					challengeId: page.fields['challengeId'] ?? '',
					credential: '',
				})
				return page
			}
			const answer = async (page: Ceremony, fields: Record<string, string> = {}) =>
				a.page({ ...page.fields, ...fields, credential: JSON.stringify(await authenticator.assert(assertionOptionsOf(page), ISSUER)) })

			// The answer approves only what it was asked for, and a refused answer leaves the attempt pending.
			const longer = await answer(await ask(), { lifetime: '86400' })
			expect(longer.status).toBe(403)
			expect(await longer.text()).toContain('The passkey was not accepted')
			expect((await a.page({ ...(await ask()).fields, credential: 'not an answer' })).status).toBe(403)
			const other = await a.started({ scope: 'write:project=a' })
			const elsewhere = await answer(await ask(), { user_code: other.userCode })
			expect(elsewhere.status).toBe(403)
			expect((await a.repositories.oauth.deviceAuthorization(await hashToken(other.deviceCode)))?.status).toBe('pending')
			expect((await a.repositories.oauth.deviceAuthorization(await hashToken(deviceCode)))?.status).toBe('pending')

			const page = await ask()
			expect((await answer(page)).status).toBe(200)
			expect((await answer(page)).status).toBe(400)
			const tokens = await json(await a.poll(deviceCode))
			expect(field(tokens, 'scope')).toBe('write:project=a')
			const access = field(tokens, 'access_token')
			if (typeof access !== 'string') throw new Error('no access token')
			const grantId = parseAccessClaims(decodeJwt(access))?.oauth?.grantId ?? ''
			const stored = await a.repositories.oauth.grant(grantId)
			expect(stored?.passkey_confirmed_at).toBeNumber()
			// Which passkey answered is recorded on the attempt, the grant and the grant's record.
			const [passkey] = await a.repositories.passkeys.list(a.f.principal.id)
			expect(stored?.passkey_credential_id).toBe(passkey?.credential_id ?? 'none')
			expect((await a.repositories.oauth.deviceAuthorization(await hashToken(deviceCode)))?.passkey_credential_id).toBe(passkey?.credential_id ?? 'none')
			const [record] = await a.repositories.audit.listAuditEvents({ resourceType: 'oauth_grant', resourceId: grantId, limit: 5 })
			const metadata: unknown = JSON.parse(record?.metadata ?? 'null')
			expect(prop(metadata, 'passkeyConfirmedAt')).toBe(stored?.passkey_confirmed_at)
			expect(prop(metadata, 'passkeyCredentialId')).toBe(passkey?.credential_id)
			expect((await a.exchange(access)).ok).toBe(true)

			// A write grant no passkey confirmed is not served under the gate; a confirmed one ends when the gate refuses.
			expect(await a.exchange((await a.directGrant('write:project=a')).token)).toEqual({ ok: false, reason: 'write_refused' })
			await a.gate('refuse')
			expect(await a.exchange(access)).toEqual({ ok: false, reason: 'write_refused' })
		})

		test('under a passkey gate, a person whose passkey is gone by the decision is told to add one, and nothing is approved', async () => {
			const a = await agentFixture(engine.repositories())
			const authenticator = await TestAuthenticator.create()
			await registerTestPasskey(a.repositories, ISSUER, a.f.principal.id, authenticator)
			await a.gate('passkey')
			const { deviceCode, userCode } = await a.started({ scope: 'write' })
			expect(await (await a.page({ user_code: userCode })).text()).toContain('name="scope" value="write"')
			await a.repositories.passkeys.reset(a.f.principal.id, resetRecords(a.f.principal.id), unixNow())
			expect((await a.page({ user_code: userCode, decision: 'approve', lifetime: '3600', scope: 'write' })).status).toBe(400)
			expect(field(await json(await a.poll(deviceCode)), 'error')).toBe('authorization_pending')
		})

		test("a passkey reset revokes the person's grants and approvals a reset passkey confirmed, and leaves every other grant", async () => {
			const a = await agentFixture(engine.repositories())
			const authenticator = await TestAuthenticator.create()
			await registerTestPasskey(a.repositories, ISSUER, a.f.principal.id, authenticator)
			const [passkey] = await a.repositories.passkeys.list(a.f.principal.id)
			if (passkey === undefined) throw new Error('no passkey')
			await a.gate('passkey')
			const approve = async (scope: string): Promise<string> => {
				const { deviceCode, userCode } = await a.started({ scope })
				const ceremony = await ceremonyOf(await a.page({ user_code: userCode, decision: 'approve', lifetime: '3600', scope }))
				const credential = JSON.stringify(await authenticator.assert(assertionOptionsOf(ceremony), ISSUER))
				expect((await a.page({ ...ceremony.fields, credential })).status).toBe(200)
				return deviceCode
			}
			const tokens = await json(await a.poll(await approve('write:project=a')))
			const access = field(tokens, 'access_token')
			if (typeof access !== 'string') throw new Error('no access token')
			const confirmed = parseAccessClaims(decodeJwt(access))?.oauth?.grantId ?? ''
			// Approved with the passkey, not yet redeemed.
			const unredeemed = await approve('write')
			const now = unixNow()
			const unrecorded = await a.directGrant('write', { passkey: { at: now - 60, credentialId: null } })
			const read = await a.directGrant('read')
			const unconfirmed = await a.directGrant('write:project=a')
			const removedEarlier = await a.directGrant('write', { passkey: { at: now - 60, credentialId: 'a-passkey-removed-earlier' } })
			const other = await a.repositories.principals.createUser(uuidv7(), `${uuidv7()}@example.test`)
			const otherSession = await a.repositories.sessions.createSession({
				tokenHash: await hashToken(uuidv7()),
				principalId: other.id,
				authenticationMethod: 'password',
				expiresAt: now + 3600,
			})
			const foreign: OAuthGrantRow = {
				...read.grant,
				id: uuidv7(),
				principal_id: other.id,
				session_id: otherSession,
				scopes: '["write"]',
				passkey_confirmed_at: now - 60,
				passkey_credential_id: `${passkey.credential_id}-other`,
				named_actions: null,
				withheld_actions: null,
			}
			await a.repositories.oauth.createGrant(foreign, {
				token_hash: uuidv7(),
				redirect_uri: 'urn:device',
				challenge: 'c'.repeat(43),
				expires_at: now + 60,
			})

			expect(await a.repositories.passkeys.reset(a.f.principal.id, resetRecords(a.f.principal.id), unixNow())).toEqual({ removed: 1, revoked: 2 })

			for (const id of [confirmed, unrecorded.grant.id]) expect((await a.repositories.oauth.grant(id))?.revoked_at).toBeNumber()
			for (const id of [read.grant.id, unconfirmed.grant.id, removedEarlier.grant.id, foreign.id]) {
				expect((await a.repositories.oauth.grant(id))?.revoked_at).toBeNull()
			}
			expect(await a.exchange(access)).toEqual({ ok: false, reason: 'invalid_grant' })
			expect(field(await json(await a.poll(unredeemed)), 'error')).toBe('access_denied')
			// Each revoked grant's own history shows the reset that ended it, and the reset reads as one operation.
			for (const id of [confirmed, unrecorded.grant.id]) {
				const records = await a.repositories.audit.listAuditEvents({
					resourceType: 'oauth_grant',
					resourceId: id,
					action: 'iam.oauth.grant.revoke',
					limit: 5,
				})
				expect(records.map((record) => [record.request_id, JSON.parse(record.metadata ?? 'null')])).toEqual([['req-reset', { reason: 'passkey_reset' }]])
			}
			const revocations = () => a.repositories.audit.listAuditEvents({ requestId: 'req-reset', action: 'iam.oauth.grant.revoke', limit: 10 })
			expect((await revocations()).map((record) => record.resource_id).sort()).toEqual([confirmed, unrecorded.grant.id].sort())

			// A reset of a person with no passkey left ends nothing, not even a grant that names no passkey, and records nothing.
			const afterwards = await a.directGrant('write', { passkey: { at: now - 60, credentialId: null } })
			expect(await a.repositories.passkeys.reset(a.f.principal.id, resetRecords(a.f.principal.id), unixNow())).toEqual({ removed: 0, revoked: 0 })
			expect((await a.repositories.oauth.grant(afterwards.grant.id))?.revoked_at).toBeNull()
			expect(await revocations()).toHaveLength(2)
		})

		test('a grant cut to actions: the person takes one away, and the agent gets the rest where the person holds them', async () => {
			const a = await agentFixture(engine.repositories())
			await a.gate('open')
			const { deviceCode, userCode } = await a.started({ scope: 'write action:task.write action:task.read action:task.archive' })
			expect((await a.repositories.oauth.deviceAuthorization(await hashToken(deviceCode)))?.scopes).toBe(
				'["write","action:task.archive","action:task.read","action:task.write"]',
			)

			const html = await (await a.page({ user_code: userCode })).text()
			for (const action of ['task.archive', 'task.read', 'task.write']) {
				expect(html).toContain(`<input type="checkbox" name="action" value="${action}" checked> <span><code>${action}</code>`)
			}
			expect(html).toContain('Read a task')
			expect(html).toContain('it holds its actions everywhere you hold them')
			expect(html).not.toContain('it reaches everything you can reach here')
			expect(html).toContain('(project a, project b)')
			expect(html).toContain('(you do not hold it now, so the agent cannot use it)')
			// The person holds it everywhere, and the agent did not ask.
			expect(html).not.toContain('task.list')

			// Nothing posted beside the request widens it, and an empty choice is no grant without a cut.
			const decision = { user_code: userCode, decision: 'approve', lifetime: '3600', scope: 'write' }
			for (const actions of [['task.list'], ['task.read', 'task.list'], ['task.*'], ['']]) {
				const refused = await a.page(decision, actions)
				expect(refused.status).toBe(400)
				expect(await refused.text()).toContain('cannot be approved')
			}
			const none = await a.page(decision)
			expect(none.status).toBe(400)
			expect(await none.text()).toContain('Allow at least one action')
			expect(field(await json(await a.poll(deviceCode)), 'error')).toBe('authorization_pending')

			const again = await a.started({ scope: 'write action:task.write action:task.read action:task.archive' })
			expect((await a.page({ ...decision, user_code: again.userCode }, ['task.archive', 'task.read'])).status).toBe(200)
			const tokens = await json(await a.poll(again.deviceCode))
			expect(field(tokens, 'scope')).toBe('write action:task.archive action:task.read')
			const access = field(tokens, 'access_token')
			const refresh = field(tokens, 'refresh_token')
			if (typeof access !== 'string' || typeof refresh !== 'string') throw new Error('no tokens')
			const held = async (token: string) => {
				const exchanged = await a.exchange(token)
				if (!exchanged.ok) throw new Error(`refused: ${exchanged.reason}`)
				const claims = parseAccessClaims(decodeJwt(exchanged.token))
				expect(claims?.act?.scope).toEqual({ mode: 'write', within: null })
				return (claims?.perms ?? []).map((entry) => `${entry.action}@${entry.scope?.type ?? '*'}=${entry.scope?.value ?? '*'}`).sort()
			}
			expect(await held(access)).toEqual(['task.read@project=a', 'task.read@project=b'])

			// The cut holds after a refresh, and an action granted to the person since then reaches the agent only when it was approved.
			await a.repositories.grants.createGrant({ principalId: a.f.principal.id, app: a.app, permissions: ['task.archive', 'task.write'] })
			const refreshed = await json(
				await a.f.post('/oauth/token', { grant_type: 'refresh_token', client_id: AGENT_CLIENT_ID, refresh_token: refresh, resource: a.origin }),
			)
			expect(field(refreshed, 'scope')).toBe('write action:task.archive action:task.read')
			expect(await held(String(field(refreshed, 'access_token')))).toEqual(['task.archive@*=*', 'task.read@project=a', 'task.read@project=b'])
		})

		test('the device start asks only for actions the approved contract declares, by name and in bounds', async () => {
			const a = await agentFixture(engine.repositories())
			const long = Array.from({ length: 12 }, (_, index) => `task.${'x'.repeat(170)}${index}`)
			await reconcile(a.repositories, a.app, { agentCallers: true, actions: [...ACTIONS, ...long] })
			for (
				const scope of [
					'read action:task.purge',
					'read action:task.*',
					'action:task.read',
					'read action:task.read extra',
					`read ${long.map((action) => `action:${action}`).join(' ')}`,
				]
			) {
				expect(field(await json(await a.start({ scope })), 'error')).toBe('invalid_scope')
			}
			// A repeated token is malformed for every client.
			expect(field(await json(await a.start({ scope: 'read action:task.read action:task.read' })), 'error')).toBe('invalid_request')
			const within = `read ${long.slice(0, 11).map((action) => `action:${action}`).join(' ')}`
			expect(within.length).toBeLessThanOrEqual(MAX_AGENT_GRANT_SCOPE_LENGTH)
			const { deviceCode, userCode } = await a.started({ scope: within })
			expect((await a.page({ user_code: userCode, decision: 'approve', lifetime: '3600', scope: 'read' }, long.slice(0, 11))).status).toBe(200)
			// The longest scope a grant holds is stored whole, and its resource token still fits.
			const tokens = await json(await a.poll(deviceCode))
			expect(field(tokens, 'scope')).toBe(within.split(' ').sort((x, y) => (x === 'read' ? -1 : y === 'read' ? 1 : x < y ? -1 : 1)).join(' '))
			expect((await a.exchange(String(field(tokens, 'access_token')))).ok).toBe(true)
		})

		test('a request for no actions cannot be approved as one cut to actions', async () => {
			const a = await agentFixture(engine.repositories())
			const { userCode } = await a.started({ scope: 'read' })
			expect((await a.page({ user_code: userCode, decision: 'approve', lifetime: '3600', scope: 'read' }, ['task.read'])).status).toBe(400)
			expect((await a.page({ user_code: userCode, decision: 'approve', lifetime: '3600', scope: 'read' })).status).toBe(200)
		})

		test('an action that asks to be named leaves every grant that names none at its next exchange, one given before it asked included', async () => {
			const a = await agentFixture(engine.repositories())
			await a.gate('open')
			const held = async (token: string) => {
				const exchanged = await a.exchange(token)
				if (!exchanged.ok) throw new Error(`refused: ${exchanged.reason}`)
				return (parseAccessClaims(decodeJwt(exchanged.token))?.perms ?? []).map((entry) => `${entry.action}@${entry.scope?.value ?? '*'}`).sort()
			}
			const everything = await a.directGrant('write')
			const inProject = await a.directGrant('write:project=a')
			const named = await a.directGrant('write action:task.read action:task.list')
			const all = ['task.list@*', 'task.read@a', 'task.read@b', 'task.write@a']
			expect(await held(everything.token)).toEqual(all)

			await reconcile(a.repositories, a.app, { agentCallers: true, consent: ['task.read'] })
			expect(await held(everything.token)).toEqual(['task.list@*', 'task.write@a'])
			expect(await held(inProject.token)).toEqual(['task.list@a', 'task.write@a'])
			// The person was asked about it by name, so the grant keeps it.
			expect(await held(named.token)).toEqual(['task.list@*', 'task.read@a', 'task.read@b'])
			// The person's own permissions are what they were.
			expect((await resolveAuthorityAt(a.f.services, a.f.principal, a.app)).permissions.map(({ action }) => action).sort()).toEqual([
				'task.list',
				'task.read',
				'task.read',
				'task.write',
			])

			await reconcile(a.repositories, a.app, { agentCallers: true })
			expect(await held(everything.token)).toEqual(all)
		})

		test('the page leaves an action that asks to be named unchecked, and names those a request without a list does not get', async () => {
			const a = await agentFixture(engine.repositories())
			await a.gate('open')
			await reconcile(a.repositories, a.app, { agentCallers: true, consent: ['task.read', 'task.archive'] })

			const listed = await a.started({ scope: 'write action:task.write action:task.read' })
			const { html, asked } = await shown(a.page({ user_code: listed.userCode }))
			expect(html).toContain('<input type="checkbox" name="action" value="task.write" checked>')
			expect(html).toContain(
				'<input type="checkbox" name="action" value="task.read"> <span><code>task.read</code> Read a task <small>(project a, project b)',
			)
			expect(html).toContain('The application asks you to allow these one by one')
			// The form as the page offers it posts the checked one alone, and that is what the grant holds.
			const decision = { decision: 'approve', lifetime: '3600', scope: 'write', asked }
			expect((await a.page({ ...decision, user_code: listed.userCode }, ['task.write'])).status).toBe(200)
			expect(field(await json(await a.poll(listed.deviceCode)), 'scope')).toBe('write action:task.write')

			const only = await a.started({ scope: 'write action:task.read' })
			expect((await a.page({ ...decision, user_code: only.userCode })).status).toBe(400)
			const checked = await a.started({ scope: 'write action:task.read' })
			expect((await a.page({ ...decision, user_code: checked.userCode }, ['task.read'])).status).toBe(200)
			expect(field(await json(await a.poll(checked.deviceCode)), 'scope')).toBe('write action:task.read')

			// Without a list the page names what the person holds and the agent does not get; `task.archive` the person does not hold.
			const open = await a.started({ scope: 'write' })
			const [granted = '', withheld = ''] = (await (await a.page({ user_code: open.userCode })).text()).split('It does not get these.')
			expect(granted).toContain('<code>task.write</code>')
			expect(granted).not.toContain('<code>task.read</code>')
			expect(withheld).toContain('<li><code>task.read</code> Read a task</li>')
			expect(withheld).not.toContain('task.archive')
			expect(granted).toContain('it reaches everything you can reach here, except the actions listed below that it does not get')

			// A person who holds nothing but such actions is not told that they hold none.
			await reconcile(a.repositories, a.app, { agentCallers: true, consent: ['task.read', 'task.write', 'task.list'] })
			const nothing = await (await a.page({ user_code: (await a.started({ scope: 'write' })).userCode })).text()
			expect(nothing).toMatch(/<p>None\.<\/p>\s*<p>It does not get these\./)
			expect(nothing).not.toContain('you hold none of these permissions yourself')
		})

		test('a mark that comes, or goes, while the page is open is no answer the person gave', async () => {
			const a = await agentFixture(engine.repositories())
			await a.gate('open')
			const decision = { decision: 'approve', lifetime: '3600', scope: 'write' }
			// Checked in advance when the page was shown, as any action.
			const listed = await a.started({ scope: 'write action:task.read action:task.write' })
			const before = await shown(a.page({ user_code: listed.userCode }))
			expect(before.html).toContain('value="task.read" checked>')
			await reconcile(a.repositories, a.app, { agentCallers: true, consent: ['task.read'] })
			const stale = await a.page({ ...decision, user_code: listed.userCode, asked: before.asked }, ['task.read', 'task.write'])
			expect([stale.status, await stale.text()]).toEqual([409, expect.stringContaining('while this page was open')])
			expect(field(await json(await a.poll(listed.deviceCode)), 'error')).toBe('authorization_pending')
			const again = await shown(a.page({ user_code: listed.userCode }))
			expect((await a.page({ ...decision, user_code: listed.userCode, asked: again.asked }, ['task.read', 'task.write'])).status).toBe(200)

			// The page said the agent does not get it; the application takes the mark away before the answer.
			const open = await a.started({ scope: 'write' })
			const withheld = await shown(a.page({ user_code: open.userCode }))
			expect(withheld.html).toContain('It does not get these.')
			await reconcile(a.repositories, a.app, { agentCallers: true })
			expect((await a.page({ ...decision, user_code: open.userCode, asked: withheld.asked })).status).toBe(409)
		})

		test('a grant given without an action that asks to be named does not get it when the application stops asking', async () => {
			const a = await agentFixture(engine.repositories())
			await a.gate('open')
			await reconcile(a.repositories, a.app, { agentCallers: true, consent: ['task.read', 'task.archive'] })
			const open = await a.started({ scope: 'write' })
			const { asked } = await shown(a.page({ user_code: open.userCode }))
			expect((await a.page({ user_code: open.userCode, decision: 'approve', lifetime: '3600', scope: 'write', asked })).status).toBe(200)
			const token = String(field(await json(await a.poll(open.deviceCode)), 'access_token'))
			const held = async () => {
				const exchanged = await a.exchange(token)
				if (!exchanged.ok) throw new Error(`refused: ${exchanged.reason}`)
				return (parseAccessClaims(decodeJwt(exchanged.token))?.perms ?? []).map(({ action }) => action).sort()
			}
			expect(await held()).toEqual(['task.list', 'task.write'])
			await reconcile(a.repositories, a.app, { agentCallers: true })
			// The person holds it, and the page told them that the agent does not get it.
			expect(await held()).toEqual(['task.list', 'task.write'])
			// What they come to hold later is left out too.
			await a.repositories.grants.createGrant({ principalId: a.f.principal.id, app: a.app, permissions: ['*'] })
			const everything = await held()
			expect(everything).toContain('task.write')
			expect(everything).not.toContain('task.read')
			expect(everything).not.toContain('task.archive')
			expect(everything).not.toContain('*')
		})

		test('the page of an application that asks for no name stays as it was', async () => {
			const a = await agentFixture(engine.repositories())
			const { userCode } = await a.started({ scope: 'read action:task.read' })
			const listed = await (await a.page({ user_code: userCode })).text()
			expect(listed).toContain('<fieldset><legend>Allow these actions; clear any the agent should not have</legend><label class="choice">')
			expect(listed).not.toContain('one by one')
			const open = await a.started({ scope: 'read' })
			expect(await (await a.page({ user_code: open.userCode })).text()).not.toContain('It does not get these.')
		})

		test('an IAM from before the actions refuses a grant cut to them, and serves it no wider, at the redemption and after a refresh', async () => {
			const a = await agentFixture(engine.repositories())
			const { deviceCode, userCode } = await a.started({ scope: 'read action:task.read action:task.list' })
			expect((await a.page({ user_code: userCode, decision: 'approve', lifetime: '3600', scope: 'read' }, ['task.read'])).status).toBe(200)
			expect(scopeOfAnOlderIam((await a.repositories.oauth.deviceAuthorization(await hashToken(deviceCode)))?.scopes)).toBeNull()
			const tokens = await json(await a.poll(deviceCode))
			const grantId = parseAccessClaims(decodeJwt(String(field(tokens, 'access_token'))))?.oauth?.grantId ?? ''
			expect(scopeOfAnOlderIam((await a.repositories.oauth.grant(grantId))?.scopes)).toBeNull()
			const refresh = String(field(tokens, 'refresh_token'))
			expect(
				(await a.f.post('/oauth/token', { grant_type: 'refresh_token', client_id: AGENT_CLIENT_ID, refresh_token: refresh, resource: a.origin })).status,
			).toBe(200)
			expect(scopeOfAnOlderIam((await a.repositories.oauth.grant(grantId))?.scopes)).toBeNull()
			// A grant that is not cut reads there as before.
			expect(scopeOfAnOlderIam((await a.directGrant('read:project=a')).grant.scopes)).toEqual({ mode: 'read', within: { type: 'project', value: 'a' } })
		})

		test('a stored scope this IAM does not know ends the grant instead of widening it', async () => {
			const a = await agentFixture(engine.repositories())
			const { grant } = await a.directGrant('read action:task.read')
			for (const scope of ['read action:task.read until:friday', 'read action:task.*', 'action:task.read', 'read read']) {
				await expect(a.directGrant(scope)).rejects.toThrow('the grant minted no resource token')
			}
			expect(await a.exchange(await a.fiveMinuteToken(grant, 'read'))).toMatchObject({ ok: true })
		})

		test('a passkey answer approves the actions it was asked for and no others', async () => {
			const a = await agentFixture(engine.repositories())
			const authenticator = await TestAuthenticator.create()
			await registerTestPasskey(a.repositories, ISSUER, a.f.principal.id, authenticator)
			await a.gate('passkey')
			const { deviceCode, userCode } = await a.started({ scope: 'write action:task.read action:task.write' })
			const decision = { user_code: userCode, decision: 'approve', lifetime: '3600', scope: 'write' }
			const answer = async (asked: readonly string[], posted: readonly string[]) => {
				const response = await a.page(decision, asked)
				const page = await ceremonyOf(response.clone())
				const html = await response.text()
				for (const action of asked) expect(html).toContain(`<input type="hidden" name="action" value="${action}">`)
				const { action: _action, ...fields } = page.fields
				return a.page({ ...fields, credential: JSON.stringify(await authenticator.assert(assertionOptionsOf(page), ISSUER)) }, posted)
			}
			expect((await answer(['task.read'], ['task.read', 'task.write'])).status).toBe(403)
			expect((await answer(['task.read', 'task.write'], ['task.read', 'task.write'])).status).toBe(200)
			expect(field(await json(await a.poll(deviceCode)), 'scope')).toBe('write action:task.read action:task.write')
		})

		test('the exchange refuses another resource or app, another client, a write grant, and a grant that no longer holds', async () => {
			const a = await agentFixture(engine.repositories())
			const { grant, token } = await a.directGrant('read:project=a')
			expect((await a.exchange(token)).ok).toBe(true)

			expect(await a.exchange(token, { resource: `${a.origin}.other` })).toEqual({ ok: false, reason: 'invalid_grant' })
			expect(await a.exchange(token, { app: 'other@prod' })).toEqual({ ok: false, reason: 'invalid_grant' })
			expect(await a.exchange('not-a-token')).toEqual({ ok: false, reason: 'invalid_grant' })
			// A resource token of the console's command-line client, for this very origin and grant.
			const now = unixNow()
			const cliToken = await (await getSigner(SIGNING_ENV)).signResourceToken(buildResourceAccessClaims({
				iss: ISSUER,
				app: a.app,
				resource: a.origin,
				subject: a.f.principal.id,
				label: a.f.principal.label,
				permissions: [],
				issuedAt: now,
				expiresAt: now + 300,
				clientId: OAUTH_CLI_CLIENT_ID,
				scopes: ['read:project=a'],
				grantId: grant.id,
				tokenId: uuidv7(),
			}))
			expect(await a.exchange(cliToken)).toEqual({ ok: false, reason: 'invalid_grant' })

			// Where Control has mirrored no `agent-write` gate, the environment serves no write grant.
			const write = await a.directGrant('write:project=a')
			expect(await a.exchange(write.token)).toEqual({ ok: false, reason: 'write_refused' })

			const revoked = await a.directGrant('read')
			await a.repositories.oauth.revokeGrant(revoked.grant.id, unixNow())
			expect(await a.exchange(revoked.token)).toEqual({ ok: false, reason: 'invalid_grant' })

			// A grant ends with the login that approved it.
			const login = await a.repositories.sessions.createSession({
				tokenHash: uuidv7(),
				principalId: a.f.principal.id,
				authenticationMethod: 'password',
				expiresAt: unixNow() + 3600,
			})
			const ended = await a.directGrant('read', { sessionId: login })
			expect((await a.exchange(ended.token)).ok).toBe(true)
			await a.repositories.sessions.revokeSessionById(login)
			expect(await a.exchange(ended.token)).toEqual({ ok: false, reason: 'invalid_grant' })

			// The narrowing's dimension is checked again at every exchange, and so is the environment admitting `agent`.
			await reconcile(a.repositories, a.app, { agentCallers: true, project: false })
			expect(await a.exchange(token)).toEqual({ ok: false, reason: 'invalid_grant' })
			const unnarrowed = await a.directGrant('read', { label: null })
			const plainRead = await a.exchange(unnarrowed.token)
			if (!plainRead.ok) throw new Error(`refused: ${plainRead.reason}`)
			expect(parseAccessClaims(decodeJwt(plainRead.token))?.act).toEqual({
				sub: AGENT_CLIENT_ID,
				grant: unnarrowed.grant.id,
				scope: { mode: 'read', within: null },
			})
			await reconcile(a.repositories, a.app, { agentCallers: false })
			expect(await a.exchange(unnarrowed.token)).toEqual({ ok: false, reason: 'invalid_grant' })
			await reconcile(a.repositories, a.app, { agentCallers: true })
			expect((await a.exchange(unnarrowed.token)).ok).toBe(true)

			// A disabled person's grant exchanges for nothing.
			await a.repositories.principals.disablePrincipal(a.f.principal.id)
			expect(await a.exchange(unnarrowed.token)).toEqual({ ok: false, reason: 'invalid_grant' })
		})

		test('a grant the person gains at another project after approval never reaches the narrowed token', async () => {
			const a = await agentFixture(engine.repositories())
			const { token } = await a.directGrant('read:project=a')
			const narrowed = async () => {
				const exchanged = await a.exchange(token)
				if (!exchanged.ok) throw new Error(`refused: ${exchanged.reason}`)
				return parseAccessClaims(decodeJwt(exchanged.token))?.perms ?? []
			}
			const before = await narrowed()
			const b = { type: 'project', value: 'b' }
			await a.repositories.grants.createGrant({
				principalId: a.f.principal.id,
				app: a.app,
				permissions: ['task.write', 'task.archive'],
				scopeType: 'project',
				scopeValue: 'b',
			})
			const after = await narrowed()
			expect(after).toEqual(before)
			for (const action of ['task.read', 'task.write', 'task.archive', 'task.list']) {
				expect(permits(after, action, b)).toBe(false)
			}
			// The person's own set holds them at b: the narrowing, not a missing grant, keeps them out.
			const { token: whole } = await a.directGrant('read')
			const unnarrowed = await a.exchange(whole)
			if (!unnarrowed.ok) throw new Error(`refused: ${unnarrowed.reason}`)
			expect(permits(parseAccessClaims(decodeJwt(unnarrowed.token))?.perms ?? [], 'task.archive', b)).toBe(true)
		})

		test('a replayed refresh token revokes the grant, and the console CLI client neither refreshes nor revokes it', async () => {
			const a = await agentFixture(engine.repositories())
			const refreshAs = (clientId: string, refreshToken: string) =>
				a.f.post('/oauth/token', { grant_type: 'refresh_token', client_id: clientId, refresh_token: refreshToken, resource: a.origin })

			const first = await a.approved('read')
			// RFC 7009 answers 200 to a foreign token, and the grant stays.
			expect((await a.f.post('/oauth/revoke', { client_id: OAUTH_CLI_CLIENT_ID, token: first.refresh })).status).toBe(200)
			expect((await a.f.post('/oauth/revoke', { client_id: OAUTH_CLI_CLIENT_ID, token: first.access })).status).toBe(200)
			expect((await a.repositories.oauth.grant(first.grantId))?.revoked_at).toBeNull()
			const cliRefresh = await refreshAs(OAUTH_CLI_CLIENT_ID, first.refresh)
			expect(cliRefresh.status).toBe(400)
			expect(field(await json(cliRefresh), 'access_token')).toBeUndefined()

			const second = await a.approved('read')
			const rotated = await refreshAs(AGENT_CLIENT_ID, second.refresh)
			expect(rotated.status).toBe(200)
			expect((await a.repositories.oauth.grant(second.grantId))?.revoked_at).toBeNull()
			const replay = await refreshAs(AGENT_CLIENT_ID, second.refresh)
			expect(field(await json(replay), 'error')).toBe('invalid_grant')
			expect((await a.repositories.oauth.grant(second.grantId))?.revoked_at).not.toBeNull()
			expect(await a.exchange(second.access)).toEqual({ ok: false, reason: 'invalid_grant' })
		})

		test('the exchanged token ends no later than the grant, its login or the authority it carries', async () => {
			const a = await agentFixture(engine.repositories())
			const expiry = async (grant: OAuthGrantRow, scope: string) => {
				const exchanged = await a.exchange(await a.fiveMinuteToken(grant, scope))
				if (!exchanged.ok) throw new Error(`refused: ${exchanged.reason}`)
				expect(parseAccessClaims(decodeJwt(exchanged.token))?.exp).toBe(exchanged.expiresAt)
				return exchanged.expiresAt
			}
			const now = unixNow()

			const shortGrant = await a.directGrant('read', { expiresAt: now + 100 })
			expect(await expiry(shortGrant.grant, 'read')).toBe(now + 100)

			const login = await a.repositories.sessions.createSession({
				tokenHash: uuidv7(),
				principalId: a.f.principal.id,
				authenticationMethod: 'password',
				expiresAt: now + 120,
			})
			const shortLogin = await a.directGrant('read', { sessionId: login })
			expect(await expiry(shortLogin.grant, 'read')).toBe(now + 120)

			// task.archive at a rests on a grant that ends in 90 seconds; nothing else supports it.
			await a.repositories.grants.createGrant({
				principalId: a.f.principal.id,
				app: a.app,
				permissions: ['task.archive'],
				scopeType: 'project',
				scopeValue: 'a',
				expiresAt: now + 90,
			})
			const deadline = await a.directGrant('read:project=a')
			expect(await expiry(deadline.grant, 'read:project=a')).toBe(now + 90)
		})
	})
}
