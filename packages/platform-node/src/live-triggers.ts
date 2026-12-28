// The step after an application's migrations that puts its live triggers in place (ADR-0106): the functions
// `@fabrika/db` writes of the contract, and no other trigger or trigger function under their reserved name. It never drops
// what could hold data. A table that already has what the contract asks for is not touched, so an ordinary deploy takes no
// lock here. It ends by reading the catalog again.

import type { SqlDatabase, SqlStatement } from '@fabrika/platform'
import {
	LIVE_EVERYBODY,
	LIVE_NEW_ROWS,
	LIVE_NONE_STAND,
	LIVE_OBJECT_PREFIX,
	LIVE_OFF_SETTING,
	LIVE_OLD_ROWS,
	LIVE_SEARCH_PATH,
	type LiveTriggerFunction,
} from './live-trigger-names'
import { PostgresMigrationError } from './postgres-migration-error'

/** Postgres gives a trigger with transition tables one kind of statement only. `type` is the catalog's `tgtype` of it. */
const TRIGGERS = [
	{ name: `${LIVE_OBJECT_PREFIX}insert`, event: 'INSERT', type: 4, old: null, new: LIVE_NEW_ROWS },
	{ name: `${LIVE_OBJECT_PREFIX}update`, event: 'UPDATE', type: 16, old: LIVE_OLD_ROWS, new: LIVE_NEW_ROWS },
	{ name: `${LIVE_OBJECT_PREFIX}delete`, event: 'DELETE', type: 8, old: LIVE_OLD_ROWS, new: null },
] as const

type Trigger = (typeof TRIGGERS)[number]

/** Where the triggers write (`@fabrika/db`'s `LIVE_CHANGES_TABLE`): absent before the framework migration that creates it. */
const CHANGES_TABLE = `${LIVE_OBJECT_PREFIX}changes`

const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/
const TAG = '$fabrika_live$'
const TRIAL_TAG = '$fabrika_trial$'

/** The empty copy of a table that a function is tried on, and the name it is tried under. Neither outlives the trial. */
const TRIAL = `${LIVE_OBJECT_PREFIX}trial`
/** What ends a trial that went well, so that nothing of it stays. */
const TRIED = 'FL000'
const UNFIT = 'live_triggers_unfit: '

const quoted = (name: string): string => {
	if (!IDENTIFIER.test(name)) throw new PostgresMigrationError(`live_triggers: ${name} is no plain identifier`)
	return `"${name}"`
}

const bodyOf = (made: LiveTriggerFunction): string => `\n${made.body}`

/** What stands in the catalog under the reserved name, each object with everything that decides what it does. */
interface Installed {
	/** Trigger function → its body, or `null` where it is not as plain as the ones this step creates. */
	readonly functions: ReadonlyMap<string, string | null>
	/** Table → trigger → what it is, as `described` says it. */
	readonly triggers: ReadonlyMap<string, ReadonlyMap<string, string>>
	/** Table → its columns. */
	readonly columns: ReadonlyMap<string, ReadonlySet<string>>
	/** Whatever else goes by the name, but the framework's own table: this step neither makes nor drops it. */
	readonly foreign: readonly string[]
}

const described = (trigger: Trigger, run: string): string => [trigger.type, 'O', trigger.old ?? '', trigger.new ?? '', run, 'plain'].join(' ')

const reserved = (column: string): string =>
	`pg_catalog.left(${column}::pg_catalog.text, ${LIVE_OBJECT_PREFIX.length}) OPERATOR(pg_catalog.=) '${LIVE_OBJECT_PREFIX}'`

/** A trigger function has no arguments, so its name alone says which one it is. */
const TRIGGER_FUNCTION = `(p.prokind = 'f' AND p.prorettype = 'pg_catalog.trigger'::pg_catalog.regtype AND p.pronargs = 0)`

/** Finds the schema where there is one, unlike a cast to `regnamespace`. */
const schemaOid = (schema: string): string => `(SELECT n.oid FROM pg_catalog.pg_namespace n WHERE n.nspname = '${schema}')`

