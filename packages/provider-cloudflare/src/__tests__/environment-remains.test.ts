import { CLOUDFLARE_APPLICATION_CLASS } from '@fabrika/app/build'
import type { ProviderEnvironment } from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import { cloudflareArtifact, cloudflareArtifactCodec, cloudflareStoredTargetCodec, createCloudflareControlProvider } from '..'
import type { CloudflareApiFetch } from '../worker-secrets'
import { type FakeCloudflareAccount, fakeCloudflareApi } from './helpers/cloudflare-api'

const ISSUER = 'https://iam.example.com'
/** What a populated account holds of other applications and environments, none of it `crm` in `prod`. */
const NEIGHBOURS: FakeCloudflareAccount = {
	workers: { 'prod-crm-api': ISSUER, 'stage-crm': ISSUER, 'prod-crmx': ISSUER },
	namespaces: [
		{ id: 'n1', script: 'prod-crm-api', class: 'FabrikaApplication' },
		{ id: 'n2', script: 'stage-crm', class: 'FabrikaApplication' },
		{ id: 'n3', script: 'prod-crmx', class: 'FabrikaApplication' },
	],
	r2: ['prod-crm-api-files', 'stage-crm-files', 'x-prod-crm-files'],
	d1: [{ uuid: 'd1', name: 'stage-crm' }],
	kv: { 'crm-state': { stage: JSON.stringify({ resources: { 'worker:crm': { id: 'w1' } } }), prod: JSON.stringify({ resources: {} }) } },
	queues: [{ queue_name: 'stage-crm-jobs' }],
}

const environment = (stateNamespace?: string): ProviderEnvironment => ({
	appId: 'crm',
	env: 'prod',
	domain: 'crm.example.com',
	target: { provider: 'cloudflare', version: 1, payload: cloudflareStoredTargetCodec.encode(stateNamespace === undefined ? {} : { stateNamespace }) },
	artifact: { provider: 'cloudflare', version: 1, payload: cloudflareArtifactCodec.encode(cloudflareArtifact()) },
})

interface Asked {
	readonly fetch?: CloudflareApiFetch
	readonly namePrefix?: string
	readonly stateNamespace?: string
	readonly signal?: AbortSignal
	readonly installationApps?: () => Promise<{ app: string; env: string }[]>
}

/** What the control provider says the account holds of `crm` in `prod`. */
async function remains(account: FakeCloudflareAccount, asked: Asked = {}): Promise<string | null> {
	const provider = createCloudflareControlProvider({
		accountId: 'account',
		apiToken: 'token',
		runnerKey: 'key',
		...(asked.namePrefix === undefined ? {} : { namePrefix: asked.namePrefix }),
		installationApps: asked.installationApps
			?? (() =>
				Promise.resolve([{ app: 'crm', env: 'prod' }, { app: 'crm', env: 'stage' }, { app: 'crm-api', env: 'prod' }, { app: 'crmx', env: 'prod' }])),
		resolveSource: () => Promise.reject(new Error('not asked')),
		prepareClone: () => Promise.reject(new Error('not asked')),
		startRun: () => Promise.reject(new Error('not asked')),
		cancelRun: () => Promise.resolve(),
		cloudflareFetch: asked.fetch ?? fakeCloudflareApi(account),
	})
	if (provider.environmentRemains === undefined) throw new Error('the Cloudflare provider has the check')
	return provider.environmentRemains({ environment: environment(asked.stateNamespace), signal: asked.signal ?? new AbortController().signal })
}

