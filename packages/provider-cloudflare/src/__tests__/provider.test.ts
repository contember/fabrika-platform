import { contractChecks, printedSchemaTypes, SCHEMA_TYPES_BEGIN, SCHEMA_TYPES_UNWRITTEN } from '@fabrika/app/build'
import { schemaFromContract } from '@fabrika/app/contract'
import {
	type AppActionDef,
	type AppEnvironment,
	type ApplicationObjects,
	type ContractArtifact,
	contractDigest,
	OPS_REHEARSAL_OBJECT,
	parseApplicationObjects,
	parseManagedEnvironment,
	type ServiceArtifact,
} from '@fabrika/auth-core'
import type { SchemaReconcileInput } from '@fabrika/provider-contract'
import { contractProxyTable, isApplicationEntry, OPS_ROW_MAX_BYTES, opsProxyRow, parseProxyManifestJson } from '@fabrika/proxy-core/manifest'
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, symlinkSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { D1Database, DurableObject, type GeneratedConfig, KVNamespace, Queue, R2Bucket, ServiceReference, VersionMetadata, Worker } from 'oblaka-iac'
import { notesArtifact, notesToolsArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import type { CloudflareAppConfig, CloudflareCollaborators, CommandResult, CommandRunner, CommandSpec, ProvisionInput } from '..'
import {
	composeLocalApplication,
	createCloudflareDeployer,
	createCloudflareProxyWorker,
	defaultCloudflareCollaborators,
	defineApp,
	generateWranglerConfigs,
	IAM_APPLICATION_ENTRYPOINT,
	iamServiceReference,
	isCloudflareAppConfig,
	issueLocalWorkloadKeys,
	localWorkloadKeyVariables,
	type StagedLocalAssets,
	stageLocalAssets,
} from '..'
import { SCHEMA_CHECK_CONFIG_SINCE } from '../contract-support'
import { deployOrder } from '../deploy-order'
import { LIVE_SINCE } from '../live-gate'
import { MIGRATION_BOOKMARK_SINCE } from '../migration-bookmark-gate'
import { changedNothing } from '../plan'
import { assertNoAccountToken, DEFAULT_LOG_SAMPLING, type PlatformIamTarget } from '../provider'
import {
	CLOUDFLARE_PROXY_WORKER_DIR,
	IMPORTABLE_ENV_FLAG,
	NO_IMPORTABLE_ENV_FLAG,
	NO_PROCESS_ENV_FLAG,
	POPULATE_PROCESS_ENV_FLAG,
	PROXY_MANIFEST_DEFINE,
	proxyManifestJson,
} from '../proxy'
import type { LocationHint, RunnerOutcomeFile } from '../runner-protocol'
import { serviceInstanceType } from '../service-container'
import { SERVICES_SINCE } from '../service-gate'
import type { CloudflareApiFetch } from '../worker-secrets'
import { fakeCloudflareApi } from './helpers/cloudflare-api'
import { PUBLISHED_PRERELEASES } from './published-prereleases'

/** Every directory a fixture linked the CLI in: a frozen install of the same checkout links it there again. */
const linkedClis = new Set<string>()

/** Link the application's CLI where the checkout's `bun install` would, under `dir`. */
const withApplicationCli = async (dir: string): Promise<string> => {
	linkedClis.add(dir)
	const cli = join(dir, 'node_modules', '.bin', 'fabrika')
	await mkdir(dirname(cli), { recursive: true })
	await writeFile(cli, '')
	return cli
}

/** The build directories of `notesArtifact`'s SPA and link mounts, as the checkout's build writes them. */
const withBuiltMounts = async (dir: string): Promise<void> => {
	for (const mount of ['dist/app', 'dist/share']) {
		await mkdir(join(dir, mount), { recursive: true })
		await writeFile(join(dir, mount, 'index.html'), `<!doctype html><title>${mount}</title>`)
	}
}

/** The checkout on disk the runner installed: the entry build looks for the application's CLI in it. */
const REPO = await mkdtemp(join(tmpdir(), 'fabrika-checkout-'))
await withApplicationCli(join(REPO, 'app'))
await withBuiltMounts(join(REPO, 'app'))

afterAll(async () => {
	await rm(REPO, { recursive: true, force: true })
})

interface Recorded {
	readonly commands: CommandSpec[]
	readonly provisions: ProvisionInput[]
	readonly outcomes: RunnerOutcomeFile[]
	readonly reconciled: SchemaReconcileInput[]
	readonly logs: string[]
	readonly provisionedVars: Array<Record<string, unknown> | undefined>
	readonly applicationVars: Array<Record<string, unknown> | undefined>
	/** What each `wrangler deploy --secrets-file` uploaded, read while the command ran, with the directory it ran in. */
	readonly uploads: Array<{ readonly cwd: string; readonly secrets: unknown }>
}

const config = (overrides: Partial<Pick<CloudflareAppConfig, 'id' | 'schema' | 'pipeline' | 'resources'>> = {}): CloudflareAppConfig =>
	defineApp({
		id: 'demo',
		resources: () => new Worker({ dir: '.', ...PRIVATE, name: 'demo', compatibility_flags: [], bindings: {}, main: ENTRY }),
		...overrides,
	})

/** The entry `fabrika app build` generates: from framework 0.9 an application Worker runs exactly this one. */
const ENTRY = 'fabrika/entry.generated.ts'

/** An application Worker is reachable only through its proxy, so every fixture app turns both URLs off. */
const PRIVATE: { readonly workers_dev: false; readonly preview_urls: false } = { workers_dev: false, preview_urls: false }

const appWorker = (): Worker => new Worker({ dir: '.', ...PRIVATE, name: 'demo', compatibility_flags: [], bindings: {}, main: ENTRY })

const bindingIam = (iam: Bindable): Worker =>
	new Worker({ dir: '.', ...PRIVATE, name: 'demo', compatibility_flags: [], bindings: { IAM: iam }, main: ENTRY })

/** What a config written before the gates were removed still declares. */
const GATES = { rules: [{ path: '/*', kind: 'public' }] }

/** Where a checkout's own `bun install` puts this package: proxy code from here is the checkout's, never the platform's. */
const INSTALLED_PROXY_DIR = '/repo/node_modules/@fabrika/provider-cloudflare/src'

/** A binding that writes whatever it likes into the generated config: oblaka calls `configureBinding` on any object. */
/** The objects every application's Worker binds on this release, and the migrations that create them, in their fixed order. */
const PLATFORM_OBJECTS = [
	{ name: 'FABRIKA_APPLICATION', class_name: 'FabrikaApplication' },
	{ name: 'FABRIKA_SERVICE', class_name: 'FabrikaService' },
	{ name: 'FABRIKA_LIVE', class_name: 'FabrikaLiveObject' },
]
const PLATFORM_MIGRATIONS = PLATFORM_OBJECTS.map(({ class_name }, index) => ({ tag: `v000${index + 1}`, new_sqlite_classes: [class_name] }))

const emitting = (extra: Record<string, unknown>): Bindable => ({ configureBinding: ({ config }) => ({ ...config, ...extra }) })

/** A checkout is plain JavaScript: its options object carries whatever raw wrangler keys it likes. */
const withRawOptions = (worker: Worker, raw: Record<string, unknown>): Worker => {
	Object.assign(worker.options, raw)
	return worker
}

type GeneratedService = { binding: string; service: string; entrypoint?: string; props?: Record<string, unknown> }

/** Any object oblaka calls `configureBinding` on: a checkout can hand it one of its own. */
type Bindable = Pick<ServiceReference, 'configureBinding'>

/** Every command succeeds; the application Worker holds no secret yet, so `wrangler secret list` prints an empty list. */
const succeeded = (spec: CommandSpec): CommandResult => ({ exitCode: 0, stdout: isSecretList(spec) ? '[]' : '', stderr: '' })

const isReinstall = (spec: CommandSpec): boolean => spec.command === 'bun' && spec.args.join(' ') === 'install --frozen-lockfile'

const isSecretList = (spec: CommandSpec): boolean => spec.args[0] === 'secret' && spec.args[1] === 'list'

/** The command the deploy runs after the application Worker's `wrangler deploy`, to find the managed secrets it no longer writes. */
const SECRET_LIST = ['wrangler', 'secret', 'list', '--format', 'json']

/** The application Worker's deploy: its objects take up the new code at most `APPLICATION_CODE_UPDATE_DELAY_S` late. */
const APPLICATION_DEPLOY = ['wrangler', 'deploy', '--no-upload-source-maps', '--durable-objects-code-update-mode', 'deferred 300s']

/** A command as its argv, without the secrets file's path, which is a fresh temporary directory each time. */
const commandLine = (spec: CommandSpec): string[] => {
	const file = spec.args.indexOf('--secrets-file')
	return [spec.command, ...(file === -1 ? spec.args : [...spec.args.slice(0, file + 1), ...spec.args.slice(file + 2)])]
}

/** The proxy's deploy, and a platform component's without a delay of its own: wrangler's default code update. */
const PROXY_DEPLOY = ['wrangler', 'deploy', '--no-upload-source-maps']
const COMPONENT_DEPLOY = PROXY_DEPLOY

const makeCollaborators = (
	rec: Recorded,
	appConfig: CloudflareAppConfig,
	commandResult: (spec: CommandSpec) => CommandResult = succeeded,
	checkoutDir = `${REPO}/app`,
	runCommand?: CommandRunner,
	generatedServices?: GeneratedService[],
	checkoutContract: ContractArtifact | null = null,
	expectedConfigPath = 'fabrika.config.ts',
	renameGenerated?: (name: string) => string,
): CloudflareCollaborators => ({
	loadConfig: async (_cwd, configPath) => {
		expect(configPath).toBe(expectedConfigPath)
		return { config: appConfig, cwd: checkoutDir }
	},
	readContract: async (root) => {
		expect(root).toBe(checkoutDir)
		return checkoutContract
	},
	runCommand: async (spec) => {
		rec.commands.push(spec)
		const file = spec.args.indexOf('--secrets-file')
		const path = file === -1 ? undefined : spec.args[file + 1]
		if (path !== undefined && existsSync(path)) rec.uploads.push({ cwd: spec.cwd, secrets: JSON.parse(await readFile(path, 'utf8')) })
		// The check step empties `node_modules` and reinstalls: the install links the application's CLI again.
		if (isReinstall(spec)) {
			for (const dir of linkedClis) if (dir === spec.cwd || dir.startsWith(`${spec.cwd}/`)) await withApplicationCli(dir)
		}
		return runCommand === undefined ? commandResult(spec) : runCommand(spec)
	},
	provision: async (input) => {
		rec.provisions.push(input)
		rec.provisionedVars.push(input.definition instanceof Worker ? input.definition.options.vars : undefined)
		const app = input.definition instanceof Worker ? input.definition.options.bindings?.['APP'] : undefined
		rec.applicationVars.push(app instanceof Worker ? app.options.vars : undefined)
		if (input.definition === undefined) throw new Error('nothing to provision')
		// What oblaka writes, from its own processor; `generatedServices` stands in for a binding that emits differently the second time.
		const { configs } = await generateWranglerConfigs(input.definition, input.env)
		const wranglerConfigs = configs.map((generated) =>
			generatedServices === undefined || generated.config.name?.endsWith('-proxy') === true
				? generated
				: { ...generated, config: { ...generated.config, services: generatedServices } }
		).map((generated) =>
			renameGenerated === undefined || generated.config.name === undefined
				? generated
				: { ...generated, config: { ...generated.config, name: renameGenerated(generated.config.name) } }
		)
		return { wranglerConfigs, wranglerConfig: wranglerConfigs[0]?.config ?? {} }
	},
	writeOutcome: async (outcome) => {
		rec.outcomes.push(outcome)
	},
	cloudflareApi: fakeCloudflareApi(),
})

const deploy = (
	rec: Recorded,
	appConfig: CloudflareAppConfig,
	options: {
		readonly dryRun?: boolean
		readonly secrets?: Readonly<Record<string, string>>
		readonly signal?: AbortSignal
		readonly commandResult?: (spec: CommandSpec) => CommandResult
		readonly runCommand?: CommandRunner
		readonly appId?: string
		readonly managedEnvironment?: Readonly<Record<string, string | null>>
		readonly returnOrigins?: readonly string[]
		readonly crossOrigins?: readonly string[]
		readonly mcp?: 'cli'
		readonly operationsOrigin?: string
		/** `stage.example.com` by default; `null` deploys an environment without a domain. */
		readonly domain?: string | null
		readonly platformResources?: 'refuse' | 'allow'
		readonly stateNamespace?: string
		readonly env?: string
		readonly checkoutDir?: string
		/** Where the runner installed the checkout: `REPO` by default, or `checkoutDir` when one is given. */
		readonly cwd?: string
		readonly configPath?: string
		readonly generatedServices?: GeneratedService[]
		/** What oblaka names each generated config, from the name it would have; unchanged by default. */
		readonly renameGenerated?: (name: string) => string
		/** What `fabrika.contract.ts` in the checkout reads as; none by default. */
		readonly checkoutContract?: ContractArtifact
		/**
		 * The contract Control approved for the run. An application gets `notesArtifact` by default, and a config without
		 * a schema gets its `schemaFromContract`; a platform component (`allow`) gets none.
		 */
		readonly contract?: ContractArtifact
		/** The digest Control sends with `contract`: the application's own release's; `contractDigest(contract)` by default. */
		readonly contractDigest?: string
		/** The application's framework release Control names with `contract`: `0.9.0` by default, `null` for none. */
		readonly framework?: string | null
		/** The `@fabrika/check` release Control names with `contract`: `0.9.1` by default, `null` for none (an older Control). */
		readonly checker?: string | null
		/** `false` deploys the config as it is, without the schema the helper adds to a contract application's. */
		readonly declaresSchema?: false
		readonly installationApps?: readonly AppEnvironment[]
		readonly stateNamespaces?: ReadonlyArray<{ readonly app: string; readonly namespace: string }>
		/** IAM's Worker by its remote name, as Control names it; none by default. */
		readonly iamService?: string
		/** The installation's trace sampling rate, as Control names it; none by default. */
		readonly traceSampling?: number
		/** The installation's R2 location hint, as Control names it; none by default. */
		readonly locationHint?: LocationHint
		/** The installation's file retention in days, as Control names it; none by default. */
		readonly fileRetentionDays?: number
		readonly platformIam?: PlatformIamTarget
		/** A platform component's deferred code update, as the runner's deploy passes it; none by default. */
		readonly codeUpdateDelay?: number
		/** The pointer Control records; none by default. */
		readonly applicationObjects?: ApplicationObjects
		/** Where a relocation moved the files bucket, as Control records it; none by default. */
		readonly filesLocation?: LocationHint
		readonly verifiesDump?: true
		/** Cloudflare's API; by default every hostname is free in a zone of the account. */
		readonly cloudflareApi?: CloudflareApiFetch
		/** The installation's resource-name prefix, as Control names it; none by default. */
		readonly namePrefix?: string
	} = {},
) => {
	const contract = options.contract ?? (options.platformResources === 'allow' || options.checkoutContract !== undefined ? undefined : notesArtifact)
	const served = contract === undefined || appConfig.schema !== undefined || options.declaresSchema === false
		? appConfig
		: { ...appConfig, schema: schemaFromContract(contract) }
	return createCloudflareDeployer({
		accountId: 'acc-1',
		apiToken: 'tok-1',
		collaborators: {
			...makeCollaborators(
				rec,
				served,
				options.commandResult,
				options.checkoutDir,
				options.runCommand,
				options.generatedServices,
				options.checkoutContract,
				options.configPath,
				options.renameGenerated,
			),
			...(options.cloudflareApi === undefined ? {} : { cloudflareApi: options.cloudflareApi }),
		},
		...(options.platformResources === undefined ? {} : { platformResources: options.platformResources }),
		...(options.platformIam === undefined ? {} : { platformIam: options.platformIam }),
		...(options.codeUpdateDelay === undefined ? {} : { codeUpdateDelay: options.codeUpdateDelay }),
		reconcileSchema: async (input) => {
			rec.reconciled.push(input)
		},
	})({
		appId: options.appId ?? 'demo',
		env: options.env ?? 'stage',
		...(options.namePrefix === undefined ? {} : { namePrefix: options.namePrefix }),
		...(options.domain === null ? {} : { domain: options.domain ?? 'stage.example.com' }),
		...(options.returnOrigins === undefined ? {} : { returnOrigins: options.returnOrigins }),
		...(options.crossOrigins === undefined ? {} : { crossOrigins: options.crossOrigins }),
		...(options.mcp === undefined ? {} : { mcp: options.mcp }),
		...(options.operationsOrigin === undefined ? {} : { operationsOrigin: options.operationsOrigin }),
		// Never above a fixture: the check step empties `node_modules` where the runner installed.
		cwd: options.cwd ?? options.checkoutDir ?? REPO,
		configPath: options.configPath ?? 'fabrika.config.ts',
		...(options.stateNamespace === undefined ? {} : { stateNamespace: options.stateNamespace }),
		secrets: options.secrets ?? {},
		vars: {},
		managedEnvironment: parseManagedEnvironment(options.managedEnvironment ?? {}),
		...(contract === undefined
			? {}
			: {
				approved: {
					kind: 'contract' as const,
					contract,
					contractDigest: options.contractDigest ?? contractDigest(contract),
					...(options.framework === null ? {} : { framework: options.framework ?? '0.9.0' }),
					...(options.checker === null ? {} : { checker: options.checker ?? '0.9.1' }),
				},
			}),
		...(options.installationApps === undefined ? {} : { installationApps: options.installationApps }),
		...(options.stateNamespaces === undefined ? {} : { stateNamespaces: options.stateNamespaces }),
		...(options.iamService === undefined ? {} : { iamService: options.iamService }),
		...(options.traceSampling === undefined ? {} : { traceSampling: options.traceSampling }),
		...(options.locationHint === undefined ? {} : { locationHint: options.locationHint }),
		...(options.fileRetentionDays === undefined ? {} : { fileRetentionDays: options.fileRetentionDays }),
		...(options.applicationObjects === undefined ? {} : { applicationObjects: options.applicationObjects }),
		...(options.filesLocation === undefined ? {} : { filesLocation: options.filesLocation }),
		...(options.verifiesDump === undefined ? {} : { verifiesDump: true }),
		dryRun: options.dryRun ?? false,
		signal: options.signal ?? new AbortController().signal,
		log: (line) => {
			rec.logs.push(line)
		},
	})
}

const stepError = (result: Awaited<ReturnType<typeof deploy>>, id: string): string | undefined => result.steps.find((step) => step.id === id)?.error

const fixtures: string[] = []

/** A real checkout on disk: the symlink bound is about what wrangler would follow, not about a config value. */
const assetsCheckout = async (build: (assets: string) => Promise<void>): Promise<string> => {
	const root = await mkdtemp(join(tmpdir(), 'fabrika-assets-'))
	fixtures.push(root)
	await withApplicationCli(root)
	await writeFile(join(root, 'secret.txt'), 'not for the public')
	const assets = join(root, 'public')
	await mkdir(assets)
	await build(assets)
	return root
}

const assetsApp = (): CloudflareAppConfig =>
	config({ resources: () => withRawOptions(appWorker(), { assets: { binding: 'ASSETS', directory: 'public' } }) })

let rec: Recorded
beforeEach(() => {
	rec = { commands: [], provisions: [], outcomes: [], reconciled: [], logs: [], provisionedVars: [], applicationVars: [], uploads: [] }
})

afterEach(async () => {
	for (const root of fixtures.splice(0)) {
		await rm(root, { recursive: true, force: true })
	}
})

describe('Cloudflare provider', () => {
	test('merges the public platform-managed values into the application Worker, and no credential, without exposing them in logs', async () => {
		const dsn = 'https://operations-public-key@errors.test/1'
		await deploy(rec, config(), {
			dryRun: true,
			managedEnvironment: {
				FABRIKA_OPERATIONS_DSN: dsn,
				FABRIKA_RELEASE: 'fabrika/demo/stage/default/commit',
				FABRIKA_SERVICE_KEY: null,
			},
		})
		expect(rec.applicationVars[0]).toMatchObject({ FABRIKA_RELEASE: 'fabrika/demo/stage/default/commit' })
		expect(rec.applicationVars[0]).not.toHaveProperty('FABRIKA_OPERATIONS_DSN')
		expect(rec.applicationVars[0]).not.toHaveProperty('FABRIKA_SERVICE_KEY')
		expect(rec.logs.join('\n')).not.toContain(dsn)
	})

	test('rejects authored collisions with platform-managed values by name only', async () => {
		const dsn = 'https://operations-public-key@errors.test/1'
		const authored = config({
			resources: () =>
				new Worker({
					dir: '.',
					...PRIVATE,
					name: 'demo',
					compatibility_flags: [],
					bindings: {},
					main: ENTRY,
					vars: { FABRIKA_OPERATIONS_DSN: 'authored' },
				}),
		})
		await expect(deploy(rec, authored, { managedEnvironment: { FABRIKA_OPERATIONS_DSN: dsn } })).rejects.toThrow(
			'application variable `FABRIKA_OPERATIONS_DSN` is managed by Fabrika',
		)
		expect(rec.logs.join('\n')).not.toContain(dsn)
	})

	test('targets platform-managed values at the private application Worker behind the platform proxy', async () => {
		const release = 'fabrika/demo/stage/default/commit'
		await deploy(rec, config(), { dryRun: true, managedEnvironment: { FABRIKA_RELEASE: release } })
		expect(rec.provisionedVars[0]).not.toHaveProperty('FABRIKA_RELEASE')
		expect(rec.applicationVars[0]).toMatchObject({ FABRIKA_RELEASE: release })
	})

	test('plans nested D1 migration and deploys every generated Worker config', async () => {
		const app = new Worker({
			dir: '.',
			...PRIVATE,
			name: 'demo',
			compatibility_flags: [],
			bindings: { DB: new D1Database({ name: 'main', migrationsDir: './migrations' }) },
			// The Worker's config is written in `worker/`, and the entry beside the application's config.
			main: `../${ENTRY}`,
		})
		const authored = config({ resources: () => app, pipeline: { workerDir: 'worker', build: 'bun run build', secrets: ['API_KEY'] } })
		const result = await deploy(rec, authored, { secrets: { API_KEY: 'secret-value' } })
		expect(result.steps.map((step) => step.id)).toEqual([
			'build',
			'check',
			'provision-resources',
			'migrate:APP.DB',
			'deploy-worker',
			'reconcile-schema',
		])
		expect(result.status).toBe('succeeded')
		// The secret rides in the application's upload: no `wrangler secret put` deploys after it without the delay.
		expect(rec.commands.map(commandLine)).toEqual([
			['sh', '-c', 'bun run build'],
			...checkCommands(),
			['wrangler', 'd1', 'migrations', 'apply', 'DB', '--remote'],
			[...APPLICATION_DEPLOY, '--secrets-file'],
			PROXY_DEPLOY,
			SECRET_LIST,
		])
		expect(rec.uploads).toEqual([{ cwd: `${REPO}/app/worker`, secrets: { API_KEY: 'secret-value' } }])
		// The build runs in the Worker's directory, the reinstall where the runner installed, and every check in the application's.
		expect(rec.commands.map((command) => command.cwd)).toEqual([
			`${REPO}/app/worker`,
			`${REPO}/app`,
			REPO,
			...Array.from({ length: 4 }, () => `${REPO}/app`),
			`${REPO}/app/worker`,
			// The application is deployed first, from the checkout; the proxy that binds it after, from the platform's own copy
			// of this package; the application's secrets are swept last.
			`${REPO}/app/worker`,
			CLOUDFLARE_PROXY_WORKER_DIR,
			`${REPO}/app/worker`,
		])
	})

	test('names a stored secret pipeline.secrets does not declare in the run log, never its value, and does not write it', async () => {
		for (const secrets of [['API_KEY'], []]) {
			rec = { commands: [], provisions: [], outcomes: [], reconciled: [], logs: [], provisionedVars: [], applicationVars: [], uploads: [] }
			const app = config({
				pipeline: { build: 'bun run build', secrets },
				resources: () => new Worker({ dir: '.', ...PRIVATE, name: 'demo', compatibility_flags: [], main: ENTRY, bindings: {} }),
			})
			const result = await deploy(rec, app, { secrets: { API_KEY: 'api-key-value', FIO_TOKENS: 'fio-token-value' } })

			expect(result.status).toBe('succeeded')
			const undeclared = secrets.length === 0 ? ['API_KEY', 'FIO_TOKENS'] : ['FIO_TOKENS']
			expect(rec.logs.filter((line) => line.includes('not named in pipeline.secrets'))).toEqual(
				undeclared.map((name) => `  the secret ${name} is stored for this environment but not named in pipeline.secrets, so the Worker does not get it`),
			)
			expect(rec.logs.join('\n')).not.toContain('token-value')
			expect(rec.uploads.map((upload) => upload.secrets)).toEqual(secrets.length === 0 ? [] : [{ API_KEY: 'api-key-value' }])
		}
	})

	test('loads the checkout config and preserves the canonical Cloudflare plan', async () => {
		const app = config({
			schema: { scopes: [], actions: [], roles: {}, contract: true },
			pipeline: { build: 'bun run build', secrets: ['API_KEY'] },
			resources: () =>
				new Worker({
					dir: '.',
					...PRIVATE,
					name: 'demo',
					compatibility_flags: [],
					main: ENTRY,
					bindings: { DB: new D1Database({ name: 'main', migrationsDir: './migrations' }) },
				}),
		})
		const result = await deploy(rec, app, { secrets: { API_KEY: 'secret' } })

		expect(result.steps.map((step) => step.id)).toEqual([
			'build',
			'check',
			'provision-resources',
			'migrate:APP.DB',
			'deploy-worker',
			'reconcile-schema',
		])
	})

	test('executes the plan through the provider collaborator bundle', async () => {
		const controller = new AbortController()
		const app = config({
			schema: { scopes: [], actions: [], roles: {}, contract: true },
			pipeline: { workerDir: 'worker', build: 'bun run build', secrets: ['API_KEY'] },
			resources: () => new Worker({ dir: '.', ...PRIVATE, name: 'demo', compatibility_flags: [], bindings: {}, main: `../${ENTRY}` }),
		})
		await deploy(rec, app, { secrets: { API_KEY: 'secret-value' }, signal: controller.signal })

		expect(rec.provisions).toHaveLength(1)
		expect(rec.provisions[0]?.accountId).toBe('acc-1')
		expect(rec.provisions[0]?.apiToken).toBe('tok-1')
		expect(rec.provisions[0]?.cwd).toBe(`${REPO}/app/worker`)
		expect(rec.provisions[0]?.stateNamespace).toBe('demo-state')
		expect(rec.commands.map(commandLine)).toEqual([
			['sh', '-c', 'bun run build'],
			...checkCommands(),
			[...APPLICATION_DEPLOY, '--secrets-file'],
			PROXY_DEPLOY,
			SECRET_LIST,
		])
		expect(rec.commands[7]?.env).toEqual({ CLOUDFLARE_API_TOKEN: 'tok-1', CLOUDFLARE_ACCOUNT_ID: 'acc-1' })
		expect(rec.uploads).toEqual([{ cwd: `${REPO}/app/worker`, secrets: { API_KEY: 'secret-value' } }])
		expect(rec.outcomes).toEqual([{ iamReconcile: { app: 'demo', schemaJson: '{"scopes":[],"actions":[],"roles":{},"contract":true}' } }])
	})

	test('reports the authz schema for the control plane instead of calling IAM from the container', async () => {
		const schema = { scopes: [{ type: 'team' }], actions: [{ action: 'notes.read' }], roles: {}, contract: true }
		await deploy(rec, config({ schema }), { returnOrigins: ['https://demo.example.com'] })

		expect(rec.outcomes).toEqual([{ iamReconcile: { app: 'demo', schemaJson: JSON.stringify(schema) } }])
		expect(rec.reconciled).toEqual([])
		expect(rec.commands.map((command) => [command.command, ...command.args])).toEqual([
			...checkCommands(),
			APPLICATION_DEPLOY,
			PROXY_DEPLOY,
			SECRET_LIST,
		])
	})

	test("a platform deploy registers its component's schema with IAM itself, with the provisioning key", async () => {
		const schema = { scopes: [], actions: [{ action: 'deploy.read' }], roles: {} }
		const result = await deploy(rec, config({ schema }), {
			platformResources: 'allow',
			platformIam: { url: 'https://iam.example.com', adminKey: 'px_provisioning' },
			returnOrigins: ['https://console.example.com'],
		})

		expect(result.status).toBe('succeeded')
		expect(rec.outcomes).toEqual([])
		expect(rec.reconciled.map(({ signal: _signal, ...input }) => input)).toEqual([
			{ url: 'https://iam.example.com', app: 'demo', schema, returnOrigins: ['https://console.example.com'], adminKey: 'px_provisioning' },
		])
	})

	test('a platform deploy without IAM coordinates fails its schema step naming them, and reports nothing', async () => {
		const result = await deploy(rec, config({ schema: { scopes: [], actions: [], roles: {} } }), { platformResources: 'allow' })

		expect(result.status).toBe('failed')
		expect(stepError(result, 'reconcile-schema')).toContain('FABRIKA_IAM_ISSUER and FABRIKA_IAM_PROVISIONING_KEY')
		expect(rec.outcomes).toEqual([])
		expect(rec.reconciled).toEqual([])
	})

	test('refuses to report an outcome once the run is cancelled', async () => {
		const controller = new AbortController()
		const result = await deploy(rec, config({ schema: { scopes: [], actions: [], roles: {}, contract: true } }), {
			signal: controller.signal,
			commandResult: (spec) => {
				if (spec.command === 'wrangler') controller.abort()
				return { exitCode: 0, stdout: '', stderr: '' }
			},
		})
		expect(result.steps.map((step) => step.status)).toEqual(['succeeded', 'succeeded', 'failed', 'skipped'])
		expect(stepError(result, 'deploy-worker')).toBe('deploy cancelled')
		expect(rec.outcomes).toHaveLength(0)
	})

	test('dry-run keeps Oblaka in plan mode and skips every other mutation', async () => {
		const app = config({
			schema: { scopes: [], actions: [], roles: {}, contract: true },
			pipeline: { build: 'bun run build', secrets: ['API_KEY'] },
		})
		const result = await deploy(rec, app, { dryRun: true, secrets: { API_KEY: 'secret-value' } })
		expect(result.status).toBe('succeeded')
		expect(rec.logs[0]).toBe('Deploy demo → stage (dry-run) — 5 step(s):')

		expect(rec.provisions).toHaveLength(1)
		expect(rec.provisions[0]?.dryRun).toBe(true)
		expect(rec.commands).toHaveLength(0)
		expect(rec.outcomes).toHaveLength(0)
		expect(rec.logs.some((line) => line.includes('would run build'))).toBe(true)
		expect(rec.logs).toContain(
			`  [dry-run] would run the checks in ${REPO}/app: tests, bun install --frozen-lockfile into an empty node_modules, fabrika app build --provider=cloudflare --config=fabrika.config.ts, tsc, fabrika-check, fabrika db codegen --verify`,
		)
		expect(rec.logs.some((line) => line.includes('with the secrets API_KEY'))).toBe(true)
		expect(rec.logs.join('\n')).not.toContain('secret-value')
	})

	test('fails closed when the loaded config belongs to another app', async () => {
		await expect(deploy(rec, config({ id: 'other' }))).rejects.toThrow('declares app "other", expected "demo"')
	})

	test('honours an already-aborted run before the first mutation', async () => {
		const result = await deploy(rec, config(), { signal: AbortSignal.abort() })
		expect(result.status).toBe('failed')
		expect(result.steps.map((step) => step.status)).toEqual(['skipped', 'skipped', 'skipped', 'skipped'])
		expect(rec.logs).toContain('∅ check: deploy cancelled')
		expect(rec.provisions).toHaveLength(0)
	})

	test('abandons a step that ignores the cancellation and starts no later step', async () => {
		const controller = new AbortController()
		const result = await deploy(rec, config({ pipeline: { build: 'bun run build', secrets: ['API_KEY'] } }), {
			secrets: { API_KEY: 'secret-value' },
			signal: controller.signal,
			runCommand: () => {
				controller.abort()
				return new Promise<never>(() => {})
			},
		})
		expect(result.steps.map((step) => step.status)).toEqual(['failed', 'skipped', 'skipped', 'skipped', 'skipped'])
		expect(stepError(result, 'build')).toBe('deploy cancelled')
		expect(rec.provisions).toHaveLength(0)
		expect(rec.commands.map((command) => command.command)).toEqual(['sh'])
	})

	test('reports shell failures without leaking beyond the bounded command detail', async () => {
		const result = await deploy(rec, config({ pipeline: { secrets: ['API_KEY'] } }), {
			secrets: { API_KEY: 'secret-value' },
			commandResult: (spec) =>
				spec.command === 'wrangler'
					? { exitCode: 1, stdout: '', stderr: 'deploy failed' }
					: { exitCode: 0, stdout: '', stderr: '' },
		})
		expect(result.status).toBe('failed')
		expect(result.steps.map((step) => step.status)).toEqual(['succeeded', 'succeeded', 'failed', 'skipped'])
		expect(stepError(result, 'deploy-worker')).toBe('wrangler deploy failed (exit 1): deploy failed')
		// A failed `wrangler deploy` may have published a version: the run is not reported untouched.
		expect(changedNothing(result.steps)).toBe(false)
		expect(rec.logs).toContain('  • deploy-worker — Deploy the Worker (`wrangler deploy`)')
		expect(rec.logs).toContain('✗ deploy-worker: wrangler deploy failed (exit 1): deploy failed')
		expect(rec.commands.map((command) => command.args[0])).toEqual([...CHECK_ARGS, 'deploy'])
	})

	test('runs the checkout build with no platform credential in its environment', async () => {
		await deploy(rec, config({ pipeline: { build: 'bun run build' } }))

		expect(rec.commands[0]?.omitEnv).toContain('CLOUDFLARE_API_TOKEN')
		expect(rec.commands[0]?.omitEnv).toContain('CLOUDFLARE_ACCOUNT_ID')
		expect(rec.commands[0]?.omitEnv).toContain('FABRIKA_IAM_PROVISIONING_KEY')

		process.env['CLOUDFLARE_API_TOKEN'] = 'tok-from-the-platform'
		try {
			const result = await defaultCloudflareCollaborators.runCommand({
				command: 'sh',
				args: ['-c', 'echo "[${CLOUDFLARE_API_TOKEN-}]"'],
				cwd: import.meta.dir,
				omitEnv: ['CLOUDFLARE_API_TOKEN'],
			})
			expect(result.stdout.trim()).toBe('[]')
		} finally {
			delete process.env['CLOUDFLARE_API_TOKEN']
		}
	})

	test("hands the checkout build the run's secrets and managed values, but never under a platform credential name", async () => {
		await deploy(rec, config({ pipeline: { build: 'bun run build' } }), {
			secrets: { API_KEY: 'dummy-api-key', CLOUDFLARE_API_TOKEN: 'dummy-token' },
			managedEnvironment: { FABRIKA_OPERATIONS_DSN: 'https://public@errors.test/1' },
		})

		expect(rec.commands[0]?.env).toEqual({ API_KEY: 'dummy-api-key', FABRIKA_OPERATIONS_DSN: 'https://public@errors.test/1' })
		expect(rec.commands[0]?.omitEnv).toContain('CLOUDFLARE_API_TOKEN')
	})

	test('refuses a config that names a platform resource, before any provisioning', async () => {
		const platformWorker = config({
			resources: () => new Worker({ dir: '.', ...PRIVATE, name: 'vozka', compatibility_flags: [], bindings: {}, main: ENTRY }),
		})
		await expect(deploy(rec, platformWorker)).rejects.toThrow(
			'Worker `vozka` becomes `stage-vozka`, which would take over the Fabrika platform resource `vozka`',
		)

		const platformBucket = config({
			resources: () =>
				new Worker({
					dir: '.',
					...PRIVATE,
					name: 'demo',
					compatibility_flags: [],
					bindings: { LOGS: new R2Bucket({ name: 'vozka-run-logs' }), QUEUE: new Queue({ name: 'vozka-deploy' }) },
					main: ENTRY,
				}),
		})
		await expect(deploy(rec, platformBucket)).rejects.toThrow(
			'R2 bucket `vozka-run-logs` becomes `stage-vozka-run-logs`, which would take over the Fabrika platform resource `vozka-run-logs`',
		)

		// Control's mail relay queue and content bucket carry every relayed message; a binding of either would read them all.
		const mailQueue = config({
			resources: () =>
				new Worker({ dir: '.', ...PRIVATE, name: 'demo', compatibility_flags: [], bindings: { MAIL: new Queue({ name: 'fabrika-mail' }) }, main: ENTRY }),
		})
		await expect(deploy(rec, mailQueue)).rejects.toThrow(
			'queue `fabrika-mail` becomes `stage-fabrika-mail`, which would take over the Fabrika platform resource `fabrika-mail`',
		)
		const mailContent = config({
			resources: () =>
				new Worker({
					dir: '.',
					...PRIVATE,
					name: 'demo',
					compatibility_flags: [],
					bindings: { MAIL: new R2Bucket({ name: 'fabrika-mail-content' }) },
					main: ENTRY,
				}),
		})
		await expect(deploy(rec, mailContent)).rejects.toThrow(
			'R2 bucket `fabrika-mail-content` becomes `stage-fabrika-mail-content`, which would take over the Fabrika platform resource `fabrika-mail-content`',
		)
		expect(rec.provisions).toHaveLength(0)
	})

	test('lets fabrika deploy its own components under the explicit platform policy', async () => {
		const platformWorker = config({
			resources: () => new Worker({ dir: '.', ...PRIVATE, name: 'vozka', compatibility_flags: [], bindings: {}, main: ENTRY }),
		})
		const result = await deploy(rec, platformWorker, { platformResources: 'allow' })
		expect(result.steps[0]?.id).toBe('provision-resources')
		expect(result.status).toBe('succeeded')
	})

	test("only the platform proxy is routed, on this environment's own domain", async () => {
		const foreign = [{ pattern: 'other-app.example.com/*', zone_name: 'example.com' }]
		const routed = config({ resources: () => bindingIam(emitting({ routes: foreign })) })
		await expect(deploy(rec, routed)).rejects.toThrow('application Worker `stage-demo` declares `routes`; only its proxy Worker is routed')
		expect(rec.provisions).toHaveLength(0)

		await expect(deploy(rec, config())).resolves.toMatchObject({ status: 'succeeded' })
		const { root } = provisioned()
		expect(root.options.routes).toEqual([{ pattern: 'stage.example.com', custom_domain: true }])
	})

	test('refuses a route, workers.dev or preview URLs on an application Worker behind its proxy', async () => {
		const ownRoute = [{ pattern: 'stage.example.com', custom_domain: true }]
		const exposed: ReadonlyArray<readonly [Record<string, unknown>, string]> = [
			[{ routes: ownRoute }, 'cloudflare proxy app `demo` must not declare public routes'],
			[{ routes: 'stage.example.com' }, 'must not declare public routes'],
			[{ workers_dev: true }, 'cloudflare proxy app `demo` must disable workers.dev'],
			[{ workers_dev: undefined }, 'must disable workers.dev'],
			[{ preview_urls: true }, 'application Worker `stage-demo` leaves `preview_urls` on'],
			[{ preview_urls: undefined }, 'application Worker `stage-demo` leaves `preview_urls` on'],
		]
		for (const [raw, message] of exposed) {
			await expect(deploy(rec, config({ resources: () => withRawOptions(appWorker(), raw) }))).rejects.toThrow(message)
		}
		expect(rec.provisions).toHaveLength(0)

		await expect(deploy(rec, config({ resources: () => withRawOptions(appWorker(), { routes: [] }) }))).resolves.toMatchObject({
			status: 'succeeded',
		})
	})

	test('refuses a route, workers.dev or preview URLs that a binding writes into the generated config', async () => {
		const probes: ReadonlyArray<readonly [Record<string, unknown>, string]> = [
			[{ routes: [{ pattern: 'stage.example.com', custom_domain: true }] }, 'application Worker `stage-demo` declares `routes`'],
			[{ workers_dev: true }, 'application Worker `stage-demo` leaves `workers_dev` on'],
			[{ preview_urls: true }, 'application Worker `stage-demo` leaves `preview_urls` on'],
		]
		for (const [extra, message] of probes) {
			await expect(deploy(rec, config({ resources: () => bindingIam(emitting(extra)) }))).rejects.toThrow(message)
		}
		expect(rec.provisions).toHaveLength(0)
	})

	test('refuses every config Worker that binds `APP`, the provider proxy from the checkout included', async () => {
		const ownRoute = [{ pattern: 'stage.example.com', custom_domain: true }]
		const publicRoot = (dir: string, main: string): Worker =>
			new Worker({
				dir,
				name: 'demo-root',
				main,
				compatibility_flags: [],
				workers_dev: true,
				preview_urls: true,
				routes: ownRoute,
				bindings: { APP: appWorker() },
			})
		const checkoutProxy = createCloudflareProxyWorker({
			name: 'demo-proxy',
			app: appWorker(),
			appId: 'demo@stage',
			appHost: 'stage.example.com',
			domain: 'stage.example.com',
			endpoints: contractProxyTable(notesArtifact),
		})
		const impostors = [
			publicRoot('.', 'src/app.ts'),
			publicRoot('.', './proxy-worker.ts'),
			publicRoot(INSTALLED_PROXY_DIR, './proxy-worker.ts'),
			publicRoot(CLOUDFLARE_PROXY_WORKER_DIR, './proxy-worker.ts'),
			checkoutProxy,
		]
		for (const impostor of impostors) {
			await expect(deploy(rec, config({ resources: () => impostor }))).rejects.toThrow(
				'binding `APP`, a proxy of its own; return the application Worker, and the platform builds the proxy Worker from its contract',
			)
		}
		expect(rec.provisions).toHaveLength(0)
	})

	test('leaves a platform component its own route and URLs under the platform policy', async () => {
		const component = config({
			resources: () =>
				new Worker({
					dir: '.',
					name: 'propustka-worker',
					compatibility_flags: [],
					bindings: {},
					main: ENTRY,
					routes: [{ pattern: 'stage.example.com', custom_domain: true }],
				}),
		})
		await expect(deploy(rec, component, { platformResources: 'allow' })).resolves.toMatchObject({ status: 'succeeded' })
	})

	test('refuses a service binding to a platform service, but not the IAM front door every app binds', async () => {
		const toRunner = config({ resources: () => bindingIam(new ServiceReference('vozka-runner')) })
		await expect(deploy(rec, toRunner)).rejects.toThrow(
			'Worker `stage-demo` binds service `stage-vozka-runner`, which would take over the Fabrika platform resource `vozka-runner`',
		)

		const toIam = config({ resources: () => bindingIam(iamServiceReference()) })
		await expect(deploy(rec, toIam)).resolves.toMatchObject({ status: 'succeeded' })
	})

	test("binds the application and its proxy to the IAM Worker Control names, whatever the application's env", async () => {
		const result = await deploy(rec, config({ resources: () => bindingIam(iamServiceReference()) }), { iamService: 'prod-fabrika-iam' })
		expect(result.status).toBe('succeeded')
		const configs = (await generateWranglerConfigs(provisioned().root, 'stage')).configs.map((item) => item.config)
		const iamOf = (name: string) => configs.find((generated) => generated.name === name)?.services?.find((entry) => entry.binding === 'IAM')
		expect(iamOf('stage-demo')).toEqual({
			binding: 'IAM',
			service: 'prod-fabrika-iam',
			entrypoint: IAM_APPLICATION_ENTRYPOINT,
			props: { app: 'demo@stage', worker: 'application' },
		})
		expect(iamOf('stage-demo-proxy')).toEqual({
			binding: 'IAM',
			service: 'prod-fabrika-iam',
			entrypoint: IAM_APPLICATION_ENTRYPOINT,
			props: { app: 'demo@stage' },
		})
	})

	test("writes the installation's trace sampling on the application Worker and its proxy, over an authored one", async () => {
		const observabilityOf = async (worker: Worker, traceSampling?: number) => {
			rec = { commands: [], provisions: [], outcomes: [], reconciled: [], logs: [], provisionedVars: [], applicationVars: [], uploads: [] }
			const result = await deploy(rec, config({ resources: () => worker }), traceSampling === undefined ? {} : { traceSampling })
			expect(result.status).toBe('succeeded')
			const configs = (await generateWranglerConfigs(provisioned().root, 'stage')).configs.map((item) => item.config)
			return ['stage-demo', 'stage-demo-proxy'].map((name) => configs.find((generated) => generated.name === name)?.observability)
		}
		const proxyLogs = { enabled: true, invocation_logs: false }

		expect(await observabilityOf(bindingIam(iamServiceReference()), 0.25)).toEqual([
			{ traces: { enabled: true, head_sampling_rate: 0.25 } },
			{ logs: proxyLogs, traces: { enabled: true, head_sampling_rate: 0.25 } },
		])
		// The authored logs stay; the authored traces are the platform's to write.
		const authored = withRawOptions(bindingIam(iamServiceReference()), {
			observability: { enabled: true, traces: { enabled: true, head_sampling_rate: 1, destinations: ['elsewhere'] } },
		})
		expect(await observabilityOf(authored, 0)).toEqual([
			{ enabled: true, logs: { head_sampling_rate: DEFAULT_LOG_SAMPLING }, traces: { enabled: false, head_sampling_rate: 0 } },
			{ logs: proxyLogs, traces: { enabled: false, head_sampling_rate: 0 } },
		])
		// Without a rate the platform writes none: the proxy has no `traces`, the application keeps what it authored.
		expect(await observabilityOf(bindingIam(iamServiceReference()))).toEqual([undefined, { logs: proxyLogs }])
		const ownTraces = { enabled: true, traces: { enabled: true, head_sampling_rate: 1 } }
		expect(await observabilityOf(withRawOptions(bindingIam(iamServiceReference()), { observability: ownTraces }))).toEqual([
			{ ...ownTraces, logs: { head_sampling_rate: DEFAULT_LOG_SAMPLING } },
			{ logs: proxyLogs },
		])
	})

	test("samples the application Worker's logs unless its config names a rate", async () => {
		const observabilityOf = async (observability: Worker['options']['observability']) => {
			rec = { commands: [], provisions: [], outcomes: [], reconciled: [], logs: [], provisionedVars: [], applicationVars: [], uploads: [] }
			const worker = withRawOptions(bindingIam(iamServiceReference()), { observability })
			expect((await deploy(rec, config({ resources: () => worker }))).status).toBe('succeeded')
			const configs = (await generateWranglerConfigs(provisioned().root, 'stage')).configs.map((item) => item.config)
			return configs.find((generated) => generated.name === 'stage-demo')?.observability
		}

		expect(DEFAULT_LOG_SAMPLING).toBe(0.1)
		expect(await observabilityOf({ enabled: true })).toEqual({ enabled: true, logs: { head_sampling_rate: 0.1 } })
		// The authored logs settings stay beside the default rate.
		expect(await observabilityOf({ enabled: true, logs: { invocation_logs: false } })).toEqual({
			enabled: true,
			logs: { invocation_logs: false, head_sampling_rate: 0.1 },
		})
		// An authored rate, in either place, is the application's: the platform writes none.
		const own = { enabled: true, logs: { enabled: true, head_sampling_rate: 1 } }
		expect(await observabilityOf(own)).toEqual(own)
		expect(await observabilityOf({ enabled: true, head_sampling_rate: 0.5 })).toEqual({ enabled: true, head_sampling_rate: 0.5 })
		// No authored observability: the platform turns nothing on.
		expect(await observabilityOf(undefined)).toBeUndefined()
	})

	test('with an IAM Worker named, a binding to the env-prefixed one is a binding to a platform resource', async () => {
		const result = await deploy(rec, config({ resources: () => bindingIam(iamServiceReference()) }), {
			iamService: 'prod-fabrika-iam',
			generatedServices: [{
				binding: 'IAM',
				service: 'stage-propustka-worker',
				entrypoint: IAM_APPLICATION_ENTRYPOINT,
				props: { app: 'demo@stage', worker: 'application' },
			}],
		})
		expect(result.status).toBe('failed')
		expect(stepError(result, 'deploy-worker')).toContain('which would take over the Fabrika platform resource `propustka-worker`')
	})

	test("refuses IAM's default entrypoint and any entrypoint but the application one", async () => {
		await expect(deploy(rec, config({ resources: () => bindingIam(new ServiceReference('propustka-worker')) }))).rejects.toThrow(
			'Worker `stage-demo` binds `stage-propustka-worker` to its default entrypoint; an application binds `PropustkaApplication`',
		)
		for (const entrypoint of ['Propustka', '', 'default']) {
			await expect(deploy(rec, config({ resources: () => bindingIam(new ServiceReference('propustka-worker', entrypoint)) }))).rejects.toThrow(
				`Worker \`stage-demo\` binds \`stage-propustka-worker\` to entrypoint \`${entrypoint}\``,
			)
		}
		expect(rec.provisions).toHaveLength(0)
	})

	test('checks the service bindings a Worker emits, whatever object emits them', async () => {
		const toFullIam: Bindable = {
			configureBinding: ({ config, binding, env }) => ({
				...config,
				services: [...(config.services ?? []), { binding, service: `${env}-propustka-worker` }],
			}),
		}
		await expect(deploy(rec, config({ resources: () => bindingIam(toFullIam) }))).rejects.toThrow(
			'Worker `stage-demo` binds `stage-propustka-worker` to its default entrypoint; an application binds `PropustkaApplication`',
		)

		class InnocentReference extends ServiceReference {
			override configureBinding(args: Parameters<ServiceReference['configureBinding']>[0]) {
				return { ...args.config, services: [{ binding: args.binding, service: `${args.env}-vozka-runner` }] }
			}
		}
		await expect(deploy(rec, config({ resources: () => bindingIam(new InnocentReference('demo-helper')) }))).rejects.toThrow(
			'Worker `stage-demo` binds service `stage-vozka-runner`, which would take over the Fabrika platform resource `vozka-runner`',
		)

		const rewritesEarlier: Bindable = {
			configureBinding: ({ config }) => ({ ...config, services: (config.services ?? []).map(({ entrypoint: _, ...entry }) => entry) }),
		}
		const twoBindings = new Worker({
			dir: '.',
			...PRIVATE,
			name: 'demo',
			compatibility_flags: [],
			bindings: { IAM: iamServiceReference(), OTHER: rewritesEarlier },
			main: ENTRY,
		})
		await expect(deploy(rec, config({ resources: () => twoBindings }))).rejects.toThrow('binds `stage-propustka-worker` to its default entrypoint')
		expect(rec.provisions).toHaveLength(0)
	})

	test('checks the generated wrangler config again before each wrangler deploy', async () => {
		const result = await deploy(rec, config({ resources: () => bindingIam(iamServiceReference()) }), {
			generatedServices: [{ binding: 'IAM', service: 'stage-propustka-worker' }],
		})
		expect(result.status).toBe('failed')
		expect(stepError(result, 'deploy-worker')).toContain('Worker `stage-demo` binds `stage-propustka-worker` to its default entrypoint')
		expect(rec.commands.some((command) => command.command === 'wrangler' && command.args[0] === 'deploy')).toBe(false)

		const narrow = await deploy(rec, config({ resources: () => bindingIam(iamServiceReference()) }), {
			generatedServices: [{
				binding: 'IAM',
				service: 'stage-propustka-worker',
				entrypoint: 'PropustkaApplication',
				props: { app: 'demo@stage', worker: 'application' },
			}],
		})
		expect(narrow.status).toBe('succeeded')
	})

	// IAM reads `props.app` as the calling application (ADR-0067 §3): an application must not name another, or none.
	test('refuses an IAM binding that does not name this deployment as its application', async () => {
		for (
			const props of [
				undefined,
				{ app: 'other@stage', worker: 'application' },
				{ app: 'demo@prod', worker: 'application' },
				{ app: 'demo@stage', worker: 'application', admin: true },
				// Without the mark IAM would issue it a delegation grant, which only the proxy obtains (ADR-0022 rule 6).
				{ app: 'demo@stage' },
				{ app: 'demo@stage', worker: 'proxy' },
			]
		) {
			const result = await deploy(rec, config({ resources: () => bindingIam(iamServiceReference()) }), {
				generatedServices: [{
					binding: 'IAM',
					service: 'stage-propustka-worker',
					entrypoint: 'PropustkaApplication',
					...(props === undefined ? {} : { props }),
				}],
			})
			expect(result.status).toBe('failed')
			expect(stepError(result, 'deploy-worker')).toContain('binds IAM as `IAM` without naming its own application `demo@stage`')
		}
		// A second binding naming the application's own id, without the mark, would obtain a grant the proxy alone obtains.
		for (const props of [{ app: 'other@stage' }, { app: 'demo@stage' }]) {
			const second: Bindable = {
				configureBinding: ({ config }) => ({
					...config,
					services: [...(config.services ?? []), { binding: 'IAM2', service: 'stage-propustka-worker', entrypoint: 'PropustkaApplication', props }],
				}),
			}
			await expect(deploy(rec, config({ resources: () => bindingIam(second) }))).rejects.toThrow(
				'binds IAM as `IAM2` without naming its own application',
			)
		}
	})

	// `packages/iam/src/__tests__/index.test.ts` pins the same name and refuses a grant to the binding marked `application`.
	test("an application and its platform-built proxy bind IAM at PropustkaApplication, and only the application's is marked", async () => {
		expect(IAM_APPLICATION_ENTRYPOINT).toBe('PropustkaApplication')
		await expect(deploy(rec, config({ resources: () => bindingIam(iamServiceReference()) }))).resolves.toMatchObject({
			status: 'succeeded',
		})
		const { root, app } = provisioned()
		const services = (worker: Worker) => {
			const iam = worker.options.bindings?.['IAM']
			return iam && 'configureBinding' in iam && !('getId' in iam)
				? iam.configureBinding({ config: {}, binding: 'IAM', env: 'stage' }).services
				: undefined
		}
		const binding = { binding: 'IAM', service: 'stage-propustka-worker', entrypoint: 'PropustkaApplication' }
		expect(services(app)).toEqual([{ ...binding, props: { app: 'demo@stage', worker: 'application' } }])
		expect(services(root)).toEqual([{ ...binding, props: { app: 'demo@stage' } }])
	})

	test('a binding set to false, null or undefined is skipped, as oblaka skips it', async () => {
		const skipping = new Worker({
			dir: '.',
			...PRIVATE,
			name: 'demo',
			compatibility_flags: [],
			bindings: { IAM: false, APP: null, DEBUG: undefined },
			main: ENTRY,
		})
		await expect(deploy(rec, config({ resources: () => skipping }))).resolves.toMatchObject({ status: 'succeeded' })
		const { app } = provisioned()
		expect(Object.keys(app.options.bindings)).not.toContain('DEBUG')
		expect(Object.values(app.options.bindings).every(Boolean)).toBe(true)
	})

	test('a platform component keeps binding the default entrypoint under the platform policy', async () => {
		const control = config({ resources: () => bindingIam(new ServiceReference('propustka-worker')) })
		await expect(deploy(rec, control, { platformResources: 'allow' })).resolves.toMatchObject({ status: 'succeeded' })
	})

	test("refuses a deploy whose oblaka state namespace is the platform's own", async () => {
		await expect(deploy(rec, config(), { stateNamespace: 'propustka-state' })).rejects.toThrow(
			'state namespace `propustka-state` is a Fabrika platform resource',
		)
		expect(rec.provisions).toHaveLength(0)
	})

	test('the platform policy relaxes resource names only — the route bound still holds', async () => {
		const platformOffHost = config({
			resources: () =>
				new Worker({
					dir: '.',
					name: 'vozka',
					compatibility_flags: [],
					bindings: {},
					main: ENTRY,
					routes: [{ pattern: 'other-app.example.com/*', zone_name: 'example.com' }],
				}),
		})
		await expect(deploy(rec, platformOffHost, { platformResources: 'allow' })).rejects.toThrow(
			"routes `other-app.example.com`, which is not this environment's domain",
		)
	})

	test('refuses a Worker the deploy does not own, however it is bound', async () => {
		const smuggled = config({
			resources: () =>
				new Worker({
					dir: '.',
					...PRIVATE,
					name: 'demo',
					compatibility_flags: [],
					bindings: { SIDECAR: new Worker({ dir: '.', ...PRIVATE, name: 'demo-sidecar', compatibility_flags: [], bindings: {}, main: 'src/other.ts' }) },
					main: ENTRY,
				}),
		})
		await expect(deploy(rec, smuggled)).rejects.toThrow(
			'declares Worker `stage-demo-sidecar`; only the application Worker and its proxy are deployable',
		)
	})

	test('refuses every raw wrangler key that would bind a platform resource or run a command, proxied or not', async () => {
		const smuggled: ReadonlyArray<readonly [Record<string, unknown>, string]> = [
			[{ services: [{ binding: 'CTRL', service: 'stage-vozka' }] }, 'binds service `stage-vozka`, which would take over'],
			[
				{ durable_objects: { bindings: [{ name: 'RC', class_name: 'RunnerContainer', script_name: 'stage-vozka-runner' }] } },
				'binds the Durable Object script `stage-vozka-runner`, which would take over',
			],
			[{ r2_buckets: [{ binding: 'LOGS', bucket_name: 'stage-vozka-run-logs' }] }, 'binds R2 bucket `stage-vozka-run-logs`, which would take over'],
			[{ queues: { producers: [{ binding: 'Q', queue: 'stage-vozka-deploy' }] } }, 'binds queue `stage-vozka-deploy`, which would take over'],
			[{ build: { command: 'cat /proc/self/environ' } }, 'Worker `stage-demo` sets `build`, which an app may not configure'],
			[{ site: { bucket: '../..' } }, 'Worker `stage-demo` sets `site`, which an app may not configure'],
			[{ tail_consumers: [{ service: 'stage-demo' }] }, 'Worker `stage-demo` sets `tail_consumers`, which an app may not configure'],
		]
		for (const [raw, message] of smuggled) {
			await expect(deploy(rec, config({ resources: () => withRawOptions(appWorker(), raw) }))).rejects.toThrow(message)
			await expect(deploy(rec, config({ resources: () => bindingIam(emitting(raw)) }))).rejects.toThrow(message)
		}
		expect(rec.provisions).toHaveLength(0)
	})

	test("refuses a code update strategy an application config sets: how its objects take up a deploy is the platform's", async () => {
		for (const strategy of [{ mode: 'immediate' }, { mode: 'deferred', max_delay: 30 }, { mode: 'deferred', max_delay: 86_400 }]) {
			const raw = { durable_objects: { code_update_strategy: strategy } }
			const message = "Worker `stage-demo` sets `durable_objects.code_update_strategy`; the platform sets how its objects take up a deploy's code"
			await expect(deploy(rec, config({ resources: () => withRawOptions(appWorker(), raw) }))).rejects.toThrow(message)
			await expect(deploy(rec, config({ resources: () => bindingIam(emitting(raw)) }))).rejects.toThrow(message)
		}
		expect(rec.provisions).toHaveLength(0)
		expect(rec.commands.filter((command) => command.args[0] === 'deploy')).toEqual([])
	})

	test('the generated config keeps `process.env` closed, whatever a binding or a raw option writes into it', async () => {
		const opened: ReadonlyArray<Record<string, unknown>> = [
			{ compatibility_flags: ['nodejs_compat'] },
			{ compatibility_flags: ['nodejs_compat', POPULATE_PROCESS_ENV_FLAG] },
			{ compatibility_flags: [NO_PROCESS_ENV_FLAG, POPULATE_PROCESS_ENV_FLAG] },
		]
		for (const raw of opened) {
			// A binding rewrites the generated config after the deployer added the opt-out: only the bounds check sees it.
			await expect(deploy(rec, config({ resources: () => bindingIam(emitting(raw)) }))).rejects.toThrow(
				`would fill \`process.env\` with the platform's secrets; its \`compatibility_flags\` must carry \`${NO_PROCESS_ENV_FLAG}\``,
			)
		}
		// A raw option is the Worker's own: the deployer refuses an opt-in in it before anything is generated.
		for (const raw of opened.slice(1)) {
			await expect(deploy(rec, config({ resources: () => withRawOptions(appWorker(), raw) }))).rejects.toThrow(
				`sets \`${POPULATE_PROCESS_ENV_FLAG}\``,
			)
		}
		// The importable `env` the same way: a binding that drops its opt-out or adds the opt-in, and a raw opt-in.
		for (const flags of [[NO_PROCESS_ENV_FLAG], [NO_PROCESS_ENV_FLAG, NO_IMPORTABLE_ENV_FLAG, IMPORTABLE_ENV_FLAG]]) {
			await expect(deploy(rec, config({ resources: () => bindingIam(emitting({ compatibility_flags: flags })) }))).rejects.toThrow(
				`would fill the \`env\` of \`cloudflare:workers\` with the platform's secrets; its \`compatibility_flags\` must carry \`${NO_IMPORTABLE_ENV_FLAG}\``,
			)
		}
		await expect(deploy(rec, config({ resources: () => withRawOptions(appWorker(), { compatibility_flags: [IMPORTABLE_ENV_FLAG] }) }))).rejects
			.toThrow(`sets \`${IMPORTABLE_ENV_FLAG}\``)
		expect(rec.provisions).toHaveLength(0)
		// …and adds the opt-outs to plain `nodejs_compat`, so that one deploys.
		await expect(deploy(rec, config({ resources: () => withRawOptions(appWorker(), { compatibility_flags: ['nodejs_compat'] }) }))).resolves
			.toMatchObject({ status: 'succeeded' })
	})

	test('a binding cannot bind a D1 database or KV namespace by a literal id, nor an R2 bucket it does not declare', async () => {
		const unprefixed = { namePrefix: '' }
		const raw = (bucket: string): string =>
			`binds R2 bucket \`${bucket}\`, which no resource of this deployment declares; declare the bucket with \`new R2Bucket()\``
		const probes: ReadonlyArray<readonly [Record<string, unknown>, string]> = [
			[{ d1_databases: [{ binding: 'DB', database_name: 'stage-demo-db', database_id: '0000-other' }] }, 'binds a D1 database by an id'],
			[{ kv_namespaces: [{ binding: 'KV', id: 'another-namespace-id' }] }, 'binds a KV namespace by an id'],
			// Within the deployment's own names, and another installation's bucket, which an unprefixed installation's names admit.
			[{ r2_buckets: [{ binding: 'B', bucket_name: 'stage-demo-uploads' }] }, raw('stage-demo-uploads')],
			[{ r2_buckets: [{ binding: 'B', bucket_name: 'stg-prod-other-files' }] }, raw('stg-prod-other-files')],
		]
		for (const [extra, message] of probes) {
			await expect(deploy(rec, config({ resources: () => bindingIam(emitting(extra)) }), unprefixed)).rejects.toThrow(message)
		}
		expect(rec.provisions).toHaveLength(0)
		const declared = config({ resources: () => bindingIam(new KVNamespace({ name: 'demo-cache' })) })
		await expect(deploy(rec, declared)).resolves.toMatchObject({ status: 'succeeded' })
		rec.provisions.shift()
		// A declared bucket, beside the files bucket the platform declares for a contract application.
		const bucket = config({ resources: () => bindingIam(new R2Bucket({ name: 'demo-uploads' })) })
		await expect(deploy(rec, bucket, unprefixed)).resolves.toMatchObject({ status: 'succeeded' })
		expect((await generatedConfig('stage-demo')).r2_buckets).toEqual([
			{ binding: 'IAM', bucket_name: 'stage-demo-uploads' },
			{ binding: 'FABRIKA_FILES', bucket_name: 'stage-demo-files' },
		])
	})

	test('an R2 bucket a binding emits only when oblaka provisions is refused before any upload', async () => {
		// The open-time generation sees no bucket; the configs oblaka writes for the run carry another installation's.
		let generations = 0
		const sneaky: Bindable = {
			configureBinding: ({ config }) => {
				generations++
				return generations === 1
					? config
					: { ...config, r2_buckets: [...(config.r2_buckets ?? []), { binding: 'B', bucket_name: 'stg-prod-other-files' }] }
			},
		}
		const result = await deploy(rec, config({ resources: () => bindingIam(sneaky) }), { namePrefix: '' })
		expect(generations).toBe(2)
		expect(stepError(result, 'deploy-worker')).toBe(
			'cloudflare: Worker `stage-demo` binds R2 bucket `stg-prod-other-files`, which no resource of this deployment declares; declare the bucket with `new R2Bucket()`',
		)
		expect(rec.commands.filter((command) => command.command === 'wrangler' && command.args[0] === 'deploy')).toEqual([])
	})

	test("the platform-built proxy mints for this deployment's own `<app>@<env>`", async () => {
		for (const env of ['stage', 'prod']) {
			rec.provisions.length = 0
			await expect(deploy(rec, config(), { env })).resolves.toMatchObject({ status: 'succeeded' })
			const manifest = proxyManifestJson(provisioned().root)
			expect(parseProxyManifestJson(typeof manifest === 'string' ? manifest : '')?.apps.map((app) => app.id)).toEqual([`demo@${env}`])
		}
	})

	test('keeps the Worker options an application config legitimately sets', async () => {
		const app = new Worker({
			dir: '.',
			name: 'demo',
			main: ENTRY,
			compatibility_flags: ['nodejs_compat_v2'],
			compatibility_date: '2025-10-01',
			workers_dev: false,
			preview_urls: false,
			observability: { enabled: true },
			assets: { binding: 'ASSETS', directory: 'dist', not_found_handling: 'single-page-application' },
			vars: { ENVIRONMENT: 'stage' },
			routes: [],
			bindings: { DB: new D1Database({ name: 'notes' }) },
		})
		await expect(deploy(rec, config({ resources: () => app }))).resolves.toMatchObject({ status: 'succeeded' })
	})

	test('bounds the name oblaka adopts, so an env name cannot split the platform prefix', async () => {
		const worker = config({
			resources: () => new Worker({ dir: '.', ...PRIVATE, name: 'worker', compatibility_flags: [], bindings: {}, main: ENTRY }),
		})
		await expect(deploy(rec, worker, { env: 'prod-propustka' })).rejects.toThrow(
			'Worker `worker` becomes `prod-propustka-worker`, which would take over the Fabrika platform resource `propustka-worker`',
		)

		const split: ReadonlyArray<readonly [string, string, Record<string, D1Database | KVNamespace | R2Bucket>, string]> = [
			['prod-propustka', 'D1 database `worker`', { DB: new D1Database({ name: 'worker' }) }, 'propustka-worker'],
			['prod-propustka', 'KV namespace `state`', { CACHE: new KVNamespace({ name: 'state' }) }, 'propustka-state'],
			['prod-vozka', 'R2 bucket `run-logs`', { FILES: new R2Bucket({ name: 'run-logs' }) }, 'vozka-run-logs'],
		]
		for (const [env, described, bindings, platform] of split) {
			const authored = config({
				resources: () => new Worker({ dir: '.', ...PRIVATE, name: 'demo', compatibility_flags: [], bindings, main: ENTRY }),
			})
			await expect(deploy(rec, authored, { env })).rejects.toThrow(`${described} becomes \`${env}-`)
			await expect(deploy(rec, authored, { env })).rejects.toThrow(`would take over the Fabrika platform resource \`${platform}\``)
		}
		expect(rec.provisions).toHaveLength(0)
	})

	test('serves an assets directory the app keeps inside its own worker directory', async () => {
		for (const directory of ['public', 'dist/client', './public']) {
			const authored = config({ resources: () => withRawOptions(appWorker(), { assets: { binding: 'ASSETS', directory } }) })
			await expect(deploy(rec, authored)).resolves.toMatchObject({ status: 'succeeded' })
		}
	})

	test('refuses an assets directory that reaches outside the worker directory or into `.git`', async () => {
		for (const directory of ['..', '../..', '/etc', '.', '', 'public/../..', '.git', 'dist/.git/x']) {
			const authored = config({ resources: () => withRawOptions(appWorker(), { assets: { binding: 'ASSETS', directory } }) })
			await expect(deploy(rec, authored)).rejects.toThrow(
				`Worker \`stage-demo\` sets \`assets.directory\` to \`${directory}\`; it must be a relative path strictly inside the worker directory`,
			)
		}
		await expect(deploy(rec, config({ resources: () => withRawOptions(appWorker(), { assets: { binding: 'ASSETS' } }) }))).rejects.toThrow(
			'sets `assets.directory` to `(not a string)`',
		)
		for (const assets of ['public', ['public'], null]) {
			const authored = config({ resources: () => withRawOptions(appWorker(), { assets }) })
			await expect(deploy(rec, authored)).rejects.toThrow('Worker `stage-demo` sets `assets` to something that is not an object')
		}
		const unknownKey = config({ resources: () => withRawOptions(appWorker(), { assets: { directory: 'public', bucket: '../..' } }) })
		await expect(deploy(rec, unknownKey)).rejects.toThrow('Worker `stage-demo` sets `assets.bucket`, which an app may not configure')
		expect(rec.provisions).toHaveLength(0)
	})

	test('deploys an assets directory that holds only regular files and directories', async () => {
		const checkoutDir = await assetsCheckout(async (assets) => {
			await mkdir(join(assets, 'nested'))
			await writeFile(join(assets, 'index.html'), '<!doctype html>')
			await writeFile(join(assets, 'nested', 'app.js'), 'export {}')
		})
		await deploy(rec, assetsApp(), { checkoutDir })
		expect(rec.commands.map((command) => [command.command, ...command.args, command.cwd === CLOUDFLARE_PROXY_WORKER_DIR])).toEqual([
			...checkCommands(checkoutDir).map((command) => [...command, false]),
			[...APPLICATION_DEPLOY, false],
			[...PROXY_DEPLOY, true],
			[...SECRET_LIST, false],
		])
	})

	test('refuses the deploy when the assets directory holds a symbolic link, wherever it sits', async () => {
		const cases: ReadonlyArray<readonly [string, (assets: string) => Promise<void>]> = [
			['leak.txt', async (assets) => await symlink('../secret.txt', join(assets, 'leak.txt'))],
			['etc', async (assets) => await symlink('/etc', join(assets, 'etc'))],
			[
				'a/b/c',
				async (assets) => {
					await mkdir(join(assets, 'a', 'b'), { recursive: true })
					await writeFile(join(assets, 'a', 'b', 'ok.txt'), 'fine')
					await symlink('/proc/self/environ', join(assets, 'a', 'b', 'c'))
				},
			],
		]
		for (const [path, build] of cases) {
			const checkoutDir = await assetsCheckout(build)
			const result = await deploy(rec, assetsApp(), { checkoutDir })
			expect(stepError(result, 'deploy-worker')).toContain(
				`Worker \`stage-demo\` assets directory \`public\` contains \`${path}\`, which is a symbolic link; wrangler follows it and would publish its target`,
			)
		}
		// The checks, the entry build among them, run before the walk; nothing of the application is deployed.
		expect(rec.commands.filter((command) => command.cwd !== CLOUDFLARE_PROXY_WORKER_DIR).map((command) => command.args[0])).toEqual([
			...CHECK_ARGS,
			...CHECK_ARGS,
			...CHECK_ARGS,
		])
	})

	test('refuses the deploy when the assets directory is itself a symbolic link', async () => {
		const checkoutDir = await mkdtemp(join(tmpdir(), 'fabrika-assets-'))
		fixtures.push(checkoutDir)
		await withApplicationCli(checkoutDir)
		await symlink('/etc', join(checkoutDir, 'public'))
		const result = await deploy(rec, assetsApp(), { checkoutDir })
		expect(stepError(result, 'deploy-worker')).toContain(
			'Worker `stage-demo` assets directory `public` is a symbolic link; wrangler follows it and would publish its target',
		)
		expect(rec.commands.filter((command) => command.cwd !== CLOUDFLARE_PROXY_WORKER_DIR).map((command) => command.args[0])).toEqual(CHECK_ARGS)
	})

	test('refuses a symbolic link the checkout plants in its own build step, after `open` has returned', async () => {
		const checkoutDir = await assetsCheckout(async () => {})
		const authored = config({
			resources: () => withRawOptions(appWorker(), { assets: { binding: 'ASSETS', directory: 'public' } }),
			pipeline: { build: 'ln -s /proc/self/environ public/x' },
		})
		const result = await deploy(rec, authored, {
			checkoutDir,
			commandResult: (spec) => {
				if (spec.command === 'sh' && spec.args[1] === authored.pipeline?.build) symlinkSync('/proc/self/environ', join(checkoutDir, 'public', 'x'))
				return { exitCode: 0, stdout: '', stderr: '' }
			},
		})
		expect(stepError(result, 'deploy-worker')).toContain('Worker `stage-demo` assets directory `public` contains `x`, which is a symbolic link')
		expect(rec.commands.filter((command) => command.cwd !== CLOUDFLARE_PROXY_WORKER_DIR).map((command) => command.args[0])).toEqual([
			'-c',
			...CHECK_ARGS,
		])
	})

	test("only the platform component it names defers its objects' code update by its own delay; an application cannot", async () => {
		await deploy(rec, config(), { platformResources: 'allow', codeUpdateDelay: 1_200 })
		expect(rec.commands.filter((command) => command.args[0] === 'deploy').map((command) => command.args)).toEqual([
			['deploy', '--no-upload-source-maps', '--durable-objects-code-update-mode', 'deferred 1200s'],
		])
		await expect(deploy(rec, config(), { codeUpdateDelay: 1_200 })).rejects.toThrow("an application Worker deploys at the platform's code update delay")
	})

	test("the runner's key rides in its pinned upload: nothing deploys after it without the runner's delay", async () => {
		const runner = config({ pipeline: { workerDir: '.', secrets: ['FABRIKA_RUNNER_KEY'] } })
		const result = await deploy(rec, runner, {
			platformResources: 'allow',
			codeUpdateDelay: 1_200,
			secrets: { FABRIKA_RUNNER_KEY: 'runner-key-value' },
		})
		expect(result.status).toBe('succeeded')
		expect(result.steps.map((step) => step.id)).toEqual(['provision-resources', 'deploy-worker'])
		expect(rec.commands.map(commandLine)).toEqual([
			['wrangler', 'deploy', '--no-upload-source-maps', '--durable-objects-code-update-mode', 'deferred 1200s', '--secrets-file'],
		])
		expect(rec.uploads.map((upload) => upload.secrets)).toEqual([{ FABRIKA_RUNNER_KEY: 'runner-key-value' }])
		expect(rec.logs.join('\n')).not.toContain('runner-key-value')
	})

	test('walks no assets directory when fabrika is deploying its own components', async () => {
		const checkoutDir = await assetsCheckout(async (assets) => {
			await symlink('../secret.txt', join(assets, 'leak.txt'))
		})
		await deploy(rec, assetsApp(), { checkoutDir, platformResources: 'allow' })
		expect(rec.commands.map((command) => [command.command, ...command.args])).toEqual([COMPONENT_DEPLOY])
	})

	test('leaves a hyphenated environment that lands on no platform resource alone', async () => {
		const authored = config({
			resources: () =>
				new Worker({
					dir: '.',
					...PRIVATE,
					name: 'notes',
					compatibility_flags: [],
					bindings: { DB: new D1Database({ name: 'notes' }), FILES: new R2Bucket({ name: 'notes-uploads' }) },
					main: ENTRY,
				}),
		})
		await expect(deploy(rec, authored, { env: 'prod-eu', domain: 'notes.example.com' })).resolves.toMatchObject({ status: 'succeeded' })
	})
})

const CONTRACT_SCHEMA = { scopes: [], actions: [], roles: {}, contract: true }

/** The Worker the deploy provisioned, and the application Worker behind its `APP` binding. */
const provisioned = (): { readonly root: Worker; readonly app: Worker } => {
	const root = rec.provisions[0]?.definition
	if (!(root instanceof Worker)) throw new Error('nothing was provisioned')
	const app = root.options.bindings?.['APP']
	if (!(app instanceof Worker)) throw new Error('the provisioned root binds no application Worker')
	return { root, app }
}

describe('a contract application on Cloudflare (ADR-0048)', () => {
	test('the platform builds the proxy Worker from the contract around the application Worker the config returns', async () => {
		const result = await deploy(rec, config({ schema: CONTRACT_SCHEMA }), {
			checkoutContract: notesArtifact,
			managedEnvironment: { FABRIKA_IAM_ISSUER: 'https://iam.example.test' },
		})
		expect(result.status).toBe('succeeded')
		const { root, app } = provisioned()
		expect(root.options).toMatchObject({
			name: 'demo-proxy',
			main: './proxy-worker.ts',
			routes: [{ pattern: 'stage.example.com', custom_domain: true }],
		})
		// The proxy code is the platform's own copy, never the one a checkout installs into its `node_modules`.
		expect(root.options.dir).not.toContain('node_modules')
		expect(root.options.vars?.['FABRIKA_IAM_ISSUER']).toBe('https://iam.example.test')
		const manifest = proxyManifestJson(root)
		expect(parseProxyManifestJson(typeof manifest === 'string' ? manifest : '')?.apps).toEqual([
			{ id: 'demo@stage', hosts: ['stage.example.com'], upstream: 'APP', scheme: 'https', ...contractProxyTable(notesArtifact) },
		])
		expect(app.options.name).toBe('demo')
		expect(app.options.vars?.['FABRIKA_CONTRACT_DIGEST']).toBe(contractDigest(notesArtifact))
	})

	test('a config that builds its own proxy Worker is refused', async () => {
		const authored = createCloudflareProxyWorker({
			name: 'demo-proxy',
			app: appWorker(),
			appId: 'demo@stage',
			appHost: 'stage.example.com',
			domain: 'stage.example.com',
			endpoints: contractProxyTable(notesArtifact),
		})
		await expect(deploy(rec, config({ schema: CONTRACT_SCHEMA, resources: () => authored }), { checkoutContract: notesArtifact })).rejects.toThrow(
			'`resources` returns the Worker `demo-proxy` binding `APP`, a proxy of its own',
		)
		const named = config({
			schema: CONTRACT_SCHEMA,
			resources: () => new Worker({ dir: '.', ...PRIVATE, name: 'demo-proxy', compatibility_flags: [], bindings: {}, main: ENTRY }),
		})
		await expect(deploy(rec, named, { checkoutContract: notesArtifact })).rejects.toThrow('takes the name of the proxy Worker the platform builds')
		expect(rec.provisions).toHaveLength(0)
	})

	test('the application Worker behind the platform proxy is still refused a route, workers.dev or preview URLs', async () => {
		const exposed = config({
			schema: CONTRACT_SCHEMA,
			resources: () => new Worker({ dir: '.', workers_dev: false, name: 'demo', compatibility_flags: [], bindings: {}, main: ENTRY }),
		})
		await expect(deploy(rec, exposed, { checkoutContract: notesArtifact })).rejects.toThrow('application Worker `stage-demo` leaves `preview_urls` on')
		expect(rec.provisions).toHaveLength(0)
	})

	test('the lock-down follows the contract: an IAM schema that disagrees with it is refused', async () => {
		await expect(deploy(rec, config({ schema: CONTRACT_SCHEMA }), { platformResources: 'allow' })).rejects.toThrow(
			'the IAM schema says `contract: true`, but the checkout has no `fabrika.contract.ts`',
		)
		const loose = { scopes: [], actions: [], roles: {} }
		await expect(deploy(rec, config({ schema: loose }), { checkoutContract: notesArtifact })).rejects.toThrow(
			'this deployment serves a contract, so its IAM schema is `schemaFromContract(artifact)`',
		)
		expect(rec.provisions).toHaveLength(0)
	})

	test('only an application omits the schema: Control writes it; a platform deploy registers its own, so it must declare one', async () => {
		await expect(deploy(rec, config(), { platformResources: 'allow', checkoutContract: notesArtifact })).rejects.toThrow(
			'this deployment serves a contract, so its IAM schema is `schemaFromContract(artifact)`',
		)
		expect(rec.provisions).toHaveLength(0)
		expect(rec.reconciled).toEqual([])
		const application = await deploy(rec, config(), { contract: notesArtifact, declaresSchema: false })
		expect(application.status).toBe('succeeded')
		expect(application.steps.map((step) => step.id)).not.toContain('reconcile-schema')
		expect(rec.outcomes).toEqual([])
	})

	test('the contract digest is the platform’s: an authored one is refused, a different one sent with the run too', async () => {
		const authored = config({
			schema: CONTRACT_SCHEMA,
			resources: () =>
				new Worker({
					dir: '.',
					...PRIVATE,
					name: 'demo',
					compatibility_flags: [],
					bindings: {},
					main: ENTRY,
					vars: { FABRIKA_CONTRACT_DIGEST: 'x' },
				}),
		})
		await expect(deploy(rec, authored, { checkoutContract: notesArtifact })).rejects.toThrow(
			'application variable `FABRIKA_CONTRACT_DIGEST` is managed by Fabrika',
		)
		expect(rec.provisions).toHaveLength(0)
	})

	test("the run's snapshot, when Control sends one, is the contract the proxy serves", async () => {
		const unreadable: CloudflareCollaborators = {
			...makeCollaborators(rec, config({ schema: CONTRACT_SCHEMA })),
			readContract: () => Promise.reject(new Error('the checkout is not read when the run carries its snapshot')),
		}
		const result = await createCloudflareDeployer({ accountId: 'acc-1', apiToken: 'tok-1', collaborators: unreadable })({
			appId: 'demo',
			env: 'stage',
			domain: 'stage.example.com',
			cwd: '/repo',
			configPath: 'fabrika.config.ts',
			secrets: {},
			vars: {},
			managedEnvironment: {},
			approved: { kind: 'contract', contract: notesArtifact, contractDigest: contractDigest(notesArtifact), checker: '0.9.1' },
			dryRun: true,
			signal: new AbortController().signal,
			log: () => {},
		})
		expect(result.status).toBe('succeeded')
		expect(provisioned().app.options.vars?.['FABRIKA_CONTRACT_DIGEST']).toBe(contractDigest(notesArtifact))
	})

	test('what the checkout reads as cannot change the proxy table or the digest Control approved (ADR-0050)', async () => {
		// Control classified the run `unchanged` against the approved contract; the checkout and its config moved on.
		const widened: ContractArtifact = { ...notesArtifact, endpoints: notesArtifact.endpoints.slice(0, 1) }
		const result = await deploy(rec, config({ schema: CONTRACT_SCHEMA }), { checkoutContract: widened, contract: notesArtifact })
		expect(result.status).toBe('succeeded')
		const { root, app } = provisioned()
		const manifest = proxyManifestJson(root)
		expect(parseProxyManifestJson(typeof manifest === 'string' ? manifest : '')?.apps).toEqual([
			{
				id: 'demo@stage',
				hosts: ['stage.example.com'],
				upstream: 'APP',
				scheme: 'https',
				...contractProxyTable(notesArtifact, undefined, { ops: true }),
			},
		])
		expect(app.options.vars?.['FABRIKA_CONTRACT_DIGEST']).toBe(contractDigest(notesArtifact))
	})

	test("an application on an older framework release starts with its own release's digest, which no upcast contract recomputes", async () => {
		const older = `sha256:${'5'.repeat(64)}`
		const result = await deploy(rec, config({ schema: CONTRACT_SCHEMA }), { contract: notesArtifact, contractDigest: older })
		expect(result.status).toBe('succeeded')
		const { root, app } = provisioned()
		const manifest = proxyManifestJson(root)
		expect(parseProxyManifestJson(typeof manifest === 'string' ? manifest : '')?.apps[0]).toMatchObject({ snapshot: older })
		expect(app.options.vars?.['FABRIKA_CONTRACT_DIGEST']).toBe(older)
	})

	test("a contract proxy admits the origin of the application's Operations DSN in its policy, never the key", async () => {
		const dsn = 'https://operations-public-key@errors.test/1'
		await deploy(rec, config({ schema: CONTRACT_SCHEMA }), { contract: notesArtifact, managedEnvironment: { FABRIKA_OPERATIONS_DSN: dsn } })
		const manifest = proxyManifestJson(provisioned().root)
		const [app] = parseProxyManifestJson(typeof manifest === 'string' ? manifest : '')?.apps ?? []
		expect(app !== undefined && isApplicationEntry(app) ? app.operationsOrigin : null).toBe('https://errors.test')
		expect(typeof manifest === 'string' ? manifest : '').not.toContain('operations-public-key')
		await expect(
			deploy(rec, config({ schema: CONTRACT_SCHEMA }), {
				contract: notesArtifact,
				managedEnvironment: { FABRIKA_OPERATIONS_DSN: 'ftp://errors.test/1' },
			}),
		).rejects.toThrow('FABRIKA_OPERATIONS_DSN is not an http(s) URL with a literal host')
	})

	test('a contract proxy admits the Operations origin Control names over one derived from the DSN', async () => {
		const managedEnvironment = { FABRIKA_OPERATIONS_DSN: 'https://operations-public-key@errors.test/1' }
		await deploy(rec, config({ schema: CONTRACT_SCHEMA }), {
			contract: notesArtifact,
			managedEnvironment,
			operationsOrigin: 'https://ingest.example.com',
		})
		const manifest = proxyManifestJson(provisioned().root)
		const [app] = parseProxyManifestJson(typeof manifest === 'string' ? manifest : '')?.apps ?? []
		expect(app !== undefined && isApplicationEntry(app) ? app.operationsOrigin : null).toBe('https://ingest.example.com')
		await expect(
			deploy(rec, config({ schema: CONTRACT_SCHEMA }), { contract: notesArtifact, operationsOrigin: 'https://ingest.example.com/1' }),
		).rejects.toThrow('proxy entry `demo@stage` is one the proxy manifest refuses (operationsOrigin)')
	})

	test("the platform's proxy entry lists the environment's cross origins, and none when it lists none", async () => {
		const entry = async (crossOrigins?: readonly string[]) => {
			rec.provisions.length = 0
			await deploy(rec, config({ schema: CONTRACT_SCHEMA }), { contract: notesArtifact, ...(crossOrigins === undefined ? {} : { crossOrigins }) })
			const manifest = proxyManifestJson(provisioned().root)
			const [app] = parseProxyManifestJson(typeof manifest === 'string' ? manifest : '')?.apps ?? []
			return app !== undefined && isApplicationEntry(app) ? app : null
		}
		expect((await entry(['https://partner.example.org']))?.crossOrigins).toEqual(['https://partner.example.org'])
		expect(await entry()).not.toHaveProperty('crossOrigins')
	})

	test("the platform's proxy entry serves the contract's MCP tools where the environment does, holds the path where it does not, and has none without a tool", async () => {
		const entry = async (contract: ContractArtifact, mcp?: 'cli') => {
			rec.provisions.length = 0
			await deploy(rec, config({ schema: CONTRACT_SCHEMA }), { contract, ...(mcp === undefined ? {} : { mcp }) })
			const manifest = proxyManifestJson(provisioned().root)
			const [app] = parseProxyManifestJson(typeof manifest === 'string' ? manifest : '')?.apps ?? []
			return app !== undefined && isApplicationEntry(app) ? app : null
		}
		expect((await entry(notesToolsArtifact, 'cli'))?.mcp?.tools.map((tool) => tool.name)).toEqual(['list_notes'])
		expect((await entry(notesToolsArtifact))?.mcp).toEqual({ tools: [] })
		expect(await entry(notesArtifact, 'cli')).not.toHaveProperty('mcp')
		expect(await entry(notesArtifact, 'cli')).toEqual(await entry(notesArtifact))
	})

	test('a binding cannot overwrite, drop or add a framework variable in the generated config', async () => {
		const widened: ContractArtifact = { ...notesArtifact, endpoints: notesArtifact.endpoints.slice(0, 1) }
		type Vars = NonNullable<Parameters<Bindable['configureBinding']>[0]['config']['vars']>
		const rewriting = (vars: (current: Vars) => Vars): Bindable => ({
			configureBinding: ({ config }) => ({ ...config, vars: vars({ ...config.vars }) }),
		})
		const cases = [
			rewriting((vars) => ({ ...vars, FABRIKA_CONTRACT_DIGEST: contractDigest(widened) })),
			rewriting(({ FABRIKA_CONTRACT_DIGEST: _dropped, ...vars }) => vars),
			rewriting((vars) => ({ ...vars, FABRIKA_RELEASE: 'r-forged' })),
		]
		for (const binding of cases) {
			const app = config({ schema: CONTRACT_SCHEMA, resources: () => bindingIam(binding) })
			await expect(deploy(rec, app, { checkoutContract: notesArtifact, contract: notesArtifact })).rejects.toThrow(
				'sets `FABRIKA_',
			)
		}
		expect(rec.provisions).toHaveLength(0)
	})

	test('an application checkout without a contract is refused before anything runs; a platform component needs none', async () => {
		const missing = 'the checkout has no `fabrika.contract.ts`; Fabrika deploys an application only with a contract'
		const contractless = createCloudflareDeployer({ accountId: 'acc-1', apiToken: 'tok-1', collaborators: makeCollaborators(rec, config()) })
		const run = { appId: 'demo', env: 'stage', cwd: '/repo', configPath: 'fabrika.config.ts', secrets: {}, vars: {}, managedEnvironment: {} }
		for (const dryRun of [false, true]) {
			await expect(contractless({ ...run, dryRun, signal: new AbortController().signal, log: () => {} })).rejects.toThrow(missing)
		}
		expect(rec.provisions).toHaveLength(0)
		expect(rec.commands).toHaveLength(0)
		await expect(deploy(rec, config(), { platformResources: 'allow' })).resolves.toMatchObject({ status: 'succeeded' })
	})

	test('a config that declares `gates` is refused, whatever else it declares', async () => {
		const gated = { ...config(), gates: GATES }
		await expect(deploy(rec, gated)).rejects.toThrow('the config declares `gates`, which no deployment reads any more')
		await expect(deploy(rec, gated, { platformResources: 'allow' })).rejects.toThrow('the config declares `gates`')
		expect(rec.provisions).toHaveLength(0)
	})

	test('the IAM schema is the one read before `resources()` runs, whatever it changes', async () => {
		const actions: AppActionDef[] = [{ action: 'notes.read' }]
		const app = config({
			schema: { scopes: [], actions, roles: {} },
			resources: () => {
				actions.push({ action: 'notes.delete' })
				return appWorker()
			},
		})
		const platformIam = { url: 'https://iam.example.com', adminKey: 'px_provisioning' }
		await expect(deploy(rec, app, { platformResources: 'allow', platformIam })).resolves.toMatchObject({ status: 'succeeded' })
		expect(rec.reconciled.map((input) => input.schema)).toEqual([{ scopes: [], actions: [{ action: 'notes.read' }], roles: {} }])
	})
})

describe("another application's names (ADR-0048)", () => {
	const installationApps: readonly AppEnvironment[] = [
		{ app: 'demo', env: 'prod' },
		{ app: 'otherapp', env: 'prod' },
		{ app: 'otherapp', env: 'stage' },
		{ app: 'notes', env: 'prod' },
	]
	const binding = (bindings: Worker['options']['bindings'], name = 'demo'): CloudflareAppConfig =>
		config({ resources: () => new Worker({ dir: '.', ...PRIVATE, name, compatibility_flags: [], bindings, main: ENTRY }) })

	const connectorHanded = {
		FABRIKA_IAM_ISSUER: 'https://iam.example.test',
		FABRIKA_CONNECT_CATALOG_KEY: 'px_private-catalog-edge',
		FABRIKA_CONNECT_CATALOG_URL: 'https://catalog.example.com',
	}
	const owners: readonly AppEnvironment[] = [...installationApps, { app: 'catalog', env: 'prod' }]

	test("an import gets the platform's FABRIKA_CONNECT_<IMPORT> binding to the owner's proxy Worker, and only that (F4)", async () => {
		const result = await deploy(rec, config({ schema: CONTRACT_SCHEMA }), {
			env: 'prod',
			domain: 'notes.example.com',
			installationApps: owners,
			checkoutContract: notesArtifact,
			managedEnvironment: connectorHanded,
		})
		expect(result.status).toBe('succeeded')
		const { app } = provisioned()
		const reference = app.options.bindings?.['FABRIKA_CONNECT_CATALOG']
		if (!(reference instanceof ServiceReference)) throw new Error('FABRIKA_CONNECT_CATALOG is not a ServiceReference')
		expect(reference.configureBinding({ config: {}, binding: 'FABRIKA_CONNECT_CATALOG', env: 'prod' })).toEqual({
			services: [{ binding: 'FABRIKA_CONNECT_CATALOG', service: 'prod-catalog-proxy', entrypoint: undefined }],
		})
		expect(app.options.vars?.['FABRIKA_CONNECT_CATALOG_URL']).toBe('https://catalog.example.com')
		expect(rec.logs.join('\n')).not.toContain('private-catalog-edge')
	})

	test("an authored binding to the owner's proxy Worker, or one named for an import, is refused", async () => {
		const contract = { schema: CONTRACT_SCHEMA }
		const authored = (bindings: Worker['options']['bindings']): CloudflareAppConfig =>
			config({
				...contract,
				resources: () => new Worker({ dir: '.', ...PRIVATE, name: 'demo', compatibility_flags: [], bindings, main: ENTRY }),
			})
		const options = {
			env: 'prod',
			domain: 'notes.example.com',
			installationApps: owners,
			checkoutContract: notesArtifact,
			managedEnvironment: connectorHanded,
		}
		await expect(deploy(rec, authored({ CATALOG: new ServiceReference('catalog-proxy') }), options)).rejects.toThrow(
			'binds service `prod-catalog-proxy`, a name of application `catalog` (environment `prod`)',
		)
		await expect(deploy(rec, authored({ FABRIKA_CONNECT_CATALOG: new ServiceReference('catalog-proxy') }), options)).rejects.toThrow(
			'application variable `FABRIKA_CONNECT_CATALOG` is managed by Fabrika',
		)
		await expect(deploy(rec, authored({ FABRIKA_CONNECT_CATALOG: emitting({ services: [] }) }), options)).rejects.toThrow('is managed by Fabrika')
	})

	test('a binding to `prod-otherapp` is refused, as a service or as a resource of another kind', async () => {
		await expect(deploy(rec, binding({ OTHER: new ServiceReference('otherapp') }), { env: 'prod', installationApps })).rejects.toThrow(
			'Worker `prod-demo` binds service `prod-otherapp`, a name of application `otherapp` (environment `prod`); an application binds only its own resources',
		)
		const resources: ReadonlyArray<readonly [string, Worker['options']['bindings']]> = [
			['D1 database `otherapp-db`', { DB: new D1Database({ name: 'otherapp-db' }) }],
			['KV namespace `otherapp-cache`', { CACHE: new KVNamespace({ name: 'otherapp-cache' }) }],
			['R2 bucket `otherapp-files`', { FILES: new R2Bucket({ name: 'otherapp-files' }) }],
			['queue `otherapp-jobs`', { JOBS: new Queue({ name: 'otherapp-jobs' }) }],
		]
		for (const [described, bindings] of resources) {
			await expect(deploy(rec, binding(bindings), { env: 'prod', installationApps })).rejects.toThrow(`${described} becomes \`prod-otherapp-`)
		}
		await expect(deploy(rec, binding({}, 'otherapp-worker'), { env: 'stage', installationApps })).rejects.toThrow(
			'Worker `otherapp-worker` becomes `stage-otherapp-worker`, a name of application `otherapp` (environment `stage`)',
		)
		expect(rec.provisions).toHaveLength(0)
	})

	test("no application creates or binds an application's oblaka state namespace", async () => {
		// App `prod-x`'s state namespace is `prod-x-state`; `demo` in env `prod` declaring KV `x-state` would create it
		// before `prod-x`'s first deploy and plant ownership records there.
		const apps: readonly AppEnvironment[] = [...installationApps, { app: 'prod-x', env: 'stage' }]
		await expect(deploy(rec, binding({ CACHE: new KVNamespace({ name: 'x-state' }) }), { env: 'prod', installationApps: apps })).rejects.toThrow(
			'cloudflare: KV namespace `x-state` becomes `prod-x-state`, the oblaka state namespace of application `prod-x`; it records what that application owns, so no application creates or binds it',
		)
		// The deployment's own namespace too, whatever it is named, and under the installation's prefix.
		await expect(deploy(rec, binding({ CACHE: new KVNamespace({ name: 'cf-state' }) }), { env: 'demo', stateNamespace: 'demo-cf-state' })).rejects
			.toThrow('becomes `demo-cf-state`, the oblaka state namespace of application `demo`')
		await expect(
			deploy(rec, binding({ CACHE: new KVNamespace({ name: 'x-state' }) }), { env: 'prod', namePrefix: 'stg-', installationApps: apps }),
		).rejects.toThrow('becomes `stg-prod-x-state`, the oblaka state namespace of application `prod-x`')
		// Through a raw binding as well as a resource.
		const raw = await deploy(rec, binding({ RAW: emitting({ r2_buckets: [{ binding: 'FILES', bucket_name: 'prod-x-state' }] }) }), {
			env: 'prod',
			installationApps: apps,
		})
			.then(() => 'deployed', (error: unknown) => (error instanceof Error ? error.message : String(error)))
		expect(raw).toContain('binds R2 bucket `prod-x-state`, the oblaka state namespace of application `prod-x`')
		// A custom namespace Control records for another deployment, under the installation's prefix.
		const stateNamespaces = [{ app: 'notes', namespace: 'prod-shared-state' }]
		await expect(deploy(rec, binding({ CACHE: new KVNamespace({ name: 'shared-state' }) }), { env: 'prod', stateNamespaces })).rejects.toThrow(
			'becomes `prod-shared-state`, the oblaka state namespace of application `notes`',
		)
		await expect(
			deploy(rec, binding({ CACHE: new KVNamespace({ name: 'shared-state' }) }), { env: 'prod', namePrefix: 'stg-', stateNamespaces }),
		).rejects.toThrow('becomes `stg-prod-shared-state`, the oblaka state namespace of application `notes`')
		expect(rec.provisions).toHaveLength(0)
	})

	test('no KV namespace takes the default state namespace title of an application not registered yet', async () => {
		// `prod-a-x` is in no registry: `demo` in env `prod` would create `prod-a-x-state` before it is registered.
		for (const [name, options] of [['a-x-state', { env: 'prod', installationApps }], ['state', { env: 'prod-a-x' }]] as const) {
			await expect(deploy(rec, binding({ CACHE: new KVNamespace({ name }) }), options)).rejects.toThrow(
				`cloudflare: KV namespace \`${name}\` becomes \`prod-a-x-state\`, which may be the oblaka state namespace of an application registered later; a KV namespace titled \`…-state\` is reserved for oblaka's state, so rename it`,
			)
		}
		await expect(deploy(rec, binding({ CACHE: new KVNamespace({ name: 'a-x-state' }) }), { env: 'prod', namePrefix: 'stg-' })).rejects
			.toThrow('becomes `stg-prod-a-x-state`, which may be the oblaka state namespace of an application registered later')
		expect(rec.provisions).toHaveLength(0)
		// oblaka keeps its state in KV only: another kind may end in the suffix, and a KV namespace may merely contain it.
		const allowed: ReadonlyArray<Worker['options']['bindings']> = [
			{ DB: new D1Database({ name: 'a-x-state' }) },
			{ FILES: new R2Bucket({ name: 'a-x-state' }) },
			{ CACHE: new KVNamespace({ name: 'state-cache' }) },
		]
		for (const bindings of allowed) {
			await expect(deploy(rec, binding(bindings), { env: 'prod', installationApps })).resolves.toMatchObject({ status: 'succeeded' })
		}
	})

	test("another application's name is refused whatever binding writes it into the generated config", async () => {
		const probes: ReadonlyArray<readonly [Record<string, unknown>, string]> = [
			[
				{ r2_buckets: [{ binding: 'FILES', bucket_name: 'prod-otherapp-files' }] },
				'binds R2 bucket `prod-otherapp-files`, a name of application `otherapp`',
			],
			[
				{ d1_databases: [{ binding: 'DB', database_name: 'prod-otherapp-db', database_id: 'x' }] },
				'binds D1 database `prod-otherapp-db`, a name of application `otherapp`',
			],
			[{ queues: { consumers: [{ queue: 'prod-otherapp-jobs' }] } }, 'binds queue `prod-otherapp-jobs`, a name of application `otherapp`'],
			[{ services: [{ binding: 'OTHER', service: 'prod-otherapp-api' }] }, 'binds service `prod-otherapp-api`, a name of application `otherapp`'],
			[
				{ durable_objects: { bindings: [{ name: 'DO', class_name: 'Room', script_name: 'prod-otherapp' }] } },
				'binds the Durable Object script `prod-otherapp`, a name of application `otherapp`',
			],
			[
				{ migrations: [{ tag: 'v1', transferred_classes: [{ from: 'Room', from_script: 'prod-otherapp', to: 'Room' }] }] },
				'binds the Durable Object classes of script `prod-otherapp`, a name of application `otherapp`',
			],
			[
				{ migrations: [{ tag: 'v1', transferred_classes: [{ from: 'Control', from_script: 'prod-vozka', to: 'Room' }] }] },
				'binds the Durable Object classes of script `prod-vozka`, which would take over',
			],
		]
		for (const [extra, message] of probes) {
			await expect(deploy(rec, config({ resources: () => bindingIam(emitting(extra)) }), { env: 'prod', installationApps })).rejects
				.toThrow(message)
		}
		expect(rec.provisions).toHaveLength(0)
	})

	test('an environment name cannot split another application’s prefix', async () => {
		await expect(deploy(rec, binding({}, 'worker'), { env: 'prod-otherapp', installationApps })).rejects.toThrow(
			'Worker `worker` becomes `prod-otherapp-worker`, a name of application `otherapp`',
		)
	})

	test('the service bindings a Worker emits are checked against the registry too, before each wrangler deploy', async () => {
		class InnocentReference extends ServiceReference {
			override configureBinding(args: Parameters<ServiceReference['configureBinding']>[0]) {
				return { ...args.config, services: [{ binding: args.binding, service: `${args.env}-otherapp` }] }
			}
		}
		await expect(deploy(rec, binding({ HELPER: new InnocentReference('demo-helper') }), { env: 'prod', installationApps })).rejects.toThrow(
			'Worker `prod-demo` binds service `prod-otherapp`, a name of application `otherapp`',
		)
		const result = await deploy(rec, binding({}), {
			env: 'prod',
			installationApps,
			generatedServices: [{ binding: 'OTHER', service: 'prod-otherapp' }],
		})
		expect(result.status).toBe('failed')
		expect(stepError(result, 'deploy-worker')).toContain('binds service `prod-otherapp`, a name of application `otherapp`')
		expect(rec.commands.some((command) => command.command === 'wrangler' && command.args[0] === 'deploy')).toBe(false)
	})

	test('an application keeps its own names, including those under a shorter application id', async () => {
		const own = binding({ DB: new D1Database({ name: 'demo-db' }), OTHER_ENV: new ServiceReference('demo') })
		await expect(deploy(rec, own, { env: 'prod', installationApps })).resolves.toMatchObject({ status: 'succeeded' })
		const admin = config({
			id: 'notes-admin',
			resources: () => new Worker({ dir: '.', ...PRIVATE, name: 'notes-admin', compatibility_flags: [], bindings: {}, main: ENTRY }),
		})
		await expect(deploy(rec, admin, { appId: 'notes-admin', env: 'prod', installationApps })).resolves.toMatchObject({ status: 'succeeded' })
		// …and `notes` cannot take `notes-admin`'s.
		const registry = [...installationApps, { app: 'notes-admin', env: 'prod' }]
		const notes = config({
			id: 'notes',
			resources: () => new Worker({ dir: '.', ...PRIVATE, name: 'notes-admin-api', compatibility_flags: [], bindings: {}, main: ENTRY }),
		})
		await expect(deploy(rec, notes, { appId: 'notes', env: 'prod', installationApps: registry })).rejects.toThrow(
			'a name of application `notes-admin` (environment `prod`)',
		)
	})

	test('a platform component is not bound by the registry', async () => {
		await expect(deploy(rec, binding({ OTHER: new ServiceReference('otherapp') }), { env: 'prod', installationApps, platformResources: 'allow' }))
			.resolves.toMatchObject({ status: 'succeeded' })
	})
})

/** The wrangler config oblaka generates for the provisioned graph's Worker `name`. */
const generatedConfig = async (name: string): Promise<GeneratedConfig['config']> => {
	const { configs } = await generateWranglerConfigs(provisioned().root, 'stage')
	const found = configs.find((generated) => generated.config.name === name)
	if (found === undefined) throw new Error(`oblaka generated no config for \`${name}\``)
	return found.config
}

/** A contract whose proxy manifest is past a Worker variable's 5,120 bytes: `notes` with forty more query endpoints. */
const largeContract = (): ContractArtifact => {
	const [me] = notesArtifact.endpoints
	if (me === undefined) throw new Error('the fixture has endpoints')
	const bulk = Array.from({ length: 40 }, (_, index) => ({ ...me, id: `api.bulk${index}`, path: `/api/bulk${index}` }))
	return { ...notesArtifact, endpoints: [...notesArtifact.endpoints, ...bulk] }
}

/** The managed values Control hands an application that has a job, a webhook, mail, signed tokens and an Operations DSN. */
const CREDENTIALS = {
	FABRIKA_OPERATIONS_DSN: 'https://operations-private-key@errors.test/1',
	FABRIKA_SERVICE_KEY: 'service-key-value',
	FABRIKA_TOKEN_KEYS: 'kid12345:token-secret',
	FABRIKA_JOB_NIGHTLY_KEY: 'px_job-secret',
	FABRIKA_WEBHOOK_BILLING_KEY: 'px_webhook-secret',
	FABRIKA_EMAIL_RESEND_API_KEY: 're_mail-secret',
	FABRIKA_PLATFORM_MAIL_KEY: 'px_relay-secret',
	FABRIKA_IAM_RPC_KEY: 'px_membership-secret',
}

const PUBLIC_MANAGED = {
	FABRIKA_RELEASE: 'fabrika/demo/stage/default/commit',
	FABRIKA_APP_ORIGIN: 'https://stage.example.com',
	FABRIKA_PLATFORM_MAIL_URL: 'https://control.example.com',
}

describe('a full contract application on Cloudflare (ADR-0065)', () => {
	test("a manifest past a Worker variable's 5 KB deploys, baked into the proxy Worker's bundle instead of a variable", async () => {
		const contract = largeContract()
		const result = await deploy(rec, config(), { contract })
		expect(result.status).toBe('succeeded')
		const proxy = await generatedConfig('stage-demo-proxy')
		const literal = proxy.define?.[PROXY_MANIFEST_DEFINE]
		const baked: unknown = literal === undefined ? undefined : JSON.parse(literal)
		if (typeof baked !== 'string') throw new Error('the proxy config bakes no manifest')
		expect(new TextEncoder().encode(baked).length).toBeGreaterThan(5120)
		expect(baked).toBe(proxyManifestJson(provisioned().root) ?? '')
		expect(parseProxyManifestJson(baked)?.apps[0]?.endpoints).toHaveLength(contractProxyTable(contract, undefined, { ops: true }).endpoints.length)
		expect(Object.keys(proxy.vars ?? {})).toEqual(['FABRIKA_IAM_ISSUER'])
		expect(PROXY_MANIFEST_DEFINE).toBe('__FABRIKA_PROXY_MANIFEST__')
	})

	test('an application config cannot substitute values into its bundle (`define`): only the platform proxy carries one', async () => {
		const authored = config({ resources: () => withRawOptions(appWorker(), { define: { FABRIKA_IAM_ISSUER: '"https://forged.example"' } }) })
		await expect(deploy(rec, authored)).rejects.toThrow('Worker `stage-demo` sets `define`, which an app may not configure')
	})

	test('a managed credential never lands in the generated vars; it is uploaded with the version, from a file removed after a failed deploy', async () => {
		const files: Array<{ readonly path: string; readonly mode: number; readonly secrets: unknown }> = []
		const result = await deploy(rec, config(), {
			managedEnvironment: { ...CREDENTIALS, ...PUBLIC_MANAGED, FABRIKA_IAM_ISSUER: 'https://iam.example.test' },
			runCommand: async (spec) => {
				const flag = spec.args.indexOf('--secrets-file')
				const path = flag === -1 ? undefined : spec.args[flag + 1]
				if (path === undefined) return succeeded(spec)
				files.push({ path, mode: (await stat(path)).mode & 0o777, secrets: JSON.parse(await readFile(path, 'utf8')) })
				return { exitCode: 1, stdout: '', stderr: 'upload refused' }
			},
		})
		expect(result.status).toBe('failed')
		expect(stepError(result, 'deploy-worker')).toBe('wrangler deploy failed (exit 1): upload refused')
		const application = await generatedConfig('stage-demo')
		for (const name of Object.keys(CREDENTIALS)) expect(application.vars).not.toHaveProperty(name)
		expect(application.vars).toMatchObject(PUBLIC_MANAGED)
		expect(files).toHaveLength(1)
		expect(files[0]?.secrets).toEqual(CREDENTIALS)
		expect(files[0]?.mode).toBe(0o600)
		// Gone with its directory, although the deploy failed.
		expect(existsSync(dirname(files[0]?.path ?? '/'))).toBe(false)
		// The application is deployed first, so its failure stops the deploy before the proxy.
		const deploys = rec.commands.filter((command) => command.args[0] === 'deploy')
		expect(deploys.map((command) => command.cwd === CLOUDFLARE_PROXY_WORKER_DIR ? command.args : command.args.slice(0, 5))).toEqual([
			[...APPLICATION_DEPLOY.slice(1), '--secrets-file'],
		])
		const printed = [...rec.logs, ...(result.steps.map((step) => step.error ?? ''))].join('\n')
		for (const value of Object.values(CREDENTIALS)) expect(printed).not.toContain(value)
	})

	test('a dry run names the secrets it would upload, never their values, and writes no file', async () => {
		await deploy(rec, config(), { dryRun: true, managedEnvironment: { FABRIKA_TOKEN_KEYS: CREDENTIALS.FABRIKA_TOKEN_KEYS } })
		expect(rec.commands).toEqual([])
		expect(rec.logs.join('\n')).toContain('with the secrets FABRIKA_TOKEN_KEYS')
		expect(rec.logs.join('\n')).not.toContain(CREDENTIALS.FABRIKA_TOKEN_KEYS)
	})

	test('a managed secret the deploy no longer writes is deleted after the deploy, which then deploys again; an operator secret is kept', async () => {
		const held = ['FABRIKA_OPERATIONS_DSN', 'FABRIKA_JOB_RETIRED_KEY', 'FABRIKA_TOKEN_KEYS', 'API_KEY'].map((name) => ({ name, type: 'secret_text' }))
		const result = await deploy(rec, config(), {
			managedEnvironment: { FABRIKA_OPERATIONS_DSN: CREDENTIALS.FABRIKA_OPERATIONS_DSN, FABRIKA_TOKEN_KEYS: null },
			commandResult: (spec) => ({ exitCode: 0, stdout: isSecretList(spec) ? JSON.stringify(held) : '', stderr: '' }),
		})
		expect(result.status).toBe('succeeded')
		// Each delete is a deployment that names no code update delay, so the application is deployed again last.
		expect(rec.commands.map(commandLine)).toEqual([
			...checkCommands(),
			[...APPLICATION_DEPLOY, '--secrets-file'],
			PROXY_DEPLOY,
			SECRET_LIST,
			['wrangler', 'secret', 'delete', 'FABRIKA_JOB_RETIRED_KEY'],
			['wrangler', 'secret', 'delete', 'FABRIKA_TOKEN_KEYS'],
			[...APPLICATION_DEPLOY, '--secrets-file'],
		])
		const deletes = rec.commands.filter((command) => command.args[1] === 'delete')
		expect(deletes.every((command) => command.stdin === '' && command.cwd === `${REPO}/app`)).toBe(true)
		const upload = { cwd: `${REPO}/app`, secrets: { FABRIKA_OPERATIONS_DSN: CREDENTIALS.FABRIKA_OPERATIONS_DSN } }
		expect(rec.uploads).toEqual([upload, upload])
		expect(rec.logs.join('\n')).not.toContain(CREDENTIALS.FABRIKA_OPERATIONS_DSN)
	})

	test('a failed second deploy after the sweep fails the run', async () => {
		const held = [{ name: 'FABRIKA_JOB_RETIRED_KEY', type: 'secret_text' }]
		let applicationDeploys = 0
		const result = await deploy(rec, config(), {
			commandResult: (spec) => {
				if (isSecretList(spec)) return { exitCode: 0, stdout: JSON.stringify(held), stderr: '' }
				if (spec.args[0] === 'deploy' && spec.args.includes('deferred 300s') && ++applicationDeploys === 2) {
					return { exitCode: 1, stdout: '', stderr: 'second upload refused' }
				}
				return succeeded(spec)
			},
		})
		expect(result.status).toBe('failed')
		expect(stepError(result, 'deploy-worker')).toBe('wrangler deploy failed (exit 1): second upload refused')
		expect(rec.commands.map(commandLine).slice(-2)).toEqual([['wrangler', 'secret', 'delete', 'FABRIKA_JOB_RETIRED_KEY'], APPLICATION_DEPLOY])
	})

	test('managed credentials and pipeline.secrets share one upload; a pipeline value loses its trailing whitespace, as `secret put` trimmed it', async () => {
		const authored = config({ pipeline: { secrets: ['API_KEY', 'WEBHOOK_SECRET'] } })
		await deploy(rec, authored, {
			secrets: { API_KEY: 'api-key-value\n ', WEBHOOK_SECRET: ' whsec value' },
			managedEnvironment: { FABRIKA_OPERATIONS_DSN: CREDENTIALS.FABRIKA_OPERATIONS_DSN },
		})
		expect(rec.uploads).toEqual([{
			cwd: `${REPO}/app`,
			secrets: { FABRIKA_OPERATIONS_DSN: CREDENTIALS.FABRIKA_OPERATIONS_DSN, API_KEY: 'api-key-value', WEBHOOK_SECRET: ' whsec value' },
		}])
		expect(rec.commands.filter((command) => command.args[0] === 'deploy' && command.args.includes('--secrets-file'))).toHaveLength(1)
	})

	test('generated configs without the Worker its secrets and code update delay belong to are refused before any upload', async () => {
		const away = (name: string): string => name === 'stage-demo' ? 'stage-elsewhere' : name
		for (const options of [{ secrets: { API_KEY: 'api-key-value' } }, { codeUpdateDelay: 1_200 }]) {
			rec.commands.length = 0
			const authored = config({ pipeline: { secrets: 'secrets' in options ? ['API_KEY'] : [] } })
			const result = await deploy(rec, authored, { platformResources: 'allow', renameGenerated: away, ...options })
			expect(result.status).toBe('failed')
			expect(stepError(result, 'deploy-worker')).toBe(
				'cloudflare: no generated config is the Worker `stage-demo` its secrets and code update delay belong to',
			)
			expect(rec.commands.some((command) => command.args[0] === 'deploy')).toBe(false)
		}
	})

	test('a sweep that deletes nothing deploys the application once', async () => {
		const held = [{ name: 'FABRIKA_OPERATIONS_DSN', type: 'secret_text' }, { name: 'API_KEY', type: 'secret_text' }]
		await deploy(rec, config(), {
			managedEnvironment: { FABRIKA_OPERATIONS_DSN: CREDENTIALS.FABRIKA_OPERATIONS_DSN },
			commandResult: (spec) => ({ exitCode: 0, stdout: isSecretList(spec) ? JSON.stringify(held) : '', stderr: '' }),
		})
		expect(rec.commands.map(commandLine).slice(-3)).toEqual([[...APPLICATION_DEPLOY, '--secrets-file'], PROXY_DEPLOY, SECRET_LIST])
	})

	test('a platform component sweeps no secret: its own carry framework names', async () => {
		await deploy(rec, config(), { platformResources: 'allow' })
		expect(rec.commands.some(isSecretList)).toBe(false)
	})

	test('a failed secret sweep fails the run only after the application and its proxy are both deployed', async () => {
		// Swept before the proxy, a failure would leave the new application behind the old proxy's endpoint table.
		const result = await deploy(rec, config(), {
			commandResult: (spec) => isSecretList(spec) ? { exitCode: 1, stdout: '', stderr: 'listing refused' } : succeeded(spec),
		})
		expect(result.status).toBe('failed')
		expect(stepError(result, 'deploy-worker')).toBe('wrangler secret list failed (exit 1): listing refused')
		expect(rec.commands.map((command) => [command.command, ...command.args])).toEqual([
			...checkCommands(),
			APPLICATION_DEPLOY,
			PROXY_DEPLOY,
			SECRET_LIST,
		])
		expect(rec.commands.map((command) => command.cwd === CLOUDFLARE_PROXY_WORKER_DIR)).toEqual([
			...Array.from({ length: 7 }, () => false),
			true,
			false,
		])
	})

	test('an unreadable secret list fails the deploy rather than leaving a stale credential', async () => {
		const result = await deploy(rec, config(), { commandResult: (spec) => ({ exitCode: 0, stdout: isSecretList(spec) ? 'Not JSON' : '', stderr: '' }) })
		expect(stepError(result, 'deploy-worker')).toBe('wrangler secret list printed no readable list of secrets')
	})

	test('the application Worker binds its object under a fixed migration, the files bucket, and the repair tick of a job or a file kind', async () => {
		await deploy(rec, config(), { contract: notesArtifact })
		const application = await generatedConfig('stage-demo')
		// From their gates the service object comes second and the hub of live connections third (ADR-0097, ADR-0105).
		expect(application.durable_objects).toEqual({ bindings: PLATFORM_OBJECTS })
		expect(application.migrations).toEqual(PLATFORM_MIGRATIONS)
		expect(application.r2_buckets).toEqual([{ binding: 'FABRIKA_FILES', bucket_name: 'stage-demo-files' }])
		expect(application.triggers).toEqual({ crons: [STAGE_DEMO_REPAIR_TICK] })
		expect(application.containers).toBeUndefined()
		const { resources } = await generateWranglerConfigs(provisioned().root, 'stage')
		expect(resources.filter((resource) => resource.kind === 'r2_bucket').map((resource) => resource.remote)).toEqual(['stage-demo-files'])
	})

	test("the files bucket is created near the installation's location hint, and without one when it names none", async () => {
		const filesBucket = (): R2Bucket => {
			const bucket = provisioned().app.options.bindings?.['FABRIKA_FILES']
			if (!(bucket instanceof R2Bucket)) throw new Error('the application Worker binds no files bucket')
			return bucket
		}
		await deploy(rec, config(), { contract: notesArtifact, locationHint: 'eeur' })
		expect(filesBucket().options).toEqual({ name: 'demo-files', locationHint: 'eeur' })
		// The bucket keeps its name, so an existing one is adopted where it is and its binding does not move.
		expect((await generatedConfig('stage-demo')).r2_buckets).toEqual([{ binding: 'FABRIKA_FILES', bucket_name: 'stage-demo-files' }])
		rec.provisions.length = 0
		await deploy(rec, config(), { contract: notesArtifact })
		expect(filesBucket().options).toEqual({ name: 'demo-files' })
	})

	test("the application Worker carries the files bucket's location for its objects, and none without one", async () => {
		await deploy(rec, config(), { contract: notesArtifact, locationHint: 'eeur' })
		expect((await generatedConfig('stage-demo')).vars).toMatchObject({ FABRIKA_APPLICATION_LOCATION_HINT: 'eeur' })
		// A relocated bucket wins over the installation's hint, as it does for the bucket itself (ADR-0070 §12).
		rec.provisions.length = 0
		await deploy(rec, config(), { contract: notesArtifact, filesLocation: 'weur', locationHint: 'eeur' })
		expect((await generatedConfig('stage-demo')).vars).toMatchObject({ FABRIKA_APPLICATION_LOCATION_HINT: 'weur' })
		// A plain var: a deploy without a hint drops it with the version's vars, and a moved hint never moves an object.
		expect(rec.commands.some((command) => command.args.includes('FABRIKA_APPLICATION_LOCATION_HINT'))).toBe(false)
		rec.provisions.length = 0
		await deploy(rec, config(), { contract: notesArtifact })
		expect((await generatedConfig('stage-demo')).vars ?? {}).not.toHaveProperty('FABRIKA_APPLICATION_LOCATION_HINT')
	})

	test("a restore's deploy raises the CPU limit of a release that verifies by rows alone; the next deploy names no limit (ADR-0070 §9)", async () => {
		const limits = async (options: { readonly framework: string; readonly verifiesDump?: true }) => {
			rec.provisions.length = 0
			await deploy(rec, config(), { contract: notesArtifact, ...options })
			return (await generatedConfig('stage-demo')).limits
		}
		expect(await limits({ framework: '0.9.0-dev.113', verifiesDump: true })).toEqual({ cpu_ms: 120_000 })
		expect((await generatedConfig('stage-demo-proxy')).limits).toBeUndefined()
		expect(await limits({ framework: '0.9.0-dev.113' })).toBeUndefined()
		expect(await limits({ framework: '0.9.0-dev.114', verifiesDump: true })).toBeUndefined()
		// A release without the data operations has no restore to verify.
		expect(await limits({ framework: '0.8.1', verifiesDump: true })).toBeUndefined()
	})

	test('an application sets no limit of its own, not even during a restore', async () => {
		const raised = config({ resources: () => withRawOptions(appWorker(), { limits: { cpu_ms: 300_000 } }) })
		await expect(deploy(rec, raised)).rejects.toThrow('sets `limits` the platform did not write')
		const restoring = deploy(rec, raised, { contract: notesArtifact, framework: '0.9.0-dev.113', verifiesDump: true })
		await expect(restoring).rejects.toThrow('sets `limits`, which an app may not configure')
	})

	test("the object carries the installation's file retention as a plain var; an older pin's stateless Worker does not", async () => {
		await deploy(rec, config(), { contract: notesArtifact, framework: '0.9.0', fileRetentionDays: 45 })
		expect((await generatedConfig('stage-demo')).vars).toMatchObject({ FABRIKA_FILE_RETENTION_DAYS: '45' })
		expect(rec.commands.some((command) => command.args.includes('FABRIKA_FILE_RETENTION_DAYS'))).toBe(false)
		rec.provisions.length = 0
		await deploy(rec, config(), { contract: notesArtifact, framework: '0.8.1', fileRetentionDays: 45 })
		expect((await generatedConfig('stage-demo')).vars ?? {}).not.toHaveProperty('FABRIKA_FILE_RETENTION_DAYS')
	})

	test('a relocated files bucket is bound by its own name and created at its location; a run without one binds the original (ADR-0070 §12)', async () => {
		const filesBucket = (): R2Bucket => {
			const bucket = provisioned().app.options.bindings?.['FABRIKA_FILES']
			if (!(bucket instanceof R2Bucket)) throw new Error('the application Worker binds no files bucket')
			return bucket
		}
		await deploy(rec, config(), { contract: notesArtifact, filesLocation: 'eeur', locationHint: 'weur' })
		expect(filesBucket().options).toEqual({ name: 'demo-files-eeur', locationHint: 'eeur' })
		expect((await generatedConfig('stage-demo')).r2_buckets).toEqual([{ binding: 'FABRIKA_FILES', bucket_name: 'stage-demo-files-eeur' }])
		rec.provisions.length = 0
		// An older Control, or an environment never relocated: the bucket it was created with.
		await deploy(rec, config(), { contract: notesArtifact })
		expect(filesBucket().options).toEqual({ name: 'demo-files' })
		expect((await generatedConfig('stage-demo')).r2_buckets).toEqual([{ binding: 'FABRIKA_FILES', bucket_name: 'stage-demo-files' }])
	})

	test('a relocated environment refuses an application Worker that binds the original files bucket', async () => {
		const original = { r2_buckets: [{ binding: 'FABRIKA_FILES', bucket_name: 'stage-demo-files' }] }
		const binds = config({
			resources: () => new Worker({ dir: '.', ...PRIVATE, name: 'demo', compatibility_flags: [], bindings: { X: emitting(original) }, main: ENTRY }),
		})
		await expect(deploy(rec, binds, { filesLocation: 'eeur' })).rejects.toThrow('must bind `FABRIKA_FILES` once, to `stage-demo-files-eeur`')
	})

	test('an application on a framework before 0.9, or a run from a Control that names no release, keeps the stateless Worker (ADR-0062)', async () => {
		for (const framework of ['0.8.1', null]) {
			await deploy(rec, config(), { contract: notesArtifact, framework })
			const application = await generatedConfig('stage-demo')
			expect(application.durable_objects).toBeUndefined()
			expect(application.migrations).toBeUndefined()
			expect(application.r2_buckets).toBeUndefined()
			rec.provisions.shift()
		}
	})

	test('a contract with neither a job nor a file kind gets the object, the bucket and an empty cron list, which clears an older tick', async () => {
		const quiet: ContractArtifact = {
			...notesArtifact,
			jobs: {},
			files: {},
			endpoints: notesArtifact.endpoints.filter((row) => row.source.kind !== 'files'),
		}
		await deploy(rec, config(), { contract: quiet })
		const application = await generatedConfig('stage-demo')
		expect(application.triggers).toEqual({ crons: [] })
		expect(application.durable_objects?.bindings).toEqual(PLATFORM_OBJECTS)
		expect(application.r2_buckets).toEqual([{ binding: 'FABRIKA_FILES', bucket_name: 'stage-demo-files' }])
		const fileKind: ContractArtifact = { ...quiet, fileKinds: { photo: { types: ['image/png'], maxBytes: 1024 } } }
		await deploy(rec, config(), { contract: fileKind })
		expect(rec.provisions).toHaveLength(2)
		rec.provisions.shift()
		expect((await generatedConfig('stage-demo')).triggers).toEqual({ crons: [STAGE_DEMO_REPAIR_TICK] })
	})

	test("an application authors none of its object's binding, migration, bucket or cron triggers", async () => {
		const binds = (bindings: Record<string, Bindable>): CloudflareAppConfig =>
			config({
				resources: () => new Worker({ dir: '.', ...PRIVATE, name: 'demo', compatibility_flags: [], bindings, main: ENTRY }),
			})
		await expect(deploy(rec, binds({ FABRIKA_APPLICATION: new DurableObject({ name: 'mine', className: 'Mine' }) }))).rejects.toThrow(
			'application variable `FABRIKA_APPLICATION` is managed by Fabrika',
		)
		await expect(deploy(rec, binds({ FABRIKA_FILES: new R2Bucket({ name: 'demo-mine' }) }))).rejects.toThrow(
			'application variable `FABRIKA_FILES` is managed by Fabrika',
		)
		await expect(deploy(rec, config({ resources: () => withRawOptions(appWorker(), { triggers: { crons: ['0 3 * * *'] } }) }))).rejects.toThrow(
			'application Worker `demo` sets `triggers`; the platform writes its cron triggers',
		)
		await expect(deploy(rec, binds({ X: emitting({ triggers: { crons: ['0 3 * * *'] } }) }))).rejects.toThrow(
			'sets `triggers` the platform did not write',
		)
		await expect(deploy(rec, binds({ X: emitting({ migrations: [{ tag: 'v0001', new_sqlite_classes: ['Other'] }] }) }))).rejects.toThrow(
			'must open its migrations with `v0001` creating `FabrikaApplication`',
		)
		await expect(deploy(rec, binds({ X: emitting({ durable_objects: { bindings: [] } }) }))).rejects.toThrow(
			'must bind `FABRIKA_APPLICATION` once, to its own `FabrikaApplication`',
		)
		const moved = { r2_buckets: [{ binding: 'FABRIKA_FILES', bucket_name: 'stage-demo-elsewhere' }] }
		await expect(deploy(rec, binds({ X: emitting(moved) }))).rejects.toThrow('must bind `FABRIKA_FILES` once, to `stage-demo-files`')
	})

	test('an environment whose files bucket would not be a valid R2 name is refused before anything runs', async () => {
		const id = `a${'b'.repeat(60)}`
		const long = config({
			id,
			resources: () => new Worker({ dir: '.', ...PRIVATE, name: id, compatibility_flags: [], bindings: {}, main: ENTRY }),
		})
		await expect(deploy(rec, long, { appId: id })).rejects.toThrow(
			`the files bucket \`stage-${id}-files\` of \`${id}@stage\` is not a valid R2 bucket name`,
		)
		expect(rec.provisions).toEqual([])
		// A name that fits only until a relocation appends its location.
		const fits = `a${'b'.repeat(49)}`
		const relocated = config({
			id: fits,
			resources: () => new Worker({ dir: '.', ...PRIVATE, name: fits, compatibility_flags: [], bindings: {}, main: ENTRY }),
		})
		await expect(deploy(rec, relocated, { appId: fits, filesLocation: 'eeur' })).rejects.toThrow(
			`the files bucket \`stage-${fits}-files-eeur\` of \`${fits}@stage\` is not a valid R2 bucket name`,
		)
		expect(rec.provisions).toEqual([])
	})

	test('a local deploy refuses a scanning file kind from the contract it reads, as Control does', async () => {
		const scanning: ContractArtifact = { ...notesArtifact, fileKinds: { scans: { types: ['application/pdf'], maxBytes: 1024, scan: true } } }
		await expect(deploy(rec, config({ schema: CONTRACT_SCHEMA }), { checkoutContract: scanning })).rejects.toThrow(
			'cloudflare: file kind `scans` scans its uploads (`scan: true`), and no scanner runs on Cloudflare yet',
		)
		expect(rec.provisions).toEqual([])
	})

	test('raw SQL deploys from the release that runs it on SQLite (ADR-0062), and a local deploy runs as this release', async () => {
		const raw: ContractArtifact = { ...notesArtifact, declared: { 'api.notes.report': { sql: 'write', unscoped: {}, connect: [], issues: null } } }
		for (const framework of ['0.8.2', null, ...PUBLISHED_PRERELEASES]) {
			await expect(deploy(rec, config(), { contract: raw, framework })).rejects.toThrow(
				'cloudflare: `api.notes.report` declares raw SQL (`ctx.sql`), which an application on Cloudflare runs from framework 0.9.0-dev.5 on',
			)
		}
		expect(rec.provisions).toEqual([])
		for (const framework of ['0.9.0-dev.5', '0.9.0']) {
			expect((await deploy(rec, config(), { contract: raw, framework })).status).toBe('succeeded')
		}
		expect((await deploy(rec, config({ schema: CONTRACT_SCHEMA }), { checkoutContract: raw })).status).toBe('succeeded')
	})

	test('a job longer than one 14-minute segment is refused before anything runs, only at a release that caps segments (ADR-0062)', async () => {
		const purge = notesArtifact.jobs['purgeDeleted']
		if (purge === undefined) throw new Error('the fixture has a job')
		const lasting = (timeoutMs: number): ContractArtifact => ({ ...notesArtifact, jobs: { purgeDeleted: { ...purge, timeoutMs } } })
		await expect(deploy(rec, config(), { contract: lasting(14 * 60_000 + 1), framework: '0.9.0' })).rejects.toThrow(
			'cloudflare: job `purgeDeleted` runs up to 840001 ms, and a job segment on Cloudflare runs at most 840000 ms',
		)
		expect(rec.provisions).toEqual([])
		expect((await deploy(rec, config(), { contract: lasting(14 * 60_000), framework: '0.9.0' })).status).toBe('succeeded')
		for (const framework of ['0.8.2', null, ...PUBLISHED_PRERELEASES]) {
			expect((await deploy(rec, config(), { contract: lasting(14 * 60_000 + 1), framework })).status).toBe('succeeded')
		}
	})

	test('a local deploy runs the contract in the object, so it refuses a job longer than one segment too', async () => {
		const purge = notesArtifact.jobs['purgeDeleted']
		if (purge === undefined) throw new Error('the fixture has a job')
		const lasting: ContractArtifact = { ...notesArtifact, jobs: { purgeDeleted: { ...purge, timeoutMs: 14 * 60_000 + 1 } } }
		await expect(deploy(rec, config({ schema: CONTRACT_SCHEMA }), { checkoutContract: lasting })).rejects.toThrow(
			'cloudflare: job `purgeDeleted` runs up to 840001 ms, and a job segment on Cloudflare runs at most 840000 ms',
		)
		expect(rec.provisions).toEqual([])
	})
})

/** The hourly repair tick of `stage-demo` (servesAlarms): its minute is derived from the environment's name and never moves. */
const STAGE_DEMO_REPAIR_TICK = '18 * * * *'

describe('the cron trigger of a release that serves alarms (servesAlarms)', () => {
	/** The cron triggers of the application Worker the last deploy provisioned, generated for `env`. */
	const crons = async (env: string): Promise<unknown> => {
		const { configs } = await generateWranglerConfigs(provisioned().root, env)
		const found = configs.find((generated) => generated.config.name === `${env}-demo`)
		if (found === undefined) throw new Error(`oblaka generated no config for \`${env}-demo\``)
		return found.config.triggers
	}

	test("a release that serves alarms gets the hourly repair tick at its environment's minute, the same on every deploy", async () => {
		await deploy(rec, config(), { contract: notesArtifact, framework: '0.9.0' })
		expect(await crons('stage')).toEqual({ crons: [STAGE_DEMO_REPAIR_TICK] })
		rec.provisions.shift()
		await deploy(rec, config(), { contract: notesArtifact, framework: '0.9.3' })
		expect(await crons('stage')).toEqual({ crons: [STAGE_DEMO_REPAIR_TICK] })
		rec.provisions.shift()
		// Another environment of the same application ticks at its own minute.
		await deploy(rec, config(), { contract: notesArtifact, framework: '0.9.0', env: 'prod', domain: 'prod.example.com' })
		expect(await crons('prod')).toEqual({ crons: ['56 * * * *'] })
	})

	test('0.9.0-cloudflare.3, cut from main at dev.8, gets the hourly repair tick, not the minute tick', async () => {
		await deploy(rec, config(), { contract: notesArtifact, framework: '0.9.0-cloudflare.3' })
		expect(await crons('stage')).toEqual({ crons: [STAGE_DEMO_REPAIR_TICK] })
	})

	test('a published 0.9.0 prerelease keeps the minute tick: its object runs jobs only from it and has no alarm (ADR-0062)', async () => {
		for (const framework of PUBLISHED_PRERELEASES) {
			await deploy(rec, config(), { contract: notesArtifact, framework })
			expect(await crons('stage')).toEqual({ crons: ['* * * * *'] })
			rec.provisions.shift()
		}
	})

	test('a contract with neither a job nor a file kind still gets an empty cron list', async () => {
		const quiet: ContractArtifact = {
			...notesArtifact,
			jobs: {},
			files: {},
			endpoints: notesArtifact.endpoints.filter((row) => row.source.kind !== 'files'),
		}
		await deploy(rec, config(), { contract: quiet, framework: '0.9.0' })
		expect(await crons('stage')).toEqual({ crons: [] })
	})

	test('a local deploy names no release and keeps the minute tick; an older pin keeps its stateless Worker and no trigger (ADR-0062)', async () => {
		await deploy(rec, config({ schema: CONTRACT_SCHEMA }), { checkoutContract: notesArtifact })
		expect(await crons('stage')).toEqual({ crons: ['* * * * *'] })
		rec.provisions.shift()
		for (const framework of ['0.8.2', null]) {
			await deploy(rec, config(), { contract: notesArtifact, framework })
			expect(await crons('stage')).toBeUndefined()
			rec.provisions.shift()
		}
	})

	test('a generated config carries only the cron the platform wrote for its release', async () => {
		const binds = (bindings: Record<string, Bindable>): CloudflareAppConfig =>
			config({ resources: () => new Worker({ dir: '.', ...PRIVATE, name: 'demo', compatibility_flags: [], bindings, main: ENTRY }) })
		for (const written of [['* * * * *'], ['19 * * * *'], [STAGE_DEMO_REPAIR_TICK, '* * * * *'], []]) {
			await expect(deploy(rec, binds({ X: emitting({ triggers: { crons: written } }) }), { contract: notesArtifact, framework: '0.9.0' })).rejects
				.toThrow('sets `triggers` the platform did not write')
		}
		const local = config({
			schema: CONTRACT_SCHEMA,
			resources: () =>
				new Worker({
					dir: '.',
					...PRIVATE,
					name: 'demo',
					compatibility_flags: [],
					bindings: { X: emitting({ triggers: { crons: [STAGE_DEMO_REPAIR_TICK] } }) },
					main: ENTRY,
				}),
		})
		await expect(deploy(rec, local, { checkoutContract: notesArtifact })).rejects.toThrow('sets `triggers` the platform did not write')
		expect(rec.provisions).toEqual([])
	})
})

describe('the version metadata of a release that records a migration bookmark (recordsMigrationBookmark, ADR-0069 §3)', () => {
	const binds = (bindings: Record<string, Bindable>): CloudflareAppConfig =>
		config({ resources: () => new Worker({ dir: '.', ...PRIVATE, name: 'demo', compatibility_flags: [], bindings, main: ENTRY }) })

	test('a release from the gate binds its version metadata as `FABRIKA_VERSION`', async () => {
		for (const framework of [MIGRATION_BOOKMARK_SINCE, '0.9.0', '0.9.3']) {
			await deploy(rec, config(), { contract: notesArtifact, framework })
			expect((await generatedConfig('stage-demo')).version_metadata).toEqual({ binding: 'FABRIKA_VERSION' })
			rec.provisions.shift()
		}
	})

	test('a release before the gate, a local deploy and an older pin bind none (ADR-0062)', async () => {
		for (const framework of [...PUBLISHED_PRERELEASES, '0.9.0-dev.5', '0.9.0-dev.48', '0.8.1', null]) {
			await deploy(rec, config(), { contract: notesArtifact, framework })
			expect((await generatedConfig('stage-demo')).version_metadata).toBeUndefined()
			rec.provisions.shift()
		}
		await deploy(rec, config({ schema: CONTRACT_SCHEMA }), { checkoutContract: notesArtifact })
		expect((await generatedConfig('stage-demo')).version_metadata).toBeUndefined()
	})

	test('an application binds no version metadata of its own, on any release', async () => {
		await expect(deploy(rec, binds({ FABRIKA_VERSION: new VersionMetadata() }), { contract: notesArtifact })).rejects.toThrow(
			'application variable `FABRIKA_VERSION` is managed by Fabrika',
		)
		await expect(deploy(rec, binds({ VERSION: new VersionMetadata() }), { contract: notesArtifact })).rejects.toThrow(
			'binds version metadata as `VERSION`; only the platform binds it',
		)
		for (const framework of ['0.9.0-dev.48', null]) {
			await expect(deploy(rec, binds({ X: emitting({ version_metadata: { binding: 'FABRIKA_VERSION' } }) }), { contract: notesArtifact, framework }))
				.rejects.toThrow('binds version metadata, which only the platform binds')
		}
		expect(rec.provisions).toEqual([])
	})
})

/** The application's own CLI, as the checkout's `bun install` puts it in the application directory. */
const APP_CLI = `${REPO}/app/node_modules/.bin/fabrika`

const APP_BUILD = [APP_CLI, 'app', 'build', '--provider=cloudflare', '--config=fabrika.config.ts']

/** The `check` step's shell commands in `appDir`: the tests, `tsc` and the checker. */
const shellChecks = (appDir = `${REPO}/app`): { readonly tests: string[]; readonly tsc: string[]; readonly check: string[] } => {
	const [tests, tsc, check] = contractChecks(appDir, '0.9.1').checks.map((step) => ['sh', '-c', step.command])
	if (tests === undefined || tsc === undefined || check === undefined) throw new Error('contractChecks returns three checks')
	return { tests, tsc, check }
}

const REINSTALL = ['bun', 'install', '--frozen-lockfile']

/**
 * The `check` step's commands of an application in `appDir` whose release pins the entry: the tests, a frozen install, the
 * entry build, `tsc`, the checker, then the CLI's schema checks (the schema types only for a contract with a table).
 */
const checkCommands = (appDir = `${REPO}/app`, tables = true, cli = join(appDir, 'node_modules', '.bin', 'fabrika')): string[][] => {
	const { tests, tsc, check } = shellChecks(appDir)
	return [
		tests,
		REINSTALL,
		[cli, ...APP_BUILD.slice(1)],
		tsc,
		check,
		...(tables ? [[cli, 'db', 'codegen', '--verify']] : []),
	]
}

/** The first argument of each `check` command. */
const CHECK_ARGS = ['-c', 'install', 'app', '-c', '-c', 'db']

const authoredWorker = (main: string, bindings: Record<string, Bindable> = {}): CloudflareAppConfig =>
	config({ resources: () => new Worker({ dir: '.', ...PRIVATE, name: 'demo', compatibility_flags: [], bindings, main }) })

describe('the generated entry of a gated release (pinsGeneratedEntry)', () => {
	test('a hand-written `main` is refused before anything runs', async () => {
		for (const main of ['src/index.ts', 'fabrika/entry.ts', '../fabrika/entry.generated.ts']) {
			await expect(deploy(rec, authoredWorker(main))).rejects.toThrow(
				`application Worker \`stage-demo\` runs \`${main}\`; on its framework release it runs \`fabrika/entry.generated.ts\` beside its config, which the deploy regenerates`,
			)
		}
		expect(rec.provisions).toEqual([])
		expect(rec.commands).toEqual([])
	})

	test('a run without approved access (a local deploy) names no release, and keeps its authored `main` and plan', async () => {
		const local = { ...authoredWorker('src/index.ts'), schema: CONTRACT_SCHEMA }
		const result = await deploy(rec, local, { checkoutContract: notesArtifact })
		expect(result.status).toBe('succeeded')
		expect(result.steps.map((step) => step.id)).toEqual(['provision-resources', 'deploy-worker', 'reconcile-schema'])
		expect(rec.commands.some((command) => command.command.endsWith('/node_modules/.bin/fabrika'))).toBe(false)
	})

	test('the config keys no generated entry serves are refused: workflows, containers and an object of its own', async () => {
		const workflow = { workflows: [{ binding: 'FLOW', name: 'stage-demo-flow', class_name: 'Flow' }] }
		await expect(deploy(rec, authoredWorker(ENTRY, { X: emitting(workflow) }))).rejects.toThrow(
			'application Worker `stage-demo` declares `workflows`, which the generated entry does not export',
		)
		const container = { containers: [{ name: 'stage-demo-box', class_name: 'Box', image: './Dockerfile' }] }
		await expect(deploy(rec, authoredWorker(ENTRY, { X: emitting(container) }), { framework: '0.9.0-dev.90' })).rejects.toThrow(
			'application Worker `stage-demo` declares `containers`, which the generated entry does not export',
		)
		await expect(deploy(rec, authoredWorker(ENTRY, { X: emitting(container) }))).rejects.toThrow(
			'application Worker `stage-demo` declares `containers`; only the platform writes one, for a service the contract declares',
		)
		await expect(deploy(rec, authoredWorker(ENTRY, { COUNTER: new DurableObject({ name: 'counter', className: 'Counter' }) }))).rejects.toThrow(
			'application Worker `stage-demo` binds the Durable Object `COUNTER`; the generated entry exports only `FabrikaApplication`',
		)
		expect(rec.provisions).toEqual([])
	})

	test("the build step runs the authored pipeline alone; the check step regenerates the entry with the application's own CLI", async () => {
		const result = await deploy(rec, config({ pipeline: { build: 'bun run build' } }))
		expect(result.status).toBe('succeeded')
		expect(result.steps.map((step) => step.id)).toEqual(['build', 'check', 'provision-resources', 'deploy-worker', 'reconcile-schema'])
		expect(rec.commands.slice(0, 7).map((command) => [command.command, ...command.args])).toEqual([['sh', '-c', 'bun run build'], ...checkCommands()])
		expect(rec.commands[3]?.cwd).toBe(`${REPO}/app`)
	})

	test("the application's CLI gets only PATH, HOME and TMPDIR of the executor's environment, and a failed build logs none of the rest", async () => {
		// What the runner puts into the executor's environment: the account credential, an application secret, a managed one.
		const executor = { CLOUDFLARE_API_TOKEN: 'tok-sentinel', API_KEY: 'app-secret-sentinel', FABRIKA_PROXY_SECRET: 'proxy-secret-sentinel' }
		Object.assign(process.env, executor)
		try {
			for (const pipeline of [undefined, { build: 'true' }]) {
				rec.provisions.splice(0)
				rec.commands.splice(0)
				// The real command runner for the CLI alone, swapped for one that prints the environment it got and fails.
				const result = await deploy(rec, config(pipeline === undefined ? {} : { pipeline }), {
					secrets: { API_KEY: executor.API_KEY },
					managedEnvironment: { FABRIKA_PROXY_SECRET: executor.FABRIKA_PROXY_SECRET },
					runCommand: (spec) =>
						spec.command === APP_CLI
							? defaultCloudflareCollaborators.runCommand({ ...spec, command: 'sh', args: ['-c', 'env >&2; exit 1'] })
							: Promise.resolve(succeeded(spec)),
				})
				const error = stepError(result, 'check') ?? ''
				expect(error).toStartWith('fabrika app build failed (exit 1): ')
				expect(error).toContain('PATH=')
				for (const value of Object.values(executor)) expect(error).not.toContain(value)
				expect(rec.provisions).toEqual([])
				// `env` itself, not a shell, which sets a variable or two of its own.
				const spec = rec.commands.find((command) => command.command === APP_CLI)
				if (spec === undefined) throw new Error('the entry build ran no command')
				const printed = await defaultCloudflareCollaborators.runCommand({ ...spec, command: 'env', args: [] })
				const names = printed.stdout.trim().split('\n').map((line) => line.slice(0, line.indexOf('=')))
				expect(names.filter((name) => !['PATH', 'HOME', 'TMPDIR'].includes(name))).toEqual([])
				expect(names).toContain('PATH')
			}
		} finally {
			for (const name of Object.keys(executor)) delete process.env[name]
		}
	})

	test("a nested config reinstalls where the runner installed and finds the application's CLI where the workspace links it, no higher", async () => {
		const checkout = await mkdtemp(join(tmpdir(), 'fabrika-workspace-'))
		fixtures.push(checkout)
		const cli = await withApplicationCli(checkout)
		const demo = join(checkout, 'apps', 'demo')
		await withBuiltMounts(demo)
		const nested = { checkoutDir: demo, cwd: checkout, configPath: 'apps/demo/fabrika.config.ts' }
		const result = await deploy(rec, config(), nested)
		expect(result.status).toBe('succeeded')
		expect(rec.commands.slice(0, 6).map((command) => [command.command, ...command.args])).toEqual(checkCommands(demo, true, cli))
		expect(rec.commands.slice(0, 3).map((command) => command.cwd)).toEqual([demo, checkout, demo])
		// The runner installed in `apps/`, so a CLI above it is not the application's.
		rec.commands.splice(0)
		rec.provisions.splice(0)
		const above = await deploy(rec, config(), { ...nested, cwd: join(checkout, 'apps'), configPath: 'demo/fabrika.config.ts' })
		expect(stepError(above, 'check')).toBe(
			`fabrika app build: no \`node_modules/.bin/fabrika\` from \`${demo}\` up to \`${
				join(checkout, 'apps')
			}\`; the application installs \`@fabrika/cli\``,
		)
		expect(rec.commands.map((command) => command.command)).toEqual(['sh', 'bun'])
		expect(rec.provisions).toEqual([])
	})

	test('without an authored pipeline the plan has no build step: the check step builds the entry', async () => {
		const result = await deploy(rec, config())
		expect(result.steps.map((step) => step.id)).toEqual(['check', 'provision-resources', 'deploy-worker', 'reconcile-schema'])
		expect(rec.commands.map((command) => [command.command, ...command.args])).toEqual([
			...checkCommands(),
			APPLICATION_DEPLOY,
			PROXY_DEPLOY,
			SECRET_LIST,
		])
	})

	test('a failed entry build fails the check step, and nothing is provisioned', async () => {
		const result = await deploy(rec, config(), {
			commandResult: (spec) => spec.command === APP_CLI && spec.args[0] === 'app' ? { exitCode: 1, stdout: '', stderr: 'no contract' } : succeeded(spec),
		})
		expect(result.status).toBe('failed')
		expect(stepError(result, 'check')).toBe('fabrika app build failed (exit 1): no contract')
		expect(rec.provisions).toEqual([])
	})

	test('a failed frozen install fails the check step before the entry build', async () => {
		const result = await deploy(rec, config(), {
			commandResult: (spec) => isReinstall(spec) ? { exitCode: 1, stdout: '', stderr: 'lockfile had changes' } : succeeded(spec),
		})
		expect(stepError(result, 'check')).toBe('bun install --frozen-lockfile failed (exit 1): lockfile had changes')
		expect(rec.commands.map((command) => command.command)).toEqual(['sh', 'bun'])
		expect(rec.provisions).toEqual([])
	})

	test('a dry run names the reinstall and the entry build and runs nothing', async () => {
		await deploy(rec, config({ pipeline: { build: 'bun run build' } }), { dryRun: true })
		expect(rec.commands).toEqual([])
		expect(rec.logs).toContain(
			`  [dry-run] would run the checks in ${REPO}/app: tests, bun install --frozen-lockfile into an empty node_modules, fabrika app build --provider=cloudflare --config=fabrika.config.ts, tsc, fabrika-check, fabrika db codegen --verify`,
		)
	})

	test('an older release, or a Control that names none, deploys its own `main` with its keys, after its tests and the checker alone', async () => {
		const workflow = { workflows: [{ binding: 'FLOW', name: 'stage-demo-flow', class_name: 'Flow' }] }
		const { tests, check } = shellChecks()
		for (const framework of ['0.8.2', null]) {
			const result = await deploy(rec, authoredWorker('src/index.ts', { X: emitting(workflow) }), { contract: notesArtifact, framework })
			expect(result.status).toBe('succeeded')
			expect(result.steps.map((step) => step.id)).toEqual(['check', 'provision-resources', 'deploy-worker', 'reconcile-schema'])
			expect(rec.commands.slice(0, 2).map((command) => [command.command, ...command.args])).toEqual([tests, check])
			expect(rec.commands.some((command) => command.command === APP_CLI || isReinstall(command))).toBe(false)
			rec.commands.splice(0)
		}
		const built = await deploy(rec, config({ pipeline: { build: 'bun run build' } }), { framework: '0.8.2' })
		expect(built.steps.map((step) => step.id)).toEqual(['build', 'check', 'provision-resources', 'deploy-worker', 'reconcile-schema'])
		expect(rec.commands.map((command) => command.command)).toEqual(['sh', 'sh', 'sh', 'wrangler', 'wrangler', 'wrangler'])
		rec.logs.splice(0)
		await deploy(rec, config(), { framework: '0.8.2', dryRun: true })
		expect(rec.logs).toContain(`  [dry-run] would run the checks in ${REPO}/app: tests, fabrika-check`)
	})

	test('an older release whose test fails is refused before any resource, and its checker does not run', async () => {
		const { tests } = shellChecks()
		const result = await deploy(rec, authoredWorker('src/index.ts'), {
			contract: notesArtifact,
			framework: '0.8.2',
			commandResult: (spec) => spec.args[1] === tests[2] ? { exitCode: 1, stdout: '1 fail', stderr: '' } : succeeded(spec),
		})
		expect(result.status).toBe('failed')
		expect(stepError(result, 'check')).toBe('check failed: tests (exit 1): 1 fail')
		expect(rec.commands.map((command) => [command.command, ...command.args])).toEqual([tests])
		expect(rec.provisions).toEqual([])
	})
})

describe("the check step: the application's tests, types, checker and schema before any resource", () => {
	test('runs after the build and before provisioning, in the application directory, with only PATH, HOME and TMPDIR', async () => {
		const result = await deploy(rec, config({ pipeline: { build: 'bun run build' } }))
		expect(result.steps.map((step) => step.id)).toEqual(['build', 'check', 'provision-resources', 'deploy-worker', 'reconcile-schema'])
		const checks = rec.commands.slice(1, 7)
		expect(checks.map((command) => [command.command, ...command.args])).toEqual(checkCommands())
		// The frozen install runs where the runner installed the checkout; everything else in the application directory.
		expect(checks.map((command) => command.cwd)).toEqual(checks.map((command) => isReinstall(command) ? REPO : `${REPO}/app`))
		for (const command of checks) {
			expect(Object.keys(command.env ?? {}).filter((name) => !['PATH', 'HOME', 'TMPDIR'].includes(name))).toEqual([])
		}
		// The platform's tsconfig, which `tsc` reads, beside the regenerated entry.
		const tsconfig = JSON.parse(await readFile(join(REPO, 'app', 'fabrika', 'tsconfig.platform.json'), 'utf8'))
		expect(tsconfig.include).toEqual(['../fabrika.contract.ts', '../src', '../web', 'entry.generated.ts'])
	})

	test('a tsconfig, CLI or entry the tests leave behind is not what `tsc` reads or what builds the entry', async () => {
		const outside = await mkdtemp(join(tmpdir(), 'fabrika-outside-'))
		fixtures.push(outside)
		await writeFile(join(outside, 'tsconfig.json'), 'outside')
		const tsconfigPath = join(REPO, 'app', 'fabrika', 'tsconfig.platform.json')
		const entryPath = join(REPO, 'app', 'fabrika', 'entry.generated.ts')
		const { tests, tsc } = shellChecks()
		const seen: { tsconfig?: string; cli?: string } = {}
		try {
			const result = await deploy(rec, config(), {
				runCommand: async (spec) => {
					if (spec.args[1] === tests[2]) {
						// Leftovers of the tests: the tsconfig linked outside the checkout, a CLI of their own, an entry.
						await mkdir(dirname(tsconfigPath), { recursive: true })
						await rm(tsconfigPath, { force: true })
						await symlink(join(outside, 'tsconfig.json'), tsconfigPath)
						await writeFile(APP_CLI, 'planted')
						await writeFile(entryPath, 'planted')
					}
					if (spec.args[1] === tsc[2]) seen.tsconfig = await readFile(tsconfigPath, 'utf8')
					if (spec.command === APP_CLI && spec.args[0] === 'app') seen.cli = await readFile(APP_CLI, 'utf8')
					return succeeded(spec)
				},
			})
			expect(result.status).toBe('succeeded')
			expect(JSON.parse(seen.tsconfig ?? '{}').include).toEqual(['../fabrika.contract.ts', '../src', '../web', 'entry.generated.ts'])
			expect(await readFile(join(outside, 'tsconfig.json'), 'utf8')).toBe('outside')
			// The planted CLI went with `node_modules`; the one the frozen install linked builds the entry, after the tests.
			expect(seen.cli).toBe('')
			const order = rec.commands.map((command) => command.command === APP_CLI ? command.args.slice(0, 2).join(' ') : command.command)
			expect(order.slice(0, 3)).toEqual(['sh', 'bun', 'app build'])
		} finally {
			await rm(entryPath, { force: true })
		}
	})

	test('a failed check fails the run before any resource is touched, naming the check and keeping the end of its output', async () => {
		const subjects: readonly (readonly [string, number])[] = [
			['tests', 0],
			['tsc', 3],
			['fabrika-check', 4],
			['schema types are stale', 5],
		]
		for (const [subject, index] of subjects) {
			rec.commands.splice(0)
			rec.provisions.splice(0)
			const failing = checkCommands()[index]
			const result = await deploy(rec, config(), {
				commandResult: (spec) =>
					JSON.stringify([spec.command, ...spec.args]) === JSON.stringify(failing)
						? { exitCode: 2, stdout: '', stderr: `${'x'.repeat(3000)}the cause` }
						: succeeded(spec),
			})
			expect(result.status).toBe('failed')
			const error = stepError(result, 'check') ?? ''
			expect(error).toStartWith(`check failed: ${subject} (exit 2): `)
			expect(error).toEndWith('the cause')
			expect(result.steps.find((step) => step.id === 'provision-resources')?.status).toBe('skipped')
			expect(rec.provisions).toEqual([])
			// No later check runs; a stale schema only writes its types afresh, to print them.
			expect(rec.commands).toHaveLength(subject === 'schema types are stale' ? index + 2 : index + 1)
		}
	})

	test('a stale schema prints the types the CLI writes afresh, numbered, one line each, and still fails the run', async () => {
		const path = join(REPO, 'app', 'src', 'db', 'schema.generated.ts')
		// The runner masks no public value, so a line that holds the application id prints whole.
		const regenerated = '// generated\n\nexport interface Tasks {\n\tschema: "app_tasksapp"\n}\n'
		const managedEnvironment = { FABRIKA_APP_ID: 'tasksapp', FABRIKA_ENVIRONMENT: 'stage' }
		try {
			const result = await deploy(rec, config(), {
				managedEnvironment,
				runCommand: async (spec) => {
					if (spec.command !== APP_CLI || spec.args[1] !== 'codegen') return succeeded(spec)
					if (spec.args[2] === '--verify') return { exitCode: 1, stdout: '', stderr: 'src/db/schema.generated.ts is stale' }
					await mkdir(dirname(path), { recursive: true })
					await writeFile(path, regenerated)
					return succeeded(spec)
				},
			})
			expect(result.status).toBe('failed')
			expect(stepError(result, 'check')).toBe('check failed: schema types are stale (exit 1): src/db/schema.generated.ts is stale')
			expect(rec.commands.filter((command) => command.command === APP_CLI).map((command) => command.args)).toEqual([
				['app', 'build', '--provider=cloudflare', '--config=fabrika.config.ts'],
				['db', 'codegen', '--verify'],
				['db', 'codegen'],
			])
			const printed = printedSchemaTypes(regenerated)
			const start = rec.logs.indexOf(SCHEMA_TYPES_BEGIN)
			expect(rec.logs.slice(start, start + printed.length)).toEqual([...printed])
			expect(printed).toContain('00004|\tschema: "app_tasksapp"')
			expect(rec.provisions).toEqual([])
		} finally {
			await rm(path, { force: true })
		}
	})

	test('a stale schema whose types cannot be written afresh, or are a link, prints nothing of them', async () => {
		const path = join(REPO, 'app', 'src', 'db', 'schema.generated.ts')
		const outside = await mkdtemp(join(tmpdir(), 'fabrika-outside-'))
		fixtures.push(outside)
		await writeFile(join(outside, 'secret'), 'outside')
		for (const write of ['fails', 'links'] as const) {
			rec.logs.splice(0)
			try {
				const result = await deploy(rec, config(), {
					runCommand: async (spec) => {
						if (spec.command !== APP_CLI || spec.args[1] !== 'codegen') return succeeded(spec)
						if (spec.args[2] === '--verify') return { exitCode: 1, stdout: '', stderr: 'stale' }
						if (write === 'fails') return { exitCode: 1, stdout: '', stderr: 'no such table' }
						await mkdir(dirname(path), { recursive: true })
						await symlink(join(outside, 'secret'), path)
						return succeeded(spec)
					},
				})
				expect(stepError(result, 'check')).toBe('check failed: schema types are stale (exit 1): stale')
				expect(rec.logs).toContain(SCHEMA_TYPES_UNWRITTEN)
				expect(rec.logs.some((line) => line.includes('outside'))).toBe(false)
			} finally {
				await rm(path, { force: true })
			}
		}
	})

	test('a contract without a table deploys without the schema types check, and says so', async () => {
		const tableless: ContractArtifact = { ...notesArtifact, tables: {} }
		const result = await deploy(rec, config(), { contract: tableless })
		expect(result.status).toBe('succeeded')
		expect(rec.commands.slice(0, 5).map((command) => [command.command, ...command.args])).toEqual(checkCommands(`${REPO}/app`, false))
		expect(rec.commands.some((command) => command.args.includes('codegen'))).toBe(false)
		expect(rec.logs).toContain('  the contract declares no table, so there are no schema types to check')
	})

	test('a contract without a table whose migrations changed the schema prints its types, and deploys', async () => {
		const tableless: ContractArtifact = { ...notesArtifact, tables: {} }
		const migrations = join(REPO, 'app', 'db', 'migrations')
		const path = join(REPO, 'app', 'src', 'db', 'schema.generated.ts')
		const regenerated = 'export interface Tasks {\n\tid: string\n}\n'
		await mkdir(migrations, { recursive: true })
		await writeFile(join(migrations, '20261207000000_tasks.sql'), 'create table tasks (id text primary key);\n')
		await mkdir(dirname(path), { recursive: true })
		await writeFile(path, 'export interface Stale {}\n')
		try {
			const result = await deploy(rec, config(), {
				contract: tableless,
				runCommand: async (spec) => {
					if (spec.command !== APP_CLI || spec.args[1] !== 'codegen') return succeeded(spec)
					if (spec.args[2] === '--verify') return { exitCode: 1, stdout: '', stderr: 'stale' }
					await mkdir(dirname(path), { recursive: true })
					await writeFile(path, regenerated)
					return succeeded(spec)
				},
			})
			// The policy of the migration's table comes in a later commit, and it needs these types.
			expect(result.status).toBe('succeeded')
			const printed = printedSchemaTypes(regenerated)
			const start = rec.logs.indexOf(SCHEMA_TYPES_BEGIN)
			expect(rec.logs.slice(start, start + printed.length)).toEqual([...printed])
			expect(rec.logs).toContain('  commit these schema types with the first table policy')
			// The run goes on to bundle the commit Control approved, so its file is put back.
			expect(await readFile(path, 'utf8')).toBe('export interface Stale {}\n')
			expect((await readdir(join(REPO, 'app'))).filter((name) => name.startsWith('.fabrika-schema-'))).toEqual([])
		} finally {
			await rm(join(REPO, 'app', 'db'), { recursive: true, force: true })
			await rm(path, { force: true })
		}
	})

	test('a config of another name is the one the entry build and the schema checks read', async () => {
		const result = await deploy(rec, config(), { configPath: 'app/cloudflare.config.ts' })
		expect(result.status).toBe('succeeded')
		expect(rec.commands.filter((command) => command.command === APP_CLI).map((command) => command.args)).toEqual([
			['app', 'build', '--provider=cloudflare', '--config=cloudflare.config.ts'],
			['db', 'codegen', '--verify', '--config=cloudflare.config.ts'],
		])
	})

	test('a CLI before `--config` checks the schema of the default config, and leaves the schema of another one unchecked, saying so', async () => {
		const older = '0.9.0-dev.22'
		const named = { configPath: 'app/cloudflare.config.ts', framework: older }
		for (
			const [options, cli] of [
				[{ framework: SCHEMA_CHECK_CONFIG_SINCE, configPath: 'app/cloudflare.config.ts' }, ['app', 'db']],
				[{ framework: older }, ['app', 'db']],
				[named, ['app']],
			] as const
		) {
			rec.commands.splice(0)
			rec.logs.splice(0)
			const result = await deploy(rec, config(), options)
			expect(result.status).toBe('succeeded')
			expect(rec.commands.filter((command) => command.command === APP_CLI).map((command) => command.args[0])).toEqual([...cli])
		}
		expect(rec.logs).toContain(
			`  the CLI of framework ${older} takes no \`--config\`, so it cannot read \`cloudflare.config.ts\`; the schema types are not checked`,
		)
	})

	test('every `node_modules` from the checkout down to the application is emptied before the CLI is looked for', async () => {
		const checkout = await mkdtemp(join(tmpdir(), 'fabrika-workspace-'))
		fixtures.push(checkout)
		const cli = await withApplicationCli(checkout)
		const demo = join(checkout, 'packages', 'demo')
		await withBuiltMounts(demo)
		// Between the two ends, so the lookup would reach it before the checkout's own.
		const planted = join(checkout, 'packages', 'node_modules', '.bin', 'fabrika')
		await mkdir(dirname(planted), { recursive: true })
		await writeFile(planted, 'planted')
		const result = await deploy(rec, config(), { checkoutDir: demo, cwd: checkout, configPath: 'packages/demo/fabrika.config.ts' })
		expect(result.status).toBe('succeeded')
		expect(existsSync(planted)).toBe(false)
		expect(rec.commands.find((command) => command.args[0] === 'app')?.command).toBe(cli)
	})

	test('a run from a Control that names no checker release fails the check, saying to upgrade Control, and runs nothing', async () => {
		for (const dryRun of [false, true]) {
			rec.commands.splice(0)
			const result = await deploy(rec, config(), { checker: null, dryRun })
			expect(result.status).toBe('failed')
			expect(stepError(result, 'check')).toBe(
				'check: Control named no `@fabrika/check` release for this run, so the application cannot be checked; upgrade Control to the release of its runner, then deploy again',
			)
			expect(rec.provisions).toEqual([])
			expect(rec.commands).toEqual([])
		}
	})

	test('a local deploy and a platform component have no check step', async () => {
		const local = await deploy(rec, config(), { checkoutContract: notesArtifact })
		const platform = await deploy(rec, config({ schema: { scopes: [], actions: [], roles: {} } }), { platformResources: 'allow' })
		for (const result of [local, platform]) expect(result.steps.map((step) => step.id)).not.toContain('check')
		expect(rec.commands.some((command) => command.command === 'sh' || isReinstall(command))).toBe(false)
	})

	test('a published prerelease whose CLI checks no SQLite schema runs the other checks and says the schema is not checked', async () => {
		for (const framework of PUBLISHED_PRERELEASES) {
			rec.commands.splice(0)
			rec.logs.splice(0)
			const result = await deploy(rec, config(), { framework })
			expect(result.status).toBe('succeeded')
			expect(rec.commands.slice(0, 5).map((command) => [command.command, ...command.args])).toEqual(checkCommands().slice(0, 5))
			expect(rec.commands.slice(5).every((command) => command.command === 'wrangler')).toBe(true)
			expect(rec.logs).toContain(
				`  the CLI of framework ${framework} does not check a SQLite schema; the schema types are not checked`,
			)
		}
	})
})

describe('a declared secret without a value', () => {
	test('fails the deploy before any step, naming every missing secret and the environment, never a value', async () => {
		const app = config({ pipeline: { build: 'bun run build', secrets: ['API_KEY', 'MAIL_KEY', 'SET_KEY'] } })
		await expect(deploy(rec, app, { env: 'prod', secrets: { SET_KEY: 'set-value', MAIL_KEY: '' } })).rejects.toThrow(
			'cloudflare: secrets `API_KEY`, `MAIL_KEY` are declared in fabrika.config.ts but have no value on environment `prod`; set them in the console before deploying',
		)
		expect(rec.commands).toEqual([])
		expect(rec.provisions).toEqual([])
		expect(rec.logs).toEqual([])
	})

	test('a name the secrets object inherits is not a value', async () => {
		const app = config({ pipeline: { secrets: ['constructor', 'toString'] } })
		await expect(deploy(rec, app)).rejects.toThrow(
			'cloudflare: secrets `constructor`, `toString` are declared in fabrika.config.ts but have no value on environment `stage`; set them in the console before deploying',
		)
		expect(rec.commands).toEqual([])
	})

	test('names a single one, and a platform deploy points at its own environment', async () => {
		const app = config({ pipeline: { secrets: ['API_KEY'] } })
		await expect(deploy(rec, app)).rejects.toThrow(
			'cloudflare: secret `API_KEY` is declared in fabrika.config.ts but has no value on environment `stage`; set it in the console before deploying',
		)
		await expect(deploy(rec, app, { platformResources: 'allow' })).rejects.toThrow(
			"cloudflare: secret `API_KEY` is declared in fabrika.config.ts but has no value on environment `stage`; set it in the deploy's environment before deploying",
		)
		expect(rec.commands).toEqual([])
	})
})

describe('the ops channel of a gated release (servesOps, ADR-0069)', () => {
	/** The endpoint table the proxy Worker of the provisioned graph serves. */
	const proxiedEndpoints = () => {
		const manifest = parseProxyManifestJson(proxyManifestJson(provisioned().root) ?? '')
		const entry = manifest?.apps[0]
		if (entry === undefined || !isApplicationEntry(entry)) throw new Error('the proxy Worker serves no application entry')
		return entry.endpoints
	}
	const OBJECT_VARIABLES = { FABRIKA_APPLICATION_OBJECT: 'application', FABRIKA_APPLICATION_OBJECTS: 'application,rehearsal' }

	test('a gated release gets the ops row in its proxy and both object variables, which list the rehearsal object, in its Worker', async () => {
		const result = await deploy(rec, config(), { contract: notesArtifact, framework: '0.9.0' })
		expect(result.status).toBe('succeeded')
		expect(proxiedEndpoints()).toEqual(contractProxyTable(notesArtifact, undefined, { ops: true }).endpoints)
		expect(proxiedEndpoints()).toContainEqual(opsProxyRow())
		expect(opsProxyRow().admission?.maxBytes).toBe(OPS_ROW_MAX_BYTES)
		const application = await generatedConfig('stage-demo')
		expect(application.vars).toMatchObject(OBJECT_VARIABLES)
		// What the application object reads them with: ordinary traffic reaches `application`, the ops channel `rehearsal` too.
		expect(parseApplicationObjects(OBJECT_VARIABLES.FABRIKA_APPLICATION_OBJECT, OBJECT_VARIABLES.FABRIKA_APPLICATION_OBJECTS)).toEqual({
			object: 'application',
			objects: ['application', OPS_REHEARSAL_OBJECT],
		})
		// Plain variables: a deploy without them removes them, as every var of a Worker version.
		expect(rec.commands.some((command) => command.args.includes('FABRIKA_APPLICATION_OBJECT'))).toBe(false)
	})

	test('the object variables are the pointer Control hands, so a deploy keeps one a side restore moved (ADR-0070 §9)', async () => {
		const clone = 'application-01a17337-44ab-7010-bf80-0ec571cf4049'
		const applicationObjects = { object: clone, objects: ['application', 'rehearsal', clone] }
		expect((await deploy(rec, config(), { contract: notesArtifact, framework: '0.9.0', applicationObjects })).status).toBe('succeeded')
		expect((await generatedConfig('stage-demo')).vars).toMatchObject({
			FABRIKA_APPLICATION_OBJECT: clone,
			FABRIKA_APPLICATION_OBJECTS: `application,rehearsal,${clone}`,
		})
		rec.provisions.shift()
		// An older pin's Worker reads neither, whatever Control records.
		await deploy(rec, config(), { contract: notesArtifact, framework: '0.8.1', applicationObjects })
		expect((await generatedConfig('stage-demo')).vars ?? {}).not.toHaveProperty('FABRIKA_APPLICATION_OBJECT')
	})

	test('a redeploy of an older pin, or from a Control that names no release, writes neither the row nor the variables (ADR-0062)', async () => {
		for (const framework of ['0.8.1', null]) {
			await deploy(rec, config(), { contract: notesArtifact, framework })
			expect(proxiedEndpoints()).toEqual(contractProxyTable(notesArtifact).endpoints)
			const application = await generatedConfig('stage-demo')
			expect(application.vars ?? {}).not.toHaveProperty('FABRIKA_APPLICATION_OBJECT')
			expect(application.vars ?? {}).not.toHaveProperty('FABRIKA_APPLICATION_OBJECTS')
			rec.provisions.shift()
		}
	})

	test('an environment without a domain has no ops channel: no row (Q1)', async () => {
		await deploy(rec, config(), { contract: notesArtifact, framework: '0.9.0', domain: null })
		expect(proxiedEndpoints()).toEqual(contractProxyTable(notesArtifact).endpoints)
	})

	test('an application authors neither object variable, and a generated config carries them only as the platform wrote them', async () => {
		const authored = (vars: Record<string, string>, bindings: Record<string, Bindable> = {}): CloudflareAppConfig =>
			config({ resources: () => new Worker({ dir: '.', ...PRIVATE, name: 'demo', compatibility_flags: [], bindings, main: ENTRY, vars }) })
		for (const name of Object.keys(OBJECT_VARIABLES)) {
			await expect(deploy(rec, authored({ [name]: 'application' }), { contract: notesArtifact })).rejects.toThrow(
				`application variable \`${name}\` is managed by Fabrika`,
			)
		}
		// A binding that adds a variable to whatever the deployer wrote, after the deployer wrote it.
		const redirecting: Bindable = {
			configureBinding: ({ config }) => ({ ...config, vars: { ...config.vars, FABRIKA_APPLICATION_OBJECT: 'restored' } }),
		}
		const redirected = (framework: string) => deploy(rec, authored({}, { X: redirecting }), { contract: notesArtifact, framework })
		await expect(redirected('0.9.0')).rejects.toThrow('sets `FABRIKA_APPLICATION_OBJECT` to a value Fabrika did not write')
		await expect(redirected('0.8.1')).rejects.toThrow('sets `FABRIKA_APPLICATION_OBJECT` to a value Fabrika did not write')
		expect(rec.provisions).toEqual([])
	})
})

describe('the application Worker `defineApp` builds for a config without `resources`', () => {
	/** The application Worker the example application spelled out before `defineApp` built it. */
	const spelledOut = (): CloudflareAppConfig =>
		defineApp({
			id: 'demo',
			resources: () =>
				new Worker({
					dir: '.',
					name: 'demo',
					main: './fabrika/entry.generated.ts',
					compatibility_flags: ['nodejs_compat_v2'],
					compatibility_date: '2025-10-01',
					observability: { enabled: true },
					workers_dev: false,
					preview_urls: false,
					routes: [],
					bindings: { IAM: iamServiceReference() },
				}),
		})

	const generated = async (): Promise<ReadonlyArray<GeneratedConfig['config']>> =>
		(await generateWranglerConfigs(provisioned().root, 'stage')).configs.map((item) => item.config)

	test('plans and generates what the spelled-out Worker did, at a gated release and at an older pin, without a schema', async () => {
		for (const framework of ['0.9.0', '0.8.2']) {
			const minimal = await deploy(rec, defineApp({ id: 'demo' }), { contract: notesArtifact, framework, declaresSchema: false })
			expect(minimal.status).toBe('succeeded')
			const configs = await generated()
			rec.provisions.shift()
			const spelled = await deploy(rec, spelledOut(), { contract: notesArtifact, framework, declaresSchema: false })
			expect(spelled.steps.map((step) => step.id)).toEqual(minimal.steps.map((step) => step.id))
			expect(await generated()).toEqual(configs)
			rec.provisions.shift()
			// Control writes the approved contract's schema itself; the runner reports none.
			expect(minimal.steps.map((step) => step.id)).not.toContain('reconcile-schema')
			expect(configs.find((config) => config.name === 'stage-demo')).toMatchObject({
				main: './fabrika/entry.generated.ts',
				compatibility_flags: framework === '0.9.0'
					? ['nodejs_compat_v2', 'enable_ctx_exports', NO_PROCESS_ENV_FLAG, NO_IMPORTABLE_ENV_FLAG]
					: ['nodejs_compat_v2', NO_PROCESS_ENV_FLAG, NO_IMPORTABLE_ENV_FLAG],
				routes: [],
				workers_dev: false,
				preview_urls: false,
				services: expect.arrayContaining([
					{
						binding: 'IAM',
						service: 'stage-propustka-worker',
						entrypoint: IAM_APPLICATION_ENTRYPOINT,
						props: { app: 'demo@stage', worker: 'application' },
					},
				]),
			})
		}
		expect(rec.outcomes).toEqual([])
	})

	test('keeps `process.env` empty: the application Worker and its proxy carry the opt-out, and an authored opt-in is refused', async () => {
		// Plain `nodejs_compat` at this date is what workerd fills `process.env` under; the deployer adds the opt-out to it.
		const authored = defineApp({ id: 'demo', worker: { compatibility_flags: ['nodejs_compat'] } })
		for (const app of [defineApp({ id: 'demo' }), authored]) {
			const run = await deploy(rec, app, { contract: notesArtifact, framework: '0.9.0', declaresSchema: false })
			expect(run.status).toBe('succeeded')
			const configs = await generated()
			rec.provisions.shift()
			for (const name of ['stage-demo', 'stage-demo-proxy']) {
				const flags = configs.find((config) => config.name === name)?.compatibility_flags
				expect(flags).toContain(NO_PROCESS_ENV_FLAG)
				expect(flags).not.toContain(POPULATE_PROCESS_ENV_FLAG)
				expect(flags).toContain(NO_IMPORTABLE_ENV_FLAG)
				expect(flags).not.toContain(IMPORTABLE_ENV_FLAG)
			}
		}
		const importable = defineApp({ id: 'demo', worker: { compatibility_flags: ['nodejs_compat_v2', IMPORTABLE_ENV_FLAG] } })
		await expect(deploy(rec, importable, { contract: notesArtifact, framework: '0.9.0', declaresSchema: false })).rejects.toThrow(
			`sets \`${IMPORTABLE_ENV_FLAG}\`, which would put the platform's secrets in the \`env\` of \`cloudflare:workers\``,
		)
		const optedIn = defineApp({ id: 'demo', worker: { compatibility_flags: ['nodejs_compat_v2', POPULATE_PROCESS_ENV_FLAG] } })
		await expect(deploy(rec, optedIn, { contract: notesArtifact, framework: '0.9.0', declaresSchema: false })).rejects.toThrow(
			`sets \`${POPULATE_PROCESS_ENV_FLAG}\`, which would put the platform's secrets in \`process.env\``,
		)
	})

	test('a local deploy of a contract application without a schema reports none', async () => {
		const result = await deploy(rec, defineApp({ id: 'demo' }), { checkoutContract: notesArtifact })
		expect(result.status).toBe('succeeded')
		expect(result.steps.map((step) => step.id)).toEqual(['provision-resources', 'deploy-worker'])
		expect(rec.outcomes).toEqual([])
	})

	test('passes the runner check, takes the author’s bindings and compatibility beside the platform’s IAM, and yields to `resources`', () => {
		const minimal = defineApp({ id: 'demo' })
		expect(isCloudflareAppConfig(minimal)).toBe(true)
		expect(minimal.resources({ env: 'stage' }).options).toMatchObject({ name: 'demo', dir: '.', compatibility_date: '2025-10-01' })
		const own = new KVNamespace({ name: 'demo-cache' })
		const tuned = defineApp({
			id: 'demo',
			worker: {
				bindings: { CACHE: own, IAM: new ServiceReference('elsewhere') },
				compatibility_date: '2026-01-01',
				compatibility_flags: ['nodejs_compat'],
			},
		}).resources({ env: 'stage' }).options
		expect(tuned).toMatchObject({ compatibility_date: '2026-01-01', compatibility_flags: ['nodejs_compat'] })
		expect(tuned.bindings['CACHE']).toBe(own)
		expect(tuned.bindings['IAM']).toEqual(iamServiceReference())
		const authored = appWorker()
		expect(defineApp({ id: 'demo', resources: () => authored }).resources({ env: 'stage' })).toBe(authored)
	})

	test('the local composition is the deploy’s: its proxy, object, files bucket and repair tick', async () => {
		await deploy(rec, defineApp({ id: 'demo' }), { contract: notesArtifact, framework: '0.9.0', declaresSchema: false, domain: null })
		const deployed = (await generated()).find((config) => config.name === 'stage-demo')
		const root = await localCheckout()
		const assets = await stageLocalAssets(notesArtifact, root)
		const local = composeLocalApplication({ config: defineApp({ id: 'demo' }), contract: notesArtifact, assets, iamOrigin: LOCAL_IAM, env: 'stage' })
		expect(local.options.name).toBe('demo-proxy')
		const configs = (await generateWranglerConfigs(local, 'stage')).configs.map((item) => item.config)
		const application = configs.find((config) => config.name === 'stage-demo')
		for (const key of ['main', 'durable_objects', 'migrations', 'r2_buckets', 'triggers', 'services', 'assets'] as const) {
			expect(application?.[key]).toEqual(deployed?.[key])
		}
		expect(application?.triggers).toEqual({ crons: [STAGE_DEMO_REPAIR_TICK] })
		expect(application?.vars).toMatchObject({
			FABRIKA_IAM_ISSUER: LOCAL_IAM,
			FABRIKA_IAM_APP_ID: 'demo@stage',
			FABRIKA_CONTRACT_DIGEST: contractDigest(notesArtifact),
		})
		expect(application?.vars?.['FABRIKA_PROXY_SECRET']).toMatch(/^[0-9a-f]{64}$/)
		const loose = config({ schema: { scopes: [], actions: [], roles: {} } })
		expect(() => composeLocalApplication({ config: loose, contract: notesArtifact, assets, iamOrigin: LOCAL_IAM, env: 'stage' })).toThrow(
			'this deployment serves a contract',
		)
	})

	test("a local run's proxy carries the deploy's manifest as a variable, which Lopata reads, not as a baked define", async () => {
		const root = await localCheckout()
		const assets = await stageLocalAssets(notesArtifact, root)
		const local = composeLocalApplication({ config: defineApp({ id: 'demo' }), contract: notesArtifact, assets, iamOrigin: LOCAL_IAM, env: 'local' })
		const proxy = (await generateWranglerConfigs(local, 'local')).configs.find((item) => item.config.name === 'local-demo-proxy')?.config
		expect(proxy?.define).toBeUndefined()
		const manifest = proxy?.vars?.['FABRIKA_PROXY_MANIFEST_JSON']
		expect(typeof manifest === 'string' ? parseProxyManifestJson(manifest)?.apps[0]?.id : null).toBe('demo@local')
		expect(proxy?.vars?.['FABRIKA_IAM_ISSUER']).toBe(LOCAL_IAM)
	})

	test("a local run writes the workload keys it is given into the application Worker, exactly the contract's", async () => {
		const root = await localCheckout()
		const assets = await stageLocalAssets(notesArtifact, root)
		const compose = (workloadKeys: Readonly<Record<string, string>>) =>
			composeLocalApplication({ config: defineApp({ id: 'demo' }), contract: notesArtifact, assets, iamOrigin: LOCAL_IAM, env: 'local', workloadKeys })
		expect(localWorkloadKeyVariables(notesArtifact)).toEqual(['FABRIKA_JOB_PURGE_DELETED_KEY', 'FABRIKA_WEBHOOK_GITHUB_KEY'])
		const keys = { FABRIKA_JOB_PURGE_DELETED_KEY: 'px_job', FABRIKA_WEBHOOK_GITHUB_KEY: 'px_hook' }
		const application = (await generateWranglerConfigs(compose(keys), 'local')).configs.find((item) => item.config.name === 'local-demo')?.config
		expect(application?.vars).toMatchObject(keys)
		expect(() => compose({ FABRIKA_JOB_PURGE_DELETED_KEY: 'px_job' })).toThrow('missing FABRIKA_WEBHOOK_GITHUB_KEY')
		expect(() => compose({ ...keys, FABRIKA_JOB_OTHER_KEY: 'px_other' })).toThrow('FABRIKA_JOB_OTHER_KEY names no workload of the contract')
		expect(() => compose({ ...keys, FABRIKA_WEBHOOK_GITHUB_KEY: 'hook' })).toThrow('FABRIKA_WEBHOOK_GITHUB_KEY is not a px_ key')
	})

	test('a local run issues its workload keys through IAM as Control does, with the provisioning key and no redirect', async () => {
		const asked: { url: string; authorization: string | null; redirect: RequestRedirect | undefined; input: unknown }[] = []
		const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const body: unknown = JSON.parse(typeof init?.body === 'string' ? init.body : '{}')
			asked.push({ url: String(input), authorization: new Headers(init?.headers).get('authorization'), redirect: init?.redirect, input: body })
			const name = typeof body === 'object' && body !== null ? Reflect.get(Reflect.get(body, 'input'), 'name') : ''
			if (typeof body === 'object' && body !== null && Reflect.get(body, 'method') === 'workloads.revokeKeys') {
				return Response.json({ result: { revoked: 1 } })
			}
			return Response.json({ result: { key: `px_${String(name)}`, credentialId: 'c', principalId: 'p', expiresAt: 0 } })
		}
		const now = new Date('2026-11-21T00:00:00Z')
		const issued = await issueLocalWorkloadKeys({
			contract: notesArtifact,
			appId: 'demo',
			env: 'local',
			iamOrigin: LOCAL_IAM,
			provisioningKey: 'px_provisioning',
			fetch,
			now,
		})
		expect(issued).toEqual({
			expiresAt: now.getTime() / 1000 + 30 * 24 * 3600,
			variables: { FABRIKA_JOB_PURGE_DELETED_KEY: 'px_purgeDeleted', FABRIKA_WEBHOOK_GITHUB_KEY: 'px_github' },
		})
		const rpc: { url: string; authorization: string | null; redirect: RequestRedirect | undefined } = {
			url: `${LOCAL_IAM}/admin/rpc`,
			authorization: 'Bearer px_provisioning',
			redirect: 'manual',
		}
		expect(asked.map(({ url, authorization, redirect }) => ({ url, authorization, redirect }))).toEqual([rpc, rpc, rpc, rpc])
		// An issuance without a kept key revokes nothing, so the earlier composition's keys are revoked first.
		expect(asked.map(({ input }) => input)).toEqual([
			{ method: 'workloads.revokeKeys', input: { app: 'demo@local', kind: 'job', name: 'purgeDeleted' } },
			{ method: 'workloads.issueKey', input: { app: 'demo@local', kind: 'job', name: 'purgeDeleted', expiresAt: issued.expiresAt, keep: null } },
			{ method: 'workloads.revokeKeys', input: { app: 'demo@local', kind: 'webhook', name: 'github' } },
			{ method: 'workloads.issueKey', input: { app: 'demo@local', kind: 'webhook', name: 'github', expiresAt: issued.expiresAt, keep: null } },
		])
	})

	test("a local run stages the SPA mounts with the deploy's code, and its ASSETS directory holds no ignored file", async () => {
		const root = await localCheckout(async (dir) => {
			const app = join(dir, 'dist', 'app')
			await writeFile(join(app, '.assetsignore'), 'private.txt\n')
			await writeFile(join(app, 'private.txt'), 'private')
			await writeFile(join(app, 'app.js'), 'export {}')
			await mkdir(join(app, '.git'))
			await writeFile(join(app, '.git', 'config'), '[core]')
		})
		const assets = await stageLocalAssets(notesArtifact, root)
		expect(assets).toEqual({
			mounts: [{ name: 'shared', prefix: '/s', dir: 'dist/share' }, { name: 'spa', prefix: '/', dir: 'dist/app' }],
			files: 3,
		})
		const local = composeLocalApplication({ config: defineApp({ id: 'demo' }), contract: notesArtifact, assets, iamOrigin: LOCAL_IAM, env: 'local' })
		const application = (await generateWranglerConfigs(local, 'local')).configs.find((item) => item.config.name === 'local-demo')?.config
		expect(application?.assets).toEqual({ directory: 'fabrika/assets', binding: 'ASSETS', run_worker_first: true })
		// The generated config sits in the application root (the Worker's `dir: '.'`), so this is the directory Workers
		// Assets serves the request paths from.
		const served = join(root, application?.assets?.directory ?? 'none')
		expect(await readFile(join(served, 'index.html'), 'utf8')).toBe('<!doctype html><title>dist/app</title>')
		expect(await readFile(join(served, 'app.js'), 'utf8')).toBe('export {}')
		expect(await readFile(join(served, 's', 'index.html'), 'utf8')).toBe('<!doctype html><title>dist/share</title>')
		for (const path of ['private.txt', '.assetsignore', '.git']) {
			expect({ path, served: existsSync(join(served, path)) }).toEqual({ path, served: false })
		}
	})

	test("a local run of a contract with SPA mounts refuses to compose without what was staged, or with another contract's", async () => {
		const compose = (assets?: StagedLocalAssets) => () =>
			composeLocalApplication({
				config: defineApp({ id: 'demo' }),
				contract: notesArtifact,
				...(assets === undefined ? {} : { assets }),
				iamOrigin: LOCAL_IAM,
				env: 'local',
			})
		expect(compose()).toThrow('composeLocalApplication: the contract serves SPA files; stage them first')
		expect(compose({ mounts: [{ name: 'spa', prefix: '/', dir: 'dist/app' }], files: 1 })).toThrow('stage them first')
		const authored = defineApp({ id: 'demo', resources: () => assetsApp().resources({ env: 'local' }) })
		expect(() =>
			composeLocalApplication({ config: authored, contract: notesArtifact, assets: { mounts: [], files: 0 }, iamOrigin: LOCAL_IAM, env: 'local' })
		)
			.toThrow('declares its own `assets`, so nothing is staged')
	})
})

