import { type AppSchema, MAX_ACCESS_TOKEN_BYTES, MAX_KEY_LIFETIME_SECONDS, type PermissionEntry } from '@fabrika/auth-core'
import { emailSenderFromEnv } from '@fabrika/email'
import { CLOUDFLARE_BINDING_EMAIL_PROVIDER, type SendEmailBuilder } from '@fabrika/email/cloudflare-binding'
import { installationMailKey, PLATFORM_MAIL_SEND_PATH } from '@fabrika/email/platform'
import { builtinEmailProviders } from '@fabrika/email/providers'
import { ResendEmailSender } from '@fabrika/email/resend'
import { refuseOverD1Limit } from '@fabrika/platform/testing'
import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { PROVISIONING_ADMIN_ID } from '../auth'
import { createIamRepositories } from '../db'
import type { Env, RequestContext } from '../env'
import { BUN_PASSWORD_HASHING } from '../node/password-hashing'
import { pkceChallenge, randomToken } from '../oidc'
import { createIamRpc } from '../rpc'
import { handleRpcHttp } from '../rpc-http'
import { buildServices } from '../services'
import { signAccessToken } from '../tokens'
import { seedUser, TEST_SIGNING_ENV } from './helpers/harness'
import { APP, CREATE_ENDPOINT, membershipFixture, NOTES_SCHEMA, ORIGIN } from './helpers/membership'
import { allMigrations } from './helpers/migrations'

// TEST-4: the RPC entrypoint (`Propustka` in src/index.ts) wires several spec-mandated
// behaviors that nothing else exercises:
//   1. mintFromKey writes EXACTLY ONE auth_log row with the right app, decision
//      (allow/deny) and reason;
//   2. issueKey/revokeKey resolve the caller server-side (`resolveCaller`) and their
//      `iam.credential.*` audit events carry the grants but NEVER the plaintext token.
//
// We drive the real class against a real `Db(env.DB)` backed by an in-memory bun:sqlite
// (the schema.test.ts pattern). The caller presents the seeded provisioning key, which resolves
// to the migration-seeded `provisioning-admin` global admin with the SDK-passed app as its
// verified app, so auth-log / audit FK lookups resolve.

// `Propustka` extends `WorkerEntrypoint` from 'cloudflare:workers', which bun's test
// runtime cannot resolve. Stub it with a base class that just assigns ctx/env — exactly
// what the real WorkerEntrypoint does for our purposes. This is test infrastructure, not
// a source change: it must run BEFORE importing the class under test.
// bun's module mocks are process-wide and test files share a process, so this stub must offer every
// export another suite's stub does: `@cloudflare/containers` links against `DurableObject`.
mock.module('cloudflare:workers', () => ({
	WorkerEntrypoint: class<E> {
		constructor(public readonly ctx: RequestContext, public readonly env: E) {}
	},
	DurableObject: class<E> {
		constructor(public readonly ctx: unknown, public readonly env: E) {}
	},
}))

const iamWorkerModule = await import('../index')
const { Propustka, PropustkaApplication, iamEnv } = iamWorkerModule

const migration = allMigrations()

// ── bun:sqlite → minimal D1Database adapter ───────────────────────────────────
// The `Db` class only uses prepare().bind().{first,all,run} and db.batch(...). We wrap
// a bun:sqlite Database in just enough of the D1 surface to satisfy that, with no casts.

class SqliteStatement implements D1PreparedStatement {
	constructor(private readonly db: Database, private readonly sql: string, private readonly args: unknown[] = []) {}

	bind(...values: unknown[]): D1PreparedStatement {
		refuseOverD1Limit(values)
		return new SqliteStatement(this.db, this.sql, values)
	}

	first<T = unknown>(colName?: string): Promise<T | null> {
		const row = this.db.query(this.sql).get(...this.bindArgs())
		if (row === null) {
			return Promise.resolve(null)
		}
		if (colName !== undefined) {
			const value = (row as Record<string, unknown>)[colName]
			return Promise.resolve((value ?? null) as T | null)
		}
		return Promise.resolve(row as T)
	}

	run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
		const res = this.db.query(this.sql).run(...this.bindArgs())
		return Promise.resolve(this.result<T>([], res.changes, res.lastInsertRowid))
	}

	all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
		const rows = this.db.query(this.sql).all(...this.bindArgs()) as T[]
		return Promise.resolve(this.result<T>(rows))
	}

	// `Db` never calls raw(); declared only to satisfy the D1PreparedStatement contract.
	raw<T = unknown[]>(options: { columnNames: true }): Promise<[string[], ...T[]]>
	raw<T = unknown[]>(options?: { columnNames?: false }): Promise<T[]>
	raw(): Promise<unknown[]> {
		throw new Error('raw() not supported in the test D1 adapter')
	}

	private bindArgs(): (string | number | bigint | boolean | null)[] {
		return this.args.map((a) => {
			if (a === null || typeof a === 'string' || typeof a === 'number' || typeof a === 'bigint' || typeof a === 'boolean') {
				return a
			}
			throw new Error(`unsupported bind value: ${String(a)}`)
		})
	}

	private result<T>(results: T[], changes = 0, lastRowId: number | bigint = 0): D1Result<T> {
		return {
			results,
			success: true,
			meta: {
				duration: 0,
				size_after: 0,
				rows_read: results.length,
				rows_written: changes,
				last_row_id: Number(lastRowId),
				changed_db: changes > 0,
				changes,
			},
		}
	}
}

class SqliteD1 implements D1Database {
	constructor(private readonly db: Database) {}

	prepare(query: string): D1PreparedStatement {
		return new SqliteStatement(this.db, query)
	}

