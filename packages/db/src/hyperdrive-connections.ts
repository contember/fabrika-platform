// What the Hyperdrive engine (`hyperdrive.ts`) knows of a postgres.js client's connections: which one a reservation
// holds, and that one closed. postgres.js (pinned at 3.4.11) settles only the statement a closing connection was
// running. A later one, `ROLLBACK` included, throws outside every promise (`socket.write` of a null socket) and never
// settles; `release()` puts the dead connection back in the pool; and a reservation that waited for it is forgotten.
// So a client that lost a connection in use is not used again: what ran on that connection and what waited is rejected,
// and so is every later reservation, while a transaction on another of its connections runs to its end. A client lives
// for one event, and the next one opens its own: the next request, and the alarm that runs a failed job attempt again.
// Accepted: in-process retries of a job run share the run's client, so after a loss they fail at once, and the job's
// next run takes the work.
//
// The engine hears of the connections through two documented options of postgres.js, `debug` and `onclose`, set on the
// open client's own options, which postgres.js reads at each call; `hyperdrive.test.ts` pins both, so an upgrade that
// changes either fails there.

import { AsyncLocalStorage } from 'node:async_hooks'
import { DatabaseError, databaseError } from './errors'

/** The options of a postgres.js client through which it names its connections, by an id unique in the process. */
export interface ConnectionHooks {
	/** Runs as each statement is sent. */
	debug?: boolean | ((connection: number, query: string, parameters: unknown[], types: unknown[]) => void)
	/** Runs once a connection closed. */
	onclose?: (connection: number) => void
}

/** SQLSTATE `connection_failure`. */
const CONNECTION_FAILURE = '08006'

/**
 * The client lost a connection. No statement is sent again: one in flight, a `COMMIT` above all, may have taken effect.
 * postgres.js drops the reason a server gives when it ends a session (`57P01`, `25P03`), so the SQLSTATE is the
 * client's own.
 */
class ConnectionLostError extends DatabaseError {
	constructor() {
		super(CONNECTION_FAILURE)
		this.message = `the connection to the database closed (SQLSTATE ${CONNECTION_FAILURE})`
	}
}

interface Releasable {
	release(): void
}

/** The reservation whose statement is being sent, for the `debug` call that names its connection. */
const sending = new AsyncLocalStorage<Reservation<Releasable>>()

/** One reserved connection, until it is released or closes. */
export class Reservation<C extends Releasable> {
	readonly connection: C
	readonly #connections: ClientConnections
	readonly #unsettled = new Set<(error: DatabaseError) => void>()
	#lost = false

	constructor(connection: C, connections: ClientConnections) {
		this.connection = connection
		this.#connections = connections
	}

	/**
	 * Sends `statement` (a postgres.js query is sent once it is awaited) and answers as it does, a rejection as a
	 * `DatabaseError`. Rejects at once when the connection closes, and sends nothing once it has.
	 */
	run<T>(statement: PromiseLike<T>): Promise<T> {
		if (this.#lost) return Promise.reject(new ConnectionLostError())
		return new Promise<T>((resolve, reject) => {
			this.#unsettled.add(reject)
			const fail = (failure: DatabaseError): void => {
				this.#unsettled.delete(reject)
				reject(failure)
			}
			sending.run(this, () => {
				statement.then((result) => {
					this.#unsettled.delete(reject)
					resolve(result)
				}, (error: unknown) => {
					const failure = databaseError(error)
					// Without a SQLSTATE it may be the socket's own error, whose close follows: `lose` then rejects first.
					if (failure.sqlState === null) setTimeout(() => fail(failure), 0)
					else fail(failure)
				})
			})
		})
	}

	/** Gives the connection back to the pool, unless it closed: the pool may have opened it again for another reservation. */
	release(): void {
		if (this.#lost) return
		this.#connections.released(this)
		this.connection.release()
	}

	/** The connection closed. */
	lose(): void {
		this.#lost = true
		for (const reject of this.#unsettled) reject(new ConnectionLostError())
		this.#unsettled.clear()
	}
}

/** The connections of one postgres.js client. */
export class ClientConnections {
	/** Which reservation holds a connection, from its first statement on. */
	readonly #held = new Map<number, Reservation<Releasable>>()
	/** The rejections of the reservations the pool has not served. */
	readonly #waiting = new Set<(error: DatabaseError) => void>()
	/** Why the client is not used again: a lost connection, or what refused the one it was opening. */
	#lost: DatabaseError | null = null

	constructor(options: ConnectionHooks) {
		const { debug, onclose } = options
		options.debug = (connection, query, parameters, types) => {
			// Its first statement names the holder; a later one may be sent from the socket's own context.
			const sender = sending.getStore()
			if (sender !== undefined && !this.#held.has(connection)) this.#held.set(connection, sender)
			if (typeof debug === 'function') debug(connection, query, parameters, types)
		}
		options.onclose = (connection) => {
			this.#closed(connection)
			onclose?.(connection)
		}
	}

	/** A connection of `client`'s pool; rejects once the client lost one. */
	reserve<C extends Releasable>(client: { reserve(): Promise<C> }): Promise<Reservation<C>> {
		if (this.#lost !== null) return Promise.reject(this.#lost)
		return new Promise((resolve, reject) => {
			this.#waiting.add(reject)
			client.reserve().then((connection) => {
				const lost = this.#lost
				if (this.#waiting.delete(reject) && lost === null) {
					resolve(new Reservation(connection, this))
					return
				}
				// Rejected already, or the client was lost and the waiting ones are about to be (`#closed`).
				connection.release()
				if (lost !== null) reject(lost)
			}, (error: unknown) => {
				this.#waiting.delete(reject)
				const refused = databaseError(error)
				// postgres.js gives the server's refusal to the first reservation alone; the others report it too.
				if (this.#lost instanceof ConnectionLostError) this.#lost = refused
				reject(refused)
			})
		})
	}

	/** `reservation` gives its connection back: a close from now on is not its own. */
	released(reservation: Reservation<Releasable>): void {
		for (const [connection, holder] of this.#held) {
			if (holder === reservation) this.#held.delete(connection)
		}
	}

	#closed(connection: number): void {
		const holder = this.#held.get(connection)
		// An idle connection: postgres.js opens another when it needs one. While a reservation waits none is idle, so an
		// unheld one that closes then was being opened.
		if (holder === undefined && this.#waiting.size === 0) return
		const lost = this.#lost ?? new ConnectionLostError()
		this.#lost = lost
		this.#held.delete(connection)
		holder?.lose()
		// A connection that did not open closes before postgres.js rejects with the reason: the waiting ones let it come first.
		setTimeout(() => {
			for (const reject of this.#waiting) reject(this.#lost ?? lost)
			this.#waiting.clear()
		}, 0)
	}
}

const known = new WeakMap<ConnectionHooks, ClientConnections>()

/** The connections of the client whose options these are; the first call sets the client's hooks. */
export function connectionsOf(options: ConnectionHooks): ClientConnections {
	const found = known.get(options)
	if (found !== undefined) return found
	const connections = new ClientConnections(options)
	known.set(options, connections)
	return connections
}
