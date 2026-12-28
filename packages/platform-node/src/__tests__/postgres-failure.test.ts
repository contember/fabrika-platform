// What a failed migration may say in a log (`postgresFailureText`): the names its author needs, and no row's value. The
// server's messages are those PostgreSQL 18 answers; `provision-database.postgres.test.ts` gets some from a server.

import { SQL } from 'bun'
import { describe, expect, test } from 'bun:test'
import { postgresFailureText } from '../postgres-failure'
import { PostgresMigrationError } from '../postgres-migration-error'

interface ServerAnswer {
	readonly errno: string
	readonly message: string
	readonly table?: string
	readonly column?: string
	readonly constraint?: string
}

const answered = ({ message, ...fields }: ServerAnswer): SQL.PostgresError =>
	new SQL.PostgresError(message, {
		// As Bun.SQL names them.
		code: fields.errno === '42601' ? 'ERR_POSTGRES_SYNTAX_ERROR' : 'ERR_POSTGRES_SERVER_ERROR',
		detail: 'Key (email)=(eva) is duplicated.',
		...fields,
	})

/** What the report says after the file's own part. */
const reported = (answer: ServerAnswer, sql: string): string | undefined =>
	postgresFailureText(new PostgresMigrationError('Postgres migration app/1_x.sql failed', { cause: answered(answer), sql }))
		?.slice('Postgres migration app/1_x.sql failed: '.length)

describe('what a failed migration says', () => {
	test("a row's value is cut from the message, whatever its SQLSTATE", () => {
		const casts: ReadonlyArray<readonly [ServerAnswer, string]> = [
			[{ errno: '22P02', message: 'invalid input syntax for type integer: "eva"' }, 'invalid input syntax for type integer: "…" (SQLSTATE 22P02)'],
			[{ errno: '42P01', message: 'relation "eva" does not exist' }, 'relation "…" does not exist (SQLSTATE 42P01)'],
			[{ errno: '42704', message: 'role "eva" does not exist' }, 'role "…" does not exist (SQLSTATE 42704)'],
			[{ errno: '42704', message: 'unrecognized configuration parameter "eva"' }, 'unrecognized configuration parameter "…" (SQLSTATE 42704)'],
			[{ errno: '3F000', message: 'schema "eva" does not exist' }, 'schema "…" does not exist (SQLSTATE 3F000)'],
			[{ errno: '42601', message: 'syntax error in tsquery: "eva novak"' }, 'syntax error in tsquery: "…" (SQLSTATE 42601)'],
			// Raised by the migration's own code under the state of a constraint: the server names none.
			[{ errno: '23505', message: 'the address "eva" is taken' }, 'the address "…" is taken (SQLSTATE 23505)'],
			// A value with quotes of its own, around words the migration says and around one it does not.
			[{ errno: '42601', message: 'syntax error in tsquery: "email "eva" person"' }, 'syntax error in tsquery: "…" (SQLSTATE 42601)'],
			[{ errno: '42601', message: 'syntax error in tsquery: ""eva""' }, 'syntax error in tsquery: "…" (SQLSTATE 42601)'],
			// A value of the server's own words, one of the migration's words in another order, and one without a word.
			[{ errno: '42P01', message: 'relation "key@foreign.on" does not exist' }, 'relation "…" does not exist (SQLSTATE 42P01)'],
			[{ errno: '42P01', message: 'relation "on" does not exist' }, 'relation "…" does not exist (SQLSTATE 42P01)'],
			[{ errno: '42P01', message: 'relation "email@person" does not exist' }, 'relation "…" does not exist (SQLSTATE 42P01)'],
			[{ errno: '42P01', message: 'relation "+-+" does not exist' }, 'relation "…" does not exist (SQLSTATE 42P01)'],
			[{ errno: '42P01', message: 'relation "" does not exist' }, 'relation "…" does not exist (SQLSTATE 42P01)'],
			// A message that opens a quote and does not close it.
			[{ errno: '42601', message: 'unterminated quoted string at or near "eva' }, 'unterminated quoted string at or near "…" (SQLSTATE 42601)'],
		]
		for (const [answer, text] of casts) expect(reported(answer, 'UPDATE person SET email = convert(email);')).toBe(text)
	})

	test('a name the migration says stays, in the words of the server', () => {
		const sql = 'ALTER TABLE App.Persons DROP COLUMN nick; GRANT SELECT ON persons TO reader;'
		for (
			const answer of [
				{ errno: '42P01', message: 'relation "app.persons" does not exist' },
				{ errno: '42703', message: 'column "nick" of relation "persons" does not exist' },
				{ errno: '42704', message: 'trigger "nick" for table "persons" does not exist' },
				{ errno: '42704', message: 'role "reader" does not exist' },
				{ errno: '42601', message: 'syntax error at or near "GRANT"' },
				{ errno: '42601', message: 'syntax error at or near ";"' },
				{ errno: '42601', message: 'syntax error at or near "TO reader"' },
				{ errno: '42704', message: 'operator class "nick" does not exist for access method "persons"' },
				{ errno: '2BP01', message: 'cannot drop table persons because other objects depend on it' },
			]
		) {
			expect(reported(answer, sql)).toBe(`${answer.message} (SQLSTATE ${answer.errno})`)
		}
	})

	test('a constraint, column or table the server reports in its own fields stays, though the migration never says it', () => {
		for (
			const answer of [
				{ errno: '23505', message: 'duplicate key value violates unique constraint "person_email_key"', table: 'person', constraint: 'person_email_key' },
				{ errno: '23502', message: 'null value in column "email" of relation "person" violates not-null constraint', table: 'person', column: 'email' },
				{
					errno: '23503',
					message: 'insert or update on table "child" violates foreign key constraint "child_person_fkey"',
					table: 'child',
					constraint: 'child_person_fkey',
				},
				{ errno: '23514', message: 'check constraint "short" of relation "person" is violated by some row', table: 'person', constraint: 'short' },
			]
		) {
			expect(reported(answer, 'SELECT backfill();')).toBe(`${answer.message} (SQLSTATE ${answer.errno})`)
		}
	})

	test("the platform's own statements, which read no row of an application, keep the names the operator needs", () => {
		const refused = answered({ errno: '42501', message: 'must be able to SET ROLE "mig_notes"' })
		expect(postgresFailureText(refused)).toBe('must be able to SET ROLE "mig_notes" (SQLSTATE 42501)')
		expect(postgresFailureText(new PostgresMigrationError('granting failed', { cause: refused }))).toBe(
			'granting failed: must be able to SET ROLE "mig_notes" (SQLSTATE 42501)',
		)
	})

	test("the driver's own error, which may quote the connection URL, is not reported", () => {
		const refused = new SQL.PostgresError('connection to postgres://owner:pw@db failed', { code: 'ERR_POSTGRES_CONNECTION_REFUSED' })
		expect(postgresFailureText(refused)).toBeUndefined()
		expect(postgresFailureText(new PostgresMigrationError('failed', { cause: refused, sql: 'SELECT 1' }))).toBe('failed')
	})

	test('an error that is printed prints no migration', () => {
		// Built here, because Bun prints the line that created the error too.
		const sql = `SELECT ${['backfill', 'person'].join('_')}();`
		const error = new PostgresMigrationError('failed', { sql })
		expect(error.sql).toBe(sql)
		expect(Bun.inspect(error)).not.toContain('backfill_person')
	})
})