async function foreignObjects(db: SqlDatabase, schema: string): Promise<readonly string[]> {
	const found = await db.prepare(`SELECT 'routine ' || p.proname::pg_catalog.text AS object FROM pg_catalog.pg_proc p
WHERE p.pronamespace = ${schemaOid(schema)} AND ${reserved('p.proname')} AND NOT ${TRIGGER_FUNCTION}
UNION ALL SELECT 'type ' || t.typname::pg_catalog.text FROM pg_catalog.pg_type t
WHERE t.typnamespace = ${schemaOid(schema)} AND ${reserved('t.typname')} AND t.typrelid = 0
UNION ALL SELECT CASE c.relkind WHEN 'S' THEN 'sequence ' WHEN 'v' THEN 'view ' WHEN 'm' THEN 'materialized view ' WHEN 'i' THEN 'index ' ELSE 'table ' END
	|| c.relname::pg_catalog.text
FROM pg_catalog.pg_class c LEFT JOIN pg_catalog.pg_index i ON i.indexrelid = c.oid LEFT JOIN pg_catalog.pg_class o ON o.oid = i.indrelid
WHERE c.relnamespace = ${schemaOid(schema)} AND ${reserved('c.relname')}
	AND COALESCE(o.relname, c.relname)::pg_catalog.text OPERATOR(pg_catalog.<>) '${CHANGES_TABLE}'
ORDER BY 1`).all<{ object: string }>()
	return found.results.map((row) => row.object)
}

async function installed(db: SqlDatabase, schema: string): Promise<Installed> {
	const functions = await db.prepare(`SELECT p.proname::pg_catalog.text AS name, p.prosrc AS body,
	(l.lanname = 'plpgsql' AND p.provolatile = 'v' AND NOT p.prosecdef AND p.proconfig IS NOT DISTINCT FROM ARRAY['search_path=${LIVE_SEARCH_PATH}']) AS plain
FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_language l ON l.oid = p.prolang
WHERE p.pronamespace = '${schema}'::pg_catalog.regnamespace AND ${reserved('p.proname')} AND ${TRIGGER_FUNCTION} ORDER BY 1`)
		.all<{ name: string; body: string; plain: boolean }>()
	const triggers = await db.prepare(`SELECT c.relname::pg_catalog.text AS on_table, t.tgname::pg_catalog.text AS name,
	pg_catalog.concat_ws(' ', t.tgtype, t.tgenabled, COALESCE(t.tgoldtable, ''), COALESCE(t.tgnewtable, ''), p.proname,
		CASE WHEN t.tgqual IS NULL AND t.tgnargs = 0 AND NOT t.tgdeferrable AND t.tgattr::pg_catalog.text = '' AND p.pronamespace = c.relnamespace
			THEN 'plain' ELSE 'other' END) AS described
FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid JOIN pg_catalog.pg_proc p ON p.oid = t.tgfoid
WHERE c.relnamespace = '${schema}'::pg_catalog.regnamespace AND NOT t.tgisinternal AND ${reserved('t.tgname')} ORDER BY 1, 2`)
		.all<{ on_table: string; name: string; described: string }>()
	const columns = await db.prepare(`SELECT c.relname::pg_catalog.text AS on_table, a.attname::pg_catalog.text AS name
FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
WHERE c.relnamespace = '${schema}'::pg_catalog.regnamespace AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped`)
		.all<{ on_table: string; name: string }>()
	const byTable = new Map<string, Map<string, string>>()
	for (const row of triggers.results) {
		byTable.set(row.on_table, (byTable.get(row.on_table) ?? new Map<string, string>()).set(row.name, row.described))
	}
	const columnsOf = new Map<string, Set<string>>()
	for (const row of columns.results) columnsOf.set(row.on_table, (columnsOf.get(row.on_table) ?? new Set<string>()).add(row.name))
	return {
		functions: new Map(functions.results.map((row) => [row.name, row.plain ? row.body : null])),
		triggers: byTable,
		columns: columnsOf,
		foreign: await foreignObjects(db, schema),
	}
}

