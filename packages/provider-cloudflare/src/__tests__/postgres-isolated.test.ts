import { printedSchemaTypes, SCHEMA_TYPES_BEGIN, SCHEMA_TYPES_END, SCHEMA_TYPES_FILE } from '@fabrika/app/build'
import { type ContractArtifact, contractDigest, parseManagedEnvironment } from '@fabrika/auth-core'
import type { ProvisionApplicationDatabaseInput } from '@fabrika/platform-node'
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import { generateWranglerConfigs } from '..'
import { assertBuildLayout, readBuildManifest } from '../build-manifest'
import { type CloudflareCollaborators, type CommandResult, type CommandSpec, defaultCloudflareCollaborators } from '../collaborators'
import { deployCloudflareBundle } from '../command'
import { buildCloudflareBundle } from '../isolated-build'
import { openPrebuiltApplication } from '../isolated-deploy'
import { readFrameworkPostgresMigrations } from '../postgres-bundle'
import { POSTGRES_DATABASE_SINCE } from '../postgres-gate'
import { createCloudflareDeployer } from '../provider'
import { platformDatabaseProvisioner } from '../provision-database'
import { APPROVED_ACCESS_FILE_ENV, DEPLOY_VALUES_FILE_ENV, type RunnerApprovedAccess } from '../runner-protocol'
import { fakeCloudflareApi } from './helpers/cloudflare-api'
import { answerPostgresServer, isRunning, realPostgresServer, stubPostgresServer } from './helpers/postgres-server'

// The two halves of an isolated deploy of a Postgres environment (ADR-0086, ADR-0065 §10): the build copies the application's
// migrations and the framework's at the application's own release as data; the deploy applies that copy with the
// platform's own code and never runs the checkout's `fabrika db migrate`.

const PROVIDER = resolve(import.meta.dir, '..', '..')
const CLI = resolve(PROVIDER, '..', 'cli', 'src', 'index.ts')
/** The environment's own database, which only the deploy half may reach. */
const PROVISIONING = 'postgres://owner:a-long-random-provisioning-secret@db.example.com/demo?sslmode=require'
const FRAMEWORK = [
	{ name: '0001_webhooks.sql', sql: 'CREATE TABLE fabrika_webhook_bindings (id TEXT PRIMARY KEY);\n' },
	{ name: '0002_job_leases.sql', sql: 'CREATE TABLE fabrika_job_leases (job TEXT PRIMARY KEY);\n' },
]

const roots: string[] = []
afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

const access = (storage: 'postgres' | null, contract: ContractArtifact = notesArtifact): RunnerApprovedAccess => ({
	kind: 'contract',
	contract,
	contractDigest: contractDigest(contract),
	framework: POSTGRES_DATABASE_SINCE,
	checker: POSTGRES_DATABASE_SINCE,
	...(storage === null ? {} : { storage, provisioningSecret: 'DATABASE_URL' }),
})

/** What the checkout's install links: the real CLI, and the provider package its config imports by name. */
const install = async (dir: string): Promise<void> => {
	for (const [name, target] of [[join('.bin', 'fabrika'), CLI], [join('@fabrika', 'provider-cloudflare'), PROVIDER]] as const) {
		const link = join(dir, 'node_modules', name)
		await mkdir(dirname(link), { recursive: true })
		await rm(link, { force: true })
		await symlink(target, link)
	}
}

const MIGRATION = '20260101000000_notes.sql'

/** An application whose config the CLI settles as an author's: `defineApp` imported by name, `database` a literal. */
const fixture = async (options: { readonly database?: 'postgres' | 'sqlite'; readonly build?: string; readonly migration?: string } = {}) => {
	const root = await mkdtemp(join(tmpdir(), 'fabrika-postgres-isolated-'))
	roots.push(root)
	const app = join(root, 'app')
	for (const dir of ['fabrika', 'dist/app', 'dist/share', 'db/migrations']) await mkdir(join(app, dir), { recursive: true })
	await writeFile(join(app, 'fabrika', 'entry.generated.ts'), 'export default {}\n')
	await writeFile(join(app, 'db', 'migrations', MIGRATION), options.migration ?? 'CREATE TABLE notes (id TEXT NOT NULL PRIMARY KEY);\n')
	await writeFile(join(app, 'db', 'migrations', 'README.md'), 'not a migration\n')
	await install(app)
	const fields = [
		"id: 'demo'",
		...(options.build === undefined ? [] : [`pipeline: { build: ${JSON.stringify(options.build)} }`]),
		...(options.database === 'sqlite' ? [] : ["database: { kind: 'postgres', provisioningSecret: 'DATABASE_URL' }"]),
	]
	await writeFile(
		join(app, 'fabrika.config.ts'),
		`import { defineApp } from '@fabrika/provider-cloudflare'\n\nexport default defineApp({ ${fields.join(', ')} })\n`,
	)
	return { root, app, out: join(root, 'out'), server: await stubPostgresServer(root) }
}

