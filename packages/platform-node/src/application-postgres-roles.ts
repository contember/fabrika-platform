import type { SqlDatabase } from '@fabrika/platform'
import { createHmac } from 'node:crypto'
import { acquireMigrationLock } from './application-postgres-grants'
import { RETIRE_ACTIVITY_WINDOW_MS } from './application-schema'
import { loginSuffix } from './managed-postgres'
import { PostgresMigrationError } from './postgres-migration-error'
import { scramVerifier } from './scram'

/** An application's schema and the two roles that reach it (ADR-0017). */
export interface ApplicationDatabaseRoles {
	/** `app_<id>`. */
	readonly schema: string
	/** Owns the schema and every object in it, so it is the only role that runs DDL there. Named like the schema. */
	readonly migration: string
	/** `run_<id>`: DML on the schema's tables except the migration ledger, and nothing else. */
	readonly runtime: string
	/**
	 * An environment's second runtime slot (`environmentDatabaseRoles`), granted as `runtime` is and logging in only while
	 * a rotation of the provisioning credential moves the pooler from one slot to the other. Absent for an application's
	 * family (Zerops), which has one runtime role.
	 */
	readonly standby?: string
}

/** The roles with `runtime` and `standby` swapped when `active` names the standby slot: the slot a provisioning writes for. */
export function withActiveRuntime(roles: ApplicationDatabaseRoles, active: string): ApplicationDatabaseRoles {
	if (active === roles.runtime) return roles
	if (roles.standby === undefined || active !== roles.standby) throw new PostgresMigrationError(`${active} is no runtime slot of ${roles.schema}`)
	return { ...roles, runtime: roles.standby, standby: roles.runtime }
}

/** The family as three names for an `IN (?, ?, ?)`: the runtime role stands in for an absent standby slot. */
const familyOf3 = (roles: ApplicationDatabaseRoles): readonly [string, string, string] => [
	roles.migration,
	roles.runtime,
	roles.standby ?? roles.runtime,
]

/** Every role of the family: the migration role, the runtime role and, for an environment, the standby slot. */
const familyOf = (roles: ApplicationDatabaseRoles): readonly string[] =>
	roles.standby === undefined ? [roles.migration, roles.runtime] : [roles.migration, roles.runtime, roles.standby]

/** `app_`/`run_`: an application's family (Zerops); `mig_`/`dml_`/`dm2_`: one environment's (`environmentDatabaseRoles`). */
const ROLE_NAME = /^(?:app|run|mig|dml|dm2)_[a-z0-9_]{1,59}$/

function validateRoles(roles: ApplicationDatabaseRoles): void {
	for (const name of [roles.schema, ...familyOf(roles)]) {
		if (!ROLE_NAME.test(name)) throw new PostgresMigrationError(`Invalid application database role or schema: ${name}`)
	}
}

export function provisioningCredential(provisioningUrl: string): { readonly url: URL; readonly password: string } {
	let url: URL
	try {
		url = new URL(provisioningUrl)
	} catch {
		throw new PostgresMigrationError('the provisioning credential is not a connection URL')
	}
	const password = decodeURIComponent(url.password)
	if (password === '') {
		throw new PostgresMigrationError("the provisioning credential has no password; the application's database roles derive theirs from it")
	}
	return { url, password }
}

/** HMAC-SHA-256 of the role's name under the provisioning password: whoever holds that credential derives it, so nothing stores it. */
function derivedPassword(provisioningPassword: string, role: string): string {
	return createHmac('sha256', provisioningPassword).update(`fabrika-db-role:${role}`, 'utf8').digest('base64url')
}

export { scramVerifier }

/**
 * The URL `role` connects with: the provisioning URL's host, database and options, the role's login (its name, and on a
 * service that routes by the login its `loginSuffix`) and its derived password.
 */
export function postgresRoleUrl(provisioningUrl: string, role: string): string {
	const { url, password } = provisioningCredential(provisioningUrl)
	url.username = `${role}${loginSuffix(url)}`
	url.password = derivedPassword(password, role)
	return url.toString()
}

