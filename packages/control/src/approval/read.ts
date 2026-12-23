// Reading a run's access snapshot at its pinned commit (ADR-0050 §1): the contract graph and `src/db/tables.ts` through
// the static reader of the framework release the application pins (ADR-0062), which executes nothing (ADR-0005), the
// migration list with checksums, and the database code the migrations declare, through the classifier the runner
// applies them with (ADR-0017). A migration the environment applied and the commit changed is refused here, before the
// build, by the checksum rule the runners refuse it with. The contract is read first: one that owns its database
// (ADR-0098) has neither its tables nor its migrations read. Where the provider's database is the application's own
// SQLite, `fabrika.config.ts` at the root is read statically too, for the storage it chooses: Postgres through Hyperdrive
// on Cloudflare (ADR-0065), in whose dialect the migrations are then classified.

import { isProvisioningSecretName, sha256Hex } from '@fabrika/auth-core'
import {
	type ApplicationTarget,
	applicationTarget,
	CONFIG_FILE,
	CONTRACT_FILE,
	CONTRACT_LIMITS,
	isSqlStatementSource,
	lockedRegistryVersion,
	LOCKFILE,
	MIGRATIONS_DIR,
	readSqlStatements,
} from '@fabrika/check/contract'
import {
	applicationDatabaseSchema,
	classifyMigrations,
	type FileAdoption,
	type MigrationDataLoss,
	type MigrationDeviation,
	type MigrationDialect,
	type MigrationSetClassification,
} from '@fabrika/platform-node/sql'
import type { CommitFiles } from '../github/source/commit-files'
import type { SnapshotContract } from './formats'
import { type ContractReader, FRAMEWORK_PACKAGE, FrameworkReleaseRefused, readerFor, type ReaderOutcome } from './readers'
import { type AccessSnapshot, isBundledMigration, type MigrationEntry, type SqlStatementEntry, storedSnapshotFits, utf8Length } from './snapshot'

/** What one snapshot read may cost: files, rounds of import discovery, bytes per file and in all. */
export const SNAPSHOT_LIMITS = {
	/**
	 * Memory and parse work are bounded by `readerTotalChars` and `readerRounds`, not by this count; each file costs one
	 * read of the commit, a sequential GitHub request on Cloudflare.
	 */
	readerFiles: 512,
	/** Per phase of discovery (`ReaderInputs`). */
	readerRounds: 32,
	/** One module's limit, which every reader of the window holds: an older reader parses what it is given before it counts. */
	readerFileBytes: CONTRACT_LIMITS.moduleBytes,
	/**
	 * The reader's inputs held in memory together: its modules, which the reader bounds by `sourceBytes` only once it
	 * parses them, and their configuration files. A round may name many modules at once.
	 */
	readerTotalChars: 2 * CONTRACT_LIMITS.sourceBytes,
	lockfileBytes: 8 * 1024 * 1024,
	migrations: 1000,
	migrationBytes: 1024 * 1024,
	/** The classifier reads the whole set at once, so its text is held in memory together. */
	migrationsTotalChars: 16 * 1024 * 1024,
	/** The server modules read for SQL statements when a site declares `sql`, and their text in all. */
	sqlSources: 1000,
	sqlSourceChars: 16 * 1024 * 1024,
	/**
	 * The stored size of the statements recorded: `storedSnapshotFits` does not measure a snapshot an older reader read,
	 * so this bound keeps it within `STORED_SNAPSHOT_BYTES` beside that reader's own.
	 */
	sqlStatementBytes: 512 * 1024,
} as const

const MIGRATION_READS_AT_ONCE = 8
const SOURCE_READS_AT_ONCE = 8

/** What the contract reader may ask for: modules, the JSON configurations beside them, `bunfig.toml`. */
const READER_INPUT = /\.(?:[cm]?[jt]s|[jt]sx|json|toml)$/

/**
 * The repository paths a snapshot of the application at `root` may read: the lockfile, the reader's inputs and the
 * migrations. A source that reads the whole commit at once keeps these; `readAccessSnapshot` still asks for exactly
 * what it needs.
 */
export function snapshotReads(root: string): (path: string) => boolean {
	const prefix = root === '' ? '' : `${root}/`
	return (path) => {
		if (!path.startsWith(prefix)) return false
		const relative = path.slice(prefix.length)
		return relative === LOCKFILE || relative.startsWith(MIGRATIONS_DIR) || READER_INPUT.test(relative)
	}
}

