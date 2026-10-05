/** Private operator migration bundle. Selection never installs its own custody schema. */
export const ZEROPS_RUNTIME_SELECTION_MIGRATIONS = Object.freeze([{
	bundle: 'zerops-runtime-selection',
	filename: '0001_zerops_runtime_selection_custody.sql',
	statements: Object.freeze([
		`CREATE TABLE zerops_proxy_write_admission (
			proxy_service_id TEXT PRIMARY KEY,
			namespace_id TEXT NOT NULL,
			operation_id TEXT
		)`,
		`CREATE TABLE zerops_runtime_selections (
			operation_id TEXT PRIMARY KEY,
			intent_json TEXT NOT NULL,
			state_json TEXT NOT NULL,
			generation INTEGER NOT NULL CHECK (generation >= 0)
		)`,
	]),
}, {
	bundle: 'zerops-runtime-selection',
	filename: '0002_approved_proxy_heads.sql',
	statements: Object.freeze([
		`CREATE TABLE zerops_proxy_approved_heads (
			proxy_service_id TEXT PRIMARY KEY,
			namespace_id TEXT NOT NULL,
			initial_namespace_json TEXT NOT NULL,
			proxy_version_id TEXT NOT NULL,
			manifest_json TEXT NOT NULL,
			manifest_sha256 TEXT NOT NULL,
			winning_operation_id TEXT,
			winning_receipt_json TEXT,
			generation INTEGER NOT NULL CHECK (generation >= 0)
		)`,
	]),
}])
