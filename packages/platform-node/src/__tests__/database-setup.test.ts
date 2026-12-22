// A user and a database for each platform service, which the setup creates, closes to the others and checks; what an
// upgrade changes; and that no error holds a password.

import { describe, expect, test } from 'bun:test'
import { type DatabaseSetupSession, databaseSetupSteps, type PlatformDatabaseService, runDatabaseSetup } from '../database-setup'

const PASSWORDS: Readonly<Record<PlatformDatabaseService, string>> = {
	iam: 'Iam0123456789abcdefghijABCDEFGHIJ',
	control: 'Control0123456789abcdefghijABCDE',
	operations: 'Operations0123456789abcdefghijAB',
}
const steps = () => databaseSetupSteps('cloud', PASSWORDS)

/**
 * A session that answers each existence probe from a set of existing names, each check (a probe with a condition) with
 * no row unless it names `failingCheck`, and records what ran.
 */
function fakeSession(
	existing: ReadonlySet<string>,
	options: { readonly failOn?: string; readonly failingCheck?: string } = {},
): { session: DatabaseSetupSession; ran: string[] } {
	const ran: string[] = []
	const session: DatabaseSetupSession = {
		count: async (text, params) => {
			if (text.includes(' AND ')) return options.failingCheck !== undefined && text.includes(options.failingCheck) ? 1 : 0
			return params.some((param) => existing.has(param)) ? 1 : 0
		},
		execute: async (statement) => {
			if (options.failOn !== undefined && statement.includes(options.failOn)) {
				throw Object.assign(new Error(`driver error quoting ${statement}`), { errno: '42501' })
			}
			ran.push(statement)
		},
	}
	return { session, ran }
}

describe("the services' users and databases", () => {
	test('a fresh server: each service gets a user, the master a membership in it, a database it owns, closed to everyone else', async () => {
		const { session, ran } = fakeSession(new Set())
		await runDatabaseSetup('cloud', session, steps())
		expect(ran[0]).toMatch(/^CREATE ROLE "fabrika_iam" WITH LOGIN PASSWORD 'SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+'$/)
		expect(ran.slice(1, 4)).toEqual([
			// INHERIT, or the master is not counted as the owner and the REVOKE would revoke nothing.
			'GRANT "fabrika_iam" TO CURRENT_USER WITH SET TRUE, INHERIT TRUE',
			'CREATE DATABASE "fabrika_iam" OWNER "fabrika_iam"',
			'REVOKE ALL ON DATABASE "fabrika_iam" FROM PUBLIC',
		])
		expect(ran).toHaveLength(12)
		for (const service of ['control', 'operations']) expect(ran).toContain(`CREATE DATABASE "fabrika_${service}" OWNER "fabrika_${service}"`)
		// No service's user is granted another's role or database.
		expect(ran.filter((statement) => statement.startsWith('GRANT')).every((statement) => statement.includes('TO CURRENT_USER'))).toBe(true)
		// The passwords themselves are never sent, only their verifiers.
		for (const password of Object.values(PASSWORDS)) expect(ran.join('\n')).not.toContain(password)
	})

	test('every database is checked for its owner and for PUBLIC holding neither CONNECT nor TEMP', () => {
		const checks = steps().filter((step) => step.kind === 'check')
		expect(checks.map((step) => step.label)).toEqual(
			['fabrika_iam', 'fabrika_control', 'fabrika_operations'].flatMap((
				role,
			) => [`the owner of the database ${role}`, `the database ${role} closed to PUBLIC`]),
		)
		const closed = checks.find((step) => step.label === 'the database fabrika_iam closed to PUBLIC')
		expect(closed?.kind === 'check' ? closed.probe : '').toContain("has_database_privilege('public', datname, 'CONNECT')")
		expect(closed?.kind === 'check' ? closed.probe : '').toContain("has_database_privilege('public', datname, 'TEMP')")
	})

	test('a check that does not hold fails the setup, naming it', async () => {
		const { session } = fakeSession(new Set(), { failingCheck: 'has_database_privilege' })
		await expect(runDatabaseSetup('cloud', session, steps())).rejects.toThrow(
			"cloud: the database setup's check of the database fabrika_iam closed to PUBLIC does not hold",
		)
	})

	test('an upgrade: what exists is brought to the same state, each password set to the given one', async () => {
		const { session, ran } = fakeSession(new Set(['fabrika_iam', 'fabrika_control', 'fabrika_operations']))
		await runDatabaseSetup('cloud', session, steps())
		expect(ran.some((statement) => statement.startsWith('CREATE'))).toBe(false)
		expect(ran).toContainEqual(expect.stringMatching(/^ALTER ROLE "fabrika_control" WITH LOGIN PASSWORD 'SCRAM-SHA-256\$/))
		expect(ran).toContain('ALTER DATABASE "fabrika_control" OWNER TO "fabrika_control"')
	})

	test('a failing step is named by its label and SQLSTATE, never by its statement', async () => {
		const { session } = fakeSession(new Set(), { failOn: 'CREATE ROLE "fabrika_control"' })
		const failure = await runDatabaseSetup('cloud', session, steps()).catch((error: unknown) => error)
		expect(failure).toBeInstanceOf(Error)
		expect(String(failure)).toContain('cloud: the database setup failed at the user fabrika_control (SQLSTATE 42501)')
		expect(String(failure)).not.toContain('SCRAM-SHA-256')
		expect(String(failure)).not.toContain(PASSWORDS.control)
	})

	test("a failed connection is named by the error's code; a code of another form, which may quote anything, is left out", async () => {
		const failing = (fields: object): DatabaseSetupSession => ({
			count: async () => Promise.reject(Object.assign(new Error('to postgres://fabrika_admin:secret@host'), fields)),
			execute: async () => {},
		})
		const cases: readonly (readonly [object, string])[] = [
			[{ code: 'ERR_TLS_CERT_ALTNAME_INVALID' }, ' (ERR_TLS_CERT_ALTNAME_INVALID)'],
			[{ errno: -2, code: 'ENOENT' }, ' (ENOENT)'],
			[{ errno: -1, code: 'EPERM' }, ' (EPERM)'],
			// The statement's SQLSTATE says more than the driver's own code beside it.
			[{ errno: '42501', code: 'ERR_POSTGRES_SERVER_ERROR' }, ' (SQLSTATE 42501)'],
			[{ code: 'postgres://fabrika_admin:secret@host' }, ''],
			[{}, ''],
		]
		for (const [fields, cause] of cases) {
			const failure = await runDatabaseSetup('cloud', failing(fields), steps()).catch((error: unknown) => error)
			expect(String(failure)).toBe(`Error: cloud: the database setup failed at the user fabrika_iam${cause}`)
		}
	})

	test('a password of another form is refused before any statement is built', () => {
		expect(() => databaseSetupSteps('cloud', { ...PASSWORDS, operations: "x'; DROP DATABASE fabrika_iam; --" })).toThrow(
			"cloud: operations's database password is not 32 to 128 letters and digits",
		)
	})
})