	async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
		const out: D1Result<T>[] = []
		// D1 answers every statement of a batch with its rows, so a RETURNING inside one is readable.
		for (const s of statements) {
			out.push(await s.all<T>())
		}
		return out
	}

	async exec(query: string): Promise<D1ExecResult> {
		this.db.exec(query)
		return { count: 0, duration: 0 }
	}

	dump(): Promise<ArrayBuffer> {
		throw new Error('dump() not supported in the test D1 adapter')
	}

	withSession(): D1DatabaseSession {
		throw new Error('withSession() not supported in the test D1 adapter')
	}
}

// ── Test fixtures ──────────────────────────────────────────────────────────────

function freshDb(): Database {
	const db = new Database(':memory:')
	db.exec('PRAGMA foreign_keys = ON')
	db.exec(migration)
	return db
}

const PROVISIONING_KEY = 'px_index-test-provisioning'

function inOneHour(): number {
	return Math.floor(Date.now() / 1000) + 3600
}

function makeEnv(db: Database, overrides: Partial<Pick<Env, 'ENVIRONMENT'>> = {}): Env {
	const sql = new SqliteD1(db)
	return {
		DB: sql,
		REPOSITORIES: createIamRepositories(sql),
		PASSWORD_HASHING: BUN_PASSWORD_HASHING,
		HUMAN_EMAIL_DOMAINS: '["contember.com"]',
		HUMAN_EMAILS: '[]',
		IAM_BOOTSTRAP_ADMINS: '[]',
		ENVIRONMENT: overrides.ENVIRONMENT ?? 'local',
		ISSUER: 'http://localhost:18191',
		FABRIKA_IAM_SIGNING_KEYS: '',
		FABRIKA_IAM_PROVISIONING_KEY: PROVISIONING_KEY,
		OIDC_ENABLED: 'true',
		PASSWORD_ENABLED: 'false',
		OIDC_ISSUER: 'https://idp.test',
		OIDC_CLIENT_ID: 'client',
		OIDC_CLIENT_SECRET: 'dummy-oidc-secret',
		OIDC_SCOPES: '',
		OIDC_REQUIRE_VERIFIED_EMAIL: 'true',
	}
}

function workerBindings(db: Database) {
	return {
		DB: new SqliteD1(db),
		HUMAN_EMAIL_DOMAINS: '[]',
		HUMAN_EMAILS: '[]',
		IAM_BOOTSTRAP_ADMINS: '[]',
		ENVIRONMENT: 'local',
		ISSUER: 'http://localhost:18191',
		OIDC_ENABLED: 'true',
		PASSWORD_ENABLED: 'false',
		OIDC_ISSUER: 'https://idp.test',
		OIDC_CLIENT_ID: 'client',
		OIDC_CLIENT_SECRET: 'secret',
		OIDC_SCOPES: '',
		OIDC_REQUIRE_VERIFIED_EMAIL: 'true',
	}
}

// A fake request context that records the fire-and-forget promises so we can await
// them before querying the DB (all of IAM's DB writes go through this.ctx.waitUntil).
interface FakeCtx extends RequestContext {
	promises: Promise<unknown>[]
}

function makeCtx(): FakeCtx {
	const promises: Promise<unknown>[] = []
	return {
		promises,
		waitUntil(p: Promise<unknown>): void {
			promises.push(p)
		},
	}
}

function makeEntrypoint(ctx: FakeCtx, env: Env): InstanceType<typeof Propustka> {
	const worker: unknown = Reflect.construct(Propustka, [ctx, env])
	if (!(worker instanceof Propustka)) {
		throw new Error('failed to construct the mocked Worker entrypoint')
	}
	return worker
}

async function settle(ctx: FakeCtx): Promise<void> {
	await Promise.all(ctx.promises)
}

interface AuthLogRow {
	request_id: string
	app: string
	kind: string
	principal_id: string | null
	credential_id: string | null
	decision: string
	reason: string | null
}

function authLogRows(db: Database): AuthLogRow[] {
	return db.query<AuthLogRow, []>('SELECT * FROM auth_log').all()
}

interface AuditRow {
	id: string
	request_id: string
	principal_id: string | null
	principal_label: string
	app: string
	action: string
	resource_type: string
	resource_id: string | null
	diff: string | null
	metadata: string | null
}

function auditRows(db: Database): AuditRow[] {
	return db.query<AuditRow, []>('SELECT * FROM audit_events').all()
}

const RPC_KEY = 'index-test-rpc-key-0123456789abcdef'

function rpcRequest(method: string, input: unknown): Request {
	return new Request(`https://iam.test/rpc/${method}`, {
		method: 'POST',
		headers: { authorization: `Bearer ${RPC_KEY}`, 'content-type': 'application/json' },
		body: JSON.stringify(input),
	})
}

