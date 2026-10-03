import { uuidv7 } from '@fabrika/auth-core'
import { PostgresDatabase } from '@fabrika/platform-node'
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { createIamRepositories, type IamRepositories } from '../db'
import { delegateAccess } from '../delegation'
import { exchangeOAuthToken } from '../oauth'
import { hashToken } from '../secret'
import { oauthFixture } from './helpers/oauth'
import { createPostgres, hasPostgres, type PostgresFixture, postgresUrl, skipReason } from './helpers/postgres'

if (!hasPostgres) console.warn(`oauth-postgres.test.ts ${skipReason}`)
let fixture: PostgresFixture | null = null
let pool: PostgresDatabase | null = null
let repositories: IamRepositories

beforeAll(async () => {
	if (postgresUrl === null) return
	fixture = await createPostgres('iam_oauth')
	pool = PostgresDatabase.connect(postgresUrl, { connection: { search_path: fixture.schema }, max: 4 })
	repositories = createIamRepositories(pool)
})
afterAll(async () => {
	await pool?.close()
	await fixture?.close()
})

async function approved() {
	const f = await oauthFixture(repositories)
	const session = await repositories.sessions.getActiveSessionById(f.sessionId)
	if (session === null) throw new Error('missing session')
	// Repository conformance supplies an already validated consent; metadata fetching is tested separately.
	const now = Math.floor(Date.now() / 1000)
	const grant = {
		id: uuidv7(),
		principal_id: f.principal.id,
		session_id: f.sessionId,
		client_id: f.clientId,
		app: 'builder',
		resource: f.authorization.resource,
		scopes: JSON.stringify(['project.write']),
		permissions: JSON.stringify(f.config.resources[0]?.scopeGrants[0]?.permissions),
		delegation_targets: JSON.stringify([f.downstream]),
		created_at: now,
		expires_at: Math.min(session.expires_at, f.targetGrant.expires_at ?? now + 900),
		revoked_at: null,
	}
	const id = uuidv7(), browserHash = await hashToken(uuidv7()), csrfHash = await hashToken(uuidv7())
	await repositories.oauth.startRequest({
		id,
		browser_hash: browserHash,
		csrf_hash: csrfHash,
		request_json: JSON.stringify(f.authorization),
		expires_at: now + 600,
	})
	await repositories.oauth.bindConsent(id, browserHash, f.sessionId, grant)
	const codeHash = await hashToken(uuidv7())
	const consent = { requestId: id, browserHash, csrfHash, grant, codeHash, redirectUri: f.redirectUri, challenge: f.authorization.code_challenge }
	return { f, consent, id, codeHash, grant }
}