const createFunction = (schema: string, made: LiveTriggerFunction): string => {
	const tag = [TAG, TRIAL_TAG].find((tag) => made.body.includes(tag))
	if (tag !== undefined) throw new PostgresMigrationError(`live_triggers: the function of ${made.table} holds ${tag}`)
	return `CREATE OR REPLACE FUNCTION ${quoted(schema)}.${quoted(made.name)}() RETURNS trigger LANGUAGE plpgsql
	SET search_path TO ${LIVE_SEARCH_PATH} AS ${TAG}${bodyOf(made)}${TAG}`
}

const createTrigger = (schema: string, table: string, run: string, trigger: Trigger): string => {
	const rows = [...(trigger.old === null ? [] : [`OLD TABLE AS ${trigger.old}`]), ...(trigger.new === null ? [] : [`NEW TABLE AS ${trigger.new}`])]
	return `CREATE TRIGGER ${trigger.name} AFTER ${trigger.event} ON ${quoted(schema)}.${table}
	REFERENCING ${rows.join(' ')} FOR EACH STATEMENT EXECUTE FUNCTION ${quoted(schema)}.${run}()`
}

/**
 * A block that runs the trigger function `run` over an empty copy of `table`, as each of its three triggers would, and takes
 * all of it back; `failed` is what it does where the function cannot run. Postgres checks no body before that, and then it
 * is the write that fails: a condition may compare a text with what is a number since, or with a label its enum lost. No
 * trigger of the application's own runs, and no row is read. `table` and `run` are expressions, `start` makes what they name.
 */
const trial = (schema: string, { table, run, start = '', failed }: { table: string; run: string; start?: string; failed: string }): string => {
	const copy = `${quoted(schema)}.${TRIAL}`
	const statements = [
		`'CREATE TABLE ${copy} (LIKE ${quoted(schema)}.%I)', ${table}`,
		...TRIGGERS.map((trigger) => `'${createTrigger(schema, TRIAL, '%I', trigger)}', ${run}`),
		`'INSERT INTO ${copy} SELECT * FROM ${copy}'`,
		`'UPDATE ${copy} SET %1$I = %1$I', (SELECT a.attname FROM pg_catalog.pg_attribute a WHERE a.attrelid = pg_catalog.to_regclass('${copy}') AND a.attnum = 1)`,
		`'DELETE FROM ${copy}'`,
	]
	return `BEGIN
		${start}PERFORM pg_catalog.set_config('${LIVE_OFF_SETTING}', 'off', true);
		${statements.map((statement) => `EXECUTE pg_catalog.format(${statement});`).join('\n\t\t')}
		RAISE EXCEPTION SQLSTATE '${TRIED}';
	EXCEPTION
		WHEN SQLSTATE '${TRIED}' THEN NULL;
		WHEN OTHERS THEN ${failed}
	END;`
}

/** Fails, and changes nothing either way, unless the function of `made` runs on the table as it is. */
const tryFunction = (schema: string, made: LiveTriggerFunction): string => {
	const create = createFunction(schema, { ...made, name: TRIAL }).replaceAll("'", "''")
	const failed = `RAISE EXCEPTION '${UNFIT}%', SQLERRM;`
	return `DO ${TRIAL_TAG} BEGIN ${
		trial(schema, { table: `'${made.table}'`, run: `'${TRIAL}'`, start: `EXECUTE '${create}';\n\t\t`, failed })
	} END ${TRIAL_TAG}`
}

/** By an escaped name: a hand-made object may carry any, and it is dropped all the same. */
const dropTrigger = (schema: string, table: string, name: string): string => `DROP TRIGGER ${escaped(name)} ON ${quoted(schema)}.${escaped(table)}`

const escaped = (name: string): string => `"${name.replaceAll('"', '""')}"`

