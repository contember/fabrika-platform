// @fabrika/db/testing — the database test kit of an application, for test files only (`@fabrika/check` refuses it
// anywhere else). A test database is a fresh schema with its own role family, migrated by the real runner and used as
// its runtime role; the isolation fixtures seed rows in two disjoint containment chains, and the table probe reaches a
// table by name with every runtime check of a store.

import {
	applicationDatabaseRoles,
	applicationRuntimeUrl,
	ConnectionCapacityError,
	DEFAULT_CONNECTION_WAIT_MS,
	definePostgresApplicationMigrations,
	dropApplicationDatabase,
	isConnectionCapacityError,
	type PostgresApplicationMigrations,
	withConnectionCapacity,
} from '@fabrika/platform-node'
import { type ReservedSQL, SQL } from 'bun'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { z } from 'zod/v4'
import { type CatalogColumn, introspectSchema } from './codegen'
import { applicationSchema, Database, openFirstConnection } from './database'
import type { Primitive } from './description'
import { HYPERDRIVE_CLIENT_OPTIONS, type HyperdriveClient, openHyperdrive } from './hyperdrive'
import type { LiveTables } from './live-tables'
import { postgresLiveTriggers } from './live-triggers'
import { FILES_TABLE, FRAMEWORK_MIGRATION_BUNDLE, FRAMEWORK_MIGRATIONS } from './migrations'
import { openPostgres, type PostgresOptions } from './postgres'
import { refuseInProduction } from './production'
import type { TableProbe } from './store'
import { takesLiveTriggers } from './testing-live'
import {
	type CheckConstraint,
	checkLimit,
	type CheckLiteral,
	foreignKeyLimit,
	groupsWhere,
	type InsertedRow,
	MAX_REMOVED_ROWS,
	probeTable,
	randomHex,
	removalLimit,
	seedBinding,
	type SeedColumn,
	type SeedingBackend,
	type SeedLimitError,
	type TestDatabase,
	testSeeding,
	typeLimit,
	uniqueValueLimit,
} from './testing-shared'

export { ChildTable, defineChildStore, defineStore, DimensionTable, type TableProbe } from './store'
export {
	type ApplicationRow,
	type IsolationWorlds,
	type SampleValue,
	type ScopeValues,
	SEEDED_OBJECT_VERSION,
	type SeededApplicationRows,
	type SeededRow,
	SeedLimitError,
	type TestDatabase,
	type WorldRow,
} from './testing-shared'

const MODULE = '@fabrika/db/testing'
refuseInProduction(MODULE)
const release = process.env['FABRIKA_RELEASE']
if (release !== undefined && release !== '') {
	throw new Error(`${MODULE} is a test helper and does not load in a release (FABRIKA_RELEASE is set)`)
}

export const TEST_POSTGRES_URL = 'FABRIKA_TEST_POSTGRES_URL'
/** Set to `1` by the platform build: a missing test database is then a failure, not a skip. */
export const TEST_POSTGRES_REQUIRED = 'FABRIKA_TEST_POSTGRES_REQUIRED'

export interface TestDatabaseOptions {
	/** The application's `db/migrations/` directory. */
	readonly migrations: string | URL
	/** The test file, for the skip message. */
	readonly label: string
	/**
	 * How long to wait for free connection slots, in ms, before the file fails saying so; `DEFAULT_CONNECTION_WAIT_MS` by
	 * default. Once one file of a process gave up, every later one fails at once.
	 */
	readonly connectionWaitMs?: number
	/** What the contract tells of its tables' changes (`contractLiveTables`): the database gets the triggers a deploy gives it. */
	readonly live?: LiveTables
	/**
	 * How many connections the application's data layer may hold at once: 2 by default, as a test does one thing at a
	 * time. More is for a server that runs jobs beside requests; Bun's pool opens them all at once.
	 */
	readonly runtimeConnections?: number
}

/**
 * The driver the runtime role's connections use: Bun.SQL through `openPostgres` by default (`bun`), or `postgres-js`:
 * postgres.js through `openHyperdrive`, unprepared, as a Cloudflare Worker reaches Postgres through Hyperdrive. The
 * framework's own suites run once with each (`test:postgres-js`), so the two engines answer alike.
 */
export const TEST_POSTGRES_DRIVER = 'FABRIKA_TEST_POSTGRES_DRIVER'

/**
 * `host:port` of a pooler in transaction mode (PgBouncer, as Hyperdrive pools) in front of the server
 * `FABRIKA_TEST_POSTGRES_URL` names, which authenticates the same roles. When set, the engine's connections go through
 * it (`openTestPostgres`, a test database's runtime role, `hyperdrive.test.ts`'s clients); the provisioning connection,
 * the migrations and the seeder still reach the server directly, as a deploy does. `test:pooler` starts one.
 */
export const TEST_POSTGRES_POOLER = 'FABRIKA_TEST_POSTGRES_POOLER'

/** Whether `FABRIKA_TEST_POSTGRES_DRIVER` selects postgres.js; any value but the two names is refused. */
export function testUsesPostgresJs(): boolean {
	const driver = process.env[TEST_POSTGRES_DRIVER] ?? ''
	if (driver === '' || driver === 'bun') return false
	if (driver === 'postgres-js') return true
	throw new Error(`${TEST_POSTGRES_DRIVER} must be bun or postgres-js`)
}

