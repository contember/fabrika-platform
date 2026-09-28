// The reproduction behind backlog 84: an application registered while a catalog flush is in progress
// deployed without its Operations-managed environment. Each test below walks ONE candidate cause and
// records whether the real catalog code can exhibit it, with a fake Operations HTTP service and the
// real `SqlDeployLocks` lease the production composition uses.

import { OPERATIONS_CATALOG_PROTOCOL_VERSION, type OperationsCatalogReconcileOutcome } from '@fabrika/operations-contract/catalog'
import { type SqlDatabase, SqlDeployLocks } from '@fabrika/platform'
import { describe, expect, jest, test } from 'bun:test'
import { type AppliedOperationsIngestConfig, OperationsCatalogRepository, type OperationsCatalogSyncState } from '../db'
import {
	closeCatalogProjection,
	projectOperationsCatalogChange,
	releaseHeldCatalogLeases,
	reopenCatalogProjection,
	replayOperationsCatalog,
} from '../operations-catalog'
import { createHarness, type Harness } from './helpers/harness'
import { providerEnvironment } from './helpers/provider'

const SYNC_KEY = 'catalog-sync-key-with-at-least-32-characters'
const ORIGIN = 'https://errors.example.test'
const LOCK_KEY = 'operations-catalog-projection'
/** One flush's deadline (60 s) with its margin; the lease must never outlive a cron period (5 min). */
const LOCK_TTL_MS = 2 * 60 * 1000
const REQUEST_TIMEOUT_MS = 15_000

/** A fake Operations that answers a full, correct reconcile — and can be paused mid-request. */
class CatalogService {
	gate: (() => Promise<void>) | null = null
	calls = 0
	omitSource: string | null = null
	private revision = 0
	private snapshotHash = ''
	readonly accepted: string[][] = []

	async fetch(request: Request): Promise<Response> {
		this.calls++
		const payload: unknown = await request.json()
		if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) throw new Error('bad test catalog payload')
		const revision = Reflect.get(payload, 'revision')
		const snapshotHash = Reflect.get(payload, 'snapshotHash')
		const sources = Reflect.get(payload, 'sources')
		if (typeof revision !== 'number' || typeof snapshotHash !== 'string' || !Array.isArray(sources)) {
			throw new Error('bad test catalog payload')
		}
		const gate = this.gate
		if (gate !== null) {
			this.gate = null
			await gate()
		}
		let outcome: OperationsCatalogReconcileOutcome
		if (revision < this.revision) {
			outcome = 'stale'
		} else if (revision === this.revision && snapshotHash === this.snapshotHash) {
			outcome = 'unchanged'
		} else {
			this.revision = revision
			this.snapshotHash = snapshotHash
			outcome = 'applied'
		}
		this.accepted.push(sources.map((source) => sourceAppId(source)))
		return Response.json({
			protocolVersion: OPERATIONS_CATALOG_PROTOCOL_VERSION,
			revision: this.revision,
			outcome,
			created: 0,
			updated: 0,
			disabled: 0,
			reenabled: 0,
			unchanged: 0,
			ingest: sources.filter((source) => sourceAppId(source) !== this.omitSource).map((source) => ingestFor(source)),
		})
	}
}

function sourceAppId(source: unknown): string {
	if (typeof source !== 'object' || source === null) throw new Error('bad test catalog source')
	const coordinate = Reflect.get(source, 'coordinate')
	if (typeof coordinate !== 'object' || coordinate === null) throw new Error('bad test catalog source')
	const appId = Reflect.get(coordinate, 'appId')
	if (typeof appId !== 'string') throw new Error('bad test catalog source')
	return appId
}

