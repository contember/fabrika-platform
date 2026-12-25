// How the test kit gives its database the live triggers a deploy gives an application's (ADR-0106). The kit knows the
// contract and the test database knows its owner, so whoever opened the database says here how they are put in place.

import type { Database } from './database'
import type { LiveTables } from './live-tables'

const installers = new WeakMap<Database, (live: LiveTables) => Promise<void>>()

/** `install` is what `testLiveTriggers` runs over `database`. */
export function takesLiveTriggers(database: Database, install: (live: LiveTables) => Promise<void>): void {
	installers.set(database, install)
}

/** Puts the triggers of `live` in place in a database `testDatabase` opened; one opened in another way is left as it is. */
export async function testLiveTriggers(database: Database, live: LiveTables): Promise<void> {
	await installers.get(database)?.(live)
}
