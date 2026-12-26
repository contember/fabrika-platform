// A person whose identity provider names another mailbox at a sign-in keeps their access and that sign-in, and loses what a
// move over SCIM ends too (ADR-0091): the other sessions, the pending password actions and the password login. End to end
// through the OIDC callback, on SQLite and on Postgres when `FABRIKA_TEST_POSTGRES_URL` is set; `scim.test.ts` holds SCIM's.

import { SESSION_COOKIE } from '@fabrika/auth-core'
import type { EmailDeliveryResult, EmailMessage, EmailSender } from '@fabrika/email'
import type { SqlDatabase } from '@fabrika/platform'
import { unusedDatabase } from '@fabrika/platform/testing'
import { Database } from 'bun:sqlite'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createIamApp } from '../app'
import { handleAuth } from '../auth/routes'
import { createIamRepositories, createPostgresIamRepositories, type IamRepositories } from '../db'
import type { Env, RequestContext } from '../env'
import { prop } from '../json'
import { BUN_PASSWORD_HASHING } from '../node/password-hashing'
import { type IdTokenVerification, OidcClient } from '../oidc'
import type { PasswordHasher, StoredPasswordHash } from '../password-crypto'
import { hashToken } from '../secret'
import type { Services } from '../services'
import { HARNESS_OIDC_METADATA, makeServicesFor, TEST_SIGNING_KEYS, TestSqlDatabase } from './helpers/harness'
import { allMigrations } from './helpers/migrations'
import { createPostgres, hasPostgres, type PostgresFixture, skipReason } from './helpers/postgres'

const ISSUER = 'https://iam.example.test'
const AUTH_ENV = { FABRIKA_IAM_SIGNING_KEYS: TEST_SIGNING_KEYS, ENVIRONMENT: 'stage' }
const PASSWORD = 'a valid long password'
const PROVISIONING_KEY = 'px_provisioning-mailbox-move'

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

class CapturingEmail implements EmailSender {
	readonly capabilities = { idempotent: true, confirmation: 'sync', maxBatch: 1 } satisfies EmailSender['capabilities']
	readonly messages: EmailMessage[] = []
	async send(message: EmailMessage): Promise<EmailDeliveryResult> {
		this.messages.push(message)
		return { status: 'accepted', provider: 'test', messageId: `message-${this.messages.length}` }
	}
}

function cookie(response: Response, name: string): string | null {
	const header = response.headers.getSetCookie().find((value) => value.startsWith(`${name}=`))
	return header?.slice(name.length + 1).split(';')[0] ?? null
}

/** Sign in through the provider, as a browser does; returns the session's token. */
async function signIn(services: Services): Promise<string> {
	const ctx = { waitUntil() {} }
	const start = await handleAuth(new Request(`${ISSUER}/auth/oidc/start`), services, AUTH_ENV, ctx)
	const state = new URL(start.headers.get('location') ?? '').searchParams.get('state')
	const callback = await handleAuth(
		new Request(`${ISSUER}/auth/callback?code=code&state=${state}`, {
			headers: { Cookie: `__Host-fabrika_oidc=${cookie(start, '__Host-fabrika_oidc')}` },
		}),
		services,
		AUTH_ENV,
		ctx,
	)
	const session = cookie(callback, SESSION_COOKIE)
	if (callback.status !== 302 || session === null) throw new Error(`the sign-in failed: ${callback.status}`)
	return session
}

/** Post one of IAM's forms and wait for what it does after its answer; returns the session it opened, if any. */
async function post(services: Services, path: string, fields: Record<string, string>): Promise<string | null> {
	const pending: Promise<unknown>[] = []
	const ctx: RequestContext = { waitUntil: (promise) => void pending.push(promise) }
	const response = await handleAuth(
		new Request(`${ISSUER}${path}`, {
			method: 'POST',
			headers: { Origin: ISSUER, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/x-www-form-urlencoded' },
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
		const person = async (options: { readonly named?: boolean; readonly beside?: Engine } = {}) => {
			const engine = options.beside ?? engineOf()
			if (engine === null) throw new Error('no engine')
			const { db, repositories } = engine
			seq += 1
			const address = `person-${seq}-${Math.random().toString(36).slice(2, 8)}@contember.com`
			const moved = `moved-${address}`
			const provider = new Provider(`sub-${address}`, address)
			const email = new CapturingEmail()
			const services = (oidc: boolean) =>
				makeServicesFor(repositories, {
					issuer: ISSUER,
					environment: 'stage',
					authentication: { oidc, password: true },
					oidc: provider,
					passwordHasher: hasher,
					email,
					bootstrapAdmins: new Set(options.named === true ? [address, moved] : []),
				})
			const iam = services(true)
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
			return { engine, id, address, moved, provider, email, services, iam, session, live, state, refreshes }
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

		test('an administrator named in the settings signs in with a password again only after a new enrollment', async () => {
			const p = await person({ named: true })
			expect(await post(p.iam, '/auth/login', { email: p.address, password: PASSWORD })).not.toBeNull()
			p.provider.email = p.moved
			await signIn(p.iam)

			// Recovery sends nothing, not even with single sign-on switched off.
			for (const services of [p.iam, p.services(false)]) {
				expect(await post(services, '/auth/login', { email: p.moved, password: PASSWORD })).toBeNull()
				await post(services, '/auth/forgot-password', { email: p.moved })
			}
			expect(p.email.messages).toHaveLength(0)

			// The provisioning key issues the enrollment without anybody signed in. The first sign-in was before this second.
			await p.engine.db.prepare('UPDATE principals SET activated_at = activated_at - 60 WHERE id = ?').bind(p.id).run()
			const env: Env = {
				DB: unusedDatabase,
				REPOSITORIES: p.engine.repositories,
				PASSWORD_HASHING: BUN_PASSWORD_HASHING,
				HUMAN_EMAIL_DOMAINS: '[]',
				HUMAN_EMAILS: '[]',
				IAM_BOOTSTRAP_ADMINS: JSON.stringify([p.address, p.moved]),
				ENVIRONMENT: 'stage',
				PASSWORD_ENABLED: 'true',
				ISSUER,
				FABRIKA_IAM_SIGNING_KEYS: TEST_SIGNING_KEYS,
				FABRIKA_IAM_PROVISIONING_KEY: PROVISIONING_KEY,
				OIDC_ISSUER: 'https://idp.test',
				OIDC_CLIENT_ID: 'client',
				OIDC_CLIENT_SECRET: 'secret',
				OIDC_SCOPES: '',
				OIDC_REQUIRE_VERIFIED_EMAIL: 'true',
			}
			const issued = await createIamApp().fetch(
				new Request(`${ISSUER}/admin/rpc`, {
					method: 'POST',
					headers: { 'content-type': 'application/json', authorization: `Bearer ${PROVISIONING_KEY}` },
					body: JSON.stringify({ method: 'passwords.issueEnrollment', input: { principalId: p.id } }),
				}),
				env,
				{ waitUntil() {} },
			)
			const url = prop(prop(await issued.json(), 'result'), 'url')
			if (typeof url !== 'string') throw new Error('no enrollment link')
			const token = new URLSearchParams(new URL(url).hash.slice(1)).get('token') ?? ''
			expect(await post(p.iam, '/auth/password/enroll', { token, password: 'another valid long password' })).not.toBeNull()
			expect(await post(p.iam, '/auth/login', { email: p.moved, password: 'another valid long password' })).not.toBeNull()
		})
	})
}