/** The access token the proxy would mint for an application, as that application forwards it. */
async function applicationToken(env: Env, principalId: string, app: string, permissions: PermissionEntry[] = []): Promise<string> {
	const now = Math.floor(Date.now() / 1000)
	return signAccessToken(buildServices(env), env, {
		app,
		subject: principalId,
		type: 'user',
		label: principalId,
		permissions,
		issuedAt: now,
		expiresAt: now + 300,
	}, MAX_ACCESS_TOKEN_BYTES)
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('Propustka RPC entrypoint (TEST-4)', () => {
	let db: Database

	beforeEach(() => {
		db = freshDb()
		db.run("INSERT INTO app_actions (app, action, description) VALUES ('operations', 'report.read', NULL)")
	})

	test('scheduled() prunes past the retention, through waitUntil', async () => {
		const now = Math.floor(Date.now() / 1000)
		for (const [request, createdAt] of [['old', now - 40 * 86_400], ['recent', now - 86_400]] as const) {
			db.run(`INSERT INTO auth_log (request_id, app, kind, decision, created_at) VALUES (?, 'operations', 'authenticate', 'allow', ?)`, [
				request,
				createdAt,
			])
		}
		const ctx = makeCtx()
		await makeEntrypoint(ctx, makeEnv(db)).scheduled({ cron: '0 3 * * *', scheduledTime: now * 1000, noRetry: () => {} })
		await settle(ctx)
		expect(db.query('SELECT request_id FROM auth_log').all()).toEqual([{ request_id: 'recent' }])
	})

	test('device management on the Worker binding matches the shared RPC implementation', async () => {
		const ctx = makeCtx()
		const env = makeEnv(db)
		const worker = makeEntrypoint(ctx, env)
		const rpc = createIamRpc(env, ctx)
		const principalId = seedUser(db, { sub: 'device-human', email: 'device@example.test' })
		await env.REPOSITORIES.grants.createGrant({ principalId, app: 'vozka', permissions: ['deploy.read'], grantedBy: principalId })
		const now = Math.floor(Date.now() / 1000)
		const credential = await signAccessToken(buildServices(env), env, {
			app: 'vozka',
			subject: principalId,
			type: 'user',
			label: 'Device human',
			permissions: [],
			issuedAt: now,
			expiresAt: now + 300,
			session: true,
		}, MAX_ACCESS_TOKEN_BYTES)
		const approvalVerifier = randomToken(32)
		const started = await env.REPOSITORIES.device.start({
			app: 'vozka',
			label: 'Worker pairing',
			permissions: ['deploy.read'],
			keyLifetimeSeconds: 600,
			approvalChallenge: await pkceChallenge(approvalVerifier),
			redemptionChallenge: await pkceChallenge(randomToken(32)),
		})
		const input = { app: 'vozka', credential, requestId: 'worker-device', attemptId: started.attemptId, approvalVerifier }
		const inspected = await worker.inspectDeviceAuthorization(input)
		expect(inspected.ok).toBe(true)
		expect(inspected).toEqual(await rpc.inspectDeviceAuthorization(input))
		const approval = { ...input, scope: { type: 'app', value: 'delivery-id' } }
		const approved = await worker.approveDeviceAuthorization(approval)
		expect(approved.ok).toBe(true)
		expect(approved).toEqual(await rpc.approveDeviceAuthorization(approval))
		expect(await worker.denyDeviceAuthorization(input)).toEqual(await rpc.denyDeviceAuthorization(input))
		expect(await worker.listOwnDeviceAuthorizations(input)).toEqual(await rpc.listOwnDeviceAuthorizations(input))
	})

	test('mintFromKey DENY (unknown key) writes one authenticate auth_log row, credential_id null', async () => {
		const ctx = makeCtx()
		const worker = makeEntrypoint(ctx, makeEnv(db))

		const result = await worker.mintFromKey({ app: 'operations', key: 'px_does-not-exist', requestId: 'req-mint' })
		expect(result).toEqual({ ok: false, reason: 'invalid_key' })

		await settle(ctx)

		const rows = authLogRows(db)
		expect(rows).toHaveLength(1)
		const row = rows[0]
		expect(row?.kind).toBe('authenticate')
		expect(row?.decision).toBe('deny')
		expect(row?.reason).toBe('invalid_key')
		expect(row?.credential_id).toBeNull()
		expect(row?.principal_id).toBeNull()
		expect(row?.app).toBe('operations')
	})

	test('issueKey happy path (anonymous share link): one iam.credential.create audit row carrying grants, never the plaintext token', async () => {
		// The provisioning key resolves the issuer to a global admin (permissions: [{ action: '*' }]),
		// so the requested grant is fully covered and a credential is issued.
		const ctx = makeCtx()
		const worker = makeEntrypoint(ctx, makeEnv(db))

		const permissions = [{ action: 'report.read', scope: null }]
		const result = await worker.issueKey({
			app: 'operations',
			credential: PROVISIONING_KEY,
			requestId: 'req-issue',
			permissions,
			expiresAt: inOneHour(),
		})

		expect(result.ok).toBe(true)
		if (!result.ok) {
			throw new Error('expected issueKey to succeed')
		}
		expect(result.token.startsWith('px_')).toBe(true)
		expect(typeof result.id).toBe('string')

		await settle(ctx)

		const rows = auditRows(db)
		expect(rows).toHaveLength(1)
		const row = rows[0]
		expect(row?.action).toBe('iam.credential.create')
		expect(row?.resource_type).toBe('credential')
		expect(row?.resource_id).toBe(result.id)
		expect(row?.principal_id).toBe(PROVISIONING_ADMIN_ID)

		// metadata.grants must equal the requested grants (action + scope).
		const metadata: unknown = JSON.parse(row?.metadata ?? 'null')
		expect(metadata).toMatchObject({ grants: [{ action: 'report.read', scope: null }] })

		// The plaintext token must NEVER be persisted anywhere on the audit row.
		const serializedRow = JSON.stringify(row)
		expect(serializedRow).not.toContain(result.token)
	})

	test('revokeKey: issueKey → revokeKey flips the credential, audits the revoke, and the credential no longer mints', async () => {
		const ctx = makeCtx()
		const worker = makeEntrypoint(ctx, makeEnv(db))

		// Issue an anonymous share link under the provisioning admin so the grant is covered.
		const issued = await worker.issueKey({
			app: 'operations',
			credential: PROVISIONING_KEY,
			requestId: 'req-issue',
			permissions: [{ action: 'report.read', scope: null }],
			expiresAt: inOneHour(),
		})
		if (!issued.ok) {
			throw new Error('expected issueKey to succeed')
		}

		// Before revoke the key mints fine.
		const before = await worker.mintFromKey({ app: 'operations', key: issued.token, requestId: 'req-mint-before' })
		expect(before.ok).toBe(true)

		const revoked = await worker.revokeKey({
			app: 'operations',
			credential: PROVISIONING_KEY,
			requestId: 'req-revoke',
			id: issued.id,
		})
		expect(revoked).toEqual({ ok: true, revoked: true })

		// Minting from the revoked key now fails with reason 'invalid_key'.
		const after = await worker.mintFromKey({ app: 'operations', key: issued.token, requestId: 'req-mint-after' })
		expect(after).toEqual({ ok: false, reason: 'invalid_key' })

		// A second revoke is idempotent.
		const again = await worker.revokeKey({
			app: 'operations',
			credential: PROVISIONING_KEY,
			requestId: 'req-revoke-2',
			id: issued.id,
		})
		expect(again).toEqual({ ok: true, revoked: false })

		await settle(ctx)

		// Exactly one iam.credential.revoke audit row (the no-op second revoke writes none).
		const revokeRows = auditRows(db).filter((r) => r.action === 'iam.credential.revoke')
		expect(revokeRows).toHaveLength(1)
		expect(revokeRows[0]?.resource_id).toBe(issued.id)
		expect(revokeRows[0]?.principal_id).toBe(PROVISIONING_ADMIN_ID)
	})

	test("revokeKey: the caller's verified app must be the credential's — another app gets not_found", async () => {
		const ctx = makeCtx()
		const worker = makeEntrypoint(ctx, makeEnv(db))
		const issued = await worker.issueKey({
			app: 'operations',
			credential: PROVISIONING_KEY,
			requestId: 'req-issue',
			permissions: [{ action: 'report.read', scope: null }],
			expiresAt: inOneHour(),
		})
		if (!issued.ok) {
			throw new Error('expected issueKey to succeed')
		}

		const crossApp = await worker.revokeKey({ app: 'vozka', credential: PROVISIONING_KEY, requestId: 'req-revoke', id: issued.id })
		expect(crossApp).toEqual({ ok: false, reason: 'not_found' })
		expect((await worker.mintFromKey({ app: 'operations', key: issued.token, requestId: 'req-mint' })).ok).toBe(true)
		await settle(ctx)
		expect(auditRows(db).filter((r) => r.action === 'iam.credential.revoke')).toHaveLength(0)
	})

	test('issueKey: a missing catalog action or an unbounded expiry is refused over the binding', async () => {
		const ctx = makeCtx()
		const worker = makeEntrypoint(ctx, makeEnv(db))
		const base = { app: 'operations', credential: PROVISIONING_KEY, requestId: 'req-issue' }
		expect(await worker.issueKey({ ...base, permissions: [{ action: 'report.delete' }], expiresAt: inOneHour() })).toEqual({
			ok: false,
			reason: 'not_allowed',
		})
		expect(await worker.issueKey({ ...base, permissions: [{ action: 'report.read' }], expiresAt: inOneHour() + MAX_KEY_LIFETIME_SECONDS })).toEqual({
			ok: false,
			reason: 'not_allowed',
		})
		await settle(ctx)
		expect(auditRows(db)).toHaveLength(0)
	})

	test('issueKey and revokeKey refuse a caller whose verified app is an application, the provisioning key included', async () => {
		const ctx = makeCtx()
		const worker = makeEntrypoint(ctx, makeEnv(db))
		db.run("INSERT INTO app_actions (app, action, description) VALUES ('notes@prod', 'note.read', NULL)")
		const issued = await worker.issueKey({
			app: 'notes@prod',
			credential: PROVISIONING_KEY,
			requestId: 'req-issue-app',
			permissions: [{ action: 'note.read', scope: null }],
			expiresAt: inOneHour(),
		})
		expect(issued).toEqual({ ok: false, reason: 'not_allowed' })
		const revoked = await worker.revokeKey({ app: 'notes@prod', credential: PROVISIONING_KEY, requestId: 'req-revoke-app', id: 'any' })
		expect(revoked).toEqual({ ok: false, reason: 'not_allowed' })
		await settle(ctx)
		expect(auditRows(db)).toHaveLength(0)
	})

	test('an application token cannot issue or revoke a key, over the binding or over HTTP', async () => {
		const ctx = makeCtx()
		const env = makeEnv(db)
		const worker = makeEntrypoint(ctx, env)
		db.run("INSERT INTO app_actions (app, action, description) VALUES ('notes@prod', 'note.read', NULL)")
		const principalId = seedUser(db, { sub: 'notes-owner', email: 'owner@notes.test' })
		await env.REPOSITORIES.grants.createGrant({ principalId, app: 'notes@prod', permissions: ['note.read'], grantedBy: principalId })
		const credential = await applicationToken(env, principalId, 'notes@prod')
		const issueInput = { app: 'notes@prod', credential, requestId: 'req-app-issue', principalId, expiresAt: inOneHour() }
		expect(await worker.issueKey(issueInput)).toEqual({ ok: false, reason: 'not_allowed' })
		expect(await worker.revokeKey({ app: 'notes@prod', credential, requestId: 'req-app-revoke', id: 'any' })).toEqual({
			ok: false,
			reason: 'not_allowed',
		})

		const rpc = createIamRpc(env, ctx)
		const overHttp = await handleRpcHttp(rpcRequest('issueKey', issueInput), rpc, RPC_KEY)
		const issuedOverHttp: unknown = await overHttp.json()
		expect(issuedOverHttp).toEqual({ ok: false, reason: 'not_allowed' })
		const revokeOverHttp = await handleRpcHttp(rpcRequest('revokeKey', { app: 'notes@prod', credential, requestId: 'r', id: 'any' }), rpc, RPC_KEY)
		const revokedOverHttp: unknown = await revokeOverHttp.json()
		expect(revokedOverHttp).toEqual({ ok: false, reason: 'not_allowed' })
		await settle(ctx)
		expect(auditRows(db)).toHaveLength(0)
	})

	test('listPrincipals refuses an application token: an application lists members with listMembers', async () => {
		const ctx = makeCtx()
		const env = makeEnv(db)
		const worker = makeEntrypoint(ctx, env)
		const member = seedUser(db, { sub: 'notes-member', email: 'member@notes.test' })
		await env.REPOSITORIES.grants.createGrant({ principalId: member, app: 'notes@prod', permissions: ['note.read'], grantedBy: member })

		const credential = await applicationToken(env, member, 'notes@prod', [{ action: 'note.read', scope: null, source: 'grant' }])
		const result = await worker.listPrincipals({ app: 'notes@prod', credential, requestId: 'req-app-list' })
		expect(result).toEqual({ ok: false, reason: 'not_allowed' })
	})

	test('revokeKey: unknown id → not_found', async () => {
		const ctx = makeCtx()
		const worker = makeEntrypoint(ctx, makeEnv(db))
		const result = await worker.revokeKey({
			app: 'operations',
			credential: PROVISIONING_KEY,
			requestId: 'req-revoke-missing',
			id: 'does-not-exist',
		})
		expect(result).toEqual({ ok: false, reason: 'not_found' })
	})

	test('listPrincipals: the provisioning caller lists a platform audience and no application', async () => {
		const ctx = makeCtx()
		const worker = makeEntrypoint(ctx, makeEnv(db))
		// The provisioning key resolves a global-admin caller whose verified app IS the SDK-passed `app`.
		const platform = await worker.listPrincipals({ app: 'operations', credential: PROVISIONING_KEY, requestId: 'req-list-platform' })
		expect(platform.ok).toBe(true)
		const application = await worker.listPrincipals({ app: 'reports', credential: PROVISIONING_KEY, requestId: 'req-list-local' })
		expect(application).toEqual({ ok: false, reason: 'not_allowed' })
	})
})

const RELAYED = {
	FABRIKA_CONTROL_URL: 'https://control.example.com',
	FABRIKA_IAM_PROVISIONING_KEY: 'px_provisioning',
	FABRIKA_EMAIL_PROVIDER: 'resend',
	FABRIKA_EMAIL_FROM: 'Fabrika <auth@example.com>',
	FABRIKA_EMAIL_RESEND_API_KEY: 'private-resend-key',
}

describe('the IAM Worker environment', () => {
	afterEach(() => {
		mock.restore()
	})

	test('maps the secret bindings onto the runtime-neutral env', () => {
		const env = iamEnv({
			...workerBindings(freshDb()),
			FABRIKA_IAM_SIGNING_KEYS: 'signing-key-material',
			FABRIKA_IAM_PROVISIONING_KEY: 'px_provisioning',
		})

		expect(env.FABRIKA_IAM_SIGNING_KEYS).toBe('signing-key-material')
		expect(env.FABRIKA_IAM_PROVISIONING_KEY).toBe('px_provisioning')
	})

	test('maps the provider-specific email secret to the runtime-neutral binding', () => {
		const env = iamEnv({
			...workerBindings(freshDb()),
			FABRIKA_EMAIL_RESEND_API_KEY: 'private-resend-key',
		})

		expect(env.EMAIL_CONFIG?.['FABRIKA_EMAIL_RESEND_API_KEY']).toBe('private-resend-key')
		expect(env.EMAIL_PROVIDERS).toEqual(builtinEmailProviders)
	})

	test('sends through the send_email binding when the Worker holds it and the transport names it', async () => {
		const sent: SendEmailBuilder[] = []
		const env = iamEnv({
			...workerBindings(freshDb()),
			FABRIKA_EMAIL_PROVIDER: CLOUDFLARE_BINDING_EMAIL_PROVIDER,
			FABRIKA_EMAIL_FROM: 'Fabrika <auth@example.com>',
			FABRIKA_EMAIL: {
				async send(message) {
					sent.push(message)
					return { messageId: 'cf-1' }
				},
			},
		})
		const sender = emailSenderFromEnv(env.EMAIL_CONFIG ?? {}, env.EMAIL_PROVIDERS ?? {})
		const result = await sender?.send({ to: 'person@example.com', subject: 'Hi', text: 'Hello', idempotencyKey: 'k-1' }, new AbortController().signal)
		expect(result?.provider).toBe(CLOUDFLARE_BINDING_EMAIL_PROVIDER)
		expect(sent.map((message) => message.from)).toEqual([{ email: 'auth@example.com', name: 'Fabrika' }])
	})

	test('refuses cloudflare-binding as an unknown provider when the Worker holds no binding', () => {
		const env = iamEnv({
			...workerBindings(freshDb()),
			FABRIKA_EMAIL_PROVIDER: CLOUDFLARE_BINDING_EMAIL_PROVIDER,
			FABRIKA_EMAIL_FROM: 'auth@example.com',
		})
		expect(() => emailSenderFromEnv(env.EMAIL_CONFIG ?? {}, env.EMAIL_PROVIDERS ?? {})).toThrow('FABRIKA_EMAIL_PROVIDER must be none or one of')
	})

	test("sends through Control's relay under the key derived from the provisioning key, as Zerops does from the RPC key", async () => {
		const requests: { url: string; authorization: string | null; body: unknown }[] = []
		const relay = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const request = new Request(input, init)
			requests.push({ url: request.url, authorization: request.headers.get('Authorization'), body: await request.json() })
			return Response.json({ status: 'accepted', messageId: 'relay-message-1' })
		}
		spyOn(globalThis, 'fetch').mockImplementation(Object.assign(relay, { preconnect: fetch.preconnect }))
		const env = iamEnv({ ...workerBindings(freshDb()), ...RELAYED })
		const message = { to: 'ada@example.com', subject: 'Reset', text: 'Open the link', idempotencyKey: 'iam-reset-1' }

		const result = await buildServices(env).email?.send(message, AbortSignal.timeout(5_000))

		expect(result).toEqual({ status: 'accepted', provider: 'platform', messageId: 'relay-message-1' })
		expect(requests).toEqual([{
			url: `https://control.example.com${PLATFORM_MAIL_SEND_PATH}`,
			authorization: `Bearer ${await installationMailKey('px_provisioning')}`,
			body: message,
		}])
	})

	test('never sends the relay key over an http origin: the message goes out with its own provider', async () => {
		const urls: string[] = []
		const answer = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			urls.push(new Request(input, init).url)
			return Promise.resolve(Response.json({ id: 'resend-message-1' }))
		}
		spyOn(globalThis, 'fetch').mockImplementation(Object.assign(answer, { preconnect: fetch.preconnect }))
		spyOn(console, 'warn').mockImplementation(() => {})
		const db = freshDb()
		const env = iamEnv({ ...workerBindings(db), ...RELAYED, FABRIKA_CONTROL_URL: 'http://control.example.com' })
		const message = { to: 'ada@example.com', subject: 'Reset', text: 'Open the link', idempotencyKey: 'iam-reset-2' }

		expect(await buildServices(env).email?.send(message, AbortSignal.timeout(5_000))).toMatchObject({ provider: 'resend' })
		expect(urls).toEqual(['https://api.resend.com/emails'])
		// The fallback is in the audit log, where an operator sees the relay go unused.
		expect(db.query('SELECT action, principal_label, metadata FROM audit_events').all()).toEqual([
			{ action: 'iam.mail.relay_fallback', principal_label: 'mail-relay', metadata: JSON.stringify({ code: 'invalid_configuration' }) },
		])
	})

	test("keeps its provider's sender without Control's origin or the provisioning key, and has none without a provider", () => {
		const withoutUrl = { ...RELAYED, FABRIKA_CONTROL_URL: '' }
		const withoutKey = { ...RELAYED, FABRIKA_IAM_PROVISIONING_KEY: '' }
		for (const bindings of [withoutUrl, withoutKey]) {
			expect(buildServices(iamEnv({ ...workerBindings(freshDb()), ...bindings })).email).toBeInstanceOf(ResendEmailSender)
		}
		expect(buildServices(iamEnv({ ...workerBindings(freshDb()), ...RELAYED, FABRIKA_EMAIL_PROVIDER: 'none' })).email).toBeNull()
	})

	test('REFUSES signing in by mail with no transport to send it with', () => {
		const on = { EMAIL_SIGN_IN_ENABLED: 'true', EMAIL_SESSION_DAYS: '30' }
		const transportless = iamEnv({ ...workerBindings(freshDb()), ...on, FABRIKA_EMAIL_PROVIDER: 'none' })
		expect(() => buildServices(transportless)).toThrow('EMAIL_SIGN_IN_ENABLED needs an e-mail transport')
		expect(buildServices(iamEnv({ ...workerBindings(freshDb()), ...RELAYED, ...on })).config.authentication.email).toEqual({
			enabled: true,
			audience: 'external',
			sessionSeconds: 30 * 86_400,
		})
	})

	// A Worker has no boot, so `local` from a public issuer fails where a Worker fails everything else:
	// on the request. The Bun half of this witness is in fail-closed-boot.test.ts.
	test('REFUSES ENVIRONMENT=local when the issuer it mints for is a public origin', () => {
		const worker = makeEntrypoint(makeCtx(), { ...makeEnv(freshDb()), ISSUER: 'https://iam-abcd-3000.prg1.zerops.app' })

		expect(() => worker.getJwks()).toThrow(/ENVIRONMENT=local is refused/)
	})

	test('refuses to serve under required claims it cannot read, or that name a claim it checks on its own', () => {
		for (const raw of ['{hd: example.com}', '{}', '{"iss":"https://idp.test"}', '{"hd":[]}']) {
			const worker = makeEntrypoint(makeCtx(), { ...makeEnv(freshDb()), OIDC_REQUIRED_CLAIMS: raw })
			expect(() => worker.getJwks()).toThrow('OIDC_REQUIRED_CLAIMS')
		}
	})

	test('still serves a genuinely local Worker — `wrangler dev` issues on localhost', async () => {
		const worker = makeEntrypoint(makeCtx(), { ...makeEnv(freshDb()), ISSUER: 'http://localhost:18191' })

		expect((await worker.getJwks()).keys.length).toBeGreaterThan(0)
	})
})