/** `url` with its host and port replaced by `FABRIKA_TEST_POSTGRES_POOLER`'s, when that is set; `url` otherwise. */
export function pooledTestUrl(url: string): string {
	const pooler = process.env[TEST_POSTGRES_POOLER] ?? ''
	if (pooler === '') return url
	const match = /^([^:/\s]+):(\d+)$/.exec(pooler)
	if (match === null) throw new Error(`${TEST_POSTGRES_POOLER} must be host:port`)
	const pooled = new URL(url)
	pooled.hostname = match[1] ?? ''
	pooled.port = match[2] ?? ''
	return pooled.toString()
}

/** The part of a postgres.js client the test kit uses. */
interface PostgresJsClient extends HyperdriveClient {
	end(options?: { readonly timeout?: number }): Promise<void>
}

function isPostgresJsClient(value: unknown): value is PostgresJsClient {
	if (typeof value !== 'function' || typeof Reflect.get(value, 'reserve') !== 'function' || typeof Reflect.get(value, 'end') !== 'function') {
		return false
	}
	const options: unknown = Reflect.get(value, 'options')
	return typeof options === 'object' && options !== null && typeof Reflect.get(options, 'parsers') === 'object'
}

/**
 * A postgres.js client opened on its first reservation, so the opener stays synchronous. The module is named by a
 * variable: an application's tests never load postgres.js, and its type checker never resolves it.
 */
function lazyPostgresJs(url: string, options: { readonly max: number; readonly searchPath?: string }): PostgresJsClient {
	let opened: Promise<PostgresJsClient> | undefined
	// The engine's hooks, set before the client is open, reach it from here; its parsers, read after a reservation, too.
	const hooks: { -readonly [Name in keyof HyperdriveClient['options']]: HyperdriveClient['options'][Name] } = { parsers: {} }
	const open = async (): Promise<PostgresJsClient> => {
		const specifier = 'postgres'
		const loaded: unknown = await import(specifier)
		const factory: unknown = typeof loaded === 'object' && loaded !== null ? Reflect.get(loaded, 'default') : undefined
		if (typeof factory !== 'function') throw new Error('postgres.js has no default export')
		const connection = options.searchPath === undefined ? undefined : { search_path: options.searchPath }
		const client: unknown = factory(url, {
			...HYPERDRIVE_CLIENT_OPTIONS,
			max: options.max,
			onnotice: () => undefined,
			connection,
			debug: hooks.debug,
			onclose: hooks.onclose,
		})
		if (!isPostgresJsClient(client)) throw new Error('postgres.js returned no client')
		hooks.parsers = client.options.parsers
		return client
	}
	return {
		reserve: async (reserveOptions) => {
			opened ??= open()
			return (await opened).reserve(reserveOptions)
		},
		options: hooks,
		end: async (endOptions) => {
			if (opened !== undefined) await (await opened).end(endOptions)
		},
	}
}

/**
 * The framework's own suites' connection to a schema they created: `openPostgres`, or with
 * `FABRIKA_TEST_POSTGRES_DRIVER=postgres-js` the Hyperdrive engine over postgres.js, through
 * `FABRIKA_TEST_POSTGRES_POOLER` when that is set. Such a suite connects as a role without a default search_path (the
 * superuser of its own schema), so postgres.js gets `schema` as a startup parameter, which a pooler must pass on
 * (PgBouncer's `track_extra_parameters`). Hyperdrive documents no startup parameters, so the runtime never sends one:
 * `testDatabase`'s runtime role, whose default `search_path` is its schema, needs none. `Database#close()` ends the
 * client either way.
 */
export function openTestPostgres(options: PostgresOptions): Database {
	const url = pooledTestUrl(options.url)
	if (!testUsesPostgresJs()) return openPostgres({ ...options, url })
	const client = lazyPostgresJs(url, { max: options.max ?? 10, searchPath: options.schema })
	return openHyperdrive({ schema: options.schema, client: () => client, end: () => client.end() })
}

/** The runtime role's database of a test database, through the driver `FABRIKA_TEST_POSTGRES_DRIVER` selects. */
function openRuntimeDatabase(runtimeUrl: string, schema: string, max: number): Database {
	const url = pooledTestUrl(runtimeUrl)
	if (!testUsesPostgresJs()) return openPostgres({ url, schema, max })
	const client = lazyPostgresJs(url, { max })
	return openHyperdrive({ schema, client: () => client, end: () => client.end() })
}

/** Set once a test database of this process gave up waiting for a connection slot. */
let capacityExhausted: ConnectionCapacityError | undefined

const TEXT_TYPES: ReadonlySet<string> = new Set(['text', 'varchar', 'bpchar'])
const NUMBER_TYPES: ReadonlySet<string> = new Set(['int2', 'int4', 'int8', 'float4', 'float8', 'numeric'])

function quoted(identifier: string): string {
	return `"${identifier}"`
}

const DAY_MS = 86_400_000

/**
 * A sample for a required column the test does not care about, by the types `@fabrika/db/codegen` accepts; `variant`
 * above 0 is another value of the type (`SeedColumn.sample`).
 */
