// A move of an environment's object and files bucket into the installation's data jurisdiction (ADR-0113 §5), over the
// relational store with two fakes of its objects: the ones outside, and the empty ones a version in the jurisdiction
// reaches by the same names. The provider double refuses a deploy that reaches other objects than the version it replaces.

import type { AuthContext } from '@fabrika/auth'
import type { ApplicationObjects, DomainEvent } from '@fabrika/auth-core'
import { STRICT_POLICY, STRICT_SETTINGS } from '@fabrika/control-contract'
import { type BlobStore, type SqlDatabase, SqlDeployLocks, uuidv7 } from '@fabrika/platform'
import { checkoutRelativeDirectory } from '@fabrika/provider-cloudflare/runner'
import {
	type ControlProvider,
	type ProviderFilesObject,
	type ProviderFilesObjectHead,
	ProviderFilesRefusedError,
	type ProviderFilesRelocation,
} from '@fabrika/provider-contract'
import { afterEach, describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { storedPolicy, storedSettings } from '../approval/categories'
import { DATA_IMPORT_SINCE } from '../approval/floors'
import {
	type ApprovalRequestContext,
	challengeApprovalRequestUseCase,
	createApprovalRequestUseCase,
	decideApprovalRequestUseCase,
	getApprovalRequestUseCase,
} from '../approval/requests/api'
import { iamPasskeyStepUp } from '../approval/step-up'
import {
	advanceDataOperation,
	type DataOperationDeps,
	type OpsTarget,
	type OpsTransport,
	recordedFilesLocation,
	recordedMaintenance,
	recordedObjectJurisdiction,
	recordedObjects,
	restoreClone,
	startBackup,
	startMaintenance,
	startMove,
	startRecovery,
} from '../data-operations'
import { type ControlRepositories, createControlRepositories } from '../db'
import { runLeaseKey } from '../lease'
import { VaultOpsKeys } from '../ops-key'
import {
	advanceOriginalErasure,
	ERASURE_PASS_MS,
	ERASURE_STEP_FILES,
	type OriginalErasureDeps,
	type OriginalErasureRefusal,
	planOriginalErasure,
	runOriginalErasures,
	startOriginalErasure,
	stopOriginalErasure,
} from '../original-erasure'
import { executeDeploy, operationDeploys, type RunDeps } from '../run-lifecycle'
import { VaultSecretResolver } from '../secret-resolver'
import { frameworkLockfile, memoryCommits } from './helpers/commits'
import { healthOnly } from './helpers/contracts'
import { createHarness } from './helpers/harness'
import { authWithPermissions } from './helpers/iam'
import { fixtureProtect } from './helpers/lock'
import { FakeEnvironments, type Fault, key } from './helpers/ops-environments'
import { answerChallenge, consoleTokenHeaders, fakePasskeyIam } from './helpers/passkeys'
import { createPostgres, hasPostgres, skipReason } from './helpers/postgres'
import { providerEnvironment, TEST_PROVIDER_ID } from './helpers/provider'
import { rpcRequest, rpcResult } from './helpers/rpc'
import { createTestVault } from './helpers/vault'

if (!hasPostgres) console.warn(`move-into-jurisdiction.test.ts Postgres half ${skipReason}`)

const APP = 'crm'
const ENV = 'prod'
const TARGET: OpsTarget = { appId: APP, env: ENV }
const EU = 'eu'
const OUTSIDE = 'prod-crm-files'
const INSIDE = `${OUTSIDE}-${EU}`
const MIGRATION = '20261025000000_notes.sql'
const APPLIED = { bundle: 'app', name: MIGRATION, checksum: 'a'.repeat(64), appliedAt: '2027-01-14T08:00:00.000Z' }
const DEFAULTS: ApplicationObjects = { object: 'application', objects: ['application', 'rehearsal'] }

const vault = await createTestVault()

/** Thrown in place of a request, a files call or a deploy to stand for Control dying there. */
class Crash extends Error {}

type Place = 'outside' | 'inside'

/** The buckets as sets of keys: a copy is always faithful unless `corrupt`. */
class Buckets implements ProviderFilesRelocation {
	readonly locationHint = null
	jurisdiction: string | null = EU
	readonly held = new Map<string, Set<string>>([[OUTSIDE, new Set(['a.txt', 'b.txt', 'c.txt'])]])
	bound_: string = OUTSIDE
	corrupt = false
	pageSize = 2
	/** Unix milliseconds by `<bucket>/<key>`; every other object was written long ago. */
	readonly modified = new Map<string, number>()
	refusalOfMove: 'framework_without_jurisdiction' | 'no_way_back' | null = null

	constructor(private readonly at: (call: string) => void, private readonly onSeal: (bucket: string, object: string, generation: number) => void) {}

	refusal(): null {
		return null
	}

	moveRefusal() {
		return this.refusalOfMove
	}

	bucketName(_target: OpsTarget, location: string | null): string {
		return location === null ? OUTSIDE : INSIDE
	}

	location(bucket: string): Promise<string | null> {
		this.at(`location ${bucket}`)
		return Promise.resolve(!this.held.has(bucket) ? null : bucket === INSIDE ? EU : 'weur')
	}

	create(bucket: string): Promise<void> {
		this.at(`create ${bucket}`)
		if (!this.held.has(bucket)) this.held.set(bucket, new Set())
		return Promise.resolve()
	}

	list(bucket: string, after: string | null): Promise<{ readonly objects: readonly ProviderFilesObject[]; readonly truncated: boolean }> {
		this.at(`list ${bucket}`)
		const keys = [...this.keys(bucket)].sort().filter((name) => after === null || name > after)
		return Promise.resolve({ objects: keys.slice(0, this.pageSize).map((name) => this.object(bucket, name)), truncated: keys.length > this.pageSize })
	}

	copy(source: string, target: string, name: string): Promise<void> {
		this.at(`copy ${source} ${target} ${name}`)
		this.keys(target).add(name)
		return Promise.resolve()
	}

	head(bucket: string, name: string): Promise<ProviderFilesObjectHead | null> {
		this.at(`head ${bucket} ${name}`)
		return Promise.resolve(this.keys(bucket).has(name) ? { ...this.object(bucket, name), httpMetadata: {}, customMetadata: {} } : null)
	}

	/** Every object takes three steps, each handed the state the last one answered. */
	copyStep(source: string, target: string, name: string, state: string | null): Promise<string | null> {
		const step = state === null ? 0 : Number(state.slice(name.length + 1))
		if (state !== null && state !== `${name}#${step}`) throw new Error('a step was handed the state of another object')
		if (step === 2) return this.copy(source, target, name).then(() => null)
		this.at(`copy step ${name} ${step}`)
		return Promise.resolve(`${name}#${step + 1}`)
	}

	digest(bucket: string, name: string): Promise<string> {
		this.at(`digest ${bucket} ${name}`)
		return Promise.resolve(name)
	}

	/** The named objects, or the empty bucket; one that is bound, inside or not empty is refused, as the provider refuses it. */
	eraseOutside(_target: OpsTarget, bucket: string, keys: readonly string[]): Promise<{ readonly gone: boolean }> {
		if (bucket === this.bound_ || bucket === INSIDE) throw new Error('the erasure reached the bucket that serves')
		this.at(`delete ${bucket} ${keys.join(',')}`.trimEnd())
		const held = this.held.get(bucket)
		if (held === undefined) return Promise.resolve({ gone: true })
		for (const key of keys) held.delete(key)
		if (keys.length > 0) return Promise.resolve({ gone: false })
		if (held.size > 0) return Promise.reject(new ProviderFilesRefusedError('the bucket is not empty', 409, 'BucketNotEmpty'))
		this.held.delete(bucket)
		return Promise.resolve({ gone: true })
	}

	seal(bucket: string, object: string, generation: number): Promise<void> {
		this.at(`seal ${bucket} ${object} @${generation}`)
		this.onSeal(bucket, object, generation)
		return Promise.resolve()
	}

	bound(): Promise<string | null> {
		this.at('bound')
		return Promise.resolve(this.bound_)
	}

	private keys(bucket: string): Set<string> {
		const keys = this.held.get(bucket)
		if (keys === undefined) throw new Error(`no bucket ${bucket}`)
		return keys
	}

	private object(bucket: string, name: string): ProviderFilesObject {
		const modifiedAt = this.modified.get(`${bucket}/${name}`) ?? 0
		return { key: name, size: 10, etag: this.corrupt && bucket === INSIDE ? 'other' : 'e', multipart: false, modifiedAt }
	}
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
			const fixture = await createPostgres('move_jurisdiction')
			return { repositories: createControlRepositories(fixture.db), db: fixture.db, close: () => fixture.close() }
		},
	},
]