function ingestFor(source: unknown): unknown {
	if (typeof source !== 'object' || source === null) throw new Error('bad test catalog source')
	const coordinate = Reflect.get(source, 'coordinate')
	const credential = Reflect.get(source, 'ingestCredential')
	if (typeof coordinate !== 'object' || coordinate === null || typeof credential !== 'object' || credential === null) {
		throw new Error('bad test catalog source')
	}
	return {
		coordinate: {
			appId: Reflect.get(coordinate, 'appId'),
			environment: Reflect.get(coordinate, 'environment'),
			serviceKey: Reflect.get(coordinate, 'serviceKey') ?? 'default',
		},
		credentialId: Reflect.get(credential, 'id'),
		ingestProjectId: '100000000000000001',
	}
}

/** A catalog repository that lets a test run something in the window a flush leaves open. */
class HookedCatalog extends OperationsCatalogRepository {
	whenIdle: (() => Promise<void>) | null = null
	/** Keep the idle hook armed, to model a registry that never stops changing. */
	repeatWhenIdle = false
	failNextApply = false
	afterApply: (() => Promise<void>) | null = null

	/** Run the hook AFTER the holder's last read and answer with what that read saw, not with the hook's effect. */
	override async getState(): Promise<OperationsCatalogSyncState> {
		const state = await super.getState()
		const hook = this.whenIdle
		if (hook !== null && state.desiredRevision <= state.appliedRevision) {
			if (!this.repeatWhenIdle) this.whenIdle = null
			await hook()
		}
		return state
	}

	override async markApplied(revision: number, snapshotHash: string, configs: readonly AppliedOperationsIngestConfig[]): Promise<void> {
		if (this.failNextApply) {
			this.failNextApply = false
			throw new Error('local catalog write lost')
		}
		await super.markApplied(revision, snapshotHash, configs)
		await this.afterApply?.()
	}
}

interface CatalogFixture {
	harness: Harness
	catalog: HookedCatalog
	service: CatalogService
	locks: SqlDeployLocks
	advance: (ms: number) => void
	deps: {
		catalog: HookedCatalog
		locks: SqlDeployLocks
		service: CatalogService
		syncKey: string
		operationsOrigin: string
	}
}

function fixture(): CatalogFixture {
	const harness = createHarness()
	const sql: SqlDatabase = harness.d1
	let clock = 1_700_000_000_000
	const locks = new SqlDeployLocks(sql, { now: () => clock })
	const catalog = new HookedCatalog(sql)
	const service = new CatalogService()
	return {
		harness,
		catalog,
		service,
		locks,
		advance: (ms) => {
			clock += ms
		},
		deps: { catalog, locks, service, syncKey: SYNC_KEY, operationsOrigin: ORIGIN },
	}
}

async function register(harness: Harness, appId: string): Promise<void> {
	await harness.repositories.registry.createApp({ id: appId, repoUrl: `github.com/acme/${appId}` })
	await harness.repositories.registry.upsertAppEnv(providerEnvironment(appId, 'prod'))
}

async function activeDsn(harness: Harness, appId: string): Promise<string | null> {
	const config = await harness.repositories.operationsCatalog.getActiveIngestConfig(appId, 'prod')
	return config?.dsn ?? null
}