function sampleOf(table: string, column: CatalogColumn, variant: number): Primitive {
	if (column.type_type === 'e') {
		const label = column.enum_labels[variant % Math.max(column.enum_labels.length, 1)]
		if (label !== undefined) {
			return label
		}
	}
	const type = column.type_name
	if (type === 'uuid') return crypto.randomUUID()
	if (TEXT_TYPES.has(type)) return `s${randomHex()}`
	// Bun.SQL reads an int8 and a numeric as text.
	if (NUMBER_TYPES.has(type)) return type === 'int8' || type === 'numeric' ? String(1 + variant) : 1 + variant
	if (type === 'bool') return variant % 2 === 1
	// ISO text, not a Date: the seed binds past the layer's compiler, where Bun.SQL would send Date#toString(). A day is
	// `YYYY-MM-DD`, since the probe's insert sends it through the layer, which takes a `date` only so.
	if (type === 'date') return new Date(Date.now() + variant * DAY_MS).toISOString().slice(0, 10)
	if (type === 'timestamp' || type === 'timestamptz') return new Date(Date.now() + variant * 1000).toISOString()
	if (type === 'time' || type === 'timetz') return `12:00:${String(variant % 60).padStart(2, '0')}`
	if (type === 'interval') return `${1 + variant} hour`
	// A JSON string: a seed value has no object form, and `seedBinding` writes it as the layer would.
	if (type === 'jsonb') return variant === 0 ? 'sample' : `sample-${variant}`
	throw typeLimit(table, column.column_name, type)
}

/** A catalog column as the seeding reads it. */
function seedColumn(column: CatalogColumn): SeedColumn {
	return {
		table: column.table_name,
		name: column.column_name,
		type: column.type_name,
		nullable: column.nullable,
		defaulted: column.generated !== 'no',
		text: column.type_type !== 'e' && TEXT_TYPES.has(column.type_name),
		uuid: column.type_name === 'uuid',
		number: column.type_type !== 'e' && NUMBER_TYPES.has(column.type_name),
		json: column.type_type === 'b' && column.type_category !== 'A' && column.type_name === 'jsonb',
		sample: (variant) => sampleOf(column.table_name, column, variant),
	}
}

const checkRows = z.array(z.object({ name: z.string(), table_name: z.string(), definition: z.string(), columns: z.array(z.string()) }))

/** Every CHECK constraint of the schema's tables, with its definition as Postgres prints it. */
const CHECK_QUERY = `
SELECT c.conname::text AS name, r.relname::text AS table_name, pg_get_constraintdef(c.oid) AS definition,
	ARRAY(SELECT a.attname::text FROM pg_attribute a WHERE a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey) ORDER BY a.attnum) AS columns
FROM pg_constraint c
JOIN pg_class r ON r.oid = c.conrelid
JOIN pg_namespace n ON n.oid = r.relnamespace
WHERE n.nspname = $1 AND c.contype = 'c'
ORDER BY r.relname, c.conname
`

const uniqueRows = z.array(z.object({ name: z.string(), table_name: z.string(), columns: z.array(z.string()), nulls_not_distinct: z.boolean() }))

/**
 * Every unique index of the schema's tables (a primary key's and a UNIQUE constraint's are one) whose key columns are all
 * plain columns and that has no predicate, with its key columns: the first `indnkeyatts` of `indkey`, never an `INCLUDE`
 * column. An index on an expression (`indexprs`) or a partial one (`indpred`) is left out.
 */
const UNIQUE_QUERY = `
SELECT i.relname::text AS name, r.relname::text AS table_name, x.indnullsnotdistinct AS nulls_not_distinct,
	ARRAY(
		SELECT a.attname::text FROM pg_attribute a
		WHERE a.attrelid = x.indrelid AND a.attnum = ANY ((x.indkey::int2[])[0:x.indnkeyatts - 1])
		ORDER BY a.attnum
	) AS columns
FROM pg_index x
JOIN pg_class i ON i.oid = x.indexrelid
JOIN pg_class r ON r.oid = x.indrelid
JOIN pg_namespace n ON n.oid = r.relnamespace
WHERE n.nspname = $1 AND x.indisunique AND x.indexprs IS NULL AND x.indpred IS NULL
ORDER BY r.relname, i.relname
`

const typeRows = z.array(z.object({ table_name: z.string(), column_name: z.string(), type: z.string() }))

/** Every column of the schema's tables with its type as Postgres writes it (`smallint`, `numeric(3,0)`): a cast keeps its range and scale. */
const TYPE_QUERY = `
SELECT r.relname::text AS table_name, a.attname::text AS column_name, format_type(a.atttypid, a.atttypmod) AS type
FROM pg_attribute a
JOIN pg_class r ON r.oid = a.attrelid
JOIN pg_namespace n ON n.oid = r.relnamespace
WHERE n.nspname = $1 AND r.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped
`

const nextRows = z.array(z.object({ next: z.union([z.number(), z.string(), z.bigint()]).nullable() }))

/** SQLSTATE `numeric_value_out_of_range`: the column's type holds no such number. */
const OUT_OF_RANGE = '22003'

const referrerRows = z.array(z.object({ table_name: z.string(), columns: z.array(z.string()), refs: z.array(z.string()) }))

/** Every foreign key of the schema's tables that references the table `$2`, with its columns and the ones it references, in order. */
const REFERRER_QUERY = `
SELECT r.relname::text AS table_name,
	ARRAY(SELECT a.attname::text FROM unnest(c.conkey) WITH ORDINALITY k(attnum, ord) JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum ORDER BY k.ord) AS columns,
	ARRAY(SELECT a.attname::text FROM unnest(c.confkey) WITH ORDINALITY k(attnum, ord) JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.attnum ORDER BY k.ord) AS refs
FROM pg_constraint c
JOIN pg_class r ON r.oid = c.conrelid
JOIN pg_namespace n ON n.oid = r.relnamespace
JOIN pg_class t ON t.oid = c.confrelid
WHERE n.nspname = $1 AND t.relnamespace = n.oid AND t.relname = $2 AND c.contype = 'f'
ORDER BY r.relname, c.conname
`

