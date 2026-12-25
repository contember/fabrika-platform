// @fabrika/db/sqlite-migrate — applies the framework's and the application's migrations to an application's SQLite
// database when its Durable Object boots (ADR-0065), in a ledger in the same database. The identity and the
// checksum rule are the Postgres runner's (ADR-0017): `(bundle, name)`, and the SHA-256 of an applied file's text.
// Every new object instance runs it, so a bundle whose files match the digest recorded for it is not read further.
// `migrateSqlite` commits each file on its own; `planSqliteMigrations` applies every pending file of every bundle in one
// transaction, which the migrating boot of an application's object uses (ADR-0069 §3). Runs inside a Worker: no Bun import.

import { LIVE_EVERYBODY, LIVE_OBJECT_PREFIX } from '@fabrika/platform-node/sql'
import { LIVE_CHANGES_TABLE } from './migrations'

/** What the runner needs of the database; a Durable Object's `storage.sql.exec` and `storage.transactionSync` fit it. */
export interface SqliteMigrationTarget {
	/** Runs `query`, which may hold several statements, and answers the rows of the last one. */
	exec(query: string, ...bindings: (string | number | null)[]): { toArray(): Record<string, unknown>[] }
	/** Runs `fn` in one transaction: commits when it returns, rolls back when it throws. */
	transactionSync<T>(fn: () => T): T
}

export interface SqliteMigrationBundle {
	readonly bundle: string
	readonly migrations: readonly { readonly name: string; readonly sql: string }[]
}

/** A live trigger of the contract (ADR-0106), as `sqliteLiveTriggers` of `@fabrika/db/live-triggers` writes it. */
export interface SqliteTrigger {
	readonly name: string
	readonly table: string
	/** `LiveTriggerFunction.standing`: names all triggers of the contract. */
	readonly standing: string
	/** The columns it reads. Where the table lacks one, the trigger is left out: a write there would fail. */
	readonly reads: readonly string[]
	/** Its `CREATE TRIGGER`, spelled as `sqlite_schema` keeps it. */
	readonly sql: string
}

export class SqliteMigrationError extends Error {
	override readonly name = 'SqliteMigrationError'
}

const LEDGER = 'fabrika_migrations'
const DIGESTS = 'fabrika_migration_bundles'
const BUNDLE_NAME = /^[a-z][a-z0-9-]*$/
const MIGRATION_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]*\.sql$/

const LEDGER_DDL = `CREATE TABLE IF NOT EXISTS ${LEDGER} (
	bundle TEXT NOT NULL,
	name TEXT NOT NULL,
	checksum TEXT NOT NULL,
	applied_at TEXT NOT NULL,
	PRIMARY KEY (bundle, name)
) STRICT`

/** A bundle's digest: the SHA-256 of its ordered file names and checksums, written with the last of its files applied. */
const DIGESTS_DDL = `CREATE TABLE IF NOT EXISTS ${DIGESTS} (
	bundle TEXT PRIMARY KEY,
	digest TEXT NOT NULL
) STRICT`

interface HashedMigration {
	readonly name: string
	readonly sql: string
	readonly checksum: string
}

interface PlannedMigration extends HashedMigration {
	readonly bundle: string
}

interface PlannedBundle {
	readonly bundle: string
	readonly digest: string
	readonly migrations: readonly PlannedMigration[]
}

interface HashedFiles {
	readonly digest: string
	readonly migrations: readonly HashedMigration[]
}

/** The files an array held when it was hashed, and their hashes: reused while the array still holds the same files. */
interface HashedEntry {
	readonly snapshot: readonly { readonly name: string; readonly sql: string }[]
	readonly files: Promise<HashedFiles>
}

/** The migration arrays are module values, hashed once per isolate; an array mutated since is hashed again. */
const hashedFiles = new WeakMap<SqliteMigrationBundle['migrations'], HashedEntry>()

/** The SHA-256 hex of the file's UTF-8 text: the Postgres runner's `migrationChecksum`, so both ledgers agree. */
async function checksumOf(sql: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(sql))
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

function compareNames(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0
}

