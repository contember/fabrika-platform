// The session a token names (`sid`, ADR-0104): the row of the browser sign-in the token was minted for, and of nothing
// else. It tells two devices of one person apart, stays the same for as long as the session does, and is worth nothing to
// whoever reads it: the cookie, its digest and a handoff code are other values. The suite runs on SQLite and, when
// FABRIKA_TEST_POSTGRES_URL is set, on Postgres.

import { liveSession, parseAccessClaims } from '@fabrika/auth-core'
import type { SqlDatabase } from '@fabrika/platform'
import { uuidv7 } from '@fabrika/platform'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { decodeJwt } from 'jose'
import { resolveCaller } from '../auth'
import { createIamRepositories, type SqlDialect } from '../db'
import { exchangeAuthCode, issueAuthCode } from '../handoff'
import { pkceChallenge, randomToken } from '../oidc'
import { hashToken } from '../secret'
import { mintFromKey, mintToken } from '../tokens'
import { createHarness, TEST_SIGNING_ENV, TestSqlDatabase } from './helpers/harness'
import { APP, CALLER_ENV, membershipFixture, NOTES_SCHEMA } from './helpers/membership'
import { createPostgres, hasPostgres, type PostgresFixture, skipReason } from './helpers/postgres'

if (!hasPostgres) {
	console.warn(`session-identity.test.ts: the Postgres half ${skipReason}`)
}

const VERIFIER = 'browser-held-verifier-browser-held-verifier-1'

