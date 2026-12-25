// What an open page may be told (ADR-0106), held against what its reader may read. Random writes run over a small
// application (`fixtures/live-world.ts`), and after each one every reader is asked twice:
//
//   - a topic of theirs was written: did the answer of that very read change? If not, they learned of something hidden.
//   - the answer changed: was a topic of theirs written? If not, their page is stale and nothing says so.
//
// The answers come from the data layer itself, so the topics are judged by the same predicates a request is. Runs on
// SQLite and, with FABRIKA_TEST_POSTGRES_URL, on Postgres. LIVE_SEEDS and LIVE_STEPS make it longer.

import { openTestPostgres } from '@fabrika/db/testing'
import { SQL } from 'bun'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { z } from 'zod/v4'
import type { CapabilityGrant } from '../capability'
import type { Database, SqlDialect } from '../database'
import { CapabilityError, NotFoundError } from '../errors'
import { bindScopedDatabaseProvisionally, type DataAccess, dataAccessOf, type DataSite } from '../framework'
import { type LiveReach, liveReach, type LiveStanding, referenceReach } from '../live-reach'
import { standingOf } from '../live-standing'
import { liveTables } from '../live-tables'
import { installPostgresLive, postgresLiveFunctions, sqliteLiveTriggers } from '../live-triggers'
import { FRAMEWORK_MIGRATIONS, LIVE_CHANGES_TABLE } from '../migrations'
import { SQLITE_FRAMEWORK_MIGRATIONS } from '../migrations-sqlite'
import { modelOf, tableModels } from '../policy'
import { openSqlite } from '../sqlite'
import { bunSqliteStorage } from '../sqlite-bun'
import { layerReach, scoped } from '../store'
import { TestAuthority } from './fixtures/authority'
import { liveMigration, liveWorld } from './fixtures/live-world'

const URL_VAR = 'FABRIKA_TEST_POSTGRES_URL'
const url = process.env[URL_VAR]
const hasPostgres = url !== undefined && url !== ''
if (!hasPostgres) console.warn(`live-topics.test.ts: the Postgres half is skipped; set ${URL_VAR} to run it`)

/** How long the run is, unless LIVE_SEEDS and LIVE_STEPS say otherwise. Postgres answers over a socket, so it gets less. */
const LENGTH = { sqlite: { seeds: 3, steps: 120 }, postgres: { seeds: 2, steps: 40 } } as const

/** The share of the readers asked of each step, of a table the write names and of any other: there are two thousand. */
const SAMPLE = { named: 0.5, other: 0.03 }

const live = liveTables(liveWorld)
const models = tableModels(liveWorld)
const { relations } = layerReach(models)

const rowList = z.array(z.record(z.string(), z.unknown()))
type Row = z.infer<typeof rowList>[number]

interface Backend {
	readonly dialect: SqlDialect
	readonly database: Database
	run(text: string): Promise<void>
	rows(text: string): Promise<readonly Row[]>
	close(): Promise<void>
}

const frameworkSql = (migrations: readonly { readonly name: string; readonly sql: string }[]): string =>
	migrations.find((migration) => migration.name.endsWith('live_changes.sql'))?.sql ?? ''

async function openWorldOnSqlite(): Promise<Backend> {
	const storage = bunSqliteStorage()
	storage.sql.exec(frameworkSql(SQLITE_FRAMEWORK_MIGRATIONS))
	storage.sql.exec(liveMigration('sqlite'))
	for (const trigger of sqliteLiveTriggers(live)) storage.sql.exec(trigger.sql)
	return {
		dialect: 'sqlite',
		database: openSqlite(storage),
		run: async (text) => void storage.sql.exec(text),
		rows: async (text) => rowList.parse(storage.sql.exec(text).toArray()),
		close: async () => {},
	}
}

