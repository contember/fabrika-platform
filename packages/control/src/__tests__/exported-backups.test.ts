// The daily backup of an environment that keeps writing (ADR-0070 §8): the provider's job makes the dump of the bookmark
// the object answered, the object never leaves `open`, and whatever else starts on the environment takes its place.
// The schedule, its retries and its report run over the real SQL lease and records, on SQLite always and on Postgres
// when FABRIKA_TEST_POSTGRES_URL is set.

import { type SqlDatabase, SqlDeployLocks, uuidv7 } from '@fabrika/platform'
import type { ProviderDatabaseExportInput, ProviderDatabaseExportStatus } from '@fabrika/provider-contract'
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import { suspendAppEnvUseCase } from '../api/registry/suspension'
import {
	BACKUP_FAILING_REPORT_S,
	BACKUP_INTERVAL_S,
	BACKUP_RETRY_S,
	type BackupScheduleDeps,
	type BackupScheduleSummary,
	runBackupSchedule,
} from '../backups'
import {
	BACKUP_FAILED_CODE,
	BACKUP_SUPERSEDED_CODE,
	EXPORT_START_LIMIT_S,
	EXPORTED_BACKUP_LIMIT_S,
	type OpsTarget,
	recordedMaintenance,
	recoveryTarget,
	runningBackup,
	startBackup,
	startMaintenance,
	startRecovery,
} from '../data-operations'
import { type ControlRepositories, createControlRepositories } from '../db'
import { acquireLease, runLeaseKey } from '../lease'
import { createHarness } from './helpers/harness'
import { allowAllAuth } from './helpers/iam'
import { type ExportedDump, FakeEnvironments, GATED, key } from './helpers/ops-environments'
import { createPostgres, emptyRegistry, hasPostgres, POSTGRES_SETUP_TIMEOUT_MS, type PostgresFixture, skipReason } from './helpers/postgres'
import { fakeControlProvider, providerEnvironment, TEST_PROVIDER_ID } from './helpers/provider'

if (!hasPostgres) console.warn(`exported-backups.test.ts Postgres half ${skipReason}`)

const APP = 'crm'
const ENV = 'prod'
const TARGET: OpsTarget = { appId: APP, env: ENV }
const T0 = 1_800_000_000
const PASS = 5 * 60
const HOUR = 60 * 60
const PUBLIC_KEY = 'a'.repeat(32)

// One migrated schema serves the file: migrating one per test costs more than most of the tests.
let postgres: PostgresFixture | null = null
beforeAll(async () => {
	if (hasPostgres) postgres = await createPostgres('exported_backups')
}, POSTGRES_SETUP_TIMEOUT_MS)
afterAll(async () => {
	await postgres?.close()
})

interface Backend {
	repositories: ControlRepositories
	db: SqlDatabase
	close(): Promise<void>
}

