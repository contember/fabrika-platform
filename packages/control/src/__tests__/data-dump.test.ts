// `data.dump`: a one-time link to a database backup the provider stored, for a copy outside the installation's account.
// A global grant only, audited before the link leaves, and the link never reaches an error.

import type { AuthContext } from '@fabrika/auth'
import { OPS_DUMP_KEY, parseOpsDumpManifest, sha256Hex } from '@fabrika/auth-core'
import type { DataDumpDto } from '@fabrika/control-contract'
import { SqlDeployLocks } from '@fabrika/platform'
import {
	type ControlProvider,
	type ProviderBackupDownload,
	ProviderBackupDownloadError,
	type ProviderBackups,
	type ProviderBackupSubject,
	type ProviderDumpUploads,
	type ProviderFilesRelocation,
} from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import { BACKUP_LINK_SECONDS, CONSISTENT_DUMP_FORMAT, DATA_DUMP_FRESH_WAIT_MS } from '../api/data-dump'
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

/** The environment's files bucket and the links into it, as the Cloudflare provider hands them; what it stores is `stored`. */
function bucketOf(stored: Map<string, string>, failing = false): { files: ProviderFilesRelocation; dumpUploads: ProviderDumpUploads } {
	const unused = () => Promise.reject(new Error('a dump moves no files bucket'))
	const signed = (method: string) => (bucket: string, key: string, seconds: number) =>
		failing ? Promise.reject(new Error(`signing https://r2.test/${bucket}/${key}?X-Amz-Signature=secret failed`)) : Promise.resolve(
			`https://r2.test/${bucket}/${key}?method=${method}&expires=${seconds}&X-Amz-Signature=link-secret`,
		)
	return {
		files: {
			locationHint: null,
			refusal: () => null,
			bucketName: (target, location) => (location === null ? `${target.env}-${target.appId}-files` : null),
			location: unused,
			create: unused,
			list: unused,
			copy: unused,
			head: unused,
			digest: unused,
			seal: unused,
			bound: unused,
		},
		dumpUploads: {
			uploadUrl: signed('PUT'),
			downloadUrl: signed('GET'),
			read: (bucket, key, maxBytes) => {
				const text = stored.get(`${bucket}/${key}`)
				if (text === undefined) return Promise.resolve(null)
				const bytes = new TextEncoder().encode(text)
				return Promise.resolve(bytes.byteLength > maxBytes ? 'too_large' : bytes)
			},
		},
	}
}

const BACKUP = '01a2513b-5ed7-70f6-b9f8-f7a6f2d2aa05'
const TAKEN_AT = Date.UTC(2026, 11, 18, 10) / 1000
const DUMP = '01a2513c-0000-7000-8000-000000000001'

/** A consistent backup's manifest as the object's export writes it beside the data. */
function backupManifest(object: string, dump: string): string {
	const manifest = parseOpsDumpManifest({
		format: 1,
		dump,
		object,
		consistent: true,
		createdAt: '2026-12-18T10:00:00.000Z',
		bookmark: 'bookmark-1',
		release: '0.9.0',
		contractDigest: `sha256:${sha256Hex('contract')}`,
		ddl: [{ type: 'table', name: 'notes', table: 'notes', sql: 'CREATE TABLE notes (id INTEGER PRIMARY KEY)' }],
		migrations: [],
		tables: [{ name: 'notes', rows: 2, hash: sha256Hex('rows') }],
		parts: [{ part: 1, size: 512, sha256: sha256Hex('part 1') }],
	})
	if (manifest === null) throw new Error('the test built a manifest the wire refuses')
	return JSON.stringify(manifest)
}

