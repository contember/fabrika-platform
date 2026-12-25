// Where a caller stands (ADR-0106), asked of a database whose keys are no text, and with nodes on every level. Whether
// the topics that follow are the right ones, `live-topics.test.ts` judges.

import { SQL } from 'bun'
import { afterEach, describe, expect, test } from 'bun:test'
import { type Database, sessionOf } from '../database'
import { standingOf } from '../live-standing'
import { readTables, tableModels } from '../policy'
import { openSqlite } from '../sqlite'
import { bunSqliteStorage } from '../sqlite-bun'
import { layerReach } from '../store'
import { openTestPostgres } from '../testing'

const url = process.env['FABRIKA_TEST_POSTGRES_URL']
if (url === undefined) console.info('live-standing.test.ts: the Postgres half is skipped; set FABRIKA_TEST_POSTGRES_URL to run it')

const models = tableModels(readTables(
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
	},
	{
		firms: { scope: { dimension: 'firm' }, actions: { read: 'work.read' } },
		projects: { scope: { dimension: 'project', in: { dimension: 'firm', column: 'firm_id' } }, actions: { read: 'work.read' } },
		members: { scope: { child: 'projects' }, actions: { read: 'work.read' }, confers: { member: { principal: 'who', expires: 'until' } } },
		guests: { scope: { child: 'projects' }, actions: { read: 'work.read' }, confers: { guest: { principal: 'who' } } },
	},
	{
		dimensions: { firm: {}, project: { in: 'firm' } },
		actions: { 'work.read': 'Read' },
		relations: { member: { dimension: 'project' }, guest: { dimension: 'project' } },
	},
))
const { relations } = layerReach(models)

const id = (n: number): string => `0199f1d2-0000-7000-8000-${String(n).padStart(12, '0')}`
const FIRM = id(1)
const [OWN, OTHER] = [id(11), id(12)]
const ANN = id(21)

const tables = (key: string, time: string): string =>
	`create table firms (id ${key} primary key);
create table projects (id ${key} primary key, firm_id ${key} not null references firms (id));
create table members (id ${key} primary key, project_id ${key} not null, firm_id ${key} not null, who text not null, until ${time});
create table guests (id ${key} primary key, project_id ${key} not null, firm_id ${key} not null, who ${key} not null);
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

const openers: Readonly<Record<string, () => Promise<Database>>> = {
	SQLite: async () => {
		const storage = bunSqliteStorage()
		storage.sql.exec(tables('text', 'text'))
		return openSqlite(storage)
	},
	Postgres: async () => {
		const schema = `live_${Bun.randomUUIDv7().replaceAll('-', '').slice(-12)}`
		const sql = new SQL({ url, adapter: 'postgres', max: 1, connection: { search_path: schema } })
		await sql.unsafe(`create schema ${schema}`)
		await sql.unsafe(tables('uuid', 'timestamptz'))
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
				nodes: { project: { [OWN]: at(OWN), [OTHER]: at(OTHER) }, firm: { [FIRM]: { firm: FIRM } } },
				endsAt: Date.parse('2100-01-01T00:00:00.000Z'),
			})
		},
	)
})