/** What `provisionPostgresRoles` does beyond creating and checking the family. Without options it behaves as it always has. */
export interface PostgresRoleProvisioningOptions {
	/**
	 * The environment the schema belongs to, kept as the schema's comment (`environmentMarker`). Written when the schema
	 * is created, compared otherwise: a different marker is refused, and so is an existing schema without one when `first`
	 * says this is the environment's first provisioning, so a first deploy never adopts a schema another environment or
	 * tool created. An unmarked schema on a later provisioning is marked. Checked before either role is changed.
	 */
	readonly environment?: { readonly marker: string; readonly first: boolean }
	/**
	 * `reset` (the default) sets both roles' passwords to their derived values. `keep` leaves an existing runtime role's
	 * password as it is, for a caller that hands the password to a connection pooler (Hyperdrive) and has checked that the
	 * role logs in with it. A runtime role created here gets its derived password either way. The standby slot's password
	 * and login are never changed here: it may be the slot the pooler still uses (`retirePostgresStandby`).
	 */
	readonly runtimePassword?: 'reset' | 'keep'
	/**
	 * The pooler does not hold `roles.runtime` yet, and is written over it after this provisioning: the slot is marked as
	 * prepared (`isPreparedSlot`) in the transaction that lets it log in. Only a family with a standby slot has the mark.
	 */
	readonly prepared?: boolean
	/**
	 * The runtime slots the caller saw log in when it chose `roles.runtime`, before the migration lock. One that may not
	 * log in any more under the lock was cut off meanwhile: refused before any role is touched, because the pooler written
	 * over either slot would bring the environment back to its data.
	 */
	readonly sawLogin?: readonly string[]
}

/** A marker component: letters, digits, `.`, `_` and `-`, so the comment needs no quoting and reads unambiguously. */
const MARKER_PART = '[A-Za-z0-9][A-Za-z0-9._-]{0,62}'
/**
 * The installation component, a host name (the IAM issuer's on Cloudflare): the same characters, up to the 253 of a
 * DNS name. The whole marker stays within 381 characters, which a schema comment holds and the comparison reads whole.
 */
const INSTALLATION_PART = '[A-Za-z0-9][A-Za-z0-9._-]{0,252}'
const ENVIRONMENT_MARKER = new RegExp(`^(?:${INSTALLATION_PART}/)?${MARKER_PART}@${MARKER_PART}$`)

function validateEnvironmentMarker(marker: string): string {
	if (!ENVIRONMENT_MARKER.test(marker)) throw new PostgresMigrationError(`Invalid environment marker: ${marker}`)
	return marker
}

/** `<installation>/<app>@<environment>`, or `<app>@<environment>` without an installation: the comment on an environment's schema. */
export function environmentMarker(identity: { readonly installation?: string; readonly app: string; readonly environment: string }): string {
	return validateEnvironmentMarker(
		`${identity.installation === undefined ? '' : `${identity.installation}/`}${identity.app}@${identity.environment}`,
	)
}

function checkEnvironmentMarker(schema: string, found: string | null, expected: string, first: boolean): void {
	if (found === expected) return
	if (found === null) {
		if (!first) return
		throw new PostgresMigrationError(
			`schema ${schema} already exists without an environment marker, and this is the first provisioning of ${expected}: it was created by another environment or tool and is not adopted; drop it, or mark it with COMMENT ON SCHEMA ${schema} IS '${expected}' if it is this environment's`,
		)
	}
	throw new PostgresMigrationError(
		`schema ${schema} belongs to ${
			JSON.stringify(found)
		}, not to ${expected}: two environments on one database would share it; give this environment its own database`,
	)
}

const sqlLiteral = (value: string): string => `'${value.replaceAll("'", "''")}'`

interface SchemaRow {
	readonly owner: string
	readonly marker: string | null
}

/** Whether a role of the family may log in, and its comment (a runtime slot's `fabrika-pooler-since` record or `fabrika-prepared` mark). */
export interface FamilyRoleState {
	readonly login: boolean
	readonly note: string | null
}

/** What `inspectSchemaAndRoles` read: the schema, and each role of the family that exists. */
export interface SchemaAndRoles {
	readonly schema: SchemaRow | null
	readonly migration: FamilyRoleState | null
	readonly runtime: FamilyRoleState | null
	/** Null also for a family without a standby slot. */
	readonly standby: FamilyRoleState | null
}

/**
 * What a provisioning reads before it writes anything, over the provisioning credential's session (its `search_path`
 * already `pg_catalog`): the schema with its owner and marker, the marker checked against the environment's, and, for an
 * environment's own roles, that no role is used in another database of the cluster and that the provisioning role may
 * administer every one that exists. Answers which roles exist and which may log in. Writes nothing, so a caller may run
 * it before it decides to write.
 */
export async function inspectSchemaAndRoles(
	admin: SqlDatabase,
	roles: ApplicationDatabaseRoles,
	environment: PostgresRoleProvisioningOptions['environment'],
): Promise<SchemaAndRoles> {
	validateRoles(roles)
	const marker = environment === undefined ? undefined : validateEnvironmentMarker(environment.marker)
	await verifyServerVersion(admin)
	const schema = await admin.prepare(
		"SELECT pg_get_userbyid(nspowner) AS owner, obj_description(oid, 'pg_namespace') AS marker FROM pg_namespace WHERE nspname = ?",
	).bind(roles.schema).first<SchemaRow>()
	if (schema !== null && marker !== undefined && environment !== undefined) {
		checkEnvironmentMarker(roles.schema, schema.marker, marker, environment.first)
	}
	if (environment !== undefined) {
		await verifyOneDatabase(admin, roles)
		await verifyAdministered(admin, roles)
	}
	const { results } = await admin.prepare(
		"SELECT rolname, rolcanlogin, shobj_description(oid, 'pg_authid') AS note FROM pg_roles WHERE rolname IN (?, ?, ?)",
	).bind(...familyOf3(roles)).all<{ rolname: string; rolcanlogin: boolean; note: string | null }>()
	const state = (name: string | undefined): FamilyRoleState | null => {
		const row = results.find((role) => role.rolname === name)
		return row === undefined ? null : { login: row.rolcanlogin, note: row.note }
	}
	return { schema, migration: state(roles.migration), runtime: state(roles.runtime), standby: state(roles.standby) }
}