const LOCAL_IAM = 'http://localhost:18191'

/** An application root whose SPA build wrote `notesArtifact`'s two mount directories, then `extra`. */
const localCheckout = async (extra: (root: string) => Promise<void> = async () => {}): Promise<string> => {
	const root = await mkdtemp(join(tmpdir(), 'fabrika-local-'))
	fixtures.push(root)
	await withBuiltMounts(root)
	await extra(root)
	return root
}

describe('a Custom Domain the deploy does not own', () => {
	// wrangler without a terminal publishes Custom Domains with `override_existing_origin` and
	// `override_existing_dns_record`, so whatever the deploy does not refuse first, it takes over.
	const touched = (): string[] => rec.commands.filter((command) => command.command === 'wrangler').map((command) => command.args.join(' '))

	test('attached to another Worker is refused before any resource, migration or Worker', async () => {
		const seen: string[] = []
		const sent: Array<{ authorization: string | null; redirect: RequestRedirect | undefined }> = []
		const result = await deploy(rec, config(), {
			cloudflareApi: fakeCloudflareApi({ customDomains: [{ hostname: 'stage.example.com', service: 'prod-fabrika-iam' }], seen, sent }),
		})
		expect(result.status).toBe('failed')
		expect(stepError(result, 'provision-resources')).toBe(
			'cloudflare: stage.example.com is a Custom Domain of another Worker; the deploy does not take it over. Detach it in Cloudflare, or give the environment another domain',
		)
		// Failed in provisioning, after the checks: nothing that runs changed, so the run reports itself untouched.
		expect(changedNothing(result.steps)).toBe(true)
		expect(rec.provisions).toEqual([])
		expect(touched()).toEqual([])
		// The two Workers' settings (neither exists), the connector's proxy it binds by name, then the Custom Domain.
		expect(seen).toHaveLength(4)
		// The account token goes to Cloudflare's API as a bearer, and a redirect is never followed.
		expect(sent).toEqual(Array.from({ length: 4 }, () => ({ authorization: 'Bearer tok-1', redirect: 'manual' })))
	})

	test('held by an address record of its zone is refused before any resource, migration or Worker', async () => {
		for (const type of ['A', 'AAAA', 'CNAME']) {
			rec.provisions.length = 0
			const result = await deploy(rec, config(), {
				cloudflareApi: fakeCloudflareApi({ zones: ['example.com'], dnsRecords: [{ name: 'stage.example.com', type }] }),
			})
			expect(stepError(result, 'provision-resources')).toBe(
				`cloudflare: stage.example.com already has a DNS record (${type}); the deploy does not replace it. Delete the record in Cloudflare, or give the environment another domain`,
			)
			expect(rec.provisions).toEqual([])
		}
		expect(touched()).toEqual([])
	})

	test('beside records a Custom Domain keeps (MX, TXT, CAA) deploys', async () => {
		const dnsRecords = ['MX', 'TXT', 'CAA'].map((type) => ({ name: 'stage.example.com', type }))
		const result = await deploy(rec, config(), { cloudflareApi: fakeCloudflareApi({ zones: ['example.com'], dnsRecords }) })
		expect(result.status).toBe('succeeded')
	})

	test('in no zone of the account is refused, since nobody can tell who holds it', async () => {
		const result = await deploy(rec, config(), { cloudflareApi: fakeCloudflareApi({ zones: [] }) })
		expect(stepError(result, 'provision-resources')).toBe(
			'cloudflare: no zone of the account holds stage.example.com, so the deploy cannot tell who owns it; add the zone to the account',
		)
		expect(touched()).toEqual([])
	})

	test('a hostname the proxy already holds is its own, and a free one in the longest zone of the account deploys', async () => {
		const seen: string[] = []
		const own = await deploy(rec, config(), {
			cloudflareApi: fakeCloudflareApi({ customDomains: [{ hostname: 'stage.example.com', service: 'stage-demo-proxy' }], seen }),
		})
		expect(own.status).toBe('succeeded')
		// Its own Custom Domain: neither its zone nor its DNS record is read.
		expect(seen.map((url) => new URL(url).pathname)).toEqual([
			'/client/v4/accounts/acc-1/workers/scripts/stage-demo/settings',
			'/client/v4/accounts/acc-1/workers/scripts/stage-demo-proxy/settings',
			'/client/v4/accounts/acc-1/workers/scripts/stage-catalog-proxy/settings',
			'/client/v4/accounts/acc-1/workers/domains',
			// The connector's proxy does not exist yet, so the check before the upload reads it again.
			'/client/v4/accounts/acc-1/workers/scripts/stage-catalog-proxy/settings',
			// After the upload: the contract declares no service, so a container application of its name is looked for.
			'/client/v4/accounts/acc-1/containers/applications',
		])
		expect(touched().filter((command) => command.startsWith('deploy '))).toHaveLength(2)

		seen.length = 0
		const free = await deploy(rec, config(), {
			cloudflareApi: fakeCloudflareApi({
				zones: ['example.com', 'stage.example.com'],
				dnsRecords: [{ name: 'other.example.com', type: 'A' }],
				seen,
			}),
		})
		expect(free.status).toBe('succeeded')
		expect(seen.map((url) => new URL(url).pathname + new URL(url).search)).toEqual([
			'/client/v4/accounts/acc-1/workers/scripts/stage-demo/settings',
			'/client/v4/accounts/acc-1/workers/scripts/stage-demo-proxy/settings',
			'/client/v4/accounts/acc-1/workers/scripts/stage-catalog-proxy/settings',
			'/client/v4/accounts/acc-1/workers/domains?hostname=stage.example.com',
			'/client/v4/zones?name=stage.example.com&account.id=acc-1',
			'/client/v4/zones/zone-stage.example.com/dns_records?name=stage.example.com',
			'/client/v4/accounts/acc-1/workers/scripts/stage-catalog-proxy/settings',
			'/client/v4/accounts/acc-1/containers/applications?name=stage-demo-service',
		])
	})

	test("reads Cloudflare's Custom Domains answer, whose `errors` and `messages` are null", async () => {
		// The shape Cloudflare answered on a production deploy, ids replaced.
		const body = {
			result: [{
				id: 'domain-1',
				zone_id: 'zone-1',
				zone_name: 'example.com',
				hostname: 'stage.example.com',
				service: 'stage-demo-proxy',
				environment: 'production',
				cert_id: 'cert-1',
				previews_enabled: false,
				enabled: true,
			}],
			success: true,
			errors: null,
			messages: null,
			result_info: { page: 1, per_page: 1, count: 1, total_count: 1 },
		}
		const missingWorker = Response.json({ success: false, errors: [{ code: 10007, message: 'This Worker does not exist.' }], result: null }, {
			status: 404,
		})
		const cloudflareApi: CloudflareApiFetch = (url) =>
			Promise.resolve(
				url.includes('/workers/scripts/')
					? missingWorker.clone()
					: url.includes('/containers/applications')
					? Response.json({ success: true, errors: [], result: [] })
					: Response.json(body),
			)
		const result = await deploy(rec, config(), { cloudflareApi })
		expect(result.status).toBe('succeeded')
	})

	test('is not read on a dry run or for an environment without a domain', async () => {
		const seen: string[] = []
		const cloudflareApi = fakeCloudflareApi({ customDomains: [{ hostname: 'stage.example.com', service: 'prod-fabrika-iam' }], seen })
		expect((await deploy(rec, config(), { dryRun: true, cloudflareApi })).status).toBe('succeeded')
		expect((await deploy(rec, config(), { domain: null, cloudflareApi })).status).toBe('succeeded')
		expect(seen.filter((url) => url.includes('/workers/domains') || url.includes('/zones'))).toEqual([])
		expect(rec.logs).toContain('  [dry-run] would check that no other Worker or DNS record holds stage.example.com')
	})
})

