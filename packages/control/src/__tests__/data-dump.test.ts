// `data.dump`: a one-time link to a database backup the provider stored, for a copy outside the installation's account.
// A global grant only, audited before the link leaves, and the link never reaches an error.

import type { AuthContext } from '@fabrika/auth'
import type { DataDumpDto } from '@fabrika/control-contract'
import { SqlDeployLocks } from '@fabrika/platform'
import {
	type ControlProvider,
	type ProviderBackupDownload,
	ProviderBackupDownloadError,
	type ProviderBackups,
	type ProviderBackupSubject,
} from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import { DATA_DUMP_FRESH_WAIT_MS } from '../api/data-dump'
import type { ControlRpcDeps } from '../services'
import { createHarness } from './helpers/harness'
import { authWithActions, authWithPermissions } from './helpers/iam'
import { fakeControlProvider, providerEnvironment } from './helpers/provider'
import { rpcRequest, rpcResult } from './helpers/rpc'

const LINK = 'https://proxy.example/backup?token=link-secret'

const link = (store: string, fresh: boolean): ProviderBackupDownload => ({
	url: LINK,
	store,
	shared: store === 'postgres',
	backup: '2026-12-05 09:00:06',
	takenAt: '2026-12-05T09:00:06.000Z',
	bytes: 94347,
	fresh,
	format: 'a zip of pg_dump files',
})

function fixture(download: ProviderBackups['download']) {
	const harness = createHarness()
	const repositories = harness.repositories
	const asked: { subject: ProviderBackupSubject; fresh: { id: string; waitUntilMs: number } | null }[] = []
	const audited: unknown[] = []
	const provider: ControlProvider = {
		...fakeControlProvider,
		backups: {
			read: () => Promise.resolve([]),
			...(download === undefined
				? {}
				: {
					download: (input) => {
						asked.push({ subject: input.subject, fresh: input.fresh })
						return download(input)
					},
				}),
		},
	}
	const call = async (auth: AuthContext, input: unknown): Promise<{ status: number; body: unknown }> => {
		const deps: ControlRpcDeps = {
			repositories,
			auth: {
				...auth,
				audit: async (event) => {
					audited.push(event)
				},
			},
			queue: { send: () => Promise.resolve() },
			logs: { get: () => Promise.resolve(null) },
			provider,
			lock: new SqlDeployLocks(harness.d1),
			cancelRun: () => Promise.resolve(),
		}
		const response = await rpcResult(rpcRequest('data.dump', input), deps)
		return { status: response.status, body: await response.json() }
	}
	const seed = async (): Promise<void> => {
		await repositories.registry.createApp({ id: 'crm', repoUrl: 'github.com/acme/crm' })
		await repositories.registry.upsertAppEnv(providerEnvironment('crm', 'prod', { domain: 'crm.example.com' }))
	}
	return { call, seed, asked, audited }
}

const operator = authWithActions(['data.dump'])

describe('data.dump', () => {
	test("hands an installation database's link to a global data.dump grant, audited without the link", async () => {
		const f = fixture(async ({ subject, fresh }) => link(subject.kind === 'installation' ? subject.store : 'crmdb', fresh !== null))
		const answer = await f.call(operator, { kind: 'installation', store: 'db' })
		expect(answer.status).toBe(200)
		const dto: DataDumpDto = {
			url: LINK,
			store: 'db',
			namespaceId: null,
			shared: false,
			backup: '2026-12-05 09:00:06',
			takenAt: '2026-12-05T09:00:06.000Z',
			bytes: 94347,
			fresh: false,
			format: 'a zip of pg_dump files',
		}
		expect(answer.body).toEqual(dto)
		expect(f.asked).toEqual([{ subject: { kind: 'installation', store: 'db' }, fresh: null }])
		expect(f.audited).toEqual([{
			action: 'data.dump',
			resourceType: 'installation_database',
			resourceId: 'installation/db',
			metadata: { store: 'db', backup: '2026-12-05 09:00:06', fresh: false, shared: false },
		}])
		expect(JSON.stringify(f.audited)).not.toContain('link-secret')
	})

	test("an application environment's database, resolved from the registry; fresh carries a new id and the wait", async () => {
		const f = fixture(async ({ fresh }) => link('crmdb', fresh !== null))
		await f.seed()
		const before = Date.now()
		const answer = await f.call(operator, { kind: 'environment', appId: 'crm', env: 'prod', fresh: true })
		expect(answer.status).toBe(200)
		expect(answer.body).toMatchObject({ store: 'crmdb', fresh: true, namespaceId: null })
		const asked = f.asked[0]
		expect(asked?.subject).toMatchObject({ kind: 'environment', environment: { appId: 'crm', env: 'prod' } })
		expect(asked?.fresh?.id).toMatch(/^[0-9a-f-]{36}$/)
		expect(asked?.fresh?.waitUntilMs).toBeGreaterThanOrEqual(before + DATA_DUMP_FRESH_WAIT_MS)
		expect(f.audited).toMatchObject([{ resourceType: 'app_env', resourceId: 'crm/prod', metadata: { fresh: true, dumpId: asked?.fresh?.id } }])
	})

	test('refused without a global data.dump: an app-scoped one, a wildcard at an app, data.content.read, data.manage', async () => {
		const f = fixture(async () => link('db', false))
		await f.seed()
		const crm = { type: 'app', value: 'crm' }
		for (
			const auth of [
				authWithPermissions([{ action: 'data.dump', scope: crm }]),
				authWithPermissions([{ action: '*', scope: crm }]),
				authWithActions(['data.content.read', 'data.manage', 'data.read', 'namespace.manage']),
			]
		) {
			const answer = await f.call(auth, { kind: 'environment', appId: 'crm', env: 'prod' })
			expect(answer.status).toBe(403)
		}
		expect(f.asked).toEqual([])
		expect(f.audited).toEqual([])
	})

	test("a provider's refusal keeps its words and status; any other throw names no cause; neither is audited", async () => {
		const cases: [Error, number, string][] = [
			[new ProviderBackupDownloadError('zerops: the installation has no PostgreSQL service named nope', 'unknownStore'), 404, 'named nope'],
			[new ProviderBackupDownloadError('zerops: db has no stored backup yet', 'noBackup'), 409, 'no stored backup'],
			[new ProviderBackupDownloadError('zerops: the backup of db was not stored within 3 minutes', 'backupPending'), 504, 'within 3 minutes'],
			[new Error(`fetch ${LINK} failed`), 502, 'did not hand out the backup'],
		]
		for (const [error, status, words] of cases) {
			const f = fixture(() => Promise.reject(error))
			const answer = await f.call(operator, { kind: 'installation', store: 'db' })
			expect(answer.status).toBe(status)
			expect(JSON.stringify(answer.body)).toContain(words)
			expect(JSON.stringify(answer.body)).not.toContain('link-secret')
			expect(f.audited).toEqual([])
		}
	})

	test('an unknown environment is a 404, a malformed store name a 400, and a provider without downloads a 501', async () => {
		const f = fixture(async () => link('db', false))
		expect((await f.call(operator, { kind: 'environment', appId: 'crm', env: 'prod' })).status).toBe(404)
		expect((await f.call(operator, { kind: 'installation', store: '../db' })).status).toBe(400)
		expect(f.asked).toEqual([])
		const none = fixture(undefined)
		expect((await none.call(operator, { kind: 'installation', store: 'db' })).status).toBe(501)
	})
})
