// Deciding access never holds one connection while it waits for another. Each read of the access check (the object's
// containers, a relation, a reveal, a path) is a statement of its own, before anything opens the request's transaction;
// with a `caller` declared, the caller's row is then read in that transaction, and its refusal still answers first. A
// request that kept one connection and waited for a second would wait for ever once as many of them as the pool has
// connections ran at once. Nor does a stored file: its state is read in the transaction the request holds.
//
// The answers are checked on SQLite too, a Durable Object's storage; the connections on Postgres, when
// FABRIKA_TEST_POSTGRES_URL is set. The URL is a credential: it is never logged.

import { HttpError } from '@fabrika/app'
import { defineApp, file } from '@fabrika/app/contract'
import { serve } from '@fabrika/app/implement'
import { TEST_PUSH_KEY, testKit } from '@fabrika/app/testing'
import { type Database, scoped } from '@fabrika/db'
import { frameworkTablesOf } from '@fabrika/db/framework'
import { openTestPostgres, testDatabase as postgresDatabase } from '@fabrika/db/testing'
import { testDatabase } from '@fabrika/db/testing-sqlite'
import { uuidv7 } from '@fabrika/platform'
import { MemoryFileObjects } from '@fabrika/platform/testing'
import { SQL } from 'bun'
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import type { CompiledQuery } from 'kysely'
import { z } from 'zod/v4'
import { runFixedStatement, sessionOf } from '../../../db/src/database'
import { ContractRuntime } from '../implement/dispatch'
import { delayedDatabase } from './fixtures/public-kick/delayed-database'
import { tables } from './request-connection-fixture/tables'
import { vocabulary } from './request-connection-fixture/vocabulary'

const app = defineApp(vocabulary, tables, {
	caller: {
		table: 'people',
		principal: 'principal_id',
		missing: 'No card belongs to this account.',
		refuse: [{ column: 'state', equals: 'archived', message: 'The card of this account is archived.' }],
	},
})
const ById = z.strictObject({ id: z.string().min(1) })
const Named = z.strictObject({ name: z.string(), as: z.string() })
const Ids = z.strictObject({ ids: z.array(z.string()) })
const onProject = { action: 'projects.read', on: 'project', from: 'id' } as const

const desk = app.group({ callers: ['human'] }, (r) => ({
	project: r.query({ input: ById, output: Named, access: onProject })
		.handle(async ({ ctx }) => ({ name: (await ctx.db.target.get()).name, as: ctx.caller.nickname })),
	projects: r.query({ input: z.strictObject({}), output: Ids, access: { action: 'projects.read', over: 'project' } })
		.handle(async ({ ctx }) => ({ ids: (await ctx.db.within.projects.list()).items.map((row) => row.id) })),
	rename: r.mutation({
		input: z.strictObject({ id: z.string().min(1), name: z.string().min(1) }),
		output: Named,
		access: { action: 'projects.rename', on: 'project', from: 'id' },
	})
		.handle(async ({ input, ctx }) => {
			const { version } = await ctx.db.target.getForUpdate()
			await ctx.db.target.update({ name: input.name }, { expectVersion: version })
			return { name: input.name, as: ctx.caller.nickname }
		}),
	team: r.query({ input: ById, output: ById, access: { action: 'teams.read', on: 'team', from: 'id' } })
		.handle(async ({ ctx }) => ({ id: (await ctx.db.target.get()).id })),
	task: r.query({ input: ById, output: z.strictObject({ title: z.string() }), access: { action: 'tasks.read', on: 'task', from: 'id' } })
		.handle(async ({ ctx }) => ({ title: (await ctx.db.target.get()).title })),
	addTask: r.mutation({
		input: z.strictObject({ project: z.string().min(1), title: z.string().min(1) }),
		output: z.strictObject({ id: z.string(), version: z.int() }),
		access: { action: 'tasks.write', in: 'project', from: 'project' },
	})
		.handle(async ({ input, ctx }) => {
			const { id, version } = await ctx.db.target.tasks.insert({ title: input.title })
			return { id, version }
		}),
	both: r.query({
		input: z.strictObject({ project: z.string().min(1), task: z.string().min(1) }),
		output: z.strictObject({ name: z.string(), title: z.string() }),
		access: {
			capabilities: {
				project: { action: 'projects.read', on: 'project', from: 'project' },
				task: { action: 'tasks.read', on: 'task', from: 'task' },
			},
		},
	})
		.handle(async ({ ctx }) => ({
			name: (await ctx.db.on(ctx.capabilities.project).get()).name,
			title: (await ctx.db.on(ctx.capabilities.task).get()).title,
		})),
	staff: r.query({ output: Ids, access: { action: 'people.read', app: true } })
		.handle(async ({ ctx }) => ({ ids: (await ctx.db.app.people.list()).items.map((row) => row.id).sort() })),
	members: r.query({ input: ById, output: Ids, access: onProject })
		.handle(async ({ ctx }) => ({ ids: (await ctx.members.list()).map((member) => member.principalId) })),
	/** Opts out of the caller's row, so its first statement is the access form's, outside any transaction. */
	plain: r.query({ input: ById, output: z.strictObject({ name: z.string() }), access: onProject, caller: false })
		.handle(async ({ ctx }) => ({ name: (await ctx.db.target.get()).name })),
}))

