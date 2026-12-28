// @fabrika/platform-node/sql — the SQL lexers (Postgres, SQLite) and the migration classifier, RUNTIME-NEUTRAL: no Bun, no Node, no
// driver, so a Cloudflare Worker (Control reading a commit) loads it as the runner does. `sql-subpath.test.ts` holds
// the import graph to that.

export {
	applicationDatabaseSchema,
	type EnvironmentDatabaseRoleNames,
	environmentDatabaseRoleNames,
	RETIRE_ACTIVITY_WINDOW_MS,
} from './application-schema'
export {
	FILE_SCAN_COLUMNS,
	FILE_STATUSES,
	FILE_TABLE_PREFIX,
	fileScanAlter,
	fileScanAlterTable,
	fileScanIndex,
	fileStatusCheck,
	fileTableScanReady,
	legacyStatusCheckName,
} from './file-table-ddl'
export {
	LIVE_EVERYBODY,
	LIVE_NEW_ROWS,
	LIVE_NONE_STAND,
	LIVE_OBJECT_PREFIX,
	LIVE_OFF_SETTING,
	LIVE_OLD_ROWS,
	type LiveTriggerFunction,
} from './live-trigger-names'
export { loginSuffix } from './managed-postgres'
export {
	classifyMigration,
	type ClassifyMigrationOptions,
	classifyMigrations,
	type ClassifyMigrationsOptions,
	type DatabaseObject,
	type DatabaseObjectKind,
	type DataLossStatement,
	declaredFunctions,
	type DeviationKind,
	type FileAdoption,
	type ManifestChange,
	type MigrationClassification,
	type MigrationDataLoss,
	type MigrationDeviation,
	type MigrationDialect,
	type MigrationFile,
	migrationManifest,
	type MigrationRefusal,
	type MigrationSetClassification,
} from './migration-classify'
export { lexSql, type SqlToken, sqlTokens, type Statement, statementsOf, topLevelStatements, upperWord } from './migration-sql'
export { PG_CATALOG_FUNCTIONS, SQL_KEYWORDS } from './pg-catalog-names'
export {
	afterName,
	type BodyStatement,
	closingParenthesis,
	CTE_FORM,
	type CteLists,
	ddlForeignSchema,
	dmlRelations,
	frameworkReference,
	type FunctionUse,
	functionUse,
	isFrameworkName,
	isPunct,
	type NameReference,
	nameReferences,
	type NameRole,
	nameText,
	nestedStatement,
	objectNameAt,
	parenthesizedTarget,
	ReadBody,
	ReadSql,
	referencedForeignSchema,
	refusedCall,
	skipWords,
	splitAtCommas,
	statementKind,
	unicodeIdentifier,
} from './sql-names'
export { layoutFreeSqlite, lexSqlite, SQLITE_PARAMETER_STARTS } from './sqlite-sql'
