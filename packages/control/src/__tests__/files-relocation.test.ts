// A files bucket relocation (ADR-0070 §12) moves an application environment's files bucket to the installation's location
// hint: the new bucket is created and checked, the old one scanned, the environment frozen, every object copied and
// verified, the deploy pointed at the new bucket, the binding confirmed and waited out, the old bucket sealed, and the
// environment opened again. `data.start` only records it; the maintenance pass drives it under the lease. Against the
// fake ops environment, a fake files provider and a provider double, with the real deploy path, SQL lease and records,
// on SQLite always and on Postgres when FABRIKA_TEST_POSTGRES_URL is set.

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
import { runBackupSchedule } from '../backups'
import {
	advanceDataOperation,
	BUCKET_NOT_BOUND_CODE,
	COPY_MISMATCH_CODE,
	type DataOperationDeps,
	FILES_REFUSED_CLOSED_CODE,
	FILES_REFUSED_CODE,
	NEW_VERSION_DEADLINE_S,
	OBJECT_KEY_UNADDRESSABLE_CODE,
	OBJECT_TOO_LARGE_CODE,
	type OpsTarget,
	POINT_FAILED_CODE,
	recordedFilesLocation,
	recordedMaintenance,
	recoveryTarget,
	RELOCATION_LOCATION_MISMATCH_CODE,
	REPLACED_VERSION_DEADLINE_S,
	SEAL_REFUSED_CODE,
	startMaintenance,
	startRecovery,
	startRelocation,
	toDataOperationDto,
	UNEXPECTED_BUCKET_CODE,
	VERIFY_RANGE_BYTES,
} from '../data-operations'
import { type ControlRepositories, createControlRepositories } from '../db'
import { VaultOpsKeys } from '../ops-key'
import { executeDeploy, operationDeploys, type RunDeps } from '../run-lifecycle'
import { VaultSecretResolver } from '../secret-resolver'
import { memoryCommits } from './helpers/commits'
import { healthOnly } from './helpers/contracts'
import { createHarness } from './helpers/harness'
import { fixtureProtect } from './helpers/lock'
import { FakeEnvironments } from './helpers/ops-environments'
import { createPostgres, hasPostgres, skipReason } from './helpers/postgres'
import { providerEnvironment, TEST_PROVIDER_ID } from './helpers/provider'
import { createTestVault } from './helpers/vault'

if (!hasPostgres) console.warn(`files-relocation.test.ts Postgres half ${skipReason}`)

const APP = 'crm'
const ENV = 'prod'
const TARGET: OpsTarget = { appId: APP, env: ENV }
const HINT = 'eeur'
const SOURCE = 'prod-crm-files'
const MOVED = `prod-crm-files-${HINT}`
const MIB = 1024 * 1024
/** A multipart object over three verify ranges. */
const BIG_SIZE = 2 * VERIFY_RANGE_BYTES + 22 * MIB

const vault = await createTestVault()

interface Stored {
	content: string
	size: number
	etag: string
	multipart: boolean
	httpMetadata: Record<string, string>
	customMetadata: Record<string, string>
}

/** The source bucket's objects, three list pages of two at most. */
function sourceObjects(): Map<string, Stored> {
	const small = (content: string, metadata: Partial<Stored> = {}): Stored => ({
		content,
		size: content.length,
		etag: `etag-${content}`,
		multipart: false,
		httpMetadata: {},
		customMetadata: {},
		...metadata,
	})
	return new Map([
		['__fabrika/ops/application/state', small('state-application', { httpMetadata: { 'content-type': 'application/json' } })],
		['__fabrika/ops/rehearsal/state', small('state-rehearsal')],
		['a.txt', small('hello', { httpMetadata: { 'content-type': 'text/plain', 'cache-control': 'no-store' } })],
		['big.bin', {
			content: 'big',
			size: BIG_SIZE,
			etag: 'etag-big-3',
			multipart: true,
			httpMetadata: { 'content-type': 'application/octet-stream' },
			customMetadata: { owner: 'u1' },
		}],
		['z.png', small('png', { customMetadata: { width: '10' } })],
	])
}

/** Every key the source holds, in listing order. */
const KEYS = ['__fabrika/ops/application/state', '__fabrika/ops/rehearsal/state', 'a.txt', 'big.bin', 'z.png']

/**
 * The provider's files primitives over in-memory buckets. Each call is logged with the number of ops requests sent
 * before it, so a timeline places it. `fault` throws for a call, as a provider error; `corrupt` makes a copy differ.
 */
class FakeFiles implements ProviderFilesRelocation {
	locationHint: string | null = HINT
	readonly buckets = new Map<string, { location: string; objects: Map<string, Stored> }>([[SOURCE, { location: 'wnam', objects: sourceObjects() }]])
	readonly calls: { readonly at: number; readonly call: string }[] = []
	pageSize = 2
	/** The location `create` puts a new bucket at; the one asked for by default. */
	createsAt: string | null = null
	validNames = true
	boundBucket: string | null = SOURCE
	refuse: (object: ProviderFilesObject) => 'too_large' | 'unaddressable' | null = () => null
	fault: (call: string) => boolean = () => false
	/** The status and S3 code a call is refused with for good, as the storage answers a 4xx. */
	refusing: (call: string) => { readonly status: number; readonly code: string | null } | null = () => null
	corrupt: (key: string, copy: number) => boolean = () => false
	private readonly copies = new Map<string, number>()

	constructor(private readonly sent: () => number) {}

	private log(call: string): void {
		this.calls.push({ at: this.sent(), call })
		if (this.fault(call)) throw new Error('the provider failed')
		const refused = this.refusing(call)
		if (refused !== null) throw new ProviderFilesRefusedError(`refused ${call}`, refused.status, refused.code)
	}

	private bucket(name: string): Map<string, Stored> {
		const bucket = this.buckets.get(name)
		if (bucket === undefined) throw new Error(`no bucket ${name}`)
		return bucket.objects
	}

