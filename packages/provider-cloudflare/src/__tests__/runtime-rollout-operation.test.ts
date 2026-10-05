import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types'
import { afterEach, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { getPlatformProxy } from 'wrangler'
import type { CandidateProof, RolloutIntent, RolloutRecord } from '../runtime-rollout-contract'
import { createD1RuntimeRolloutCustody, RUNTIME_ROLLOUT_CUSTODY_SQL, RUNTIME_ROLLOUT_PROXY_OWNERSHIP_SQL } from '../runtime-rollout-native-http'
import { migrateD1RuntimeRolloutOperationCustody } from '../runtime-rollout-native-root'

const legacySchema = `${RUNTIME_ROLLOUT_PROXY_OWNERSHIP_SQL}
CREATE TABLE runtime_rollouts (scope TEXT NOT NULL, operation TEXT NOT NULL, revision TEXT NOT NULL, record TEXT NOT NULL,
PRIMARY KEY(scope, revision), UNIQUE(scope, operation));
CREATE TABLE runtime_rollout_resources (identity TEXT PRIMARY KEY, scope TEXT NOT NULL, revision TEXT NOT NULL);`
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
	for (const dispose of cleanup.splice(0)) await dispose()
})

async function database(schema = RUNTIME_ROLLOUT_CUSTODY_SQL) {
	const directory = await mkdtemp('/tmp/opencode/operation-custody-'), configPath = `${directory}/wrangler.json`
	cleanup.push(() => rm(directory, { recursive: true, force: true }))
	await writeFile(
		configPath,
		JSON.stringify({
			name: 'operation-custody-test',
			compatibility_date: '2026-10-01',
			d1_databases: [{ binding: 'DB', database_name: 'operation-custody', database_id: '00000000-0000-4000-8000-000000000001' }],
		}),
	)
	const proxy = await getPlatformProxy<{ DB: D1Database }>({ configPath, persist: false, remoteBindings: false, envFiles: [] })
	cleanup.unshift(proxy.dispose)
	await proxy.env.DB.exec(schema.replaceAll('\n', ' '))
	return proxy.env.DB
}

function intent(operation: string): RolloutIntent {
	return {
		accountId: 'account',
		scope: 'account/demo/preview',
		proxyName: 'demo-proxy',
		operation,
		revision: 'real-revision',
		fingerprint: operation,
		trustedName: `demo-t-${operation}`,
		generatedName: `demo-g-${operation}`,
		datasetName: `demo-d-${operation}`,
		logicalDatasetId: 'logical-dataset',
		expectedProxyVersion: 'healthy-predecessor',
	}
}

test('exact operation retries converge while same-revision operations retain exclusive resource custody', async () => {
	const db = await database(), custody = createD1RuntimeRolloutCustody(db)
	const [first, retry] = await Promise.all([custody.claim(intent('preview')), custody.claim(intent('preview'))])
	expect(retry).toEqual(first)
	const published = await custody.claim(intent('published'))
	expect(published.intent.revision).toBe(first.intent.revision)
	expect(published.intent.operation).not.toBe(first.intent.operation)
	expect(await custody.inspect(first.intent.scope, 'preview', 'real-revision')).toEqual(first)
	expect(await custody.inspect(first.intent.scope, 'published', 'real-revision')).toEqual(published)
	await expect(custody.inspect(first.intent.scope, 'published', 'fake-revision')).rejects.toThrow('identity mismatch')
	await expect(custody.claim({ ...intent('preview'), revision: 'fake-revision' })).rejects.toThrow('different immutable input')
	await expect(custody.claim({ ...intent('published'), fingerprint: 'changed' })).rejects.toThrow('different immutable input')
	await expect(custody.claim({ ...intent('collision'), trustedName: first.intent.trustedName })).rejects.toThrow('already owned')
	expect(
		await db.prepare('SELECT operation, revision FROM runtime_rollout_resources WHERE identity = ?').bind('account/demo-t-preview').first<
			{ operation: string; revision: string }
		>(),
	)
		.toEqual({ operation: 'preview', revision: 'real-revision' })
	await db.prepare('UPDATE runtime_rollout_resources SET operation = ? WHERE identity = ?').bind('wrong-operation', 'account/demo-t-preview').run()
	await expect(custody.inspect(first.intent.scope, 'preview', 'real-revision')).rejects.toThrow('resource owner mismatch')
})

