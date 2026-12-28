import {
	type ContractArtifact,
	contractDigest,
	FABRIKA_APPLICATION_OBJECT,
	FABRIKA_LIVE_TRIGGERS,
	FABRIKA_SUSPENDED,
	parseManagedEnvironment,
	SUSPENDED_VALUE,
} from '@fabrika/auth-core'
import {
	environmentDatabaseRoles,
	type PendingRetirement,
	type ProvisionApplicationDatabaseInput,
	type ProvisionedApplicationDatabase,
	type RuntimeSlotRefusal,
	type StandbyRetirement,
} from '@fabrika/platform-node'
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Worker } from 'oblaka-iac'
import { z } from 'zod'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import type { CloudflareAppConfig, CloudflareCollaborators, CommandResult, CommandSpec } from '..'
import { createCloudflareDeployer, defineApp, generateWranglerConfigs } from '..'
import { defaultCloudflareCollaborators } from '../collaborators'
import { PENDING_HYPERDRIVE_ID } from '../database'
import { LIVE_SINCE } from '../live-gate'
import { buildPlan } from '../plan'
import { POSTGRES_DATABASE_SINCE } from '../postgres-gate'
import type { DatabaseProvisioner, RetireStandbyInput } from '../provision-database'
import { type FakeCloudflareAccount, fakeCloudflareApi } from './helpers/cloudflare-api'
import { answerPostgresServer, stubPostgresServer } from './helpers/postgres-server'

const PROVISIONING = 'postgres://owner:pr%40vision-secret-0123456789@db.example.com:5432/notes_db'
/** When a deploy may retire the slot a rotation left, by the database's clock. */
const RETIRE_AT = Date.UTC(2026, 11, 24, 12, 15)
/** The environment's first runtime slot: what the deploy reads back from the config it wrote. */
const RUNTIME_ROLE = environmentDatabaseRoles('notes', 'stage').runtime
const RUNTIME = { host: 'db.example.com', port: 5432, database: 'notes_db', user: RUNTIME_ROLE, password: 'derived-runtime-password' }
const ENTRY = 'fabrika/entry.generated.ts'
const EXISTING = 'b'.repeat(32)
const FRAMEWORK = [{ name: '0001_webhooks.sql', sql: 'CREATE TABLE fabrika_webhook_bindings (id TEXT PRIMARY KEY);' }]

/** The checkout the runner installed: the application's CLI, its built SPA mounts and its migrations. */
const REPO = await mkdtemp(join(tmpdir(), 'fabrika-postgres-deploy-'))
const APP_DIR = join(REPO, 'app')
const linkCli = async (): Promise<void> => {
	const cli = join(APP_DIR, 'node_modules', '.bin', 'fabrika')
	await mkdir(dirname(cli), { recursive: true })
	await writeFile(cli, '')
}
await linkCli()
for (const mount of ['dist/app', 'dist/share']) {
	await mkdir(join(APP_DIR, mount), { recursive: true })
	await writeFile(join(APP_DIR, mount, 'index.html'), '<!doctype html>')
}
await mkdir(join(APP_DIR, 'db', 'migrations'), { recursive: true })
await writeFile(join(APP_DIR, 'db', 'migrations', '20260101000000_notes.sql'), 'CREATE TABLE notes (id TEXT PRIMARY KEY);\n')
const SERVER = await stubPostgresServer(REPO)

afterAll(async () => {
	await rm(REPO, { recursive: true, force: true })
})

interface Recorded {
	commands: CommandSpec[]
	provisioned: ProvisionApplicationDatabaseInput[]
	retired: RetireStandbyInput[]
	logs: string[]
	/** The application Worker's generated config as `wrangler deploy` read it from disk. */
	deployed: unknown[]
	order: string[]
}

let rec: Recorded
beforeEach(() => {
	rec = { commands: [], provisioned: [], retired: [], logs: [], deployed: [], order: [] }
})

const DATABASE = { kind: 'postgres', provisioningSecret: 'DATABASE_URL' } as const

/** A checkout's config is plain JavaScript: `database` reaches the deployer whatever its type says. */
const appConfig = (over: { readonly database?: unknown; readonly pipeline?: CloudflareAppConfig['pipeline']; readonly worker?: Worker } = {}) => {
	const config = defineApp({
		id: 'notes',
		...(over.pipeline === undefined ? {} : { pipeline: over.pipeline }),
		resources: () => over.worker ?? appWorker(),
	})
	return Object.assign(config, { database: 'database' in over ? over.database : DATABASE })
}

const appWorker = (raw: Record<string, unknown> = {}): Worker => {
	const worker = new Worker({ dir: '.', workers_dev: false, preview_urls: false, name: 'notes', compatibility_flags: [], bindings: {}, main: ENTRY })
	Object.assign(worker.options, raw)
	return worker
}

const succeeded = (spec: CommandSpec): CommandResult =>
	spec.args[0] === 'secret' && spec.args[1] === 'list' ? { exitCode: 0, stdout: '[]', stderr: '' } : answerPostgresServer(spec)

interface FakeDatabase {
	readonly refused?: RuntimeSlotRefusal
	readonly rotated?: boolean
	/** The provisioning retired the slot an earlier rotation left before its migrations. */
	readonly retiredEarly?: string
	readonly pending?: PendingRetirement
	readonly fails?: Error
	readonly retireFails?: Error
	/** What the retirement answers; by default a rotation is recorded, and an ordinary deploy finds only one slot logging in. */
	readonly retirement?: StandbyRetirement
	/** The application Worker's `wrangler deploy` fails, after the config was written. */
	readonly workerFails?: boolean
}