interface BuildRun {
	/** The commands the build ran, also when it failed. */
	readonly commands?: CommandSpec[]
	readonly logs?: string[]
	/** PostgreSQL's server directory: `initdb`, `pg_ctl` and the application's `fabrika db …` then run for real. */
	readonly server?: string
	/** Runs `fabrika db …` for real, without a server: an SQLite application needs none. */
	readonly cli?: true
	/** Where the server binaries are looked for; the stub's directory by default. */
	readonly directories?: readonly string[]
	readonly signal?: AbortSignal
	/** Answers a command before the stub does. */
	readonly answer?: (spec: CommandSpec) => Promise<CommandResult | null>
}

const isDatabaseCommand = (spec: CommandSpec): boolean => basename(spec.command) === 'fabrika' && spec.args[0] === 'db'

const build = async (fx: Awaited<ReturnType<typeof fixture>>, approved: RunnerApprovedAccess, options: BuildRun = {}) => {
	const commands = options.commands ?? []
	const { server } = options
	await buildCloudflareBundle({
		env: 'stage',
		configPath: 'fabrika.config.ts',
		cwd: fx.app,
		outDir: fx.out,
		approved,
		values: { vars: {}, managed: {} },
		dryRun: false,
		signal: options.signal ?? new AbortController().signal,
		log: (line) => {
			options.logs?.push(line)
		},
		frameworkMigrations: async () => FRAMEWORK,
		collaborators: {
			loadConfig: defaultCloudflareCollaborators.loadConfig,
			readContract: async () => notesArtifact,
			runCommand: async (spec): Promise<CommandResult> => {
				commands.push(spec)
				const answered = await options.answer?.(spec)
				if (answered !== undefined && answered !== null) return answered
				if (spec.command === 'bun' && spec.args[0] === 'install') await install(spec.cwd)
				if ((server !== undefined || options.cli === true) && isDatabaseCommand(spec)) return defaultCloudflareCollaborators.runCommand(spec)
				if (server !== undefined && dirname(spec.command) === server) return defaultCloudflareCollaborators.runCommand(spec)
				if (spec.command === 'wrangler') {
					const outdir = spec.args[spec.args.indexOf('--outdir') + 1] ?? ''
					await mkdir(outdir, { recursive: true })
					await writeFile(join(outdir, 'entry.generated.js'), 'export default {}\n')
				}
				return answerPostgresServer(spec)
			},
			postgresServerDirectories: options.directories ?? [server ?? fx.server],
		},
	})
	return commands
}

describe('the isolated build of a Postgres environment', () => {
	test("copies the application's migrations and the framework's as data, records them, and builds the Postgres entry", async () => {
		const fx = await fixture()
		const commands = await build(fx, access('postgres'))
		const manifest = await readBuildManifest(fx.out)
		expect(manifest.database).toEqual({
			kind: 'postgres',
			provisioningSecret: 'DATABASE_URL',
			migrations: { app: [MIGRATION], framework: ['0001_webhooks.sql', '0002_job_leases.sql'] },
		})
		expect(await readdir(join(fx.out, 'postgres', 'app'))).toEqual([MIGRATION])
		expect((await readdir(join(fx.out, 'postgres', 'framework'))).sort()).toEqual(['0001_webhooks.sql', '0002_job_leases.sql'])
		await assertBuildLayout(fx.out)
		const entry = commands.find((spec) => spec.args[0] === 'app' && spec.args[1] === 'build')
		expect(entry?.args).toEqual(['app', 'build', '--provider=cloudflare', '--config=fabrika.config.ts', '--database=postgres'])
	})

	test('refuses a config whose database Control did not approve, in both directions', async () => {
		await expect(build(await fixture(), access(null))).rejects.toThrow('declares a Postgres `database`, and Control approved none')
		await expect(build(await fixture({ database: 'sqlite' }), access('postgres'))).rejects.toThrow('Control approved Postgres for this environment')
	})

	test('an environment on SQLite copies nothing for Postgres and builds the entry as before', async () => {
		const fx = await fixture({ database: 'sqlite' })
		const commands = await build(fx, access(null))
		expect((await readBuildManifest(fx.out)).database).toBeUndefined()
		expect(await readdir(fx.out)).not.toContain('postgres')
		expect(commands.find((spec) => spec.args[1] === 'build')?.args).toEqual(['app', 'build', '--provider=cloudflare', '--config=fabrika.config.ts'])
	})
})