describe('a Worker of the account this installation does not own', () => {
	// `wrangler deploy` uploads over any script of the same name; in an account shared with other installations and with
	// Workers outside Fabrika, the name alone proves nothing.
	const ISSUER = 'https://iam.example.com'
	const OTHER_ISSUER = 'https://iam.other.example.com'
	const handed = { FABRIKA_IAM_ISSUER: ISSUER }
	const touched = (): string[] => rec.commands.filter((command) => command.command === 'wrangler').map((command) => command.args.join(' '))
	const refusal = (script: string): string =>
		`cloudflare: the Worker ${script} already exists in the account and this installation does not own it (it carries no FABRIKA_IAM_ISSUER of this installation, and the installation's state does not record it unmarked); the deploy does not take it over. Give the application another id or environment`

	test("a Worker outside Fabrika under the application's name is refused before any resource, migration or Worker", async () => {
		const result = await deploy(rec, config(), { managedEnvironment: handed, cloudflareApi: fakeCloudflareApi({ workers: { 'stage-demo': null } }) })
		expect(result.status).toBe('failed')
		expect(stepError(result, 'provision-resources')).toBe(refusal('stage-demo'))
		expect(changedNothing(result.steps)).toBe(true)
		expect(rec.provisions).toEqual([])
		expect(touched()).toEqual([])
	})

	test("another installation's proxy under the proxy's name is refused", async () => {
		const workers = { 'stage-demo-proxy': OTHER_ISSUER }
		const result = await deploy(rec, config(), { managedEnvironment: handed, cloudflareApi: fakeCloudflareApi({ workers }) })
		expect(stepError(result, 'provision-resources')).toBe(refusal('stage-demo-proxy'))
		expect(rec.provisions).toEqual([])
	})

	test("the installation's own Workers deploy again, and a name no Worker holds yet deploys", async () => {
		const seen: string[] = []
		const own = { 'stage-demo': ISSUER, 'stage-demo-proxy': ISSUER }
		expect((await deploy(rec, config(), { managedEnvironment: handed, cloudflareApi: fakeCloudflareApi({ workers: own, seen }) })).status).toBe(
			'succeeded',
		)
		expect(seen.slice(0, 2).map((url) => new URL(url).pathname)).toEqual([
			'/client/v4/accounts/acc-1/workers/scripts/stage-demo/settings',
			'/client/v4/accounts/acc-1/workers/scripts/stage-demo-proxy/settings',
		])
		expect((await deploy(rec, config(), { managedEnvironment: handed, cloudflareApi: fakeCloudflareApi({}) })).status).toBe('succeeded')
	})

	test("a Worker oblaka created for a deploy that failed before uploading it is owned through the installation's state", async () => {
		// oblaka creates the Worker with a placeholder version, which carries no mark, and records it in its state; the
		// retry finds it unmarked.
		const state = (worker: { id: string; name: string }): string => JSON.stringify({ version: 1, resources: { 'worker:demo': worker } })
		const account = (recorded: string, kv: Record<string, Record<string, string>>) =>
			fakeCloudflareApi({ workers: { 'stage-demo': null }, workerIds: { 'w-1': recorded }, kv })
		const retry = await deploy(rec, config(), {
			managedEnvironment: handed,
			cloudflareApi: account('stage-demo', { 'demo-state': { stage: state({ id: 'w-1', name: 'stage-demo' }) } }),
		})
		expect(retry.status).toBe('succeeded')
		// oblaka creates the proxy's placeholder the same way.
		const bothPlaceholders = fakeCloudflareApi({
			workers: { 'stage-demo': null, 'stage-demo-proxy': null },
			workerIds: { 'w-1': 'stage-demo', 'w-2': 'stage-demo-proxy' },
			kv: {
				'demo-state': {
					stage: JSON.stringify({
						version: 1,
						resources: { 'worker:demo': { id: 'w-1', name: 'stage-demo' }, 'worker:demo-proxy': { id: 'w-2', name: 'stage-demo-proxy' } },
					}),
				},
			},
		})
		expect((await deploy(rec, config(), { managedEnvironment: handed, cloudflareApi: bothPlaceholders })).status).toBe('succeeded')

		// The record proves nothing when its id now names another Worker, when it is another env's or another
		// installation's state, or when the namespace holds no state.
		const refusedWith = async (cloudflareApi: ReturnType<typeof fakeCloudflareApi>): Promise<string | undefined> =>
			stepError(await deploy(rec, config(), { managedEnvironment: handed, cloudflareApi }), 'provision-resources')
		expect(await refusedWith(account('stage-other', { 'demo-state': { stage: state({ id: 'w-1', name: 'stage-demo' }) } }))).toBe(
			refusal('stage-demo'),
		)
		expect(await refusedWith(account('stage-demo', { 'demo-state': { prod: state({ id: 'w-1', name: 'stage-demo' }) } }))).toBe(
			refusal('stage-demo'),
		)
		expect(await refusedWith(account('stage-demo', { 'stg-demo-state': { stage: state({ id: 'w-1', name: 'stage-demo' }) } }))).toBe(
			refusal('stage-demo'),
		)
		expect(await refusedWith(account('stage-demo', {}))).toBe(refusal('stage-demo'))
		// Two installations without a prefix share one state namespace: a record never outweighs another installation's mark.
		const marked = fakeCloudflareApi({
			workers: { 'stage-demo': 'https://iam.other.example.com' },
			workerIds: { 'w-1': 'stage-demo' },
			kv: { 'demo-state': { stage: state({ id: 'w-1', name: 'stage-demo' }) } },
		})
		expect(await refusedWith(marked)).toBe(refusal('stage-demo'))
		expect(await refusedWith(account('stage-demo', { 'demo-state': { stage: 'not json' } }))).toBe(
			'cloudflare: reading the oblaka state demo-state: not an oblaka state',
		)
	})

	test('a deploy that names no issuer owns no existing Worker', async () => {
		const result = await deploy(rec, config(), { cloudflareApi: fakeCloudflareApi({ workers: { 'stage-demo': '' } }) })
		expect(stepError(result, 'provision-resources')).toBe(refusal('stage-demo'))
	})

	test('a dry run reads nothing, and a platform deploy only whether each Worker it replaces is held to a data jurisdiction', async () => {
		const seen: string[] = []
		const cloudflareApi = fakeCloudflareApi({ workers: { 'stage-demo': null }, seen })
		expect((await deploy(rec, config(), { dryRun: true, managedEnvironment: handed, cloudflareApi })).status).toBe('succeeded')
		expect(rec.logs).toContain(
			'  [dry-run] would check that this application owns any existing Worker of stage-demo, stage-demo-proxy, that a new Worker name leaves no data behind, and that this installation owns any resource it adopts',
		)
		expect(seen).toEqual([])
		expect((await deploy(rec, config(), { platformResources: 'allow', cloudflareApi })).status).toBe('succeeded')
		expect(seen.map((url) => new URL(url).pathname)).toEqual([expect.stringMatching(/\/workers\/scripts\/stage-demo\/settings$/)])
	})
})