describe.skipIf(!hasPostgres)('OAuth repository on real Postgres', () => {
	test('shared browser consent, token mint, delegation and live grant checks use real Postgres records', async () => {
		const f = await oauthFixture(repositories)
		const stub = spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(f.metadata))
		try {
			const consent = await f.approve()
			const issued = await exchangeOAuthToken(f.services, f.env, { ...consent.exchange, grant_type: 'authorization_code' })
			if (issued?.refresh_token === undefined) throw new Error('missing token exchange result')
			const input = {
				sourceApp: 'builder',
				credential: issued.access_token,
				targetApp: 'control',
				resource: f.downstream.resource,
				permissions: f.downstream.permissions.filter((entry) => entry.scope.value === 'alpha'),
				targets: [f.downstream.targets[0]].filter((entry) => entry !== undefined),
				requestId: uuidv7(),
			}
			const delegated = await delegateAccess(f.services, f.env, input)
			expect(delegated.ok).toBe(true)
			if (!delegated.ok || pool === null) throw new Error('missing delegation result')
			const mint = await pool.prepare('SELECT created_at, expires_at FROM iam_delegation_mints WHERE delegation_id = ?')
				.bind(delegated.delegationId).first<{ created_at: number; expires_at: number }>()
			expect(typeof mint?.created_at).toBe('number')
			expect(typeof mint?.expires_at).toBe('number')
			expect(mint?.expires_at).toBe(delegated.expiresAt)
			await repositories.grants.deleteGrant(f.targetGrant.id)
			expect((await delegateAccess(f.services, f.env, input)).ok).toBe(false)
			expect(
				await exchangeOAuthToken(f.services, f.env, {
					grant_type: 'refresh_token',
					client_id: f.clientId,
					resource: f.authorization.resource,
					refresh_token: issued.refresh_token,
				}) === null,
			).toBe(true)
		} finally {
			stub.mockRestore()
		}
	})
	test('concurrent one-use consent and redemption elect one witness and persist only one complete family', async () => {
		const input = await approved()
		expect(typeof (await repositories.oauth.request(input.id))?.expires_at).toBe('number')
		const results = await Promise.all(Array.from({ length: 8 }, () => repositories.oauth.consent(input.consent)))
		expect(results.filter(Boolean).length).toBe(1)
		const grant = await repositories.oauth.grant(input.grant.id)
		const code = await repositories.oauth.code(input.codeHash)
		expect(typeof grant?.created_at).toBe('number')
		expect(typeof grant?.expires_at).toBe('number')
		expect(typeof code?.expires_at).toBe('number')
		const refreshHash = await hashToken(uuidv7())
		const redemption = await Promise.all(
			Array.from({ length: 8 }, () => repositories.oauth.redeem(input.codeHash, input.grant.id, refreshHash, input.grant.expires_at)),
		)
		expect(redemption.filter(Boolean).length).toBe(1)
		expect(typeof (await repositories.oauth.refresh(refreshHash))?.expires_at).toBe('number')
	})
	test('late consent and redemption failures roll back all claims and dependent rows', async () => {
		if (pool === null) throw new Error('missing pool')
		const input = await approved()
		await pool.prepare(`ALTER TABLE oauth_codes ADD CONSTRAINT oauth_test_failure CHECK (grant_id <> '${input.grant.id}') NOT VALID`).run()
		try {
			await expect(repositories.oauth.consent(input.consent)).rejects.toThrow()
			expect((await repositories.oauth.request(input.id))?.claim_id).toBeNull()
			expect(await repositories.oauth.grant(input.grant.id) === null).toBe(true)
		} finally {
			await pool.prepare('ALTER TABLE oauth_codes DROP CONSTRAINT oauth_test_failure').run()
		}
		expect(await repositories.oauth.consent(input.consent)).toBe(true)
		await pool.prepare(`ALTER TABLE oauth_refresh_tokens ADD CONSTRAINT oauth_refresh_failure CHECK (expires_at = 0) NOT VALID`).run()
		try {
			await expect(repositories.oauth.redeem(input.codeHash, input.grant.id, await hashToken(uuidv7()), input.grant.expires_at)).rejects.toThrow()
			expect((await repositories.oauth.code(input.codeHash))?.claim_id).toBeNull()
			expect(await pool.prepare('SELECT id FROM oauth_families WHERE grant_id = ?').bind(input.grant.id).first() === null).toBe(true)
		} finally {
			await pool.prepare('ALTER TABLE oauth_refresh_tokens DROP CONSTRAINT oauth_refresh_failure').run()
		}
	})
	test('concurrent refresh reuse revokes the entire family after the guarded update waits for the winner', async () => {
		const input = await approved()
		await repositories.oauth.consent(input.consent)
		const refreshHash = await hashToken(uuidv7())
		await repositories.oauth.redeem(input.codeHash, input.grant.id, refreshHash, input.grant.expires_at)
		const nextHashes = await Promise.all(Array.from({ length: 8 }, () => hashToken(uuidv7())))
		const result = await Promise.all(nextHashes.map((next) => repositories.oauth.rotate(refreshHash, next, input.grant.expires_at)))
		expect(result.filter(Boolean).length).toBe(1)
		const refresh = await repositories.oauth.refresh(refreshHash)
		expect(refresh?.revoked_at !== null).toBe(true)
		expect(typeof refresh?.revoked_at).toBe('number')
		for (const next of nextHashes) {
			const row = await repositories.oauth.refresh(next)
			if (row !== null) {
				expect(row.revoked_at !== null).toBe(true)
				expect(await repositories.oauth.rotate(next, await hashToken(uuidv7()), input.grant.expires_at)).toBe(false)
			}
		}
	})
})