/** What brings one table from `now` to `made`; nothing where it is already so. */
function changesOf(schema: string, made: LiveTriggerFunction, now: Installed): string[] {
	const standing = now.triggers.get(made.table) ?? new Map<string, string>()
	return [
		// Its language, volatility and settings go with it.
		...(now.functions.get(made.name) === bodyOf(made) ? [] : [createFunction(schema, made)]),
		...TRIGGERS.flatMap((trigger) => {
			const stands = standing.get(trigger.name)
			if (stands === described(trigger, made.name)) return []
			return [
				...(stands === undefined ? [] : [dropTrigger(schema, made.table, trigger.name)]),
				createTrigger(schema, quoted(made.table), quoted(made.name), trigger),
			]
		}),
		...strayOf(standing).map((name) => dropTrigger(schema, made.table, name)),
	]
}

const strayOf = (standing: ReadonlyMap<string, string>): string[] =>
	[...standing.keys()].filter((name) => !TRIGGERS.some((trigger) => trigger.name === name))

/**
 * From here on no release's triggers stand, or only those of `standing`, and everybody's access may have ended: a migration
 * tells of nothing it does, and another contract may give access in another way. Said once: until some stand again, what a
 * later migration takes away needs no word, as a page is granted topics only by a release that finds its own triggers here,
 * and only where they have stood since before the grant began (ADR-0106). It does nothing in an application that never had
 * any, nor where a migration made the table another one: a release that does not find it as it knows it tells nobody
 * anything.
 */
export function endLiveStanding(schema: string, standing: string = LIVE_NONE_STAND): string {
	const changes = `${quoted(schema)}.${CHANGES_TABLE}`
	return `DO ${TRIAL_TAG} BEGIN
	IF pg_catalog.to_regclass('${changes}') IS NOT NULL THEN
		IF EXISTS (SELECT FROM ${changes} WHERE tx = '0' AND topic NOT IN ('${LIVE_NONE_STAND}', '${standing}')) THEN
			DELETE FROM ${changes} WHERE tx = '0';
			INSERT INTO ${changes} (tx, topic) VALUES ('0', '${LIVE_NONE_STAND}'), (pg_catalog.pg_current_xact_id(), '${LIVE_EVERYBODY}');
		END IF;
	END IF;
EXCEPTION WHEN undefined_column THEN NULL;
END ${TRIAL_TAG}`
}

/** The live triggers a deploy puts in place, and where it says what it changed. */
export interface LiveTriggersStep {
	/** `null` for a release whose contract does not read: it migrates only a database without live triggers (`refuseUnread`). */
	readonly functions: readonly LiveTriggerFunction[] | null
	/** A line for the deploy's log; none is written where nothing changed. */
	readonly log?: (line: string) => void
}

export interface LiveTriggersResult {
	/** The tables whose triggers this run put in place, changed or dropped. */
	readonly changed: readonly string[]
	/** What this run dropped that the contract does not ask for: a function, or a trigger as `<table>.<trigger>`. */
	readonly removed: readonly string[]
	/** What else goes by the reserved name in a database ahead of the contract, left as it is. */
	readonly foreign: readonly string[]
	/** The tables of a contract older than the database that tell nothing, each with why its triggers cannot run. */
	readonly untold: readonly { readonly table: string; readonly why: string }[]
}

export interface LiveTriggersOptions {
	/** What each transaction starts with. */
	readonly settings?: () => readonly SqlStatement[]
	/** Whether a later release migrated the database, as after a rollback. */
	readonly ahead?: boolean
}

/**
 * Brings the schema's live triggers to exactly `wanted`, each table in a transaction of its own. Any other trigger or
 * trigger function under the reserved name is dropped: a table that is no longer live, a hand-made one. A table, a view, a
 * sequence, a type or another routine is never dropped: it stops the run with `live_triggers_foreign`, unless a later
 * release may have made it. So does a live table that lacks what its triggers read, with `live_triggers_missing`, or whose
 * columns they cannot run on, with `live_triggers_unfit`. All of it before anything is changed, so the release that serves
 * keeps the triggers it has. Fails with `live_triggers_mismatch` where the catalog then holds anything else.
 *
 * Only a database ahead of the contract, as after a rollback, may have a table the triggers do not fit. That table gets
 * none, so the application writes on, and its open pages ask by the clock, as those of any release that does not find its
 * triggers standing.
 */