const provisioner = (database: FakeDatabase): DatabaseProvisioner => ({
	provision: async (input): Promise<ProvisionedApplicationDatabase> => {
		rec.order.push('provision-database')
		rec.provisioned.push(input)
		// The provisioning reports a retirement as it happens, before its migrations, which may fail after it.
		if (database.retiredEarly !== undefined) input.onRetired?.(database.retiredEarly)
		if (database.fails !== undefined) throw database.fails
		if (database.refused !== undefined) {
			return {
				state: 'refused',
				reason: database.refused,
				roles: [RUNTIME_ROLE],
				...(database.pending === undefined ? {} : { pending: database.pending }),
			}
		}
		return {
			state: 'provisioned',
			schema: 'app_notes',
			applied: ['fabrika/0001_webhooks.sql'],
			runtimeRole: RUNTIME_ROLE,
			runtime: RUNTIME,
			rotated: database.rotated ?? false,
			retired: database.retiredEarly ?? null,
		}
	},
	readMigrations: async () => [],
	retire: async (input) => {
		rec.order.push('retire-database-role')
		rec.retired.push(input)
		if (database.retireFails !== undefined) throw database.retireFails
		if (database.retirement !== undefined) return database.retirement
		return input.moved ? { state: 'waiting', role: 'dml_previous', reason: 'recorded', afterMs: 15 * 60_000, retireAt: RETIRE_AT } : { state: 'none' }
	},
})

const collaborators = (config: CloudflareAppConfig, account: FakeCloudflareAccount, database: FakeDatabase): CloudflareCollaborators => ({
	loadConfig: async () => ({ config, cwd: APP_DIR }),
	readContract: async () => notesArtifact,
	runCommand: async (spec) => {
		rec.commands.push(spec)
		if (spec.command === 'bun' && spec.args.join(' ') === 'install --frozen-lockfile') await linkCli()
		if (spec.command === 'wrangler' && spec.args[0] === 'deploy') {
			rec.order.push(`wrangler deploy ${spec.cwd === APP_DIR ? 'application' : 'proxy'}`)
			if (database.workerFails === true && spec.cwd === APP_DIR) return { exitCode: 1, stdout: '', stderr: 'upload failed' }
			if (spec.cwd === APP_DIR) {
				rec.deployed.push(JSON.parse((await readFile(join(spec.cwd, 'wrangler.jsonc'), 'utf8')).replace(/^\/\*\*[\s\S]*?\*\/\n/, '')))
			}
		}
		return succeeded(spec)
	},
	provision: async (input) => {
		if (input.definition === undefined) throw new Error('nothing to provision')
		rec.order.push('provision-resources')
		const { configs } = await generateWranglerConfigs(input.definition, input.env)
		// What oblaka writes: the application's config beside it (the proxy's lives in this package and is left alone).
		for (const generated of configs) {
			if (generated.config.name === 'stage-notes') await writeFile(join(APP_DIR, generated.path), generated.content)
		}
		return { wranglerConfigs: [...configs], wranglerConfig: configs[0]?.config ?? {} }
	},
	writeOutcome: async () => {},
	cloudflareApi: fakeCloudflareApi(account),
	databaseProvisioner: provisioner(database),
	frameworkMigrations: async () => FRAMEWORK,
	postgresServerDirectories: [SERVER],
})

interface DeployOptions {
	readonly config?: CloudflareAppConfig
	readonly account?: FakeCloudflareAccount
	readonly database?: FakeDatabase
	readonly storage?: 'postgres' | null
	readonly framework?: string
	readonly approved?: false
	readonly contract?: ContractArtifact
	readonly dryRun?: boolean
	readonly provisioningUrl?: string | null
	readonly secrets?: Readonly<Record<string, string>>
	readonly vars?: Readonly<Record<string, string>>
	readonly issuer?: string
	/** Managed variables beside the issuer, as Control hands them. */
	readonly managed?: Readonly<Record<string, string>>
	readonly installationApps?: readonly { readonly app: string; readonly env: string }[]
}

const deploy = (options: DeployOptions = {}) => {
	const config = options.config ?? appConfig()
	const contract = options.contract ?? notesArtifact
	const account = options.account ?? { hyperdrive: [] }
	return createCloudflareDeployer({ accountId: 'acc-1', apiToken: 'tok-1', collaborators: collaborators(config, account, options.database ?? {}) })({
		appId: 'notes',
		env: 'stage',
		domain: 'stage.example.com',
		cwd: REPO,
		configPath: 'app/fabrika.config.ts',
		secrets: options.secrets ?? {},
		vars: options.vars ?? {},
		...(options.provisioningUrl === null ? {} : { databaseProvisioningUrl: options.provisioningUrl ?? PROVISIONING }),
		managedEnvironment: parseManagedEnvironment({ ...options.managed, FABRIKA_IAM_ISSUER: options.issuer ?? 'https://iam.example.com' }),
		...(options.installationApps === undefined ? {} : { installationApps: options.installationApps }),
		...(options.approved === false ? {} : {
			approved: {
				kind: 'contract' as const,
				contract,
				contractDigest: contractDigest(contract),
				framework: options.framework ?? POSTGRES_DATABASE_SINCE,
				checker: POSTGRES_DATABASE_SINCE,
				...(options.storage === null ? {} : { storage: options.storage ?? 'postgres' }),
			},
		}),
		dryRun: options.dryRun ?? false,
		signal: new AbortController().signal,
		log: (line) => {
			rec.logs.push(line)
		},
	})
}

