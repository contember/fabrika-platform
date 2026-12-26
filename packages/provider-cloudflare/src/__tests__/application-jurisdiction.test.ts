// An application deploy on an installation with a data jurisdiction (ADR-0113), through the real deployer over a double of
// Cloudflare's API. What Cloudflare itself does with a jurisdiction is proven on a real account.

import { type ContractArtifact, contractDigest, parseManagedEnvironment } from '@fabrika/auth-core'
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { D1Database, type GeneratedConfig, KVNamespace, Queue, R2Bucket, Worker, Workflow } from 'oblaka-iac'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import { createCloudflareDeployer, defineApp, generateWranglerConfigs } from '..'
import { assertHeldGeneration, assertObjectJurisdiction } from '../application-jurisdiction'
import type { DataJurisdictionInForce, JurisdictionException } from '../data-jurisdiction'
import { OBJECT_JURISDICTION_SINCE } from '../jurisdiction-gate'
import { type FakeCloudflareAccount, fakeCloudflareApi } from './helpers/cloudflare-api'

const DAY_MS = 86_400_000
const dayIn = (days: number): string => new Date(Date.now() + days * DAY_MS).toISOString().slice(0, 10)

const REPO = await mkdtemp(join(tmpdir(), 'fabrika-jurisdiction-'))
await mkdir(join(REPO, 'node_modules', '.bin'), { recursive: true })
await writeFile(join(REPO, 'node_modules', '.bin', 'fabrika'), '')
afterAll(() => rm(REPO, { recursive: true, force: true }))

const contract: ContractArtifact = { ...notesArtifact, mounts: {} }
const serving: ContractArtifact = {
	...contract,
	services: {
		solver: { image: `docker.io/library/python@sha256:${'a'.repeat(64)}`, port: 8080, vcpu: 1, memoryMib: 2048, maxInstances: 3, egress: [] },
	},
}

const exception = (resource: string, until = dayIn(200)): JurisdictionException => ({
	resource,
	reason: 'moves in January',
	by: 'an operator',
	until,
})
const eu = (...exceptions: JurisdictionException[]): DataJurisdictionInForce => ({ jurisdiction: 'eu', exceptions })

const STORES = () => ({
	DB: new D1Database({ name: 'demo-db' }),
	BUCKET: new R2Bucket({ name: 'demo-uploads' }),
	QUEUE: new Queue({ name: 'demo-queue', consumer: { deadLetterQueue: 'stage-demo-dead' } }),
	DEAD: new Queue({ name: 'demo-dead' }),
})

interface Run {
	readonly account?: FakeCloudflareAccount
	readonly setting?: DataJurisdictionInForce
	readonly objects?: 'eu'
	readonly framework?: string
	readonly bindings?: () => Worker['options']['bindings']
	readonly contract?: ContractArtifact
	readonly traceSampling?: number
}

const deploy = async (run: Run) => {
	const logs: string[] = []
	const seen: string[] = []
	const account = { ...run.account, seen }
	const configs: GeneratedConfig[] = []
	const approved = run.contract ?? contract
	const result = await createCloudflareDeployer({
		accountId: 'acc-1',
		apiToken: 'tok-1',
		collaborators: {
			loadConfig: () =>
				Promise.resolve({
					config: defineApp({
						id: 'demo',
						resources: () =>
							new Worker({
								dir: '.',
								name: 'demo',
								main: 'fabrika/entry.generated.ts',
								workers_dev: false,
								preview_urls: false,
								compatibility_flags: [],
								observability: { enabled: true, logs: { enabled: true }, traces: { enabled: true } },
								bindings: (run.bindings ?? STORES)() ?? {},
							}),
					}),
					cwd: REPO,
				}),
			readContract: () => Promise.resolve(null),
			runCommand: async (spec) => {
				if (spec.command === 'bun') {
					await mkdir(join(REPO, 'node_modules', '.bin'), { recursive: true })
					await writeFile(join(REPO, 'node_modules', '.bin', 'fabrika'), '')
				}
				return { exitCode: 0, stdout: spec.args[0] === 'secret' ? '[]' : '', stderr: '' }
			},
			provision: async (input) => {
				if (input.definition === undefined) throw new Error('nothing to provision')
				const generated = await generateWranglerConfigs(input.definition, input.env)
				configs.push(...generated.configs)
				return { wranglerConfigs: [...generated.configs], wranglerConfig: generated.configs[0]?.config ?? {} }
			},
			writeOutcome: () => Promise.resolve(),
			cloudflareApi: fakeCloudflareApi(account),
		},
		reconcileSchema: () => Promise.resolve(),
	})({
		appId: 'demo',
		env: 'stage',
		domain: 'stage.example.com',
		cwd: REPO,
		configPath: 'fabrika.config.ts',
		secrets: {},
		vars: {},
		managedEnvironment: parseManagedEnvironment({}),
		locationHint: 'weur',
		...(run.traceSampling === undefined ? {} : { traceSampling: run.traceSampling }),
		approved: {
			kind: 'contract',
			contract: approved,
			contractDigest: contractDigest(approved),
			framework: run.framework ?? OBJECT_JURISDICTION_SINCE,
			checker: '0.9.1',
			...(run.setting === undefined ? {} : { dataJurisdiction: run.setting }),
			...(run.objects === undefined ? {} : { objectJurisdiction: run.objects }),
		},
		dryRun: false,
		signal: new AbortController().signal,
		log: (line) => logs.push(line),
	})
	const application = configs.find((generated) => generated.config.name === 'stage-demo')?.config
	const proxy = configs.find((generated) => generated.config.name === 'stage-demo-proxy')?.config
	return { result, logs, seen, configs, application, proxy, error: result.steps.find((step) => step.status === 'failed')?.error }
}

