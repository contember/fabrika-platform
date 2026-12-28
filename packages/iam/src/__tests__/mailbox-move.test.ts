// A person whose identity provider names another mailbox at a sign-in keeps their access and that sign-in, and loses what a
// move over SCIM ends too (ADR-0091): the other sessions, the pending password actions and the password login, which
// an administrator named by both addresses keeps. End to end through the OIDC callback, on SQLite and on Postgres when
// `FABRIKA_TEST_POSTGRES_URL` is set; `scim.test.ts` holds SCIM's.

import { SESSION_COOKIE } from '@fabrika/auth-core'
import type { SqlDatabase } from '@fabrika/platform'
import { Database } from 'bun:sqlite'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { handleAuth } from '../auth/routes'
import { SECOND_FACTOR_COOKIE } from '../auth/second-factor-challenge'
import { DataKeyring } from '../data-key'
import { createIamRepositories, createPostgresIamRepositories, type IamRepositories } from '../db'
import type { RequestContext } from '../env'
import { type IdTokenVerification, OidcClient } from '../oidc'
import type { PasswordHasher, StoredPasswordHash } from '../password-crypto'
import { hashToken } from '../secret'
import type { Services } from '../services'
import { generateRecoveryCodes, generateTotpSecret, recoveryCodeHash } from '../totp'
import { HARNESS_OIDC_METADATA, makeServicesFor, TEST_SIGNING_KEYS, TestSqlDatabase } from './helpers/harness'
import { allMigrations } from './helpers/migrations'
import { createPostgres, hasPostgres, type PostgresFixture, skipReason } from './helpers/postgres'

const ISSUER = 'https://iam.example.test'
const AUTH_ENV = { FABRIKA_IAM_SIGNING_KEYS: TEST_SIGNING_KEYS, ENVIRONMENT: 'stage' }
const PASSWORD = 'a valid long password'

/** A provider that signs in one subject under the address it is told, without the network. */
class Provider extends OidcClient {
	constructor(private readonly sub: string, public email: string) {
		super(
			{
				issuer: 'https://idp.test',
				clientId: 'client',
				clientSecret: 'secret',
				redirectUri: `${ISSUER}/auth/callback`,
				scopes: '',
				requireVerifiedEmail: true,
				requiredClaims: new Map(),
			},
			{ metadata: HARNESS_OIDC_METADATA },
		)
	}
	override async exchangeCode(): Promise<string | null> {
		return 'id-token'
	}
	override async verifyIdToken(): Promise<IdTokenVerification> {
		return { ok: true, identity: { sub: this.sub, email: this.email } }
	}
}

const hasher: PasswordHasher = {
	hash: (password: string): Promise<StoredPasswordHash> =>
		Promise.resolve({ algorithm: 'test', parameters: '{}', salt: 'salt', passwordHash: `hash:${password}` }),
	verify: (password: string, stored: StoredPasswordHash) => Promise.resolve({ valid: stored.passwordHash === `hash:${password}`, needsRehash: false }),
}

function cookie(response: Response, name: string): string | null {
	const header = response.headers.getSetCookie().find((value) => value.startsWith(`${name}=`))
	return header?.slice(name.length + 1).split(';')[0] ?? null
}

/** Sign in through the provider, as a browser does; returns the session's token. */
async function signIn(services: Services): Promise<string> {
	const answer = await arrive(services)
	const session = cookie(answer, SESSION_COOKIE)
	if (answer.status !== 302 || session === null) throw new Error(`the sign-in failed: ${answer.status}`)
	return session
}

/** What the callback answers a browser that comes from the provider. */
async function arrive(services: Services): Promise<Response> {
	const ctx = { waitUntil() {} }
	const start = await handleAuth(new Request(`${ISSUER}/auth/oidc/start`), services, AUTH_ENV, ctx)
	const state = new URL(start.headers.get('location') ?? '').searchParams.get('state')
	return handleAuth(
		new Request(`${ISSUER}/auth/callback?code=code&state=${state}`, {
			headers: { Cookie: `__Host-fabrika_oidc=${cookie(start, '__Host-fabrika_oidc')}` },
		}),
		services,
		AUTH_ENV,
		ctx,
	)
}

/** Post one of IAM's forms and wait for what it does after its answer; returns the session it opened, if any. */
async function post(services: Services, path: string, fields: Record<string, string>, challenge?: string): Promise<string | null> {
	const pending: Promise<unknown>[] = []
	const ctx: RequestContext = { waitUntil: (promise) => void pending.push(promise) }
	const response = await handleAuth(
		new Request(`${ISSUER}${path}`, {
			method: 'POST',
			headers: {
				Origin: ISSUER,
				'Sec-Fetch-Site': 'same-origin',
				'Content-Type': 'application/x-www-form-urlencoded',
				...(challenge === undefined ? {} : { Cookie: `${SECOND_FACTOR_COOKIE}=${challenge}` }),
			},
			body: new URLSearchParams(fields),
		}),
		services,
		AUTH_ENV,
		ctx,
	)
	await Promise.all(pending)
	return cookie(response, SESSION_COOKIE)
}