/** How many times `uploadAndAnswer` got past its insert. */
let written = 0
const attached = z.strictObject({ project: z.string().min(1), id: z.string().min(1) })
const files = app.group({ callers: ['human'] }, (r) => ({
	upload: r.mutation({
		input: z.strictObject({ project: z.string().min(1), file: file('documents') }),
		output: ById,
		access: { action: 'projects.rename', on: 'project', from: 'project' },
	})
		.handle(async ({ input, ctx }) => ({ id: (await ctx.db.target.attachments.insert({ file: input.file })).id })),
	/** Reads back, in the same request, the file it just wrote into a column. */
	uploadAndRead: r.mutation({
		input: z.strictObject({ project: z.string().min(1), file: file('documents') }),
		output: z.strictObject({ size: z.int() }),
		access: { action: 'projects.rename', on: 'project', from: 'project' },
	})
		.handle(async ({ input, ctx }) => {
			await ctx.db.target.attachments.insert({ file: input.file })
			return { size: (await ctx.files.open(input.file)).size }
		}),
	/** The same in a request that reads no caller's row: its write opened the transaction. */
	plainUploadAndRead: r.mutation({
		input: z.strictObject({ project: z.string().min(1), file: file('documents') }),
		output: z.strictObject({ size: z.int() }),
		access: { action: 'projects.rename', on: 'project', from: 'project' },
		caller: false,
	})
		.handle(async ({ input, ctx }) => {
			await ctx.db.target.attachments.insert({ file: input.file })
			return { size: (await ctx.files.open(input.file)).size }
		}),
	/** Answers the file it just wrote into a column. With `filedUnder` a project that does not exist, its commit fails. */
	uploadAndAnswer: r.mutation({
		input: z.strictObject({ project: z.string().min(1), filedUnder: z.string().min(1).optional(), file: file('documents') }),
		output: file('documents'),
		access: { action: 'projects.rename', on: 'project', from: 'project' },
	})
		.handle(async ({ input, ctx }) => {
			await ctx.db.target.attachments.insert({ file: input.file, ...(input.filedUnder === undefined ? {} : { filed_under: input.filedUnder }) })
			written++
			return input.file
		}),
	attachments: r.query({
		input: z.strictObject({ project: z.string().min(1) }),
		output: Ids,
		access: { action: 'projects.read', on: 'project', from: 'project' },
	})
		.handle(async ({ ctx }) => ({ ids: (await ctx.db.target.attachments.list()).items.map((row) => row.id) })),
	/** Starts a file's read and the first statement at once: neither waits for a connection the other holds. */
	openBeside: r.mutation({
		input: z.strictObject({ project: z.string().min(1), file: file('documents') }),
		output: z.strictObject({ name: z.string(), refused: z.string() }),
		access: { action: 'projects.read', on: 'project', from: 'project' },
		caller: false,
	})
		.handle(async ({ input, ctx }) => {
			const refused = ctx.files.open(input.file).then(() => '', (error: unknown) => error instanceof HttpError ? error.type : 'another error')
			const [name, type] = await Promise.all([ctx.db.target.get().then((row) => row.name), refused])
			return { name, refused: type }
		}),
	open: r.query({ input: attached, output: z.strictObject({ size: z.int() }), access: { action: 'projects.read', on: 'project', from: 'project' } })
		.handle(async ({ input, ctx }) => ({ size: (await ctx.files.open((await ctx.db.target.attachments.get(input.id)).file)).size })),
	download: r.query({ input: attached, output: file('documents'), access: { action: 'projects.read', on: 'project', from: 'project' } })
		.handle(async ({ input, ctx }) => (await ctx.db.target.attachments.get(input.id)).file),
}))

/** What the job read of each attachment, inside its transaction. */
const sizes: number[] = []
const measure = app.cron('0 3 1 1 *', { actions: ['projects.read'] }).handle(async ({ ctx }) => {
	await ctx.transaction(async (tx) => {
		for (const row of (await tx.db.over(ctx.within('projects.read', 'project')).attachments.list()).items) {
			sizes.push((await tx.files.open(row.file)).size)
		}
	})
})

const contract = app.contract((c) => ({
	api: c.rpc('/api', { desk, files }),
	web: c.spa('/', { dir: 'dist/web', access: { member: true } }),
	files: { documents: c.files({ types: ['application/pdf'], maxBytes: 65536 }) },
	jobs: { measure },
}))

const PDF = new TextEncoder().encode('%PDF-1.7\n%%EOF\n')

/** How many connections the application holds now, how many times it took one, and what it sent. */
class Watch {
	held = 0
	taken = 0
	statements: string[] = []

