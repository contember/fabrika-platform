// The names the live triggers (ADR-0106) go by, for `@fabrika/db`, which writes their functions of a contract, and for
// the migration runner, which puts them in place. Runtime-neutral, as `@fabrika/platform-node/sql` is.

/** Every live trigger and its function starts so; no migration may take such a name (`isFrameworkName`). */
export const LIVE_OBJECT_PREFIX = 'fabrika_live_'

/**
 * The setting under which the triggers do nothing. The runner sets it for a migration's own transaction, since the file
 * may drop a column a trigger reads and then write the table.
 */
export const LIVE_OFF_SETTING = 'fabrika.live_off'

/**
 * The only setting a function has, as the catalog keeps it: whatever the session's own search path names, an operator, a
 * function or a type is Postgres's. The body names every table by its schema, but for the transition tables, which Postgres
 * looks for before any other.
 */
export const LIVE_SEARCH_PATH = 'pg_catalog, pg_temp'

/** The transition tables a function reads, where its statement has them. */
export const LIVE_OLD_ROWS = `${LIVE_OBJECT_PREFIX}old`
export const LIVE_NEW_ROWS = `${LIVE_OBJECT_PREFIX}new`

/**
 * Among what the triggers write down: everybody's access may have ended. A deploy writes it, as its migrations tell of
 * nothing and may take away anything.
 */
export const LIVE_EVERYBODY = '-*'

/** In place of `LiveTriggerFunction.standing` while no release's triggers stand: a deploy has begun and not ended. */
export const LIVE_NONE_STAND = '!'

/** The function that writes down what a statement changed in one table. Its three triggers are the same for every table. */
export interface LiveTriggerFunction {
	readonly name: string
	readonly table: string
	/**
	 * Names all triggers of the contract. Whoever put them in place leaves it in `fabrika_live_changes`, for no transaction,
	 * and a release that does not find its own there tells nobody anything: what is written down is not by its contract.
	 */
	readonly standing: string
	/** The columns of the table the body reads: without one of them it would fail, and the write with it. */
	readonly reads: readonly string[]
	/** The body of a `plpgsql` trigger function. */
	readonly body: string
}