// A row's ctid is its place, unique in a table: an application migration creates no partitioned table (ADR-0017).
const ctidRows = z.array(z.object({ ctid: z.string() }))

/** Ctids as one array literal parameter, `{"(0,1)","(0,2)"}`: the driver mis-binds a JS array. */
const tidArray = (ctids: Iterable<string>): string => `{${[...ctids].map((ctid) => `"${ctid}"`).join(',')}}`

/**
 * `CHECK ((status = ANY (ARRAY['open'::text, 'done'::text])))` or `CHECK ((rate = ANY (ARRAY[0, 12])))`, a one-column
 * `IN` list as Postgres prints it.
 */
const IN_LIST = /^CHECK \(\(\(?"?([^"()\s]+)"?\)?(?:::[a-z ]+)? = ANY \(\(?ARRAY\[(.+)\]\)?(?:::[a-z ]+\[\])?\)\)\)$/
const LITERAL = /'((?:[^']|'')*)'::([a-z ]+)/g
const QUOTED_ITEM = /^\(?'((?:[^']|'')*)'::([a-z ]+)\)?$/
const LIST_NUMBER = /^\(?(-?[0-9]+(?:\.[0-9]+)?)\)?(?:::[a-z ]+)?$/
/** A string literal of a printed definition, or a number outside one that no name or other number touches. */
const DEFINITION_LITERAL = /'((?:[^']|'')*)'(?:::([a-z ]+))?|(?<![\w$."])(-?[0-9]+(?:\.[0-9]+)?)(?![\w$.])/g
/** Postgres prints a negative number constant quoted and cast, `'-5'::integer`. */
const NUMBER_CAST = /^(?:smallint|integer|bigint|numeric|real|double precision)$/
const NUMBER_TEXT = /^-?[0-9]+(?:\.[0-9]+)?$/

/** A quoted constant of a printed definition: a number where it is cast to a number type, else its text. */
function quotedValue(quoted: string, cast: string | undefined): CheckLiteral {
	const text = quoted.replaceAll("''", "'")
	return cast !== undefined && NUMBER_CAST.test(cast.trim()) && NUMBER_TEXT.test(text) ? Number(text) : text
}

/** The values of a one-column `IN` list, or none for any other CHECK. */
function listedValues(definition: string, columns: readonly string[]): CheckLiteral[] {
	const listed = IN_LIST.exec(definition)
	if (listed === null || columns.length !== 1 || listed[1] !== columns[0]) return []
	const items = listed[2] ?? ''
	const quoted = [...items.matchAll(LITERAL)]
	// A text list is read by its literals, which may hold the separator; a number list item by item.
	if (quoted.some((match) => !NUMBER_CAST.test((match[2] ?? '').trim()))) return quoted.map((match) => quotedValue(match[1] ?? '', match[2]))
	const numbers = items.split(', ').map((item) => {
		const constant = QUOTED_ITEM.exec(item)
		if (constant !== null) return quotedValue(constant[1] ?? '', constant[2])
		const number = LIST_NUMBER.exec(item)?.[1]
		return number === undefined ? undefined : Number(number)
	})
	return numbers.every((number) => typeof number === 'number') ? numbers.filter((number) => typeof number === 'number') : []
}

/** Every text and number literal of a CHECK as Postgres prints it. */
function definitionLiterals(definition: string): CheckLiteral[] {
	return [...definition.matchAll(DEFINITION_LITERAL)].map((match) => match[1] === undefined ? Number(match[3]) : quotedValue(match[1], match[2]))
}

/** A CHECK or foreign key violation of a seeded row, as the generator limit it is; `undefined` for any other failure. */
function seedLimit(error: unknown, table: string): SeedLimitError | undefined {
	if (!(error instanceof SQL.PostgresError)) return undefined
	const constraint = error.constraint ?? 'unnamed'
	if (error.errno === '23514') return checkLimit(constraint, table)
	if (error.errno === '23503') return foreignKeyLimit(constraint, table)
	if (error.errno === '23505') return uniqueValueLimit(constraint, table)
	return undefined
}

/**
 * The throwaway schemas, `app_test_<8 hex>_<16 hex>`, and their roles `app_test_…` and `run_test_…`; nothing else is ever
 * reclaimed. The first part is the OID of the database the family lives in: roles are the server's, the lock that holds
 * a family is one database's, so only the name tells a run elsewhere whose a role is, from the moment the role exists.
 * A family an earlier release named carries no OID, so its schema is what tells.
 */
const TEST_SCHEMA = /^app_test_(?:([0-9a-f]{8})_)?[0-9a-f]{16}$/
const TEST_ROLE = /^(?:app|run)_(test_(?:[0-9a-f]{8}_)?[0-9a-f]{16})$/
/**
 * Why an abandoned family is left alone: `DROP ROLE` of a role that still owns something in another database of the
 * cluster, and a family another provisioner created, which only it administers.
 */
const LEFT_TO_ITS_OWNER: ReadonlySet<unknown> = new Set(['2BP01', '42501'])

