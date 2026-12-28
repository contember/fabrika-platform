// The two databases of a test file whose application has `realtime`, each with the triggers a deploy puts in place.

import type { Database } from '@fabrika/db'
import type { LiveTables } from '@fabrika/db/tables'
import { testDatabase as postgresDatabase } from '@fabrika/db/testing'
import { testDatabase as sqliteDatabase } from '@fabrika/db/testing-sqlite'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export interface LiveDatabases {
	readonly sqlite: Database
	readonly postgres: Database | null
	close(): Promise<void>
}

/** `migration` makes the tables, each with what it is given behind the closing bracket. */
export async function liveDatabases(label: string, live: LiveTables, migration: (strict: string) => string): Promise<LiveDatabases> {
	const directory = mkdtempSync(join(tmpdir(), 'fabrika-live-'))
	for (const [name, strict] of [['sqlite', ' STRICT'], ['postgres', '']] as const) {
		mkdirSync(join(directory, name))
		writeFileSync(join(directory, name, '20261225120000_tables.sql'), migration(strict))
	}
	const sqlite = await sqliteDatabase({ migrations: join(directory, 'sqlite'), label, live })
	const postgres = await postgresDatabase({ migrations: join(directory, 'postgres'), label, live })
	return {
		sqlite: sqlite.database,
		postgres: postgres?.database ?? null,
		async close() {
			await sqlite.close()
			await postgres?.close()
			rmSync(directory, { recursive: true })
		},
	}
}