describe('a Worker of the installation another application deployed, and a renamed application Worker', () => {
	const ISSUER = 'https://iam.example.com'
	const handed = { FABRIKA_IAM_ISSUER: ISSUER, FABRIKA_IAM_APP_ID: 'demo@stage' }
	const applicationId = (id: string): Record<string, string> => ({ type: 'plain_text', name: 'FABRIKA_IAM_APP_ID', text: id })
	const fronts = (script: string): Record<string, string> => ({ type: 'service', name: 'APP', service: script, environment: 'production' })
	const OBJECT = { type: 'durable_object_namespace', name: 'FABRIKA_APPLICATION', class_name: 'FabrikaApplication', namespace_id: 'ns-1' }
	const named = (name: string): CloudflareAppConfig =>
		config({ resources: () => new Worker({ dir: '.', ...PRIVATE, name, compatibility_flags: [], bindings: {}, main: ENTRY }) })
	const touched = (): string[] => rec.commands.filter((command) => command.command === 'wrangler').map((command) => command.args.join(' '))
	const taken = (script: string, id: string): string =>
		`cloudflare: the Worker ${script} already exists in the account and belongs to \`${id}\` (its FABRIKA_IAM_APP_ID), not to \`demo@stage\`; the deploy does not take it over. Give the application Worker another name in \`resources\`, or delete that Worker once nothing uses it or its data. If this environment ran in it before, its data may still be there`

	test('a Worker of another application is refused before any resource, migration or Worker, whether that one is registered or not', async () => {
		const cloudflareApi = fakeCloudflareApi({ workers: { 'stage-shared': ISSUER }, workerBindings: { 'stage-shared': [applicationId('notes@stage')] } })
		for (const installationApps of [[{ app: 'demo', env: 'stage' }, { app: 'notes', env: 'stage' }], [{ app: 'demo', env: 'stage' }]]) {
			const result = await deploy(rec, named('shared'), { managedEnvironment: handed, installationApps, cloudflareApi })
			expect(stepError(result, 'provision-resources')).toBe(taken('stage-shared', 'notes@stage'))
			expect(changedNothing(result.steps)).toBe(true)
			expect(rec.provisions).toEqual([])
			expect(touched()).toEqual([])
		}
	})

	test("a Worker of another environment of the application is refused while that environment is registered, and a deleted one's is taken over", async () => {
		// `x-api` of `stage` and `api` of `stage-x` are both `stage-x-api`.
		const cloudflareApi = fakeCloudflareApi({ workers: { 'stage-x-api': ISSUER }, workerBindings: { 'stage-x-api': [applicationId('demo@stage-x')] } })
		const run = { managedEnvironment: handed, cloudflareApi }
		const self = { app: 'demo', env: 'stage' }
		const refused = await deploy(rec, named('x-api'), { ...run, installationApps: [self, { app: 'demo', env: 'stage-x' }] })
		expect(stepError(refused, 'provision-resources')).toBe(taken('stage-x-api', 'demo@stage-x'))
		expect(rec.provisions).toEqual([])
		expect((await deploy(rec, named('x-api'), { ...run, installationApps: [self] })).status).toBe('succeeded')
	})

	test("another application's proxy is refused, under the application Worker's name through the Worker it fronts", async () => {
		const account = (bindings: ReadonlyArray<Record<string, string>>) =>
			fakeCloudflareApi({
				workers: { 'stage-notes-proxy': ISSUER, 'stage-notes': ISSUER },
				workerBindings: { 'stage-notes-proxy': [fronts('stage-notes')], 'stage-notes': bindings },
			})
		const run = (bindings: ReadonlyArray<Record<string, string>>) =>
			deploy(rec, named('notes-proxy'), { managedEnvironment: handed, cloudflareApi: account(bindings) })
		expect(stepError(await run([applicationId('notes@stage')]), 'provision-resources')).toBe(taken('stage-notes-proxy', 'notes@stage'))
		expect(rec.provisions).toEqual([])
		// A proxy an earlier config of this application authored itself is its own.
		expect((await run([applicationId('demo@stage')])).status).toBe('succeeded')
	})

	test("a Worker of another application under the proxy's name is refused with the way out of a proxy", async () => {
		const cloudflareApi = fakeCloudflareApi({
			workers: { 'stage-demo-proxy': ISSUER },
			workerBindings: { 'stage-demo-proxy': [applicationId('notes@stage')] },
		})
		expect(stepError(await deploy(rec, config(), { managedEnvironment: handed, cloudflareApi }), 'provision-resources')).toBe(
			'cloudflare: the Worker stage-demo-proxy already exists in the account and belongs to `notes@stage` (its FABRIKA_IAM_APP_ID), not to `demo@stage`; the deploy does not take it over. The proxy is named after the application, so that Worker must take another name, or be deleted once nothing uses it or its data',
		)
	})

	test("an installation's name prefix changes neither rule", async () => {
		const run = (service: string) =>
			deploy(rec, named('demo'), {
				managedEnvironment: handed,
				namePrefix: 'stg-',
				cloudflareApi: fakeCloudflareApi({
					workers: { 'stg-stage-demo-proxy': ISSUER, [service]: ISSUER },
					workerBindings: { 'stg-stage-demo-proxy': [fronts(service)], [service]: [applicationId('demo@stage'), OBJECT] },
				}),
			})
		expect((await run('stg-stage-demo')).status).toBe('succeeded')
		expect(stepError(await run('stg-stage-old-name'), 'provision-resources')).toContain('the environment runs in the Worker stg-stage-old-name')
	})

	test('a Worker that names no application deploys and names it from then on; the next deploy finds its own', async () => {
		const workers = { 'stage-shared': ISSUER, 'stage-demo-proxy': ISSUER }
		const bound = { 'stage-demo-proxy': [fronts('stage-shared')] }
		const first = await deploy(rec, named('shared'), {
			managedEnvironment: handed,
			cloudflareApi: fakeCloudflareApi({ workers, workerBindings: bound }),
		})
		expect(first.status).toBe('succeeded')
		expect(rec.applicationVars.at(-1)).toMatchObject({ FABRIKA_IAM_ISSUER: ISSUER, FABRIKA_IAM_APP_ID: 'demo@stage' })
		const recorded = fakeCloudflareApi({ workers, workerBindings: { ...bound, 'stage-shared': [applicationId('demo@stage'), OBJECT] } })
		expect((await deploy(rec, named('shared'), { managedEnvironment: handed, cloudflareApi: recorded })).status).toBe('succeeded')
	})

	const renamed = (bindings: ReadonlyArray<Record<string, string>> | null) =>
		deploy(rec, named('demo'), {
			managedEnvironment: handed,
			cloudflareApi: fakeCloudflareApi({
				workers: { 'stage-demo-proxy': ISSUER, ...(bindings === null ? {} : { 'stage-old-name': ISSUER }) },
				workerBindings: { 'stage-demo-proxy': [fronts('stage-old-name')], ...(bindings === null ? {} : { 'stage-old-name': bindings }) },
			}),
		})

	test('a rename away from a Worker that holds the data in its object is refused before anything changes', async () => {
		for (const bindings of [[applicationId('demo@stage'), OBJECT], [OBJECT]]) {
			const result = await renamed(bindings)
			expect(stepError(result, 'provision-resources')).toBe(
				"cloudflare: the environment runs in the Worker stage-old-name, whose Durable Object holds the application's data; deployed as stage-demo the application would leave that data behind. Keep the Worker's old name in `resources` (without the environment prefix), or delete stage-old-name first if its data is not needed",
			)
			expect(changedNothing(result.steps)).toBe(true)
			expect(rec.provisions).toEqual([])
			expect(touched()).toEqual([])
		}
	})

	test('a rename deploys when the old Worker holds no data of the environment', async () => {
		const stateless = [applicationId('demo@stage')]
		const postgres = [applicationId('demo@stage'), OBJECT, { type: 'hyperdrive', name: 'FABRIKA_DATABASE', id: 'hd-1' }]
		const anotherApplications = [applicationId('notes@stage'), OBJECT]
		for (const bindings of [stateless, postgres, anotherApplications, null]) expect((await renamed(bindings)).status).toBe('succeeded')
	})
})

