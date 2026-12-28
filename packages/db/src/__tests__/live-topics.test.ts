// What an open page may be told (ADR-0106), held against what its reader may read. Random writes run over a small
// application (`fixtures/live-world.ts`), and after each one every reader is asked twice:
//
//   - a topic of theirs was written: did the answer of that very read change? If not, they learned of something hidden.
//   - the answer changed: was a topic of theirs written? If not, their page is stale and nothing says so.
//
// The answers come from the data layer itself, so the topics are judged by the same predicates a request is. Runs on
// SQLite and, with FABRIKA_TEST_POSTGRES_URL, on Postgres. LIVE_SEEDS and LIVE_STEPS make it longer.

import { openTestPostgres, testUsesPostgresJs } from '@fabrika/db/testing'
import { installLiveTriggers, PostgresDatabase } from '@fabrika/platform-node'
import { SQL } from 'bun'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { type Database, sessionOf, type SqlDialect } from '../database'
import { CapabilityError, NotFoundError } from '../errors'
import { bindScopedDatabaseProvisionally, type DataAccess, dataAccessOf, type DataSite } from '../framework'
import { type LiveReach, liveReach, type LiveStanding, referenceReach } from '../live-reach'
import { toldOf } from '../live-readers'
import { standingOf, type StandingQuestion, standingQuestion } from '../live-standing'
import { LIVE_MANY, liveTables, manyOf, topicNode, topicOf } from '../live-tables'
import { postgresLiveTriggers, sqliteLiveTriggers } from '../live-triggers'
import { FRAMEWORK_MIGRATIONS, LIVE_CHANGES_TABLE } from '../migrations'
import { SQLITE_FRAMEWORK_MIGRATIONS } from '../migrations-sqlite'
import { modelOf, tableModels } from '../policy'
import { openSqlite } from '../sqlite'
import { bunSqliteStorage } from '../sqlite-bun'
import { layerReach, scoped } from '../store'
import { TestAuthority } from './fixtures/authority'
import { liveMigration, liveWorld } from './fixtures/live-world'
import { ALICE, insertion, PRINCIPALS, randomWrite, type Row, rowList, TABLES, TWINS, type World, worldOf, Writes } from './fixtures/live-writes'

const URL_VAR = 'FABRIKA_TEST_POSTGRES_URL'
const url = process.env[URL_VAR]
const hasPostgres = url !== undefined && url !== ''
if (!hasPostgres) console.warn(`live-topics.test.ts: the Postgres half is skipped; set ${URL_VAR} to run it`)

/** `test:postgres-js` repeats the suite for its driver, which SQLite does not use, and the main suite ran that half already. */
const repeatsForDriver = testUsesPostgresJs()

/** How long the run is, unless LIVE_SEEDS and LIVE_STEPS say otherwise. Postgres answers over a socket, so it gets less. */
const LENGTH = { sqlite: { seeds: 3, steps: 80 }, postgres: { seeds: 2, steps: 25 } } as const

const live = liveTables(liveWorld)
const models = tableModels(liveWorld)
const { relations } = layerReach(models)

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
	const owner = PostgresDatabase.connect(url ?? '', { max: 1 })
	await sql.unsafe(`create schema ${schema}`)
	await sql.unsafe(`set search_path to ${schema}`)
	await sql.unsafe(frameworkSql(FRAMEWORK_MIGRATIONS))
	await sql.unsafe(liveMigration('postgres'))
	await installLiveTriggers(owner, schema, postgresLiveTriggers(schema, live))
	await owner.close()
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