async function openWorldOnPostgres(): Promise<Backend> {
	const schema = `live_${Bun.randomUUIDv7().replaceAll('-', '').slice(-12)}`
	const sql = new SQL({ url, adapter: 'postgres', max: 1 })
	await sql.unsafe(`create schema ${schema}`)
	await sql.unsafe(`set search_path to ${schema}`)
	await sql.unsafe(frameworkSql(FRAMEWORK_MIGRATIONS))
	await sql.unsafe(liveMigration('postgres'))
	for (const made of postgresLiveFunctions(schema, live)) {
		for (const statement of installPostgresLive(schema, made)) await sql.unsafe(statement)
	}
	const database = openTestPostgres({ url: url ?? '', schema, max: PRINCIPALS.length })
	return {
		dialect: 'postgres',
		database,
		run: async (text) => void (await sql.unsafe(text)),
		rows: async (text) => rowList.parse(await sql.unsafe(text)),
		close: async () => {
			await database.close()
			await sql.unsafe(`drop schema ${schema} cascade`)
			await sql.close()
		},
	}
}

/** Mulberry32: the same writes for the same seed, whatever the machine. */
function randomOf(seed: number): () => number {
	let state = seed >>> 0
	return () => {
		state = (state + 0x6D2B79F5) >>> 0
		let mixed = Math.imul(state ^ (state >>> 15), state | 1)
		mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
	}
}

const ALICE = 'user:alice'
const BOB = 'user:bob'
/** Holds both characters a topic escapes, as an id of theirs may. */
const CAROL = 'portal/ca~rol'
const PRINCIPALS = [ALICE, BOB, CAROL]

type Value = string | number | boolean | null

/** The random writes: one statement each, over few enough rows that they often meet a reader's. */
class Writes {
	readonly #random: () => number
	readonly #dialect: SqlDialect
	#next = 0

	constructor(dialect: SqlDialect, seed: number) {
		this.#dialect = dialect
		this.#random = randomOf(seed)
	}

	pick<T>(items: readonly T[]): T {
		const item = items[Math.floor(this.#random() * items.length)]
		if (item === undefined) throw new Error('nothing to pick from')
		return item
	}

	#chance(probability: number): boolean {
		return this.#random() < probability
	}

	#literal(value: Value): string {
		if (value === null) return 'null'
		if (typeof value === 'boolean' && this.#dialect === 'sqlite') return value ? '1' : '0'
		return typeof value === 'string' ? `'${value.replaceAll("'", "''")}'` : String(value)
	}

	#insert(table: string, row: Readonly<Record<string, Value>>): string {
		const names = Object.keys(row)
		return `insert into ${table} (${names.join(', ')}) values (${names.map((name) => this.#literal(row[name] ?? null)).join(', ')})`
	}

	id(prefix: string): string {
		this.#next++
		return `${prefix}${this.pick(['', '/', '~'])}${this.#next}`
	}

	/** Values a column of the world takes, by its name. */
	value(column: string): Value {
		switch (column) {
			case 'budget':
			case 'estimate':
			case 'cost':
				return this.pick([null, 1, 2, 3])
			case 'cursor':
			case 'version':
			case 'seq':
			case 'since':
				return this.pick([1, 2, 3, 4, 5])
			case 'revoked':
			case 'shared':
				return this.#chance(0.4)
			case 'until':
				return this.pick([null, null, '2099-01-01T00:00:00.000Z', '2001-01-01T00:00:00.000Z'])
			case 'role':
				return this.pick(['member', 'member', 'lead', 'other'])
			case 'stage':
				return this.pick(['open', 'closed'])
			case 'visibility':
				return this.pick([null, 'team', 'all', 'money', 'nobody'])
			case 'kind':
				return this.pick(['open', 'closed'])
			case 'principal_id':
			case 'owner':
				return this.pick(PRINCIPALS)
			case 'for_principal':
			case 'only_for':
				return this.pick([null, null, ...PRINCIPALS])
			case 'secret':
				return this.pick([null, 'a', 'b'])
			default:
				return this.pick(['one', 'two', 'three'])
		}
	}

	/** A row of `table` with the columns of `parent` that place it. */
	insert(table: string, prefix: string, placed: Readonly<Record<string, Value>>, columns: readonly string[]): string {
		return this.#insert(table, { id: this.id(prefix), ...placed, ...Object.fromEntries(columns.map((column) => [column, this.value(column)])) })
	}

