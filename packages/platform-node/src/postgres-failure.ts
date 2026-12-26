import { SQL } from 'bun'
import { PostgresMigrationError } from './postgres-migration-error'

/** Bun's codes of an error the server answered; a syntax error (`42601`) has one of its own. */
const SERVER_ANSWERS: ReadonlySet<string> = new Set(['ERR_POSTGRES_SERVER_ERROR', 'ERR_POSTGRES_SYNTAX_ERROR'])

/** The SQLSTATE class of a data exception, whose message quotes the value: `invalid input syntax for type integer: "…"`. */
const DATA_EXCEPTION = '22'

/** From the first quote of a message to its last one, or to the end of a message that quotes only once. */
const QUOTED = /"[^]*"|"[^]*$/

/** The server's own words between two names it quotes: `column "email" of relation "notes"`. */
const BETWEEN_NAMES: ReadonlySet<string> = new Set([
	' of relation ',
	' for relation ',
	' for table ',
	' on table ',
	' violates check constraint ',
	' violates foreign key constraint ',
	' does not exist for access method ',
])

/** An identifier as the server writes it, with its schema or without. */
const NAME = /^[\p{L}_][\p{L}\p{N}_$]*(?:\.[\p{L}_][\p{L}\p{N}_$]*)*$/u

const words = (text: string): readonly string[] => text.toLowerCase().match(/[\p{L}\p{N}_$]+/gu) ?? []

/**
 * What a failed migration or provisioning may say in a log: the platform's own message, which names the file, and what
 * the server answered, its message with the SQLSTATE. Neither carries a credential. A row's values stay out: the server's
 * DETAIL (`Key (email)=(…) is duplicated.`), HINT and context are never read, and what the message quotes is cut from it
 * when it may be a value: always in a data exception, and in any other failure of a migration unless it is a name
 * (`quotesNames`). What a migration raises itself (`RAISE`) is its own words outside the quotes. Undefined for any other
 * error: the driver's own (a refused connection, a TLS failure) may quote the connection URL, so the caller says what
 * failed in its own words.
 */
export function postgresFailureText(error: unknown): string | undefined {
	if (!(error instanceof PostgresMigrationError)) return serverErrorText(error)
	const server = serverErrorText(error.cause, error.sql)
	return server === undefined ? error.message : `${error.message}: ${server}`
}

/** `migration` is the file whose statements failed; without it the platform's own did, which read no row of an application. */
function serverErrorText(error: unknown, migration?: string): string | undefined {
	if (!(error instanceof SQL.PostgresError) || !SERVER_ANSWERS.has(error.code)) return undefined
	const state = error.errno ?? 'unknown'
	const shown = !state.startsWith(DATA_EXCEPTION) && (migration === undefined || quotesNames(error, migration))
	return `${shown ? error.message : error.message.replace(QUOTED, '"…"')} (SQLSTATE ${state})`
}

/**
 * Whether the message quotes names only: the migration says each of them, or the server reports it as the constraint,
 * column or table the error is about, and nothing but the server's own words stands between two. The SQLSTATE does not
 * tell: `email::regclass` answers `relation "<the address>" does not exist` with the state and the words of a table the
 * migration misspells.
 */
function quotesNames(error: SQL.PostgresError, migration: string): boolean {
	const quoted = QUOTED.exec(error.message)
	if (quoted === null) return true
	const { schema, table, column, constraint, dataType } = error
	const said = [migration, schema, table, column, constraint, dataType].join('\n').toLowerCase()
	const known = new Set(words(said))
	const isSaid = (part: string): boolean =>
		part !== '' && words(part).every((word) => known.has(word)) && (NAME.test(part) || said.includes(part.toLowerCase()))
	// `"a" of relation "b"` splits into an empty part, the names with the server's words between them, and an empty part.
	const parts = quoted[0].split('"').slice(1, -1)
	return parts.length % 2 === 1 && parts.every((part, index) => index % 2 === 0 ? isSaid(part) : BETWEEN_NAMES.has(part))
}
