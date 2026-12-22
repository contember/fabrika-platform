// The setup of an installation's PostgreSQL server on a managed database: a user and a database for each of the
// platform's services, on one server they share. The provider's setup task runs it on install and on every upgrade, as
// the server's administrator, before the services start.
//
// - **A database and a user for each.** IAM, Control and Operations each connect as a user of their own
//   (`fabrika_iam`, `fabrika_control`, `fabrika_operations`) that owns a database of the same name and can connect to
//   no other service's (`postgres` and `template1` keep PostgreSQL's default `CONNECT` for `PUBLIC`, and hold nothing),
//   so a misused Control reads none of IAM's tables (its users, sessions and keys) nor Operations'.
// - **The administrator is no superuser.** A managed service's administrator has `CREATEROLE` and `CREATEDB` alone. That
//   it may grant itself `SET` and `INHERIT` on a role it created, and so create a database that role owns and revoke
//   `PUBLIC`'s privileges on it, follows PostgreSQL 16's rules for `CREATEROLE`, and a test runs the setup as such a
//   user on a real PostgreSQL. No cloud's own administrator was checked against an account, which is why the setup's
//   checks assert the result.
//
// Every error starts with the provider's name (`cloud`), as the rest of its errors do, and holds no password.

import type { SQL } from 'bun'
import { scramVerifier } from './scram'

/** A platform service with a database and a user of its own. */
export type PlatformDatabaseService = 'iam' | 'control' | 'operations'
export const PLATFORM_DATABASE_SERVICES: readonly PlatformDatabaseService[] = ['iam', 'control', 'operations']

/** A service's user, and the database it owns: the same name. */
export function platformDatabaseRole(service: PlatformDatabaseService): string {
	return `fabrika_${service}`
}

/** A password of the platform's database: letters and digits alone, so it stands in a URL as it is. */
const PASSWORD = /^[A-Za-z0-9]{32,128}$/

/** `password` once checked, or an error that names `whose` it is and never the password. */
export function checkDatabasePassword(cloud: string, password: string, whose: string): string {
	if (!PASSWORD.test(password)) throw new Error(`${cloud}: ${whose} database password is not 32 to 128 letters and digits`)
	return password
}

/**
 * One step of the setup: a statement; a probe that decides between creating an object and bringing an existing one to
 * the same state; or a check, a probe that must answer no row, which fails the setup when the state it asserts is not
 * the database's. `label` names the object and never a password, so an error can carry it.
 */
export type DatabaseSetupStep =
	| { readonly kind: 'run'; readonly label: string; readonly statement: string }
	| {
		readonly kind: 'ensure'
		readonly label: string
		/** Answers a row when the object exists. */
		readonly probe: string
		readonly params: readonly string[]
		readonly create: string
		readonly update: string
	}
	| {
		readonly kind: 'check'
		readonly label: string
		/** Answers a row when the asserted state does not hold. */
		readonly probe: string
		readonly params: readonly string[]
	}

/**
 * The setup the administrator runs, connected to `postgres`. For each service:
 *
 * - its user, created or its password set to the given one, sent as a SCRAM-SHA-256 verifier so no server log or
 *   statement statistics hold the password (`scramVerifier`);
 * - the administrator's membership in it, with `SET` (PostgreSQL 16 and later create a database another role owns only
 *   for a role that may `SET ROLE` to it) and `INHERIT` (without it the administrator is not counted as the database's
 *   owner, so the `REVOKE` below would only warn and revoke nothing, and `ALTER DATABASE … OWNER` could not repair a
 *   drifted owner). The administrator is the operator's alone, so holding the services' privileges costs nothing;
 * - its database, owned by it;
 * - `CONNECT` and `TEMP` on that database taken from `PUBLIC`, so no other service connects to it;
 * - checks that the owner is the service's user and that `PUBLIC` holds neither, which hold whatever a cloud's own
 *   changes to PostgreSQL's ownership rules do.
 *
 * Idempotent, so install and every upgrade run it whole. Role and database names are this module's own; a password is
 * letters and digits alone, and only its verifier is sent.
 */