/** A command of the build by its program's name and its words, so an assertion holds no temporary path. */
const words = (spec: CommandSpec): string => [basename(spec.command), ...spec.args.filter((arg) => !arg.includes('='))].join(' ')

/** The private directory of the throwaway cluster, from the data directory `initdb` was asked to create. */
const clusterOf = (commands: readonly CommandSpec[]): string => {
	const data = commands.flatMap((spec) => spec.args).find((arg) => arg.startsWith('--pgdata='))
	if (data === undefined) throw new Error('the build created no cluster')
	return dirname(data.slice('--pgdata='.length))
}

/** The commands of the schema check: from the first of the server's programs to the bundler. */
const schemaCheck = (commands: readonly CommandSpec[]): readonly CommandSpec[] => {
	const first = commands.findIndex((spec) => basename(spec.command) === 'initdb')
	return first === -1 ? [] : commands.slice(first).filter((spec) => spec.command !== 'wrangler')
}

const SERVER_START = ['initdb --version', 'initdb --no-sync --no-instructions', 'pg_ctl --wait start']
const SERVER_STOP = 'pg_ctl --wait stop'
const TABLELESS: ContractArtifact = { ...notesArtifact, tables: {} }

describe('the schema check of a Postgres build', () => {
	test('migrates a throwaway cluster from scratch, checks the schema types on it, stops it and removes it', async () => {
		const fx = await fixture()
		let during: string[] = []
		const commands = await build(fx, access('postgres'), {
			answer: async (spec) => {
				const data = /\?path=(.+)$/.exec(spec.env?.['FABRIKA_APP_DATABASE_URL'] ?? '')?.[1]
				if (data !== undefined) during = await readdir(decodeURIComponent(data))
				return null
			},
		})
		const checks = schemaCheck(commands)
		expect(checks.map(words)).toEqual([...SERVER_START, 'fabrika db migrate', 'fabrika db codegen --verify', SERVER_STOP])
		const cluster = clusterOf(commands)
		// A unix socket in the private directory is the only way in, so a sandbox without network reaches it.
		expect(checks[2]?.args).toContain(`--options=-c listen_addresses= -c unix_socket_directories=${cluster} -c fsync=off`)
		const urls = new Set<string>()
		for (const spec of checks) {
			const { FABRIKA_APP_DATABASE_URL: url, FABRIKA_APP_ID: app, ...rest } = spec.env ?? {}
			expect(Object.keys(rest).filter((name) => !['PATH', 'HOME', 'TMPDIR'].includes(name))).toEqual([])
			// Only the application's CLI gets a database, never the server's own programs.
			expect([app, url].map((value) => value !== undefined)).toEqual(Array(2).fill(isDatabaseCommand(spec)))
			if (!isDatabaseCommand(spec)) continue
			expect(app).toBe('notes')
			urls.add(url)
		}
		// One password for the whole check, new on every build.
		expect([...urls].map((url) => url.replace(/:[0-9a-f]{32}@/, ':<password>@'))).toEqual([
			`postgresql://fabrika:<password>@localhost/postgres?path=${encodeURIComponent(cluster)}`,
		])
		// The password is on disk only while `initdb` reads it.
		expect(during).toEqual([])
		expect(existsSync(cluster)).toBe(false)
	})

	test("the environment's own database URL is in no command's arguments or environment, whatever this process holds", async () => {
		const fx = await fixture({ build: 'make' })
		process.env['DATABASE_URL'] = PROVISIONING
		try {
			const commands = await build(fx, access('postgres'))
			expect(commands.map(words)).toContain('sh -c make')
			expect(commands.map(words)).toContain('fabrika db migrate')
			for (const spec of commands) {
				// What the real runner hands the command, over the environment this process holds.
				const printed = await defaultCloudflareCollaborators.runCommand({ ...spec, command: 'env', args: [], cwd: fx.root })
				expect(printed.stdout).not.toBe('')
				expect([words(spec), printed.stdout.includes('provisioning-secret'), spec.args.join(' ').includes('provisioning-secret')])
					.toEqual([words(spec), false, false])
			}
		} finally {
			delete process.env['DATABASE_URL']
		}
	})

	test('a failed migration, cluster or start fails the build by its name, and the cluster is stopped and removed', async () => {
		for (
			const [fails, message, ran] of [
				['fabrika db migrate', 'check failed: fabrika db migrate (exit 1): the cause', ['fabrika db migrate']],
				['initdb --no-sync --no-instructions', 'check: the throwaway PostgreSQL could not be created (exit 1): the cause', []],
				['pg_ctl --wait start', 'check: the throwaway PostgreSQL did not start (exit 1): the cause', []],
			] as const
		) {
			const fx = await fixture()
			const commands: CommandSpec[] = []
			const answer = async (spec: CommandSpec) => words(spec) === fails ? { exitCode: 1, stdout: '', stderr: 'the cause' } : null
			await expect(build(fx, access('postgres'), { commands, answer })).rejects.toThrow(message)
			expect(commands.filter(isDatabaseCommand).map(words)).toEqual([...ran])
			expect(words(commands.at(-1) ?? { command: '', args: [], cwd: '' })).toBe(SERVER_STOP)
			expect(existsSync(clusterOf(commands))).toBe(false)
		}
	})

	test('an aborted build stops the cluster and removes it, with a command the abort does not reach', async () => {
		const fx = await fixture()
		const commands: CommandSpec[] = []
		const abort = new AbortController()
		const answer = async (spec: CommandSpec) => {
			if (words(spec) === 'fabrika db migrate') abort.abort()
			return null
		}
		await expect(build(fx, access('postgres'), { commands, answer, signal: abort.signal })).rejects.toThrow('deploy cancelled')
		expect(commands.find((spec) => words(spec) === 'fabrika db migrate')?.signal?.aborted).toBe(true)
		expect(commands.map(words).slice(-2)).toEqual(['fabrika db migrate', SERVER_STOP])
		expect(commands.at(-1)?.signal).toBeUndefined()
		expect(existsSync(clusterOf(commands))).toBe(false)
	})

	test('a machine without PostgreSQL 18 fails the build with what to install, and never skips the check', async () => {
		const fx = await fixture()
		const older: BuildRun['answer'] = async (spec) =>
			spec.args[0] === '--version' ? { exitCode: 0, stdout: 'initdb (PostgreSQL) 16.10 (Ubuntu 16.10-0ubuntu0.24.04.1)\n', stderr: '' } : null
		for (const options of [{ directories: [] }, { directories: [join(fx.root, 'none')] }, { answer: older }]) {
			const commands: CommandSpec[] = []
			await expect(build(fx, access('postgres'), { ...options, commands })).rejects.toThrow(
				"check: this machine has no PostgreSQL 18 server (`initdb` and `pg_ctl`) to check a Postgres application's schema on; install `postgresql-18` from apt.postgresql.org",
			)
			expect(commands.some((spec) => isDatabaseCommand(spec) || spec.command === 'wrangler')).toBe(false)
		}
	})

	test('a contract without a table checks its migrations on the cluster too: stale types are printed, a failed migration fails', async () => {
		const stale = async (spec: CommandSpec) => {
			if (!isDatabaseCommand(spec) || spec.args[1] !== 'codegen') return null
			if (spec.args.includes('--verify')) return { exitCode: 1, stdout: '', stderr: 'stale' }
			await mkdir(dirname(join(spec.cwd, SCHEMA_TYPES_FILE)), { recursive: true })
			await writeFile(join(spec.cwd, SCHEMA_TYPES_FILE), 'regenerated\n')
			return null
		}
		const logs: string[] = []
		const commands = await build(await fixture(), access('postgres', TABLELESS), { answer: stale, logs })
		expect(schemaCheck(commands).map(words)).toEqual([
			...SERVER_START,
			'fabrika db migrate',
			'fabrika db codegen --verify',
			'fabrika db codegen',
			SERVER_STOP,
		])
		expect(new Set(commands.filter(isDatabaseCommand).map((spec) => spec.env?.['FABRIKA_APP_DATABASE_URL'])).size).toBe(1)
		expect(logs).toContain('00001|regenerated')
		expect(logs).toContain('  commit these schema types with the first table policy')
		const broken = async (spec: CommandSpec) => words(spec) === 'fabrika db migrate' ? { exitCode: 1, stdout: '', stderr: 'broken' } : null
		await expect(build(await fixture(), access('postgres', TABLELESS), { answer: broken })).rejects.toThrow('check failed: fabrika db migrate')
		// Without a migration there is nothing to check, so no cluster either.
		const empty = await fixture()
		await rm(join(empty.app, 'db', 'migrations', MIGRATION))
		expect(schemaCheck(await build(empty, access('postgres', TABLELESS), { directories: [] }))).toEqual([])
	})
})

