// A move of an environment's object and files bucket into the installation's data jurisdiction (ADR-0113 §5), over the
// relational store with two fakes of its objects: the ones outside, and the empty ones a version in the jurisdiction
// reaches by the same names. The provider double refuses a deploy that reaches other objects than the version it replaces.

import type { ApplicationObjects } from '@fabrika/auth-core'
import { type BlobStore, type SqlDatabase, SqlDeployLocks, uuidv7 } from '@fabrika/platform'
import { checkoutRelativeDirectory } from '@fabrika/provider-cloudflare/runner'
import {
	type ControlProvider,
	type ProviderFilesObject,
	type ProviderFilesObjectHead,
	type ProviderFilesRelocation,
} from '@fabrika/provider-contract'
import { afterEach, describe, expect, test } from 'bun:test'
import { DATA_IMPORT_SINCE } from '../approval/floors'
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
	startMaintenance,
	startMove,
	startRecovery,
} from '../data-operations'
import { type ControlRepositories, createControlRepositories } from '../db'
import { VaultOpsKeys } from '../ops-key'
import { executeDeploy, operationDeploys, type RunDeps } from '../run-lifecycle'
import { VaultSecretResolver } from '../secret-resolver'
import { frameworkLockfile, memoryCommits } from './helpers/commits'
import { healthOnly } from './helpers/contracts'
import { createHarness } from './helpers/harness'
import { fixtureProtect } from './helpers/lock'
import { FakeEnvironments, type Fault, key } from './helpers/ops-environments'
import { createPostgres, hasPostgres, skipReason } from './helpers/postgres'
import { providerEnvironment, TEST_PROVIDER_ID } from './helpers/provider'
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
		return Promise.resolve({ objects: keys.slice(0, 2).map((name) => this.object(bucket, name)), truncated: keys.length > 2 })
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
		return { key: name, size: 10, etag: this.corrupt && bucket === INSIDE ? 'other' : 'e', multipart: false }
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
			return { b, state, inside, outside, files, deps, deploy, newest, start, pass, drive, settle, served }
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
	})
}