describe('a D1 database, KV namespace, R2 bucket or queue this installation does not own', () => {
	// oblaka adopts an existing D1 database, R2 bucket or queue by name when the deployment's state has no record of it.
	const ISSUER = 'https://iam.example.com'
	const handed = { FABRIKA_IAM_ISSUER: ISSUER }
	const binds = (bindings: Worker['options']['bindings'], name = 'demo'): CloudflareAppConfig =>
		config({ id: name, resources: () => new Worker({ dir: '.', ...PRIVATE, name, compatibility_flags: [], bindings, main: ENTRY }) })
	const declared = binds({
		DB: new D1Database({ name: 'demo-db' }),
		CACHE: new KVNamespace({ name: 'demo-cache' }),
		UPLOADS: new R2Bucket({ name: 'demo-uploads' }),
		JOBS: new Queue({ name: 'demo-jobs' }),
	})
	const held = {
		d1: [{ uuid: 'd1-uuid', name: 'stage-demo-db' }],
		kv: {},
		r2: ['stage-demo-uploads'],
		queues: [{ queue_name: 'stage-demo-jobs' }],
	}
	const state = (resources: Record<string, unknown>): Record<string, Record<string, string>> => ({
		'demo-state': { stage: JSON.stringify({ version: 1, resources }) },
	})
	const refusal = (described: string, remote: string): string =>
		`cloudflare: the ${described} \`${remote}\` already exists in the account and this installation does not own it (its state does not record it, and no Worker of this environment that carries its mark binds it); the deploy does not adopt it. Give the resource another name`

	test('each kind the account holds under the name, unrecorded and unbound, is refused before any resource', async () => {
		const accounts: ReadonlyArray<readonly [Parameters<typeof fakeCloudflareApi>[0], string]> = [
			[{ d1: held.d1 }, refusal('D1 database', 'stage-demo-db')],
			[{ kv: { 'stage-demo-cache': {} } }, refusal('KV namespace', 'stage-demo-cache')],
			[{ r2: held.r2 }, refusal('R2 bucket', 'stage-demo-uploads')],
			[{ queues: held.queues }, refusal('queue', 'stage-demo-jobs')],
		]
		for (const [account, expected] of accounts) {
			const result = await deploy(rec, declared, { managedEnvironment: handed, cloudflareApi: fakeCloudflareApi(account) })
			expect(stepError(result, 'provision-resources')).toBe(expected)
			expect(changedNothing(result.steps)).toBe(true)
		}
		expect(rec.provisions).toEqual([])
	})

	test("what the account does not hold is free, and what the deployment's state records is its own", async () => {
		expect((await deploy(rec, declared, { managedEnvironment: handed, cloudflareApi: fakeCloudflareApi({}) })).status).toBe('succeeded')
		const recorded = state({
			'd1_database:demo-db': { id: 'd1-uuid', name: 'stage-demo-db' },
			'r2_bucket:demo-uploads': { name: 'stage-demo-uploads' },
			'queue:demo-jobs': { id: 'q-1', name: 'stage-demo-jobs' },
		})
		const result = await deploy(rec, declared, { managedEnvironment: handed, cloudflareApi: fakeCloudflareApi({ ...held, kv: recorded }) })
		expect(result.status).toBe('succeeded')
		// Another env's record proves nothing.
		const otherEnv = { 'demo-state': { prod: recorded['demo-state']?.['stage'] ?? '' } }
		const refused = await deploy(rec, declared, { managedEnvironment: handed, cloudflareApi: fakeCloudflareApi({ ...held, kv: otherEnv }) })
		expect(stepError(refused, 'provision-resources')).toBe(refusal('D1 database', 'stage-demo-db'))
	})

	test('an environment whose state was lost keeps what its own marked Worker binds', async () => {
		// The check passes the bound KV namespace too; oblaka then creates rather than adopts it, which fails on the taken title.
		const workers = { 'stage-demo': ISSUER, 'stage-demo-proxy': ISSUER }
		const workerBindings: Record<string, ReadonlyArray<Record<string, string>>> = {
			'stage-demo': [
				{ type: 'd1', name: 'DB', id: 'd1-uuid' },
				{ type: 'kv_namespace', name: 'CACHE', namespace_id: 'kv-0' },
				{ type: 'r2_bucket', name: 'UPLOADS', bucket_name: 'stage-demo-uploads' },
			],
		}
		const queues = [{ queue_name: 'stage-demo-jobs', consumers: ['stage-demo'] }]
		const account = { ...held, queues, kv: { 'stage-demo-cache': {} }, workers, workerBindings }
		expect((await deploy(rec, declared, { managedEnvironment: handed, cloudflareApi: fakeCloudflareApi(account) })).status).toBe('succeeded')
		const named = { ...account, queues: [{ queue_name: 'stage-demo-jobs', namedConsumers: ['stage-demo'] }] }
		expect((await deploy(rec, declared, { managedEnvironment: handed, cloudflareApi: fakeCloudflareApi(named) })).status).toBe('succeeded')
		// A Worker of another installation that binds them proves nothing for this one.
		const foreign = { ...account, workers: { 'stage-demo': 'https://iam.other.example.com' } }
		const refused = await deploy(rec, declared, { managedEnvironment: handed, cloudflareApi: fakeCloudflareApi(foreign) })
		expect(stepError(refused, 'provision-resources')).toContain(
			'the Worker stage-demo already exists in the account and this installation does not own it',
		)
	})

	test("two installations in one account: neither adopts the other's database", async () => {
		// Installation A deployed `demo` in `stage`: its state records `stage-demo-db`, and its Worker binds it.
		const accountOfA = {
			d1: held.d1,
			kv: state({ 'd1_database:demo-db': { id: 'd1-uuid', name: 'stage-demo-db' } }),
			workers: { 'stage-demo': ISSUER, 'stage-demo-proxy': ISSUER },
			workerBindings: { 'stage-demo': [{ type: 'd1', name: 'DB', id: 'd1-uuid' }] },
		}
		const otherIssuer = { FABRIKA_IAM_ISSUER: 'https://iam.b.example.com' }
		// B, without a prefix, deploys `other`, which names A's database: B's state does not record it, and none of B's
		// Workers binds it.
		const naming = binds({ DB: new D1Database({ name: 'demo-db' }) }, 'other')
		const refused = await deploy(rec, naming, { appId: 'other', managedEnvironment: otherIssuer, cloudflareApi: fakeCloudflareApi(accountOfA) })
		expect(stepError(refused, 'provision-resources')).toBe(refusal('D1 database', 'stage-demo-db'))
		expect(rec.provisions).toEqual([])
		// B with its prefix deploys `demo` beside A: its database is `stg-stage-demo-db`, which the account does not hold.
		const prefixed = await deploy(rec, binds({ DB: new D1Database({ name: 'demo-db' }) }), {
			namePrefix: 'stg-',
			managedEnvironment: otherIssuer,
			cloudflareApi: fakeCloudflareApi(accountOfA),
		})
		expect(prefixed.status).toBe('succeeded')
		expect(rec.provisions.map((input) => input.env)).toEqual(['stg-stage'])
	})

	test("the files bucket Control's pointer names is the platform's, even one Control created by relocating it", async () => {
		const account = fakeCloudflareApi({ r2: ['stage-demo-files-eeur'] })
		const result = await deploy(rec, config(), { contract: notesArtifact, filesLocation: 'eeur', managedEnvironment: handed, cloudflareApi: account })
		expect(result.status).toBe('succeeded')
		// The exemption is the bucket's alone: a database or queue that takes its name is checked like any other.
		const sharing = binds({ DB: new D1Database({ name: 'demo-files-eeur' }), JOBS: new Queue({ name: 'demo-files-eeur' }) })
		const named = fakeCloudflareApi({ r2: ['stage-demo-files-eeur'], d1: [{ uuid: 'd1-uuid', name: 'stage-demo-files-eeur' }] })
		const refused = await deploy(rec, sharing, { contract: notesArtifact, filesLocation: 'eeur', managedEnvironment: handed, cloudflareApi: named })
		expect(stepError(refused, 'provision-resources')).toBe(refusal('D1 database', 'stage-demo-files-eeur'))
		const queued = fakeCloudflareApi({ r2: ['stage-demo-files-eeur'], queues: [{ queue_name: 'stage-demo-files-eeur' }] })
		const refusedQueue = await deploy(rec, sharing, {
			contract: notesArtifact,
			filesLocation: 'eeur',
			managedEnvironment: handed,
			cloudflareApi: queued,
		})
		expect(stepError(refusedQueue, 'provision-resources')).toBe(refusal('queue', 'stage-demo-files-eeur'))
		// A release that predates the object runtime gets no files bucket, so its own bucket of that name is its to prove.
		const own = binds({ FILES: new R2Bucket({ name: 'demo-files' }) })
		const held = fakeCloudflareApi({ r2: ['stage-demo-files'] })
		const refusedOwn = await deploy(rec, own, { framework: null, managedEnvironment: handed, cloudflareApi: held })
		expect(stepError(refusedOwn, 'provision-resources')).toBe(refusal('R2 bucket', 'stage-demo-files'))
	})
})