/** The schema types a failed build printed, as an author commits them from the run's log. */
const printedFile = (logs: readonly string[]): string => {
	const printed = logs.slice(logs.indexOf(SCHEMA_TYPES_BEGIN) + 1, logs.indexOf(SCHEMA_TYPES_END))
	const source = printed.map((entry) => `${entry.slice(entry.indexOf('|') + 1)}\n`).join('')
	expect(printedSchemaTypes(source).slice(1, -1)).toEqual(printed)
	return source
}

/** What an author does with a stale file: the build fails and prints it, they commit it, and the build passes. */
const expectSchemaLoop = async (
	storage: 'postgres' | null,
	run: BuildRun,
): Promise<{ readonly passed: readonly CommandSpec[]; readonly types: string }> => {
	const database = storage === null ? 'sqlite' as const : 'postgres' as const
	const logs: string[] = []
	await expect(build(await fixture({ database }), access(storage), { ...run, logs })).rejects.toThrow(
		`check failed: schema types are stale (exit 1): fabrika: ${SCHEMA_TYPES_FILE} is stale`,
	)
	const types = printedFile(logs)
	const fx = await fixture({ database })
	await mkdir(dirname(join(fx.app, SCHEMA_TYPES_FILE)), { recursive: true })
	await writeFile(join(fx.app, SCHEMA_TYPES_FILE), types)
	const passed = await build(fx, access(storage), run)
	expect((await readBuildManifest(fx.out)).appId).toBe('demo')
	expect(await readFile(join(fx.app, SCHEMA_TYPES_FILE), 'utf8')).toBe(types)
	return { passed, types }
}