	/** `most` connections at once: a request that asks for one more fails at once, instead of waiting for ever. */
	constructor(readonly most: number) {}

	readonly acquiring = (): void => {
		if (this.held >= this.most) throw new Error(`asked for connection ${this.held + 1}, and holds ${this.held}`)
		this.held++
		this.taken++
	}

	readonly released = (): void => {
		this.held--
	}

	readonly before = async (query: CompiledQuery): Promise<void> => {
		this.statements.push(query.sql)
	}

	reset(): void {
		this.taken = 0
		this.statements = []
	}
}

interface Fresh {
	readonly database: Database
	/** The connections of the application, on Postgres. */
	readonly watch: Watch | null
	close(): Promise<void>
}

const LABEL = 'request-connection.test.ts'
const url = process.env['FABRIKA_TEST_POSTGRES_URL'] ?? ''
const postgres = await postgresDatabase({ migrations: new URL('./request-connection-fixture/db/postgres/', import.meta.url), label: LABEL })
afterAll(() => postgres?.close())

/** The application's pool over the migrated schema, whose requests one after another may hold one connection each. */
function watched(schema: string): Fresh {
	const watch = new Watch(1)
	const database = delayedDatabase(url, schema, watch, 1)
	return { database, watch, close: () => database.close() }
}

const drivers: readonly { readonly name: string; readonly open: (() => Promise<Fresh>) | null }[] = [
	{
		name: 'SQLite',
		async open() {
			const fresh = await testDatabase({ migrations: new URL('./request-connection-fixture/db/migrations/', import.meta.url), label: LABEL })
			return { database: fresh.database, watch: null, close: () => fresh.close() }
		},
	},
	{ name: 'one Postgres connection', open: postgres === null ? null : async () => watched(postgres.schema) },
]

/** One bucket for every application of the file, as they share the Postgres schema whose rows name its objects. */
const objects = new MemoryFileObjects()

function start(database: Database, revealHandlerErrors: (where: string, error: unknown) => void = () => {}) {
	const layer = scoped(tables)
	const kit = testKit(serve(contract, { database: layer }), { database, files: objects, revealHandlerErrors })
	const at = (type: 'team' | 'project', value: string) => ({ type, value })
	const lead = kit.testCaller([{ role: 'lead', scope: at('project', 'p1') }], { id: 'member', label: 'Ann' })
	/** The people the cases act as: everyone has a card but the stranger. */
	const people = {
		lead,
		staff: kit.testCaller([{ action: 'people.read' }], { id: 'member' }),
		member: kit.testCaller([{ role: 'member' }], { id: 'member' }),
		teamMember: kit.testCaller([{ role: 'member', scope: at('team', 't1') }], { id: 'member' }),
		teamReader: kit.testCaller([{ action: 'projects.read', scope: at('team', 't1') }], { id: 'member' }),
		/** Reads a project only while a pass of theirs lasts. */
		guest: kit.testCaller([{ role: 'guest' }], { id: 'guest' }),
		outsider: kit.testCaller([{ role: 'member' }], { id: 'outsider' }),
		/** Has a card that a test archives. */
		leaver: kit.testCaller([{ role: 'lead', scope: at('project', 'p1') }], { id: 'leaver' }),
		stranger: kit.testCaller([{ role: 'lead', scope: at('project', 'p1') }], { id: 'stranger' }),
	}
	type Person = keyof typeof people
	const call = async (as: Person, path: string, init: RequestInit = {}) => {
		const response = await kit.browser(people[as])(path, init)
		return { status: response.status, body: response.headers.get('Content-Type')?.startsWith('application/json') ? await response.json() : null }
	}
	const json = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({
		method: 'POST',
		headers: { 'Content-Type': 'application/json', ...headers },
		body: JSON.stringify(body),
	})
	const rpc = (as: Person, procedure: string, input: unknown, headers?: Record<string, string>) => call(as, `/api/${procedure}`, json(input, headers))
	/** The answer as sent: the status, every header and the text. */
	const whole = async (as: Person, procedure: string, input: unknown) => {
		const response = await kit.browser(people[as])(`/api/${procedure}`, json(input))
		return { status: response.status, headers: [...response.headers], text: await response.text() }
	}
	const inbox = (as: Person, body: unknown, path: 'subscription' | 'inbox') => call(as, `/__fabrika/push/${path}`, json(body))
	const uploading = (input: Record<string, string> = {}): RequestInit => {
		const form = new FormData()
		form.append('input', JSON.stringify({ project: 'p1', ...input }))
		form.append('file', new File([PDF], 'brief.pdf', { type: 'application/pdf' }))
		return { method: 'POST', body: form }
	}
	const upload = (procedure: string) => call('lead', `/api/files.${procedure}`, uploading())
	/** An upload answered with a file: the answer as sent, its bytes unread. */
	const uploadForFile = (input?: Record<string, string>) => kit.browser(lead)('/api/files.uploadAndAnswer', uploading(input))
	return { kit, layer, call, rpc, whole, inbox, upload, uploadForFile }
}

