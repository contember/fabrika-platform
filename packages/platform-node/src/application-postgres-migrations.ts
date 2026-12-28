import type { SqlDatabase } from '@fabrika/platform'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
	type ApplicationDatabaseRoles,
	dropPostgresRoles,
	type PostgresRoleProvisioningOptions,
	postgresRoleUrl,
	provisionPostgresRoles,
	withActiveRuntime,
} from './application-postgres-roles'
import { applicationDatabaseSchema, environmentRoleHashInput, environmentRoleNames, validateApplicationId } from './application-schema'
import type { LiveTriggersStep } from './live-triggers'
import { classifyMigrations, type DatabaseObject } from './migration-classify'
import {
	applyPostgresMigrations,
	definePostgresMigrationPlan,
	type PostgresMigration,
	PostgresMigrationError,
	type PostgresMigrationPlan,
	readPostgresMigrationBundle,
} from './postgres-migrations'
import { PostgresDatabase } from './sql-postgres'

/** The file-name contract the checker enforces (`db/migrations/`, `@fabrika/check`); timestamps keep worktrees apart. */
const APPLICATION_MIGRATION_NAME = /^\d{14}_[a-z0-9]+(?:_[a-z0-9]+)*\.sql$/

/** Migration identity of every application (ADR-0017): bundle `app`, ledger `app_<id>.fabrika_migrations`. */
export const APPLICATION_MIGRATION_BUNDLE = 'app'
export const APPLICATION_MIGRATION_LEDGER = 'fabrika_migrations'
/** Fails a migration that waits this long for a lock, so a blocked `ALTER` does not queue the live version's queries. */
export const DEFAULT_MIGRATION_LOCK_TIMEOUT_MS = 5_000
/** Bounds a statement such as a backfill or a non-concurrent index build, which holds its lock while it runs. */
export const DEFAULT_MIGRATION_STATEMENT_TIMEOUT_MS = 60_000
/** How long `migrate` waits for the application's migration lock: another container's migrations, or a stray holder. */
export const DEFAULT_MIGRATION_ADVISORY_LOCK_TIMEOUT_MS = 300_000

export interface PostgresApplicationMigrationsConfig {
	readonly appId: string
	/** The application's `db/migrations/` directory. */
	readonly directory: string
	readonly lockTimeoutMs?: number
	readonly statementTimeoutMs?: number
	readonly advisoryLockTimeoutMs?: number
	/**
	 * The framework's own tables (`fabrika_*`, `@fabrika/db/migrations`), applied as their own bundle before the
	 * application's, in the same ledger and under the same checksum rule.
	 */
	readonly framework?: { readonly bundle: string; readonly migrations: readonly PostgresMigration[] }
	/**
	 * The live triggers of the contract these migrations deploy with (`postgresLiveTriggers` of `@fabrika/db`), none for a
	 * contract without `realtime`. Absent, the ones in place stay.
	 */
	readonly liveTriggers?: LiveTriggersStep
	/**
	 * Names the roles after one environment (`environmentDatabaseRoles`) instead of the application: the platform's
	 * provisioning of an environment whose cluster other environments of the application may share (Cloudflare over
	 * Hyperdrive). The schema stays `app_<id>`, one per database. Absent, the application's own family (Zerops).
	 */
	readonly roleScope?: string
}

export interface PostgresApplicationMigrations {
	/** `app_<id>`: the application's schema, which the data layer sets as its `search_path`. */
	readonly schema: string
	readonly roles: ApplicationDatabaseRoles
	read(): PostgresMigration[]
	plan(migrations?: readonly PostgresMigration[]): PostgresMigrationPlan
	/**
	 * The manifest of the framework's and the application's migrations: the database objects they declare, which the
	 * catalog check admits at every start (`fabrika db codegen`) as the runner does before each commit.
	 */
	objects(migrations?: readonly PostgresMigration[]): DatabaseObject[]
	/** Applies the plan over `db` as whatever role it connects as, and grants no runtime role: the runner's own tests. */
	apply(db: SqlDatabase, migrations?: readonly PostgresMigration[]): Promise<string[]>
	/**
	 * What `fabrika db migrate` runs. With the provisioning credential it creates or checks the role family and the
	 * schema; then it applies the plan as the migration role and grants the runtime role. No migration runs as the
	 * provisioning credential, and a credential that cannot create roles is refused.
	 */
	migrate(provisioningUrl: string, migrations?: readonly PostgresMigration[], options?: PostgresMigrateOptions): Promise<string[]>
}

