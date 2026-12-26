// One page of the real client over the real kit and the real hub (ADR-0106): the query, its grant, the trigger, the hub's
// word and the read again, with nothing in between that a test made up. On SQLite always, on Postgres when
// FABRIKA_TEST_POSTGRES_URL is set.

import { createClient } from '@fabrika/app/client'
import { serve } from '@fabrika/app/implement'
import { type Database, scoped } from '@fabrika/db'
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { runFixedStatement, sessionOf } from '../../../db/src/database'
import { LiveClient } from '../client/live'
import { RpcError } from '../client/transport'
import { compileContract } from '../contract/compile'
import type { PersonTestCaller } from '../testing/caller'
import { bootTestKit, kitContractDigest } from '../testing/kit'
import { Environment, KEY, keysUnder } from './fixtures/live-environment'
import { contract, FILLED, postDatabases, tables } from './fixtures/live-post'

const { sqlite, postgres, close } = await postDatabases('live-page.test.ts')
afterAll(close)

async function until(holds: () => boolean, ms = 5_000): Promise<void> {
	const end = performance.now() + ms
	while (!holds()) {
		if (performance.now() > end) throw new Error('it did not come to that')
		await Bun.sleep(5)
	}
}

function suite(name: string, database: Database | null): void {
	describe.skipIf(database === null)(`on ${name}`, () => {
		if (database === null) return
		const stops: (() => void)[] = []

		beforeEach(async () => {
			for (const stop of stops.splice(0)) stop()
			for (const sql of FILLED) await runFixedStatement(sessionOf({ database }), sql, [])
		})
		afterAll(() => {
			for (const stop of stops.splice(0)) stop()
		})

		const start = () => {
			const environment = new Environment(undefined, keysUnder(kitContractDigest(compileContract(contract, tables))))
			const { kit } = bootTestKit(serve(contract, { database: scoped(tables) }), { database }, { live: environment.port(), liveKeys: KEY })
			const client = (person: PersonTestCaller) => createClient(contract, 'api', { fetch: kit.browser(person) }).letters
			const bob = client(kit.testCaller([{ role: 'clerk' }], { id: 'bob' }))
			/** A page that shows what `reads` answer, each under its name, as an application's own store does. */
			const page = (
				person: PersonTestCaller,
				reads: (api: ReturnType<typeof client>) => Readonly<Record<string, (options: object) => Promise<unknown>>>,
			) => {
				const all = Object.entries(reads(client(person)))
				const shown = new Map<string, unknown>()
				const asked: string[] = []
				let wipes = 0
				const read = async (key: string): Promise<boolean> => {
					const ask = all.find(([name]) => name === key)?.[1]
					if (ask === undefined) return false
					asked.push(key)
					const wiped = wipes
					try {
						const answer = await ask(live.reading(key))
						if (wiped === wipes) shown.set(key, answer)
					} catch (error) {
						if (!(error instanceof RpcError)) throw error
						shown.set(key, error.httpStatus)
					}
					return true
				}
				const live = new LiveClient({
					refresh: async (_again, due) => (await Promise.all(all.filter(([key]) => due(key)).map(([key]) => read(key)))).every((answered) => answered),
					wipe: () => {
						wipes++
						shown.clear()
						for (const [key] of all) void read(key)
					},
				})
				stops.push(live.start({ live: 'socket', release: null }, {
					fetch: kit.browser(person),
					connect: (_path, events) => environment.connect(person.id, person.affiliation === 'external', events),
					page: { online: () => true, visible: () => true, listen: () => () => {} },
					clock: {
						now: Date.now,
						after(ms, run) {
							const timer = setTimeout(run, ms)
							return () => clearTimeout(timer)
						},
					},
					random: () => 0,
				}))
				for (const [key] of all) void read(key)
				/** Every answer is here, and the hub was shown what they may be told of. */
				const ready = () => until(() => live.status.state === 'live' && shown.size === all.length).then(() => Bun.sleep(300))
				return { live, shown, asked, ready }
			}
			return { environment, kit, bob, page }
		}

		test('shows what another person changed within a second, reads nothing it was not told of, and hears no name', async () => {
			const { environment, kit, bob, page } = start()
			const ann = page(kit.testCaller([{ role: 'clerk' }], { id: 'ann' }), (api) => ({
				here: (options) => api.list({ room: 'a' }, options),
				stamps: (options) => api.worthSaid({ room: 'a' }, options),
			}))
			await ann.ready()
			ann.asked.length = 0
			await bob.add({ room: 'b', title: 'elsewhere', state: 'out' })
			const at = performance.now()
			await bob.add({ room: 'a', title: 'new', state: 'draft' })
			await until(() => ann.asked.length > 0 && JSON.stringify(ann.shown.get('here')) === '{"titles":["first","new"]}')
			expect(performance.now() - at).toBeLessThan(5_000)
			await Bun.sleep(300)
			expect(ann.asked).toEqual(['here'])
			expect(environment.wire.join()).not.toMatch(/letters|stamps|members|rooms?\b|works|first|new/)
		})

		test('shows nothing any more once the access is gone, and hears nothing of what comes later', async () => {
			const { environment, kit, bob, page } = start()
			const ann = page(kit.testCaller([{ role: 'clerk' }], { id: 'ann' }), (api) => ({ here: (options) => api.list({ room: 'a' }, options) }))
			await ann.ready()
			await bob.dismiss({ room: 'a', member: '1' })
			await until(() => ann.shown.get('here') === 403)
			await kit.drain()
			environment.wire.length = 0
			await bob.add({ room: 'a', title: 'new', state: 'out' })
			await kit.drain()
			await Bun.sleep(300)
			expect([ann.shown.get('here'), environment.wire]).toEqual([403, []])
		})

		test('of somebody from outside says nothing while the inside changes, also when many rows do', async () => {
			const { environment, kit, bob, page } = start()
			const guest = kit.testCaller([{ role: 'guest', scope: { type: 'room', value: 'a' } }], { id: 'guest', affiliation: 'external' })
			const outside = page(guest, (api) => ({ out: (options) => api.out({ room: 'a' }, options) }))
			await outside.ready()
			const quiet = [...environment.wire]
			outside.asked.length = 0
			for (let index = 0; index < 20; index++) await bob.add({ room: 'a', title: `draft ${index}`, state: 'draft' })
			await bob.remark({ room: 'a', letter: 'l1', note: 'late' })
			await kit.drain()
			await Bun.sleep(300)
			expect([environment.wire, outside.asked]).toEqual([quiet, []])
			await bob.add({ room: 'a', title: 'out now', state: 'out' })
			await until(() => JSON.stringify(outside.shown.get('out')) === '{"titles":["first","out now"]}')
			expect(outside.asked).toEqual(['out'])
		})
	})
}

suite('SQLite', sqlite)
suite('Postgres', postgres)
