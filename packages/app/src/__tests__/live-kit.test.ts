// What a test sees of the live connection (ADR-0106): a person's page that is told of a change or is not, and the audit
// that finds the change nobody was told of. On SQLite always, on Postgres when FABRIKA_TEST_POSTGRES_URL is set.

import { createClient } from '@fabrika/app/client'
import { serve } from '@fabrika/app/implement'
import { type PersonTestCaller, testKit } from '@fabrika/app/testing'
import { type Database, scoped } from '@fabrika/db'
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { runFixedStatement, sessionOf } from '../../../db/src/database'
import { askedBy, LiveAudit, type LiveKitParts, LiveNames, RecordingLive } from '../testing/live'
import { keys } from './fixtures/live-pages'
import { clock, contract, FILLED, postDatabases, SOON_MS, tables } from './fixtures/live-post'

const { sqlite, postgres, close } = await postDatabases('live-kit.test.ts')
afterAll(close)

function suite(name: string, database: Database | null): void {
	describe.skipIf(database === null)(`on ${name}`, () => {
		if (database === null) return
		const run = (sql: string) => runFixedStatement(sessionOf({ database }), sql, [])
		const start = () => {
			const kit = testKit(serve(contract, { database: scoped(tables) }), { database })
			const client = (person: PersonTestCaller) => createClient(contract, 'api', { fetch: kit.browser(person) }).letters
			const [ann, bob] = [kit.testCaller([{ role: 'clerk' }], { id: 'ann' }), kit.testCaller([{ role: 'clerk' }], { id: 'bob' })]
			const guest = kit.testCaller([{ role: 'guest', scope: { type: 'room', value: 'a' } }], { id: 'guest', affiliation: 'external' })
			return { kit, ann, bob, guest, anns: client(ann), bobs: client(bob), guests: client(guest) }
		}

		beforeEach(async () => {
			clock.says = () => ''
			for (const sql of FILLED) await run(sql)
		})

		describe('a page of the kit', () => {
			test('hears of what it shows, and of nothing else', async () => {
				const { kit, ann, anns, bobs } = start()
				const page = kit.live(ann)
				expect(await page.watch(anns.list, { room: 'a' })).toEqual({ titles: ['first'] })
				await bobs.add({ room: 'b', title: 'elsewhere', state: 'out' })
				await page.quiet()
				await bobs.add({ room: 'a', title: 'new', state: 'draft' })
				await expect(page.quiet()).rejects.toThrow("page was told that 'api.letters.list' changed. Changed: letters. It is told of: letters@room/a")
				await page.changed(anns.list)
				// What it read again it knows.
				await page.quiet()
			})

			test('waits a second for a word, and then says what changed and what it is told of', async () => {
				const { kit, ann, anns, bobs } = start()
				const page = kit.live(ann)
				await page.watch(anns.worth, { room: 'a' })
				await bobs.stamp({ room: 'a', worth: 'two' })
				await expect(page.changed(anns.worth)).rejects.toThrow(
					"nobody told human-1@post.test's page within a second that 'api.letters.worth' changed. Changed: stamps. It is told of: letters@room/a",
				)
				const said = page.changed(anns.worth)
				await bobs.add({ room: 'a', title: 'new', state: 'draft' })
				await said
			})

			test('of somebody from outside hears of what the application shows them, and not of the rest', async () => {
				const { kit, guest, guests, bobs } = start()
				const page = kit.live(guest)
				expect(await page.watch(guests.out, { room: 'a' })).toEqual({ titles: ['first'] })
				await bobs.remark({ room: 'a', letter: 'l1', note: 'pay late' })
				await bobs.add({ room: 'a', title: 'not yet', state: 'draft' })
				await page.quiet()
				await bobs.add({ room: 'a', title: 'now', state: 'out' })
				await page.changed(guests.out)
			})

			test('hears nothing of what it was granted once that is over, as the hub tells it nothing', async () => {
				const { kit, ann, anns, bobs } = start()
				const page = kit.live(ann)
				await page.watch(anns.soon, { room: 'a' })
				await Bun.sleep(SOON_MS + 50)
				await bobs.add({ room: 'a', title: 'late', state: 'out' })
				await page.quiet()
				await page.watch(anns.soon, { room: 'a' })
				await bobs.add({ room: 'a', title: 'in time', state: 'out' })
				await Bun.sleep(SOON_MS + 50)
				await expect(page.quiet()).rejects.toThrow("'api.letters.soon' changed")
			})

			test('watches one query with several inputs, and is asked of one of them by its input', async () => {
				const { kit, bob, bobs } = start()
				const page = kit.live(bob)
				await page.watch(bobs.list, { room: 'a' })
				await page.watch(bobs.list, { room: 'b' })
				await bobs.add({ room: 'a', title: 'new', state: 'out' })
				await expect(page.quiet()).rejects.toThrow("'api.letters.list' changed")
				await expect(page.changed(bobs.list)).rejects.toThrow('with 2 inputs: say which, await live.changed(query, input)')
				await page.changed(bobs.list, { room: 'a' })
				await page.quiet()
				await expect(page.changed(bobs.list, { room: 'c' })).rejects.toThrow('does not show this query')
			})

			test('of whoever lost access is told so once, and shows nothing more', async () => {
				const { kit, ann, anns, bobs } = start()
				const page = kit.live(ann)
				await page.watch(anns.list, { room: 'a' })
				await bobs.dismiss({ room: 'a', member: '1' })
				await page.changed(anns.list)
				await bobs.add({ room: 'a', title: 'new', state: 'out' })
				await page.quiet()
				await expect(page.changed(anns.list)).rejects.toThrow('does not show this query')
			})

			test('takes the queries of its own person only, and those that are live', async () => {
				const { kit, ann, anns, bobs } = start()
				const page = kit.live(ann)
				await expect(page.watch(bobs.list, { room: 'a' })).rejects.toThrow('was asked by a client of bob, not of ann')
				await expect(page.watch(anns.add, { room: 'a', title: 'x', state: 'out' })).rejects.toThrow('watch takes a query of a client')
				await expect(page.changed(anns.list)).rejects.toThrow('does not show this query')
			})
		})

		describe('the audit', () => {
			const said = "live_change_untold: after /api/letters.stamp the query 'api.letters.worth' answers ann something else than before"

			test('fails a write that changed an answer nobody was told of, and names the table', async () => {
				const { kit, anns, bobs } = start()
				await anns.worth({ room: 'a' })
				// Not asked for yet.
				await bobs.stamp({ room: 'a', worth: 'two' })
				kit.live.audit()
				await anns.worth({ room: 'a' })
				const failed = bobs.stamp({ room: 'a', worth: 'three' })
				await expect(failed).rejects.toThrow(said)
				await expect(failed).rejects.toThrow('Changed: stamps. The page is told of: letters@room/a. Name what else the query reads in live.reads')
			})

			test('asks a query by the method it has, and no file', async () => {
				const { kit, ann, anns, bobs } = start()
				kit.live.audit()
				const sheet = await kit.browser(ann)('/api/letters.sheet', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ room: 'a' }),
				})
				expect(await sheet.text()).toContain('first')
				await bobs.add({ room: 'a', title: 'new', state: 'out' })
				await kit.live(ann).watch(anns.worthGot, { room: 'a' })
				await expect(bobs.stamp({ room: 'a', worth: 'two' })).rejects.toThrow("the query 'api.letters.worthGot' answers ann something else than before")
			})

			test('fails a job the same way', async () => {
				const { kit, anns } = start()
				kit.live.audit()
				await anns.worth({ room: 'a' })
				await expect(kit.runJob('reprint')).rejects.toThrow("after job:reprint the query 'api.letters.worth'")
				expect(await kit.runJob('reprint')).toMatchObject({ status: 'succeeded' })
			})

			test('lets everything else pass: what was told, what did not change, and what the clock changes', async () => {
				const { kit, anns, bobs } = start()
				kit.live.audit()
				let ticks = 0
				clock.says = () => String(++ticks)
				await Promise.all([anns.list({ room: 'a' }), anns.worthSaid({ room: 'a' }), anns.asOf({ room: 'a' }), anns.named({ room: 'a' })])
				// Its page asks by the clock as well.
				await bobs.rename({ room: 'a', name: 'Attic' })
				await bobs.stamp({ room: 'a', worth: 'two' })
				await bobs.stamp({ room: 'b', worth: 'three' })
				await bobs.add({ room: 'a', title: 'new', state: 'draft' })
				expect(await kit.runJob('reprint')).toMatchObject({ status: 'succeeded' })
				// Another answer each second: before the write, after it, at once again, and in the next second.
				const seconds = ['1', '2', '2', '3']
				clock.says = () => seconds.shift() ?? '3'
				await bobs.stamp({ room: 'b', worth: 'four' })
				expect(seconds).toEqual([])
				await bobs.dismiss({ room: 'a', member: '1' })
				await expect(anns.list({ room: 'a' })).rejects.toThrow()
			})

			test('takes writes at once for one, and leaves what it did not decide to the one that began meanwhile', async () => {
				const { kit, anns, bobs } = start()
				kit.live.audit()
				await anns.worth({ room: 'a' })
				const all = await Promise.allSettled([bobs.stamp({ room: 'a', worth: 'two' }), bobs.add({ room: 'b', title: 'x', state: 'out' })])
				expect(all.filter(({ status }) => status === 'rejected')).toHaveLength(1)
				await anns.asOf({ room: 'a' })
				const second: Promise<string | null>[] = []
				// While the audit asks again after the first one, another begins. Either may have changed what it answers.
				let asked = 0
				clock.says = () => {
					if (++asked === 2) second.push(bobs.add({ room: 'b', title: 'z', state: 'out' }).then(() => null, String))
					return asked === 1 ? 'before' : 'after'
				}
				await bobs.add({ room: 'b', title: 'y', state: 'out' })
				expect(await Promise.all(second)).toEqual([
					expect.stringMatching(/live_change_untold: after .*, .* the query 'api\.letters\.asOf' answers ann something else/),
				])
			})
		})
	})
}

