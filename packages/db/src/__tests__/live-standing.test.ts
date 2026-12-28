// Where a caller stands (ADR-0106), asked of a database whose keys are no text, and with nodes on every level. Whether
// the topics that follow are the right ones, `live-topics.test.ts` judges.

import { SQL } from 'bun'
import { afterEach, describe, expect, test } from 'bun:test'
import type { RefGrant, WithinGrant } from '../capability'
import { type Database, sessionOf } from '../database'
import { liveReach, type ReachScope, referenceReach } from '../live-reach'
import { toldOf } from '../live-readers'
import { standingOf, standingQuestion } from '../live-standing'
import { LIVE_MANY, liveTables, manyOf, topicOf } from '../live-tables'
import { modelOf, readTables, tableModels } from '../policy'
import { openSqlite } from '../sqlite'
import { bunSqliteStorage } from '../sqlite-bun'
import { layerReach } from '../store'
import { openTestPostgres } from '../testing'

const url = process.env['FABRIKA_TEST_POSTGRES_URL']
if (url === undefined) console.info('live-standing.test.ts: the Postgres half is skipped; set FABRIKA_TEST_POSTGRES_URL to run it')

const world = readTables(
	{
		firms: { columns: ['id'], foreignKeys: [] },
		projects: { columns: ['id', 'firm_id'], foreignKeys: [{ columns: ['firm_id'], table: 'firms', references: ['id'] }] },
		members: {
			columns: ['id', 'project_id', 'firm_id', 'who', 'until'],
			timestamps: ['until'],
			foreignKeys: [{ columns: ['project_id', 'firm_id'], table: 'projects', references: ['id', 'firm_id'] }],
		},
		guests: {
			columns: ['id', 'project_id', 'firm_id', 'who'],
			foreignKeys: [{ columns: ['project_id', 'firm_id'], table: 'projects', references: ['id', 'firm_id'] }],
		},
		tasks: {
			columns: ['id', 'project_id', 'firm_id'],
			foreignKeys: [{ columns: ['project_id', 'firm_id'], table: 'projects', references: ['id', 'firm_id'] }],
		},
		watchers: {
			columns: ['id', 'task_id', 'project_id', 'firm_id', 'who'],
			foreignKeys: [{ columns: ['task_id', 'project_id', 'firm_id'], table: 'tasks', references: ['id', 'project_id', 'firm_id'] }],
		},
		settings: { columns: ['id', 'kind', 'value', 'secret'], foreignKeys: [] },
	},
	{
		firms: { scope: { dimension: 'firm' }, actions: { read: 'work.read', appCount: ['work.count'] } },
		projects: { scope: { dimension: 'project', in: { dimension: 'firm', column: 'firm_id' } }, actions: { read: 'work.read' } },
		members: {
			scope: { child: 'projects' },
			actions: { read: 'work.read' },
			confers: {
				member: { principal: 'who', expires: 'until' },
				lodger: { principal: 'who', expires: 'until', when: { until: { gt: { now: true } } } },
			},
		},
		guests: { scope: { child: 'projects' }, actions: { read: 'work.read' }, confers: { guest: { principal: 'who' } } },
		tasks: { scope: { dimension: 'task', in: { dimension: 'project', column: 'project_id' } }, actions: { read: 'work.read' } },
		watchers: { scope: { child: 'tasks' }, actions: { read: 'work.read' }, confers: { watcher: { principal: 'who' } } },
		settings: {
			scope: { app: 'one set for the application' },
			actions: { read: ['work.read', 'work.count'], update: ['work.write', 'work.audit'] },
			when: { 'work.read': { kind: { eq: 'open' } } },
			columns: { secret: { read: 'work.audit' } },
			update: ['kind'],
		},
	},
	{
		dimensions: { firm: {}, project: { in: 'firm' }, task: { in: 'project' } },
		actions: { 'work.read': 'Read', 'work.count': 'Count', 'work.write': 'Write', 'work.audit': 'Audit' },
		relations: { member: { dimension: 'project' }, lodger: { dimension: 'project' }, guest: { dimension: 'project' }, watcher: { dimension: 'task' } },
	},
)
const models = tableModels(world)
const { relations } = layerReach(models)