test('same-revision concurrent operations admit only one mutation and unknown custody blocks every other attempt after restart', async () => {
	const db = await database(), custody = createD1RuntimeRolloutCustody(db)
	const first = await custody.claim(intent('preview')), second = await custody.claim(intent('published'))
	const results = await Promise.all([
		custody.compareAndSet(first, { ...first, pending: true }),
		custody.compareAndSet(second, { ...second, pending: true }),
	])
	expect(results.filter(Boolean)).toHaveLength(1)
	const winner = results[0] ? first : second, loser = results[0] ? second : first
	const restored = createD1RuntimeRolloutCustody(db)
	expect(await restored.claim(winner.intent)).toEqual({ ...winner, pending: true })
	expect(await restored.compareAndSet(loser, { ...loser, pending: true })).toBe(false)
	await expect(restored.claim(intent('next'))).rejects.toThrow('unresolved remote effect')
	expect(await restored.inspect(winner.intent.scope, winner.intent.operation, winner.intent.revision)).toMatchObject({
		pending: true,
		retainPredecessor: true,
	})
	expect(await restored.inspect(loser.intent.scope, loser.intent.operation, loser.intent.revision)).toMatchObject({ pending: false, completed: 0 })
})

async function legacyRecord(db: D1Database, unknown: boolean) {
	const original = intent('legacy')
	const record: RolloutRecord = {
		intent: original,
		completed: 0,
		pending: unknown,
		datasetId: null,
		bootstrap: null,
		trusted: null,
		generated: null,
		proxy: null,
		proof: null,
		selectedVersion: null,
		retainPredecessor: true,
	}
	const source = JSON.stringify(record)
	await db.prepare('INSERT INTO runtime_rollouts VALUES (?, ?, ?, ?)').bind(original.scope, original.operation, original.revision, source).run()
	for (const name of [original.trustedName, original.generatedName, original.datasetName]) {
		await db.prepare('INSERT INTO runtime_rollout_resources VALUES (?, ?, ?)').bind(`account/${name}`, original.scope, original.revision).run()
	}
	return { original, record, source }
}

test('explicit service-owned migration retains legacy bytes, immutable intent, reservations and unknown admission', async () => {
	const db = await database(legacySchema), legacy = await legacyRecord(db, true)
	await migrateD1RuntimeRolloutOperationCustody(db)
	expect(await db.prepare('SELECT record FROM runtime_rollouts_revision_legacy').first<{ record: string }>()).toEqual({ record: legacy.source })
	expect(
		await db.prepare('SELECT scope, revision FROM runtime_rollout_resources_revision_legacy WHERE identity = ?').bind('account/demo-t-legacy').first<
			{ scope: string; revision: string }
		>(),
	)
		.toEqual({ scope: legacy.original.scope, revision: legacy.original.revision })
	const custody = createD1RuntimeRolloutCustody(db)
	expect(await custody.inspect(legacy.original.scope, legacy.original.operation, legacy.original.revision)).toEqual(legacy.record)
	expect(await custody.claim(legacy.original)).toEqual(legacy.record)
	await expect(custody.claim(intent('published'))).rejects.toThrow('unresolved remote effect')
	await expect(migrateD1RuntimeRolloutOperationCustody(db)).rejects.toThrow('migration refused')
	expect(await custody.inspect(legacy.original.scope, legacy.original.operation, legacy.original.revision)).toEqual(legacy.record)
})