/** One read a caller makes: the capability, the handle it goes through, and the table. */
interface Read {
	readonly name: string
	/** The same for the same read of another step. */
	readonly key: string
	readonly authority: TestAuthority
	readonly principal: string
	readonly capability: unknown
	readonly via: 'target' | 'within' | 'app' | 'reference'
	/** The table, or `undefined` for the target's own row. */
	readonly table: string
	readonly own: boolean
	/** Rows an access view lists, whose readers it is asked for after a write (`live.readers`). */
	readonly viewed: boolean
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
	'offers',
	'papers',
	'paper_people',
	'audits',
]
const UNDER_PROJECT = [
	'project_people',
	'project_contacts',
	'tasks',
	'task_guests',
	'notes',
	'files',
	'remarks',
	'offers',
	'papers',
	'paper_people',
	'audits',
]
const UNDER_TASK = ['task_guests', 'notes', 'files']

/** Every way a caller of the application holds a right, over the rows that stand now. */
function readsOf(world: World): Read[] {
	const reads: Read[] = []
	const first = (table: string, index: number): Row | undefined => world.get(table)?.[index]
	const idOf = (row: Row | undefined): string => String(row?.['id'] ?? 'none')
	const add = (principal: string, name: string, via: Read['via'], capability: unknown, tables: readonly string[], own?: string): void => {
		const authority = authorityOf(principal)
		const grant = capability === null
			? ''
			: JSON.stringify(authority.resolve(capability), (_, value: unknown) => value instanceof Map ? [...value] : value)
		for (const table of tables) {
			reads.push({
				name: `${principal} ${name} ${table}`,
				key: `${principal} ${name} ${table} ${grant}`,
				authority,
				principal,
				capability,
				via,
				table,
				own: false,
				viewed: name.includes('the view lists'),
			})
		}
		if (own !== undefined) {
			reads.push({
				name: `${principal} ${name} itself`,
				key: `${principal} ${name} itself ${grant}`,
				authority,
				principal,
				capability,
				via,
				table: own,
				own: true,
				viewed: false,
			})
		}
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
					add(principal, `${action} as ${relation} ${place} on an org`, 'target', who.ref('org', action, idOf(org), {}, [hold]), UNDER_ORG)
				}
			}
			for (const inside of [null, inOrg, inProject]) {
				const hold = { relation: 'readsPaper', inside }
				const listed = `${action} of the papers the view lists ${inside === null ? 'anywhere' : `inside a ${inside.dimension}`}`
				add(principal, listed, 'within', who.within('project', action, [], [], [], [hold]), ['papers'])
				add(principal, `${listed}, in a project`, 'target', who.ref('project', action, idOf(project), projectOf(project), [hold]), ['papers'])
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
	add(ALICE, 'the work by two rights', 'app', alice.anyOf(['work.read', 'money.read']), ['projects', 'tasks', 'notes'])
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

interface Seen {
	readonly read: Read
	readonly reach: LiveReach
	readonly standing: LiveStanding
	readonly rows: readonly Row[]
}

/** The topics a statement told, those of the readers of a view as whoever delivers asks for them after its commit. */
async function deliver(backend: Backend, many: number): Promise<ReadonlySet<string>> {
	const { topics, marked } = toldOf(live, (await backend.rows(`select topic from ${LIVE_CHANGES_TABLE}`)).map((row) => String(row['topic'])), many)
	await backend.run(`delete from ${LIVE_CHANGES_TABLE}`)
	const named = await Promise.all(marked.map((rows) => rows.topics(sessionOf({ database: backend.database }))))
	return new Set([...topics, ...named.flat()])
}

/** What each of `reads` answers now, and the topics it would be told of, by the read's key. */
async function see(database: Database, reads: readonly Read[]): Promise<ReadonlyMap<string, Seen>> {
	const seen = new Map<string, Seen>()
	await Promise.all(PRINCIPALS.map(async (principal) => {
		const layer = scoped(liveWorld)
		const binding = bindScopedDatabaseProvisionally(layer, { database, capabilities: authorityOf(principal) })
		const data = dataAccessOf(layer)
		const transaction = data.invocation(true)
		const site: DataSite = { kind: 'query', unscoped: {}, principal, check() {}, session: () => transaction.session() }
		// Many reads ask the same of where their caller stands, as those of one request do.
		const known = new Map<string, LiveStanding>()
		const standingFor = async (question: StandingQuestion): Promise<LiveStanding> => {
			const key = JSON.stringify(question)
			const standing = known.get(key) ?? await standingOf(models, relations, await transaction.session(), question, new Date(), 500)
			if (standing === null) throw new Error('the world outgrew the limit of a standing')
			known.set(key, standing)
			return standing
		}
		try {
			for (const read of reads) {
				const model = modelOf(models, read.table)
				const rows = read.principal === principal ? await answerOf(data, site, read) : undefined
				if (rows === undefined || model === undefined) continue
				const grant = read.via === 'reference' ? undefined : read.authority.resolve(read.capability)
				const standing = await standingFor(grant === undefined ? { principal, relations: [], grants: [] } : standingQuestion(grant))
				const reach = grant === undefined ? referenceReach(model) : liveReach(relations, model, grant, standing)
				seen.set(read.key, { read, rows, standing, reach })
			}
		} finally {
			await transaction.rollback()
			binding.release()
		}
	}))
	return seen
}

/**
 * Whoever hears that many tasks of a project changed reads all of them by the same right, and whoever does so hears it, whatever
 * task of it their page shows.
 */
function besideOnly(seen: ReadonlyMap<string, Seen>): number {
	let found = 0
	const wide = new Map([...seen.values()].map(({ read, reach }) => [read.name, reach.topics] as const))
	for (const { read: { name, own }, reach } of seen.values()) {
		const around = own ? undefined : wide.get(name.replace(' on a task ', ' '))
		if (around === undefined || !name.includes(' on a task ')) continue
		for (const topic of reach.topics) {
			const [stream = '', node = ''] = topic.split('@')
			const [dimension, org = '', project = '', task] = node.split('/')
			if (dimension !== 'task' || task === '~') continue
			const whole = [`project/${org}/${project}`, `org/${org}`, '*'].some((above) => around.includes(topicOf(stream, above)))
			expect(reach.topics.includes(manyOf(topic)), `${name}: ${topic}`).toBe(whole)
			if (whole) found++
		}
	}
	return found
}

/** Has Alice read all of the project of the task that `readsOf` looks at, and answers a write of the notes of two of its tasks. */
async function manyAtOnce(backend: Backend, writes: Writes): Promise<string> {
	const task = (await worldOf(backend)).get('tasks')?.[1]
	if (task === undefined) throw new Error('the world begins with fewer than two tasks')
	const place = `${writes.literal(String(task['project_id']))}, ${writes.literal(String(task['org_id']))}`
	await backend.run(
		`insert into project_people (id, project_id, org_id, principal_id, role, revoked) values ('many', ${place}, '${ALICE}', 'member', ${
			writes.literal(false)
		})`,
	)
	// Its name comes after those of all others, so the second task stays the second.
	await backend.run(`insert into tasks (id, project_id, org_id, title) values ('zz', ${place}, 'beside')`)
	for (const [id, of] of [['many1', String(task['id'])], ['many2', 'zz']] as const) {
		await backend.run(
			`insert into notes (id, task_id, project_id, org_id, body, visibility) values ('${id}', ${writes.literal(of)}, ${place}, 'one', 'all')`,
		)
	}
	return "update notes set body = 'many' where id in ('many1', 'many2')"
}

/** What the application shows of its papers beside their readers, in a project or in all of them, with the topic that tells of it. */
function publishedPapers(world: World): ReadonlyMap<string, readonly Row[]> {
	const shown = [...(world.get('papers') ?? [])].filter((paper) => paper['state'] === 'out')
		.sort((left, right) => String(left['title']).localeCompare(String(right['title'])))
	// Only what it shows: neither that a paper lies in another project is said, nor which one it is.
	const titles = (papers: readonly Row[]): readonly Row[] => papers.map(({ title }) => ({ title }))
	const places = new Map<string, readonly Row[]>([['papers.published@*', titles(shown)]])
	for (const project of world.get('projects') ?? []) {
		const node = topicNode('project', [String(project['org_id']), String(project['id'])])
		places.set(
			topicOf('papers.published', node),
			titles(shown.filter((paper) => paper['project_id'] === project['id'] && paper['org_id'] === project['org_id'])),
		)
	}
	return places
}

/** Which row it is among those of its table: a key may be unique only within the nodes that hold it. */
const rowName = (table: string, row: Row): string =>
	JSON.stringify(TWINS.includes(table) ? [row['id'], row['project_id'], row['org_id']] : [row['id']])

/** The rows of `table` whose ignored columns, or columns with a right of their own, one write changed. */
function movedQuietly(table: string, before: World, after: World): ReadonlySet<unknown> {
	const model = modelOf(models, table)
	const quiet = [...Object.keys(model?.live?.ignore ?? {}), ...Object.keys(model?.columnReads ?? {})]
	const old = new Map((before.get(table) ?? []).map((row) => [rowName(table, row), row]))
	return new Set(
		(after.get(table) ?? []).filter((row) => quiet.some((column) => row[column] !== old.get(rowName(table, row))?.[column])).map((row) =>
			rowName(table, row)
		),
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
				Object.entries(row).filter(([column]) => !ignored.includes(column) && (column !== model?.version || !quietly.has(rowName(read.table, row)))),
			)
		)
}

