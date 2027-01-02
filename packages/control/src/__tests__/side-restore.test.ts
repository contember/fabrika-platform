// A side restore (ADR-0070 §9) recovers an environment's data as of a past time: a clone is listed by a deploy, the
// original is frozen, backed up and rehearsed, the backup is imported into the clone, the pointer deploy moves ordinary
// traffic to it, and the original is rewound for an operator to read. `data.start` only records it; the maintenance
// pass drives it under the lease. Against the fake ops environment and a provider double, with the real deploy path, SQL
// lease and records on SQLite always and on Postgres when FABRIKA_TEST_POSTGRES_URL is set.

import {
	type ApplicationObjects,
	MAX_APPLICATION_OBJECTS,
	OPS_DUMP_KEY,
	OPS_DUMP_PART_SIZE,
	OPS_IMPORT_OBJECT,
	type OpsDumpManifest,
	opsImportDigest,
	parseOpsDumpManifest,
	sha256Hex,
} from '@fabrika/auth-core'
import { IMPORT_FILES_KEYS_MAX_BYTES } from '@fabrika/control-contract'
import { type BlobStore, type SqlDatabase, SqlDeployLocks, uuidv7 } from '@fabrika/platform'
import { checkoutRelativeDirectory } from '@fabrika/provider-cloudflare/runner'
import { type ControlProvider, type ProviderDumpUploads, ProviderFilesRefusedError, type ProviderFilesRelocation } from '@fabrika/provider-contract'
import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_IMPORT_SINCE } from '../approval/floors'
import type { RequestExecutionContext } from '../approval/requests/kind'
import { startDataOperationKind } from '../approval/requests/kinds/data'
import { approvedSnapshot } from '../approval/snapshot'
import { BACKUP_PASS_MS, runBackupSchedule } from '../backups'
import { importDumpKeys, importUploadEnds } from '../data-import'
import {
	advanceDataOperation,
	BACKUP_FAILED_CODE,
	BACKUP_RETENTION_S,
	BOOKMARK_UNAVAILABLE_CODE,
	type DataOperationDeps,
	EXPORT_FAILED_CODE,
	FILES_KEYS_INVALID_CODE,
	FILES_KEYS_MISMATCH_CODE,
	FILES_SOURCE_NOT_DEPLOYED_CODE,
	FILES_TARGET_EXISTS_CODE,
	HOLDS_ROWS_CODE,
	IMPORT_FAILED_CODE,
	IMPORT_MISMATCH_CODE,
	LIST_FAILED_CODE,
	NEW_VERSION_DEADLINE_S,
	NO_PROGRESS_CODE,
	NO_SOURCE_FILES_CODE,
	OBJECT_TOO_LARGE_CODE,
	OBJECTS_NOT_DEPLOYED_CODE,
	type OpsTarget,
	POINT_FAILED_CODE,
	POINTER_NOT_DEPLOYED_CODE,
	recordedMaintenance,
	recordedObjects,
	recoveryTarget,
	REHEARSAL_FAILED_CODE,
	RESTORE_BACKUP_EXPIRED_CODE,
	restoreClone,
	REVERT_FAILED_CODE,
	REWIND_FAILED_CODE,
	startImport,
	startMaintenance,
	startRecovery,
	startRestore,
	toDataOperationDto,
	UNEXPECTED_SCHEMA_CODE,
} from '../data-operations'
import { type ControlRepositories, createControlRepositories, type DataOperationStep, readTableRows, type RestoreDeploy } from '../db'
import { acquireLease, type LeaseFence, runLeaseKey } from '../lease'
import { VaultOpsKeys } from '../ops-key'
import { executeDeploy, operationDeploys, type RunDeps } from '../run-lifecycle'
import { VaultSecretResolver } from '../secret-resolver'
import type { ControlRpcDeps } from '../services'
import { frameworkLockfile, memoryCommits } from './helpers/commits'
import { healthOnly } from './helpers/contracts'
import { createHarness } from './helpers/harness'
import { authWithPermissions } from './helpers/iam'
import { fixtureProtect } from './helpers/lock'
import { FakeEnvironments, key, type Sent, table } from './helpers/ops-environments'
import { createPostgres, hasPostgres, skipReason } from './helpers/postgres'
import { providerEnvironment, TEST_PROVIDER_ID } from './helpers/provider'
import { rpcRequest, rpcResult } from './helpers/rpc'
import { createTestVault } from './helpers/vault'

if (!hasPostgres) console.warn(`side-restore.test.ts Postgres half ${skipReason}`)

const APP = 'crm'
const ENV = 'prod'
const TARGET: OpsTarget = { appId: APP, env: ENV }
const MIGRATION = '20261025000000_notes.sql'
const APPLIED = { bundle: 'app', name: MIGRATION, checksum: 'a'.repeat(64), appliedAt: '2027-01-14T08:00:00.000Z' }
const AT = '2027-01-15T07:00:00.000Z'
const NOW = Date.parse('2027-01-15T09:00:00.000Z')
const DEFAULTS: ApplicationObjects = { object: 'application', objects: ['application', 'rehearsal'] }
/** An application root the app's `workerDir` can move to: the same contract and migration, and a migration that deletes rows. */
const NEXT_ROOT = 'next'
const PURGE = '20261026000000_purge.sql'

const vault = await createTestVault()

/**
 * A time after the upload window of every dump named so far. A window counts from the time in the dump's id, and ids never go
 * back (`uuidv7`): in a process where another file's test moved the clock ahead, that time is later than now.
 */
const afterUploads = (): number => importUploadEnds(uuidv7())

/** Thrown from a request or a deploy to stand for Control dying there: nothing after it runs, the lease is released. */
class Crash extends Error {}

/** Every request the backup and its rehearsal send at generation `g`, the original frozen `read-only`. */
function backupAndRehearsal(g: number): string[] {
	return [
		`state application read-only @${g}`,
		`export begin @${g}`,
		`export part 1 @${g}`,
		`export part 2 @${g}`,
		`export part 3 @${g}`,
		`export complete @${g}`,
		`state rehearsal inspect @${g}`,
		`import begin @${g}`,
		`import part 1 @${g}`,
		`import part 2 @${g}`,
		`import part 3 @${g}`,
		`import link 2 @${g}`,
		`import verify @${g}`,
		`import verify @${g}`,
		`import discard @${g}`,
	]
}

/** Every request the import into `clone` sends at generation `g`. */
function importInto(clone: string, g: number): string[] {
	return [
		`state ${clone} inspect @${g}`,
		`import ${clone} begin @${g}`,
		`import ${clone} part 1 @${g}`,
		`import ${clone} part 2 @${g}`,
		`import ${clone} part 3 @${g}`,
		`import ${clone} link 2 @${g}`,
		`import ${clone} verify @${g}`,
		`import ${clone} verify @${g}`,
		`import ${clone} complete @${g}`,
	]
}

/** The files bucket of every environment, which only names its bucket here: an import reads its upload from it. */
const IMPORT_BUCKET = `${ENV}-${APP}-files`
/** The environment of the same application an import copies its stored files from, and its files bucket. */
const SOURCE = 'staging'
const SOURCE_BUCKET = `${SOURCE}-${APP}-files`

/**
 * The stored files of every files bucket, by bucket then key, as an import's copy reads and writes them; each copy with
 * where it happened among the object's requests. An object's etag is `e` unless `etags` names another by `<bucket>/<key>`,
 * and a copy carries it. A key in `tooLarge` is one `copy` cannot take, one in `unaddressable` one the provider cannot
 * name; a copy of a key in `vanished` finds it deleted after its head (404 `NoSuchKey`); `failCopy` throws an error that
 * is no refusal (an outage) for the next copy of that key, once.
 */
interface FilesStore {
	readonly buckets: Map<string, Set<string>>
	readonly copies: { readonly at: number; readonly key: string; readonly from: string; readonly to: string }[]
	readonly etags: Map<string, string>
	readonly tooLarge: Set<string>
	readonly unaddressable: Set<string>
	readonly vanished: Set<string>
	failCopy: string | null
}

function namingFiles(store: FilesStore, at: () => number): ProviderFilesRelocation {
	const unused = () => Promise.reject(new Error('an import moves no files bucket'))
	return {
		locationHint: null,
		refusal: (object) => (store.unaddressable.has(object.key) ? 'unaddressable' : store.tooLarge.has(object.key) ? 'too_large' : null),
		bucketName: (target, location) => (location === null ? `${target.env}-${target.appId}-files` : null),
		location: (bucket) => Promise.resolve(store.buckets.has(bucket) ? 'weur' : null),
		create: unused,
		list: unused,
		copy: (source, target, key) => {
			if (store.failCopy === key) {
				store.failCopy = null
				return Promise.reject(new Error('the storage gave no answer'))
			}
			if (store.vanished.has(key)) return Promise.reject(new ProviderFilesRefusedError('the object is gone', 404, 'NoSuchKey'))
			store.copies.push({ at: at(), key, from: source, to: target })
			if (!store.buckets.get(source)?.has(key)) return Promise.reject(new Error('the test copied an object the source does not hold'))
			const into = store.buckets.get(target) ?? new Set<string>()
			into.add(key)
			store.buckets.set(target, into)
			const etag = store.etags.get(`${source}/${key}`)
			if (etag === undefined) store.etags.delete(`${target}/${key}`)
			else store.etags.set(`${target}/${key}`, etag)
			return Promise.resolve()
		},
		head: (bucket, key) =>
			Promise.resolve(
				store.buckets.get(bucket)?.has(key)
					? { key, size: 10, etag: store.etags.get(`${bucket}/${key}`) ?? 'e', multipart: false, httpMetadata: {}, customMetadata: {} }
					: null,
			),
		digest: unused,
		seal: unused,
		bound: unused,
	}
}

/** A manifest a dump of a SQLite file carries once the CLI named it Control's upload: the object `import`, `dump`. */
function importManifest(dump: string, parts = 3): OpsDumpManifest {
	const manifest = parseOpsDumpManifest({
		format: 1,
		dump,
		object: OPS_IMPORT_OBJECT,
		consistent: true,
		createdAt: '2027-01-15T08:00:00.000Z',
		bookmark: 'file',
		release: '0.9.0',
		contractDigest: `sha256:${sha256Hex('contract')}`,
		ddl: Array.from(
			{ length: parts },
			(_, index) => ({ type: 'table', name: `t${index + 1}`, table: `t${index + 1}`, sql: `CREATE TABLE t${index + 1} (id)` }),
		),
		migrations: [APPLIED],
		tables: Array.from({ length: parts }, (_, index) => table(index + 1)),
		parts: Array.from({ length: parts }, (_, index) => ({
			part: index + 1,
			size: index === parts - 1 ? 512 : OPS_DUMP_PART_SIZE,
			sha256: sha256Hex(`part ${index + 1}`),
		})),
	})
	if (manifest === null) throw new Error('the test built a manifest the wire refuses')
	return manifest
}

interface Backend {
	repositories: ControlRepositories
	db: SqlDatabase
	close(): Promise<void>
}

const backends: { name: string; skip: boolean; open(): Promise<Backend> }[] = [
	{
		name: 'sqlite',
		skip: false,
		open: () => {
			const harness = createHarness()
			return Promise.resolve({
				repositories: harness.repositories,
				db: harness.d1,
				close: () => {
					harness.sqlite.close()
					return Promise.resolve()
				},
			})
		},
	},
	{
		name: 'postgres',
		skip: !hasPostgres,
		open: async () => {
			const fixture = await createPostgres('side_restore')
			return { repositories: createControlRepositories(fixture.db), db: fixture.db, close: () => fixture.close() }
		},
	},
]

/**
 * What the provider double does with one deploy: succeed, fail after accepting it with the version it replaced still
 * running, say of such a failure that it changed nothing, fail after the new version went live, or refuse it before
 * accepting it.
 */
type Verdict = 'succeeded' | 'failed' | 'untouched' | 'failed_live' | 'not_accepted'