function identitySuite(backend: () => { db: SqlDatabase; dialect: SqlDialect }): void {
	async function world() {
		const { db, dialect } = backend()
		const repositories = createIamRepositories(db, {}, dialect)
		const f = await membershipFixture(repositories, { services: { authentication: { oidc: true, password: true } } })
		const reconciled = await f.putSchema(NOTES_SCHEMA)
		if (reconciled.status !== 200) throw new Error(`schema refused: ${await reconciled.text()}`)
		const person = (await repositories.principals.createUser(uuidv7(), `${uuidv7()}@example.test`)).id
		await repositories.grants.createGrant({ principalId: person, roleKey: 'staff', app: APP })
		const expiresAt = Math.floor(Date.now() / 1000) + 3600

		/** A sign-in at IAM, as each method records it. */
		const signIn = async (principalId = person, method: 'oidc' | 'password' | 'local_dev' = 'oidc') => {
			const cookie = randomToken()
			const id = await repositories.sessions.createSession({
				tokenHash: await hashToken(cookie),
				principalId,
				...(method === 'password' ? {} : { idpSub: uuidv7() }),
				authenticationMethod: method,
				expiresAt,
			})
			return { cookie, id }
		}
		/** The application's own session, as the browser gets it: a code of the sign-in, redeemed on the application's host. */
		const enter = async (parentSessionId: string) => {
			const issued = await issueAuthCode(f.services, {
				app: APP,
				parentSessionId,
				returnUrl: 'https://notes.example.test/',
				challenge: await pkceChallenge(VERIFIER),
			})
			const { result } = await exchangeAuthCode(f.services, { app: APP, code: issued.code, verifier: VERIFIER, requestId: uuidv7() })
			if (!result.ok) throw new Error(`handoff refused: ${result.reason}`)
			return { cookie: result.session, code: issued.code }
		}
		const mint = async (session: string) => {
			const { result: minted } = await mintToken(f.services, TEST_SIGNING_ENV, { app: APP, session, requestId: uuidv7() })
			return minted.ok ? parseAccessClaims(decodeJwt(minted.token)) : minted.reason
		}
		const claims = async (session: string) => {
			const minted = await mint(session)
			if (minted === null || typeof minted === 'string') throw new Error(`mint refused: ${minted}`)
			return minted
		}
		return { f, db, repositories, person, signIn, enter, mint, claims }
	}

	test('is the same for every token of one session, also after its expiry moves', async () => {
		const w = await world()
		const signedIn = await w.signIn()
		const { cookie } = await w.enter(signedIn.id)
		const first = await w.claims(cookie)
		const own = await w.db.prepare('SELECT id FROM sessions WHERE token_hash = ?').bind(await hashToken(cookie)).first<{ id: string }>()
		if (own === null) throw new Error('the application has a session')
		expect(first).toMatchObject({ sub: w.person, session: true, sid: own.id })
		expect(liveSession(first)).toBe(own.id)
		expect((await w.claims(cookie)).sid).toBe(own.id)
		await w.db.prepare('UPDATE sessions SET expires_at = expires_at + 3600').run()
		expect((await w.claims(cookie)).sid).toBe(own.id)
		// The sign-in above it may mint too (ADR-0023), at every application, so its token names no session.
		const above = await w.claims(signedIn.cookie)
		expect(above).toMatchObject({ sub: w.person, session: true })
		expect(above).not.toHaveProperty('sid')
		expect(liveSession(above)).toBeNull()
	})

	test('is another one on another device, after a new sign-in and in the session an application gets by handoff', async () => {
		const w = await world()
		const laptop = await w.signIn()
		const phone = await w.signIn(w.person, 'password')
		const onLaptop = await w.claims((await w.enter(laptop.id)).cookie)
		const onPhone = await w.claims((await w.enter(phone.id)).cookie)
		await w.repositories.sessions.revokeSessionById(laptop.id)
		const again = await w.signIn()
		const afterwards = await w.claims((await w.enter(again.id)).cookie)
		const named = [laptop.id, phone.id, again.id, onLaptop.sid, onPhone.sid, afterwards.sid]
		expect(named).not.toContain(undefined)
		expect(new Set(named).size).toBe(named.length)
	})

	test("is absent from a person's own key and from a service, signed in or by its key", async () => {
		const w = await world()
		const key = async (principalId: string) => {
			const value = `px_${randomToken()}`
			await w.repositories.credentials.createCredential({ tokenHash: await hashToken(value), principalId, issuedBy: principalId, app: APP, grants: [] })
			const { result: minted } = await mintFromKey(w.f.services, TEST_SIGNING_ENV, { app: APP, key: value, requestId: uuidv7() })
			if (!minted.ok) throw new Error(`mint refused: ${minted.reason}`)
			return parseAccessClaims(decodeJwt(minted.token))
		}
		const service = (await w.repositories.principals.createService('reports')).id
		await w.repositories.grants.createGrant({ principalId: service, roleKey: 'staff', app: APP })
		const signedInService = await w.claims((await w.signIn(service)).cookie)
		for (const held of [await key(w.person), await key(service), signedInService]) {
			expect(held).not.toBeNull()
			expect(held).not.toHaveProperty('sid')
		}
		expect(signedInService.session).toBe(true)
	})

	test('signs nobody in: neither as the cookie, a bearer or a handoff code, and it is no digest of the cookie', async () => {
		const w = await world()
		const signedIn = await w.signIn()
		const entered = await w.enter(signedIn.id)
		const { sid } = await w.claims(entered.cookie)
		if (sid === undefined) throw new Error('the token names its session')
		for (const secret of [entered.cookie, entered.code, signedIn.cookie]) {
			expect(sid).not.toBe(secret)
			expect(sid).not.toBe(await hashToken(secret))
		}
		for (const id of [sid, signedIn.id]) {
			expect(await w.mint(id)).toBe('invalid_session')
			expect((await mintFromKey(w.f.services, TEST_SIGNING_ENV, { app: APP, key: id, requestId: uuidv7() })).result).toEqual({
				ok: false,
				reason: 'invalid_key',
			})
			expect(await resolveCaller(w.f.services, CALLER_ENV, { app: APP, credential: id, requestId: uuidv7() })).toMatchObject({ ok: false })
			const spent = await exchangeAuthCode(w.f.services, { app: APP, code: id, verifier: VERIFIER, requestId: uuidv7() })
			expect(spent.result).toEqual({ ok: false, reason: 'invalid_code' })
		}
	})
}

describe('the session a token names — SQLite', () => {
	identitySuite(() => ({ db: new TestSqlDatabase(createHarness().sqlite), dialect: 'sqlite' }))
})

let postgres: PostgresFixture | null = null

beforeAll(async () => {
	if (!hasPostgres) return
	postgres = await createPostgres('iam_session_identity', { max: 4 })
})

afterAll(async () => {
	await postgres?.close()
})

describe.skipIf(!hasPostgres)('the session a token names — Postgres', () => {
	identitySuite(() => {
		if (postgres === null) throw new Error('postgres backend not ready')
		return { db: postgres.db, dialect: 'postgres' }
	})
})
