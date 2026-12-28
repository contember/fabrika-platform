// A deploy that brings an application migration the environment's object has not applied runs as one `migrate` data
// operation under the run's lease (ADR-0069 §3, ADR-0070 §8): read-only, the backup, its rehearsal, the deploy, the
// migration request, then open. Against the fake ops environment and a provider double, with the real SQL lease and
// records on SQLite always and on Postgres when FABRIKA_TEST_POSTGRES_URL is set.

import { type BlobStore, type SqlDatabase, SqlDeployLocks, uuidv7 } from '@fabrika/platform'
import type { ControlProvider, ProviderDeployOutcome } from '@fabrika/provider-contract'
import { afterEach, describe, expect, test } from 'bun:test'
import { runBackupSchedule } from '../backups'
import {
	DEPLOY_FAILED_CODE,
	DEPLOY_NOT_STARTED_CODE,
	MIGRATION_FAILED_CODE,
	NO_PROGRESS_CODE,
	type OpsTarget,
	recordedMaintenance,
	REHEARSAL_FAILED_CODE,
	startRecovery,
} from '../data-operations'
import { type ControlRepositories, createControlRepositories } from '../db'
import { runLeaseKey } from '../lease'
import { VaultOpsKeys } from '../ops-key'
import { executeDeploy, type RunDeps } from '../run-lifecycle'
import { VaultSecretResolver } from '../secret-resolver'
import { takeBackup } from './helpers/backup'
import { memoryCommits } from './helpers/commits'
import { healthOnly } from './helpers/contracts'
import { createHarness } from './helpers/harness'
import { fixtureProtect } from './helpers/lock'
import { FakeEnvironments } from './helpers/ops-environments'
import { createPostgres, hasPostgres, skipReason } from './helpers/postgres'
import { providerEnvironment, TEST_PROVIDER_ID } from './helpers/provider'
import { createTestVault } from './helpers/vault'

if (!hasPostgres) console.warn(`migration-phase.test.ts Postgres half ${skipReason}`)

const APP = 'crm'
const ENV = 'prod'
const TARGET: OpsTarget = { appId: APP, env: ENV }
const KEY = runLeaseKey(APP, ENV)
const FIRST = '20261025000000_notes.sql'
const SECOND = '20261026000000_note_tags.sql'
const THIRD = '20261027000000_note_links.sql'
/** A migration that deletes data: it drops the table `FIRST` creates. */
const DROPS = '20261028000000_drop_notes.sql'
const DROPS_AGAIN = '20261029000000_drop_notes_again.sql'
/** The health path of the contract an older release deploys, by which the provider double tells its access apart. */
const OLDER_HEALTH = '/healthz-older'

const vault = await createTestVault()

/** The commit a run deploys: the contract, an older release's when `older`, and these application migrations. */
function tree(migrations: readonly string[], older = false): Record<string, string> {
	const contract = older ? healthOnly(APP).replace("'/healthz'", `'${OLDER_HEALTH}'`) : healthOnly(APP)
	const files: Record<string, string> = { 'fabrika.contract.ts': contract }
	for (const name of migrations) {
		files[`db/migrations/${name}`] = name === DROPS || name === DROPS_AGAIN
			? 'DROP TABLE IF EXISTS t_notes;'
			: `CREATE TABLE t_${name.slice(15, -4)} (id TEXT PRIMARY KEY);`
	}
	return files
}

/** Every request a whole pre-migration backup of three parts sends at generation `g`: the dump and its rehearsal. */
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

/** What the provider double does, and what it saw. */
interface ProviderState {
	serves: boolean
	outcome: ProviderDeployOutcome
	settlement: 'succeeded' | 'failed' | 'running'
	/** The settled run, when failed, stopped before its first migration or deploy. */
	settledUntouched: boolean
	/** Where in the object's requests each deploy happened, the migrations each one deployed, and any backup it was handed. */
	deploys: { at: number; migrations: string[]; backup?: { readonly migrations: readonly string[] } }[]
	reconciles: number
	migrations: string[]
	/** The candidate is an older release, which the provider serves no ops channel at. */
	older: boolean
	/** The release serves the data operations beside the channel; a 0.9.0 prerelease serves only `inspect`. */
	barrier: boolean
	/** The provider refuses the deploy before accepting it. */
	refuses: boolean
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
			const fixture = await createPostgres('migration_phase')
			return { repositories: createControlRepositories(fixture.db), db: fixture.db, close: () => fixture.close() }
		},
	},
]