/** `migrate`'s options: the role provisioning's, and how a connection is opened (one each, `max: 1`, by default). */
export interface PostgresMigrateOptions extends PostgresRoleProvisioningOptions {
	/**
	 * Opens the provisioning connection and the migration role's, from their URLs. The Cloudflare deployer passes
	 * `provisioningConnector`'s, which refuses a provisioning URL without TLS and connects with its `sslmode`.
	 */
	readonly connect?: (url: string) => PostgresDatabase
	/**
	 * The runtime slot this provisioning writes for and grants first: `roles.runtime` (the default) or, for an environment,
	 * `roles.standby`. The other slot is granted the same, and its password and login are left as they are.
	 */
	readonly runtimeRole?: string
	/** Aborted, no further migration file starts and `migrate` throws the signal's reason; a file that has started finishes. */
	readonly signal?: AbortSignal
}

/** The first 48 bits of SHA-256(`fabrika-db:<appId>`), plus one: applications sharing a database do not serialize each other. */
export function applicationMigrationLockKey(appId: string): number {
	validateApplicationId(appId)
	return createHash('sha256').update(`fabrika-db:${appId}`, 'utf8').digest().readUIntBE(0, 6) + 1
}

/** The application's schema, its migration role (named like the schema) and its runtime role `run_<id>`. */
export function applicationDatabaseRoles(appId: string): ApplicationDatabaseRoles {
	const schema = applicationDatabaseSchema(appId)
	return { schema, migration: schema, runtime: `run_${schema.slice('app_'.length)}` }
}

/**
 * One environment's roles, for a cluster several environments of the application may share: Postgres roles belong to
 * the cluster, the schema to one database. The schema is still `app_<id>`; the migration role is `mig_<id>_<hash>`, and
 * the runtime role has two slots, `dml_<id>_<hash>` (`runtime`) and `dm2_<id>_<hash>` (`standby`), so a rotation of the
 * provisioning credential moves the Hyperdrive config from one to the other without a moment in which the config holds
 * a password its role lacks. The hash is the first 40 bits of SHA-256 over the application id and `scope`, the
 * environment's stable name (the Cloudflare deployer's `<name prefix><env>`). The id part is cut to 48 characters, so
 * the name stays within Postgres's 63 bytes; the hash covers the whole id. No prefix is an application family's (`app_`,
 * `run_`), and the hash has a fixed length, so no other application's or environment's name equals one.
 */
export function environmentDatabaseRoles(appId: string, scope: string): Required<ApplicationDatabaseRoles> {
	applicationDatabaseSchema(appId)
	if (scope === '' || scope.length > 255) throw new PostgresMigrationError('Invalid environment role scope: 1 to 255 characters')
	return environmentRoleNames(appId, createHash('sha256').update(environmentRoleHashInput(appId, scope), 'utf8').digest('hex'))
}

const rolesOf = (appId: string, roleScope: string | undefined): ApplicationDatabaseRoles =>
	roleScope === undefined ? applicationDatabaseRoles(appId) : environmentDatabaseRoles(appId, roleScope)

/** The runtime role's connection URL, derived from the provisioning credential the platform hands the application. */
export function applicationRuntimeUrl(provisioningUrl: string, appId: string): string {
	return postgresRoleUrl(provisioningUrl, applicationDatabaseRoles(appId).runtime)
}

/** An environment's runtime role's connection URL (`environmentDatabaseRoles`), derived from the provisioning credential. */
export function environmentRuntimeUrl(provisioningUrl: string, appId: string, roleScope: string): string {
	return postgresRoleUrl(provisioningUrl, environmentDatabaseRoles(appId, roleScope).runtime)
}

/**
 * Drops an application's schema and both of its roles (an environment's, given `roleScope`), as the provisioning
 * credential: for throwaway test databases.
 */
export async function dropApplicationDatabase(provisioningUrl: string, appId: string, roleScope?: string): Promise<void> {
	const admin = PostgresDatabase.connect(provisioningUrl, { max: 1 })
	try {
		await dropPostgresRoles(admin, rolesOf(appId, roleScope))
	} finally {
		await admin.close()
	}
}

