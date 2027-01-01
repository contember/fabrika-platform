// A deploy whose candidate records the migration bookmark migrates without a read-only window (ADR-0069 §3): the
// operation's own deploy, then `migrate` at the published generation until the new version answers, and on its failure
// the rollback deploy of the last succeeded commit, or `closed` for an operator. Against the fake ops environment and a
// provider double that deploys each commit's migrations, with the real SQL lease and records on SQLite always and on
// Postgres when FABRIKA_TEST_POSTGRES_URL is set.

import { type OpsDataRefusalReason, type OpsMigrationFailureReason, sha256Hex } from '@fabrika/auth-core'
import { type BlobStore, type SqlDatabase, SqlDeployLocks, uuidv7 } from '@fabrika/platform'
import {
	abortableWait,
	APPLICATION_CODE_UPDATE_DELAY_S,
	type ControlProvider,
	type ProviderDeployOutcome,
	ProviderInvocationAbort,
} from '@fabrika/provider-contract'
import { afterEach, describe, expect, onTestFinished, spyOn, test } from 'bun:test'
import { RELATION_ACTIONS_SINCE } from '../approval/floors'
import { runBackupSchedule } from '../backups'
import {
	advanceDataOperation,
	type DataOperationDeps,
	DEPLOY_FAILED_CODE,
	DEPLOY_NOT_STARTED_CODE,
	MIGRATION_FAILED_CODE,
	MIGRATION_REVERTED_CODE,
	MIGRATION_UNCONFIRMED_CODE,
	NEW_VERSION_DEADLINE_S,
	newVersionDeadlineSeconds,
	NOT_REWOUND_CODE,
	type OpsTarget,
	recordedMaintenance,
	recoveryTarget,
	REPLACED_VERSION_DEADLINE_S,
	REWIND_FAILED_CODE,
	REWIND_UNRESOLVED_CODE,
	REWOUND_BEFORE_ROLLBACK_CODE,
	ROLLBACK_FAILED_CODE,
	startMaintenance,
	startRecovery,
	toDataOperationDto,
} from '../data-operations'
import { type ControlRepositories, createControlRepositories } from '../db'
import type { RunTrigger } from '../db/runs'
import type { CommitSource } from '../github/source/commit-files'
import type { IamSchemaPort } from '../iam-schema'
import type { LeaseClock } from '../lease'
import { runLeaseKey } from '../lease'
import { VaultOpsKeys } from '../ops-key'
import { reconcileProviderRuns } from '../provider-reconcile'
import { executeDeploy, operationDeploys, type RunDeps } from '../run-lifecycle'
import { VaultSecretResolver } from '../secret-resolver'
import type { WorkloadCredentialsPort } from '../workload-credentials'
import { frameworkLockfile, memoryCommits } from './helpers/commits'
import { healthOnly } from './helpers/contracts'
import { createHarness } from './helpers/harness'
import { fixtureProtect, fixtureRuns } from './helpers/lock'
import { FakeEnvironments, type Sent } from './helpers/ops-environments'
import { createPostgres, hasPostgres, skipReason } from './helpers/postgres'
import { providerEnvironment, TEST_PROVIDER_ID } from './helpers/provider'
import { createTestVault } from './helpers/vault'

if (!hasPostgres) console.warn(`migrating-deploy.test.ts Postgres half ${skipReason}`)

const APP = 'crm'
const ENV = 'prod'
const TARGET: OpsTarget = { appId: APP, env: ENV }
const KEY = runLeaseKey(APP, ENV)
const FIRST = '20261025000000_notes.sql'
const SECOND = '20261026000000_note_tags.sql'
/** A migration that deletes data: it drops the table `FIRST` creates. */
const DROPS = '20261028000000_drop_notes.sql'
/** The pause between two `migrate` requests while the old version answers (`NEW_VERSION_POLL_MS`). */
const POLL_MS = 10_000
/** How many `migrate` requests one wait sends before its deadline: one at once, then one per poll until it passes. */
const ASKS_TO_DEADLINE = (NEW_VERSION_DEADLINE_S * 1000) / POLL_MS + 1
/** The object's requests of an in-place rewind that restores at its first `arm`, at generation `generation`. */
const REWOUND_AT = (generation: number): string[] => [
	`state application inspect @${generation}`,
	`restore application prepare @${generation}`,
	`restore application arm @${generation}`,
	'restore application verify',
]
/** The id of the migration record a failed migrating boot answers with, in the fake. */
const RECORD_ID = '0192c4a0-0000-7000-8000-00000000f00d'
/** The object's refusals of an in-place rewind (ADR-0070 §9), each answered before it changes anything. */
const REWIND_REFUSALS: readonly OpsDataRefusalReason[] = ['not_rewindable', 'version_changed', 'wrong_target', 'serving_object', 'wrong_mode']

const vault = await createTestVault()

/** The text of an application migration file, as the commit holds it. */
const migrationText = (name: string): string => name === DROPS ? 'DROP TABLE t_notes;' : `CREATE TABLE t_${name.slice(15, -4)} (id TEXT PRIMARY KEY);`

/** A contract with a page anyone opens: removing it narrows, bringing it back widens (the `public` category). */
const WITH_SITE = `import { defineContract } from '@fabrika/app/contract'

export const contract = defineContract({ app: '${APP}', dimensions: {}, actions: {}, roles: {} }, (c) => ({
	health: c.health('/healthz'),
	site: c.spa('/site', { dir: 'dist/site', access: { public: true } }),
}))
`

/** A job that reads mail, whose action a grant may name, or which is held through a relation only (ADR-0103). */
const withMail = (held: 'relation' | null): string =>
	`import { defineContract } from '@fabrika/app/contract'

export const contract = defineContract({
	app: '${APP}',
	dimensions: {},
	actions: { 'mail.read': ${held === null ? "'Read mail'" : "{ label: 'Read mail', held: 'relation' }"} },
	roles: {},
}, (c) => ({
	health: c.health('/healthz'),
	jobs: { sync: c.cron('0 3 * * *', { actions: ['mail.read'] }) },
}))
`

/** The commit a run deploys: the contract and these application migrations. */
function tree(migrations: readonly string[], contract: string): Record<string, string> {
	const files: Record<string, string> = { 'fabrika.contract.ts': contract }
	// Such a contract publishes only for an application pinned to a framework that enforces it.
	if (contract === withMail('relation')) files['bun.lock'] = frameworkLockfile(RELATION_ACTIONS_SINCE.text)
	for (const name of migrations) files[`db/migrations/${name}`] = migrationText(name)
	return files
}

/** What the provider double does, and what it saw. */
interface ProviderState {
	/** The candidate's migrations: a run that resolves no recorded commit deploys these. */
	migrations: string[]
	/** The candidate's release records the migration bookmark. */
	bookmark: boolean
	/** Why the candidate's migrating boot fails, if it does. */
	failure: OpsMigrationFailureReason | null
	/** How many `migrate` requests the replaced version still answers after the candidate's deploy, and after a rollback's. */
	previousAnswers: number
	rollbackPreviousAnswers: number
	/** The candidate's version fails to boot before any record: its `migrate` answers 500. */
	bootFails: boolean
	outcome: ProviderDeployOutcome
	rollbackOutcome: ProviderDeployOutcome
	settlement: 'succeeded' | 'failed' | 'running'
	/**
	 * Where in the object's requests each deploy happened, the run it deployed, whether it was a rollback, and whether
	 * Control asked the provider to replace the running version at once (`ProviderDeployInput.rollback`).
	 */
	deploys: { at: number; runId: string; migrations: readonly string[]; rollback: boolean; immediate: boolean }[]
	/** Each run a successor asked the provider to settle, and whether it was marked as a rollback. */
	reconciled: { runId: string; immediate: boolean }[]
	/** Called at each rollback deploy, before it returns. */
	onRollback: () => Promise<void>
	/** The contract the next resolved commit holds. */
	contract: string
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
			const fixture = await createPostgres('migrating_deploy')
			return { repositories: createControlRepositories(fixture.db), db: fixture.db, close: () => fixture.close() }
		},
	},
]

