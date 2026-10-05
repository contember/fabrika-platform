import type { SqlDatabase } from '@fabrika/platform'

export interface DeliveryRegistryFence {
	readonly predicate: string
	readonly bindings: readonly (string | number | null)[]
}

interface SnapshotRow {
	tag: string
	value: string
}

const tables = [
	{ table: 'delivery_hosted_bindings', columns: ['binding_id', 'app_id', 'env', 'binding_json'], where: 'app_id = ? AND env = ?', scope: 'pair' },
	{
		table: 'delivery_revision_source_enrollments',
		columns: ['binding_id', 'revision_id', 'compilation_json', 'receipt_json', 'conflicted'],
		where: 'binding_id IN (SELECT binding_id FROM delivery_hosted_bindings WHERE app_id = ? AND env = ?)',
		scope: 'pair',
	},
	{ table: 'builder_connection_receipts', columns: ['attempt_id', 'app_id', 'creator_id', 'receipt_json'], where: 'app_id = ?', scope: 'app' },
	{
		table: 'apps',
		columns: ['id', 'repo_url', 'default_branch', 'worker_dir', 'build_cmd', 'config_path', 'github_connection_id', 'github_installation_id'],
		where: 'id = ?',
		scope: 'app',
	},
	{
		table: 'app_envs',
		columns: ['app_id', 'env', 'domain', 'public_origin', 'namespace_id', 'provider', 'provider_target_json', 'provider_artifact_json', 'trigger_ref'],
		where: 'app_id = ?',
		scope: 'app',
	},
	{
		table: 'deployment_namespaces',
		columns: ['id', 'env', 'provider', 'exclusive_app_id', 'provider_target_json', 'state'],
		where: 'id IN (SELECT namespace_id FROM app_envs WHERE app_id = ? AND env = ?)',
		scope: 'pair',
	},
	{ table: 'app_vars', columns: ['app_id', 'env', 'name', 'value'], where: 'app_id = ? AND (env IS NULL OR env = ?)', scope: 'pair' },
	{ table: 'app_secrets', columns: ['app_id', 'env', 'name', 'value_ref'], where: 'app_id = ? AND (env IS NULL OR env = ?)', scope: 'pair' },
	{
		table: 'github_source_connections_keyed',
		columns: ['connection_id', 'version', 'capability', 'installation_id', 'app_owner', 'verified_repositories_json', 'credential_sha256'],
		where: 'connection_id IN (SELECT github_connection_id FROM apps WHERE id = ?)',
		scope: 'app',
	},
]

/** Length framing preserves nulls and field boundaries without dialect-specific JSON aggregation. */
export async function captureDeliveryRegistryFence(db: SqlDatabase, appId: string, env: string): Promise<DeliveryRegistryFence> {
	return captureRegistryFence(db, appId, env, tables)
}

/** Concurrent exact enrollment may insert the marker; its immutable identity is checked by enrollment SQL. */
export async function captureHostedBindingRegistryFence(db: SqlDatabase, appId: string, env: string): Promise<DeliveryRegistryFence> {
	return captureRegistryFence(db, appId, env, tables.filter(table => table.table !== 'delivery_hosted_bindings'))
}

/** Reservation owns its new row; acceptance separately fences its immutable compilation and conflict state. */
export async function captureRevisionSourceRegistryFence(db: SqlDatabase, appId: string, env: string): Promise<DeliveryRegistryFence> {
	return captureRegistryFence(db, appId, env, tables.filter(table => table.table !== 'delivery_revision_source_enrollments'))
}

async function captureRegistryFence(
	db: SqlDatabase,
	appId: string,
	env: string,
	snapshotTables: readonly (typeof tables)[number][],
): Promise<DeliveryRegistryFence> {
	const bindings = snapshotTables.flatMap((table) => table.scope === 'pair' ? [appId, env] : [appId])
	const query = snapshotTables.map((table) => {
		const value = table.columns.map((column) => `COALESCE(length(CAST(${column} AS TEXT)) || ':' || CAST(${column} AS TEXT), '-:')`).join(" || '|' || ")
		return `SELECT '${table.table}' AS tag, ${value} AS value FROM ${table.table} WHERE ${table.where}`
	}).join(' UNION ALL ')
	const rows = (await db.prepare(query).bind(...bindings).all<SnapshotRow>()).results
	const expected = rows.length === 0
		? 'SELECT NULL AS tag, NULL AS value WHERE 1 = 0'
		: rows.map(() => 'SELECT ? AS tag, ? AS value').join(' UNION ALL ')
	return {
		predicate: `(WITH current_registration AS (${query}), expected_registration AS (${expected})
			SELECT 1 WHERE NOT EXISTS (SELECT * FROM current_registration EXCEPT SELECT * FROM expected_registration)
			AND NOT EXISTS (SELECT * FROM expected_registration EXCEPT SELECT * FROM current_registration)) = 1`,
		bindings: [...bindings, ...rows.flatMap((row) => [row.tag, row.value])],
	}
}