const failure = (result: Awaited<ReturnType<typeof deploy>>): string =>
	result.steps.flatMap((step) => step.error === undefined ? [] : [step.error]).join('\n')

const refusal = async (options: DeployOptions): Promise<string> =>
	deploy(options).then((result) => failure(result), (error: unknown) => (error instanceof Error ? error.message : String(error)))

describe('a Postgres environment deploys', () => {
	test('migrates and writes its Hyperdrive config between provisioning and the Worker, which binds it with Smart Placement', async () => {
		const account: FakeCloudflareAccount = { hyperdrive: [], hyperdriveWrites: [] }
		const result = await deploy({ account })
		expect(failure(result)).toBe('')
		expect(result.steps.map((step) => step.id)).toEqual(['check', 'provision-resources', 'provision-database', 'retire-database-role', 'deploy-worker'])
		expect(rec.order).toEqual([
			'provision-resources',
			'provision-database',
			'retire-database-role',
			'wrangler deploy application',
			'wrangler deploy proxy',
		])
		// The slot the config was written with is the one the retirement leaves logging in; a created config is a move.
		expect(rec.retired).toEqual([{
			provisioningUrl: PROVISIONING,
			provisioningSecret: 'DATABASE_URL',
			appId: 'notes',
			roleScope: 'stage',
			runtimeRole: RUNTIME_ROLE,
			moved: true,
		}])
		const created = account.hyperdrive?.[0]
		expect(created?.name).toBe('stage-notes-database')
		expect(account.hyperdriveWrites?.[0]?.body).toEqual({
			name: 'stage-notes-database',
			origin: { scheme: 'postgres', ...RUNTIME },
			caching: { disabled: true },
		})
		expect(rec.deployed).toHaveLength(1)
		expect(rec.deployed[0]).toMatchObject({
			hyperdrive: [{ binding: 'FABRIKA_DATABASE', id: created?.id }],
			placement: { mode: 'smart' },
		})
	})

	test('the application is told which live triggers the deploy puts in place, once its contract declares `realtime`', async () => {
		const { notes, ...tables } = notesArtifact.tables
		if (notes === undefined) throw new Error('the fixture has notes')
		const streams = [{ name: 'notes', when: null, columns: ['body', 'id'], kind: 'rows', readers: null }] as const
		const live = { key: 'id', nodes: [], person: null, version: null, streams }
		const realtime: ContractArtifact = { ...notesArtifact, realtime: true, tables: { ...tables, notes: { ...notes, live } } }
		expect(failure(await deploy({ contract: realtime, framework: LIVE_SINCE }))).toBe('')
		expect(failure(await deploy())).toBe('')
		const vars = z.array(z.object({ vars: z.record(z.string(), z.unknown()) })).parse(rec.deployed)
		const [standing] = rec.provisioned[0]?.liveTriggers?.functions ?? []
		expect(vars.map((of) => of.vars[FABRIKA_LIVE_TRIGGERS])).toEqual([standing?.standing ?? 'none', undefined])
	})

	test("asks the application's CLI for the Postgres entry, and runs its `db migrate` on the check's throwaway cluster only", async () => {
		await deploy()
		const lines = rec.commands.map((spec) => [spec.command.endsWith('fabrika') ? 'fabrika' : spec.command, ...spec.args].join(' '))
		expect(lines).toContain('fabrika app build --provider=cloudflare --config=fabrika.config.ts --database=postgres')
		// The environment's own database is migrated by the platform's provisioning, never by the checkout's CLI.
		expect(rec.commands.filter((spec) => spec.args.join(' ') === 'db migrate').map((spec) => spec.env?.['FABRIKA_APP_DATABASE_URL'])).toEqual([
			expect.stringMatching(/^postgresql:\/\/fabrika:[0-9a-f]{32}@localhost\/postgres\?path=/),
		])
		// No command of the deploy carries the provisioning URL, in its argv or its environment.
		expect(JSON.stringify(rec.commands)).not.toContain('vision-secret')
		expect(rec.logs.join('\n')).not.toContain('vision-secret')
	})

	test('a local `pipeline.build` never gets the provisioning URL the deploy reads from the same environment', async () => {
		process.env['DATABASE_URL'] = PROVISIONING
		try {
			const config = appConfig({ pipeline: { build: 'bun run build' } })
			expect(failure(await deploy({ config, approved: false, secrets: { DATABASE_URL: PROVISIONING } }))).toBe('')
			const build = rec.commands.find((spec) => spec.args.includes('bun run build'))
			if (build === undefined) throw new Error('the deploy ran no build')
			// What the real runner hands that command, over the environment this process holds.
			const printed = await defaultCloudflareCollaborators.runCommand({ ...build, command: 'env', args: [] })
			// Names and a boolean only, so a failure prints no value of the environment the suite runs in.
			const names = printed.stdout.trim().split('\n').map((line) => line.slice(0, line.indexOf('=')))
			expect(names).toContain('PATH')
			expect(names).not.toContain('DATABASE_URL')
			expect(printed.stdout.includes('vision-secret')).toBe(false)
		} finally {
			delete process.env['DATABASE_URL']
		}
	})

	test('provisions a first environment with its marker and a reset runtime password, and a later one keeping it', async () => {
		await deploy()
		expect(rec.provisioned[0]).toMatchObject({
			provisioningUrl: PROVISIONING,
			appId: 'notes',
			environment: { installation: 'iam.example.com', app: 'notes', environment: 'stage' },
			// The roles are named after the remote environment, the name every resource of the environment carries.
			roleScope: 'stage',
			firstProvisioning: true,
			migrationsDirectory: join(APP_DIR, 'db', 'migrations'),
			runtimePassword: 'reset',
		})
		expect(rec.provisioned[0]?.framework?.bundle).toBe('fabrika')
		expect(rec.provisioned[0]?.framework?.migrations.length).toBeGreaterThan(0)
		const account: FakeCloudflareAccount = {
			hyperdrive: [{ id: EXISTING, name: 'stage-notes-database', caching: { disabled: true } }],
			hyperdriveWrites: [],
		}
		const result = await deploy({ account })
		expect(failure(result)).toBe('')
		expect(rec.provisioned[1]).toMatchObject({ firstProvisioning: false, runtimePassword: 'keep' })
		expect(account.hyperdriveWrites?.map(({ method, id }) => [method, id])).toEqual([['PUT', EXISTING]])
		expect(rec.deployed.at(-1)).toMatchObject({ hyperdrive: [{ binding: 'FABRIKA_DATABASE', id: EXISTING }] })
	})

	test('on a service that routes by the login, the slot the config holds is read without the suffix, and SQL and the retirement get the bare role', async () => {
		const url = 'postgresql://owner.k3xv9qd2ma7t:provision-secret-0123456789@eu-central-1.pg.psdb.cloud:5432/notes?sslmode=verify-full'
		const at = (user: string): FakeCloudflareAccount => ({
			hyperdrive: [{ id: EXISTING, name: 'stage-notes-database', caching: { disabled: true }, user }],
		})
		expect(failure(await deploy({ provisioningUrl: url, account: at(`${RUNTIME_ROLE}.k3xv9qd2ma7t`) }))).toBe('')
		expect(rec.provisioned[0]?.pooledRole).toBe(RUNTIME_ROLE)
		expect(rec.retired[0]?.runtimeRole).toBe(RUNTIME_ROLE)
		// The same role of another branch is another database's: it says nothing about this one.
		await deploy({ provisioningUrl: url, account: at(`${RUNTIME_ROLE}.another0branch`) })
		expect(rec.provisioned[1]).toBeDefined()
		expect(rec.provisioned[1]?.pooledRole).toBeUndefined()
	})

	test("the marker's installation is the IAM issuer's host, a DNS name of up to 253 characters", async () => {
		// Five labels and `.com`: the first label's length sets the total, 253 with 49 characters.
		const host = (length: number): string => [`${'a'.repeat(length - 204)}`, ...Array.from({ length: 4 }, () => 'a'.repeat(49)), 'com'].join('.')
		expect([host(253).length, host(254).length]).toEqual([253, 254])
		expect(failure(await deploy({ issuer: `https://${host(253)}` }))).toBe('')
		expect(rec.provisioned[0]?.environment).toEqual({ installation: host(253), app: 'notes', environment: 'stage' })
		expect(await refusal({ issuer: `https://${host(254)}` })).toContain(
			"the IAM issuer's host cannot name this installation in the database's environment marker",
		)
		expect(rec.provisioned).toHaveLength(1)
	})

	test('its Hyperdrive config is named after the whole environment, so an application `<app>-database` beside it never shares it', async () => {
		// `notes-database` in `stage` holds the names under `stage-notes-database`; its own config is `…-database-database`.
		const installationApps = [{ app: 'notes', env: 'stage' }, { app: 'notes-database', env: 'stage' }]
		const neighbour = { id: EXISTING, name: 'stage-notes-database-database', caching: { disabled: true } }
		const account: FakeCloudflareAccount = { hyperdrive: [neighbour], hyperdriveWrites: [] }
		expect(failure(await deploy({ account, installationApps }))).toBe('')
		expect(rec.provisioned[0]?.firstProvisioning).toBe(true)
		expect(account.hyperdriveWrites?.map(({ method, body }) => [method, Reflect.get(Object(body), 'name')])).toEqual([[
			'POST',
			'stage-notes-database',
		]])
		expect(account.hyperdrive?.find((config) => config.id === EXISTING)?.name).toBe('stage-notes-database-database')
	})

	test('a runtime slot the deploy cannot hand Hyperdrive leaves the running config alone and fails before the Worker, naming the cause', async () => {
		const causes: ReadonlyArray<readonly [RuntimeSlotRefusal, string]> = [
			['password-changed', "the role's password was changed in the database (a role may always change its own)"],
			[
				'login-disabled',
				'may not log in (NOLOGIN), and the deploy hands Hyperdrive neither that role nor the other one while the role the config holds cannot connect (to cut an environment off its data while a rotation is pending, disable both roles). If the login was disabled on purpose (an environment taken offline and cut off its data), enable it again on the role the Hyperdrive config `stage-notes-database` names as its user',
			],
			[
				'rotation-unfinished',
				'Nothing says whether the Hyperdrive config `stage-notes-database` moved to',
			],
			['rotation-interrupted', 'a rotation of that credential did not finish before it changed again, and no record of it says which role'],
			[
				'retirement-pending',
				"the provisioning credential in `DATABASE_URL` changed again before the earlier rotation finished: the Hyperdrive config `stage-notes-database` holds dm2_notes, and dml_notes, which that rotation left, still logs in with the credential before it and cannot take the new one yet. To finish it, deploy again at or after 2026-12-24T12:15:00.000Z (the database's clock) (that deploy retires dml_notes and rotates to the new credential), or retire it now with the provisioning credential: `ALTER ROLE dml_notes NOLOGIN PASSWORD NULL;`, then deploy",
			],
		]
		for (const [refused, words] of causes) {
			rec.provisioned.length = 0
			const account: FakeCloudflareAccount = {
				hyperdrive: [{ id: EXISTING, name: 'stage-notes-database', caching: { disabled: true } }],
				hyperdriveWrites: [],
			}
			const pending: PendingRetirement = {
				active: 'dm2_notes',
				standby: 'dml_notes',
				wait: { state: 'waiting', role: 'dml_notes', reason: 'recent', remainingMs: 60_000, retireAt: RETIRE_AT },
			}
			const result = await deploy({ account, database: { refused, ...(refused === 'retirement-pending' ? { pending } : {}) } })
			expect(failure(result)).toContain(words)
			expect(failure(result)).toContain('nothing was migrated or changed')
			expect(failure(result)).not.toContain('vision-secret')
			expect(account.hyperdriveWrites).toEqual([])
			expect(rec.order).not.toContain('wrangler deploy application')
			expect(rec.order).not.toContain('retire-database-role')
		}
	})

	test('a rotated credential moves the config to the other slot, and only a later deploy retires the slot it left', async () => {
		const account: FakeCloudflareAccount = {
			hyperdrive: [{ id: EXISTING, name: 'stage-notes-database', caching: { disabled: true } }],
			hyperdriveWrites: [],
		}
		const result = await deploy({ account, database: { rotated: true } })
		expect(failure(result)).toBe('')
		expect(account.hyperdriveWrites?.map(({ method }) => method)).toEqual(['PUT'])
		// The deploy that moved the config tells the retirement so, which records the move and retires nothing.
		expect(rec.retired.map((input) => input.moved)).toEqual([true])
		const logs = rec.logs.join('\n')
		expect(logs).toContain('the provisioning credential in `DATABASE_URL` changed')
		expect(logs).toContain('dml_previous still logs in: the Hyperdrive config moved to')
		expect(logs).toContain('a deploy at least 15 min from now retires it')
		// The run ends with what finishes the rotation: when a deploy does, or the statement that does it by hand.
		expect(result.notices).toEqual([
			"rotation pending: dml_previous still logs in with the provisioning credential before the rotation. Deploy again at or after 2026-12-24T12:15:00.000Z (the database's clock) to retire it, or retire it by hand now with the provisioning credential: `ALTER ROLE dml_previous NOLOGIN PASSWORD NULL;` (after a leak of the old credential, do that now and end its sessions: `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = 'dml_previous';`)",
		])
		// The next deploy is an ordinary one over the moved slot: not a move, so the retirement may end the old login.
		rec.logs.length = 0
		rec.retired.length = 0
		const later = await deploy({ account, database: { retirement: { state: 'retired', role: 'dml_previous' } } })
		expect(failure(later)).toBe('')
		expect(rec.retired.map((input) => input.moved)).toEqual([false])
		expect(rec.logs.join('\n')).toContain('dml_previous no longer logs in')
		expect(later.notices).toBeUndefined()
		rec.logs.length = 0
		const recent = await deploy({
			account,
			database: { retirement: { state: 'waiting', role: 'dml_previous', reason: 'recent', remainingMs: 90_000, retireAt: RETIRE_AT } },
		})
		expect(rec.logs.join('\n')).toContain('a deploy in 2 min or later retires it')
		expect(recent.notices?.[0]).toContain('Deploy again at or after 2026-12-24T12:15:00.000Z')
		rec.logs.length = 0
		const sessions = await deploy({ account, database: { retirement: { state: 'waiting', role: 'dml_previous', reason: 'sessions', sessions: 3 } } })
		expect(rec.logs.join('\n')).toContain('3 session(s) of it are busy or were active in the last 15 min while the Hyperdrive config holds')
		expect(sessions.notices?.[0]).toStartWith(
			"rotation pending: 3 session(s) of dml_previous are busy or were active in the last 15 min, so it is not retired. Whoever holds the old credential can keep a session busy and hold the retirement off for as long as they like, and a further rotation is refused until dml_previous is retired. If nothing of yours connects as dml_previous, end them (`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = 'dml_previous';`) and deploy again, or retire it by hand now",
		)
		// A slot an earlier rotation left, retired by the provisioning before the migrations, is named in the log.
		rec.logs.length = 0
		const early = await deploy({ account, database: { retiredEarly: 'dml_previous' } })
		expect(failure(early)).toBe('')
		expect(rec.logs.join('\n')).toContain('dml_previous no longer logs in: the record of the earlier rotation showed')
		// A migration that fails after the retirement still leaves it in the run's log.
		rec.logs.length = 0
		const failed = await deploy({
			account,
			database: { retiredEarly: 'dml_previous', fails: new Error('provision-database: Postgres migration app/0002_more.sql failed') },
		})
		expect(failure(failed)).toContain('Postgres migration app/0002_more.sql failed')
		expect(rec.logs.join('\n')).toContain('dml_previous no longer logs in: the record of the earlier rotation showed')
	})

	test('a suspended environment whose credential rotated deploys offline over the moved config, and retires the slot it left', async () => {
		const account: FakeCloudflareAccount = {
			hyperdrive: [{ id: EXISTING, name: 'stage-notes-database', caching: { disabled: true } }],
			hyperdriveWrites: [],
		}
		// Control hands the switch on a deploy of a suspended environment; the rotation moves the config under the same id.
		const result = await deploy({ account, database: { rotated: true }, managed: { [FABRIKA_SUSPENDED]: SUSPENDED_VALUE } })
		expect(failure(result)).toBe('')
		expect(account.hyperdriveWrites).toEqual([{
			method: 'PUT',
			id: EXISTING,
			body: { name: 'stage-notes-database', origin: { scheme: 'postgres', ...RUNTIME }, caching: { disabled: true } },
		}])
		// The Worker binds the config by id, which the rotation kept, and holds the switch: it stays offline.
		expect(rec.deployed).toHaveLength(1)
		expect(rec.deployed[0]).toMatchObject({
			hyperdrive: [{ binding: 'FABRIKA_DATABASE', id: EXISTING }],
			vars: { [FABRIKA_SUSPENDED]: SUSPENDED_VALUE },
		})
		expect(rec.order.slice(-3)).toEqual(['retire-database-role', 'wrangler deploy application', 'wrangler deploy proxy'])
		expect(rec.retired.map((input) => ({ role: input.runtimeRole, moved: input.moved }))).toEqual([{ role: RUNTIME_ROLE, moved: true }])
	})

	test('a retirement runs whether or not the Worker deploys, and one that fails is a warning, never a failed run', async () => {
		const account: FakeCloudflareAccount = {
			hyperdrive: [{ id: EXISTING, name: 'stage-notes-database', caching: { disabled: true } }],
			hyperdriveWrites: [],
		}
		// A Worker deploy that keeps failing does not hold the retirement back: it acts on an earlier deploy's move.
		const failed = await deploy({ account, database: { workerFails: true, retirement: { state: 'retired', role: 'dml_previous' } } })
		expect(failed.steps.find((step) => step.error !== undefined)?.id).toBe('deploy-worker')
		expect(rec.order.indexOf('retire-database-role')).toBeLessThan(rec.order.indexOf('wrangler deploy application'))
		expect(rec.logs.join('\n')).toContain('dml_previous no longer logs in')
		rec.order.length = 0
		rec.logs.length = 0
		// The migration lock held by another environment's migration, or a dropped connection: the run goes on.
		const retiring = await deploy({
			account,
			database: { retireFails: new Error('retire-database-role: the migration lock of app_notes was not free') },
		})
		expect(failure(retiring)).toBe('')
		expect(retiring.steps.find((step) => step.id === 'retire-database-role')?.status).toBe('succeeded')
		const warning = retiring.notices?.[0] ?? ''
		expect(retiring.notices).toHaveLength(1)
		expect(warning).toMatch(
			/^warning: retire-database-role: the migration lock of app_notes was not free; if dm2_\w+, the runtime role the Hyperdrive config does not hold, still logs in, it does until a later deploy retires it, or retire it by hand with the provisioning credential: `ALTER ROLE dm2_\w+ NOLOGIN PASSWORD NULL;`$/,
		)
		expect(rec.logs.join('\n')).toContain(warning)
		expect(rec.order).toContain('wrangler deploy application')
		expect(rec.order).toContain('wrangler deploy proxy')
	})

	test('an authz schema is reconciled even when the retirement fails', async () => {
		const account: FakeCloudflareAccount = {
			hyperdrive: [{ id: EXISTING, name: 'stage-notes-database', caching: { disabled: true } }],
			hyperdriveWrites: [],
		}
		const config = appConfig()
		const result = await deploy({
			account,
			config: Object.assign(config, { schema: { scopes: [], actions: [], roles: {}, contract: true } }),
			database: { retireFails: new Error('retire-database-role: the database could not be reached') },
		})
		expect(failure(result)).toBe('')
		expect(result.steps.map((step) => [step.id, step.status])).toContainEqual(['reconcile-schema', 'succeeded'])
	})

	test('a check of the configs or the bundle that deploy-worker would fail runs before the migration', async () => {
		const assets = join(APP_DIR, 'linked-assets')
		await mkdir(assets, { recursive: true })
		await symlink('/etc', join(assets, 'etc'))
		const account: FakeCloudflareAccount = { hyperdrive: [], hyperdriveWrites: [] }
		const config = appConfig({ worker: appWorker({ assets: { binding: 'ASSETS', directory: 'linked-assets' } }) })
		const result = await deploy({ account, config })
		expect(failure(result)).toContain('assets directory `linked-assets` contains `etc`, which is a symbolic link')
		expect(result.steps.find((step) => step.error !== undefined)?.id).toBe('provision-database')
		expect(rec.provisioned).toEqual([])
		expect(account.hyperdriveWrites).toEqual([])
		expect(rec.order).not.toContain('wrangler deploy application')
	})

	test('a provisioning password shorter than 20 characters is refused by name before anything is read or written', async () => {
		const account: FakeCloudflareAccount = { hyperdrive: [], hyperdriveWrites: [] }
		const short = 'postgres://owner:nineteen-chars-pw01@db.example.com:5432/notes_db?sslmode=require'
		const refused = failure(await deploy({ account, provisioningUrl: short }))
		expect(refused).toContain('the password in `DATABASE_URL` (`database.provisioningSecret`) is shorter than 20 characters')
		expect(refused).not.toContain('nineteen-chars-pw01')
		expect(refused).not.toContain('db.example.com')
		expect(rec.provisioned).toEqual([])
		expect(account.hyperdriveWrites).toEqual([])
		// Twenty characters, percent-decoded as the server checks it.
		const twenty = 'postgres://owner:twenty%40chars-pw-0001@db.example.com:5432/notes_db?sslmode=require'
		expect(failure(await deploy({ provisioningUrl: twenty }))).toBe('')
	})

	test('a failed provisioning deploys nothing, and its error is what the provisioner said', async () => {
		const result = await deploy({ database: { fails: new Error('provision-database: schema app_notes belongs to "x/notes@prod"') } })
		expect(failure(result)).toContain('belongs to')
		expect(rec.order).not.toContain('wrangler deploy application')
	})

	test('a dry run writes nothing and carries the pending id', async () => {
		const account: FakeCloudflareAccount = { hyperdrive: [], hyperdriveWrites: [] }
		const result = await deploy({ account, dryRun: true })
		expect(failure(result)).toBe('')
		expect(rec.provisioned).toEqual([])
		expect(account.hyperdriveWrites).toEqual([])
		expect(rec.logs.join('\n')).toContain('[dry-run] would write the Hyperdrive config stage-notes-database')
		expect(rec.logs.join('\n')).toContain('fabrika db migrate and fabrika db codegen --verify on a throwaway PostgreSQL 18')
	})

	test('the application Worker carries everything the Postgres runtime reads, and no object variable', async () => {
		const result = await deploy()
		expect(failure(result)).toBe('')
		const deployed = rec.deployed[0]
		expect(deployed).toMatchObject({
			main: ENTRY,
			hyperdrive: [{ binding: 'FABRIKA_DATABASE' }],
			placement: { mode: 'smart' },
			// The job object keeps the `v0001` SQLite class: it stores nothing, and only its alarm is used.
			migrations: [{ tag: 'v0001', new_sqlite_classes: ['FabrikaApplication'] }, { tag: 'v0002', new_sqlite_classes: ['FabrikaService'] }],
			durable_objects: {
				bindings: [{ name: 'FABRIKA_APPLICATION', class_name: 'FabrikaApplication' }, { name: 'FABRIKA_SERVICE', class_name: 'FabrikaService' }],
			},
			r2_buckets: [{ binding: 'FABRIKA_FILES', bucket_name: 'stage-notes-files' }],
		})
		const crons: unknown = typeof deployed === 'object' && deployed !== null ? Reflect.get(Reflect.get(deployed, 'triggers') ?? {}, 'crons') : undefined
		expect(Array.isArray(crons) && crons.length === 1).toBe(true)
		const vars: unknown = typeof deployed === 'object' && deployed !== null ? Reflect.get(deployed, 'vars') : undefined
		expect(Object.keys(typeof vars === 'object' && vars !== null ? vars : {}).filter((name) => name.startsWith('FABRIKA_APPLICATION_OBJECT'))).toEqual(
			[],
		)
	})

	test('a Postgres environment gets no ops channel', async () => {
		const result = await deploy()
		expect(failure(result)).toBe('')
		const vars: unknown = typeof rec.deployed[0] === 'object' && rec.deployed[0] !== null ? Reflect.get(rec.deployed[0], 'vars') : undefined
		expect(typeof vars === 'object' && vars !== null && FABRIKA_APPLICATION_OBJECT in vars).toBe(false)
	})
})