describe("the schema check with the application's real CLI", () => {
	test('an application on SQLite needs no server and no database variable', async () => {
		const { passed, types } = await expectSchemaLoop(null, { cli: true, directories: [] })
		expect(types).toContain('notes')
		expect(schemaCheck(passed)).toEqual([])
		expect(passed.filter(isDatabaseCommand).map(words)).toEqual(['fabrika db codegen --verify'])
		for (const spec of passed.filter(isDatabaseCommand)) {
			expect(Object.keys(spec.env ?? {}).filter((name) => !['PATH', 'HOME', 'TMPDIR'].includes(name))).toEqual([])
		}
	})
})

const server = await realPostgresServer('postgres-isolated.test.ts')
describe.skipIf(server === null)("the schema check with the application's real CLI on a real PostgreSQL 18", () => {
	const real: BuildRun = server === null ? {} : { server }

	test('an application with a table passes, and stale types fail and print the file to commit', async () => {
		const { passed, types } = await expectSchemaLoop('postgres', real)
		expect(types).toContain('notes')
		expect(schemaCheck(passed).map(words)).toEqual([...SERVER_START, 'fabrika db migrate', 'fabrika db codegen --verify', SERVER_STOP])
		expect(existsSync(clusterOf(passed))).toBe(false)
	}, 30_000)

	test('a broken migration fails the build and names itself and its cause', async () => {
		const fx = await fixture({ migration: 'CREATE TABLE notes (id TEXT PRIMARY KEY);\nALTER TABLE missing ADD COLUMN title TEXT;\n' })
		const commands: CommandSpec[] = []
		const failure = await build(fx, access('postgres'), { ...real, commands }).then(() => '', (error: unknown) => String(error))
		expect(failure).toContain('check failed: fabrika db migrate (exit 1)')
		expect(failure).toContain(`app/${MIGRATION}`)
		expect(failure).toContain('relation "missing" does not exist')
		expect(existsSync(clusterOf(commands))).toBe(false)
	}, 30_000)

	test('a migration that runs when the build is aborted leaves no server behind', async () => {
		const fx = await fixture({ migration: "CREATE TABLE notes (id TEXT PRIMARY KEY);\nINSERT INTO notes SELECT 'slow' FROM pg_sleep(60);\n" })
		const commands: CommandSpec[] = []
		const abort = new AbortController()
		let pid = 0
		const answer = async (spec: CommandSpec) => {
			if (words(spec) !== 'fabrika db migrate') return null
			pid = Number((await readFile(join(clusterOf(commands), 'data', 'postmaster.pid'), 'utf8')).split('\n')[0])
			expect(isRunning(pid)).toBe(true)
			setTimeout(() => abort.abort(), 1500)
			return null
		}
		await expect(build(fx, access('postgres'), { ...real, commands, answer, signal: abort.signal })).rejects.toThrow(
			'check failed: fabrika db migrate (exit 143)',
		)
		expect(words(commands.at(-1) ?? { command: '', args: [], cwd: '' })).toBe(SERVER_STOP)
		expect(isRunning(pid)).toBe(false)
		expect(existsSync(clusterOf(commands))).toBe(false)
	}, 30_000)
})

