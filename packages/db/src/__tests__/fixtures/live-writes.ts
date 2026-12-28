// Random writes over `live-world.ts`, one statement each: what `live-topics.test.ts` judges the topics by, and what the
// triggers are asked again in workerd.

import { z } from 'zod/v4'
import type { SqlDialect } from '../../database'

export const rowList = z.array(z.record(z.string(), z.unknown()))
export type Row = z.infer<typeof rowList>[number]

/** Mulberry32: the same writes for the same seed, whatever the machine. */
export function randomOf(seed: number): () => number {
	let state = seed >>> 0
	return () => {
		state = (state + 0x6D2B79F5) >>> 0
		let mixed = Math.imul(state ^ (state >>> 15), state | 1)
		mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
	}
}

/**
 * The first seed of a test of random worlds: `FABRIKA_TEST_SEED`, or the same one for every pull request, so that a rare
 * fault turns no unrelated one red. A run at home and the nightly one look at others each time.
 */
export function firstSeed(): number {
	const { FABRIKA_TEST_SEED: seed, CI, GITHUB_EVENT_NAME: event } = process.env
	if (seed !== undefined) return Number(seed)
	return CI !== undefined && event !== 'schedule' ? 1 : Math.floor(Math.random() * 1e9)
}

export const ALICE = 'user:alice'
const BOB = 'user:bob'
/** Holds both characters a topic escapes, as an id of theirs may. */
const CAROL = 'portal/ca~rol'
export const PRINCIPALS = [ALICE, BOB, CAROL]

type Value = string | number | boolean | null

/** The random writes: one statement each, over few enough rows that they often meet a reader's. */
export class Writes {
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
			case 'rate':
			case 'price':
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
				return this.pick([null, '2099-01-01T00:00:00.000Z', '2001-01-01T00:00:00.000Z', '2001-01-01T00:00:00.000Z'])
			case 'role':
				return this.pick(['member', 'member', 'lead', 'other'])
			case 'stage':
				return this.pick(['open', 'closed'])
			case 'visibility':
				return this.pick([null, 'team', 'all', 'money', 'nobody'])
			case 'state':
				return this.pick(['draft', 'ready', 'out', 'out'])
			case 'kind':
				return this.pick(['open', 'closed'])
			case 'principal_id':
			case 'owner':
				return this.pick(PRINCIPALS)
			case 'seller':
			case 'for_principal':
			case 'only_for':
				return this.pick([null, null, ...PRINCIPALS])
			case 'secret':
			case 'draft':
				return this.pick([null, 'a', 'b'])
			default:
				return this.pick(['one', 'two', 'three'])
		}
	}

	/** A row of `table` with its key and the columns that place it. */
	insert(table: string, id: string, placed: Readonly<Record<string, Value>>, columns: readonly string[]): string {
		return this.#insert(table, { id, ...placed, ...Object.fromEntries(columns.map((column) => [column, this.value(column)])) })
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
export const TABLES: Readonly<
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
		columns: ['body', 'visibility', 'shared', 'cost', 'rate'],
	},
	files: { prefix: 'f', under: 'tasks', place: { task_id: 'id', project_id: 'project_id', org_id: 'org_id' }, columns: ['name'] },
	remarks: { prefix: 'r', under: 'projects', place: { project_id: 'id', org_id: 'org_id' }, columns: ['body', 'for_principal'] },
	offers: {
		prefix: 'q',
		under: 'projects',
		place: { project_id: 'id', org_id: 'org_id' },
		columns: ['body', 'seller', 'version'],
	},
	papers: {
		prefix: 'w',
		under: 'projects',
		place: { project_id: 'id', org_id: 'org_id' },
		columns: ['title', 'state', 'draft', 'price', 'version'],
	},
	paper_people: { prefix: 'wp', under: 'papers', place: { paper_id: 'id', project_id: 'project_id', org_id: 'org_id' }, columns: ['principal_id'] },
	desks: { prefix: 'd', under: 'orgs', place: { org_id: 'id' }, columns: ['owner'] },
	reminders: { prefix: 'e', under: 'desks', place: { desk_id: 'id', org_id: 'org_id' }, columns: ['body'] },
	threads: { prefix: 'c', under: 'orgs', place: { org_id: 'id' }, columns: ['title'] },
	thread_people: { prefix: 'cp', under: 'threads', place: { thread_id: 'id', org_id: 'org_id' }, columns: ['principal_id', 'since'] },
	messages: { prefix: 'x', under: 'threads', place: { thread_id: 'id', org_id: 'org_id' }, columns: ['seq', 'body', 'only_for'] },
	settings: { prefix: 's', under: null, place: {}, columns: ['kind', 'value', 'secret'] },
	labels: { prefix: 'l', under: null, place: {}, columns: ['name'] },
	audits: { prefix: 'a', under: 'projects', place: { project_id: 'id', org_id: 'org_id' }, columns: ['line'] },
}