	update(table: string, columns: readonly string[], where: string): string {
		const chosen = columns.filter(() => this.#chance(0.4))
		const changed = chosen.length === 0 ? [this.pick(columns)] : chosen
		const own = (column: string): string => this.#chance(0.15) ? column : this.#literal(this.value(column))
		return `update ${table} set ${changed.map((column) => `${column} = ${own(column)}`).join(', ')}${where}`
	}

	where(table: string, rows: readonly Row[]): string {
		if (this.#chance(0.08)) return ''
		const row = this.pick(rows)
		const near = ['project_id', 'task_id', 'org_id', 'thread_id'].filter((column) => column in row)
		const by = near.length > 0 && this.#chance(0.2) ? this.pick(near) : 'id'
		void table
		return ` where ${by} = ${this.#literal(String(row[by]))}`
	}

	literal(value: Value): string {
		return this.#literal(value)
	}

	chance(probability: number): boolean {
		return this.#chance(probability)
	}
}

/** Table → the prefix of its ids, the table and columns its place is copied from, and the columns a write sets. */
const TABLES: Readonly<
	Record<string, { prefix: string; under: string | null; place: Readonly<Record<string, string>>; columns: readonly string[] }>
> = {
	orgs: { prefix: 'o', under: null, place: {}, columns: ['name'] },
	projects: { prefix: 'p', under: 'orgs', place: { org_id: 'id' }, columns: ['name', 'budget', 'version'] },
	project_people: {
		prefix: 'pp',
		under: 'projects',
		place: { project_id: 'id', org_id: 'org_id' },
		columns: ['principal_id', 'role', 'revoked', 'until'],
	},
	people: { prefix: 'h', under: null, place: {}, columns: ['principal_id'] },
	teams: { prefix: 'm', under: 'orgs', place: { org_id: 'id' }, columns: ['name'] },
	team_people: { prefix: 'mp', under: 'teams', place: { team_id: 'id', org_id: 'org_id' }, columns: ['principal_id'] },
	tasks: {
		prefix: 't',
		under: 'projects',
		place: { project_id: 'id', org_id: 'org_id' },
		columns: ['title', 'stage', 'estimate', 'cursor', 'version'],
	},
	task_guests: { prefix: 'g', under: 'tasks', place: { task_id: 'id', project_id: 'project_id', org_id: 'org_id' }, columns: ['principal_id'] },
	notes: {
		prefix: 'n',
		under: 'tasks',
		place: { task_id: 'id', project_id: 'project_id', org_id: 'org_id' },
		columns: ['body', 'visibility', 'shared', 'cost'],
	},
	files: { prefix: 'f', under: 'tasks', place: { task_id: 'id', project_id: 'project_id', org_id: 'org_id' }, columns: ['name'] },
	remarks: { prefix: 'r', under: 'projects', place: { project_id: 'id', org_id: 'org_id' }, columns: ['body', 'for_principal'] },
	desks: { prefix: 'd', under: 'orgs', place: { org_id: 'id' }, columns: ['owner'] },
	reminders: { prefix: 'e', under: 'desks', place: { desk_id: 'id', org_id: 'org_id' }, columns: ['body'] },
	threads: { prefix: 'c', under: 'orgs', place: { org_id: 'id' }, columns: ['title'] },
	thread_people: { prefix: 'cp', under: 'threads', place: { thread_id: 'id', org_id: 'org_id' }, columns: ['principal_id', 'since'] },
	messages: { prefix: 'x', under: 'threads', place: { thread_id: 'id', org_id: 'org_id' }, columns: ['seq', 'body', 'only_for'] },
	settings: { prefix: 's', under: null, place: {}, columns: ['kind', 'value', 'secret'] },
	labels: { prefix: 'l', under: null, place: {}, columns: ['name'] },
	audits: { prefix: 'a', under: 'projects', place: { project_id: 'id', org_id: 'org_id' }, columns: ['line'] },
}

type World = ReadonlyMap<string, readonly Row[]>

async function worldOf(backend: Backend): Promise<World> {
	const world = new Map<string, readonly Row[]>()
	for (const table of Object.keys(TABLES)) world.set(table, await backend.rows(`select * from ${table} order by id`))
	return world
}

function insertion(writes: Writes, world: World, table: string): string | undefined {
	const spec = TABLES[table]
	if (spec === undefined) return undefined
	if (table === 'project_contacts') return undefined
	const parents = spec.under === null ? [] : world.get(spec.under) ?? []
	if (spec.under !== null && parents.length === 0) return undefined
	const parent = spec.under === null ? {} : writes.pick(parents)
	const placed = Object.fromEntries(Object.entries(spec.place).map(([column, from]) => [column, String(Reflect.get(parent, from))]))
	return writes.insert(table, spec.prefix, placed, spec.columns)
}

function randomWrite(writes: Writes, world: World): string {
	const table = writes.pick([...Object.keys(TABLES), 'tasks', 'notes', 'notes', 'project_people', 'messages', 'project_contacts'])
	if (table === 'project_contacts') {
		const [projects, people] = [world.get('projects') ?? [], world.get('people') ?? []]
		if (projects.length === 0 || people.length === 0 || writes.chance(0.4)) {
			return 'delete from project_contacts where id = (select min(id) from project_contacts)'
		}
		const project = writes.pick(projects)
		const values = [writes.id('pc'), String(project['id']), String(project['org_id']), String(writes.pick(people)['id'])]
		return `insert into project_contacts (id, project_id, org_id, person_id) values (${values.map((value) => writes.literal(value)).join(', ')})`
	}
	const rows = world.get(table) ?? []
	const spec = TABLES[table]
	if (spec === undefined) throw new Error(`no table ${table}`)
	const action = writes.pick(['insert', 'update', 'update', 'update', 'update', 'delete', 'move'])
	if (rows.length > 1 && action === 'delete' && (table !== 'orgs' || writes.chance(0.2))) {
		return `delete from ${table} where id = ${writes.literal(String(writes.pick(rows)['id']))}`
	}
	if (rows.length > 0 && action === 'move' && (table === 'projects' || table === 'tasks' || table === 'threads' || table === 'orgs')) {
		const id = writes.literal(String(writes.pick(rows)['id']))
		if (table === 'orgs' || table === 'threads') return `update ${table} set id = ${writes.literal(writes.id(spec.prefix))} where id = ${id}`
		if (table === 'tasks' && writes.chance(0.4)) {
			return `update tasks set team_id = (select min(id) from teams where teams.org_id = tasks.org_id) where id = ${id}`
		}
		const parent = writes.pick(world.get(table === 'tasks' ? 'projects' : 'orgs') ?? [])
		// A team stays behind: its rows belong to one organization.
		return table === 'tasks'
			? `update tasks set team_id = null, project_id = ${writes.literal(String(parent['id']))}, org_id = ${
				writes.literal(String(parent['org_id']))
			} where id = ${id}`
			: `update projects set org_id = ${
				writes.literal(String(parent['id']))
			} where id = ${id} and not exists (select 1 from tasks where tasks.project_id = projects.id and team_id is not null)`
	}
	if (rows.length > 0 && (action === 'update' || rows.length > 9)) return writes.update(table, spec.columns, writes.where(table, rows))
	return insertion(writes, world, table) ?? 'delete from labels where 1 = 0'
}

/** One read a caller makes: the capability, the handle it goes through, and the table. */
interface Read {
	readonly name: string
	readonly authority: TestAuthority
	readonly principal: string
	readonly capability: unknown
	readonly via: 'target' | 'within' | 'app' | 'reference'
	/** The table, or `undefined` for the target's own row. */
	readonly table: string
	readonly own: boolean
}

const authorities = new Map(PRINCIPALS.map((principal) => [principal, new TestAuthority(principal)]))
const authorityOf = (principal: string): TestAuthority => {
	const authority = authorities.get(principal)
	if (authority === undefined) throw new Error(`no authority for ${principal}`)
	return authority
}

const UNDER_ORG = [
	'projects',
	'project_people',
	'project_contacts',
	'teams',
	'team_people',
	'tasks',
	'task_guests',
	'notes',
	'files',
	'remarks',
	'audits',
]
const UNDER_PROJECT = ['project_people', 'project_contacts', 'tasks', 'task_guests', 'notes', 'files', 'remarks', 'audits']
const UNDER_TASK = ['task_guests', 'notes', 'files']

/** Every way a caller of the application holds a right, over the rows that stand now. */
function readsOf(world: World): Read[] {
	const reads: Read[] = []
	const first = (table: string, index: number): Row | undefined => world.get(table)?.[index]
	const idOf = (row: Row | undefined): string => String(row?.['id'] ?? 'none')
	const add = (principal: string, name: string, via: Read['via'], capability: unknown, tables: readonly string[], own?: string): void => {
		const authority = authorityOf(principal)
		for (const table of tables) reads.push({ name: `${principal} ${name} ${table}`, authority, principal, capability, via, table, own: false })
		if (own !== undefined) reads.push({ name: `${principal} ${name} itself`, authority, principal, capability, via, table: own, own: true })
	}
	const [org, project, task] = [first('orgs', 0), first('projects', 1), first('tasks', 1)]
	const inOrg = { dimension: 'org', values: [idOf(org)] }
	const inProject = { dimension: 'project', values: [idOf(project)] }
	const contained = [{ dimension: 'task', values: [idOf(first('tasks', 0))] }]
	const projectOf = (row: Row | undefined) => ({ org: String(row?.['org_id'] ?? 'none') })
	const taskOf = (row: Row | undefined) => ({ org: String(row?.['org_id'] ?? 'none'), project: String(row?.['project_id'] ?? 'none') })
	for (const action of ['work.read', 'money.read']) {
		const alice = authorityOf(ALICE)
		add(ALICE, `${action} everywhere`, 'within', alice.within('project', action, 'all'), UNDER_PROJECT)
		add(ALICE, `${action} in an org`, 'within', alice.within('project', action, [], [inOrg]), ['projects', ...UNDER_PROJECT])
		add(ALICE, `${action} in nodes of three kinds`, 'within', alice.within('project', action, inProject.values, [inOrg], contained), [
			'projects',
			...UNDER_PROJECT,
		])
		add(ALICE, `${action} on a project`, 'target', alice.ref('project', action, idOf(project), projectOf(project)), UNDER_PROJECT, 'projects')
		add(ALICE, `${action} on an org`, 'target', alice.ref('org', action, idOf(org)), UNDER_ORG, 'orgs')
		add(ALICE, `${action} on a task`, 'target', alice.ref('task', action, idOf(task), taskOf(task)), UNDER_TASK, 'tasks')
		add(ALICE, `${action} of the application`, 'app', alice.app(action), ['projects', 'tasks', 'notes', 'files', 'remarks'])
		for (const principal of PRINCIPALS) {
			const who = authorityOf(principal)
			for (const relation of ['member', 'lead', 'guest', 'contact']) {
				for (const inside of [null, inOrg, inProject]) {
					const hold = { relation, inside }
					const place = inside === null ? 'anywhere' : `inside a ${inside.dimension}`
					add(principal, `${action} as ${relation} ${place}`, 'within', who.within('project', action, [], [], [], [hold]), ['projects', ...UNDER_PROJECT])
					add(
						principal,
						`${action} as ${relation} ${place} on a project`,
						'target',
						who.ref('project', action, idOf(project), projectOf(project), [hold]),
						UNDER_PROJECT,
						'projects',
					)
					add(
						principal,
						`${action} as ${relation} ${place} on a task`,
						'target',
						who.ref('task', action, idOf(task), taskOf(task), [hold]),
						UNDER_TASK,
						'tasks',
					)
				}
			}
			add(principal, `${action} in a team`, 'within', who.within('team', action, [], [inOrg], [], ['inTeam']), ['teams', 'team_people', 'tasks'])
			add(principal, `${action} in a team, by project`, 'within', who.within('project', action, [], [], [], ['inTeam']), ['tasks'])
			add(principal, `${action} as several`, 'within', who.within('project', action, inProject.values, [], [], ['member', 'guest']), [
				'projects',
				...UNDER_PROJECT,
			])
		}
	}
	for (const principal of PRINCIPALS) {
		const who = authorityOf(principal)
		const desk = first('desks', 0)
		const thread = first('threads', 0)
		add(principal, 'own desks', 'within', who.within('desk', 'desk.read', [], [], [], ['ownDesk']), ['desks', 'reminders'])
		add(principal, 'a desk as its owner', 'target', who.ref('desk', 'desk.read', idOf(desk), projectOf(desk), ['ownDesk']), ['reminders'], 'desks')
		add(principal, 'threads they are in', 'within', who.within('thread', 'thread.open', [], [], [], ['inThread']), ['threads', 'thread_people'])
		add(principal, 'messages the view lists', 'within', who.within('thread', 'message.read', [], [], [], ['readsMessage']), ['messages'])
		add(
			principal,
			'messages of a thread the view lists',
			'target',
			who.ref('thread', 'message.read', idOf(thread), projectOf(thread), ['readsMessage']),
			['messages'],
		)
		add(principal, 'messages by a role', 'within', who.within('thread', 'message.read', [], [inOrg]), ['messages'])
		add(principal, 'labels', 'reference', null, ['labels'])
	}
	const alice = authorityOf(ALICE)
	add(ALICE, 'the open settings', 'app', alice.app('settings.read'), ['settings'])
	add(ALICE, 'every setting', 'app', alice.app('settings.all'), ['settings', 'people'])
	add(ALICE, 'the settings by two rights', 'app', alice.anyOf(['settings.read', 'settings.all']), ['settings'])
	add(ALICE, 'the open settings from a task', 'app', alice.ref('task', 'settings.read', idOf(task), taskOf(task)), ['settings'])
	return reads
}

/** The rows a read answers, or `undefined` where the layer refuses it altogether: nobody gets an answer to such a one. */
async function answerOf(data: DataAccess, site: DataSite, read: Read): Promise<readonly Row[] | undefined> {
	try {
		const handles = data.handles(site)
		const handle = read.via === 'target'
			? handles.target(read.capability, 'on')
			: read.via === 'reference'
			? handles.reference
			: handles[read.via](read.capability)
		const rows: unknown = read.own ? handle : Reflect.get(handle, read.table)
		const method: unknown = typeof rows === 'object' && rows !== null ? Reflect.get(rows, read.own ? 'get' : 'list') : undefined
		if (typeof method !== 'function') return undefined
		const answer: unknown = await Reflect.apply(method, rows, read.own ? [] : [{ limit: 100 }])
		const result = read.own ? [answer] : typeof answer === 'object' && answer !== null ? Reflect.get(answer, 'items') : []
		return rowList.parse(result)
	} catch (error) {
		if (error instanceof NotFoundError) return []
		if (error instanceof CapabilityError) return undefined
		throw error
	}
}

function standingQuestion(grant: CapabilityGrant | undefined) {
	if (grant === undefined || grant.kind === 'app' || grant.kind === 'row') return { relations: [], grants: [] }
	return {
		relations: grant.relations.map((hold) => hold.relation),
		grants: grant.kind === 'within' && grant.values !== 'all'
			? [{ dimension: grant.dimension, values: grant.values }, ...grant.containers, ...grant.contained]
			: [],
	}
}

interface Seen {
	readonly reach: LiveReach
	readonly standing: LiveStanding
	readonly rows: readonly Row[]
}

/** What each of `reads` answers now, and the topics it would be told of. */
async function see(database: Database, reads: readonly Read[]): Promise<ReadonlyMap<Read, Seen>> {
	const seen = new Map<Read, Seen>()
	await Promise.all(PRINCIPALS.map(async (principal) => {
		const layer = scoped(liveWorld)
		const binding = bindScopedDatabaseProvisionally(layer, { database, capabilities: authorityOf(principal) })
		const data = dataAccessOf(layer)
		const transaction = data.invocation(true)
		const site: DataSite = { kind: 'query', unscoped: {}, principal, check() {}, session: () => transaction.session() }
		try {
			for (const read of reads) {
				const model = modelOf(models, read.table)
				const rows = read.principal === principal ? await answerOf(data, site, read) : undefined
				if (rows === undefined || model === undefined) continue
				const grant = read.via === 'reference' ? undefined : read.authority.resolve(read.capability)
				const question = { principal, ...standingQuestion(grant) }
				const standing = await standingOf(models, relations, await transaction.session(), question, new Date(), 500)
				if (standing === null) throw new Error('the world outgrew the limit of a standing')
				seen.set(read, { rows, standing, reach: grant === undefined ? referenceReach(model) : liveReach(relations, model, grant, standing) })
			}
		} finally {
			await transaction.rollback()
			binding.release()
		}
	}))
	return seen
}

/** The rows of `table` whose ignored columns, or columns with a right of their own, one write changed. */
function movedQuietly(table: string, before: World, after: World): ReadonlySet<unknown> {
	const model = modelOf(models, table)
	const quiet = [...Object.keys(model?.live?.ignore ?? {}), ...Object.keys(model?.columnReads ?? {})]
	const old = new Map((before.get(table) ?? []).map((row) => [row['id'], row]))
	return new Set(
		(after.get(table) ?? []).filter((row) => quiet.some((column) => row[column] !== old.get(row['id'])?.[column])).map((row) => row['id']),
	)
}

/**
 * An answer as far as it is news to its reader. A row the table keeps for one person is none to anybody else, an ignored
 * column to nobody, and a version none in a row whose quiet columns moved: it would say that something hidden did.
 */
function news(read: Read, rows: readonly Row[], quietly: ReadonlySet<unknown>): readonly Row[] {
	const model = modelOf(models, read.table)
	const person = model?.live?.person
	const ignored = Object.keys(model?.live?.ignore ?? {})
	return rows
		.filter((row) => person === undefined || row[person] === null || row[person] === read.principal)
		.map((row) =>
			Object.fromEntries(
				Object.entries(row).filter(([column]) => !ignored.includes(column) && (column !== model?.version || !quietly.has(row['id']))),
			)
		)
}

const same = (one: unknown, other: unknown): boolean => Bun.deepEquals(one, other, true)

function suite(dialect: SqlDialect, open: () => Promise<Backend>): void {
	describe.skipIf(dialect === 'postgres' && !hasPostgres)(`on ${dialect}`, () => {
		let backend: Backend
		beforeAll(async () => {
			backend = await open()
		})
		afterAll(async () => backend?.close())

		const seeds = Number(process.env['LIVE_SEEDS'] ?? LENGTH[dialect].seeds)
		const steps = Number(process.env['LIVE_STEPS'] ?? LENGTH[dialect].steps)
		for (let seed = 1; seed <= seeds; seed++) {
			test(`nobody hears of what they may not see, and nobody misses what they do (seed ${seed})`, async () => {
				for (const table of Object.keys(TABLES).reverse()) await backend.run(`delete from ${table}`)
				const writes = new Writes(dialect, seed)
				for (const table of [...Object.keys(TABLES), ...Object.keys(TABLES), 'tasks', 'tasks', 'notes', 'notes', 'notes']) {
					const statement = insertion(writes, await worldOf(backend), table)
					if (statement !== undefined) await backend.run(statement)
				}
				await backend.run(`delete from ${LIVE_CHANGES_TABLE}`)
				let told = 0
				let changed = 0
				for (let step = 0; step < steps; step++) {
					const world = await worldOf(backend)
					const statement = randomWrite(writes, world)
					const named = new Set(statement.split(/\W+/))
					const reads = readsOf(world).filter((read) => writes.chance(named.has(read.table) ? SAMPLE.named : SAMPLE.other))
					const before = await see(backend.database, reads)
					try {
						await backend.run(statement)
					} catch (error) {
						// A team or a person somebody's row still names: the database refuses it and nothing changed.
						if (error instanceof Error && /constraint/i.test(error.message)) continue
						throw error
					}
					const written = new Set((await backend.rows(`select topic from ${LIVE_CHANGES_TABLE}`)).map((row) => String(row['topic'])))
					await backend.run(`delete from ${LIVE_CHANGES_TABLE}`)
					const changedWorld = await worldOf(backend)
					const after = await see(backend.database, [...before.keys()])
					for (const [read, was] of before) {
						const is = after.get(read)
						const heard = was.reach.topics.filter((topic) => written.has(topic))
						const context = `${statement}\n${read.name}\nwritten: ${[...written].join(' ')}\nheard: ${heard.join(' ')}`
						const quietly = movedQuietly(read.table, world, changedWorld)
						const differs = !same(news(read, was.rows, quietly), news(read, is?.rows ?? [], quietly))
						if (heard.length > 0 && !differs) throw new Error(`told of a change they do not see\n${context}`)
						if (heard.length > 0) told++
						const missed = was.reach.whole && heard.length === 0 && differs
						if (missed && read.table !== 'audits' && same(was.standing, is?.standing)) throw new Error(`not told of a change they see\n${context}`)
						if (differs) changed++
					}
				}
				// The run met both cases often, so its silence says something.
				expect(told).toBeGreaterThan(steps)
				expect(changed).toBeGreaterThan(steps)
			}, 600_000)
		}
	})
}

suite('sqlite', openWorldOnSqlite)
suite('postgres', openWorldOnPostgres)
