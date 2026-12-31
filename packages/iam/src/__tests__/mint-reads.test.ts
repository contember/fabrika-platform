// On D1 a mint reads the database in ONE call: every read its decision needs travels in one batch, one round trip where
// reads one after another cost one each (`MintReadRepository`). Each case also pins the mint's outcome, so a batch that
// answered the wrong rows fails here too. The admission of an administrator's token (`resolveAdmin`) reads the same way,
// and is held to the answer of reads made one after another. The suite runs on SQLite, which stands in for D1, and, when
// FABRIKA_TEST_POSTGRES_URL is set, on Postgres, where a mint sends no batch and reads as it goes.

import { type AppSchema, parseAccessClaims, type Scope } from '@fabrika/auth-core'
import { IAM_APP_ID } from '@fabrika/iam-contract'
import { type SqlDatabase, type SqlQueryResult, type SqlRunResult, type SqlStatement, uuidv7 } from '@fabrika/platform'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { decodeJwt } from 'jose'
import { type AdminResolution, resolveAdmin } from '../admin/router'
import { createIamRepositories, MintReadRepository, MintSnapshot, type SqlDialect } from '../db'
import { issueLink } from '../membership'
import { randomToken } from '../oidc'
import { hashToken } from '../secret'
import { mintFromKey, mintToken } from '../tokens'
import {
	adminTokenFor,
	type AdminTokenOptions,
	CONSOLE_APP,
	createHarness,
	makeServicesFor,
	TEST_SIGNING_ENV,
	TestSqlDatabase,
} from './helpers/harness'
import { APP, CALLER_ENV, membershipFixture, NOTES_SCHEMA, ORIGIN } from './helpers/membership'
import { createPostgres, hasPostgres, type PostgresFixture, skipReason } from './helpers/postgres'

if (!hasPostgres) {
	console.warn(`mint-reads.test.ts: the Postgres half ${skipReason}`)
}

/** Counts every call that reaches the database, a statement run alone or a batch, and the batches among them. */
class RecordingDatabase implements SqlDatabase {
	calls = 0
	batches = 0

	constructor(private readonly inner: SqlDatabase) {}

	prepare(sql: string): SqlStatement {
		return new RecordingStatement(this, this.inner.prepare(sql))
	}

	batch<T = Record<string, unknown>>(statements: SqlStatement[]): Promise<SqlQueryResult<T>[]> {
		this.calls += 1
		this.batches += 1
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
		/** What `work` answers, and the database calls it made. */
		const counted = async <T>(work: () => Promise<T>): Promise<{ value: T; calls: number; batches: number }> => {
			recording.calls = 0
			recording.batches = 0
			const value = await work()
			return { value, calls: recording.calls, batches: recording.batches }
		}
		/** One batch and nothing else on D1; no batch on Postgres, which gains nothing from one. */
		const expectReads = (counted: { calls: number; batches: number }): void => {
			if (dialect === 'postgres') {
				expect(counted.batches).toBe(0)
			} else {
				expect({ calls: counted.calls, batches: counted.batches }).toEqual({ calls: 1, batches: 1 })
			}
		}
		const fromKey = (value: string, app = APP) => counted(() => mintFromKey(f.services, TEST_SIGNING_ENV, { app, key: value, requestId: uuidv7() }))
		const fromSession = (value: string, app = APP) =>
			counted(() => mintToken(f.services, TEST_SIGNING_ENV, { app, session: value, requestId: uuidv7() }))
		return { f, db, recording, repositories, user, key, session, counted, fromKey, fromSession, expectReads }
	}

	function claimsOf(result: { ok: true; token: string } | { ok: false; reason: string }) {
		if (!result.ok) throw new Error(`mint refused: ${result.reason}`)
		return parseAccessClaims(decodeJwt(result.token))
	}

	test("a person's own key mints in one D1 call", async () => {
		const w = await world()
		const person = await w.user('staff')
		const own = await w.key({ principalId: person, issuedBy: person })
		const minted = await w.fromKey(own.value)
		expect(claimsOf(minted.value.result)?.perms.map((entry) => entry.action).sort()).toEqual([
			'notes.admin',
			'notes.read',
			'notes.share',
			'notes.write',
		])
		w.expectReads(minted)
	})