describe('the deploy of a Postgres build', () => {
	const deploy = async (fx: Awaited<ReturnType<typeof fixture>>) => {
		const prebuilt = await openPrebuiltApplication(fx.out, 'stage')
		const provisioned: ProvisionApplicationDatabaseInput[] = []
		const collaborators: CloudflareCollaborators = {
			loadConfig: async () => ({ config: prebuilt.config, cwd: prebuilt.appDir }),
			readContract: async () => prebuilt.contract,
			runCommand: async (spec) => ({ exitCode: 0, stdout: spec.args[0] === 'secret' ? '[]' : '', stderr: '' }),
			provision: async (input) => {
				if (input.definition === undefined) throw new Error('nothing to provision')
				const { configs } = await generateWranglerConfigs(input.definition, input.env)
				for (const generated of configs) {
					if (generated.config.name === 'stage-demo') await writeFile(resolve(prebuilt.appDir, generated.path), generated.content)
				}
				return { wranglerConfigs: [...configs], wranglerConfig: configs[0]?.config ?? {} }
			},
			writeOutcome: async () => {},
			cloudflareApi: fakeCloudflareApi({ hyperdrive: [] }),
			// The platform's own reader of the copied files; the database itself is a stand-in here.
			databaseProvisioner: {
				readMigrations: platformDatabaseProvisioner.readMigrations,
				provision: async (input) => {
					provisioned.push(input)
					return {
						state: 'provisioned',
						schema: 'app_demo',
						applied: [],
						runtimeRole: 'run_demo',
						runtime: { host: 'db.example.com', port: 5432, database: 'demo', user: 'run_demo', password: 'derived' },
						rotated: false,
						retired: null,
					}
				},
				retire: async () => ({ state: 'none' }),
			},
		}
		const result = await createCloudflareDeployer({
			accountId: 'acc-1',
			apiToken: 'tok-deploy',
			collaborators,
			prebuilt: { main: prebuilt.main, ...(prebuilt.postgres === null ? {} : { postgres: prebuilt.postgres }) },
		})({
			appId: 'demo',
			env: 'stage',
			cwd: prebuilt.appDir,
			configPath: join(prebuilt.appDir, prebuilt.manifest.configFile),
			secrets: {},
			vars: {},
			databaseProvisioningUrl: PROVISIONING,
			managedEnvironment: parseManagedEnvironment({ FABRIKA_IAM_ISSUER: 'https://iam.example.com' }),
			approved: {
				...access('postgres'),
				contract: { ...notesArtifact, app: 'demo' },
				contractDigest: contractDigest({ ...notesArtifact, app: 'demo' }),
			},
			dryRun: false,
			signal: new AbortController().signal,
			log: () => {},
		})
		return { result, provisioned, prebuilt }
	}

	test("applies the build's copy: the application's directory and the framework's files at the application's release", async () => {
		const fx = await fixture()
		await build(fx, access('postgres'))
		const { result, provisioned, prebuilt } = await deploy(fx)
		expect(result.steps.flatMap((step) => step.error === undefined ? [] : [step.error])).toEqual([])
		expect(result.steps.map((step) => step.id)).toEqual(['provision-resources', 'provision-database', 'retire-database-role', 'deploy-worker'])
		expect(prebuilt.config).toMatchObject({ database: { kind: 'postgres', provisioningSecret: 'DATABASE_URL' } })
		expect(provisioned[0]?.migrationsDirectory).toBe(join(fx.out, 'postgres', 'app'))
		expect(provisioned[0]?.framework).toEqual({ bundle: 'fabrika', migrations: FRAMEWORK })
	})

	test('a migration file the manifest does not list is not applied: the deploy fails before the database', async () => {
		const fx = await fixture()
		await build(fx, access('postgres'))
		await writeFile(join(fx.out, 'postgres', 'app', '20270101000000_planted.sql'), 'DROP TABLE notes;\n')
		const { result, provisioned } = await deploy(fx)
		expect(result.steps.find((step) => step.id === 'provision-database')?.error).toContain(
			"the build's application migrations are not the files its manifest lists",
		)
		expect(provisioned).toEqual([])
	})
})

