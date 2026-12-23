// The application's database provisioned by the platform's own deployer (Cloudflare over Hyperdrive): the role family,
// the environment marker and the application's SQL migrations, read as data from a build bundle. No checkout code runs
// here and the provisioning URL never leaves this process. Nothing here logs; no error holds a URL or a password.

import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
	applicationDatabaseRoles,
	applicationMigrationLockKey,
	applicationRuntimeUrl,
	DEFAULT_MIGRATION_ADVISORY_LOCK_TIMEOUT_MS,
	definePostgresApplicationMigrations,
} from './application-postgres-migrations'
import { environmentMarker, setPostgresRuntimePassword } from './application-postgres-roles'
import { PostgresMigrationError } from './postgres-migration-error'
import type { PostgresMigration } from './postgres-migrations'
import { PostgresDatabase } from './sql-postgres'

/** Whose schema it is: rendered `<installation>/<app>@<environment>` as the schema's comment (`environmentMarker`). */
export interface ApplicationDatabaseEnvironment {
	readonly installation?: string
	readonly app: string
	readonly environment: string
}

/** What a connection pooler needs to reach the database as the runtime role. A credential: never log it. */
export interface ApplicationRuntimeCredential {
	readonly host: string
	readonly port: number
	readonly database: string
	readonly user: string
	readonly password: string
}

export interface ProvisionApplicationDatabaseInput {
	/** The operator's provisioning credential: a superuser's or a CREATEROLE role's connection URL. */
	readonly provisioningUrl: string
	readonly appId: string
	readonly environment: ApplicationDatabaseEnvironment
	/** The environment has never been provisioned: an existing schema without its marker is refused, not adopted. */
	readonly firstProvisioning: boolean
	/**
	 * The bundle's copy of the application's `db/migrations/`: `*.sql` regular files, read without following a link.
	 * An absent directory reads as no files, which the plan refuses: an application on Postgres has at least one.
	 */
	readonly migrationsDirectory: string
	/** The framework's own tables (`fabrika_*`), applied as their own bundle first, as `fabrika db migrate` does. */
	readonly framework?: { readonly bundle: string; readonly migrations: readonly PostgresMigration[] }
	/**
	 * `keep` leaves an existing runtime role's password as it is; the caller hands the derived one to the pooler and then
	 * calls `setApplicationRuntimePassword`, or not at all when `runtimePasswordCurrent` says it already holds.
	 */
	readonly runtimePassword: 'reset' | 'keep'
	readonly advisoryLockTimeoutMs?: number
}

export interface ProvisionedApplicationDatabase {
	/** `app_<id>`, which the runtime role's `search_path` names. */
	readonly schema: string
	/** `bundle/name` of every migration this run applied, in order. */
	readonly applied: readonly string[]
	/** The runtime role's derived credential: the one to hand the pooler. */
	readonly runtime: ApplicationRuntimeCredential
	/** Whether the runtime role logs in with `runtime.password` now. Always true after `reset` or a newly created role. */
	readonly runtimePasswordCurrent: boolean
}

/** Largest migration file read from a bundle. The bundle comes from an untrusted build; a migration is far smaller. */
const MAX_MIGRATION_BYTES = 4 * 1024 * 1024
const INVALID_PASSWORD = '28P01'

/**
 * Provisions the application's roles and schema for one environment and applies the bundle's migrations as the
 * migration role, through `definePostgresApplicationMigrations(…).migrate`. The schema carries the environment's marker.
 */
