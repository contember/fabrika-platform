import { PostgresDatabase } from '@fabrika/platform-node'
import { Database } from 'bun:sqlite'
import { SqlSourceMutationStore } from '../mutation-store'
import { SourceTestDatabase } from './mutation-database'

async function main(): Promise<void> {
	const sqlitePath = process.env['SOURCE_CRASH_TEST_SQLITE']
	const postgresUrl = process.env['FABRIKA_TEST_POSTGRES_URL']
	const schema = process.env['SOURCE_CRASH_TEST_SCHEMA']
	const database = sqlitePath !== undefined
		? new SourceTestDatabase(new Database(sqlitePath))
		: postgresUrl !== undefined && schema !== undefined && /^source_recovery_[a-f0-9]+$/.test(schema)
		? PostgresDatabase.connect(postgresUrl, { connection: { search_path: schema }, max: 1 })
		: undefined
	if (database === undefined) throw new Error('missing fixture database')
	const store = new SqlSourceMutationStore(database)
	await store.reserve('crash-operation', 'crash-repository', { message: 'immutable', author: 'builder', timestamp: 1790899200 })
	await store.claim('crash-operation', 'crash-worker')
	if (process.env['SOURCE_CRASH_TEST_STAGE'] !== 'intent') await store.save('crash-operation', 'crash-worker', 'unknown', null)
	process.stdout.write('ready:crash-worker\n')
	await new Promise<void>(() => {
		setInterval(() => {}, 60_000)
	})
}

if (import.meta.main) {
	main().catch(() => {
		process.stderr.write('source crash fixture failed\n')
		process.exitCode = 1
	})
}