interface Answer {
	readonly status: number
	readonly body: unknown
}

const ok = (result: unknown): Answer => ({ status: 200, body: { result } })
const ARCHIVED = { status: 403, body: { error: { type: 'forbidden', message: 'The card of this account is archived.' } } }
const NO_CARD = { status: 403, body: { error: { type: 'forbidden', message: 'No card belongs to this account.' } } }
const NOT_HELD = { status: 403, body: { error: { type: 'forbidden', message: "The caller does not hold 'tasks.write' in this project" } } }
const Saved = z.object({ body: z.object({ result: ById }) })
const NOT_FOUND = { status: 404, body: { error: { type: 'not_found', message: 'Not found' } } }

/** Archives the leaver's card, or gives it back. */
async function setState(database: Database, state: 'active' | 'archived'): Promise<void> {
	await runFixedStatement(sessionOf({ database }), "update people set state = $1 where principal_id = 'leaver'", [state])
}

/** Resolves once a statement of another session waits for a lock session `pid` holds. */
async function blockedBy(sql: SQL, pid: number): Promise<void> {
	for (let tries = 0; tries < 100; tries++) {
		if ((await sql`select 1 from pg_stat_activity where ${pid}::int = any(pg_blocking_pids(pid))`).length > 0) return
		await Bun.sleep(20)
	}
	throw new Error('nothing waited for the lock')
}

