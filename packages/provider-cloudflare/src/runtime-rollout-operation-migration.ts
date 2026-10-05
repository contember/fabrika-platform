import type { D1Database } from '@cloudflare/workers-types'
import { nativeObject } from './runtime-rollout-native'
import { canonical, object, parseRecord, refuse, RUNTIME_ROLLOUT_OPERATION_TABLES_SQL, text } from './runtime-rollout-native-http'

function withOperation(value: unknown, operation: string): Record<string, unknown> {
	const raw = object(value)
	const { operation: suppliedOperation } = raw
	if (Object.hasOwn(raw, 'operation') && suppliedOperation !== operation) throw refuse('legacy operation mapping mismatch')
	return { ...raw, operation }
}

function mappedRecord(source: string, scope: string, operation: string, revision: string): string {
	if (source.length > 100_000) throw refuse('legacy rollout exceeds bounds')
	const raw = object(JSON.parse(source)), { intent: rawIntent, proof: rawProof, probeRoute } = raw
	const { scope: storedScope, operation: storedOperation, revision: storedRevision } = object(rawIntent)
	if (storedScope !== scope || storedOperation !== operation || storedRevision !== revision) {
		throw refuse('legacy custody identity mismatch')
	}
	const proof = rawProof === null ? null : withOperation(rawProof, operation)
	let route: Record<string, unknown> | undefined
	if (probeRoute !== undefined) {
		const original = withOperation(probeRoute, operation), { candidate, proof } = original
		route = { ...original, candidate: withOperation(candidate, operation), proof: withOperation(proof, operation) }
	}
	const mapped = { ...raw, proof, ...(route === undefined ? {} : { probeRoute: route }) }
	const parsed = parseRecord(mapped)
	if (canonical(parsed) !== canonical(mapped)) throw refuse('legacy custody has unsupported fields')
	return canonical(parsed)
}

/** Explicit operator migration. Legacy rows remain intact; no constructor performs this migration. */
export async function migrateD1RuntimeRolloutOperationCustody(database: Pick<D1Database, 'prepare' | 'batch'>): Promise<void> {
	try {
		const columns = await database.prepare('PRAGMA table_info(runtime_rollouts)').all<unknown>()
		if (
			!columns.success || !columns.results.some(value => {
				const { name, pk } = object(value)
				return name === 'revision' && pk === 2
			})
		) throw refuse('legacy revision custody schema required')
		const rows = await database.prepare('SELECT scope, operation, revision, record FROM runtime_rollouts').all<unknown>()
		const resources = await database.prepare('SELECT identity, scope, revision FROM runtime_rollout_resources').all<unknown>()
		if (!rows.success || !resources.success) throw refuse('legacy custody unavailable')
		const mapped = rows.results.map(value => {
			const { scope: rawScope, operation: rawOperation, revision: rawRevision, record: original } = nativeObject(value, [
				'scope',
				'operation',
				'revision',
				'record',
			])
			const scope = text(rawScope), operation = text(rawOperation), revision = text(rawRevision)
			if (typeof original !== 'string') throw refuse('invalid legacy record')
			return { scope, operation, revision, original, record: mappedRecord(original, scope, operation, revision) }
		})
		const reserved = resources.results.map(value => {
			const { identity, scope, revision } = nativeObject(value, ['identity', 'scope', 'revision'])
			const matches = mapped.filter(row => row.scope === scope && row.revision === revision)
			const [owner] = matches
			if (matches.length !== 1 || owner === undefined) throw refuse('legacy resource lacks one immutable owner')
			return { identity: text(identity), scope: text(scope), revision: text(revision), operation: owner.operation }
		})
		const statements = [
			database.prepare('CREATE TABLE runtime_rollout_operation_migration_guard (valid INTEGER NOT NULL CHECK(valid = 1))'),
			database.prepare(`INSERT INTO runtime_rollout_operation_migration_guard VALUES
(CASE WHEN (SELECT COUNT(*) FROM runtime_rollouts) = ? AND (SELECT COUNT(*) FROM runtime_rollout_resources) = ? THEN 1 ELSE 0 END)`)
				.bind(mapped.length, reserved.length),
			...mapped.map(row =>
				database.prepare(`INSERT INTO runtime_rollout_operation_migration_guard VALUES
(CASE WHEN EXISTS (SELECT 1 FROM runtime_rollouts WHERE scope = ? AND operation = ? AND revision = ? AND record = ?) THEN 1 ELSE 0 END)`)
					.bind(row.scope, row.operation, row.revision, row.original)
			),
			...reserved.map(row =>
				database.prepare(`INSERT INTO runtime_rollout_operation_migration_guard VALUES
(CASE WHEN EXISTS (SELECT 1 FROM runtime_rollout_resources WHERE identity = ? AND scope = ? AND revision = ?) THEN 1 ELSE 0 END)`)
					.bind(row.identity, row.scope, row.revision)
			),
			database.prepare('ALTER TABLE runtime_rollouts RENAME TO runtime_rollouts_revision_legacy'),
			database.prepare('ALTER TABLE runtime_rollout_resources RENAME TO runtime_rollout_resources_revision_legacy'),
			...RUNTIME_ROLLOUT_OPERATION_TABLES_SQL.split(';').filter(sql => sql.trim()).map(sql => database.prepare(sql)),
			...mapped.map(row =>
				database.prepare('INSERT INTO runtime_rollouts(scope, operation, revision, record) VALUES (?, ?, ?, ?)')
					.bind(row.scope, row.operation, row.revision, row.record)
			),
			...reserved.map(row =>
				database.prepare('INSERT INTO runtime_rollout_resources(identity, scope, operation, revision) VALUES (?, ?, ?, ?)')
					.bind(row.identity, row.scope, row.operation, row.revision)
			),
			database.prepare('DROP TABLE runtime_rollout_operation_migration_guard'),
		]
		const results = await database.batch(statements)
		if (results.some(result => !result.success)) throw refuse('operation custody migration unavailable')
	} catch {
		throw refuse('operation custody migration refused or outcome unknown; legacy custody retained')
	}
}