/** Lockfiles of other package managers and bun's binary one: Control reads only the text `bun.lock`. */
const OTHER_LOCKFILES: Readonly<Record<string, string>> = {
	'bun.lockb': `it has bun.lockb, which Control does not read; run \`bun install --save-text-lockfile\` and commit ${LOCKFILE}`,
	'package-lock.json': `it has package-lock.json; an application installs with bun, so commit the ${LOCKFILE} that \`bun install\` writes`,
	'yarn.lock': `it has yarn.lock; an application installs with bun, so commit the ${LOCKFILE} that \`bun install\` writes`,
	'pnpm-lock.yaml': `it has pnpm-lock.yaml; an application installs with bun, so commit the ${LOCKFILE} that \`bun install\` writes`,
}

/**
 * The `@fabrika/app` release the application's `bun.lock` resolves, at its root: the framework release whose reader
 * reads the contract. Throws `FrameworkReleaseRefused` with one line when there is no such lockfile or entry.
 */
async function readFrameworkRelease(commit: CommitFiles, inRepository: (path: string) => string): Promise<string> {
	if (!commit.paths.has(inRepository(LOCKFILE))) {
		const other = Object.keys(OTHER_LOCKFILES).find((name) => commit.paths.has(inRepository(name)))
		const reason = other === undefined ? `commit the ${LOCKFILE} that \`bun install\` writes` : OTHER_LOCKFILES[other]
		throw new FrameworkReleaseRefused(`the application root has no ${LOCKFILE}, which names its ${FRAMEWORK_PACKAGE} release; ${reason}`)
	}
	const release = lockedRegistryVersion(await commit.read(inRepository(LOCKFILE), SNAPSHOT_LIMITS.lockfileBytes), FRAMEWORK_PACKAGE)
	if (release === null) throw new FrameworkReleaseRefused(`${LOCKFILE} resolves no npm registry release of ${FRAMEWORK_PACKAGE}`)
	return release
}

/** The text of the application's `bun.lock` at `root`, which a snapshot read of the same commit found. */
export function readLockfile(commit: CommitFiles, root: string): Promise<string> {
	return commit.read(root === '' ? LOCKFILE : `${root}/${LOCKFILE}`, SNAPSHOT_LIMITS.lockfileBytes)
}

/** Why a commit cannot be read as an access snapshot. A fixed code, never text from the checkout. */
export type SnapshotRefusalCode =
	| 'root-invalid'
	| 'contract-too-large'
	| 'contract-invalid'
	| 'contract-unreadable'
	| 'contract-app-mismatch'
	| 'migrations-too-many'
	| 'migrations-too-large'
	| 'migrations-refused'
	| 'migrations-unreadable'
	| 'sources-too-large'
	| 'config-unreadable'

/**
 * The commit cannot be read as an access snapshot. The run log gets only the code and the number of problems: the
 * snapshot is logged before the run's secrets are known, and checkout text can carry one (`fabrika-check` names them).
 */
export class SnapshotRefused extends Error {
	override readonly name = 'SnapshotRefused'

	constructor(readonly code: SnapshotRefusalCode, readonly problems = 1) {
		super(`snapshot refused (${code}, ${problems} problem${problems === 1 ? '' : 's'})`)
	}
}

/** The commit has no `fabrika.contract.ts`. Fabrika deploys an application only with a contract (ADR-0050). */
export class ContractMissing extends Error {
	override readonly name = 'ContractMissing'

	constructor() {
		super(`the commit has no \`${CONTRACT_FILE}\`; Fabrika deploys an application only with a contract`)
	}
}

const APPLIED_MIGRATION_ALLOWED = 'as applied and put the change in a new migration (`bunx fabrika db new <slug>`)'

/**
 * Migrations the environment applied whose text changed since: every runner refuses the deploy (ADR-0017), but only
 * after the build. `lines` holds one line per file, under the application root.
 */
export class AppliedMigrationsChanged extends Error {
	override readonly name = 'AppliedMigrationsChanged'
	readonly lines: readonly string[]

	constructor(readonly files: readonly string[]) {
		const one = files.length === 1
		super(
			`${one ? 'an applied migration' : `${files.length} applied migrations`} changed: ${files.join(', ')}; leave ${
				one ? 'it' : 'each'
			} ${APPLIED_MIGRATION_ALLOWED}`,
		)
		this.lines = files.map((file) => `${file}: an applied migration changed; leave it ${APPLIED_MIGRATION_ALLOWED}`)
	}
}