for (const backend of backends) {
	describe.skipIf(backend.skip)(`a side restore (${backend.name})`, () => {
		let opened: Backend | null = null

		afterEach(async () => {
			await opened?.close()
			opened = null
		})

		async function open(options: { domain?: string | null } = {}) {
			const b = await backend.open()
			opened = b
			await b.repositories.registry.createApp({ id: APP, repoUrl: 'github.com/acme/crm' })
			await b.repositories.registry.upsertAppEnv(
				providerEnvironment(APP, ENV, { domain: options.domain === undefined ? 'crm.example.com' : options.domain }),
			)
			const locks = new SqlDeployLocks(b.db)
			await fixtureProtect(b.repositories.registry, locks, TARGET, false)
			const fake = new FakeEnvironments()
			fake.bundled = [MIGRATION]
			fake.ledger = [APPLIED]
			const logs = new Map<string, string>()
			const store: BlobStore = {
				put: (key, value) => {
					if (typeof value !== 'string') throw new Error('test log store accepts strings only')
					logs.set(key, value)
					return Promise.resolve()
				},
				get: (key) => {
					const value = logs.get(key)
					return Promise.resolve(value === undefined ? null : { body: new Blob([value]).stream(), text: () => Promise.resolve(value) })
				},
				delete: (key) => {
					logs.delete(key)
					return Promise.resolve()
				},
			}
			const state = {
				serves: true,
				/** The `@fabrika/app` release the commit's lockfile pins; by default the release whose importer an import needs. */
				framework: DATA_IMPORT_SINCE.text,
				/** Where in the object's requests each deploy happened, and the pointer it was handed. */
				deploys: [] as { at: number; objects: ApplicationObjects | undefined; verifiesDump: boolean }[],
				verdict: (_objects: ApplicationObjects | undefined): Verdict => 'succeeded',
				/** Whether the clone boots once a request reaches it. */
				cloneBoots: true,
				/** Whether the runner forwards the pointer to the executor; one too old writes the defaults. */
				forwards: true,
				/** Whether a deploy that moves the serving object leaves it where it was (the version did not take the pointer). */
				ignoresServing: false,
			}
			/** What was uploaded into the files bucket, by `<bucket>/<key>`; the URLs it hands out name the key. */
			const uploaded = new Map<string, string>()
			const stored: FilesStore = {
				buckets: new Map([[IMPORT_BUCKET, new Set()]]),
				copies: [],
				etags: new Map(),
				tooLarge: new Set(),
				unaddressable: new Set(),
				vanished: new Set(),
				failCopy: null,
			}
			const files = namingFiles(stored, () => fake.requests().length)
			const uploads: ProviderDumpUploads = {
				uploadUrl: (bucket, key, seconds) => Promise.resolve(`https://storage.test/${bucket}/${key}?expires=${seconds}`),
				downloadUrl: () => Promise.reject(new Error('a side restore downloads nothing')),
				read: (bucket, key, maxBytes) => {
					// A backup's manifest is the one its export wrote beside its parts, in the environment's bucket.
					const written = [...fake.manifests.values()].find((manifest) => OPS_DUMP_KEY(manifest, 'manifest') === key)
					const text = uploaded.get(`${bucket}/${key}`) ?? (written === undefined ? undefined : JSON.stringify(written))
					if (text === undefined) return Promise.resolve(null)
					const bytes = new TextEncoder().encode(text)
					return Promise.resolve(bytes.byteLength > maxBytes ? 'too_large' : bytes)
				},
			}
			const provider: ControlProvider = {
				id: TEST_PROVIDER_ID,
				normalizeRegistration: (input) => input,
				applicationRoot: (source) => checkoutRelativeDirectory(source.workerDir),
				source: { binding: 'connection' },
				resolveSource: () => Promise.resolve({ commitSha: 'a'.repeat(40) }),
				opsChannel: () => state.serves,
				dataOperations: () => state.serves,
				filesRelocation: files,
				dumpUploads: uploads,
				deploy: async (input) => {
					state.deploys.push({ at: fake.requests().length, objects: input.applicationObjects, verifiesDump: input.verifiesDump === true })
					const verdict = state.verdict(input.applicationObjects)
					if (verdict === 'not_accepted') throw new Error('the provider refused the deploy')
					await input.events.externalId(`${input.runId}-external`)
					if (verdict === 'failed') return { state: 'failed' }
					if (verdict === 'untouched') return { state: 'failed', untouched: true }
					const written = state.forwards ? (input.applicationObjects ?? DEFAULTS) : DEFAULTS
					fake.listed = new Set(written.objects)
					if (!state.ignoresServing) fake.serving = written.object
					if (!state.cloneBoots && fake.serving !== 'application') fake.bootFailures.add(fake.serving)
					return { state: verdict === 'failed_live' ? 'failed' : 'succeeded' }
				},
			}
			const runDeps = (): RunDeps => ({
				repositories: b.repositories,
				lock: locks,
				secrets: new VaultSecretResolver({}),
				provider,
				logs: store,
				runLogs: store,
				commits: memoryCommits({
					'fabrika.contract.ts': healthOnly(APP),
					'bun.lock': frameworkLockfile(state.framework),
					[`db/migrations/${MIGRATION}`]: 'CREATE TABLE notes (id TEXT PRIMARY KEY);',
					[`${NEXT_ROOT}/fabrika.contract.ts`]: healthOnly(APP),
					[`${NEXT_ROOT}/db/migrations/${MIGRATION}`]: 'CREATE TABLE notes (id TEXT PRIMARY KEY);',
					[`${NEXT_ROOT}/db/migrations/${PURGE}`]: 'DELETE FROM notes;',
				}),
				opsKeys: new VaultOpsKeys(b.repositories.opsKeys, () => Promise.resolve(vault)),
				ops: fake,
			})
			/** The operation's clock, which only its waits move. */
			const clock = { ms: Date.now() }
			/** Control dying right before or right after one of the restore's deploys ran, before it recorded anything about it. */
			let crash: { deploy: RestoreDeploy; when: 'before' | 'after' } | null = null
			const deps = (): DataOperationDeps => {
				const real = operationDeploys(runDeps())
				return {
					repositories: b.repositories,
					lock: locks,
					ops: fake,
					files,
					dumpUploads: uploads,
					clock: () => clock.ms,
					wait: (ms) => {
						clock.ms += ms
						return Promise.resolve()
					},
					deploys: {
						servesDataOperations: (target) => real.servesDataOperations(target),
						redeployedFramework: (target) => real.redeployedFramework(target),
						finishRun: (lease, runId, status) => real.finishRun(lease, runId, status),
						run: async (lease, runId, objects) => {
							const [operation] = await operations()
							const restore = operation === undefined ? null : await b.repositories.restores.get(operation.id)
							const deploy = restore === null ? null : restore.list_run_id === runId ? 'list' : restore.point_run_id === runId ? 'point' : 'revert'
							const planned = crash
							if (planned !== null && planned.deploy === deploy && planned.when === 'before') {
								crash = null
								throw new Crash()
							}
							const result = await real.run(lease, runId, objects)
							if (planned !== null && planned.deploy === deploy && planned.when === 'after') {
								crash = null
								throw new Crash()
							}
							return result
						},
					},
				}
			}
			const run = async (): Promise<string> => {
				const id = uuidv7()
				await b.repositories.runs.createRun({ id, appId: APP, env: ENV, ref: 'main', trigger: 'manual', actor: 'user:test' })
				return id
			}
			const operations = async () => [...(await b.repositories.dataOperations.listForEnvironment(APP, ENV, { limit: 10 }))]
			const backups = async () => [...(await b.repositories.backups.listForEnvironment(APP, ENV, { limit: 10 }))]
			/** The first deploy, which the restore's deploys redeploy. */
			const deployFirst = async (): Promise<void> => {
				const first = await run()
				expect(await executeDeploy(runDeps(), { runId: first })).toEqual({ runId: first, status: 'succeeded' })
				fake.sent.length = 0
				state.deploys.length = 0
			}
			/** Records the restore as `data.start` does: nothing is driven. */
			const start = async (): Promise<string> => {
				const started = await startRestore(deps(), { ...TARGET, at: AT, actor: 'user:test', now: NOW })
				if (started.kind !== 'started') throw new Error(`the restore did not start: ${JSON.stringify(started)}`)
				return started.operation.id
			}
			/** One turn of the maintenance pass on the restore, as a successor under the lease it acquires. */
			const drive = async (id?: string) => await advanceDataOperation(deps(), id ?? (await operations())[0]?.id ?? '')
			/** Records the restore and drives it in one turn. */
			const restore = async () => await drive(await start())
			/** The object's requests with each deploy in its place, named by the object its pointer serves. */
			const timeline = (): string[] => {
				const requests = fake.requests()
				for (const deploy of [...state.deploys].reverse()) requests.splice(deploy.at, 0, `deploy ${deploy.objects?.object ?? 'none'}`)
				return requests
			}
			const restoreRow = async () => {
				const [operation] = await operations()
				return operation === undefined ? null : await b.repositories.restores.get(operation.id)
			}
			const setCrash = (deploy: RestoreDeploy, when: 'before' | 'after' = 'after'): void => {
				crash = { deploy, when }
			}
			/** The mode and generation `object` is published at. */
			const mode = (object: string) => fake.published.get(key(TARGET, object))
			return {
				b,
				fake,
				state,
				deps,
				runDeps,
				run,
				operations,
				backups,
				deployFirst,
				start,
				drive,
				restore,
				timeline,
				restoreRow,
				setCrash,
				mode,
				locks,
				provider,
				logs,
				clock,
				uploaded,
				stored,
			}
		}

		/** Uploads `manifest` where Control told the CLI to, as the CLI does after the data. */
		function upload(f: { uploaded: Map<string, string> }, manifest: OpsDumpManifest): void {
			f.uploaded.set(`${IMPORT_BUCKET}/${importDumpKeys(manifest.dump).manifest}`, JSON.stringify(manifest))
		}

		/** Writes under the environment's lease, as a holder Control's records accept. */
		async function asHolder<T>(b: Backend, write: (fence: LeaseFence) => Promise<T>): Promise<T> {
			return await asHolderOf(b, ENV, write)
		}

		/** Writes under the lease of the application's environment `env`. */
		async function asHolderOf<T>(b: Backend, env: string, write: (fence: LeaseFence) => Promise<T>): Promise<T> {
			const locks = new SqlDeployLocks(b.db)
			expect(await locks.acquire(runLeaseKey(APP, env), 'operator', 60_000)).toBe(true)
			try {
				return await write({ holder: 'operator', nowMs: Date.now() })
			} finally {
				await locks.release(runLeaseKey(APP, env), 'operator')
			}
		}

		test('data.start only records the restore; the maintenance pass drives it in order, with generations, and moves the pointer', async () => {
			const f = await open()
			await f.deployFirst()
			// The rewind takes the original back to the target time, when each table held one row.
			f.fake.rewoundRows = 1
			const id = await f.start()
			const clone = restoreClone(id)
			expect(f.fake.requests()).toEqual(['inspect'])
			expect(f.state.deploys).toEqual([])
			// The operation and its restore record exist together, before anything is driven.
			expect(await f.operations()).toMatchObject([{ id, kind: 'restore', state: 'running', step: 'list', generation: 1 }])
			expect(await f.restoreRow()).toMatchObject({ operation_id: id, at: AT, original: 'application', clone, arms: 0 })

			const pass = await runBackupSchedule({ ...f.deps(), repositories: f.b.repositories, provider: f.provider })
			expect(pass).toMatchObject({ resumed: 1, succeeded: 1, errored: 0 })
			expect(f.timeline()).toEqual([
				'inspect',
				// The pass is a successor: it fences the original at its step's mode first.
				'state application open @2',
				'deploy application',
				`inspect ${clone}`,
				...backupAndRehearsal(3),
				...importInto(clone, 3),
				`state ${clone} open @4`,
				'state application inspect @4',
				`deploy ${clone}`,
				'restore application prepare @4',
				`migrate ${clone} @4`,
				'state application inspect @5',
				'restore application arm @5',
				'restore application verify',
				'inspect',
				`inspect ${clone}`,
				// The rewound original, still `inspect`, is backed up and rehearsed: its export holds the rows at the target time.
				...backupAndRehearsal(5).slice(1),
			])
			expect(f.state.deploys.map((deploy) => deploy.objects)).toEqual([
				{ object: 'application', objects: ['application', 'rehearsal', clone] },
				{ object: clone, objects: ['application', 'rehearsal', clone] },
			])
			// The listing's version verifies the clone, the pointer's the backup of the rewound original.
			expect(f.state.deploys.map((deploy) => deploy.verifiesDump)).toEqual([true, true])
			expect(await f.operations()).toMatchObject([{ kind: 'restore', state: 'succeeded', step: 'check', target_mode: 'open', generation: 5 }])
			expect(await f.restoreRow()).toMatchObject({
				current_bookmark: 'bookmark-0009',
				target_bookmark: 'bookmark-0005',
				undo_bookmark: 'bookmark-undo',
				arms: 1,
				failure: null,
			})
			const backups = await f.backups()
			expect(backups).toMatchObject([
				{ operation_id: id, object: 'application', state: 'succeeded', rehearsal: 'passed', rewound: 1 },
				{ operation_id: id, object: 'application', state: 'succeeded', rehearsal: 'passed', rewound: 0 },
			])
			const tableRows = (rows: number) => [1, 2, 3].map((part) => ({ name: `t${part}`, rows }))
			expect(backups.map((backup) => readTableRows(backup.table_rows))).toEqual([tableRows(1), tableRows(3)])
			expect(await recordedObjects(f.b, TARGET)).toEqual({ object: clone, objects: ['application', 'rehearsal', clone] })
			expect(f.mode(clone)).toEqual({ generation: 4, mode: 'open' })
			expect(f.mode('application')).toEqual({ generation: 5, mode: 'inspect' })
			expect(await recordedMaintenance(f.b, TARGET)).toBe('open')

			// A later ordinary deploy still writes the moved pointer.
			f.state.deploys.length = 0
			const later = await f.run()
			expect(await executeDeploy(f.runDeps(), { runId: later })).toEqual({ runId: later, status: 'succeeded' })
			expect(f.state.deploys).toMatchObject([{ objects: { object: clone, objects: ['application', 'rehearsal', clone] }, verifiesDump: false }])
		})

		test("a key's restore of a protected environment redeploys, since its record names its runs; the key's own run does not", async () => {
			const f = await open()
			await f.deployFirst()
			expect((await fixtureProtect(f.b.repositories.registry, f.locks, TARGET, true))?.protected).toBe(1)
			const started = await startRestore(f.deps(), { ...TARGET, at: AT, actor: 'service:operator', now: NOW })
			if (started.kind !== 'started') throw new Error(`the restore did not start: ${JSON.stringify(started)}`)
			expect(await f.drive(started.operation.id)).toMatchObject({ result: 'succeeded' })
			const restore = await f.restoreRow()
			expect(f.state.deploys).toHaveLength(2)
			for (const runId of [restore?.list_run_id, restore?.point_run_id]) {
				expect(await f.b.repositories.runs.getRun(runId ?? '')).toMatchObject({ status: 'succeeded', actor: 'service:operator' })
			}

			const own = uuidv7()
			await f.b.repositories.runs.createRun({ id: own, appId: APP, env: ENV, ref: 'refs/heads/main', trigger: 'manual', actor: 'service:operator' })
			expect(await executeDeploy(f.runDeps(), { runId: own })).toEqual({ runId: own, status: 'failed' })
			expect(f.state.deploys).toHaveLength(2)
		})

		test('the pass leaves a restore whose lease is held alone, and takes it over once the lease is free', async () => {
			const f = await open()
			await f.deployFirst()
			const id = await f.start()
			const pass = () => runBackupSchedule({ ...f.deps(), repositories: f.b.repositories, provider: f.provider })
			expect(await f.locks.acquire(runLeaseKey(APP, ENV), 'someone-else', 60_000)).toBe(true)
			// Busy: the restore is left to the lease's holder.
			expect(await pass()).toMatchObject({ resumed: 1, skipped: 1, succeeded: 0 })
			expect(f.fake.requests()).toEqual(['inspect'])
			expect(await f.operations()).toMatchObject([{ id, state: 'running', step: 'list' }])
			await f.locks.release(runLeaseKey(APP, ENV), 'someone-else')
			expect(await pass()).toMatchObject({ resumed: 1, succeeded: 1 })
		})

		test('a recovery that resumes a restore is only recorded, and the pass drives it with the restore under it to the end', async () => {
			const f = await open()
			await f.deployFirst()
			const id = await f.start()
			const clone = restoreClone(id)
			// Resumed before any pass took the restore: the request that asks sends nothing and deploys nothing, since a
			// restore's deploys and dumps outlast it.
			const recovered = await startRecovery(f.deps(), { ...TARGET, operationId: id, resolution: 'resume', actor: 'user:ops' })
			expect(recovered).toMatchObject({ kind: 'started', operation: { kind: 'recovery', state: 'running', step: 'reconcile' } })
			expect(f.fake.requests()).toEqual(['inspect'])
			expect(f.state.deploys).toEqual([])

			const pass = await runBackupSchedule({ ...f.deps(), repositories: f.b.repositories, provider: f.provider })
			expect(pass).toMatchObject({ succeeded: 1, errored: 0 })
			expect(await f.operations()).toMatchObject([{ kind: 'recovery', state: 'succeeded', target_mode: 'open' }, { id, kind: 'restore' }])
			expect(f.state.deploys.map((deploy) => deploy.objects?.object)).toEqual(['application', clone])
			expect(await recordedObjects(f.b, TARGET)).toEqual({ object: clone, objects: ['application', 'rehearsal', clone] })
			expect(f.mode(clone)?.mode).toBe('open')
			expect(f.mode('application')?.mode).toBe('inspect')
			expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
		})

		test('a recovery that resumes a restore across passes never opens the frozen original before the restore fences it', async () => {
			const f = await open()
			await f.deployFirst()
			const id = await f.start()
			const clone = restoreClone(id)
			const recovered = await startRecovery(f.deps(), { ...TARGET, operationId: id, resolution: 'resume', actor: 'user:ops' })
			expect(recovered).toMatchObject({ kind: 'started' })
			// The first pass ends once the original is frozen, so the restore stops at its backup and the recovery at `resume`,
			// holding the mode it copied from the restore at `list`.
			const frozen = () => f.fake.requests().some((request) => request.startsWith('state application read-only'))
			const first = await runBackupSchedule({ ...f.deps(), repositories: f.b.repositories, provider: f.provider, passSpent: frozen })
			expect(first).toMatchObject({ unfinished: 1, errored: 0 })
			expect(await f.operations()).toMatchObject([
				{ kind: 'recovery', state: 'running', step: 'resume', target_mode: 'open' },
				{ id, state: 'running', step: 'backup', target_mode: 'read-only' },
			])
			const sent = f.fake.requests().length

			const second = await runBackupSchedule({ ...f.deps(), repositories: f.b.repositories, provider: f.provider })
			expect(second).toMatchObject({ succeeded: 1, errored: 0 })
			const requests = f.fake.requests().slice(sent)
			// The restore's own fence goes first, in the mode its step holds; nothing opens the original on the way.
			expect(requests[0]).toStartWith('state application read-only')
			expect(requests.filter((request) => request.startsWith('state application open'))).toEqual([])
			expect((await f.operations())[0]).toMatchObject({ kind: 'recovery', state: 'succeeded' })
			expect(f.mode(clone)?.mode).toBe('open')
			expect(f.mode('application')?.mode).toBe('inspect')
		})

		test('the pass carries on a recovery its request left running, which the restore under it no longer is the newest to', async () => {
			const f = await open()
			await f.deployFirst()
			const id = await f.start()
			const clone = restoreClone(id)
			f.setCrash('point')
			await expect(f.drive(id)).rejects.toBeInstanceOf(Crash)
			// The request's recovery gets no answer to where traffic goes, and ends with the recovery running.
			f.fake.fault = (sent) => sent.op === 'restore' && sent.step === 'prepare' ? 'down' : undefined
			const first = await startRecovery(f.deps(), { ...TARGET, operationId: id, resolution: 'open', actor: 'user:ops' })
			expect(first).toMatchObject({ result: 'interrupted', operation: { kind: 'recovery', state: 'running' } })
			f.fake.fault = () => undefined

			const pass = await runBackupSchedule({ ...f.deps(), repositories: f.b.repositories, provider: f.provider })
			expect(pass).toMatchObject({ succeeded: 1, errored: 0 })
			expect(await f.operations()).toMatchObject([{ kind: 'recovery', state: 'succeeded', target_mode: 'open' }, {
				id,
				state: 'failed',
				error_code: 'recovered_open',
			}])
			expect(await recordedObjects(f.b, TARGET)).toEqual({ object: clone, objects: ['application', 'rehearsal', clone] })
			expect(f.mode(clone)?.mode).toBe('open')
			expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
		})

		// The last step the clone answers, the one it then leaves unanswered, and what the next pass sends.
		for (
			const [last, next, rest] of [
				['part 2', 'part 3', ['part 3', 'link 2', 'verify', 'verify', 'complete']],
				['part 3', 'link 2', ['link 2', 'verify', 'verify', 'complete']],
				['link 2', 'verify', ['verify', 'verify', 'complete']],
				['verify', 'verify', ['verify', 'complete']],
				['verify, verify', 'complete', ['complete']],
			] as const
		) {
			test(`an import cut after ${last} goes on at ${next} in the next pass, repeating nothing the clone answered`, async () => {
				const f = await open()
				await f.deployFirst()
				const id = await f.start()
				const clone = restoreClone(id)
				const importSteps = () =>
					f.fake.sent.flatMap((sent) =>
						sent.op === 'import' && sent.object === clone ? [`${sent.step}${sent.part === undefined ? '' : ` ${sent.part}`}`] : []
					)
				let answered: string[] = []
				f.fake.fault = (sent) => {
					if (sent.op !== 'import' || sent.object !== clone) return undefined
					const request = `${sent.step}${sent.part === undefined ? '' : ` ${sent.part}`}`
					if (answered.join(', ').endsWith(last) && request === next) return 'down'
					answered.push(request)
					return undefined
				}
				expect(await f.drive(id)).toMatchObject({ result: 'interrupted', operation: { state: 'running', step: 'import' } })
				expect(answered).toEqual(['begin', 'part 1', 'part 2', 'part 3', 'link 2', 'verify', 'verify', 'complete'].slice(0, -rest.length))

				answered = []
				const before = importSteps().length
				f.fake.fault = () => undefined
				expect(await f.drive(id)).toMatchObject({ result: 'succeeded', operation: { state: 'succeeded', step: 'check' } })
				expect(importSteps().slice(before)).toEqual([...rest])
			})
		}

		describe('without progress', () => {
			const verifiesClone = (sent: Sent, clone: string) => sent.op === 'import' && sent.object === clone && sent.step === 'verify'

			for (const step of ['backup', 'verify', 'import'] as const) {
				test(`a restore whose ${step} step is never answered is opened past, as a person's recovery would`, async () => {
					const f = await open()
					await f.deployFirst()
					const id = await f.start()
					const clone = restoreClone(id)
					// Everything before it is answered, the first verification step too, which the next passes go on from.
					let verified = 0
					f.fake.fault = (sent) => {
						const never = step === 'backup'
							? sent.op === 'export' && sent.step === 'part'
							: sent.op === 'import' && sent.object === (step === 'verify' ? 'rehearsal' : clone) && sent.step === 'verify' && verified++ > 0
						return never ? 'down' : undefined
					}
					// The pass that reaches the step, then twelve that begin at it.
					for (let pass = 0; pass <= 12; pass++) {
						expect(await f.drive(id)).toMatchObject({ result: 'interrupted', operation: { id, state: 'running', step } })
					}
					expect(f.mode('application')?.mode).toBe('read-only')
					const deploys = f.timeline().filter((request) => request.startsWith('deploy')).length
					expect(await f.drive(id)).toMatchObject({ result: 'succeeded', operation: { kind: 'recovery', actor: 'schedule', target_mode: 'open' } })
					expect(f.timeline().filter((request) => request.startsWith('deploy')).length).toBe(deploys)
					expect(await f.operations()).toMatchObject([
						{ kind: 'recovery', state: 'succeeded', recovers_operation_id: id },
						{ id, state: 'failed', error_code: NO_PROGRESS_CODE },
					])
					expect(f.mode('application')?.mode).toBe('open')
					expect(f.mode(clone)?.mode).toBe('inspect')
					expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
					expect(await recoveryTarget(f.b, TARGET)).toBeNull()
					expect(await recordedObjects(f.b, TARGET)).toMatchObject({ object: 'application' })
					// Nothing is stuck: another restore starts.
					f.fake.fault = () => undefined
					expect(await f.drive(await f.start())).toMatchObject({ result: 'succeeded' })
				})
			}

			test('one answered step starts the count again, also when the pass that recorded it died', async () => {
				const f = await open()
				await f.deployFirst()
				const id = await f.start()
				const clone = restoreClone(id)
				let last = false
				let answered = false
				f.fake.fault = (sent) => {
					if (!verifiesClone(sent, clone)) return undefined
					if (!last) return 'down'
					if (answered) throw new Crash()
					answered = true
					return undefined
				}
				for (let pass = 0; pass < 12; pass++) await f.drive(id)
				last = true
				await expect(f.drive(id)).rejects.toBeInstanceOf(Crash)
				expect(await f.restoreRow()).toMatchObject({ stalled_passes: 12 })
				last = false
				for (let pass = 1; pass <= 12; pass++) {
					expect(await f.drive(id)).toMatchObject({ result: 'interrupted', operation: { id } })
					expect(await f.restoreRow()).toMatchObject({ stalled_passes: pass })
				}
				f.fake.fault = () => undefined
				expect(await f.drive(id)).toMatchObject({ operation: { kind: 'recovery', state: 'succeeded' } })
			})

			test('a dump that begins only in the last pass allowed goes on', async () => {
				const f = await open()
				await f.deployFirst()
				const id = await f.start()
				let down = 'begin'
				f.fake.fault = (sent) => sent.op === 'export' && sent.step === down ? 'down' : undefined
				for (let pass = 0; pass < 12; pass++) await f.drive(id)
				down = 'part'
				await f.drive(id)
				expect(await f.restoreRow()).toMatchObject({ stalled_passes: 12 })
				f.fake.fault = () => undefined
				expect(await f.drive(id)).toMatchObject({ result: 'succeeded', operation: { id, kind: 'restore' } })
			})

			test('a dump that starts again every other pass, and never records a part, does not count as progress', async () => {
				const f = await open()
				await f.deployFirst()
				const id = await f.start()
				let begun = false
				let refused = false
				f.fake.fault = (sent) => {
					if (sent.op !== 'export') return undefined
					if (sent.step === 'part' || refused) return 'down'
					if (begun) {
						begun = false
						refused = true
						return { refused: 'ledger_mismatch' }
					}
					begun = true
					return undefined
				}
				let passes = 0
				for (; passes < 30 && (await f.operations())[0]?.kind === 'restore'; passes++) {
					refused = false
					await f.drive(id)
				}
				expect(passes).toBeLessThan(20)
				expect(await f.operations()).toMatchObject([{ kind: 'recovery', state: 'succeeded' }, { id, error_code: NO_PROGRESS_CODE }])
				expect(f.mode('application')?.mode).toBe('open')
			})

			test('a pass that died once the original was open leaves the same reason to the next one', async () => {
				const f = await open()
				await f.deployFirst()
				const id = await f.start()
				const clone = restoreClone(id)
				f.fake.fault = (sent) => verifiesClone(sent, clone) ? 'down' : undefined
				for (let pass = 0; pass <= 12; pass++) await f.drive(id)
				const died = spyOn(f.b.repositories.dataOperations, 'fail').mockImplementationOnce(() => Promise.reject(new Crash()))
				await expect(f.drive(id)).rejects.toBeInstanceOf(Crash)
				died.mockRestore()
				expect(await f.operations()).toMatchObject([{ kind: 'recovery', state: 'running', step: 'open' }, { id, state: 'running' }])
				expect(f.mode('application')?.mode).toBe('open')
				await runBackupSchedule({ ...f.deps(), repositories: f.b.repositories, provider: f.provider })
				expect(await f.operations()).toMatchObject([{ kind: 'recovery', state: 'succeeded' }, { id, state: 'failed', error_code: NO_PROGRESS_CODE }])
			})

			test('a restore that gets one answer in each pass never comes near the limit', async () => {
				const f = await open()
				await f.deployFirst()
				f.fake.parts = 8
				f.fake.deferred = new Set([2, 5])
				const id = await f.start()
				let answers = 0
				// A resumed dump sends its `begin` again, which records nothing.
				f.fake.fault = (sent) => {
					if ((sent.op === 'export' || sent.op === 'import') && sent.step !== 'begin') answers++
					return undefined
				}
				const counts: number[] = []
				while ((await f.operations())[0]?.state === 'running' && counts.length < 100) {
					answers = 0
					await runBackupSchedule({ ...f.deps(), repositories: f.b.repositories, provider: f.provider, passSpent: () => answers > 0 })
					counts.push((await f.restoreRow())?.stalled_passes ?? 0)
				}
				expect(await f.operations()).toMatchObject([{ id, state: 'succeeded' }])
				expect(counts.length).toBeGreaterThan(25)
				expect(Math.max(...counts)).toBeLessThanOrEqual(1)
			})

			test('a restore a person resumed has its own hour, and is then opened past through the resumption', async () => {
				const f = await open()
				await f.deployFirst()
				const id = await f.start()
				const clone = restoreClone(id)
				f.fake.fault = (sent) => verifiesClone(sent, clone) ? 'down' : undefined
				for (let pass = 0; pass <= 12; pass++) await f.drive(id)
				expect(await startRecovery(f.deps(), { ...TARGET, operationId: id, resolution: 'resume', actor: 'user:ops' })).toMatchObject({ kind: 'started' })
				const pass = async () => await runBackupSchedule({ ...f.deps(), repositories: f.b.repositories, provider: f.provider })
				for (let passes = 0; passes < 12; passes++) await pass()
				expect(await f.operations()).toMatchObject([{ kind: 'recovery', state: 'running', actor: 'user:ops' }, { id, state: 'running' }])
				await pass()
				expect(await f.operations()).toMatchObject([
					{ kind: 'recovery', state: 'succeeded', actor: 'schedule' },
					{ kind: 'recovery', state: 'failed', error_code: NO_PROGRESS_CODE },
					{ id, state: 'failed', error_code: NO_PROGRESS_CODE },
				])
				expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
			})

			test('an original that does not answer its opening is opened by a later pass, with the same reason', async () => {
				const f = await open()
				await f.deployFirst()
				const id = await f.start()
				const clone = restoreClone(id)
				f.fake.fault = (sent) => verifiesClone(sent, clone) ? 'down' : undefined
				for (let pass = 0; pass <= 12; pass++) await f.drive(id)
				f.fake.fault = () => 'down'
				expect(await f.drive(id)).toMatchObject({ result: 'interrupted', operation: { kind: 'recovery', state: 'running' } })
				f.fake.fault = () => undefined
				await runBackupSchedule({ ...f.deps(), repositories: f.b.repositories, provider: f.provider })
				expect(await f.operations()).toMatchObject([{ kind: 'recovery', state: 'succeeded' }, { id, state: 'failed', error_code: NO_PROGRESS_CODE }])
				expect(f.mode('application')?.mode).toBe('open')
			})

			// What the rewound original never answers, and the backup that leaves: only a complete dump can be downloaded later.
			for (
				const [name, never, backup] of [
					['a part of its dump', (sent: Sent) => sent.op === 'export' && sent.step === 'part', { rehearsal: 'pending', error_code: NO_PROGRESS_CODE }],
					[
						'the rehearsal of its dump',
						(sent: Sent) => sent.op === 'import' && sent.object === 'rehearsal' && sent.step === 'verify',
						{ rehearsal: 'failed', error_code: REHEARSAL_FAILED_CODE, rehearsal_code: NO_PROGRESS_CODE, parts: 3 },
					],
					['anything', (sent: Sent) => 'object' in sent && sent.object === 'application', null],
				] as const
			) {
				test(`a restore whose rewound original never answers ${name} ends export_failed with the clone serving`, async () => {
					const f = await open()
					await f.deployFirst()
					const id = await f.start()
					const clone = restoreClone(id)
					f.fake.fault = async (sent) => (await f.operations())[0]?.step === 'check' && never(sent) ? 'down' : undefined
					for (let pass = 0; pass <= 12; pass++) {
						expect(await f.drive(id)).toMatchObject({ result: 'interrupted', operation: { id, state: 'running', step: 'check' } })
					}
					const sent = f.fake.sent.length
					expect(await f.drive(id)).toMatchObject({ result: 'failed', operation: { id, state: 'failed', error_code: EXPORT_FAILED_CODE } })
					// It ends without the object that does not answer: only the clone is asked, to be open.
					expect(f.fake.sent.slice(sent)).toMatchObject([{ op: 'state', object: clone, mode: 'open' }])
					expect(f.mode(clone)?.mode).toBe('open')
					expect(f.mode('application')?.mode).toBe('inspect')
					expect(await recordedObjects(f.b, TARGET)).toMatchObject({ object: clone })
					const rewound = (await f.backups()).filter((row) => row.rewound === 1)
					expect(rewound).toMatchObject(backup === null ? [] : [{ state: 'failed', ...backup }])
					// Nothing is stuck: deploys and another restore start.
					expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
					expect(await recoveryTarget(f.b, TARGET)).toMatchObject({ operation: { id }, resolutions: ['open'] })
					f.fake.fault = () => undefined
					expect(await f.drive(await f.start())).toMatchObject({ result: 'succeeded' })
				})
			}

			test('a rewound backup that gets one answer in each pass is taken to its end', async () => {
				const f = await open()
				await f.deployFirst()
				f.fake.parts = 8
				const id = await f.start()
				let answers = 0
				f.fake.fault = async (sent) => {
					if ((await f.operations())[0]?.step !== 'check') return undefined
					if ((sent.op === 'export' || sent.op === 'import') && sent.step !== 'begin' && answers++ > 0) return 'down'
					return undefined
				}
				let passes = 0
				for (; passes < 60 && (await f.operations())[0]?.state === 'running'; passes++) {
					answers = 0
					await f.drive(id)
				}
				expect(passes).toBeGreaterThan(13)
				expect(await f.operations()).toMatchObject([{ id, state: 'succeeded' }])
			})

			for (const died of [false, true]) {
				test(`a resumed opening the rewound original never answers ends with the clone open${died ? ', also after a pass that died in it' : ''}`, async () => {
					const f = await open()
					await f.deployFirst()
					const id = await f.start()
					const clone = restoreClone(id)
					let silent = false
					f.fake.fault = async (sent) => {
						silent ||= (await f.operations())[0]?.step === 'check'
						return silent && 'object' in sent && sent.object === 'application' ? 'down' : undefined
					}
					await f.drive(id)
					// The opening waits for the original; its resumption closes the clone first and then waits for the same.
					const opening = await startRecovery(f.deps(), { ...TARGET, operationId: id, resolution: 'open', actor: 'user:ops' })
					expect(opening).toMatchObject({ kind: 'driven', result: 'interrupted' })
					const openingId = (await f.operations())[0]?.id ?? ''
					expect(await startRecovery(f.deps(), { ...TARGET, operationId: openingId, resolution: 'resume', actor: 'user:ops' })).toMatchObject({
						kind: 'started',
					})
					const pass = async () => await runBackupSchedule({ ...f.deps(), repositories: f.b.repositories, provider: f.provider })
					for (let passes = 0; passes < 12; passes++) await pass()
					expect(f.mode(clone)?.mode).toBe('closed')
					if (died) {
						const records = f.b.repositories.dataOperations
						const fail = records.fail.bind(records)
						const crash = spyOn(records, 'fail').mockImplementationOnce(fail).mockImplementationOnce(() => Promise.reject(new Crash()))
						await pass()
						crash.mockRestore()
						expect(await f.operations()).toMatchObject([{ state: 'running' }, { id: openingId, state: 'running' }, { id, state: 'failed' }])
					}
					await pass()
					expect(await f.operations()).toMatchObject([
						{ kind: 'recovery', state: 'failed', error_code: EXPORT_FAILED_CODE },
						{ id: openingId, state: 'failed', error_code: EXPORT_FAILED_CODE },
						{ id, state: 'failed', error_code: EXPORT_FAILED_CODE },
					])
					expect(f.mode(clone)?.mode).toBe('open')
					expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
				})
			}

			test('a rewound backup a person resumed ends with its resumption, and the environment stays open', async () => {
				const f = await open()
				await f.deployFirst()
				const id = await f.start()
				f.fake.fault = async (sent) => {
					const [newest] = await f.operations()
					const restore = newest?.kind === 'recovery' ? (await f.operations())[1] : newest
					return restore?.step === 'check' && sent.op === 'export' && sent.step === 'part' ? 'down' : undefined
				}
				for (let pass = 0; pass <= 12; pass++) await f.drive(id)
				expect(await startRecovery(f.deps(), { ...TARGET, operationId: id, resolution: 'resume', actor: 'user:ops' })).toMatchObject({ kind: 'started' })
				const pass = async () => await runBackupSchedule({ ...f.deps(), repositories: f.b.repositories, provider: f.provider })
				for (let passes = 0; passes < 12; passes++) await pass()
				expect(await f.operations()).toMatchObject([{ kind: 'recovery', state: 'running' }, { id, state: 'running' }])
				await pass()
				expect(await f.operations()).toMatchObject([
					{ kind: 'recovery', state: 'failed', error_code: EXPORT_FAILED_CODE },
					{ id, state: 'failed', error_code: EXPORT_FAILED_CODE },
				])
				expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
			})

			test('a restore whose clone may already serve is left to a person', async () => {
				const f = await open()
				await f.deployFirst()
				const id = await f.start()
				const clone = restoreClone(id)
				f.fake.fault = (sent) => sent.op !== 'export' && f.mode(clone)?.mode === 'open' && sent.object === clone ? 'down' : undefined
				for (let pass = 0; pass < 20; pass++) await f.drive(id)
				expect(await f.operations()).toMatchObject([{ id, kind: 'restore', state: 'running' }])
				expect(await f.restoreRow()).toMatchObject({ stalled_passes: 0 })
			})
		})

		test('a restore whose verification takes longer than a pass ends', async () => {
			const f = await open()
			await f.deployFirst()
			const id = await f.start()
			let ms = NOW * 1000
			f.fake.fault = (sent) => {
				ms += 500
				if (sent.op === 'import' && sent.object === restoreClone(id) && sent.step === 'verify') ms += BACKUP_PASS_MS
				return undefined
			}
			let passes = 0
			for (; passes < 20 && (await f.operations())[0]?.state === 'running'; passes++) {
				await runBackupSchedule({
					...f.deps(),
					clock: () => ms,
					wait: (waited) => {
						ms += waited
						return Promise.resolve()
					},
					repositories: f.b.repositories,
					provider: f.provider,
				})
			}
			expect((await f.operations()).find((operation) => operation.id === id)).toMatchObject({ state: 'succeeded' })
			expect(f.mode(restoreClone(id))?.mode).toBe('open')
		})

		test('an environment without a recorded pointer deploys the defaults', async () => {
			const f = await open()
			await f.deployFirst()
			const second = await f.run()
			expect(await executeDeploy(f.runDeps(), { runId: second })).toEqual({ runId: second, status: 'succeeded' })
			expect(f.state.deploys.map((deploy) => deploy.objects)).toEqual([DEFAULTS])
			expect(await f.b.repositories.applicationObjects.get(APP, ENV)).toBeNull()
		})

		test('a failed listing deploy fails the restore before anything is frozen, and the pointer stays', async () => {
			const f = await open()
			await f.deployFirst()
			f.state.verdict = () => 'failed'
			expect(await f.restore()).toMatchObject({ result: 'failed', operation: { state: 'failed', step: 'list', error_code: LIST_FAILED_CODE } })
			expect(f.fake.requests()).toEqual(['inspect', 'state application open @2'])
			expect(await f.b.repositories.applicationObjects.get(APP, ENV)).toBeNull()
			expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
		})

		test("a restore's deploy that would bring a new migration changing stored data is refused before any deploy or freeze", async () => {
			const f = await open()
			await f.deployFirst()
			// The restore redeploys the commit that runs, but from the app's current directory, which now holds a purge.
			await f.b.repositories.registry.updateApp(APP, { workerDir: NEXT_ROOT })
			expect(await f.restore()).toMatchObject({ result: 'failed', operation: { state: 'failed', step: 'list', error_code: LIST_FAILED_CODE } })
			expect(f.state.deploys).toEqual([])
			expect(f.fake.requests()).toEqual(['inspect', 'state application open @2'])
			expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
			const listRun = (await f.restoreRow())?.list_run_id ?? ''
			expect([...f.logs.values()].join('\n')).toContain(
				`\`${PURGE}\` may change stored data, and the version running does not hold it: a restore's deploy brings no such migration`,
			)
			expect((await f.b.repositories.runs.getRun(listRun))?.status).toBe('failed')
		})

		test('a runner that does not forward the pointer is caught by the listing, before anything is frozen', async () => {
			const f = await open()
			await f.deployFirst()
			f.state.forwards = false
			expect(await f.restore()).toMatchObject({ result: 'failed', operation: { state: 'failed', step: 'list', error_code: OBJECTS_NOT_DEPLOYED_CODE } })
			const clone = restoreClone((await f.operations())[0]?.id ?? '')
			expect(f.timeline()).toEqual(['inspect', 'state application open @2', 'deploy application', `inspect ${clone}`])
			expect(await f.b.repositories.applicationObjects.get(APP, ENV)).toBeNull()
			expect(f.mode('application')).toEqual({ generation: 2, mode: 'open' })
			expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
		})

		for (
			const [what, fault, code] of [
				[
					'backup',
					(sent: Sent) => sent.op === 'export' && sent.part === 2 ? { refused: 'row_too_large' as const, table: 't2' } : undefined,
					BACKUP_FAILED_CODE,
				],
				[
					'rehearsal',
					(sent: Sent) =>
						sent.op === 'import' && sent.object === 'rehearsal' && sent.step === 'verify'
							? { refused: 'verify_mismatch' as const, table: 't1' }
							: undefined,
					REHEARSAL_FAILED_CODE,
				],
			] as const
		) {
			test(`a failed ${what} opens the original again at a new generation`, async () => {
				const f = await open()
				await f.deployFirst()
				f.fake.fault = fault
				expect(await f.restore()).toMatchObject({ result: 'failed', operation: { state: 'failed', step: 'open', generation: 4, error_code: code } })
				expect(f.fake.requests().at(-1)).toBe('state application open @4')
				expect(f.fake.requests().filter((request) => request.startsWith('state application-'))).toEqual([])
				expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
			})
		}

		test('a refused import discards the clone and opens the original again; the same backup is not retried', async () => {
			const f = await open()
			await f.deployFirst()
			f.fake.fault = (sent) =>
				sent.op === 'import' && sent.object !== 'rehearsal' && sent.step === 'part' && sent.part === 2
					? { refused: 'part_mismatch', table: 'notes' }
					: undefined
			expect(await f.restore()).toMatchObject({
				result: 'failed',
				operation: { state: 'failed', step: 'open', generation: 4, error_code: IMPORT_FAILED_CODE },
			})
			const clone = restoreClone((await f.operations())[0]?.id ?? '')
			expect(f.fake.requests().slice(-3)).toEqual([`import ${clone} part 2 @3`, `import ${clone} discard @3`, 'state application open @4'])
			expect(f.fake.imports.get(clone)).toMatchObject({ marker: null, tables: false })
			expect(f.state.deploys).toHaveLength(1)
			expect(await f.restoreRow()).toMatchObject({ failure: IMPORT_FAILED_CODE })
			expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
			// The clone's refusal is on the operation: the code and the table it named.
			const [failed] = await f.operations()
			if (failed === undefined) throw new Error('no operation')
			expect(toDataOperationDto(failed).importRefusal).toEqual({ code: 'part_mismatch', table: 'notes' })
		})

		test('a pointer deploy no provider accepted fences the clone back and opens the original', async () => {
			const f = await open()
			await f.deployFirst()
			f.state.verdict = (objects) => objects?.object === 'application' ? 'succeeded' : 'not_accepted'
			expect(await f.restore()).toMatchObject({
				result: 'failed',
				operation: { state: 'failed', step: 'open', generation: 5, error_code: POINT_FAILED_CODE },
			})
			const clone = restoreClone((await f.operations())[0]?.id ?? '')
			expect(f.timeline().slice(-3)).toEqual([`deploy ${clone}`, `state ${clone} inspect @5`, 'state application open @5'])
			expect(await recordedObjects(f.b, TARGET)).toEqual({ object: 'application', objects: ['application', 'rehearsal', clone] })
			expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
		})

		test('a pointer deploy whose accepted run changed nothing opens the original at once, with no wait and no deploy back', async () => {
			const f = await open()
			await f.deployFirst()
			f.state.verdict = (objects) => objects?.object === 'application' ? 'succeeded' : 'untouched'
			const started = f.clock.ms
			expect(await f.restore()).toMatchObject({
				result: 'failed',
				operation: { state: 'failed', step: 'open', generation: 5, error_code: POINT_FAILED_CODE },
			})
			const clone = restoreClone((await f.operations())[0]?.id ?? '')
			expect(f.timeline().slice(-3)).toEqual([`deploy ${clone}`, `state ${clone} inspect @5`, 'state application open @5'])
			expect(f.state.deploys.map((deploy) => deploy.objects?.object)).toEqual(['application', clone])
			expect(f.clock.ms - started).toBeLessThan(60_000)
			expect(await recordedObjects(f.b, TARGET)).toEqual({ object: 'application', objects: ['application', 'rehearsal', clone] })
			expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
		})

		test('a recovery after a pointer deploy that changed nothing opens the original without a deploy back', async () => {
			const f = await open()
			await f.deployFirst()
			const id = await f.start()
			f.state.verdict = (objects) => objects?.object === 'application' ? 'succeeded' : 'untouched'
			f.setCrash('point')
			await expect(f.drive(id)).rejects.toBeInstanceOf(Crash)
			const crashed = f.clock.ms
			expect(await startRecovery(f.deps(), { ...TARGET, operationId: id, resolution: 'open', actor: 'user:ops' })).toMatchObject({
				result: 'succeeded',
			})
			expect(f.clock.ms - crashed).toBeLessThan(60_000)
			expect(f.state.deploys.map((deploy) => deploy.objects?.object)).toEqual(['application', restoreClone(id)])
			expect(f.mode('application')?.mode).toBe('open')
			expect(f.mode(restoreClone(id))?.mode).toBe('inspect')
		})

		for (const live of [false, true]) {
			test(`a recovery after a failed deploy back starts a new one and opens the original when it succeeds: failed ${live ? 'after' : 'before'} it went live`, async () => {
				const f = await open()
				await f.deployFirst()
				let broken = false
				f.state.verdict = (objects) => {
					if (objects?.object !== 'application') broken = true
					return broken ? 'failed' : 'succeeded'
				}
				expect(await f.restore()).toMatchObject({ result: 'failed', operation: { step: 'revert', error_code: REVERT_FAILED_CODE } })
				const id = (await f.operations())[0]?.id ?? ''
				const clone = restoreClone(id)
				const recover = async () => {
					const target = await recoveryTarget(f.b, TARGET)
					if (target === null) throw new Error('nothing to recover')
					return await startRecovery(f.deps(), { ...TARGET, operationId: target.operation.id, resolution: 'open', actor: 'user:ops' })
				}
				const revertRun = async () => (await f.b.repositories.restores.get(id))?.revert_run_id
				const runs = [await revertRun()]
				// The provider deployed it, then a later step of the run failed, as an unavailable IAM does.
				if (live) await f.b.db.prepare('UPDATE runs SET deployed_at = finished_at WHERE id = ?').bind(runs[0] ?? '').run()
				// The deploys still fail: the recovery tries one of its own and leaves the environment closed, to be recovered again.
				expect(await recover()).toMatchObject({ result: 'failed', operation: { error_code: REVERT_FAILED_CODE } })
				runs.push(await revertRun())
				expect(f.state.deploys.map((deploy) => deploy.objects?.object)).toEqual(['application', clone, 'application', 'application'])
				expect(f.mode('application')?.mode).toBe('inspect')

				f.state.verdict = () => 'succeeded'
				expect(await recover()).toMatchObject({ result: 'succeeded' })
				runs.push(await revertRun())
				expect(new Set(runs).size).toBe(3)
				expect(f.state.deploys).toHaveLength(5)
				expect(f.fake.serving).toBe('application')
				expect(await recordedObjects(f.b, TARGET)).toEqual({ object: 'application', objects: ['application', 'rehearsal', clone] })
				expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
				expect(f.mode('application')?.mode).toBe('open')
				expect(f.mode(clone)?.mode).toBe('inspect')
				expect(await recoveryTarget(f.b, TARGET)).toBeNull()
				expect(await executeDeploy(f.runDeps(), { runId: await f.run() })).toMatchObject({ status: 'succeeded' })
				expect(f.fake.serving).toBe('application')
			})
		}

		for (const variant of ['failed', 'ignored'] as const) {
			test(`a pointer deploy that left the original serving is refuted by prepare and pointed back before anything is armed: ${variant}`, async () => {
				const f = await open()
				await f.deployFirst()
				// A provider failed the deploy after accepting it, or the deployed version did not take the serving object.
				if (variant === 'failed') f.state.verdict = (objects) => objects?.object === 'application' ? 'succeeded' : 'failed'
				else f.state.ignoresServing = true
				const started = f.clock.ms
				expect(await f.restore()).toMatchObject({
					result: 'failed',
					operation: { state: 'failed', step: 'open', generation: 5, error_code: POINTER_NOT_DEPLOYED_CODE },
				})
				const clone = restoreClone((await f.operations())[0]?.id ?? '')
				// The original is asked again until the replaced version's deadline, past which its answer refutes the deploy.
				const timeline = f.timeline()
				const pointed = timeline.indexOf(`deploy ${clone}`)
				const asked = timeline.slice(pointed + 1, timeline.indexOf('deploy application', pointed))
				expect(asked.length).toBeGreaterThan(1)
				expect(new Set(asked)).toEqual(new Set(['restore application prepare @4']))
				expect(f.clock.ms - started).toBeGreaterThanOrEqual((NEW_VERSION_DEADLINE_S - 1) * 1000)
				expect(timeline.slice(-3)).toEqual(['deploy application', `state ${clone} inspect @5`, 'state application open @5'])
				expect(await f.restoreRow()).toMatchObject({ failure: POINTER_NOT_DEPLOYED_CODE, target_bookmark: null, arms: 0 })
				expect(await recordedObjects(f.b, TARGET)).toEqual({ object: 'application', objects: ['application', 'rehearsal', clone] })
				expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
			})
		}

		test("the original's instance that keeps the replaced version for a while does not refute the pointer deploy", async () => {
			const f = await open()
			await f.deployFirst()
			// Cloudflare's deferred code update: the original's running instance answers as the serving object until it restarts.
			f.state.ignoresServing = true
			let prepares = 0
			f.fake.fault = (sent) => {
				// The sentinel is the restore's operation id, which names the clone.
				if (sent.op === 'restore' && sent.step === 'prepare' && ++prepares === 3) f.fake.serving = restoreClone(sent.sentinel)
				return undefined
			}
			expect(await f.restore()).toMatchObject({ result: 'succeeded' })
			const clone = restoreClone((await f.operations())[0]?.id ?? '')
			expect(prepares).toBe(3)
			expect(f.state.deploys.map((deploy) => deploy.objects?.object)).toEqual(['application', clone])
			expect(await recordedObjects(f.b, TARGET)).toMatchObject({ object: clone })
			expect(await f.restoreRow()).toMatchObject({ failure: null })
		})

		test("a pass that ends in the wait leaves it to the next, which counts to the same deadline from the pointer deploy's end", async () => {
			const f = await open()
			await f.deployFirst()
			f.state.ignoresServing = true
			const asked: number[] = []
			f.fake.fault = (sent) => {
				if (sent.op === 'restore' && sent.step === 'prepare') asked.push(f.clock.ms)
				return undefined
			}
			const id = await f.start()
			const pass = () => runBackupSchedule({ ...f.deps(), repositories: f.b.repositories, provider: f.provider })
			// BACKUP_PASS_MS (4 min) ends the first pass inside the wait (6 min).
			expect(await pass()).toMatchObject({ resumed: 1, unfinished: 1 })
			expect(await f.operations()).toMatchObject([{ id, state: 'running', step: 'serve' }])
			expect(await pass()).toMatchObject({ resumed: 1, failed: 1 })
			expect(await f.operations()).toMatchObject([{ id, state: 'failed', error_code: POINTER_NOT_DEPLOYED_CODE }])
			// One deadline across both passes: counted from the resumed pass instead, the asking would span at least 4 + 6 minutes.
			const span = (asked.at(-1) ?? 0) - (asked[0] ?? 0)
			expect(span).toBeGreaterThan((NEW_VERSION_DEADLINE_S - 30) * 1000)
			expect(span).toBeLessThan((NEW_VERSION_DEADLINE_S + 30) * 1000)
		})

		test('a pointer deploy that failed after its version went live goes on once the clone is confirmed', async () => {
			const f = await open()
			await f.deployFirst()
			f.state.verdict = (objects) => objects?.object === 'application' ? 'succeeded' : 'failed_live'
			expect(await f.restore()).toMatchObject({ result: 'succeeded' })
			const clone = restoreClone((await f.operations())[0]?.id ?? '')
			expect(await recordedObjects(f.b, TARGET)).toMatchObject({ object: clone })
		})

		test('a clone whose boot fails is never pointed back: an earlier instance may have served, so the restore waits for its boot', async () => {
			const f = await open()
			await f.deployFirst()
			f.state.cloneBoots = false
			// Three lost `migrate` answers and a view that reports a failed boot: neither says the clone never served a request.
			expect(await f.restore()).toMatchObject({ result: 'interrupted', operation: { state: 'running', step: 'serve' } })
			const clone = restoreClone((await f.operations())[0]?.id ?? '')
			expect(f.timeline().slice(-6)).toEqual([
				`deploy ${clone}`,
				'restore application prepare @4',
				`migrate ${clone} @4`,
				`migrate ${clone} @4`,
				`migrate ${clone} @4`,
				`inspect ${clone}`,
			])
			expect(f.state.deploys.map((deploy) => deploy.objects?.object)).toEqual(['application', clone])
			expect(await f.restoreRow()).toMatchObject({ failure: null, arms: 0 })
			expect(await recordedObjects(f.b, TARGET)).toMatchObject({ object: clone })
			expect(f.mode(clone)).toEqual({ generation: 4, mode: 'open' })
			expect(f.mode('application')).toEqual({ generation: 4, mode: 'inspect' })
			// Once the clone boots, the next turn goes on from `serve`, with the bookmarks `prepare` recorded.
			f.fake.bootFailures.delete(clone)
			expect(await f.drive()).toMatchObject({ result: 'succeeded' })
			expect(f.state.deploys).toHaveLength(2)
			expect(f.fake.requests().filter((request) => request.includes('prepare'))).toEqual(['restore application prepare @4'])
		})

		test('a clone that has not booted is never taken as serving: without a boot answer nothing is rewound', async () => {
			const f = await open()
			await f.deployFirst()
			// An idle clone: its view shows no boot failure, and nothing confirms that it booted.
			f.fake.fault = (sent) => sent.op === 'migrate' && sent.object !== 'application' ? 'down' : undefined
			expect(await f.restore()).toMatchObject({ result: 'interrupted', operation: { state: 'running', step: 'serve' } })
			expect(f.fake.requests().filter((request) => request.startsWith('restore'))).toEqual(['restore application prepare @4'])
			expect(f.mode('application')).toEqual({ generation: 4, mode: 'inspect' })
			f.fake.fault = () => undefined
			expect(await f.drive()).toMatchObject({ result: 'succeeded' })
		})

		test('a target time outside the recovery window leaves the clone serving and fails with bookmark_unavailable', async () => {
			const f = await open()
			await f.deployFirst()
			f.fake.bookmarkUnavailable = true
			expect(await f.restore()).toMatchObject({ result: 'failed', operation: { state: 'failed', step: 'serve', error_code: BOOKMARK_UNAVAILABLE_CODE } })
			const clone = restoreClone((await f.operations())[0]?.id ?? '')
			expect(f.timeline().slice(-2)).toEqual([`deploy ${clone}`, 'restore application prepare @4'])
			expect(await recordedObjects(f.b, TARGET)).toMatchObject({ object: clone })
			expect(f.fake.serving).toBe(clone)
			expect(f.mode(clone)).toEqual({ generation: 4, mode: 'open' })
			expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
		})

		test("prepare's bookmarks are recorded, and the arm counted, before the arm is sent", async () => {
			const f = await open()
			await f.deployFirst()
			const seen: unknown[] = []
			f.fake.fault = async (sent) => {
				if (sent.op === 'restore' && sent.step === 'arm') seen.push(await f.restoreRow())
				return undefined
			}
			expect(await f.restore()).toMatchObject({ result: 'succeeded' })
			expect(seen).toMatchObject([{ current_bookmark: 'bookmark-0009', target_bookmark: 'bookmark-0005', arms: 1, undo_bookmark: null }])
		})

		test('a lost arm answer is resolved by verify, never by a blind second arm', async () => {
			const f = await open()
			await f.deployFirst()
			f.fake.fault = (sent) => sent.op === 'restore' && sent.step === 'arm' ? 'lose' : undefined
			expect(await f.restore()).toMatchObject({ result: 'succeeded', operation: { state: 'succeeded', step: 'check' } })
			expect(f.fake.requests().filter((request) => request.startsWith('restore'))).toEqual([
				'restore application prepare @4',
				'restore application arm @5',
				'restore application verify',
			])
			expect(await f.restoreRow()).toMatchObject({ arms: 1, undo_bookmark: null })
		})

		test('an arm that never resets the original is armed again after each verify, then fails', async () => {
			const f = await open()
			await f.deployFirst()
			f.fake.resets = false
			expect(await f.restore()).toMatchObject({ result: 'failed', operation: { state: 'failed', step: 'rewind', error_code: REWIND_FAILED_CODE } })
			expect(f.fake.requests().filter((request) => request.startsWith('restore'))).toEqual([
				'restore application prepare @4',
				'restore application arm @5',
				'restore application verify',
				'restore application arm @5',
				'restore application verify',
				'restore application arm @5',
				'restore application verify',
			])
			expect(await f.restoreRow()).toMatchObject({ arms: 3 })
			expect(f.fake.serving).toBe(restoreClone((await f.operations())[0]?.id ?? ''))
		})

		test('a rewound original whose ledger the clone does not hold stays inspect and fails for an operator', async () => {
			const f = await open()
			await f.deployFirst()
			f.fake.rewoundLedger = [{ ...APPLIED, checksum: 'b'.repeat(64) }]
			expect(await f.restore()).toMatchObject({ result: 'failed', operation: { state: 'failed', step: 'check', error_code: UNEXPECTED_SCHEMA_CODE } })
			expect(f.mode('application')).toEqual({ generation: 5, mode: 'inspect' })
		})

		const EXPORT_FAULTS: ReadonlyArray<{ readonly name: string; readonly op: 'export' | 'import'; readonly backupFailure: object }> = [
			{ name: 'export', op: 'export', backupFailure: { error_code: 'verify_mismatch', rehearsal: 'pending' } },
			{ name: 'rehearsal', op: 'import', backupFailure: { error_code: REHEARSAL_FAILED_CODE, rehearsal: 'failed', rehearsal_code: 'verify_mismatch' } },
		]
		for (const { name, op, backupFailure } of EXPORT_FAULTS) {
			test(`a refused ${name} of the rewound original fails export_failed with the clone serving and the original inspect`, async () => {
				const f = await open()
				await f.deployFirst()
				f.fake.fault = (sent) => (sent.op === op && sent.generation === 5 ? { refused: 'verify_mismatch' } : undefined)
				const id = await f.start()
				expect(await f.drive(id)).toMatchObject({ result: 'failed', operation: { state: 'failed', step: 'check', error_code: EXPORT_FAILED_CODE } })
				const clone = restoreClone(id)
				expect(await recordedObjects(f.b, TARGET)).toEqual({ object: clone, objects: ['application', 'rehearsal', clone] })
				expect(f.mode(clone)).toEqual({ generation: 4, mode: 'open' })
				expect(f.mode('application')).toEqual({ generation: 5, mode: 'inspect' })
				expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
				const rewound = (await f.backups()).find((backup) => backup.rewound === 1)
				expect(rewound).toMatchObject({ state: 'failed', ...backupFailure })
			})
		}

		for (
			const point of [{ op: 'export', step: 'part' }, { op: 'export', step: 'complete' }, { op: 'import', step: 'part' }, {
				op: 'import',
				step: 'verify',
			}]
		) {
			test(`a successor resumes the rewound original's backup where its holder died at ${point.op} ${point.step}`, async () => {
				const f = await open()
				await f.deployFirst()
				f.fake.rewoundRows = 1
				const id = await f.start()
				let crashed = false
				f.fake.fault = (sent) => {
					if (crashed || (sent.op !== 'export' && sent.op !== 'import') || sent.op !== point.op) return undefined
					if (sent.generation !== 5 || sent.step !== point.step || (sent.part !== undefined && sent.part !== 2)) return undefined
					if (sent.op === 'import' && sent.object !== 'rehearsal') return undefined
					crashed = true
					throw new Crash()
				}
				await expect(f.drive(id)).rejects.toBeInstanceOf(Crash)
				expect(await f.operations()).toMatchObject([{ kind: 'restore', state: 'running', step: 'check' }])
				const begins = f.fake.sent.filter((sent) => sent.op === 'export' && sent.step === 'begin').length
				expect(await f.drive(id)).toMatchObject({ result: 'succeeded', operation: { state: 'succeeded', step: 'check' } })
				// The successor replays the dump's `begin` once, under the recorded dump id, and takes no second backup.
				expect(f.fake.sent.filter((sent) => sent.op === 'export' && sent.step === 'begin')).toHaveLength(begins + (point.op === 'export' ? 1 : 0))
				const backups = await f.backups()
				expect(backups.map((backup) => [backup.rewound, backup.state, backup.rehearsal])).toEqual([[1, 'succeeded', 'passed'], [
					0,
					'succeeded',
					'passed',
				]])
				expect(readTableRows(backups[0]?.table_rows ?? null)?.map((table) => table.rows)).toEqual([1, 1, 1])
			})
		}

		const STEPS: readonly DataOperationStep[] = ['list', 'restrict', 'backup', 'verify', 'import', 'promote', 'point', 'serve', 'rewind', 'check']
		for (const step of STEPS) {
			test(`a successor resumes a restore whose holder died at ${step}`, async () => {
				const f = await open()
				await f.deployFirst()
				const id = await f.start()
				if (step === 'list' || step === 'point') {
					// Dies after the deploy ran and before the holder recorded it.
					f.setCrash(step)
				} else {
					let crashed = false
					f.fake.fault = async (sent) => {
						if (crashed || sent.op === 'inspect' && sent.object === 'application') return undefined
						if ((await f.operations())[0]?.step !== step) return undefined
						crashed = true
						throw new Crash()
					}
				}
				await expect(f.drive(id)).rejects.toBeInstanceOf(Crash)
				expect(await f.operations()).toMatchObject([{ kind: 'restore', state: 'running', step }])
				f.fake.fault = () => undefined
				expect(await f.drive(id)).toMatchObject({ kind: 'driven', result: 'succeeded', operation: { state: 'succeeded', step: 'check' } })
				const clone = restoreClone(id)
				// Each deploy ran once, whoever ran it, and each object ends in its mode.
				expect(f.state.deploys.map((deploy) => deploy.objects?.object)).toEqual(['application', clone])
				expect(await recordedObjects(f.b, TARGET)).toEqual({ object: clone, objects: ['application', 'rehearsal', clone] })
				expect(f.mode(clone)?.mode).toBe('open')
				expect(f.mode('application')?.mode).toBe('inspect')
				expect(await f.restoreRow()).toMatchObject({ failure: null, target_bookmark: 'bookmark-0005' })
				expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
			})
		}

		test('a successor runs the pointer deploy its predecessor named but never ran, once', async () => {
			const f = await open()
			await f.deployFirst()
			const id = await f.start()
			f.setCrash('point', 'before')
			await expect(f.drive(id)).rejects.toBeInstanceOf(Crash)
			expect(await f.drive(id)).toMatchObject({ result: 'succeeded' })
			expect(f.state.deploys.map((deploy) => deploy.objects?.object)).toEqual(['application', restoreClone(id)])
		})

		test('a resumed restore publishes each object in its step mode, whatever pointer write a predecessor left half-done', async () => {
			const f = await open()
			await f.deployFirst()
			const id = await f.start()
			const clone = restoreClone(id)
			f.setCrash('point')
			await expect(f.drive(id)).rejects.toBeInstanceOf(Crash)
			// A predecessor that recorded the moved pointer without moving the step (which `advance` no longer allows).
			const pointed = { serving: clone, listed: ['application', 'rehearsal', clone] }
			expect(await asHolder(f.b, (fence) => f.b.repositories.applicationObjects.set(APP, ENV, pointed, fence))).toBe(true)
			expect(await f.operations()).toMatchObject([{ step: 'point', target_mode: 'inspect' }])
			expect(await f.drive(id)).toMatchObject({ result: 'succeeded' })
			expect(f.mode(clone)?.mode).toBe('open')
			expect(f.mode('application')?.mode).toBe('inspect')
		})

		test('the pointer is recorded only in the batch that moves the step, under the lease', async () => {
			const f = await open()
			await f.deployFirst()
			const id = await f.start()
			const pointed = { serving: 'application-x', listed: ['application', 'rehearsal', 'application-x'] }
			// The step the caller read is not the recorded one: neither the step nor the pointer moves.
			expect(
				await asHolder(f.b, (fence) => f.b.repositories.dataOperations.advance(id, { expectedStep: 'point', step: 'serve', objects: pointed }, fence)),
			).toBe(false)
			// Nor when the operation already is at the step the refused move names.
			expect(
				await asHolder(f.b, (fence) => f.b.repositories.dataOperations.advance(id, { expectedStep: 'point', step: 'list', objects: pointed }, fence)),
			).toBe(false)
			// A fence that does not hold the lease moves nothing either.
			expect(
				await f.b.repositories.dataOperations.advance(id, { expectedStep: 'list', step: 'restrict', objects: pointed }, {
					holder: 'stranger',
					nowMs: Date.now(),
				}),
			).toBe(false)
			expect(await f.b.repositories.applicationObjects.get(APP, ENV)).toBeNull()
			expect(await f.operations()).toMatchObject([{ step: 'list' }])
			expect(
				await asHolder(f.b, (fence) => f.b.repositories.dataOperations.advance(id, { expectedStep: 'list', step: 'restrict', objects: pointed }, fence)),
			).toBe(true)
			expect(await recordedObjects(f.b, TARGET)).toEqual({ object: 'application-x', objects: pointed.listed })
		})

		test('a restore operation and its record are written together under the lease, or not at all', async () => {
			const f = await open()
			const input = {
				id: uuidv7(),
				appId: APP,
				env: ENV,
				kind: 'restore' as const,
				step: 'list' as const,
				targetMode: 'open' as const,
				generation: 1,
				actor: 'user:test',
				restore: { at: AT, original: 'application', clone: 'application-x' },
			}
			expect(await f.b.repositories.dataOperations.create(input, { holder: 'stranger', nowMs: Date.now() })).toBeNull()
			expect(await f.b.repositories.restores.get(input.id)).toBeNull()
			expect(await asHolder(f.b, (fence) => f.b.repositories.dataOperations.create(input, fence))).toMatchObject({ id: input.id })
			expect(await f.b.repositories.restores.get(input.id)).toMatchObject({ at: AT, original: 'application', clone: 'application-x', arms: 0 })
		})

		test('a recovery that opens past a pointer deploy keeps the clone, which may hold writes', async () => {
			const f = await open()
			await f.deployFirst()
			const id = await f.start()
			const clone = restoreClone(id)
			// The pointer deploy succeeded and traffic moved, but the holder died before recording it.
			f.setCrash('point')
			await expect(f.drive(id)).rejects.toBeInstanceOf(Crash)
			expect(await recordedObjects(f.b, TARGET)).toMatchObject({ object: 'application' })
			const recovered = await startRecovery(f.deps(), { ...TARGET, operationId: id, resolution: 'open', actor: 'user:ops' })
			expect(recovered).toMatchObject({ kind: 'driven', result: 'succeeded', operation: { kind: 'recovery', state: 'succeeded', target_mode: 'open' } })
			expect(await recordedObjects(f.b, TARGET)).toEqual({ object: clone, objects: ['application', 'rehearsal', clone] })
			expect(f.mode(clone)?.mode).toBe('open')
			expect(f.mode('application')?.mode).toBe('inspect')
			expect(f.state.deploys.map((deploy) => deploy.objects?.object)).toEqual(['application', clone])
			expect(await f.b.repositories.dataOperations.get(id)).toMatchObject({ state: 'failed', error_code: 'recovered_open' })
			expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
			// The next ordinary deploy keeps traffic on the clone.
			f.state.deploys.length = 0
			const later = await f.run()
			expect(await executeDeploy(f.runDeps(), { runId: later })).toEqual({ runId: later, status: 'succeeded' })
			expect(f.state.deploys.map((deploy) => deploy.objects?.object)).toEqual([clone])
		})

		test('a recovery that opens before the pointer deploy opens the original and fences the clone', async () => {
			const f = await open()
			await f.deployFirst()
			const id = await f.start()
			const clone = restoreClone(id)
			let crashed = false
			f.fake.fault = async (sent) => {
				if (crashed || (await f.operations())[0]?.step !== 'promote') return undefined
				crashed = true
				throw new Crash()
			}
			await expect(f.drive(id)).rejects.toBeInstanceOf(Crash)
			f.fake.fault = () => undefined
			expect(await startRecovery(f.deps(), { ...TARGET, operationId: id, resolution: 'open', actor: 'user:ops' })).toMatchObject({
				result: 'succeeded',
			})
			expect(await recordedObjects(f.b, TARGET)).toEqual({ object: 'application', objects: ['application', 'rehearsal', clone] })
			expect(f.mode(clone)?.mode).toBe('inspect')
			expect(f.mode('application')?.mode).toBe('open')
			expect(f.state.deploys).toHaveLength(1)
		})

		for (const crashAt of ['point', 'serve'] as const) {
			test(`a recovery after a pointer deploy that failed before going live keeps the original, where traffic still goes: ${crashAt}`, async () => {
				const f = await open()
				await f.deployFirst()
				const id = await f.start()
				const clone = restoreClone(id)
				// A provider accepted the pointer deploy, then failed it before its version went live.
				f.state.verdict = (objects) => objects?.object === 'application' ? 'succeeded' : 'failed'
				if (crashAt === 'point') {
					f.setCrash('point')
				} else {
					// The holder died once `serve` was recorded, with the clone as the pointer, before `prepare` answered.
					f.fake.fault = (sent) => {
						if (sent.op === 'restore' && sent.step === 'prepare') throw new Crash()
						return undefined
					}
				}
				await expect(f.drive(id)).rejects.toBeInstanceOf(Crash)
				f.fake.fault = () => undefined
				expect(await recordedObjects(f.b, TARGET)).toMatchObject({ object: crashAt === 'point' ? 'application' : clone })
				expect(await startRecovery(f.deps(), { ...TARGET, operationId: id, resolution: 'open', actor: 'user:ops' })).toMatchObject({
					result: 'succeeded',
				})
				expect(f.fake.serving).toBe('application')
				expect(await recordedObjects(f.b, TARGET)).toEqual({ object: 'application', objects: ['application', 'rehearsal', clone] })
				expect(f.mode(clone)?.mode).toBe('inspect')
				expect(f.mode('application')?.mode).toBe('open')
				expect(f.state.deploys.map((deploy) => deploy.objects?.object)).toEqual(['application', clone, 'application'])
				// The deploy that takes the pointer back verifies nothing.
				expect(f.state.deploys.map((deploy) => deploy.verifiesDump)).toEqual([true, true, false])
			})
		}

		test('a recovery that cannot tell where traffic goes opens nothing, and recovering it keeps the clone', async () => {
			const f = await open()
			await f.deployFirst()
			const id = await f.start()
			const clone = restoreClone(id)
			f.setCrash('point')
			await expect(f.drive(id)).rejects.toBeInstanceOf(Crash)
			f.fake.fault = (sent) => sent.op === 'restore' && sent.step === 'prepare' ? 'down' : undefined
			const first = await startRecovery(f.deps(), { ...TARGET, operationId: id, resolution: 'open', actor: 'user:ops' })
			expect(first).toMatchObject({ result: 'interrupted', operation: { kind: 'recovery', state: 'running' } })
			expect(await recordedObjects(f.b, TARGET)).toMatchObject({ object: 'application' })
			expect(f.mode('application')?.mode).toBe('inspect')
			// The only operation a recovery may now name is the interrupted recovery; it still recovers the restore.
			f.fake.fault = () => undefined
			const firstId = first.kind === 'driven' ? first.operation.id : ''
			expect(await startRecovery(f.deps(), { ...TARGET, operationId: firstId, resolution: 'open', actor: 'user:ops' })).toMatchObject({
				result: 'succeeded',
			})
			expect(await recordedObjects(f.b, TARGET)).toEqual({ object: clone, objects: ['application', 'rehearsal', clone] })
			expect(f.mode(clone)?.mode).toBe('open')
			expect(f.mode('application')?.mode).toBe('inspect')
			expect(f.state.deploys.map((deploy) => deploy.objects?.object)).toEqual(['application', clone])
			expect(await f.b.repositories.dataOperations.get(id)).toMatchObject({ state: 'failed', error_code: 'recovered_open' })
			expect(await f.b.repositories.dataOperations.get(firstId)).toMatchObject({ state: 'failed', error_code: 'recovered_open' })
		})

		for (const resolution of ['open', 'resume'] as const) {
			test(`recovering a recovery interrupted while it published keeps the clone of the restore it recovers: ${resolution}`, async () => {
				const f = await open()
				await f.deployFirst()
				const id = await f.start()
				const clone = restoreClone(id)
				f.setCrash('point')
				await expect(f.drive(id)).rejects.toBeInstanceOf(Crash)
				f.fake.fault = (sent) => sent.op === 'state' ? 'down' : undefined
				const first = await startRecovery(f.deps(), { ...TARGET, operationId: id, resolution: 'open', actor: 'user:ops' })
				expect(first).toMatchObject({ result: 'interrupted', operation: { kind: 'recovery', state: 'running' } })
				f.fake.fault = () => undefined
				const firstId = first.kind === 'driven' ? first.operation.id : ''
				const second = await startRecovery(f.deps(), { ...TARGET, operationId: firstId, resolution, actor: 'user:ops' })
				if (resolution === 'open') {
					expect(second).toMatchObject({ result: 'succeeded' })
				} else {
					// Resuming what goes on to a restore is the maintenance pass's, as the restore itself is.
					expect(second).toMatchObject({ kind: 'started', operation: { kind: 'recovery', state: 'running', step: 'reconcile' } })
					const pass = await runBackupSchedule({ ...f.deps(), repositories: f.b.repositories, provider: f.provider })
					expect(pass).toMatchObject({ succeeded: 1, errored: 0 })
					expect((await f.operations())[0]).toMatchObject({ kind: 'recovery', state: 'succeeded' })
				}
				expect(await recordedObjects(f.b, TARGET)).toEqual({ object: clone, objects: ['application', 'rehearsal', clone] })
				expect(f.mode(clone)?.mode).toBe('open')
				expect(f.mode('application')?.mode).toBe('inspect')
				expect(f.state.deploys.map((deploy) => deploy.objects?.object)).toEqual(['application', clone])
				expect(await f.b.repositories.dataOperations.get(id)).toMatchObject({ state: 'failed' })
			})
		}

		test('a recovery past a moved pointer settles on a clone that never boots, and an ordinary deploy is not refused', async () => {
			const f = await open()
			await f.deployFirst()
			const id = await f.start()
			const clone = restoreClone(id)
			// Every boot of the clone fails once traffic moved to it, so `serve` never gets the answer the rewind needs.
			f.state.cloneBoots = false
			expect(await f.drive(id)).toMatchObject({ result: 'interrupted', operation: { state: 'running', step: 'serve' } })
			expect(await f.drive(id)).toMatchObject({ result: 'interrupted', operation: { state: 'running', step: 'serve' } })
			// Until then the running restore leaves the environment unsettled, and an ordinary deploy is refused.
			expect(await recordedMaintenance(f.b, TARGET)).toBe('unsettled')
			const later = await f.run()
			expect(await executeDeploy(f.runDeps(), { runId: later })).toMatchObject({ status: 'failed' })
			const recovered = await startRecovery(f.deps(), { ...TARGET, operationId: id, resolution: 'open', actor: 'user:ops' })
			expect(recovered).toMatchObject({ result: 'succeeded', operation: { kind: 'recovery', state: 'succeeded', target_mode: 'open' } })
			expect(await recordedObjects(f.b, TARGET)).toEqual({ object: clone, objects: ['application', 'rehearsal', clone] })
			expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
			expect(f.mode(clone)?.mode).toBe('open')
			expect(f.mode('application')?.mode).toBe('inspect')
			expect(f.fake.requests().filter((request) => request.includes(' arm '))).toEqual([])
			expect(await f.b.repositories.dataOperations.get(id)).toMatchObject({ state: 'failed', error_code: 'recovered_open' })
			// The environment is a broken deploy now: an ordinary deploy of a fixed version keeps traffic on the clone.
			f.state.cloneBoots = true
			f.fake.bootFailures.delete(clone)
			f.state.deploys.length = 0
			const fixed = await f.run()
			expect(await executeDeploy(f.runDeps(), { runId: fixed })).toEqual({ runId: fixed, status: 'succeeded' })
			expect(f.state.deploys.map((deploy) => deploy.objects?.object)).toEqual([clone])
		})

		/** The pointer, both objects' modes and the deploys of an environment a second restore serves from `clone`. */
		const served = async (f: Awaited<ReturnType<typeof open>>, clone: string) => ({
			objects: await recordedObjects(f.b, TARGET),
			serving: f.fake.serving,
			clone: f.mode(clone)?.mode,
			original: f.mode('application')?.mode,
			deploys: f.state.deploys.length,
			operations: (await f.operations()).length,
		})

		test('a failed restore is no longer recovered once a later one succeeded: the environment keeps the data it serves', async () => {
			const f = await open()
			await f.deployFirst()
			f.state.verdict = () => 'failed'
			const failed = await f.restore()
			expect(failed).toMatchObject({ result: 'failed', operation: { kind: 'restore', state: 'failed' } })
			const failedId = failed?.kind === 'driven' ? failed.operation.id : ''
			f.state.verdict = () => 'succeeded'
			const id = await f.start()
			expect(await f.drive(id)).toMatchObject({ result: 'succeeded' })
			const clone = restoreClone(id)
			const before = await served(f, clone)
			expect(before).toMatchObject({ serving: clone, clone: 'open', original: 'inspect' })

			expect(await recoveryTarget(f.b, TARGET)).toBeNull()
			for (const resolution of ['open', 'resume'] as const) {
				const outcome = await startRecovery(f.deps(), { ...TARGET, operationId: failedId, resolution, actor: 'user:ops' })
				expect({ outcome: outcome.kind, ...await served(f, clone) }).toEqual({ outcome: 'refused', ...before })
				expect(outcome).toEqual({ kind: 'refused', reason: 'not_recoverable' })
			}

			// Nor once a newer operation failed: that one is what a recovery acts on.
			f.fake.fault = (sent) => sent.op === 'state' ? 'not_served' : undefined
			const maintenance = await startMaintenance(f.deps(), { ...TARGET, mode: 'closed', actor: 'user:ops' })
			f.fake.fault = () => undefined
			const maintenanceId = maintenance.kind === 'driven' ? maintenance.operation.id : ''
			expect(await recoveryTarget(f.b, TARGET)).toMatchObject({ operation: { id: maintenanceId }, resolutions: ['open'] })
			expect(await startRecovery(f.deps(), { ...TARGET, operationId: failedId, resolution: 'open', actor: 'user:ops' })).toEqual({
				kind: 'refused',
				reason: 'not_recoverable',
			})
			expect(await startRecovery(f.deps(), { ...TARGET, operationId: maintenanceId, resolution: 'open', actor: 'user:ops' })).toMatchObject({
				result: 'succeeded',
			})
			expect(await served(f, clone)).toMatchObject({ objects: before.objects, serving: clone, clone: 'open', original: 'inspect' })
		})

		test('a restore an open overtook while its record still runs is neither opened nor resumed once a later one succeeded', async () => {
			const f = await open()
			await f.deployFirst()
			const leftId = await f.start()
			f.setCrash('list')
			await expect(f.drive(leftId)).rejects.toBeInstanceOf(Crash)
			// A recovery of it that fails leaves its record running, and a plain open then settles the environment.
			f.fake.fault = (sent) => sent.op === 'state' ? 'not_served' : undefined
			expect(await startRecovery(f.deps(), { ...TARGET, operationId: leftId, resolution: 'open', actor: 'user:ops' })).toMatchObject({
				result: 'failed',
			})
			f.fake.fault = () => undefined
			expect(await startMaintenance(f.deps(), { ...TARGET, mode: 'open', actor: 'user:ops' })).toMatchObject({ result: 'succeeded' })
			expect(await f.b.repositories.dataOperations.get(leftId)).toMatchObject({ state: 'running' })
			const id = await f.start()
			expect(await f.drive(id)).toMatchObject({ result: 'succeeded' })
			const clone = restoreClone(id)
			const before = await served(f, clone)
			expect(before).toMatchObject({ serving: clone, clone: 'open', original: 'inspect' })

			for (const resolution of ['open', 'resume'] as const) {
				const outcome = await startRecovery(f.deps(), { ...TARGET, operationId: leftId, resolution, actor: 'user:ops' })
				expect({ outcome: outcome.kind, ...await served(f, clone) }).toEqual({ outcome: 'refused', ...before })
				expect(outcome).toEqual({ kind: 'refused', reason: 'not_recoverable' })
			}
		})

		/** A restore whose pointer deploy moved the traffic to its clone, and whose holder died before it recorded that. */
		const pointed = async (f: Awaited<ReturnType<typeof open>>): Promise<string> => {
			await f.deployFirst()
			const id = await f.start()
			f.setCrash('point')
			await expect(f.drive(id)).rejects.toBeInstanceOf(Crash)
			f.fake.fault = (sent) => sent.op === 'state' ? 'not_served' : undefined
			expect(await startRecovery(f.deps(), { ...TARGET, operationId: id, resolution: 'open', actor: 'user:ops' })).toMatchObject({ result: 'failed' })
			return id
		}

		for (const maintenance of ['closed', 'open', 'failed'] as const) {
			test(`a restore that moved the traffic is still recovered after a maintenance: ${maintenance}`, async () => {
				const f = await open()
				const id = await pointed(f)
				if (maintenance !== 'failed') f.fake.fault = () => undefined
				const mode = maintenance === 'failed' ? 'closed' : maintenance
				const set = await startMaintenance(f.deps(), { ...TARGET, mode, actor: 'user:ops' })
				expect(set).toMatchObject({ result: maintenance === 'failed' ? 'failed' : 'succeeded' })
				f.fake.fault = () => undefined
				expect(await recoveryTarget(f.b, TARGET)).toMatchObject({ operation: { id }, resolutions: ['open'] })
				expect(await startRecovery(f.deps(), { ...TARGET, operationId: id, resolution: 'resume', actor: 'user:ops' })).toEqual({
					kind: 'refused',
					reason: 'not_recoverable',
				})
				// The CLI prints the id of the operation that failed, here the maintenance.
				const operationId = maintenance === 'failed' && set.kind === 'driven' ? set.operation.id : id
				expect(await startRecovery(f.deps(), { ...TARGET, operationId, resolution: 'open', actor: 'user:ops' })).toMatchObject({ result: 'succeeded' })
				expect(await recordedObjects(f.b, TARGET)).toMatchObject({ object: restoreClone(id) })
				expect(await recoveryTarget(f.b, TARGET)).toBeNull()
			})
		}

		test('a restore is opened, never resumed, once a maintenance opened the environment after it, also after another recovery failed', async () => {
			const f = await open()
			const id = await pointed(f)
			f.fake.fault = () => undefined
			expect(await startMaintenance(f.deps(), { ...TARGET, mode: 'open', actor: 'user:ops' })).toMatchObject({ result: 'succeeded' })
			f.fake.fault = (sent) => sent.op === 'state' ? 'not_served' : undefined
			expect(await startRecovery(f.deps(), { ...TARGET, operationId: id, resolution: 'open', actor: 'user:ops' })).toMatchObject({ result: 'failed' })
			f.fake.fault = () => undefined
			expect(await recoveryTarget(f.b, TARGET)).toMatchObject({ operation: { id }, resolutions: ['open'] })
			expect(await startRecovery(f.deps(), { ...TARGET, operationId: id, resolution: 'resume', actor: 'user:ops' })).toEqual({
				kind: 'refused',
				reason: 'not_recoverable',
			})
			expect(await startRecovery(f.deps(), { ...TARGET, operationId: id, resolution: 'open', actor: 'user:ops' })).toMatchObject({ result: 'succeeded' })
			expect(await recordedObjects(f.b, TARGET)).toMatchObject({ object: restoreClone(id) })
		})

		test('a restore opened past by a maintenance is not resumed through a recovery of it that still runs', async () => {
			const f = await open()
			await f.deployFirst()
			const id = await f.start()
			f.setCrash('point')
			await expect(f.drive(id)).rejects.toBeInstanceOf(Crash)
			f.fake.fault = (sent) => sent.op === 'restore' && sent.step === 'prepare' ? 'down' : undefined
			const first = await startRecovery(f.deps(), { ...TARGET, operationId: id, resolution: 'open', actor: 'user:ops' })
			expect(first).toMatchObject({ result: 'interrupted', operation: { state: 'running' } })
			const firstId = first.kind === 'driven' ? first.operation.id : ''
			const failRecoveryOfFirst = async () => {
				f.fake.fault = (sent) => sent.op === 'state' ? 'not_served' : undefined
				expect(await startRecovery(f.deps(), { ...TARGET, operationId: firstId, resolution: 'open', actor: 'user:ops' })).toMatchObject({
					result: 'failed',
				})
				f.fake.fault = () => undefined
			}
			await failRecoveryOfFirst()
			expect(await startMaintenance(f.deps(), { ...TARGET, mode: 'open', actor: 'user:ops' })).toMatchObject({ result: 'succeeded' })
			await failRecoveryOfFirst()

			expect(await recoveryTarget(f.b, TARGET)).toMatchObject({ operation: { id: firstId }, resolutions: ['open'] })
			expect(await startRecovery(f.deps(), { ...TARGET, operationId: id, resolution: 'resume', actor: 'user:ops' })).toEqual({
				kind: 'refused',
				reason: 'not_recoverable',
			})
			expect(await startRecovery(f.deps(), { ...TARGET, operationId: id, resolution: 'open', actor: 'user:ops' })).toMatchObject({ result: 'succeeded' })
		})

		test('a restore that moved the traffic is no longer recovered once a later deploy moved it back', async () => {
			const f = await open()
			const id = await pointed(f)
			f.fake.fault = () => undefined
			expect(await startMaintenance(f.deps(), { ...TARGET, mode: 'open', actor: 'user:ops' })).toMatchObject({ result: 'succeeded' })
			const run = await f.run()
			expect(await executeDeploy(f.runDeps(), { runId: run })).toEqual({ runId: run, status: 'succeeded' })
			const before = await served(f, restoreClone(id))
			expect(before).toMatchObject({ serving: 'application', original: 'open' })

			expect(await recoveryTarget(f.b, TARGET)).toBeNull()
			expect(await startRecovery(f.deps(), { ...TARGET, operationId: id, resolution: 'open', actor: 'user:ops' })).toEqual({
				kind: 'refused',
				reason: 'not_recoverable',
			})
			expect(await served(f, restoreClone(id))).toEqual(before)
		})

		for (const named of ['stuck', 'earlier', 'newest'] as const) {
			test(`an open after two failed recoveries of a stuck restore recovers it, whichever of them it names: ${named}`, async () => {
				const f = await open()
				await f.deployFirst()
				const id = await f.start()
				f.setCrash('point')
				await expect(f.drive(id)).rejects.toBeInstanceOf(Crash)
				f.fake.fault = (sent) => sent.op === 'state' ? 'not_served' : undefined
				const failedRecovery = async (): Promise<string> => {
					const recovery = await startRecovery(f.deps(), { ...TARGET, operationId: id, resolution: 'open', actor: 'user:ops' })
					expect(recovery).toMatchObject({ result: 'failed', operation: { kind: 'recovery', state: 'failed' } })
					return recovery.kind === 'driven' ? recovery.operation.id : ''
				}
				const earlier = await failedRecovery()
				const newest = await failedRecovery()
				f.fake.fault = () => undefined
				expect(await recoveryTarget(f.b, TARGET)).toMatchObject({ operation: { id }, stoppedBy: { id: newest } })
				const operationId = { stuck: id, earlier, newest }[named]
				expect(await startRecovery(f.deps(), { ...TARGET, operationId, resolution: 'open', actor: 'user:ops' })).toMatchObject({ result: 'succeeded' })
				expect(await recordedObjects(f.b, TARGET)).toMatchObject({ object: restoreClone(id) })
			})
		}

		test('a recovery does not decide while the pointer deploy has no outcome', async () => {
			const f = await open()
			await f.deployFirst()
			const id = await f.start()
			f.setCrash('point', 'before')
			await expect(f.drive(id)).rejects.toBeInstanceOf(Crash)
			const sent = f.fake.requests().length
			expect(await startRecovery(f.deps(), { ...TARGET, operationId: id, resolution: 'open', actor: 'user:ops' })).toMatchObject({
				result: 'interrupted',
			})
			// Only the recovery's probe went out: neither object was opened.
			expect(f.fake.requests().slice(sent)).toEqual(['inspect'])
			expect(f.mode('application')?.mode).toBe('inspect')
		})

		test('a recovery after a pointer deploy that left the original serving keeps the original, whose revert deploy already ran', async () => {
			const f = await open()
			await f.deployFirst()
			const id = await f.start()
			const clone = restoreClone(id)
			f.state.ignoresServing = true
			f.setCrash('revert')
			await expect(f.drive(id)).rejects.toBeInstanceOf(Crash)
			expect(await startRecovery(f.deps(), { ...TARGET, operationId: id, resolution: 'open', actor: 'user:ops' })).toMatchObject({
				result: 'succeeded',
			})
			expect(f.state.deploys.map((deploy) => deploy.objects?.object)).toEqual(['application', clone, 'application'])
			expect(await recordedObjects(f.b, TARGET)).toMatchObject({ object: 'application' })
			expect(f.mode(clone)?.mode).toBe('inspect')
			expect(f.mode('application')?.mode).toBe('open')
		})

		for (const at of ['revert', 'open'] as const) {
			test(`a successor carries a failed restore back to the original after its holder died at ${at}`, async () => {
				const f = await open()
				await f.deployFirst()
				const id = await f.start()
				f.state.ignoresServing = true
				if (at === 'revert') {
					f.setCrash('revert')
				} else {
					let crashed = false
					f.fake.fault = async (sent) => {
						if (crashed || sent.op !== 'state' || (await f.operations())[0]?.step !== 'open') return undefined
						crashed = true
						throw new Crash()
					}
				}
				await expect(f.drive(id)).rejects.toBeInstanceOf(Crash)
				expect(await f.operations()).toMatchObject([{ kind: 'restore', state: 'running', step: at }])
				f.fake.fault = () => undefined
				expect(await f.drive(id)).toMatchObject({
					result: 'failed',
					operation: { state: 'failed', step: 'open', error_code: POINTER_NOT_DEPLOYED_CODE },
				})
				const clone = restoreClone(id)
				expect(f.state.deploys.map((deploy) => deploy.objects?.object)).toEqual(['application', clone, 'application'])
				expect(await recordedObjects(f.b, TARGET)).toEqual({ object: 'application', objects: ['application', 'rehearsal', clone] })
				const [failed] = await f.operations()
				expect(f.mode(clone)).toEqual({ mode: 'inspect', generation: failed?.generation ?? 0 })
				expect(f.mode('application')).toEqual({ mode: 'open', generation: failed?.generation ?? 0 })
				expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
			})
		}

		test('a restore is refused while the list holds the most objects the ops channel reaches', async () => {
			const f = await open()
			await f.deployFirst()
			const listed = Array.from({ length: MAX_APPLICATION_OBJECTS }, (_, index) => (index === 0 ? 'application' : `object-${index}`))
			expect(await asHolder(f.b, (fence) => f.b.repositories.applicationObjects.set(APP, ENV, { serving: 'application', listed }, fence))).toBe(true)
			expect(await startRestore(f.deps(), { ...TARGET, at: AT, actor: 'user:test', now: NOW })).toEqual({ kind: 'refused', reason: 'too_many_objects' })
			expect(await f.operations()).toEqual([])
			expect(f.state.deploys).toEqual([])
		})

		const refusal = async (f: Awaited<ReturnType<typeof open>>, at = AT) =>
			await startRestore(f.deps(), { ...TARGET, at, actor: 'user:test', now: NOW })

		test('an environment without a domain is refused', async () => {
			const noDomain = await open({ domain: null })
			await noDomain.deployFirst()
			expect(await refusal(noDomain)).toEqual({ kind: 'refused', reason: 'not_served' })
		})

		test('a release without ops or a future time is refused', async () => {
			const noOps = await open()
			await noOps.deployFirst()
			noOps.state.serves = false
			expect(await refusal(noOps)).toEqual({ kind: 'refused', reason: 'not_served' })
			noOps.state.serves = true
			expect(await refusal(noOps, '2027-01-15T10:00:00.000Z')).toEqual({ kind: 'refused', reason: 'not_past' })
			expect(await noOps.operations()).toEqual([])
			expect(noOps.fake.sent).toEqual([])
		})

		test('an environment with nothing deployed is refused', async () => {
			const nothing = await open()
			expect(await refusal(nothing)).toEqual({ kind: 'refused', reason: 'nothing_deployed' })
			expect(await nothing.operations()).toEqual([])
		})

		describe('an import of an uploaded dump (ADR-0099)', () => {
			/**
			 * Records the import as `data.start` does, the upload already made; the clock past the upload window or not. With
			 * `keys`, the keys file of the stored files it copies from `SOURCE` is uploaded too.
			 */
			async function startUploaded(
				f: Awaited<ReturnType<typeof open>>,
				options: { isProtected?: boolean; digest?: string; keys?: readonly string[] } = {},
			) {
				const dump = uuidv7()
				const manifest = importManifest(dump)
				upload(f, manifest)
				const filesFrom = options.keys === undefined ? undefined : uploadKeys(f, dump, options.keys)
				const started = await startImport(f.deps(), {
					...TARGET,
					dump,
					digest: options.digest ?? opsImportDigest(manifest),
					...(filesFrom === undefined ? {} : { filesFrom }),
					actor: 'user:test',
					isProtected: () => Promise.resolve(options.isProtected ?? false),
				})
				return { dump, manifest, started }
			}

			/** Uploads the keys file of `keys` beside `dump`, as the CLI does: one per line; answers the `filesFrom` naming it. */
			function uploadKeys(f: { uploaded: Map<string, string> }, dump: string, keys: readonly string[]) {
				const text = keys.join('\n')
				f.uploaded.set(`${IMPORT_BUCKET}/${importDumpKeys(dump).files}`, text)
				return { env: SOURCE, digest: sha256Hex(text), count: keys.length }
			}

			describe('that copies stored files from another environment', () => {
				/** Records a succeeded deploy of `SOURCE`, as its own deploy would; the copy reads only a deployed environment's files. */
				async function deploySource(f: Awaited<ReturnType<typeof open>>): Promise<string> {
					const id = uuidv7()
					await f.b.repositories.runs.createRun({ id, appId: APP, env: SOURCE, ref: 'main', trigger: 'manual', actor: 'user:test' })
					await f.b.db.prepare("UPDATE runs SET status = 'succeeded', commit_sha = ?, migration_barrier = 1, finished_at = created_at WHERE id = ?")
						.bind('c'.repeat(40), id).run()
					return id
				}

				/** Starts an import that copies `keys` from `SOURCE`, which holds `held`, and moves the clock past the upload window. */
				async function startCopying(f: Awaited<ReturnType<typeof open>>, held: readonly string[], keys: readonly string[] = held) {
					await f.deployFirst()
					await deploySource(f)
					f.stored.buckets.set(SOURCE_BUCKET, new Set(held))
					const uploaded = await startUploaded(f, { keys })
					if (uploaded.started.kind !== 'started') throw new Error(`the import did not start: ${JSON.stringify(uploaded.started)}`)
					f.fake.importDigest = opsImportDigest(uploaded.manifest)
					f.clock.ms = afterUploads()
					return { ...uploaded, id: uploaded.started.operation.id }
				}

				test('copies each key from its bucket after the clone is listed and before anything freezes; a key it lacks counts missing', async () => {
					const f = await open()
					await f.deployFirst()
					await deploySource(f)
					f.stored.buckets.set(SOURCE_BUCKET, new Set(['avatar/a', 'avatar/c', 'avatar/unnamed']))
					const { manifest, started } = await startUploaded(f, { keys: ['avatar/a', 'avatar/b', 'avatar/c'] })
					if (started.kind !== 'started') throw new Error(`the import did not start: ${JSON.stringify(started)}`)
					f.fake.importDigest = opsImportDigest(manifest)
					const id = started.operation.id
					const clone = restoreClone(id)

					// Nothing is copied while the upload links still take a PUT.
					await f.drive(id)
					expect(f.stored.copies).toEqual([])
					f.clock.ms = afterUploads()
					await f.drive(id)

					expect(f.stored.copies.map((copy) => [copy.from, copy.to, copy.key])).toEqual([
						[SOURCE_BUCKET, IMPORT_BUCKET, 'avatar/a'],
						[SOURCE_BUCKET, IMPORT_BUCKET, 'avatar/c'],
					])
					expect(f.stored.buckets.get(IMPORT_BUCKET)).toEqual(new Set(['avatar/a', 'avatar/c']))
					const requests = f.fake.requests()
					const listed = requests.indexOf(`inspect ${clone}`)
					const frozen = requests.findIndex((request) => request.startsWith('state application read-only'))
					const loaded = requests.findIndex((request) => request.startsWith(`import ${clone} begin`))
					expect(listed).toBeGreaterThan(-1)
					expect(frozen).toBeGreaterThan(listed)
					expect(loaded).toBeGreaterThan(frozen)
					expect(f.stored.copies.every((copy) => copy.at > listed && copy.at <= frozen)).toBe(true)
					expect(await f.operations()).toMatchObject([{ id, state: 'succeeded', step: 'serve', files_copied: 2, files_missing: 1 }])
					const [done] = await f.operations()
					if (done === undefined) throw new Error('no operation')
					expect(toDataOperationDto(done)).toMatchObject({ kind: 'import', filesFrom: { env: SOURCE, count: 3, copied: 2, missing: 1 } })
				})

				test('a copy the storage interrupts resumes after the last copied key, copying none of them again', async () => {
					const f = await open()
					await f.deployFirst()
					await deploySource(f)
					f.stored.buckets.set(SOURCE_BUCKET, new Set(['avatar/a', 'avatar/b', 'avatar/c']))
					const { manifest, started } = await startUploaded(f, { keys: ['avatar/a', 'avatar/b', 'avatar/c'] })
					if (started.kind !== 'started') throw new Error('the import did not start')
					f.fake.importDigest = opsImportDigest(manifest)
					const id = started.operation.id
					f.stored.failCopy = 'avatar/b'
					f.clock.ms = afterUploads()

					expect(await f.drive(id)).toMatchObject({ kind: 'driven', result: 'interrupted' })
					expect(await f.operations()).toMatchObject([{ state: 'running', step: 'copy', files_after: 'avatar/a', files_copied: 1 }])
					expect(f.mode('application')).toMatchObject({ mode: 'open' })

					expect(await f.drive(id)).toMatchObject({ kind: 'driven', result: 'succeeded' })
					expect(f.stored.copies.map((copy) => copy.key)).toEqual(['avatar/a', 'avatar/b', 'avatar/c'])
					expect(await f.operations()).toMatchObject([{ state: 'succeeded', files_copied: 3, files_missing: 0 }])
				})

				test('an object the copy cannot take fails the import with its code, nothing frozen', async () => {
					const f = await open()
					await f.deployFirst()
					await deploySource(f)
					f.stored.buckets.set(SOURCE_BUCKET, new Set(['avatar/a', 'avatar/b']))
					f.stored.tooLarge.add('avatar/b')
					const { started } = await startUploaded(f, { keys: ['avatar/a', 'avatar/b'] })
					if (started.kind !== 'started') throw new Error('the import did not start')
					f.clock.ms = afterUploads()
					await f.drive(started.operation.id)
					expect(await f.operations()).toMatchObject([{ state: 'failed', step: 'copy', error_code: OBJECT_TOO_LARGE_CODE }])
					expect(await f.backups()).toMatchObject([{ state: 'failed', error_code: OBJECT_TOO_LARGE_CODE }])
					expect(f.stored.copies.map((copy) => copy.key)).toEqual(['avatar/a'])
					expect(f.fake.requests().filter((request) => request.startsWith('state application read-only'))).toEqual([])
					expect(f.mode('application')).toMatchObject({ mode: 'open' })
					expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
				})

				test('a keys file replaced after the start fails the import with nothing copied or frozen', async () => {
					const f = await open()
					await f.deployFirst()
					await deploySource(f)
					f.stored.buckets.set(SOURCE_BUCKET, new Set(['avatar/a', 'avatar/b']))
					const { dump, started } = await startUploaded(f, { keys: ['avatar/a'] })
					if (started.kind !== 'started') throw new Error('the import did not start')
					uploadKeys(f, dump, ['avatar/a', 'avatar/b'])
					f.clock.ms = afterUploads()
					await f.drive(started.operation.id)
					expect(await f.operations()).toMatchObject([{ state: 'failed', step: 'copy', error_code: FILES_KEYS_MISMATCH_CODE }])
					expect(await f.backups()).toMatchObject([{ state: 'failed', error_code: FILES_KEYS_MISMATCH_CODE }])
					expect(f.stored.copies).toEqual([])
					expect(f.mode('application')).toMatchObject({ mode: 'open' })
					expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
				})

				test('is refused at the start without a source bucket, or a keys file of another count, a reserved key or another order', async () => {
					const f = await open()
					await f.deployFirst()
					// A bucket of the source's name proves nothing while no deploy of the source is on record.
					f.stored.buckets.set(SOURCE_BUCKET, new Set(['avatar/a']))
					expect((await startUploaded(f, { keys: ['avatar/a'] })).started).toEqual({ kind: 'refused', reason: FILES_SOURCE_NOT_DEPLOYED_CODE })
					await deploySource(f)
					f.stored.buckets.delete(SOURCE_BUCKET)
					expect((await startUploaded(f, { keys: ['avatar/a'] })).started).toEqual({ kind: 'refused', reason: 'no_source_files' })
					f.stored.buckets.set(SOURCE_BUCKET, new Set(['avatar/a', 'avatar/b']))
					// Every key is one the provider can name before anything is recorded; the copy does not ask again.
					f.stored.unaddressable.add('avatar/b')
					expect((await startUploaded(f, { keys: ['avatar/a', 'avatar/b'] })).started).toEqual({ kind: 'refused', reason: FILES_KEYS_INVALID_CODE })
					f.stored.unaddressable.clear()
					// One past the byte bound is no keys file the CLI writes: a mismatch, answered, not an outage.
					expect((await startUploaded(f, { keys: ['a'.repeat(IMPORT_FILES_KEYS_MAX_BYTES + 1)] })).started).toEqual({
						kind: 'refused',
						reason: FILES_KEYS_MISMATCH_CODE,
					})
					// A copy of a platform key would replace the environment's own state in its bucket.
					expect((await startUploaded(f, { keys: ['__fabrika/ops/application.json'] })).started).toEqual({
						kind: 'refused',
						reason: FILES_KEYS_INVALID_CODE,
					})
					expect((await startUploaded(f, { keys: ['avatar/b', 'avatar/a'] })).started).toEqual({ kind: 'refused', reason: FILES_KEYS_INVALID_CODE })
					expect(f.stored.copies).toEqual([])
					const dump = uuidv7()
					const manifest = importManifest(dump)
					upload(f, manifest)
					const filesFrom = uploadKeys(f, dump, ['avatar/a'])
					const miscounted = await startImport(f.deps(), {
						...TARGET,
						dump,
						digest: opsImportDigest(manifest),
						filesFrom: { ...filesFrom, count: 2 },
						actor: 'user:test',
						isProtected: () => Promise.resolve(false),
					})
					expect(miscounted).toEqual({ kind: 'refused', reason: FILES_KEYS_MISMATCH_CODE })
					expect(await f.operations()).toEqual([])
					// A provider without the files primitives copies nothing.
					const { files: _files, ...withoutFiles } = f.deps()
					expect(
						await startImport(withoutFiles, {
							...TARGET,
							dump,
							digest: opsImportDigest(manifest),
							filesFrom,
							actor: 'user:test',
							isProtected: () => Promise.resolve(false),
						}),
					).toEqual({ kind: 'refused', reason: 'no_relocation' })
				})

				test('its starter and requester need data.read at the source, a starting person and the approver global data.content.read too', async () => {
					const f = await open()
					await f.deployFirst()
					await deploySource(f)
					await f.b.repositories.registry.upsertAppEnv(providerEnvironment(APP, SOURCE, { domain: 'staging.crm.example.com' }))
					f.stored.buckets.set(SOURCE_BUCKET, new Set(['avatar/a']))
					const dump = uuidv7()
					const manifest = importManifest(dump)
					upload(f, manifest)
					const filesFrom = uploadKeys(f, dump, ['avatar/a'])
					const input = { ...TARGET, kind: 'import', dump, digest: opsImportDigest(manifest), filesFrom }
					const audited: unknown[] = []
					const call = async (
						permissions: { action: string; scope: { type: string; value: string } | null }[],
						bearer: boolean,
						body: unknown = input,
						method = 'data.start',
					) => {
						const auth = authWithPermissions(permissions)
						const deps: ControlRpcDeps = {
							repositories: f.b.repositories,
							auth: { ...auth, audit: (event) => Promise.resolve(void audited.push(event)) },
							queue: { send: () => Promise.resolve() },
							logs: { get: () => Promise.resolve(null) },
							provider: f.provider,
							lock: f.locks,
							cancelRun: () => Promise.resolve(),
							opsTransport: f.fake,
							runDeps: () => Promise.resolve(f.runDeps()),
						}
						const request = rpcRequest(method, body)
						if (bearer) request.headers.set('authorization', 'Bearer px_test')
						const response = await rpcResult(request, deps, { consoleOrigin: 'https://console.test' })
						return { status: response.status, body: await response.json() }
					}
					const manage = { action: 'data.manage', scope: { type: 'app', value: APP } }
					const write = { action: 'data.content.write', scope: null }
					// Neither a person nor a key that cannot see the source learns whether it exists, and no request waits.
					expect((await call([manage, write], false)).status).toBe(404)
					expect((await call([manage, write], true)).status).toBe(404)
					expect((await call([manage, write, { action: 'data.read', scope: { type: 'environment', value: ENV } }], true)).status).toBe(404)
					expect(
						(await call([manage, write, { action: 'data.read', scope: { type: 'app', value: APP } }], false, {
							...input,
							filesFrom: { ...filesFrom, env: ENV },
						})).status,
					)
						.toBe(400)
					expect(await f.operations()).toEqual([])
					expect(audited).toEqual([])

					// The approver of such a request needs the content read grant beside the write one; without `filesFrom` it does not.
					const refusal = (body: unknown, permissions: { action: string; scope: null }[]) => {
						const action = startDataOperationKind.action(body)
						if (!action.ok) throw new Error(action.error)
						return action.action.refuseApprover({
							auth: authWithPermissions(permissions),
							iamAdministration: () => Promise.resolve(null),
							iamStandingAt: () => Promise.reject(new Error('not asked')),
						}, '{}')
					}
					expect(await refusal(input, [write])).toContain('data.content.read')
					expect(await refusal(input, [write, { action: 'data.content.read', scope: null }])).toBeNull()
					expect(await refusal({ ...TARGET, kind: 'import', dump, digest: opsImportDigest(manifest) }, [write])).toBeNull()
					const action = startDataOperationKind.action(input)
					if (!action.ok) throw new Error(action.error)
					expect(JSON.stringify(action.action.describe('null', false, null))).toContain(`${APP}@${SOURCE}`)
					expect(JSON.stringify(action.action.describe('null', false, null))).toContain('1, by the keys file')

					const readSource = { action: 'data.read', scope: { type: 'environment', value: SOURCE } }
					const readContent = { action: 'data.content.read', scope: null }
					// A person who sees the source but may not read content does not start it.
					const unread = await call([manage, write, readSource], false)
					expect(unread.status).toBe(403)
					expect(JSON.stringify(unread.body)).toContain('data.content.read')
					expect(await f.operations()).toEqual([])
					expect(audited).toEqual([])

					// A key that asks directly is held to the source as a routed write is; it needs no content grant to ask.
					const asked = { kind: 'data.start', input }
					expect((await call([manage], true, asked, 'approvals.requests.create')).status).toBe(404)
					expect(await f.b.repositories.approvalRequests.listPending(10)).toEqual([])
					expect(await call([manage, readSource], true, asked, 'approvals.requests.create')).toMatchObject({ status: 200 })
					const routed = await call([manage, readSource], true)
					expect(routed.status).toBe(409)
					expect(JSON.stringify(routed.body)).toContain('it waits for a person')
					expect((await f.b.repositories.approvalRequests.listPending(10)).map((row) => row.kind)).toEqual(['data.start', 'data.start'])
					expect(await f.operations()).toEqual([])
					audited.length = 0

					// A person who sees the source and may read content starts it, audited with the source and the count.
					const person = await call([manage, write, readSource, readContent], false)
					expect(person).toMatchObject({
						status: 200,
						body: { kind: 'import', step: 'list', filesFrom: { env: SOURCE, count: 1, copied: 0, missing: 0 } },
					})
					expect(audited).toEqual([
						expect.objectContaining({ action: 'data.start', metadata: expect.objectContaining({ dump, filesFrom: { env: SOURCE, count: 1 } }) }),
					])
				})

				test('a pass out of time mid-copy pauses after the last recorded key, and the next copies on from there', async () => {
					const f = await open()
					const { id } = await startCopying(f, ['avatar/a', 'avatar/b', 'avatar/c'])
					const spent = { ...f.deps(), passSpent: () => f.stored.copies.length >= 1 }
					expect(await advanceDataOperation(spent, id)).toMatchObject({ kind: 'driven', result: 'paused' })
					expect(await f.operations()).toMatchObject([{ state: 'running', step: 'copy', files_after: 'avatar/a', files_copied: 1 }])
					expect(f.mode('application')).toMatchObject({ mode: 'open' })

					expect(await f.drive(id)).toMatchObject({ kind: 'driven', result: 'succeeded' })
					expect(f.stored.copies.map((copy) => copy.key)).toEqual(['avatar/a', 'avatar/b', 'avatar/c'])
					expect(await f.operations()).toMatchObject([{ state: 'succeeded', files_copied: 3, files_missing: 0 }])
				})

				test('an object the source deletes between its head and its copy counts missing', async () => {
					const f = await open()
					const { id } = await startCopying(f, ['avatar/a', 'avatar/b'])
					f.stored.vanished.add('avatar/a')
					expect(await f.drive(id)).toMatchObject({ kind: 'driven', result: 'succeeded' })
					expect(f.stored.copies.map((copy) => copy.key)).toEqual(['avatar/b'])
					expect(await f.operations()).toMatchObject([{ state: 'succeeded', files_copied: 1, files_missing: 1 }])
				})

				test("an object already in the environment's bucket: the same one counts copied unwritten, another fails the import untouched", async () => {
					const same = await open()
					same.stored.buckets.set(IMPORT_BUCKET, new Set(['avatar/a']))
					const { id } = await startCopying(same, ['avatar/a', 'avatar/b'])
					expect(await same.drive(id)).toMatchObject({ kind: 'driven', result: 'succeeded' })
					expect(same.stored.copies.map((copy) => copy.key)).toEqual(['avatar/b'])
					expect(await same.operations()).toMatchObject([{ state: 'succeeded', files_copied: 2, files_missing: 0 }])

					const other = await open()
					other.stored.buckets.set(IMPORT_BUCKET, new Set(['avatar/b']))
					other.stored.etags.set(`${IMPORT_BUCKET}/avatar/b`, 'another')
					const started = await startCopying(other, ['avatar/a', 'avatar/b'])
					await other.drive(started.id)
					expect(await other.operations()).toMatchObject([{ state: 'failed', step: 'copy', error_code: FILES_TARGET_EXISTS_CODE }])
					expect(await other.backups()).toMatchObject([{ state: 'failed', error_code: FILES_TARGET_EXISTS_CODE }])
					expect(other.stored.copies.map((copy) => copy.key)).toEqual(['avatar/a'])
					expect(other.stored.etags.get(`${IMPORT_BUCKET}/avatar/b`)).toBe('another')
					expect(other.fake.requests().filter((request) => request.startsWith('state application read-only'))).toEqual([])
					expect(other.mode('application')).toMatchObject({ mode: 'open' })
					expect(await recordedMaintenance(other.b, TARGET)).toBe('open')
				})

				test('a keys file replaced by one past the byte bound fails the copy as a mismatch, not as an outage', async () => {
					const f = await open()
					const { dump, id } = await startCopying(f, ['avatar/a'])
					f.uploaded.set(`${IMPORT_BUCKET}/${importDumpKeys(dump).files}`, 'a'.repeat(IMPORT_FILES_KEYS_MAX_BYTES + 1))
					await f.drive(id)
					expect(await f.operations()).toMatchObject([{ state: 'failed', step: 'copy', error_code: FILES_KEYS_MISMATCH_CODE }])
					expect(await f.backups()).toMatchObject([{ state: 'failed', error_code: FILES_KEYS_MISMATCH_CODE }])
					expect(f.stored.copies).toEqual([])
					expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
				})

				test('a source whose deploy record is gone by the copy fails it with nothing copied or frozen', async () => {
					const f = await open()
					const { id } = await startCopying(f, ['avatar/a'])
					await f.b.db.prepare('DELETE FROM runs WHERE app_id = ? AND env = ?').bind(APP, SOURCE).run()
					await f.drive(id)
					expect(await f.operations()).toMatchObject([{ state: 'failed', step: 'copy', error_code: FILES_SOURCE_NOT_DEPLOYED_CODE }])
					expect(await f.backups()).toMatchObject([{ state: 'failed', error_code: FILES_SOURCE_NOT_DEPLOYED_CODE }])
					expect(f.stored.copies).toEqual([])
					expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
				})

				test("a key the source lacks fails the import when the environment's bucket holds an object of it, writing nothing", async () => {
					const f = await open()
					// An earlier failed import left this object; the imported row would name it.
					f.stored.buckets.set(IMPORT_BUCKET, new Set(['avatar/b']))
					const { id } = await startCopying(f, ['avatar/a'], ['avatar/a', 'avatar/b'])
					await f.drive(id)
					expect(await f.operations()).toMatchObject([{ state: 'failed', step: 'copy', error_code: FILES_TARGET_EXISTS_CODE, files_missing: 0 }])
					expect(await f.backups()).toMatchObject([{ state: 'failed', error_code: FILES_TARGET_EXISTS_CODE }])
					expect(f.stored.copies.map((copy) => copy.key)).toEqual(['avatar/a'])
					expect(f.fake.requests().filter((request) => request.startsWith('state application read-only'))).toEqual([])
					expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
				})

				test('a source bucket deleted after the start fails the copy, not every key missing', async () => {
					const f = await open()
					const { id } = await startCopying(f, ['avatar/a', 'avatar/b'])
					f.stored.buckets.delete(SOURCE_BUCKET)
					await f.drive(id)
					expect(await f.operations()).toMatchObject([{ state: 'failed', step: 'copy', error_code: NO_SOURCE_FILES_CODE, files_missing: 0 }])
					expect(await f.backups()).toMatchObject([{ state: 'failed', error_code: NO_SOURCE_FILES_CODE }])
					expect(f.stored.copies).toEqual([])
					expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
				})

				test('an approved request executes as its approver, who needs data.read at the source too', async () => {
					const f = await open()
					await f.deployFirst()
					await deploySource(f)
					await f.b.repositories.registry.upsertAppEnv(providerEnvironment(APP, SOURCE, { domain: 'staging.crm.example.com' }))
					f.stored.buckets.set(SOURCE_BUCKET, new Set(['avatar/a']))
					const dump = uuidv7()
					const manifest = importManifest(dump)
					upload(f, manifest)
					const action = startDataOperationKind.action({
						...TARGET,
						kind: 'import',
						dump,
						digest: opsImportDigest(manifest),
						filesFrom: uploadKeys(f, dump, ['avatar/a']),
					})
					if (!action.ok) throw new Error(action.error)
					const execute = async (permissions: { action: string; scope: { type: string; value: string } | null }[]) => {
						const lease = await acquireLease(f.locks, runLeaseKey(APP, ENV))
						if (lease === null) throw new Error("the environment's lease is held")
						try {
							const c: RequestExecutionContext = {
								repositories: f.b.repositories,
								provider: f.provider,
								maintenance: { lock: f.locks, ops: f.fake },
								deploys: () => Promise.resolve(operationDeploys(f.runDeps())),
								auth: authWithPermissions(permissions),
								admission: { request: new Request('https://console.test/') },
								reservedHosts: [],
							}
							const execution = { requestId: uuidv7(), operationId: uuidv7(), signal: lease.signal, lease }
							return await action.action.execute(c, execution, await action.action.captureBefore(c))
						} finally {
							await lease.release()
						}
					}
					const approver = [
						{ action: 'data.manage', scope: { type: 'app', value: APP } },
						{ action: 'data.content.write', scope: null },
						{ action: 'data.content.read', scope: null },
					]
					expect(await execute([...approver, { action: 'data.read', scope: { type: 'environment', value: ENV } }])).toEqual({
						state: 'failed',
						error: 'app env not found',
					})
					expect(await f.operations()).toEqual([])
					expect(await execute([...approver, { action: 'data.read', scope: { type: 'environment', value: SOURCE } }])).toMatchObject({
						state: 'executed',
						result: { kind: 'import', state: 'running', step: 'list' },
					})
				})
			})

			test('waits out the upload window, loads the dump into a clone it asks what the migrations wrote, and ends once the clone serves', async () => {
				const f = await open()
				await f.deployFirst()
				const { dump, manifest, started } = await startUploaded(f)
				if (started.kind !== 'started') throw new Error(`the import did not start: ${JSON.stringify(started)}`)
				// Every import step but the discard names the approved digest, or the clone refuses it.
				f.fake.importDigest = opsImportDigest(manifest)
				const id = started.operation.id
				const clone = restoreClone(id)
				expect(toDataOperationDto(started.operation)).toMatchObject({ kind: 'import', step: 'list', importDump: { dump } })

				// Before the window closes nothing is listed or frozen: the upload URLs still take a PUT.
				expect(await f.drive(id)).toMatchObject({ kind: 'driven' })
				expect(f.state.deploys).toEqual([])
				expect(await f.operations()).toMatchObject([{ id, state: 'running', step: 'list' }])

				f.clock.ms = afterUploads()
				f.fake.sent.length = 0
				await f.drive(id)
				expect(f.timeline()).toEqual([
					// A successor fences the original at its step's mode first, then lists the clone.
					'state application open @3',
					'inspect',
					'deploy application',
					`inspect ${clone}`,
					// The original is backed up and rehearsed as a restore's is; the clone then loads the upload, not that backup.
					...backupAndRehearsal(4),
					...importInto(clone, 4),
					`state ${clone} open @5`,
					'state application inspect @5',
					`deploy ${clone}`,
					'restore application prepare @5',
					// The clone booted: the import ends there, and the original is never armed.
					`migrate ${clone} @5`,
				])
				expect(await f.operations()).toMatchObject([{ id, kind: 'restore', state: 'succeeded', step: 'serve', import_dump: dump }])
				expect(await recordedObjects(f.b, TARGET)).toEqual({ object: clone, objects: ['application', 'rehearsal', clone] })
				expect(f.mode(clone)).toMatchObject({ mode: 'open' })
				expect(f.mode('application')).toMatchObject({ mode: 'inspect' })
				expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
			})

			test("a prepare refused for the original's bookmark still proves the pointer moved: the import ends once the clone serves", async () => {
				const f = await open()
				await f.deployFirst()
				const { dump, started } = await startUploaded(f)
				if (started.kind !== 'started') throw new Error(`the import did not start: ${JSON.stringify(started)}`)
				f.clock.ms = afterUploads()
				f.fake.bookmarkUnavailable = true
				const clone = restoreClone(started.operation.id)
				expect(await f.drive(started.operation.id)).toMatchObject({ result: 'succeeded' })
				expect(f.timeline().slice(-2)).toEqual(['restore application prepare @4', `migrate ${clone} @4`])
				expect(await f.operations()).toMatchObject([{ state: 'succeeded', step: 'serve', import_dump: dump, error_code: null }])
				expect(await f.b.repositories.restores.get(started.operation.id)).toMatchObject({ target_bookmark: null })
				expect(f.mode(clone)).toMatchObject({ mode: 'open' })
				expect(f.mode('application')).toMatchObject({ mode: 'inspect' })
			})

			test('an object holding rows its migrations did not write is refused: the clone is wiped and the original opens again', async () => {
				const f = await open()
				await f.deployFirst()
				// The migrations write nothing, and the original's backup holds 3 rows in each table.
				f.fake.seededRows = 0
				const { started } = await startUploaded(f)
				if (started.kind !== 'started') throw new Error('the import did not start')
				f.clock.ms = afterUploads()
				await f.drive(started.operation.id)
				const clone = restoreClone(started.operation.id)
				expect(await f.operations()).toMatchObject([{
					state: 'failed',
					error_code: HOLDS_ROWS_CODE,
					import_refusal: HOLDS_ROWS_CODE,
					import_refusal_table: 't1',
				}])
				// No part of the dump reached the clone, which was discarded.
				expect(f.fake.requests().filter((request) => request.startsWith(`import ${clone} part`))).toEqual([])
				expect(f.fake.requests()).toContain(`import ${clone} discard @3`)
				expect(f.mode('application')).toMatchObject({ mode: 'open' })
				expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
				expect(await f.restoreRow()).toMatchObject({ failure: HOLDS_ROWS_CODE })
			})

			test("a step the clone refuses fails the import with the clone's refusal on the operation, and the original opens again", async () => {
				const f = await open()
				await f.deployFirst()
				const { started } = await startUploaded(f)
				if (started.kind !== 'started') throw new Error('the import did not start')
				const clone = restoreClone(started.operation.id)
				f.fake.fault = (sent) => sent.op === 'import' && sent.object === clone && sent.step === 'begin' ? { refused: 'schema_mismatch' } : undefined
				f.clock.ms = afterUploads()
				await f.drive(started.operation.id)
				expect(await f.operations()).toMatchObject([{
					state: 'failed',
					error_code: IMPORT_FAILED_CODE,
					import_refusal: 'schema_mismatch',
					import_refusal_table: null,
				}])
				const [failed] = await f.operations()
				if (failed === undefined) throw new Error('no operation')
				expect(toDataOperationDto(failed)).toMatchObject({ kind: 'import', importRefusal: { code: 'schema_mismatch', table: null } })
				expect(f.fake.requests()).toContain(`import ${clone} discard @3`)
				expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
			})

			test("a clone that holds tables and no completion receipt records begin's refusal, not the receipt probe's", async () => {
				const f = await open()
				await f.deployFirst()
				const { started } = await startUploaded(f)
				if (started.kind !== 'started') throw new Error('the import did not start')
				const clone = restoreClone(started.operation.id)
				f.fake.fault = (sent) => {
					if (sent.op !== 'import' || sent.object !== clone) return undefined
					if (sent.step === 'begin') return { refused: 'not_fresh' }
					return sent.step === 'complete' ? { refused: 'no_import' } : undefined
				}
				f.clock.ms = afterUploads()
				await f.drive(started.operation.id)
				expect(await f.operations()).toMatchObject([{ state: 'failed', error_code: IMPORT_FAILED_CODE, import_refusal: 'not_fresh' }])
				expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
			})

			test('an object holding as many rows as its migrations wrote, but other ones, is refused the same way', async () => {
				const f = await open()
				await f.deployFirst()
				f.fake.seededEdited = true
				const { started } = await startUploaded(f)
				if (started.kind !== 'started') throw new Error('the import did not start')
				f.clock.ms = afterUploads()
				await f.drive(started.operation.id)
				const clone = restoreClone(started.operation.id)
				expect(await f.operations()).toMatchObject([{
					state: 'failed',
					error_code: HOLDS_ROWS_CODE,
					import_refusal: HOLDS_ROWS_CODE,
					import_refusal_table: 't1',
				}])
				expect(f.fake.requests().filter((request) => request.startsWith(`import ${clone} part`))).toEqual([])
				expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
			})

			test('rows that differ only in their time- and random-defaulted columns import, by the stable hashes both sides state', async () => {
				const f = await open()
				await f.deployFirst()
				f.fake.stableHashes = true
				f.fake.seededEdited = true
				const { manifest, started } = await startUploaded(f)
				if (started.kind !== 'started') throw new Error('the import did not start')
				f.fake.importDigest = opsImportDigest(manifest)
				f.clock.ms = afterUploads()
				await f.drive(started.operation.id)
				const clone = restoreClone(started.operation.id)
				expect(await f.operations()).toMatchObject([{ state: 'succeeded', import_refusal: null }])
				expect(f.fake.requests().filter((request) => request.startsWith(`import ${clone} part`))).not.toEqual([])
			})

			test('rows that differ beyond those columns are refused, naming the table', async () => {
				const f = await open()
				await f.deployFirst()
				f.fake.stableHashes = true
				f.fake.seededStableEdited = true
				const { started } = await startUploaded(f)
				if (started.kind !== 'started') throw new Error('the import did not start')
				f.clock.ms = afterUploads()
				await f.drive(started.operation.id)
				expect(await f.operations()).toMatchObject([{ state: 'failed', import_refusal: HOLDS_ROWS_CODE, import_refusal_table: 't1' }])
			})

			test('a manifest the importer finds with another digest than the approved one loads nothing, and the original opens again', async () => {
				const f = await open()
				await f.deployFirst()
				const { started } = await startUploaded(f)
				if (started.kind !== 'started') throw new Error('the import did not start')
				// The upload was replaced after Control checked it: the importer reads another manifest at its own step.
				f.fake.importDigest = 'f'.repeat(64)
				f.clock.ms = afterUploads()
				await f.drive(started.operation.id)
				const clone = restoreClone(started.operation.id)
				expect(await f.operations()).toMatchObject([{ state: 'failed', error_code: IMPORT_MISMATCH_CODE }])
				expect(f.fake.requests().filter((request) => request.startsWith(`import ${clone} part`))).toEqual([])
				expect(f.mode('application')).toMatchObject({ mode: 'open' })
				expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
			})

			test('an application whose running commit pins a release before the importer that takes the digest is refused before anything is recorded', async () => {
				const f = await open()
				f.state.framework = '0.9.0-dev.95'
				await f.deployFirst()
				expect((await startUploaded(f)).started).toEqual({ kind: 'refused', reason: 'framework_too_old' })
				// A deploy that raises the pin publishes its snapshot and fails: the clone would still run the older commit.
				f.state.framework = DATA_IMPORT_SINCE.text
				f.state.verdict = () => 'failed'
				const failed = await f.run()
				expect(await executeDeploy(f.runDeps(), { runId: failed })).toMatchObject({ status: 'failed' })
				f.fake.sent.length = 0
				const published = await f.b.repositories.registry.getAppEnv(APP, ENV)
				expect(published === null ? null : approvedSnapshot(published).snapshot.framework).toBe(DATA_IMPORT_SINCE.text)
				expect((await startUploaded(f)).started).toEqual({ kind: 'refused', reason: 'framework_too_old' })
				expect(await f.operations()).toEqual([])
				expect(f.fake.sent).toEqual([])
				// Once a deploy of it succeeded, the clone runs it.
				f.state.verdict = () => 'succeeded'
				await f.deployFirst()
				expect((await startUploaded(f)).started).toMatchObject({ kind: 'started' })
			})

			test('an object whose release does not say what its migrations wrote is refused the same way', async () => {
				const f = await open()
				await f.deployFirst()
				f.fake.seededRows = null
				const { started } = await startUploaded(f)
				if (started.kind !== 'started') throw new Error('the import did not start')
				f.clock.ms = afterUploads()
				await f.drive(started.operation.id)
				expect(await f.operations()).toMatchObject([{
					state: 'failed',
					error_code: HOLDS_ROWS_CODE,
					import_refusal: HOLDS_ROWS_CODE,
					import_refusal_table: null,
				}])
				expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
			})

			test('a protected environment is refused before anything is recorded or asked', async () => {
				const f = await open()
				await f.deployFirst()
				const { started } = await startUploaded(f, { isProtected: true })
				expect(started).toEqual({ kind: 'refused', reason: 'protected' })
				expect(await f.operations()).toEqual([])
				expect(f.fake.sent).toEqual([])
			})

			test('an upload whose manifest is not the approved digest, or not the ledger the object applied, is refused at the start', async () => {
				const f = await open()
				await f.deployFirst()
				expect((await startUploaded(f, { digest: 'f'.repeat(64) })).started).toEqual({ kind: 'refused', reason: 'digest_mismatch' })
				f.fake.ledger = []
				expect((await startUploaded(f)).started).toEqual({ kind: 'refused', reason: 'ledger_mismatch' })
				const missing = await startImport(f.deps(), {
					...TARGET,
					dump: uuidv7(),
					digest: 'a'.repeat(64),
					actor: 'user:test',
					isProtected: () => Promise.resolve(false),
				})
				expect(missing).toEqual({ kind: 'refused', reason: 'not_uploaded' })
				expect(await f.operations()).toEqual([])
			})

			test('a manifest replaced inside the upload window fails the import before anything is listed or frozen', async () => {
				const f = await open()
				await f.deployFirst()
				const { dump, started } = await startUploaded(f)
				if (started.kind !== 'started') throw new Error('the import did not start')
				upload(f, importManifest(dump, 2))
				f.clock.ms = afterUploads()
				await f.drive(started.operation.id)
				expect(await f.operations()).toMatchObject([{ state: 'failed', step: 'list', error_code: IMPORT_MISMATCH_CODE }])
				expect(f.state.deploys).toEqual([])
				expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
			})

			test('data.start of an import waits for a person, whoever asks; a person needs data.content.write, and so does its approver', async () => {
				const f = await open()
				await f.deployFirst()
				const dump = uuidv7()
				const manifest = importManifest(dump)
				upload(f, manifest)
				const input = { ...TARGET, kind: 'import', dump, digest: opsImportDigest(manifest) }
				const call = async (permissions: { action: string; scope: { type: 'app'; value: string } | null }[], bearer: boolean) => {
					const deps: ControlRpcDeps = {
						repositories: f.b.repositories,
						auth: authWithPermissions(permissions),
						queue: { send: () => Promise.resolve() },
						logs: { get: () => Promise.resolve(null) },
						provider: f.provider,
						lock: f.locks,
						cancelRun: () => Promise.resolve(),
						opsTransport: f.fake,
						runDeps: () => Promise.resolve(f.runDeps()),
					}
					const request = rpcRequest('data.start', input)
					if (bearer) request.headers.set('authorization', 'Bearer px_test')
					const response = await rpcResult(request, deps, { consoleOrigin: 'https://console.test' })
					return { status: response.status, body: await response.json() }
				}
				const grant = (action: string) => ({ action, scope: { type: 'app' as const, value: APP } })
				// A key holding everything still asks: the environment is not protected, and the import waits all the same.
				const asked = await call([grant('data.manage'), { action: 'data.content.write', scope: null }], true)
				expect(asked.status).toBe(409)
				expect(JSON.stringify(asked.body)).toContain('https://console.test/approvals/requests/')
				expect(await f.operations()).toEqual([])
				// A person in the console without the global content grant is refused.
				expect((await call([grant('data.manage')], false)).status).toBe(403)
				expect(await f.operations()).toEqual([])
				// The approver of such a request must hold it too; any other data.start is not held to it.
				const refusal = (input: unknown, permissions: { action: string; scope: null }[]) => {
					const action = startDataOperationKind.action(input)
					if (!action.ok) throw new Error(action.error)
					return action.action.refuseApprover({
						auth: authWithPermissions(permissions),
						iamAdministration: () => Promise.resolve(null),
						iamStandingAt: () => Promise.reject(new Error('not asked')),
					}, '{}')
				}
				const asApprover = { ...TARGET, kind: 'import', dump, digest: 'a'.repeat(64) }
				expect(await refusal(asApprover, [{ action: 'access.approve', scope: null }])).toContain('data.content.write')
				expect(await refusal(asApprover, [{ action: 'data.content.write', scope: null }])).toBeNull()
				expect(await refusal({ ...TARGET, kind: 'relocate' }, [])).toBeNull()
				// A person holding it starts it, and the maintenance pass drives it.
				const person = await call([grant('data.manage'), { action: 'data.content.write', scope: null }], false)
				expect(person).toMatchObject({ status: 200, body: { kind: 'import', state: 'running', step: 'list', importDump: { dump } } })
			})

			test('data.imports.upload hands three URLs into the files bucket under the dump Control assigns, never on a protected environment', async () => {
				const f = await open()
				await f.deployFirst()
				const audited: unknown[] = []
				let auditFails = false
				const call = async () => {
					const auth = authWithPermissions([{ action: 'data.manage', scope: { type: 'app', value: APP } }])
					const deps: ControlRpcDeps = {
						repositories: f.b.repositories,
						auth: {
							...auth,
							audit: (event) => (auditFails ? Promise.reject(new Error('audit down')) : Promise.resolve(void audited.push(event))),
						},
						queue: { send: () => Promise.resolve() },
						logs: { get: () => Promise.resolve(null) },
						provider: f.provider,
						lock: f.locks,
						cancelRun: () => Promise.resolve(),
						opsTransport: f.fake,
					}
					const response = await rpcResult(rpcRequest('data.imports.upload', TARGET), deps)
					return { status: response.status, body: await response.json() }
				}
				const answer = await call()
				expect(answer.status).toBe(200)
				const body = answer.body
				const dump = typeof body === 'object' && body !== null && 'dump' in body && typeof body.dump === 'string' ? body.dump : ''
				const keys = importDumpKeys(dump)
				expect(answer.body).toMatchObject({
					dataUrl: expect.stringContaining(`${IMPORT_BUCKET}/${keys.data}`),
					manifestUrl: expect.stringContaining(`${IMPORT_BUCKET}/${keys.manifest}`),
					filesUrl: expect.stringContaining(`${IMPORT_BUCKET}/${keys.files}`),
					contractDigest: expect.stringMatching(/^sha256:/),
				})
				expect(keys.manifest).toBe(`__fabrika/backups/import/${dump}/manifest.json`)
				// The hand-out is audited, without the links: they are credentials.
				expect(audited).toEqual([expect.objectContaining({ action: 'data.imports.upload', metadata: expect.objectContaining({ dump }) })])
				expect(JSON.stringify(audited)).not.toContain(IMPORT_BUCKET)
				// A failed audit hands out no link.
				auditFails = true
				const unaudited = await call()
				expect(unaudited.status).toBe(500)
				expect(JSON.stringify(unaudited.body)).not.toContain(IMPORT_BUCKET)
				auditFails = false
				await fixtureProtect(f.b.repositories.registry, f.locks, TARGET, true)
				expect((await call()).status).toBe(409)
			})
		})

		describe('a restore of a recorded backup', () => {
			type Opened = Awaited<ReturnType<typeof open>>

			/**
			 * A restore to `AT` whose rewind takes each table to one row: its `rewound` backup holds those rows, while the
			 * freeze backup of the restore after it holds the three rows each table has since.
			 */
			async function restoredToTime(f: Opened) {
				await f.deployFirst()
				f.fake.dumpLedger = [APPLIED]
				f.fake.rewoundRows = 1
				expect(await f.restore()).toMatchObject({ result: 'succeeded' })
				const [rewound] = await f.backups()
				if (rewound?.rewound !== 1) throw new Error('the restore to the time took no rewound backup')
				const previous = (await recordedObjects(f.b, TARGET)).object
				f.fake.sent.length = 0
				f.state.deploys.length = 0
				return { rewound, previous }
			}

			const startFrom = (f: Opened, backup: string) => startRestore(f.deps(), { ...TARGET, backup, actor: 'user:test' })

			async function started(f: Opened, backup: string): Promise<string> {
				const outcome = await startFrom(f, backup)
				if (outcome.kind !== 'started') throw new Error(`the restore did not start: ${JSON.stringify(outcome)}`)
				return outcome.operation.id
			}

			/** What the restore sent to rewind anything: `prepare` alone proves the pointer moved, `arm` and `verify` rewind. */
			const rewinds = (f: Opened) => f.fake.requests().filter((request) => /^restore \S+ (arm|verify)/.test(request))

			/** The manifest `backup`'s export wrote beside its parts. */
			function manifestOf(f: Opened, backup: { readonly object: string; readonly dump_id: string }): OpsDumpManifest {
				const manifest = f.fake.manifests.get(`${backup.object}/${backup.dump_id}`)
				if (manifest === undefined) throw new Error('the backup wrote no manifest')
				return manifest
			}

			/** The object's requests that start with `prefix`, without the generation each names. */
			const sentAs = (f: Opened, prefix: string) =>
				f.fake.requests().filter((request) => request.startsWith(prefix)).map((request) => request.replace(/ @\d+$/, ''))

			test('the clone loads the chosen backup instead of the freeze backup, and the restore ends once it serves, rewinding nothing', async () => {
				const f = await open()
				const { rewound, previous } = await restoredToTime(f)
				const outcome = await startFrom(f, rewound.id)
				if (outcome.kind !== 'started') throw new Error(`the restore did not start: ${JSON.stringify(outcome)}`)
				const id = outcome.operation.id
				const clone = restoreClone(id)
				const digest = opsImportDigest(manifestOf(f, rewound))
				expect(outcome.operation).toMatchObject({ kind: 'restore', step: 'list', restore_backup: rewound.id, restore_backup_digest: digest })
				expect(outcome.operation.import_dump).toBeNull()
				expect(toDataOperationDto(outcome.operation)).toMatchObject({ kind: 'restore', restoreBackup: rewound.id })
				// Every import step but the discard names the digest Control verified, or the clone refuses it.
				f.fake.importDigest = digest

				expect(await f.drive(id)).toMatchObject({ result: 'succeeded', operation: { state: 'succeeded', step: 'serve', target_mode: 'open' } })
				// The clone loaded the chosen dump, and holds its rows: one a table, as at the earlier restore's time.
				expect(f.fake.imports.get(clone)?.completed).toBe(rewound.dump_id)
				expect(f.fake.rows.get(clone)).toBe(1)
				// The serving object was frozen and backed up first: that backup holds the three rows a table written since.
				const [frozen] = await f.backups()
				expect(frozen).toMatchObject({ operation_id: id, object: previous, rewound: 0, state: 'succeeded', rehearsal: 'passed' })
				expect(readTableRows(frozen?.table_rows ?? null)?.map((table) => table.rows)).toEqual([3, 3, 3])
				expect(f.fake.imports.get(clone)?.completed).not.toBe(frozen?.dump_id)
				expect(await f.b.repositories.backups.getRewoundForOperation(id)).toBeNull()
				// Nothing is armed or verified; the original keeps the data as frozen, `inspect`.
				expect(rewinds(f)).toEqual([])
				expect(sentAs(f, 'restore ')).toEqual([`restore ${previous} prepare`])
				expect(f.mode(previous)?.mode).toBe('inspect')
				expect(f.mode(clone)?.mode).toBe('open')
				expect(f.state.deploys.map((deploy) => deploy.objects?.object)).toEqual([previous, clone])
				// Nothing is rewound, so nothing is verified once the pointer moved.
				expect(f.state.deploys.map((deploy) => deploy.verifiesDump)).toEqual([true, false])
				expect(await recordedObjects(f.b, TARGET)).toEqual({ object: clone, objects: ['application', 'rehearsal', previous, clone] })
				expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
			})

			test("a backup that is not the environment's, not succeeded, expired, no longer described by its manifest, or at other migrations starts nothing", async () => {
				const f = await open()
				const { rewound } = await restoredToTime(f)
				const recorded = await f.operations()
				const set = async (column: 'state' | 'created_at', value: string | number) => {
					await f.b.db.prepare(`UPDATE app_env_backups SET ${column} = ? WHERE id = ?`).bind(value, rewound.id).run()
				}
				expect(await startFrom(f, uuidv7())).toEqual({ kind: 'refused', reason: 'backup_not_found' })
				await f.b.repositories.registry.upsertAppEnv(providerEnvironment(APP, SOURCE, { domain: 'staging.crm.example.com' }))
				const elsewhere = await asHolderOf(f.b, SOURCE, async (fence) => {
					const operation = await f.b.repositories.dataOperations.create({
						id: uuidv7(),
						appId: APP,
						env: SOURCE,
						kind: 'backup',
						step: 'restrict',
						targetMode: 'read-only',
						generation: 1,
						actor: 'user:test',
					}, fence)
					if (operation === null) throw new Error('no operation of the other environment')
					const input = { id: uuidv7(), appId: APP, env: SOURCE, operationId: operation.id, object: 'application', preMigration: false, rewound: false }
					return await f.b.repositories.backups.create(input, fence)
				})
				expect(await startFrom(f, elsewhere?.id ?? '')).toEqual({ kind: 'refused', reason: 'backup_not_found' })

				for (const state of ['running', 'failed']) {
					await set('state', state)
					expect(await startFrom(f, rewound.id)).toEqual({ kind: 'refused', reason: 'backup_not_succeeded' })
				}
				await set('state', 'succeeded')
				await set('created_at', Math.floor(Date.now() / 1000) - BACKUP_RETENTION_S)
				expect(await startFrom(f, rewound.id)).toEqual({ kind: 'refused', reason: 'backup_expired' })
				await set('created_at', rewound.created_at)

				const key = `${rewound.object}/${rewound.dump_id}`
				const manifest = f.fake.manifests.get(key)
				if (manifest === undefined) throw new Error('the rewound backup wrote no manifest')
				// A manifest that states another table than the export answered describes another dump.
				f.fake.manifests.set(key, { ...manifest, tables: manifest.tables.map((table, index) => (index === 0 ? { ...table, rows: 2 } : table)) })
				expect(await startFrom(f, rewound.id)).toEqual({ kind: 'refused', reason: 'backup_not_described' })
				f.fake.manifests.delete(key)
				expect(await startFrom(f, rewound.id)).toEqual({ kind: 'refused', reason: 'backup_not_described' })
				f.fake.manifests.set(key, manifest)

				// The serving object applied a migration since: the deployed version's clone could not load the backup.
				f.fake.ledger = [APPLIED, { ...APPLIED, name: PURGE }]
				expect(await startFrom(f, rewound.id)).toEqual({ kind: 'refused', reason: 'ledger_mismatch' })
				f.fake.ledger = [APPLIED]

				expect(await f.operations()).toEqual(recorded)
				expect(f.state.deploys).toEqual([])
				expect(await startFrom(f, rewound.id)).toMatchObject({ kind: 'started' })
			})

			test('a chosen backup whose manifest changed after the start fails the import, discards the clone and opens the original again', async () => {
				const f = await open()
				const { rewound, previous } = await restoredToTime(f)
				const id = await started(f, rewound.id)
				f.fake.manifests.delete(`${rewound.object}/${rewound.dump_id}`)
				expect(await f.drive(id)).toMatchObject({ result: 'failed', operation: { state: 'failed', step: 'open', error_code: IMPORT_FAILED_CODE } })
				// Nothing was loaded: the discard of a clone without an import marker is refused, and changes nothing.
				expect(sentAs(f, `import ${restoreClone(id)}`)).toEqual([`import ${restoreClone(id)} discard`])
				expect(f.mode(previous)?.mode).toBe('open')
				expect(await recordedObjects(f.b, TARGET)).toMatchObject({ object: previous })
				expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
			})

			test('a manifest that still describes the backup but is not the one verified at the start fails the import before the clone loads it', async () => {
				const f = await open()
				const { rewound, previous } = await restoredToTime(f)
				const id = await started(f, rewound.id)
				const manifest = manifestOf(f, rewound)
				// Another ledger is outside what `describes` compares, and inside the digest.
				f.fake.manifests.set(`${rewound.object}/${rewound.dump_id}`, { ...manifest, migrations: [] })
				expect(await f.drive(id)).toMatchObject({ result: 'failed', operation: { state: 'failed', step: 'open', error_code: IMPORT_MISMATCH_CODE } })
				expect(sentAs(f, `import ${restoreClone(id)}`)).toEqual([`import ${restoreClone(id)} discard`])
				expect(f.mode(previous)?.mode).toBe('open')
				expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
			})

			test('a manifest and parts replaced after Control verified them and before the importer reads them load nothing: the clone refuses the digest', async () => {
				const f = await open()
				const { rewound, previous } = await restoredToTime(f)
				const id = await started(f, rewound.id)
				const clone = restoreClone(id)
				const manifest = manifestOf(f, rewound)
				const replaced: OpsDumpManifest = {
					...manifest,
					tables: manifest.tables.map((table) => ({ ...table, rows: 2 })),
					parts: manifest.parts.map((part) => ({ ...part, sha256: 'e'.repeat(64) })),
				}
				f.fake.fault = (sent) => {
					if (sent.op === 'import' && sent.object === clone && sent.step === 'begin') {
						f.fake.manifests.set(`${rewound.object}/${rewound.dump_id}`, replaced)
					}
					return undefined
				}
				expect(await f.drive(id)).toMatchObject({ result: 'failed', operation: { state: 'failed', step: 'open', error_code: IMPORT_MISMATCH_CODE } })
				expect(sentAs(f, `import ${clone}`)).toEqual([`import ${clone} begin`, `import ${clone} discard`])
				expect(f.fake.imports.get(clone)?.completed ?? null).toBeNull()
				expect(f.mode(previous)?.mode).toBe('open')
				expect(await recordedObjects(f.b, TARGET)).toMatchObject({ object: previous })
				expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
			})

			test('a backup that expires before the import step loads nothing, and the original opens again', async () => {
				const f = await open()
				const { rewound, previous } = await restoredToTime(f)
				const id = await started(f, rewound.id)
				f.clock.ms = (rewound.created_at + BACKUP_RETENTION_S) * 1000
				expect(await f.drive(id)).toMatchObject({
					result: 'failed',
					operation: { state: 'failed', step: 'open', error_code: RESTORE_BACKUP_EXPIRED_CODE },
				})
				expect(sentAs(f, `import ${restoreClone(id)}`)).toEqual([`import ${restoreClone(id)} discard`])
				expect(f.mode(previous)?.mode).toBe('open')
				expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
			})

			test('an application whose running commit pins a release before the importer that takes the digest is refused, as an import is', async () => {
				const f = await open()
				f.state.framework = '0.9.0-dev.95'
				const { rewound } = await restoredToTime(f)
				const recorded = await f.operations()
				expect(await startFrom(f, rewound.id)).toEqual({ kind: 'refused', reason: 'framework_too_old' })
				expect(await f.operations()).toEqual(recorded)
				expect(f.state.deploys).toEqual([])
			})

			test("a prepare refused for the original's bookmark still proves the pointer moved: the restore ends once the clone serves", async () => {
				const f = await open()
				const { rewound, previous } = await restoredToTime(f)
				const id = await started(f, rewound.id)
				f.fake.bookmarkUnavailable = true
				expect(await f.drive(id)).toMatchObject({ result: 'succeeded', operation: { state: 'succeeded', step: 'serve', error_code: null } })
				const clone = restoreClone(id)
				expect(sentAs(f, 'restore ')).toEqual([`restore ${previous} prepare`])
				expect(sentAs(f, `migrate ${clone}`)).toEqual([`migrate ${clone}`])
				expect(await f.b.repositories.restores.get(id)).toMatchObject({ target_bookmark: null })
				expect(f.mode(clone)?.mode).toBe('open')
				expect(f.mode(previous)?.mode).toBe('inspect')
			})

			test('data.start takes it under data.manage, audited with the backup; a key on a protected environment asks a person', async () => {
				const f = await open()
				const { rewound } = await restoredToTime(f)
				const recorded = await f.operations()
				const audited: unknown[] = []
				const call = async (permissions: { action: string; scope: { type: 'app'; value: string } }[], bearer: boolean, input: unknown) => {
					const auth = authWithPermissions(permissions)
					const deps: ControlRpcDeps = {
						repositories: f.b.repositories,
						auth: { ...auth, audit: (event) => Promise.resolve(void audited.push(event)) },
						queue: { send: () => Promise.resolve() },
						logs: { get: () => Promise.resolve(null) },
						provider: f.provider,
						lock: f.locks,
						cancelRun: () => Promise.resolve(),
						opsTransport: f.fake,
						runDeps: () => Promise.resolve(f.runDeps()),
					}
					const request = rpcRequest('data.start', input)
					if (bearer) request.headers.set('authorization', 'Bearer px_test')
					const response = await rpcResult(request, deps, { consoleOrigin: 'https://console.test' })
					return { status: response.status, body: await response.json() }
				}
				const grant = (action: string) => ({ action, scope: { type: 'app' as const, value: APP } })
				const input = { ...TARGET, kind: 'restore', backup: rewound.id }
				expect((await call([grant('data.read')], false, input)).status).toBe(404)
				// Exactly one of a time and a backup.
				expect((await call([grant('data.manage')], false, { ...input, at: AT })).status).toBe(400)
				expect((await call([grant('data.manage')], false, { ...TARGET, kind: 'restore' })).status).toBe(400)
				expect(await f.operations()).toEqual(recorded)
				expect(audited).toEqual([])

				await fixtureProtect(f.b.repositories.registry, f.locks, TARGET, true)
				const asked = await call([grant('data.manage')], true, input)
				expect(asked.status).toBe(409)
				expect(JSON.stringify(asked.body)).toContain('https://console.test/approvals/requests/')
				const [pending] = await f.b.repositories.approvalRequests.listPending(10)
				expect(pending?.kind).toBe('data.start')
				expect(JSON.parse(pending?.input_json ?? 'null')).toEqual(input)
				expect(await f.operations()).toEqual(recorded)
				const action = startDataOperationKind.action(input)
				if (!action.ok) throw new Error(action.error)
				expect(JSON.stringify(action.action.describe('null', false, null))).toContain(rewound.id)
				expect(audited).toEqual([])

				const person = await call([grant('data.manage')], false, input)
				expect(person).toMatchObject({ status: 200, body: { kind: 'restore', state: 'running', step: 'list', restoreBackup: rewound.id } })
				expect(audited).toEqual([
					expect.objectContaining({
						action: 'data.start',
						resourceId: `${APP}/${ENV}`,
						metadata: { appId: APP, env: ENV, kind: 'restore', backup: rewound.id },
					}),
				])
				// A backup of no environment, or of another, is answered as the 404 an absent environment is.
				expect((await call([grant('data.manage')], false, { ...input, backup: uuidv7() })).status).toBe(404)
			})

			const STEPS: readonly DataOperationStep[] = ['list', 'restrict', 'backup', 'verify', 'import', 'promote', 'point', 'serve']
			for (const step of STEPS) {
				test(`a successor resumes a restore of a backup whose holder died at ${step}, to the clone serving it`, async () => {
					const f = await open()
					const { rewound, previous } = await restoredToTime(f)
					const id = await started(f, rewound.id)
					f.fake.importDigest = opsImportDigest(manifestOf(f, rewound))
					if (step === 'list' || step === 'point') {
						f.setCrash(step)
					} else {
						let crashed = false
						f.fake.fault = async (sent) => {
							if (crashed || sent.op === 'inspect' && sent.object === previous) return undefined
							if ((await f.operations())[0]?.step !== step) return undefined
							crashed = true
							throw new Crash()
						}
					}
					await expect(f.drive(id)).rejects.toBeInstanceOf(Crash)
					expect((await f.operations())[0]).toMatchObject({ id, state: 'running', step })
					f.fake.fault = () => undefined
					expect(await f.drive(id)).toMatchObject({ result: 'succeeded', operation: { state: 'succeeded', step: 'serve' } })
					const clone = restoreClone(id)
					expect(f.fake.imports.get(clone)?.completed).toBe(rewound.dump_id)
					expect(f.state.deploys.map((deploy) => deploy.objects?.object)).toEqual([previous, clone])
					expect(f.mode(clone)?.mode).toBe('open')
					expect(f.mode(previous)?.mode).toBe('inspect')
					expect(rewinds(f)).toEqual([])
					expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
				})
			}

			test('a recovery that opens past its pointer deploy keeps the clone; one that resumes ends with the clone serving', async () => {
				const f = await open()
				const { rewound, previous } = await restoredToTime(f)
				const id = await started(f, rewound.id)
				const clone = restoreClone(id)
				f.setCrash('point')
				await expect(f.drive(id)).rejects.toBeInstanceOf(Crash)
				const opened = await startRecovery(f.deps(), { ...TARGET, operationId: id, resolution: 'open', actor: 'user:ops' })
				expect(opened).toMatchObject({ kind: 'driven', result: 'succeeded', operation: { kind: 'recovery', state: 'succeeded' } })
				expect(await recordedObjects(f.b, TARGET)).toMatchObject({ object: clone })
				expect(f.mode(clone)?.mode).toBe('open')
				expect(f.mode(previous)?.mode).toBe('inspect')
				expect(await f.b.repositories.dataOperations.get(id)).toMatchObject({ state: 'failed', error_code: 'recovered_open' })

				const next = await started(f, rewound.id)
				f.setCrash('point')
				await expect(f.drive(next)).rejects.toBeInstanceOf(Crash)
				const resumed = await startRecovery(f.deps(), { ...TARGET, operationId: next, resolution: 'resume', actor: 'user:ops' })
				expect(resumed).toMatchObject({ kind: 'started', operation: { kind: 'recovery', step: 'reconcile' } })
				expect(await runBackupSchedule({ ...f.deps(), repositories: f.b.repositories, provider: f.provider })).toMatchObject({
					succeeded: 1,
					errored: 0,
				})
				expect(await f.b.repositories.dataOperations.get(next)).toMatchObject({ state: 'succeeded', step: 'serve' })
				expect(f.fake.imports.get(restoreClone(next))?.completed).toBe(rewound.dump_id)
				expect(f.mode(restoreClone(next))?.mode).toBe('open')
				expect(f.mode(clone)?.mode).toBe('inspect')
				expect(rewinds(f)).toEqual([])
			})
		})

		test('data.start records a restore under data.manage and returns it unstarted; a caller without it gets the same 404', async () => {
			const f = await open()
			await f.deployFirst()
			const call = async (permissions: { action: string; scope: { type: 'app'; value: string } }[], input: unknown) => {
				const deps: ControlRpcDeps = {
					repositories: f.b.repositories,
					auth: authWithPermissions(permissions),
					queue: { send: () => Promise.resolve() },
					logs: { get: () => Promise.resolve(null) },
					provider: f.provider,
					lock: f.locks,
					cancelRun: () => Promise.resolve(),
					opsTransport: f.fake,
					runDeps: () => Promise.resolve(f.runDeps()),
				}
				const response = await rpcResult(rpcRequest('data.start', input), deps)
				return { status: response.status, body: await response.json() }
			}
			const grant = (action: string) => ({ action, scope: { type: 'app' as const, value: APP } })
			const input = { ...TARGET, kind: 'restore', at: '2026-01-15T08:00:00+01:00' }
			expect((await call([grant('data.read')], input)).status).toBe(404)
			expect(f.fake.sent).toEqual([])
			expect((await call([grant('data.manage')], { ...input, at: '2999-01-01T00:00:00Z' })).status).toBe(400)
			const started = await call([grant('data.read'), grant('data.manage')], input)
			expect(started).toMatchObject({ status: 200, body: { kind: 'restore', state: 'running', step: 'list', generation: 1 } })
			// The request deployed nothing and froze nothing: the maintenance pass drives it.
			expect(f.state.deploys).toEqual([])
			expect(f.fake.requests()).toEqual(['inspect'])
			expect(await f.restoreRow()).toMatchObject({ at: '2026-01-15T07:00:00.000Z' })
		})
	})
}