/** The tables whose rows may share a key, each unique within what holds it. */
export const TWINS = ['projects', 'papers']

export type World = ReadonlyMap<string, readonly Row[]>

export async function worldOf(backend: { rows(text: string): Promise<readonly Row[]> }): Promise<World> {
	const world = new Map<string, readonly Row[]>()
	for (const table of Object.keys(TABLES)) {
		world.set(
			table,
			await backend.rows(`select * from ${table} order by id${TWINS.includes(table) ? ', org_id' : ''}${table === 'papers' ? ', project_id' : ''}`),
		)
	}
	return world
}

export function insertion(writes: Writes, world: World, table: string): string | undefined {
	const spec = TABLES[table]
	if (spec === undefined) return undefined
	if (table === 'project_contacts') return undefined
	const parents = spec.under === null ? [] : world.get(spec.under) ?? []
	if (spec.under !== null && parents.length === 0) return undefined
	const parent = spec.under === null ? {} : writes.pick(parents)
	const placed = Object.fromEntries(Object.entries(spec.place).map(([column, from]) => [column, String(Reflect.get(parent, from))]))
	// Now and then a key that another node has already and this one has not.
	const taken = TWINS.includes(table) && writes.chance(0.4) ? world.get(table) ?? [] : []
	const twin = taken.map((row) => String(row['id'])).find((id) =>
		!taken.some((row) => row['id'] === id && Object.entries(placed).every(([column, value]) => row[column] === value))
	)
	return writes.insert(table, twin ?? writes.id(spec.prefix), placed, spec.columns)
}

export function randomWrite(writes: Writes, world: World): string {
	const table = writes.pick([
		...Object.keys(TABLES),
		'tasks',
		'notes',
		'notes',
		'project_people',
		'messages',
		'papers',
		'papers',
		'offers',
		'offers',
		'project_contacts',
	])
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
	if (rows.length > 0 && action === 'move' && ['projects', 'tasks', 'papers', 'offers', 'threads', 'orgs'].includes(table)) {
		const id = writes.literal(String(writes.pick(rows)['id']))
		if (table === 'orgs' || table === 'threads') return `update ${table} set id = ${writes.literal(writes.id(spec.prefix))} where id = ${id}`
		if (table === 'tasks' && writes.chance(0.4)) {
			return `update tasks set team_id = (select min(id) from teams where teams.org_id = tasks.org_id) where id = ${id}`
		}
		const parents = world.get(table === 'projects' ? 'orgs' : 'projects') ?? []
		// Mostly within the organization, which nobody who may not see the project hears of.
		const near = writes.chance(0.7)
			? parents.filter((parent) => parent['org_id'] === rows.find((row) => writes.literal(String(row['id'])) === id)?.['org_id'])
			: []
		const parent = writes.pick(near.length === 0 ? parents : near)
		const place = `project_id = ${writes.literal(String(parent['id']))}, org_id = ${writes.literal(String(parent['org_id']))}`
		if (table === 'papers' || table === 'offers') return `update ${table} set ${place} where id = ${id}`
		// A team stays behind: its rows belong to one organization.
		return table === 'tasks'
			? `update tasks set team_id = null, ${place} where id = ${id}`
			: `update projects set org_id = ${
				writes.literal(String(parent['id']))
			} where id = ${id} and not exists (select 1 from tasks where tasks.project_id = projects.id and team_id is not null)`
	}
	if (rows.length > 0 && (action === 'update' || rows.length > 9)) return writes.update(table, spec.columns, writes.where(table, rows))
	return insertion(writes, world, table) ?? 'delete from labels where 1 = 0'
}