test('legacy identity mismatch fails migration before changing either custody table', async () => {
	const db = await database(legacySchema), legacy = await legacyRecord(db, false)
	const mismatched = JSON.stringify({ ...legacy.record, intent: { ...legacy.original, operation: 'forged' } })
	await db.prepare('UPDATE runtime_rollouts SET record = ?').bind(mismatched).run()
	await expect(migrateD1RuntimeRolloutOperationCustody(db)).rejects.toThrow('migration refused')
	expect(await db.prepare('SELECT record FROM runtime_rollouts').first<{ record: string }>()).toEqual({ record: mismatched })
	expect(await db.prepare("SELECT name FROM sqlite_master WHERE name = 'runtime_rollouts_revision_legacy'").first()).toBeNull()
	expect((await db.prepare('SELECT identity FROM runtime_rollout_resources').all()).results).toHaveLength(3)
})

test('legacy migration snapshot drift rolls back the entire schema change and preserves newly pending custody', async () => {
	const db = await database(legacySchema), legacy = await legacyRecord(db, false)
	const source = JSON.stringify({ ...legacy.record, pending: true })
	const duringBatch: Pick<D1Database, 'prepare' | 'batch'> = {
		prepare: query => db.prepare(query),
		async batch<T>(statements: D1PreparedStatement[]) {
			await db.prepare('UPDATE runtime_rollouts SET record = ?').bind(source).run()
			return db.batch<T>(statements)
		},
	}
	await expect(migrateD1RuntimeRolloutOperationCustody(duringBatch)).rejects.toThrow('migration refused')
	expect(await db.prepare('SELECT record FROM runtime_rollouts').first<{ record: string }>()).toEqual({ record: source })
	expect(await db.prepare("SELECT name FROM sqlite_master WHERE name = 'runtime_rollouts_revision_legacy'").first()).toBeNull()
	expect(await db.prepare("SELECT name FROM sqlite_master WHERE name = 'runtime_rollout_operation_migration_guard'").first()).toBeNull()
})

test('migrated completed proofs bind only their original operation and never imply fresh health', async () => {
	const db = await database(legacySchema), legacy = await legacyRecord(db, false)
	const receipt = (name: string, version: string) => ({ name, version, digest: 'a'.repeat(64) })
	const legacyProof: Omit<CandidateProof, 'operation'> = {
		revision: legacy.original.revision,
		datasetId: 'physical-dataset',
		actionModelDigest: 'a'.repeat(64),
		iamGeneration: 'iam-generation',
		trustedVersion: 'trusted-version',
		generatedVersion: 'generated-version',
		kernelHealthy: true,
		generatedHealthy: true,
		registrationEnabled: true,
	}
	const source = JSON.stringify({
		...legacy.record,
		completed: 8,
		datasetId: 'physical-dataset',
		bootstrap: receipt(legacy.original.trustedName, 'bootstrap-version'),
		trusted: receipt(legacy.original.trustedName, 'trusted-version'),
		generated: receipt(legacy.original.generatedName, 'generated-version'),
		proxy: receipt(legacy.original.proxyName, 'selected-version'),
		proof: legacyProof,
		selectedVersion: 'selected-version',
	})
	await db.prepare('UPDATE runtime_rollouts SET record = ?').bind(source).run()
	await migrateD1RuntimeRolloutOperationCustody(db)
	const custody = createD1RuntimeRolloutCustody(db),
		migrated = await custody.inspect(legacy.original.scope, legacy.original.operation, legacy.original.revision)
	expect(migrated?.proof).toEqual({ ...legacyProof, operation: legacy.original.operation })
	expect(migrated?.intent).toEqual(legacy.original)
	expect(await db.prepare('SELECT record FROM runtime_rollouts_revision_legacy').first<{ record: string }>()).toEqual({ record: source })
	const publication = await custody.claim(intent('published'))
	expect(publication).toMatchObject({ completed: 0, proof: null, selectedVersion: null, pending: false })
})
