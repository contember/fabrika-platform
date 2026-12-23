// A Postgres environment's migrations as data (ADR-0086, D1 of the Hyperdrive sprint): the application's own
// `db/migrations/*.sql`, and the framework's tables at the release the APPLICATION pins (ADR-0062: the platform serves
// older framework releases, so its own copy of them is not the application's). The build sandbox reads both from the
// checkout and copies them into its output; the deploy applies the copy with the platform's own code.

import { copyFile, lstat, mkdir, readdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isBuildMigrationFile } from './build-manifest'

/** A migration as data: its file name and SQL. */
export interface MigrationFile {
	readonly name: string
	readonly sql: string
}

/** Where an application keeps its Postgres migrations, below its config's directory (`fabrika db migrate`). */
export const APPLICATION_MIGRATIONS_DIR = join('db', 'migrations')

/** Larger than any migration; the bundle is checked again where the deploy reads it. */
const MAX_MIGRATION_BYTES = 4 * 1024 * 1024
const MAX_MIGRATIONS = 10_000

const refuse = (detail: string): Error => new Error(`cloudflare build: ${detail}`)

/** The `*.sql` regular files at the top of `source`, sorted, copied into `target`; their names. An absent `source` has none. */
export const copyApplicationMigrations = async (source: string, target: string): Promise<readonly string[]> => {
	await mkdir(target, { recursive: true })
	const stats = await lstat(source).catch(() => null)
	if (stats === null) return []
	if (!stats.isDirectory()) throw refuse(`\`${APPLICATION_MIGRATIONS_DIR}\` is not a directory`)
	const names: string[] = []
	for (const name of (await readdir(source)).sort()) {
		if (!name.endsWith('.sql')) continue
		if (!isBuildMigrationFile(name)) throw refuse(`migration \`${name.slice(0, 80)}\` is not named as a migration file`)
		const file = await lstat(join(source, name))
		if (!file.isFile()) throw refuse(`migration \`${name}\` is not a regular file`)
		if (file.size > MAX_MIGRATION_BYTES) throw refuse(`migration \`${name}\` is larger than ${MAX_MIGRATION_BYTES} bytes`)
		await copyFile(join(source, name), join(target, name))
		names.push(name)
	}
	return names
}

/** Writes each framework migration as `<name>` into `target`; their names, in order. */
export const writeFrameworkMigrations = async (migrations: readonly MigrationFile[], target: string): Promise<readonly string[]> => {
	await mkdir(target, { recursive: true })
	for (const migration of migrations) await writeFile(join(target, migration.name), migration.sql, { flag: 'wx' })
	return migrations.map((migration) => migration.name)
}

const isMigrationFile = (value: unknown): value is MigrationFile =>
	typeof value === 'object' && value !== null && typeof Reflect.get(value, 'name') === 'string' && typeof Reflect.get(value, 'sql') === 'string'

/**
 * The framework's Postgres migrations (`FRAMEWORK_MIGRATIONS` of `@fabrika/db/migrations`) at the release the application
 * pins: the `@fabrika/db` its own `@fabrika/app` resolves, from the config's directory. Checkout code, so it runs only
 * where checkout code runs (the build sandbox, a local deploy), and what it exports is checked as data: named, sorted,
 * unique, bounded.
 */
export const readFrameworkPostgresMigrations = async (appDir: string): Promise<readonly MigrationFile[]> => {
	let module: unknown
	try {
		const app = Bun.resolveSync('@fabrika/app', appDir)
		module = await import(Bun.resolveSync('@fabrika/db/migrations', dirname(app)))
	} catch {
		throw refuse("the framework's Postgres migrations (`@fabrika/db/migrations` of the application's `@fabrika/app`) cannot be loaded")
	}
	const exported: unknown = typeof module === 'object' && module !== null ? Reflect.get(module, 'FRAMEWORK_MIGRATIONS') : undefined
	if (!Array.isArray(exported) || exported.length > MAX_MIGRATIONS || !exported.every(isMigrationFile)) {
		throw refuse("the application's `@fabrika/db/migrations` exports no list of Postgres migrations")
	}
	const migrations: MigrationFile[] = exported.map((migration) => ({ name: migration.name, sql: migration.sql }))
	migrations.forEach((migration, index) => {
		if (!isBuildMigrationFile(migration.name)) throw refuse(`framework migration \`${migration.name.slice(0, 80)}\` is not named as a migration file`)
		if (Buffer.byteLength(migration.sql) > MAX_MIGRATION_BYTES) throw refuse(`framework migration \`${migration.name}\` is too large`)
		const previous = migrations[index - 1]
		if (previous !== undefined && previous.name >= migration.name) throw refuse("the framework's migrations are not sorted by name, each once")
	})
	return migrations
}
