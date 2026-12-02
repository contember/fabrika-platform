// A mint reads the database in ONE call: every read its decision needs travels in one batch, which on D1 is one round
// trip where reads one after another cost one each (ADR-0022, `MintReadRepository`). Each case also pins the mint's
// outcome, so a batch that answered the wrong rows fails here too. The suite runs on SQLite and, when
// FABRIKA_TEST_POSTGRES_URL is set, on Postgres.

import { type AppSchema, parseAccessClaims, type Scope } from '@fabrika/auth-core'
import { type SqlDatabase, type SqlQueryResult, type SqlRunResult, type SqlStatement, uuidv7 } from '@fabrika/platform'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { decodeJwt } from 'jose'
import { createIamRepositories, type SqlDialect } from '../db'
import { issueLink } from '../membership'
import { randomToken } from '../oidc'
import { hashToken } from '../secret'
import { mintFromKey, mintToken } from '../tokens'
import { createHarness, TEST_SIGNING_ENV, TestSqlDatabase } from './helpers/harness'
import { APP, CALLER_ENV, membershipFixture, NOTES_SCHEMA } from './helpers/membership'
import { createPostgres, hasPostgres, type PostgresFixture, skipReason } from './helpers/postgres'

if (!hasPostgres) {
	console.warn(`mint-reads.test.ts: the Postgres half ${skipReason}`)
}

/** Counts every call that reaches the database: a statement run alone, or a batch. */
class RecordingDatabase implements SqlDatabase {
	calls = 0

	constructor(private readonly inner: SqlDatabase) {}

	prepare(sql: string): SqlStatement {
		return new RecordingStatement(this, this.inner.prepare(sql))
	}

	batch<T = Record<string, unknown>>(statements: SqlStatement[]): Promise<SqlQueryResult<T>[]> {
		this.calls += 1
		return this.inner.batch<T>(statements.map((statement) => {
			if (!(statement instanceof RecordingStatement)) throw new Error('a statement of another database')
			return statement.inner
		}))
	}
}

class RecordingStatement implements SqlStatement {
	constructor(private readonly db: RecordingDatabase, readonly inner: SqlStatement) {}

	bind(...values: unknown[]): SqlStatement {
		return new RecordingStatement(this.db, this.inner.bind(...values))
	}

	first<T = Record<string, unknown>>(): Promise<T | null> {
		this.db.calls += 1
		return this.inner.first<T>()
	}

	all<T = Record<string, unknown>>(): Promise<SqlQueryResult<T>> {
		this.db.calls += 1
		return this.inner.all<T>()
	}

	run(): Promise<SqlRunResult> {
		this.db.calls += 1
		return this.inner.run()
	}
}

const SCHEMA: AppSchema = {
	...NOTES_SCHEMA,
	workloads: [{ kind: 'job', name: 'intake', actions: ['notes.read', 'notes.share'], issues: 'shared' }],
}

const CHAIN: Scope[] = [{ type: 'note', value: 'n1' }, { type: 'workspace', value: 'w1' }]

function now(): number {
	return Math.floor(Date.now() / 1000)
}