const id = (n: number): string => `0199f1d2-0000-7000-8000-${String(n).padStart(12, '0')}`
const [FIRM, SECOND] = [id(1), id(2)]
const [OWN, OTHER] = [id(11), id(12)]
const ANN = id(21)

const tables = (key: string, time: string): string =>
	`create table firms (id ${key} primary key);
create table projects (id ${key} not null, firm_id ${key} not null references firms (id), primary key (id, firm_id));
create table members (id ${key} primary key, project_id ${key} not null, firm_id ${key} not null, who text not null, until ${time});
create table guests (id ${key} primary key, project_id ${key} not null, firm_id ${key} not null, who ${key} not null);
create table tasks (id ${key} primary key, project_id ${key} not null, firm_id ${key} not null);
create table watchers (id ${key} primary key, task_id ${key} not null, project_id ${key} not null, firm_id ${key} not null, who text not null);
insert into firms values ('${FIRM}');
insert into projects values ('${OWN}', '${FIRM}'), ('${OTHER}', '${FIRM}');
insert into members values ('${id(31)}', '${OWN}', '${FIRM}', '${ANN}', '2100-01-01T00:00:00.000Z'), ('${
		id(32)
	}', '${OTHER}', '${FIRM}', '${ANN}', '2001-01-01T00:00:00.000Z');
insert into guests values ('${id(41)}', '${OTHER}', '${FIRM}', '${ANN}');`

const closing: (() => Promise<void>)[] = []
afterEach(async () => {
	for (const close of closing.splice(0)) await close()
})

/** `more` runs after the tables stand. */
const openers: Readonly<Record<string, (more?: string) => Promise<Database>>> = {
	SQLite: async (more = '') => {
		const storage = bunSqliteStorage()
		storage.sql.exec(`${tables('text collate nocase', 'text')}\n${more}`)
		return openSqlite(storage)
	},
	Postgres: async (more = '') => {
		const schema = `live_${Bun.randomUUIDv7().replaceAll('-', '').slice(-12)}`
		const sql = new SQL({ url, adapter: 'postgres', max: 1, connection: { search_path: schema } })
		await sql.unsafe(`create schema ${schema}`)
		await sql.unsafe(`${tables('uuid', 'timestamptz')}\n${more}`)
		const database = openTestPostgres({ url: url ?? '', schema, max: 1 })
		closing.push(async () => {
			await database.close()
			await sql.unsafe(`drop schema ${schema} cascade`)
			await sql.close()
		})
		return database
	},
}