describe('what a Cloudflare account holds of an environment', () => {
	test('nothing, in an empty account and beside other applications and environments', async () => {
		expect(await remains({})).toBeNull()
		expect(await remains(NEIGHBOURS)).toBeNull()
	})

	const found: [string, FakeCloudflareAccount, string][] = [
		['its Worker, whoever owns it', { workers: { 'prod-crm': null } }, 'the Worker `prod-crm`'],
		['its proxy', { workers: { 'prod-crm-proxy': ISSUER } }, 'the Worker `prod-crm-proxy`'],
		[
			'a resource its deploy state records under a name outside its own',
			{ kv: { 'crm-state': { prod: JSON.stringify({ resources: { 'd1_database:notes': { id: 'd1' } } }) } } },
			'a record of `d1_database:notes` in the deploy state `crm-state`',
		],
		[
			'a Durable Object namespace of a Worker under its name',
			{ namespaces: [{ id: 'n', script: 'prod-crm-app', class: 'FabrikaApplication' }] },
			'a Durable Object namespace of the Worker `prod-crm-app`',
		],
		['its files bucket', { r2: ['prod-crm-files'] }, 'the R2 bucket `prod-crm-files`'],
		['a relocated files bucket', { r2: ['prod-crm-files-weur'] }, 'the R2 bucket `prod-crm-files-weur`'],
		['a D1 database', { d1: [{ uuid: 'd', name: 'prod-crm' }] }, 'the D1 database `prod-crm`'],
		['a KV namespace', { kv: { 'prod-crm-cache': {} } }, 'the KV namespace `prod-crm-cache`'],
		['a queue', { queues: [{ queue_name: 'prod-crm-jobs' }] }, 'the queue `prod-crm-jobs`'],
		['a bucket past the first page', { r2: ['x-prod-crm-1', 'x-prod-crm-2', 'prod-crm-files'], r2PerPage: 1 }, 'the R2 bucket `prod-crm-files`'],
		['its Hyperdrive config', { hyperdrive: [{ id: 'a'.repeat(32), name: 'prod-crm-database' }] }, 'the Hyperdrive config `prod-crm-database`'],
	]
	for (const [name, account, expected] of found) {
		test(name, async () => {
			expect(await remains(account)).toBe(expected)
		})
	}

	describe('an application database this deploy could take over under a Worker name its config authors', () => {
		const namespaces = [{ id: 'n', script: 'prod-website', class: CLOUDFLARE_APPLICATION_CLASS }]
		const website =
			'the application database of the Worker `prod-website`, which another application may use: this deploy could run on it if its config names that Worker'

		test('is found when its application was deleted, and when it is still registered under another id', async () => {
			const account = { workers: { 'prod-website': ISSUER, 'prod-old-proxy': ISSUER }, namespaces }
			for (const others of [[], [{ app: 'old', env: 'prod' }]]) {
				const installationApps = () => Promise.resolve([{ app: 'crm', env: 'prod' }, ...others])
				expect(await remains(account, { installationApps })).toBe(website)
			}
		})

		test('is not one of another environment, of a registered application of that name, or of another class', async () => {
			expect(await remains({ namespaces: [{ id: 'n', script: 'stage-website', class: CLOUDFLARE_APPLICATION_CLASS }] })).toBeNull()
			expect(await remains({ namespaces }, { installationApps: () => Promise.resolve([{ app: 'website', env: 'prod' }]) })).toBeNull()
			expect(await remains({ namespaces: [{ id: 'n', script: 'prod-website', class: 'Counter' }] })).toBeNull()
		})
	})

	test('the names of an application that is no longer registered count, since nothing says whose they are', async () => {
		const installationApps = () => Promise.resolve([{ app: 'crm', env: 'prod' }])
		expect(await remains({ r2: ['prod-crm-api-files'] }, { installationApps })).toBe('the R2 bucket `prod-crm-api-files`')
	})

	test("the installation's name prefix and a custom deploy state are read, and the default state beside it", async () => {
		const recorded = JSON.stringify({ resources: { 'worker:crm': { id: 'w' } } })
		expect(await remains({ workers: { 'prod-crm': ISSUER } }, { namePrefix: 'stg-' })).toBeNull()
		expect(await remains({ workers: { 'stg-prod-crm': ISSUER } }, { namePrefix: 'stg-' })).toBe('the Worker `stg-prod-crm`')
		for (const title of ['stg-custom', 'stg-crm-state']) {
			expect(await remains({ kv: { [title]: { 'stg-prod': recorded } } }, { namePrefix: 'stg-', stateNamespace: 'custom' }))
				.toBe(`a record of \`worker:crm\` in the deploy state \`${title}\``)
		}
	})

	const reads = ['/settings', '/storage/kv/namespaces', '/durable_objects/namespaces', '/r2/buckets', '/d1/database', '/queues']
	const failures: [string, () => Response][] = [
		['a 404 of another cause', () => Response.json({ success: false, errors: [{ code: 7003, message: 'no route' }], result: null }, { status: 404 })],
		['a success without a result', () => Response.json({ success: true, errors: [], result: null })],
		['a refusal', () => Response.json({ success: false, errors: [{ code: 10000, message: 'Authentication error' }], result: null }, { status: 403 })],
		['a server error', () => new Response('upstream', { status: 502 })],
		['another shape', () => Response.json({ success: true, errors: [], result: { items: 1 } })],
	]
	for (const path of reads) {
		for (const [name, response] of failures) {
			test(`${name} of ${path} is no answer`, async () => {
				const api = fakeCloudflareApi({})
				const fetch: CloudflareApiFetch = (url, init) => new URL(url).pathname.endsWith(path) ? Promise.resolve(response()) : api(url, init)
				await expect(remains({}, { fetch })).rejects.toThrow('cloudflare: ')
			})
		}
	}

	test('its Hyperdrive config is its own beside an application named `<app>-database`, whose config is not', async () => {
		// `crm-database` in `prod` holds the names under `prod-crm-database`, which is also `crm`'s config name; its own
		// config is `prod-crm-database-database`. A config is the environment's by its exact name, not by prefix.
		const installationApps = () => Promise.resolve([{ app: 'crm', env: 'prod' }, { app: 'crm-database', env: 'prod' }])
		expect(await remains({ hyperdrive: [{ id: 'a'.repeat(32), name: 'prod-crm-database' }] }, { installationApps })).toBe(
			'the Hyperdrive config `prod-crm-database`',
		)
		expect(await remains({ hyperdrive: [{ id: 'a'.repeat(32), name: 'prod-crm-database-database' }] }, { installationApps })).toBeNull()
		// Without the neighbour registered too, a config under the prefix that is not the environment's own name is not its.
		expect(await remains({ hyperdrive: [{ id: 'a'.repeat(32), name: 'prod-crm-api-database' }] })).toBeNull()
	})

	test("another environment's Hyperdrive config is not this one's, and a token without Hyperdrive permission reads none", async () => {
		expect(await remains({ hyperdrive: [{ id: 'a'.repeat(32), name: 'stage-crm-database' }] })).toBeNull()
		expect(await remains({ hyperdriveRefused: true })).toBeNull()
		expect(await remains({ hyperdriveRefused: true, r2: ['prod-crm-files'] })).toBe('the R2 bucket `prod-crm-files`')
	})

	for (const [name, response] of failures.filter(([failure]) => failure !== 'a refusal')) {
		test(`${name} of the Hyperdrive configs is no answer`, async () => {
			const api = fakeCloudflareApi({})
			const fetch: CloudflareApiFetch = (url, init) =>
				new URL(url).pathname.endsWith('/hyperdrive/configs') ? Promise.resolve(response()) : api(url, init)
			await expect(remains({}, { fetch })).rejects.toThrow('cloudflare: ')
		})
	}

	const cutShort: [string, string, () => Response][] = [
		[
			'buckets that fill the page the answer states, with no cursor',
			'/r2/buckets',
			() =>
				Response.json({ success: true, errors: [], result: { buckets: [{ name: 'x-prod-crm-files' }] }, result_info: { per_page: 1, total_count: 2 } }),
		],
		[
			'an empty list that counts another page',
			'/durable_objects/namespaces',
			() => Response.json({ success: true, errors: [], result: [], result_info: { page: 1, per_page: 100, total_count: 0, total_pages: 2 } }),
		],
	]
	for (const [name, path, response] of cutShort) {
		test(`${name} are no answer`, async () => {
			const api = fakeCloudflareApi({})
			const fetch: CloudflareApiFetch = (url, init) => new URL(url).pathname.endsWith(path) ? Promise.resolve(response()) : api(url, init)
			await expect(remains({}, { fetch })).rejects.toThrow('cloudflare: ')
		})
	}

	test('a namespace the account names no Worker for counts by its own name, and does not disturb the rest', async () => {
		const answering = (item: Record<string, unknown>): CloudflareApiFetch => {
			const api = fakeCloudflareApi({})
			return (url, init) =>
				new URL(url).pathname.endsWith('/durable_objects/namespaces')
					? Promise.resolve(Response.json({ success: true, errors: [], result: [item] }))
					: api(url, init)
		}
		expect(await remains({}, { fetch: answering({ id: 'n', name: 'stage-x_Counter', script: null, class: 'Counter' }) })).toBeNull()
		expect(await remains({}, { fetch: answering({ id: 'n', name: 'prod-crm_FabrikaApplication', script: null }) }))
			.toContain('the application database of the Worker `prod-crm_FabrikaApplication`')
	})

	test('a registry that cannot be read and an aborted check are no answer', async () => {
		await expect(remains({}, { installationApps: () => Promise.reject(new Error('registry down')) })).rejects.toThrow('registry down')
		const api = fakeCloudflareApi({})
		const fetch: CloudflareApiFetch = (url, init) => {
			init.signal?.throwIfAborted()
			return api(url, init)
		}
		await expect(remains({}, { fetch, signal: AbortSignal.abort(new Error('timed out')) })).rejects.toThrow('timed out')
	})
})