/** The oldest Postgres the provisioning supports: the family's checks read `pg_parameter_acl`, which 15 added. */
export const MIN_POSTGRES_VERSION_NUM = 150000

/** Refuses a server older than `MIN_POSTGRES_VERSION_NUM`, before anything is written, naming the version it needs. */
async function verifyServerVersion(admin: SqlDatabase): Promise<void> {
	const row = await admin.prepare("SELECT current_setting('server_version_num')::int4 AS version, current_setting('server_version') AS name").first<
		{ version: number; name: string }
	>()
	if (row !== null && row.version >= MIN_POSTGRES_VERSION_NUM) return
	throw new PostgresMigrationError(
		`the database server runs Postgres ${
			row?.name ?? 'of an unknown version'
		}; the application's database roles need Postgres 15 or later. Nothing was changed`,
	)
}

/**
 * Postgres 16 lets a CREATEROLE role alter only the roles it holds ADMIN on, which it gets for the roles it creates.
 * A provisioning credential of another role than the one that created the environment's roles (a rotation to a new
 * user) is refused here, before anything is written, naming the grant that lets it take them over. Before 16 a
 * CREATEROLE role alters every role that is not a superuser and is granted ADMIN on none it creates, so there the check
 * would refuse the environment's own roles: it runs from 16 on only.
 */
async function verifyAdministered(admin: SqlDatabase, roles: ApplicationDatabaseRoles): Promise<void> {
	const { results } = await admin.prepare(`
		SELECT rolname FROM pg_roles
			WHERE current_setting('server_version_num')::int4 >= 160000
				AND rolname IN (?, ?, ?) AND NOT pg_has_role(current_user, oid, 'MEMBER WITH ADMIN OPTION')
			ORDER BY 1`).bind(...familyOf3(roles)).all<{ rolname: string }>()
	if (results.length === 0) return
	const names = results.map((role) => role.rolname).join(', ')
	throw new PostgresMigrationError(
		`the provisioning credential's role holds no ADMIN option on the environment's database roles ${names}, so it cannot change them: another role created them. Nothing was changed. Grant them to it first, as the role that created them or a superuser: GRANT ${names} TO <provisioning role> WITH ADMIN OPTION`,
	)
}

/**
 * Postgres roles belong to the cluster, an environment's schema to one database. An environment's roles are its own
 * (`environmentDatabaseRoles`), so they own nothing and hold no privilege in any other database: when they do, another
 * environment of the same name and application (another installation with the same name prefix) uses them in that
 * database, or this environment moved to another database. Sharing them would hand one environment's deploy the other's
 * password and DML, so the provisioning stops before it changes either role. `pg_shdepend` records every owner and
 * grantee of an object in any database of the cluster; a database a role owns is recorded as a shared object.
 */
async function verifyOneDatabase(admin: SqlDatabase, roles: ApplicationDatabaseRoles): Promise<void> {
	const { results } = await admin.prepare(`
		SELECT DISTINCT r.rolname AS role, quote_ident(d.datname) AS database
			FROM pg_shdepend s
			JOIN pg_roles r ON r.oid = s.refobjid
			JOIN pg_database d ON d.oid = CASE WHEN s.dbid = 0 AND s.classid = 'pg_database'::regclass THEN s.objid ELSE s.dbid END
			WHERE s.refclassid = 'pg_authid'::regclass AND r.rolname IN (?, ?, ?) AND d.datname <> current_database()
			ORDER BY 1, 2`).bind(...familyOf3(roles)).all<{ role: string; database: string }>()
	if (results.length === 0) return
	const held = results.map((row) => `${row.role} in database ${row.database}`).join(', ')
	throw new PostgresMigrationError(
		`the database roles of this environment are used in another database of the cluster (${held}): another environment of the same name uses them there, or this environment moved databases. Roles are the cluster's and an environment's are never shared across databases, so nothing was changed; remove that environment's schema and roles from the other database, or deploy this environment under another name`,
	)
}

interface ProvisioningRole {
	readonly rolname: string
	readonly rolsuper: boolean
	readonly rolcreaterole: boolean
}