describe.each(Object.keys(openers))('on %s', (name) => {
	test.skipIf(name === 'Postgres' && url === undefined)(
		'a caller stands where their relations and their grants say, by keys of any type',
		async () => {
			const database = await openers[name]?.()
			if (database === undefined) throw new Error('no database')
			const question = {
				principal: ANN,
				relations: ['member', 'guest'],
				// The person's own id among the nodes: one value for a text, a uuid of a person and a uuid of a project.
				grants: [{ dimension: 'project', values: [OWN, OTHER, ANN] }, { dimension: 'firm', values: [FIRM] }],
			}
			const at = (project: string) => ({ firm: FIRM, project })
			expect(await standingOf(models, relations, sessionOf({ database }), question, new Date('2026-01-01T00:00:00.000Z'), 10)).toEqual({
				relations: { member: [at(OWN)], guest: [at(OTHER)] },
				nodes: { project: { [OWN]: [at(OWN)], [OTHER]: [at(OTHER)] }, firm: { [FIRM]: [{ firm: FIRM }] } },
				endsAt: Date.parse('2100-01-01T00:00:00.000Z'),
			})
		},
	)

	test.skipIf(name === 'Postgres' && url === undefined)(
		'a relation that the clock decides is at no node for sure, and ends when its row says',
		async () => {
			const database = await openers[name]?.()
			if (database === undefined) throw new Error('no database')
			const question = { principal: ANN, relations: ['lodger'], grants: [] }
			expect(await standingOf(models, relations, sessionOf({ database }), question, new Date('2026-01-01T00:00:00.000Z'), 10)).toEqual({
				relations: {},
				nodes: {},
				endsAt: Date.parse('2100-01-01T00:00:00.000Z'),
			})
		},
	)

	test.skipIf(name === 'Postgres' && url === undefined)('a key two firms use names the node of each, and its reader hears of both', async () => {
		const database = await openers[name]?.(`insert into firms values ('${SECOND}'); insert into projects values ('${OWN}', '${SECOND}');`)
		const guests = modelOf(models, 'guests')
		if (database === undefined || guests === undefined) throw new Error('no database')
		const question = { principal: ANN, relations: [], grants: [{ dimension: 'project', values: [OWN] }] }
		const standing = await standingOf(models, relations, sessionOf({ database }), question, new Date(), 10)
		if (standing === null) throw new Error('a caller of two nodes stands somewhere')
		const nodes = [...standing.nodes['project']?.[OWN] ?? []].sort((one, other) => String(one['firm']) < String(other['firm']) ? -1 : 1)
		expect(nodes).toEqual([{ firm: FIRM, project: OWN }, { firm: SECOND, project: OWN }])
		const within: WithinGrant = {
			kind: 'within',
			dimension: 'project',
			action: 'work.read',
			principal: ANN,
			values: [OWN],
			containers: [],
			contained: [],
			relations: [],
			revealing: [],
		}
		const { topics, gaps } = liveReach(relations, guests, within, standing)
		expect({ topics: [...topics].sort(), gaps }).toEqual({ topics: [`guests@project/${FIRM}/${OWN}`, `guests@project/${SECOND}/${OWN}`], gaps: [] })
	})

	const ref: RefGrant = {
		kind: 'ref',
		dimension: 'project',
		action: 'work.read',
		principal: ANN,
		id: OWN,
		chain: new Map([['firm', FIRM]]),
		relations: [],
		revealing: [],
		paths: [],
	}
	const reachOf = async (more: string, grant: RefGrant | WithinGrant, table = 'tasks') => {
		const database = await openers[name]?.(more)
		const model = modelOf(models, table)
		if (database === undefined || model === undefined) throw new Error('no database')
		const standing = await standingOf(models, relations, sessionOf({ database }), standingQuestion(grant), new Date(), 10)
		if (standing === null) throw new Error('the caller stands somewhere')
		return liveReach(relations, model, grant, standing)
	}

	test.skipIf(name === 'Postgres' && url === undefined)('a relation below an object reaches what lies in it, not in one of the same key', async () => {
		const [here, there] = [id(51), id(52)]
		const twins = `insert into firms values ('${SECOND}'); insert into projects values ('${OWN}', '${SECOND}');
insert into tasks values ('${here}', '${OWN}', '${FIRM}'), ('${there}', '${OWN}', '${SECOND}');
insert into watchers values ('${id(61)}', '${here}', '${OWN}', '${FIRM}', '${ANN}'), ('${id(62)}', '${there}', '${OWN}', '${SECOND}', '${ANN}');`
		for (const inside of [null, { dimension: 'firm', values: [FIRM] }]) {
			expect(await reachOf(twins, { ...ref, relations: [{ relation: 'watcher', inside }] })).toEqual({
				topics: [`tasks@task/${FIRM}/${OWN}/${here}`],
				gaps: [],
			})
		}
	})

	test.skipIf(name === 'Postgres' && url === undefined)('an id the database spells otherwise is of no node that anybody hears of', async () => {
		const within: WithinGrant = {
			kind: 'within',
			dimension: 'firm',
			action: 'work.read',
			principal: ANN,
			values: [FIRM],
			containers: [],
			contained: [],
			relations: [],
			revealing: [],
		}
		expect(await reachOf('', ref)).toEqual({ topics: [`tasks@project/${FIRM}/${OWN}`], gaps: [] })
		expect(await reachOf('', within)).toEqual({ topics: [`tasks@firm/${FIRM}`], gaps: [] })
		expect(await reachOf('', { ...ref, id: OWN.toUpperCase() })).toEqual({ topics: [], gaps: ['unplaced'] })
		expect(await reachOf('', { ...within, values: [FIRM.toUpperCase()] })).toEqual({ topics: [], gaps: ['unplaced'] })
		const watching = (firm: string) => ({ ...within, values: [], relations: [{ relation: 'watcher', inside: { dimension: 'firm', values: [firm] } }] })
		expect(await reachOf('', watching(FIRM))).toEqual({ topics: [], gaps: [] })
		expect(await reachOf('', watching(FIRM.toUpperCase()))).toEqual({ topics: [], gaps: ['unplaced'] })
	})
})