describe('the provisioning secret of a deploy of a build', () => {
	test('is the one Control approved: a config that names another is refused before the deployer starts', async () => {
		const fx = await fixture()
		await build(fx, access('postgres'))
		const accessFile = join(fx.root, 'access.json')
		const valuesFile = join(fx.root, 'values.json')
		await writeFile(valuesFile, JSON.stringify({ DATABASE_URL: 'postgres://owner:secret@db.example.com/demo' }))
		const saved = { values: process.env[DEPLOY_VALUES_FILE_ENV], access: process.env[APPROVED_ACCESS_FILE_ENV] }
		process.env[APPROVED_ACCESS_FILE_ENV] = accessFile
		process.env[DEPLOY_VALUES_FILE_ENV] = valuesFile
		try {
			const demo = { contract: { ...notesArtifact, app: 'demo' }, contractDigest: contractDigest({ ...notesArtifact, app: 'demo' }) }
			for (
				const [approved, named] of [
					[{ ...access('postgres'), ...demo, provisioningSecret: 'OTHER_DB' }, '`OTHER_DB`'],
					[{ ...access('postgres'), ...demo, provisioningSecret: undefined }, 'none'],
				] as const
			) {
				await writeFile(accessFile, JSON.stringify(approved))
				await expect(deployCloudflareBundle({ env: 'stage', bundleDir: fx.out })).rejects.toThrow(
					`the config names the provisioning secret \`DATABASE_URL\`, and Control approved ${named}`,
				)
			}
		} finally {
			for (const [name, value] of [[DEPLOY_VALUES_FILE_ENV, saved.values], [APPROVED_ACCESS_FILE_ENV, saved.access]] as const) {
				if (value === undefined) delete process.env[name]
				else process.env[name] = value
			}
		}
	})
})

describe("the framework's migrations at the application's release", () => {
	test('are the `@fabrika/db` its own `@fabrika/app` resolves, checked as data', async () => {
		const migrations = await readFrameworkPostgresMigrations(resolve(import.meta.dir, '..', '..'))
		const { FRAMEWORK_MIGRATIONS } = await import('@fabrika/db/migrations')
		expect(migrations.map((migration) => migration.name)).toEqual(FRAMEWORK_MIGRATIONS.map((migration) => migration.name))
	})

	test('an application without `@fabrika/app` cannot be read', async () => {
		const root = await mkdtemp(join(tmpdir(), 'fabrika-no-app-'))
		roots.push(root)
		await expect(readFrameworkPostgresMigrations(root)).rejects.toThrow("the framework's Postgres migrations")
	})
})
