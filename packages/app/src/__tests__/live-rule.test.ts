// What telling promises (ADR-0106), however things come together: whoever lost access hears of no change whose look for
// ends began after that was committed, and no end is lost before it was told or its time is over. Held here where a change
// is sent, which is stricter: the look is the last thing before it, and the hub took every end from before that look,
// whoever committed it and however. And a release sends none that its own triggers did not write down. Random worlds of two
// processes and one of an older release, which does not know every way to a person, over one database: writes, rows that
// gave access and go, statements by hand, `ctx.live.close` of a site that writes nothing, migrations that take access away
// and deploys that put the triggers of either release in place, transactions that take their time, looks and views that are
// slow, views that fail, a hub that is slow, refuses, loses its answer or never gives one, and processes that die in
// between. One thing is started or let go at a time, and the promise is asked after each. LIVE_WORLDS sets how many worlds,
// FABRIKA_TEST_SEED which is the first. On SQLite always, on Postgres when FABRIKA_TEST_POSTGRES_URL is set.

import { contractLiveTables, type LiveTables } from '@fabrika/db/tables'
import { testDatabase as postgresDatabase } from '@fabrika/db/testing'
import { testDatabase as sqliteDatabase } from '@fabrika/db/testing-sqlite'
import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod/v4'
import { randomOf } from '../../../db/src/__tests__/fixtures/live-writes'
import { type Database, InvocationTransaction, runFixedStatement, type Session, sessionOf } from '../../../db/src/database'
import { LIVE_FORGOTTEN_MS, LIVE_LEFT_MS, liveChanges } from '../../../db/src/live-changes'
import { liveStanding } from '../../../db/src/live-triggers'
import type { DataAccess } from '../../../db/src/orm'
import { readTables } from '../../../db/src/policy'
import { tablePolicies } from '../../../db/src/tables'
import { testLiveTriggers } from '../../../db/src/testing-live'
import { endLiveStanding } from '../../../platform-node/src/live-triggers'
import { RequestFrame } from '../implement/capability'
import { Invocation } from '../implement/invocation'
import { liveSite } from '../implement/live-site'
import { LiveKeys } from '../live/grant'
import type { LiveEnd } from '../live/hub'
import type { LivePort } from '../live/port'
import { ASK_AGAIN_MS, LiveTeller } from '../live/telling'

const inRoom = { columns: ['room_id'], table: 'rooms', references: ['id'] }
const actions = { read: 'letters.read' }
/** What a release knows of the tables: an older one does not know yet that a helper is somebody by the row of a person. */
const tablesOf = (release: Release): LiveTables =>
	contractLiveTables({
		tables: tablePolicies(readTables(
			{
				rooms: { columns: ['id'], foreignKeys: [] },
				people: { columns: ['id', 'account'], foreignKeys: [] },
				members: { columns: ['id', 'room_id', 'who'], foreignKeys: [inRoom] },
				helpers: { columns: ['id', 'room_id', 'person_id'], foreignKeys: [inRoom, { columns: ['person_id'], table: 'people', references: ['id'] }] },
				letters: { columns: ['id', 'room_id', 'title'], foreignKeys: [inRoom] },
				letter_readers: { columns: ['letter', 'who'], view: true },
			},
			{
				rooms: { scope: { dimension: 'room' }, actions },
				people: { scope: { app: 'who has an account' }, actions, live: false },
				members: { scope: { child: 'rooms' }, actions, confers: { works: { principal: 'who' } } },
				helpers: { scope: { child: 'rooms' }, actions, ...(release === 'old' ? {} : { confers: { helps: { principal: 'person_id.account' } } }) },
				letters: {
					scope: { child: 'rooms' },
					actions,
					access: { listed: { view: 'letter_readers', row: 'letter', principal: 'who' } },
					live: { readers: ['listed'] },
				},
			},
			{
				dimensions: { room: {} },
				actions: { 'letters.read': 'Read letters' },
				relations: { works: { dimension: 'room' }, listed: { dimension: 'room' }, ...(release === 'old' ? {} : { helps: { dimension: 'room' } }) },
			},
		)),
	})
type Release = 'old' | 'new'
const TABLES = { old: tablesOf('old'), new: tablesOf('new') }

