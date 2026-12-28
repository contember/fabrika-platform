// `provision-database` against a REAL Postgres, through the platform's own provisioning (`@fabrika/platform-node`), with
// Cloudflare's Hyperdrive API faked. Skips without FABRIKA_TEST_POSTGRES_URL, which must be a superuser's; no URL is
// ever printed.

import type { TablePolicyArtifact } from '@fabrika/auth-core'
import { liveStanding } from '@fabrika/db/live-triggers'
import { FRAMEWORK_MIGRATIONS } from '@fabrika/db/migrations'
import { contractLiveTables } from '@fabrika/db/tables'
import { applicationMigrationLockKey, dropApplicationDatabase, PostgresDatabase } from '@fabrika/platform-node'
import { SQL } from 'bun'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
	platformDatabaseProvisioner,
	provisionDatabase,
	type ProvisionDatabaseInput,
	type ProvisionedDatabase,
	retireDatabaseStandby,
} from '../provision-database'
import { type FakeCloudflareAccount, fakeCloudflareApi } from './helpers/cloudflare-api'

const URL_VAR = 'FABRIKA_TEST_POSTGRES_URL'
const provisioningUrl = process.env[URL_VAR] ?? null
if (provisioningUrl === null) console.warn(`provision-database.postgres.test.ts skipped: set ${URL_VAR} to run it`)

const FRAMEWORK = [{ name: '0001_framework.sql', sql: 'CREATE TABLE fabrika_marker (id TEXT PRIMARY KEY);\n' }]
/** The policy of `notes` as a contract with `realtime` compiles it. */
const NOTES_TABLE: TablePolicyArtifact = {
	scope: { mode: 'reference', reason: 'one list for everybody' },
	actions: { read: 'notes.read', insert: null, update: null, delete: null },
	insert: [],
	update: [],
	version: null,
	createdBy: null,
	columns: {},
	live: {
		key: 'id',
		nodes: [],
		person: null,
		version: null,
		streams: [{ name: 'notes', when: null, columns: ['body', 'id'], kind: 'rows', readers: null }],
	},
}
const created: { readonly appId: string; readonly scope: string }[] = []
const roles: string[] = []
const dirs: string[] = []

/**
 * The provisioning role the deploys run as: a superuser of its own with a long random password, since the deploy refuses
 * one shorter than 20 characters and the test URL's is usually `postgres`.
 */
const PROVISIONER = `pdprov_${randomBytes(4).toString('hex')}`
const PROVISIONER_PASSWORD = randomBytes(16).toString('hex')
const provisionerUrl = (superuser: string): string => {
	const url = new URL(superuser)
	url.username = PROVISIONER
	url.password = PROVISIONER_PASSWORD
	return url.toString()
}

beforeAll(async () => {
	if (provisioningUrl === null) return
	roles.push(PROVISIONER)
	const admin = PostgresDatabase.connect(provisioningUrl, { max: 1 })
	try {
		await admin.prepare(`CREATE ROLE ${PROVISIONER} LOGIN SUPERUSER PASSWORD '${PROVISIONER_PASSWORD}'`).run()
	} finally {
		await admin.close()
	}
})

afterAll(async () => {
	if (provisioningUrl === null) return
	for (const { appId, scope } of created) await dropApplicationDatabase(provisioningUrl, appId, scope)
	const admin = PostgresDatabase.connect(provisioningUrl, { max: 1 })
	try {
		for (const role of roles) await admin.prepare(`DROP ROLE IF EXISTS ${role}`).run()
	} finally {
		await admin.close()
	}
	await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })))
})

const migrationsDir = async (): Promise<string> => {
	const dir = await mkdtemp(join(tmpdir(), 'fabrika-provision-'))
	dirs.push(dir)
	await mkdir(join(dir, 'app'), { recursive: true })
	await writeFile(join(dir, 'app', '20260101000000_notes.sql'), 'CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT NOT NULL);\n')
	return join(dir, 'app')
}

const input = (
	url: string,
	appId: string,
	directory: string,
	account: FakeCloudflareAccount,
	env = 'stage',
	names: readonly string[] = ['20260101000000_notes.sql'],
): ProvisionDatabaseInput => ({
	appId,
	env,
	roleScope: env,
	installation: 'iam.example.com',
	name: `${env}-${appId}-database`,
	secret: 'DATABASE_URL',
	provisioningUrl: url,
	migrations: { app: { directory, names }, framework: { migrations: FRAMEWORK } },
	contract: { tables: {} },
	api: { accountId: 'acc-1', apiToken: 'tok-1', fetch: fakeCloudflareApi(account) },
	provisioner: platformDatabaseProvisioner,
	dryRun: false,
	signal: new AbortController().signal,
	log: () => {},
})

/** A new provisioning credential: another superuser of the cluster with its own long password, as an operator rotates to. */
const rotatedCredential = async (): Promise<string> => {
	if (provisioningUrl === null) throw new Error('no Postgres')
	const role = `rot_${randomBytes(4).toString('hex')}`
	const password = randomBytes(16).toString('hex')
	roles.push(role)
	const admin = PostgresDatabase.connect(provisioningUrl, { max: 1 })
	try {
		await admin.prepare(`CREATE ROLE ${role} LOGIN SUPERUSER PASSWORD '${password}'`).run()
	} finally {
		await admin.close()
	}
	const rotated = new URL(provisionerUrl(provisioningUrl))
	rotated.username = role
	rotated.password = password
	return rotated.toString()
}

/** `retire-database-role` over the platform's own provisioning, after `written`'s deploy; answers what it logged. */
const retire = async (provisioning: string, appId: string, written: ProvisionedDatabase | null): Promise<string> => {
	const logs: string[] = []
	await retireDatabaseStandby({
		appId,
		roleScope: 'stage',
		secret: 'DATABASE_URL',
		provisioningUrl: provisioning,
		written: { runtimeRole: written?.runtimeRole ?? null, moved: written?.moved ?? false },
		provisioner: platformDatabaseProvisioner,
		dryRun: false,
		signal: new AbortController().signal,
		log: (line) => logs.push(line),
	})
	return logs.join('\n')
}

