// How the test kit gives its database the live triggers a deploy gives an application's (ADR-0106). The kit knows the
// contract and the test database knows its owner, so whoever opened the database says here how they are put in place.

import type { Database } from './database'
import { EVERYWHERE, type LiveTables, topicOf } from './live-tables'

export { manyOf } from './live-tables'

const installers = new WeakMap<Database, (live: LiveTables) => Promise<void>>()
/** The databases that have live triggers, or are being given some. */
const live = new WeakSet<Database>()
/** What was last asked of each, done or not: two kits over one database take their turns. */
const last = new WeakMap<Database, Promise<void>>()

/** `install` is what `testLiveTriggers` runs over `database`, which has the triggers of `standing` already. */
export function takesLiveTriggers(database: Database, install: (live: LiveTables) => Promise<void>, standing: LiveTables = {}): void {
	installers.set(database, install)
	if (Object.keys(standing).length > 0) live.add(database)
}

/**
 * Puts the triggers of `tables` in place in a database `testDatabase` opened; one opened in another way is left as it is.
 * Without any table it takes away those that are there, and asks a database that has none nothing.
 */
export async function testLiveTriggers(database: Database, tables: LiveTables): Promise<void> {
	const install = installers.get(database)
	const any = Object.keys(tables).length > 0
	if (install === undefined || (!any && !live.has(database))) return
	if (any) live.add(database)
	else live.delete(database)
	const turn = (last.get(database) ?? Promise.resolve()).then(() => install(tables))
	last.set(database, turn.catch(() => {}))
	await turn
}

/** What a change of each table is told under wherever its row lies, also where it is told to one of `people` alone. */
export function liveTopicsOfTables(tables: LiveTables, people: readonly string[]): readonly { readonly table: string; readonly topic: string }[] {
	return Object.entries(tables).flatMap(([table, { streams }]) =>
		streams.flatMap(({ name }) => [undefined, ...people].map((person) => ({ table, topic: topicOf(name, EVERYWHERE, person) })))
	)
}