describe('what a Postgres deploy refuses before anything runs', () => {
	test('a storage Control approved that the config does not declare, in both directions', async () => {
		expect(await refusal({ config: appConfig({ database: undefined }) })).toContain('Control approved Postgres for this environment')
		expect(await refusal({ storage: null })).toContain('declares a Postgres `database`, and Control approved none')
	})

	test('an application below the gate', async () => {
		expect(await refusal({ framework: '0.9.0-dev.112' })).toContain('which an application on framework 0.9.0-dev.112 cannot run on Cloudflare')
	})

	test('a malformed database field', async () => {
		expect(await refusal({ config: appConfig({ database: { kind: 'postgres', provisioningSecret: 'DATABASE_URL', url: 'x' } }) })).toContain(
			"`database` is not `{ kind: 'postgres', provisioningSecret: '<SECRET>' }`",
		)
	})

	test('the provisioning secret declared for the Worker, or its value under another name', async () => {
		expect(await refusal({ config: appConfig({ pipeline: { secrets: ['DATABASE_URL'] } }), secrets: { DATABASE_URL: PROVISIONING } })).toContain(
			'`database.provisioningSecret` `DATABASE_URL` is declared in pipeline.secrets or pipeline.vars',
		)
		const copied = await refusal({ config: appConfig({ pipeline: { vars: ['PG'] } }), vars: { PG: PROVISIONING } })
		expect(copied).toContain("`PG` holds the database's provisioning URL or its password")
		expect(copied).not.toContain('vision-secret')
		const workerVar = await refusal({ config: appConfig({ worker: appWorker({ vars: { PASSWORD: 'pr@vision-secret-0123456789' } }) }) })
		expect(workerVar).toContain('`PASSWORD` holds')
	})

	test('an account token without the Hyperdrive permission, by the permission it lacks and before the database is reached', async () => {
		const refused = await refusal({ account: { hyperdriveRefused: true } })
		expect(refused).toContain('needs the permission "Hyperdrive Edit"')
		expect(rec.provisioned).toEqual([])
	})

	test("a PlanetScale URL of the pooler's port or of a login without its branch, before Cloudflare or the database is reached", async () => {
		const url = (user: string, port: number): string =>
			`postgresql://${user}:provision-secret-0123456789@eu.pg.psdb.cloud:${port}/notes?sslmode=require`
		const account: FakeCloudflareAccount = { hyperdrive: [], hyperdriveWrites: [] }
		for (
			const [provisioningUrl, reason] of [[url('owner.k3xv9qd2ma7t', 6432), 'the direct connection, port 5432'], [
				url('owner', 5432),
				'`<role>.<branch id>`',
			]] as const
		) {
			const refused = await refusal({ account, provisioningUrl })
			expect(refused).toContain(reason)
			expect(refused).toContain('`DATABASE_URL`')
			expect(refused).not.toContain('provision-secret')
		}
		expect(rec.provisioned).toEqual([])
		expect(account.hyperdriveWrites).toEqual([])
	})

	test('a provisioning secret with no value for the environment', async () => {
		expect(await refusal({ provisioningUrl: null })).toContain('the application secret `DATABASE_URL` (`database.provisioningSecret`) is not set')
	})

	test('an application Worker named outside the application, whose environment Control could not take offline', async () => {
		// Control writes to no Worker of a name longer than Cloudflare's 63 characters, nor of one with other characters.
		for (const name of ['web', 'notesweb', 'notes-web_ui', `notes-${'a'.repeat(60)}`]) {
			expect(await refusal({ config: appConfig({ worker: appWorker({ name }) }) })).toContain(`the application Worker \`${name}\` would run as`)
		}
		expect(rec.order).toEqual([])
		for (const name of ['notes', 'notes-web']) {
			expect(await refusal({ config: appConfig({ worker: appWorker({ name }) }), dryRun: true })).toBe('')
		}
	})

	test('an authored Hyperdrive binding or placement', async () => {
		for (const raw of [{ hyperdrive: [{ binding: 'DB', id: 'c'.repeat(32) }] }, { placement: { mode: 'smart' } }]) {
			expect(await refusal({ config: appConfig({ worker: appWorker(raw) }) })).toContain('which the platform writes for an environment on Postgres')
		}
	})

	test('a private service beside Postgres', async () => {
		const contract: ContractArtifact = {
			...notesArtifact,
			services: {
				render: { image: `registry.example.com/render@sha256:${'a'.repeat(64)}`, port: 8080, vcpu: 0.25, memoryMib: 256, maxInstances: 1, egress: [] },
			},
		}
		expect(await refusal({ contract })).toContain('the private service `render`, which an environment on Postgres does not run yet')
	})

	test('a contract that owns its database (ADR-0098 rule 8)', async () => {
		expect(await refusal({ contract: { ...notesArtifact, database: 'owned' } })).toContain('`database: owned`')
	})
})