export async function installLiveTriggers(
	db: SqlDatabase,
	schema: string,
	wanted: readonly LiveTriggerFunction[],
	{ settings = () => [], ahead = false }: LiveTriggersOptions = {},
): Promise<LiveTriggersResult> {
	const run = (statements: readonly string[]) => db.batch([...settings(), ...statements.map((statement) => db.prepare(statement))])
	const now = await installed(db, schema)
	if (!ahead) assertNoneForeign(now.foreign)
	const lacks = ({ table, reads }: LiveTriggerFunction): string[] => {
		const columns = now.columns.get(table)
		return [
			...(now.columns.has(CHANGES_TABLE) ? [] : [CHANGES_TABLE]),
			...(columns === undefined ? [table] : reads.filter((column) => !columns.has(column)).map((column) => `${table}.${column}`)),
		]
	}
	const live = new Map(wanted.filter((made) => lacks(made).length === 0).map((made) => [made.table, made]))
	const untold = wanted.filter((made) => !live.has(made.table)).map((made) => ({ table: made.table, why: lacks(made).join(', ') }))
	if (untold.length > 0 && !ahead) {
		throw new PostgresMigrationError(`live_triggers_missing: the database lacks what the live triggers of the contract read: ${named(untold)}`)
	}
	for (const made of [...live.values()]) {
		if (changesOf(schema, made, now).length === 0) continue
		try {
			await run([tryFunction(schema, made)])
		} catch (error) {
			if (!(error instanceof Error && error.message.startsWith(UNFIT))) throw error
			untold.push({ table: made.table, why: error.message.slice(UNFIT.length) })
			live.delete(made.table)
		}
	}
	if (untold.length > 0 && !ahead) {
		throw new PostgresMigrationError(`${UNFIT}the live triggers of the contract cannot run on the database: ${named(untold)}`)
	}
	const changes = [
		...[...now.triggers].filter(([table]) => !live.has(table)).map(([table, triggers]) => ({
			table,
			statements: [...triggers.keys()].map((name) => dropTrigger(schema, table, name)),
		})),
		...[...live.values()].map((made) => ({ table: made.table, statements: changesOf(schema, made, now) })),
	].filter(({ statements }) => statements.length > 0)
	const kept = new Set([...live.values()].map((made) => made.name))
	const dropped = [...now.functions.keys()].filter((name) => !kept.has(name))
	if (changes.length + dropped.length > 0) {
		// First of all: the release that serves tells nobody anything by triggers that are not its own.
		await run([endLiveStanding(schema)])
		for (const { statements } of changes) await run(statements)
		if (dropped.length > 0) await run(dropped.map((name) => `DROP FUNCTION ${quoted(schema)}.${escaped(name)}()`))
		assertInstalled([...live.values()], await installed(db, schema))
	}
	const [first] = wanted
	if (first !== undefined && untold.length === 0) {
		await run([
			endLiveStanding(schema, first.standing),
			`DELETE FROM ${quoted(schema)}.${CHANGES_TABLE} WHERE tx = '0' AND topic <> '${first.standing}'`,
			`INSERT INTO ${quoted(schema)}.${CHANGES_TABLE} (tx, topic) VALUES ('0', '${first.standing}') ON CONFLICT DO NOTHING`,
		])
	}
	const stray = [...now.triggers].flatMap(([table, standing]) => strayOf(standing).map((name) => `${table}.${name}`))
	return {
		changed: changes.map(({ table }) => table),
		removed: [...dropped, ...stray],
		foreign: now.foreign,
		untold,
	}
}

/** The tables that tell nothing, as a message says them. */
export const named = (untold: LiveTriggersResult['untold']): string => untold.map(({ table, why }) => `${table} (${why})`).join(', ')

function assertNoneForeign(foreign: readonly string[]): void {
	if (foreign.length === 0) return
	throw new PostgresMigrationError(
		`live_triggers_foreign: ${LIVE_OBJECT_PREFIX} is the framework's name for its live triggers, and the schema holds ${
			foreign.join(', ')
		} under it, which no deploy makes or drops; give it another name`,
	)
}