for (const backend of backends) {
	describe.skipIf(backend.skip)(`the migration phase (${backend.name})`, () => {
		let opened: Backend | null = null

		afterEach(async () => {
			await opened?.close()
			opened = null
		})

		/** `remains` answers what the provider still holds of the environment; without it the provider has no such check. */
		async function open(options: { domain?: string | null; remains?: () => Promise<string | null> } = {}) {
			const b = await backend.open()
			opened = b
			await b.repositories.registry.createApp({ id: APP, repoUrl: 'github.com/acme/crm' })
			await b.repositories.registry.upsertAppEnv(
				providerEnvironment(APP, ENV, { domain: options.domain === undefined ? 'crm.example.com' : options.domain }),
			)
			const locks = new SqlDeployLocks(b.db)
			await fixtureProtect(b.repositories.registry, locks, TARGET, false)
			const fake = new FakeEnvironments()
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
			/** The lease row's holder each time the object or the provider was reached, in order. */
			const holders: (string | null)[] = []
			const holder = async (): Promise<string | null> =>
				(await b.db.prepare('SELECT holder FROM deploy_locks WHERE lock_key = ?').bind(KEY).first<{ holder: string }>())?.holder ?? null
			fake.fault = async () => {
				holders.push(await holder())
				return undefined
			}
			const state: ProviderState = {
				serves: true,
				outcome: { state: 'succeeded' },
				settlement: 'succeeded',
				settledUntouched: false,
				deploys: [],
				reconciles: 0,
				migrations: [FIRST],
				older: false,
				barrier: true,
				refuses: false,
			}
			const provider: ControlProvider = {
				id: TEST_PROVIDER_ID,
				normalizeRegistration: (input) => input,
				source: { binding: 'connection' },
				resolveSource: () => Promise.resolve({ commitSha: 'a'.repeat(40) }),
				opsChannel: (access) => state.serves && !JSON.stringify(access.contract).includes(OLDER_HEALTH),
				...(options.remains === undefined ? {} : {
					environmentRemains: async () => {
						holders.push(await holder())
						return options.remains?.() ?? null
					},
				}),
				dataOperations: (access) => state.serves && state.barrier && !JSON.stringify(access.contract).includes(OLDER_HEALTH),
				deploy: async (input) => {
					holders.push(await holder())
					if (state.refuses) throw new Error('the provider refused the deploy')
					state.deploys.push({
						at: fake.requests().length,
						migrations: [...state.migrations],
						...(input.backupBeforeMigrations === undefined ? {} : { backup: input.backupBeforeMigrations }),
					})
					await input.events.externalId(`${input.runId}-external`)
					// The release now running bundles the deployed migrations; it applies them on a `migrate` request.
					fake.bundled = [...state.migrations]
					return state.outcome
				},
				reconcile: async () => {
					holders.push(await holder())
					state.reconciles++
					return { state: state.settlement, ...(state.settledUntouched ? { untouched: true } : {}) }
				},
			}
			const deps = (): RunDeps => ({
				repositories: b.repositories,
				lock: locks,
				secrets: new VaultSecretResolver({}),
				provider,
				logs: store,
				runLogs: store,
				commits: memoryCommits(tree(state.migrations, state.older)),
				opsKeys: new VaultOpsKeys(b.repositories.opsKeys, () => Promise.resolve(vault)),
				ops: fake,
			})
			const run = async (): Promise<string> => {
				const id = uuidv7()
				await b.repositories.runs.createRun({ id, appId: APP, env: ENV, ref: 'main', trigger: 'manual', actor: 'user:test' })
				return id
			}
			const log = (runId: string): string => logs.get(`runs/${runId}/control.ndjson`) ?? ''
			/** The first deploy publishes `FIRST`, and the object, open, applies it on its cold start. */
			const deployFirst = async (): Promise<void> => {
				const first = await run()
				expect(await executeDeploy(deps(), { runId: first })).toEqual({ runId: first, status: 'succeeded' })
				fake.ledger = [{ bundle: 'app', name: FIRST, checksum: 'a'.repeat(64), appliedAt: '2027-01-14T08:00:00.000Z' }]
				fake.sent.length = 0
				holders.length = 0
			}
			/** The object's requests with each deploy in its place. */
			const timeline = (): string[] => {
				const requests = fake.requests()
				for (const deploy of [...state.deploys].reverse()) requests.splice(deploy.at, 0, 'deploy')
				return requests
			}
			const operations = async () => [...(await b.repositories.dataOperations.listForEnvironment(APP, ENV, { limit: 10 }))]
			const backups = async () => [...(await b.repositories.backups.listForEnvironment(APP, ENV, { limit: 10 }))]
			return { b, fake, state, deps, run, log, holders, deployFirst, timeline, operations, backups }
		}

		test('a deploy with a pending migration runs read-only, backup, verify, deploy, migrate and open under its own lease', async () => {
			const { b, fake, state, deps, run, log, holders, deployFirst, timeline, operations, backups } = await open()
			await deployFirst()
			state.deploys.length = 0
			state.migrations = [FIRST, SECOND]
			const second = await run()
			expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'succeeded' })
			expect(timeline()).toEqual(['inspect', ...backupAndRehearsal(1), 'deploy', 'migrate @1', 'state application open @2'])
			expect(fake.ledger.map((row) => row.name)).toEqual([FIRST, SECOND])
			// One holder, the run's, from the first request to the last: the deploy ran under the operation's lease.
			expect(new Set(holders).size).toBe(1)
			expect(holders[0]).not.toBeNull()
			const [operation] = await operations()
			expect(operation).toMatchObject({
				kind: 'migrate',
				state: 'succeeded',
				step: 'open',
				target_mode: 'open',
				generation: 2,
				run_id: second,
				actor: 'user:test',
			})
			const [backup] = await backups()
			expect(backup).toMatchObject({ operation_id: operation?.id, pre_migration: 1, state: 'succeeded', rehearsal: 'passed' })
			expect(await recordedMaintenance(b, TARGET)).toBe('open')
			expect((await b.repositories.runs.getRun(second))?.status).toBe('succeeded')
			expect(log(second)).toContain('1 application migration the environment has not applied')
			expect(log(second)).toContain(`data operation ${operation?.id} succeeded`)
			// The lease is released once the run settled.
			expect(await b.db.prepare('SELECT holder FROM deploy_locks WHERE lock_key = ?').bind(KEY).first()).toBeNull()
		})

		test("a migration's backup is rehearsed although a daily backup's rehearsal just passed", async () => {
			const { b, fake, state, deps, run, deployFirst, backups } = await open()
			await deployFirst()
			const daily = { repositories: b.repositories, lock: new SqlDeployLocks(b.db), ops: fake, provider: deps().provider }
			expect(await takeBackup(daily, { ...TARGET, actor: 'schedule' })).toMatchObject({ result: 'succeeded' })
			const [basis] = await backups()
			expect(basis).toMatchObject({ pre_migration: 0, rehearsal: 'passed' })
			fake.sent.length = 0
			state.deploys.length = 0
			state.migrations = [FIRST, SECOND]
			const second = await run()
			expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'succeeded' })
			expect(fake.requests().filter((request) => request.startsWith('import'))).toHaveLength(8)
			const [migration] = await backups()
			expect(migration).toMatchObject({ pre_migration: 1, rehearsal: 'passed', rehearsal_basis: null })
		})

		test('a failed rehearsal reopens the object and fails the run without deploying', async () => {
			const { b, fake, state, deps, run, log, deployFirst, timeline, operations, backups } = await open()
			await deployFirst()
			state.deploys.length = 0
			state.migrations = [FIRST, SECOND]
			fake.fault = (sent) => sent.op === 'import' && sent.step === 'verify' ? { refused: 'verify_mismatch', table: 't1' } : undefined
			const second = await run()
			expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'failed' })
			expect(state.deploys).toEqual([])
			expect(timeline().slice(-2)).toEqual(['import verify @1', 'state application open @2'])
			const [operation] = await operations()
			expect(operation).toMatchObject({ kind: 'migrate', state: 'failed', error_code: REHEARSAL_FAILED_CODE, step: 'open', generation: 2 })
			expect(await backups()).toMatchObject([{ pre_migration: 1, state: 'failed', rehearsal: 'failed', rehearsal_code: 'verify_mismatch' }])
			expect(await recordedMaintenance(b, TARGET)).toBe('open')
			expect(fake.ledger.map((row) => row.name)).toEqual([FIRST])
			expect(log(second)).toContain(`deploy not started: data operation ${operation?.id} failed at open (${REHEARSAL_FAILED_CODE})`)
		})

		test('a deploy the provider leaves running is settled under the same lease before the migration request', async () => {
			const { b, fake, state, deps, run, holders, deployFirst, timeline, operations } = await open()
			await deployFirst()
			state.deploys.length = 0
			state.migrations = [FIRST, SECOND]
			state.outcome = { state: 'running' }
			const second = await run()
			expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'succeeded' })
			expect(state.reconciles).toBe(1)
			expect(timeline().slice(-3)).toEqual(['deploy', 'migrate @1', 'state application open @2'])
			expect(new Set(holders).size).toBe(1)
			expect(await operations()).toMatchObject([{ kind: 'migrate', state: 'succeeded', run_id: second }])
			expect((await b.repositories.runs.getRun(second))?.status).toBe('succeeded')
			expect(fake.ledger.map((row) => row.name)).toEqual([FIRST, SECOND])
		})

		test('a failed deploy leaves the object read-only and the operation failed, for an operator to recover', async () => {
			const { b, state, deps, run, deployFirst, timeline, operations } = await open()
			await deployFirst()
			state.deploys.length = 0
			state.migrations = [FIRST, SECOND]
			state.outcome = { state: 'failed' }
			const second = await run()
			expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'failed' })
			expect(timeline().at(-1)).toBe('deploy')
			expect(await operations()).toMatchObject([{ state: 'failed', error_code: DEPLOY_FAILED_CODE, step: 'deploy', target_mode: 'read-only' }])
			expect(await recordedMaintenance(b, TARGET)).toBe('unsettled')
		})

		test('a deploy that failed before it changed anything (a failed provision) opens the object again', async () => {
			const { b, state, deps, run, log, deployFirst, timeline, operations } = await open()
			await deployFirst()
			state.deploys.length = 0
			state.migrations = [FIRST, SECOND]
			state.outcome = { state: 'failed', untouched: true }
			const second = await run()
			expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'failed' })
			expect(timeline().slice(-2)).toEqual(['deploy', 'state application open @2'])
			const [operation] = await operations()
			expect(operation).toMatchObject({ state: 'failed', error_code: DEPLOY_NOT_STARTED_CODE, step: 'open', target_mode: 'open' })
			expect(await recordedMaintenance(b, TARGET)).toBe('open')
			expect((await b.repositories.runs.getRun(second))?.failure_cause).toBe('untouched')
			expect(log(second)).toContain(`data operation ${operation?.id} failed at open (${DEPLOY_NOT_STARTED_CODE})`)
		})

		test('a deploy settled later as failed before it changed anything opens the object again', async () => {
			const { b, state, deps, run, deployFirst, operations } = await open()
			await deployFirst()
			state.deploys.length = 0
			state.migrations = [FIRST, SECOND]
			state.outcome = { state: 'running' }
			state.settlement = 'failed'
			state.settledUntouched = true
			const second = await run()
			expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'failed' })
			expect(state.reconciles).toBe(1)
			expect(await operations()).toMatchObject([{ state: 'failed', error_code: DEPLOY_NOT_STARTED_CODE, target_mode: 'open' }])
			expect(await recordedMaintenance(b, TARGET)).toBe('open')
		})

		test('a migration whose boot fails leaves the object read-only and the operation failed', async () => {
			const { b, fake, state, deps, run, log, deployFirst, operations } = await open()
			await deployFirst()
			state.migrations = [FIRST, SECOND]
			fake.bootFails = true
			const second = await run()
			// The version went live, so the run succeeded; the operation says the migration did not.
			expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'succeeded' })
			const [operation] = await operations()
			expect(operation).toMatchObject({ state: 'failed', error_code: MIGRATION_FAILED_CODE, step: 'migrate', target_mode: 'read-only' })
			expect(fake.requests().slice(-4)).toEqual(['migrate @1', 'migrate @1', 'migrate @1', 'inspect'])
			expect(await recordedMaintenance(b, TARGET)).toBe('unsettled')
			expect(log(second)).toContain(`data operation ${operation?.id} failed at migrate (${MIGRATION_FAILED_CODE})`)
		})

		test('the maintenance pass takes over a migration its run no longer drives, and leaves one whose lease is held', async () => {
			const { b, fake, state, deps, run, deployFirst, operations } = await open()
			await deployFirst()
			state.migrations = [FIRST, SECOND]
			fake.fault = (sent) => sent.op === 'migrate' ? 'down' : undefined
			const second = await run()
			expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'succeeded' })
			const [stuck] = await operations()
			expect(stuck).toMatchObject({ kind: 'migrate', state: 'running', step: 'migrate', generation: 1 })
			fake.fault = () => undefined
			fake.sent.length = 0
			const locks = new SqlDeployLocks(b.db)
			const pass = () => runBackupSchedule({ repositories: b.repositories, lock: locks, ops: fake, provider: deps().provider })
			// The lease's holder is whoever still drives the migration: the pass sends it nothing.
			expect(await locks.acquire(KEY, 'run-invocation', 60_000)).toBe(true)
			expect(await pass()).toMatchObject({ resumed: 1, succeeded: 0 })
			expect(fake.requests()).toEqual([])
			expect(await operations()).toMatchObject([{ id: stuck?.id, state: 'running', step: 'migrate' }])
			// A free lease means its holder died: the pass fences above it, migrates and opens.
			await locks.release(KEY, 'run-invocation')
			expect(await pass()).toMatchObject({ resumed: 1, succeeded: 1 })
			expect(fake.requests()).toEqual(['state application read-only @2', 'migrate @2', 'state application open @3'])
			expect(fake.ledger.map((row) => row.name)).toEqual([FIRST, SECOND])
			expect(await recordedMaintenance(b, TARGET)).toBe('open')
		})

		test('a migrate answer from the version the deploy replaced is no success: the next pass migrates under the new one', async () => {
			const { b, fake, state, deps, run, deployFirst, operations } = await open()
			await deployFirst()
			state.migrations = [FIRST, SECOND]
			// Cloudflare updates an active object deferred: the replaced version, which bundles FIRST only, answers `migrate`.
			fake.fault = (sent) => {
				if (sent.op === 'migrate') fake.bundled = [FIRST]
				return undefined
			}
			const second = await run()
			expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'succeeded' })
			const [waiting] = await operations()
			expect(waiting).toMatchObject({ kind: 'migrate', state: 'running', step: 'migrate', target_mode: 'read-only' })
			expect(fake.ledger.map((row) => row.name)).toEqual([FIRST])
			expect(await recordedMaintenance(b, TARGET)).not.toBe('open')
			// The deployed version took over: the next maintenance pass migrates under it and opens.
			fake.fault = () => undefined
			fake.bundled = [FIRST, SECOND]
			fake.sent.length = 0
			const pass = () => runBackupSchedule({ repositories: b.repositories, lock: new SqlDeployLocks(b.db), ops: fake, provider: deps().provider })
			expect(await pass()).toMatchObject({ resumed: 1, succeeded: 1 })
			expect(fake.ledger.map((row) => row.name)).toEqual([FIRST, SECOND])
			expect(await b.repositories.dataOperations.get(waiting?.id ?? '')).toMatchObject({ state: 'succeeded', step: 'open' })
			expect(await recordedMaintenance(b, TARGET)).toBe('open')
		})

		test('a migration left without an answer resumes through a recovery at a fenced generation', async () => {
			const { b, fake, state, deps, run, log, deployFirst, operations } = await open()
			await deployFirst()
			state.migrations = [FIRST, SECOND]
			fake.fault = (sent) => sent.op === 'migrate' ? 'down' : undefined
			const second = await run()
			expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'succeeded' })
			const [stuck] = await operations()
			expect(stuck).toMatchObject({ kind: 'migrate', state: 'running', step: 'migrate', target_mode: 'read-only', generation: 1 })
			expect(log(second)).toContain(`data operation ${stuck?.id} stopped at migrate without an answer`)
			expect(await recordedMaintenance(b, TARGET)).toBe('unsettled')
			fake.fault = () => undefined
			fake.sent.length = 0
			const recovery = await startRecovery(
				{ repositories: b.repositories, lock: new SqlDeployLocks(b.db), ops: fake },
				{ ...TARGET, operationId: stuck?.id ?? '', resolution: 'resume', actor: 'user:ops' },
			)
			expect(recovery).toMatchObject({ kind: 'driven', result: 'succeeded' })
			// The recovery fences in `closed`, the resumed migration fences in `read-only` above it, migrates there and opens.
			expect(fake.requests()).toEqual([
				'inspect',
				'state application closed @2',
				'state application read-only @3',
				'migrate @3',
				'state application open @4',
			])
			expect(fake.ledger.map((row) => row.name)).toEqual([FIRST, SECOND])
			expect(await b.repositories.dataOperations.get(stuck?.id ?? '')).toMatchObject({ state: 'succeeded', step: 'open', generation: 4 })
			expect(await recordedMaintenance(b, TARGET)).toBe('open')
		})

		for (const step of ['backup', 'verify'] as const) {
			test(`a migration whose ${step} step is never answered is opened past after twelve passes, and the next deploy migrates`, async () => {
				const { b, fake, state, deps, run, deployFirst, operations } = await open()
				await deployFirst()
				state.deploys.length = 0
				state.migrations = [FIRST, SECOND]
				fake.fault = (sent) =>
					(step === 'backup' ? sent.op === 'export' && sent.step === 'part' : sent.op === 'import' && sent.step === 'verify') ? 'down' : undefined
				const second = await run()
				// Its deploy failed already, so a backup finished later would start none.
				expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'failed' })
				const [stuck] = await operations()
				expect(stuck).toMatchObject({ kind: 'migrate', state: 'running', step })
				const pass = () => runBackupSchedule({ repositories: b.repositories, lock: new SqlDeployLocks(b.db), ops: fake, provider: deps().provider })
				for (let passes = 1; passes <= 12; passes++) {
					await pass()
					expect(await operations()).toMatchObject([{ id: stuck?.id, state: 'running', step, stalled_passes: passes }])
				}
				expect(await recordedMaintenance(b, TARGET)).toBe('unsettled')
				await pass()
				expect(await operations()).toMatchObject([
					{ kind: 'recovery', state: 'succeeded', actor: 'schedule', target_mode: 'open' },
					{ id: stuck?.id, state: 'failed', error_code: NO_PROGRESS_CODE },
				])
				expect(state.deploys).toEqual([])
				expect(fake.ledger.map((row) => row.name)).toEqual([FIRST])
				expect(await recordedMaintenance(b, TARGET)).toBe('open')
				fake.fault = () => undefined
				const third = await run()
				expect(await executeDeploy(deps(), { runId: third })).toEqual({ runId: third, status: 'succeeded' })
				expect(fake.ledger.map((row) => row.name)).toEqual([FIRST, SECOND])
			})
		}

		test('a migration past its backup is not counted, however long its new version does not answer', async () => {
			const { b, fake, state, deps, run, deployFirst, operations } = await open()
			await deployFirst()
			state.migrations = [FIRST, SECOND]
			fake.fault = (sent) => sent.op === 'migrate' ? 'down' : undefined
			await executeDeploy(deps(), { runId: await run() })
			const pass = () => runBackupSchedule({ repositories: b.repositories, lock: new SqlDeployLocks(b.db), ops: fake, provider: deps().provider })
			for (let passes = 0; passes < 14; passes++) await pass()
			expect(await operations()).toMatchObject([{ kind: 'migrate', state: 'running', step: 'migrate', stalled_passes: 0 }])
		})

		test('no pending migration, an older release or no domain: a plain deploy as before', async () => {
			const { b, fake, state, deps, run, deployFirst, operations } = await open()
			await deployFirst()
			// Every migration of the candidate is in the ledger.
			const same = await run()
			expect(await executeDeploy(deps(), { runId: same })).toEqual({ runId: same, status: 'succeeded' })
			expect(fake.requests()).toEqual(['inspect'])
			// An older release, of the candidate or of the version before it, is never inspected.
			fake.sent.length = 0
			state.migrations = [FIRST, SECOND]
			state.serves = false
			const older = await run()
			expect(await executeDeploy(deps(), { runId: older })).toEqual({ runId: older, status: 'succeeded' })
			expect(fake.requests()).toEqual([])
			expect(await operations()).toEqual([])
			expect(await recordedMaintenance(b, TARGET)).toBe('open')
		})

		test('the first deploy at a gated release is plain: the version before it served no ops channel', async () => {
			const { fake, state, deps, run, operations } = await open()
			state.migrations = [FIRST, SECOND]
			const first = await run()
			expect(await executeDeploy(deps(), { runId: first })).toEqual({ runId: first, status: 'succeeded' })
			expect(fake.requests()).toEqual([])
			expect(await operations()).toEqual([])
		})

		test('a release served the channel without the barrier deploys its migrations plain, and its pin raise guards only the deploy after it', async () => {
			const { fake, state, deps, run, deployFirst, timeline, operations } = await open()
			// A 0.9.0 prerelease answers `inspect` and refuses `state` and `migrate`: no deploy may need them.
			state.barrier = false
			await deployFirst()
			state.migrations = [FIRST, SECOND]
			const pending = await run()
			expect(await executeDeploy(deps(), { runId: pending })).toEqual({ runId: pending, status: 'succeeded' })
			expect(fake.requests()).toEqual([])
			expect(await operations()).toEqual([])
			// The pin raise itself is plain: the version it replaces held no barrier.
			state.barrier = true
			state.migrations = [FIRST, SECOND, '20261027000000_note_flags.sql']
			const raised = await run()
			expect(await executeDeploy(deps(), { runId: raised })).toEqual({ runId: raised, status: 'succeeded' })
			expect(fake.requests()).toEqual([])
			fake.ledger = state.migrations.map((name) => ({ bundle: 'app', name, checksum: 'a'.repeat(64), appliedAt: '2027-01-14T08:00:00.000Z' }))
			state.migrations = [...state.migrations, '20261028000000_note_pins.sql']
			state.deploys.length = 0
			const guarded = await run()
			expect(await executeDeploy(deps(), { runId: guarded })).toEqual({ runId: guarded, status: 'succeeded' })
			expect(timeline()).toEqual(['inspect', ...backupAndRehearsal(1), 'deploy', 'migrate @1', 'state application open @2'])
			expect(await operations()).toMatchObject([{ kind: 'migrate', state: 'succeeded', run_id: guarded }])
		})

		test('an environment without a domain deploys plain', async () => {
			const { fake, state, deps, run, operations } = await open({ domain: null })
			const first = await run()
			expect(await executeDeploy(deps(), { runId: first })).toEqual({ runId: first, status: 'succeeded' })
			state.migrations = [FIRST, SECOND]
			const second = await run()
			expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'succeeded' })
			expect(fake.requests()).toEqual([])
			expect(state.deploys).toHaveLength(2)
			expect(await operations()).toEqual([])
		})

		test('a downgrade that published and then failed before the provider leaves the next migrating deploy guarded', async () => {
			const { b, fake, state, deps, run, deployFirst, timeline, operations } = await open()
			await deployFirst()
			// The older release's snapshot is published, but no provider accepted it: the object still runs the gated one.
			state.older = true
			state.refuses = true
			const downgrade = await run()
			expect(await executeDeploy(deps(), { runId: downgrade })).toEqual({ runId: downgrade, status: 'failed' })
			expect(fake.requests()).toEqual([])
			const published = await b.repositories.registry.getAppEnv(APP, ENV)
			expect(published?.published_run_id).toBe(downgrade)
			expect(published?.published_snapshot_json).toContain(OLDER_HEALTH)
			state.older = false
			state.refuses = false
			state.deploys.length = 0
			state.migrations = [FIRST, SECOND]
			const upgrade = await run()
			expect(await executeDeploy(deps(), { runId: upgrade })).toEqual({ runId: upgrade, status: 'succeeded' })
			expect(timeline()).toEqual(['inspect', ...backupAndRehearsal(1), 'deploy', 'migrate @1', 'state application open @2'])
			expect(await operations()).toMatchObject([{ kind: 'migrate', state: 'succeeded', run_id: upgrade }])
		})

		test('a domain added to a gated environment: the next migrating deploy is plain and installs the channel, the one after is guarded', async () => {
			const { b, fake, state, deps, run, timeline, operations } = await open({ domain: null })
			const first = await run()
			expect(await executeDeploy(deps(), { runId: first })).toEqual({ runId: first, status: 'succeeded' })
			await b.db.prepare('UPDATE app_envs SET domain = ? WHERE app_id = ? AND env = ?').bind('crm.example.com', APP, ENV).run()
			// The running version has no channel to answer `inspect`: the deploy is plain, and the object migrates on boot.
			state.migrations = [FIRST, SECOND]
			const plain = await run()
			expect(await executeDeploy(deps(), { runId: plain })).toEqual({ runId: plain, status: 'succeeded' })
			expect(fake.requests()).toEqual([])
			expect(await operations()).toEqual([])
			fake.ledger = [FIRST, SECOND].map((name) => ({ bundle: 'app', name, checksum: 'a'.repeat(64), appliedAt: '2027-01-14T08:00:00.000Z' }))
			state.deploys.length = 0
			state.migrations = [FIRST, SECOND, THIRD]
			const guarded = await run()
			expect(await executeDeploy(deps(), { runId: guarded })).toEqual({ runId: guarded, status: 'succeeded' })
			expect(timeline()).toEqual(['inspect', ...backupAndRehearsal(1), 'deploy', 'migrate @1', 'state application open @2'])
			expect(fake.ledger.map((row) => row.name)).toEqual([FIRST, SECOND, THIRD])
		})

		test('a migration that deletes data runs behind the barrier: backed up by the migration phase, never handed to the provider', async () => {
			const { state, deps, run, deployFirst, timeline, operations } = await open()
			await deployFirst()
			state.deploys.length = 0
			state.migrations = [FIRST, DROPS]
			const drops = await run()
			expect(await executeDeploy(deps(), { runId: drops })).toEqual({ runId: drops, status: 'succeeded' })
			expect(timeline()).toEqual(['inspect', ...backupAndRehearsal(1), 'deploy', 'migrate @1', 'state application open @2'])
			expect(state.deploys.map((deploy) => deploy.backup)).toEqual([undefined])
			expect(await operations()).toMatchObject([{ kind: 'migrate', state: 'succeeded', run_id: drops }])
		})

		/** Deploys a migration that deletes data, and expects the run refused before any deploy, saying why and what to do. */
		async function refusedDrop(env: Awaited<ReturnType<typeof open>>, cause: string): Promise<void> {
			const { fake, state, deps, run, log, operations } = env
			state.deploys.length = 0
			state.migrations = [FIRST, DROPS]
			const drops = await run()
			expect(await executeDeploy(deps(), { runId: drops })).toEqual({ runId: drops, status: 'failed' })
			expect(state.deploys).toEqual([])
			expect(fake.requests()).toEqual([])
			expect(await operations()).toEqual([])
			expect(log(drops)).toContain(
				`\`${DROPS}\` may change stored data, and Control backs up this environment before a migration only once the version running holds the backup barrier: ${cause}`,
			)
		}

		/** The refusal of a first deploy that installs the barrier, up to why the environment may hold data. */
		const FIRST_BARRIER_CAUSE = 'the version running does not hold it yet, which is expected on the first deploy that installs it '
			+ '(a new environment, a pin raise or a new domain), so no restore point can be kept. '
			+ 'Deploy in two steps: 1. deploy a version without that migration, which installs the barrier; '
			+ '2. deploy the version with it, which Control migrates only behind a restore point. '
			+ 'Only an environment the provider confirms is empty (no Worker and no storage of it) needs no restore point: '

		test('a first deploy of an environment the provider confirms is empty runs a migration that deletes data in one deploy, and the next one is guarded', async () => {
			const { fake, state, deps, run, log, holders, timeline, operations } = await open({ remains: () => Promise.resolve(null) })
			state.migrations = [FIRST, DROPS]
			const first = await run()
			expect(await executeDeploy(deps(), { runId: first })).toEqual({ runId: first, status: 'succeeded' })
			expect(state.deploys).toEqual([{ at: 0, migrations: [FIRST, DROPS] }])
			expect(await operations()).toEqual([])
			expect(log(first)).toContain(`\`${DROPS}\` may change stored data and runs without a restore point`)
			// The provider was asked under the run's lease, which the deploy then ran under.
			expect(holders).toHaveLength(2)
			expect(holders[0]).not.toBeNull()
			expect(new Set(holders).size).toBe(1)
			fake.ledger = [FIRST, DROPS].map((name) => ({ bundle: 'app', name, checksum: 'a'.repeat(64), appliedAt: '2027-01-14T08:00:00.000Z' }))
			state.deploys.length = 0
			state.migrations = [FIRST, DROPS, DROPS_AGAIN]
			const second = await run()
			expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'succeeded' })
			expect(timeline()).toEqual(['inspect', ...backupAndRehearsal(1), 'deploy', 'migrate @1', 'state application open @2'])
			expect(await operations()).toMatchObject([{ kind: 'migrate', state: 'succeeded', run_id: second }])
		})

		test('an empty environment without a domain needs no restore point either', async () => {
			const { state, deps, run } = await open({ domain: null, remains: () => Promise.resolve(null) })
			state.migrations = [FIRST, DROPS]
			const first = await run()
			expect(await executeDeploy(deps(), { runId: first })).toEqual({ runId: first, status: 'succeeded' })
			expect(state.deploys).toHaveLength(1)
		})

		test('an application registered again under an id whose Worker exists is refused, although Control knows no run of it', async () => {
			let remains: string | null = null
			const env = await open({ remains: () => Promise.resolve(remains) })
			await env.deployFirst()
			// Deleting the application deletes its runs in Control and leaves its Worker at the provider.
			remains = 'the Worker `prod-crm`'
			await env.b.db.prepare('DELETE FROM apps WHERE id = ?').bind(APP).run()
			await env.b.repositories.registry.createApp({ id: APP, repoUrl: 'github.com/acme/crm' })
			await env.b.repositories.registry.upsertAppEnv(providerEnvironment(APP, ENV, { domain: 'crm.example.com' }))
			await fixtureProtect(env.b.repositories.registry, new SqlDeployLocks(env.b.db), TARGET, false)
			expect(await env.b.repositories.runs.getLatestDeployedRun(TARGET)).toBeNull()
			await refusedDrop(env, `${FIRST_BARRIER_CAUSE}it still holds the Worker \`prod-crm\``)
		})

		test('storage the provider still holds without a Worker is refused', async () => {
			await refusedDrop(
				await open({ remains: () => Promise.resolve('the R2 bucket `prod-crm-files`') }),
				`${FIRST_BARRIER_CAUSE}it still holds the R2 bucket \`prod-crm-files\``,
			)
		})

		test('a provider that fails to say what it holds is refused', async () => {
			await refusedDrop(
				await open({ remains: () => Promise.reject(new Error('cloudflare: listing the queues failed: 10000 Authentication error')) }),
				`${FIRST_BARRIER_CAUSE}the provider could not tell (cloudflare: listing the queues failed: 10000 Authentication error)`,
			)
		})

		test('a provider that ignores its signal and never answers is refused once its time is up', async () => {
			const env = await open({ remains: () => new Promise(() => {}) })
			const deps = (): RunDeps => ({ ...env.deps(), environmentRemainsTimeoutMs: 20 })
			await refusedDrop({ ...env, deps }, `${FIRST_BARRIER_CAUSE}the provider could not tell (no answer within 20 ms)`)
		})

		test('a provider without the check is refused', async () => {
			await refusedDrop(await open(), `${FIRST_BARRIER_CAUSE}this provider cannot confirm it`)
		})

		test('an environment a deploy succeeded in is refused without asking the provider', async () => {
			const env = await open({ domain: null, remains: () => Promise.resolve(null) })
			await env.deployFirst()
			await env.b.db.prepare('UPDATE app_envs SET domain = ? WHERE app_id = ? AND env = ?').bind('crm.example.com', APP, ENV).run()
			const deployed = await env.b.repositories.runs.getLatestDeployedRun(TARGET)
			// As a run that succeeded before runs recorded the barrier.
			await env.b.db.prepare('UPDATE runs SET migration_barrier = NULL WHERE id = ?').bind(deployed?.id ?? '').run()
			await refusedDrop(env, `${FIRST_BARRIER_CAUSE}run ${deployed?.id} already deployed it`)
			expect(env.holders).toEqual([])
		})

		test('a migration that deletes data at a release without the barrier is refused, and the run names the pin raise', async () => {
			const env = await open()
			env.state.barrier = false
			await env.deployFirst()
			await refusedDrop(
				env,
				"the application's framework release does not hold the barrier. Raise its @fabrika/app pin to a release that does, deploy once without that migration, then deploy it",
			)
		})

		test('a migration that deletes data on an environment without a domain is refused, and the run names the domain', async () => {
			await refusedDrop(await open({ domain: null }), 'the environment has no domain. Give it one, deploy once without that migration, then deploy it')
		})

		test('an installed channel whose object does not answer inspect gets no unguarded deploy, and the run says why', async () => {
			const { b, fake, state, deps, run, log, deployFirst, operations } = await open()
			await deployFirst()
			state.deploys.length = 0
			state.migrations = [FIRST, SECOND]
			fake.fault = (sent) => sent.op === 'inspect' ? 'down' : undefined
			const second = await run()
			expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'failed' })
			expect(state.deploys).toEqual([])
			expect(await operations()).toEqual([])
			expect(await recordedMaintenance(b, TARGET)).toBe('open')
			expect(log(second)).toContain('cannot tell whether a migration is pending (unreachable)')
		})
	})
}