const FILES = 'r2_bucket:stage-demo-files'
const EVERY_STORE = ['d1_database:stage-demo-db', 'queue:stage-demo-dead', 'queue:stage-demo-queue', 'r2_bucket:stage-demo-uploads', FILES]
/** An account whose stores all exist, in no jurisdiction unless `jurisdictions` says so, recorded in the deploy's state. */
const existing = (jurisdictions: Readonly<Record<string, string>> = {}): FakeCloudflareAccount => ({
	d1: [{ uuid: 'other-of-the-name', name: 'stage-demo-db' }, { uuid: 'db-1', name: 'stage-demo-db' }],
	r2: ['stage-demo-files', 'stage-demo-uploads'],
	queues: [{ queue_name: 'stage-demo-queue' }, { queue_name: 'stage-demo-dead' }],
	jurisdictions,
	kv: {
		'demo-state': {
			stage: JSON.stringify({
				resources: {
					'd1_database:demo-db': { id: 'db-1', name: 'stage-demo-db' },
					'r2_bucket:demo-uploads': { name: 'stage-demo-uploads' },
					'queue:demo-queue': { id: 'q-stage-demo-queue', name: 'stage-demo-queue' },
					'queue:demo-dead': { id: 'q-stage-demo-dead', name: 'stage-demo-dead' },
				},
			}),
		},
	},
})
const inside = Object.fromEntries(EVERY_STORE.map((name) => [name, 'eu']))