/** How many people of each kind a world has to take access from. */
const PEOPLE = 6
const names = (kind: string): readonly string[] => Array.from({ length: PEOPLE }, (_, index) => `${kind}${index}`)
/** All that waits, but for what says whose triggers stand. */
const CLEAR = "delete from fabrika_live_changes where topic not like '!%'"
const DATA = [...['letters', 'members', 'helpers', 'people'].map((table) => `delete from ${table}`), CLEAR]
const PLACED = [
	`insert into members (id, room_id, who) values ${names('member').map((name) => `('${name}', 'a', '${name}')`).join(', ')}`,
	`insert into people (id, account) values ${names('helper').map((name) => `('id-${name}', '${name}')`).join(', ')}`,
	`insert into helpers (id, room_id, person_id) values ${names('helper').map((name) => `('${name}', 'a', 'id-${name}')`).join(', ')}`,
	CLEAR,
]

const directory = mkdtempSync(join(tmpdir(), 'fabrika-live-rule-'))
for (const [name, strict] of [['sqlite', ' STRICT'], ['postgres', '']] as const) {
	mkdirSync(join(directory, name))
	writeFileSync(
		join(directory, name, '20261225120000_rooms.sql'),
		`
CREATE TABLE rooms (id TEXT PRIMARY KEY)${strict};
CREATE TABLE people (id TEXT PRIMARY KEY, account TEXT NOT NULL)${strict};
CREATE TABLE members (id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms (id), who TEXT NOT NULL)${strict};
CREATE TABLE helpers (id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms (id), person_id TEXT NOT NULL REFERENCES people (id))${strict};
CREATE TABLE letters (id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms (id), title TEXT NOT NULL)${strict};
CREATE VIEW letter_readers AS SELECT l.id AS letter, m.who AS who FROM letters l JOIN members m ON m.room_id = l.room_id;
INSERT INTO rooms VALUES ('a');
`,
	)
}
const label = 'live-rule.test.ts'
const sqlite = await sqliteDatabase({ migrations: join(directory, 'sqlite'), label, live: TABLES.new })
const postgres = await postgresDatabase({ migrations: join(directory, 'postgres'), label, live: TABLES.new })
afterAll(async () => {
	await sqlite.close()
	await postgres?.close()
	rmSync(directory, { recursive: true })
})

/** One request, look or statement by hand. It is over, or it waits for something that a step lets go, or for good. */
interface Action {
	waits: number
	over: boolean
	/** How many commits there were when its last look for ends began, and whose triggers stood; `null` once it did anything else since. */
	looked: { readonly commits: number; readonly stood: Release | null } | null
}

/** An access that ends: by a row of its own, by the row of a person, or because a handler says so. */
interface Ending {
	readonly by: 'member' | 'helper' | 'close'
	/** Which of the commits it was; `null` before that. */
	committed: number | null
	/** Its transaction has not decided yet: whoever is told now knows nothing, as the access is there still. */
	open: boolean
	taken: boolean
}

interface Process {
	readonly release: Release
	readonly port: LivePort
	teller: LiveTeller
}

const keys = new LiveKeys([Buffer.alloc(32, 5)])
const topicRows = z.array(z.object({ topic: z.string() }))

class World {
	/** What happened, for whoever reads why it failed. */
	readonly story: string[] = []
	readonly broken: string[] = []
	/** Everything goes well from now on. */
	calm = false
	published = 0
	/** The time that was let pass. */
	ahead = 0
	readonly #database: Database
	readonly #random: () => number
	readonly #running = new AsyncLocalStorage<Action>()
	readonly #actions = new Set<Action>()
	#gates: { readonly action: Action; readonly of: Process | null; readonly open: () => void }[] = []
	readonly #waiting: (() => void)[] = []
	/** The transaction that takes its time: on SQLite whoever writes waits for it. */
	#holding: Action | null = null
	readonly #endings = new Map<string, Ending>()
	#commits = 0
	readonly #left = { member: [...names('member')], helper: [...names('helper')], close: [...names('closed')] }
	readonly #data: DataAccess
	#letters = 0
	#processes: readonly Process[]
	/** Whose triggers stand; `null` since a migration, until the deploy is over. */
	#stood: Release | null = 'new'
	/** Whose are there, standing or not. */
	#there: Release = 'new'