	/** The calls whose text starts with `prefix`. */
	called(prefix: string): string[] {
		return this.calls.map(({ call }) => call).filter((call) => call.startsWith(prefix))
	}

	refusal(object: ProviderFilesObject): 'too_large' | 'unaddressable' | null {
		return this.refuse(object)
	}

	bucketName(target: { readonly appId: string; readonly env: string }, location: string | null): string | null {
		if (!this.validNames) return null
		return location === null ? `${target.env}-${target.appId}-files` : `${target.env}-${target.appId}-files-${location}`
	}

	location(bucket: string): Promise<string | null> {
		this.log(`location ${bucket}`)
		return Promise.resolve(this.buckets.get(bucket)?.location ?? null)
	}

	create(bucket: string, location: string): Promise<void> {
		this.log(`create ${bucket} ${location}`)
		if (!this.buckets.has(bucket)) this.buckets.set(bucket, { location: this.createsAt ?? location, objects: new Map() })
		return Promise.resolve()
	}

	list(bucket: string, after: string | null): Promise<{ readonly objects: readonly ProviderFilesObject[]; readonly truncated: boolean }> {
		this.log(`list ${bucket} ${after ?? '-'}`)
		const keys = [...this.bucket(bucket).keys()].sort().filter((key) => after === null || key > after)
		const objects = keys.slice(0, this.pageSize).map((key) => this.object(bucket, key))
		return Promise.resolve({ objects, truncated: keys.length > this.pageSize })
	}

	copy(source: string, target: string, key: string): Promise<void> {
		this.log(`copy ${key}`)
		const original = this.bucket(source).get(key)
		if (original === undefined) throw new Error(`no object ${key}`)
		const copy = (this.copies.get(key) ?? 0) + 1
		this.copies.set(key, copy)
		const bad = this.corrupt(key, copy)
		this.bucket(target).set(key, {
			...original,
			content: bad ? `${original.content}~` : original.content,
			etag: bad ? `${original.etag}~` : original.etag,
		})
		return Promise.resolve()
	}

	head(bucket: string, key: string): Promise<ProviderFilesObjectHead | null> {
		this.log(`head ${bucket} ${key}`)
		const stored = this.bucket(bucket).get(key)
		if (stored === undefined) return Promise.resolve(null)
		return Promise.resolve({ ...this.object(bucket, key), httpMetadata: stored.httpMetadata, customMetadata: stored.customMetadata })
	}

	digest(bucket: string, key: string, range: { readonly offset: number; readonly length: number }): Promise<string> {
		this.log(`digest ${bucket} ${key} ${range.offset / MIB}+${range.length / MIB}`)
		const stored = this.bucket(bucket).get(key)
		if (stored === undefined) throw new Error(`no object ${key}`)
		return Promise.resolve(`${stored.content}@${range.offset}+${range.length}`)
	}

	seal(bucket: string, object: string, generation: number): Promise<void> {
		this.log(`seal ${bucket} ${object} @${generation}`)
		return Promise.resolve()
	}

	bound(): Promise<string | null> {
		this.log('bound')
		return Promise.resolve(this.boundBucket)
	}

	private object(bucket: string, key: string): ProviderFilesObject {
		const stored = this.bucket(bucket).get(key)
		if (stored === undefined) throw new Error(`no object ${key}`)
		return { key, size: stored.size, etag: stored.etag, multipart: stored.multipart }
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
			const fixture = await createPostgres('files_relocation')
			return { repositories: createControlRepositories(fixture.db), db: fixture.db, close: () => fixture.close() }
		},
	},
]

/** What the provider double does with one deploy: succeed, or refuse it before accepting it. */
type Verdict = 'succeeded' | 'not_accepted'

