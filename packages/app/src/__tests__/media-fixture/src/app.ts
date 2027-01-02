import { type ContractImplementation, serve } from '@fabrika/app/implement'
import { scoped } from '@fabrika/db'
import { SQLITE_FRAMEWORK_MIGRATIONS } from '@fabrika/db/migrations-sqlite'
import { openSqlite } from '@fabrika/db/sqlite'
import { migrateSqlite } from '@fabrika/db/sqlite-migrate'
import { join } from 'node:path'
import { bunSqliteStorage } from '../../../../../db/src/sqlite-bun'
import { applicationMigrations } from '../../../build'
import { contract } from '../fabrika.contract'
import { tables } from './db/tables'

export const MEDIA_ROOT = join(import.meta.dir, '..')

/** A fresh implementation: `scoped(tables)` binds to one boot. */
export function mediaApp(): ContractImplementation<typeof contract> {
	return serve(contract, { database: scoped(tables) })
}

/** Its database in memory, migrated as a Durable Object's is. */
export async function mediaDatabase() {
	const storage = bunSqliteStorage()
	await migrateSqlite({ exec: storage.sql.exec, transactionSync: (fn) => storage.transactionSync(fn) }, [
		{ bundle: 'fabrika', migrations: SQLITE_FRAMEWORK_MIGRATIONS },
		{ bundle: 'app', migrations: await applicationMigrations(MEDIA_ROOT) },
	])
	return openSqlite(storage)
}