test('of writes that overlap one after another the last one looks for what any of them changed', async () => {
	const now = Date.now()
	const grant = keys.sign({ principal: 'ann', external: false, startedAt: now, until: now + 60_000, topics: keys.topics(['a@*']) })
	let answer = 'before'
	const parts: LiveKitParts = {
		hub: new RecordingLive(),
		keys,
		settle: async () => {},
		whole: () => [],
		send: async () => Response.json({ result: answer, live: { grant, for: 60_000 } }),
	}
	const audit = new LiveAudit(parts, new LiveNames(parts))
	audit.shows(askedBy('api.a.list', new Request('https://a.test/api/a.list'), null))
	const [first, second, third] = [Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<void>()]
	const one = audit.write('one', () => first.promise)
	const two = audit.write('two', () => second.promise)
	await Bun.sleep(1)
	first.resolve()
	expect((await one).missed).toBeNull()
	answer = 'after'
	const three = audit.write('three', () => third.promise)
	await Bun.sleep(1)
	second.resolve()
	expect((await two).missed).toBeNull()
	third.resolve()
	expect((await three).missed).toContain("live_change_untold: after one, two, three the query 'api.a.list' answers ann something else")
	// What was said once is not said again.
	expect((await audit.write('four', async () => {})).missed).toBeNull()
})

suite('SQLite', sqlite)
suite('Postgres', postgres)