/** What `readAccessSnapshot` knows of the environment's migrations, and the dialect it classifies them in. */
export interface SnapshotReadOptions {
	/**
	 * The migrations the environment's published snapshot holds: as the runner skips an applied file, a refused statement
	 * in one of them, unchanged, does not refuse the read.
	 */
	readonly settled?: readonly MigrationEntry[]
	/** The migrations the environment's database applied, each as it ran: a file among them whose text changed is refused. */
	readonly applied?: readonly MigrationEntry[]
	/**
	 * The database the provider runs the application's migrations on by default. Where it is `sqlite`, the root
	 * `fabrika.config.ts` may choose Postgres instead (`storage`), which the snapshot then records and classifies in.
	 */
	readonly dialect?: MigrationDialect
}

/**
 * The dialect a snapshot's migrations are classified in: Postgres when it chose Postgres storage, else the provider's.
 * Every caller that classifies a snapshot's migrations again takes it from here, per environment.
 */
export function snapshotDialect(snapshot: Pick<AccessSnapshot, 'storage'>, providerDialect: MigrationDialect): MigrationDialect {
	return snapshot.storage === 'postgres' ? 'postgres' : providerDialect
}

/**
 * The snapshot of the application at `root` (repository-relative, `''` for the root) in `commit`. A commit without
 * `fabrika.contract.ts` is refused (`ContractMissing`), whatever its configuration says, and one that changed an
 * `applied` migration (`AppliedMigrationsChanged`).
 */
export async function readAccessSnapshot(
	commit: CommitFiles,
	root: string,
	appId: string,
	{ settled = [], applied = [], dialect = 'postgres' }: SnapshotReadOptions = {},
): Promise<AccessSnapshot> {
	const inRepository = (path: string): string => (root === '' ? path : `${root}/${path}`)
	const exists = (path: string): boolean => commit.paths.has(inRepository(path))
	if (!exists(CONTRACT_FILE)) throw new ContractMissing()
	const framework = await readFrameworkRelease(commit, inRepository)
	const reader = await readerFor(framework)
	const files = new Map<string, string>()
	let chars = 0
	// Each phase of discovery (the contract's graph, then the tables') has its own rounds; files and bytes are bounded in all.
	let phase = 0
	let round = 0
	for (;;) {
		const { paths: missing, phase: asked } = reader.inputs(files, exists)
		if (missing.length === 0) break
		if (asked > phase) {
			phase = asked
			round = 0
		}
		if (round >= SNAPSHOT_LIMITS.readerRounds || files.size + missing.length > SNAPSHOT_LIMITS.readerFiles) {
			throw new SnapshotRefused('contract-too-large')
		}
		round++
		for (const path of missing) {
			const text = await commit.read(inRepository(path), SNAPSHOT_LIMITS.readerFileBytes)
			chars += text.length
			if (chars > SNAPSHOT_LIMITS.readerTotalChars) throw new SnapshotRefused('contract-too-large')
			files.set(path, text)
		}
	}
	const { contract: read, accessTables } = readContract(reader, files, exists)
	if (read.contract.app !== appId) {
		throw new SnapshotRefused('contract-app-mismatch')
	}
	const { storage, provisioningSecret } = dialect === 'sqlite' ? await readStorage(commit, inRepository) : {}
	// An application that owns its database (ADR-0098) runs its own migrations: the platform reads none of them.
	const migrations = read.contract.database === 'owned' ? [] : await readMigrations(commit, root)
	const changed = changedAppliedMigrations(applied, migrations)
	if (changed.length > 0) throw new AppliedMigrationsChanged(changed.map((name) => `${MIGRATIONS_DIR}${name}`))
	const migrationDialect = snapshotDialect(storage === undefined ? {} : { storage }, dialect)
	const { databaseCode, fileAdoptions, dataLoss } = readDatabaseCode(migrations, appId, settled, accessTables, migrationDialect)
	const declaresSql = Object.values(read.contract.declared ?? {}).some((reach) => reach.sql !== null)
	const sqlStatements = declaresSql ? await readSqlStatementEntries(commit, root, files) : undefined
	const snapshot: AccessSnapshot = {
		version: 1,
		...read,
		migrations: migrations.map(({ name, checksum }) => ({ name, checksum })),
		...(databaseCode.length === 0 ? {} : { databaseCode }),
		...(fileAdoptions.length === 0 ? {} : { fileAdoptions }),
		...(dataLoss.length === 0 ? {} : { dataLoss }),
		...(sqlStatements === undefined ? {} : { sqlStatements }),
		...(storage === undefined ? {} : { storage }),
		...(provisioningSecret === undefined ? {} : { provisioningSecret }),
		checker: reader.checker,
		framework,
	}
	// Refused here, where the run log names it, rather than by the database when the run records it.
	if (!storedSnapshotFits(snapshot)) throw new SnapshotRefused('contract-too-large')
	return snapshot
}