function fixture(
	download: ProviderBackups['download'],
	bucket?: { files: ProviderFilesRelocation; dumpUploads: ProviderDumpUploads },
	options: { auditFails?: boolean } = {},
) {
	const harness = createHarness()
	const repositories = harness.repositories
	const asked: { subject: ProviderBackupSubject; fresh: { id: string; waitUntilMs: number } | null }[] = []
	const audited: unknown[] = []
	const provider: ControlProvider = {
		...fakeControlProvider,
		...(bucket === undefined ? {} : { filesRelocation: bucket.files, dumpUploads: bucket.dumpUploads }),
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
					if (options.auditFails === true) throw new Error('the audit store is down')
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
	const seed = async (...more: string[]): Promise<void> => {
		await repositories.registry.createApp({ id: 'crm', repoUrl: 'github.com/acme/crm' })
		await repositories.registry.upsertAppEnv(providerEnvironment('crm', 'prod', { domain: 'crm.example.com' }))
		for (const env of more) await repositories.registry.upsertAppEnv(providerEnvironment('crm', env, { domain: `crm-${env}.example.com` }))
	}
	/**
	 * A backup row of `crm/<env>`: the rewound one a restore took, its upload completed unless `completed` is false, with
	 * the bookmark and the part answer `backupManifest` states, the part's digest `partSha256` when given.
	 */
	const backup = (id: string, options: { env?: string; completed?: boolean; dump?: string; partSha256?: string } = {}): void => {
		const env = options.env ?? 'prod'
		harness.sqlite.exec(
			`INSERT INTO app_env_data_operations (id, app_id, env, kind, step, target_mode, generation, state, actor, created_at, updated_at)
			VALUES ('op-${id}', 'crm', '${env}', 'restore', 'check', 'open', 1, 'succeeded', 'user:test', 1, 1)`,
		)
		harness.sqlite.exec(`INSERT INTO app_env_backups
			(id, app_id, env, operation_id, object, dump_id, state, created_at, rehearsal, pre_migration, rewound, bookmark, size_bytes, parts, tables, table_rows)
			VALUES ('${id}', 'crm', '${env}', 'op-${id}', 'application', '${options.dump ?? DUMP}', 'succeeded', ${TAKEN_AT}, 'passed', 0, 1,
			'bookmark-1', ${options.completed === false ? 'NULL, NULL, NULL, NULL' : `512, 1, 1, '[{"name":"notes","rows":2}]'`})`)
		const ack = {
			step: 'part',
			uploaded: { part: 1, size: 512, sha256: options.partSha256 ?? sha256Hex('part 1'), etag: '"part-1"' },
			tables: [{ name: 'notes', rows: 2, hash: sha256Hex('rows') }],
			next: null,
		}
		harness.sqlite.query('INSERT INTO app_env_backup_parts (backup_id, part, ack, linked) VALUES (?, 1, ?, 0)').run(id, JSON.stringify(ack))
	}
	return { call, seed, asked, audited, backup }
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

describe('data.dump of a named consistent backup', () => {
	const dataKey = OPS_DUMP_KEY({ object: 'application', dump: DUMP, consistent: true }, 'data')
	const manifestKey = OPS_DUMP_KEY({ object: 'application', dump: DUMP, consistent: true }, 'manifest')
	const stored = () => new Map([[`prod-crm-files/${manifestKey}`, backupManifest('application', DUMP)]])

	test('hands read links of its data and manifest in the files bucket, audited without them', async () => {
		const f = fixture(undefined, bucketOf(stored()))
		await f.seed()
		f.backup(BACKUP)
		const answer = await f.call(operator, { kind: 'environment', appId: 'crm', env: 'prod', backup: BACKUP })
		expect(answer.status).toBe(200)
		const dto: DataDumpDto = {
			url: `https://r2.test/prod-crm-files/${dataKey}?method=GET&expires=${BACKUP_LINK_SECONDS}&X-Amz-Signature=link-secret`,
			manifestUrl: `https://r2.test/prod-crm-files/${manifestKey}?method=GET&expires=${BACKUP_LINK_SECONDS}&X-Amz-Signature=link-secret`,
			manifestSha256: sha256Hex(backupManifest('application', DUMP)),
			store: 'application',
			namespaceId: null,
			shared: false,
			backup: BACKUP,
			takenAt: '2026-12-18T10:00:00.000Z',
			bytes: 512,
			fresh: false,
			format: CONSISTENT_DUMP_FORMAT,
		}
		expect(answer.body).toEqual(dto)
		expect(f.audited).toEqual([{
			action: 'data.dump',
			resourceType: 'app_env',
			resourceId: 'crm/prod',
			metadata: { backup: BACKUP, object: 'application', dump: DUMP, rewound: true },
		}])
		expect(JSON.stringify(f.audited)).not.toContain('link-secret')
	})

	test("another environment's backup, an unknown one and one whose upload never completed hand out nothing", async () => {
		const f = fixture(undefined, bucketOf(stored()))
		await f.seed('stage')
		f.backup(BACKUP, { env: 'stage' })
		f.backup('01a2513b-5ed7-70f6-b9f8-f7a6f2d2aa06', { completed: false, dump: '01a2513c-0000-7000-8000-000000000002' })
		expect((await f.call(operator, { kind: 'environment', appId: 'crm', env: 'prod', backup: BACKUP })).status).toBe(404)
		expect((await f.call(operator, { kind: 'environment', appId: 'crm', env: 'prod', backup: '01a2513b-5ed7-70f6-b9f8-f7a6f2d2aa07' })).status)
			.toBe(404)
		const unfinished = await f.call(operator, { kind: 'environment', appId: 'crm', env: 'prod', backup: '01a2513b-5ed7-70f6-b9f8-f7a6f2d2aa06' })
		expect(unfinished.status).toBe(409)
		expect(f.audited).toEqual([])
	})

	test('a dump gone from the bucket is a 409, a storage failure a 502 that names no link, neither audited', async () => {
		const gone = fixture(undefined, bucketOf(new Map()))
		await gone.seed()
		gone.backup(BACKUP)
		const answer = await gone.call(operator, { kind: 'environment', appId: 'crm', env: 'prod', backup: BACKUP })
		expect(answer.status).toBe(409)
		expect(JSON.stringify(answer.body)).toContain('no longer in the files bucket')
		const failing = fixture(undefined, bucketOf(stored(), true))
		await failing.seed()
		failing.backup(BACKUP)
		const refused = await failing.call(operator, { kind: 'environment', appId: 'crm', env: 'prod', backup: BACKUP })
		expect(refused.status).toBe(502)
		expect(JSON.stringify(refused.body)).not.toContain('secret')
		expect([...gone.audited, ...failing.audited]).toEqual([])
	})

	test("a manifest that is not the dump's or not what Control recorded of it is a 409, not audited", async () => {
		const other = fixture(undefined, bucketOf(new Map([[`prod-crm-files/${manifestKey}`, backupManifest('application', BACKUP)]])))
		await other.seed()
		other.backup(BACKUP)
		const wrongDump = await other.call(operator, { kind: 'environment', appId: 'crm', env: 'prod', backup: BACKUP })
		expect(wrongDump.status).toBe(409)
		expect(JSON.stringify(wrongDump.body)).toContain("is not its consistent dump's")
		const edited = fixture(undefined, bucketOf(stored()))
		await edited.seed()
		edited.backup(BACKUP, { partSha256: sha256Hex('another part of the same size') })
		const differs = await edited.call(operator, { kind: 'environment', appId: 'crm', env: 'prod', backup: BACKUP })
		expect(differs.status).toBe(409)
		expect(JSON.stringify(differs.body)).toContain('does not match what Control recorded')
		expect([...other.audited, ...edited.audited]).toEqual([])
	})

	test("a failed audit hands out no link, of a consistent backup or a provider's", async () => {
		const f = fixture(undefined, bucketOf(stored()), { auditFails: true })
		await f.seed()
		f.backup(BACKUP)
		const answer = await f.call(operator, { kind: 'environment', appId: 'crm', env: 'prod', backup: BACKUP })
		expect(answer.status).toBe(500)
		expect(JSON.stringify(answer.body)).not.toContain('link-secret')
		const provider = fixture(async ({ fresh }) => link('db', fresh !== null), undefined, { auditFails: true })
		const refused = await provider.call(operator, { kind: 'installation', store: 'db' })
		expect(refused.status).toBe(500)
		expect(JSON.stringify(refused.body)).not.toContain(LINK)
	})

	test('needs a global data.dump; takes no fresh; a provider without a files bucket is a 501; a malformed id a 400', async () => {
		const f = fixture(undefined, bucketOf(stored()))
		await f.seed()
		f.backup(BACKUP)
		const input = { kind: 'environment', appId: 'crm', env: 'prod', backup: BACKUP }
		expect((await f.call(authWithPermissions([{ action: 'data.dump', scope: { type: 'app', value: 'crm' } }]), input)).status).toBe(403)
		expect((await f.call(authWithActions(['data.content.read', 'data.manage', 'data.read']), input)).status).toBe(403)
		expect((await f.call(operator, { ...input, fresh: true })).status).toBe(400)
		expect((await f.call(operator, { ...input, backup: 'not-a-uuid' })).status).toBe(400)
		const none = fixture(undefined)
		await none.seed()
		none.backup(BACKUP)
		expect((await none.call(operator, input)).status).toBe(501)
		expect([...f.audited, ...none.audited]).toEqual([])
	})
})