/** The rows of an answer that lie in the project of `topic`: the topic is about them alone, wherever else its reader sees. */
function inProjectOf(topic: string, table: string, rows: readonly Row[], world: World): readonly Row[] {
	const places = new Map(
		(world.get(table) ?? []).map((row) => [rowName(table, row), topicNode('project', [String(row['org_id']), String(row['project_id'])])]),
	)
	return rows.filter((row) => topic.endsWith(`@${places.get(rowName(table, row))}`))
}

const same = (one: unknown, other: unknown): boolean => Bun.deepEquals(one, other, true)

function suite(dialect: SqlDialect, open: () => Promise<Backend>): void {
	describe.skipIf(dialect === 'postgres' ? !hasPostgres : repeatsForDriver)(`on ${dialect}`, () => {
		let backend: Backend
		beforeAll(async () => {
			backend = await open()
		})
		afterAll(async () => backend?.close())

		/** What the whole run met of the two kinds of topic few writes touch. */
		let published = 0
		let byName = 0
		let beside = 0
		let asMany = 0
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
				// Few of the writes put a task in a team, by whose people it is reached on a path of its own.
				await backend.run(
					'update tasks set team_id = (select min(id) from teams where teams.org_id = tasks.org_id) where id <> (select min(id) from tasks)',
				)
				// Every other run tells of two tasks of a project as an import does of hundreds. It starts with such a write, to
				// somebody who reads the whole project: a short run of random ones may meet none.
				const many = seed % 2 === 0 ? 1 : LIVE_MANY
				const first = many === LIVE_MANY ? undefined : await manyAtOnce(backend, writes)
				await backend.run(`delete from ${LIVE_CHANGES_TABLE}`)
				let told = 0
				let changed = 0
				let world = await worldOf(backend)
				// Everybody is asked after every write; what they answer is also what the next write starts from.
				let before = await see(backend.database, readsOf(world))
				for (let step = 0; step < steps; step++) {
					const statement = step === 0 && first !== undefined ? first : randomWrite(writes, world)
					try {
						await backend.run(statement)
					} catch (error) {
						// A team or a person somebody's row still names: the database refuses it and nothing changed.
						if (error instanceof Error && /constraint/i.test(error.message)) continue
						throw error
					}
					const written = await deliver(backend, many)
					const changedWorld = await worldOf(backend)
					const next = readsOf(changedWorld)
					const after = await see(backend.database, next)
					beside += besideOnly(after)
					// The first project is another one now: whoever read the former still holds the right to it.
					const former = new Set(next.map((read) => read.key))
					const left = await see(backend.database, [...before.values()].map(({ read }) => read).filter((read) => !former.has(read.key)))
					for (const [key, was] of before) {
						const { read } = was
						const is = after.get(key) ?? left.get(key)
						const heard = was.reach.topics.filter((topic) => written.has(topic))
						const context = `${statement}\n${read.name}\nwritten: ${[...written].join(' ')}\nheard: ${heard.join(' ')}`
						const quietly = movedQuietly(read.table, world, changedWorld)
						const [had, has] = [news(read, was.rows, quietly), news(read, is?.rows ?? [], quietly)]
						const differs = !same(had, has)
						// Whoever may not see where an offer lies hears that it left a project they read, also if they still see it in another.
						const moved = read.table === 'offers'
							&& heard.some((topic) => !same(inProjectOf(topic, 'offers', had, world), inProjectOf(topic, 'offers', has, changedWorld)))
						// Of many it is some other one, which the same reader may read: `besideOnly`.
						const some = heard.length > 0 && heard.every((topic) => topic.endsWith('/~'))
						if (some) asMany++
						if (heard.length > 0 && !differs && !moved && !some) throw new Error(`told of a change they do not see\n${context}`)
						if (heard.length > 0) told++
						if (heard.length > 0 && read.viewed) byName++
						// Who reads one of them alone is told by the next grant.
						const alone = was.reach.topics.some((topic) => written.has(manyOf(topic)))
						const missed = was.reach.gaps.length === 0 && heard.length === 0 && differs && !alone
						// A view is asked about the rows a statement wrote, as they are now: of those a reader misses none. It may
						// also list a row nobody wrote, since it names one by its key, which another may come to share.
						const [, target] = statement.match(/^(?:insert into|update|delete from) (\w+)/) ?? []
						const known = new Set(news(read, was.rows, quietly).map((row) => JSON.stringify(row)))
						const stood = new Map((world.get(read.table) ?? []).map((row) => [rowName(read.table, row), row]))
						const wrote = new Set(
							(changedWorld.get(read.table) ?? []).filter((row) => !same(row, stood.get(rowName(read.table, row)))).map((row) => rowName(read.table, row)),
						)
						const fresh = news(read, is?.rows ?? [], quietly).some((row) => wrote.has(rowName(read.table, row)) && !known.has(JSON.stringify(row)))
						if (read.viewed && target === read.table && fresh && heard.length === 0) throw new Error(`a reader of the view is not told\n${context}`)
						if (missed && read.table !== 'audits' && same(was.standing, is?.standing)) throw new Error(`not told of a change they see\n${context}`)
						if (differs) changed++
					}
					const shown = publishedPapers(changedWorld)
					for (const [topic, papers] of publishedPapers(world)) {
						// The papers of many projects of an organization, told as one: whoever sees those of one project reads them with the next grant.
						if (topic.includes('/') && written.has(manyOf(topic))) {
							expect(written.has(topic), `${statement}\n${topic}`).toBe(false)
							continue
						}
						expect(written.has(topic), `${statement}\n${topic}`).toBe(!same(papers, shown.get(topic) ?? []))
						if (written.has(topic)) published++
					}
					world = changedWorld
					before = after
				}
				// The run met both cases often, so its silence says something.
				expect(told).toBeGreaterThan(steps)
				expect(changed).toBeGreaterThan(steps)
			}, 600_000)
		}

		test('the run met what the application shows of a table and the readers of a view', () => {
			expect(published).toBeGreaterThan(0)
			expect(byName).toBeGreaterThan(0)
			expect([beside > 0, asMany > 0 || seeds < 2]).toEqual([true, true])
		})
	})
}

suite('sqlite', openWorldOnSqlite)
suite('postgres', openWorldOnPostgres)