/**
 * The storage the root `fabrika.config.ts` chooses, read statically with this platform's reader as the checker reads it
 * (`applicationTarget`): `postgres` only when a Cloudflare `defineApp` argument states `database: { kind: 'postgres', … }`.
 * Every other config, an argument the read cannot follow (`unsettled`; the deployer refuses a loaded `database` Control
 * did not approve) and a root without one choose none. A `database` the read sees but cannot settle is refused: the
 * deployer would load a database Control never approved.
 */
async function readStorage(
	commit: CommitFiles,
	inRepository: (path: string) => string,
): Promise<{ readonly storage?: 'postgres'; readonly provisioningSecret?: string }> {
	if (!commit.paths.has(inRepository(CONFIG_FILE))) return {}
	const text = await commit.read(inRepository(CONFIG_FILE), SNAPSHOT_LIMITS.readerFileBytes)
	let target: ApplicationTarget
	try {
		target = applicationTarget(new Map([[CONFIG_FILE, text]]))
	} catch {
		// An unexpected reader error may quote the checkout; only the code leaves this function.
		throw new SnapshotRefused('config-unreadable')
	}
	if (target.unreadable !== undefined) throw new SnapshotRefused('config-unreadable')
	if (!target.cloudflare || target.dialect !== 'postgres') return {}
	// The reader settles a Postgres `database` only with its secret's name; one without is not read. A name the stored
	// snapshot cannot parse back (`PROVISIONING_SECRET_NAME`) would make the published environment unreadable on every
	// later path, so it is refused here, before anything is stored.
	if (target.provisioningSecret === undefined || !isProvisioningSecretName(target.provisioningSecret)) {
		throw new SnapshotRefused('config-unreadable')
	}
	return { storage: 'postgres', provisioningSecret: target.provisioningSecret }
}

function readContract(
	reader: ContractReader,
	files: ReadonlyMap<string, string>,
	exists: (path: string) => boolean,
): { readonly contract: SnapshotContract; readonly accessTables: readonly string[] } {
	let outcome: ReaderOutcome
	try {
		outcome = reader.read(files, exists)
	} catch {
		// An unexpected reader error may quote the checkout; only the code leaves this function.
		throw new SnapshotRefused('contract-unreadable')
	}
	if (!outcome.ok) throw new SnapshotRefused('contract-invalid', outcome.problems)
	return { contract: outcome.contract, accessTables: outcome.accessTables }
}

/**
 * The SQL statements of every server module of the application at `root`, in file and line order. A module the contract
 * reader read is not read again. A module the parser refuses is one entry over its whole text, so any edit of it shows.
 */
async function readSqlStatementEntries(commit: CommitFiles, root: string, read: ReadonlyMap<string, string>): Promise<SqlStatementEntry[]> {
	const prefix = root === '' ? '' : `${root}/`
	const files = [...commit.paths].filter((path) => path.startsWith(prefix)).map((path) => path.slice(prefix.length)).filter(isSqlStatementSource)
		.sort()
	if (files.length > SNAPSHOT_LIMITS.sqlSources) throw new SnapshotRefused('sources-too-large')
	const entries: SqlStatementEntry[] = []
	let chars = 0
	for (let start = 0; start < files.length; start += SOURCE_READS_AT_ONCE) {
		const batch = files.slice(start, start + SOURCE_READS_AT_ONCE)
		const texts = await Promise.all(
			batch.map((file) => read.get(file) ?? commit.read(`${prefix}${file}`, SNAPSHOT_LIMITS.readerFileBytes)),
		)
		for (const [index, file] of batch.entries()) {
			const text = texts[index] ?? ''
			chars += text.length
			if (chars > SNAPSHOT_LIMITS.sqlSourceChars) throw new SnapshotRefused('sources-too-large')
			const statements = readSqlStatements(file, text)
			if (statements === null) entries.push({ file, line: 0, digest: sha256Hex(text) })
			else entries.push(...statements.map(({ line, text }) => ({ file, line, digest: sha256Hex(text) })))
		}
	}
	if (utf8Length(JSON.stringify(entries)) > SNAPSHOT_LIMITS.sqlStatementBytes) throw new SnapshotRefused('sources-too-large')
	return entries
}