interface RoleReach {
	readonly rolname: string
	readonly attributes: string | null
	readonly memberships: string | null
	readonly creates_schemas: boolean
	readonly creates_in: string | null
}

/**
 * Creates the role family and the schema when absent, resets both roles' passwords to their derived values, and refuses
 * a family that holds more than it should. Runs over one connection of the provisioning credential, under the
 * application's migration lock, so two containers starting together do not race on the same catalog rows.
 */
export async function provisionPostgresRoles(
	admin: SqlDatabase,
	provisioningUrl: string,
	roles: ApplicationDatabaseRoles,
	lock: { readonly key: number; readonly timeoutMs: number },
	options: PostgresRoleProvisioningOptions = {},
): Promise<void> {
	validateRoles(roles)
	const marker = options.environment === undefined ? undefined : validateEnvironmentMarker(options.environment.marker)
	const { password } = provisioningCredential(provisioningUrl)
	// A dedicated session: nothing an application created can shadow a catalog function here.
	await admin.prepare('SET search_path TO pg_catalog, pg_temp').run()
	await acquireMigrationLock(admin, lock.key, lock.timeoutMs, roles.schema)
	try {
		const self = await admin.prepare('SELECT rolname, rolsuper, rolcreaterole FROM pg_roles WHERE rolname = current_user').first<ProvisioningRole>()
		if (self === null || (!self.rolsuper && !self.rolcreaterole)) {
			throw new PostgresMigrationError(
				`the provisioning credential connects as ${
					self?.rolname ?? 'an unknown role'
				}, which is neither a superuser nor holds CREATEROLE, so it cannot create the application's database roles ${roles.migration} and ${roles.runtime}; nothing runs as the provisioning credential instead`,
			)
		}
		// Before any role is touched: a foreign schema or a role another database uses is refused, and nothing changes.
		const { schema, runtime, standby } = await inspectSchemaAndRoles(admin, roles, options.environment)
		const loggingIn = [
			...(runtime?.login === true ? [roles.runtime] : []),
			...(standby?.login === true && roles.standby !== undefined ? [roles.standby] : []),
		]
		const cutOff = (options.sawLogin ?? []).filter((slot) => !loggingIn.includes(slot))
		if (cutOff.length > 0) {
			throw new PostgresMigrationError(
				`${
					cutOff.join(' and ')
				} could log in when this provisioning started and may not any more: the login was disabled meanwhile, so nothing was changed`,
			)
		}
		const database = await admin.prepare('SELECT quote_ident(current_database()) AS name').first<{ name: string }>()
		if (database === null) throw new PostgresMigrationError('the provisioning session names no current database')
		// The runtime slot first and the migration role last: a provisioning interrupted after it set a rotated runtime
		// slot's password leaves that slot logging in with the new credential, which the retried deploy then finds current.
		const order = roles.standby === undefined ? [roles.runtime, roles.migration] : [roles.runtime, roles.standby, roles.migration]
		for (const role of order) {
			const exists = await admin.prepare('SELECT true AS present FROM pg_roles WHERE rolname = ?').bind(role).first()
			// The slot the pooler stays on, which the caller saw log in: `LOGIN` here would undo an operator who disabled it since.
			const keeps = exists !== null && role === roles.runtime && options.runtimePassword === 'keep'
			// Defaults are NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS; `verifyRoles` holds an existing role to them.
			if (role === roles.standby) {
				// Created without a password and unable to log in, so it is granted as the runtime role is from the start.
				if (exists === null) await admin.prepare(`CREATE ROLE ${role} NOLOGIN NOINHERIT`).run()
				// The pooler is written over `roles.runtime` after this: a record of an earlier move to the other slot no longer
				// says where the pooler is (`retirePostgresStandby`), so it goes before the write that could make it wrong.
				else await admin.prepare(`COMMENT ON ROLE ${role} IS NULL`).run()
			} else if (!keeps || options.prepared === true) {
				const login = `LOGIN PASSWORD '${scramVerifier(derivedPassword(password, role))}'`
				const written = keeps ? [] : [admin.prepare(exists === null ? `CREATE ROLE ${role} NOINHERIT ${login}` : `ALTER ROLE ${role} WITH ${login}`)]
				// The runtime slot the pooler moves to: no record of an earlier move vouches for it (`retirePostgresStandby`), and the
				// mark says the pooler is not on it yet. In one transaction with the password: a retry finds the slot logging in and
				// keeps it, so a crash between the two would lose the mark.
				const note = options.prepared === true ? `'${PREPARED_SLOT}'` : 'NULL'
				await admin.batch(
					role === roles.runtime && roles.standby !== undefined ? [...written, admin.prepare(`COMMENT ON ROLE ${role} IS ${note}`)] : written,
				)
			}
			// A role may set its own session defaults, for every database (`ALTER ROLE CURRENT_USER SET …`) or for this one
			// (`… IN DATABASE`), which overrides the first; each deploy starts it clean of both. A runtime slot's one default
			// is its schema: through Hyperdrive, which documents no startup parameters, the role's default is the only
			// search_path the data layer gets. Resets and set run in one transaction, so no session starts in between without it.
			const reset = [admin.prepare(`ALTER ROLE ${role} RESET ALL`), admin.prepare(`ALTER ROLE ${role} IN DATABASE ${database.name} RESET ALL`)]
			await admin.batch(role === roles.migration ? reset : [...reset, admin.prepare(`ALTER ROLE ${role} SET search_path TO ${roles.schema}`)])
		}
		// A CREATEROLE role holds only ADMIN on a role it created; creating a schema for it needs SET (Postgres 16).
		if (!self.rolsuper) await admin.prepare(`GRANT ${roles.migration} TO CURRENT_USER`).run()
		// The marker is written by the schema's owner, in the transaction that creates the schema: a crash between the two
		// would leave an unmarked schema that the environment's own retried first provisioning then refuses.
		const writeMarker = marker === undefined
			? []
			: [admin.prepare(`SET LOCAL ROLE ${roles.migration}`), admin.prepare(`COMMENT ON SCHEMA ${roles.schema} IS ${sqlLiteral(marker)}`)]
		if (schema === null) {
			await admin.batch([admin.prepare(`CREATE SCHEMA ${roles.schema} AUTHORIZATION ${roles.migration}`), ...writeMarker])
		} else if (schema.owner !== roles.migration) {
			throw new PostgresMigrationError(
				`schema ${roles.schema} is owned by ${schema.owner}, not by its migration role ${roles.migration}: it predates the application's database roles and is not adopted; drop it to start over, or make ${roles.migration} the owner of the schema and of every object in it`,
			)
		} else if (writeMarker.length > 0 && schema.marker === null) {
			// An environment that deployed before markers existed (not its first provisioning, `checkEnvironmentMarker`) claims its schema.
			await admin.batch(writeMarker)
		}
		await verifyRoles(admin, roles)
		await verifyForeignReach(admin, roles)
	} finally {
		await admin.prepare(`SELECT pg_advisory_unlock(${lock.key})`).run()
	}
}