function mintReadsSuite(backend: () => { db: SqlDatabase; dialect: SqlDialect }): void {
	async function world() {
		const { db, dialect } = backend()
		const recording = new RecordingDatabase(db)
		const repositories = createIamRepositories(recording, {}, dialect)
		const f = await membershipFixture(repositories)
		const reconciled = await f.putSchema(SCHEMA)
		if (reconciled.status !== 200) throw new Error(`schema refused: ${await reconciled.text()}`)
		const user = async (roleKey: string | null, app: string | null = APP) => {
			const principal = await repositories.principals.createUser(uuidv7(), `${uuidv7()}@example.test`)
			if (roleKey !== null) await repositories.grants.createGrant({ principalId: principal.id, roleKey, app })
			return principal.id
		}
		const key = async (input: { principalId: string | null; issuedBy: string; app?: string | null; grants?: string[] }) => {
			const value = `px_${randomToken()}`
			const id = await repositories.credentials.createCredential({
				tokenHash: await hashToken(value),
				principalId: input.principalId,
				issuedBy: input.issuedBy,
				app: input.app === undefined ? APP : input.app,
				grants: (input.grants ?? []).map((action) => ({ action })),
			})
			return { value, id }
		}
		const session = async (principalId: string, terminal?: { terminalId: string; generation: number }) => {
			const value = randomToken()
			await repositories.sessions.createSession({
				tokenHash: await hashToken(value),
				principalId,
				authenticationMethod: terminal === undefined ? 'oidc' : 'terminal_assertion',
				...(terminal === undefined
					? { idpSub: uuidv7() }
					: { terminal: { terminalId: terminal.terminalId, assertedBy: APP }, terminalGeneration: terminal.generation }),
				expiresAt: now() + 3600,
			})
			return value
		}
		/** What `work` answers, and how many database calls it made. */
		const counted = async <T>(work: () => Promise<T>): Promise<{ value: T; calls: number }> => {
			recording.calls = 0
			const value = await work()
			return { value, calls: recording.calls }
		}
		const fromKey = (value: string, app = APP) => counted(() => mintFromKey(f.services, TEST_SIGNING_ENV, { app, key: value, requestId: uuidv7() }))
		const fromSession = (value: string, app = APP) =>
			counted(() => mintToken(f.services, TEST_SIGNING_ENV, { app, session: value, requestId: uuidv7() }))
		return { f, db, repositories, user, key, session, fromKey, fromSession }
	}

	function claimsOf(result: { ok: true; token: string } | { ok: false; reason: string }) {
		if (!result.ok) throw new Error(`mint refused: ${result.reason}`)
		return parseAccessClaims(decodeJwt(result.token))
	}

	test("a person's own key mints in one call", async () => {
		const w = await world()
		const person = await w.user('staff')
		const own = await w.key({ principalId: person, issuedBy: person })
		const { value, calls } = await w.fromKey(own.value)
		expect(claimsOf(value.result)?.perms.map((entry) => entry.action).sort()).toEqual(['notes.admin', 'notes.read', 'notes.share', 'notes.write'])
		expect(calls).toBe(1)
	})

	test("a service's key an installation administrator issued mints in one call, as the administrator still covers it", async () => {
		const w = await world()
		const administrator = await w.user('admin', null)
		const service = (await w.repositories.principals.createService('ci')).id
		await w.repositories.grants.createGrant({ principalId: service, roleKey: 'staff', app: APP })
		const issued = await w.key({ principalId: service, issuedBy: administrator })
		const minted = await w.fromKey(issued.value)
		expect(claimsOf(minted.value.result)?.perms.map((entry) => entry.action).sort()).toEqual([
			'notes.admin',
			'notes.read',
			'notes.share',
			'notes.write',
		])
		expect(minted.calls).toBe(1)

		await w.repositories.principals.disablePrincipal(administrator)
		const refused = await w.fromKey(issued.value)
		expect(refused.value.result).toEqual({ ok: false, reason: 'invalid_key' })
		expect(refused.calls).toBe(1)
	})

	test('a key another principal issued carries what its issuer still covers at the app, in one call', async () => {
		const w = await world()
		const issuer = await w.user('support')
		const service = (await w.repositories.principals.createService('reports')).id
		await w.repositories.grants.createGrant({ principalId: service, roleKey: 'staff', app: APP })
		const issued = await w.key({ principalId: service, issuedBy: issuer })
		const { value, calls } = await w.fromKey(issued.value)
		expect(claimsOf(value.result)?.perms.map((entry) => entry.action).sort()).toEqual(['notes.admin', 'notes.read'])
		expect(calls).toBe(1)
	})

	test('a person holding the built-in admin at a contract application mints its catalog in one call', async () => {
		const w = await world()
		const person = await w.user('admin')
		const own = await w.key({ principalId: person, issuedBy: person })
		const fromKey = await w.fromKey(own.value)
		expect(claimsOf(fromKey.value.result)?.perms.map((entry) => entry.action)).toContain('notes.publish')
		expect(fromKey.calls).toBe(1)
		const fromSession = await w.fromSession(await w.session(person))
		expect(claimsOf(fromSession.value.result)?.perms.map((entry) => entry.action)).toContain('notes.publish')
		expect(fromSession.calls).toBe(1)
	})

	test('an anonymous key mints in one call while its issuer holds what it delegated, and is refused in one call after', async () => {
		const w = await world()
		const issuer = await w.user('staff')
		const anonymous = await w.key({ principalId: null, issuedBy: issuer, grants: ['notes.read'] })
		const minted = await w.fromKey(anonymous.value)
		expect(claimsOf(minted.value.result)?.perms).toEqual([{ action: 'notes.read', scope: null, source: 'grant' }])
		expect(minted.calls).toBe(1)

		await w.repositories.principals.disablePrincipal(issuer)
		const refused = await w.fromKey(anonymous.value)
		expect(refused.value.result).toEqual({ ok: false, reason: 'invalid_key' })
		expect(refused.calls).toBe(1)
	})

	test("a job's key and the share link it issued each mint in one call", async () => {
		const w = await world()
		const job = await w.f.workload('job', 'intake')
		const jobToken = await w.fromKey(job.key)
		expect(claimsOf(jobToken.value.result)).toMatchObject({ ptype: 'job', workload: 'intake' })
		expect(jobToken.calls).toBe(1)

		const issued = await issueLink(w.f.services, CALLER_ENV, w.f.ctx, {
			app: APP,
			credential: job.key,
			requestId: uuidv7(),
			mount: 'shared',
			chain: CHAIN,
			days: 7,
		})
		if (!issued.ok) throw new Error(`expected a link: ${issued.reason}`)
		const link = await w.fromKey(issued.key)
		const claims = claimsOf(link.value.result)
		expect(claims?.link).toEqual({ mount: 'shared', chain: CHAIN })
		expect(claims?.perms).toEqual([{ action: 'notes.read', scope: { type: 'note', value: 'n1' }, source: 'grant' }])
		expect(link.calls).toBe(1)
	})

	test('every refusal of a key is decided in one call, with the reason it had before', async () => {
		const w = await world()
		const person = await w.user('staff')
		const unknown = await w.fromKey(`px_${randomToken()}`)
		expect(unknown.value).toEqual({ result: { ok: false, reason: 'invalid_key' }, principalId: null, credentialId: null })
		expect(unknown.calls).toBe(1)

		const elsewhere = await w.key({ principalId: person, issuedBy: person, app: 'other@prod' })
		const wrongApp = await w.fromKey(elsewhere.value)
		expect(wrongApp.value).toEqual({ result: { ok: false, reason: 'invalid_key' }, principalId: person, credentialId: elsewhere.id })
		expect(wrongApp.calls).toBe(1)

		const revoked = await w.key({ principalId: person, issuedBy: person })
		await w.repositories.credentials.revokeCredential(revoked.id)
		const afterRevoke = await w.fromKey(revoked.value)
		expect(afterRevoke.value.result).toEqual({ ok: false, reason: 'invalid_key' })
		expect(afterRevoke.calls).toBe(1)

		const own = await w.key({ principalId: person, issuedBy: person })
		await w.repositories.principals.disablePrincipal(person)
		const disabled = await w.fromKey(own.value)
		expect(disabled.value).toEqual({ result: { ok: false, reason: 'disabled' }, principalId: person, credentialId: own.id })
		expect(disabled.calls).toBe(1)
	})

	test("a person's session mints in one call, and a revoked one is refused in one call naming its principal", async () => {
		const w = await world()
		const person = await w.user('staff')
		const value = await w.session(person)
		const minted = await w.fromSession(value)
		expect(claimsOf(minted.value.result)).toMatchObject({ sub: person, session: true })
		expect(minted.calls).toBe(1)

		await w.repositories.sessions.revokeSessionByHash(await hashToken(value))
		const refused = await w.fromSession(value)
		expect(refused.value).toEqual({ result: { ok: false, reason: 'invalid_session' }, principalId: person, terminal: null })
		expect(refused.calls).toBe(1)

		const unknown = await w.fromSession(randomToken())
		expect(unknown.value).toEqual({ result: { ok: false, reason: 'invalid_session' }, principalId: null, terminal: null })
		expect(unknown.calls).toBe(1)
	})

	test('a session of a disabled person is refused in one call', async () => {
		const w = await world()
		const person = await w.user('staff')
		const value = await w.session(person)
		await w.repositories.principals.disablePrincipal(person)
		const refused = await w.fromSession(value)
		expect(refused.value.result).toEqual({ ok: false, reason: 'disabled' })
		expect(refused.calls).toBe(1)
	})

	test('a session asserted at a terminal mints (person ∩ ceiling) ∪ terminal in one call', async () => {
		const w = await world()
		const person = await w.user('staff')
		const terminalId = uuidv7()
		await w.repositories.audit.commit([
			w.repositories.principals.createServiceStatement(terminalId, 'Entrance'),
			w.repositories.terminals.enrolStatement({
				principalId: terminalId,
				label: 'Entrance',
				enrolledBy: person,
				tokenHash: await hashToken(randomToken()),
				sessionTtl: 300,
			}),
		])
		await w.repositories.grants.createGrant({ principalId: terminalId, permissions: ['notes.publish'], app: APP })
		await w.repositories.terminals.setProfile(terminalId, { label: 'Entrance', sessionTtl: 300, asserters: [{ app: APP, ceiling: ['notes.read'] }] })
		await w.db.prepare('DELETE FROM app_terminals WHERE app = ?').bind(APP).run()
		await w.db.prepare("INSERT INTO app_terminals (app, identify) VALUES (?, '/identify')").bind(APP).run()
		const generation = (await w.repositories.terminals.getById(terminalId))?.generation ?? -1

		const minted = await w.fromSession(await w.session(person, { terminalId, generation }))
		const claims = claimsOf(minted.value.result)
		expect(claims?.terminal).toEqual({ id: terminalId, label: 'Entrance' })
		expect(claims?.perms.map((entry) => `${entry.action}:${entry.source}`).sort()).toEqual(['notes.publish:terminal', 'notes.read:grant'])
		expect(minted.calls).toBe(1)
	})
}

describe('a mint reads in one call — SQLite', () => {
	mintReadsSuite(() => ({ db: new TestSqlDatabase(createHarness().sqlite), dialect: 'sqlite' }))
})

let postgres: PostgresFixture | null = null

beforeAll(async () => {
	if (!hasPostgres) return
	postgres = await createPostgres('iam_mint_reads', { max: 4 })
})

afterAll(async () => {
	await postgres?.close()
})

describe.skipIf(!hasPostgres)('a mint reads in one call — Postgres', () => {
	mintReadsSuite(() => {
		if (postgres === null) throw new Error('postgres backend not ready')
		return { db: postgres.db, dialect: 'postgres' }
	})
})