/** Refuses what `installLiveTriggers` would, before a migration is applied: no migration makes or drops an object of the name. */
export async function refuseForeign(db: SqlDatabase, schema: string): Promise<void> {
	assertNoneForeign(await foreignObjects(db, schema))
}

function assertInstalled(wanted: readonly LiveTriggerFunction[], now: Installed): void {
	const wrong = wanted.filter((made) => {
		const standing = now.triggers.get(made.table)
		return now.functions.get(made.name) !== bodyOf(made) || standing?.size !== TRIGGERS.length
			|| TRIGGERS.some((trigger) => standing.get(trigger.name) !== described(trigger, made.name))
	}).map((made) => made.table)
	const more = [...now.triggers.keys()].filter((table) => !wanted.some((made) => made.table === table))
	if (wrong.length > 0 || more.length > 0 || now.functions.size !== wanted.length) {
		throw new PostgresMigrationError(
			`live_triggers_mismatch: after the live-triggers step the catalog does not hold what the contract asks for (${
				[...wrong, ...more].join(', ') || 'a function besides'
			}); something else changed it while the application deployed`,
		)
	}
}

/**
 * Refuses, before anything is changed, a release whose contract does not read over a database that has live triggers: its
 * files may take them away with a column, and nothing would say which to put back.
 */
export async function refuseUnread(db: SqlDatabase, schema: string): Promise<void> {
	const standing = await db.prepare(`SELECT c.relname::pg_catalog.text AS on_table
FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = '${schema}' AND NOT t.tgisinternal AND ${reserved('t.tgname')} LIMIT 1`).all<{ on_table: string }>()
	if (standing.results.length === 0) return
	throw new PostgresMigrationError(
		'live_triggers_unread: the contract of this release does not read, so nothing says which live triggers its migrations are to leave; run fabrika-check',
	)
}

/**
 * Drops, inside a migration's transaction and after its file, the live triggers whose function cannot run on its table any
 * more: the file dropped a column it reads, or made another type of one. The version still serving would otherwise fail on
 * its next write there. The step puts them back once the last file has run; what is written in between is told to nobody,
 * and an open page asks again within its grant's time.
 *
 * Only a table is tried whose columns the file wrote to the catalog, and each of them where it wrote the label of an enum
 * or the table of changes: a session keeps the plans of every trigger it ran, and goes through them all at each DDL.
 */
export function dropBrokenLiveTriggers(schema: string): string {
	const live = `t.tgrelid = c.oid AND NOT t.tgisinternal AND ${reserved('t.tgname')}`
	const changes = `pg_catalog.to_regclass('${quoted(schema)}.${CHANGES_TABLE}')`
	// Rows of this transaction, its savepoints and any later one; a frozen row is the oldest there is.
	const written = (catalog: string, where = 'true'): string =>
		`EXISTS (SELECT FROM pg_catalog.${catalog} w WHERE pg_catalog.age(w.xmin) <= 0 AND ${where})`
	const drop = `FOR broken IN
			SELECT t.tgname FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON ${live} WHERE c.oid = made.on_oid AND t.tgfoid = made.run_oid
		LOOP
			EXECUTE pg_catalog.format('DROP TRIGGER %I ON "${schema}".%I', broken.tgname, made.on_table);
		END LOOP;`
	return `DO ${TRIAL_TAG}
DECLARE
	made pg_catalog.record;
	broken pg_catalog.record;
BEGIN
	FOR made IN
		SELECT DISTINCT c.oid AS on_oid, c.relname AS on_table, p.oid AS run_oid, p.proname AS run
		FROM pg_catalog.pg_class c JOIN pg_catalog.pg_trigger t ON ${live} JOIN pg_catalog.pg_proc p ON p.oid = t.tgfoid
		WHERE c.relnamespace = '${schema}'::pg_catalog.regnamespace AND (
			${written('pg_attribute', `w.attrelid IN (c.oid, ${changes})`)}
			OR ${written('pg_index', `w.indrelid = ${changes}`)} OR ${written('pg_enum')}
		)
	LOOP
	${trial(schema, { table: 'made.on_table', run: 'made.run', failed: drop })}
	END LOOP;
END ${TRIAL_TAG}`
}