	test("a service's key an installation administrator issued mints in one D1 call, as the administrator still covers it", async () => {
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
		w.expectReads(minted)

		await w.repositories.principals.disablePrincipal(administrator)
		const refused = await w.fromKey(issued.value)
		expect(refused.value.result).toEqual({ ok: false, reason: 'invalid_key' })
		w.expectReads(refused)
	})

	test('a key another principal issued carries what its issuer still covers at the app, in one D1 call', async () => {
		const w = await world()
		const issuer = await w.user('support')
		const service = (await w.repositories.principals.createService('reports')).id
		await w.repositories.grants.createGrant({ principalId: service, roleKey: 'staff', app: APP })
		const issued = await w.key({ principalId: service, issuedBy: issuer })
		const minted = await w.fromKey(issued.value)
		expect(claimsOf(minted.value.result)?.perms.map((entry) => entry.action).sort()).toEqual(['notes.admin', 'notes.read'])
		w.expectReads(minted)
	})

	test('a person holding the built-in admin at a contract application mints its catalog in one D1 call', async () => {
		const w = await world()
		const person = await w.user('admin')
		const own = await w.key({ principalId: person, issuedBy: person })
		const fromKey = await w.fromKey(own.value)
		expect(claimsOf(fromKey.value.result)?.perms.map((entry) => entry.action)).toContain('notes.publish')
		w.expectReads(fromKey)
		const fromSession = await w.fromSession(await w.session(person))
		expect(claimsOf(fromSession.value.result)?.perms.map((entry) => entry.action)).toContain('notes.publish')
		w.expectReads(fromSession)
	})

	test('an anonymous key mints in one D1 call while its issuer holds what it delegated, and is refused in one D1 call after', async () => {
		const w = await world()
		const issuer = await w.user('staff')
		const anonymous = await w.key({ principalId: null, issuedBy: issuer, grants: ['notes.read'] })
		const minted = await w.fromKey(anonymous.value)
		expect(claimsOf(minted.value.result)?.perms).toEqual([{ action: 'notes.read', scope: null, source: 'grant' }])
		w.expectReads(minted)

		await w.repositories.principals.disablePrincipal(issuer)
		const refused = await w.fromKey(anonymous.value)
		expect(refused.value.result).toEqual({ ok: false, reason: 'invalid_key' })
		w.expectReads(refused)
	})

	test("a job's key and the share link it issued each mint in one D1 call", async () => {
		const w = await world()
		const job = await w.f.workload('job', 'intake')
		const jobToken = await w.fromKey(job.key)
		expect(claimsOf(jobToken.value.result)).toMatchObject({ ptype: 'job', workload: 'intake' })
		w.expectReads(jobToken)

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
		w.expectReads(link)
	})

	test('every refusal of a key is decided in one D1 call, with the reason it had before', async () => {
		const w = await world()
		const person = await w.user('staff')
		const unknown = await w.fromKey(`px_${randomToken()}`)
		expect(unknown.value).toEqual({ result: { ok: false, reason: 'invalid_key' }, principalId: null, credentialId: null })
		w.expectReads(unknown)

		const elsewhere = await w.key({ principalId: person, issuedBy: person, app: 'other@prod' })
		const wrongApp = await w.fromKey(elsewhere.value)
		expect(wrongApp.value).toEqual({ result: { ok: false, reason: 'invalid_key' }, principalId: person, credentialId: elsewhere.id })
		w.expectReads(wrongApp)

		const revoked = await w.key({ principalId: person, issuedBy: person })
		await w.repositories.credentials.revokeCredential(revoked.id)
		const afterRevoke = await w.fromKey(revoked.value)
		expect(afterRevoke.value.result).toEqual({ ok: false, reason: 'invalid_key' })
		w.expectReads(afterRevoke)

		const own = await w.key({ principalId: person, issuedBy: person })
		await w.repositories.principals.disablePrincipal(person)
		const disabled = await w.fromKey(own.value)
		expect(disabled.value).toEqual({ result: { ok: false, reason: 'disabled' }, principalId: person, credentialId: own.id })
		w.expectReads(disabled)
	})