/**
 * The time the production schedule waits passes: the record of the move on `role` is set back by 16 minutes, by the
 * database's clock as the retirement reads it, and the test's own sessions of `left` have ended.
 */
const elapse = async (role: string, left: string): Promise<void> => {
	if (provisioningUrl === null) throw new Error('no Postgres')
	const admin = PostgresDatabase.connect(provisioningUrl, { max: 1 })
	try {
		const row = await admin.prepare("SELECT shobj_description(oid, 'pg_authid') AS note FROM pg_roles WHERE rolname = ?").bind(role).first<
			{ note: string | null }
		>()
		const since = /^fabrika-pooler-since:(\d+)$/.exec(row?.note ?? '')?.[1]
		if (since === undefined) throw new Error(`${role} carries no record of the move`)
		await admin.prepare(`COMMENT ON ROLE ${role} IS 'fabrika-pooler-since:${Number(since) - 16 * 60_000}'`).run()
		for (let attempt = 0; attempt < 50; attempt++) {
			const open = await admin.prepare('SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename = ?').bind(left).first<{ n: number }>()
			if (open?.n === 0) return
			await Bun.sleep(50)
		}
		throw new Error(`sessions of ${left} are still open`)
	} finally {
		await admin.close()
	}
}

/** The role a config was written with, from its origin. */
const userOf = (account: FakeCloudflareAccount, index: number): string => decodeURIComponent(new URL(originUrl(account, index)).username)

/** The rows `statement` answers over one connection of `url`. */
const logIn = async (url: string, statement: string): Promise<unknown[]> => {
	const db = PostgresDatabase.connect(url, { max: 1 })
	try {
		return (await db.prepare(statement).all()).results
	} finally {
		await db.close()
	}
}

/** The message `run` fails with; the empty string when it does not fail. */
const failureOf = (run: Promise<unknown>): Promise<string> =>
	run.then(() => '', (error: unknown) => (error instanceof Error ? error.message : String(error)))

/** The server's message when `url` cannot log in; the test fails when it can. */
const loginFailure = async (url: string): Promise<string> => {
	try {
		await logIn(url, 'SELECT 1')
	} catch (error) {
		return error instanceof Error ? error.message : String(error)
	}
	throw new Error('the login succeeded')
}

/** The origin the Hyperdrive config was written with, as a URL Bun.SQL connects with. */
const originUrl = (account: FakeCloudflareAccount, index: number): string => {
	const body: unknown = account.hyperdriveWrites?.[index]?.body
	const origin: unknown = typeof body === 'object' && body !== null ? Reflect.get(body, 'origin') : null
	const part = (name: string): string => String(typeof origin === 'object' && origin !== null ? Reflect.get(origin, name) : '')
	return `postgres://${encodeURIComponent(part('user'))}:${encodeURIComponent(part('password'))}@${part('host')}:${part('port')}/${
		encodeURIComponent(part('database'))
	}`
}