describe('what a platform upgrade keeps deploying on SQLite (ADR-0062)', () => {
	test('an application that declares CLOUDFLARE_API_TOKEN, whose value comes from its own run; a local deploy refuses the name', async () => {
		for (const pipeline of [{ secrets: ['CLOUDFLARE_API_TOKEN'] }, { vars: ['CLOUDFLARE_API_TOKEN'] }]) {
			const config = appConfig({ database: undefined, pipeline })
			const values = { CLOUDFLARE_API_TOKEN: 'its-own' }
			expect(await refusal({ config, storage: null, secrets: values, vars: values })).toBe('')
			expect(await refusal({ config, approved: false })).toContain('`CLOUDFLARE_API_TOKEN` is the name of the account token')
		}
	})

	test('a contract that owns its database', async () => {
		const contract: ContractArtifact = { ...notesArtifact, database: 'owned' }
		expect(await refusal({ config: appConfig({ database: undefined }), storage: null, contract })).toBe('')
	})
})

describe('what a deploy on SQLite refuses', () => {
	test('an authored Hyperdrive binding or placement on SQLite, which only the platform writes', async () => {
		for (const raw of [{ hyperdrive: [{ binding: 'DB', id: 'c'.repeat(32) }] }, { placement: { mode: 'smart' } }]) {
			const result = await refusal({ config: appConfig({ database: undefined, worker: appWorker(raw) }), storage: null })
			expect(result).toContain('which only the platform writes, and only into the application Worker of an environment on Postgres')
		}
	})
})

describe('the plan', () => {
	const worker = appWorker()
	test('an environment on SQLite plans exactly as before', () => {
		const config = defineApp({ id: 'notes', resources: () => worker })
		expect(buildPlan(config, worker, { regeneratesEntry: true })).toEqual(buildPlan(config, worker, { regeneratesEntry: true }, false))
		expect(buildPlan(config, worker, { regeneratesEntry: true }).map((step) => step.id)).toEqual(['check', 'provision-resources', 'deploy-worker'])
	})

	test("a Postgres environment's step comes right after provisioning", () => {
		const config = defineApp({ id: 'notes', resources: () => worker })
		expect(buildPlan(config, worker, null, true).map((step) => step.kind)).toEqual([
			'provision-resources',
			'provision-database',
			'retire-database-role',
			'deploy-worker',
		])
	})

	test('the pending id is no Hyperdrive id a config is ever created with', () => {
		expect(PENDING_HYPERDRIVE_ID).toBe('0'.repeat(32))
	})
})