test('an id of a dimension without a table is a node only as a column of any type would print it', async () => {
	const unowned = tableModels(readTables(
		{ notes: { columns: ['id', 'firm_id'], foreignKeys: [] } },
		{ notes: { scope: { dimension: 'note', in: { dimension: 'firm', column: 'firm_id' } }, actions: { read: 'work.read' } } },
		{ dimensions: { firm: {}, note: { in: 'firm' } }, actions: { 'work.read': 'Read' } },
	))
	const session = sessionOf({ database: openSqlite(bunSqliteStorage()) })
	const known = async (...values: readonly string[]) => {
		const standing = await standingOf(unowned, {}, session, { principal: ANN, relations: [], grants: [{ dimension: 'firm', values }] }, new Date(), 20)
		return Object.keys(standing?.nodes['firm'] ?? {}).sort()
	}
	const asStored = ['-7', '0', '42', 'ACME', 'acme 1', 'o/1~', '0xyz', '1e', 'e2', '1.2.3', '2026-01-02', FIRM]
	expect(await known(...asStored)).toEqual(asStored.sort())
	expect(await known(FIRM.toUpperCase(), FIRM.replaceAll('-', ''), `{${FIRM}}`, '007', '+7', ' 7', '1_000', '-0')).toEqual([])
	expect(await known('1e2', '100.0', '100.', '.5e1', '1E+2', '0x64', '0b11', '-0o7')).toEqual([])
})

test('a table that says it is silent is asked for by the clock, whoever reads it and however', () => {
	const silent = tableModels(readTables(
		{ logs: { columns: ['id'], foreignKeys: [] }, words: { columns: ['id'], foreignKeys: [] } },
		{
			logs: { scope: { app: 'what happened' }, actions: { read: 'work.read' }, live: false },
			words: { scope: { reference: 'the same for everybody' }, actions: { read: 'work.read' }, live: false },
		},
		{ dimensions: { firm: {} }, actions: { 'work.read': 'Read' } },
	))
	const [logs, words] = [modelOf(silent, 'logs'), modelOf(silent, 'words')]
	if (logs === undefined || words === undefined) throw new Error('no table')
	const grant = { kind: 'app', actions: ['work.read'], principal: ANN, public: false } as const
	expect(liveReach({}, logs, grant, { relations: {}, nodes: {} })).toEqual({ topics: [], gaps: ['table_off'] })
	expect(referenceReach(words)).toEqual({ topics: [], gaps: ['table_off'] })
})

test('whoever may count more rows than they read hears of those they read, and looks for the rest by the clock', () => {
	const firms = modelOf(models, 'firms')
	if (firms === undefined) throw new Error('no table')
	const reach = (...actions: [string, ...string[]]) =>
		liveReach(relations, firms, { kind: 'app', actions, principal: ANN, public: false }, { relations: {}, nodes: {} })
	expect(reach('work.read')).toEqual({ topics: ['firms@*'], gaps: [] })
	expect(reach('work.read', 'work.count')).toEqual({ topics: ['firms@*'], gaps: ['counted'] })
	expect(reach('work.count')).toEqual({ topics: [], gaps: ['unread'] })
})

