// Fabrika's own components on an installation with a data jurisdiction (ADR-0113), through the real deployer over a double of
// Cloudflare's API. The component holds every kind of storage the platform uses, behind a proxy as Control and Operations are.

import { describe, expect, test } from 'bun:test'
import { Container, D1Database, type GeneratedConfig, Queue, R2Bucket, Worker } from 'oblaka-iac'
import { createCloudflareDeployer, defineApp, generateWranglerConfigs } from '..'
import type { DataJurisdictionSetting, JurisdictionException } from '../data-jurisdiction'
import { type FakeCloudflareAccount, fakeCloudflareApi } from './helpers/cloudflare-api'

const dayIn = (days: number): string => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10)
const exception = (resource: string, until = dayIn(200)): JurisdictionException => ({
	resource,
	reason: 'older than the setting',
	by: 'an operator',
	until,
})
const eu = (...exceptions: JurisdictionException[]): DataJurisdictionSetting => ({ jurisdiction: 'eu', exceptions })

/** Writes a field of its own into its entry, as the runner's container does. */
class SizedContainer extends Container {
	override configureBinding(args: Parameters<Container['configureBinding']>[0]): ReturnType<Container['configureBinding']> {
		const config = super.configureBinding(args)
		return { ...config, containers: (config.containers ?? []).map((entry) => ({ ...entry, instance_type: 'standard-4' })) }
	}
}

interface Run {
	readonly setting?: DataJurisdictionSetting
	readonly account?: FakeCloudflareAccount
	readonly mail?: string
	readonly dryRun?: boolean
	readonly platformResources?: 'refuse'
}

const deploy = async ({ setting, account, mail = 'none', dryRun = false, platformResources }: Run) => {
	const logs: string[] = []
	const seen: string[] = []
	let configs: readonly GeneratedConfig[] = []
	const child = () =>
		new Worker({
			dir: '.',
			name: 'platform',
			main: 'worker.ts',
			compatibility_flags: [],
			observability: { enabled: true, traces: { enabled: true } },
			vars: { FABRIKA_EMAIL_PROVIDER: mail },
			bindings: {
				DB: new D1Database({ name: 'platform', migrationsDir: './migrations', locationHint: 'weur' }),
				LOGS: new R2Bucket({ name: 'platform-logs' }),
				JOBS: new Queue({ name: 'platform-jobs', binding: 'both', consumer: { deadLetterQueue: 'prod-platform-dead' } }),
				DEAD: new Queue({ name: 'platform-dead', binding: 'consumer', consumer: {} }),
				RUNNER: new SizedContainer({ name: 'platform-runner', className: 'Runner', image: './Dockerfile', maxInstances: 3, instanceType: 'basic' }),
			},
		})
	const result = await createCloudflareDeployer({
		accountId: 'acc-1',
		apiToken: 'tok-1',
		platformResources: platformResources ?? 'allow',
		...(setting === undefined ? {} : { dataJurisdiction: setting }),
		collaborators: {
			loadConfig: () =>
				Promise.resolve({
					config: defineApp({
						id: 'platform',
						resources: () =>
							new Worker({
								dir: '.',
								name: 'platform-proxy',
								main: 'proxy.ts',
								compatibility_flags: [],
								observability: { enabled: true },
								bindings: { APP: child() },
							}),
					}),
					cwd: '/tmp',
				}),
			readContract: () => Promise.resolve(null),
			runCommand: (spec) => Promise.resolve({ exitCode: 0, stdout: spec.args[0] === 'secret' ? '[]' : '', stderr: '' }),
			provision: async (input) => {
				if (input.definition === undefined) throw new Error('nothing to provision')
				configs = (await generateWranglerConfigs(input.definition, input.env)).configs
				return { wranglerConfigs: [...configs], wranglerConfig: configs[0]?.config ?? {} }
			},
			writeOutcome: () => Promise.resolve(),
			cloudflareApi: fakeCloudflareApi({ ...account, seen }),
		},
	})({
		appId: 'platform',
		env: 'prod',
		cwd: '/tmp',
		configPath: 'fabrika.config.ts',
		secrets: {},
		vars: {},
		managedEnvironment: {},
		dryRun,
		signal: new AbortController().signal,
		log: (line) => logs.push(line),
	})
	const named = (name: string) => configs.find(({ config }) => config.name === name)?.config
	return {
		result,
		logs,
		seen,
		component: named('prod-platform'),
		proxy: named('prod-platform-proxy'),
		error: result.steps.find((step) => step.error)?.error,
	}
}

const STORES = ['d1_database:prod-platform', 'r2_bucket:prod-platform-logs', 'queue:prod-platform-jobs', 'queue:prod-platform-dead']
const existing = (outside?: string): FakeCloudflareAccount => ({
	d1: [{ uuid: 'db-1', name: 'prod-platform' }],
	r2: ['prod-platform-logs'],
	queues: [{ queue_name: 'prod-platform-jobs' }, { queue_name: 'prod-platform-dead' }],
	jurisdictions: Object.fromEntries(STORES.filter((name) => name !== outside).map((name) => [name, 'eu'])),
})

const MARK = { type: 'plain_text', name: 'FABRIKA_DATA_JURISDICTION', text: 'eu' }