/** The session-level advisory lock that holds a throwaway schema: the first 48 bits of SHA-256 of its name, plus one. */
function schemaLockKey(schema: string): string {
	return String(createHash('sha256').update(`fabrika-test-schema:${schema}`, 'utf8').digest().readUIntBE(0, 6) + 1)
}

/** The application id whose schema is `schema`: `test-<8 hex>-<16 hex>`. */
function testAppId(schema: string): string {
	return schema.slice('app_'.length).replaceAll('_', '-')
}

const nameRows = z.array(z.object({ name: z.string() }))
const foundRows = z.array(z.object({ kind: z.enum(['database', 'schema', 'role']), name: z.string() }))
/** A database's OID as a family's name carries it: unlike its name, not reused until the server's counter wraps around. */
const DATABASE_ID = `lpad(to_hex(oid::bigint), 8, '0')`
const lockRows = z.array(z.object({ locked: z.boolean() }))

/** The id of the database `sql` is connected to, which nobody can drop and create anew while it is. */
async function databaseId(sql: ReservedSQL): Promise<string> {
	const [row] = nameRows.parse(await sql.unsafe(`SELECT ${DATABASE_ID} AS name FROM pg_database WHERE datname = current_database()`))
	if (row === undefined) throw new Error('the test database is not listed in pg_database')
	return row.name
}

/**
 * Drops every throwaway schema and role family of this database, `home`, whose lock can be taken: its run ended without
 * `close` (a crash, a kill). A family whose lock is held belongs to a live run, perhaps in another process, and is never
 * touched. Neither is one of another database: its lock means nothing here, and its run may just have created the role.
 * Of a family whose database is gone, which has no run, any database's run drops the roles; a schema of that name here is
 * no throwaway one.
 */
async function reclaimAbandonedSchemas(lock: ReservedSQL, url: string, home: string): Promise<void> {
	// One statement, one snapshot: a role it lists was created in a database it lists, unless that one was dropped.
	const found = foundRows.parse(
		await lock.unsafe(
			`SELECT 'database' AS kind, ${DATABASE_ID} AS name FROM pg_database
			UNION ALL SELECT 'schema', nspname FROM pg_namespace WHERE nspname LIKE 'app\\_test\\_%'
			UNION ALL SELECT 'role', rolname FROM pg_roles WHERE rolname LIKE 'app\\_test\\_%' OR rolname LIKE 'run\\_test\\_%'`,
		),
	)
	const databases = new Set<string>()
	const here = new Set<string>()
	const families = new Set<string>()
	for (const { kind, name } of found) {
		if (kind === 'database') databases.add(name)
		if (kind === 'schema') here.add(name)
		const family = kind === 'schema' ? name : kind === 'role' ? `app_${TEST_ROLE.exec(name)?.[1] ?? ''}` : ''
		if (TEST_SCHEMA.test(family)) families.add(family)
	}
	for (const schema of families) {
		const of = TEST_SCHEMA.exec(schema)?.[1]
		const ours = of === undefined ? here.has(schema) : of === home
		const orphaned = of !== undefined && !databases.has(of) && !here.has(schema)
		if (!ours && !orphaned) continue
		const key = schemaLockKey(schema)
		const [taken] = lockRows.parse(await lock.unsafe('SELECT pg_try_advisory_lock($1::bigint) AS locked', [key]))
		if (taken?.locked !== true) continue
		try {
			await dropApplicationDatabase(url, testAppId(schema))
		} catch (error) {
			if (!(error instanceof SQL.PostgresError)) throw error
			// No lock spans the databases, so another database's run may have dropped the same roles meanwhile.
			const dropped = of !== home && !(await familyExists(lock, schema))
			if (!dropped && !LEFT_TO_ITS_OWNER.has(error.errno)) throw error
		} finally {
			await lock.unsafe('SELECT pg_advisory_unlock($1::bigint)', [key])
		}
	}
}

/** Whether anything of the family of `schema` is left: a role on the server, or the schema in this database. */
async function familyExists(sql: ReservedSQL, schema: string): Promise<boolean> {
	const { migration, runtime } = applicationDatabaseRoles(testAppId(schema))
	const left = await sql.unsafe(
		'SELECT rolname AS name FROM pg_roles WHERE rolname IN ($1, $2) UNION ALL SELECT nspname FROM pg_namespace WHERE nspname = $3',
		[migration, runtime, schema],
	)
	return nameRows.parse(left).length > 0
}

/** Runs every step even when an earlier one throws, then throws what failed. */
async function settleAll(steps: readonly (() => Promise<void>)[]): Promise<void> {
	const failures: unknown[] = []
	for (const step of steps) {
		try {
			await step()
		} catch (error) {
			failures.push(error)
		}
	}
	if (failures.length === 1) throw failures[0]
	if (failures.length > 1) throw new AggregateError(failures, 'several cleanup steps failed')
}

function migrationsDirectory(migrations: string | URL): string {
	return migrations instanceof URL ? fileURLToPath(migrations) : migrations
}

/**
 * A fresh schema with the framework's and the application's migrations applied by the real runner (`@fabrika/platform-node`) as its
 * migration role, connected and seeded as its runtime role, or `null` after the standard skip message when
 * `FABRIKA_TEST_POSTGRES_URL` is unset. That URL is the provisioning credential, which must be able to create roles.
 * With `FABRIKA_TEST_POSTGRES_REQUIRED=1` a missing URL throws instead. The URL is a credential: no message names it.
 */