	test("a person's session mints in one D1 call, and a revoked one is refused in one D1 call naming its principal", async () => {
		const w = await world()
		const person = await w.user('staff')
		const value = await w.session(person)
		const minted = await w.fromSession(value)
		expect(claimsOf(minted.value.result)).toMatchObject({ sub: person, session: true })
		w.expectReads(minted)
		// How long the reads took goes to the proxy beside the token, as a whole number, and never into the token.
		const databaseMs = minted.value.result.ok ? minted.value.result.databaseMs : undefined
		expect(Number.isInteger(databaseMs)).toBe(true)
		expect(databaseMs).toBeGreaterThanOrEqual(0)
		expect(claimsOf(minted.value.result)).not.toHaveProperty('databaseMs')

		await w.repositories.sessions.revokeSessionByHash(await hashToken(value))
		const refused = await w.fromSession(value)
		expect(refused.value).toEqual({ result: { ok: false, reason: 'invalid_session' }, principalId: person, terminal: null })
		w.expectReads(refused)

		const unknown = await w.fromSession(randomToken())
		expect(unknown.value).toEqual({ result: { ok: false, reason: 'invalid_session' }, principalId: null, terminal: null })
		w.expectReads(unknown)
	})

	test('a sign-in by mail mints in one D1 call, and moves its end after the answer', async () => {
		const w = await world()
		const services = {
			...w.f.services,
			config: {
				...w.f.services.config,
				authentication: { ...w.f.services.config.authentication, email: { enabled: true, audience: 'everyone', sessionSeconds: 90 * 86_400 } },
			},
		} as const
		const person = await w.user('staff')
		await w.db.prepare('UPDATE principals SET email_sign_in_at = 1 WHERE id = ?').bind(person).run()
		const value = randomToken()
		await w.repositories.sessions.createSession({
			tokenHash: await hashToken(value),
			principalId: person,
			authenticationMethod: 'email',
			expiresAt: now() + 90 * 86_400,
		})
		const mint = () => w.counted(() => mintToken(services, TEST_SIGNING_ENV, { app: APP, session: value, requestId: uuidv7() }))
		const fresh = await mint()
		expect(claimsOf(fresh.value.result)).toMatchObject({ sub: person, session: true })
		expect(fresh.value.visit).toBeUndefined()
		w.expectReads(fresh)

		await w.db.prepare('UPDATE sessions SET created_at = created_at - 172800 WHERE principal_id = ?').bind(person).run()
		const stale = await mint()
		w.expectReads(stale)
		const lastUse = async () =>
			(await w.db.prepare('SELECT last_used_at FROM sessions WHERE principal_id = ?').bind(person).first<{ last_used_at: number | null }>())
				?.last_used_at
		expect(await lastUse()).toBeNull()
		await stale.value.visit?.()
		expect(await lastUse()).toBeGreaterThan(now() - 60)
	})

	test('a session of a disabled person is refused in one D1 call', async () => {
		const w = await world()
		const person = await w.user('staff')
		const value = await w.session(person)
		await w.repositories.principals.disablePrincipal(person)
		const refused = await w.fromSession(value)
		expect(refused.value.result).toEqual({ ok: false, reason: 'disabled' })
		w.expectReads(refused)
	})

	test('a key and a session mint at a platform audience, where cross-app grants count, in one D1 call', async () => {
		const w = await world()
		const administrator = await w.user('admin', null)
		const cross = await w.key({ principalId: administrator, issuedBy: administrator, app: null })
		const fromKey = await w.fromKey(cross.value, CONSOLE_APP)
		expect(claimsOf(fromKey.value.result)?.perms.map((entry) => entry.action)).toEqual(['*'])
		w.expectReads(fromKey)
		const fromSession = await w.fromSession(await w.session(administrator), CONSOLE_APP)
		expect(claimsOf(fromSession.value.result)?.perms.map((entry) => entry.action)).toEqual(['*'])
		w.expectReads(fromSession)
	})

	test('a session asserted at a terminal mints (person ∩ ceiling) ∪ terminal in one D1 call', async () => {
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
		w.expectReads(minted)
	})