describe('an installation without the file', () => {
	test('deploys a component as before', async () => {
		const { result, component, proxy, logs } = await deploy({ mail: 'resend', account: existing('r2_bucket:prod-platform-logs') })
		expect(result.status).toBe('succeeded')
		expect(JSON.stringify([component, proxy, logs]).toLowerCase()).not.toContain('jurisdiction')
		expect(component?.observability).toEqual({ enabled: true, traces: { enabled: true } })
	})

	test.each([
		['prod-platform', 'eu'],
		['prod-platform-proxy', 'eu'],
		['prod-platform', 'none'],
	])('refuses to replace %s once it was deployed with one that stated %s', async (script, text) => {
		const account = { workers: { [script]: null }, workerBindings: { [script]: [{ ...MARK, text }] } }
		const { result, component, error } = await deploy({ account })
		expect(result.status).toBe('failed')
		expect(component).toBeUndefined()
		expect(error).toContain(`the Worker ${script} was deployed with a data-jurisdiction.json, and this stage found none`)
	})

	test('an explicit null ends it, and both Workers say so', async () => {
		const account = { workers: { 'prod-platform': null }, workerBindings: { 'prod-platform': [MARK] } }
		const { result, component, proxy } = await deploy({ account, setting: { jurisdiction: null, exceptions: [] } })
		expect(result.status).toBe('succeeded')
		expect([component, proxy].map((config) => config?.vars?.['FABRIKA_DATA_JURISDICTION'])).toEqual(['none', 'none'])
		expect(component?.r2_buckets?.map((bucket) => bucket.jurisdiction)).toEqual([undefined])
	})
})

describe('a component under `eu`', () => {
	test('gets every store and its container inside, neither logs nor traces, and the mark on both Workers', async () => {
		const { result, component, proxy, logs } = await deploy({ setting: eu() })
		expect(result.status).toBe('succeeded')
		expect(component?.r2_buckets?.map((bucket) => bucket.jurisdiction)).toEqual(['eu'])
		expect(component?.containers?.map((entry) => [entry.instance_type, entry.constraints])).toEqual([['standard-4', { jurisdiction: 'eu' }]])
		for (const config of [component, proxy]) {
			expect(config?.vars?.['FABRIKA_DATA_JURISDICTION']).toBe('eu')
			expect(config?.observability).toEqual({ enabled: false, logs: { enabled: false }, traces: { enabled: false } })
		}
		expect(logs.join('\n')).toContain('4 stores follow the data jurisdiction `eu`')
	})

	test.each(STORES)('refuses %s outside, before anything is created, and allows it under an exception in force', async (resource) => {
		const refused = await deploy({ setting: eu(), account: existing(resource) })
		expect(refused.result.status).toBe('failed')
		expect(refused.component).toBeUndefined()
		expect(refused.error).toContain(`${resource} is in no jurisdiction`)
		const ended = await deploy({ setting: eu(exception(resource, dayIn(-1))), account: existing(resource) })
		expect(ended.error).toContain(`Its exception ended on ${dayIn(-1)}`)
		const allowed = await deploy({ setting: eu(exception(resource)), account: existing(resource) })
		expect(allowed.result.status).toBe('succeeded')
	})

	test('a container that exists stays as it is under an exception, and one that does not is refused', async () => {
		const setting = eu(exception('container:prod-platform-runner'))
		const containers = [{ id: 'c-1', name: 'prod-platform-runner', namespace: 'ns-1' }]
		expect((await deploy({ setting, account: { containers } })).component?.containers?.[0]?.constraints).toBeUndefined()
		expect((await deploy({ setting })).error).toContain('container:prod-platform-runner has an exception from the data jurisdiction and does not exist')
	})

	test('refuses a mail provider without an exception in force', async () => {
		await expect(deploy({ setting: eu(), mail: 'resend' })).rejects.toThrow('email:resend is in no jurisdiction')
		await expect(deploy({ setting: eu(exception('email:resend', dayIn(-1))), mail: 'resend' })).rejects.toThrow('Its exception ended')
		const allowed = await deploy({ setting: eu(exception('email:resend', dayIn(10))), mail: 'resend' })
		expect(allowed.result.status).toBe('succeeded')
		expect(allowed.result.notices?.join()).toContain('email:resend')
	})

	test('keeps its logs, and still no traces, under the exception for them', async () => {
		const { component } = await deploy({ setting: eu(exception('workers-logs')) })
		expect(component?.observability).toEqual({ enabled: true, traces: { enabled: false } })
		const ended = await deploy({ setting: eu(exception('workers-logs', dayIn(-1))) })
		expect(ended.result.status).toBe('succeeded')
		expect(ended.component?.observability).toEqual({ enabled: true, traces: { enabled: false } })
		expect(ended.result.notices?.join()).toContain('workers-logs')
	})

	test('a dry run reads nothing and says what it would check', async () => {
		const { logs, seen } = await deploy({ setting: eu(), dryRun: true })
		expect(seen).toEqual([])
		expect(logs.join('\n')).toContain('would check that every store it binds lies in `eu`')
	})

	test('an application deploy takes no setting of its own', async () => {
		await expect(deploy({ setting: eu(), platformResources: 'refuse' })).rejects.toThrow('an application gets the data jurisdiction from Control')
	})
})