describe('an installation without the setting', () => {
	test('asks for no jurisdiction, reads none and refuses nothing', async () => {
		const { result, application, proxy, seen, logs } = await deploy({ account: existing(), contract: serving, traceSampling: 0.5 })
		expect(result.status).toBe('succeeded')
		expect(JSON.stringify([application, proxy])).not.toContain('jurisdiction')
		expect(JSON.stringify(application?.vars)).not.toContain('JURISDICTION')
		expect(application?.vars?.['FABRIKA_APPLICATION_LOCATION_HINT']).toBe('weur')
		expect(application?.observability?.traces?.enabled).toBe(true)
		expect(seen.filter((url) => /d1\/database\/|\/queues\/|\/workflows\//.test(url))).toEqual([])
		expect(logs.join('\n')).not.toContain('jurisdiction')
	})
})

describe('a new application under `eu`', () => {
	test('gets every store, its objects and its container inside, and neither logs nor traces', async () => {
		const { result, application, proxy, logs } = await deploy({ setting: eu(), objects: 'eu', contract: serving, traceSampling: 0.5 })
		expect(result.steps.filter((step) => step.status === 'failed')).toEqual([])
		expect(application?.r2_buckets?.map((bucket) => [bucket.bucket_name, bucket.jurisdiction])).toEqual([
			['stage-demo-uploads', 'eu'],
			['stage-demo-files', 'eu'],
		])
		expect(application?.containers?.[0]?.constraints).toEqual({ jurisdiction: 'eu' })
		expect(application?.vars?.['FABRIKA_APPLICATION_JURISDICTION']).toBe('eu')
		expect(application?.vars?.['FABRIKA_APPLICATION_LOCATION_HINT']).toBeUndefined()
		for (const config of [application, proxy]) {
			expect(config?.observability).toEqual({ enabled: false, logs: { enabled: false }, traces: { enabled: false } })
		}
		expect(logs).toContain('  5 stores follow the data jurisdiction `eu`')
	})

	test('asks oblaka to create the database and the queues inside too', async () => {
		const worker = new Worker({ dir: '.', name: 'demo', main: 'x', compatibility_flags: [], bindings: { DB: new D1Database({ name: 'demo-db' }) } })
		const { configs, resources } = await generateWranglerConfigs(worker, 'stage')
		expect(() => assertHeldGeneration(configs, resources, { setting: eu(), now: new Date() })).toThrow(
			"d1_database:stage-demo-db does not follow this installation's data jurisdiction `eu`",
		)
	})
})

describe('a store that already exists', () => {
	test('deploys when it lies inside, by the id the state records', async () => {
		const { result, seen } = await deploy({ account: existing(inside), setting: eu(), objects: 'eu' })
		expect(result.status).toBe('succeeded')
		expect(seen.some((url) => url.endsWith('/d1/database/db-1'))).toBe(true)
	})

	for (const store of EVERY_STORE) {
		test(`refuses ${store} outside before anything is provisioned`, async () => {
			const { [store]: _outside, ...rest } = inside
			const { result, error, configs } = await deploy({ account: existing(rest), setting: eu(), objects: 'eu' })
			expect(result.status).toBe('failed')
			expect(error).toContain(`${store} is in no jurisdiction, and this installation keeps its data in \`eu\``)
			expect(configs).toEqual([])
		})
	}

	test('is the one bound, not another of its name', async () => {
		const { 'd1_database:stage-demo-db': _database, ...stores } = inside
		const account = existing({ ...stores, 'd1_database:other-of-the-name': 'eu' })
		expect((await deploy({ account, setting: eu(), objects: 'eu' })).error).toContain('d1_database:stage-demo-db is in no')
		// A bucket inside would hide the data of the old one outside.
		const { [FILES]: _files, ...rest } = inside
		const twins = { ...existing(rest), r2Twins: ['stage-demo-files'] }
		expect((await deploy({ account: twins, setting: eu(), objects: 'eu' })).error).toContain(`${FILES} is in no jurisdiction`)
	})

	test('in another jurisdiction is outside too, and every one is named at once', async () => {
		const { error } = await deploy({
			account: existing({ ...inside, [FILES]: 'us', 'queue:stage-demo-dead': 'us' }),
			setting: eu(),
			objects: 'eu',
		})
		expect(error).toContain(`${FILES} is in the jurisdiction \`us\``)
		expect(error).toContain('queue:stage-demo-dead is in the jurisdiction `us`')
	})

	test('a workflow is held too, on a release whose Worker may still declare one', async () => {
		const run = {
			setting: eu(exception('durable_object:demo@stage')),
			framework: '0.8.0',
			bindings: () => ({ FLOW: new Workflow({ name: 'demo-flow', className: 'Flow' }) }),
		}
		const created = await deploy(run)
		expect(created.result.status).toBe('succeeded')
		expect(created.application?.workflows).toMatchObject([{ name: 'stage-demo-flow', jurisdiction: 'eu' }])
		const outside = await deploy({ ...run, account: { workflows: ['stage-demo-flow'] } })
		expect(outside.error).toContain('workflow:stage-demo-flow is in no jurisdiction')
	})

	test('a read that fails refuses the deploy', async () => {
		const account = existing(inside)
		// The state records a database the account no longer answers.
		const { error, configs } = await deploy({ account: { ...account, d1: [] }, setting: eu(), objects: 'eu' })
		expect(error).toContain('reading where d1_database:stage-demo-db lies')
		expect(configs).toEqual([])
	})

	test('a queue named only as a dead-letter queue is held too, and must exist', async () => {
		const bindings = () => ({ QUEUE: new Queue({ name: 'demo-queue', consumer: { deadLetterQueue: 'stage-demo-raw' } }) })
		const missing = await deploy({ setting: eu(), objects: 'eu', bindings })
		expect(missing.error).toContain('the queue `stage-demo-raw` does not exist, and wrangler would create it outside')
		const outside = await deploy({ account: { queues: [{ queue_name: 'stage-demo-raw' }] }, setting: eu(), objects: 'eu', bindings })
		expect(outside.error).toContain('queue:stage-demo-raw is in no jurisdiction')
	})
})

describe('an exception', () => {
	const { [FILES]: _files, ...rest } = inside

	test('in force keeps an old bucket bound where it lies, and the log says why', async () => {
		const { result, application, logs } = await deploy({ account: existing(rest), setting: eu(exception(FILES)), objects: 'eu' })
		expect(result.status).toBe('succeeded')
		expect(result.notices).toBeUndefined()
		expect(application?.r2_buckets?.map((bucket) => [bucket.bucket_name, bucket.jurisdiction])).toEqual([
			['stage-demo-uploads', 'eu'],
			['stage-demo-files', undefined],
		])
		expect(logs.find((line) => line.includes(FILES))).toContain('moves in January (an operator)')
	})

	test('that ends within 30 days is a notice at the end of the run as well', async () => {
		const { result } = await deploy({ account: existing(rest), setting: eu(exception(FILES, dayIn(10))), objects: 'eu' })
		expect(result.status).toBe('succeeded')
		expect(result.notices?.[0]).toContain(`Allowed until ${dayIn(10)}`)
	})

	test('that ended refuses the deploy', async () => {
		const { result, error, configs } = await deploy({ account: existing(rest), setting: eu(exception(FILES, dayIn(-1))), objects: 'eu' })
		expect(result.status).toBe('failed')
		expect(error).toContain(`Its exception ended on ${dayIn(-1)}`)
		expect(configs).toEqual([])
	})

	test('never creates a store outside, and is refused once the store lies inside', async () => {
		const absent = await deploy({ setting: eu(exception(FILES)), objects: 'eu' })
		expect(absent.error).toContain(`${FILES} has an exception from the data jurisdiction and does not exist`)
		const moved = await deploy({ account: existing(inside), setting: eu(exception(FILES)), objects: 'eu' })
		expect(moved.error).toContain(`${FILES} has an exception from the data jurisdiction and lies in \`eu\``)
	})

	test('is what a KV namespace needs, which has no jurisdiction', async () => {
		const bindings = () => ({ CACHE: new KVNamespace({ name: 'demo-cache' }) })
		await expect(deploy({ setting: eu(), objects: 'eu', bindings })).rejects.toThrow('kv_namespace:stage-demo-cache is in no jurisdiction')
		const allowed = await deploy({ setting: eu(exception('kv_namespace:stage-demo-cache')), objects: 'eu', bindings })
		expect(allowed.result.status).toBe('succeeded')
	})

	test('for the logs turns them on, and never the traces', async () => {
		const { application, proxy } = await deploy({ setting: eu(exception('workers-logs')), objects: 'eu', traceSampling: 1 })
		expect(application?.observability).toMatchObject({ enabled: true, logs: { enabled: true }, traces: { enabled: false } })
		expect(proxy?.observability).toMatchObject({ logs: { enabled: true, invocation_logs: false }, traces: { enabled: false } })
		const ended = await deploy({ setting: eu(exception('workers-logs', dayIn(-1))), objects: 'eu' })
		expect(ended.application?.observability?.enabled).toBe(false)
	})
})

describe("the environment's objects", () => {
	const OBJECTS = 'durable_object:demo@stage'

	test('recorded in none are outside, and need an exception', async () => {
		await expect(deploy({ setting: eu() })).rejects.toThrow(`${OBJECTS} is in no jurisdiction`)
		await expect(deploy({ setting: eu(exception(OBJECTS, dayIn(-1))) })).rejects.toThrow('Its exception ended')
		const { result, application } = await deploy({ setting: eu(exception(OBJECTS)) })
		expect(result.status).toBe('succeeded')
		expect(application?.vars?.['FABRIKA_APPLICATION_JURISDICTION']).toBeUndefined()
		expect(application?.vars?.['FABRIKA_APPLICATION_LOCATION_HINT']).toBe('weur')
	})

	test('keep running on an older framework under an exception', async () => {
		const { result } = await deploy({ setting: eu(exception(OBJECTS)), framework: '0.9.0-dev.112' })
		expect(result.status).toBe('succeeded')
	})

	test('recorded in `eu` refuse a framework that would open others, with the setting on, excepted or ended', async () => {
		for (const setting of [eu(), eu(exception(OBJECTS)), undefined]) {
			const run = { objects: 'eu' as const, framework: '0.9.0-dev.112', ...(setting === undefined ? {} : { setting }) }
			await expect(deploy(run)).rejects.toThrow(`@fabrika/app 0.9.0-dev.112 cannot reach them there; upgrade it to ${OBJECT_JURISDICTION_SINCE}`)
		}
	})

	test('stay in `eu` with their files bucket after the setting ended', async () => {
		const { result, application } = await deploy({ objects: 'eu' })
		expect(result.status).toBe('succeeded')
		expect(application?.vars?.['FABRIKA_APPLICATION_JURISDICTION']).toBe('eu')
		expect(application?.r2_buckets?.map((bucket) => [bucket.bucket_name, bucket.jurisdiction])).toEqual([
			['stage-demo-uploads', undefined],
			['stage-demo-files', 'eu'],
		])
	})

	test('of an application on Postgres need an exception for its database, whose place Fabrika cannot read', () => {
		const input = { self: { app: 'demo', env: 'stage' }, recorded: 'eu' as const, release: OBJECT_JURISDICTION_SINCE, postgres: true }
		expect(() => assertObjectJurisdiction({ ...input, guard: { setting: eu(), now: new Date() } })).toThrow('postgres:demo@stage is in no jurisdiction')
		const setting = eu(exception('postgres:demo@stage'))
		expect(assertObjectJurisdiction({ ...input, guard: { setting, now: new Date() } }).lines).toHaveLength(1)
	})
})