/** Refuses a malformed bundle before anything is hashed or run. */
function check(bundles: readonly SqliteMigrationBundle[]): void {
	const bundleNames = new Set<string>()
	for (const bundle of bundles) {
		if (!BUNDLE_NAME.test(bundle.bundle)) throw new SqliteMigrationError(`Invalid SQLite migration bundle name: ${bundle.bundle}`)
		if (bundleNames.has(bundle.bundle)) throw new SqliteMigrationError(`Duplicate SQLite migration bundle ${bundle.bundle}`)
		bundleNames.add(bundle.bundle)
		const names = new Set<string>()
		for (const migration of bundle.migrations) {
			const identity = `${bundle.bundle}/${migration.name}`
			if (!MIGRATION_NAME.test(migration.name)) throw new SqliteMigrationError(`Invalid SQLite migration filename: ${identity}`)
			if (names.has(migration.name)) throw new SqliteMigrationError(`Duplicate SQLite migration ${identity}`)
			if (migration.sql.trim() === '') throw new SqliteMigrationError(`SQLite migration ${identity} is empty`)
			names.add(migration.name)
		}
	}
}

/** A bundle's files in name order with their checksums, and its digest: the SHA-256 of the ordered names and checksums. */
async function hash(files: SqliteMigrationBundle['migrations']): Promise<HashedFiles> {
	const migrations: HashedMigration[] = []
	for (const { name, sql } of [...files].sort((a, b) => compareNames(a.name, b.name))) {
		migrations.push({ name, sql, checksum: await checksumOf(sql) })
	}
	// A filename holds no space or newline, so each line is unambiguous.
	const digest = await checksumOf(migrations.map((migration) => `${migration.name} ${migration.checksum}\n`).join(''))
	return { digest, migrations }
}

function holdsSnapshot(files: SqliteMigrationBundle['migrations'], snapshot: HashedEntry['snapshot']): boolean {
	return files.length === snapshot.length && files.every((file, index) => file.name === snapshot[index]?.name && file.sql === snapshot[index]?.sql)
}

/** Each bundle's migrations in name order, the bundles in the order given; refuses a malformed bundle before any SQL runs. */
async function plan(bundles: readonly SqliteMigrationBundle[]): Promise<readonly PlannedBundle[]> {
	check(bundles)
	const planned: PlannedBundle[] = []
	for (const bundle of bundles) {
		let entry = hashedFiles.get(bundle.migrations)
		if (entry === undefined || !holdsSnapshot(bundle.migrations, entry.snapshot)) {
			entry = { snapshot: bundle.migrations.map(({ name, sql }) => ({ name, sql })), files: hash(bundle.migrations) }
			hashedFiles.set(bundle.migrations, entry)
		}
		const { digest, migrations } = await entry.files
		planned.push({ bundle: bundle.bundle, digest, migrations: migrations.map((migration) => ({ ...migration, bundle: bundle.bundle })) })
	}
	return planned
}

/** The digest recorded for each bundle that has one; empty while the table does not exist, as before its first run. */
function readDigests(target: SqliteMigrationTarget, planned: readonly PlannedBundle[]): Map<string, string> {
	const recorded = new Map<string, string>()
	if (target.exec(`SELECT 1 AS present FROM sqlite_schema WHERE type = 'table' AND name = ?`, DIGESTS).toArray().length === 0) return recorded
	for (const { bundle } of planned) {
		const [row] = target.exec(`SELECT digest FROM ${DIGESTS} WHERE bundle = ?`, bundle).toArray()
		if (row === undefined) continue
		const { digest } = row
		if (typeof digest !== 'string') throw new SqliteMigrationError(`SQLite migration table ${DIGESTS} holds a malformed row`)
		recorded.set(bundle, digest)
	}
	return recorded
}

function recordDigest(target: SqliteMigrationTarget, bundle: PlannedBundle): void {
	target.exec(DIGESTS_DDL)
	target.exec(
		`INSERT INTO ${DIGESTS} (bundle, digest) VALUES (?, ?) ON CONFLICT (bundle) DO UPDATE SET digest = excluded.digest`,
		bundle.bundle,
		bundle.digest,
	)
}

/** Recorded checksums by `bundle/name`; empty while the ledger does not exist, so a fresh database is checked first. */
function readLedger(target: SqliteMigrationTarget): Map<string, string> {
	const present = target.exec(`SELECT 1 AS present FROM sqlite_schema WHERE type = 'table' AND name = ?`, LEDGER).toArray()
	const applied = new Map<string, string>()
	if (present.length === 0) return applied
	for (const row of target.exec(`SELECT bundle, name, checksum FROM ${LEDGER}`).toArray()) {
		const { bundle, name, checksum } = row
		if (typeof bundle !== 'string' || typeof name !== 'string' || typeof checksum !== 'string') {
			throw new SqliteMigrationError(`SQLite migration ledger ${LEDGER} holds a malformed row`)
		}
		applied.set(`${bundle}/${name}`, checksum)
	}
	return applied
}