export function databaseSetupSteps(cloud: string, passwords: Readonly<Record<PlatformDatabaseService, string>>): readonly DatabaseSetupStep[] {
	return PLATFORM_DATABASE_SERVICES.flatMap((service): DatabaseSetupStep[] => {
		const role = platformDatabaseRole(service)
		const verifier = scramVerifier(checkDatabasePassword(cloud, passwords[service], `${service}'s`))
		return [
			{
				kind: 'ensure',
				label: `the user ${role}`,
				probe: 'SELECT 1 FROM pg_roles WHERE rolname = $1',
				params: [role],
				create: `CREATE ROLE "${role}" WITH LOGIN PASSWORD '${verifier}'`,
				update: `ALTER ROLE "${role}" WITH LOGIN PASSWORD '${verifier}'`,
			},
			{ kind: 'run', label: `the master's membership in ${role}`, statement: `GRANT "${role}" TO CURRENT_USER WITH SET TRUE, INHERIT TRUE` },
			{
				kind: 'ensure',
				label: `the database ${role}`,
				probe: 'SELECT 1 FROM pg_database WHERE datname = $1',
				params: [role],
				create: `CREATE DATABASE "${role}" OWNER "${role}"`,
				update: `ALTER DATABASE "${role}" OWNER TO "${role}"`,
			},
			{ kind: 'run', label: `the database ${role} closed to others`, statement: `REVOKE ALL ON DATABASE "${role}" FROM PUBLIC` },
			{
				kind: 'check',
				label: `the owner of the database ${role}`,
				probe: 'SELECT 1 FROM pg_database WHERE datname = $1 AND datdba IS DISTINCT FROM (SELECT oid FROM pg_roles WHERE rolname = $1)',
				params: [role],
			},
			{
				kind: 'check',
				label: `the database ${role} closed to PUBLIC`,
				probe:
					"SELECT 1 FROM pg_database WHERE datname = $1 AND (has_database_privilege('public', datname, 'CONNECT') OR has_database_privilege('public', datname, 'TEMP'))",
				params: [role],
			},
		]
	})
}

/** The connection the setup runs on: the administrator's, to `postgres`, one statement at a time and outside a transaction. */
export interface DatabaseSetupSession {
	/** How many rows `text` answers with `params` bound. */
	count(text: string, params: readonly string[]): Promise<number>
	/** Runs one statement that takes no parameter. */
	execute(statement: string): Promise<void>
}

/** A SQLSTATE: five digits or upper-case letters, a digit among them (`EPERM` is none), which never carry a statement's text. */
const SQLSTATE = /^(?=.*\d)[0-9A-Z]{5}$/

/** A driver's or a system's error code (`ERR_TLS_CERT_ALTNAME_INVALID`, `ENOENT`): a constant, never a message. */
const ERROR_CODE = /^[A-Z][A-Z0-9_]{2,63}$/

/**
 * Why a driver's call failed, as far as it can be printed: the SQLSTATE of a refused statement (Bun's PostgreSQL client
 * holds it in `errno`, others in `code`), else the code of a failed connection, or nothing.
 */
function failureCause(error: unknown): string {
	if (typeof error !== 'object' || error === null) return ''
	const values: unknown[] = ['errno', 'code'].map((field) => Reflect.get(error, field))
	for (const value of values) if (typeof value === 'string' && SQLSTATE.test(value)) return ` (SQLSTATE ${value})`
	for (const value of values) if (typeof value === 'string' && ERROR_CODE.test(value)) return ` (${value})`
	return ''
}

/**
 * Runs the setup's steps in order. A failing step is reported by its label and the error's code alone: a statement
 * carries a verifier, and a driver's error may quote it. The connection opens at the first step, so a failed one is
 * reported there. A check that answers a row fails the setup.
 */
export async function runDatabaseSetup(cloud: string, session: DatabaseSetupSession, steps: readonly DatabaseSetupStep[]): Promise<void> {
	for (const step of steps) {
		let held = true
		try {
			if (step.kind === 'run') await session.execute(step.statement)
			else if (step.kind === 'ensure') await session.execute((await session.count(step.probe, step.params)) > 0 ? step.update : step.create)
			else held = (await session.count(step.probe, step.params)) === 0
		} catch (error) {
			throw new Error(`${cloud}: the database setup failed at ${step.label}${failureCause(error)}`)
		}
		if (!held) throw new Error(`${cloud}: the database setup's check of ${step.label} does not hold`)
	}
}

/** The setup's session over a Bun PostgreSQL client: the administrator's, to `postgres`, outside a transaction. */
export function databaseSetupSession(sql: SQL): DatabaseSetupSession {
	return {
		async count(text, params) {
			const rows: unknown = await sql.unsafe(text, [...params])
			return Array.isArray(rows) ? rows.length : 0
		},
		async execute(statement) {
			await sql.unsafe(statement)
		},
	}
}