for (const backend of backends) {
	describe.skipIf(backend.skip)(`a files bucket relocation (${backend.name})`, () => {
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
			const files = new FakeFiles(() => fake.requests().length)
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
				/** Where in the object's requests each deploy happened, with the files location and rollback it was handed. */
				deploys: [] as { at: number; filesLocation: string | undefined; rollback: boolean }[],
				verdict: (): Verdict => 'succeeded',
				/** Whether the runner forwards the files location; an older one deploys the bucket the environment was created with. */
				forwards: true,
				/** Whether a rollback deploy's provider confirms the replaced version gone. */
				replaces: true,
			}
			const provider: ControlProvider = {
				id: TEST_PROVIDER_ID,
				normalizeRegistration: (input) => input,
				applicationRoot: (source) => checkoutRelativeDirectory(source.workerDir),
				source: { binding: 'connection' },
				resolveSource: () => Promise.resolve({ commitSha: 'a'.repeat(40) }),
				opsChannel: () => state.serves,
				dataOperations: () => state.serves,
				deploy: async (input) => {
					state.deploys.push({ at: fake.requests().length, filesLocation: input.filesLocation, rollback: input.rollback === true })
					if (state.verdict() === 'not_accepted') throw new Error('the provider refused the deploy')
					await input.events.externalId(`${input.runId}-external`)
					files.boundBucket = files.bucketName(TARGET, state.forwards ? (input.filesLocation ?? null) : null)
					return { state: 'succeeded', ...(input.rollback === true && state.replaces ? { replacedRunning: true } : {}) }
				},
				filesRelocation: files,
			}
			const runDeps = (): RunDeps => ({
				repositories: b.repositories,
				lock: locks,
				secrets: new VaultSecretResolver({}),
				provider,
				logs: store,
				runLogs: store,
				commits: memoryCommits({ 'fabrika.contract.ts': healthOnly(APP) }),
				opsKeys: new VaultOpsKeys(b.repositories.opsKeys, () => Promise.resolve(vault)),
				ops: fake,
			})
			// Real time at the start, as the runs' own stamps are.
			const clock = { start: Date.now(), now: 0, spentAt: Number.POSITIVE_INFINITY }
			clock.now = clock.start
			/** What every operation needs; `deps` adds the deploys and the files primitives. */
			const bare = () => ({ repositories: b.repositories, lock: locks, ops: fake })
			const deps = (overrides: Partial<DataOperationDeps> = {}): DataOperationDeps => ({
				...bare(),
				deploys: operationDeploys(runDeps()),
				files,
				clock: () => clock.now,
				wait: (ms) => {
					clock.now += ms
					return Promise.resolve()
				},
				passSpent: () => clock.now >= clock.spentAt,
				...overrides,
			})
			const run = async (): Promise<string> => {
				const id = uuidv7()
				await b.repositories.runs.createRun({ id, appId: APP, env: ENV, ref: 'main', trigger: 'manual', actor: 'user:test' })
				return id
			}
			const operations = async () => [...(await b.repositories.dataOperations.listForEnvironment(APP, ENV, { limit: 10 }))]
			/** The first deploy, which the relocation's deploy redeploys. */
			const deployFirst = async (): Promise<void> => {
				const first = await run()
				expect(await executeDeploy(runDeps(), { runId: first })).toEqual({ runId: first, status: 'succeeded' })
				fake.sent.length = 0
				state.deploys.length = 0
				files.calls.length = 0
			}
			/** Records the relocation as `data.start` does: nothing is driven. */
			const start = async (): Promise<string> => {
				const started = await startRelocation(deps(), { ...TARGET, actor: 'user:test' })
				if (started.kind !== 'started') throw new Error(`the relocation did not start: ${JSON.stringify(started)}`)
				return started.operation.id
			}
			/** One turn of the maintenance pass on the relocation, as a successor under the lease it acquires. */
			const drive = async (overrides: Partial<DataOperationDeps> = {}) => await advanceDataOperation(deps(overrides), (await operations())[0]?.id ?? '')
			const relocation = async () => {
				const [operation] = await operations()
				return operation === undefined ? null : await b.repositories.relocations.get(operation.id)
			}
			/** The object's requests with each deploy and each seal in its place. */
			const timeline = (): string[] => {
				const requests = fake.requests()
				const inserted = [
					...state.deploys.map((deploy) => ({ at: deploy.at, line: `deploy ${deploy.filesLocation ?? 'original'}` })),
					...files.calls.filter(({ call }) => call.startsWith('seal')).map(({ at, call }) => ({ at, line: call })),
				]
				// In the order they happened: each goes in after the ones before it at the same place.
				let offset = 0
				for (const { at, line } of inserted.sort((a, b) => a.at - b.at)) requests.splice(at + offset++, 0, line)
				return requests
			}
			const target = () => files.buckets.get(MOVED)?.objects
			return {
				b,
				fake,
				files,
				state,
				bare,
				deps,
				run,
				operations,
				deployFirst,
				start,
				drive,
				relocation,
				timeline,
				target,
				clock,
				locks,
				provider,
				runDeps,
			}
		}

		test('data.start only records it; the pass creates, copies, verifies, points, confirms, seals and opens', async () => {
			const f = await open()
			await f.deployFirst()
			const id = await f.start()
			expect(f.fake.requests()).toEqual(['inspect'])
			expect(f.files.called('copy')).toEqual([])
			expect(await f.operations()).toMatchObject([{ id, kind: 'relocate', state: 'running', step: 'create', target_mode: 'open', generation: 1 }])
			expect(await f.relocation()).toMatchObject({
				source_bucket: SOURCE,
				source_location: null,
				target_bucket: MOVED,
				target_location: HINT,
				cursor: null,
				point_run_id: null,
				failure: null,
			})

			// No daily backup joins the pass.
			await f.b.repositories.backups.setSchedule(APP, ENV, false, 'user:test')
			const pass = await runBackupSchedule({ ...f.deps(), repositories: f.b.repositories, provider: f.provider })
			expect(pass).toMatchObject({ resumed: 1, succeeded: 1, errored: 0 })
			expect(f.timeline()).toEqual([
				'inspect',
				// The pass is a successor: it fences the serving object first.
				'state application open @2',
				'state application closed @3',
				'state rehearsal inspect @3',
				`deploy ${HINT}`,
				// Each listed object of the old bucket serves nothing to a version that binds it again.
				`seal ${SOURCE} application @4`,
				`seal ${SOURCE} rehearsal @4`,
				'state application open @5',
			])
			// One real copy before the freeze, then every key once.
			expect(f.files.called('copy')).toEqual([`copy ${KEYS[0]}`, ...KEYS.map((key) => `copy ${key}`)])
			expect(f.files.called(`head ${MOVED} ${KEYS[0]}`)).toHaveLength(2)
			// The multipart object is compared by its bytes, range by range; the others by their etag.
			expect(f.files.called(`digest ${SOURCE} `)).toEqual([
				`digest ${SOURCE} big.bin 0+64`,
				`digest ${SOURCE} big.bin 64+64`,
				`digest ${SOURCE} big.bin 128+22`,
			])
			expect(f.files.buckets.get(MOVED)?.location).toBe(HINT)
			expect(f.target()).toEqual(f.files.buckets.get(SOURCE)?.objects)
			// The relocation's own deploy replaces the running version at once; its provider confirmed it.
			expect(f.state.deploys).toEqual([{ at: expect.any(Number), filesLocation: HINT, rollback: true }])
			expect(await f.operations()).toMatchObject([{ id, kind: 'relocate', state: 'succeeded', step: 'open', target_mode: 'open', generation: 5 }])
			const [operation] = await f.operations()
			expect(operation?.deadline_at).toBe(Math.ceil(f.clock.start / 1000) + REPLACED_VERSION_DEADLINE_S)
			expect(await f.relocation()).toMatchObject({ replaced_running: 1, retried_key: null, failure: null })
			expect(await f.b.repositories.runs.getRun((await f.relocation())?.point_run_id ?? '')).toMatchObject({ status: 'succeeded' })
			expect(await recordedFilesLocation(f.b, TARGET)).toBe(HINT)
			expect(await recordedMaintenance(f.b, TARGET)).toBe('open')

			// An ordinary deploy after it binds the moved bucket, with no immediate code update.
			f.state.deploys.length = 0
			const later = await f.run()
			expect(await executeDeploy(f.runDeps(), { runId: later })).toEqual({ runId: later, status: 'succeeded' })
			expect(f.state.deploys).toEqual([{ at: expect.any(Number), filesLocation: HINT, rollback: false }])
		})

		test('an environment no relocation moved deploys without a files location', async () => {
			const f = await open()
			await f.deployFirst()
			const second = await f.run()
			expect(await executeDeploy(f.runDeps(), { runId: second })).toEqual({ runId: second, status: 'succeeded' })
			expect(f.state.deploys).toEqual([{ at: expect.any(Number), filesLocation: undefined, rollback: false }])
			expect(await recordedFilesLocation(f.b, TARGET)).toBeNull()
		})

		test('each refusal at the start records nothing', async () => {
			const f = await open()
			const refused = async (deps: DataOperationDeps) => await startRelocation(deps, { ...TARGET, actor: 'user:test' })
			expect(await refused(f.deps())).toEqual({ kind: 'refused', reason: 'nothing_deployed' })
			await f.deployFirst()
			expect(await refused({ ...f.bare(), deploys: operationDeploys(f.runDeps()) })).toEqual({ kind: 'refused', reason: 'no_relocation' })
			expect(await refused({ ...f.bare(), files: f.files })).toEqual({ kind: 'refused', reason: 'no_deploys' })
			f.files.locationHint = null
			expect(await refused(f.deps())).toEqual({ kind: 'refused', reason: 'no_location_hint' })
			f.files.locationHint = HINT
			f.state.serves = false
			expect(await refused(f.deps())).toEqual({ kind: 'refused', reason: 'not_served' })
			f.state.serves = true
			f.files.validNames = false
			expect(await refused(f.deps())).toEqual({ kind: 'refused', reason: 'invalid_bucket_name' })
			f.files.validNames = true
			f.files.fault = (call) => call.startsWith('location')
			expect(await refused(f.deps())).toEqual({ kind: 'refused', reason: 'files_unavailable' })
			f.files.fault = () => false
			f.files.buckets.set(MOVED, { location: HINT, objects: new Map() })
			expect(await refused(f.deps())).toEqual({ kind: 'refused', reason: 'relocation_target_exists' })
			f.files.buckets.delete(MOVED)
			const source = f.files.buckets.get(SOURCE)
			if (source === undefined) throw new Error('no source bucket')
			f.files.buckets.set(SOURCE, { ...source, location: HINT })
			expect(await refused(f.deps())).toEqual({ kind: 'refused', reason: 'already_at_location' })
			f.files.buckets.delete(SOURCE)
			expect(await refused(f.deps())).toEqual({ kind: 'refused', reason: 'no_files_bucket' })
			f.files.buckets.set(SOURCE, source)
			expect(await f.operations()).toEqual([])
			expect(f.files.called('create')).toEqual([])

			// A closed environment, then one whose operation still runs.
			expect(await startMaintenance(f.deps(), { ...TARGET, mode: 'closed', actor: 'user:test' })).toMatchObject({ result: 'succeeded' })
			expect(await refused(f.deps())).toEqual({ kind: 'refused', reason: 'not_open' })
			expect(await startMaintenance(f.deps(), { ...TARGET, mode: 'open', actor: 'user:test' })).toMatchObject({ result: 'succeeded' })
			await f.start()
			expect(await refused(f.deps())).toEqual({ kind: 'refused', reason: 'operation_running' })
		})

		test('a moved environment refuses another move to the same hint', async () => {
			const f = await open()
			await f.deployFirst()
			await f.start()
			expect(await f.drive()).toMatchObject({ result: 'succeeded' })
			expect(await startRelocation(f.deps(), { ...TARGET, actor: 'user:test' })).toEqual({ kind: 'refused', reason: 'already_at_location' })
		})

		test('a new bucket at another location fails before anything is frozen', async () => {
			const f = await open()
			await f.deployFirst()
			f.files.createsAt = 'wnam'
			await f.start()
			expect(await f.drive()).toMatchObject({
				result: 'failed',
				operation: { state: 'failed', step: 'create', target_mode: 'open', error_code: RELOCATION_LOCATION_MISMATCH_CODE },
			})
			expect(f.fake.requests()).toEqual(['inspect', 'state application open @2'])
			expect(f.files.called('list')).toEqual([])
			expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
		})

		for (
			const [refusal, code] of [
				['too_large', OBJECT_TOO_LARGE_CODE],
				['unaddressable', OBJECT_KEY_UNADDRESSABLE_CODE],
			] as const
		) {
			test(`an object copy cannot take (${refusal}) found by the scan fails before anything is frozen`, async () => {
				const f = await open()
				await f.deployFirst()
				f.files.refuse = (object) => object.key === 'z.png' ? refusal : null
				await f.start()
				expect(await f.drive()).toMatchObject({ result: 'failed', operation: { state: 'failed', step: 'scan', target_mode: 'open', error_code: code } })
				expect(f.fake.requests()).toEqual(['inspect', 'state application open @2'])
				expect(f.files.called('copy')).toEqual([])
				expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
			})
		}

		test('an object too large found by the copy reopens the environment on the old bucket', async () => {
			const f = await open()
			await f.deployFirst()
			await f.start()
			// Written after the scan: the scan passed, and the copy meets it.
			f.files.refuse = (object) => object.key === 'z.png' && f.files.called('copy').length > 0 ? 'too_large' : null
			expect(await f.drive()).toMatchObject({
				result: 'failed',
				operation: { state: 'failed', step: 'open', target_mode: 'open', generation: 4, error_code: OBJECT_TOO_LARGE_CODE },
			})
			expect(f.fake.requests().slice(-3)).toEqual(['state application closed @3', 'state rehearsal inspect @3', 'state application open @4'])
			expect(f.state.deploys).toEqual([])
			expect(await f.relocation()).toMatchObject({ failure: OBJECT_TOO_LARGE_CODE })
			expect(await recordedFilesLocation(f.b, TARGET)).toBeNull()
			expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
		})

		test('a key that verifies unequal is copied again once, and then passes', async () => {
			const f = await open()
			await f.deployFirst()
			f.files.corrupt = (key, copy) => key === 'big.bin' && copy === 1
			await f.start()
			expect(await f.drive()).toMatchObject({ result: 'succeeded' })
			expect(f.files.called('copy big.bin')).toHaveLength(2)
			expect(await f.relocation()).toMatchObject({ retried_key: 'big.bin', failure: null })
			expect(f.target()).toEqual(f.files.buckets.get(SOURCE)?.objects)
			expect(await recordedFilesLocation(f.b, TARGET)).toBe(HINT)
		})

		test('a single-part key whose copy differs again fails and reopens on the old bucket', async () => {
			const f = await open()
			await f.deployFirst()
			f.files.corrupt = (key) => key === 'a.txt'
			await f.start()
			expect(await f.drive()).toMatchObject({ result: 'failed', operation: { state: 'failed', step: 'open', error_code: COPY_MISMATCH_CODE } })
			expect(f.files.called('copy a.txt')).toHaveLength(2)
			expect(f.state.deploys).toEqual([])
			expect(f.fake.requests().at(-1)).toBe('state application open @4')
			expect(await recordedFilesLocation(f.b, TARGET)).toBeNull()
			expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
		})

		test('a key only the new bucket holds fails the verify', async () => {
			const f = await open()
			await f.deployFirst()
			await f.start()
			f.files.fault = (call) => {
				// Something else writes the new bucket while the copy runs.
				if (call === 'copy z.png') {
					f.files.buckets.get(MOVED)?.objects.set('stray', {
						content: 'stray',
						size: 5,
						etag: 'etag-stray',
						multipart: false,
						httpMetadata: {},
						customMetadata: {},
					})
				}
				return false
			}
			expect(await f.drive()).toMatchObject({ result: 'failed', operation: { state: 'failed', step: 'open', error_code: COPY_MISMATCH_CODE } })
			expect(f.state.deploys).toEqual([])
		})

		test('a deploy no provider accepted reopens on the old bucket, the pointer unchanged', async () => {
			const f = await open()
			await f.deployFirst()
			f.state.verdict = () => 'not_accepted'
			await f.start()
			expect(await f.drive()).toMatchObject({ result: 'failed', operation: { state: 'failed', step: 'open', error_code: POINT_FAILED_CODE } })
			expect(f.files.boundBucket).toBe(SOURCE)
			expect(f.files.called('seal')).toEqual([])
			expect(await recordedFilesLocation(f.b, TARGET)).toBeNull()
			expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
		})

		test('an older runner that binds the old bucket fails the confirm and reopens there, the pointer unchanged', async () => {
			const f = await open()
			await f.deployFirst()
			f.state.forwards = false
			await f.start()
			expect(await f.drive()).toMatchObject({ result: 'failed', operation: { state: 'failed', step: 'open', error_code: BUCKET_NOT_BOUND_CODE } })
			expect(f.state.deploys).toMatchObject([{ filesLocation: HINT, rollback: true }])
			expect(f.files.called('seal')).toEqual([])
			expect(await recordedFilesLocation(f.b, TARGET)).toBeNull()
			expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
		})

		test('a binding of neither bucket fails the confirm with the environment closed', async () => {
			const f = await open()
			await f.deployFirst()
			await f.start()
			f.files.fault = (call) => {
				if (call === 'bound') f.files.boundBucket = 'prod-crm-elsewhere'
				return false
			}
			expect(await f.drive()).toMatchObject({
				result: 'failed',
				operation: { state: 'failed', step: 'confirm', target_mode: 'closed', error_code: UNEXPECTED_BUCKET_CODE },
			})
			expect(await recordedMaintenance(f.b, TARGET)).toBe('unsettled')
			expect(await recordedFilesLocation(f.b, TARGET)).toBeNull()
		})

		test('the confirm waits for its deadline across passes, the pointer recorded once', async () => {
			const f = await open()
			await f.deployFirst()
			// Unconfirmed: the deferred code update may leave the old version running for its full delay.
			f.state.replaces = false
			await f.start()
			f.clock.spentAt = f.clock.start + 60_000
			expect(await f.drive()).toMatchObject({ result: 'paused', operation: { state: 'running', step: 'confirm' } })
			const [paused] = await f.operations()
			expect(paused?.deadline_at).toBe(Math.ceil(f.clock.start / 1000) + NEW_VERSION_DEADLINE_S)
			expect(await recordedFilesLocation(f.b, TARGET)).toBe(HINT)
			expect(f.files.called('seal')).toEqual([])
			// Still closed: a successor fences it in its step's mode.
			expect(await recordedMaintenance(f.b, TARGET)).toBe('unsettled')

			f.clock.spentAt = Number.POSITIVE_INFINITY
			expect(await f.drive()).toMatchObject({ result: 'succeeded' })
			expect(f.clock.now).toBeGreaterThanOrEqual((paused?.deadline_at ?? 0) * 1000)
			// The confirm's, and the open's check against the pointer.
			expect(f.files.called('bound')).toHaveLength(2)
			expect(f.state.deploys).toHaveLength(1)
			const [done] = await f.operations()
			expect(done?.deadline_at).toBe(paused?.deadline_at ?? null)
		})

		test('a copy that stops resumes from the recorded page, copying no key past it twice', async () => {
			const f = await open()
			await f.deployFirst()
			await f.start()
			// The provider fails on the second page's second key.
			f.files.fault = (call) => call === 'copy big.bin' && f.files.called('copy big.bin').length === 1
			expect(await f.drive()).toMatchObject({ result: 'interrupted', operation: { state: 'running', step: 'copy' } })
			expect(JSON.parse((await f.relocation())?.cursor ?? 'null')).toEqual({ step: 'copy', after: 'a.txt' })
			f.files.fault = () => false
			expect(await f.drive()).toMatchObject({ result: 'succeeded' })
			// The probe's copy before the freeze; then every key up to the cursor once, and the one that failed again.
			expect(f.files.called('copy')).toEqual([
				'copy __fabrika/ops/application/state',
				'copy __fabrika/ops/application/state',
				'copy __fabrika/ops/rehearsal/state',
				'copy a.txt',
				'copy big.bin',
				'copy big.bin',
				'copy z.png',
			])
		})

		test('a verify that stops resumes from the recorded range', async () => {
			const f = await open()
			await f.deployFirst()
			await f.start()
			f.files.fault = (call) => call === `digest ${MOVED} big.bin 64+64` && f.files.called(`digest ${MOVED} big.bin 64+64`).length === 1
			expect(await f.drive()).toMatchObject({ result: 'interrupted', operation: { state: 'running', step: 'verify' } })
			expect(JSON.parse((await f.relocation())?.cursor ?? 'null')).toEqual({
				step: 'verify',
				after: 'a.txt',
				key: 'big.bin',
				offset: VERIFY_RANGE_BYTES,
				recopy: false,
			})
			f.files.fault = () => false
			f.files.calls.length = 0
			expect(await f.drive()).toMatchObject({ result: 'succeeded' })
			expect(f.files.called(`digest ${SOURCE} `)).toEqual([`digest ${SOURCE} big.bin 64+64`, `digest ${SOURCE} big.bin 128+22`])
			expect(f.files.called('copy')).toEqual([])
		})

		test('a pass out of time mid-page stops the copy after the last recorded key, and the next carries on from it', async () => {
			const f = await open()
			await f.deployFirst()
			await f.start()
			// Out of time once the probe and the first key of the first page are copied.
			expect(await f.drive({ passSpent: () => f.files.called('copy').length >= 2 })).toMatchObject({
				result: 'paused',
				operation: { state: 'running', step: 'copy' },
			})
			expect(f.files.called('copy')).toEqual([`copy ${KEYS[0]}`, `copy ${KEYS[0]}`])
			expect(JSON.parse((await f.relocation())?.cursor ?? 'null')).toEqual({ step: 'copy', after: KEYS[0] })
			expect(await f.drive()).toMatchObject({ result: 'succeeded' })
			expect(f.files.called('copy')).toEqual([`copy ${KEYS[0]}`, ...KEYS.map((key) => `copy ${key}`)])
		})

		test('a pass out of time mid-page stops the verify after the last recorded key, and the next compares none of it again', async () => {
			const f = await open()
			await f.deployFirst()
			await f.start()
			// The probe reads the new bucket once; the verify's first key reads it again. Out of time after that key.
			expect(await f.drive({ passSpent: () => f.files.called(`head ${MOVED}`).length >= 2 })).toMatchObject({
				result: 'paused',
				operation: { state: 'running', step: 'verify' },
			})
			expect(JSON.parse((await f.relocation())?.cursor ?? 'null')).toEqual({ step: 'verify', after: KEYS[0], key: null, offset: 0, recopy: false })
			expect(await f.drive()).toMatchObject({ result: 'succeeded' })
			expect(f.files.called(`head ${SOURCE} ${KEYS[0]}`)).toHaveLength(1)
			expect(f.files.called(`head ${SOURCE} ${KEYS[1]}`)).toHaveLength(1)
		})

		test('a copy the storage refuses for good at the probe fails before anything is frozen, its status recorded', async () => {
			const f = await open()
			await f.deployFirst()
			f.files.refusing = (call) => call.startsWith('copy') ? { status: 403, code: 'AccessDenied' } : null
			const id = await f.start()
			expect(await f.drive()).toMatchObject({
				result: 'failed',
				operation: { state: 'failed', step: 'scan', target_mode: 'open', error_code: FILES_REFUSED_CODE },
			})
			expect(f.files.called('copy')).toEqual([`copy ${KEYS[0]}`])
			expect(f.fake.requests()).toEqual(['inspect', 'state application open @2'])
			const operation = await f.b.repositories.dataOperations.get(id)
			expect(operation).toMatchObject({ files_refusal_status: 403, files_refusal_code: 'AccessDenied' })
			expect(operation === null ? null : toDataOperationDto(operation).filesRefusal).toEqual({ status: 403, code: 'AccessDenied' })
			expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
		})

		test('a refusal for good once frozen reopens on the old bucket and fails, its status recorded', async () => {
			const f = await open()
			await f.deployFirst()
			const id = await f.start()
			f.files.refusing = (call) => call === 'copy a.txt' ? { status: 404, code: 'NoSuchKey' } : null
			expect(await f.drive()).toMatchObject({
				result: 'failed',
				operation: { state: 'failed', step: 'open', target_mode: 'open', generation: 4, error_code: FILES_REFUSED_CODE },
			})
			// Tried once, not again in a later pass.
			expect(f.files.called('copy a.txt')).toHaveLength(1)
			expect(f.fake.requests().slice(-3)).toEqual(['state application closed @3', 'state rehearsal inspect @3', 'state application open @4'])
			expect(f.state.deploys).toEqual([])
			expect(await f.b.repositories.dataOperations.get(id)).toMatchObject({ files_refusal_status: 404, files_refusal_code: 'NoSuchKey' })
			expect(await recordedFilesLocation(f.b, TARGET)).toBeNull()
			expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
		})

		test('a seal refused for good after the pointer moved opens on the new bucket and fails with the old one unsealed', async () => {
			const f = await open()
			await f.deployFirst()
			await f.start()
			f.files.refusing = (call) => call.startsWith('seal') ? { status: 403, code: 'AccessDenied' } : null
			expect(await f.drive()).toMatchObject({ result: 'failed', operation: { state: 'failed', step: 'open', error_code: SEAL_REFUSED_CODE } })
			expect(await recordedFilesLocation(f.b, TARGET)).toBe(HINT)
			expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
		})

		test('a bucket create refused for good fails before anything is frozen, its status recorded', async () => {
			const f = await open()
			await f.deployFirst()
			f.files.refusing = (call) => call.startsWith('create') ? { status: 403, code: null } : null
			const id = await f.start()
			expect(await f.drive()).toMatchObject({
				result: 'failed',
				operation: { state: 'failed', step: 'create', target_mode: 'open', error_code: FILES_REFUSED_CODE },
			})
			const operation = await f.b.repositories.dataOperations.get(id)
			// No storage code: the REST API names none.
			expect(operation === null ? null : toDataOperationDto(operation).filesRefusal).toEqual({ status: 403, code: null })
			expect(f.fake.requests()).toEqual(['inspect', 'state application open @2'])
			expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
		})

		test('a binding read refused for good at the confirm fails closed, its status recorded', async () => {
			const f = await open()
			await f.deployFirst()
			const id = await f.start()
			f.files.refusing = (call) => call === 'bound' ? { status: 403, code: null } : null
			expect(await f.drive()).toMatchObject({
				result: 'failed',
				operation: { state: 'failed', step: 'confirm', target_mode: 'closed', error_code: FILES_REFUSED_CLOSED_CODE },
			})
			expect(await f.b.repositories.dataOperations.get(id)).toMatchObject({ files_refusal_status: 403, files_refusal_code: null })
			expect(await recordedFilesLocation(f.b, TARGET)).toBeNull()
			expect(await recordedMaintenance(f.b, TARGET)).toBe('unsettled')
		})

		test('a pass resumed at open checks the binding before its fence, so a drifted binding never receives open', async () => {
			const f = await open()
			await f.deployFirst()
			await f.start()
			// The open's own check gets no answer; the confirm's, the first, did.
			f.files.fault = (call) => call === 'bound' && f.files.called('bound').length === 2
			expect(await f.drive()).toMatchObject({ result: 'interrupted', operation: { state: 'running', step: 'open' } })
			const opened = () => f.fake.requests().filter((request) => request.startsWith('state application open'))
			const before = opened()
			f.files.fault = () => false
			f.files.boundBucket = SOURCE
			expect(await f.drive()).toMatchObject({ result: 'failed', operation: { state: 'failed', step: 'open', error_code: UNEXPECTED_BUCKET_CODE } })
			expect(opened()).toEqual(before)
			expect(await recordedMaintenance(f.b, TARGET)).toBe('unsettled')
		})

		test('an open whose application binds another bucket than the pointer names fails closed', async () => {
			const f = await open()
			await f.deployFirst()
			await f.start()
			// The confirm reads the new bucket; by the open, something deployed the old one again.
			f.files.fault = (call) => {
				if (call.startsWith('seal')) f.files.boundBucket = SOURCE
				return false
			}
			expect(await f.drive()).toMatchObject({
				result: 'failed',
				operation: { state: 'failed', step: 'open', target_mode: 'open', error_code: UNEXPECTED_BUCKET_CODE },
			})
			expect(f.fake.requests().at(-1)).not.toBe('state application open @5')
			expect(await recordedFilesLocation(f.b, TARGET)).toBe(HINT)
			expect(await recordedMaintenance(f.b, TARGET)).toBe('unsettled')
		})

		test('a recovery after the deploy seals the old bucket and records the bucket the deployed version binds before it opens', async () => {
			const f = await open()
			await f.deployFirst()
			await f.start()
			f.files.fault = (call) => call === 'bound'
			expect(await f.drive()).toMatchObject({ result: 'interrupted', operation: { state: 'running', step: 'confirm' } })
			expect(await recordedFilesLocation(f.b, TARGET)).toBeNull()
			const relocateId = (await f.operations())[0]?.id ?? ''

			// Still unreadable: the recovery stays interrupted and records nothing.
			const stuck = await startRecovery(f.deps(), { ...TARGET, operationId: relocateId, resolution: 'open', actor: 'user:test' })
			expect(stuck).toMatchObject({ result: 'interrupted', operation: { kind: 'recovery', state: 'running', step: 'restrict' } })
			expect(await recordedFilesLocation(f.b, TARGET)).toBeNull()

			expect(f.files.called('seal')).toEqual([])

			// A seal that fails leaves the recovery interrupted, the pointer where it was.
			f.files.fault = (call) => call.startsWith('seal')
			const stuckId = stuck.kind === 'driven' ? stuck.operation.id : ''
			const unsealed = await startRecovery(f.deps(), { ...TARGET, operationId: stuckId, resolution: 'open', actor: 'user:test' })
			expect(unsealed).toMatchObject({ result: 'interrupted', operation: { kind: 'recovery', state: 'running', step: 'restrict' } })
			expect(await recordedFilesLocation(f.b, TARGET)).toBeNull()

			f.files.fault = () => false
			f.files.calls.length = 0
			const unsealedId = unsealed.kind === 'driven' ? unsealed.operation.id : ''
			const recovered = await startRecovery(f.deps(), { ...TARGET, operationId: unsealedId, resolution: 'open', actor: 'user:test' })
			expect(recovered).toMatchObject({ result: 'succeeded', operation: { kind: 'recovery', state: 'succeeded', step: 'open' } })
			expect(await recordedFilesLocation(f.b, TARGET)).toBe(HINT)
			// Every listed object's state in the old bucket, at one generation below the one the recovery opens at.
			const seals = f.files.called('seal')
			expect(seals.map((line) => line.replace(/ @\d+$/, ''))).toEqual([`seal ${SOURCE} application`, `seal ${SOURCE} rehearsal`])
			const sealedAt = Number(seals[0]?.split('@')[1])
			expect(new Set(seals.map((line) => Number(line.split('@')[1])))).toEqual(new Set([sealedAt]))
			const opened = recovered.kind === 'driven' ? recovered.operation.generation : 0
			expect(sealedAt).toBeLessThan(opened)
			expect(await f.b.repositories.dataOperations.get(relocateId)).toMatchObject({ state: 'failed', error_code: 'recovered_open' })
			expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
			// The replaced version's instance was waited out first, from the deploy's end.
			const point = await f.b.repositories.runs.getRun((await f.b.repositories.relocations.get(relocateId))?.point_run_id ?? '')
			expect(f.clock.now).toBeGreaterThanOrEqual(((point?.finished_at ?? 0) + REPLACED_VERSION_DEADLINE_S) * 1000)
		})

		test('a recovery whose seal is refused for good records the new pointer, opens and fails seal_refused', async () => {
			const f = await open()
			await f.deployFirst()
			await f.start()
			f.files.fault = (call) => call === 'bound'
			expect(await f.drive()).toMatchObject({ result: 'interrupted', operation: { step: 'confirm' } })
			const relocateId = (await f.operations())[0]?.id ?? ''
			f.files.fault = () => false
			f.files.refusing = (call) => call.startsWith('seal') ? { status: 403, code: 'AccessDenied' } : null
			const recovered = await startRecovery(f.deps(), { ...TARGET, operationId: relocateId, resolution: 'open', actor: 'user:test' })
			expect(recovered).toMatchObject({
				result: 'failed',
				operation: { kind: 'recovery', step: 'open', error_code: SEAL_REFUSED_CODE, files_refusal_status: 403, files_refusal_code: 'AccessDenied' },
			})
			expect(await recordedFilesLocation(f.b, TARGET)).toBe(HINT)
			expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
		})

		test('a recovery before the deploy leaves the pointer as it is', async () => {
			const f = await open()
			await f.deployFirst()
			await f.start()
			f.files.fault = (call) => call === `copy a.txt`
			expect(await f.drive()).toMatchObject({ result: 'interrupted', operation: { step: 'copy' } })
			f.files.calls.length = 0
			const relocateId = (await f.operations())[0]?.id ?? ''
			expect(await startRecovery(f.deps(), { ...TARGET, operationId: relocateId, resolution: 'open', actor: 'user:test' })).toMatchObject({
				result: 'succeeded',
			})
			// Only the open's check, which finds the old bucket the pointer names.
			expect(f.files.called('bound')).toEqual(['bound'])
			expect(await recordedFilesLocation(f.b, TARGET)).toBeNull()
		})

		test('a relocation that failed closed is still recovered after a maintenance closed', async () => {
			const f = await open()
			await f.deployFirst()
			const id = await f.start()
			f.files.refusing = (call) => call === 'bound' ? { status: 403, code: null } : null
			expect(await f.drive()).toMatchObject({ result: 'failed' })
			f.files.refusing = () => null
			expect(await startMaintenance(f.deps(), { ...TARGET, mode: 'closed', actor: 'user:ops' })).toMatchObject({ result: 'succeeded' })
			expect(await recoveryTarget(f.b, TARGET)).toMatchObject({ operation: { id }, resolutions: ['open'], stoppedBy: null })
			expect(await startRecovery(f.deps(), { ...TARGET, operationId: id, resolution: 'open', actor: 'user:ops' })).toMatchObject({ result: 'succeeded' })
			expect(await recordedFilesLocation(f.b, TARGET)).toBe(HINT)
			expect(await recoveryTarget(f.b, TARGET)).toBeNull()
		})

		test('a relocation whose deploy never ran is not recovered once a maintenance opened the environment: it keeps the files stored since', async () => {
			const f = await open()
			await f.deployFirst()
			const id = await f.start()
			const deploys = operationDeploys(f.runDeps())
			await expect(f.drive({ deploys: { ...deploys, run: () => Promise.reject(new Error('the process ended')) } })).rejects.toThrow('the process ended')
			expect(await f.relocation()).toMatchObject({ point_run_id: expect.any(String) })
			f.fake.fault = (sent) => sent.op === 'state' ? 'not_served' : undefined
			expect(await startRecovery(f.deps(), { ...TARGET, operationId: id, resolution: 'open', actor: 'user:ops' })).toMatchObject({ result: 'failed' })
			f.fake.fault = () => undefined
			expect(await startMaintenance(f.deps(), { ...TARGET, mode: 'open', actor: 'user:ops' })).toMatchObject({ result: 'succeeded' })

			expect(await recoveryTarget(f.b, TARGET)).toBeNull()
			for (const resolution of ['resume', 'open'] as const) {
				expect(await startRecovery(f.deps(), { ...TARGET, operationId: id, resolution, actor: 'user:ops' })).toEqual({
					kind: 'refused',
					reason: 'not_recoverable',
				})
			}
			expect(f.files.boundBucket).toBe(SOURCE)
			expect(await recordedFilesLocation(f.b, TARGET)).toBeNull()
			expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
		})

		test('a recovery that finds neither bucket bound fails, the environment closed', async () => {
			const f = await open()
			await f.deployFirst()
			await f.start()
			f.files.fault = (call) => {
				if (call === 'bound') f.files.boundBucket = 'prod-crm-elsewhere'
				return false
			}
			expect(await f.drive()).toMatchObject({ result: 'failed', operation: { error_code: UNEXPECTED_BUCKET_CODE } })
			const relocateId = (await f.operations())[0]?.id ?? ''
			expect(await startRecovery(f.deps(), { ...TARGET, operationId: relocateId, resolution: 'open', actor: 'user:test' })).toMatchObject({
				result: 'failed',
				operation: { kind: 'recovery', error_code: UNEXPECTED_BUCKET_CODE },
			})
			expect(await recordedMaintenance(f.b, TARGET)).toBe('unsettled')
			f.files.boundBucket = SOURCE
			f.files.fault = () => false
			const latest = (await f.operations())[0]?.id ?? ''
			expect(await startRecovery(f.deps(), { ...TARGET, operationId: latest, resolution: 'open', actor: 'user:test' })).toMatchObject({
				result: 'succeeded',
			})
			expect(await recordedFilesLocation(f.b, TARGET)).toBeNull()
			expect(await recordedMaintenance(f.b, TARGET)).toBe('open')
		})
	})
}
