import type { OperationsCatalogReconcileOutcome } from '@fabrika/operations-contract/catalog'
import type { HttpService } from '@fabrika/platform'
import { describe, expect, test } from 'bun:test'
import { CATALOG_LEASE_KEY, LEASE_TTL_MS } from '../lease'
import { FULL_PASS_INTERVAL_S, projectOperationsCatalogChange, replayOperationsCatalog } from '../operations-catalog'
import { createHarness } from './helpers/harness'
import { heldLeases, makeFakeLock } from './helpers/lock'
import { providerEnvironment } from './helpers/provider'

const SYNC_KEY = 'catalog-sync-key-with-at-least-32-characters'

interface CapturedCatalogRequest {
	authorization: string | null
	revision: number
	snapshotHash: string
	payload: unknown
}

class CatalogService implements HttpService {
	readonly requests: CapturedCatalogRequest[] = []
	acceptThenDrop = false
	mismatchCredential = false
	private revision = 0
	private snapshotHash = ''

	async fetch(request: Request): Promise<Response> {
		const payload: unknown = await request.json()
		if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
			throw new Error('bad test catalog payload')
		}
		const revision = Reflect.get(payload, 'revision')
		const snapshotHash = Reflect.get(payload, 'snapshotHash')
		if (typeof revision !== 'number' || typeof snapshotHash !== 'string') {
			throw new Error('bad test catalog payload')
		}
		this.requests.push({
			authorization: request.headers.get('authorization'),
			revision,
			snapshotHash,
			payload,
		})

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
		if (this.acceptThenDrop) {
			this.acceptThenDrop = false
			throw new Error('response lost')
		}
		const ingest = catalogIngest(payload, this.mismatchCredential)
		return Response.json({
			revision: this.revision,
			outcome,
			ingest,
		})
	}
}

function catalogIngest(payload: object, mismatchCredential: boolean): unknown[] {
	const sources = Reflect.get(payload, 'sources')
	if (!Array.isArray(sources)) throw new Error('bad test catalog sources')
	return sources.map((source) => {
		const coordinate = Reflect.get(source, 'coordinate')
		const credential = Reflect.get(source, 'ingestCredential')
		if (
			typeof coordinate !== 'object'
			|| coordinate === null
			|| typeof credential !== 'object'
			|| credential === null
		) {
			throw new Error('bad test catalog source')
		}
		return {
			coordinate: {
				appId: Reflect.get(coordinate, 'appId'),
				environment: Reflect.get(coordinate, 'environment'),
				serviceKey: Reflect.get(coordinate, 'serviceKey') ?? 'default',
			},
			credentialId: mismatchCredential ? '0198a000-0000-7000-8000-000000000099' : Reflect.get(credential, 'id'),
			ingestProjectId: '100000000000000001',
		}
	})
}