for (const driver of drivers) {
	describe.skipIf(driver.open === null)(`a request of an application with a caller, on ${driver.name}`, () => {
		let fresh: Fresh
		let world: ReturnType<typeof start>

		beforeEach(async () => {
			if (driver.open === null) throw new Error('the driver is not configured')
			fresh = await driver.open()
			world = start(fresh.database)
		})

		afterEach(async () => {
			await world.kit.drain()
			await fresh.close()
			expect(fresh.watch?.held ?? 0).toBe(0)
		})

		/** The answer of one request, with the statements of this request alone recorded. A second connection fails it. */
		async function once<T>(work: () => Promise<T>): Promise<T> {
			fresh.watch?.reset()
			return await work()
		}

		test('on, by a grant at the object: a query and a mutation, each within a second', async () => {
			for (const [procedure, input] of [['desk.project', { id: 'p1' }], ['desk.rename', { id: 'p1', name: 'one' }]] as const) {
				const started = performance.now()
				expect(await once(() => world.rpc('lead', procedure, input))).toEqual(ok({ name: 'one', as: 'Ann' }))
				expect(performance.now() - started).toBeLessThan(1_000)
			}
		})

		test('on, by a relation: at its own node, through a path of the object, and through a reveal', async () => {
			expect(await once(() => world.rpc('member', 'desk.team', { id: 't1' }))).toEqual(ok({ id: 't1' }))
			expect(await once(() => world.rpc('teamMember', 'desk.team', { id: 't1' }))).toEqual(ok({ id: 't1' }))
			expect(await once(() => world.rpc('member', 'desk.task', { id: 'k1' }))).toEqual(ok({ title: 'first' }))
			expect(await once(() => world.rpc('member', 'desk.rename', { id: 'p1', name: 'one' }))).toEqual(ok({ name: 'one', as: 'Ann' }))
		})

		test('on, by a grant at a node whose rows reveal the object to its members', async () => {
			expect(await once(() => world.rpc('teamReader', 'desk.project', { id: 'p1' }))).toEqual(ok({ name: 'one', as: 'Ann' }))
			expect(await once(() => world.rpc('teamReader', 'desk.project', { id: 'p2' }))).toEqual(NOT_FOUND)
		})

		test('in, over, several capabilities, an application-wide action, and the member directory', async () => {
			expect(await once(() => world.rpc('lead', 'desk.addTask', { project: 'p1', title: 'third' }))).toEqual(ok({ id: expect.any(String), version: 1 }))
			expect(await once(() => world.rpc('lead', 'desk.projects', {}))).toEqual(ok({ ids: ['p1'] }))
			expect(await once(() => world.rpc('lead', 'desk.both', { project: 'p1', task: 'k1' }))).toEqual(ok({ name: 'one', title: 'first' }))
			expect(await once(() => world.rpc('staff', 'desk.staff', {}))).toEqual(ok({ ids: ['h1', 'h2', 'h3', 'h4'] }))
			const members = await once(() => world.rpc('lead', 'desk.members', { id: 'p1' }))
			expect(members).toEqual(ok({ ids: expect.arrayContaining(['member']) }))
		})

		test('a mutation that answers from a receipt, and its replay', async () => {
			const keyed = { 'Idempotency-Key': crypto.randomUUID() }
			const first = await once(() => world.rpc('lead', 'desk.addTask', { project: 'p1', title: 'keyed' }, keyed))
			// A second insert would answer another id.
			expect(first).toEqual(ok({ id: expect.any(String), version: 1 }))
			expect(await once(() => world.rpc('lead', 'desk.addTask', { project: 'p1', title: 'keyed' }, keyed))).toEqual(first)
		})

		test('a person archived since gets no answer from the receipt, and the receipt is not read', async () => {
			const keyed = { 'Idempotency-Key': crypto.randomUUID() }
			const add = () => once(() => world.rpc('leaver', 'desk.addTask', { project: 'p1', title: 'last' }, keyed))
			const receipts = () => fresh.watch?.statements.filter((statement) => statement.includes('fabrika_request_receipts')).length
			const first = await add()
			expect(first).toEqual(ok({ id: expect.any(String), version: 1 }))
			expect(await add()).toEqual(first)
			if (fresh.watch !== null) expect(receipts()).toBe(1)
			await setState(fresh.database, 'archived')
			try {
				expect(await add()).toEqual(ARCHIVED)
				if (fresh.watch !== null) expect(receipts()).toBe(0)
			} finally {
				await setState(fresh.database, 'active')
			}
			expect(await add()).toEqual(first)
		})

		test('files: an upload, a read of the file the same request wrote, a file opened and a file answered', async () => {
			const saved = Saved.parse(await world.upload('upload'))
			const attachment = { project: 'p1', id: saved.body.result.id }
			expect(await once(() => world.rpc('lead', 'files.open', attachment))).toEqual(ok({ size: PDF.byteLength }))
			const query = new URLSearchParams(attachment)
			expect(await once(() => world.call('lead', `/api/files.download?${query}`))).toEqual({ status: 200, body: null })
			expect(await world.upload('uploadAndRead')).toEqual(ok({ size: PDF.byteLength }))
			expect(await world.upload('plainUploadAndRead')).toEqual(ok({ size: PDF.byteLength }))
			// The file is still pending: no column references it yet.
			expect(await world.upload('openBeside')).toEqual(ok({ name: 'one', refused: 'file_not_ready' }))
		})

		test('a mutation answers the file it just wrote', async () => {
			const answer = await once(() => world.uploadForFile())
			expect(answer.status).toBe(200)
			expect(answer.headers.get('Content-Type')).toBe('application/pdf')
			expect(await answer.bytes()).toEqual(PDF)
		})

		test('a mutation whose commit fails answers a 500 and nothing of the file it just wrote', async () => {
			const before = await world.rpc('lead', 'files.attachments', { project: 'p1' })
			written = 0
			const answer = await once(() => world.uploadForFile({ filedUnder: 'missing' }))
			expect(answer.status).toBe(500)
			// The handler had its insert and returned: what failed is the commit.
			expect(written).toBe(1)
			expect(await answer.json()).toEqual({ error: { type: 'internal', message: 'Internal error' } })
			expect(await world.rpc('lead', 'files.attachments', { project: 'p1' })).toEqual(before)
		})

		test("a job's transaction opens the files it reads", async () => {
			await world.upload('upload')
			sizes.length = 0
			expect(await world.kit.runJob('measure')).toMatchObject({ status: 'succeeded' })
			expect(new Set(sizes)).toEqual(new Set([PDF.byteLength]))
		})

		test('an object the caller may not act on and a missing one are the same 404', async () => {
			const foreign = await once(() => world.rpc('outsider', 'desk.task', { id: 'k1' }))
			expect(foreign).toEqual(NOT_FOUND)
			expect(await once(() => world.rpc('outsider', 'desk.task', { id: 'missing' }))).toEqual(foreign)
			expect(await once(() => world.rpc('lead', 'desk.rename', { id: 'p2', name: 'x' }))).toEqual(foreign)
			expect(await once(() => world.rpc('lead', 'desk.rename', { id: 'missing', name: 'x' }))).toEqual(foreign)
		})

		/** What each form answers a person with a card who holds `p1`, does not hold `p2`, and asks for a missing one. */
		const FORMS: readonly {
			readonly procedure: string
			readonly input: (id: string) => unknown
			readonly answers: Readonly<Record<'p1' | 'p2' | 'missing', Answer>>
		}[] = [
			{ procedure: 'desk.project', input: (id) => ({ id }), answers: { p1: ok({ name: 'one', as: 'Ann' }), p2: NOT_FOUND, missing: NOT_FOUND } },
			{
				procedure: 'desk.rename',
				input: (id) => ({ id, name: 'one' }),
				answers: { p1: ok({ name: 'one', as: 'Ann' }), p2: NOT_FOUND, missing: NOT_FOUND },
			},
			{
				procedure: 'desk.both',
				input: (id) => ({ project: id, task: 'k1' }),
				answers: { p1: ok({ name: 'one', title: 'first' }), p2: NOT_FOUND, missing: NOT_FOUND },
			},
			{
				procedure: 'desk.addTask',
				input: (id) => ({ project: id, title: 'matrix' }),
				answers: { p1: ok({ id: expect.any(String), version: 1 }), p2: NOT_HELD, missing: NOT_HELD },
			},
			{ procedure: 'desk.projects', input: () => ({}), answers: { p1: ok({ ids: ['p1'] }), p2: ok({ ids: ['p1'] }), missing: ok({ ids: ['p1'] }) } },
		]

		for (const { procedure, input, answers } of FORMS) {
			test(`${procedure}: the row's refusal answers before the access form's, and says nothing of the object`, async () => {
				await setState(fresh.database, 'archived')
				try {
					const refused = new Map<string, Awaited<ReturnType<typeof world.whole>>>()
					for (const id of ['p1', 'p2', 'missing'] as const) {
						expect(await once(() => world.rpc('lead', procedure, input(id)))).toEqual(answers[id])
						for (const [person, answer] of [['stranger', NO_CARD], ['leaver', ARCHIVED]] as const) {
							expect(await once(() => world.rpc(person, procedure, input(id)))).toEqual(answer)
							const whole = await world.whole(person, procedure, input(id))
							expect(whole).toEqual(refused.get(person) ?? whole)
							refused.set(person, whole)
						}
					}
				} finally {
					await setState(fresh.database, 'active')
				}
			})
		}
	})
}