/**
 * Refuses, before anything is applied: an applied file whose text changed, and a new file that sorts before the last
 * applied one of its bundle, which would run after the files it precedes. A ledger row without a file is the database
 * ahead of the code after a rollback, which is tolerated, as on Postgres.
 */
function verify(planned: readonly PlannedBundle[], applied: ReadonlyMap<string, string>): void {
	for (const { migrations } of planned) {
		let lastApplied: string | undefined
		for (const migration of migrations) {
			const identity = `${migration.bundle}/${migration.name}`
			const recorded = applied.get(identity)
			if (recorded === undefined) continue
			if (recorded !== migration.checksum) {
				throw new SqliteMigrationError(
					`SQLite migration ${identity} changed after it was applied; an applied migration is immutable, so write the change as a new migration`,
				)
			}
			lastApplied = migration.name
		}
		for (const migration of migrations) {
			if (lastApplied === undefined || compareNames(migration.name, lastApplied) >= 0) break
			if (!applied.has(`${migration.bundle}/${migration.name}`)) {
				throw new SqliteMigrationError(
					`SQLite migration ${migration.bundle}/${migration.name} sorts before ${migration.bundle}/${lastApplied}, which is already applied; rename it to sort after it`,
				)
			}
		}
	}
}

/**
 * Applies every migration the ledger does not record, each in its own transaction together with its ledger row, so a
 * failing one leaves nothing of itself and keeps the ones before it. A bundle's digest is recorded in the transaction
 * of its last file, or alone when nothing of it was pending; while every bundle matches its digest, the ledger is not
 * read. Answers the identities it applied.
 */
export async function migrateSqlite(
	target: SqliteMigrationTarget,
	bundles: readonly SqliteMigrationBundle[],
): Promise<{ readonly applied: readonly string[] }> {
	const planned = await plan(bundles)
	const digests = readDigests(target, planned)
	if (planned.every((bundle) => digests.get(bundle.bundle) === bundle.digest)) return { applied: [] }
	const recorded = readLedger(target)
	verify(planned, recorded)
	target.exec(LEDGER_DDL)
	const applied: string[] = []
	for (const bundle of planned) {
		if (digests.get(bundle.bundle) === bundle.digest) continue
		const pending = bundle.migrations.filter((migration) => !recorded.has(`${migration.bundle}/${migration.name}`))
		if (pending.length === 0) target.transactionSync(() => recordDigest(target, bundle))
		for (const [index, migration] of pending.entries()) {
			const identity = `${migration.bundle}/${migration.name}`
			try {
				target.transactionSync(() => {
					target.exec(migration.sql)
					target.exec(
						`INSERT INTO ${LEDGER} (bundle, name, checksum, applied_at) VALUES (?, ?, ?, ?)`,
						migration.bundle,
						migration.name,
						migration.checksum,
						new Date().toISOString(),
					)
					if (index === pending.length - 1) recordDigest(target, bundle)
				})
			} catch (error) {
				throw new SqliteMigrationError(`SQLite migration ${identity} failed`, { cause: error })
			}
			applied.push(identity)
		}
	}
	return { applied }
}

/** One row of the ledger, as a migration record names it: the identity and the checksum, without the time it ran. */
export interface SqliteLedgerEntry {
	readonly bundle: string
	readonly name: string
	readonly checksum: string
}

/** The ledger's rows in `(bundle, name)` order, and their digest. */
export interface SqliteLedger {
	readonly entries: readonly SqliteLedgerEntry[]
	readonly digest: string
}

/** The SHA-256 of the rows' `bundle name checksum` lines in `(bundle, name)` order: neither part holds a space or a newline. */
export async function sqliteLedgerDigest(entries: readonly SqliteLedgerEntry[]): Promise<string> {
	const sorted = [...entries].sort((a, b) => compareNames(a.bundle, b.bundle) || compareNames(a.name, b.name))
	return await checksumOf(sorted.map((entry) => `${entry.bundle} ${entry.name} ${entry.checksum}\n`).join(''))
}

/** The ledger as it stands; empty while the table does not exist. */
export async function readSqliteLedger(target: SqliteMigrationTarget): Promise<SqliteLedger> {
	const entries = [...readLedger(target)].map(([identity, checksum]): SqliteLedgerEntry => {
		const slash = identity.indexOf('/')
		return { bundle: identity.slice(0, slash), name: identity.slice(slash + 1), checksum }
	}).sort((a, b) => compareNames(a.bundle, b.bundle) || compareNames(a.name, b.name))
	return { entries, digest: await sqliteLedgerDigest(entries) }
}