describe('Control Operations catalog projection', () => {
	test('projects only canonical registry fields and replays an accepted response loss idempotently', async () => {
		let now = 1_000
		const harness = createHarness(() => now)
		await harness.repositories.registry.createApp({ id: 'app-a', repoUrl: 'github.com/acme/app-a' })
		await harness.repositories.registry.upsertAppEnv(providerEnvironment('app-a', 'prod', {
			domain: 'app-a.example.test',
			publicOrigin: 'https://public.example.test',
		}))
		const service = new CatalogService()
		service.acceptThenDrop = true
		const deps = {
			catalog: harness.repositories.operationsCatalog,
			locks: makeFakeLock(harness.repositories),
			service,
			syncKey: SYNC_KEY,
			operationsOrigin: 'https://errors.example.test',
		}

		expect(await projectOperationsCatalogChange(deps)).toEqual({ outcome: 'failed', revision: 1 })
		const failed = await harness.repositories.operationsCatalog.getState()
		expect(failed).toMatchObject({
			desiredRevision: 1,
			appliedRevision: 0,
			attemptedRevision: 1,
			lastAttemptAt: 1_000,
			lastError: 'operations catalog request failed',
		})
		const pending = await harness.repositories.operationsCatalog.getIngestConfig('app-a', 'prod')
		expect(pending).toMatchObject({ dsn: null, ingest_project_id: null, activated_revision: null })

		now = 2_000
		expect(await replayOperationsCatalog(deps)).toEqual({ outcome: 'unchanged', revision: 1 })
		expect(service.requests.map((request) => request.revision)).toEqual([1, 1])
		expect(service.requests[1]?.snapshotHash).toBe(service.requests[0]?.snapshotHash)
		expect(service.requests[0]?.authorization).toBe(`Bearer ${SYNC_KEY}`)
		expect(requestPublicOrigin(service.requests[0]?.payload)).toBe('https://public.example.test')
		const firstCredential = requestCredential(service.requests[0]?.payload)
		expect(requestCredential(service.requests[1]?.payload)).toEqual(firstCredential)
		expect(firstCredential.publicKey).toMatch(/^[0-9a-f]{32}$/)
		expect(firstCredential.id).toMatch(/^[0-9a-f-]{36}$/)
		expect(await harness.repositories.operationsCatalog.getState()).toMatchObject({
			desiredRevision: 1,
			appliedRevision: 1,
			attemptedRevision: 1,
			lastSuccessAt: 2_000,
			lastError: null,
		})
		expect(await harness.repositories.operationsCatalog.getIngestConfig('app-a', 'prod')).toMatchObject({
			credential_id: firstCredential.id,
			public_key: firstCredential.publicKey,
			ingest_project_id: '100000000000000001',
			dsn: `https://${firstCredential.publicKey}@errors.example.test/100000000000000001`,
			activated_revision: 1,
		})
		expect(await harness.repositories.registry.listAppVars('app-a')).toEqual([])
	})

	test('rejects a mismatched ingest response and leaves the durable credential pending', async () => {
		const harness = createHarness()
		await harness.repositories.registry.createApp({ id: 'app-a', repoUrl: 'github.com/acme/app-a' })
		await harness.repositories.registry.upsertAppEnv(providerEnvironment('app-a', 'prod'))
		const service = new CatalogService()
		service.mismatchCredential = true
		const result = await projectOperationsCatalogChange({
			catalog: harness.repositories.operationsCatalog,
			locks: makeFakeLock(harness.repositories),
			service,
			syncKey: SYNC_KEY,
			operationsOrigin: 'https://errors.example.test',
		})
		expect(result).toEqual({ outcome: 'failed', revision: 1 })
		expect(await harness.repositories.operationsCatalog.getState()).toMatchObject({
			appliedRevision: 0,
			lastError: 'operations catalog returned a mismatched ingest configuration',
		})
		expect(await harness.repositories.operationsCatalog.getIngestConfig('app-a', 'prod')).toMatchObject({
			dsn: null,
			ingest_project_id: null,
			activated_revision: null,
		})
	})

	test('advances revisions and represents deletion by omitting the source from the full snapshot', async () => {
		const harness = createHarness()
		await harness.repositories.registry.createApp({ id: 'app-a', repoUrl: 'github.com/acme/app-a' })
		await harness.repositories.registry.upsertAppEnv(providerEnvironment('app-a', 'prod'))
		const service = new CatalogService()
		const deps = {
			catalog: harness.repositories.operationsCatalog,
			locks: makeFakeLock(harness.repositories),
			service,
			syncKey: SYNC_KEY,
			operationsOrigin: 'https://errors.example.test',
		}

		expect((await projectOperationsCatalogChange(deps)).outcome).toBe('applied')
		expect(requestPublicOrigin(service.requests[0]?.payload)).toBeNull()
		await harness.repositories.registry.deleteAppEnv('app-a', 'prod')
		expect((await projectOperationsCatalogChange(deps)).outcome).toBe('applied')

		expect(service.requests.map((request) => request.revision)).toEqual([1, 2])
		const deletedPayload = service.requests[1]?.payload
		expect(
			typeof deletedPayload === 'object' && deletedPayload !== null
				? Reflect.get(deletedPayload, 'sources')
				: undefined,
		).toEqual([])
		expect(await harness.repositories.operationsCatalog.getState()).toMatchObject({
			desiredRevision: 2,
			appliedRevision: 2,
		})
		expect(await harness.repositories.operationsCatalog.getIngestConfig('app-a', 'prod')).toBeNull()
	})

	test('logs one line per sync naming the outcome and the revision, and no secret', async () => {
		let now = 1_000
		const harness = createHarness(() => now)
		await harness.repositories.registry.createApp({ id: 'app-a', repoUrl: 'github.com/acme/app-a' })
		await harness.repositories.registry.upsertAppEnv(providerEnvironment('app-a', 'prod'))
		const locks = makeFakeLock(harness.repositories)
		const service = new CatalogService()
		const deps = {
			catalog: harness.repositories.operationsCatalog,
			locks,
			service,
			syncKey: SYNC_KEY,
			operationsOrigin: 'https://errors.example.test',
			now: () => now,
		}
		const lines: string[] = []
		const originalInfo = console.info
		const originalWarn = console.warn
		console.info = (...values) => lines.push(values.map(String).join(' '))
		console.warn = (...values) => lines.push(values.map(String).join(' '))
		try {
			await projectOperationsCatalogChange(deps)
			// The full pass that is due once the last accepted snapshot is an hour old.
			now += FULL_PASS_INTERVAL_S
			service.acceptThenDrop = true
			await replayOperationsCatalog(deps)
			await replayOperationsCatalog(deps)
			// Another holder mid-flush is the only way a caller observes `coalesced`.
			await locks.acquire(CATALOG_LEASE_KEY, 'other-holder', LEASE_TTL_MS)
			await projectOperationsCatalogChange(deps)
			await locks.release(CATALOG_LEASE_KEY, 'other-holder')
			await projectOperationsCatalogChange({ ...deps, operationsOrigin: undefined })
		} finally {
			console.info = originalInfo
			console.warn = originalWarn
		}

		expect(lines).toEqual([
			'operations catalog sync: applied revision 1',
			'operations catalog sync: failed revision 2 (operations catalog request failed)',
			'operations catalog sync: unchanged revision 2',
			'operations catalog sync: coalesced revision 3',
			'operations catalog sync: failed revision 4 (operations public origin is not configured)',
		])
		expect(lines.join('\n')).not.toContain(SYNC_KEY)
		expect(lines.join('\n')).not.toContain('errors.example.test')
	})

	test('an unwired composition is silent and advances no revision', async () => {
		const harness = createHarness()
		await harness.repositories.registry.createApp({ id: 'app-a', repoUrl: 'github.com/acme/app-a' })
		await harness.repositories.registry.upsertAppEnv(providerEnvironment('app-a', 'prod'))
		const lines: string[] = []
		const originalInfo = console.info
		const originalWarn = console.warn
		console.info = (...values) => lines.push(values.map(String).join(' '))
		console.warn = (...values) => lines.push(values.map(String).join(' '))
		try {
			expect(
				await projectOperationsCatalogChange({
					catalog: harness.repositories.operationsCatalog,
					locks: makeFakeLock(harness.repositories),
				}),
			).toEqual({ outcome: 'disabled', revision: null })
		} finally {
			console.info = originalInfo
			console.warn = originalWarn
		}
		expect(lines).toEqual([])
		// Desired stays 0, which is what a deploy reads as "Operations is not wired" rather than "late".
		expect(await harness.repositories.operationsCatalog.getState()).toMatchObject({ desiredRevision: 0, appliedRevision: 0 })
	})

	test('maintenance with nothing to deliver only reads, until the last accepted snapshot is an hour old', async () => {
		let now = 1_000
		const harness = createHarness(() => now)
		await harness.repositories.registry.createApp({ id: 'app-a', repoUrl: 'github.com/acme/app-a' })
		await harness.repositories.registry.upsertAppEnv(providerEnvironment('app-a', 'prod'))
		const service = new CatalogService()
		const deps = {
			catalog: harness.repositories.operationsCatalog,
			locks: makeFakeLock(harness.repositories),
			service,
			syncKey: SYNC_KEY,
			operationsOrigin: 'https://errors.example.test',
			now: () => now,
		}
		expect(await projectOperationsCatalogChange(deps)).toEqual({ outcome: 'applied', revision: 1 })
		const applied = await harness.repositories.operationsCatalog.getState()

		for (const at of [1_300, 1_600, 1_000 + FULL_PASS_INTERVAL_S - 1]) {
			now = at
			expect(await replayOperationsCatalog(deps)).toEqual({ outcome: 'unchanged', revision: 1 })
		}
		expect(service.requests).toHaveLength(1)
		// Nothing was written: no revision, no attempt, no lease left behind.
		expect(await harness.repositories.operationsCatalog.getState()).toEqual(applied)
		expect(await heldLeases(harness.repositories)).toEqual([])

		now = 1_000 + FULL_PASS_INTERVAL_S
		expect(await replayOperationsCatalog(deps)).toEqual({ outcome: 'applied', revision: 2 })
		expect(service.requests.map((request) => request.revision)).toEqual([1, 2])
		expect(service.requests[1]?.snapshotHash).toBe(service.requests[0]?.snapshotHash)
		// The full pass restarts the interval.
		now += 300
		expect(await replayOperationsCatalog(deps)).toEqual({ outcome: 'unchanged', revision: 2 })
		expect(service.requests).toHaveLength(2)
	})

	test('maintenance delivers a projection that changed without a sync of its own on its next pass', async () => {
		let now = 1_000
		const harness = createHarness(() => now)
		await harness.repositories.registry.createApp({ id: 'app-a', repoUrl: 'github.com/acme/app-a' })
		await harness.repositories.registry.upsertAppEnv(providerEnvironment('app-a', 'prod'))
		const service = new CatalogService()
		const deps = {
			catalog: harness.repositories.operationsCatalog,
			locks: makeFakeLock(harness.repositories),
			service,
			syncKey: SYNC_KEY,
			operationsOrigin: 'https://errors.example.test',
			now: () => now,
		}
		expect(await projectOperationsCatalogChange(deps)).toEqual({ outcome: 'applied', revision: 1 })

		// Registry writes whose change sync never ran: a new environment and a changed display name.
		await harness.repositories.registry.createApp({ id: 'app-b', repoUrl: 'github.com/acme/app-b' })
		await harness.repositories.registry.upsertAppEnv(providerEnvironment('app-b', 'prod'))
		await harness.repositories.registry.upsertAppEnv(providerEnvironment('app-b', 'staging'))
		harness.sqlite.run(`UPDATE app_envs SET domain = 'app-a.example.test' WHERE app_id = 'app-a'`)
		now += 300
		expect(await replayOperationsCatalog(deps)).toEqual({ outcome: 'applied', revision: 2 })
		expect(requestDisplayNames(service.requests[1]?.payload)).toEqual([
			'app-a.example.test',
			'app-b / prod',
			'app-b / staging',
		])
		for (const env of ['prod', 'staging']) {
			expect((await harness.repositories.operationsCatalog.getActiveIngestConfig('app-b', env))?.activated_revision).toBe(2)
		}
	})

	test('maintenance sends a full snapshot while a source holds no active ingest configuration', async () => {
		let now = 1_000
		const harness = createHarness(() => now)
		await harness.repositories.registry.createApp({ id: 'app-a', repoUrl: 'github.com/acme/app-a' })
		await harness.repositories.registry.upsertAppEnv(providerEnvironment('app-a', 'prod'))
		const service = new CatalogService()
		const deps = {
			catalog: harness.repositories.operationsCatalog,
			locks: makeFakeLock(harness.repositories),
			service,
			syncKey: SYNC_KEY,
			operationsOrigin: 'https://errors.example.test',
			now: () => now,
		}
		expect(await projectOperationsCatalogChange(deps)).toEqual({ outcome: 'applied', revision: 1 })
		// The projection still hashes to the applied snapshot, but the row lost its activation.
		harness.sqlite.run('UPDATE operations_ingest_configs SET dsn = NULL, activated_revision = NULL')

		now += 300
		expect(await replayOperationsCatalog(deps)).toEqual({ outcome: 'applied', revision: 2 })
		expect((await harness.repositories.operationsCatalog.getActiveIngestConfig('app-a', 'prod'))?.activated_revision).toBe(2)
	})

	test('maintenance retries a pending revision although nothing else is due', async () => {
		let now = 1_000
		const harness = createHarness(() => now)
		await harness.repositories.registry.createApp({ id: 'app-a', repoUrl: 'github.com/acme/app-a' })
		await harness.repositories.registry.upsertAppEnv(providerEnvironment('app-a', 'prod'))
		const service = new CatalogService()
		const deps = {
			catalog: harness.repositories.operationsCatalog,
			locks: makeFakeLock(harness.repositories),
			service,
			syncKey: SYNC_KEY,
			operationsOrigin: 'https://errors.example.test',
			now: () => now,
		}
		expect(await projectOperationsCatalogChange(deps)).toEqual({ outcome: 'applied', revision: 1 })
		// A change sync whose delivery failed after an earlier success: the projection, the rows and the last success are
		// all as the skip wants them; only the pending revision is left.
		service.acceptThenDrop = true
		now += 60
		expect(await projectOperationsCatalogChange(deps)).toEqual({ outcome: 'failed', revision: 2 })
		const pending = await harness.repositories.operationsCatalog.getState()
		expect(pending).toMatchObject({ desiredRevision: 2, appliedRevision: 1, lastSuccessAt: 1_000 })
		expect(pending.lastSnapshotHash).toBe(pending.appliedSnapshotHash)

		now += 300
		expect(await replayOperationsCatalog(deps)).toEqual({ outcome: 'unchanged', revision: 2 })
		expect(service.requests.map((request) => request.revision)).toEqual([1, 2, 2])
		expect(await harness.repositories.operationsCatalog.getState()).toMatchObject({ desiredRevision: 2, appliedRevision: 2 })
	})

	test('maintenance rewrites the DSNs on its next pass when the Operations origin changed', async () => {
		let now = 1_000
		const harness = createHarness(() => now)
		await harness.repositories.registry.createApp({ id: 'app-a', repoUrl: 'github.com/acme/app-a' })
		await harness.repositories.registry.upsertAppEnv(providerEnvironment('app-a', 'prod'))
		const service = new CatalogService()
		const deps = {
			catalog: harness.repositories.operationsCatalog,
			locks: makeFakeLock(harness.repositories),
			service,
			syncKey: SYNC_KEY,
			operationsOrigin: 'https://errors.example.test',
			now: () => now,
		}
		expect(await projectOperationsCatalogChange(deps)).toEqual({ outcome: 'applied', revision: 1 })
		now += 300
		expect(await replayOperationsCatalog(deps)).toEqual({ outcome: 'unchanged', revision: 1 })
		expect(service.requests).toHaveLength(1)

		now += 300
		const moved = { ...deps, operationsOrigin: 'https://operations.example.test' }
		expect(await replayOperationsCatalog(moved)).toEqual({ outcome: 'applied', revision: 2 })
		const config = await harness.repositories.operationsCatalog.getActiveIngestConfig('app-a', 'prod')
		expect(config?.dsn).toBe(`https://${config?.public_key}@operations.example.test/100000000000000001`)
		now += 300
		expect(await replayOperationsCatalog(moved)).toEqual({ outcome: 'unchanged', revision: 2 })
		expect(service.requests).toHaveLength(2)
	})

	test('maintenance records a failure on every pass while the Operations origin is invalid', async () => {
		let now = 1_000
		const harness = createHarness(() => now)
		await harness.repositories.registry.createApp({ id: 'app-a', repoUrl: 'github.com/acme/app-a' })
		await harness.repositories.registry.upsertAppEnv(providerEnvironment('app-a', 'prod'))
		const deps = {
			catalog: harness.repositories.operationsCatalog,
			locks: makeFakeLock(harness.repositories),
			service: new CatalogService(),
			syncKey: SYNC_KEY,
			operationsOrigin: 'https://errors.example.test',
			now: () => now,
		}
		expect(await projectOperationsCatalogChange(deps)).toEqual({ outcome: 'applied', revision: 1 })
		// A trailing slash is not an origin: `buildOperationsDsn` refuses it.
		const invalid = { ...deps, operationsOrigin: 'https://errors.example.test/' }
		now += 300
		expect((await replayOperationsCatalog(invalid)).outcome).toBe('failed')
		expect((await harness.repositories.operationsCatalog.getState()).lastError).toBe('operations catalog sync failed')
		now += 300
		expect((await replayOperationsCatalog(invalid)).outcome).toBe('failed')
	})

	test('maintenance without a configured transport still records the failure instead of skipping', async () => {
		let now = 1_000
		const harness = createHarness(() => now)
		await harness.repositories.registry.createApp({ id: 'app-a', repoUrl: 'github.com/acme/app-a' })
		await harness.repositories.registry.upsertAppEnv(providerEnvironment('app-a', 'prod'))
		const deps = {
			catalog: harness.repositories.operationsCatalog,
			locks: makeFakeLock(harness.repositories),
			service: new CatalogService(),
			syncKey: SYNC_KEY,
			operationsOrigin: 'https://errors.example.test',
			now: () => now,
		}
		expect(await projectOperationsCatalogChange(deps)).toEqual({ outcome: 'applied', revision: 1 })
		now += 300
		expect(await replayOperationsCatalog({ ...deps, operationsOrigin: ' ' })).toEqual({ outcome: 'failed', revision: 2 })
		expect((await harness.repositories.operationsCatalog.getState()).lastError).toBe('operations public origin is not configured')
	})

	test('fails closed before delivery when a persisted public origin is invalid', async () => {
		const harness = createHarness()
		await harness.repositories.registry.createApp({ id: 'app-a', repoUrl: 'github.com/acme/app-a' })
		await harness.repositories.registry.upsertAppEnv(providerEnvironment('app-a', 'prod', {
			publicOrigin: 'https://example.test/path',
		}))
		const service = new CatalogService()

		expect(
			await projectOperationsCatalogChange({
				catalog: harness.repositories.operationsCatalog,
				locks: makeFakeLock(harness.repositories),
				service,
				syncKey: SYNC_KEY,
				operationsOrigin: 'https://errors.example.test',
			}),
		).toEqual({ outcome: 'failed', revision: 1 })
		expect(service.requests).toHaveLength(0)
		expect(await harness.repositories.operationsCatalog.getState()).toMatchObject({
			appliedRevision: 0,
			lastError: 'operations catalog source public origin is invalid',
		})
	})
})