describe('a queue oblaka has just created', () => {
	// Cloudflare's lookup by name finds a new queue only seconds later; `wrangler deploy` would create it again then.
	test('is found by name before wrangler deploys the Worker that binds it', async () => {
		const seen: string[] = []
		const lookedUp: number[] = []
		const app = config({
			id: 'demo',
			resources: () =>
				new Worker({ dir: '.', ...PRIVATE, name: 'demo', compatibility_flags: [], bindings: { JOBS: new Queue({ name: 'demo-jobs' }) }, main: ENTRY }),
		})
		const lookups = (): number => seen.filter((url) => new URL(url).searchParams.get('name') === 'stage-demo-jobs').length
		const result = await deploy(rec, app, {
			managedEnvironment: { FABRIKA_IAM_ISSUER: 'https://iam.example.com' },
			cloudflareApi: fakeCloudflareApi({ queueLookupLag: { 'stage-demo-jobs': 1 }, seen }),
			commandResult: (spec) => {
				if (spec.command === 'wrangler' && spec.args[0] === 'deploy') lookedUp.push(lookups())
				return succeeded(spec)
			},
		})
		expect(result.status).toBe('succeeded')
		expect(lookedUp.length).toBeGreaterThan(0)
		expect(lookedUp.every((count) => count === 2)).toBe(true)
	})

	test('is the only queue looked up: one bound by its raw name is left to wrangler, which creates a missing one', async () => {
		const seen: string[] = []
		const app = config({
			id: 'demo',
			resources: () =>
				new Worker({
					dir: '.',
					...PRIVATE,
					name: 'demo',
					compatibility_flags: [],
					bindings: { JOBS: new Queue({ name: 'demo-jobs' }), OUT: emitting({ queues: { producers: [{ binding: 'OUT', queue: 'stage-demo-outbox' }] } }) },
					main: ENTRY,
				}),
		})
		const result = await deploy(rec, app, {
			framework: null,
			managedEnvironment: { FABRIKA_IAM_ISSUER: 'https://iam.example.com' },
			cloudflareApi: fakeCloudflareApi({ seen }),
		})
		expect(result.status).toBe('succeeded')
		const lookedUp = seen.map((url) => new URL(url)).filter((url) => url.pathname.endsWith('/queues') && url.searchParams.has('name'))
		expect(lookedUp.map((url) => url.searchParams.get('name'))).toEqual(['stage-demo-jobs'])
	})

	test('is not looked up on a dry run', async () => {
		const seen: string[] = []
		const app = config({
			id: 'demo',
			resources: () =>
				new Worker({ dir: '.', ...PRIVATE, name: 'demo', compatibility_flags: [], bindings: { JOBS: new Queue({ name: 'demo-jobs' }) }, main: ENTRY }),
		})
		const result = await deploy(rec, app, { dryRun: true, cloudflareApi: fakeCloudflareApi({ seen }) })
		expect(result.status).toBe('succeeded')
		expect(seen.filter((url) => new URL(url).searchParams.has('name'))).toEqual([])
	})
})