/**
 * The comment a runtime slot carries from the deploy that saw the pooler on it while the other slot still logged in:
 * `fabrika-pooler-since:<ms>`, the database's clock in milliseconds since the epoch. It is the durable evidence
 * `retirePostgresStandby` waits on; a slot that logs in alone, or the one a rotation moves to, carries none.
 */
const POOLER_SINCE = /^fabrika-pooler-since:(\d{1,16})$/
/** Whether a runtime slot's comment is the record that the pooler moved to it (`POOLER_SINCE`). */
export const carriesPoolerRecord = (note: string | null): boolean => POOLER_SINCE.test(note ?? '')
/**
 * The comment a runtime slot carries from the deploy that gave it the current credential's password until a deploy records
 * the pooler on it (`fabrika-pooler-since`, or no comment once it logs in alone) or writes the pooler over the other slot.
 * On a slot the pooler does not hold, it says that a rotation prepared the slot and did not finish: the pooler still
 * holds the other one, with the credential before the rotation.
 */
const PREPARED_SLOT = 'fabrika-prepared'
/** Whether a runtime slot's comment says that a rotation prepared it for the pooler (`PREPARED_SLOT`). */
export const isPreparedSlot = (note: string | null): boolean => note === PREPARED_SLOT
const poolerSince = (ms: number): string => `'fabrika-pooler-since:${Math.floor(ms)}'`

/** What `retirePostgresStandby` found, and did. */
export type StandbyRetirement =
	/** The standby slot does not exist or may not log in: nothing to retire (a password it kept is removed). */
	| { readonly state: 'none' }
	/** The standby slot no longer logs in and has no password. */
	| { readonly state: 'retired'; readonly role: string }
	/**
	 * The standby slot still logs in, because the evidence that no edge of the pooler uses it is not there yet:
	 * - `recorded`: this deploy moved the pooler to `roles.runtime`, or no earlier deploy recorded it there; recorded now,
	 *   and a deploy at `retireAt` (the database's clock, ms since the epoch) or later may retire it.
	 * - `unrecorded`: no record says where the pooler is, and the caller asked to retire only on one (`record: false`).
	 * - `recent`: the pooler has held `roles.runtime` for less than the wait, `remainingMs` more to go, until `retireAt`.
	 * - `sessions`: `sessions` sessions of the standby slot are not idle, or started or changed state within the last
	 *   `RETIRE_ACTIVITY_WINDOW_MS`, so something still uses the old credential. Whoever holds that credential can keep
	 *   one busy and hold the retirement off for as long as they like: after a leak, retire the slot by hand.
	 */
	| { readonly state: 'waiting'; readonly role: string; readonly reason: 'recorded'; readonly afterMs: number; readonly retireAt: number }
	| { readonly state: 'waiting'; readonly role: string; readonly reason: 'unrecorded' }
	| { readonly state: 'waiting'; readonly role: string; readonly reason: 'recent'; readonly remainingMs: number; readonly retireAt: number }
	| { readonly state: 'waiting'; readonly role: string; readonly reason: 'sessions'; readonly sessions: number }