	describe("an administrator's token (`resolveAdmin`)", () => {
		/** The admission through the batch and, over the same rows, through reads one after another. */
		async function admission() {
			const w = await world()
			const bootstrap = `${uuidv7()}@example.test`
			const services = makeServicesFor(w.repositories, { environment: 'stage', issuer: ORIGIN, bootstrapAdmins: new Set([bootstrap]) })
			const oneByOne = { ...services, repositories: { ...w.repositories, mintReads: new MintReadRepository(w.recording, 'postgres') } }
			const token = (principalId: string, options: AdminTokenOptions = {}) => adminTokenFor(w.repositories, principalId, { issuer: ORIGIN, ...options })
			const resolve = async (bearer: string) => {
				const input = { bearer, requestId: uuidv7() }
				const batched = await w.counted(() => resolveAdmin(services, CALLER_ENV, input))
				const serial = await w.counted(() => resolveAdmin(oneByOne, CALLER_ENV, input))
				expect(batched.value).toEqual(serial.value)
				return { value: batched.value, batched, serial }
			}
			return { w, bootstrap, token, resolve }
		}

		function permissionsOf(resolution: AdminResolution): string[] {
			if (!resolution.ok) throw new Error(`refused: ${resolution.reason}`)
			return resolution.admin.permissions.map((entry) => `${entry.action}:${entry.scope?.value ?? '*'}:${entry.source}`).sort()
		}

		test('every way to hold authority at IAM resolves as reads one after another do, in one D1 call instead of four', async () => {
			const a = await admission()
			const { principals, grants, appSchema } = a.w.repositories
			const auditor = `auditor-${uuidv7()}`
			await appSchema.upsertRole({ app: IAM_APP_ID, roleKey: auditor, name: 'Auditor', permissions: ['iam.audit.read'], origin: 'custom' })

			const held = await a.w.user(null)
			await grants.createGrant({ principalId: held, roleKey: auditor, app: IAM_APP_ID })
			await grants.createGrant({ principalId: held, permissions: ['iam.users.manage'], app: IAM_APP_ID, scopeType: 'app', scopeValue: 'notes' })
			await grants.createGrant({ principalId: held, permissions: ['iam.expired'], app: IAM_APP_ID, expiresAt: now() - 1 })
			await grants.createGrant({ principalId: held, permissions: ['notes.read'], app: APP })

			const cases: { principalId: string; expected: string[] }[] = [
				{ principalId: await a.w.user('admin', null), expected: ['*:*:grant'] },
				{ principalId: await a.w.user('admin', IAM_APP_ID), expected: ['*:*:grant'] },
				{ principalId: (await principals.createUser(uuidv7(), a.bootstrap)).id, expected: ['*:*:bootstrap'] },
				{ principalId: held, expected: ['iam.audit.read:*:grant', 'iam.users.manage:notes:grant'] },
				{ principalId: await a.w.user('staff'), expected: [] },
				{ principalId: await a.w.user(null), expected: [] },
				{ principalId: (await principals.inviteUser(`${uuidv7()}@partner.test`, 'Partner', undefined, 'external')).id, expected: [] },
			]
			for (const { principalId, expected } of cases) {
				const resolved = await a.resolve(await a.token(principalId))
				expect(permissionsOf(resolved.value)).toEqual(expected)
				a.w.expectReads(resolved.batched)
				expect(resolved.serial).toMatchObject({ calls: 4, batches: 0 })
			}
		})

		test('IAM marked as a contract application gives exact actions alone, as reads one after another do', async () => {
			const a = await admission()
			const { db, repositories } = a.w
			const administrator = await a.w.user('admin', IAM_APP_ID)
			const installation = await a.w.user('admin', null)
			const reader = await a.w.user(null)
			await repositories.grants.createGrant({ principalId: reader, permissions: ['iam.audit.read', 'iam.users.own', 'iam.*'], app: IAM_APP_ID })
			// The Postgres half shares one database, so the mark goes away with the test.
			await db.prepare('INSERT INTO contract_apps (app, created_at) VALUES (?, ?)').bind(IAM_APP_ID, now()).run()
			await db.prepare("INSERT INTO app_actions (app, action) VALUES (?, 'iam.audit.read')").bind(IAM_APP_ID).run()
			await db.prepare("INSERT INTO app_actions (app, action, held) VALUES (?, 'iam.users.own', 'relation')").bind(IAM_APP_ID).run()
			try {
				const cases: { principalId: string; expected: string[]; serialCalls: number }[] = [
					{ principalId: administrator, expected: ['iam.audit.read:*:grant'], serialCalls: 6 },
					{ principalId: installation, expected: [], serialCalls: 5 },
					{ principalId: reader, expected: ['iam.audit.read:*:grant'], serialCalls: 5 },
				]
				for (const { principalId, expected, serialCalls } of cases) {
					const resolved = await a.resolve(await a.token(principalId))
					expect(permissionsOf(resolved.value)).toEqual(expected)
					a.w.expectReads(resolved.batched)
					expect(resolved.serial).toMatchObject({ calls: serialCalls, batches: 0 })
				}
			} finally {
				await db.prepare("DELETE FROM app_actions WHERE app = ? AND action IN ('iam.audit.read', 'iam.users.own')").bind(IAM_APP_ID).run()
				await db.prepare('DELETE FROM contract_apps WHERE app = ?').bind(IAM_APP_ID).run()
			}
		})

		test('a removed grant and a disabled person count at the next request with the same token', async () => {
			const a = await admission()
			const person = await a.w.user(null)
			const grant = await a.w.repositories.grants.createGrant({ principalId: person, roleKey: 'admin' })
			const bearer = await a.token(person)
			expect(permissionsOf((await a.resolve(bearer)).value)).toEqual(['*:*:grant'])

			await a.w.repositories.grants.deleteGrant(grant.id)
			expect(permissionsOf((await a.resolve(bearer)).value)).toEqual([])

			await a.w.repositories.principals.disablePrincipal(person)
			const disabled = await a.resolve(bearer)
			expect(disabled.value).toEqual({ ok: false, status: 403, reason: 'disabled' })
			a.w.expectReads(disabled.batched)
		})

		test('a person who no longer exists is refused in one D1 call', async () => {
			const a = await admission()
			const person = await a.w.user(null)
			const bearer = await a.token(person)
			await a.w.db.prepare('DELETE FROM principals WHERE id = ?').bind(person).run()
			const gone = await a.resolve(bearer)
			expect(gone.value).toEqual({ ok: false, status: 401, reason: 'invalid_token' })
			a.w.expectReads(gone.batched)
		})

		test('a token that may not administer is refused before anything is read', async () => {
			const a = await admission()
			const administrator = await a.w.user('admin', null)
			const refusals: { bearer: string; status: number; reason: string }[] = [
				{ bearer: await a.token(administrator, { app: APP }), status: 403, reason: 'not_allowed' },
				{ bearer: await a.token(administrator, { session: false }), status: 403, reason: 'not_allowed' },
				{ bearer: await a.token(administrator, { issuer: 'https://elsewhere.example.com' }), status: 401, reason: 'invalid_token' },
				{ bearer: 'not-a-token', status: 401, reason: 'invalid_token' },
			]
			for (const { bearer, status, reason } of refusals) {
				const refused = await a.resolve(bearer)
				expect(refused.value).toMatchObject({ ok: false, status, reason })
				expect(refused.batched.calls).toBe(0)
			}
		})
	})
}