interface Engine {
	readonly db: SqlDatabase
	readonly repositories: IamRepositories
}

function sqliteEngine(): Engine {
	const sqlite = new Database(':memory:')
	sqlite.exec('PRAGMA foreign_keys = ON')
	sqlite.exec(allMigrations())
	const db = new TestSqlDatabase(sqlite)
	return { db, repositories: createIamRepositories(db) }
}

let postgres: PostgresFixture | null = null
let postgresEngine: Engine | null = null

beforeAll(async () => {
	if (!hasPostgres) return
	postgres = await createPostgres('mailbox_move', { max: 2 })
	postgresEngine = { db: postgres.db, repositories: createPostgresIamRepositories(postgres.db) }
})

afterAll(async () => {
	await postgres?.close()
})

const engines: [string, () => Engine | null, boolean][] = [
	['SQLite', () => sqliteEngine(), true],
	['Postgres', () => postgresEngine, hasPostgres],
]

let seq = 0

for (const [name, engineOf, available] of engines) {
	describe.skipIf(!available)(`a mailbox moved at an OIDC sign-in on ${name}${available ? '' : ` — ${skipReason}`}`, () => {
		/** A person signed in through the provider who also has a password, an open reset and a grant. */
		const person = async (options: { readonly named?: readonly string[]; readonly beside?: Engine } = {}) => {
			const engine = options.beside ?? engineOf()
			if (engine === null) throw new Error('no engine')
			const { db, repositories } = engine
			seq += 1
			const address = `person-${seq}-${Math.random().toString(36).slice(2, 8)}@contember.com`
			const moved = `moved-${address}`
			const provider = new Provider(`sub-${address}`, address)
			const iam = makeServicesFor(repositories, {
				issuer: ISSUER,
				environment: 'stage',
				authentication: { oidc: true, password: true },
				oidc: provider,
				passwordHasher: hasher,
				bootstrapAdmins: new Set(
					(options.named ?? ['nobody']).map((which) => which === 'old' ? address : which === 'new' ? moved : 'else@contember.com'),
				),
			})
			const session = await signIn(iam)
			const id = (await repositories.principals.getUserByEmail(address))?.id
			if (id === undefined) throw new Error('no principal')
			await repositories.passwords.enableEnrollment(id)
			await repositories.passwords.upsertCredential(id, await hasher.hash(PASSWORD))
			await repositories.passwords.issueActionToken({
				principalId: id,
				purpose: 'reset',
				tokenHash: await hashToken(`reset-${address}`),
				expiresAt: Math.floor(Date.now() / 1000) + 3600,
			})
			await repositories.grants.createGrant({ principalId: id, app: 'notes@prod', permissions: ['notes.read'] })
			const live = async (token: string) => (await repositories.sessions.getActiveSessionByHash(await hashToken(token))) !== null
			const state = async () => ({
				email: (await repositories.principals.getPrincipalById(id))?.email,
				password: (await repositories.passwords.getAccount(id))?.state,
				credential: (await repositories.passwords.getCredential(id)) !== null,
				reset: (await db.prepare('SELECT consumed_at FROM password_action_tokens WHERE token_hash = ?').bind(await hashToken(`reset-${address}`))
					.first<{ consumed_at: number | null }>())?.consumed_at === null,
				grants: (await repositories.grants.getActiveGrants(id)).length,
			})
			const refreshes = async () => {
				const { results } = await db.prepare(`SELECT metadata FROM audit_events WHERE action = 'iam.principal.refresh' AND resource_id = ? ORDER BY id`)
					.bind(id).all<{ metadata: string }>()
				return results.map((row): unknown => JSON.parse(row.metadata))
			}
			return { engine, id, address, moved, provider, iam, session, live, state, refreshes }
		}

		test('ends the other sessions, the open reset and the password; access and the sign-in itself stay', async () => {
			const p = await person()
			expect(await p.state()).toEqual({ email: p.address, password: 'enabled', credential: true, reset: true, grants: 1 })

			p.provider.email = p.moved
			const current = await signIn(p.iam)

			expect(await p.state()).toEqual({ email: p.moved, password: 'disabled', credential: false, reset: false, grants: 1 })
			expect(await p.live(p.session)).toBe(false)
			expect(await p.live(current)).toBe(true)
			expect(await post(p.iam, '/auth/login', { email: p.moved, password: PASSWORD })).toBeNull()
			expect(await p.refreshes()).toEqual([{ mailboxMoved: true }])

			// The next sign-in under the same address moves nothing, so it ends nothing.
			await signIn(p.iam)
			expect(await p.live(current)).toBe(true)
			expect(await p.refreshes()).toHaveLength(1)
		})

		test('ends a sign-in that waits for its second factor, and the one that moved the mailbox goes on', async () => {
			const p = await person()
			const { secondFactors } = p.engine.repositories
			const [first = '', second = ''] = generateRecoveryCodes()
			const sealed = await new DataKeyring([crypto.getRandomValues(new Uint8Array(new ArrayBuffer(32)))]).seal(p.id, generateTotpSecret())
			await secondFactors.begin(p.id, sealed)
			await secondFactors.confirm({
				principalId: p.id,
				ciphertext: sealed.ciphertext,
				step: 0,
				recoveryCodeHashes: [await recoveryCodeHash(p.id, first), await recoveryCodeHash(p.id, second)],
			}, {
				requestId: 'seed',
				principalId: p.id,
				principalLabel: p.id,
				app: 'propustka',
				action: 'iam.second_factor.enrol',
				resourceType: 'principal',
			})
			const waiting = async () => cookie(await arrive(p.iam), SECOND_FACTOR_COOKIE) ?? ''
			const before = await waiting()
			p.provider.email = p.moved
			const moving = await waiting()

			expect(await post(p.iam, '/auth/second-factor', { code: first }, before)).toBeNull()
			expect((await secondFactors.status(p.id)).recoveryCodesLeft).toBe(2)
			expect(await post(p.iam, '/auth/second-factor', { code: first }, moving)).not.toBeNull()
		})

		test('another spelling of the same mailbox ends nothing', async () => {
			const p = await person()
			p.provider.email = p.address.toUpperCase()
			await signIn(p.iam)
			expect(await p.state()).toEqual({ email: p.address, password: 'enabled', credential: true, reset: true, grants: 1 })
			expect(await p.live(p.session)).toBe(true)
			expect(await p.refreshes()).toEqual([{ mailboxMoved: false }])
		})

		test("another person's mailbox moves nothing and ends nothing", async () => {
			const p = await person()
			const holder = await person({ beside: p.engine })
			p.provider.email = holder.address
			const current = await signIn(p.iam)
			expect(await p.state()).toEqual({ email: p.address, password: 'enabled', credential: true, reset: true, grants: 1 })
			expect(await holder.state()).toMatchObject({ email: holder.address, password: 'enabled' })
			expect(await p.live(p.session)).toBe(true)
			expect(await p.live(current)).toBe(true)
			expect(await p.refreshes()).toEqual([])
		})

		test('of two sign-ins that read the old mailbox, the second keeps the session of the first', async () => {
			const p = await person()
			p.provider.email = p.moved
			const first = await signIn(p.iam)
			await p.engine.repositories.principals.refreshUserLabel(p.id, p.moved.toUpperCase(), {
				requestId: 'second',
				principalId: p.id,
				principalLabel: p.id,
				app: 'propustka',
				action: 'iam.principal.refresh',
				resourceType: 'principal',
				resourceId: p.id,
				metadata: {},
			})
			expect(await p.live(first)).toBe(true)
			expect(await p.refreshes()).toHaveLength(2)
		})

		test('an administrator named by both addresses keeps the password, and loses the other sessions and the open reset', async () => {
			const p = await person({ named: ['old', 'new'] })
			p.provider.email = p.moved.toUpperCase()
			const current = await signIn(p.iam)
			expect(await p.state()).toEqual({ email: p.moved, password: 'enabled', credential: true, reset: false, grants: 1 })
			expect(await p.live(p.session)).toBe(false)
			expect(await p.live(current)).toBe(true)
			expect(await post(p.iam, '/auth/login', { email: p.moved, password: PASSWORD })).not.toBeNull()
			expect(await p.refreshes()).toEqual([{ mailboxMoved: true }])
		})

		test('the password stays only when the stored mailbox is the one the sign-in read', async () => {
			const p = await person()
			const { principals, passwords } = p.engine.repositories
			await principals.refreshUserLabel(p.id, `elsewhere-${p.address}`)
			await passwords.upsertCredential(p.id, await hasher.hash(PASSWORD))
			await principals.refreshUserLabel(p.id, p.moved, undefined, p.address)
			expect(await p.state()).toMatchObject({ email: p.moved, password: 'disabled', credential: false })
		})

		for (const only of ['old', 'new']) {
			test(`an administrator named by the ${only} address only loses the password like everyone else`, async () => {
				const p = await person({ named: [only] })
				p.provider.email = p.moved
				const current = await signIn(p.iam)
				expect(await p.state()).toEqual({ email: p.moved, password: 'disabled', credential: false, reset: false, grants: 1 })
				expect(await p.live(p.session)).toBe(false)
				expect(await p.live(current)).toBe(true)
				expect(await post(p.iam, '/auth/login', { email: p.moved, password: PASSWORD })).toBeNull()
			})
		}
	})
}
