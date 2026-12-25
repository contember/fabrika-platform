// How the test kit gives its database the live triggers a deploy gives an application's (ADR-0106). The kit knows the
// contract and the test database knows its owner, so whoever opened the database says here how they are put in place.

import type { Database } from './database'
import type { LiveTables } from './live-tables'

const installers = new WeakMap<Database, (live: LiveTables) => Promise<void>>()
/** The databases whose triggers `testLiveTriggers` put in place. */
const live = new WeakSet<Database>()

/** `install` is what `testLiveTriggers` runs over `database`. */
export function takesLiveTriggers(database: Database, install: (live: LiveTables) => Promise<void>): void {
	installers.set(database, install)
}

/**
 * Puts the triggers of `tables` in place in a database `testDatabase` opened; one opened in another way is left as it is.
 * Without any table it takes away those an earlier call put there, and asks a database that has none nothing.
 */
export async function testLiveTriggers(database: Database, tables: LiveTables): Promise<void> {
	const install = installers.get(database)
	const any = Object.keys(tables).length > 0
	if (install === undefined || (!any && !live.has(database))) return
	await install(tables)
	if (any) live.add(database)
	else live.delete(database)
}