	constructor(database: Database, random: () => number, private readonly schema: string) {
		this.#database = database
		this.#random = random
		const none = () => {
			throw new Error('a teller asks for no such thing')
		}
		this.#data = {
			invocation: (readOnly) => new InvocationTransaction(database, readOnly),
			direct: () => sessionOf({ database }),
			transaction: none,
			handles: none,
			sql: none,
			live: none,
			isLiveRead: none,
		}
		this.#processes = [this.#process('new'), this.#process('new'), this.#process('old')]
	}

	get now(): number {
		return performance.timeOrigin + performance.now() + this.ahead
	}

	#pick<T>(all: readonly T[]): T {
		const [one] = all.slice(Math.floor(this.#random() * all.length))
		if (one === undefined) throw new Error('nothing to pick from')
		return one
	}

	#process(release: Release): Process {
		const port: LivePort = {
			open: () => Promise.resolve(new Response(null)),
			renew: () => Promise.resolve(true),
			remove: (ends) => {
				this.#current().looked = null
				return this.#asked(process, `remove ${ends.map(({ principal }) => principal ?? 'everybody').join()}`, () => this.#took(ends))
			},
			visible: async () => [],
			publish: async () => {
				const { looked } = this.#current()
				this.#current().looked = null
				if (looked === null) this.broken.push('a change was sent with no look for ends right before it')
				if (looked !== null && looked.stood !== release) {
					this.broken.push(`the ${release} release told of a change while the triggers of ${looked.stood ?? 'none'} stood`)
				}
				const waiting = this.#untold(looked?.commits ?? 0)
				if (waiting.length > 0) this.broken.push(`a change was sent, though the end of ${waiting.join()} was there before its look and is not told`)
				await this.#asked(process, 'publish', () => {
					this.published++
				})
			},
		}
		const process: Process = { release, port, teller: this.#teller(release, port, () => process) }
		return process
	}

	#teller(release: Release, hub: LivePort, process: () => Process): LiveTeller {
		const changes = liveChanges()
		return new LiveTeller({
			to: { hub, keys },
			tables: TABLES[release],
			standing: changes.standing(TABLES[release]),
			data: this.#data,
			unanswered: async () => {},
			silent: async () => {},
			changes: {
				...changes,
				waiting: async (session, standing) => {
					this.#current().looked = { commits: this.#commits, stood: this.#stood }
					const waiting = await changes.waiting(session, standing)
					if (!this.calm && this.#random() < 0.2) {
						this.story.push('    a look for ends takes its time')
						await this.#gate(process())
					}
					return waiting
				},
				told: (tables, batch) => {
					const told = changes.told(tables, batch)
					const marked = told.marked.map((rows) => ({ ...rows, topics: (session: Session) => this.#viewed(process(), () => rows.topics(session)) }))
					return { ...told, marked }
				},
			},
		})
	}

	#took(ends: readonly LiveEnd[]): void {
		for (const { principal } of ends) {
			for (const [name, ending] of this.#endings) if ((principal === null || principal === name) && !ending.open) ending.taken = true
		}
	}

	/** Whose access ended by one of the first `commits`, and the hub does not know. */
	#untold(commits: number): readonly string[] {
		return [...this.#endings].filter(([, { committed, taken }]) => committed !== null && committed <= commits && !taken).map(([name]) => name)
	}

	/** What the hub makes of a call. */
	async #asked(of: Process, call: string, take: () => void): Promise<void> {
		const chance = this.calm ? 0 : this.#random()
		const way = chance < 0.5
			? 'taken'
			: chance < 0.64
			? 'refused'
			: chance < 0.7
			? 'taken, unheard'
			: chance < 0.88
			? 'slow'
			: chance < 0.95
			? 'dies'
			: 'taken, dies'
		this.story.push(`    ${call}: ${way}`)
		if (way === 'slow') await this.#gate(of)
		if (way === 'dies') await this.#never()
		const refused = way === 'refused' || (way === 'slow' && !this.calm && this.#random() < 0.5)
		if (!refused) take()
		if (way === 'taken, dies') await this.#never()
		if (refused || way === 'taken, unheard') throw new Error('the hub is away')
	}

	async #viewed(of: Process, ask: () => Promise<readonly string[]>): Promise<readonly string[]> {
		this.#current().looked = null
		const chance = this.calm ? 0 : this.#random()
		if (chance > 0.85) throw new Error('the view failed')
		const answer = await ask()
		if (chance > 0.55) {
			this.story.push('    a view takes its time')
			await this.#gate(of)
		}
		return answer
	}

	#current(): Action {
		const action = this.#running.getStore()
		if (action === undefined) throw new Error('nobody asked')
		return action
	}

	#gate(of: Process | null): Promise<void> {
		const action = this.#current()
		const { promise, resolve } = Promise.withResolvers<void>()
		action.waits++
		this.#gates.push({
			action,
			of,
			open: () => {
				action.waits--
				resolve()
			},
		})
		return promise
	}

	#never(): Promise<never> {
		this.#current().waits++
		return new Promise(() => {})
	}

	async #start(name: string, work: (action: Action) => Promise<void>): Promise<void> {
		this.story.push(name)
		const action: Action = { waits: 0, over: false, looked: null }
		this.#actions.add(action)
		void this.#running.run(action, () => work(action)).catch((error: unknown) => this.broken.push(`${name}: ${String(error)}`)).finally(() => {
			action.over = true
			this.#actions.delete(action)
		})
		await this.#settled()
	}

	/** Once whatever runs is over or waits. */
	async #settled(): Promise<void> {
		for (let turns = 0;; turns++) {
			await new Promise((resolve) => setImmediate(resolve))
			// Whoever waits for the transaction that holds SQLite does not say so.
			const held = this.#database.dialect === 'sqlite' && this.#holding !== null && turns > 20
			if (held || [...this.#actions].every((action) => action.waits > 0)) return
		}
	}

	/** Somebody whose access is still to end, and how it is said. */
	#leaves(by: Ending['by']): { readonly name: string; readonly statement: string; readonly ending: Ending } | null {
		const name = this.#left[by].pop()
		if (name === undefined) return null
		const ending = { by, committed: null, open: false, taken: false }
		return { name, ending, statement: `delete from ${by}s where id = '${name}'` }
	}

	#letter(): string {
		return `insert into letters (id, room_id, title) values ('${++this.#letters}', 'a', 'Hello')`
	}

	/** A request of the application, as the runtime serves one: its work, its commit, and what it tells afterwards. */
	async #site(
		of: Process,
		statements: readonly string[],
		ends: readonly { readonly name: string; readonly ending: Ending }[],
		slow = false,
	): Promise<void> {
		const closed = ends.flatMap(({ name, ending }) => ending.by === 'close' ? [name] : [])
		const what = [
			...statements.map((text) => text.split(' ').slice(0, 3).join(' ')),
			...ends.map(({ name }) => name),
			...(slow ? ['takes its time'] : []),
		]
		await this.#start(`${of.release} site: ${what.join(', ')}`, async (action) => {
			const live = liveSite({ declared: true, dimensions: new Set(), hub: of.port, teller: of.teller, answers: null, rules: {} }, "'a site'", () => {})
			const invocation = new Invocation(new RequestFrame('r1'), this.#data, false, live)
			const { session } = invocation.frameworkSite('a site')
			await invocation.enclose(
				async () => {
					for (const statement of statements) await runFixedStatement(await session(), statement, [])
					for (const name of closed) live.context.live?.close(name)
					for (const { name, ending } of ends) this.#endings.set(name, ending)
					if (slow) {
						this.#holding = action
						for (const { ending } of ends) ending.open = true
						await this.#gate(null)
						for (const { ending } of ends) ending.open = false
					}
					await invocation.commit(null)
				},
				"'a site'",
				() => {},
			)
			if (slow) this.#holding = null
			this.#commits++
			for (const { ending } of ends) ending.committed = this.#commits
			const telling = live.send()
			await telling?.ended
			await telling?.told
			await telling?.after
		})
	}

	async #byHand(statement: string, name: string, ending: Ending): Promise<void> {
		await this.#start(`by hand: ${name}`, async () => {
			await sessionOf({ database: this.#database }).transaction((session) => runFixedStatement(session, statement, []))
			this.#endings.set(name, ending)
			ending.committed = ++this.#commits
		})
	}

	/** A migration, which tells of nothing it does, and takes an access away. The version before it serves on. */
	async #migrated(name: string, statement: string, ending: Ending): Promise<void> {
		await this.#start(`a migration: ${name}`, async () => {
			await sessionOf({ database: this.#database }).transaction(async (session) => {
				if (session.dialect === 'postgres') {
					for (const sql of ['set local fabrika.live_off = on', statement, endLiveStanding(this.schema)]) await runFixedStatement(session, sql, [])
					return
				}
				// An object runs its migrations before it serves, and what they do is here done by hand.
				await runFixedStatement(session, statement, [])
				await runFixedStatement(session, 'delete from fabrika_live_changes where batch is null and topic in (?, ?)', [
					`-#${name}`,
					`-people.id.account=id-${name}`,
				])
				const taken = "update fabrika_live_changes set topic = '!', at = ? where batch = '' and topic <> '!' returning topic"
				const stood = await runFixedStatement(session, taken, [Date.now()])
				if (stood.length > 0) {
					await runFixedStatement(session, "insert into fabrika_live_changes (topic, at) values ('-*', ?) on conflict do nothing", [Date.now()])
				}
			})
			const stood = this.#stood
			this.#stood = null
			this.#commits++
			// Nobody has a grant from while none stood, and the end of everybody's from before is told or waits.
			if (stood === null) return
			this.#endings.set(name, ending)
			ending.committed = this.#commits
		})
	}

	/** The last step of a deploy, or of a rollback. */
	async #deployed(release: Release): Promise<void> {
		await this.#start(`the triggers of the ${release} release are put in place`, async () => {
			await testLiveTriggers(this.#database, TABLES[release])
			this.#stood = this.#there = release
		})
	}

	/** What a page's renewal and every write do besides: look for what others left. */
	async #look(of: Process): Promise<void> {
		await this.#start(`${of.release} look`, async () => {
			await of.teller.rest()
		})
	}

	async #pass(ms: number): Promise<void> {
		this.story.push(`${ms / 1_000} s pass`)
		this.ahead += ms
		// SQLite is told the time by the test; the clock of Postgres stands, so its rows grow older instead.
		await this.#run(
			this.#database.dialect === 'sqlite'
				? `update world_clock set ahead = ${this.ahead}`
				: `update fabrika_live_changes set at = at - interval '${ms} milliseconds'`,
		)
	}

	#run(sql: string): Promise<readonly unknown[]> {
		return runFixedStatement(sessionOf({ database: this.#database }), sql, [])
	}

	/** In place of `setTimeout`: whoever looks again whether a round is over does so with the next step. */
	wait(resolve: () => void): void {
		const action = this.#current()
		action.waits++
		this.#waiting.push(() => {
			action.waits--
			resolve()
		})
	}

	async step(): Promise<void> {
		for (const goOn of this.#waiting.splice(0)) goOn()
		await this.#settled()
		const of = this.#pick(this.#processes)
		const chance = this.#random()
		if (chance < 0.2) await this.#site(of, [this.#letter()], [], this.#holding === null && this.#random() < 0.2)
		else if (chance < 0.36) {
			const leaver = this.#leaves(this.#someone())
			if (leaver !== null) {
				const slow = this.#holding === null && this.#random() < 0.15
				await this.#site(of, [...(this.#random() < 0.5 ? [this.#letter()] : []), leaver.statement], [leaver], slow)
			}
		} else if (chance < 0.44) {
			const leaver = this.#leaves(this.#someone())
			if (leaver !== null) await this.#byHand(leaver.statement, leaver.name, leaver.ending)
		} else if (chance < 0.52) {
			const leaver = this.#leaves('close')
			if (leaver !== null) await this.#site(of, this.#random() < 0.3 ? [this.#letter()] : [], [leaver])
		} else if (chance < 0.62) await this.#look(of)
		else if (chance < 0.65) {
			const leaver = this.#holding === null ? this.#leaves(this.#someone()) : null
			if (leaver !== null) await this.#migrated(leaver.name, leaver.statement, leaver.ending)
		} else if (chance < 0.69) {
			if (this.#holding === null) await this.#deployed(this.#stood === null || this.#random() < 0.5 ? this.#pick(['old', 'new'] as const) : this.#stood)
		} else if (chance < 0.86) await this.#letGo()
		else if (chance < 0.95) await this.#pass(LIVE_LEFT_MS + 1_000)
		else if (chance < 0.97) await this.#pass(LIVE_FORGOTTEN_MS + 1_000)
		else this.#restarted(of)
		await this.check()
	}

	/** By the contract of the older release no helper has access to anything, so there is none to end. */
	#someone(): 'member' | 'helper' {
		return this.#there === 'old' ? 'member' : this.#pick(['member', 'helper'] as const)
	}

	async #letGo(): Promise<void> {
		if (this.#gates.length === 0) return
		const gate = this.#pick(this.#gates)
		this.#gates = this.#gates.filter((one) => one !== gate)
		this.story.push('one that waited goes on')
		gate.open()
		await this.#settled()
	}

	/** Its requests under way end where they are, and it remembers nothing. */
	#restarted(of: Process): void {
		this.story.push(`${of.release} restarts`)
		this.#gates = this.#gates.filter((gate) => gate.of !== of)
		of.teller = this.#teller(of.release, of.port, () => of)
	}

	/** Every end is told or is in the table. */
	async check(): Promise<void> {
		const rows = topicRows.parse(await this.#run("select topic from fabrika_live_changes where topic like '-%'")).map(({ topic }) => topic)
		for (const name of this.#untold(this.#commits)) {
			if (!rows.some((topic) => ['-*', `-#${name}`, `-people.id.account=id-${name}`].includes(topic))) this.broken.push(`the end of ${name} is lost`)
		}
	}

	/** Nothing goes wrong any more: whatever waits is told, and nobody is kept from hearing of a change for good. */
	async rest(): Promise<void> {
		this.calm = true
		while (this.#gates.length > 0) await this.#letGo()
		const [release, spare] = this.#random() < 0.5 ? ['old', 'new'] as const : ['new', 'old'] as const
		this.#processes = this.#processes.filter((process) => process.release === release)
		this.story.push(`only the ${release} release is left, not the ${spare} one`)
		const [last] = this.#processes
		if (last === undefined) throw new Error('nobody is left')
		if (this.#stood !== release) await this.#deployed(release)
		await this.#pass(LIVE_LEFT_MS + 1_000)
		await this.#look(last)
		await this.check()
		const before = this.published
		await this.#site(last, [this.#letter()], [])
		if (this.published === before) this.broken.push('a change is told to nobody, and nothing waits')
		const left = topicRows.parse(await this.#run('select topic from fabrika_live_changes')).map(({ topic }) => topic)
		if (left.join() !== liveStanding(TABLES[release])) this.broken.push(`${left.join()} is left`)
	}
}

function suite(name: string, database: Database | null, worlds: number, schema = ''): void {
	describe.skipIf(database === null)(`on ${name}`, () => {
		if (database === null) return
		const run = (sql: string) => runFixedStatement(sessionOf({ database }), sql, [])

		if (database.dialect === 'sqlite') {
			beforeEach(async () => {
				await run('create table if not exists world_clock (ahead integer)')
				await run('delete from world_clock')
				await run('insert into world_clock values (0)')
				await run(`create trigger if not exists world_time after insert on fabrika_live_changes begin
					update fabrika_live_changes set at = cast((julianday('now') - 2440587.5) * 86400000 as integer) + (select ahead from world_clock)
						where topic = new.topic and batch is null; end`)
			})
		}

		const count = Number(process.env['LIVE_WORLDS'] ?? worlds)
		test('no change after an end that its look could see, and no end lost', async () => {
			const first = Number(process.env['FABRIKA_TEST_SEED'] ?? Math.floor(Math.random() * 1e9))
			let told = 0
			for (let seed = first; seed < first + count; seed++) {
				await testLiveTriggers(database, TABLES.new)
				for (const sql of [...DATA, ...PLACED]) await run(sql)
				if (database.dialect === 'sqlite') await run('update world_clock set ahead = 0')
				const world = new World(database, randomOf(seed), schema)
				const clock = spyOn(Date, 'now').mockImplementation(() => Math.floor(world.now))
				const real = globalThis.setTimeout
				const later = (work: () => void, ms?: number) => ms === ASK_AGAIN_MS ? world.wait(work) : real(work, ms)
				globalThis.setTimeout = Object.assign(later, real)
				const logs = [spyOn(console, 'error').mockImplementation(() => {}), spyOn(console, 'warn').mockImplementation(() => {})]
				try {
					for (let step = 0; step < 30 && world.broken.length === 0; step++) await world.step()
					if (world.broken.length === 0) await world.rest()
				} finally {
					clock.mockRestore()
					globalThis.setTimeout = real
					for (const log of logs) log.mockRestore()
				}
				if (world.broken.length > 0) {
					throw new Error(`FABRIKA_TEST_SEED=${seed} LIVE_WORLDS=1 on ${name}: ${world.broken.join('; ')}\n${world.story.join('\n')}`)
				}
				told += world.published
			}
			expect(told).toBeGreaterThan(count)
			// A world takes a second or two on Postgres, and several times that on a machine that is busy.
		}, 60_000 + count * 5_000)
	})
}

suite('SQLite', sqlite.database, 150)
suite('Postgres', postgres?.database ?? null, 12, postgres?.schema)