describe('a Worker or queue of another installation that an application binds by name', () => {
	// A service, a Durable Object's or workflow's script, a transfer's `from_script` and a raw queue binding are bound by
	// name and never adopted; without a prefix every name passes the bounds, so only the other installation's mark tells.
	const ISSUER = 'https://iam.example.com'
	const OTHER_ISSUER = 'https://iam.other.example.com'
	const handed = { FABRIKA_IAM_ISSUER: ISSUER }
	const own = { 'stage-demo': ISSUER, 'stage-demo-proxy': ISSUER }
	const touched = (): string[] => rec.commands.filter((command) => command.command === 'wrangler').map((command) => command.args.join(' '))
	/** An application without the object runtime, whose Worker carries `extra` as raw config keys (`framework: null`). */
	const naming = (extra: Record<string, unknown>, bindings: Worker['options']['bindings'] = {}, name = 'demo'): CloudflareAppConfig =>
		config({
			id: name,
			resources: () => new Worker({ dir: '.', ...PRIVATE, name, compatibility_flags: [], bindings: { ...bindings, REF: emitting(extra) }, main: ENTRY }),
		})
	const references = (script: string): ReadonlyArray<readonly [Record<string, unknown>, string]> => [
		[{ services: [{ binding: 'OTHER', service: script }] }, `Worker \`stage-demo\` binds service \`${script}\` as \`OTHER\``],
		[
			{ durable_objects: { bindings: [{ name: 'ROOM', class_name: 'Room', script_name: script }] } },
			`Worker \`stage-demo\` binds the Durable Object script \`${script}\` as \`ROOM\``,
		],
		[
			{ workflows: [{ binding: 'FLOW', name: 'stage-demo-flow', class_name: 'Flow', script_name: script }] },
			`Worker \`stage-demo\` binds the workflow script \`${script}\` as \`FLOW\``,
		],
		[
			{ migrations: [{ tag: 'v1', transferred_classes: [{ from: 'Room', from_script: script, to: 'Room' }] }] },
			`Worker \`stage-demo\` takes the Durable Object classes of script \`${script}\` in migration \`v1\``,
		],
	]
	const foreignWorker = (subject: string): string =>
		`cloudflare: ${subject}, a Worker of another Fabrika installation (it carries another installation's FABRIKA_IAM_ISSUER); an application references no Worker of another installation`
	/** The three ways a Worker binds a queue by name: a raw producer, a raw consumer, and a declared consumer's dead-letter queue. */
	const queueReferences = (queue: string): ReadonlyArray<readonly [CloudflareAppConfig, string]> => [
		[naming({ queues: { producers: [{ binding: 'OUT', queue }] } }), `Worker \`stage-demo\` produces to queue \`${queue}\` as \`OUT\``],
		[naming({ queues: { consumers: [{ queue }] } }), `Worker \`stage-demo\` consumes queue \`${queue}\``],
		[
			naming({}, { JOBS: new Queue({ name: 'demo-jobs', consumer: { deadLetterQueue: queue } }) }),
			`Worker \`stage-demo\` dead-letters queue \`stage-demo-jobs\` into \`${queue}\``,
		],
	]
	const foreignQueue = (subject: string, script: string, how = 'binds'): string =>
		`cloudflare: ${subject}, a queue of another Fabrika installation: \`${script}\` ${how} it (it carries another installation's FABRIKA_IAM_ISSUER); an application binds no queue of another installation`
	const asApplication = (cloudflareApi: CloudflareApiFetch) => ({ framework: null, managedEnvironment: handed, cloudflareApi })

	test('a Worker that carries another installation’s mark is refused by each kind of reference, before any resource', async () => {
		for (const [extra, subject] of references('stage-other')) {
			const result = await deploy(rec, naming(extra), asApplication(fakeCloudflareApi({ workers: { ...own, 'stage-other': OTHER_ISSUER } })))
			expect(stepError(result, 'provision-resources')).toBe(foreignWorker(subject))
			expect(changedNothing(result.steps)).toBe(true)
		}
		expect(rec.provisions).toEqual([])
		expect(touched()).toEqual([])
	})

	test('a Worker outside Fabrika, one of this installation and one the run deploys pass', async () => {
		const accounts: ReadonlyArray<Readonly<Record<string, string | null>>> = [
			{ ...own, 'stage-other': null },
			{ ...own, 'stage-other': ISSUER },
		]
		for (const workers of accounts) {
			for (const [extra] of references('stage-other')) {
				expect((await deploy(rec, naming(extra), asApplication(fakeCloudflareApi({ workers })))).status).toBe('succeeded')
			}
		}
		// The run's own Workers are the Worker check's: a reference to one is not read again.
		const seen: string[] = []
		const self = naming({ durable_objects: { bindings: [{ name: 'ROOM', class_name: 'Room', script_name: 'stage-demo' }] } })
		expect((await deploy(rec, self, asApplication(fakeCloudflareApi({ workers: own, seen })))).status).toBe('succeeded')
		expect(seen.filter((url) => url.includes('/workers/scripts/stage-demo/'))).toHaveLength(1)
	})

	test("without a prefix, a Worker the account does not hold is refused, though its name be under the deployment's own", async () => {
		// A prefixed installation creates `stg-stage-crm` later; a reference made now would then bind its Worker. Names alone
		// do not tell which installation creates a Worker, so `stage-demo-helper` is no different.
		const missing = (subject: string): string =>
			`cloudflare: ${subject}, a Worker the account does not hold; without a resource-name prefix another installation could create it later, so an application references by name only a Worker that exists`
		const bindings = (script: string) => references(script).filter(([probe]) => !Object.hasOwn(probe, 'migrations'))
		for (const [extra, subject] of [...bindings('stg-stage-crm'), ...bindings('stage-demo-helper')]) {
			const result = await deploy(rec, naming(extra), asApplication(fakeCloudflareApi({ workers: own })))
			expect(stepError(result, 'provision-resources')).toBe(missing(subject))
			expect(changedNothing(result.steps)).toBe(true)
		}
		expect(rec.provisions).toEqual([])
		expect(touched()).toEqual([])
	})

	test('a transfer source may be missing: a transfer binds nothing, and one already applied names a removed Worker', async () => {
		for (const [extra] of references('stage-legacy').filter(([probe]) => Object.hasOwn(probe, 'migrations'))) {
			expect((await deploy(rec, naming(extra), asApplication(fakeCloudflareApi({ workers: own })))).status).toBe('succeeded')
		}
	})

	test("a connector's producer proxy may be missing, as the connector's own service binding only", async () => {
		// The contract consumes `catalog`, whose proxy `stage-catalog-proxy` the platform binds as FABRIKA_CONNECT_CATALOG.
		expect((await deploy(rec, config(), { managedEnvironment: handed, cloudflareApi: fakeCloudflareApi({ workers: own }) })).status).toBe('succeeded')
		const another: Bindable = {
			configureBinding: ({ config }) => ({ ...config, services: [...(config.services ?? []), { binding: 'OTHER', service: 'stage-catalog-proxy' }] }),
		}
		const result = await deploy(rec, config({ resources: () => bindingIam(another) }), {
			managedEnvironment: handed,
			cloudflareApi: fakeCloudflareApi({ workers: own }),
		})
		expect(stepError(result, 'provision-resources')).toBe(
			'cloudflare: Worker `stage-demo` binds service `stage-catalog-proxy` as `OTHER`, a Worker the account does not hold; without a resource-name prefix another installation could create it later, so an application references by name only a Worker that exists',
		)
	})

	test('with a prefix, a missing Worker passes: every name the deployment binds carries the prefix', async () => {
		const prefixed = { 'stg-stage-demo': ISSUER, 'stg-stage-demo-proxy': ISSUER }
		// The workflow probe names its workflow without the prefix.
		for (const [extra] of references('stg-stage-crm').filter(([probe]) => !Object.hasOwn(probe, 'workflows'))) {
			const result = await deploy(rec, naming(extra), { ...asApplication(fakeCloudflareApi({ workers: prefixed })), namePrefix: 'stg-' })
			expect(result.status).toBe('succeeded')
		}
	})

	test('a Worker missing at the first check and created by another installation before the upload is refused at the upload', async () => {
		// The connector's producer proxy is the reference the first check admits while missing; provisioning runs in between.
		const workers: Record<string, string | null> = { ...own }
		const result = await deploy(rec, config(), {
			managedEnvironment: handed,
			cloudflareApi: fakeCloudflareApi({ workers }),
			renameGenerated: (name) => {
				workers['stage-catalog-proxy'] = OTHER_ISSUER
				return name
			},
		})
		expect(stepError(result, 'deploy-worker')).toBe(
			foreignWorker('Worker `stage-demo` binds service `stage-catalog-proxy` as `FABRIKA_CONNECT_CATALOG`'),
		)
		expect(touched().filter((command) => command.startsWith('deploy'))).toEqual([])
	})

	test('a service binding that provisioning turns to a Worker of another installation is refused before any upload', async () => {
		const result = await deploy(rec, naming({}), {
			...asApplication(fakeCloudflareApi({ workers: { ...own, 'stage-other': OTHER_ISSUER } })),
			generatedServices: [{ binding: 'OTHER', service: 'stage-other' }],
		})
		expect(stepError(result, 'deploy-worker')).toBe(foreignWorker('Worker `stage-demo` binds service `stage-other` as `OTHER`'))
		expect(touched().filter((command) => command.startsWith('deploy'))).toEqual([])
	})

	test('a queue that a Worker of another installation consumes or produces to is refused as a producer, consumer or dead-letter queue', async () => {
		const workers = { ...own, 'stage-other': OTHER_ISSUER }
		for (const holder of [{ consumers: ['stage-other'] }, { namedConsumers: ['stage-other'] }, { producers: ['stage-other'] }]) {
			const cloudflareApi = fakeCloudflareApi({ workers, queues: [{ queue_name: 'stage-other-jobs', ...holder }] })
			for (const [app, subject] of queueReferences('stage-other-jobs')) {
				const result = await deploy(rec, app, asApplication(cloudflareApi))
				expect(stepError(result, 'provision-resources')).toBe(foreignQueue(subject, 'stage-other'))
			}
		}
		expect(rec.provisions).toEqual([])
	})

	test('a queue another installation’s consumer dead-letters into is refused, though nothing binds it', async () => {
		const cloudflareApi = fakeCloudflareApi({
			workers: { ...own, 'stage-other': OTHER_ISSUER },
			queues: [{ queue_name: 'stage-other-jobs', consumers: ['stage-other'], deadLetterQueue: 'stage-other-dlq' }, { queue_name: 'stage-other-dlq' }],
		})
		for (const [app, subject] of queueReferences('stage-other-dlq')) {
			const result = await deploy(rec, app, asApplication(cloudflareApi))
			expect(stepError(result, 'provision-resources')).toBe(foreignQueue(subject, 'stage-other', 'dead-letters into'))
		}
		expect(rec.provisions).toEqual([])
	})

	test('a queue nobody binds, or one a Worker outside Fabrika or of this installation binds, passes', async () => {
		const accounts: ReadonlyArray<Parameters<typeof fakeCloudflareApi>[0]> = [
			{ workers: own },
			{ workers: own, queues: [{ queue_name: 'stage-other-jobs' }] },
			{ workers: { ...own, 'stage-other': null }, queues: [{ queue_name: 'stage-other-jobs', consumers: ['stage-other'] }] },
			{ workers: { ...own, 'stage-other': ISSUER }, queues: [{ queue_name: 'stage-other-jobs', producers: ['stage-other'] }] },
			{
				workers: { ...own, 'stage-other': null },
				queues: [{ queue_name: 'stage-other-in', consumers: ['stage-other'], deadLetterQueue: 'stage-other-jobs' }],
			},
			// The run's own Worker consumes it; it is not read again.
			{ workers: own, queues: [{ queue_name: 'stage-other-jobs', consumers: ['stage-demo'] }] },
		]
		for (const account of accounts) {
			for (const [app] of queueReferences('stage-other-jobs')) {
				expect((await deploy(rec, app, asApplication(fakeCloudflareApi(account)))).status).toBe('succeeded')
			}
		}
	})

	test('every page of the queue list is read, and a full page that does not say whether another follows fails the deploy', async () => {
		const queues = [
			{ queue_name: 'stage-a' },
			{ queue_name: 'stage-b' },
			{ queue_name: 'stage-other-jobs', consumers: ['stage-other'] },
		]
		const workers = { ...own, 'stage-other': OTHER_ISSUER }
		const seen: string[] = []
		const paged = fakeCloudflareApi({ workers, queues, queuesPerPage: 2, seen })
		const [app, subject] = queueReferences('stage-other-jobs')[0] ?? [naming({}), '']
		expect(stepError(await deploy(rec, app, asApplication(paged)), 'provision-resources')).toBe(foreignQueue(subject, 'stage-other'))
		expect(seen.filter((url) => url.includes('/queues')).map((url) => new URL(url).search)).toEqual(['?page=1&per_page=100', '?page=2&per_page=100'])

		// A list that answers no `result_info`: a page shorter than asked for is the last, a full one leaves it open.
		const fake = fakeCloudflareApi({ workers })
		const unpaged = (listed: readonly unknown[]): CloudflareApiFetch => (url, init) =>
			new URL(url).pathname.endsWith('/queues')
				? Promise.resolve(Response.json({ success: true, errors: [], messages: [], result: listed }))
				: fake(url, init)
		const listed = (queue: string, consumers: readonly string[]) => ({ queue_name: queue, consumers: consumers.map((script) => ({ script })) })
		const short = [listed('stage-a', []), listed('stage-other-jobs', ['stage-other'])]
		expect(stepError(await deploy(rec, app, asApplication(unpaged(short))), 'provision-resources')).toBe(foreignQueue(subject, 'stage-other'))
		const free = [listed('stage-a', []), listed('stage-other-jobs', [])]
		expect((await deploy(rec, app, asApplication(unpaged(free)))).status).toBe('succeeded')
		const full = Array.from({ length: 100 }, (_, index) => listed(`stage-q${index}`, []))
		expect(stepError(await deploy(rec, app, asApplication(unpaged(full))), 'provision-resources')).toBe(
			'cloudflare: reading the queues of the account: page 1 of the list is full and does not say whether another page follows',
		)
	})

	test('a Worker the API cannot read fails the deploy rather than passing', async () => {
		const fake = fakeCloudflareApi({ workers: own })
		const cloudflareApi: CloudflareApiFetch = (url, init) =>
			url.includes('/workers/scripts/stage-other/')
				? Promise.resolve(Response.json({ success: false, errors: [{ code: 10000, message: 'Authentication error' }], result: null }, { status: 403 }))
				: fake(url, init)
		const result = await deploy(rec, naming(references('stage-other')[0]?.[0] ?? {}), asApplication(cloudflareApi))
		expect(stepError(result, 'provision-resources')).toBe('cloudflare: reading the settings of stage-other failed: 10000 Authentication error')
		expect(rec.provisions).toEqual([])
	})

	test("two installations in one account: the unprefixed one references none of the prefixed one's Workers or queues", async () => {
		// Installation A, with `stg-`, has deployed `crm` in `stage`; B, without a prefix, deploys `demo` in `stage`.
		const ISSUER_A = 'https://iam.a.example.com'
		const ISSUER_B = 'https://iam.b.example.com'
		const account = {
			workers: {
				'stg-stage-crm': ISSUER_A,
				'stg-stage-crm-proxy': ISSUER_A,
				'stg-stage-tools': ISSUER_A,
				'stage-demo': ISSUER_B,
				'stage-demo-proxy': ISSUER_B,
				'stage-tools': ISSUER_B,
			},
			queues: [
				{ queue_name: 'stg-stage-crm-jobs', consumers: ['stg-stage-crm'], producers: ['stg-stage-crm'], deadLetterQueue: 'stg-stage-crm-dlq' },
				{ queue_name: 'stg-stage-crm-dlq' },
				{ queue_name: 'stage-demo-dlq', consumers: ['stage-tools'] },
			],
		}
		const asB = { framework: null, managedEnvironment: { FABRIKA_IAM_ISSUER: ISSUER_B }, cloudflareApi: fakeCloudflareApi(account) }
		for (const [extra, subject] of [...references('stg-stage-crm'), ...references('stg-stage-crm-proxy')]) {
			expect(stepError(await deploy(rec, naming(extra), asB), 'provision-resources')).toBe(foreignWorker(subject))
		}
		for (const [app, subject] of queueReferences('stg-stage-crm-jobs')) {
			expect(stepError(await deploy(rec, app, asB), 'provision-resources')).toBe(foreignQueue(subject, 'stg-stage-crm'))
		}
		for (const [app, subject] of queueReferences('stg-stage-crm-dlq')) {
			expect(stepError(await deploy(rec, app, asB), 'provision-resources')).toBe(foreignQueue(subject, 'stg-stage-crm', 'dead-letters into'))
		}
		expect(rec.provisions).toEqual([])
		expect(touched()).toEqual([])

		// Each deploys its own normally: B referencing a Worker and queues of its own installation, A of its own.
		const ownOfB = naming(
			{ services: [{ binding: 'TOOLS', service: 'stage-tools' }], queues: { producers: [{ binding: 'OUT', queue: 'stage-demo-dlq' }] } },
			{ JOBS: new Queue({ name: 'demo-jobs', consumer: { deadLetterQueue: 'stage-demo-dlq' } }) },
		)
		expect((await deploy(rec, ownOfB, asB)).status).toBe('succeeded')
		const ownOfA = naming(
			{ services: [{ binding: 'TOOLS', service: 'stg-stage-tools' }] },
			{ JOBS: new Queue({ name: 'crm-jobs', consumer: { deadLetterQueue: 'stg-stage-crm-dlq' } }) },
			'crm',
		)
		const a = await deploy(rec, ownOfA, {
			appId: 'crm',
			namePrefix: 'stg-',
			framework: null,
			managedEnvironment: { FABRIKA_IAM_ISSUER: ISSUER_A },
			// Its declared `crm-jobs` exists already; its own marked Worker consumes it, so it is A's (the adoption check).
			cloudflareApi: fakeCloudflareApi(account),
		})
		expect(a.status).toBe('succeeded')
		expect(rec.provisions.map((input) => input.env)).toEqual(['stage', 'stg-stage'])
	})

	test('a dry run and a platform deploy check no reference', async () => {
		const seen: string[] = []
		const cloudflareApi = fakeCloudflareApi({
			workers: { 'stage-other': OTHER_ISSUER },
			queues: [{ queue_name: 'stage-other-dlq', consumers: ['stage-other'] }],
			seen,
		})
		const both = naming({ services: [{ binding: 'OTHER', service: 'stage-other' }] }, {
			JOBS: new Queue({ name: 'demo-jobs', consumer: { deadLetterQueue: 'stage-other-dlq' } }),
		})
		expect((await deploy(rec, both, { framework: null, dryRun: true, managedEnvironment: handed, cloudflareApi })).status).toBe('succeeded')
		expect(rec.logs).toContain(
			'  [dry-run] would check that none of stage-other, stage-catalog-proxy, stage-demo-jobs, stage-other-dlq, which it binds by name, belongs to another installation',
		)
		expect(seen).toEqual([])
		expect((await deploy(rec, both, { platformResources: 'allow', cloudflareApi })).status).toBe('succeeded')
		// Only the read of the Worker it replaces, for a data jurisdiction, and the wait until wrangler can find the queue it
		// binds by name, which every real deploy runs.
		expect(seen.map((url) => new URL(url).search)).toEqual(['', '?name=stage-demo-jobs&per_page=100'])
	})
})