describe('MintReadRepository on Postgres', () => {
	// A Postgres batch is its statements one by one, so the prefetch would only add statements there.
	test('reads the credential or the session alone, and the stored session only for a refusal', async () => {
		const h = createHarness()
		const recording = new RecordingDatabase(new TestSqlDatabase(h.sqlite))
		const reads = new MintReadRepository(recording, 'postgres')
		const person = await h.repositories.principals.createUser(uuidv7(), `${uuidv7()}@example.test`)
		const key = `px_${randomToken()}`
		await h.repositories.credentials.createCredential({
			tokenHash: await hashToken(key),
			principalId: person.id,
			issuedBy: person.id,
			app: APP,
			grants: [],
		})
		const cookie = randomToken()
		await h.repositories.sessions.createSession({
			tokenHash: await hashToken(cookie),
			principalId: person.id,
			idpSub: uuidv7(),
			expiresAt: now() + 3600,
		})
		const crossAppAt = (): boolean => false

		const forKey = await reads.forKey(await hashToken(key), APP, crossAppAt)
		expect(forKey.credential?.principal_id).toBe(person.id)
		expect(forKey.snapshot).toEqual(new MintSnapshot())
		const forSession = await reads.forSession(await hashToken(cookie), APP, crossAppAt)
		expect([forSession.session?.principal_id, forSession.stored]).toEqual([person.id, null])
		expect(recording).toMatchObject({ calls: 2, batches: 0 })

		await h.repositories.sessions.revokeSessionByHash(await hashToken(cookie))
		const refused = await reads.forSession(await hashToken(cookie), APP, crossAppAt)
		expect([refused.session, refused.stored?.principal_id]).toEqual([null, person.id])
		expect(recording).toMatchObject({ calls: 4, batches: 0 })
	})
})

describe('a mint reads in one D1 call — SQLite, which stands in for D1', () => {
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

describe.skipIf(!hasPostgres)('a mint sends no batch — Postgres', () => {
	mintReadsSuite(() => {
		if (postgres === null) throw new Error('postgres backend not ready')
		return { db: postgres.db, dialect: 'postgres' }
	})
})