/** What the provider does with one deploy; `failed` accepts it and leaves the replaced version running, `failed_live` replaces it first. */
type Verdict = 'succeeded' | 'not_accepted' | 'failed' | 'failed_live' | 'untouched'

for (const backend of backends) {
	describe.skipIf(backend.skip)(`a move into the jurisdiction (${backend.name})`, () => {
		const opened: Backend[] = []
		// One run per step of a move: what the store adds is the same for each.
		const sweep = test.skipIf(backend.name !== 'sqlite')
		afterEach(async () => {
			for (const b of opened.splice(0)) await b.close()
		})

		async function open() {
			const b = await backend.open()
			opened.push(b)
			await b.repositories.registry.createApp({ id: APP, repoUrl: 'github.com/acme/crm' })
			await b.repositories.registry.upsertAppEnv(providerEnvironment(APP, ENV, { domain: 'crm.example.com' }))
			const locks = new SqlDeployLocks(b.db)
			await fixtureProtect(b.repositories.registry, locks, TARGET, false)

			const outside = new FakeEnvironments()
			outside.ledger = [APPLIED]
			const inside = new FakeEnvironments()
			inside.ledger = [APPLIED]
			// The object of the serving name there never booted: it is empty.
			inside.ledgers.set('application', [])
			for (const fake of [outside, inside]) fake.bundled = [MIGRATION]

			const state = {
				place: 'outside' as Place,
				framework: DATA_IMPORT_SINCE.text,
				/** Everything Control did to the objects, the buckets and the provider, in order. */
				timeline: [] as string[],
				verdict: (_line: string): Verdict => 'succeeded',
				/** Called before each step takes effect; a throw is Control dying there. */
				before: (_line: string): void => {},
				/** Called once it has. */
				after: (_line: string): void => {},
				fault: (_line: string): Fault | undefined => undefined,
			}
			const fakes = { outside, inside }
			/** A request that reaches the version running must never find the empty object open: it would take writes. */
			const assertEmptyObjectShut = () => {
				if (state.place !== 'inside' || inside.serving !== 'application') return
				const published = inside.published.get(key(TARGET, 'application'))
				if (published === undefined || published.mode === 'open') throw new Error('ordinary traffic reaches the empty object')
			}
			const note = (line: string): void => {
				state.before(line)
				state.timeline.push(line)
			}
			/** The transport to whichever version runs, each request noted as `<place>: <request>`. */
			const send = async <T>(fake: FakeEnvironments, line: string, request: () => Promise<T>): Promise<T> => {
				const named = `${state.place}: ${line}`
				note(named)
				fake.fault = () => state.fault(named)
				const answer = await request()
				assertEmptyObjectShut()
				state.after(named)
				return answer
			}
			const ops: OpsTransport = {
				inspect: (target, request) => send(fakes[state.place], `inspect ${request.object}`, () => fakes[state.place].inspect(target, request)),
				state: (target, request) => send(fakes[state.place], `${request.object} ${request.mode}`, () => fakes[state.place].state(target, request)),
				migrate: (target, request) => send(fakes[state.place], `migrate ${request.object}`, () => fakes[state.place].migrate(target, request)),
				export: (target, request) => send(fakes[state.place], `export ${request.step}`, () => fakes[state.place].export(target, request)),
				import: (target, request) =>
					send(fakes[state.place], `import ${request.object} ${request.step}`, () => fakes[state.place].import(target, request)),
				restore: (target, request) =>
					send(fakes[state.place], `restore ${request.object} ${request.step}`, () => fakes[state.place].restore(target, request)),
				// Whichever version runs, its Worker sends an erasure to the objects outside.
				erase: (target, request) => send(outside, `erase ${request.object} ${request.step}`, () => outside.erase(target, request)),
			}
			const files = new Buckets(note, (bucket, object, generation) => {
				// An object reads its mode from its bucket, whichever version binds it.
				fakes[bucket === INSIDE ? 'inside' : 'outside'].published.set(key(TARGET, object), { generation, mode: 'inspect' })
			})
			const store: BlobStore = {
				put: () => Promise.resolve(),
				get: () => Promise.resolve(null),
				delete: () => Promise.resolve(),
			}
			const provider: ControlProvider = {
				id: TEST_PROVIDER_ID,
				normalizeRegistration: (input) => input,
				applicationRoot: (source) => checkoutRelativeDirectory(source.workerDir),
				source: { binding: 'connection' },
				resolveSource: () => Promise.resolve({ commitSha: 'a'.repeat(40) }),
				opsChannel: () => true,
				dataOperations: () => true,
				filesRelocation: files,
				deploy: async (input) => {
					const place: Place = input.objectJurisdiction === undefined ? 'outside' : 'inside'
					const objects = input.applicationObjects ?? DEFAULTS
					const line = `deploy ${place} ${objects.object}`
					state.timeline.push(line)
					const held = state.place === 'outside' ? 'none' : EU
					if (place !== state.place && input.objectsMovedFrom !== held) throw new Error('the deploy would reach other objects')
					if ((input.filesLocation === undefined) !== (place === 'outside')) throw new Error('the files and the objects are in two places')
					const verdict = state.verdict(line)
					if (verdict === 'not_accepted') throw new Error('the provider refused the deploy')
					await input.events.externalId(`${input.runId}-external`)
					if (verdict === 'failed') return { state: 'failed' }
					if (verdict === 'untouched') return { state: 'failed', untouched: true }
					state.place = place
					fakes[place].listed = new Set(objects.objects)
					fakes[place].serving = objects.object
					files.bound_ = place === 'outside' ? OUTSIDE : INSIDE
					assertEmptyObjectShut()
					return { state: verdict === 'failed_live' ? 'failed' : 'succeeded', ...(input.rollback === true ? { replacedRunning: true } : {}) }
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
				}),
				opsKeys: new VaultOpsKeys(b.repositories.opsKeys, () => Promise.resolve(vault)),
				ops,
			})
			const clock = { ms: Date.now() }
			const real = operationDeploys(runDeps())
			const deps = (): DataOperationDeps => ({
				repositories: b.repositories,
				lock: locks,
				ops,
				files,
				deploys: {
					servesDataOperations: (target) => real.servesDataOperations(target),
					redeployedFramework: (target) => real.redeployedFramework(target),
					finishRun: (lease, runId, status) => real.finishRun(lease, runId, status),
					// Control dies around the run: what a provider throws inside it is a failed deploy instead.
					run: async (lease, runId, pointer) => {
						const line = `run ${pointer.moved === undefined ? '' : 'switch '}${pointer.objects?.object}`
						note(line)
						const ran = await real.run(lease, runId, pointer)
						state.after(line)
						return ran
					},
				},
				clock: () => clock.ms,
				wait: (ms) => {
					clock.ms += ms
					return Promise.resolve()
				},
			})
			const deploy = async () => {
				const id = uuidv7()
				await b.repositories.runs.createRun({ id, appId: APP, env: ENV, ref: 'main', trigger: 'manual', actor: 'user:test' })
				return await executeDeploy(runDeps(), { runId: id })
			}
			const newest = async () => {
				const [operation] = await b.repositories.dataOperations.listForEnvironment(APP, ENV, { limit: 10 })
				if (operation === undefined) throw new Error('no operation')
				return operation
			}
			const start = async (): Promise<string> => {
				const started = await startMove(deps(), { ...TARGET, actor: 'user:test' })
				if (started.kind !== 'started') throw new Error(`the move did not start: ${JSON.stringify(started)}`)
				return started.operation.id
			}
			/** One maintenance pass on `id`. */
			const pass = async (id: string) => await advanceDataOperation(deps(), id)
			/** Passes until the operation ends, each a successor of the one that died before it. */
			const drive = async (id: string, passes = 20): Promise<void> => {
				for (let index = 0; index < passes; index++) {
					try {
						await pass(id)
					} catch (error) {
						if (!(error instanceof Crash)) throw error
					}
					if ((await b.repositories.dataOperations.get(id))?.state !== 'running') return
				}
			}
			/** Maintenance passes over every running operation, a recovery first, as the schedule makes them. */
			const settle = async (passes = 5): Promise<void> => {
				for (let index = 0; index < passes; index++) {
					const rows = await b.repositories.dataOperations.listForEnvironment(APP, ENV, { limit: 10 })
					const running = rows.filter((row) => row.state === 'running')
					if (running.length === 0) return
					for (const { id } of running) await drive(id, 1)
				}
			}
			const served = async () => ({
				place: state.place,
				serving: fakes[state.place].serving,
				mode: fakes[state.place].published.get(key(TARGET, fakes[state.place].serving))?.mode,
				bucket: files.bound_,
				recorded: {
					jurisdiction: await recordedObjectJurisdiction(b, TARGET),
					object: (await recordedObjects(b, TARGET)).object,
					files: await recordedFilesLocation(b, TARGET),
					maintenance: await recordedMaintenance(b, TARGET),
				},
			})
			expect(await deploy()).toMatchObject({ status: 'succeeded' })
			state.timeline.length = 0
			return { b, locks, provider, state, inside, outside, files, deps, deploy, newest, start, pass, drive, settle, served }
		}

		type Served = Awaited<ReturnType<Awaited<ReturnType<typeof open>>['served']>>
		const WHERE_IT_WAS: Served = {
			place: 'outside',
			serving: 'application',
			mode: 'open',
			bucket: OUTSIDE,
			recorded: { jurisdiction: null, object: 'application', files: null, maintenance: 'open' },
		}
		const movedTo = (id: string): Served => ({
			place: 'inside',
			serving: restoreClone(id),
			mode: 'open',
			bucket: INSIDE,
			recorded: { jurisdiction: EU, object: restoreClone(id), files: EU, maintenance: 'open' },
		})

		test('copies the files, loads the dump into a new object there, and serves it', async () => {
			const f = await open()
			const id = await f.start()
			expect(f.state.timeline.filter((line) => line.includes('create') || line.includes('deploy'))).toEqual([])
			await f.drive(id)
			expect(await f.newest()).toMatchObject({ id, kind: 'relocate', state: 'succeeded', step: 'seal', error_code: null })
			const clone = restoreClone(id)
			expect(await f.served()).toEqual(movedTo(id))
			expect([...(f.files.held.get(INSIDE) ?? [])]).toEqual(expect.arrayContaining(['a.txt', 'b.txt', 'c.txt']))
			expect(f.outside.published.get(key(TARGET, 'application'))?.mode).toBe('inspect')
			const first = (line: string) => {
				const at = f.state.timeline.findIndex((entry) => entry.startsWith(line))
				expect({ line, found: at >= 0 }).toEqual({ line, found: true })
				return at
			}
			const order = [
				`create ${INSIDE}`,
				'outside: application read-only',
				'outside: export complete',
				`seal ${INSIDE} application`,
				'deploy inside application',
				`inside: import ${clone} complete`,
				`inside: ${clone} open`,
				`deploy inside ${clone}`,
				`inside: migrate ${clone}`,
				`seal ${OUTSIDE} application`,
			].map(first)
			expect(order).toEqual([...order].sort((a, b) => a - b))

			// An ordinary deploy after it stays in the jurisdiction, and the environment does not move again.
			f.state.timeline.length = 0
			expect(await f.deploy()).toMatchObject({ status: 'succeeded' })
			expect(f.state.timeline.filter((line) => line.startsWith('deploy'))).toEqual([`deploy inside ${clone}`])
			expect(await startMove(f.deps(), { ...TARGET, actor: 'user:test' })).toEqual({ kind: 'refused', reason: 'already_in_jurisdiction' })
		})

		test('each refusal at the start records nothing', async () => {
			const f = await open()
			const refused = async () => await startMove(f.deps(), { ...TARGET, actor: 'user:test' })
			f.files.jurisdiction = null
			expect(await refused()).toEqual({ kind: 'refused', reason: 'no_jurisdiction' })
			f.files.jurisdiction = EU
			for (const reason of ['framework_without_jurisdiction', 'no_way_back'] as const) {
				f.files.refusalOfMove = reason
				expect(await refused()).toEqual({ kind: 'refused', reason })
			}
			f.files.refusalOfMove = null
			f.outside.ledger = []
			expect(await refused()).toEqual({ kind: 'refused', reason: 'nothing_migrated' })
			f.outside.ledger = [APPLIED]
			f.files.held.set(INSIDE, new Set())
			expect(await refused()).toEqual({ kind: 'refused', reason: 'relocation_target_exists' })
			expect(await f.b.repositories.dataOperations.listForEnvironment(APP, ENV, { limit: 10 })).toEqual([])
		})

		sweep('Control dying before or after any step it takes: the next pass carries the move to its end', async () => {
			const whole = await open()
			const wholeId = await whole.start()
			const from = whole.state.timeline.length
			await whole.drive(wholeId)
			const steps = whole.state.timeline.slice(from).filter((line) => !line.startsWith('deploy')).length
			for (const when of ['before', 'after'] as const) {
				for (let at = 0; at < steps; at++) {
					const f = await open()
					const id = await f.start()
					let count = 0
					let line = ''
					f.state[when] = (entry) => {
						if (count++ !== at) return
						line = entry
						throw new Crash()
					}
					await f.drive(id)
					expect({ when, line, ...(await f.served()) }).toEqual({ when, line, ...movedTo(id) })
					expect({ when, line, state: (await f.newest()).state }).toEqual({ when, line, state: 'succeeded' })
				}
			}
		}, 120_000)

		for (
			const [name, code, arrange] of [
				['a copy that differs', 'copy_mismatch', (f) => void (f.files.corrupt = true)],
				[
					'a dump that is refused',
					'rehearsal_failed',
					(f) => void (f.state.fault = (line) => line === 'outside: import rehearsal begin' ? { refused: 'schema_mismatch' } : undefined),
				],
				[
					'an exception that ends while it copies',
					'no_way_back',
					(f) =>
						void (f.state.after = (line) => {
							if (line === 'outside: export complete') f.files.refusalOfMove = 'no_way_back'
						}),
				],
				[
					'a switch the provider refuses',
					'point_failed',
					(f) => void (f.state.verdict = (line) => line === 'deploy inside application' ? 'not_accepted' : 'succeeded'),
				],
				[
					'a switch that fails before it replaced the version',
					'bucket_not_bound',
					(f) => void (f.state.verdict = (line) => line === 'deploy inside application' ? 'failed' : 'succeeded'),
				],
				['an object there that holds data', 'object_not_empty', (f) => void f.inside.ledgers.set('application', [APPLIED])],
				['a dump the new object refuses', 'import_failed', (f) => void (f.inside.importDigest = 'x')],
				[
					'a pointer whose deploy fails before it replaced the version',
					'pointer_not_deployed',
					(f) => void (f.state.verdict = (line) => line.startsWith('deploy inside application-') ? 'failed' : 'succeeded'),
				],
				[
					'a pointer the provider refuses',
					'point_failed',
					(f) => void (f.state.verdict = (line) => line.startsWith('deploy inside application-') ? 'not_accepted' : 'succeeded'),
				],
			] as [string, string, (f: Awaited<ReturnType<typeof open>>) => void][]
		) {
			test(`${name} opens the environment where it was`, async () => {
				const f = await open()
				arrange(f)
				const id = await f.start()
				await f.drive(id)
				const operation = await f.newest()
				expect(operation).toMatchObject({ id, state: 'failed', error_code: code })
				expect(await f.served()).toEqual(WHERE_IT_WAS)
				expect([...(f.files.held.get(OUTSIDE) ?? [])]).toEqual(expect.arrayContaining(['a.txt', 'b.txt', 'c.txt']))
				expect(await f.deploy()).toMatchObject({ status: 'succeeded' })
				// Settled: maintenance opens it as any environment.
				for (const mode of ['read-only', 'open'] as const) {
					expect(await startMaintenance(f.deps(), { ...TARGET, mode, actor: 'user:test' })).toMatchObject({ result: 'succeeded' })
				}
			})
		}

		test('a file half copied is carried on from its last recorded step, after a crash and past the end of a pass', async () => {
			const steps = (f: Awaited<ReturnType<typeof open>>, line: string) => f.state.timeline.filter((entry) => entry === `copy step ${line}`).length
			const crashOnce = (f: Awaited<ReturnType<typeof open>>, line: string, skip = 0) => {
				let left = skip
				f.state.before = (entry) => {
					if (entry !== `copy step ${line}` || left-- !== 0) return
					throw new Crash()
				}
			}
			const crashed = await open()
			crashOnce(crashed, 'b.txt 1')
			await crashed.drive(await crashed.start())
			expect([steps(crashed, 'b.txt 0'), steps(crashed, 'b.txt 1')]).toEqual([1, 1])

			// The trial takes one step of `a.txt`, the copy both, and the copy again that `verify` asks for both once more.
			const again = await open()
			again.files.corrupt = true
			crashOnce(again, 'a.txt 1', 1)
			await again.drive(await again.start())
			expect(await again.newest()).toMatchObject({ state: 'failed', error_code: 'copy_mismatch' })
			expect([steps(again, 'a.txt 0'), steps(again, 'a.txt 1')]).toEqual([3, 2])

			const paused = await open()
			const id = await paused.start()
			let spent = false
			paused.state.before = (line) => void (spent ||= line === 'copy step b.txt 0')
			await advanceDataOperation({ ...paused.deps(), passSpent: () => spent }, id)
			expect([steps(paused, 'b.txt 0'), steps(paused, 'b.txt 1')]).toEqual([1, 0])
		})

		test('an unusable answer about where traffic goes ends nothing: the next pass asks again', async () => {
			const f = await open()
			const id = await f.start()
			let asked = 0
			f.state.fault = (line) => line === 'inside: restore application prepare' && asked++ === 0 ? 'not_served' : undefined
			await f.pass(id)
			expect(await f.newest()).toMatchObject({ id, state: 'running', step: 'serve' })
			await f.drive(id)
			expect(await f.newest()).toMatchObject({ id, state: 'succeeded' })
			expect(asked).toBeGreaterThan(1)
			expect(await f.served()).toEqual(movedTo(id))
		})

		test('deploys that fail after they replaced the version: the move goes on over the version that runs', async () => {
			const f = await open()
			f.state.verdict = () => 'failed_live'
			const id = await f.start()
			await f.drive(id)
			expect(await f.newest()).toMatchObject({ id, state: 'succeeded' })
			expect(await f.served()).toEqual(movedTo(id))
		})

		for (const second of ['not_accepted', 'succeeded'] as const) {
			test(`a deploy back that fails (the second deploy ${second}): only a recovery of the move opens the environment`, async () => {
				const f = await open()
				if (second === 'succeeded') f.inside.importDigest = 'x'
				f.state.verdict = (line) =>
					line.startsWith('deploy outside') ? 'not_accepted' : line.startsWith('deploy inside application-') ? second : 'succeeded'
				const id = await f.start()
				await f.drive(id)
				expect(await f.newest()).toMatchObject({ id, state: 'failed', error_code: 'revert_failed' })
				const maintain = async (mode: 'open' | 'read-only' | 'closed' | 'inspect') =>
					await startMaintenance(f.deps(), { ...TARGET, mode, actor: 'user:test' })
				for (const mode of ['open', 'read-only'] as const) expect(await maintain(mode)).toEqual({ kind: 'refused', reason: 'move_unsettled' })
				expect(await maintain('closed')).toMatchObject({ result: 'succeeded' })
				expect(await maintain('open')).toEqual({ kind: 'refused', reason: 'move_unsettled' })

				// A maintenance that stops on top of it is resumed, never opened past.
				f.state.before = (line) => {
					if (line.endsWith(' inspect')) throw new Crash()
				}
				await maintain('inspect').catch((error: unknown) => {
					if (!(error instanceof Crash)) throw error
				})
				f.state.before = () => {}
				const stopped = await f.newest()
				expect(stopped).toMatchObject({ kind: 'maintenance', state: 'running' })
				const recover = async (resolution: 'open' | 'resume') =>
					await startRecovery(f.deps(), { ...TARGET, operationId: stopped.id, resolution, actor: 'user:test' })
				expect(await recover('open')).toMatchObject({ kind: 'refused' })
				expect(await recover('resume')).toMatchObject({ result: 'succeeded' })
				expect((await f.newest()).state).toBe('succeeded')

				f.state.verdict = () => 'succeeded'
				await startRecovery(f.deps(), { ...TARGET, operationId: id, resolution: 'open', actor: 'user:test' })
				await f.settle()
				expect(await f.served()).toEqual(WHERE_IT_WAS)
				expect(await maintain('open')).toMatchObject({ result: 'succeeded' })
			})
		}

		test('a deploy back that ended before it changed anything is tried again by the next pass', async () => {
			const f = await open()
			let back = 0
			f.state.verdict = (line) => {
				if (line.startsWith('deploy inside application-')) return 'failed'
				return line.startsWith('deploy outside') && ++back < 3 ? 'untouched' : 'succeeded'
			}
			const id = await f.start()
			await f.drive(id)
			expect(back).toBe(3)
			expect(await f.newest()).toMatchObject({ id, state: 'failed', error_code: 'pointer_not_deployed' })
			expect(await f.served()).toEqual(WHERE_IT_WAS)
		})

		test('a deploy back that never gets to change anything ends after the passes without progress, for a person to open', async () => {
			const f = await open()
			f.state.verdict = (line) =>
				line.startsWith('deploy inside application-') ? 'failed' : line.startsWith('deploy outside') ? 'untouched' : 'succeeded'
			const id = await f.start()
			await f.drive(id, 40)
			await f.settle()
			expect(await f.newest()).toMatchObject({ state: 'failed', error_code: 'revert_failed' })
			f.state.verdict = () => 'succeeded'
			await startRecovery(f.deps(), { ...TARGET, operationId: id, resolution: 'open', actor: 'user:test' })
			await f.settle()
			expect(await f.served()).toEqual(WHERE_IT_WAS)
		})

		sweep('objects that stop answering at any step for hours: it ends where it was, or serves the moved object once that may hold writes', async () => {
			const whole = await open()
			const wholeId = await whole.start()
			const from = whole.state.timeline.length
			await whole.drive(wholeId)
			const lines = whole.state.timeline.slice(from).filter((line) => !line.startsWith('deploy'))
			// Once the deploy that moves ordinary traffic ran, the moved object may hold writes.
			const serves = lines.findIndex((line) => line.startsWith('run application-'))
			expect(serves).toBeGreaterThan(0)
			for (let at = 0; at < lines.length; at++) {
				const f = await open()
				const id = await f.start()
				let count = 0
				let silent = false
				f.state.before = () => void (silent ||= count++ === at)
				f.state.fault = () => silent ? 'down' : undefined
				await f.settle(40)
				f.state.before = () => {}
				silent = false
				await f.settle()
				const ended = { line: lines[at], state: (await f.newest()).state, ...(await f.served()) }
				expect(ended).toEqual({ line: lines[at], state: 'succeeded', ...(at >= serves ? movedTo(id) : WHERE_IT_WAS) })
			}
		}, 120_000)

		test('a recovery that opens past the move keeps the object that may hold writes', async () => {
			for (const stop of ['outside: export complete', 'run switch application', 'inside: import', 'run application-', 'inside: migrate']) {
				const f = await open()
				const id = await f.start()
				let hit = false
				f.state.after = (line) => {
					if (hit || !line.startsWith(stop)) return
					hit = true
					throw new Crash()
				}
				await expect(f.pass(id)).rejects.toBeInstanceOf(Crash)
				f.state.after = () => {}
				await startRecovery(f.deps(), { ...TARGET, operationId: id, resolution: 'open', actor: 'user:test' })
				await f.drive((await f.newest()).id)
				const served = await f.served()
				expect({ stop, ...served }).toEqual({ stop, ...(stop === 'inside: migrate' || stop === 'run application-' ? movedTo(id) : WHERE_IT_WAS) })
			}
		}, 60_000)

		sweep('a recovery that dies at any step is carried to the same end by the next pass', async () => {
			for (const resolution of ['open', 'resume'] as const) {
				for (const stop of ['outside: export complete', 'run switch application', 'run application-']) {
					for (let at = 0;; at++) {
						const f = await open()
						const id = await f.start()
						let hit = false
						f.state.after = (line) => {
							if (hit || !line.startsWith(stop)) return
							hit = true
							throw new Crash()
						}
						await expect(f.pass(id)).rejects.toBeInstanceOf(Crash)
						f.state.after = () => {}
						let count = 0
						let line: string | null = null
						f.state.before = (entry) => {
							if (count++ !== at) return
							line = entry
							throw new Crash()
						}
						try {
							await startRecovery(f.deps(), { ...TARGET, operationId: id, resolution, actor: 'user:test' })
						} catch (error) {
							if (!(error instanceof Crash)) throw error
						}
						await f.settle()
						const kept = resolution === 'resume' || stop === 'run application-' ? movedTo(id) : WHERE_IT_WAS
						expect({ resolution, stop, line, ...(await f.served()) }).toEqual({ resolution, stop, line, ...kept })
						if (line === null) break
					}
				}
			}
		}, 240_000)

		/** A moved environment with a backup of its copy, and an erasure's own view of it. */
		async function moved() {
			const f = await open()
			const id = await f.start()
			await f.drive(id)
			const backup = async () => {
				const started = await startBackup(f.deps(), { ...TARGET, actor: 'user:test' })
				if (started.kind !== 'started') throw new Error(`no backup: ${JSON.stringify(started)}`)
				await f.drive(started.operation.id)
			}
			const deps = (changes: Partial<OriginalErasureDeps> = {}): OriginalErasureDeps => ({
				repositories: f.b.repositories,
				lock: f.locks,
				ops: f.deps().ops,
				files: f.files,
				...changes,
			})
			const plan = async (changes: Partial<OriginalErasureDeps> = {}) => await planOriginalErasure(deps(changes), TARGET, AbortSignal.timeout(10_000))
			const digest = async (): Promise<string> => {
				const planned = await plan()
				if (planned.kind !== 'planned') throw new Error(`no plan: ${planned.reason}`)
				return planned.plan.digest
			}
			const begin = async (): Promise<string> => {
				const started = await startOriginalErasure(deps(), { ...TARGET, digest: await digest(), actor: 'user:test' })
				if (started.kind !== 'started') throw new Error(`no erasure: ${JSON.stringify(started)}`)
				return started.erasure.id
			}
			const row = async (erasure: string) => {
				const found = await f.b.repositories.originalErasures.get(erasure)
				if (found === null) throw new Error('no erasure')
				return found
			}
			const advance = async (erasure: string, changes: Partial<OriginalErasureDeps> = {}) => await advanceOriginalErasure(deps(changes), erasure)
			const deletions = () => f.state.timeline.filter((line) => line.startsWith('delete') || line.endsWith(' erase'))
			/** What serves: neither the copy's rows nor its bucket may ever change under an erasure. */
			const kept = () => JSON.stringify([f.state.place, f.inside.serving, [...(f.files.held.get(INSIDE) ?? [])].sort(), f.files.bound_])
			await backup()
			f.state.timeline.length = 0
			/** More files than one step deletes, in both buckets. */
			const manyFiles = () => {
				f.files.pageSize = 50
				const names = Array.from({ length: ERASURE_STEP_FILES + 20 }, (_, index) => `many/${String(index).padStart(3, '0')}`)
				for (const bucket of [OUTSIDE, INSIDE]) for (const name of names) f.files.held.get(bucket)?.add(name)
				return names
			}
			/** A pass of which the provider answers `steps` deletions in the old bucket, and then nothing. */
			const erasingFiles = (steps: number): ProviderFilesRelocation => {
				let asked = 0
				return {
					...withoutErasure(f.files),
					eraseOutside: (target, bucket, keys) => {
						if (asked++ >= steps) return Promise.reject(new Error('no answer'))
						return f.files.eraseOutside(target, bucket, keys)
					},
				}
			}
			return { f, id, backup, deps, plan, digest, begin, row, advance, deletions, kept, manyFiles, erasingFiles }
		}
		const refusal = <R extends string>(reason: R): { readonly kind: 'refused'; readonly reason: R } => ({ kind: 'refused', reason })

		test('an erasure: the dry run names what goes and what stays, and the pass deletes exactly that', async () => {
			const m = await moved()
			const before = m.kept()
			const planned = await m.plan()
			if (planned.kind !== 'planned') throw new Error(planned.reason)
			expect(planned.plan).toMatchObject({
				moveId: m.id,
				jurisdiction: EU,
				objects: [
					{
						name: 'application',
						copied: true,
						empty: false,
						rows: 9,
						tables: [{ name: 't1', rows: 3 }, { name: 't2', rows: 3 }, { name: 't3', rows: 3 }],
					},
					{ name: 'rehearsal', copied: false, empty: true, rows: 0 },
				],
				bucket: { name: OUTSIDE, location: 'weur', missing: 0 },
				serving: { object: restoreClone(m.id), bucket: INSIDE },
			})
			expect(m.deletions()).toEqual([])

			const erasure = await m.begin()
			expect(m.deletions()).toEqual([])
			expect(await startOriginalErasure(m.deps(), { ...TARGET, digest: planned.plan.digest, actor: 'user:test' })).toEqual(refusal('erasure_running'))
			const files = m.f.files.held.get(OUTSIDE)?.size ?? 0
			expect(await m.advance(erasure)).toBe('succeeded')
			expect(await m.row(erasure)).toMatchObject({ state: 'succeeded', files_deleted: files, error_code: null, waiting_code: null })
			expect(m.deletions()[0]).toBe('inside: erase application erase')
			expect(m.f.files.held.has(OUTSIDE)).toBe(false)
			expect(m.f.outside.heldOutside('application').tables).toEqual([])
			expect(m.kept()).toBe(before)
			expect(await m.f.served()).toEqual(movedTo(m.id))
			expect(await m.plan()).toEqual(refusal('nothing_left'))
			// Deploys go on as before.
			expect(await m.f.deploy()).toMatchObject({ status: 'succeeded' })
		})

		test('an erasure is refused, and a running one waits with nothing deleted, until the copy is proven to serve', async () => {
			const unmoved = await open()
			const ask = async (f: Awaited<ReturnType<typeof open>>) =>
				await planOriginalErasure(
					{ repositories: f.b.repositories, lock: f.locks, ops: f.deps().ops, files: f.files },
					TARGET,
					AbortSignal.timeout(10_000),
				)
			expect(await ask(unmoved)).toEqual(refusal('not_moved'))
			const moving = await unmoved.start()
			expect(await ask(unmoved)).toEqual(refusal('not_moved'))
			await unmoved.drive(moving)
			expect(await ask(unmoved)).toEqual(refusal('no_backup_since_move'))

			type Moved = Awaited<ReturnType<typeof moved>>
			const wrong: { reason: OriginalErasureRefusal; break_: (m: Moved) => void | Promise<void>; mend: (m: Moved) => void | Promise<void> }[] = [
				{
					reason: 'not_open',
					break_: async (m) => void await startMaintenance(m.f.deps(), { ...TARGET, mode: 'closed', actor: 'user:test' }),
					mend: async (m) => void await startMaintenance(m.f.deps(), { ...TARGET, mode: 'open', actor: 'user:test' }),
				},
				{
					reason: 'bucket_not_bound',
					break_: (m) => void (m.f.files.bound_ = OUTSIDE),
					mend: (m) => void (m.f.files.bound_ = INSIDE),
				},
				{
					reason: 'object_unanswered',
					break_: (m) => void (m.f.state.fault = (line) => line.includes('inspect') ? 'down' : undefined),
					mend: (m) => void (m.f.state.fault = () => undefined),
				},
				{
					reason: 'originals_unanswered',
					break_: (m) => void (m.f.state.fault = (line) => line.includes('erase') ? 'not_served' : undefined),
					mend: (m) => void (m.f.state.fault = () => undefined),
				},
			]
			for (const { reason, break_, mend } of wrong) {
				const m = await moved()
				const erasure = await m.begin()
				await break_(m)
				expect({ reason, planned: await m.plan() }).toEqual({ reason, planned: refusal(reason) })
				m.f.state.timeline.length = 0
				expect({ reason, advance: await m.advance(erasure) }).toEqual({ reason, advance: 'waiting' })
				expect(await m.row(erasure)).toMatchObject({ state: 'running', waiting_code: reason })
				expect(m.f.files.held.get(OUTSIDE)?.has('a.txt')).toBe(true)
				expect(m.f.outside.heldOutside('application').tables).toHaveLength(3)
				await mend(m)
				expect({ reason, advance: await m.advance(erasure) }).toEqual({ reason, advance: 'succeeded' })
			}
		}, 60_000)

		test('an erasure is refused where the original is not what the move copied', async () => {
			const m = await moved()
			const held = m.f.outside.heldOutside('application')
			m.f.outside.outside.set('application', { ...held, tables: [{ name: 't1', rows: 4 }, ...held.tables.slice(1)] })
			expect(await m.plan()).toEqual(refusal('copy_unproven'))
			m.f.outside.outside.set('application', { ...held, tables: [...held.tables, { name: 'late', rows: 0 }] })
			expect(await m.plan()).toEqual(refusal('copy_unproven'))
			m.f.outside.outside.set('application', { ...held, migrations: [...held.migrations, { ...APPLIED, name: '20270101000000_late.sql' }] })
			expect(await m.plan()).toEqual(refusal('ledger_mismatch'))
			m.f.outside.outside.set('application', held)
			expect(await m.plan({ files: withoutErasure(m.f.files) })).toEqual(refusal('no_erasure'))
			// An object the move never copied is no proof of anything, and the plan says so.
			m.f.outside.outside.set('rehearsal', held)
			const planned = await m.plan()
			expect(planned).toMatchObject({
				kind: 'planned',
				plan: { objects: [{ name: 'application', copied: true }, { name: 'rehearsal', copied: false, rows: 9 }] },
			})
			m.f.files.held.get(INSIDE)?.delete('b.txt')
			expect(await m.plan()).toMatchObject({ kind: 'planned', plan: { bucket: { missing: 1 } } })
		})

		test('a start takes the digest of what is there now, and a change after it ends the erasure before it deletes', async () => {
			const stale = await moved()
			const digest = await stale.digest()
			stale.f.files.held.get(OUTSIDE)?.add('late.txt')
			expect(await startOriginalErasure(stale.deps(), { ...TARGET, digest, actor: 'user:test' })).toEqual(refusal('plan_changed'))

			const object = await moved()
			const first = await object.begin()
			const held = object.f.outside.heldOutside('application')
			object.f.outside.outside.set('application', { ...held, tables: [{ name: 't1', rows: 4 }] })
			expect(await object.advance(first)).toBe('failed')
			expect(await object.row(first)).toMatchObject({ state: 'failed', error_code: 'contents_changed' })
			expect(object.f.outside.heldOutside('application').tables).toEqual([{ name: 't1', rows: 4 }])
			expect(object.f.files.held.get(OUTSIDE)?.has('a.txt')).toBe(true)

			const bucket = await moved()
			const second = await bucket.begin()
			bucket.f.files.held.get(OUTSIDE)?.add('late.txt')
			expect(await bucket.advance(second)).toBe('failed')
			expect(await bucket.row(second)).toMatchObject({ state: 'failed', error_code: 'bucket_changed', files_deleted: 0 })
			expect(bucket.f.files.held.get(OUTSIDE)?.has('late.txt')).toBe(true)
			// Nothing was deleted, the object's rows included, and a new one plans the changed bucket.
			expect(await bucket.plan()).toMatchObject({ kind: 'planned', plan: { objects: [{ empty: false }, { empty: true }], bucket: { name: OUTSIDE } } })
			expect(await bucket.advance(await bucket.begin())).toBe('succeeded')
		})

		test('a person stops an erasure between two deletions, and a new one deletes the rest', async () => {
			const m = await moved()
			m.manyFiles()
			const erasure = await m.begin()
			let deleted = 0
			const stopping: ProviderFilesRelocation = {
				...withoutErasure(m.f.files),
				eraseOutside: async (target, bucket, keys) => {
					const step = await m.f.files.eraseOutside(target, bucket, keys)
					deleted++
					await stopOriginalErasure(m.deps(), TARGET)
					return step
				},
			}
			expect(await m.advance(erasure, { files: stopping })).toBe('ended')
			expect(deleted).toBe(1)
			expect(await m.row(erasure)).toMatchObject({ state: 'failed', error_code: 'stopped', step: 'bucket' })
			expect(await stopOriginalErasure(m.deps(), TARGET)).toBeNull()
			const left = m.f.files.held.get(OUTSIDE)?.size ?? 0
			expect(left).toBeGreaterThan(0)
			expect(await m.advance(erasure)).toBe('ended')
			expect(m.f.files.held.get(OUTSIDE)?.size).toBe(left)
			const next = await m.begin()
			expect(await m.advance(next)).toBe('succeeded')
			expect(await m.row(next)).toMatchObject({ files_deleted: left })
		})

		test('an erasure pauses at its time, yields to a held lease, and the maintenance pass carries it on', async () => {
			const m = await moved()
			const erasure = await m.begin()
			let asked = 0
			expect(await m.advance(erasure, { passSpent: () => ++asked > 3 })).toBe('paused')
			expect(await m.row(erasure)).toMatchObject({ state: 'running' })
			expect(await m.f.locks.acquire(runLeaseKey(APP, ENV), 'a deploy', 60_000)).toBe(true)
			expect(await m.advance(erasure)).toBe('busy')
			await m.f.locks.release(runLeaseKey(APP, ENV), 'a deploy')
			await runOriginalErasures({ ...m.deps(), clock: Date.now })
			expect(await m.row(erasure)).toMatchObject({ state: 'succeeded' })
			expect(await m.f.served()).toEqual(movedTo(m.id))
		})

		test('files the new bucket lost since the approval stop the erasure, also once its bucket step began', async () => {
			const lost = await moved()
			const first = await lost.begin()
			lost.f.files.held.get(INSIDE)?.delete('b.txt')
			expect(await lost.advance(first)).toBe('failed')
			expect(await lost.row(first)).toMatchObject({ error_code: 'files_missing' })
			expect(lost.deletions()).toEqual([])

			// The approved one is back and another is gone: as many are missing as approved, and not the same.
			const swapped = await moved()
			swapped.f.files.held.get(INSIDE)?.delete('b.txt')
			expect(await swapped.plan()).toMatchObject({ kind: 'planned', plan: { bucket: { missing: 1, missingKeys: ['b.txt'] } } })
			const other = await swapped.begin()
			swapped.f.files.held.get(INSIDE)?.add('b.txt')
			swapped.f.files.held.get(INSIDE)?.delete('a.txt')
			expect(await swapped.advance(other)).toBe('failed')
			expect(await swapped.row(other)).toMatchObject({ error_code: 'files_missing' })
			expect(swapped.deletions()).toEqual([])

			const begun = await moved()
			const names = begun.manyFiles()
			begun.f.files.held.get(INSIDE)?.delete(names[0] ?? '')
			const second = await begun.begin()
			expect(await begun.advance(second, { files: begun.erasingFiles(1) })).toBe('waiting')
			expect(await begun.row(second)).toMatchObject({ step: 'bucket', files_deleted: ERASURE_STEP_FILES })
			begun.f.files.held.get(INSIDE)?.delete(names.at(-1) ?? '')
			const left = begun.f.files.held.get(OUTSIDE)?.size
			expect(await begun.advance(second)).toBe('failed')
			expect(await begun.row(second)).toMatchObject({ error_code: 'files_missing' })
			expect(begun.f.files.held.get(OUTSIDE)?.size).toBe(left)
			// A new plan names what is left without another copy, and takes its own approval.
			expect(await begun.plan()).toMatchObject({ kind: 'planned', plan: { bucket: { missing: 1, missingKeys: [names.at(-1)] } } })
			expect(await begun.advance(await begun.begin())).toBe('succeeded')

			// A new bucket that is gone holds no copy at all.
			const gone = await moved()
			const third = await gone.begin()
			gone.f.files.held.set(INSIDE, new Set())
			expect(await gone.advance(third)).toBe('failed')
			expect(gone.deletions()).toEqual([])
		})

		test('the files without another copy are approved by name, up to what a record holds', async () => {
			const m = await moved()
			m.f.files.pageSize = 50
			for (let index = 0; index < 160; index++) m.f.files.held.get(OUTSIDE)?.add(`${index}/${'k'.repeat(10_000)}`)
			expect(await m.plan()).toEqual(refusal('too_many_missing'))
		})

		test('a waiting reason goes once the checks hold, and a busy environment is one', async () => {
			const m = await moved()
			const erasure = await m.begin()
			const bound = m.f.files.bound_
			m.f.files.bound_ = OUTSIDE
			expect(await m.advance(erasure)).toBe('waiting')
			expect(await m.row(erasure)).toMatchObject({ waiting_code: 'bucket_not_bound' })
			m.f.files.bound_ = bound
			expect(await m.advance(erasure, { passSpent: () => true })).toBe('paused')
			expect(await m.row(erasure)).toMatchObject({ state: 'running', waiting_code: null })
			expect(await m.f.locks.acquire(runLeaseKey(APP, ENV), 'deploy', 90_000)).toBe(true)
			await runOriginalErasures({ ...m.deps(), clock: Date.now })
			expect(await m.row(erasure)).toMatchObject({ state: 'running', waiting_code: 'environment_busy' })
			expect(m.deletions()).toEqual([])
		})

		test('a file put into the old bucket after the approval is never deleted, whichever step runs', async () => {
			const m = await moved()
			const names = m.manyFiles()
			const erasure = await m.begin()
			await m.advance(erasure, { files: m.erasingFiles(1) })
			expect(await m.row(erasure)).toMatchObject({ state: 'running', step: 'bucket' })
			const late = names.at(-1) ?? ''
			m.f.files.modified.set(`${OUTSIDE}/${late}`, Date.now() + 60_000)
			const left = m.f.files.held.get(OUTSIDE)?.size
			expect(await m.advance(erasure)).toBe('failed')
			expect(await m.row(erasure)).toMatchObject({ error_code: 'bucket_changed' })
			expect(m.f.files.held.get(OUTSIDE)?.size).toBe(left)

			// One that lands between the listing and the end of a pass is not among the named files, and keeps the bucket.
			const during = await moved()
			const second = await during.begin()
			const landing: ProviderFilesRelocation = {
				...withoutErasure(during.f.files),
				eraseOutside: async (target, bucket, keys) => {
					during.f.files.held.get(OUTSIDE)?.add('late.txt')
					during.f.files.modified.set(`${OUTSIDE}/late.txt`, Date.now() + 60_000)
					return await during.f.files.eraseOutside(target, bucket, keys)
				},
			}
			expect(await during.advance(second, { files: landing })).toBe('waiting')
			expect([...during.f.files.held.get(OUTSIDE) ?? []]).toEqual(['late.txt'])
			expect(await during.advance(second)).toBe('failed')
			expect([...during.f.files.held.get(OUTSIDE) ?? []]).toEqual(['late.txt'])
		})

		test('a recorded plan that is not the approved one deletes nothing, says so, and holds up no other erasure', async () => {
			const m = await moved()
			const erasure = await m.begin()
			const plan = (await m.row(erasure)).plan
			for (const damaged of [plan.replace('"application"', '"rehearsal"'), plan.replace(OUTSIDE, `${OUTSIDE}-weur`), '{}', 'x']) {
				await m.f.b.db.prepare('UPDATE app_env_original_erasures SET plan = ?, updated_at = 1 WHERE id = ?').bind(damaged, erasure).run()
				await runOriginalErasures({ ...m.deps(), clock: Date.now })
				const row = await m.row(erasure)
				expect({ damaged, state: row.state, waiting: row.waiting_code }).toEqual({ damaged, state: 'running', waiting: 'pass_failed' })
				// It goes behind every other one.
				expect(row.updated_at).toBeGreaterThan(1)
				expect(m.deletions()).toEqual([])
			}
			await m.f.b.db.prepare('UPDATE app_env_original_erasures SET plan = ? WHERE id = ?').bind(plan, erasure).run()
			await runOriginalErasures({ ...m.deps(), clock: Date.now })
			expect(await m.row(erasure)).toMatchObject({ state: 'succeeded' })
		})

		test('a pass whose checks took longer than its time still deletes', async () => {
			const m = await moved()
			const erasure = await m.begin()
			let now = 0
			const slow: ProviderFilesRelocation = {
				...withoutErasure(m.f.files),
				list: async (bucket, after) => {
					now += ERASURE_PASS_MS
					return await m.f.files.list(bucket, after)
				},
				eraseOutside: (target, bucket, keys) => m.f.files.eraseOutside(target, bucket, keys),
			}
			await runOriginalErasures({ ...m.deps({ files: slow }), clock: () => now })
			expect(await m.row(erasure)).toMatchObject({ state: 'succeeded' })
		})

		test('an erasure goes with its environment, so its approval never reaches a later one of the same name', async () => {
			const m = await moved()
			const erasure = await m.begin()
			expect(await m.f.b.repositories.registry.deleteAppEnv(APP, ENV)).toBe(true)
			expect(await m.f.b.repositories.originalErasures.get(erasure)).toBeNull()
			expect(await m.advance(erasure)).toBe('ended')
			expect(m.deletions()).toEqual([])
		})

		/** The console's API and its approvals over a moved, protected environment. */
		async function approvals() {
			const m = await moved()
			const { f } = m
			await fixtureProtect(f.b.repositories.registry, f.locks, TARGET, true)
			const audits: DomainEvent[] = []
			const scope = { type: 'app', value: APP }
			const who = (label: string, ...actions: string[]): AuthContext => ({
				...authWithPermissions(actions.map((action) => ({ action, scope })), label),
				audit: (event) => {
					audits.push(event)
					return Promise.resolve()
				},
			})
			const people = {
				reader: who('reader', 'data.read'),
				agent: who('agent', 'data.read', 'data.manage', 'access.request'),
				person: who('person', 'data.read', 'data.manage', 'access.approve'),
				second: who('second', 'data.read', 'data.manage', 'access.approve'),
			}
			/** A call by key, what the command-line client and an agent are, or from the console. */
			const call = async (auth: AuthContext, method: string, input: Record<string, unknown> = {}, from: 'key' | 'console' = 'key') => {
				const request = rpcRequest(method, { ...TARGET, ...input })
				if (from === 'key') request.headers.set('Authorization', 'Bearer px_test')
				const response = await rpcResult(request, {
					repositories: f.b.repositories,
					auth,
					queue: { send: () => Promise.resolve() },
					logs: { get: () => Promise.resolve(null) },
					provider: f.provider,
					lock: f.locks,
					cancelRun: () => Promise.resolve(),
					opsTransport: m.deps().ops,
				}, { consoleOrigin: 'https://console.example.test' })
				const body: unknown = await response.json()
				return { status: response.status, body }
			}
			const iam = fakePasskeyIam(['p-person', 'p-second'])
			const context = (auth: AuthContext, headers: Record<string, string>): ApprovalRequestContext => {
				const request = new Request('https://console.example.test/api/rpc', { method: 'POST', headers })
				const stepUp = iamPasskeyStepUp(iam.gateway, request)
				return {
					...(stepUp === null ? {} : { stepUp }),
					repositories: f.b.repositories,
					reservedHosts: [],
					provider: f.provider,
					vault: () => Promise.resolve(vault),
					auth,
					admission: { request },
					lock: f.locks,
					maintenance: { lock: f.locks, ops: m.deps().ops },
					consoleOrigin: 'https://console.example.test',
				}
			}
			const asAgent = context(people.agent, { Authorization: 'Bearer px_test' })
			const inConsole = (auth: AuthContext) => context(auth, { ...consoleTokenHeaders(auth.principal?.id ?? ''), 'Sec-Fetch-Site': 'same-origin' })
			const asPerson = inConsole(people.person)
			const ask = async (digest: string) => await createApprovalRequestUseCase(asAgent, { kind: 'data.originals.erase', input: { ...TARGET, digest } })
			const read = async (id: string) => await getApprovalRequestUseCase(asPerson, id)
			const approve = async (id: string, who: AuthContext = people.person, passkey = true) => {
				const c = inConsole(who)
				const input = { id, decision: 'approve' as const, inputDigest: (await getApprovalRequestUseCase(c, id)).inputDigest }
				const stepUp = passkey ? answerChallenge(await challengeApprovalRequestUseCase(c, input), who.principal?.id ?? '') : undefined
				return await decideApprovalRequestUseCase(c, { ...input, ...(stepUp === undefined ? {} : { stepUp }) })
			}
			/** The console's own call, which every caller gets a request from; the request it made. */
			const askInConsole = async (digest: string, who: AuthContext = people.person) => {
				const { status, body } = await call(who, 'data.originals.erase', { digest }, 'console')
				const message = z.object({ error: z.string() }).parse(body).error
				expect({ status, message }).toEqual({ status: 409, message: expect.stringContaining('the change was not made') })
				return message.match(/\/approvals\/requests\/([0-9a-f-]+)/)?.[1] ?? ''
			}
			return { ...m, iam, audits, people, call, ask, askInConsole, read, approve }
		}

		test('over the API: a key reads the dry run, its erasure waits for a person, and a stop needs none', async () => {
			const m = await approvals()
			const { agent, reader } = m.people
			expect((await m.call(authWithPermissions([]), 'data.originals.plan')).status).toBe(404)
			const digest = await m.digest()
			expect(await m.call(reader, 'data.originals.plan')).toMatchObject({
				status: 200,
				body: { ...TARGET, plan: { digest, bucket: { name: OUTSIDE } }, refusal: null, erasure: null },
			})
			expect((await m.call(reader, 'data.originals.erase', { digest })).status).toBe(404)
			expect((await m.call(agent, 'data.originals.erase', { digest: 'nonsense' })).status).toBe(400)
			expect(await m.call(agent, 'data.originals.erase', { digest: '0'.repeat(64) })).toMatchObject({
				status: 409,
				body: { error: expect.stringContaining('not what that digest names') },
			})
			expect(await m.call(agent, 'data.originals.erase', { digest })).toMatchObject({
				status: 409,
				body: { error: expect.stringContaining('/approvals/requests/') },
			})
			expect(await m.f.b.repositories.originalErasures.latest(APP, ENV)).toBeNull()
			expect(m.deletions()).toEqual([])

			expect((await m.call(agent, 'data.originals.stop')).status).toBe(409)
			await m.begin()
			expect(await m.call(reader, 'data.originals.plan')).toMatchObject({
				body: { plan: null, refusal: { code: 'erasure_running' }, erasure: { state: 'running', step: 'objects' } },
			})
			expect((await m.call(reader, 'data.originals.stop')).status).toBe(404)
			expect(await m.call(agent, 'data.originals.stop')).toMatchObject({ status: 200, body: { state: 'failed', errorCode: 'stopped' } })
			expect(m.audits.map(({ action }) => action)).toContain('data.originals.stop')
		})

		test('an approved request starts the erasure it showed, under its own operation', async () => {
			const m = await approvals()
			m.f.files.held.get(INSIDE)?.delete('b.txt')
			m.f.outside.outside.set('rehearsal', { ...m.f.outside.heldOutside('application') })
			const { id } = await m.ask(await m.digest())
			const { description } = await m.read(id)
			expect(description.summary.map(({ text }) => text).join('')).toBe(
				`Delete for good what the move of ${APP}@${ENV} left outside the data jurisdiction`,
			)
			expect(description.facts.map(({ label }) => label)).toEqual(['Object application', 'Object rehearsal', 'Bucket', 'Kept', 'Plan'])
			expect(description.warnings?.map(({ text }) => text)).toEqual([
				'nothing in Fabrika brings back what this deletes, and no later step undoes the move',
				expect.stringContaining('the move did not copy rehearsal'),
				expect.stringMatching(/^1 files of the old bucket are not in the new one.*\(b\.txt\)$/),
			])
			expect(description.facts[0]?.value).toMatchObject({ text: expect.stringContaining('9 rows in 3 tables (t1 3, t2 3, t3 3)') })
			expect(m.deletions()).toEqual([])
			// A backup of the next day changes nothing of what was shown.
			await m.backup()
			const decided = await m.approve(id)
			expect(decided.state).toBe('executed')
			const erasure = await m.f.b.repositories.originalErasures.latest(APP, ENV)
			expect(erasure).toMatchObject({ id: decided.operationId, state: 'running', actor: 'user:p-person' })
			expect(m.audits.map(({ action }) => action)).toContain('data.originals.erase')
			expect(await m.advance(erasure?.id ?? '')).toBe('succeeded')
			expect(m.f.outside.heldOutside('rehearsal').tables).toEqual([])
		})

		// A case each: a moved environment takes a database of its own.
		for (
			const protection of [
				{ name: 'protected, `data: person`', on: true, policy: STRICT_POLICY },
				{ name: 'protected, `data: off`', on: true, policy: { ...STRICT_POLICY, data: 'off' as const } },
				{ name: 'protected, `data: refuse`', on: true, policy: { ...STRICT_POLICY, data: 'refuse' as const } },
				{ name: 'not protected', on: false, policy: STRICT_POLICY },
			]
		) {
			test(`a person in the console gets a request too, and only a passkey starts the erasure: ${protection.name}`, async () => {
				const m = await approvals()
				await fixtureProtect(m.f.b.repositories.registry, m.f.locks, TARGET, protection.on, Date.now, storedPolicy(protection.policy))
				const nothing = async () => {
					expect(await m.f.b.repositories.originalErasures.latest(APP, ENV)).toBeNull()
					expect(m.deletions()).toEqual([])
				}
				const digest = await m.digest()
				if (protection.policy.data === 'refuse') {
					expect(await m.call(m.people.agent, 'data.originals.erase', { digest })).toMatchObject({
						status: 403,
						body: { error: expect.stringContaining('first sets `data` to `person`') },
					})
				}
				const id = await m.askInConsole(digest)
				await nothing()
				expect(await m.read(id)).toMatchObject({ state: 'pending', stepUp: 'webauthn', requester: { credential: 'console', personId: 'p-person' } })
				await expect(m.approve(id, m.people.person, false)).rejects.toThrow('takes a passkey')
				m.iam.people.clear()
				await expect(m.approve(id)).rejects.toThrow('no passkey')
				await nothing()
				expect((await m.read(id)).state).toBe('pending')
				// One administrator is enough under the defaults: the person who asked, with their passkey.
				m.iam.people.add('p-person')
				const decided = await m.approve(id)
				expect(decided.state).toBe('executed')
				expect(await m.f.b.repositories.originalErasures.latest(APP, ENV)).toMatchObject({ id: decided.operationId, actor: 'user:p-person' })
			})
		}

		for (const way of ['second person', 'setting'] as const) {
			test(`where the requester may not approve, one administrator alone erases nothing, until the way out: ${way}`, async () => {
				const settings = { ...STRICT_SETTINGS, requesterMayApprove: { ...STRICT_SETTINGS.requesterMayApprove, data: false } }
				const protect = async (m: Awaited<ReturnType<typeof approvals>>, held: typeof STRICT_SETTINGS) =>
					await fixtureProtect(m.f.b.repositories.registry, m.f.locks, TARGET, true, Date.now, storedPolicy(STRICT_POLICY), storedSettings(held))
				const m = await approvals()
				await protect(m, settings)
				const id = await m.askInConsole(await m.digest())
				await expect(m.approve(id)).rejects.toThrow('another person with access.approve decides it')
				expect(m.iam.bindings).toEqual([])
				expect(await m.f.b.repositories.originalErasures.latest(APP, ENV)).toBeNull()
				// The settings are read at the decision, so the waiting request need not be asked for again.
				if (way === 'setting') await protect(m, STRICT_SETTINGS)
				expect((await m.approve(id, way === 'setting' ? m.people.person : m.people.second)).state).toBe('executed')
			})
		}

		test('a request whose plan changed before its approval starts nothing', async () => {
			const m = await approvals()
			const { id } = await m.ask(await m.digest())
			m.f.files.held.get(OUTSIDE)?.add('late.txt')
			expect((await m.approve(id)).state).toBe('failed')
			expect(await m.f.b.repositories.originalErasures.latest(APP, ENV)).toBeNull()
			expect(m.deletions()).toEqual([])
		})

		test('the page names the fullest tables, and no name of the application can pass for its words or reorder them', async () => {
			const m = await approvals()
			const held = m.f.outside.heldOutside('application')
			const odd = `a\u202e, nothing 0)`
			m.f.outside.outside.set('rehearsal', {
				...held,
				tables: [...Array.from({ length: 60 }, (_, index) => ({ name: `small${index}`, rows: 1 })), { name: odd, rows: 7 }],
			})
			const { id } = await m.ask(await m.digest())
			const text = (await m.read(id)).description.facts[1]?.value.text
			expect(text).toContain('67 rows in 61 tables ("a\\u{202e}, nothing 0)" 7, small0 1')
			expect(text).toContain('11 more, which the dry run names')
			// A size SQLite changed alone is no other plan.
			m.f.outside.outside.set('application', { ...held, sizeBytes: held.sizeBytes + 4096 })
			expect((await m.approve(id)).state).toBe('executed')
		})

		test('no request is made whose page would show another plan than its digest, or none', async () => {
			const m = await approvals()
			m.f.files.held.get(INSIDE)?.delete('b.txt')
			const digest = await m.digest()
			// The file is back while the page is read, and gone again later: another plan, then the one the digest names.
			m.f.files.held.get(INSIDE)?.add('b.txt')
			await expect(m.ask(digest)).rejects.toThrow('not what that digest names')
			m.f.files.held.get(INSIDE)?.delete('b.txt')
			const { id } = await m.ask(digest)
			expect((await m.read(id)).description.facts.at(-1)).toMatchObject({ label: 'Plan', value: { text: digest } })
			m.f.state.fault = () => 'down'
			await expect(m.ask(digest)).rejects.toThrow('gave no usable answer')
			expect((await m.approve(id)).state).toBe('failed')
			m.f.state.fault = () => undefined
			expect(await m.f.b.repositories.originalErasures.latest(APP, ENV)).toBeNull()
			expect(m.deletions()).toEqual([])
		})

		sweep('Control dying before or after any step of an erasure: the next pass ends it, and nothing that serves changes', async () => {
			const whole = await moved()
			const wholeId = await whole.begin()
			whole.f.state.timeline.length = 0
			await whole.advance(wholeId)
			const lines = [...whole.f.state.timeline]
			expect(lines.length).toBeGreaterThan(8)
			for (const when of ['before', 'lose'] as const) {
				for (let at = 0; at < lines.length; at++) {
					const m = await moved()
					const kept = m.kept()
					const erasure = await m.begin()
					let count = 0
					m.f.state.before = (line) => {
						const now = count++
						// A lost answer: the call took effect, and Control died before it heard so.
						if (now === (when === 'lose' ? at + 1 : at)) throw new Crash(line)
					}
					await m.advance(erasure).catch((error: unknown) => {
						if (!(error instanceof Crash)) throw error
					})
					m.f.state.before = () => {}
					// A files call that throws reads as unavailable, so the pass may have gone on or waited.
					if ((await m.row(erasure)).state === 'running') await m.advance(erasure)
					expect({ when, line: lines[at], state: (await m.row(erasure)).state }).toEqual({ when, line: lines[at], state: 'succeeded' })
					expect(m.f.files.held.has(OUTSIDE)).toBe(false)
					expect(m.kept()).toBe(kept)
				}
			}
		}, 120_000)
	})
}

/** The provider double of a release before the erasure. */
function withoutErasure(files: Buckets): ProviderFilesRelocation {
	return {
		locationHint: files.locationHint,
		jurisdiction: files.jurisdiction,
		refusal: () => files.refusal(),
		bucketName: (target, location) => files.bucketName(target, location),
		location: (bucket) => files.location(bucket),
		create: (bucket) => files.create(bucket),
		list: (bucket, after) => files.list(bucket, after),
		copy: (source, target, name) => files.copy(source, target, name),
		head: (bucket, name) => files.head(bucket, name),
		copyStep: (source, target, name, state) => files.copyStep(source, target, name, state),
		digest: (bucket, name) => files.digest(bucket, name),
		seal: (bucket, object, generation) => files.seal(bucket, object, generation),
		bound: () => files.bound(),
	}
}