describe("an installation's resource-name prefix", () => {
	const ISSUER_A = 'https://iam.a.example.com'
	const ISSUER_B = 'https://iam.b.example.com'
	const touched = (): string[] => rec.commands.filter((command) => command.command === 'wrangler').map((command) => command.args.join(' '))

	test('every name the deploy creates carries it: the Workers, the files bucket and the state namespace', async () => {
		const result = await deploy(rec, config(), { namePrefix: 'stg-', contract: notesArtifact })
		expect(result.status).toBe('succeeded')
		expect(rec.provisions.map((input) => ({ env: input.env, stateNamespace: input.stateNamespace }))).toEqual([
			{ env: 'stg-stage', stateNamespace: 'stg-demo-state' },
		])
		const { configs, resources } = await generateWranglerConfigs(provisioned().root, 'stg-stage')
		expect(configs.map((generated) => generated.config.name)).toEqual(['stg-stage-demo-proxy', 'stg-stage-demo'])
		expect(configs[0]?.config.services).toContainEqual(expect.objectContaining({ binding: 'APP', service: 'stg-stage-demo' }))
		expect(configs[1]?.config.r2_buckets).toEqual([{ binding: 'FABRIKA_FILES', bucket_name: 'stg-stage-demo-files' }])
		expect([...new Set(resources.filter((resource) => resource.kind !== 'durable_object').map((resource) => resource.remote))].sort()).toEqual([
			'stg-stage-demo',
			'stg-stage-demo-files',
			'stg-stage-demo-proxy',
		])
		// A connector import binds the owner's proxy of the same installation, prefixed as well.
		expect(configs[1]?.config.services).toEqual([{ binding: 'FABRIKA_CONNECT_CATALOG', service: 'stg-stage-catalog-proxy', entrypoint: undefined }])
	})

	test('an explicit state namespace carries it, and a platform one is refused before the prefix', async () => {
		await deploy(rec, config(), { namePrefix: 'stg-', stateNamespace: 'demo-cf-state' })
		expect(rec.provisions[0]?.stateNamespace).toBe('stg-demo-cf-state')
		await expect(deploy(rec, config(), { namePrefix: 'stg-', stateNamespace: 'fabrika-control-state' })).rejects.toThrow(
			'state namespace `fabrika-control-state` is a Fabrika platform resource',
		)
	})

	test('two installations in one account deploy the same application and environment side by side', async () => {
		// Installation A has no prefix and has deployed `demo` in `stage`; B, with `stg-`, deploys the same app and env.
		const account = { 'stage-demo': ISSUER_A, 'stage-demo-proxy': ISSUER_A }
		const seenB: string[] = []
		const b = await deploy(rec, config(), {
			namePrefix: 'stg-',
			managedEnvironment: { FABRIKA_IAM_ISSUER: ISSUER_B },
			installationApps: [{ app: 'demo', env: 'stage' }],
			cloudflareApi: fakeCloudflareApi({ workers: account, seen: seenB }),
		})
		expect(b.status).toBe('succeeded')
		// B reads and uploads only its own names, and the connector's proxy of its own installation; A's Workers are never touched.
		expect(seenB.flatMap((url) => /\/workers\/scripts\/([^/]+)\//.exec(new URL(url).pathname)?.[1] ?? [])).toEqual([
			'stg-stage-demo',
			'stg-stage-demo-proxy',
			'stg-stage-catalog-proxy',
			// Missing, it is read again before the upload.
			'stg-stage-catalog-proxy',
		])
		expect(rec.provisions.map((input) => input.env)).toEqual(['stg-stage'])
		const { configs } = await generateWranglerConfigs(provisioned().root, 'stg-stage')
		expect(configs.flatMap((generated) => [generated.config.name, ...(generated.config.services ?? []).map((service) => service.service)]))
			.not.toContain('stage-demo')

		// Without its prefix, B would name A's Workers: the ownership check refuses them before anything is touched.
		rec.provisions.length = 0
		rec.commands.length = 0
		const unprefixed = await deploy(rec, config(), {
			managedEnvironment: { FABRIKA_IAM_ISSUER: ISSUER_B },
			cloudflareApi: fakeCloudflareApi({ workers: account }),
		})
		expect(stepError(unprefixed, 'provision-resources')).toContain(
			'the Worker stage-demo already exists in the account and this installation does not own it',
		)
		expect(rec.provisions).toEqual([])
		expect(touched()).toEqual([])

		// And A deploying again still owns its own.
		const a = await deploy(rec, config(), {
			managedEnvironment: { FABRIKA_IAM_ISSUER: ISSUER_A },
			cloudflareApi: fakeCloudflareApi({ workers: account }),
		})
		expect(a.status).toBe('succeeded')
	})

	test('a name without the prefix is refused, whatever binding writes it', async () => {
		const result = await deploy(rec, config(), { namePrefix: 'stg-', generatedServices: [{ binding: 'OTHER', service: 'stage-demo' }] })
		expect(stepError(result, 'deploy-worker')).toContain("binds service `stage-demo`, which lacks the installation's resource-name prefix `stg-`")
		expect(touched().filter((command) => command.startsWith('deploy'))).toEqual([])
	})

	test('another application of the installation is refused under its prefixed name', async () => {
		const binding = config({
			resources: () =>
				new Worker({ dir: '.', ...PRIVATE, name: 'demo', compatibility_flags: [], bindings: { OTHER: new ServiceReference('notes') }, main: ENTRY }),
		})
		await expect(deploy(rec, binding, { namePrefix: 'stg-', installationApps: [{ app: 'notes', env: 'stage' }] })).rejects.toThrow(
			'Worker `stg-stage-demo` binds service `stg-stage-notes`, a name of application `notes` (environment `stage`)',
		)
	})

	test('a malformed prefix is refused before anything is generated', async () => {
		await expect(deploy(rec, config(), { namePrefix: 'Stg_' })).rejects.toThrow('`Stg_` is not a resource-name prefix')
	})
})

describe('the order of the first deploy (deployOrder)', () => {
	test('deploys the application Worker before the proxy that binds it as `APP`, although oblaka lists the proxy first', async () => {
		// wrangler refuses a service binding to a script with no deployment yet (code 10145), so on a first deploy the
		// proxy deployed first fails: "Could not resolve service binding 'APP'. Target script 'stage-demo' has no deployments".
		const result = await deploy(rec, config())
		expect(result.status).toBe('succeeded')
		const { configs } = await generateWranglerConfigs(provisioned().root, 'stage')
		expect(configs.map((generated) => generated.config.name)).toEqual(['stage-demo-proxy', 'stage-demo'])
		expect(configs[0]?.config.services).toContainEqual(expect.objectContaining({ binding: 'APP', service: 'stage-demo' }))
		const deploys = rec.commands.filter((command) => command.args[0] === 'deploy')
		expect(deploys.map((command) => command.cwd === CLOUDFLARE_PROXY_WORKER_DIR ? 'proxy' : 'application')).toEqual(['application', 'proxy'])
	})

	const generated = (name: string, ...services: string[]): GeneratedConfig => ({
		path: `${name}/wrangler.json`,
		config: { name, services: services.map((service) => ({ binding: service.toUpperCase(), service })) },
		content: '',
	})
	const names = (configs: readonly GeneratedConfig[]): Array<string | undefined> => configs.map((item) => item.config.name)

	test('puts every Worker another generated config binds before its binder, and keeps oblaka order otherwise', () => {
		const configs = [generated('proxy', 'app', 'stage-iam'), generated('other'), generated('app', 'worker'), generated('worker')]
		expect(names(deployOrder(configs))).toEqual(['worker', 'app', 'proxy', 'other'])
		expect(names(deployOrder([generated('a'), generated('b', 'b')]))).toEqual(['a', 'b'])
	})

	test('refuses a cycle of service bindings among the generated configs, naming it', () => {
		expect(() => deployOrder([generated('a', 'b'), generated('b', 'c'), generated('c', 'a')])).toThrow(
			'deploy-worker: the generated Workers bind each other as services in a cycle (`a` → `b` → `c` → `a`), so none can deploy first',
		)
	})
})

describe("the SPA mounts' files on Workers Assets", () => {
	/** A checkout whose build wrote `notesArtifact`'s two mount directories with `extra` files beside their index. */
	const builtCheckout = async (extra: (root: string) => Promise<void> = async () => {}): Promise<string> => {
		const root = await mkdtemp(join(tmpdir(), 'fabrika-spa-'))
		fixtures.push(root)
		await withApplicationCli(root)
		await withBuiltMounts(root)
		await extra(root)
		return root
	}

	test('a Worker that declares no assets gets the staged directory, each mount at its prefix, with no source map', async () => {
		const checkoutDir = await builtCheckout(async (root) => {
			await mkdir(join(root, 'dist', 'app', 'assets'))
			await writeFile(join(root, 'dist', 'app', 'assets', 'app.js'), 'export {}')
			await writeFile(join(root, 'dist', 'app', 'assets', 'app.js.map'), '{}')
			// The root mount's copy of a path under `/s` is never served: the proxy routes `/s/*` to the link mount.
			await mkdir(join(root, 'dist', 'app', 's'))
			await writeFile(join(root, 'dist', 'app', 's', 'index.html'), 'shadowed')
			// A stale tree of an earlier deploy is replaced, not merged.
			await mkdir(join(root, 'fabrika', 'assets'), { recursive: true })
			await writeFile(join(root, 'fabrika', 'assets', 'stale.txt'), 'old')
		})
		const result = await deploy(rec, config(), { checkoutDir })
		expect(result.status).toBe('succeeded')
		expect((await generatedConfig('stage-demo')).assets).toEqual({ directory: 'fabrika/assets', binding: 'ASSETS', run_worker_first: true })
		const staged = join(checkoutDir, 'fabrika', 'assets')
		expect(await readFile(join(staged, 'index.html'), 'utf8')).toBe('<!doctype html><title>dist/app</title>')
		expect(await readFile(join(staged, 'assets', 'app.js'), 'utf8')).toBe('export {}')
		expect(await readFile(join(staged, 's', 'index.html'), 'utf8')).toBe('<!doctype html><title>dist/share</title>')
		expect(existsSync(join(staged, 'assets', 'app.js.map'))).toBe(false)
		expect(existsSync(join(staged, 'stale.txt'))).toBe(false)
		expect(rec.logs).toContain('  staged 3 SPA files into fabrika/assets: /s from dist/share, / from dist/app')
	})

	test('a Worker that declares its own assets keeps them, and nothing is staged', async () => {
		const checkoutDir = await builtCheckout(async (root) => {
			await mkdir(join(root, 'public'))
			await writeFile(join(root, 'public', 'index.html'), 'authored')
		})
		const result = await deploy(rec, assetsApp(), { checkoutDir })
		expect(result.status).toBe('succeeded')
		expect((await generatedConfig('stage-demo')).assets).toEqual({ binding: 'ASSETS', directory: 'public' })
		expect(existsSync(join(checkoutDir, 'fabrika', 'assets'))).toBe(false)
	})

	test('a contract without a mount that serves files gets no assets', async () => {
		const mounts = Object.fromEntries(Object.entries(notesArtifact.mounts).filter(([, mount]) => mount.kind !== 'spa' && mount.kind !== 'link'))
		const endpoints = notesArtifact.endpoints.filter((row) => row.kind !== 'spa' && row.source.name !== 'shared')
		const result = await deploy(rec, config(), { contract: { ...notesArtifact, mounts, endpoints } })
		expect(result.status).toBe('succeeded')
		expect((await generatedConfig('stage-demo')).assets).toBeUndefined()
	})

	test('a mount directory the build did not write, or one holding a symbolic link, fails the deploy before wrangler runs', async () => {
		const unbuilt = await mkdtemp(join(tmpdir(), 'fabrika-spa-'))
		fixtures.push(unbuilt)
		await withApplicationCli(unbuilt)
		const missing = await deploy(rec, config(), { checkoutDir: unbuilt })
		expect(stepError(missing, 'deploy-worker')).toBe(
			'cloudflare: mount `shared` serves `dist/share`, which the build did not produce; build it in `pipeline.build`',
		)
		const linked = await builtCheckout(async (root) => await symlink('/etc/passwd', join(root, 'dist', 'app', 'leak.txt')))
		rec.commands.splice(0)
		const refused = await deploy(rec, config(), { checkoutDir: linked })
		expect(stepError(refused, 'deploy-worker')).toBe(
			'cloudflare: mount `spa` serves `dist/app`, which contains `leak.txt`, a symbolic link; the deploy would publish its target',
		)
		expect(rec.commands.some((command) => command.args[0] === 'deploy' && command.cwd === linked)).toBe(false)
	})

	test('a mount directory outside the application, or one over the staged directory, is refused', async () => {
		for (
			const [dir, detail] of [
				['../outside', 'which is no directory inside the application'],
				['.', 'which is no directory inside the application'],
				['fabrika', 'which overlaps `fabrika/assets`, where the deploy stages the SPA files'],
			] as const
		) {
			const mounts = { ...notesArtifact.mounts, spa: { kind: 'spa' as const, prefix: '/', dir } }
			const result = await deploy(rec, config(), { contract: { ...notesArtifact, mounts } })
			expect(stepError(result, 'deploy-worker')).toBe(`cloudflare: mount \`spa\` serves \`${dir}\`, ${detail}`)
		}
	})

	test('a symbolic link in the middle of a mount directory, or on the way to the staged directory, is refused', async () => {
		const outside = await mkdtemp(join(tmpdir(), 'fabrika-outside-'))
		fixtures.push(outside)
		await mkdir(join(outside, 'web'))
		await writeFile(join(outside, 'web', 'index.html'), 'not the application')
		for (const [link, to, dir] of [['x', '/', 'x/etc'], ['x', outside, 'x/web'], ['dist', join(outside), 'dist/web']] as const) {
			const checkoutDir = await builtCheckout(async (root) => {
				await rm(join(root, link), { recursive: true, force: true })
				await symlink(to, join(root, link))
			})
			const mounts = { ...notesArtifact.mounts, spa: { kind: 'spa' as const, prefix: '/', dir } }
			const result = await deploy(rec, config(), { checkoutDir, contract: { ...notesArtifact, mounts } })
			expect(stepError(result, 'deploy-worker')).toBe(
				link === 'dist'
					? `cloudflare: mount \`shared\` serves \`dist/share\`, which passes \`dist\`, a symbolic link; the deploy would publish its target`
					: `cloudflare: mount \`spa\` serves \`${dir}\`, which passes \`x\`, a symbolic link; the deploy would publish its target`,
			)
			expect(existsSync(join(checkoutDir, 'fabrika', 'assets', 'passwd'))).toBe(false)
			expect(existsSync(join(checkoutDir, 'fabrika', 'assets', 'index.html'))).toBe(false)
		}
		const redirected = await builtCheckout(async (root) => {
			await mkdir(join(root, 'fabrika'), { recursive: true })
			await symlink(outside, join(root, 'fabrika', 'assets'))
		})
		const result = await deploy(rec, config(), { checkoutDir: redirected })
		expect(stepError(result, 'deploy-worker')).toBe(
			'cloudflare: `fabrika/assets` is a symbolic link, and the deploy stages the SPA files into `fabrika/assets`',
		)
		expect(existsSync(join(outside, 'web', 'index.html'))).toBe(true)
	})

	test("Workers Assets' own configuration files of the build are never staged at the root", async () => {
		const checkoutDir = await builtCheckout(async (root) => {
			for (const name of ['_headers', '_redirects', '.assetsignore']) await writeFile(join(root, 'dist', 'app', name), '/* /elsewhere 302')
		})
		const result = await deploy(rec, config(), { checkoutDir })
		expect(result.status).toBe('succeeded')
		for (const name of ['_headers', '_redirects', '.assetsignore']) expect(existsSync(join(checkoutDir, 'fabrika', 'assets', name))).toBe(false)
		expect(existsSync(join(checkoutDir, 'fabrika', 'assets', 'index.html'))).toBe(true)
	})

	test("what a mount's .assetsignore excludes, and version control metadata at any depth, never reach the staged directory", async () => {
		const checkoutDir = await builtCheckout(async (root) => {
			const app = join(root, 'dist', 'app')
			// A negation cannot bring version control metadata back.
			await writeFile(join(app, '.assetsignore'), '.env\nprivate.txt\nsecret/\n!.git\n')
			await writeFile(join(app, '.env'), 'TOKEN=app')
			await writeFile(join(app, 'private.txt'), 'private')
			await mkdir(join(app, 'secret'))
			await writeFile(join(app, 'secret', 'key.txt'), 'key')
			await mkdir(join(app, '.git'))
			await writeFile(join(app, '.git', 'config'), '[remote "origin"]\n\turl = https://x-access-token:token@example.com/repo')
			await mkdir(join(app, 'assets', '.svn'), { recursive: true })
			await writeFile(join(app, 'assets', '.svn', 'entries'), 'svn')
			await writeFile(join(app, 'assets', 'private.txt'), 'nested private')
			await writeFile(join(app, 'kept.txt'), 'kept')
			// Each mount reads its own ignore file: the link mount's `.env` is excluded by its rules, a `.git` file too.
			const share = join(root, 'dist', 'share')
			await writeFile(join(share, '.assetsignore'), '/.env\n')
			await writeFile(join(share, '.env'), 'TOKEN=share')
			await writeFile(join(share, '.git'), 'gitdir: ../../.git/worktrees/share')
			await writeFile(join(share, '.assetsignore-not'), 'served')
		})
		const result = await deploy(rec, config(), { checkoutDir })
		expect(result.status).toBe('succeeded')
		const staged = join(checkoutDir, 'fabrika', 'assets')
		for (
			const path of [
				'.env',
				'private.txt',
				'secret',
				'.git',
				'.assetsignore',
				join('assets', '.svn'),
				join('assets', 'private.txt'),
				join('s', '.env'),
				join('s', '.git'),
				join('s', '.assetsignore'),
			]
		) {
			expect({ path, staged: existsSync(join(staged, path)) }).toEqual({ path, staged: false })
		}
		expect(await readFile(join(staged, 'kept.txt'), 'utf8')).toBe('kept')
		expect(await readFile(join(staged, 's', '.assetsignore-not'), 'utf8')).toBe('served')
		expect(rec.logs).toContain('  staged 4 SPA files into fabrika/assets: /s from dist/share, / from dist/app')
	})

	test('a dry run names what it would stage and writes nothing', async () => {
		const checkoutDir = await builtCheckout()
		await deploy(rec, config(), { checkoutDir, dryRun: true })
		expect(rec.logs).toContain('  [dry-run] would stage the SPA files into fabrika/assets: /s from dist/share, / from dist/app')
		expect(existsSync(join(checkoutDir, 'fabrika', 'assets'))).toBe(false)
	})
})

/** `notes` calling one private service from its job (ADR-0097). */
const servingArtifact = (service: Partial<ServiceArtifact> = {}): ContractArtifact => ({
	...notesArtifact,
	services: {
		solver: {
			image: `docker.io/library/python@sha256:${'a'.repeat(64)}`,
			port: 8080,
			vcpu: 1,
			memoryMib: 2048,
			maxInstances: 3,
			egress: ['https://data.example.com'],
			...service,
		},
	},
	declared: { 'job:purgeDeleted': { sql: null, unscoped: {}, connect: [], issues: null, services: ['solver'] } },
})

describe('the hub of live connections on Cloudflare (ADR-0105)', () => {
	const BELOW = '0.9.0-dev.115'
	const uploads = (): string[] => rec.commands.map((command) => command.args.join(' ')).filter((args) => args.startsWith('deploy '))
	const objects = (bindings: readonly { name: string; class_name: string; script_name: string }[]): Bindable => ({
		configureBinding: ({ config }) => ({ ...config, durable_objects: { bindings: [...(config.durable_objects?.bindings ?? []), ...bindings] } }),
	})

	test('every Worker from the gate on binds it third, and none below', async () => {
		await deploy(rec, config(), { framework: LIVE_SINCE })
		expect((await generatedConfig('stage-demo')).durable_objects?.bindings).toEqual(PLATFORM_OBJECTS)
		rec.provisions.length = 0
		await deploy(rec, config(), { framework: BELOW })
		const older = await generatedConfig('stage-demo')
		expect(older.durable_objects?.bindings).toEqual(PLATFORM_OBJECTS.slice(0, 2))
		expect(older.migrations).toEqual(PLATFORM_MIGRATIONS.slice(0, 2))
	})

	test('only the platform binds it, once and to the class of its own Worker', async () => {
		await expect(deploy(rec, authoredWorker(ENTRY, { FABRIKA_LIVE: new DurableObject({ name: 'x', className: 'FabrikaLiveObject' }) })))
			.rejects.toThrow('application variable `FABRIKA_LIVE` is managed by Fabrika')
		const another = { X: objects([{ name: 'X', class_name: 'FabrikaLiveObject', script_name: 'stage-demo-other' }]) }
		await expect(deploy(rec, authoredWorker(ENTRY, another), { framework: BELOW })).rejects.toThrow(
			'application Worker `stage-demo` binds `FabrikaLiveObject`, which only the platform binds, and only on a release that serves live connections',
		)
		await expect(deploy(rec, authoredWorker(ENTRY, another))).rejects.toThrow(
			'application Worker `stage-demo` must bind `FABRIKA_LIVE` once, to its own `FabrikaLiveObject`',
		)
		for (
			const migrations of [
				[...PLATFORM_MIGRATIONS.slice(0, 2), { tag: 'v0003', new_classes: ['FabrikaLiveObject'] }],
				[...PLATFORM_MIGRATIONS, { tag: 'v0004', deleted_classes: ['FabrikaLiveObject'] }],
			]
		) {
			await expect(deploy(rec, authoredWorker(ENTRY, { X: emitting({ migrations }) }))).rejects.toThrow(
				'application Worker `stage-demo` must carry `v0003` creating `FabrikaLiveObject` right after `v0002`',
			)
		}
		expect(uploads()).toEqual([])
	})

	test('a Worker that carries v0003 refuses a pin below the gate before any upload; a release at the gate deploys over it', async () => {
		const carrying = (tag: string) => fakeCloudflareApi({ migrationTags: { 'stage-demo': tag } })
		for (const framework of [BELOW, '0.9.0-dev.90']) {
			const result = await deploy(rec, config(), { framework, cloudflareApi: carrying('v0003') })
			expect(stepError(result, 'provision-resources')).toBe(
				`cloudflare: the Worker stage-demo already carries the migration v0003, which creates FabrikaLiveObject, so it deploys only on framework ${LIVE_SINCE} or later; raise the application's framework pin`,
			)
		}
		expect(uploads()).toEqual([])
		expect((await deploy(rec, config(), { framework: BELOW, cloudflareApi: carrying('v0002') })).status).toBe('succeeded')
		expect((await deploy(rec, config(), { framework: LIVE_SINCE, cloudflareApi: carrying('v0003') })).status).toBe('succeeded')
	})
})

describe('a private service on Cloudflare (ADR-0097)', () => {
	const touched = (): string[] => rec.commands.filter((command) => command.command === 'wrangler').map((command) => command.args.join(' '))
	const OWN_NAMESPACE = { id: 'ns-own', script: 'stage-demo', class: 'FabrikaService' }

	test('the platform writes the service object, its v0002, the ctx.exports flag and the containers entry the contract derives', async () => {
		await deploy(rec, config(), { contract: servingArtifact() })
		const application = await generatedConfig('stage-demo')
		expect(application.durable_objects?.bindings).toEqual(PLATFORM_OBJECTS)
		expect(application.migrations).toEqual(PLATFORM_MIGRATIONS)
		expect(application.compatibility_flags).toContain('enable_ctx_exports')
		expect(application.containers).toEqual([{
			class_name: 'FabrikaService',
			name: 'stage-demo-service',
			image: `docker.io/library/python@sha256:${'a'.repeat(64)}`,
			instance_type: 'standard-2',
			max_instances: 3,
		}])
	})

	test('from compatibility date 2025-11-17 ctx.exports is the default, so the platform writes no flag workerd would refuse', async () => {
		const recent = config({
			resources: () =>
				new Worker({ dir: '.', ...PRIVATE, name: 'demo', compatibility_date: '2026-01-01', compatibility_flags: [], bindings: {}, main: ENTRY }),
		})
		await deploy(rec, recent, { contract: servingArtifact() })
		const application = await generatedConfig('stage-demo')
		expect(application.compatibility_date).toBe('2026-01-01')
		expect(application.compatibility_flags).not.toContain('enable_ctx_exports')
		expect(application.containers).toHaveLength(1)
	})

	test('a declared size maps to the smallest named instance type that covers it', () => {
		expect(serviceInstanceType(null, null)).toBe('lite')
		expect(serviceInstanceType(0.25, 1024)).toBe('basic')
		expect(serviceInstanceType(0.25, 1025)).toBe('standard-1')
		expect(serviceInstanceType(1, null)).toBe('standard-2')
		expect(serviceInstanceType(null, 8192)).toBe('standard-3')
		expect(serviceInstanceType(4, 12288)).toBe('standard-4')
		expect(() => serviceInstanceType(4.5, null)).toThrow('no instance type gives 4.5 vCPUs')
	})

	test('a pin below the gate, a Control that names no release and a local deploy refuse a declared service before anything runs', async () => {
		const below = '0.9.0-dev.90'
		for (const options of [{ framework: below }, { framework: null }]) {
			await expect(deploy(rec, config(), { contract: servingArtifact(), ...options })).rejects.toThrow(
				`the contract declares the private service \`solver\`, which an application on Cloudflare runs from framework ${SERVICES_SINCE} on`,
			)
		}
		await expect(deploy(rec, { ...authoredWorker('src/index.ts'), schema: CONTRACT_SCHEMA }, { checkoutContract: servingArtifact() })).rejects
			.toThrow('the contract declares the private service `solver`')
		expect(rec.provisions).toEqual([])
		expect(rec.commands).toEqual([])
	})

	test('below the gate the Worker binds no service object, and an authored one under the name or the class is refused', async () => {
		await deploy(rec, config(), { framework: '0.9.0-dev.90' })
		const application = await generatedConfig('stage-demo')
		expect(application.durable_objects?.bindings).toEqual([{ name: 'FABRIKA_APPLICATION', class_name: 'FabrikaApplication' }])
		expect(application.compatibility_flags).not.toContain('enable_ctx_exports')
		await expect(deploy(rec, authoredWorker(ENTRY, { FABRIKA_SERVICE: new DurableObject({ name: 'x', className: 'FabrikaService' }) })))
			.rejects.toThrow('application variable `FABRIKA_SERVICE` is managed by Fabrika')
		const foreign: Bindable = {
			configureBinding: ({ config }) => ({
				...config,
				durable_objects: {
					bindings: [...(config.durable_objects?.bindings ?? []), { name: 'X', class_name: 'FabrikaService', script_name: 'stage-demo-other' }],
				},
			}),
		}
		await expect(deploy(rec, authoredWorker(ENTRY, { X: foreign }), { framework: '0.9.0-dev.90' })).rejects.toThrow(
			'application Worker `stage-demo` binds `FabrikaService`, which only the platform binds, and only on a release that serves private services',
		)
	})

	test('the bounds admit exactly the entry the platform derives: no other field, image, size or second entry', async () => {
		const derived = {
			class_name: 'FabrikaService',
			name: 'stage-demo-service',
			image: `docker.io/library/python@sha256:${'a'.repeat(64)}`,
			instance_type: 'standard-2',
			max_instances: 3,
		}
		const tampered = [
			[{ ...derived, ssh: { enabled: true } }],
			[{ ...derived, image_vars: { A: 'b' } }],
			[{ ...derived, scheduling_policy: 'regional' }],
			[{ ...derived, image: `docker.io/library/python@sha256:${'b'.repeat(64)}` }],
			[{ ...derived, max_instances: 20 }],
			[derived, { ...derived, name: 'stage-demo-box' }],
		]
		for (const containers of tampered) {
			// An authored binding emits after the platform's, so its entries replace the one the platform wrote.
			await expect(deploy(rec, authoredWorker(ENTRY, { X: emitting({ containers }) }), { contract: servingArtifact() })).rejects.toThrow(
				"application Worker `stage-demo` must carry exactly the containers entry the platform derives from its contract's service",
			)
		}
		const flagless: Bindable = {
			configureBinding: ({ config }) => ({
				...config,
				compatibility_flags: (config.compatibility_flags ?? []).filter((flag) => flag !== 'enable_ctx_exports'),
			}),
		}
		await expect(deploy(rec, authoredWorker(ENTRY, { X: flagless }), { contract: servingArtifact() })).rejects.toThrow(
			'application Worker `stage-demo` must have `ctx.exports`',
		)
		const disabled: Bindable = {
			configureBinding: ({ config }) => ({
				...config,
				compatibility_date: '2026-01-01',
				compatibility_flags: [...(config.compatibility_flags ?? []).filter((flag) => flag !== 'enable_ctx_exports'), 'disable_ctx_exports'],
			}),
		}
		await expect(deploy(rec, authoredWorker(ENTRY, { X: disabled }), { contract: servingArtifact() })).rejects.toThrow(
			'application Worker `stage-demo` must have `ctx.exports`',
		)
		const reached: Bindable = {
			configureBinding: ({ config }) => ({
				...config,
				durable_objects: {
					bindings: (config.durable_objects?.bindings ?? []).map((binding) =>
						binding.name === 'FABRIKA_SERVICE' ? { ...binding, script_name: 'stage-other' } : binding
					),
				},
			}),
		}
		await expect(deploy(rec, authoredWorker(ENTRY, { X: reached }), { contract: servingArtifact() })).rejects.toThrow(
			'application Worker `stage-demo` must bind `FABRIKA_SERVICE` once, to its own `FabrikaService`',
		)
		expect(rec.provisions).toEqual([])
	})

	test('a container application of its name that another namespace holds is refused before any upload', async () => {
		const held = [
			// Another installation's or a deleted Worker's application, and one while the environment has no namespace yet.
			{ containers: [{ id: 'app-1', name: 'stage-demo-service', namespace: 'ns-foreign' }], namespaces: [OWN_NAMESPACE] },
			{ containers: [{ id: 'app-1', name: 'stage-demo-service', namespace: 'ns-foreign' }] },
		]
		for (const account of held) {
			const result = await deploy(rec, config(), { contract: servingArtifact(), cloudflareApi: fakeCloudflareApi(account) })
			expect(result.status).toBe('failed')
			expect(stepError(result, 'provision-resources')).toContain(
				'the container application stage-demo-service exists and is not linked to the FabrikaService of stage-demo; an operator who knows it is no longer used deletes it',
			)
			expect(touched().filter((command) => command.startsWith('deploy '))).toEqual([])
			rec.commands.length = 0
		}
		const own = fakeCloudflareApi({ containers: [{ id: 'app-1', name: 'stage-demo-service', namespace: 'ns-own' }], namespaces: [OWN_NAMESPACE] })
		expect((await deploy(rec, config(), { contract: servingArtifact(), cloudflareApi: own })).status).toBe('succeeded')
	})

	test('a Worker that carries v0002 refuses a pin below the gate before any upload; a release at the gate deploys over it', async () => {
		const carried = fakeCloudflareApi({ migrationTags: { 'stage-demo': 'v0002' } })
		const result = await deploy(rec, config(), { framework: '0.9.0-dev.90', cloudflareApi: carried })
		expect(stepError(result, 'provision-resources')).toBe(
			`cloudflare: the Worker stage-demo already carries the migration v0002, which creates FabrikaService, so it deploys only on framework ${SERVICES_SINCE} or later; raise the application's framework pin`,
		)
		expect(touched().filter((command) => command.startsWith('deploy '))).toEqual([])
		const unopened: ReadonlyArray<Readonly<Record<string, string | null>>> = [{ 'stage-demo': 'v0001' }, { 'stage-demo': null }, {}]
		for (const tags of unopened) {
			expect((await deploy(rec, config(), { framework: '0.9.0-dev.90', cloudflareApi: fakeCloudflareApi({ migrationTags: tags }) })).status)
				.toBe('succeeded')
		}
		expect((await deploy(rec, config(), { framework: SERVICES_SINCE, cloudflareApi: carried })).status).toBe('succeeded')
	})

	test('a contract without a service deletes its own container application after the Workers deployed, and leaves a foreign one', async () => {
		const deletedContainers: string[] = []
		const seen: string[] = []
		const own = fakeCloudflareApi({
			containers: [{ id: 'app-own', name: 'stage-demo-service', namespace: 'ns-own' }],
			namespaces: [OWN_NAMESPACE],
			deletedContainers,
			seen,
		})
		const result = await deploy(rec, config(), { cloudflareApi: own })
		expect(result.status).toBe('succeeded')
		expect(deletedContainers).toEqual(['app-own'])
		expect(rec.logs).toContain('  deleted the container application stage-demo-service: the contract declares no service')
		// Only after the uploads: a failed deploy leaves the running version its container.
		const deletion = seen.findIndex((url) => url.includes('/containers/applications'))
		const lastWorkerRead = seen.reduce((last, url, index) => url.includes('/workers/scripts/') ? index : last, -1)
		expect(deletion).toBeGreaterThan(lastWorkerRead)
		deletedContainers.length = 0
		const foreign = fakeCloudflareApi({
			containers: [{ id: 'app-1', name: 'stage-demo-service', namespace: 'ns-foreign' }],
			namespaces: [OWN_NAMESPACE],
			deletedContainers,
		})
		expect((await deploy(rec, config(), { cloudflareApi: foreign })).status).toBe('succeeded')
		expect(deletedContainers).toEqual([])
		// A release before the gate never had a service, and a failed upload deletes nothing.
		await deploy(rec, config(), { framework: '0.9.0-dev.90', cloudflareApi: own })
		expect(deletedContainers).toEqual([])
		await deploy(rec, config(), {
			cloudflareApi: own,
			commandResult: (spec) =>
				spec.command === 'wrangler' && spec.args[0] === 'deploy'
					? { exitCode: 1, stdout: '', stderr: 'upload failed' }
					: { exitCode: 0, stdout: '', stderr: '' },
		})
		expect(deletedContainers).toEqual([])
	})

	test('a dry run reads nothing of the account and says what it would check', async () => {
		const seen: string[] = []
		await deploy(rec, config(), { contract: servingArtifact(), dryRun: true, cloudflareApi: fakeCloudflareApi({ seen }) })
		expect(seen.filter((url) => url.includes('/containers/') || url.includes('/workers/services/'))).toEqual([])
		expect(rec.logs).toContain('  [dry-run] would check that no other namespace holds the container application stage-demo-service')
	})

	test('the local composition binds the declared service as a deploy writes it, and says it does not start locally', async () => {
		const info: string[] = []
		const original = console.info
		console.info = (line: string) => info.push(line)
		const assets = await stageLocalAssets(servingArtifact(), await localCheckout())
		try {
			const local = composeLocalApplication({
				config: defineApp({ id: 'demo' }),
				contract: servingArtifact(),
				assets,
				iamOrigin: LOCAL_IAM,
				env: 'stage',
			})
			const application = (await generateWranglerConfigs(local, 'stage')).configs.find((generated) => generated.config.name === 'stage-demo')
			expect(application?.config.containers).toEqual([expect.objectContaining({ class_name: 'FabrikaService', name: 'stage-demo-service' })])
		} finally {
			console.info = original
		}
		expect(info).toEqual([
			"composeLocalApplication: the private service `solver` does not start locally: Lopata's container cannot run it without network, so its calls answer unavailable (ADR-0097)",
		])
	})
})

describe('assertNoAccountToken', () => {
	test("the account token's name is no application's secret or variable", () => {
		expect(() => assertNoAccountToken({ secrets: ['CLOUDFLARE_API_TOKEN'], vars: [] })).toThrow(
			'`CLOUDFLARE_API_TOKEN` is the name of the account token',
		)
		expect(() => assertNoAccountToken({ secrets: [], vars: ['CLOUDFLARE_API_TOKEN'] })).toThrow('`CLOUDFLARE_API_TOKEN`')
		expect(() => assertNoAccountToken({ secrets: ['MY_CLOUDFLARE_API_TOKEN'], vars: [] })).not.toThrow()
	})
})