describe('migration 0023 (sqlite)', () => {
	test('rebuilding the operations table keeps every operation, backup and part, and their cascades', () => {
		const dir = join(import.meta.dir, '..', '..', 'migrations')
		const files = readdirSync(dir).filter((file) => file.endsWith('.sql')).sort()
		const db = new Database(':memory:')
		db.exec('PRAGMA foreign_keys = ON')
		for (const file of files.filter((name) => name < '0023')) db.exec(readFileSync(join(dir, file), 'utf8'))
		db.exec(`INSERT INTO apps (id, repo_url) VALUES ('crm', 'github.com/acme/crm')`)
		db.exec(`INSERT INTO app_envs (app_id, env, provider, provider_target_json, provider_artifact_json) VALUES ('crm', 'prod', 'test', '{}', '{}')`)
		db.exec(`INSERT INTO app_env_data_operations (id, app_id, env, kind, step, target_mode, generation, state, actor, created_at, updated_at)
			VALUES ('a', 'crm', 'prod', 'backup', 'verify', 'open', 1, 'running', 'user:test', 1, 1)`)
		db.exec(`INSERT INTO app_env_data_operations
			(id, app_id, env, kind, step, target_mode, generation, state, actor, created_at, updated_at, recovers_operation_id, resolution)
			VALUES ('b', 'crm', 'prod', 'recovery', 'reconcile', 'closed', 2, 'running', 'user:test', 1, 1, 'a', 'resume')`)
		db.exec(`INSERT INTO app_env_backups (id, app_id, env, operation_id, object, dump_id, state, created_at, rehearsal, pre_migration)
			VALUES ('k', 'crm', 'prod', 'a', 'application', 'k', 'running', 1, 'pending', 1)`)
		db.exec(`INSERT INTO app_env_backup_parts (backup_id, part, ack, linked) VALUES ('k', 1, '{}', 0)`)
		db.exec(readFileSync(join(dir, '0023_side_restore.sql'), 'utf8'))
		expect(db.query('SELECT id, recovers_operation_id FROM app_env_data_operations ORDER BY id').all()).toEqual([
			{ id: 'a', recovers_operation_id: null },
			{ id: 'b', recovers_operation_id: 'a' },
		])
		expect(db.query('SELECT id, operation_id, pre_migration FROM app_env_backups').all()).toEqual([{ id: 'k', operation_id: 'a', pre_migration: 1 }])
		expect(db.query('SELECT backup_id, part FROM app_env_backup_parts').all()).toEqual([{ backup_id: 'k', part: 1 }])
		expect(db.query('PRAGMA foreign_key_check').all()).toEqual([])
		db.exec(`INSERT INTO app_env_data_operations (id, app_id, env, kind, step, target_mode, generation, state, actor, created_at, updated_at)
			VALUES ('c', 'crm', 'prod', 'restore', 'rewind', 'open', 3, 'running', 'user:test', 1, 1)`)
		db.exec(`INSERT INTO app_env_restores (operation_id, app_id, env, at, original, clone, created_at)
			VALUES ('c', 'crm', 'prod', '2027-01-15T07:00:00.000Z', 'application', 'application-c', 1)`)
		db.exec(`DELETE FROM app_env_data_operations WHERE id = 'c'`)
		expect(db.query('SELECT operation_id FROM app_env_restores').all()).toEqual([])
		db.exec(`DELETE FROM app_env_data_operations WHERE id = 'b'`)
		db.exec(`DELETE FROM app_env_data_operations WHERE id = 'a'`)
		expect(db.query('SELECT id FROM app_env_backups').all()).toEqual([])
		expect(db.query('SELECT backup_id FROM app_env_backup_parts').all()).toEqual([])
		db.close()
	})
})

