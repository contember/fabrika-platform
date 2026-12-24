// The cron jobs as `fabrika app dev` runs them, `devKit(app).cronJobs()`: when each is due, and a run that waits for no
// other job's run, since a schedule does not. On SQLite; `packages/cli` tests the command itself.

import { createClient } from '@fabrika/app/client'
import { defineApp } from '@fabrika/app/contract'
import { serve } from '@fabrika/app/implement'
import { devKit } from '@fabrika/app/testing'
import { scoped } from '@fabrika/db'
import { testDatabase } from '@fabrika/db/testing-sqlite'
import { expect, spyOn, test } from 'bun:test'
import { z } from 'zod/v4'
import { tables } from './cloudflare-fixture/src/db/tables'
import { vocabulary } from './cloudflare-fixture/src/vocabulary'

const app = defineApp(vocabulary, tables)
const reached = Promise.withResolvers<void>()
const opened = Promise.withResolvers<void>()
const ran: string[] = []

const deliver = app.cron('*/1 * * * *', { actions: ['notes.read'], retries: 0 }).handle(async () => {
	reached.resolve()
	await opened.promise
	ran.push('deliver')
})

const nightly = app.cron('30 3 * * *', { actions: ['notes.read'], retries: 0 }).handle(() => {
	ran.push('nightly')
})

const notes = app.group({ callers: ['human'] }, (r) => ({
	send: r.mutation({
		input: z.strictObject({ workspaceId: z.string().min(1), title: z.string().min(1) }),
		output: z.strictObject({ id: z.uuid() }),
		access: { action: 'notes.write', in: 'workspace', from: 'workspaceId' },
		kicks: ['deliver'],
	})
		.handle(async ({ input, ctx }) => {
			const { id } = await ctx.db.target.notes.insert({ title: input.title })
			ctx.kick('deliver')
			return { id }
		}),
}))

const contract = app.contract((c) => ({ api: c.rpc('/api', { notes }), jobs: { deliver, nightly } }))

test('each job knows its minutes, and runs beside a kicked run that is still going', async () => {
	const fresh = await testDatabase({ migrations: new URL('./cloudflare-fixture/db/migrations/', import.meta.url), label: 'dev-kit-cron.test.ts' })
	const log = spyOn(console, 'error').mockImplementation(() => {})
	try {
		const { kit, kicked, cronJobs } = devKit(serve(contract, { database: scoped(tables) }), { database: fresh.database })
		const jobs = new Map(cronJobs().map((job) => [job.name, job]))
		const due = (at: string) => [...jobs.values()].filter((job) => job.isDueAt(new Date(at))).map((job) => job.name)
		expect([...jobs.values()].map((job) => [job.name, job.everyMinute])).toEqual([['deliver', true], ['nightly', false]])
		expect(due('2026-12-24T03:30:59Z')).toEqual(['deliver', 'nightly'])
		expect(due('2026-12-24T03:31:00Z')).toEqual(['deliver'])

		const writer = kit.testCaller([{ role: 'editor', scope: { type: 'workspace', value: 'w1' } }])
		const api = createClient(contract, 'api', { fetch: kit.browser(writer) })
		await api.notes.send({ workspaceId: 'w1', title: 'first' })
		await reached.promise
		const signal = new AbortController().signal
		expect(await jobs.get('nightly')?.run(signal)).toEqual({ status: 'succeeded', attempts: 1 })
		expect(await jobs.get('deliver')?.run(signal)).toEqual({ status: 'skipped' })
		// The scheduler says it, once for many minutes; a line of the runner's own would come with each.
		expect(log.mock.calls).toEqual([])
		expect([ran, kicked.running()]).toEqual([['nightly'], true])
		opened.resolve()
		await kicked.ended()
		expect([ran, kicked.running()]).toEqual([['nightly', 'deliver'], false])
	} finally {
		opened.resolve()
		log.mockRestore()
		await fresh.close()
	}
})