export { RETIRE_ACTIVITY_WINDOW_MS }

/**
 * Ends the standby slot's login once the pooler has served `roles.runtime` long enough: `NOLOGIN` and no password, so a
 * later `LOGIN` alone does not revive the credential it had. Sessions it already holds run on; Postgres ends none.
 *
 * Never in the deploy that moved the pooler (`moved`): that deploy, or the first later one that finds the standby still
 * logging in without a record, writes `fabrika-pooler-since` on `roles.runtime` (and clears any on the standby). A
 * later deploy retires the standby only when that record is at least `retireAfterMs` old by the database's clock, and
 * when no session of the standby is busy or was active within `RETIRE_ACTIVITY_WINDOW_MS`, whenever it started
 * (`pg_stat_activity`; a provisioning role that is not a superuser and holds no `pg_read_all_stats` sees no other
 * role's `backend_start`, so there the wait alone decides). The retirement clears both slots' records, so a record
 * never outlives the move it was written for. With `record: false` it only retires on a record that qualifies and
 * writes none, for a caller that has not written the pooler yet. A standby that may not log in but kept a password (one
 * set `NOLOGIN` by hand) loses the password, so `LOGIN` alone cannot revive it either.
 */
export async function retirePostgresStandby(
	admin: SqlDatabase,
	roles: ApplicationDatabaseRoles,
	lock: { readonly key: number; readonly timeoutMs: number },
	options: { readonly moved: boolean; readonly retireAfterMs: number; readonly record?: boolean; readonly activityWindowMs?: number },
): Promise<StandbyRetirement> {
	validateRoles(roles)
	const standby = roles.standby
	if (standby === undefined) return { state: 'none' }
	await admin.prepare('SET search_path TO pg_catalog, pg_temp').run()
	await acquireMigrationLock(admin, lock.key, lock.timeoutMs, roles.schema)
	try {
		const { results } = await admin.prepare(`
			SELECT rolname, rolcanlogin, shobj_description(oid, 'pg_authid') AS note, (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS now
				FROM pg_roles WHERE rolname IN (?, ?)`).bind(roles.runtime, standby).all<
			{ rolname: string; rolcanlogin: boolean; note: string | null; now: number }
		>()
		const active = results.find((row) => row.rolname === roles.runtime)
		const other = results.find((row) => row.rolname === standby)
		if (active === undefined) throw new PostgresMigrationError(`the runtime role ${roles.runtime} does not exist`)
		if (other === undefined || !other.rolcanlogin) {
			if (options.record === false) return { state: 'none' }
			// Nothing waits: a record left by a retirement done by hand would otherwise vouch for a later move, and a password
			// the standby kept (set `NOLOGIN` by hand, as cutting an environment off its data does) would revive with `LOGIN`.
			const cleanup = [
				...(active.note === null ? [] : [admin.prepare(`COMMENT ON ROLE ${roles.runtime} IS NULL`)]),
				...(other === undefined ? [] : [admin.prepare(`ALTER ROLE ${standby} PASSWORD NULL`)]),
			]
			if (cleanup.length > 0) await admin.batch(cleanup)
			return { state: 'none' }
		}
		const since = POOLER_SINCE.exec(active.note ?? '')?.[1]
		if (options.record === false && (options.moved || since === undefined)) return { state: 'waiting', role: standby, reason: 'unrecorded' }
		if (options.moved || since === undefined) {
			await admin.batch([
				admin.prepare(`COMMENT ON ROLE ${roles.runtime} IS ${poolerSince(active.now)}`),
				...(other.note === null ? [] : [admin.prepare(`COMMENT ON ROLE ${standby} IS NULL`)]),
			])
			const at = Math.floor(active.now)
			return { state: 'waiting', role: standby, reason: 'recorded', afterMs: options.retireAfterMs, retireAt: at + options.retireAfterMs }
		}
		const recordedAt = Number(since)
		const retireAt = recordedAt + options.retireAfterMs
		const remainingMs = retireAt - active.now
		if (remainingMs > 0) return { state: 'waiting', role: standby, reason: 'recent', remainingMs, retireAt }
		// Every session of the standby counts, whenever it started: an edge on the old config serves through connections it
		// opened before the move. `state` and `backend_start` are null where the provisioning role may not read them.
		const late = await admin.prepare(`
			SELECT count(*)::int AS sessions FROM pg_stat_activity
				WHERE usename = ?
					AND (state <> 'idle' OR greatest(backend_start, state_change) >= clock_timestamp() - make_interval(secs => ?::float8 / 1000))`)
			.bind(standby, options.activityWindowMs ?? RETIRE_ACTIVITY_WINDOW_MS).first<{ sessions: number }>()
		const sessions = late?.sessions ?? 0
		if (sessions > 0) return { state: 'waiting', role: standby, reason: 'sessions', sessions }
		await admin.batch([
			admin.prepare(`ALTER ROLE ${standby} WITH NOLOGIN PASSWORD NULL`),
			admin.prepare(`COMMENT ON ROLE ${standby} IS NULL`),
			admin.prepare(`COMMENT ON ROLE ${roles.runtime} IS NULL`),
		])
		return { state: 'retired', role: standby }
	} finally {
		await admin.prepare(`SELECT pg_advisory_unlock(${lock.key})`).run()
	}
}