describe('Operations catalog projection window (backlog 84)', () => {
	test('candidate 1: a lock left behind by a dead holder delays a change by at most the lease TTL', async () => {
		const { harness, deps, locks, advance } = fixture()
		await register(harness, 'app-a')
		expect((await projectOperationsCatalogChange(deps)).outcome).toBe('applied')

		// A container that died mid-flush leaves the row behind; nothing releases it.
		expect(await locks.acquire(LOCK_KEY, 'dead-holder', LOCK_TTL_MS)).toBe(true)

		await register(harness, 'app-b')
		expect(await projectOperationsCatalogChange(deps)).toEqual({ outcome: 'coalesced', revision: 2 })
		expect(await activeDsn(harness, 'app-b')).toBeNull()
		// The maintenance replay is refused by the same lease while it lives.
		expect((await replayOperationsCatalog(deps)).outcome).toBe('coalesced')
		expect(await activeDsn(harness, 'app-b')).toBeNull()

		// The lease now expires inside one cron period, so the NEXT replay delivers the pending revision.
		advance(LOCK_TTL_MS)
		expect(await replayOperationsCatalog(deps)).toEqual({ outcome: 'applied', revision: 2 })
		expect(await activeDsn(harness, 'app-b')).not.toBeNull()
	})

	test('shutdown: a closing process lets a healthy flush finish and release, and takes no new lease', async () => {
		const { harness, deps, locks, service } = fixture()
		await register(harness, 'app-a')
		let resume = (): void => {}
		service.gate = () =>
			new Promise<void>((resolve) => {
				resume = resolve
			})
		try {
			const flush = projectOperationsCatalogChange(deps)
			while (service.calls === 0) await Bun.sleep(1)
			closeCatalogProjection()
			resume()
			expect(await flush).toEqual({ outcome: 'applied', revision: 1 })
			expect(await activeDsn(harness, 'app-a')).not.toBeNull()

			await register(harness, 'app-b')
			expect(await projectOperationsCatalogChange(deps)).toEqual({ outcome: 'coalesced', revision: 2 })
			expect(service.calls).toBe(1)
			// The healthy flush released its own lease, and the closing process took no new one.
			expect(await locks.acquire(LOCK_KEY, 'next-process', LOCK_TTL_MS)).toBe(true)
		} finally {
			resume()
			reopenCatalogProjection()
		}
	})

	test('shutdown: a flush still running after the grace is interrupted and its lease released', async () => {
		const { harness, deps, locks, service } = fixture()
		await register(harness, 'app-a')
		let resume = (): void => {}
		service.gate = () =>
			new Promise<void>((resolve) => {
				resume = resolve
			})
		const warnings: string[] = []
		const originalWarn = console.warn
		console.warn = (...values) => warnings.push(values.map(String).join(' '))
		let interrupted: Awaited<ReturnType<typeof projectOperationsCatalogChange>>
		try {
			const flush = projectOperationsCatalogChange(deps)
			while (service.calls === 0) await Bun.sleep(1)
			closeCatalogProjection()
			// The flush is inside its request and holds the lease: nobody else may take it.
			expect(await locks.acquire(LOCK_KEY, 'other-process', LOCK_TTL_MS)).toBe(false)

			await releaseHeldCatalogLeases()
			interrupted = await flush
			expect(await locks.acquire(LOCK_KEY, 'other-process', LOCK_TTL_MS)).toBe(true)
			await locks.release(LOCK_KEY, 'other-process')
		} finally {
			console.warn = originalWarn
			resume()
			reopenCatalogProjection()
		}
		expect(interrupted).toEqual({ outcome: 'failed', revision: 1 })
		expect(warnings).toEqual(['operations catalog sync: failed revision 1 (operations catalog sync interrupted by shutdown)'])
		expect(await activeDsn(harness, 'app-a')).toBeNull()

		// No clock advance: the replacing process can take the lease at once. Operations accepted the
		// abandoned request after all, so the replay's own flush is what records the configuration.
		expect(await replayOperationsCatalog(deps)).toEqual({ outcome: 'unchanged', revision: 1 })
		expect(await activeDsn(harness, 'app-a')).not.toBeNull()
	})

	test('shutdown: an interrupt that lands after the pass applied reports the applied revision', async () => {
		const { harness, deps, catalog } = fixture()
		await register(harness, 'app-a')
		catalog.afterApply = () => releaseHeldCatalogLeases()
		expect(await projectOperationsCatalogChange(deps)).toEqual({ outcome: 'applied', revision: 1 })
		expect(await activeDsn(harness, 'app-a')).not.toBeNull()
	})

	test('a late markApplied from an older holder does not move a configuration back', async () => {
		const { harness } = fixture()
		await register(harness, 'app-a')
		const catalog = harness.repositories.operationsCatalog
		const [row] = (await catalog.snapshot()).sources
		if (row === undefined) throw new Error('expected one catalog source')
		const config = (revision: number, ingestProjectId: string) => ({
			appId: 'app-a',
			environment: 'prod',
			serviceKey: 'default',
			credentialId: row.credential_id,
			ingestProjectId,
			dsn: `${ORIGIN}/${ingestProjectId}?revision=${revision}`,
		})
		await catalog.markApplied(3, 'hash-3', [config(3, '300')])
		await catalog.markApplied(2, 'hash-2', [config(2, '200')])

		const stored = await catalog.getIngestConfig('app-a', 'prod')
		expect(stored?.ingest_project_id).toBe('300')
		expect(Number(stored?.activated_revision)).toBe(3)
	})

	test('a request that never answers is abandoned at the request timeout, inside the lease TTL', async () => {
		const { harness, deps, locks } = fixture()
		await register(harness, 'app-a')
		let requested = false
		const hanging = {
			fetch: (): Promise<Response> => {
				requested = true
				return new Promise<Response>(() => {})
			},
		}
		jest.useFakeTimers()
		try {
			const flush = projectOperationsCatalogChange({ ...deps, service: hanging })
			for (let spins = 0; !requested; spins++) {
				if (spins > 10_000) throw new Error('flush never reached its request')
				await new Promise((resolve) => setImmediate(resolve))
			}
			jest.advanceTimersByTime(REQUEST_TIMEOUT_MS)
			expect(await flush).toEqual({ outcome: 'failed', revision: 1 })
		} finally {
			jest.useRealTimers()
		}
		expect((await harness.repositories.operationsCatalog.getState()).lastError).toBe('operations catalog request timed out')
		// The abandoned flush released its lease.
		expect(await locks.acquire(LOCK_KEY, 'next-holder', LOCK_TTL_MS)).toBe(true)
	})

	test('candidate 1: a change coalesced against a LIVE flush is delivered by the holder itself', async () => {
		const { harness, deps, service } = fixture()
		await register(harness, 'app-a')
		const concurrent: string[] = []
		service.gate = async () => {
			await register(harness, 'app-b')
			concurrent.push((await projectOperationsCatalogChange(deps)).outcome)
		}

		expect((await projectOperationsCatalogChange(deps)).outcome).toBe('applied')
		expect(concurrent).toEqual(['coalesced'])
		// The holder's loop re-reads `desired` after every pass, so app-b rides the second pass.
		expect(service.accepted).toEqual([['app-a'], ['app-a', 'app-b']])
		expect(await activeDsn(harness, 'app-b')).not.toBeNull()
	})

	test('candidate 1: a change coalesced during the holder RELEASE is still delivered', async () => {
		const { harness, deps, catalog, service } = fixture()
		await register(harness, 'app-a')
		const concurrent: string[] = []
		// The one window the holder's loop cannot see: `desired` advances after its last read, while it
		// still holds the lease. Before the handoff pass this left app-b to the 5-minute replay.
		catalog.whenIdle = async () => {
			await register(harness, 'app-b')
			concurrent.push((await projectOperationsCatalogChange(deps)).outcome)
		}

		expect((await projectOperationsCatalogChange(deps)).outcome).toBe('applied')
		expect(concurrent).toEqual(['coalesced'])
		expect(service.accepted).toEqual([['app-a'], ['app-a', 'app-b']])
		expect(await activeDsn(harness, 'app-b')).not.toBeNull()
	})

	test('the handoff passes are bounded and leave a still-dirty catalog to the maintenance replay', async () => {
		const { harness, deps, catalog, service } = fixture()
		await register(harness, 'app-1')
		let next = 2
		catalog.repeatWhenIdle = true
		catalog.whenIdle = async () => {
			await register(harness, `app-${next++}`)
			await projectOperationsCatalogChange(deps)
		}

		expect((await projectOperationsCatalogChange(deps)).outcome).toBe('applied')
		// One flush plus at most two handoff passes: a registry that never settles cannot hold the lease.
		expect(service.accepted).toHaveLength(3)
		const state = await harness.repositories.operationsCatalog.getState()
		expect(state.desiredRevision).toBeGreaterThan(state.appliedRevision)
	})

	test('a flush that keeps coalescing starts no pass after its deadline, so it ends inside the lease TTL', async () => {
		const { harness, deps } = fixture()
		await register(harness, 'app-a')
		// Run in the past: a clock pushed into the future leaves uuidv7's monotonic clamp ahead of real time.
		const start = Date.now() - 10 * 60 * 1000
		let now = start
		let calls = 0
		// Every answer is `stale`, so the loop would run all its passes; each one costs 25 s of wall clock.
		const churning = {
			fetch: async (request: Request): Promise<Response> => {
				calls++
				const payload: unknown = await request.json()
				const revision = typeof payload === 'object' && payload !== null ? Reflect.get(payload, 'revision') : null
				if (typeof revision !== 'number') throw new Error('bad test catalog payload')
				now += 25_000
				jest.setSystemTime(now)
				return Response.json({
					protocolVersion: OPERATIONS_CATALOG_PROTOCOL_VERSION,
					revision: revision + 1,
					outcome: 'stale',
					created: 0,
					updated: 0,
					disabled: 0,
					reenabled: 0,
					unchanged: 0,
					ingest: [],
				})
			},
		}
		jest.setSystemTime(start)
		let summary: Awaited<ReturnType<typeof projectOperationsCatalogChange>>
		try {
			summary = await projectOperationsCatalogChange({ ...deps, service: churning })
		} finally {
			jest.setSystemTime()
		}
		// Passes start at 0, 25 and 50 s; the one due at 75 s is past the 60 s deadline and never starts.
		expect(calls).toBe(3)
		expect(summary.outcome).toBe('coalesced')
		expect(now - start).toBeLessThan(LOCK_TTL_MS)
	})

	test('candidate 2: a reconcile that applies remotely and fails locally is loud and heals on the next sync', async () => {
		const { harness, deps, catalog, service } = fixture()
		await register(harness, 'app-a')
		catalog.failNextApply = true
		const warnings: string[] = []
		const originalWarn = console.warn
		console.warn = (...values) => warnings.push(values.map(String).join(' '))
		try {
			expect(await projectOperationsCatalogChange(deps)).toEqual({ outcome: 'failed', revision: 1 })
		} finally {
			console.warn = originalWarn
		}
		expect(service.accepted).toEqual([['app-a']])
		expect(await activeDsn(harness, 'app-a')).toBeNull()
		expect(warnings).toEqual(['operations catalog sync: failed revision 1'])
		expect((await harness.repositories.operationsCatalog.getState()).lastError).toBe('operations catalog sync failed')

		expect((await replayOperationsCatalog(deps)).outcome).toBe('unchanged')
		expect(await activeDsn(harness, 'app-a')).not.toBeNull()
	})

	test('candidate 3: a response that omits the new source fails loudly instead of skipping it', async () => {
		const { harness, deps, service } = fixture()
		await register(harness, 'app-a')
		expect((await projectOperationsCatalogChange(deps)).outcome).toBe('applied')
		await register(harness, 'app-b')
		service.omitSource = 'app-b'
		const warnings: string[] = []
		const originalWarn = console.warn
		console.warn = (...values) => warnings.push(values.map(String).join(' '))
		try {
			expect(await projectOperationsCatalogChange(deps)).toEqual({ outcome: 'failed', revision: 2 })
		} finally {
			console.warn = originalWarn
		}
		expect(warnings).toEqual([
			'operations catalog sync: failed revision 2 (operations catalog returned an incomplete ingest configuration)',
		])
		expect(await activeDsn(harness, 'app-b')).toBeNull()
		expect((await harness.repositories.operationsCatalog.getState()).lastError).toBe(
			'operations catalog returned an incomplete ingest configuration',
		)
	})
})
