import { SQL } from 'bun'
import { PostgresJSDialect } from 'kysely-postgres-js'
import { Database } from './database'
import { QueryRefusedError } from './errors'
import { isPlainIdentifier } from './identifier'

export interface PostgresOptions {
	readonly url: string
	/** The application's schema (`app_<id>`), set as the connection's `search_path`. */
	readonly schema: string
	readonly max?: number
}

/**
 * Over `Bun.SQL` with `prepare: false`: Bun otherwise keeps one prepared statement per distinct SQL text per
 * connection, and `in` lists of different lengths make that grow without bound.
 */
export function openPostgres(options: PostgresOptions): Database {
	if (!isPlainIdentifier(options.schema)) {
		throw new QueryRefusedError('invalid_name', 'the schema must match ^[a-z_][a-z0-9_]*$')
	}
	const pool = new SQL({ url: options.url, adapter: 'postgres', prepare: false, max: options.max ?? 10, connection: { search_path: options.schema } })
	return Database.fromDialect(new PostgresJSDialect({ postgres: pool }), { schema: options.schema })
}
// Application modules load after this one: a replaced opener would receive the database URL.
Object.freeze(openPostgres)

export interface PostgresChannelOptions {
	readonly url: string
	/** A `NOTIFY` channel of the whole database: every role that may connect to it can listen and send. */
	readonly channel: string
}

export interface PostgresChannel {
	/**
	 * Hears the channel from now on; `listening` is called at first, and again after a lost connection, when what was sent
	 * in between is lost. Rejects when the first try fails, and may be called again then. Neither callback may throw: Bun
	 * reports what they throw as an uncaught exception.
	 */
	listen(receive: (payload: string) => void, listening: () => void): Promise<void>
	/** Sends every payload in one transaction, in this order; a listener hears them together. Each is at most 7 999 bytes. */
	send(payloads: readonly string[]): Promise<void>
	/** Settles once no connection is left, whatever the server does; what was under way is refused. */
	close(): Promise<void>
}

/**
 * What the processes on one database tell each other, over one client that comes back by itself: `Bun.SQL` connects again
 * after a lost connection and listens again. It holds one connection while it listens and one more while it sends, both
 * outside the application's pool, and nothing while it does neither. It has no time limit of its own, so a caller gives up
 * on a server that fell silent by closing it. A pooler in transaction mode answers `LISTEN` and delivers nothing, so a
 * caller that depends on it sends itself something and waits for it.
 */
export function openPostgresChannel({ url, channel }: PostgresChannelOptions): PostgresChannel {
	const sql = new SQL({ url, adapter: 'postgres', prepare: false, max: 1, idleTimeout: 20 })
	return {
		async listen(receive, listening) {
			await sql.listen(channel, receive, listening)
		},
		async send(payloads) {
			await sql`select pg_notify(${channel}, payload) from json_array_elements_text(${JSON.stringify(payloads)}::text::json) as sent(payload)`
		},
		close: () => sql.close({ timeout: 0 }),
	}
}
Object.freeze(openPostgresChannel)