export async function provisionApplicationDatabase(input: ProvisionApplicationDatabaseInput): Promise<ProvisionedApplicationDatabase> {
	const migrations = definePostgresApplicationMigrations({
		appId: input.appId,
		directory: input.migrationsDirectory,
		...(input.framework === undefined ? {} : { framework: input.framework }),
		...(input.advisoryLockTimeoutMs === undefined ? {} : { advisoryLockTimeoutMs: input.advisoryLockTimeoutMs }),
	})
	const files = readApplicationMigrationFiles(input.migrationsDirectory)
	// Validates names and SQL before any connection is opened.
	migrations.plan(files)
	const applied = await migrations.migrate(input.provisioningUrl, files, {
		environment: { marker: environmentMarker(input.environment), first: input.firstProvisioning },
		runtimePassword: input.runtimePassword,
	})
	const runtimePasswordCurrent = input.runtimePassword === 'reset' || await runtimeLogsIn(input.provisioningUrl, input.appId)
	return { schema: migrations.schema, applied, runtime: applicationRuntimeCredential(input.provisioningUrl, input.appId), runtimePasswordCurrent }
}

/** Sets the runtime role's password to the derived one in `applicationRuntimeCredential`, under the migration lock. */
export async function setApplicationRuntimePassword(
	provisioningUrl: string,
	appId: string,
	options: { readonly advisoryLockTimeoutMs?: number } = {},
): Promise<void> {
	const admin = PostgresDatabase.connect(provisioningUrl, { max: 1 })
	try {
		await setPostgresRuntimePassword(admin, provisioningUrl, applicationDatabaseRoles(appId), {
			key: applicationMigrationLockKey(appId),
			timeoutMs: options.advisoryLockTimeoutMs ?? DEFAULT_MIGRATION_ADVISORY_LOCK_TIMEOUT_MS,
		})
	} finally {
		await admin.close()
	}
}

/** The runtime role's derived credential, split for a pooler's origin: `applicationRuntimeUrl`'s parts. */
export function applicationRuntimeCredential(provisioningUrl: string, appId: string): ApplicationRuntimeCredential {
	const url = new URL(applicationRuntimeUrl(provisioningUrl, appId))
	const database = decodeURIComponent(url.pathname.replace(/^\//, ''))
	if (database === '') throw new PostgresMigrationError('the provisioning credential names no database')
	return {
		host: url.hostname,
		port: url.port === '' ? 5432 : Number(url.port),
		database,
		user: decodeURIComponent(url.username),
		password: decodeURIComponent(url.password),
	}
}

/** One login as the runtime role with its derived password. A wrong password is `false`; any other failure throws. */
async function runtimeLogsIn(provisioningUrl: string, appId: string): Promise<boolean> {
	const runtime = PostgresDatabase.connect(applicationRuntimeUrl(provisioningUrl, appId), { max: 1 })
	try {
		await runtime.prepare('SELECT 1 AS one').first()
		return true
	} catch (error) {
		if (typeof error === 'object' && error !== null && Reflect.get(error, 'errno') === INVALID_PASSWORD) return false
		// The driver's error may quote the URL: only its absence of a password is reported.
		throw new PostgresMigrationError("the runtime role's login could not be checked: the connection failed")
	} finally {
		await runtime.close()
	}
}

/**
 * The `*.sql` files of a bundle directory, sorted, as data. The bundle comes from an untrusted build, so the directory
 * and each file must be what they claim: a link is refused, never followed, and so is anything but a regular file.
 */
export function readApplicationMigrationFiles(directory: string): PostgresMigration[] {
	const stats = lstatSync(directory, { throwIfNoEntry: false })
	if (stats === undefined) return []
	if (!stats.isDirectory()) throw new PostgresMigrationError('the bundle migrations path is not a directory')
	const migrations: PostgresMigration[] = []
	for (const name of readdirSync(directory).filter((file) => file.endsWith('.sql')).sort()) {
		let fd: number
		try {
			fd = openSync(join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW)
		} catch {
			throw new PostgresMigrationError(`bundle migration ${name} is not a regular file`)
		}
		try {
			const file = fstatSync(fd)
			if (!file.isFile()) throw new PostgresMigrationError(`bundle migration ${name} is not a regular file`)
			if (file.size > MAX_MIGRATION_BYTES) throw new PostgresMigrationError(`bundle migration ${name} is larger than ${MAX_MIGRATION_BYTES} bytes`)
			migrations.push({ name, sql: readFileSync(fd, 'utf8') })
		} finally {
			closeSync(fd)
		}
	}
	return migrations
}