/** Fails closed on any reach beyond the family's: a widened attribute, a membership, or CREATE outside the migration role's schema. */
async function verifyRoles(admin: SqlDatabase, roles: ApplicationDatabaseRoles): Promise<void> {
	const { results } = await admin.prepare(`SELECT r.rolname,
			concat_ws(', ',
				CASE WHEN r.rolsuper THEN 'SUPERUSER' END, CASE WHEN r.rolcreaterole THEN 'CREATEROLE' END,
				CASE WHEN r.rolcreatedb THEN 'CREATEDB' END, CASE WHEN r.rolreplication THEN 'REPLICATION' END,
				CASE WHEN r.rolbypassrls THEN 'BYPASSRLS' END) AS attributes,
			(SELECT string_agg(pg_get_userbyid(m.roleid), ', ' ORDER BY pg_get_userbyid(m.roleid)) FROM pg_auth_members m WHERE m.member = r.oid) AS memberships,
			has_database_privilege(r.oid, current_database(), 'CREATE') AS creates_schemas,
			(SELECT string_agg(n.nspname, ', ' ORDER BY n.nspname) FROM pg_namespace n WHERE has_schema_privilege(r.oid, n.oid, 'CREATE')) AS creates_in
		FROM pg_roles r WHERE r.rolname IN (?, ?, ?)`).bind(...familyOf3(roles)).all<RoleReach>()
	const problems: string[] = []
	for (const role of results) {
		const subject = `the database role ${role.rolname}`
		if (role.attributes !== null && role.attributes !== '') problems.push(`${subject} holds ${role.attributes}`)
		if (role.memberships !== null) problems.push(`${subject} is a member of ${role.memberships}`)
		if (role.creates_schemas) problems.push(`${subject} may create schemas in the database`)
		const allowed = role.rolname === roles.migration ? roles.schema : null
		if (role.creates_in !== allowed) {
			problems.push(`${subject} may create objects in ${role.creates_in ?? 'no schema'} (allowed: ${allowed ?? 'none'})`)
		}
	}
	const family = familyOf(roles)
	if (results.length !== family.length) problems.push(`the database roles ${family.join(', ')} do not all exist`)
	if (problems.length > 0) {
		throw new PostgresMigrationError(
			`${problems.join('; ')}; the deploy stops until it is undone, because these roles bound what the application's SQL may do (ADR-0017)`,
		)
	}
}

interface ForeignGrant {
	readonly role: string
	readonly object: string
	readonly privileges: string
}

/**
 * Fails closed on any reach of the family into the rest of the database: a privilege either role was granted, or
 * ownership it holds, on a schema, relation, column, routine, type, the database, a large object or a parameter outside
 * its schema; and a SECURITY DEFINER routine either may call, which would run as its owner. PUBLIC's own defaults
 * (CONNECT, TEMP, EXECUTE on built-ins) are not grants to the roles; a large object a role created itself is its own.
 */
