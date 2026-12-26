import { z } from 'zod/v4'
import { app } from './app-kit'

export const runs = app.group({ callers: ['human'] }, (r) => ({
	list: r.query({ output: z.strictObject({ jobs: z.array(z.string()) }), access: { action: 'runs.read', app: true } })
		.handle(async ({ ctx }) => ({ jobs: (await ctx.db.app.runs.list({ orderBy: [['job', 'asc']] })).items.map((run) => run.job) })),
}))

export const every = app.cron('* * * * *', { actions: ['runs.record'], retries: 0 })
	.handle(async ({ ctx }) => {
		await ctx.transaction((tx) => tx.db.app('runs.record').runs.insert({ job: 'every' }))
	})

export const morning = app.cron('0 6 * * *', { actions: ['runs.record'], retries: 0 })
	.handle(async ({ ctx }) => {
		await ctx.transaction((tx) => tx.db.app('runs.record').runs.insert({ job: 'morning' }))
	})

export const broken = app.cron('* * * * *', { actions: ['runs.record'], retries: 0 }).handle(() => {
	throw new Error('the broken job threw on purpose')
})

const Slept = z.strictObject({ slept: z.boolean() })

/** A statement that outlasts any stop: only its cancellation ends it. Postgres only. */
const sleeping = () =>
	app.cron('* * * * *', { actions: ['runs.record'], retries: 0, sql: 'read' }).handle(async ({ ctx }) => {
		await ctx.transaction((tx) => tx.sql(Slept)`select pg_sleep(600) is null as slept from runs`)
	})
export const sleeper = sleeping()
export const dozer = sleeping()

/** Kicks `waits`, which ends only once it is told to stop. */
export const kicker = app.cron('0 7 * * *', { actions: ['runs.record'], retries: 0, kicks: ['waits'] }).handle(({ ctx }) => {
	ctx.kick('waits')
})
export const waits = app.cron('0 8 * * *', { actions: ['runs.record'], retries: 0 }).handle(async ({ ctx }) => {
	console.error('the waiting job waits')
	await new Promise<void>((resolve) => ctx.signal.addEventListener('abort', () => resolve(), { once: true }))
	console.error('the waiting job was told to stop')
})

export const deaf = app.cron('* * * * *', { actions: ['runs.record'], retries: 0 }).handle(async () => {
	console.error('the deaf job sleeps')
	await Bun.sleep(600_000)
})