/**
 * The deviations, file adoptions and data loss of every migration file, classified as one set against the application's schema,
 * as the runner classifies them before it applies one. A refused statement in a file not yet settled fails the read:
 * the runner would refuse the file.
 */
function readDatabaseCode(
	migrations: readonly ReadMigration[],
	appId: string,
	settled: readonly MigrationEntry[],
	accessTables: readonly string[],
	dialect: MigrationDialect,
): { databaseCode: MigrationDeviation[]; fileAdoptions: FileAdoption[]; dataLoss: MigrationDataLoss[] } {
	if (migrations.length === 0) return { databaseCode: [], fileAdoptions: [], dataLoss: [] }
	let classified: MigrationSetClassification
	try {
		classified = classifyMigrations(migrations, applicationDatabaseSchema(appId), { accessTables: new Set(accessTables), dialect })
	} catch {
		// An unexpected classifier error may quote the checkout; only the code leaves this function.
		throw new SnapshotRefused('migrations-unreadable')
	}
	const settledChecksums = new Map(settled.map((entry) => [entry.name, entry.checksum]))
	const pending = new Set(migrations.filter((migration) => settledChecksums.get(migration.name) !== migration.checksum).map(({ name }) => name))
	const refused = classified.files.filter((file) => pending.has(file.file)).reduce((count, file) => count + file.refused.length, 0)
	if (refused > 0) throw new SnapshotRefused('migrations-refused', refused)
	return {
		databaseCode: classified.files.flatMap((file) => file.deviations),
		fileAdoptions: classified.files.flatMap((file) => file.adoptions),
		dataLoss: classified.files.flatMap((file) => file.dataLoss),
	}
}

/**
 * The runners' checksum rule (ADR-0017): a file the ledger records refuses the deploy when the SHA-256 of its text
 * differs, byte for byte, line ends and whitespace included, except a leading UTF-8 BOM: the commit's decoder drops it
 * and the Postgres runner keeps it, so a BOM-only edit is left to the runner. A recorded file the commit no longer holds
 * is tolerated, as both runners tolerate a database ahead of the code; a file no runner applies is not compared.
 */
function changedAppliedMigrations(applied: readonly MigrationEntry[], migrations: readonly MigrationEntry[]): string[] {
	const recorded = new Map(applied.filter(({ name }) => isBundledMigration(name)).map((entry) => [entry.name, entry.checksum]))
	return migrations.filter(({ name, checksum }) => recorded.has(name) && recorded.get(name) !== checksum).map(({ name }) => name)
}

interface ReadMigration extends MigrationEntry {
	readonly sql: string
}

/** Every file under the migrations directory, with its text and the SHA-256 of it. */
async function readMigrations(commit: CommitFiles, root: string): Promise<ReadMigration[]> {
	const directory = root === '' ? MIGRATIONS_DIR : `${root}/${MIGRATIONS_DIR}`
	const paths = [...commit.paths].filter((path) => path.startsWith(directory)).sort()
	if (paths.length > SNAPSHOT_LIMITS.migrations) {
		throw new SnapshotRefused('migrations-too-many')
	}
	const migrations: ReadMigration[] = []
	let total = 0
	for (let start = 0; start < paths.length; start += MIGRATION_READS_AT_ONCE) {
		const batch = paths.slice(start, start + MIGRATION_READS_AT_ONCE)
		migrations.push(
			...await Promise.all(batch.map(async (path) => {
				const sql = await commit.read(path, SNAPSHOT_LIMITS.migrationBytes)
				return { name: path.slice(directory.length), checksum: sha256Hex(sql), sql }
			})),
		)
		total += migrations.slice(start).reduce((sum, migration) => sum + migration.sql.length, 0)
		if (total > SNAPSHOT_LIMITS.migrationsTotalChars) throw new SnapshotRefused('migrations-too-large')
	}
	return migrations
}