async function verifyForeignReach(admin: SqlDatabase, roles: ApplicationDatabaseRoles): Promise<void> {
	const { results } = await admin.prepare(`
		WITH family AS (SELECT oid, rolname FROM pg_roles WHERE rolname IN (?, ?, ?)),
			own AS (SELECT oid FROM pg_namespace WHERE nspname = ?),
			objects (rank, object, owner, acl) AS (
				SELECT 1, 'schema ' || quote_ident(nspname), nspowner, nspacl FROM pg_namespace WHERE oid NOT IN (SELECT oid FROM own)
				UNION ALL SELECT 2, CASE relkind WHEN 'S' THEN 'sequence ' WHEN 'v' THEN 'view ' WHEN 'm' THEN 'materialized view ' ELSE 'table ' END
					|| relnamespace::regnamespace || '.' || quote_ident(relname), relowner, relacl
					FROM pg_class WHERE relnamespace NOT IN (SELECT oid FROM own) AND relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
				UNION ALL SELECT 3, 'column ' || c.relnamespace::regnamespace || '.' || quote_ident(c.relname) || '.' || quote_ident(a.attname), c.relowner, a.attacl
					FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid WHERE a.attacl IS NOT NULL AND c.relnamespace NOT IN (SELECT oid FROM own)
				UNION ALL SELECT 4, 'function ' || oid::regprocedure, proowner, proacl FROM pg_proc WHERE pronamespace NOT IN (SELECT oid FROM own)
				UNION ALL SELECT 5, 'type ' || oid::regtype, typowner, typacl FROM pg_type WHERE typnamespace NOT IN (SELECT oid FROM own)
				UNION ALL SELECT 6, 'database ' || quote_ident(datname), datdba, datacl FROM pg_database WHERE datname = current_database()
				UNION ALL SELECT 7, 'large object ' || oid, lomowner, lomacl FROM pg_largeobject_metadata
				UNION ALL SELECT 8, 'parameter ' || parname, NULL, paracl FROM pg_parameter_acl
			)
		SELECT f.rolname AS role, o.object, string_agg(DISTINCT a.privilege_type, ', ') AS privileges
			FROM objects o CROSS JOIN LATERAL aclexplode(o.acl) a JOIN family f ON f.oid = a.grantee
			WHERE o.owner IS DISTINCT FROM a.grantee
			GROUP BY f.rolname, o.rank, o.object
		UNION ALL
		SELECT f.rolname, o.object, 'OWNER' FROM objects o JOIN family f ON f.oid = o.owner WHERE o.rank NOT IN (6, 7)
		ORDER BY 1, 2`).bind(...familyOf3(roles), roles.schema).all<ForeignGrant>()
	const problems: string[] = []
	for (const role of familyOf(roles)) {
		const held = results.filter((grant) => grant.role === role).map((grant) => `${grant.object} (${grant.privileges})`)
		if (held.length > 0) problems.push(`the database role ${role} holds privileges outside its schema: ${held.join(', ')}`)
	}
	const { results: definers } = await admin.prepare(`
		SELECT p.oid::regprocedure::text AS routine, pg_get_userbyid(p.proowner) AS owner FROM pg_proc p
			WHERE p.prosecdef AND p.pronamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
				AND p.proowner NOT IN (SELECT oid FROM pg_roles WHERE rolname IN (?, ?, ?))
				AND EXISTS (SELECT 1 FROM pg_roles r WHERE r.rolname IN (?, ?, ?)
					AND has_schema_privilege(r.oid, p.pronamespace, 'USAGE') AND has_function_privilege(r.oid, p.oid, 'EXECUTE'))
			ORDER BY 1`).bind(...familyOf3(roles), ...familyOf3(roles)).all<{ routine: string; owner: string }>()
	for (const definer of definers) {
		problems.push(
			`the SECURITY DEFINER function ${definer.routine} runs as ${definer.owner} and the application's roles may call it; revoke EXECUTE on it from PUBLIC or drop it`,
		)
	}
	if (problems.length > 0) {
		throw new PostgresMigrationError(`${problems.join('; ')}; the deploy stops, because these roles bound what the application's SQL may do (ADR-0017)`)
	}
}

export const quotedIdentifier = (name: string): string => `"${name.replaceAll('"', '""')}"`

/**
 * Drops the schema and every role of the family: for throwaway test databases only. The schema is dropped as its owner, which a
 * CREATEROLE provisioning credential may become (`provisionPostgresRoles` granted it the migration role).
 */
export async function dropPostgresRoles(admin: SqlDatabase, roles: ApplicationDatabaseRoles): Promise<void> {
	validateRoles(roles)
	const schema = await admin.prepare('SELECT pg_catalog.pg_get_userbyid(nspowner) AS owner FROM pg_catalog.pg_namespace WHERE nspname = ?').bind(
		roles.schema,
	).first<{ owner: string }>()
	if (schema !== null) {
		await admin.batch([admin.prepare(`SET LOCAL ROLE ${quotedIdentifier(schema.owner)}`), admin.prepare(`DROP SCHEMA ${roles.schema} CASCADE`)])
	}
	// The migration role's default privileges (`normalizeDefaultPrivileges`) are objects of its own that block DROP ROLE.
	const migration = await admin.prepare('SELECT true AS present FROM pg_catalog.pg_roles WHERE rolname = ?').bind(roles.migration).first()
	if (migration !== null) {
		await admin.batch([admin.prepare(`SET LOCAL ROLE ${roles.migration}`), admin.prepare(`DROP OWNED BY ${roles.migration}`)])
	}
	await admin.prepare(`DROP ROLE IF EXISTS ${[...familyOf(roles)].reverse().join(', ')}`).run()
}