const backends: { name: string; skip: boolean; open(now: () => number): Promise<Backend> }[] = [
	{
		name: 'sqlite',
		skip: false,
		open: (now) => {
			const harness = createHarness(now)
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
		open: async (now) => {
			if (postgres === null) throw new Error('no Postgres fixture')
			await emptyRegistry(postgres.db)
			return { repositories: createControlRepositories(postgres.db, { now }), db: postgres.db, close: () => Promise.resolve() }
		},
	},
]

/** The provider's jobs and the bucket they write: a job runs until the test ends it. */
class FakeExports {
	readonly jobs = new Map<string, { readonly input: ProviderDatabaseExportInput; status: ProviderDatabaseExportStatus }>()
	readonly stored = new Map<string, string>()
	readonly stopped: string[] = []
	down = false
	/** Answers, but starts no job, as for a Worker with no single application binding. */
	refuses = false
	/** Every job ends as soon as it starts, with this. */
	outcome: ProviderDatabaseExportStatus = { state: 'running' }

	constructor(private readonly environments: FakeEnvironments) {}

	readonly provider = {
		start: (input: ProviderDatabaseExportInput) => {
			if (this.down) return Promise.reject(new Error('the runner is away'))
			if (this.refuses) return Promise.reject(new Error('no such object'))
			if (!this.jobs.has(input.dump)) {
				this.jobs.set(input.dump, { input, status: { state: 'running' } })
				if (this.outcome.state !== 'running') this.end(this.outcome)
			}
			return Promise.resolve()
		},
		status: (dump: string) => this.down ? Promise.reject(new Error('the runner is away')) : Promise.resolve(this.jobs.get(dump)?.status ?? null),
		stop: (dump: string) => {
			this.stopped.push(dump)
			return Promise.resolve()
		},
		partsKey: ({ object, dump }: { object: string; dump: string }) => `${object}/${dump}/parts.json`,
	}

	/** The newest job ends; a succeeded one leaves its dump in the bucket. */
	end(status: ProviderDatabaseExportStatus, edit: (dump: ExportedDump) => ExportedDump = (dump) => dump): void {
		const job = [...this.jobs.values()].at(-1)
		if (job === undefined) throw new Error('no job runs')
		job.status = status
		if (status.state !== 'succeeded') return
		const { bucket, object, dump } = job.input
		const { manifest, parts } = edit(this.environments.exportedDump(job.input))
		this.stored.set(`${bucket}/__fabrika/backups/${object}/${dump}/manifest.json`, JSON.stringify(manifest))
		this.stored.set(`${bucket}/${object}/${dump}/parts.json`, JSON.stringify(parts))
	}
}

const unused = () => Promise.reject(new Error('a backup moves no file'))
const files = {
	locationHint: null,
	refusal: () => null,
	bucketName: (target: { appId: string; env: string }) => `${target.env}-${target.appId}-files`,
	location: unused,
	create: unused,
	list: unused,
	copy: unused,
	head: unused,
	digest: unused,
	seal: unused,
	bound: unused,
}

for (const backend of backends) {
	describe.skipIf(backend.skip)(`backups of an environment that keeps writing (${backend.name})`, () => {
		let opened: Backend | null = null
		let seconds = T0
		/** The test that runs, and its pass in flight. */
		let current: { ended: boolean; pass: Promise<unknown> } | null = null

		// A test that timed out goes on running. Its pass in flight ends here, and it gets no other, so its passes, where
		// these tests spend their time, neither write into the tables of the next test, which are the same ones on Postgres,
		// nor move its clock. Only the passes are held back: one that timed out in another wait goes on to its next pass.
		afterEach(async () => {
			if (current !== null) {
				current.ended = true
				await current.pass.catch(() => undefined)
				current = null
			}
			await opened?.close()
			opened = null
			seconds = T0
		})

		async function world() {
			const running: { ended: boolean; pass: Promise<unknown> } = { ended: false, pass: Promise.resolve() }
			current = running
			const b = await backend.open(() => seconds)
			opened = b
			await b.repositories.registry.createApp({ id: APP, repoUrl: 'github.com/acme/crm' })
			const environment = async (env: string, options: { domain?: string | null; checker?: string | null } = {}): Promise<void> => {
				await b.repositories.registry.upsertAppEnv(
					providerEnvironment(APP, env, { domain: options.domain === undefined ? `${env}.crm.example.com` : options.domain }),
				)
				const checker = options.checker === undefined ? GATED : options.checker
				if (checker === null) return
				await b.db.prepare('UPDATE app_envs SET published_run_id = ?, published_snapshot_json = ? WHERE app_id = ? AND env = ?').bind(
					uuidv7(),
					JSON.stringify({ version: 1, contract: notesArtifact, migrations: [], checker }),
					APP,
					env,
				).run()
			}
			await environment(ENV)
			const fake = new FakeEnvironments()
			const exports = new FakeExports(fake)
			const events: string[] = []
			const deps: BackupScheduleDeps = {
				repositories: b.repositories,
				lock: new SqlDeployLocks(b.db),
				ops: fake,
				files,
				dumpUploads: {
					uploadUrl: unused,
					downloadUrl: unused,
					read: (bucket, name) => {
						const text = exports.stored.get(`${bucket}/${name}`)
						return Promise.resolve(text === undefined ? null : new TextEncoder().encode(text))
					},
				},
				databaseExports: exports.provider,
				provider: {
					id: TEST_PROVIDER_ID,
					opsChannel: (access) => access.checker === GATED,
					dataOperations: (access) => access.checker === GATED,
				},
				now: () => seconds,
				clock: () => seconds * 1000,
				ingest: async (request) => {
					events.push(await request.text())
					return new Response(null)
				},
			}
			/** Records a restore of `env` whose freeze its object never answered, and whose driver is gone. */
			const restoring = async (env: string): Promise<void> => {
				const lease = await acquireLease(deps.lock, runLeaseKey(APP, env))
				if (lease === null) throw new Error('the lease is held')
				const id = uuidv7()
				const generation = await b.repositories.dataOperations.allocateGeneration(APP, env)
				const restore = { at: '2027-01-15T07:00:00.000Z', original: 'application', clone: `application-${id}` }
				const operation = await b.repositories.dataOperations.create(
					{ id, appId: APP, env, kind: 'restore', step: 'restrict', targetMode: 'read-only', generation, actor: 'user:test', restore },
					lease.fence(),
				)
				await lease.release()
				if (operation === null) throw new Error('the restore was not recorded')
			}
			const pass = (): Promise<BackupScheduleSummary> => {
				// Never settled: a test that has ended waits here instead of failing once more beside the next one.
				if (running.ended) return new Promise(() => undefined)
				const started = runBackupSchedule(deps)
				running.pass = started
				return started
			}
			const backups = async (env = ENV) => [...(await b.repositories.backups.listForEnvironment(APP, env, { limit: 50 }))]
			return { b, fake, exports, events, deps, environment, restoring, pass, backups }
		}

		const ingestConfig = async (b: Backend): Promise<void> => {
			await b.db.prepare(`INSERT INTO operations_ingest_configs
				(app_id, env, service_key, credential_id, public_key, ingest_project_id, dsn, activated_revision, created_at, updated_at)
				VALUES (?, ?, 'default', 'ingest-credential', ?, '7', ?, 1, ?, ?)`)
				.bind(APP, ENV, PUBLIC_KEY, `https://${PUBLIC_KEY}@ops.example.test/7`, T0, T0).run()
		}

		/** What the object that serves was sent, except reads. */
		const written = (fake: FakeEnvironments): string[] => fake.requests().filter((request) => request.startsWith('state application'))

		test('a pass starts the job and leaves, a later one records its dump and rehearses it, and the object never leaves open', async () => {
			const w = await world()
			expect(await w.pass()).toMatchObject({ started: 1, unfinished: 1 })
			expect(w.fake.requests()).toEqual(['inspect', 'export begin @null', 'inspect'])
			const [job] = w.exports.jobs.values()
			const [running] = await w.backups()
			expect(job?.input).toEqual({
				target: TARGET,
				object: 'application',
				dump: running?.dump_id ?? '',
				bookmark: 'bookmark-0001',
				databaseBytes: 4096,
				contractDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
				bucket: 'prod-crm-files',
			})
			// Nothing waits for it and nothing is stuck: a deploy starts at once.
			expect(await recordedMaintenance(w.b, TARGET)).toBe('open')
			expect(await runningBackup(w.b, TARGET)).toBeNull()
			expect(await recoveryTarget(w.b, TARGET)).toBeNull()

			seconds += PASS
			expect(await w.pass()).toMatchObject({ continued: 1, unfinished: 1, started: 0 })
			expect(written(w.fake)).toEqual([])

			w.exports.end({ state: 'succeeded' })
			seconds += PASS
			expect(await w.pass()).toMatchObject({ continued: 1, succeeded: 1, started: 0 })
			expect(written(w.fake)).toEqual([])
			expect(w.fake.requests().filter((request) => request.startsWith('import part'))).toHaveLength(3)
			expect(await w.backups()).toMatchObject([
				{ state: 'succeeded', bookmark: 'bookmark-0001', parts: 3, tables: 3, rehearsal: 'passed', created_at: T0 },
			])
			expect(await recordedMaintenance(w.b, TARGET)).toBe('open')
		})

		test('one backup a day per covered environment: none opted out, without a domain, or without the channel', async () => {
			const w = await world()
			w.exports.outcome = { state: 'succeeded' }
			await w.environment('stage')
			await w.environment('nodomain', { domain: null })
			await w.environment('older', { checker: '0.8.0' })
			await w.environment('unpublished', { checker: null })
			await w.b.repositories.backups.setSchedule(APP, 'stage', false, 'user:ops')
			const passes = async () => {
				for (let i = 0; i < 4; i++) {
					await w.pass()
					seconds += PASS
				}
			}
			await passes()
			expect(await w.backups()).toMatchObject([{ state: 'succeeded' }])
			for (const env of ['stage', 'nodomain', 'older', 'unpublished']) expect(await w.backups(env)).toEqual([])

			seconds = T0 + BACKUP_INTERVAL_S - 1
			expect(await w.pass()).toMatchObject({ started: 0 })
			seconds = T0 + BACKUP_INTERVAL_S + 1
			await passes()
			expect(await w.backups()).toHaveLength(2)

			// Opting back in makes stage due at once.
			await w.b.repositories.backups.setSchedule(APP, 'stage', true, 'user:ops')
			expect(await w.pass()).toMatchObject({ started: 1 })
		})

		test('one export runs at a time: the next environment starts in the pass that ends the first', async () => {
			const w = await world()
			await w.environment('stage')
			expect(await w.pass()).toMatchObject({ started: 1, unfinished: 1 })
			expect(await w.pass()).toMatchObject({ continued: 1, started: 0 })
			w.exports.end({ state: 'succeeded' })
			expect(await w.pass()).toMatchObject({ continued: 1, succeeded: 1, started: 1, unfinished: 1 })
			expect([...w.exports.jobs.values()].map((job) => job.input.target.env)).toEqual([ENV, 'stage'])
		})

		test('a failed job fails the backup with its code, and the next one waits for the retry interval', async () => {
			const w = await world()
			w.exports.outcome = { state: 'failed', code: 'export_incomplete' }
			await w.pass()
			seconds += PASS
			expect(await w.pass()).toMatchObject({ continued: 1, failed: 1, started: 0 })
			expect(await w.backups()).toMatchObject([{ state: 'failed', error_code: 'export_incomplete' }])
			const [operation] = await w.b.repositories.dataOperations.listForEnvironment(APP, ENV, { limit: 1 })
			expect(operation).toMatchObject({ state: 'failed', error_code: BACKUP_FAILED_CODE })
			expect(await recordedMaintenance(w.b, TARGET)).toBe('open')
			expect(written(w.fake)).toEqual([])

			seconds += BACKUP_RETRY_S - 1
			expect(await w.pass()).toMatchObject({ started: 0 })
			seconds += 1
			expect(await w.pass()).toMatchObject({ started: 1 })
			// Each attempt takes a bookmark of its own time.
			expect(w.fake.begins).toBe(2)
		})

		test('a dump that is not the one the job answered is refused', async () => {
			const w = await world()
			await w.pass()
			w.exports.end({ state: 'succeeded' }, (dump) => ({ ...dump, parts: dump.parts.slice(0, 2) }))
			expect(await w.pass()).toMatchObject({ failed: 1 })
			expect(await w.backups()).toMatchObject([{ state: 'failed', error_code: 'invalid_answer', parts: null }])
		})

		test('another operation takes its place: the backup fails superseded, its job is stopped, and the schedule tries again', async () => {
			const w = await world()
			await w.pass()
			const [running] = await w.backups()
			expect(await startBackup(w.deps, { ...TARGET, actor: 'user:test' })).toEqual({ kind: 'refused', reason: 'operation_running' })
			expect(await startMaintenance(w.deps, { ...TARGET, mode: 'closed', actor: 'user:test' })).toMatchObject({ result: 'succeeded' })
			expect(w.exports.stopped).toEqual([running?.dump_id ?? ''])
			expect(await w.backups()).toMatchObject([{ state: 'failed', error_code: BACKUP_SUPERSEDED_CODE }])
			expect(w.fake.published.get(key(TARGET, 'application'))?.mode).toBe('closed')

			seconds += BACKUP_RETRY_S
			expect(await w.pass()).toMatchObject({ started: 0, skipped: 1 })
			await startMaintenance(w.deps, { ...TARGET, mode: 'open', actor: 'user:test' })
			expect(await w.pass()).toMatchObject({ started: 1 })
		})

		test('suspending the environment ends the backup and stops its job', async () => {
			const w = await world()
			await w.pass()
			const context = {
				repositories: w.b.repositories,
				provider: { ...fakeControlProvider, databaseExports: w.exports.provider },
				auth: allowAllAuth(),
				signal: new AbortController().signal,
				reservedHosts: [],
				maintenance: { lock: w.deps.lock, ops: w.fake },
			}
			expect((await suspendAppEnvUseCase(context, APP, ENV, seconds)).suspendedAt).toBe(seconds)
			expect(w.exports.stopped).toHaveLength(1)
			expect(await w.backups()).toMatchObject([{ state: 'failed', error_code: BACKUP_SUPERSEDED_CODE }])
		})

		test('a running backup is not recovered: a recovery would close the object', async () => {
			const w = await world()
			await w.pass()
			const [backup] = await w.backups()
			for (const resolution of ['resume', 'open'] as const) {
				expect(await startRecovery(w.deps, { ...TARGET, operationId: backup?.operation_id ?? '', resolution, actor: 'user:test' }))
					.toEqual({ kind: 'refused', reason: 'not_recoverable' })
			}
			expect(written(w.fake)).toEqual([])
			w.exports.end({ state: 'succeeded' })
			expect(await w.pass()).toMatchObject({ succeeded: 1 })
		})

		test('a rehearsal carried on by later passes sends the object that serves nothing', async () => {
			const w = await world()
			await w.pass()
			w.exports.end({ state: 'succeeded' })
			let parts = 0
			w.fake.fault = (sent) => sent.op === 'import' && sent.step === 'part' && parts++ % 4 < 3 ? 'lose' : undefined
			let passes = 0
			while ((await w.backups())[0]?.state === 'running' && passes++ < 10) await w.pass()
			expect(passes).toBeGreaterThan(2)
			expect(await w.backups()).toMatchObject([{ state: 'succeeded', rehearsal: 'passed' }])
			expect(written(w.fake)).toEqual([])
		})

		test('a job that cannot be started gives its turn up within minutes', async () => {
			const w = await world()
			await w.environment('staging')
			w.exports.refuses = true
			expect(await w.pass()).toMatchObject({ started: 1, unfinished: 1 })
			seconds = T0 + EXPORT_START_LIMIT_S
			expect(await w.pass()).toMatchObject({ failed: 1, started: 1 })
			const [first, second] = [await w.backups(ENV), await w.backups('staging')]
			expect([...first, ...second].map((backup) => backup.error_code).sort()).toEqual(['export_not_started', null])
		})

		test("a restore that takes a whole pass holds up neither another environment's backup nor its failure report", async () => {
			const w = await world()
			await ingestConfig(w.b)
			await w.environment('stage')
			await w.b.db.prepare('UPDATE app_envs SET created_at = ? WHERE app_id = ?').bind(T0, APP).run()
			await w.restoring('stage')
			let asked = 0
			w.fake.fault = (sent) => {
				if (sent.env === 'prod') return 'down'
				asked++
				seconds += 4 * 60 + 1
				return 'down'
			}
			// The environment is reported once its missing backup is 36 hours old, in the first pass of each hour, so one pass
			// an hour is enough before that; `T0` starts an hour. From then on a pass follows each one that the restore took whole.
			const reported = T0 + BACKUP_INTERVAL_S + BACKUP_FAILING_REPORT_S
			for (let hour = T0; hour < reported; hour += HOUR) {
				seconds = hour
				await w.pass()
			}
			expect(w.events).toEqual([])
			seconds = reported
			asked = 0
			for (const end = reported + 2 * HOUR; seconds < end; seconds += 59) await w.pass()
			expect(asked).toBeGreaterThan(10)
			expect(w.events[0]).toContain('the backups of crm/prod cannot start; it has no good backup')

			w.fake.fault = (sent) => {
				if (sent.env === 'stage') seconds += 4 * 60 + 1
				return sent.env === 'stage' ? 'down' : undefined
			}
			w.exports.outcome = { state: 'succeeded' }
			for (let pass = 0; pass < 4; pass++) await w.pass()
			expect(await w.backups()).toMatchObject([{ state: 'succeeded', rehearsal: 'passed' }])
		})

		test('beside a restore, an environment that hangs does not take the turn of the next one, and the backups send nothing past their share', async () => {
			const w = await world()
			await w.environment('aaa')
			await w.environment('stage')
			await w.restoring('stage')
			w.exports.outcome = { state: 'succeeded' }
			let hung = 0
			let lastSent = 0
			const firstOf = new Map<number, string>()
			w.fake.fault = (sent) => {
				const slot = Math.floor(seconds / PASS)
				if (!firstOf.has(slot)) firstOf.set(slot, sent.env)
				// In a pass that begins with the backups, whose slot is even.
				if (sent.env !== 'stage' && slot % 2 === 0) lastSent = Math.max(lastSent, seconds % PASS)
				if (sent.env === 'aaa') {
					hung++
					seconds += 2 * 60
					return 'down'
				}
				if (sent.env === 'stage') {
					seconds += 4 * 60 + 1
					return 'down'
				}
				if (sent.op === 'import') seconds += 50
				return undefined
			}
			for (let passes = 0; passes < 40 && (await w.backups())[0]?.state !== 'succeeded'; passes++) {
				seconds = (Math.floor(seconds / PASS) + 1) * PASS
				await w.pass()
			}
			expect(await w.backups()).toMatchObject([{ state: 'succeeded', rehearsal: 'passed' }])
			expect(hung).toBeGreaterThan(1)
			// Every other pass is the restore's from its beginning.
			const whole = [...firstOf].filter(([slot]) => slot % 2 === 1).map(([, env]) => env)
			expect(whole.length).toBeGreaterThan(1)
			expect(new Set(whole)).toEqual(new Set(['stage']))
			// A minute of the running backups, whose last request takes 50 seconds, and then the due ones.
			expect(lastSent).toBeLessThan(2 * 60)
		})

		test('beside a restore, a backup whose rehearsal hangs holds up neither another running one nor one that is due', async () => {
			const w = await world()
			w.exports.outcome = { state: 'succeeded' }
			let hung = 0
			w.fake.fault = (sent) => {
				if (sent.env === 'stage') {
					seconds += 4 * 60 + 1
					return 'down'
				}
				if (!('object' in sent) || sent.object !== 'rehearsal') return undefined
				if (sent.env === ENV) {
					hung++
					seconds += 2 * 60
					return 'down'
				}
				seconds += 50
				return undefined
			}
			const next = async () => {
				seconds = (Math.floor(seconds / PASS) + 1) * PASS
				await w.pass()
			}
			// The one that hangs is the oldest, so without the turns it is the first in every pass.
			while (hung === 0) await next()
			for (const env of ['eu', 'us', 'stage']) await w.environment(env)
			await w.restoring('stage')
			const states = async () => [...await w.backups('eu'), ...await w.backups('us')].map((backup) => backup.state)
			for (let passes = 0; passes < 60 && (await states()).filter((state) => state === 'succeeded').length < 2; passes++) await next()
			expect(await states()).toEqual(['succeeded', 'succeeded'])
			expect(await w.backups()).toMatchObject([{ state: 'running' }])
		})

		test('an environment whose backup cannot start is reported hourly, unless a person closed it', async () => {
			const w = await world()
			await ingestConfig(w.b)
			await w.b.db.prepare('UPDATE app_envs SET created_at = ? WHERE app_id = ?').bind(T0, APP).run()
			w.fake.fault = (sent) => sent.op === 'inspect' ? 'down' : undefined
			const reported = T0 + BACKUP_INTERVAL_S + BACKUP_FAILING_REPORT_S
			// Only the first pass of an hour reports, so before the threshold those are enough; `T0` starts an hour.
			for (seconds = T0; seconds < reported; seconds += HOUR) await w.pass()
			expect(w.events).toEqual([])
			for (; seconds < reported + 3 * HOUR; seconds += PASS) await w.pass()
			expect(w.events).toHaveLength(3)
			expect(w.events[0]).toContain('the backups of crm/prod cannot start; it has no good backup')
			expect(await w.backups()).toEqual([])

			w.fake.fault = () => undefined
			await startMaintenance(w.deps, { ...TARGET, mode: 'closed', actor: 'user:test' })
			for (const end = seconds + 2 * HOUR; seconds < end; seconds += HOUR) await w.pass()
			expect(w.events).toHaveLength(3)
		})

		test('neither a deploy that holds the lease nor a backup that runs is reported as one that cannot start', async () => {
			const w = await world()
			await ingestConfig(w.b)
			await w.b.db.prepare('UPDATE app_envs SET created_at = ? WHERE app_id = ?').bind(T0 - 3 * BACKUP_INTERVAL_S, APP).run()
			const lease = await acquireLease(new SqlDeployLocks(w.b.db), runLeaseKey(APP, ENV))
			expect(lease).not.toBeNull()
			expect(await w.pass()).toMatchObject({ started: 0, skipped: 1 })
			await lease?.release()
			expect(w.events).toEqual([])

			await w.pass()
			w.exports.end({ state: 'succeeded' })
			w.fake.fault = (sent) => sent.op === 'import' ? 'down' : undefined
			for (const end = seconds + 2 * 60 * 60; seconds < end; seconds += PASS) await w.pass()
			expect(await w.backups()).toMatchObject([{ state: 'running' }])
			expect(w.events).toEqual([])
		})

		test('a failure from before the backups were turned off is not reported as a failing one', async () => {
			const w = await world()
			await ingestConfig(w.b)
			w.exports.outcome = { state: 'failed', code: 'export_cut' }
			await w.pass()
			await w.pass()
			expect(await w.backups()).toMatchObject([{ state: 'failed' }])
			seconds = T0 + 10 * BACKUP_INTERVAL_S
			await w.pass()
			expect(await w.backups()).toHaveLength(2)
			expect(w.events).toEqual([])
		})

		test('a provider that does not answer leaves the backup running, and it fails overdue in the end', async () => {
			const w = await world()
			w.exports.down = true
			expect(await w.pass()).toMatchObject({ started: 1, unfinished: 1 })
			seconds = T0 + EXPORTED_BACKUP_LIMIT_S - 1
			expect(await w.pass()).toMatchObject({ continued: 1, unfinished: 1 })
			seconds = T0 + EXPORTED_BACKUP_LIMIT_S
			expect(await w.pass()).toMatchObject({ continued: 1, failed: 1 })
			expect(await w.backups()).toMatchObject([{ state: 'failed', error_code: 'overdue' }])
		})

		test('an environment whose backups keep failing is reported to its own Operations, at most hourly, until one succeeds', async () => {
			const w = await world()
			await ingestConfig(w.b)
			w.exports.outcome = { state: 'succeeded' }
			await w.pass()
			await w.pass()
			expect(await w.backups()).toMatchObject([{ state: 'succeeded' }])

			w.exports.outcome = { state: 'failed', code: 'export_incomplete' }
			// One attempt a turn: the pass that starts it, the one that finds it failed, and the next once the retry is due.
			const attempts = async (end: number) => {
				while (seconds < end) {
					await w.pass()
					seconds += PASS
					await w.pass()
					seconds += BACKUP_RETRY_S
				}
			}
			const failing = T0 + BACKUP_INTERVAL_S
			seconds = failing
			await attempts(failing + BACKUP_FAILING_REPORT_S)
			expect(w.events).toEqual([])
			let reported = 0
			for (; seconds < failing + BACKUP_FAILING_REPORT_S + 3 * BACKUP_RETRY_S; seconds += PASS) {
				await w.pass()
				if (reported === 0 && w.events.length > 0) reported = seconds
			}
			// The last good backup is 36 hours old by then, and stays the newest one: no failed attempt left a dump.
			expect(reported - T0).toBeGreaterThanOrEqual(36 * 60 * 60)
			expect(reported - T0).toBeLessThan(38 * 60 * 60)
			const taken = await w.backups()
			expect(taken.filter((backup) => backup.state === 'succeeded').map((backup) => backup.created_at)).toEqual([T0])
			expect(taken.filter((backup) => backup.state === 'failed' && (backup.error_code !== 'export_incomplete' || backup.parts !== null))).toEqual([])
			expect(taken.length).toBeGreaterThan(12)
			expect(w.events.length).toBeGreaterThanOrEqual(2)
			expect(w.events.length).toBeLessThanOrEqual(3)
			expect(w.events[0]).toContain('BackupFailing')
			expect(w.events[0]).toContain(
				`the backups of crm/prod keep failing (export_incomplete); its last good backup is from ${new Date(T0 * 1000).toISOString()}`,
			)

			w.exports.outcome = { state: 'succeeded' }
			await attempts(seconds + 2 * BACKUP_RETRY_S)
			expect((await w.backups())[0]).toMatchObject({ state: 'succeeded' })
			w.events.length = 0
			w.exports.outcome = { state: 'failed', code: 'export_cut' }
			await attempts(seconds + BACKUP_INTERVAL_S + BACKUP_RETRY_S)
			// Only an attempt after a failed one could report the failures from before the success.
			expect((await w.backups()).filter((backup) => backup.error_code === 'export_cut').length).toBeGreaterThanOrEqual(2)
			expect(w.events).toEqual([])
		})
	})
}