/** What the database needs to reach the bundles: nothing, a digest only, or pending files. */
export interface SqliteMigrationPlan {
	/** The ledger the plan starts from; `null` when every bundle matched its digest and the ledger was not read. */
	readonly ledger: SqliteLedger | null
	/** The files to apply, the bundles in the order given and each bundle's files in name order. */
	readonly pending: readonly SqliteLedgerEntry[]
	/** Whether `apply` writes anything: a pending file, a bundle digest that is out of date, or a live trigger. */
	readonly writes: boolean
	/**
	 * Applies every pending file with its ledger row, and records every out-of-date bundle digest, in one transaction
	 * that ends with `PRAGMA foreign_key_check`: a failing file or a row the check returns rolls the whole set back.
	 * No live trigger stands while a file runs; the contract's are there again when the transaction ends.
	 * Answers the identities it applied.
	 */
	apply(): readonly string[]
}

/**
 * Plans the bundles against the ledger without writing; refuses what `migrateSqlite` refuses, before anything runs.
 * `triggers` are the contract's live triggers: the plan brings the database to exactly these, and to none for `[]`. `log`
 * takes a line where it leaves some out, since a later release took away what they read.
 */
export async function planSqliteMigrations(
	target: SqliteMigrationTarget,
	bundles: readonly SqliteMigrationBundle[],
	triggers: readonly SqliteTrigger[] = [],
	log: (line: string) => void = () => {},
): Promise<SqliteMigrationPlan> {
	const planned = await plan(bundles)
	const digests = readDigests(target, planned)
	const stale = planned.filter((bundle) => digests.get(bundle.bundle) !== bundle.digest)
	if (stale.length === 0) {
		if (holdsTriggers(target, planned, triggers)) return { ledger: null, pending: [], writes: false, apply: () => [] }
		return { ledger: null, pending: [], writes: true, apply: () => target.transactionSync(() => (replaceTriggers(target, planned, triggers, log), [])) }
	}
	const ledger = await readSqliteLedger(target)
	const recorded = new Map(ledger.entries.map((entry) => [`${entry.bundle}/${entry.name}`, entry.checksum]))
	verify(planned, recorded)
	const pending = stale.flatMap((bundle) => bundle.migrations.filter((migration) => !recorded.has(`${migration.bundle}/${migration.name}`)))
	return {
		ledger,
		pending: pending.map(({ bundle, name, checksum }) => ({ bundle, name, checksum })),
		writes: true,
		apply: () => applyAtomically(target, planned, stale, pending, triggers, log),
	}
}

class ForeignKeyViolation extends Error {
	override readonly name = 'ForeignKeyViolation'
}

const LIVE_TRIGGERS =
	`SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND substr(name, 1, ${LIVE_OBJECT_PREFIX.length}) = '${LIVE_OBJECT_PREFIX}'`

/** What the triggers of `wanted` read that the database lacks, by table: a column, or the table itself. */
function lackedBy(target: SqliteMigrationTarget, wanted: readonly SqliteTrigger[]): ReadonlyMap<string, readonly string[]> {
	const reads = new Map(wanted.map((trigger) => [trigger.table, trigger.reads]))
	return new Map([...reads].flatMap(([table, columns]) => {
		const known = new Set(target.exec(`PRAGMA table_xinfo('${table.replaceAll("'", "''")}')`).toArray().map((row) => row['name']))
		const lacks = known.size === 0 ? [table] : columns.filter((column) => !known.has(column)).map((column) => `${table}.${column}`)
		return lacks.length === 0 ? [] : [[table, lacks]]
	}))
}

/** The triggers of `wanted` whose table has every column they read. */
function installable(target: SqliteMigrationTarget, wanted: readonly SqliteTrigger[]): readonly SqliteTrigger[] {
	const lacks = lackedBy(target, wanted)
	return wanted.filter((trigger) => !lacks.has(trigger.table))
}

/**
 * Whether the live triggers in the database are the ones wanted, or those of them that fit a database ahead of `planned`.
 * The columns and the ledger are asked for only where the two differ.
 */
function holdsTriggers(target: SqliteMigrationTarget, planned: readonly PlannedBundle[], wanted: readonly SqliteTrigger[]): boolean {
	const standing = new Map(target.exec(LIVE_TRIGGERS).toArray().map((row) => [row['name'], row['sql']]))
	const holds = (triggers: readonly SqliteTrigger[]): boolean =>
		standing.size === triggers.length && triggers.every((trigger) => standing.get(trigger.name) === trigger.sql)
	const [first] = wanted
	if (holds(wanted)) return first === undefined || standingOf(target) === first.standing
	return first !== undefined && holds(installable(target, wanted)) && isAhead(target, planned)
}

