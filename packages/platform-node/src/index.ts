// @fabrika/platform-node — every `@fabrika/platform` port implemented for a LONG-RUNNING BUN PROCESS.
//
// This is the second implementation set behind the ports (the first being the Cloudflare bindings that
// live with the workers using them), and the one ADR-0003 needs: on Zerops the control plane executes
// the deploy itself, in a process, so it needs Postgres instead of D1, S3 instead of R2, a job table
// instead of Cloudflare Queues, a lock row instead of a Durable Object, and a directory instead of an
// `ASSETS` binding.
//
//   SqlDatabase  → PostgresDatabase       (Bun.SQL; `?` → `$n` via a real tokeniser)
//   BlobStore    → S3BlobStore            (Bun.S3Client; one impl for R2 and MinIO alike)
//                  AzureBlobStore         (Blob Storage's REST API)
//                  GoogleBlobStore        (Cloud Storage's XML API; `openBlobStore` picks by the variables)
//   JobQueue     → PostgresJobQueue       (+ PostgresJobConsumer, the poller the port omits by design)
//   DeployLocks  → (none — @fabrika/platform's `SqlDeployLocks` needs nothing but the SqlDatabase
//                   port, so it is runtime-neutral and lives there; import it from @fabrika/platform)
//   AssetServer  → FileSystemAssetServer  (built SPA directory + SPA fallback)
//   WaitUntil    → createBackgroundTasks  (supervised promises; rejections logged, never fatal)
//
// Dependencies: none beyond `@fabrika/platform` itself. Everything else is a Bun built-in.
// Migrations for what this package owns (the jobs table, the Postgres lock table) live in
// `migrations/` — DDL is per-dialect even when the statement over it is portable.

export {
	APPLICATION_MIGRATION_BUNDLE,
	APPLICATION_MIGRATION_LEDGER,
	applicationDatabaseRoles,
	applicationMigrationLockKey,
	applicationRuntimeUrl,
	DEFAULT_MIGRATION_LOCK_TIMEOUT_MS,
	DEFAULT_MIGRATION_STATEMENT_TIMEOUT_MS,
	definePostgresApplicationMigrations,
	dropApplicationDatabase,
	environmentDatabaseRoles,
	environmentRuntimeUrl,
	type PostgresApplicationMigrations,
	type PostgresApplicationMigrationsConfig,
	type PostgresMigrateOptions,
} from './application-postgres-migrations'
export {
	type ApplicationDatabaseEnvironment,
	type ApplicationRuntimeCredential,
	applicationRuntimeCredential,
	isLoopbackHost,
	type PendingRetirement,
	provisionApplicationDatabase,
	type ProvisionApplicationDatabaseInput,
	type ProvisionedApplicationDatabase,
	provisioningConnector,
	type ProvisioningSslMode,
	provisioningTls,
	readApplicationMigrationFiles,
	RETIRE_STANDBY_AFTER_MS,
	retireApplicationStandby,
	type RuntimeSlotRefusal,
	type UnfinishedRotation,
} from './application-postgres-provisioning'
export {
	type ApplicationDatabaseRoles,
	environmentMarker,
	type PostgresRoleProvisioningOptions,
	RETIRE_ACTIVITY_WINDOW_MS,
	type StandbyRetirement,
} from './application-postgres-roles'
export { loginSuffix } from './managed-postgres'

export { applicationDatabaseSchema } from './application-schema'
export { FileSystemAssetServer, type FileSystemAssetServerOptions } from './asset-server-fs'
export {
	AzureBlobError,
	AzureBlobStore,
	type AzureBlobStoreOptions,
	type AzureStorageConnection,
	parseAzureStorageConnection,
	STORAGE_TOKEN_RESOURCE,
} from './blob-azure'
export {
	GoogleBlobError,
	GoogleBlobStore,
	type GoogleBlobStoreOptions,
	type GoogleStorageConnection,
	parseGoogleStorageConnection,
	WORKLOAD_IDENTITY_CREDENTIALS,
} from './blob-google'
export {
	S3BlobStore,
	type S3BlobStoreOpenOptions,
	type S3BlobStoreOptions,
	type S3ClientOptions,
	type S3ClientSource,
	storageClients,
} from './blob-s3'
export { openBlobStore, openFileObjectStore } from './blob-store'
export {
	CONNECTION_CAPACITY_MESSAGE,
	ConnectionCapacityError,
	type ConnectionCapacityWait,
	DEFAULT_CONNECTION_WAIT_MS,
	isConnectionCapacityError,
	TOO_MANY_CONNECTIONS,
	withConnectionCapacity,
} from './connection-capacity'
export { databaseCodeQuery } from './database-code'
export {
	decodeJob,
	type Job,
	PostgresJobConsumer,
	type PostgresJobConsumerOptions,
	PostgresJobQueue,
	type PostgresJobQueueOptions,
} from './job-queue-postgres'
export type { LiveTriggerFunction } from './live-trigger-names'
export { installLiveTriggers, type LiveTriggersOptions, type LiveTriggersResult, type LiveTriggersStep } from './live-triggers'
export type { DatabaseObject, DatabaseObjectKind } from './migration-classify'
export { rewritePlaceholders, type RewrittenSql } from './placeholders'
export { postgresFailureText } from './postgres-failure'
export {
	applyPostgresMigrations,
	definePostgresMigrationPlan,
	migrationChecksum,
	platformNodePostgresMigrationBundle,
	type PostgresApplicationMigrationSettings,
	type PostgresMigration,
	type PostgresMigrationBundle,
	PostgresMigrationError,
	postgresMigrationFilenames,
	postgresMigrationIdentity,
	type PostgresMigrationPlan,
	readPostgresMigrationBundle,
	type ReadPostgresMigrationBundleOptions,
} from './postgres-migrations'
export {
	definePostgresServiceMigrations,
	postgresMigrationResultMessage,
	type PostgresServiceMigrations,
	type PostgresServiceMigrationsConfig,
} from './service-postgres-migrations'
export { PostgresDatabase, PostgresStatement, type SqlBindValue } from './sql-postgres'
export {
	CONTAINER_CREDENTIALS_ORIGIN,
	type ContainerCredentialOptions,
	containerCredentials,
	CREDENTIAL_REFRESH_BEFORE_MS,
	CREDENTIAL_RETRY_MS,
	type CredentialProvider,
	credentialProvider,
	parseStorageConnection,
	type StorageConnection,
	StorageConnectionError,
	type StorageConnectionOptions,
	storageConnectionProblems,
	type StorageCredentials,
	type StorageCredentialSource,
} from './storage-connection'
export { type BackgroundTasks, type BackgroundTasksOptions, createBackgroundTasks } from './wait-until'
