import type { ProviderDataJurisdictionReport } from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import { createCloudflareControlProvider } from '..'
import type { DataJurisdictionSetting } from '../data-jurisdiction'
import type { CloudflareApiFetch } from '../worker-secrets'
import { type FakeCloudflareAccount, fakeCloudflareApi } from './helpers/cloudflare-api'

const NOW = new Date('2026-12-26T12:00:00Z')
const signal = new AbortController().signal
const APPS = [{ app: 'notes', env: 'prod' }, { app: 'notes-admin', env: 'prod' }]

const provider = (account: FakeCloudflareAccount, setting?: DataJurisdictionSetting, fetch?: CloudflareApiFetch) => {
	const { dataJurisdiction } = createCloudflareControlProvider({
		accountId: 'account',
		apiToken: 'token',
		runnerKey: 'key',
		iamService: 'prod-fabrika-iam',
		...(setting === undefined ? {} : { dataJurisdiction: setting }),
		installationApps: () => Promise.resolve(APPS),
		resolveSource: () => Promise.reject(new Error('not asked')),
		prepareClone: () => Promise.reject(new Error('not asked')),
		startRun: () => Promise.reject(new Error('not asked')),
		cancelRun: () => Promise.resolve(),
		cloudflareFetch: fetch ?? fakeCloudflareApi(account),
	})
	if (dataJurisdiction === undefined) throw new Error('the Cloudflare provider has the report')
	return dataJurisdiction
}

const exception = (resource: string, until = '2027-06-30') => ({ resource, reason: 'not moved yet', by: 'Ann', until })
const eu = (...exceptions: ReturnType<typeof exception>[]): DataJurisdictionSetting => ({ jurisdiction: 'eu', exceptions })

const ACCOUNT: FakeCloudflareAccount = {
	workers: { 'prod-notes': null, 'prod-notes-proxy': null },
	workerBindings: {
		'prod-notes-proxy': [{ type: 'service', name: 'APP', service: 'prod-notes' }],
		'prod-notes': [
			{ type: 'durable_object_namespace', name: 'FABRIKA_APPLICATION', class_name: 'FabrikaApplication' },
			{ type: 'plain_text', name: 'FABRIKA_APPLICATION_JURISDICTION', text: 'eu' },
			{ type: 'r2_bucket', name: 'FILES', bucket_name: 'prod-notes-files-eu' },
			{ type: 'r2_bucket', name: 'SHARED', bucket_name: 'shared-assets' },
			{ type: 'workflow', name: 'FLOW', workflow_name: 'prod-notes-flow' },
		],
	},
	workflows: ['prod-notes-flow'],
	d1: [{ uuid: 'db-1', name: 'prod-fabrika-control' }, { uuid: 'db-2', name: 'someone-else' }],
	r2: ['prod-notes-files', 'prod-notes-files-eu', 'prod-notes-admin-files', 'prod-fabrika-run-logs', 'shared-assets', 'unrelated'],
	queues: [{ queue_name: 'prod-fabrika-operations-ingest-dlq' }],
	kv: { 'prod-notes-cache': {} },
	jurisdictions: {
		'd1_database:prod-fabrika-control': 'eu',
		'r2_bucket:prod-notes-files-eu': 'eu',
		'queue:prod-fabrika-operations-ingest-dlq': 'eu',
	},
}

/** Each resource as `<app@env> <place> <judgement>`. */
const placed = ({ resources }: ProviderDataJurisdictionReport): Record<string, string> =>
	Object.fromEntries(resources.map(({ resource, environment, place, judgement }) => [
		resource,
		[
			environment === null ? 'installation' : `${environment.app}@${environment.env}`,
			place.state === 'unreadable' ? 'unreadable' : place.jurisdiction ?? 'none',
			judgement ?? '-',
		].join(' '),
	]))

