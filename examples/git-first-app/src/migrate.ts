import { randomUUIDv7, SQL } from 'bun'
import { createHash } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { readDatabaseUrl } from './env'

interface AppliedMigration {
	filename: string
	sha256: string
}

function parseApplied(rows: unknown): AppliedMigration[] {
	if (!Array.isArray(rows)) throw new Error('Invalid migration ledger')
	return rows.map((row: unknown) => {
		if (
			typeof row !== 'object' || row === null || !('filename' in row) || typeof row.filename !== 'string'
			|| !('sha256' in row) || typeof row.sha256 !== 'string'
		) throw new Error('Invalid migration ledger row')
		return { filename: row.filename, sha256: row.sha256 }
	})
}

export async function migrate(sql: SQL, directory = new URL('../migrations/', import.meta.url)): Promise<void> {
	const files = (await readdir(directory)).sort()
	if (files.some(file => !/^\d{4}_[a-z0-9_]+\.sql$/.test(file))) throw new Error('Invalid migration filename')
	const migrations = await Promise.all(files.map(async filename => {
		const bytes = await Bun.file(new URL(filename, directory)).bytes()
		return { filename, sha256: createHash('sha256').update(bytes).digest('hex'), sql: new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
	}))
	await sql.begin(async transaction => {
		// Transaction-scoped locking pins the connection and releases on failure as well as success.
		await transaction`SELECT pg_advisory_xact_lock(8143220100411002)`
		await transaction`CREATE TABLE IF NOT EXISTS notes_schema_migrations (
			bundle TEXT NOT NULL, filename TEXT NOT NULL, sha256 TEXT NOT NULL,
			applied_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (bundle, filename)
		)`
		const applied = parseApplied(
			await transaction`SELECT filename, sha256 FROM notes_schema_migrations WHERE bundle = 'git-first-notes' ORDER BY filename`,
		)
		for (const migration of migrations) {
			const previous = applied.find(item => item.filename === migration.filename)
			if (previous) {
				if (previous.sha256 !== migration.sha256) throw new Error(`Applied migration changed: ${migration.filename}`)
				continue
			}
			if (applied.some(item => item.filename > migration.filename)) throw new Error(`Migration must append: ${migration.filename}`)
			await transaction.unsafe(migration.sql)
			await transaction`INSERT INTO notes_schema_migrations (bundle, filename, sha256) VALUES ('git-first-notes', ${migration.filename}, ${migration.sha256})`
		}
	})
}

export async function seed(sql: SQL, owner: string): Promise<void> {
	if (!owner.trim()) throw new Error('Seed owner must be an IAM principal id')
	await sql.begin(async transaction => {
		const rows: unknown = await transaction`INSERT INTO notes_seeds (name) VALUES ('welcome-v1') ON CONFLICT DO NOTHING RETURNING name`
		if (!Array.isArray(rows)) throw new Error('Invalid seed ledger result')
		if (rows.length === 0) return
		await transaction`INSERT INTO notes (id, owner_id, title, body) VALUES (
			${randomUUIDv7()}, ${owner}, 'Welcome', 'This is synthetic preview data. Edit or delete it; restarting will not restore it.'
		)`
	})
}

if (import.meta.main) {
	const sql = new SQL(readDatabaseUrl())
	try {
		await migrate(sql)
		const { NOTES_SEED_OWNER_ID: owner } = process.env
		if (owner !== undefined) await seed(sql, owner)
		console.info('Notes migrations complete')
	} catch {
		console.error('Notes migration or seed failed')
		process.exitCode = 1
	} finally {
		await sql.close()
	}
}
