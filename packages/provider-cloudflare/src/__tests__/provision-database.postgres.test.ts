// `provision-database` against a REAL Postgres, through the platform's own provisioning (`@fabrika/platform-node`), with
// Cloudflare's Hyperdrive API faked. Skips without FABRIKA_TEST_POSTGRES_URL, which must be a superuser's; no URL is
// ever printed.

import { dropApplicationDatabase, PostgresDatabase } from '@fabrika/platform-node'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { platformDatabaseProvisioner, provisionDatabase, type ProvisionDatabaseInput } from '../provision-database'
import { type FakeCloudflareAccount, fakeCloudflareApi } from './helpers/cloudflare-api'

const URL_VAR = 'FABRIKA_TEST_POSTGRES_URL'
const provisioningUrl = process.env[URL_VAR] ?? null
if (provisioningUrl === null) console.warn(`provision-database.postgres.test.ts skipped: set ${URL_VAR} to run it`)

const FRAMEWORK = [{ name: '0001_framework.sql', sql: 'CREATE TABLE fabrika_marker (id TEXT PRIMARY KEY);\n' }]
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
	api: { accountId: 'acc-1', apiToken: 'tok-1', fetch: fakeCloudflareApi(account) },
	provisioner: platformDatabaseProvisioner,
	dryRun: false,
	signal: new AbortController().signal,
	log: () => {},
})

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
		const id = await provisionDatabase(input(url, appId, await migrationsDir(), account))
		expect(id).toMatch(/^[0-9a-f]{32}$/)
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

	test('a later deploy keeps the runtime password, and the config it PUTs still logs in', async () => {
		const appId = `pd${randomBytes(4).toString('hex')}`
		created.push({ appId, scope: 'stage' }, { appId, scope: 'prod' })
		const account: FakeCloudflareAccount = { hyperdrive: [], hyperdriveWrites: [] }
		const directory = await migrationsDir()
		const id = await provisionDatabase(input(url, appId, directory, account))
		expect(await provisionDatabase(input(url, appId, directory, account))).toBe(id)
		expect(account.hyperdriveWrites?.map(({ method }) => method)).toEqual(['POST', 'PUT'])
		expect(originUrl(account, 1)).toBe(originUrl(account, 0))
		const runtime = PostgresDatabase.connect(originUrl(account, 1), { max: 1 })
		try {
			expect(await runtime.prepare('SELECT 1 AS one').first()).toEqual({ one: 1 })
		} finally {
			await runtime.close()
		}
	})

	test('a rotated provisioning credential is refused before any write, a pending migration included, and the running config still logs in', async () => {
		const appId = `pd${randomBytes(4).toString('hex')}`
		created.push({ appId, scope: 'stage' }, { appId, scope: 'prod' })
		const account: FakeCloudflareAccount = { hyperdrive: [], hyperdriveWrites: [] }
		const directory = await migrationsDir()
		await provisionDatabase(input(url, appId, directory, account))
		// Another superuser of the same cluster: its password derives another runtime password.
		const role = `rot_${randomBytes(4).toString('hex')}`
		const password = randomBytes(12).toString('hex')
		roles.push(role)
		const admin = PostgresDatabase.connect(url, { max: 1 })
		try {
			await admin.prepare(`CREATE ROLE ${role} LOGIN SUPERUSER PASSWORD '${password}'`).run()
		} finally {
			await admin.close()
		}
		const rotated = new URL(url)
		rotated.username = role
		rotated.password = password
		// The deploy brings a migration too: it must not run under a credential the deploy then refuses.
		await writeFile(join(directory, '20260102000000_more.sql'), 'CREATE TABLE more (id TEXT PRIMARY KEY);\n')
		const names = ['20260101000000_notes.sql', '20260102000000_more.sql']
		await expect(provisionDatabase(input(rotated.toString(), appId, directory, account, 'stage', names))).rejects.toThrow(
			'nothing was migrated or changed',
		)
		expect(account.hyperdriveWrites?.map(({ method }) => method)).toEqual(['POST'])
		const check = PostgresDatabase.connect(url, { max: 1 })
		try {
			expect(await check.prepare(`SELECT to_regclass('app_${appId}.more')::text AS more`).first()).toEqual({ more: null })
		} finally {
			await check.close()
		}
		const runtime = PostgresDatabase.connect(originUrl(account, 0), { max: 1 })
		try {
			expect(await runtime.prepare('SELECT 1 AS one').first()).toEqual({ one: 1 })
		} finally {
			await runtime.close()
		}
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
		expect(refused).toContain("or the role's password was changed in the database (a role may always change its own); nothing was migrated or changed")
		expect(refused).toContain('delete the Hyperdrive config `stage-' + appId + '-database` and deploy again')
		expect(refused).not.toContain(PROVISIONER_PASSWORD)
		expect(account.hyperdriveWrites?.map(({ method }) => method)).toEqual(['POST'])
		// The operator deletes the config: the next deploy is the environment's first provisioning, which keeps the marked
		// schema and its rows, resets both passwords and creates a config again.
		account.hyperdrive?.splice(0)
		const id = await provisionDatabase(input(url, appId, directory, account))
		expect(id).toMatch(/^[0-9a-f]{32}$/)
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
