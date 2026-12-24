import { SQL } from 'bun'
import { PostgresMigrationError } from './postgres-migration-error'

/** The SQLSTATE class of a data exception, whose message quotes the value: `invalid input syntax for type integer: "…"`. */
const DATA_EXCEPTION = '22'

/**
 * What a failed migration or provisioning may say in a log: the platform's own message, which names the file, and what
 * the server answered, its message with the SQLSTATE. Neither carries a credential. A row's values stay out: the server's
 * DETAIL (`Key (email)=(…) is duplicated.`), HINT and context are never read, and the value a data exception's message
 * quotes is cut from it. Undefined for any other error: the driver's own (a refused connection, a TLS failure) may quote
 * the connection URL, so the caller says what failed in its own words.
 */
export function postgresFailureText(error: unknown): string | undefined {
	if (!(error instanceof PostgresMigrationError)) return serverErrorText(error)
	const server = serverErrorText(error.cause)
	return server === undefined ? error.message : `${error.message}: ${server}`
}

function serverErrorText(error: unknown): string | undefined {
	if (!(error instanceof SQL.PostgresError) || error.code !== 'ERR_POSTGRES_SERVER_ERROR') return undefined
	const state = error.errno ?? 'unknown'
	const message = state.startsWith(DATA_EXCEPTION) ? error.message.replace(/"[^]*"/, '"…"') : error.message
	return `${message} (SQLSTATE ${state})`
}