export async function testDatabase(options: TestDatabaseOptions): Promise<TestDatabase | null> {
	refuseInProduction(MODULE)
	const url = process.env[TEST_POSTGRES_URL] ?? ''
	if (url === '') {
		if (process.env[TEST_POSTGRES_REQUIRED] === '1') {
			throw new Error(`${options.label}: ${TEST_POSTGRES_REQUIRED}=1, but ${TEST_POSTGRES_URL} is unset`)
		}
		// The Zerops build counts this line's text in every framework release's output: never reword it.
		console.warn(`${options.label} skipped: set ${TEST_POSTGRES_URL} to run the Postgres-backed tests`)
		return null
	}
	if (capacityExhausted !== undefined) throw new Error(`${options.label}: ${capacityExhausted.message}; its cases did not run`)
	const waitMs = options.connectionWaitMs ?? DEFAULT_CONNECTION_WAIT_MS
	let opened: OpenedTestDatabase
	try {
		opened = await withConnectionCapacity(
			() => openTestDatabase(url, migrationsDirectory(options.migrations), options.runtimeConnections ?? RUNTIME_CONNECTIONS, options.live),
			{ waitMs },
		)
	} catch (error) {
		if (!(error instanceof ConnectionCapacityError)) throw error
		// The next file of this run would wait as long again for the same full database.
		capacityExhausted = error
		throw new Error(`${options.label}: ${error.message}; its cases did not run`)
	}
	const { schema, lock, seeder, catalog } = opened
	const referrers = new Map<string, Promise<z.infer<typeof referrerRows>>>()
	/** The foreign keys that reference `table`, read from the catalog once. */
	const referrersOf = (table: string): Promise<z.infer<typeof referrerRows>> => {
		let known = referrers.get(table)
		if (known === undefined) {
			known = lock.unsafe(REFERRER_QUERY, [schema, table]).then((rows: unknown) => referrerRows.parse(rows))
			referrers.set(table, known)
			// A failed read is not kept: the next removal reads the catalog again.
			known.catch(() => referrers.delete(table))
		}
		return known
	}
	/**
	 * Deletes the rows `start` names (table → ctids) and every row that refers to one of them, however deep. Rows are
	 * found a level at a time, one statement per table and foreign key, by joining on the key's columns, so no value
	 * leaves the database and comes back as a parameter. Each found row is locked (`FOR UPDATE`) until the transaction
	 * ends: no write moves it to another ctid, and no new row refers to it, before the delete. All go in one statement,
	 * so rows that refer to each other (a reply its notice pins) go together: a foreign key is checked at its end.
	 */
	const removeRows = async (tx: SQL, start: ReadonlyMap<string, readonly string[]>): Promise<void> => {
		const found = new Map<string, Set<string>>()
		let count = 0
		let level = new Map<string, string[]>()
		const add = (table: string, ctid: string): void => {
			let ctids = found.get(table)
			if (ctids === undefined) {
				ctids = new Set()
				found.set(table, ctids)
			}
			if (ctids.has(ctid)) return
			if (++count > MAX_REMOVED_ROWS) throw removalLimit()
			ctids.add(ctid)
			level.set(table, [...(level.get(table) ?? []), ctid])
		}
		for (const [table, ctids] of start) for (const ctid of ctids) add(table, ctid)
		while (level.size > 0) {
			const current = level
			level = new Map()
			for (const [table, ctids] of current) {
				const target = `${quoted(schema)}.${quoted(table)}`
				for (const key of await referrersOf(table)) {
					const on = key.columns.map((column, position) => `r.${quoted(column)} = t.${quoted(key.refs[position] ?? '')}`).join(' AND ')
					const referring = ctidRows.parse(
						await tx.unsafe(
							`SELECT r.ctid::text AS ctid FROM ${quoted(schema)}.${
								quoted(key.table_name)
							} r JOIN ${target} t ON ${on} WHERE t.ctid = ANY($1::tid[]) FOR UPDATE OF r`,
							[tidArray(ctids)],
						),
					)
					for (const referrer of referring) add(key.table_name, referrer.ctid)
				}
			}
		}
		if (found.size === 0) return
		const tables = [...found]
		const deletes = tables.map(([table], index) =>
			`d${index} AS (DELETE FROM ${quoted(schema)}.${quoted(table)} WHERE ctid = ANY($${index + 1}::tid[]))`
		)
		await tx.unsafe(`WITH ${deletes.join(', ')} SELECT 1`, tables.map(([, ctids]) => tidArray(ctids)))
	}
	/**
	 * Runs `statement` on the seeder in a transaction of its own that it always rolls back, and answers what it returned.
	 * Outside a transaction a deferred constraint is judged at the statement's own commit: here, at the statement.
	 */
	const rolledBack = async (statement: string, bindings: unknown[]): Promise<unknown> => {
		// The transaction always ends by throwing this, so `begin` rolls it back.
		const rollback = new Error('the statement is rolled back')
		const outcome: { answered?: { readonly value: unknown } } = {}
		try {
			await seeder.begin(async (tx) => {
				await tx.unsafe('SET CONSTRAINTS ALL IMMEDIATE')
				const value: unknown = await tx.unsafe(statement, bindings)
				outcome.answered = { value }
				throw rollback
			})
		} catch (error) {
			if (error !== rollback) throw error
		}
		if (outcome.answered === undefined) throw new Error('the rolled-back statement answered nothing')
		return outcome.answered.value
	}
	let types: Promise<ReadonlyMap<string, string>> | undefined
	const seedColumns = catalog.map(seedColumn)
	const backend: SeedingBackend = {
		columns: seedColumns,
		checks: async () =>
			checkRows.parse(await lock.unsafe(CHECK_QUERY, [schema])).map((row): CheckConstraint => ({
				name: row.name,
				table: row.table_name,
				columns: row.columns,
				values: listedValues(row.definition, row.columns),
				literals: definitionLiterals(row.definition),
			})),
		uniqueIndexes: async () =>
			uniqueRows.parse(await lock.unsafe(UNIQUE_QUERY, [schema])).map((row) => ({
				name: row.name,
				table: row.table_name,
				columns: row.columns,
				nullsNotDistinct: row.nulls_not_distinct,
			})),
		async nextNumber(table, column, groups) {
			// A read that failed is read again on the next call, never answered from the cache.
			types ??= lock.unsafe(TYPE_QUERY, [schema]).then(
				(rows: unknown) => new Map(typeRows.parse(rows).map((row) => [`${row.table_name}.${row.column_name}`, row.type])),
				(error: unknown) => {
					types = undefined
					throw error
				},
			)
			const type = (await types).get(`${table}.${column}`)
			if (type === undefined) {
				throw new Error(`${table}.${column} is not a column of the migrated schema`)
			}
			const { where, values: bindings } = groupsWhere(groups, quoted, (position) => `$${position}`)
			const largest = `(SELECT max(${quoted(column)}) FROM ${quoted(schema)}.${quoted(table)} WHERE ${where})`
			// A float's NaN or Infinity has no next number; the cast refuses one the type cannot hold (22003).
			const statement = `SELECT CASE WHEN largest IS NULL THEN 1::${type} WHEN largest::text IN ('NaN', 'Infinity', '-Infinity') THEN NULL
				ELSE GREATEST(floor(largest::numeric) + 1, 1)::${type} END AS next FROM ${largest} AS m (largest)`
			let next: unknown
			try {
				next = await seeder.unsafe(statement, bindings)
			} catch (error) {
				if (error instanceof SQL.PostgresError && error.errno === OUT_OF_RANGE) return undefined
				throw error
			}
			const [found] = nextRows.parse(next)
			if (found === undefined || found.next === null) return undefined
			return typeof found.next === 'bigint' ? String(found.next) : found.next
		},
		async insert(table, row, options) {
			const names = [...row.keys()]
			const placeholders = names.map((_, index) => `$${index + 1}`)
			const target = `${quoted(schema)}.${quoted(table)}`
			const statement = names.length === 0
				? `INSERT INTO ${target} DEFAULT VALUES RETURNING *`
				: `INSERT INTO ${target} (${names.map(quoted).join(', ')}) VALUES (${placeholders.join(', ')}) RETURNING *`
			const bindings = names.map((name) => seedBinding(seedColumns, table, name, row.get(name) ?? null))
			let stored: unknown
			try {
				stored = options?.rolledBack === true ? await rolledBack(statement, bindings) : await seeder.unsafe(statement, bindings)
			} catch (error) {
				throw seedLimit(error, table) ?? error
			}
			const [returned] = z.array(z.record(z.string(), z.unknown())).parse(stored)
			return returned ?? {}
		},
		async firstRow(table, columns, where = new Map()) {
			const names = [...where.keys()]
			const condition = names.length === 0 ? '' : ` WHERE ${names.map((name, index) => `${quoted(name)} = $${index + 1}`).join(' AND ')}`
			const selected: unknown = await seeder.unsafe(
				`SELECT ${columns.map(quoted).join(', ')} FROM ${quoted(schema)}.${quoted(table)}${condition} LIMIT 1`,
				names.map((name) => where.get(name) ?? null),
			)
			return z.array(z.record(z.string(), z.unknown())).parse(selected)[0]
		},
		async insertFile(file) {
			await seeder.unsafe(
				`INSERT INTO ${quoted(schema)}.${quoted(FILES_TABLE)} (id, kind, status, object_key, size, sha256, content_type, name, created_at, object_version)
				VALUES ($1, $2, 'live', $3, 0, $4, 'application/octet-stream', 'seeded', now(), $5)`,
				[file.id, file.kind, file.objectKey, file.sha256, file.objectVersion],
			)
		},
		async remove(rows: readonly InsertedRow[]) {
			await seeder.begin(async (tx) => {
				const start = new Map<string, string[]>()
				for (const row of rows) {
					const where = [...row.match.keys()].map((column, index) => `${quoted(column)} = $${index + 1}`).join(' AND ')
					const located = ctidRows.parse(
						await tx.unsafe(`SELECT ctid::text AS ctid FROM ${quoted(schema)}.${quoted(row.table)} WHERE ${where} FOR UPDATE`, [
							...row.match.values(),
						]),
					)
					start.set(row.table, [...(start.get(row.table) ?? []), ...located.map((found) => found.ctid)])
				}
				await removeRows(tx, start)
			})
		},
	}

	return {
		...testSeeding(backend),
		database: opened.database,
		schema,
		// Its own connections end first, so the drop finds a slot even in a database at its limit.
		close: () => closeTestDatabase(url, opened, (drop) => withConnectionCapacity(drop, { waitMs })),
	}
}