test('whoever may also write what they may not read hears of what they read, and looks for the rest by the clock', () => {
	const settings = modelOf(models, 'settings')
	if (settings === undefined) throw new Error('no table')
	const reach = (...actions: [string, ...string[]]) =>
		liveReach(relations, settings, { kind: 'app', actions, principal: ANN, public: false }, { relations: {}, nodes: {} })
	// `work.count` reads every setting here.
	const told = [expect.stringMatching(/^settings\?[0-9a-f]{12}@\*$/)]
	expect(reach('work.read')).toEqual({ topics: told, gaps: [] })
	// Written by the one action, a closed row is read by its key; and by the other one also a column of its own.
	expect(reach('work.read', 'work.write')).toEqual({ topics: told, gaps: ['written'] })
	expect(reach('work.count', 'work.write')).toEqual({ topics: ['settings@*'], gaps: [] })
	expect(reach('work.count', 'work.audit')).toEqual({ topics: ['settings@*'], gaps: ['written'] })
})

test('many tasks of one project changed at once are told as one, whatever else changed elsewhere, and only of rows', () => {
	const live = liveTables(world)
	const tasks = (project: string, count: number) => Array.from({ length: count }, (_, index) => `tasks@task/${FIRM}/${project}/t${index}`)
	const [few, many] = [tasks('few', LIVE_MANY), tasks('many', LIVE_MANY + 1)]
	const above = ['tasks@*', `tasks@firm/${FIRM}`, ...Array.from({ length: LIVE_MANY + 1 }, (_, index) => `tasks@project/${FIRM}/p${index}`)]
	expect([...toldOf(live, [...few, ...many, ...above]).topics].sort()).toEqual([...few, ...above, `tasks@task/${FIRM}/many/~`].sort())
	// Nobody could be told of many firms but whoever reads them all, and they hear so anyway.
	const firms = Array.from({ length: LIVE_MANY + 1 }, (_, index) => `firms@firm/f${index}`)
	expect(toldOf(live, firms).topics).toEqual(firms)
	// A stream that this release does not know is told as it is.
	const unknown = many.map((topic) => topic.replace('tasks', 'tasks?0123'))
	expect(toldOf(live, unknown).topics).toEqual(unknown)
})

test('one transaction takes a small part of what a hub remembers, however many nodes it changed rows under', () => {
	const tasks = (projects: number, each: number) =>
		Array.from({ length: projects }, (_, project) => [
			`tasks@project/${FIRM}/${project}`,
			...Array.from({ length: each }, (_, task) => `tasks@task/${FIRM}/${project}/${task}`),
		]).flat()
	const told = (projects: number, each: number) =>
		toldOf(liveTables(world), ['tasks@*', `tasks@firm/${FIRM}`, 'other@*', ...tasks(projects, each)]).topics
	expect(told(90, 110)).toHaveLength(3 + 90 * 111)
	expect([...told(100, 110)].sort()).toEqual([
		...['tasks@*', `tasks@firm/${FIRM}`, 'other@*'],
		...Array.from({ length: 100 }, (_, project) => [`tasks@project/${FIRM}/${project}`, `tasks@task/${FIRM}/${project}/~`]).flat(),
	].sort())
	// Past that whoever looks at one place reads it when their grant ends.
	expect(told(6_000, 2).filter((topic) => !/@project\/[^/]+\/\d+$/.test(topic))).toEqual(['tasks@*', `tasks@firm/${FIRM}`, 'other@*'])
	expect(told(6_000, 2)).toHaveLength(3 + 6_000)
	expect(told(12_000, 1)).toEqual(['tasks@*', `tasks@firm/${FIRM}`, 'other@*'])
})

test('nor however many people it wrote a row for: past that none of them hears of it by name', () => {
	const people = (count: number) => Array.from({ length: count }, (_, person) => `notes#p${person}@*`)
	const beside = ['tasks@*', `tasks@project/${FIRM}/a`]
	const told = (count: number) => toldOf(liveTables(world), [...beside, ...people(count)]).topics
	expect(told(9_998)).toHaveLength(10_000)
	// Where the two are too much only together, the innermost nodes go first, and then the people.
	expect(told(9_999)).toEqual(['tasks@*', ...people(9_999)])
	expect(told(10_000)).toEqual(['tasks@*'])
	expect(told(100_000)).toEqual(beside)
})