function requestCredential(payload: unknown): { id: string; publicKey: string } {
	if (typeof payload !== 'object' || payload === null) throw new Error('missing catalog payload')
	const sources = Reflect.get(payload, 'sources')
	if (!Array.isArray(sources) || sources.length !== 1) throw new Error('missing catalog source')
	const credential = Reflect.get(sources[0], 'ingestCredential')
	if (typeof credential !== 'object' || credential === null) throw new Error('missing ingest credential')
	const id = Reflect.get(credential, 'id')
	const publicKey = Reflect.get(credential, 'publicKey')
	if (typeof id !== 'string' || typeof publicKey !== 'string') throw new Error('invalid ingest credential')
	return { id, publicKey }
}

function requestDisplayNames(payload: unknown): unknown[] {
	if (typeof payload !== 'object' || payload === null) throw new Error('missing catalog payload')
	const sources = Reflect.get(payload, 'sources')
	if (!Array.isArray(sources)) throw new Error('missing catalog sources')
	return sources.map((source: unknown) => {
		if (typeof source !== 'object' || source === null) throw new Error('invalid catalog source')
		return Reflect.get(source, 'displayName')
	})
}

function requestPublicOrigin(payload: unknown): string | null {
	if (typeof payload !== 'object' || payload === null) throw new Error('missing catalog payload')
	const sources = Reflect.get(payload, 'sources')
	if (!Array.isArray(sources) || sources.length !== 1) throw new Error('missing catalog source')
	const publicOrigin = Reflect.get(sources[0], 'publicOrigin')
	if (publicOrigin !== null && typeof publicOrigin !== 'string') throw new Error('invalid public origin')
	return publicOrigin
}