/** One test database's name, its migrations and the pools of its runtime role, none of them connected yet. */
interface TestFamily {
	readonly appId: string
	readonly schema: string
	readonly migrations: PostgresApplicationMigrations
	readonly seeder: SQL
	readonly database: Database
}

/** The pools of one test database. */
interface TestConnections extends TestFamily {
	readonly admin: SQL
	/** The provisioning credential's one connection: it holds the schema's lock and reads the CHECK constraints. */
	readonly lock: ReservedSQL
}

/** What `openTestDatabase` holds open for one test file. */
interface OpenedTestDatabase extends TestConnections {
	readonly catalog: readonly CatalogColumn[]
}

/** The runtime role's connections of a test's database: a job's fenced write and its cancellation each need one. */
const RUNTIME_CONNECTIONS = 2

/**
 * The connections a test database holds once open: the provisioning connection, the seeder and the runtime role's.
 * Migrating and reading the catalog each borrow one more for a moment, and so does the drop once the others ended.
 */
export const TEST_DATABASE_CONNECTIONS = 2 + RUNTIME_CONNECTIONS

/** A fresh family of the database `home`, whose changes are told as `live` says. */
function testFamily(url: string, directory: string, home: string, runtimeConnections: number, live: LiveTables | undefined): TestFamily {
	const appId = `test-${home}-${randomHex()}${randomHex()}`
	const schema = applicationSchema(appId)
	const runtimeUrl = applicationRuntimeUrl(url, appId)
	// The framework's tables first, as `fabrika db migrate` applies them: a job's lease and a webhook's bindings live there.
	const migrationsWith = (live: LiveTables | undefined) =>
		definePostgresApplicationMigrations({
			appId,
			directory,
			framework: { bundle: FRAMEWORK_MIGRATION_BUNDLE, migrations: FRAMEWORK_MIGRATIONS },
			...(live === undefined ? {} : { liveTriggers: { functions: postgresLiveTriggers(schema, live) } }),
		})
	const database = openRuntimeDatabase(runtimeUrl, schema, runtimeConnections)
	takesLiveTriggers(database, async (live) => {
		await migrationsWith(live).migrate(url)
	}, live)
	return {
		appId,
		schema,
		migrations: migrationsWith(live),
		// The seeder's writes fire the application's triggers, which name its tables without the schema: it connects with the
		// schema as its search_path, as the data layer and the migration runner do, so a trigger resolves names as at runtime.
		seeder: new SQL({ url: runtimeUrl, adapter: 'postgres', max: 1, prepare: false, connection: { search_path: schema } }),
		database,
	}
}

