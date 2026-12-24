import { contractDigest, parseManagedEnvironment } from '@fabrika/auth-core'
import type { ProvisionApplicationDatabaseInput } from '@fabrika/platform-node'
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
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

// The two halves of an isolated deploy of a Postgres environment (ADR-0086, ADR-0065 §10): the build copies the application's
// migrations and the framework's at the application's own release as data; the deploy applies that copy with the
// platform's own code and never runs the checkout's `fabrika db migrate`.

const PROVIDER = resolve(import.meta.dir, '..', 'index.ts')
const FRAMEWORK = [
	{ name: '0001_webhooks.sql', sql: 'CREATE TABLE fabrika_webhook_bindings (id TEXT PRIMARY KEY);\n' },
	{ name: '0002_job_leases.sql', sql: 'CREATE TABLE fabrika_job_leases (job TEXT PRIMARY KEY);\n' },
]

const roots: string[] = []
afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

const access = (storage: 'postgres' | null): RunnerApprovedAccess => ({
	kind: 'contract',
	contract: notesArtifact,
	contractDigest: contractDigest(notesArtifact),
	framework: POSTGRES_DATABASE_SINCE,
	checker: POSTGRES_DATABASE_SINCE,
	...(storage === null ? {} : { storage, provisioningSecret: 'DATABASE_URL' }),
})

const linkCli = async (dir: string): Promise<void> => {
	await mkdir(join(dir, 'node_modules', '.bin'), { recursive: true })
	await writeFile(join(dir, 'node_modules', '.bin', 'fabrika'), '')
}

const fixture = async (database = "{ kind: 'postgres', provisioningSecret: 'DATABASE_URL' }") => {
	const root = await mkdtemp(join(tmpdir(), 'fabrika-postgres-isolated-'))
	roots.push(root)
	const app = join(root, 'app')
	for (const dir of ['fabrika', 'dist/app', 'dist/share', 'db/migrations']) await mkdir(join(app, dir), { recursive: true })
	await writeFile(join(app, 'fabrika', 'entry.generated.ts'), 'export default {}\n')
	await writeFile(join(app, 'db', 'migrations', '20260101000000_notes.sql'), 'CREATE TABLE notes (id TEXT PRIMARY KEY);\n')
	await writeFile(join(app, 'db', 'migrations', 'README.md'), 'not a migration\n')
	await linkCli(app)
	await writeFile(
		join(app, 'fabrika.config.ts'),
		`import { defineApp } from ${JSON.stringify(PROVIDER)}
const config = defineApp({ id: 'demo' })
export default Object.assign(config, { database: ${database} })
`,
	)
	return { root, app, out: join(root, 'out') }
}

const build = async (fx: Awaited<ReturnType<typeof fixture>>, approved: RunnerApprovedAccess) => {
	const commands: CommandSpec[] = []
	await buildCloudflareBundle({
		env: 'stage',
		configPath: 'fabrika.config.ts',
		cwd: fx.app,
		outDir: fx.out,
		approved,
		values: { vars: {}, managed: {} },
		dryRun: false,
		signal: new AbortController().signal,
		log: () => {},
		frameworkMigrations: async () => FRAMEWORK,
		collaborators: {
			loadConfig: defaultCloudflareCollaborators.loadConfig,
			readContract: async () => notesArtifact,
			runCommand: async (spec): Promise<CommandResult> => {
				commands.push(spec)
				if (spec.command === 'bun' && spec.args[0] === 'install') await linkCli(spec.cwd)
				if (spec.command === 'wrangler') {
					const outdir = spec.args[spec.args.indexOf('--outdir') + 1] ?? ''
					await mkdir(outdir, { recursive: true })
					await writeFile(join(outdir, 'entry.generated.js'), 'export default {}\n')
				}
				return { exitCode: 0, stdout: '', stderr: '' }
			},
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
			migrations: { app: ['20260101000000_notes.sql'], framework: ['0001_webhooks.sql', '0002_job_leases.sql'] },
		})
		expect(await readdir(join(fx.out, 'postgres', 'app'))).toEqual(['20260101000000_notes.sql'])
		expect((await readdir(join(fx.out, 'postgres', 'framework'))).sort()).toEqual(['0001_webhooks.sql', '0002_job_leases.sql'])
		await assertBuildLayout(fx.out)
		const entry = commands.find((spec) => spec.args[0] === 'app' && spec.args[1] === 'build')
		expect(entry?.args).toEqual(['app', 'build', '--provider=cloudflare', '--config=fabrika.config.ts', '--database=postgres'])
	})

	test('refuses a config whose database Control did not approve, in both directions', async () => {
		await expect(build(await fixture(), access(null))).rejects.toThrow('declares a Postgres `database`, and Control approved none')
		await expect(build(await fixture('undefined'), access('postgres'))).rejects.toThrow('Control approved Postgres for this environment')
	})

	test('an environment on SQLite copies nothing for Postgres and builds the entry as before', async () => {
		const fx = await fixture('undefined')
		const commands = await build(fx, access(null))
		expect((await readBuildManifest(fx.out)).database).toBeUndefined()
		expect(await readdir(fx.out)).not.toContain('postgres')
		expect(commands.find((spec) => spec.args[1] === 'build')?.args).toEqual(['app', 'build', '--provider=cloudflare', '--config=fabrika.config.ts'])
	})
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
			databaseProvisioningUrl: 'postgres://owner:a-long-random-provisioning-secret@db.example.com/demo?sslmode=require',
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