for (const backend of backends) {
	describe.skipIf(backend.skip)(`the migrating deploy without a read-only window (${backend.name})`, () => {
		let opened: Backend | null = null

		afterEach(async () => {
			await opened?.close()
			opened = null
		})

		async function open() {
			const b = await backend.open()
			opened = b
			await b.repositories.registry.createApp({ id: APP, repoUrl: 'github.com/acme/crm' })
			await b.repositories.registry.upsertAppEnv(providerEnvironment(APP, ENV, { domain: 'crm.example.com' }))
			const locks = new SqlDeployLocks(b.db)
			await fixtureProtect(b.repositories.registry, locks, TARGET, false)
			const fake = new FakeEnvironments()
			for (const name of [FIRST, SECOND, DROPS]) fake.checksums.set(name, sha256Hex(migrationText(name)))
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
			// Each commit is its contract and migrations; a run pinned to a recorded commit deploys that commit's.
			const commitMigrations = new Map<string, readonly string[]>()
			const commitContracts = new Map<string, string>()
			const commitOf = (migrations: readonly string[], contract: string): string => {
				const sha = sha256Hex(`${contract}\n${migrations.join('\n')}`).slice(0, 40)
				commitMigrations.set(sha, [...migrations])
				commitContracts.set(sha, contract)
				return sha
			}
			const commits: CommitSource = {
				anonymousReadability: () => Promise.resolve('readable'),
				defaultBranch: () => Promise.resolve('main'),
				branchPaths: () => Promise.resolve(new Set<string>()),
				branchHead: () => Promise.reject(new Error('no branch is read')),
				requestedCommit: (input) => memoryCommits().requestedCommit(input),
				open: (input) =>
					memoryCommits(tree(commitMigrations.get(input.commitSha) ?? [], commitContracts.get(input.commitSha) ?? healthOnly(APP))).open(input),
			}
			const state: ProviderState = {
				migrations: [FIRST],
				bookmark: true,
				failure: null,
				previousAnswers: 0,
				rollbackPreviousAnswers: 0,
				bootFails: false,
				outcome: { state: 'succeeded' },
				rollbackOutcome: { state: 'succeeded' },
				settlement: 'succeeded',
				deploys: [],
				reconciled: [],
				onRollback: () => Promise.resolve(),
				contract: healthOnly(APP),
			}
			let candidate: string | null = null
			const provider: ControlProvider = {
				id: TEST_PROVIDER_ID,
				normalizeRegistration: (input) => input,
				source: { binding: 'connection' },
				resolveSource: (input) => Promise.resolve({ commitSha: input.expectedCommitSha ?? commitOf(state.migrations, state.contract) }),
				opsChannel: () => true,
				dataOperations: () => true,
				migrationBookmark: () => state.bookmark,
				deploy: async (input) => {
					const sha = (await b.repositories.runs.getRun(input.runId))?.commit_sha ?? null
					const migrations = (sha === null ? undefined : commitMigrations.get(sha)) ?? []
					const rollback = candidate !== null && input.runId !== candidate
					state.deploys.push({ at: fake.requests().length, runId: input.runId, migrations, rollback, immediate: input.rollback === true })
					await input.events.externalId(`${input.runId}-external`)
					if (rollback) {
						fake.deployVersion(migrations, null, state.rollbackPreviousAnswers)
						fake.bootFails = false
						await state.onRollback()
						return state.rollbackOutcome
					}
					fake.deployVersion(migrations, state.failure, state.previousAnswers)
					fake.bootFails = state.bootFails
					return state.outcome
				},
				reconcile: (input) => {
					state.reconciled.push({ runId: input.runId, immediate: input.rollback === true })
					return Promise.resolve({ state: state.settlement })
				},
			}
			// The deadline's clock: each wait between two `migrate` requests moves it, and nothing else does.
			let clock = 1_800_000_000_000
			/** The holder stops in its next wait, as a Control instance that died while the old version still answered. */
			let stops = false
			const opsClock: LeaseClock = {
				now: () => clock,
				wait: (ms) => {
					if (stops) {
						stops = false
						return Promise.reject(new Error('the holder stopped'))
					}
					clock += ms
					return Promise.resolve()
				},
			}
			// A run its provider leaves running is settled every 15 s; those waits pass at once, the lease's stay real.
			const settleClock: LeaseClock = { now: () => Date.now(), wait: (ms, signal) => ms === 15_000 ? Promise.resolve() : abortableWait(ms, signal) }
			const deps = (): RunDeps => ({
				repositories: b.repositories,
				lock: locks,
				secrets: new VaultSecretResolver({}),
				provider,
				logs: store,
				runLogs: store,
				commits,
				opsKeys: new VaultOpsKeys(b.repositories.opsKeys, () => Promise.resolve(vault)),
				ops: fake,
				opsClock,
				leaseClock: settleClock,
			})
			const run = async (trigger: RunTrigger = 'manual'): Promise<string> => {
				const id = uuidv7()
				await b.repositories.runs.createRun({ id, appId: APP, env: ENV, ref: 'main', trigger, actor: 'user:test' })
				return id
			}
			const log = (runId: string): string => logs.get(`runs/${runId}/control.ndjson`) ?? ''
			/** The first deploy publishes `FIRST`, and the object, open, applies it on its cold start. Returns its run. */
			const deployFirst = async (): Promise<string> => {
				const first = await run()
				expect(await executeDeploy(deps(), { runId: first })).toEqual({ runId: first, status: 'succeeded' })
				fake.ledger = [{ bundle: 'app', name: FIRST, checksum: sha256Hex(migrationText(FIRST)), appliedAt: '2027-01-14T08:00:00.000Z' }]
				fake.bundled = [FIRST]
				fake.previous = null
				fake.sent.length = 0
				state.deploys.length = 0
				return first
			}
			/** A run of the candidate `migrations`, which the provider double deploys as the candidate. */
			const candidateRun = async (migrations: readonly string[], trigger: RunTrigger = 'manual'): Promise<string> => {
				state.migrations = [...migrations]
				candidate = await run(trigger)
				return candidate
			}
			/** The object's requests with each deploy in its place. */
			const timeline = (): string[] => {
				const requests = fake.requests()
				for (const deploy of [...state.deploys].reverse()) requests.splice(deploy.at, 0, deploy.rollback ? 'rollback deploy' : 'deploy')
				return requests
			}
			const operations = async () => [...(await b.repositories.dataOperations.listForEnvironment(APP, ENV, { limit: 10 }))]
			const backups = async () => [...(await b.repositories.backups.listForEnvironment(APP, ENV, { limit: 10 }))]
			const migrates = (): number => fake.requests().filter((request) => request.startsWith('migrate')).length
			/** Takes the environment's lease from whoever holds it, as a Control instance that outlived its holder would. */
			const steal = async (): Promise<void> => {
				await b.db.prepare('UPDATE deploy_locks SET holder = ? WHERE lock_key = ?').bind('thief', KEY).run()
			}
			const pass = () =>
				runBackupSchedule({
					repositories: b.repositories,
					lock: locks,
					ops: fake,
					provider,
					deploys: operationDeploys(deps()),
					clock: () => clock,
					wait: opsClock.wait,
				})
			/** What an operator's maintenance or recovery request drives with. */
			const dataDeps = (): DataOperationDeps => ({
				repositories: b.repositories,
				lock: locks,
				ops: fake,
				deploys: operationDeploys(deps()),
				clock: () => clock,
				wait: opsClock.wait,
			})
			const advance = (ms: number): void => {
				clock += ms
			}
			const stopInNextWait = (): void => {
				stops = true
			}
			const runStatus = async (id: string) => (await b.repositories.runs.getRun(id))?.status
			return {
				b,
				fake,
				state,
				deps,
				log,
				locks,
				run,
				deployFirst,
				candidateRun,
				timeline,
				operations,
				backups,
				migrates,
				steal,
				pass,
				advance,
				stopInNextWait,
				runStatus,
				dataDeps,
				clock: () => clock,
			}
		}

		test('the old version answers until the new one migrated: nothing is restricted and no backup is taken', async () => {
			const { b, fake, state, deps, log, deployFirst, candidateRun, timeline, operations, backups } = await open()
			await deployFirst()
			state.previousAnswers = 2
			const second = await candidateRun([FIRST, SECOND])
			expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'succeeded' })
			expect(timeline()).toEqual(['inspect', 'deploy', 'state application open @1', 'migrate @1', 'migrate @1', 'migrate @1'])
			expect(fake.ledger.map((row) => row.name)).toEqual([FIRST, SECOND])
			const [operation] = await operations()
			expect(operation).toMatchObject({
				kind: 'migrate',
				state: 'succeeded',
				step: 'migrate',
				target_mode: 'open',
				generation: 1,
				records_bookmark: 1,
				data_loss: 0,
				run_id: second,
				revert_run_id: null,
				migration_failure: null,
			})
			expect(await backups()).toEqual([])
			expect(await recordedMaintenance(b, TARGET)).toBe('open')
			expect((await b.repositories.runs.getLatestDeployedRun(TARGET))?.id).toBe(second)
			expect(log(second)).toContain('the deploy runs as a migrate data operation (deploy, migrate; on a failure, a rollback deploy)')
			expect(log(second)).toContain(`data operation ${operation?.id} succeeded`)
			expect(await b.db.prepare('SELECT holder FROM deploy_locks WHERE lock_key = ?').bind(KEY).first()).toBeNull()
		})

		test('a migration that deletes data gets no backup and no read-only window either', async () => {
			const { state, deps, deployFirst, candidateRun, timeline, operations, backups } = await open()
			await deployFirst()
			const drops = await candidateRun([FIRST, DROPS])
			expect(await executeDeploy(deps(), { runId: drops })).toEqual({ runId: drops, status: 'succeeded' })
			expect(timeline()).toEqual(['inspect', 'deploy', 'state application open @1', 'migrate @1'])
			expect(await operations()).toMatchObject([{ state: 'succeeded', records_bookmark: 1, data_loss: 1 }])
			expect(await backups()).toEqual([])
			expect(state.deploys.map((deploy) => deploy.migrations)).toEqual([[FIRST, DROPS]])
		})

		test('a ledger with every file but another checksum is the old version: only the exact checksums are the new one', async () => {
			const { fake, deps, deployFirst, candidateRun, operations, migrates } = await open()
			await deployFirst()
			fake.checksums.set(SECOND, sha256Hex('another text'))
			const second = await candidateRun([FIRST, SECOND])
			expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'failed' })
			expect(migrates()).toBe(ASKS_TO_DEADLINE)
			expect(await operations()).toMatchObject([{ state: 'failed', error_code: MIGRATION_UNCONFIRMED_CODE }])
		})

		test('no answer from the new version by the deadline fails the operation as unconfirmed, with nothing restricted', async () => {
			const { b, fake, state, deps, log, deployFirst, candidateRun, operations, migrates } = await open()
			await deployFirst()
			state.previousAnswers = 1_000
			const second = await candidateRun([FIRST, SECOND])
			expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'failed' })
			expect(migrates()).toBe(ASKS_TO_DEADLINE)
			expect(fake.requests().filter((request) => request.startsWith('state'))).toEqual(['state application open @1'])
			const [operation] = await operations()
			expect(operation).toMatchObject({ state: 'failed', error_code: MIGRATION_UNCONFIRMED_CODE, step: 'migrate', target_mode: 'open' })
			expect(await recordedMaintenance(b, TARGET)).toBe('open')
			expect(state.deploys.filter((deploy) => deploy.rollback)).toEqual([])
			expect((await b.repositories.runs.getRun(second))?.status).toBe('failed')
			expect((await b.repositories.runs.getLatestDeployedRun(TARGET))?.id).not.toBe(second)
			expect(log(second)).toContain(`data operation ${operation?.id} failed at migrate (${MIGRATION_UNCONFIRMED_CODE}); the environment is open`)
		})

		for (const delay of [120, APPLICATION_CODE_UPDATE_DELAY_S]) {
			test(`a deploy that reports a code update delay of ${delay} s is waited for that long and the margin`, async () => {
				const { state, deps, deployFirst, candidateRun, operations, migrates, clock } = await open()
				await deployFirst()
				state.previousAnswers = 1_000
				state.outcome = { state: 'succeeded', codeUpdateDelaySeconds: delay }
				const second = await candidateRun([FIRST, SECOND])
				const started = clock()
				expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'failed' })
				expect(newVersionDeadlineSeconds(delay)).toBe(delay + 60)
				expect(migrates()).toBe((newVersionDeadlineSeconds(delay) * 1000) / POLL_MS + 1)
				expect((await operations())[0]?.deadline_at).toBe(Math.ceil(started / 1000) + newVersionDeadlineSeconds(delay))
			})
		}

		test('a deploy that reports no code update delay (an older runner) is waited for as the pinned 300 s and the margin', async () => {
			const { state, deps, deployFirst, candidateRun, operations, clock } = await open()
			await deployFirst()
			state.previousAnswers = 1_000
			const second = await candidateRun([FIRST, SECOND])
			const started = clock()
			await executeDeploy(deps(), { runId: second })
			expect(NEW_VERSION_DEADLINE_S).toBe(300 + 60)
			expect((await operations())[0]?.deadline_at).toBe(Math.ceil(started / 1000) + 300 + 60)
		})

		test('a 500 of a boot that failed before any record is no answer: asked again until the deadline, then unconfirmed', async () => {
			const { b, state, deps, deployFirst, candidateRun, operations, migrates } = await open()
			await deployFirst()
			state.bootFails = true
			const second = await candidateRun([FIRST, SECOND])
			expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'failed' })
			expect(migrates()).toBe(ASKS_TO_DEADLINE)
			expect(await operations()).toMatchObject([{ state: 'failed', error_code: MIGRATION_UNCONFIRMED_CODE, target_mode: 'open' }])
			expect(await recordedMaintenance(b, TARGET)).toBe('open')
		})

		for (const reason of ['rolled_back', 'record_unwritable'] as const) {
			test(`${reason}: the rollback deploy redeploys the last succeeded commit and waits for its ok`, async () => {
				const { b, fake, state, deps, log, deployFirst, candidateRun, timeline, operations } = await open()
				const first = await deployFirst()
				state.failure = reason
				// The failing version still answers twice after the rollback's deploy, as an active object's code updates deferred.
				state.rollbackPreviousAnswers = 2
				const second = await candidateRun([FIRST, SECOND])
				expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'failed' })
				expect(timeline()).toEqual([
					'inspect',
					'deploy',
					'state application open @1',
					'migrate @1',
					'rollback deploy',
					'migrate @1',
					'migrate @1',
					'migrate @1',
					// The rollback's ok, then the failed migration's absence from the ledger under an `inspect` fence, then the open.
					'state application inspect @2',
					'inspect',
					'state application open @3',
				])
				expect(fake.ledger.map((row) => row.name)).toEqual([FIRST])
				const [operation] = await operations()
				expect(operation).toMatchObject({
					state: 'failed',
					error_code: MIGRATION_REVERTED_CODE,
					step: 'verify',
					target_mode: 'open',
					migration_failure: reason,
				})
				const rollback = await b.repositories.runs.getRun(operation?.revert_run_id ?? '')
				expect(rollback).toMatchObject({ status: 'succeeded', commit_sha: (await b.repositories.runs.getRun(first))?.commit_sha })
				expect(state.deploys.map((deploy) => deploy.migrations)).toEqual([[FIRST, SECOND], [FIRST]])
				// Only the rollback replaces the failed version at once; the candidate's own deploy keeps the deferred update.
				expect(state.deploys.map((deploy) => deploy.immediate)).toEqual([false, true])
				// The rollback is what the environment runs now, and the record leaves it open; the candidate's run failed.
				expect((await b.repositories.runs.getLatestSucceededRun(TARGET))?.id).toBe(rollback?.id)
				expect((await b.repositories.runs.getRun(second))?.status).toBe('failed')
				expect(operation?.candidate_version).toBe('version-0003')
				expect(await recordedMaintenance(b, TARGET)).toBe('open')
				expect(log(second)).toContain(
					`failed at verify (${MIGRATION_REVERTED_CODE}, the new version's migration ${reason}, rollback deploy ${rollback?.id}); the environment is open`,
				)
			})
		}

		for (const candidate of [SECOND, DROPS]) {
			test(`committed, never booted (${candidate === DROPS ? 'a dataLoss line' : 'no dataLoss line'}): rewound in place, rolled back, then opened`, async () => {
				const { b, fake, state, deps, log, deployFirst, candidateRun, timeline, operations, clock } = await open()
				const first = await deployFirst()
				fake.rewoundLedger = [...fake.ledger]
				state.failure = 'committed'
				const second = await candidateRun([FIRST, candidate])
				let deployedAt = 0
				state.onRollback = () => {
					deployedAt = clock()
					return Promise.resolve()
				}
				let openedAt = 0
				const atArm: { readonly sent: Sent; readonly recorded: unknown }[] = []
				fake.fault = async (sent) => {
					if (sent.op === 'state' && sent.mode === 'open' && sent.generation === 3) openedAt = clock()
					if (sent.op === 'restore' && sent.step === 'arm') atArm.push({ sent, recorded: (await operations())[0] })
					return undefined
				}
				expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'failed' })
				expect(timeline()).toEqual([
					'inspect',
					'deploy',
					'state application open @1',
					'migrate @1',
					...REWOUND_AT(2),
					'rollback deploy',
					// The rewound ledger read under the same `inspect` fence before the open.
					'inspect',
					'state application open @3',
					'migrate @3',
				])
				// The object stayed `inspect` until the failed version's instance was gone, so it never migrated again.
				expect(openedAt - deployedAt).toBeGreaterThanOrEqual(NEW_VERSION_DEADLINE_S * 1000 - 1000)
				expect(fake.ledgers.get('application')?.map((row) => row.name)).toEqual([FIRST])
				const [operation] = await operations()
				expect(operation).toMatchObject({
					state: 'failed',
					error_code: MIGRATION_REVERTED_CODE,
					step: 'check',
					target_mode: 'open',
					generation: 3,
					migration_failure: 'committed',
					rewind_record: RECORD_ID,
					rewind_current: 'bookmark-0009',
					rewind_target: 'bookmark-0001',
					rewind_arms: 1,
					rewind_undo: 'bookmark-undo',
					rewind_outcome: 'rewound',
					rewind_refusal: null,
				})
				// The arm names the record, its bookmark and the operation's sentinel, and goes out only once the bookmarks are recorded.
				expect(atArm).toEqual([{
					sent: expect.objectContaining({ sentinel: operation?.id, record: RECORD_ID, target: 'bookmark-0001', generation: 2 }),
					recorded: expect.objectContaining({ rewind_record: RECORD_ID, rewind_current: 'bookmark-0009', rewind_target: 'bookmark-0001', rewind_arms: 1 }),
				}])
				expect(fake.sent.filter((sent) => sent.op === 'restore').map((sent) => sent.op === 'restore' && [sent.sentinel, sent.record])).toEqual(
					Array.from({ length: 3 }, () => [operation?.id, RECORD_ID]),
				)
				const rollback = await b.repositories.runs.getRun(operation?.revert_run_id ?? '')
				expect(rollback).toMatchObject({ status: 'succeeded', commit_sha: (await b.repositories.runs.getRun(first))?.commit_sha })
				expect(state.deploys.map((deploy) => deploy.immediate)).toEqual([false, true])
				expect((await b.repositories.runs.getRun(second))?.status).toBe('failed')
				expect(await recordedMaintenance(b, TARGET)).toBe('open')
				expect(log(second)).toContain(`failed at check (${MIGRATION_REVERTED_CODE}`)
			})
		}

		test('committed, rewound: a rollback whose provider confirmed the replacement keeps the object inspect only for the margin', async () => {
			const { fake, state, deps, deployFirst, candidateRun, operations, clock, timeline } = await open()
			await deployFirst()
			fake.rewoundLedger = [...fake.ledger]
			state.failure = 'committed'
			state.rollbackOutcome = { state: 'succeeded', replacedRunning: true }
			const second = await candidateRun([FIRST, SECOND])
			let deployedAt = 0
			state.onRollback = () => {
				deployedAt = clock()
				return Promise.resolve()
			}
			let openedAt = 0
			fake.fault = (sent) => {
				if (sent.op === 'state' && sent.mode === 'open' && sent.generation === 3) openedAt = clock()
				return undefined
			}
			expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'failed' })
			expect(timeline().slice(-4)).toEqual(['rollback deploy', 'inspect', 'state application open @3', 'migrate @3'])
			expect(openedAt - deployedAt).toBeGreaterThanOrEqual(REPLACED_VERSION_DEADLINE_S * 1000 - 1000)
			expect(openedAt - deployedAt).toBeLessThan((NEW_VERSION_DEADLINE_S - 60) * 1000)
			expect((await operations())[0]).toMatchObject({ state: 'failed', error_code: MIGRATION_REVERTED_CODE, rewind_outcome: 'rewound' })
		})

		test('committed, rewound: an unconfirmed rollback keeps the object inspect for the code update delay it reported and the margin', async () => {
			const { fake, state, deps, deployFirst, candidateRun, clock } = await open()
			await deployFirst()
			fake.rewoundLedger = [...fake.ledger]
			state.failure = 'committed'
			state.rollbackOutcome = { state: 'succeeded', codeUpdateDelaySeconds: 120 }
			const second = await candidateRun([FIRST, SECOND])
			let deployedAt = 0
			state.onRollback = () => {
				deployedAt = clock()
				return Promise.resolve()
			}
			let openedAt = 0
			fake.fault = (sent) => {
				if (sent.op === 'state' && sent.mode === 'open' && sent.generation === 3) openedAt = clock()
				return undefined
			}
			expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'failed' })
			expect(openedAt - deployedAt).toBeGreaterThanOrEqual(newVersionDeadlineSeconds(120) * 1000 - 1000)
			expect(openedAt - deployedAt).toBeLessThan(NEW_VERSION_DEADLINE_S * 1000 - 1000)
		})

		test('committed, rewound: a rollback its provider left running is settled by a successor, unconfirmed: the full wait in inspect', async () => {
			const { fake, state, deps, deployFirst, candidateRun, operations, clock, pass } = await open()
			await deployFirst()
			fake.rewoundLedger = [...fake.ledger]
			state.failure = 'committed'
			// The provider would confirm, but the run is settled by reconcile, which confirms nothing.
			state.rollbackOutcome = { state: 'running' }
			state.settlement = 'running'
			const second = await candidateRun([FIRST, SECOND])
			expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'failed' })
			expect((await operations())[0]).toMatchObject({ state: 'running', step: 'revert', target_mode: 'inspect' })
			let openedAt = 0
			fake.fault = (sent) => {
				if (sent.op === 'state' && sent.mode === 'open') openedAt = clock()
				return undefined
			}
			state.settlement = 'succeeded'
			const settledAt = clock()
			await pass()
			if (openedAt === 0) await pass()
			expect(openedAt - settledAt).toBeGreaterThanOrEqual(NEW_VERSION_DEADLINE_S * 1000 - 1000)
		})

		test('rolled_back: a confirmed replacement does not cut short the wait for the ok of another version', async () => {
			const { state, deps, deployFirst, candidateRun, operations, timeline } = await open()
			await deployFirst()
			state.failure = 'rolled_back'
			// The other version's ok arrives 50 s after the rollback deploy, past the confirmed 30 s.
			const previousAnswers = 5
			expect(previousAnswers * POLL_MS).toBeGreaterThan(REPLACED_VERSION_DEADLINE_S * 1000)
			state.rollbackPreviousAnswers = previousAnswers
			state.rollbackOutcome = { state: 'succeeded', replacedRunning: true }
			const second = await candidateRun([FIRST, SECOND])
			expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'failed' })
			expect(timeline().slice(-(previousAnswers + 5))).toEqual([
				'rollback deploy',
				...Array.from({ length: previousAnswers + 1 }, () => 'migrate @1'),
				'state application inspect @2',
				'inspect',
				'state application open @3',
			])
			expect((await operations())[0]).toMatchObject({ state: 'failed', error_code: MIGRATION_REVERTED_CODE, target_mode: 'open' })
		})

		test('rolled_back: a confirmed replacement whose version never answers ok waits the full deadline before it closes', async () => {
			const { b, state, deps, deployFirst, candidateRun, timeline, operations } = await open()
			await deployFirst()
			state.failure = 'rolled_back'
			state.rollbackPreviousAnswers = 1_000
			state.rollbackOutcome = { state: 'succeeded', replacedRunning: true }
			const second = await candidateRun([FIRST, SECOND])
			expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'failed' })
			expect(timeline().slice(-2)).toEqual(['migrate @1', 'state application closed @2'])
			expect(timeline().filter((request) => request === 'migrate @1')).toHaveLength(1 + ASKS_TO_DEADLINE)
			expect(await operations()).toMatchObject([{ state: 'failed', error_code: MIGRATION_FAILED_CODE, step: 'restrict', target_mode: 'closed' }])
			expect(await recordedMaintenance(b, TARGET)).toBe('unsettled')
		})

		test("a lost answer to arm is the reset's: verify decides, and nothing arms again", async () => {
			const { fake, state, deps, deployFirst, candidateRun, timeline, operations } = await open()
			await deployFirst()
			fake.rewoundLedger = [...fake.ledger]
			state.failure = 'committed'
			fake.fault = (sent) => sent.op === 'restore' && sent.step === 'arm' ? 'lose' : undefined
			const second = await candidateRun([FIRST, SECOND])
			expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'failed' })
			expect(timeline().filter((request) => request.startsWith('restore'))).toEqual(REWOUND_AT(2).slice(1))
			expect(await operations()).toMatchObject([{
				error_code: MIGRATION_REVERTED_CODE,
				rewind_arms: 1,
				rewind_undo: null,
				rewind_outcome: 'rewound',
			}])
		})

		test('a sentinel still present after the first arm arms again; absent after the second, the rewind goes on', async () => {
			const { fake, state, deps, deployFirst, candidateRun, timeline, operations } = await open()
			await deployFirst()
			fake.rewoundLedger = [...fake.ledger]
			state.failure = 'committed'
			let arms = 0
			fake.fault = (sent) => {
				if (sent.op === 'restore' && sent.step === 'arm') fake.resets = ++arms > 1
				return undefined
			}
			const second = await candidateRun([FIRST, SECOND])
			expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'failed' })
			expect(timeline().filter((request) => request.startsWith('restore'))).toEqual([
				'restore application prepare @2',
				'restore application arm @2',
				'restore application verify',
				'restore application arm @2',
				'restore application verify',
			])
			expect(await operations()).toMatchObject([{ error_code: MIGRATION_REVERTED_CODE, rewind_arms: 2, rewind_outcome: 'rewound' }])
		})

		test('a sentinel present after three arms leaves the object inspect for an operator: rewind_failed, and no rollback', async () => {
			const { b, fake, state, deps, deployFirst, candidateRun, timeline, operations, runStatus } = await open()
			await deployFirst()
			state.failure = 'committed'
			fake.resets = false
			const second = await candidateRun([FIRST, SECOND])
			expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'failed' })
			expect(timeline().slice(4)).toEqual([
				'state application inspect @2',
				'restore application prepare @2',
				...Array.from({ length: 3 }, () => ['restore application arm @2', 'restore application verify']).flat(),
			])
			expect(state.deploys.filter((deploy) => deploy.rollback)).toEqual([])
			expect(await operations()).toMatchObject([{
				state: 'failed',
				error_code: REWIND_FAILED_CODE,
				step: 'rewind',
				target_mode: 'inspect',
				rewind_arms: 3,
				rewind_outcome: null,
			}])
			expect(fake.published.get(`${APP}/${ENV}/application`)).toEqual({ generation: 2, mode: 'inspect' })
			expect(await recordedMaintenance(b, TARGET)).toBe('unsettled')
			expect(await runStatus(second)).toBe('failed')
		})

		for (const refused of REWIND_REFUSALS) {
			for (const candidate of [SECOND, DROPS]) {
				const dataLoss = candidate === DROPS
				test(`a rewind refused as ${refused} rewinds nothing: ${dataLoss ? 'with a dataLoss line, closed' : 'the rollback deploy alone'}`, async () => {
					const { b, fake, state, deps, deployFirst, candidateRun, timeline, operations } = await open()
					await deployFirst()
					state.failure = 'committed'
					fake.fault = (sent) => sent.op === 'restore' && sent.step === 'prepare' ? { refused } : undefined
					const run = await candidateRun([FIRST, candidate])
					expect(await executeDeploy(deps(), { runId: run })).toEqual({ runId: run, status: 'failed' })
					const rewind = ['state application inspect @2', 'restore application prepare @2']
					expect(timeline().slice(4)).toEqual(
						dataLoss ? [...rewind, 'state application closed @3'] : [...rewind, 'rollback deploy', 'state application open @3', 'migrate @3'],
					)
					expect(fake.ledger.map((row) => row.name)).toEqual([FIRST, candidate])
					expect(await operations()).toMatchObject([{
						state: 'failed',
						error_code: dataLoss ? MIGRATION_FAILED_CODE : MIGRATION_REVERTED_CODE,
						step: dataLoss ? 'restrict' : 'check',
						target_mode: dataLoss ? 'closed' : 'open',
						revert_run_id: dataLoss ? null : expect.any(String),
						rewind_outcome: 'refused',
						rewind_refusal: refused,
						rewind_arms: 0,
					}])
					expect(await recordedMaintenance(b, TARGET)).toBe(dataLoss ? 'unsettled' : 'open')
				})
			}
		}

		test('a refusal of the first arm rewinds nothing either; one after an arm went out leaves the object inspect', async () => {
			for (const refusedAt of [1, 2]) {
				const { fake, state, deps, deployFirst, candidateRun, operations } = await open()
				await deployFirst()
				state.failure = 'committed'
				fake.resets = false
				let arms = 0
				fake.fault = (sent) => sent.op === 'restore' && sent.step === 'arm' && ++arms === refusedAt ? { refused: 'version_changed' } : undefined
				const run = await candidateRun([FIRST, SECOND])
				expect(await executeDeploy(deps(), { runId: run })).toEqual({ runId: run, status: 'failed' })
				expect(await operations()).toMatchObject([
					refusedAt === 1
						? { error_code: MIGRATION_REVERTED_CODE, rewind_outcome: 'refused', rewind_refusal: 'version_changed', target_mode: 'open' }
						: { error_code: REWIND_FAILED_CODE, rewind_outcome: null, target_mode: 'inspect', step: 'rewind' },
				])
				await opened?.close()
				opened = null
			}
		})

		for (const missing of ['version', 'bookmark'] as const) {
			test(`a record without its ${missing} is not rewound: the rollback deploy alone, or closed with a dataLoss line`, async () => {
				for (const candidate of [SECOND, DROPS]) {
					const { fake, state, deps, deployFirst, candidateRun, operations } = await open()
					await deployFirst()
					if (missing === 'version') fake.versioned = false
					else fake.recordBookmark = null
					state.failure = 'committed'
					const run = await candidateRun([FIRST, candidate])
					expect(await executeDeploy(deps(), { runId: run })).toEqual({ runId: run, status: 'failed' })
					expect(fake.requests().filter((request) => request.startsWith('restore') || request.includes('inspect @'))).toEqual([])
					// Without a version no ok tells the rollback from the failed version, so that one closes at its deadline too.
					const reverted = candidate === SECOND && missing === 'bookmark'
					expect(await operations()).toMatchObject([{
						error_code: reverted ? MIGRATION_REVERTED_CODE : MIGRATION_FAILED_CODE,
						rewind_record: null,
						rewind_outcome: null,
					}])
					await opened?.close()
					opened = null
				}
			})
		}

		test("a successor's verify that finds the sentinel present spends that arm, and the successor arms again", async () => {
			const { b, fake, state, deps, locks, deployFirst, candidateRun, operations, steal, pass } = await open()
			await deployFirst()
			fake.rewoundLedger = [...fake.ledger]
			state.failure = 'committed'
			// The first arm never resets the object, and the lease is lost as it goes out.
			fake.resets = false
			fake.fault = async (sent: Sent) => {
				if (sent.op === 'restore' && sent.step === 'arm') await steal()
				return undefined
			}
			const second = await candidateRun([FIRST, SECOND])
			await executeDeploy(deps(), { runId: second })
			const [stuck] = await operations()
			expect(stuck).toMatchObject({ state: 'running', step: 'rewind', rewind_arms: 1, rewind_verified: 0 })
			fake.fault = () => undefined
			fake.resets = true
			fake.sent.length = 0
			await locks.release(KEY, 'thief')
			await pass()
			await pass()
			expect(fake.requests().slice(0, 4)).toEqual([
				'state application inspect @3',
				'restore application verify',
				'restore application arm @3',
				'restore application verify',
			])
			expect(await b.repositories.dataOperations.get(stuck?.id ?? '')).toMatchObject({
				state: 'failed',
				error_code: MIGRATION_REVERTED_CODE,
				rewind_arms: 2,
				rewind_verified: 1,
				rewind_outcome: 'rewound',
			})
		})

		test('a lease lost between counting an arm and sending it: the successor verifies first, then sends the only arm', async () => {
			const { b, fake, state, deps, locks, deployFirst, candidateRun, operations, steal, pass } = await open()
			await deployFirst()
			fake.rewoundLedger = [...fake.ledger]
			state.failure = 'committed'
			const records = b.repositories.dataOperations
			const arming = records.rewindArming.bind(records)
			// The arm is counted; then the holder learns its lease is gone, before it sends the arm.
			records.rewindArming = async (id, arms, fence) => {
				await arming(id, arms, fence)
				await steal()
				throw new ProviderInvocationAbort('lease_lost')
			}
			const second = await candidateRun([FIRST, SECOND])
			await executeDeploy(deps(), { runId: second })
			const [stuck] = await operations()
			expect(stuck).toMatchObject({ state: 'running', step: 'rewind', rewind_arms: 1 })
			expect(fake.requests().filter((request) => request.includes(' arm '))).toEqual([])
			records.rewindArming = arming
			await locks.release(KEY, 'thief')
			await pass()
			await pass()
			expect(fake.requests().filter((request) => request.startsWith('restore'))).toEqual([
				'restore application prepare @2',
				'restore application verify',
				'restore application arm @3',
				'restore application verify',
			])
			expect(await b.repositories.dataOperations.get(stuck?.id ?? '')).toMatchObject({
				error_code: MIGRATION_REVERTED_CODE,
				rewind_arms: 2,
				rewind_verified: 1,
				rewind_outcome: 'rewound',
			})
		})

		for (const answer of ['present', 'absent', 'unusable'] as const) {
			test(`an operator's open after a rewind_failed with an outstanding arm verifies it first: ${answer}`, async () => {
				const { b, fake, state, deps, deployFirst, candidateRun, operations, dataDeps } = await open()
				await deployFirst()
				state.failure = 'committed'
				fake.resets = false
				const second = await candidateRun([FIRST, SECOND])
				expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'failed' })
				const [failed] = await operations()
				expect(failed).toMatchObject({ error_code: REWIND_FAILED_CODE, rewind_arms: 3, rewind_verified: 0 })
				// The third arm restored at the reset after all; or the object gives no usable answer.
				if (answer === 'absent') fake.rewinds.get('application')?.sentinels.delete(failed?.id ?? '')
				if (answer === 'unusable') fake.fault = (sent) => sent.op === 'restore' && sent.step === 'verify' ? 'not_served' : undefined
				fake.sent.length = 0
				const opened_ = await startMaintenance(dataDeps(), { ...TARGET, mode: 'open', actor: 'user:ada' })
				if (opened_.kind !== 'driven') throw new Error(`maintenance not driven: ${opened_.kind}`)
				// A transition proves the arm's reset before the verify: the arm held the barrier's turn until it.
				expect(fake.requests().slice(1, 3)).toEqual(['state application inspect @3', 'restore application verify'])
				if (answer === 'present') {
					expect(opened_.operation).toMatchObject({ state: 'succeeded', target_mode: 'open', generation: 4 })
					expect(fake.requests().at(-1)).toBe('state application open @4')
					expect(await b.repositories.dataOperations.get(failed?.id ?? '')).toMatchObject({ rewind_verified: 3, rewind_outcome: null })
				} else {
					expect(opened_.operation).toMatchObject({
						state: 'failed',
						error_code: answer === 'absent' ? REWOUND_BEFORE_ROLLBACK_CODE : REWIND_UNRESOLVED_CODE,
					})
					expect(fake.requests().filter((request) => request.includes(' open @'))).toEqual([])
					expect(fake.published.get(`${APP}/${ENV}/application`)).toMatchObject({ mode: 'inspect' })
					expect(await b.repositories.dataOperations.get(failed?.id ?? '')).toMatchObject({
						rewind_verified: answer === 'absent' ? 3 : 0,
						rewind_outcome: answer === 'absent' ? 'rewound' : null,
					})
				}
			})

			test(`a recovery that opens past a rewind stopped at an outstanding arm verifies it first: ${answer}`, async () => {
				const { b, fake, state, deps, locks, deployFirst, candidateRun, operations, steal, dataDeps } = await open()
				await deployFirst()
				fake.rewoundLedger = [...fake.ledger]
				state.failure = 'committed'
				fake.resets = answer === 'absent'
				fake.fault = async (sent: Sent) => {
					if (sent.op === 'restore' && sent.step === 'arm') await steal()
					return undefined
				}
				const second = await candidateRun([FIRST, SECOND])
				await executeDeploy(deps(), { runId: second })
				const [stuck] = await operations()
				expect(stuck).toMatchObject({ state: 'running', step: 'rewind', rewind_arms: 1 })
				fake.fault = (sent) => answer === 'unusable' && sent.op === 'restore' && sent.step === 'verify' ? 'not_served' : undefined
				await locks.release(KEY, 'thief')
				fake.sent.length = 0
				const recovery = await startRecovery(dataDeps(), { ...TARGET, operationId: stuck?.id ?? '', resolution: 'open', actor: 'user:ops' })
				if (recovery.kind !== 'driven') throw new Error(`recovery not driven: ${recovery.kind}`)
				expect(fake.requests().slice(1, 4)).toEqual(['state application closed @3', 'state application inspect @4', 'restore application verify'])
				if (answer === 'present') {
					expect(recovery.operation).toMatchObject({ state: 'succeeded' })
					expect(fake.requests().at(-1)).toBe('state application open @5')
					expect(await b.repositories.dataOperations.get(stuck?.id ?? '')).toMatchObject({ state: 'failed', rewind_verified: 1 })
					return
				}
				expect(recovery.operation).toMatchObject({
					state: 'failed',
					error_code: answer === 'absent' ? REWOUND_BEFORE_ROLLBACK_CODE : REWIND_UNRESOLVED_CODE,
				})
				expect(fake.requests().filter((request) => request.includes(' open @'))).toEqual([])
				expect(await b.repositories.dataOperations.get(stuck?.id ?? '')).toMatchObject({ state: 'running', step: 'rewind' })
				if (answer !== 'absent') return
				// The rewound object goes on to its rollback deploy through a recovery that resumes it.
				fake.fault = () => undefined
				const resumed = await startRecovery(dataDeps(), { ...TARGET, operationId: stuck?.id ?? '', resolution: 'resume', actor: 'user:ops' })
				if (resumed.kind !== 'driven') throw new Error(`recovery not driven: ${resumed.kind}`)
				expect(state.deploys.filter((deploy) => deploy.rollback)).toHaveLength(1)
				expect(await b.repositories.dataOperations.get(stuck?.id ?? '')).toMatchObject({
					state: 'failed',
					error_code: MIGRATION_REVERTED_CODE,
					rewind_outcome: 'rewound',
				})
			})
		}

		for (const lostAt of ['prepare', 'arm', 'verify'] as const) {
			test(`a lease lost at ${lostAt} stops the rewind; a successor fences inspect above it and carries on from the record`, async () => {
				const { b, fake, state, deps, locks, deployFirst, candidateRun, timeline, operations, steal, pass } = await open()
				await deployFirst()
				fake.rewoundLedger = [...fake.ledger]
				state.failure = 'committed'
				fake.fault = async (sent: Sent) => {
					if (sent.op === 'restore' && sent.step === lostAt) await steal()
					return undefined
				}
				const second = await candidateRun([FIRST, SECOND])
				await executeDeploy(deps(), { runId: second })
				const [stuck] = await operations()
				expect(stuck).toMatchObject({ state: 'running', step: 'rewind', target_mode: 'inspect', rewind_arms: lostAt === 'prepare' ? 0 : 1 })
				fake.fault = () => undefined
				fake.sent.length = 0
				state.deploys.length = 0
				await locks.release(KEY, 'thief')
				await pass()
				// The settle wait outlasts one pass's bound; the next pass carries on from it.
				await pass()
				const resumed = lostAt === 'prepare'
					? ['state application inspect @3', 'restore application prepare @3', 'restore application arm @3', 'restore application verify']
					: ['state application inspect @3', 'restore application verify']
				expect(timeline().slice(0, resumed.length + 1)).toEqual([...resumed, 'rollback deploy'])
				expect(timeline().filter((request) => request.includes(' arm '))).toHaveLength(lostAt === 'prepare' ? 1 : 0)
				expect(await b.repositories.dataOperations.get(stuck?.id ?? '')).toMatchObject({
					state: 'failed',
					error_code: MIGRATION_REVERTED_CODE,
					rewind_outcome: 'rewound',
					rewind_arms: 1,
				})
				expect(await recordedMaintenance(b, TARGET)).toBe('open')
			})
		}

		for (const confirmed of [false, true]) {
			test(`a rewind_failed whose rewind a later verify confirms: a roll back and open of the refused open deploys afresh, waits${confirmed ? ' only the margin of a confirmed replacement' : ''}, opens`, async () => {
				const { b, fake, state, deps, deployFirst, candidateRun, operations, dataDeps, timeline, clock, runStatus } = await open()
				await deployFirst()
				state.failure = 'committed'
				fake.resets = false
				const second = await candidateRun([FIRST, SECOND])
				expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'failed' })
				const [failed] = await operations()
				expect(failed).toMatchObject({ state: 'failed', error_code: REWIND_FAILED_CODE, step: 'rewind' })
				// The last arm restored at the reset after all, the ledger with it: an operator's open finds the sentinel gone and is refused.
				fake.rewinds.get('application')?.sentinels.delete(failed?.id ?? '')
				fake.ledger = fake.ledger.filter((row) => row.name !== SECOND)
				const refused = await startMaintenance(dataDeps(), { ...TARGET, mode: 'open', actor: 'user:ada' })
				expect(refused).toMatchObject({ kind: 'driven', operation: { state: 'failed', error_code: REWOUND_BEFORE_ROLLBACK_CODE } })
				const openPast = await startRecovery(dataDeps(), { ...TARGET, operationId: failed?.id ?? '', resolution: 'open', actor: 'user:ops' })
				if (openPast.kind !== 'driven') throw new Error(`recovery not driven: ${openPast.kind}`)
				expect(openPast.operation).toMatchObject({ state: 'failed', error_code: REWOUND_BEFORE_ROLLBACK_CODE })
				// Nothing resumes a failed migration; the refused recovery leads to the migration under it, which rolls back.
				expect(await startRecovery(dataDeps(), { ...TARGET, operationId: failed?.id ?? '', resolution: 'resume', actor: 'user:ops' })).toEqual({
					kind: 'refused',
					reason: 'not_recoverable',
				})
				fake.sent.length = 0
				state.deploys.length = 0
				state.rollbackOutcome = confirmed ? { state: 'succeeded', replacedRunning: true } : { state: 'succeeded' }
				const before = clock()
				const rolled = await startRecovery(dataDeps(), { ...TARGET, operationId: openPast.operation.id, resolution: 'rollback', actor: 'user:ops' })
				if (rolled.kind !== 'driven') throw new Error(`recovery not driven: ${rolled.kind}`)
				expect(rolled.operation).toMatchObject({ kind: 'recovery', state: 'succeeded', recovers_operation_id: failed?.id, recovery_rollback: 1 })
				// The wait in inspect: the deferred update's, or only the margin once the provider confirmed the replacement.
				expect(clock() - before).toBeGreaterThanOrEqual((confirmed ? REPLACED_VERSION_DEADLINE_S : NEW_VERSION_DEADLINE_S) * 1000 - 1000)
				expect(clock() - before).toBeLessThan((confirmed ? NEW_VERSION_DEADLINE_S - 60 : NEW_VERSION_DEADLINE_S * 2) * 1000)
				expect(fake.requests().filter((request) => request.startsWith('restore'))).toEqual([])
				// The recovery's fence in inspect, a fresh rollback deploy, the wait in inspect, and the open.
				expect(timeline()).toEqual(['inspect', 'state application inspect @7', 'rollback deploy', 'inspect', 'state application open @8'])
				const rollback = rolled.operation.revert_run_id ?? ''
				expect(await runStatus(rollback)).toBe('succeeded')
				expect(state.deploys.map((deploy) => ({ runId: deploy.runId, immediate: deploy.immediate }))).toEqual([{ runId: rollback, immediate: true }])
				expect(await b.repositories.dataOperations.get(failed?.id ?? '')).toMatchObject({
					state: 'failed',
					error_code: REWIND_FAILED_CODE,
					rewind_outcome: 'rewound',
					revert_run_id: null,
				})
				expect(fake.published.get(`${APP}/${ENV}/application`)).toEqual({ generation: 8, mode: 'open' })
				expect(await recordedMaintenance(b, TARGET)).toBe('open')
				// The settled rollback is the recovery's: a later open of the environment passes the gate too.
				const restricted = await startMaintenance(dataDeps(), { ...TARGET, mode: 'read-only', actor: 'user:ada' })
				expect(restricted).toMatchObject({ kind: 'driven', operation: { state: 'succeeded' } })
				const reopened = await startMaintenance(dataDeps(), { ...TARGET, mode: 'open', actor: 'user:ada' })
				expect(reopened).toMatchObject({ kind: 'driven', operation: { state: 'succeeded' } })
			})
		}

		test('Control resolves the recovery target past more refused opens than a page holds: the migration, which rolls back and opens', async () => {
			const { fake, state, deps, deployFirst, candidateRun, operations, dataDeps } = await open()
			await deployFirst()
			state.failure = 'committed'
			fake.resets = false
			const second = await candidateRun([FIRST, SECOND])
			await executeDeploy(deps(), { runId: second })
			const [failed] = await operations()
			if (failed === undefined) throw new Error('no migration')
			expect(failed).toMatchObject({ state: 'failed', error_code: REWIND_FAILED_CODE })
			fake.rewinds.get('application')?.sentinels.delete(failed.id)
			fake.ledger = fake.ledger.filter((row) => row.name !== SECOND)
			// Refused opens of both kinds: an open recovery of the migration, and a plain open that names no operation.
			let newest = ''
			for (let refused = 0; refused < 30; refused++) {
				const attempt = refused % 2 === 0
					? await startRecovery(dataDeps(), { ...TARGET, operationId: newest === '' ? failed.id : newest, resolution: 'open', actor: 'user:ops' })
					: await startMaintenance(dataDeps(), { ...TARGET, mode: 'open', actor: 'user:ada' })
				expect(attempt).toMatchObject({ kind: 'driven', operation: { state: 'failed', error_code: REWOUND_BEFORE_ROLLBACK_CODE } })
				if (attempt.kind === 'driven') newest = attempt.operation.id
			}
			const target = await recoveryTarget(dataDeps(), TARGET)
			expect(target?.operation.id).toBe(failed.id)
			expect(target?.resolutions).toEqual(['rollback', 'open'])
			expect(target?.stoppedBy?.id).toBe(newest)
			const rolled = await startRecovery(dataDeps(), { ...TARGET, operationId: failed.id, resolution: 'rollback', actor: 'user:ops' })
			expect(rolled).toMatchObject({ kind: 'driven', operation: { kind: 'recovery', state: 'succeeded', recovers_operation_id: failed.id } })
			expect(await recoveryTarget(dataDeps(), TARGET)).toBeNull()
		})

		test('a gate refusal inside the chain still names the migration: a refused open recovery of a maintenance that failed otherwise', async () => {
			const { fake, state, deps, deployFirst, candidateRun, operations, dataDeps } = await open()
			await deployFirst()
			state.failure = 'committed'
			fake.resets = false
			const second = await candidateRun([FIRST, SECOND])
			await executeDeploy(deps(), { runId: second })
			const [failed] = await operations()
			if (failed === undefined) throw new Error('no migration')
			fake.rewinds.get('application')?.sentinels.delete(failed.id)
			fake.ledger = fake.ledger.filter((row) => row.name !== SECOND)
			// A maintenance that failed for another reason than the gate, then an open recovery of it that the gate refused.
			fake.fault = (sent) => sent.op === 'state' ? 'not_served' : undefined
			const maintenance = await startMaintenance(dataDeps(), { ...TARGET, mode: 'read-only', actor: 'user:ada' })
			if (maintenance.kind !== 'driven') throw new Error(`maintenance not driven: ${maintenance.kind}`)
			expect(maintenance.operation).toMatchObject({ state: 'failed', error_code: 'not_served' })
			fake.fault = () => undefined
			const refused = await startRecovery(dataDeps(), { ...TARGET, operationId: maintenance.operation.id, resolution: 'open', actor: 'user:ops' })
			expect(refused).toMatchObject({ kind: 'driven', operation: { state: 'failed', error_code: REWOUND_BEFORE_ROLLBACK_CODE } })
			const target = await recoveryTarget(dataDeps(), TARGET)
			expect(target?.operation.id).toBe(failed.id)
			expect(target?.resolutions).toEqual(['rollback', 'open'])
		})

		test('a gate refusal above a maintenance still running names the migration, and its roll back and open opens the environment and ends the maintenance', async () => {
			const { b, fake, state, deps, deployFirst, candidateRun, operations, dataDeps } = await open()
			await deployFirst()
			state.failure = 'committed'
			fake.resets = false
			const second = await candidateRun([FIRST, SECOND])
			await executeDeploy(deps(), { runId: second })
			const [failed] = await operations()
			if (failed === undefined) throw new Error('no migration')
			fake.rewinds.get('application')?.sentinels.delete(failed.id)
			fake.ledger = fake.ledger.filter((row) => row.name !== SECOND)
			// The object stops answering: the maintenance stays running, then an open recovery of it is refused by the gate.
			fake.fault = (sent) => sent.op === 'state' ? 'down' : undefined
			const maintenance = await startMaintenance(dataDeps(), { ...TARGET, mode: 'read-only', actor: 'user:ada' })
			if (maintenance.kind !== 'driven') throw new Error(`maintenance not driven: ${maintenance.kind}`)
			expect(maintenance.operation).toMatchObject({ state: 'running' })
			fake.fault = () => undefined
			const refused = await startRecovery(dataDeps(), { ...TARGET, operationId: maintenance.operation.id, resolution: 'open', actor: 'user:ops' })
			if (refused.kind !== 'driven') throw new Error(`recovery not driven: ${refused.kind}`)
			expect(refused.operation).toMatchObject({ state: 'failed', error_code: REWOUND_BEFORE_ROLLBACK_CODE })
			expect(await b.repositories.dataOperations.get(maintenance.operation.id)).toMatchObject({ state: 'running' })
			expect(await recoveryTarget(dataDeps(), TARGET)).toMatchObject({
				operation: { id: failed.id },
				resolutions: ['rollback', 'open'],
				stoppedBy: { id: refused.operation.id },
			})
			const rolled = await startRecovery(dataDeps(), { ...TARGET, operationId: failed.id, resolution: 'rollback', actor: 'user:ops' })
			expect(rolled).toMatchObject({ kind: 'driven', operation: { state: 'succeeded' } })
			expect(await recoveryTarget(dataDeps(), TARGET)).toBeNull()
			expect(await recordedMaintenance(b, TARGET)).toBe('open')
			// The maintenance is in no chain the recovery retires, yet the open retires it: no pass drives it on, and a request
			// that follows it settles by its record.
			expect(await b.repositories.dataOperations.get(maintenance.operation.id)).toMatchObject({ state: 'failed', error_code: 'recovered_open' })
			expect(await recordedMaintenance(b, TARGET)).toBe('open')
			fake.sent.length = 0
			expect(await advanceDataOperation(dataDeps(), maintenance.operation.id)).toMatchObject({ kind: 'refused', reason: 'superseded' })
			expect(fake.requests()).toEqual([])
		})

		test('a failed migration a roll back and open may recover is the target with both; an open that succeeds past it leaves none', async () => {
			const { state, deps, deployFirst, candidateRun, operations, dataDeps } = await open()
			await deployFirst()
			state.failure = 'rolled_back'
			state.rollbackOutcome = { state: 'failed' }
			const older = await candidateRun([FIRST, SECOND])
			await executeDeploy(deps(), { runId: older })
			const [eligible] = await operations()
			if (eligible === undefined) throw new Error('no migration')
			expect(await recoveryTarget(dataDeps(), TARGET)).toMatchObject({
				operation: { id: eligible.id },
				resolutions: ['rollback', 'open'],
				stoppedBy: null,
			})
			const closed = await startMaintenance(dataDeps(), { ...TARGET, mode: 'open', actor: 'user:ada' })
			expect(closed).toMatchObject({ kind: 'driven', operation: { state: 'succeeded' } })
			expect(await recoveryTarget(dataDeps(), TARGET)).toBeNull()
		})

		test('a roll back and open past an outstanding arm verifies first: a present sentinel fails it as not_rewound, and open opens', async () => {
			const { b, fake, state, deps, deployFirst, candidateRun, operations, dataDeps } = await open()
			await deployFirst()
			state.failure = 'committed'
			fake.resets = false
			const second = await candidateRun([FIRST, SECOND])
			await executeDeploy(deps(), { runId: second })
			const [failed] = await operations()
			if (failed === undefined) throw new Error('no migration')
			expect(failed).toMatchObject({ state: 'failed', error_code: REWIND_FAILED_CODE, rewind_outcome: null })
			expect(toDataOperationDto(failed)).toMatchObject({ rollbackAndOpen: true })
			fake.sent.length = 0
			state.deploys.length = 0
			const rolled = await startRecovery(dataDeps(), { ...TARGET, operationId: failed.id, resolution: 'rollback', actor: 'user:ops' })
			expect(rolled).toMatchObject({ kind: 'driven', operation: { state: 'failed', error_code: NOT_REWOUND_CODE } })
			expect(fake.requests()).toEqual(['inspect', 'state application inspect @3', 'restore application verify'])
			expect(state.deploys).toEqual([])
			const spent = await b.repositories.dataOperations.get(failed.id)
			if (spent === null) throw new Error('the migration vanished')
			expect(spent).toMatchObject({ rewind_outcome: null, rewind_verified: spent.rewind_arms })
			expect(toDataOperationDto(spent)).toMatchObject({ rollbackAndOpen: false })
			// Its exit is an open recovery of the failed recovery: nothing is armed any more.
			const opened = await startRecovery(dataDeps(), {
				...TARGET,
				operationId: rolled.kind === 'driven' ? rolled.operation.id : '',
				resolution: 'open',
				actor: 'user:ops',
			})
			expect(opened).toMatchObject({ kind: 'driven', operation: { state: 'succeeded' } })
			expect(await recordedMaintenance(b, TARGET)).toBe('open')
		})

		test('a roll back and open whose deploy fails stays inspect; the next one deploys a fresh run and opens', async () => {
			const { b, fake, state, deps, locks, deployFirst, candidateRun, operations, dataDeps, runStatus } = await open()
			await deployFirst()
			expect((await fixtureProtect(b.repositories.registry, locks, TARGET, true))?.protected).toBe(1)
			state.failure = 'rolled_back'
			state.rollbackOutcome = { state: 'failed' }
			const second = await candidateRun([FIRST, SECOND], 'webhook')
			await executeDeploy(deps(), { runId: second })
			const [failed] = await operations()
			expect(failed).toMatchObject({ state: 'failed', error_code: MIGRATION_FAILED_CODE, step: 'restrict', target_mode: 'closed' })
			const first = await startRecovery(dataDeps(), { ...TARGET, operationId: failed?.id ?? '', resolution: 'rollback', actor: 'user:ops' })
			if (first.kind !== 'driven') throw new Error(`recovery not driven: ${first.kind}`)
			expect(first.operation).toMatchObject({ state: 'failed', error_code: ROLLBACK_FAILED_CODE, step: 'revert', target_mode: 'inspect' })
			expect(await recordedMaintenance(b, TARGET)).toBe('unsettled')
			expect(fake.published.get(`${APP}/${ENV}/application`)).toMatchObject({ mode: 'inspect' })
			state.rollbackOutcome = { state: 'succeeded' }
			const again = await startRecovery(dataDeps(), { ...TARGET, operationId: first.operation.id, resolution: 'rollback', actor: 'user:ops' })
			if (again.kind !== 'driven') throw new Error(`recovery not driven: ${again.kind}`)
			expect(again.operation).toMatchObject({ state: 'succeeded', recovers_operation_id: failed?.id })
			// A fresh run, never the failed one; the protected environment's deploy-request decision exempts it as the record names it.
			expect(again.operation.revert_run_id).not.toBe(first.operation.revert_run_id)
			expect(await runStatus(first.operation.revert_run_id ?? '')).toBe('failed')
			expect(await b.repositories.runs.getRun(again.operation.revert_run_id ?? '')).toMatchObject({ status: 'succeeded', trigger: 'manual' })
			expect(await recordedMaintenance(b, TARGET)).toBe('open')
		})

		test('roll back and open is refused for a committed migration that is not rewound and not armed', async () => {
			const { fake, state, deps, deployFirst, candidateRun, operations, dataDeps } = await open()
			await deployFirst()
			state.failure = 'committed'
			// A record without its bookmark is never rewound; with a `dataLoss` line the object closes for an operator.
			fake.recordBookmark = null
			const drops = await candidateRun([FIRST, DROPS])
			await executeDeploy(deps(), { runId: drops })
			const [failed] = await operations()
			expect(failed).toMatchObject({ state: 'failed', step: 'restrict' })
			expect(await startRecovery(dataDeps(), { ...TARGET, operationId: failed?.id ?? '', resolution: 'rollback', actor: 'user:ops' })).toEqual({
				kind: 'refused',
				reason: 'not_recoverable',
			})
		})

		test('a recovery open while the rewound object waits out check is refused before the deadline and allowed after it', async () => {
			const { b, fake, state, deps, deployFirst, candidateRun, operations, dataDeps, stopInNextWait, advance } = await open()
			await deployFirst()
			fake.rewoundLedger = [...fake.ledger]
			state.failure = 'committed'
			// Control stops in the wait that follows the rollback deploy's success.
			state.onRollback = () => {
				stopInNextWait()
				return Promise.resolve()
			}
			const second = await candidateRun([FIRST, SECOND])
			await executeDeploy(deps(), { runId: second })
			const [stuck] = await operations()
			expect(stuck).toMatchObject({ state: 'running', step: 'check', target_mode: 'inspect', rewind_outcome: 'rewound' })
			expect((await b.repositories.runs.getRun(stuck?.revert_run_id ?? ''))?.status).toBe('succeeded')
			const early = await startRecovery(dataDeps(), { ...TARGET, operationId: stuck?.id ?? '', resolution: 'open', actor: 'user:ops' })
			expect(early).toMatchObject({ kind: 'driven', operation: { state: 'failed', error_code: REWOUND_BEFORE_ROLLBACK_CODE } })
			expect(fake.requests().filter((request) => request.includes(' open @')).slice(1)).toEqual([])
			advance(NEW_VERSION_DEADLINE_S * 1000)
			const late = await startRecovery(dataDeps(), { ...TARGET, operationId: stuck?.id ?? '', resolution: 'open', actor: 'user:ops' })
			expect(late).toMatchObject({ kind: 'driven', operation: { state: 'succeeded' } })
			expect(fake.published.get(`${APP}/${ENV}/application`)).toMatchObject({ mode: 'open' })
			expect(await b.repositories.dataOperations.get(stuck?.id ?? '')).toMatchObject({ state: 'failed', error_code: 'recovered_open' })
		})

		test('the rewind is never asked for again once the rollback deploy started: a successor settles the rollback in inspect', async () => {
			const { b, fake, state, deps, locks, deployFirst, candidateRun, timeline, operations, steal, pass } = await open()
			await deployFirst()
			fake.rewoundLedger = [...fake.ledger]
			state.failure = 'committed'
			state.onRollback = steal
			const second = await candidateRun([FIRST, SECOND])
			await executeDeploy(deps(), { runId: second })
			const [stuck] = await operations()
			expect(stuck).toMatchObject({ state: 'running', step: 'revert', target_mode: 'inspect', rewind_outcome: 'rewound' })
			state.onRollback = () => Promise.resolve()
			fake.sent.length = 0
			state.deploys.length = 0
			await locks.release(KEY, 'thief')
			await pass()
			await pass()
			expect(timeline().filter((request) => request.startsWith('restore'))).toEqual([])
			expect(timeline()[0]).toBe('state application inspect @3')
			expect(state.deploys).toEqual([])
			expect(await b.repositories.dataOperations.get(stuck?.id ?? '')).toMatchObject({ state: 'failed', error_code: MIGRATION_REVERTED_CODE })
			expect(await recordedMaintenance(b, TARGET)).toBe('open')
		})

		test('a rollback that never answers ok by the deadline closes the object and fails the migration', async () => {
			const { b, state, deps, deployFirst, candidateRun, timeline, operations } = await open()
			await deployFirst()
			state.failure = 'rolled_back'
			state.rollbackPreviousAnswers = 1_000
			const second = await candidateRun([FIRST, SECOND])
			expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'failed' })
			expect(timeline().slice(-2)).toEqual(['migrate @1', 'state application closed @2'])
			expect(timeline().filter((request) => request === 'migrate @1')).toHaveLength(1 + ASKS_TO_DEADLINE)
			expect(await operations()).toMatchObject([{ state: 'failed', error_code: MIGRATION_FAILED_CODE, step: 'restrict', target_mode: 'closed' }])
			expect(await recordedMaintenance(b, TARGET)).toBe('unsettled')
		})

		test('a rollback deploy that fails closes the object at once', async () => {
			const { b, state, deps, deployFirst, candidateRun, timeline, operations } = await open()
			await deployFirst()
			state.failure = 'rolled_back'
			state.rollbackOutcome = { state: 'failed' }
			const second = await candidateRun([FIRST, SECOND])
			expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'failed' })
			expect(timeline().slice(-3)).toEqual(['migrate @1', 'rollback deploy', 'state application closed @2'])
			const [operation] = await operations()
			expect(operation).toMatchObject({ state: 'failed', error_code: MIGRATION_FAILED_CODE, step: 'restrict' })
			expect((await b.repositories.runs.getRun(operation?.revert_run_id ?? ''))?.status).toBe('failed')
		})

		test('a deploy that failed before it uploaded anything leaves the environment open and asks nothing', async () => {
			const { b, fake, state, deps, deployFirst, candidateRun, operations } = await open()
			await deployFirst()
			state.outcome = { state: 'failed', untouched: true }
			const second = await candidateRun([FIRST, SECOND])
			expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'failed' })
			expect(fake.requests()).toEqual(['inspect'])
			expect(await operations()).toMatchObject([{ state: 'failed', error_code: DEPLOY_NOT_STARTED_CODE, step: 'deploy', target_mode: 'open' }])
			expect(await recordedMaintenance(b, TARGET)).toBe('open')
		})

		test('a lost lease stops the operation before the rollback deploy, and a successor carries on from the migrate step', async () => {
			const { b, fake, state, deps, locks, deployFirst, candidateRun, timeline, operations, steal, pass } = await open()
			await deployFirst()
			state.failure = 'rolled_back'
			fake.fault = async (sent) => {
				if (sent.op === 'migrate') await steal()
				return undefined
			}
			const second = await candidateRun([FIRST, SECOND])
			await executeDeploy(deps(), { runId: second })
			const [stuck] = await operations()
			expect(stuck).toMatchObject({ state: 'running', step: 'migrate', migration_failure: null, revert_run_id: null })
			expect(state.deploys.filter((deploy) => deploy.rollback)).toEqual([])
			// The holder that took the lease died: the maintenance pass fences above every generation and asks again.
			fake.fault = () => undefined
			fake.sent.length = 0
			state.deploys.length = 0
			await locks.release(KEY, 'thief')
			expect(await pass()).toMatchObject({ resumed: 1, failed: 1 })
			expect(timeline().slice(0, 4)).toEqual(['state application open @2', 'migrate @2', 'rollback deploy', 'migrate @2'])
			expect(await b.repositories.dataOperations.get(stuck?.id ?? '')).toMatchObject({
				state: 'failed',
				error_code: MIGRATION_REVERTED_CODE,
				migration_failure: 'rolled_back',
			})
			expect(await recordedMaintenance(b, TARGET)).toBe('open')
			expect((await b.repositories.runs.getRun(second))?.status).toBe('failed')
		})

		test('a rollback deploy its provider leaves running stays at revert; the next pass settles it, then waits for the ok', async () => {
			const { b, fake, state, deps, deployFirst, candidateRun, operations, pass } = await open()
			await deployFirst()
			state.failure = 'rolled_back'
			state.rollbackOutcome = { state: 'running' }
			state.settlement = 'running'
			const second = await candidateRun([FIRST, SECOND])
			expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'failed' })
			const [stuck] = await operations()
			expect(stuck).toMatchObject({ state: 'running', step: 'revert', migration_failure: 'rolled_back' })
			const rollback = stuck?.revert_run_id ?? ''
			expect((await b.repositories.runs.getRun(rollback))?.status).toBe('running')
			expect(await recordedMaintenance(b, TARGET)).toBe('unsettled')
			fake.sent.length = 0
			state.settlement = 'succeeded'
			expect(await pass()).toMatchObject({ resumed: 1, failed: 1 })
			// No second rollback run: the successor settled the one the record names, as a rollback.
			expect(state.deploys.filter((deploy) => deploy.rollback)).toHaveLength(1)
			const settled = state.reconciled.filter((reconciled) => reconciled.runId === rollback)
			expect(settled.length).toBeGreaterThan(0)
			expect(settled.every((reconciled) => reconciled.immediate)).toBe(true)
			expect(state.reconciled.filter((reconciled) => reconciled.runId !== rollback && reconciled.immediate)).toEqual([])
			expect((await b.repositories.runs.getRun(rollback))?.status).toBe('succeeded')
			expect(fake.requests().slice(0, 2)).toEqual(['state application open @2', 'migrate @2'])
			expect(await b.repositories.dataOperations.get(stuck?.id ?? '')).toMatchObject({ state: 'failed', error_code: MIGRATION_REVERTED_CODE })
		})

		test("a protected environment's rollback deploy runs without the deploy-request decision: the record names it", async () => {
			const { b, state, deps, locks, deployFirst, candidateRun, operations, runStatus } = await open()
			await deployFirst()
			expect((await fixtureProtect(b.repositories.registry, locks, TARGET, true))?.protected).toBe(1)
			state.failure = 'rolled_back'
			const second = await candidateRun([FIRST, SECOND], 'webhook')
			expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'failed' })
			const [operation] = await operations()
			expect(operation).toMatchObject({ state: 'failed', error_code: MIGRATION_REVERTED_CODE, target_mode: 'open' })
			expect(await b.repositories.runs.getRun(operation?.revert_run_id ?? '')).toMatchObject({ status: 'succeeded', trigger: 'manual' })
			expect(await recordedMaintenance(b, TARGET)).toBe('open')
			// A non-person's own manual run is still decided by deploy-request, which refuses it.
			const own = uuidv7()
			await b.repositories.runs.createRun({ id: own, appId: APP, env: ENV, ref: 'refs/heads/main', trigger: 'manual', actor: 'service:operator' })
			expect(await executeDeploy(deps(), { runId: own })).toEqual({ runId: own, status: 'failed' })
			expect(await runStatus(second)).toBe('failed')
		})

		test('a failed version that boots after all while the rollback deploys is told apart by its version: closed for an operator', async () => {
			const { b, fake, state, deps, deployFirst, candidateRun, timeline, operations } = await open()
			await deployFirst()
			state.failure = 'record_unwritable'
			// After the rollback's deploy the failed version still answers once, and its retried boot now succeeds.
			state.rollbackPreviousAnswers = 1
			state.onRollback = () => {
				fake.recovers = true
				return Promise.resolve()
			}
			const second = await candidateRun([FIRST, SECOND])
			expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'failed' })
			expect(timeline().slice(-3)).toEqual(['rollback deploy', 'migrate @1', 'state application closed @2'])
			expect(await operations()).toMatchObject([{
				state: 'failed',
				error_code: MIGRATION_FAILED_CODE,
				step: 'restrict',
				target_mode: 'closed',
				migration_failure: 'record_unwritable',
				candidate_version: 'version-0003',
				candidate_recovered: 1,
			}])
			expect(await recordedMaintenance(b, TARGET)).toBe('unsettled')
		})

		test('a recovered candidate holds its migration: roll back and open is refused; an open recovery and a fix-forward deploy are its exit', async () => {
			const { b, fake, state, deps, run, deployFirst, candidateRun, operations, dataDeps } = await open()
			await deployFirst()
			state.failure = 'record_unwritable'
			state.rollbackPreviousAnswers = 1
			state.onRollback = () => {
				fake.recovers = true
				return Promise.resolve()
			}
			const second = await candidateRun([FIRST, SECOND])
			await executeDeploy(deps(), { runId: second })
			const [closed] = await operations()
			if (closed === undefined) throw new Error('no migration')
			expect(closed).toMatchObject({ state: 'failed', migration_failure: 'record_unwritable', candidate_recovered: 1 })
			// The failed version's retried boot migrated: rolling back would run the old code over the candidate's schema.
			expect(fake.ledger.map((row) => row.name)).toEqual([FIRST, SECOND])
			expect(toDataOperationDto(closed)).toMatchObject({ rollbackAndOpen: false })
			expect(await startRecovery(dataDeps(), { ...TARGET, operationId: closed.id, resolution: 'rollback', actor: 'user:ops' })).toEqual({
				kind: 'refused',
				reason: 'not_recoverable',
			})
			const opened = await startRecovery(dataDeps(), { ...TARGET, operationId: closed.id, resolution: 'open', actor: 'user:ops' })
			expect(opened).toMatchObject({ kind: 'driven', operation: { state: 'succeeded' } })
			expect(await recordedMaintenance(b, TARGET)).toBe('open')
			state.rollbackPreviousAnswers = 0
			const fix = await run()
			expect(await executeDeploy(deps(), { runId: fix })).toEqual({ runId: fix, status: 'succeeded' })
		})

		test('a failed version that committed its migration unseen: verify finds it in the ledger, closes, and roll back and open is refused', async () => {
			const { b, fake, state, deps, run, deployFirst, candidateRun, timeline, operations, dataDeps } = await open()
			await deployFirst()
			state.failure = 'rolled_back'
			// The failed version's retried boot committed before the rollback replaced it, and its ok never reached Control.
			state.onRollback = () => {
				fake.ledger.push({ bundle: 'app', name: SECOND, checksum: sha256Hex(migrationText(SECOND)), appliedAt: '2027-01-14T09:00:00.000Z' })
				return Promise.resolve()
			}
			const second = await candidateRun([FIRST, SECOND])
			expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'failed' })
			expect(timeline().slice(-5)).toEqual(['rollback deploy', 'migrate @1', 'state application inspect @2', 'inspect', 'state application closed @3'])
			const [closed] = await operations()
			if (closed === undefined) throw new Error('no migration')
			expect(closed).toMatchObject({
				state: 'failed',
				error_code: MIGRATION_FAILED_CODE,
				step: 'restrict',
				target_mode: 'closed',
				migration_failure: 'rolled_back',
				candidate_recovered: 1,
			})
			expect(fake.published.get(`${APP}/${ENV}/application`)).toEqual({ generation: 3, mode: 'closed' })
			expect(toDataOperationDto(closed)).toMatchObject({ rollbackAndOpen: false })
			expect(await recoveryTarget(dataDeps(), TARGET)).toMatchObject({ operation: { id: closed.id }, resolutions: ['open'] })
			expect(await startRecovery(dataDeps(), { ...TARGET, operationId: closed.id, resolution: 'rollback', actor: 'user:ops' })).toEqual({
				kind: 'refused',
				reason: 'not_recoverable',
			})
			// Its exits: an open recovery opens it as it is, and a fix-forward deploy replaces it.
			const opened = await startRecovery(dataDeps(), { ...TARGET, operationId: closed.id, resolution: 'open', actor: 'user:ops' })
			expect(opened).toMatchObject({ kind: 'driven', operation: { state: 'succeeded' } })
			expect(await recordedMaintenance(b, TARGET)).toBe('open')
			const fix = await run()
			expect(await executeDeploy(deps(), { runId: fix })).toEqual({ runId: fix, status: 'succeeded' })
		})

		test('an unanswered ledger read at verify opens nothing: the step waits in inspect, and the next pass reads it and opens', async () => {
			const { b, fake, state, deps, deployFirst, candidateRun, timeline, operations, pass } = await open()
			await deployFirst()
			state.failure = 'rolled_back'
			let down = false
			state.onRollback = () => {
				down = true
				return Promise.resolve()
			}
			fake.fault = (sent) => down && sent.op === 'inspect' ? 'down' : undefined
			const second = await candidateRun([FIRST, SECOND])
			expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'failed' })
			const afterRollback = timeline().slice(timeline().indexOf('rollback deploy') + 1)
			expect(afterRollback.filter((request) => request.startsWith('state application open'))).toEqual([])
			const [waiting] = await operations()
			expect(waiting).toMatchObject({ state: 'running', step: 'verify', target_mode: 'inspect', candidate_recovered: 0 })
			expect(fake.published.get(`${APP}/${ENV}/application`)).toMatchObject({ mode: 'inspect' })
			expect(await recordedMaintenance(b, TARGET)).toBe('unsettled')
			down = false
			fake.fault = () => undefined
			await pass()
			expect(await b.repositories.dataOperations.get(waiting?.id ?? '')).toMatchObject({ state: 'failed', error_code: MIGRATION_REVERTED_CODE })
			expect(await recordedMaintenance(b, TARGET)).toBe('open')
		})

		test('a run without its snapshot cannot prove the migration absent at verify: closed for an operator, and roll back and open stays offered', async () => {
			const { b, fake, state, deps, deployFirst, candidateRun, operations } = await open()
			await deployFirst()
			state.failure = 'rolled_back'
			let second = ''
			state.onRollback = async () => {
				await b.db.prepare('UPDATE runs SET snapshot_json = NULL WHERE id = ?').bind(second).run()
			}
			second = await candidateRun([FIRST, SECOND])
			expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'failed' })
			const [closed] = await operations()
			if (closed === undefined) throw new Error('no migration')
			expect(closed).toMatchObject({ state: 'failed', error_code: MIGRATION_FAILED_CODE, step: 'restrict', candidate_recovered: 0 })
			expect(fake.published.get(`${APP}/${ENV}/application`)).toMatchObject({ mode: 'closed' })
			expect(toDataOperationDto(closed)).toMatchObject({ rollbackAndOpen: true })
		})

		for (const ledger of ['applied', 'snapshot', 'unanswered'] as const) {
			const named = ledger === 'applied' ? 'finds the migration' : ledger === 'snapshot' ? 'has no snapshot to compare' : 'gets no answer'
			test(`a roll back and open whose ledger read ${named} opens nothing`, async () => {
				const { b, fake, state, deps, deployFirst, candidateRun, operations, dataDeps, timeline, pass } = await open()
				await deployFirst()
				state.failure = 'rolled_back'
				state.rollbackOutcome = { state: 'failed' }
				const second = await candidateRun([FIRST, SECOND])
				await executeDeploy(deps(), { runId: second })
				const [failed] = await operations()
				if (failed === undefined) throw new Error('no migration')
				expect(failed).toMatchObject({ state: 'failed', error_code: MIGRATION_FAILED_CODE, candidate_recovered: 0 })
				state.rollbackOutcome = { state: 'succeeded' }
				state.onRollback = async () => {
					if (ledger === 'applied') {
						fake.ledger.push({ bundle: 'app', name: SECOND, checksum: sha256Hex(migrationText(SECOND)), appliedAt: '2027-01-14T09:00:00.000Z' })
					} else if (ledger === 'snapshot') {
						await b.db.prepare('UPDATE runs SET snapshot_json = NULL WHERE id = ?').bind(second).run()
					} else {
						fake.fault = (sent) => sent.op === 'inspect' ? 'down' : undefined
					}
				}
				fake.sent.length = 0
				state.deploys.length = 0
				const rolled = await startRecovery(dataDeps(), { ...TARGET, operationId: failed.id, resolution: 'rollback', actor: 'user:ops' })
				if (rolled.kind !== 'driven') throw new Error(`recovery not driven: ${rolled.kind}`)
				expect(timeline().filter((request) => request.startsWith('state application open'))).toEqual([])
				expect(fake.published.get(`${APP}/${ENV}/application`)).toMatchObject({ mode: 'inspect' })
				const migration = await b.repositories.dataOperations.get(failed.id)
				if (migration === null) throw new Error('the migration vanished')
				// Only a migration found in the ledger is recorded as landed; otherwise a roll back and open may try again.
				expect(migration.candidate_recovered).toBe(ledger === 'applied' ? 1 : 0)
				expect(toDataOperationDto(migration)).toMatchObject({ rollbackAndOpen: ledger !== 'applied' })
				if (ledger === 'unanswered') {
					// No answer is no proof either way: the step stays under its fence, and the next pass reads the ledger and opens.
					expect(rolled.operation).toMatchObject({ state: 'running', step: 'check', target_mode: 'inspect' })
					fake.fault = () => undefined
					await pass()
					expect(await b.repositories.dataOperations.get(rolled.operation.id)).toMatchObject({ state: 'succeeded' })
				} else {
					expect(rolled.operation).toMatchObject({ state: 'failed', error_code: NOT_REWOUND_CODE, step: 'check', target_mode: 'inspect' })
					const opened = await startRecovery(dataDeps(), { ...TARGET, operationId: rolled.operation.id, resolution: 'open', actor: 'user:ops' })
					expect(opened).toMatchObject({ kind: 'driven', operation: { state: 'succeeded' } })
				}
				expect(await recordedMaintenance(b, TARGET)).toBe('open')
			})
		}

		for (const landed of [true, false]) {
			test(`a roll back and open an older release left at open reads the ledger under inspect before a successor opens: ${landed ? 'found, not_rewound' : 'absent, opens'}`, async () => {
				const { b, fake, state, deps, deployFirst, candidateRun, operations, dataDeps, timeline, pass, stopInNextWait } = await open()
				await deployFirst()
				state.failure = 'rolled_back'
				state.rollbackOutcome = { state: 'failed' }
				const second = await candidateRun([FIRST, SECOND])
				await executeDeploy(deps(), { runId: second })
				const [failed] = await operations()
				if (failed === undefined) throw new Error('no migration')
				state.rollbackOutcome = { state: 'succeeded' }
				// The holder dies in the wait after the rollback deploy; the failed version committed unseen before the fence.
				state.onRollback = () => {
					stopInNextWait()
					if (landed) {
						fake.ledger.push({ bundle: 'app', name: SECOND, checksum: sha256Hex(migrationText(SECOND)), appliedAt: '2027-01-14T09:00:00.000Z' })
					}
					return Promise.resolve()
				}
				await expect(startRecovery(dataDeps(), { ...TARGET, operationId: failed.id, resolution: 'rollback', actor: 'user:ops' })).rejects.toThrow(
					'the holder stopped',
				)
				const [recovery] = await operations()
				if (recovery === undefined) throw new Error('no recovery')
				expect(recovery).toMatchObject({ kind: 'recovery', state: 'running', step: 'check', recovery_rollback: 1 })
				// What an older release recorded once its wait passed: `open` at a new generation, with no ledger read.
				const generation = await b.repositories.dataOperations.allocateGeneration(APP, ENV)
				await b.db
					.prepare(`UPDATE app_env_data_operations SET step = 'open', target_mode = 'open', generation = ? WHERE id = ?`)
					.bind(generation, recovery.id)
					.run()
				await b.db.prepare('DELETE FROM deploy_locks WHERE lock_key = ?').bind(KEY).run()
				fake.sent.length = 0
				state.deploys.length = 0
				await pass()
				const requests = timeline()
				// The successor fences `inspect` and reads the ledger before anything opens.
				expect(requests.slice(0, 2)).toEqual([`state application inspect @${generation + 1}`, 'inspect'])
				const settled = await b.repositories.dataOperations.get(recovery.id)
				if (landed) {
					expect(requests.filter((request) => request.startsWith('state application open'))).toEqual([])
					expect(settled).toMatchObject({ state: 'failed', error_code: NOT_REWOUND_CODE })
					expect(await b.repositories.dataOperations.get(failed.id)).toMatchObject({ candidate_recovered: 1 })
					expect(fake.published.get(`${APP}/${ENV}/application`)).toMatchObject({ mode: 'inspect' })
				} else {
					expect(requests[2]).toBe(`state application open @${generation + 2}`)
					expect(settled).toMatchObject({ state: 'succeeded' })
					expect(await recordedMaintenance(b, TARGET)).toBe('open')
				}
				expect(state.deploys).toEqual([])
			})
		}

		test('without the version binding no ok can be told from the failed version: the wait runs to its deadline, then closes', async () => {
			const { state, fake, deps, deployFirst, candidateRun, timeline, operations } = await open()
			await deployFirst()
			fake.versioned = false
			state.failure = 'rolled_back'
			const second = await candidateRun([FIRST, SECOND])
			expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'failed' })
			const afterRollback = timeline().slice(timeline().indexOf('rollback deploy') + 1)
			expect(afterRollback.filter((request) => request === 'migrate @1')).toHaveLength(ASKS_TO_DEADLINE)
			expect(afterRollback.at(-1)).toBe('state application closed @2')
			expect(await operations()).toMatchObject([{ state: 'failed', error_code: MIGRATION_FAILED_CODE, candidate_version: null, candidate_recovered: 0 }])
		})

		test('the rollback redeploys the last commit that deployed: a dry run after it is not one', async () => {
			const { b, state, deps, locks, run, deployFirst, candidateRun, operations } = await open()
			const first = await deployFirst()
			// A dry run of another commit succeeded after the last deploy, and deployed nothing.
			const dry = await run()
			const runs = fixtureRuns(b.repositories.runs, locks)
			await runs.start(dry)
			await runs.commit(dry, 'f'.repeat(40))
			await runs.finish(dry, 'succeeded')
			expect((await b.repositories.runs.getLatestSucceededRun(TARGET))?.id).toBe(dry)
			state.failure = 'rolled_back'
			const second = await candidateRun([FIRST, SECOND])
			expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'failed' })
			const [operation] = await operations()
			expect(operation).toMatchObject({ state: 'failed', error_code: MIGRATION_REVERTED_CODE })
			const rollback = await b.repositories.runs.getRun(operation?.revert_run_id ?? '')
			expect(rollback?.commit_sha).toBe((await b.repositories.runs.getRun(first))?.commit_sha)
			expect(state.deploys.filter((deploy) => deploy.rollback).map((deploy) => deploy.migrations)).toEqual([[FIRST]])
		})

		for (const failure of [null, 'rolled_back'] as const) {
			test(`a candidate its provider accepted and then failed is still asked: ${failure === null ? 'an ok fails it as deploy_failed' : 'a 422 recovers it'}`, async () => {
				const { b, state, deps, deployFirst, candidateRun, operations, runStatus } = await open()
				await deployFirst()
				state.outcome = { state: 'failed' }
				state.failure = failure
				const second = await candidateRun([FIRST, SECOND])
				expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'failed' })
				const [operation] = await operations()
				if (failure === null) {
					expect(operation).toMatchObject({ state: 'failed', error_code: DEPLOY_FAILED_CODE, step: 'migrate', deployed: 0 })
					expect(state.deploys.filter((deploy) => deploy.rollback)).toEqual([])
				} else {
					expect(operation).toMatchObject({ state: 'failed', error_code: MIGRATION_REVERTED_CODE, migration_failure: failure, deployed: 0 })
				}
				expect(await runStatus(second)).toBe('failed')
				expect(await recordedMaintenance(b, TARGET)).toBe('open')
			})
		}

		test('a lease lost during the rollback deploy stops at revert; a successor fences and settles the same rollback run', async () => {
			const { b, fake, state, deps, locks, deployFirst, candidateRun, timeline, operations, steal, pass, runStatus } = await open()
			await deployFirst()
			state.failure = 'rolled_back'
			state.onRollback = steal
			const second = await candidateRun([FIRST, SECOND])
			await executeDeploy(deps(), { runId: second })
			const [stuck] = await operations()
			expect(stuck).toMatchObject({ state: 'running', step: 'revert', migration_failure: 'rolled_back' })
			const rollback = stuck?.revert_run_id ?? ''
			expect(await runStatus(rollback)).toBe('running')
			// The candidate's run ended before the rollback ran, as the environment runs one run at a time.
			expect(await runStatus(second)).toBe('failed')
			state.onRollback = () => Promise.resolve()
			fake.sent.length = 0
			state.deploys.length = 0
			await locks.release(KEY, 'thief')
			expect(await pass()).toMatchObject({ resumed: 1, failed: 1 })
			// No second rollback run: the successor settled the one the record names, then fenced above the predecessor.
			expect(state.deploys).toEqual([])
			expect(await runStatus(rollback)).toBe('succeeded')
			expect(timeline().slice(0, 2)).toEqual(['state application open @2', 'migrate @2'])
			expect(await b.repositories.dataOperations.get(stuck?.id ?? '')).toMatchObject({ state: 'failed', error_code: MIGRATION_REVERTED_CODE })
		})

		test("a lease lost while check waits stops there; a successor fences above it and takes the rollback's ok", async () => {
			const { b, fake, state, deps, locks, deployFirst, candidateRun, timeline, operations, steal, pass, runStatus } = await open()
			await deployFirst()
			state.failure = 'rolled_back'
			state.rollbackPreviousAnswers = 1
			let asked = 0
			fake.fault = async (sent) => {
				if (sent.op === 'migrate' && ++asked === 2) await steal()
				return undefined
			}
			const second = await candidateRun([FIRST, SECOND])
			await executeDeploy(deps(), { runId: second })
			const [stuck] = await operations()
			expect(stuck).toMatchObject({ state: 'running', step: 'check', migration_failure: 'rolled_back' })
			fake.fault = () => undefined
			fake.sent.length = 0
			state.deploys.length = 0
			await locks.release(KEY, 'thief')
			expect(await pass()).toMatchObject({ resumed: 1, failed: 1 })
			// The lost holder burned generation 2 on its way to `verify`; the successor takes the ok, reads the ledger, and opens.
			expect(timeline().slice(0, 5)).toEqual([
				'state application open @3',
				'migrate @3',
				'state application inspect @4',
				'inspect',
				'state application open @5',
			])
			expect(state.deploys).toEqual([])
			expect(await b.repositories.dataOperations.get(stuck?.id ?? '')).toMatchObject({ state: 'failed', error_code: MIGRATION_REVERTED_CODE })
			expect(await runStatus(second)).toBe('failed')
		})

		test('a wait the pass paused resumes past its recorded deadline: it asks once more, then fails as unconfirmed', async () => {
			const { b, state, deps, deployFirst, candidateRun, operations, migrates, pass, advance, stopInNextWait, runStatus } = await open()
			await deployFirst()
			state.previousAnswers = 1_000
			stopInNextWait()
			const second = await candidateRun([FIRST, SECOND])
			await executeDeploy(deps(), { runId: second })
			// The pass's own bound (4 minutes) ends before the wait's deadline (6): the operation stays running at migrate.
			expect(await pass()).toMatchObject({ resumed: 1, unfinished: 1 })
			const [paused] = await operations()
			expect(paused).toMatchObject({ state: 'running', step: 'migrate', deployed: 1 })
			// Its run is held: the reconciler sees the provider's success and leaves the run to the migration.
			expect(await reconcileProviderRuns(deps())).toMatchObject({ inProgress: 1, succeeded: 0 })
			expect(await runStatus(second)).toBe('running')
			advance(3_600_000)
			const before = migrates()
			expect(await pass()).toMatchObject({ resumed: 1, failed: 1 })
			expect(migrates() - before).toBe(1)
			expect(await b.repositories.dataOperations.get(paused?.id ?? '')).toMatchObject({ state: 'failed', error_code: MIGRATION_UNCONFIRMED_CODE })
			expect(await runStatus(second)).toBe('failed')
		})

		test('a held run whose migration ended without it, as a recovery that opened the environment, is settled by the reconciler', async () => {
			const { b, state, deps, deployFirst, candidateRun, operations, stopInNextWait, runStatus } = await open()
			await deployFirst()
			state.previousAnswers = 1_000
			stopInNextWait()
			const second = await candidateRun([FIRST, SECOND])
			await executeDeploy(deps(), { runId: second })
			const [stuck] = await operations()
			expect(stuck).toMatchObject({ state: 'running', step: 'migrate', deployed: 1 })
			expect(await runStatus(second)).toBe('running')
			await b.db.prepare("UPDATE app_env_data_operations SET state = 'failed', error_code = 'superseded' WHERE id = ?").bind(stuck?.id ?? '').run()
			expect(await reconcileProviderRuns(deps())).toMatchObject({ failed: 1 })
			expect(await runStatus(second)).toBe('failed')
		})

		describe('a candidate that holds an action through a relation only', () => {
			type IamApply = Parameters<IamSchemaPort['apply']>[0]
			const REMOVAL = { kind: 'grant', id: 'grant-1', actions: ['mail.read'], left: [] } as const
			const REMOVED = 'access: IAM revoked the grant grant-1 of `mail.read`, now held through a relation only'

			/** The contracts here have a job, whose key is not what these tests are about. */
			const NO_KEYS: WorkloadCredentialsPort = {
				reconcile: () => Promise.resolve({ variables: {}, expiresAt: null, slots: [] }),
				retire: () => Promise.resolve(),
				renew: () => Promise.resolve([]),
				sweepOrphanedCopies: () => Promise.resolve(0),
				retryRevocations: () => Promise.resolve({ revoked: 0, failed: 0 }),
				confirm: () => Promise.resolve(),
			}

			/** The opened harness whose first version lets a grant name the action, and an IAM double that would take one grant. */
			const openMail = async (take: (input: IamApply) => Promise<void> = () => Promise.resolve()) => {
				const h = await open()
				const applied: IamApply[] = []
				const iamSchema: IamSchemaPort = {
					apply: async (input) => {
						// As `fetch` does.
						input.signal.throwIfAborted()
						applied.push(input)
						if (input.keepDirectHolds === true || input.schema.relationActions === undefined) return
						await take(input)
						await input.onReconciled?.({ relationOnlyRemovals: [REMOVAL] })
					},
				}
				const deps = (): RunDeps => ({ ...h.deps(), iamSchema, workloadCredentials: NO_KEYS })
				h.state.contract = withMail(null)
				const first = await h.run()
				expect(await executeDeploy(deps(), { runId: first })).toEqual({ runId: first, status: 'succeeded' })
				h.fake.ledger = [{ bundle: 'app', name: FIRST, checksum: sha256Hex(migrationText(FIRST)), appliedAt: '2027-01-14T08:00:00.000Z' }]
				h.fake.bundled = [FIRST]
				h.fake.previous = null
				applied.length = 0
				h.state.contract = withMail('relation')
				/** Each schema IAM was asked to write: whether it holds the action so, and whether stored grants stay. */
				const writes = () =>
					applied.map(({ schema, keepDirectHolds }) => [schema.relationActions?.map(({ action }) => action) ?? [], keepDirectHolds === true])
				return { ...h, deps, writes }
			}

			test('takes no grant when its migration fails: the version before it is served again with every grant', async () => {
				const { state, deps, log, candidateRun, operations, writes, runStatus } = await openMail()
				state.failure = 'rolled_back'
				const second = await candidateRun([FIRST, SECOND])
				expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'failed' })
				const [operation] = await operations()
				expect(operation).toMatchObject({ state: 'failed', error_code: MIGRATION_REVERTED_CODE })
				expect(await runStatus(operation?.revert_run_id ?? '')).toBe('succeeded')
				expect(writes()).toEqual([[['mail.read'], true], [[], false]])
				expect(log(second)).not.toContain('access: IAM')
			})

			test('has the grants taken once its migration succeeded, and its log lists them', async () => {
				const { deps, log, candidateRun, writes } = await openMail()
				const second = await candidateRun([FIRST, SECOND])
				expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'succeeded' })
				expect(writes()).toEqual([[['mail.read'], true], [['mail.read'], false]])
				expect(log(second)).toContain(REMOVED)
			})

			test('succeeds when IAM does not take them then: they give nothing, and the next deploy takes them', async () => {
				const { deps, log, candidateRun } = await openMail(() => Promise.reject(new Error('connect ECONNREFUSED')))
				const second = await candidateRun([FIRST, SECOND])
				expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'succeeded' })
				expect(log(second)).toContain('the next deploy takes them: connect ECONNREFUSED')
			})

			test('has them taken before a version that lets a grant name the action again is published, or publishes nothing', async () => {
				let down = true
				const { state, deps, log, candidateRun, run, writes } = await openMail(() =>
					down ? Promise.reject(new Error('connect ECONNREFUSED')) : Promise.resolve()
				)
				const second = await candidateRun([FIRST, SECOND])
				await executeDeploy(deps(), { runId: second })
				state.contract = withMail(null)
				const deploys = state.deploys.length
				const refused = await run()
				expect(await executeDeploy(deps(), { runId: refused })).toEqual({ runId: refused, status: 'failed' })
				expect(log(refused)).toContain('so the version is not published: connect ECONNREFUSED')
				expect(state.deploys).toHaveLength(deploys)

				down = false
				const third = await run()
				expect(await executeDeploy(deps(), { runId: third })).toEqual({ runId: third, status: 'succeeded' })
				expect(log(third)).toContain(REMOVED)
				const [taken, ...after] = writes().slice(3)
				expect([taken, after.at(-1)]).toEqual([[['mail.read'], false], [[], false]])
			})

			test('succeeds when what the run declared cannot be read then, and says that the next deploy takes them', async () => {
				const { b, deps, log, candidateRun, operations, writes, runStatus } = await openMail()
				const { runs } = b.repositories
				const document = runs.document.bind(runs)
				const reading = spyOn(runs, 'document').mockImplementation(async (stored) => {
					if ((await operations())[0]?.state === 'succeeded') throw new Error('the bucket does not answer')
					return await document(stored)
				})
				onTestFinished(() => reading.mockRestore())
				const second = await candidateRun([FIRST, SECOND])
				expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'succeeded' })
				expect(await runStatus(second)).toBe('succeeded')
				expect(writes()).toEqual([[['mail.read'], true]])
				expect(log(second)).toContain('the next deploy takes them: the bucket does not answer')
			})

			test.each([['', false], [', also of a run somebody cancelled meanwhile', true]])(
				'has them taken by the successor of a holder that stopped after the migration succeeded%s',
				async (_, cancels) => {
					let stops = true
					const { b, deps, log, candidateRun, operations, runStatus, writes } = await openMail(async () => {
						if (!stops) return
						stops = false
						await b.db.prepare('UPDATE deploy_locks SET holder = ? WHERE lock_key = ?').bind('thief', KEY).run()
					})
					const second = await candidateRun([FIRST, SECOND])
					await executeDeploy(deps(), { runId: second }).catch(() => {})
					expect(await operations()).toMatchObject([{ state: 'succeeded', deployed: 1 }])
					expect(await runStatus(second)).toBe('running')
					await b.db.prepare('DELETE FROM deploy_locks WHERE lock_key = ?').bind(KEY).run()
					if (cancels) expect(await b.repositories.runs.requestRunCancellation(second)).not.toBeNull()
					expect(await reconcileProviderRuns(deps())).toMatchObject({ succeeded: 1 })
					expect(await runStatus(second)).toBe('succeeded')
					expect(writes()).toEqual([[['mail.read'], true], [['mail.read'], false], [['mail.read'], false]])
					expect(log(second)).toContain(REMOVED)
				},
			)
		})

		test('a rollback that widens back what the failed candidate narrowed returns to the run it redeploys: no new approval', async () => {
			const { b, state, deps, locks, log, deployFirst, candidateRun, operations, runStatus } = await open()
			state.contract = WITH_SITE
			await deployFirst()
			expect((await fixtureProtect(b.repositories.registry, locks, TARGET, true))?.protected).toBe(1)
			// The candidate removes the public page, then its migration fails: the rollback brings the page back.
			state.contract = healthOnly(APP)
			state.failure = 'rolled_back'
			const second = await candidateRun([FIRST, SECOND], 'webhook')
			expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'failed' })
			const [operation] = await operations()
			expect(operation).toMatchObject({ state: 'failed', error_code: MIGRATION_REVERTED_CODE, target_mode: 'open' })
			const rollback = operation?.revert_run_id ?? ''
			expect(await runStatus(rollback)).toBe('succeeded')
			expect(log(rollback)).toContain('access: a rollback deploy returns to the snapshot the environment ran before; it needs no new approval')
			expect(state.deploys.filter((deploy) => deploy.rollback)).toHaveLength(1)
		})

		test('a recovery during an unfinished provider deploy leaves the run to its provider: it blocks other deploys until it settles', async () => {
			const { b, state, deps, run, deployFirst, candidateRun, operations, runStatus } = await open()
			await deployFirst()
			state.outcome = { state: 'running' }
			state.settlement = 'running'
			const second = await candidateRun([FIRST, SECOND])
			await executeDeploy(deps(), { runId: second })
			const [stuck] = await operations()
			expect(stuck).toMatchObject({ state: 'running', step: 'deploy', deployed: 0 })
			// An operator's recovery opens the environment and retires the operation while the provider still deploys.
			await b.db.prepare("UPDATE app_env_data_operations SET state = 'failed', error_code = 'superseded' WHERE id = ?").bind(stuck?.id ?? '').run()
			expect(await reconcileProviderRuns(deps())).toMatchObject({ inProgress: 1, failed: 0 })
			expect(await runStatus(second)).toBe('running')
			const next = await run()
			expect(await executeDeploy(deps(), { runId: next })).toEqual({ runId: next, status: 'deferred' })
			// Once the provider's work settles, the run ends as its migration did: not succeeded.
			state.settlement = 'succeeded'
			expect(await reconcileProviderRuns(deps())).toMatchObject({ failed: 1 })
			expect(await runStatus(second)).toBe('failed')
		})

		test('a candidate before the gate keeps the read-only phase and its backup', async () => {
			const { state, deps, deployFirst, candidateRun, timeline, operations, backups } = await open()
			await deployFirst()
			state.bookmark = false
			const second = await candidateRun([FIRST, SECOND])
			expect(await executeDeploy(deps(), { runId: second })).toEqual({ runId: second, status: 'succeeded' })
			expect(timeline().slice(0, 3)).toEqual(['inspect', 'state application read-only @1', 'export begin @1'])
			expect(timeline().slice(-3)).toEqual(['deploy', 'migrate @1', 'state application open @2'])
			expect(await operations()).toMatchObject([{ state: 'succeeded', records_bookmark: 0, step: 'open' }])
			expect(await backups()).toMatchObject([{ pre_migration: 1, state: 'succeeded' }])
		})
	})
}