test('a stored table_rows that does not parse is a broken record, not one from before migration 0059', () => {
	expect(readTableRows(null)).toBeNull()
	expect(readTableRows('[{"name":"t1","rows":2}]')).toEqual([{ name: 't1', rows: 2 }])
	expect(() => readTableRows('[{"name":"t1","rows":-1}]')).toThrow('does not parse')
	expect(() => readTableRows('[')).toThrow('not JSON')
})

describe('migration 0059 (sqlite)', () => {
	test('rebuilding the backups table keeps every backup and part, defaults the new columns and allows one rewound backup per operation', () => {
		const dir = join(import.meta.dir, '..', '..', 'migrations')
		const files = readdirSync(dir).filter((file) => file.endsWith('.sql')).sort()
		const db = new Database(':memory:')
		db.exec('PRAGMA foreign_keys = ON')
		for (const file of files.filter((name) => name < '0059')) db.exec(readFileSync(join(dir, file), 'utf8'))
		db.exec(`INSERT INTO apps (id, repo_url) VALUES ('crm', 'github.com/acme/crm')`)
		db.exec(`INSERT INTO app_envs (app_id, env, provider, provider_target_json, provider_artifact_json) VALUES ('crm', 'prod', 'test', '{}', '{}')`)
		db.exec(`INSERT INTO app_env_data_operations (id, app_id, env, kind, step, target_mode, generation, state, actor, created_at, updated_at)
			VALUES ('a', 'crm', 'prod', 'restore', 'check', 'open', 1, 'running', 'user:test', 1, 1)`)
		db.exec(`INSERT INTO app_env_backups (id, app_id, env, operation_id, object, dump_id, state, created_at, rehearsal, pre_migration, tables)
			VALUES ('k', 'crm', 'prod', 'a', 'application', 'k', 'succeeded', 1, 'passed', 1, 2)`)
		db.exec(`INSERT INTO app_env_backup_parts (backup_id, part, ack, linked) VALUES ('k', 1, '{}', 0)`)
		db.exec(readFileSync(join(dir, '0059_restore_export.sql'), 'utf8'))
		expect(db.query('SELECT id, operation_id, pre_migration, tables, rewound, table_rows FROM app_env_backups').all()).toEqual([
			{ id: 'k', operation_id: 'a', pre_migration: 1, tables: 2, rewound: 0, table_rows: null },
		])
		expect(db.query('SELECT backup_id, part FROM app_env_backup_parts').all()).toEqual([{ backup_id: 'k', part: 1 }])
		expect(db.query('PRAGMA foreign_key_check').all()).toEqual([])
		const insert = (id: string, rewound: number) =>
			db.exec(`INSERT INTO app_env_backups (id, app_id, env, operation_id, object, dump_id, state, created_at, rehearsal, rewound)
				VALUES ('${id}', 'crm', 'prod', 'a', 'application', '${id}', 'running', 2, 'pending', ${rewound})`)
		insert('r', 1)
		expect(() => insert('s', 1)).toThrow(/UNIQUE/)
		expect(() => insert('t', 0)).toThrow(/UNIQUE/)
		expect(() => insert('u', 2)).toThrow(/CHECK/)
		db.exec(`DELETE FROM app_env_data_operations WHERE id = 'a'`)
		expect(db.query('SELECT id FROM app_env_backups').all()).toEqual([])
		expect(db.query('SELECT backup_id FROM app_env_backup_parts').all()).toEqual([])
		db.close()
	})
})