describe.skipIf(postgres === null)('the connections of an application, on Postgres', () => {
	if (postgres === null) return

	/** The table each statement reads, in order; the idle timeout a transaction starts with is its own entry. */
	const read = (watch: Watch) =>
		watch.statements.map((statement) =>
			statement.includes('idle_in_transaction_session_timeout') ? 'transaction' : /from "(\w+)"/.exec(statement)?.[1] ?? statement
		)

	test("the access check reads before the transaction opens, and the caller's row is read in it", async () => {
		const { database, watch, close } = watched(postgres.schema)
		try {
			const { rpc } = start(database)
			expect(await rpc('lead', 'desk.project', { id: 'p1' })).toMatchObject({ status: 200 })
			expect(watch === null ? [] : read(watch)).toEqual(['projects', 'transaction', 'people', 'projects'])
			expect(watch?.taken).toBe(2)
			// A form that looks nothing up takes one connection for the whole request.
			watch?.reset()
			expect(await rpc('lead', 'desk.projects', {})).toMatchObject({ status: 200 })
			expect(watch === null ? [] : read(watch)).toEqual(['transaction', 'people', 'projects'])
			expect(watch?.taken).toBe(1)
		} finally {
			await close()
		}
	})

	test('without one, the access check sends the same statements', async () => {
		const { database, watch, close } = watched(postgres.schema)
		try {
			const world = start(database)
			expect(await world.rpc('lead', 'desk.plain', { id: 'p1' })).toEqual(ok({ name: 'one' }))
			expect(watch === null ? [] : read(watch)).toEqual(['projects', 'transaction', 'projects'])
			expect(watch?.taken).toBe(2)
			// A refusal of the access form opens no transaction.
			watch?.reset()
			expect(await world.rpc('lead', 'desk.plain', { id: 'missing' })).toEqual(NOT_FOUND)
			expect(watch === null ? [] : read(watch)).toEqual(['projects'])
		} finally {
			await close()
		}
	})

	test('a grant that ends while the access check waits for a lock no longer admits', async () => {
		const database = openTestPostgres({ url, schema: postgres.schema, max: 2 })
		const other = new SQL({ url, adapter: 'postgres', prepare: false, max: 2, connection: { search_path: postgres.schema } })
		try {
			const world = start(database)
			await other`insert into passes (id, project_id, principal_id, valid_until) values ('v2', 'p1', 'guest', now() + interval '1 hour')`
			expect(await world.rpc('guest', 'desk.project', { id: 'p1' })).toEqual(ok({ name: 'one', as: 'Gil' }))
			let waiting: ReturnType<typeof world.rpc> | undefined
			await other.begin(async (holder) => {
				await holder`lock table projects in access exclusive mode`
				const [held] = await holder`select pg_backend_pid() as pid`
				waiting = world.rpc('guest', 'desk.project', { id: 'p1' })
				await blockedBy(other, held.pid)
				await other`update passes set valid_until = clock_timestamp() where id = 'v2'`
			})
			expect(await waiting).toEqual(NOT_FOUND)
		} finally {
			await other`delete from passes`
			await other.close()
			await database.close()
		}
	})

	/** The application's database, where `between` runs once, after the first statement that reads `table`. */
	function interrupted(table: string, between: () => Promise<unknown>) {
		let pending = true
		return delayedDatabase(url, postgres?.schema ?? '', {
			after: async (query) => {
				if (!pending || !query.sql.includes(`from "${table}"`)) return
				pending = false
				await between()
			},
		}, 1)
	}

	test('a person archived while access is decided is refused; one archived after the row was read is served that request only', async () => {
		const other = new SQL({ url, adapter: 'postgres', prepare: false, max: 1, connection: { search_path: postgres.schema } })
		try {
			for (const [table, first] of [['projects', ARCHIVED], ['people', ok({ name: 'one', as: 'Lee' })]] as const) {
				const database = interrupted(table, () => other`update people set state = 'archived' where principal_id = 'leaver'`)
				try {
					const { rpc } = start(database)
					expect(await rpc('leaver', 'desk.project', { id: 'p1' })).toEqual(first)
					expect(await rpc('leaver', 'desk.project', { id: 'p1' })).toEqual(ARCHIVED)
				} finally {
					await other`update people set state = 'active' where principal_id = 'leaver'`
					await database.close()
				}
			}
		} finally {
			await other.close()
		}
	})

	test("a card that ends when the person's access begins never admits both, however long the request takes", async () => {
		const other = new SQL({ url, adapter: 'postgres', prepare: false, max: 1, connection: { search_path: postgres.schema } })
		/** The guest's card lasts until `ms` from now, and the pass to the project from then on. */
		const edge = async (ms: number) => {
			const at = new Date(Date.now() + ms).toISOString()
			await other.unsafe(`create or replace view people as select id, principal_id, nickname, state from cards where now() < timestamptz '${at}'`)
			await other.unsafe(`create or replace view active_passes as select project_id, principal_id from passes where now() >= timestamptz '${at}'`)
		}
		await other`alter table people rename to cards`
		try {
			await other`insert into passes (id, project_id, principal_id, valid_until) values ('v3', 'p1', 'guest', now())`
			for (const [procedure, input, before] of [['desk.project', { id: 'p1' }, NOT_FOUND], ['desk.projects', {}, ok({ ids: [] })]] as const) {
				// Whichever of the two tables the request reads first, it goes on only once the edge has passed.
				for (const table of ['projects', 'people']) {
					let crossed = false
					const database = interrupted(table, async () => {
						await Bun.sleep(600)
						crossed = true
					})
					try {
						const { rpc } = start(database)
						await edge(300)
						expect([before, NO_CARD]).toContainEqual(await rpc('guest', procedure, input))
						expect(crossed).toBe(true)
						expect(await rpc('guest', procedure, input)).toEqual(NO_CARD)
					} finally {
						await database.close()
					}
				}
			}
		} finally {
			await other`drop view if exists people`
			await other`alter table cards rename to people`
			await other`create or replace view active_passes as select project_id, principal_id from passes where valid_until > now()`
			await other`delete from passes`
			await other.close()
		}
	})

	test("a view that writes holds a mutation's row, and the write lasts as long as the mutation's; a refused person leaves none", async () => {
		const other = new SQL({ url, adapter: 'postgres', prepare: false, max: 1, connection: { search_path: postgres.schema } })
		const database = openTestPostgres({ url, schema: postgres.schema, max: 1 })
		const { rpc } = start(database)
		const written = async () => (await other`select 1 from seen`).length
		await other`alter table people rename to cards`
		try {
			await other`update cards set state = 'archived' where principal_id = 'leaver'`
			await other`create table seen (at timestamptz not null)`
			await other`create function note_read() returns boolean language plpgsql volatile as 'begin insert into seen values (now()); return true; end'`
			await other`create view people as select id, principal_id, nickname, state from cards where note_read()`
			expect(await rpc('leaver', 'desk.addTask', { project: 'p1', title: 'refused' })).toEqual(ARCHIVED)
			// A query's transaction is READ ONLY, so there the read fails.
			expect(await rpc('lead', 'desk.project', { id: 'p1' })).toMatchObject({ status: 500 })
			expect(await written()).toBe(0)
			expect(await rpc('lead', 'desk.addTask', { project: 'p1', title: 'kept' })).toMatchObject({ status: 200 })
			expect(await written()).toBeGreaterThan(0)
		} finally {
			await other`drop view if exists people`
			await other`drop function if exists note_read()`
			await other`drop table if exists seen`
			await other`update cards set state = 'active' where principal_id = 'leaver'`
			await other`alter table cards rename to people`
			await other.close()
			await database.close()
		}
	})

	test('a failure of the access check is reported although the row refuses the person first; a refusal is not', async () => {
		const other = new SQL({ url, adapter: 'postgres', prepare: false, max: 1, connection: { search_path: postgres.schema } })
		const database = openTestPostgres({ url, schema: postgres.schema, max: 1 })
		const failures: string[] = []
		const { rpc } = start(database, (where, error) => failures.push(`${where}: ${error instanceof Error ? error.message : ''}`))
		try {
			await other`update people set state = 'archived' where principal_id = 'guest'`
			expect(await rpc('guest', 'desk.project', { id: 'p1' })).toEqual(ARCHIVED)
			expect(failures).toEqual([])
			await other`alter view active_passes rename to active_passes_gone`
			expect(await rpc('guest', 'desk.project', { id: 'p1' })).toEqual(ARCHIVED)
			const reported = expect.stringMatching(/^endpoint 'api\.desk\.project': .*42P01/)
			expect(failures).toEqual([reported])
			// A runtime without `waitUntil` hands the application no `exec`.
			const fetch = ContractRuntime.prototype.fetch
			const bare = spyOn(ContractRuntime.prototype, 'fetch').mockImplementation(function(this: ContractRuntime, request) {
				return fetch.call(this, request)
			})
			try {
				expect(await rpc('guest', 'desk.project', { id: 'p1' })).toEqual(ARCHIVED)
			} finally {
				bare.mockRestore()
			}
			expect(failures).toEqual([reported, reported])
			// Reading the row fails too: each failure is reported.
			await other`insert into people (id, principal_id, nickname) values ('twin', 'guest', 'Gil')`
			expect(await rpc('guest', 'desk.project', { id: 'p1' })).toMatchObject({ status: 500 })
			expect(failures.splice(0)).toEqual([reported, reported, reported, expect.stringContaining('more than one row')])
			await other`delete from people where id = 'twin'`
			await other`update people set state = 'active' where principal_id = 'guest'`
			expect(await rpc('guest', 'desk.project', { id: 'p1' })).toMatchObject({ status: 500 })
			expect(failures).toEqual([reported])
		} finally {
			await other`alter view if exists active_passes_gone rename to active_passes`
			await other`delete from people where id = 'twin'`
			await other`update people set state = 'active' where principal_id = 'guest'`
			await other.close()
			await database.close()
		}
	})

	test('the push inbox does not show the text of an object whose pass ended while it waited for the subscription', async () => {
		const database = openTestPostgres({ url, schema: postgres.schema, max: 2 })
		const other = new SQL({ url, adapter: 'postgres', prepare: false, max: 2, connection: { search_path: postgres.schema } })
		try {
			const world = start(database)
			const endpoint = `https://fcm.googleapis.com/fcm/send/${crypto.randomUUID()}`
			const subscription = { endpoint, expirationTime: null, keys: { p256dh: `B${'p'.repeat(86)}`, auth: 'A'.repeat(22) } }
			expect(await world.inbox('guest', { op: 'record', subscription, key: TEST_PUSH_KEY }, 'subscription')).toMatchObject({ status: 200 })
			const notify = async (title: string) =>
				await frameworkTablesOf(world.layer).notifications.record(sessionOf({ database }), {
					id: uuidv7(),
					principal: 'guest',
					title,
					body: title,
					path: '/',
					about: { action: 'projects.read', dimension: 'project', value: 'p1' },
					createdAt: Date.now(),
				})
			await other`insert into passes (id, project_id, principal_id, valid_until) values ('v1', 'p1', 'guest', now() + interval '1 hour')`
			await notify('while it lasts')
			expect(await world.inbox('guest', { endpoint }, 'inbox')).toMatchObject({ status: 200, body: { notifications: [{ title: 'while it lasts' }] } })

			await notify('after it ended')
			let waiting: ReturnType<typeof world.inbox> | undefined
			await other.begin(async (holder) => {
				const [held] = await holder`select pg_backend_pid() as pid from fabrika_push_subscriptions where endpoint = ${endpoint} for update`
				waiting = world.inbox('guest', { endpoint }, 'inbox')
				// The inbox's transaction has begun, and waits for the row; only then does the pass end.
				await blockedBy(other, held.pid)
				await other`update passes set valid_until = clock_timestamp() where id = 'v1'`
			})
			expect(await waiting).toMatchObject({ status: 200, body: { mine: true, notifications: [] } })
		} finally {
			await other`delete from passes`
			await other.close()
			await database.close()
		}
	})

	test('a page of twenty previews, each a file answered or opened, finishes on two connections', async () => {
		const database = openTestPostgres({ url, schema: postgres.schema, max: 2 })
		try {
			const { call, rpc, upload } = start(database)
			const { id } = Saved.parse(await upload('upload')).body.result
			const attachment = { project: 'p1', id }
			const requests = Array.from({ length: 20 }, (_, index) =>
				index % 2 === 0
					? call('lead', `/api/files.download?${new URLSearchParams(attachment)}`)
					: rpc('lead', 'files.open', attachment))
			const answers = await Promise.race([Promise.all(requests), Bun.sleep(4_000)])
			expect(answers?.map((answer) => answer.status)).toEqual(requests.map(() => 200))
		} finally {
			await database.close()
		}
	})

	test('twenty requests at once finish on two connections', async () => {
		const database = openTestPostgres({ url, schema: postgres.schema, max: 2 })
		try {
			const { rpc } = start(database)
			const requests = Array.from({ length: 20 }, (_, index) =>
				index % 4 === 0
					? rpc('lead', 'desk.addTask', { project: 'p1', title: `task ${index}` })
					: index % 4 === 1
					? rpc('member', 'desk.task', { id: 'k1' })
					: index % 4 === 2
					? rpc('teamReader', 'desk.project', { id: 'p1' })
					: rpc('lead', 'desk.both', { project: 'p1', task: 'k1' }))
			const answers = await Promise.race([Promise.all(requests), Bun.sleep(4_000)])
			expect(answers?.map((answer) => answer.status)).toEqual(requests.map(() => 200))
		} finally {
			await database.close()
		}
	})
})