/** An application's migration wrapper: its schema, ledger, lock and timeouts are derived, never configured. */
export function definePostgresApplicationMigrations(config: PostgresApplicationMigrationsConfig): PostgresApplicationMigrations {
	const roles = rolesOf(config.appId, config.roleScope)
	const { schema } = roles
	const lockKey = applicationMigrationLockKey(config.appId)
	const advisoryLockTimeoutMs = config.advisoryLockTimeoutMs ?? DEFAULT_MIGRATION_ADVISORY_LOCK_TIMEOUT_MS
	const read = (): PostgresMigration[] => {
		if (!existsSync(config.directory)) {
			throw new PostgresMigrationError(`No migrations directory at ${config.directory}; create the first migration with fabrika db new <slug>`)
		}
		const { migrations } = readPostgresMigrationBundle({ name: APPLICATION_MIGRATION_BUNDLE, directory: config.directory })
		return [...migrations]
	}
	const planWith = (migrations: readonly PostgresMigration[], runtime: ApplicationDatabaseRoles | undefined): PostgresMigrationPlan => {
		for (const migration of migrations) {
			if (!APPLICATION_MIGRATION_NAME.test(migration.name)) {
				throw new PostgresMigrationError(`Application migration ${migration.name} is not named YYYYMMDDHHMMSS_slug.sql`)
			}
		}
		return definePostgresMigrationPlan({
			ledgerTable: `${schema}.${APPLICATION_MIGRATION_LEDGER}`,
			lockKey,
			bundles: [
				...(config.framework === undefined ? [] : [{ name: config.framework.bundle, migrations: config.framework.migrations }]),
				{ name: APPLICATION_MIGRATION_BUNDLE, migrations },
			],
			application: {
				schema,
				lockTimeoutMs: config.lockTimeoutMs ?? DEFAULT_MIGRATION_LOCK_TIMEOUT_MS,
				statementTimeoutMs: config.statementTimeoutMs ?? DEFAULT_MIGRATION_STATEMENT_TIMEOUT_MS,
				...(config.framework === undefined ? {} : { frameworkBundle: config.framework.bundle }),
				...(config.liveTriggers === undefined ? {} : { liveTriggers: config.liveTriggers }),
				...(runtime === undefined ? {} : { runtimeRole: runtime.runtime, advisoryLockTimeoutMs }),
				...(runtime?.standby === undefined ? {} : { standbyRole: runtime.standby }),
			},
		})
	}
	const plan = (migrations: readonly PostgresMigration[] = read()): PostgresMigrationPlan => planWith(migrations, undefined)
	const objects = (migrations: readonly PostgresMigration[] = read()): DatabaseObject[] => {
		const framework = (config.framework?.migrations ?? []).map((migration) => ({ ...migration, framework: true }))
		return [...classifyMigrations([...framework, ...migrations], schema).objects]
	}
	const apply = async (db: SqlDatabase, migrations: readonly PostgresMigration[] = read()): Promise<string[]> =>
		applyPostgresMigrations(db, plan(migrations))
	const migrate = async (
		provisioningUrl: string,
		migrations: readonly PostgresMigration[] = read(),
		options: PostgresMigrateOptions = {},
	): Promise<string[]> => {
		const { connect = (url: string) => PostgresDatabase.connect(url, { max: 1 }), runtimeRole, signal, ...provisioning } = options
		const active = runtimeRole === undefined ? roles : withActiveRuntime(roles, runtimeRole)
		const planned = planWith(migrations, active)
		const migrationUrl = postgresRoleUrl(provisioningUrl, roles.migration)
		// One connection each: the advisory lock is session state.
		const admin = connect(provisioningUrl)
		try {
			await provisionPostgresRoles(admin, provisioningUrl, active, { key: lockKey, timeoutMs: advisoryLockTimeoutMs }, provisioning)
		} finally {
			await admin.close()
		}
		const owner = connect(migrationUrl)
		try {
			return await applyPostgresMigrations(owner, planned, signal === undefined ? {} : { signal })
		} finally {
			await owner.close()
		}
	}
	return { schema, roles, read, plan, objects, apply, migrate }
}