test('nor however many rows it changed, of a table whose rows are under nothing too', () => {
	// More than a call takes arguments, which on V8 is a tenth of this.
	const firms = Array.from({ length: 1_000_000 }, (_, firm) => `firms@firm/${firm}`)
	expect(toldOf(liveTables(world), ['tasks@*', ...firms]).topics).toEqual(['tasks@*'])
}, 60_000)

test('whoever reads every task of a project hears that many changed, and whoever reads one of them alone does not', () => {
	const tasks = modelOf(models, 'tasks')
	if (tasks === undefined) throw new Error('no table')
	const [task, node] = [id(71), { firm: FIRM, project: OWN, task: id(71) }]
	const standing = {
		relations: { member: [{ firm: FIRM, project: OWN }], watcher: [node] },
		nodes: { task: { [task]: [node] }, project: { [OWN]: [{ firm: FIRM, project: OWN }] }, firm: { [FIRM]: [{ firm: FIRM }] } },
	}
	const ref: RefGrant = {
		kind: 'ref',
		dimension: 'task',
		action: 'work.read',
		principal: ANN,
		id: task,
		chain: new Map([['project', OWN], ['firm', FIRM]]),
		relations: [],
		revealing: [],
		paths: [],
	}
	const within = (dimension: string, value: string): WithinGrant => ({
		kind: 'within',
		dimension,
		action: 'work.read',
		principal: ANN,
		values: [value],
		containers: [],
		contained: [],
		relations: [],
		revealing: [],
	})
	const own = topicOf('tasks', `task/${FIRM}/${OWN}/${task}`)
	const [one, all] = [[own], [own, manyOf(own)]]
	const reach = (grant: RefGrant | WithinGrant, scope: ReachScope = {}) => liveReach(relations, tasks, grant, standing, scope)
	const at = (dimension: string, value: string): ReachScope['holds'] => (action, ...held) =>
		action === 'work.read' && held.join() === `${dimension},${value}`
	// By a grant of IAM on the task, on its project, on the firm, and on another project.
	expect(reach(ref)).toEqual({ topics: one, gaps: [] })
	expect(reach(ref, { holds: at('task', task) })).toEqual({ topics: one, gaps: [] })
	expect(reach(ref, { holds: at('project', OWN) })).toEqual({ topics: all, gaps: [] })
	expect(reach(ref, { holds: at('firm', FIRM) })).toEqual({ topics: all, gaps: [] })
	expect(reach(ref, { holds: at('project', OTHER) })).toEqual({ topics: one, gaps: [] })
	// By a relation to the project, to the task, and to the project for this one task.
	const by = (relation: string, inside: RefGrant['relations'][number]['inside'] = null) => reach({ ...ref, relations: [{ relation, inside }] })
	expect(by('member')).toEqual({ topics: all, gaps: [] })
	expect(by('member', { dimension: 'firm', values: [FIRM] })).toEqual({ topics: all, gaps: [] })
	expect(by('watcher')).toEqual({ topics: one, gaps: [] })
	expect(by('member', { dimension: 'task', values: [task] })).toEqual({ topics: one, gaps: [] })
	// A list that the query narrows to one task.
	const inside = [{ dimension: 'task', values: [task] }]
	expect(reach(within('project', OWN), { inside })).toEqual({ topics: all, gaps: [] })
	expect(reach(within('task', task), { inside })).toEqual({ topics: one, gaps: [] })
	expect(reach({ ...within('project', OWN), values: 'all' }, { inside })).toEqual({ topics: all, gaps: [] })
	expect(reach({ ...within('project', OWN), values: 'all' }, { inside, external: true })).toEqual({ topics: one, gaps: [] })
	// The table itself has no node beside its own.
	expect(reach(within('project', OWN))).toEqual({ topics: [`tasks@project/${FIRM}/${OWN}`], gaps: [] })
})
