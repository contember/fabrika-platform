// A write that kicks the job, a write that throws after it wrote, a write that puts a file, a read, a public procedure a
// test holds, the job `tally` that counts the notes (due at 03:00 UTC, so only a kick or a test's alarm runs it while a
// test runs), jobs that a test holds or co-schedules, and relays whose step records a ping, which the Worker runs itself
// (ADR-0100).

import { z } from 'zod/v4'
import { app } from '../app-kit'
import { cfpgDeps } from '../world'

const NewNote = z.strictObject({ workspaceId: z.string().min(1), title: z.string().min(1) })
const InWorkspace = z.strictObject({ workspaceId: z.string().min(1) })
const Created = z.strictObject({ id: z.uuid() })
const Titles = z.strictObject({ titles: z.array(z.string()) })
const Pong = z.strictObject({ pong: z.literal(true) })

export const notes = app.group({ callers: ['human'] }, (r) => ({
	create: r.mutation({ input: NewNote, output: Created, access: { action: 'notes.write', in: 'workspace', from: 'workspaceId' }, kicks: ['tally'] })
		.handle(async ({ input, ctx }) => {
			const { id } = await ctx.db.target.notes.insert({ title: input.title })
			ctx.kick('tally')
			return { id }
		}),
	createThenFail: r.mutation({ input: NewNote, output: Created, access: { action: 'notes.write', in: 'workspace', from: 'workspaceId' } })
		.handle(async ({ input, ctx }) => {
			await ctx.db.target.notes.insert({ title: input.title })
			throw new Error('the handler fails after its write')
		}),
	attach: r.mutation({ input: NewNote, output: Created, access: { action: 'notes.write', in: 'workspace', from: 'workspaceId' } })
		.handle(async ({ input, ctx }) => {
			const { id } = await ctx.db.target.notes.insert({ title: input.title })
			await ctx.files.put('attachments', new TextEncoder().encode(input.title), { type: 'text/plain' })
			return { id }
		}),
	titles: r.query({ input: InWorkspace, output: Titles, access: { action: 'notes.read', in: 'workspace', from: 'workspaceId' } })
		.handle(async ({ ctx }) => ({ titles: (await ctx.db.target.notes.list({ orderBy: [['title', 'asc']] })).items.map((note) => note.title) })),
	ping: r.query({ output: Pong, access: { public: true }, actions: ['notes.ping'] }).handle(async () => {
		await cfpgDeps.get().hold?.()
		return { pong: true }
	}),
}))

export const tally = app.cron('0 3 * * *', { actions: ['notes.read'] })
	.handle(async ({ ctx }) => {
		const world = cfpgDeps.get()
		await world.hold?.()
		const page = await ctx.db.over(ctx.within('notes.read', 'workspace')).notes.list()
		world.runs.push({ job: 'tally', notes: page.items.length })
	})

/**
 * A job that records a ping: four of them, more than the job object's alarm has connections, which a test holds on a
 * lock of `pings` past their deadline. Due at 03:00 UTC like `tally`, so only a test's wakes run them. `stall1` kicks
 * `tally` in its transaction before its insert waits.
 */
const stall = () =>
	app.cron('0 3 * * *', { actions: ['notes.write'] }).handle(async ({ ctx }) => {
		await ctx.transaction(async (tx) => {
			await tx.db.app('notes.write').pings.insert({})
		})
	})
export const stall1 = app.cron('0 3 * * *', { actions: ['notes.write'], kicks: ['tally'] }).handle(async ({ ctx }) => {
	await ctx.transaction(async (tx) => {
		ctx.kick('tally')
		await tx.db.app('notes.write').pings.insert({})
	})
})
export const stall2 = stall()
export const stall3 = stall()
export const stall4 = stall()

/**
 * A job that reads `ctx.db` inside its `ctx.transaction`: the read is a statement of its own, so the attempt holds a
 * second connection while its transaction holds the first. `inside`, which a test holds until every such attempt is in
 * its transaction, runs between the two. Due at 03:00 UTC, so only a test's wakes run them.
 */
const nested = () =>
	app.cron('0 3 * * *', { actions: ['notes.read', 'notes.write'] }).handle(async ({ ctx }) => {
		const world = cfpgDeps.get()
		await ctx.transaction(async (tx) => {
			await tx.db.app('notes.write').pings.insert({})
			await world.inside?.()
			const page = await ctx.db.app('notes.read').pings.list()
			world.runs.push({ job: 'nested', notes: page.items.length })
		})
	})
export const nested1 = nested()
export const nested2 = nested()
export const nested3 = nested()

/**
 * A job of a 5 s limit that records a ping: the live suite holds a lock of `pings` past its deadline, and the runner's
 * cancel must reach the backend Hyperdrive gave its transaction. Due at 03:00 UTC like the others.
 */
export const overrun = app.cron('0 3 * * *', { actions: ['notes.write'], limits: { timeoutMs: 5_000 } }).handle(async ({ ctx }) => {
	await ctx.transaction(async (tx) => {
		await tx.db.app('notes.write').pings.insert({})
	})
})

const ping = app.step({ input: z.strictObject({}), output: z.strictObject({ pings: z.int() }) }).handle(async ({ ctx }) => {
	await ctx.db.app('notes.write').pings.insert({})
	return { pings: (await ctx.db.app('notes.read').pings.list()).items.length }
})

export const hook = app.relay('/hook', {
	methods: ['POST'],
	actions: ['notes.read', 'notes.write'],
	steps: { ping },
	limits: { maxBytes: 1024, timeoutMs: 5_000 },
}).handle(async ({ ctx }) => new Response(JSON.stringify(await ctx.run.ping({})), { status: 200, headers: { 'Content-Type': 'application/json' } }))

/** More steps at once than a request's client has connections: each holds one in its own transaction and needs no other. */
export const fanout = app.relay('/fanout', {
	methods: ['POST'],
	actions: ['notes.read', 'notes.write'],
	steps: { ping },
	limits: { maxBytes: 1024, timeoutMs: 5_000 },
}).handle(async ({ ctx }) => {
	const answers = await Promise.all([1, 2, 3, 4, 5, 6].map(() => ctx.run.ping({})))
	return new Response(JSON.stringify({ steps: answers.length }), { status: 200, headers: { 'Content-Type': 'application/json' } })
})