describe.skipIf(provisioningUrl === null)('provision-database on a real Postgres', () => {
	const url = provisioningUrl === null ? '' : provisionerUrl(provisioningUrl)

	test("a first deploy creates the schema with its marker, applies both bundles, and hands Hyperdrive a login that lands in the application's schema", async () => {
		const appId = `pd${randomBytes(4).toString('hex')}`
		created.push({ appId, scope: 'stage' }, { appId, scope: 'prod' })
		const account: FakeCloudflareAccount = { hyperdrive: [], hyperdriveWrites: [] }
		const written = await provisionDatabase(input(url, appId, await migrationsDir(), account))
		expect(written?.id).toMatch(/^[0-9a-f]{32}$/)
		expect(written?.runtimeRole).toMatch(/^dml_/)
		expect(account.hyperdriveWrites?.map(({ method }) => method)).toEqual(['POST'])
		const runtime = PostgresDatabase.connect(originUrl(account, 0), { max: 1 })
		try {
			// The role's own `search_path`, which a pooler that sets none relies on.
			expect(await runtime.prepare('SELECT current_schema() AS schema').first()).toEqual({ schema: `app_${appId}` })
			await runtime.prepare("INSERT INTO notes (id, body) VALUES ('n1', 'hello')").run()
			expect(await runtime.prepare('SELECT count(*)::int AS count FROM fabrika_marker').first()).toEqual({ count: 0 })
		} finally {
			await runtime.close()
		}
		const admin = PostgresDatabase.connect(url, { max: 1 })
		try {
			expect(await admin.prepare(`SELECT obj_description('app_${appId}'::regnamespace, 'pg_namespace') AS marker`).first()).toEqual({
				marker: `iam.example.com/${appId}@stage`,
			})
		} finally {
			await admin.close()
		}
	})

	test("a deploy puts the approved contract's live triggers in place, and the login writes a change through them (ADR-0106)", async () => {
		const appId = `pd${randomBytes(4).toString('hex')}`
		created.push({ appId, scope: 'stage' }, { appId, scope: 'prod' })
		const account: FakeCloudflareAccount = { hyperdrive: [], hyperdriveWrites: [] }
		const directory = await migrationsDir()
		const logs: string[] = []
		const deploy = (tables: ProvisionDatabaseInput['contract']['tables']) =>
			provisionDatabase({
				...input(url, appId, directory, account),
				migrations: { ...input(url, appId, directory, account).migrations, framework: { migrations: FRAMEWORK_MIGRATIONS } },
				contract: { tables },
				log: (line) => logs.push(line),
			})
		await deploy({ notes: NOTES_TABLE })
		expect(logs.filter((line) => line.includes('live triggers'))).toEqual(['  live triggers brought to the contract: notes'])

		const runtime = PostgresDatabase.connect(originUrl(account, 0), { max: 1 })
		try {
			await runtime.prepare("INSERT INTO notes (id, body) VALUES ('n1', 'hello')").run()
			const told = `SELECT count(*) FILTER (WHERE topic LIKE 'notes@%')::int AS changes, max(topic) FILTER (WHERE topic LIKE '!%') AS standing,
count(*) FILTER (WHERE topic = '-*')::int AS ends FROM fabrika_live_changes`
			expect(await runtime.prepare(told).first()).toEqual({
				changes: 1,
				standing: liveStanding(contractLiveTables({ tables: { notes: NOTES_TABLE } })),
				ends: 0,
			})
			await deploy({ notes: { ...NOTES_TABLE, live: undefined } })
			await runtime.prepare("INSERT INTO notes (id, body) VALUES ('n2', 'quietly')").run()
			expect(await runtime.prepare(told).first()).toEqual({ changes: 1, standing: '!', ends: 1 })
		} finally {
			await runtime.close()
		}
	})

	test('a later deploy keeps the runtime password, and the config it PUTs still logs in', async () => {
		const appId = `pd${randomBytes(4).toString('hex')}`
		created.push({ appId, scope: 'stage' }, { appId, scope: 'prod' })
		const account: FakeCloudflareAccount = { hyperdrive: [], hyperdriveWrites: [] }
		const directory = await migrationsDir()
		const written = await provisionDatabase(input(url, appId, directory, account))
		// The first deploy created the config, a move onto the first slot; this one moves nothing.
		expect(written?.moved).toBe(true)
		expect(await provisionDatabase(input(url, appId, directory, account))).toEqual({
			id: written?.id ?? '',
			runtimeRole: written?.runtimeRole ?? '',
			moved: false,
		})
		expect(account.hyperdriveWrites?.map(({ method }) => method)).toEqual(['POST', 'PUT'])
		expect(originUrl(account, 1)).toBe(originUrl(account, 0))
		const runtime = PostgresDatabase.connect(originUrl(account, 1), { max: 1 })
		try {
			expect(await runtime.prepare('SELECT 1 AS one').first()).toEqual({ one: 1 })
		} finally {
			await runtime.close()
		}
	})

	test('a rotated provisioning credential moves the config to the other runtime role with the data intact, and a later deploy retires the old one', async () => {
		const appId = `pd${randomBytes(4).toString('hex')}`
		created.push({ appId, scope: 'stage' })
		const account: FakeCloudflareAccount = { hyperdrive: [], hyperdriveWrites: [] }
		const directory = await migrationsDir()
		const first = await provisionDatabase(input(url, appId, directory, account))
		await logIn(originUrl(account, 0), "INSERT INTO notes (id, body) VALUES ('kept', 'before the rotation')")
		const rotated = await rotatedCredential()
		// The deploy brings a migration too, applied by the migration role the new credential derives.
		await writeFile(join(directory, '20260102000000_more.sql'), 'CREATE TABLE more (id TEXT PRIMARY KEY);\n')
		const names = ['20260101000000_notes.sql', '20260102000000_more.sql']
		const logs: string[] = []
		const moved = await provisionDatabase({ ...input(rotated, appId, directory, account, 'stage', names), log: (line) => logs.push(line) })
		expect(moved?.id).toBe(first?.id ?? '')
		expect(moved?.runtimeRole).not.toBe(first?.runtimeRole)
		expect(moved?.runtimeRole).toMatch(/^dm2_/)
		expect(account.hyperdriveWrites?.map(({ method }) => method)).toEqual(['POST', 'PUT'])
		expect(logs.join('\n')).toContain('the provisioning credential in `DATABASE_URL` changed')
		expect(logs.join('\n')).not.toContain(PROVISIONER_PASSWORD)
		expect(moved?.moved).toBe(true)
		// The deploy that moved the config retires nothing: it records the move.
		expect(await retire(rotated, appId, moved)).toContain(`${userOf(account, 0)} still logs in: the Hyperdrive config moved to ${moved?.runtimeRole}`)
		// The running Worker reaches the data under either config until a later deploy retires the old one.
		for (const index of [0, 1]) {
			expect(await logIn(originUrl(account, index), "SELECT body FROM notes WHERE id = 'kept'")).toEqual([{ body: 'before the rotation' }])
			expect(await logIn(originUrl(account, index), 'SELECT count(*)::int AS n FROM more')).toEqual([{ n: 0 }])
		}
		// The next deploy, within the wait: an ordinary PUT over the moved role, and the old one still logs in.
		const second = await provisionDatabase(input(rotated, appId, directory, account, 'stage', names))
		expect(second).toEqual({ id: moved?.id ?? '', runtimeRole: moved?.runtimeRole ?? '', moved: false })
		expect(originUrl(account, 2)).toBe(originUrl(account, 1))
		expect(await retire(rotated, appId, second)).toContain('the Hyperdrive config has held')
		expect(await logIn(originUrl(account, 0), 'SELECT 1 AS one')).toEqual([{ one: 1 }])
		// Once the wait has passed, a session of the old config that ran a query recently still holds the retirement back.
		await elapse(moved?.runtimeRole ?? '', userOf(account, 0))
		const late = PostgresDatabase.connect(originUrl(account, 0), { max: 1 })
		try {
			await late.prepare('SELECT 1').run()
			expect(await retire(rotated, appId, second)).toContain(
				`1 session(s) of it are busy or were active in the last 15 min while the Hyperdrive config holds ${moved?.runtimeRole}`,
			)
		} finally {
			await late.close()
		}
		await elapse(moved?.runtimeRole ?? '', userOf(account, 0))
		expect(await retire(rotated, appId, second)).toContain(`${userOf(account, 0)} no longer logs in`)
		expect(await loginFailure(originUrl(account, 0))).toContain('password authentication failed')
		expect(await logIn(originUrl(account, 1), "SELECT body FROM notes WHERE id = 'kept'")).toEqual([{ body: 'before the rotation' }])
		expect(await retire(rotated, appId, second)).toContain(`only ${moved?.runtimeRole} logs in`)
	})

	test('a rotation whose Hyperdrive write or Worker deploy failed converges on the retry, and the old config logs in until it is retired', async () => {
		const appId = `pd${randomBytes(4).toString('hex')}`
		created.push({ appId, scope: 'stage' })
		const failures = { remaining: 1 }
		const account: FakeCloudflareAccount = { hyperdrive: [], hyperdriveWrites: [], hyperdriveWriteFailures: { remaining: 0 } }
		const directory = await migrationsDir()
		await provisionDatabase(input(url, appId, directory, account))
		const rotated = await rotatedCredential()
		// The PUT fails after the new role was prepared and the migration role reset: nothing reached Hyperdrive.
		const failing: FakeCloudflareAccount = { ...account, hyperdriveWriteFailures: failures }
		await expect(provisionDatabase(input(rotated, appId, directory, failing))).rejects.toThrow('updating the Hyperdrive config')
		expect(account.hyperdriveWrites?.map(({ method }) => method)).toEqual(['POST'])
		expect(await logIn(originUrl(account, 0), 'SELECT 1 AS one')).toEqual([{ one: 1 }])
		// The retry chooses the prepared role again: it already logs in with the new credential's password. The config still
		// names the first role, so this deploy knows that it moves it; the retirement records the move and retires nothing.
		const moved = await provisionDatabase(input(rotated, appId, directory, account))
		expect(moved?.runtimeRole).toMatch(/^dm2_/)
		expect(moved?.moved).toBe(true)
		expect(account.hyperdriveWrites?.map(({ method }) => method)).toEqual(['POST', 'PUT'])
		expect(await retire(rotated, appId, moved)).toContain('or was not recorded there yet')
		// Its Worker deploy fails too: the retirement ran before it, and both configs still log in.
		expect(await logIn(originUrl(account, 0), 'SELECT 1 AS one')).toEqual([{ one: 1 }])
		// The next deploy, once the wait has passed, retires the old role before its migrations, whether or not its own
		// Worker deploys; its retirement step then finds only the moved role logging in.
		await elapse(moved?.runtimeRole ?? '', userOf(account, 0))
		const logs: string[] = []
		const next = await provisionDatabase({ ...input(rotated, appId, directory, account), log: (line) => logs.push(line) })
		expect(next).toMatchObject({ runtimeRole: moved?.runtimeRole, moved: false })
		expect(logs.join('\n')).toContain(`${userOf(account, 0)} no longer logs in: the record of the earlier rotation showed`)
		expect(await retire(rotated, appId, next)).toContain(`only ${moved?.runtimeRole} logs in`)
		expect(await loginFailure(originUrl(account, 0))).toContain('password authentication failed')
		expect(await logIn(originUrl(account, 2), 'SELECT count(*)::int AS n FROM notes')).toEqual([{ n: 0 }])
	})

	test('the retirement never fails the deploy: a migration lock another environment holds is a warning, and the next deploy retires', async () => {
		const appId = `pd${randomBytes(4).toString('hex')}`
		created.push({ appId, scope: 'stage' })
		const account: FakeCloudflareAccount = { hyperdrive: [], hyperdriveWrites: [] }
		const directory = await migrationsDir()
		await provisionDatabase(input(url, appId, directory, account))
		const rotated = await rotatedCredential()
		const moved = await provisionDatabase(input(rotated, appId, directory, account))
		await retire(rotated, appId, moved)
		// The next deploy within the wait retires nothing before its migrations; its retirement step runs once the wait passed.
		const next = await provisionDatabase(input(rotated, appId, directory, account))
		await elapse(moved?.runtimeRole ?? '', userOf(account, 0))
		// Another environment of the application migrates: it holds the application's migration lock.
		const holder = PostgresDatabase.connect(url, { max: 1 })
		try {
			await holder.prepare(`SELECT pg_advisory_lock(${applicationMigrationLockKey(appId)})`).run()
			const logged = await retire(rotated, appId, next)
			expect(logged).toContain('warning: retire-database-role: the migration lock of app_')
			expect(logged).toContain(
				`if ${
					userOf(account, 0)
				}, the runtime role the Hyperdrive config does not hold, still logs in, it does until a later deploy retires it, or retire it by hand with the provisioning credential: \`ALTER ROLE ${
					userOf(account, 0)
				} NOLOGIN PASSWORD NULL;\``,
			)
			expect(logged).not.toContain(PROVISIONER_PASSWORD)
		} finally {
			await holder.close()
		}
		expect(await logIn(originUrl(account, 0), 'SELECT 1 AS one')).toEqual([{ one: 1 }])
		expect(await retire(rotated, appId, next)).toContain('no longer logs in')
	}, 30_000)

	test('a suspended environment cut off its data after a rotation: the deploy is refused until the slot the config names logs in again', async () => {
		const appId = `pd${randomBytes(4).toString('hex')}`
		created.push({ appId, scope: 'stage' })
		const account: FakeCloudflareAccount = { hyperdrive: [], hyperdriveWrites: [] }
		const directory = await migrationsDir()
		await provisionDatabase(input(url, appId, directory, account))
		const rotated = await rotatedCredential()
		const moved = await provisionDatabase(input(rotated, appId, directory, account))
		await retire(rotated, appId, moved)
		const live = moved?.runtimeRole ?? ''
		await elapse(live, userOf(account, 0))
		const logs: string[] = []
		await provisionDatabase({ ...input(rotated, appId, directory, account), log: (line) => logs.push(line) })
		expect(logs.join('\n')).toContain('no longer logs in')
		const retired = decodeURIComponent(new URL(originUrl(account, 0)).username)
		expect({ live: live.slice(0, 4), retired: retired.slice(0, 4) }).toEqual({ live: 'dm2_', retired: 'dml_' })
		const operator = async (statement: string): Promise<void> => {
			await logIn(rotated, statement)
		}
		// The operator's cut-off (cloudflare-platform.md, "Taking it offline"): NOLOGIN on the slot the config names.
		await operator(`ALTER ROLE ${live} NOLOGIN`)
		expect(await loginFailure(originUrl(account, 1))).toContain('not permitted to log in')
		const refusal = (): Promise<string> =>
			provisionDatabase(input(rotated, appId, directory, account)).then(
				() => '',
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			)
		const refused = await refusal()
		expect(refused).toContain('may not log in (NOLOGIN)')
		expect(refused).toContain(`the Hyperdrive config \`stage-${appId}-database\` names as its user`)
		expect(account.hyperdriveWrites?.map(({ method }) => method)).toEqual(['POST', 'PUT', 'PUT'])
		// LOGIN on the slot the config does not name revives nothing: it has no password since its retirement, and the deploy
		// still refuses for the slot the config names.
		await operator(`ALTER ROLE ${retired} LOGIN`)
		expect(await refusal()).toContain(`the runtime role ${live} of the environment may not log in (NOLOGIN)`)
		await operator(`ALTER ROLE ${retired} NOLOGIN`)
		// LOGIN on the slot the config names: it kept its password, the config connects, and the deploy goes on over it.
		await operator(`ALTER ROLE ${live} LOGIN`)
		expect(await logIn(originUrl(account, 1), 'SELECT count(*)::int AS n FROM notes')).toEqual([{ n: 0 }])
		expect(await provisionDatabase(input(rotated, appId, directory, account))).toEqual({ id: moved?.id ?? '', runtimeRole: live, moved: false })
		expect(originUrl(account, 3)).toBe(originUrl(account, 1))
	})

	test('the slot the config names cut off while a rotation is pending: a deploy is refused as a disabled login, with or without another credential', async () => {
		const appId = `pd${randomBytes(4).toString('hex')}`
		created.push({ appId, scope: 'stage' })
		const account: FakeCloudflareAccount = { hyperdrive: [], hyperdriveWrites: [] }
		const directory = await migrationsDir()
		await provisionDatabase(input(url, appId, directory, account))
		const rotated = await rotatedCredential()
		const moved = await provisionDatabase(input(rotated, appId, directory, account))
		// The deploy that moved the config records the move on the slot it holds; the old slot still logs in.
		expect(await retire(rotated, appId, moved)).toContain('still logs in')
		const live = moved?.runtimeRole ?? ''
		const old = userOf(account, 0)
		// The operator cuts off only the slot the config names, not both as "Taking it offline" says while a rotation is pending.
		await logIn(rotated, `ALTER ROLE ${live} NOLOGIN`)
		const refusal = (provisioning: string): Promise<string> =>
			provisionDatabase(input(provisioning, appId, directory, account)).then(
				() => '',
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			)
		// The same credential: not a changed password but the disabled login, naming the slot the config holds.
		const same = await refusal(rotated)
		expect(same).toContain(`the runtime role ${live} of the environment may not log in (NOLOGIN)`)
		// Another credential: the deploy does not take the cut-off slot back with the new password.
		const again = await refusal(await rotatedCredential())
		expect(again).toContain(`the runtime role ${live} of the environment may not log in (NOLOGIN)`)
		expect(account.hyperdriveWrites?.map(({ method }) => method)).toEqual(['POST', 'PUT'])
		expect(await loginFailure(originUrl(account, 1))).toContain('not permitted to log in')
		expect(await logIn(originUrl(account, 0), 'SELECT current_user AS who')).toEqual([{ who: old }])
		// LOGIN on the slot the config names brings the deploy back, over the same slot.
		await logIn(rotated, `ALTER ROLE ${live} LOGIN`)
		expect(await provisionDatabase(input(rotated, appId, directory, account))).toEqual({ id: moved?.id ?? '', runtimeRole: live, moved: false })
	})

	test('the slot the config names cut off before its move was recorded: no credential brings it back, and enabling it does', async () => {
		const appId = `pd${randomBytes(4).toString('hex')}`
		created.push({ appId, scope: 'stage' })
		const account: FakeCloudflareAccount = { hyperdrive: [], hyperdriveWrites: [] }
		const directory = await migrationsDir()
		await provisionDatabase(input(url, appId, directory, account))
		const second = await rotatedCredential()
		// The deploy moved the config and died before `retire-database-role`: no record says so in the database.
		const live = (await provisionDatabase(input(second, appId, directory, account)))?.runtimeRole ?? ''
		const old = userOf(account, 0)
		expect([live.slice(0, 4), old.slice(0, 4)]).toEqual(['dm2_', 'dml_'])
		await logIn(second, `ALTER ROLE ${live} NOLOGIN`)
		// A third credential, the one the config was written with, and the one before it, which the other slot still has.
		for (const credential of [await rotatedCredential(), second, url]) {
			const refused = await failureOf(provisionDatabase(input(credential, appId, directory, account)))
			expect(refused).toContain(`the runtime role ${live} of the environment may not log in (NOLOGIN)`)
			expect(refused).toContain(`\`ALTER ROLE ${live} LOGIN\``)
			expect(await loginFailure(originUrl(account, 1))).toContain('not permitted to log in')
		}
		expect(account.hyperdriveWrites?.map(({ method }) => method)).toEqual(['POST', 'PUT'])
		await logIn(second, `ALTER ROLE ${live} LOGIN`)
		expect(await provisionDatabase(input(second, appId, directory, account))).toMatchObject({ runtimeRole: live, moved: false })
	})

	test('a rotation whose write failed, then both slots disabled and the one the config names enabled again: the refusal names the prepared slot, and enabling it finishes the rotation', async () => {
		const appId = `pd${randomBytes(4).toString('hex')}`
		created.push({ appId, scope: 'stage' })
		const account: FakeCloudflareAccount = { hyperdrive: [], hyperdriveWrites: [] }
		const directory = await migrationsDir()
		await provisionDatabase(input(url, appId, directory, account))
		await logIn(originUrl(account, 0), "INSERT INTO notes (id, body) VALUES ('kept', 'before the rotation')")
		const rotated = await rotatedCredential()
		await expect(provisionDatabase(input(rotated, appId, directory, { ...account, hyperdriveWriteFailures: { remaining: 1 } }))).rejects.toThrow(
			'updating the Hyperdrive config',
		)
		const live = userOf(account, 0)
		const prepared = live.replace(/^dml_/, 'dm2_')
		const refusal = (over: Partial<FakeCloudflareAccount> = {}): Promise<string> =>
			failureOf(provisionDatabase(input(rotated, appId, directory, { ...account, ...over })))
		// "Taking it offline" while a rotation is pending: both slots disabled. The refusal names the one the config holds.
		for (const role of [live, prepared]) await logIn(rotated, `ALTER ROLE ${role} NOLOGIN`)
		expect(await refusal()).toContain(`the runtime role ${live} of the environment may not log in (NOLOGIN)`)
		await logIn(rotated, `ALTER ROLE ${live} LOGIN`)
		expect(await logIn(originUrl(account, 0), 'SELECT 1 AS one')).toEqual([{ one: 1 }])
		// The config works, so the refusal neither calls its role's password changed nor suggests deleting it.
		const refused = await refusal()
		expect(refused).toContain('a rotation to the provisioning credential in `DATABASE_URL` did not finish')
		expect(refused).toContain(`${prepared} may not log in since (NOLOGIN). The Hyperdrive config \`stage-${appId}-database\` still holds ${live}`)
		expect(refused).toContain(`\`ALTER ROLE ${prepared} LOGIN\``)
		// The same where Cloudflare does not say which role the config holds.
		const unknown = await refusal({ hyperdriveHidesUser: true })
		expect(unknown).toContain(`Nothing says whether the Hyperdrive config \`stage-${appId}-database\` moved to ${prepared} already`)
		for (const message of [refused, unknown]) {
			expect(message).not.toContain('delete the Hyperdrive config')
			expect(message).not.toContain('was changed in the database')
			expect(message).toContain('nothing was migrated or changed')
		}
		expect(account.hyperdriveWrites?.map(({ method }) => method)).toEqual(['POST'])
		await logIn(rotated, `ALTER ROLE ${prepared} LOGIN`)
		expect(await provisionDatabase(input(rotated, appId, directory, account))).toMatchObject({ runtimeRole: prepared, moved: true })
		for (const index of [0, 1]) {
			expect(await logIn(originUrl(account, index), "SELECT body FROM notes WHERE id = 'kept'")).toEqual([{ body: 'before the rotation' }])
		}
	})

	test('a third credential after a rotation whose write failed is refused naming the slot the config holds, and retiring the other one lets it rotate', async () => {
		const appId = `pd${randomBytes(4).toString('hex')}`
		created.push({ appId, scope: 'stage' })
		const account: FakeCloudflareAccount = { hyperdrive: [], hyperdriveWrites: [] }
		const directory = await migrationsDir()
		await provisionDatabase(input(url, appId, directory, account))
		const failing = { ...account, hyperdriveWriteFailures: { remaining: 1 } }
		await expect(provisionDatabase(input(await rotatedCredential(), appId, directory, failing))).rejects.toThrow('updating the Hyperdrive config')
		const live = userOf(account, 0)
		const prepared = live.replace(/^dml_/, 'dm2_')
		const third = await rotatedCredential()
		const refused = await failureOf(provisionDatabase(input(third, appId, directory, account)))
		expect(refused).toContain(`The Hyperdrive config \`stage-${appId}-database\` holds ${live}`)
		const advice = `ALTER ROLE ${prepared} NOLOGIN PASSWORD NULL;`
		expect(refused).toContain(advice)
		await logIn(third, advice)
		expect(await provisionDatabase(input(third, appId, directory, account))).toMatchObject({ runtimeRole: prepared, moved: true })
		// The config before the move and the one after it both log in.
		for (const index of [0, 1]) expect(await logIn(originUrl(account, index), 'SELECT 1 AS one')).toEqual([{ one: 1 }])
	})

	test("a config whose user Cloudflare leaves out or that names another role deploys by the database's records, and the log says so", async () => {
		const appId = `pd${randomBytes(4).toString('hex')}`
		created.push({ appId, scope: 'stage' })
		const account: FakeCloudflareAccount = { hyperdrive: [], hyperdriveWrites: [] }
		const silent = { ...account, hyperdriveHidesUser: true }
		const directory = await migrationsDir()
		const logs: string[] = []
		const deploy = (credential: string, cloudflare: FakeCloudflareAccount) => {
			logs.length = 0
			return provisionDatabase({ ...input(credential, appId, directory, cloudflare), log: (line) => logs.push(line) })
		}
		await deploy(url, account)
		expect(logs.join('\n')).not.toContain('goes by the records in the database')
		const rotated = await rotatedCredential()
		const moved = await deploy(rotated, silent)
		expect(moved).toMatchObject({ runtimeRole: userOf(account, 1), moved: true })
		const which = `the Hyperdrive config stage-${appId}-database logs in as`
		expect(logs.join('\n')).toContain(`Cloudflare does not say which role ${which}; the deploy goes by the records in the database`)
		// The record the retirement wrote names the slot the config holds, so cutting it off still stops every credential.
		expect(await retire(rotated, appId, moved)).toContain('still logs in')
		await logIn(rotated, `ALTER ROLE ${moved?.runtimeRole} NOLOGIN`)
		for (const credential of [rotated, await rotatedCredential()]) {
			expect(await failureOf(deploy(credential, silent))).toContain(`the runtime role ${moved?.runtimeRole} of the environment may not log in (NOLOGIN)`)
		}
		await logIn(rotated, `ALTER ROLE ${moved?.runtimeRole} LOGIN`)
		// Edited by hand to a role that is no slot of the environment: the deploy puts its own back, which is a move.
		for (const config of account.hyperdrive ?? []) config.user = 'someone_else'
		expect(await deploy(rotated, account)).toMatchObject({ runtimeRole: moved?.runtimeRole, moved: true })
		expect(logs.join('\n')).toContain(`${which} none of the environment's runtime roles; the deploy goes by the records in the database`)
	})

	test('a runtime role that changed its own password is refused, and deleting the config recovers it as a first provisioning', async () => {
		const appId = `pd${randomBytes(4).toString('hex')}`
		created.push({ appId, scope: 'stage' }, { appId, scope: 'prod' })
		const account: FakeCloudflareAccount = { hyperdrive: [], hyperdriveWrites: [] }
		const directory = await migrationsDir()
		await provisionDatabase(input(url, appId, directory, account))
		// Application code may always change its own role's password, whatever the platform grants.
		const runtime = PostgresDatabase.connect(originUrl(account, 0), { max: 1 })
		try {
			await runtime.prepare("INSERT INTO notes (id, body) VALUES ('kept', 'survives the recovery')").run()
			await runtime.prepare(`ALTER ROLE CURRENT_USER PASSWORD '${randomBytes(16).toString('hex')}'`).run()
		} finally {
			await runtime.close()
		}
		const refused = await provisionDatabase(input(url, appId, directory, account)).then(
			() => '',
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		)
		expect(refused).toContain(
			"while the migration role still does: the credential is the one the last deploy used, and the role's password was changed",
		)
		expect(refused).toContain('delete the Hyperdrive config `stage-' + appId + '-database` and deploy again')
		expect(refused).toContain('nothing was migrated or changed')
		expect(refused).not.toContain(PROVISIONER_PASSWORD)
		expect(account.hyperdriveWrites?.map(({ method }) => method)).toEqual(['POST'])
		// The operator deletes the config: the next deploy is the environment's first provisioning, which keeps the marked
		// schema and its rows, resets both passwords and creates a config again.
		account.hyperdrive?.splice(0)
		const recreated = await provisionDatabase(input(url, appId, directory, account))
		expect(recreated?.id).toMatch(/^[0-9a-f]{32}$/)
		expect(account.hyperdriveWrites?.map(({ method }) => method)).toEqual(['POST', 'POST'])
		const recovered = PostgresDatabase.connect(originUrl(account, 1), { max: 1 })
		try {
			expect(await recovered.prepare("SELECT body FROM notes WHERE id = 'kept'").first()).toEqual({ body: 'survives the recovery' })
		} finally {
			await recovered.close()
		}
		// And the deploy after it keeps the password again.
		await provisionDatabase(input(url, appId, directory, account))
		expect(account.hyperdriveWrites?.map(({ method }) => method)).toEqual(['POST', 'POST', 'PUT'])
	})

	test("a failed migration names its file, the server's message and the SQLSTATE, and no row value, URL or password", async () => {
		const appId = `pd${randomBytes(4).toString('hex')}`
		created.push({ appId, scope: 'stage' })
		const account: FakeCloudflareAccount = { hyperdrive: [], hyperdriveWrites: [] }
		const directory = await migrationsDir()
		await writeFile(join(directory, '20260102000000_email.sql'), 'ALTER TABLE notes ADD COLUMN email TEXT;\n')
		const names = ['20260101000000_notes.sql', '20260102000000_email.sql']
		await provisionDatabase(input(url, appId, directory, account, 'stage', names))
		await logIn(originUrl(account, 0), "INSERT INTO notes (id, body, email) VALUES ('a', 'x', 'row@value'), ('b', 'x', 'row@value'), ('c', 'x', NULL)")
		const failing = '20260103000000_failing.sql'
		const causes: ReadonlyArray<readonly [sql: string, server: string]> = [
			['ALTER TABLE notes ALTER COLUMN email SET NOT NULL', 'column "email" of relation "notes" contains null values (SQLSTATE 23502)'],
			// The server's DETAIL here is `Key (email)=(row@value) is duplicated.`
			['CREATE UNIQUE INDEX notes_email ON notes (email)', 'could not create unique index "notes_email" (SQLSTATE 23505)'],
			// Here the message itself quotes the row's value.
			['ALTER TABLE notes ALTER COLUMN email TYPE INTEGER USING email::integer', 'invalid input syntax for type integer: "…" (SQLSTATE 22P02)'],
			// A cast to a name, and a parser of the value, quote it under the SQLSTATE of a mistyped name and of a syntax error.
			['UPDATE notes SET email = email::regclass::text', 'relation "…" does not exist (SQLSTATE 42P01)'],
			["ALTER TABLE notes ALTER COLUMN email TYPE tsquery USING to_tsquery('simple', 'a ' || email)", 'syntax error in tsquery: "…" (SQLSTATE 42601)'],
			// A name the migration itself says is no value: the author needs it.
			['ALTER TABLE note ADD COLUMN extra TEXT', 'relation "note" does not exist (SQLSTATE 42P01)'],
			['ALTER TABLE notes DROP COLUMN missing', 'column "missing" of relation "notes" does not exist (SQLSTATE 42703)'],
			['CREATE INDEX notes_email ON notes email', 'syntax error at or near "email" (SQLSTATE 42601)'],
		]
		for (const [sql, server] of causes) {
			await writeFile(join(directory, failing), `${sql};\n`)
			const logs: string[] = []
			const failure = await failureOf(
				provisionDatabase({ ...input(url, appId, directory, account, 'stage', [...names, failing]), log: (line) => logs.push(line) }),
			)
			expect(failure).toBe(`provision-database: Postgres migration app/${failing} failed: ${server}`)
			for (const secret of ['row@value', PROVISIONER_PASSWORD, new URL(url).host]) expect(`${failure}\n${logs.join('\n')}`).not.toContain(secret)
		}
		expect(account.hyperdriveWrites?.map(({ method }) => method)).toEqual(['POST'])
	})

	test('a run cancelled during a migration finishes and records that file, starts no other and writes no config; a later deploy goes on', async () => {
		const appId = `pd${randomBytes(4).toString('hex')}`
		created.push({ appId, scope: 'stage' })
		const account: FakeCloudflareAccount = { hyperdrive: [], hyperdriveWrites: [] }
		const directory = await migrationsDir()
		await provisionDatabase(input(url, appId, directory, account))
		await writeFile(join(directory, '20260102000000_started.sql'), 'ALTER TABLE notes ADD COLUMN extra TEXT;\n')
		await writeFile(join(directory, '20260103000000_next.sql'), 'CREATE TABLE next (id TEXT PRIMARY KEY);\n')
		const names = ['20260101000000_notes.sql', '20260102000000_started.sql', '20260103000000_next.sql']
		const applied = async (): Promise<unknown[]> =>
			(await logIn(url, `SELECT name FROM app_${appId}.fabrika_migrations WHERE bundle = 'app' ORDER BY name`)).map((row) =>
				Reflect.get(Object(row), 'name')
			)
		const controller = new AbortController()
		// Another session reads the table, so the first file has started and waits for it when the run is cancelled.
		const reader = new SQL({ url, adapter: 'postgres', max: 1, prepare: false })
		try {
			const cancelled = await reader.begin(async (reading) => {
				await reading.unsafe(`LOCK TABLE app_${appId}.notes IN ACCESS SHARE MODE`)
				const run = failureOf(provisionDatabase({ ...input(url, appId, directory, account, 'stage', names), signal: controller.signal }))
				const waiting = `SELECT 1 FROM pg_locks WHERE NOT granted AND relation = 'app_${appId}.notes'::regclass`
				for (let tries = 0; (await logIn(url, waiting)).length === 0; tries++) {
					if (tries === 100) throw new Error('the migration never waited for the table')
					await Bun.sleep(20)
				}
				controller.abort(new Error('the run was cancelled'))
				return { run }
			})
			expect(await cancelled.run).toBe('the run was cancelled')
		} finally {
			await reader.close()
		}
		expect(await applied()).toEqual(names.slice(0, 2))
		expect(account.hyperdriveWrites?.map(({ method }) => method)).toEqual(['POST'])
		expect(await logIn(originUrl(account, 0), 'SELECT count(extra)::int AS n FROM notes')).toEqual([{ n: 0 }])
		await provisionDatabase(input(url, appId, directory, account, 'stage', names))
		expect(await applied()).toEqual(names)
		expect(account.hyperdriveWrites?.map(({ method }) => method)).toEqual(['POST', 'PUT'])
	})

	test('a provisioning password shorter than 20 characters is refused before the database or Cloudflare is reached', async () => {
		const account: FakeCloudflareAccount = { hyperdrive: [], hyperdriveWrites: [] }
		const short = new URL(url)
		short.password = 'short-password-019'
		const refused = await provisionDatabase(input(short.toString(), 'pdshort', await migrationsDir(), account)).then(
			() => '',
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		)
		expect(refused).toContain('the password in `DATABASE_URL` (`database.provisioningSecret`) is shorter than 20 characters')
		expect(refused).not.toContain('short-password-019')
		expect(account.hyperdriveWrites).toEqual([])
	})

	test('a provisioning URL that cannot be read is refused as that, not as a short password, before the database or Cloudflare is reached', async () => {
		const account: FakeCloudflareAccount = { hyperdrive: [], hyperdriveWrites: [], seen: [] }
		const directory = await migrationsDir()
		const { host, password } = new URL(url)
		const unreadable = [
			// Not percent-encoded: the `/` ends the authority, and the `%` starts no escape.
			`postgres://${PROVISIONER}:${password}/x@${host}/postgres`,
			`postgres://${PROVISIONER}:${password}%zz@${host}/postgres`,
			// The scheme left out: it parses, with the role as its scheme.
			`${PROVISIONER.replace('_', '-')}:${password}@${host}/postgres`,
			`"${url}"`,
		]
		for (const value of unreadable) {
			const refused = await failureOf(provisionDatabase(input(value, 'pdunread', directory, account)))
			expect(refused).toStartWith('provision-database: `DATABASE_URL` (`database.provisioningSecret`) cannot be read as a connection URL')
			for (const part of [value, password, host]) expect(refused).not.toContain(part)
		}
		expect(account.seen).toEqual([])
	})

	test("another environment's schema is refused before a Hyperdrive config is written, and the error names no credential", async () => {
		const appId = `pd${randomBytes(4).toString('hex')}`
		created.push({ appId, scope: 'stage' }, { appId, scope: 'prod' })
		const directory = await migrationsDir()
		await provisionDatabase(input(url, appId, directory, { hyperdrive: [], hyperdriveWrites: [] }, 'prod'))
		const account: FakeCloudflareAccount = { hyperdrive: [], hyperdriveWrites: [] }
		const failure = await provisionDatabase(input(url, appId, directory, account, 'stage')).then(
			() => '',
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		)
		expect(failure).toContain(`belongs to "iam.example.com/${appId}@prod"`)
		expect(failure).not.toContain(new URL(url).password)
		expect(account.hyperdriveWrites).toEqual([])
	})
})