/**
 * Creates, locks and migrates a fresh schema and opens the first connection of every pool the test file uses, so no case
 * meets a pool that cannot connect: a refused connection there would read as a failed case. Whatever fails, nothing it
 * opened stays open.
 */
async function openTestDatabase(
	url: string,
	directory: string,
	runtimeConnections: number,
	live: LiveTables | undefined,
): Promise<OpenedTestDatabase> {
	const admin = new SQL({ url, adapter: 'postgres', max: 1, prepare: false })
	let lock: ReservedSQL | undefined
	let home: string
	let connections: TestConnections
	try {
		lock = await admin.reserve()
		home = await databaseId(lock)
		connections = { ...testFamily(url, directory, home, runtimeConnections, live), admin, lock }
	} catch (error) {
		lock?.release()
		await admin.close()
		throw error
	}
	const { appId, schema, migrations, seeder, database } = connections
	try {
		await reclaimAbandonedSchemas(lock, url, home)
		// Held for the schema's whole life, before the schema and its roles exist: a schema whose lock is free is abandoned.
		await lock.unsafe('SELECT pg_advisory_lock($1::bigint)', [schemaLockKey(schema)])
		await migrations.migrate(url)
		if (testUsesPostgresJs()) {
			// The Hyperdrive engine sends no startup search_path: its names resolve through the runtime role's own default.
			await lock.unsafe(`ALTER ROLE ${quoted(applicationDatabaseRoles(appId).runtime)} SET search_path TO ${quoted(schema)}`)
		}
		const catalog = await introspectSchema(url, schema, migrations.objects())
		await seeder.unsafe('SELECT 1')
		await openFirstConnection(database)
		return { ...connections, catalog }
	} catch (error) {
		// The roles, the schema and its ledger exist before a failing migration, so a failed start leaves them behind.
		try {
			await closeTestDatabase(url, connections, (drop) => drop())
		} catch (cleanupError) {
			// A refused connection is retried with a fresh schema; the next run reclaims this one once its lock is free.
			if (!isConnectionCapacityError(error)) throw cleanupError
		}
		throw error
	}
}

/** Ends every connection of a test database and drops its schema and roles, running each step even when one throws. */
function closeTestDatabase(url: string, connections: TestConnections, dropping: (drop: () => Promise<void>) => Promise<void>): Promise<void> {
	const { appId, schema, admin, lock, seeder, database } = connections
	const releaseLock = async (): Promise<void> => {
		try {
			await lock.unsafe('SELECT pg_advisory_unlock($1::bigint)', [schemaLockKey(schema)])
		} finally {
			lock.release()
		}
	}
	return settleAll([
		() => database.close(),
		() => seeder.close(),
		() => dropping(() => dropApplicationDatabase(url, appId)),
		releaseLock,
		() => admin.close(),
	])
}

/**
 * The untyped handle over one table of the data layer `scoped(tables)` created; it reaches the database once `boot`
 * has bound that layer. Every runtime check of a store applies: kind, dimension, action and the request's authority.
 */
export function tableProbe(layer: unknown, table: string): TableProbe {
	return probeTable(MODULE, layer, table)
}