describe('where the data of an installation lies', () => {
	test('names every store under its names or bound by a Worker, and what the setting makes of it', async () => {
		const report = await provider(ACCOUNT, eu(exception('r2_bucket:prod-notes-files'))).read({ now: NOW, signal })
		expect(report.jurisdiction).toBe('eu')
		expect(placed(report)).toEqual({
			'd1_database:prod-fabrika-control': 'installation eu held',
			'r2_bucket:prod-fabrika-run-logs': 'installation none refused',
			'queue:prod-fabrika-operations-ingest-dlq': 'installation eu held',
			'r2_bucket:prod-notes-files': 'notes@prod none excepted',
			'r2_bucket:prod-notes-files-eu': 'notes@prod eu held',
			'r2_bucket:prod-notes-admin-files': 'notes-admin@prod none refused',
			'r2_bucket:shared-assets': 'notes@prod none refused',
			'kv_namespace:prod-notes-cache': 'notes@prod none refused',
			'workflow:prod-notes-flow': 'notes@prod none refused',
			'durable_object:notes@prod': 'notes@prod eu held',
		})
	})

	test('says where things lie on an installation without the setting, and judges nothing', async () => {
		const report = await provider(ACCOUNT).read({ now: NOW, signal })
		expect([report.jurisdiction, report.exceptions]).toEqual([null, []])
		expect(placed(report)).toMatchObject({ 'r2_bucket:prod-notes-files': 'notes@prod none -', 'r2_bucket:prod-notes-files-eu': 'notes@prod eu -' })
	})

	test('a bucket of one name in two jurisdictions counts as outside', async () => {
		const report = await provider({ ...ACCOUNT, r2Twins: ['prod-notes-files'] }, eu()).read({ now: NOW, signal })
		expect(placed(report)['r2_bucket:prod-notes-files']).toBe('notes@prod none refused')
	})

	test('a queue the Worker only consumes or dead-letters into is listed, whatever its name', async () => {
		const queues = [
			{ queue_name: 'prod-inbox', consumers: ['prod-notes'], deadLetterQueue: 'prod-inbox-dead' },
			{ queue_name: 'prod-inbox-dead' },
			{ queue_name: 'prod-other' },
		]
		const rows = placed(await provider({ ...ACCOUNT, queues }, eu()).read({ now: NOW, signal }))
		expect(rows).toMatchObject({ 'queue:prod-inbox': 'notes@prod none refused', 'queue:prod-inbox-dead': 'notes@prod none refused' })
		expect(rows).not.toHaveProperty('queue:prod-other')
	})

	test('of two databases of one name the one outside counts', async () => {
		const d1 = [{ uuid: 'inside', name: 'prod-notes' }, { uuid: 'outside', name: 'prod-notes' }]
		const report = await provider({ ...ACCOUNT, d1, jurisdictions: { 'd1_database:inside': 'eu' } }, eu()).read({ now: NOW, signal })
		expect(placed(report)['d1_database:prod-notes']).toBe('notes@prod none refused')
		const elsewhere = { 'd1_database:inside': 'eu', 'd1_database:outside': 'us' }
		expect(placed(await provider({ ...ACCOUNT, d1, jurisdictions: elsewhere }, eu()).read({ now: NOW, signal }))['d1_database:prod-notes'])
			.toBe('notes@prod us refused')
	})

	test('what Cloudflare does not answer is unreadable, never outside, and the rest is still read', async () => {
		const failing = (match: (path: string) => boolean, account = ACCOUNT): CloudflareApiFetch => (url, init) =>
			match(new URL(url).pathname) ? Promise.resolve(new Response('upstream', { status: 502 })) : fakeCloudflareApi(account)(url, init)
		const buckets = placed(await provider(ACCOUNT, eu(), failing((path) => path.endsWith('/r2/buckets'))).read({ now: NOW, signal }))
		expect(buckets).toMatchObject({
			r2_bucket: 'installation unreadable -',
			'r2_bucket:prod-notes-files-eu': 'notes@prod unreadable -',
			'd1_database:prod-fabrika-control': 'installation eu held',
		})
		const worker = placed(await provider(ACCOUNT, eu(), failing((path) => path.endsWith('/settings'))).read({ now: NOW, signal }))
		const workerBindings = { ...ACCOUNT.workerBindings, 'prod-notes': [{ type: 'kv_namespace', name: 'CACHE', namespace_id: 'kv-0' }] }
		const bound = { ...ACCOUNT, workerBindings }
		const partly = failing((path) => path.endsWith('/kv/namespaces') || path.endsWith('/containers/applications'), bound)
		expect(placed(await provider(bound, eu(exception('kv_namespace:prod-notes-cache')), partly).read({ now: NOW, signal }))).toMatchObject({
			'kv_namespace:kv-0': 'notes@prod unreadable -',
			'container:prod-notes-service': 'notes@prod unreadable -',
			'r2_bucket:prod-notes-files-eu': 'notes@prod eu held',
		})
		expect(worker).toMatchObject({ 'worker:notes@prod': 'notes@prod unreadable -', 'r2_bucket:prod-notes-files-eu': 'notes@prod eu held' })
	})

	test('an environment is told its own exceptions, each with whether it still holds', async () => {
		const setting = eu(
			exception('r2_bucket:prod-notes-files', '2026-12-25'),
			exception('durable_object:notes@prod', '2027-01-05'),
			exception('r2_bucket:prod-notes-admin-files'),
			exception('workers-logs', '2026-12-25'),
			exception('d1_database:prod-fabrika-iam'),
			exception('container:prod-fabrika-deploy-runner'),
		)
		const own = await provider({}, setting).exceptions({ environment: { app: 'notes', env: 'prod' }, now: NOW, signal })
		expect(own.map(({ resource, state, endOnlyWarns }) => [resource, state, endOnlyWarns])).toEqual([
			['r2_bucket:prod-notes-files', 'ended', undefined],
			['durable_object:notes@prod', 'endsSoon', undefined],
			['workers-logs', 'ended', true],
		])
		expect(await provider({}).exceptions({ environment: { app: 'notes', env: 'prod' }, now: NOW, signal })).toEqual([])
	})
})