// Backlog 57: the Worker is edge-routed, so no proxy strips a caller's `X-Request-Id` before it gets here.
describe('the Worker root chooses the audit correlation id', () => {
	async function localLoginRequestIds(headers: Record<string, string>): Promise<string[]> {
		const db = freshDb()
		const ctx = makeCtx()
		const worker = makeEntrypoint(ctx, { ...makeEnv(db), LOCAL_DEV_LOGIN: 'true' })

		const response = await worker.fetch(new Request('http://localhost:18191/auth/login', { headers }))
		await settle(ctx)

		expect(response.status).toBe(302)
		return authLogRows(db).map((row) => row.request_id)
	}

	test('writes the edge-written cf-ray, not a caller-supplied X-Request-Id', async () => {
		const ids = await localLoginRequestIds({ 'X-Request-Id': 'caller-chosen', 'cf-ray': '8f1c2a3b4c5d6e7f-PRG' })

		expect(ids).toEqual(['8f1c2a3b4c5d6e7f-PRG'])
	})

	test('generates an id when only a caller-supplied X-Request-Id is present', async () => {
		const ids = await localLoginRequestIds({ 'X-Request-Id': 'caller-chosen' })

		expect(ids).toHaveLength(1)
		expect(ids[0]).not.toBe('caller-chosen')
		expect(ids[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
	})
})

/** What workerd serves over a binding to `entrypoint`: every own member of its prototype chain, getters included. */
function prototypeMembers(entrypoint: object): { methods: string[]; accessors: string[] } {
	const methods: string[] = []
	const accessors: string[] = []
	let proto: object | null = Object(Reflect.get(entrypoint, 'prototype'))
	while (proto !== null && proto !== Object.prototype) {
		for (const name of Reflect.ownKeys(proto)) {
			const descriptor = Reflect.getOwnPropertyDescriptor(proto, name)
			if (name === 'constructor' || descriptor === undefined) continue
			if (typeof descriptor.value === 'function') {
				methods.push(String(name))
			} else {
				accessors.push(String(name))
			}
		}
		proto = Reflect.getPrototypeOf(proto)
	}
	return { methods: methods.sort(), accessors }
}

describe('the entrypoint an application binds', () => {
	const APPLICATION_METHODS = [
		'assertIdentity',
		'assignMember',
		'audit',
		'cancelIdentification',
		'createScope',
		'exchangeAuthCode',
		'findMember',
		'getJwks',
		'inspectIdentification',
		'issueLink',
		'listAppMembers',
		'listMembers',
		'listPrincipals',
		'memberChanges',
		'mintFromGrant',
		'mintFromKey',
		'mintToken',
		'requestDelegation',
		'revocations',
		'revokeLink',
		'revokeMember',
		'signOut',
	]

	// The name `@fabrika/provider-cloudflare` binds (`IAM_APPLICATION_ENTRYPOINT`); its tests pin the same literal.
	test('is exported as PropustkaApplication and has no issueKey, revokeKey or device approval', () => {
		expect(Reflect.get(iamWorkerModule, 'PropustkaApplication')).toBe(PropustkaApplication)
		expect(prototypeMembers(PropustkaApplication).methods).toEqual(APPLICATION_METHODS)
	})

	test('the default export keeps the whole IamRpc for platform components', () => {
		expect(iamWorkerModule.default).toBe(Propustka)
		expect(prototypeMembers(Propustka).methods).toEqual(
			[
				...APPLICATION_METHODS,
				'approveDeviceAuthorization',
				'denyDeviceAuthorization',
				'fetch',
				'inspectDeviceAuthorization',
				'issueKey',
				'listOwnDeviceAuthorizations',
				'revokeKey',
				'scheduled',
				'signInSignals',
			].sort(),
		)
	})

	// Operations' security read names principals and their sign-ins; every application binds the narrow class.
	test('signInSignals is served by the default export only', () => {
		expect(prototypeMembers(PropustkaApplication).methods).not.toContain('signInSignals')
		expect(prototypeMembers(Propustka).methods).toContain('signInSignals')
	})

	test("a refused px_ key writes a deny row that the full entrypoint's sign-in signals count", async () => {
		const db = freshDb()
		const env = makeEnv(db)
		const ctx = makeCtx()
		const worker = makeEntrypoint(ctx, env)
		const since = Math.floor(Date.now() / 1000) - 60
		expect(await worker.mintFromKey({ app: 'notes@prod', key: 'px_does-not-exist', requestId: 'req-key' })).toEqual({
			ok: false,
			reason: 'invalid_key',
		})
		await settle(ctx)
		expect(await worker.signInSignals({ since, refusalsSince: since, until: since + 120 })).toEqual({
			ok: true,
			accounts: [],
			refusals: 1,
			reasons: [{ reason: 'invalid_key', refusals: 1 }],
			privileged: [],
			accountsTruncated: false,
			privilegedTruncated: false,
		})
		expect(await worker.signInSignals({ since: since + 120, refusalsSince: since + 120, until: since })).toEqual({
			ok: false,
			reason: 'invalid_window',
		})
	})

	// A getter returning the env or the RPC object is reachable over RPC (`env.IAM.rpc.issueKey(…)`).
	test('neither entrypoint exposes a getter', () => {
		expect(prototypeMembers(PropustkaApplication).accessors).toEqual([])
		expect(prototypeMembers(Propustka).accessors).toEqual([])
	})

	// ADR-0067 §3: the deployer writes `props.app` on each application's IAM binding; a token's audience proves nothing.
	test("the identification operations are pinned to the binding's application, whatever the credential names", async () => {
		const db = freshDb()
		const env = makeEnv(db)
		const person = seedUser(db, { sub: 'g-pin', email: 'pin@contember.com' })
		const tokenForB = await applicationToken(env, person, 'b@stage')
		const bound = (props: unknown): InstanceType<typeof PropustkaApplication> => {
			const worker: unknown = Reflect.construct(PropustkaApplication, [{ ...makeCtx(), props }, env])
			if (!(worker instanceof PropustkaApplication)) throw new Error('failed to construct the mocked Worker entrypoint')
			return worker
		}
		const asB = { app: 'b@stage', credential: tokenForB, requestId: 'r', id: 'some-identification' }
		for (const props of [{ app: 'a@stage' }, undefined, {}, { app: 7 }]) {
			const worker = bound(props)
			expect(await worker.inspectIdentification(asB)).toEqual({ ok: false, reason: 'not_allowed' })
			expect(await worker.assertIdentity({ ...asB, principalId: person })).toEqual({ ok: false, reason: 'not_allowed' })
			expect(await worker.cancelIdentification(asB)).toEqual({ ok: false, reason: 'not_allowed' })
		}
		// B's own binding, as the deployer writes it on the application Worker, reaches IAM, which answers for the identification.
		for (const props of [{ app: 'b@stage', worker: 'application' }, { app: 'b@stage' }]) {
			expect(await bound(props).inspectIdentification(asB)).toEqual({ ok: false, reason: 'not_found' })
		}
	})

	// ADR-0111: a job's token says which application it is of, never which deployment presents it.
	test("memberChanges is pinned to the binding's application", async () => {
		const db = freshDb()
		const f = await membershipFixture(createIamRepositories(new SqliteD1(db)))
		const env: Env = { ...makeEnv(db), ...TEST_SIGNING_ENV, ISSUER: ORIGIN }
		const workloads: AppSchema['workloads'] = [{ kind: 'job', name: 'personAccess', actions: [], memberChanges: true }]
		expect((await f.putSchema({ ...NOTES_SCHEMA, workloads })).status).toBe(200)
		const bound = (props: unknown): InstanceType<typeof PropustkaApplication> => {
			const worker: unknown = Reflect.construct(PropustkaApplication, [{ ...makeCtx(), props }, env])
			if (!(worker instanceof PropustkaApplication)) throw new Error('failed to construct the mocked Worker entrypoint')
			return worker
		}
		const request = { app: APP, credential: await (await f.workload('job', 'personAccess')).token(), requestId: 'r', since: null }
		for (const props of [{ app: 'other@prod' }, undefined, {}]) {
			expect(await bound(props).memberChanges(request)).toEqual({ ok: false, reason: 'not_allowed' })
		}
		expect(await bound({ app: APP, worker: 'application' }).memberChanges(request)).toMatchObject({ ok: true, changes: [], next: null })
	})

	// ADR-0022 rule 6: only the proxy obtains a grant. The deployer marks the application Worker's binding, never its proxy's.
	test("a delegation grant is refused to the application Worker's binding and issued to its proxy's", async () => {
		const db = freshDb()
		const f = await membershipFixture(createIamRepositories(new SqliteD1(db)))
		const env: Env = { ...makeEnv(db), ...TEST_SIGNING_ENV, ISSUER: ORIGIN }
		const owner = await f.person('delegating-owner')
		await f.repositories.grants.createRoleGrantUnlessHeld({ principalId: owner.id, app: APP, roleKey: 'starter' })
		const bound = (props: unknown): InstanceType<typeof PropustkaApplication> => {
			const worker: unknown = Reflect.construct(PropustkaApplication, [{ ...makeCtx(), props }, env])
			if (!(worker instanceof PropustkaApplication)) throw new Error('failed to construct the mocked Worker entrypoint')
			return worker
		}
		const request = { app: APP, credential: await owner.token(), requestId: 'req-delegation', endpoint: CREATE_ENDPOINT }

		expect(await bound({ app: APP, worker: 'application' }).requestDelegation(request)).toEqual({ ok: false, reason: 'not_allowed' })
		expect(db.query('SELECT 1 FROM delegation_grants').all()).toHaveLength(0)
		// The proxy's binding names only the application, as a binding deployed before the mark does.
		expect(await bound({ app: APP }).requestDelegation(request)).toMatchObject({ ok: true, grant: expect.any(String) })
		expect(db.query('SELECT 1 FROM delegation_grants').all()).toHaveLength(1)
	})

	// ADR-0090 §3: only the proxy exchanges an agent's grant, as only it obtains a delegation grant.
	test("an agent grant exchange is refused to the application Worker's binding and reaches IAM over its proxy's", async () => {
		const db = freshDb()
		const env: Env = { ...makeEnv(db), ...TEST_SIGNING_ENV, ISSUER: ORIGIN }
		const bound = (props: unknown): { worker: InstanceType<typeof PropustkaApplication>; ctx: FakeCtx } => {
			const ctx = makeCtx()
			const worker: unknown = Reflect.construct(PropustkaApplication, [{ ...ctx, props }, env])
			if (!(worker instanceof PropustkaApplication)) throw new Error('failed to construct the mocked Worker entrypoint')
			return { worker, ctx }
		}
		const input = { app: APP, resource: 'https://notes.example.test', token: 'not-a-resource-token', requestId: 'req-grant' }
		const logged = () => db.query("SELECT reason FROM auth_log WHERE request_id = 'req-grant'").all()

		const application = bound({ app: APP, worker: 'application' })
		expect(await application.worker.mintFromGrant(input)).toEqual({ ok: false, reason: 'invalid_grant' })
		await Promise.all(application.ctx.promises)
		expect(logged()).toEqual([])
		// The proxy's binding reaches IAM, which decides the exchange and records it.
		const proxy = bound({ app: APP })
		expect(await proxy.worker.mintFromGrant(input)).toEqual({ ok: false, reason: 'invalid_grant' })
		await Promise.all(proxy.ctx.promises)
		expect(logged()).toEqual([{ reason: 'invalid_grant' }])
	})

	test("the revocation feed is refused to the application Worker's binding and answers its proxy's", async () => {
		const db = freshDb()
		const env: Env = { ...makeEnv(db), ...TEST_SIGNING_ENV, ISSUER: ORIGIN }
		const bound = (props: unknown): InstanceType<typeof PropustkaApplication> => {
			const worker: unknown = Reflect.construct(PropustkaApplication, [{ ...makeCtx(), props }, env])
			if (!(worker instanceof PropustkaApplication)) throw new Error('failed to construct the mocked Worker entrypoint')
			return worker
		}
		const now = Math.floor(Date.now() / 1000)
		db.run(`INSERT INTO principals (id, type, email, label, created_at, disabled_at) VALUES ('gone', 'user', 'gone@example.test', 'gone', ?, ?)`, [
			now,
			now,
		])
		expect(await bound({ app: APP, worker: 'application' }).revocations({ since: null })).toEqual({ ok: false, reason: 'not_allowed' })
		expect(await bound({ app: APP }).revocations({ since: null })).toEqual({
			ok: true,
			now: expect.any(Number),
			complete: true,
			subjects: [{ subject: 'gone', at: now }],
		})
	})

	test('the narrow class serves a call from its own bindings', async () => {
		const worker: unknown = Reflect.construct(PropustkaApplication, [makeCtx(), makeEnv(freshDb())])
		if (!(worker instanceof PropustkaApplication)) throw new Error('failed to construct the mocked Worker entrypoint')

		expect((await worker.getJwks()).keys.length).toBeGreaterThan(0)
		expect(Reflect.get(worker, 'issueKey')).toBeUndefined()
	})
})
