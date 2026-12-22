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
			?? (() => Promise.resolve([{ app: 'crm', env: 'prod' }, { app: 'crm', env: 'stage' }, { app: 'crm-api', env: 'prod' }])),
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
	]
	for (const [name, account, expected] of found) {
		test(name, async () => {
			expect(await remains(account)).toBe(expected)
		})
	}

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
		['a refusal', () => Response.json({ success: false, errors: [{ code: 10000, message: 'Authentication error' }], result: null }, { status: 403 })],
		['a server error', () => new Response('upstream', { status: 502 })],
		['another shape', () => Response.json({ success: true, errors: [], result: { items: 1 } })],
	]
	for (const path of reads) {
		for (const [name, response] of failures) {
			// A Worker's settings are not read further than whether they answer.
			if (path === '/settings' && name === 'another shape') continue
			test(`${name} of ${path} is no answer`, async () => {
				const api = fakeCloudflareApi({})
				const fetch: CloudflareApiFetch = (url, init) => new URL(url).pathname.endsWith(path) ? Promise.resolve(response()) : api(url, init)
				await expect(remains({}, { fetch })).rejects.toThrow('cloudflare: ')
			})
		}
	}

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