const hasTable = (target: SqliteMigrationTarget, name: string): boolean =>
	target.exec(`SELECT 1 AS present FROM sqlite_schema WHERE type = 'table' AND name = ?`, name).toArray().length > 0

/** What names all the triggers in the database, where whoever put them in place left it. */
const standingOf = (target: SqliteMigrationTarget): unknown =>
	hasTable(target, LIVE_CHANGES_TABLE) ? target.exec(`SELECT topic FROM ${LIVE_CHANGES_TABLE} WHERE batch = ''`).toArray()[0]?.['topic'] : undefined

/**
 * No release's triggers stand from here on, and everybody's access may have ended, by the migrations or by a contract that
 * gives it in another way (ADR-0106). It writes nothing in an application that never had any.
 */
function endStanding(target: SqliteMigrationTarget): void {
	if (standingOf(target) === undefined) return
	target.exec(`DELETE FROM ${LIVE_CHANGES_TABLE} WHERE batch = ''`)
	target.exec(`INSERT INTO ${LIVE_CHANGES_TABLE} (topic, at) VALUES (?, ?) ON CONFLICT DO NOTHING`, LIVE_EVERYBODY, Date.now())
}

/** Whether the database holds a migration of a later release, as after a rollback. */
function isAhead(target: SqliteMigrationTarget, planned: readonly PlannedBundle[]): boolean {
	const files = new Set(planned.flatMap((bundle) => bundle.migrations.map((migration) => `${migration.bundle}/${migration.name}`)))
	return [...readLedger(target).keys()].some((identity) => !files.has(identity))
}

function dropTriggers(target: SqliteMigrationTarget): void {
	for (const { name } of target.exec(LIVE_TRIGGERS).toArray()) target.exec(`DROP TRIGGER "${String(name).replaceAll('"', '""')}"`)
}

/**
 * Refuses to leave a live table without its triggers, unless a later release took away what they read: the database is
 * then ahead of `planned`, as after a rollback, and the pages ask by the clock.
 */
function replaceTriggers(
	target: SqliteMigrationTarget,
	planned: readonly PlannedBundle[],
	wanted: readonly SqliteTrigger[],
	log: (line: string) => void,
): void {
	dropTriggers(target)
	endStanding(target)
	const fitting = installable(target, wanted)
	if (fitting.length < wanted.length) {
		const without = [...lackedBy(target, wanted)].map(([table, lacks]) => `${table} (${lacks.join(', ')})`).join(', ')
		if (!isAhead(target, planned)) {
			throw new SqliteMigrationError(`live_triggers_missing: the database lacks what the live triggers of the contract read: ${without}`)
		}
		log(`no live triggers, since a later release changed what they read: ${without}`)
	}
	for (const trigger of fitting) target.exec(trigger.sql)
	const [first] = wanted
	if (first === undefined || fitting.length < wanted.length) return
	target.exec(`INSERT INTO ${LIVE_CHANGES_TABLE} (topic, at, batch) VALUES (?, ?, '')`, first.standing, Date.now())
}

function applyAtomically(
	target: SqliteMigrationTarget,
	planned: readonly PlannedBundle[],
	stale: readonly PlannedBundle[],
	pending: readonly PlannedMigration[],
	triggers: readonly SqliteTrigger[],
	log: (line: string) => void,
): readonly string[] {
	const appliedAt = new Date().toISOString()
	try {
		target.transactionSync(() => {
			target.exec(LEDGER_DDL)
			dropTriggers(target)
			for (const migration of pending) {
				target.exec(migration.sql)
				target.exec(
					`INSERT INTO ${LEDGER} (bundle, name, checksum, applied_at) VALUES (?, ?, ?, ?)`,
					migration.bundle,
					migration.name,
					migration.checksum,
					appliedAt,
				)
			}
			for (const bundle of stale) recordDigest(target, bundle)
			replaceTriggers(target, planned, triggers, log)
			if (target.exec('PRAGMA foreign_key_check').toArray().length > 0) {
				throw new ForeignKeyViolation('a row violates a foreign key')
			}
		})
	} catch (error) {
		if (error instanceof SqliteMigrationError) throw error
		const files = pending.map((migration) => `${migration.bundle}/${migration.name}`).join(', ')
		throw new SqliteMigrationError(
			error instanceof ForeignKeyViolation
				? `SQLite migrations ${files} left a row that violates a foreign key; none of them was applied`
				: `SQLite migrations ${files} failed; none of them was applied`,
			{ cause: error },
		)
	}
	return pending.map((migration) => `${migration.bundle}/${migration.name}`)
}
