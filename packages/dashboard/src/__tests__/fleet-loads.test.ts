// Which loads of the Fleet page read the planes: IAM audits each read, so a filter, which changes the address alone,
// must not make one, and everything else must.

import { describe, expect, test } from 'bun:test'
import type { FleetData } from '../lib/fleet'
import { filterOf, type FleetFilter, FleetLoads } from '../lib/fleet-loads'

const ALL = filterOf({})
const UNUSED = filterOf({ flag: 'unused' })

/** Loads over reads that stay unanswered until `answer`, which gives each its number as `loadedAt`. */
function fleetLoads() {
	const running: ((data: FleetData) => void)[] = []
	const refused: (() => void)[] = []
	const loads = new FleetLoads(() =>
		new Promise((resolve, reject) => {
			running.push(resolve)
			refused.push(() => reject(new Error('down')))
		})
	)
	return {
		loads,
		reads: () => running.length,
		fail: (read: number) => refused[read - 1]?.(),
		answer: (read: number) =>
			running[read - 1]?.({
				platform: { release: '1.2.0', floor: '1.0' },
				orphanedSandboxHosts: [],
				rows: [],
				owners: new Map(),
				unavailable: [],
				loadedAt: read,
			}),
		/** What the page does for a filter: choose it, then navigate, which runs the loader. */
		filter: (filter: FleetFilter) => {
			loads.choose(filter)
			return loads.load(filter)
		},
	}
}

describe('the loads of the Fleet page', () => {
	test('a filter reads nothing and keeps the view; a refresh reads again and keeps it too', async () => {
		const { loads, reads, answer, filter } = fleetLoads()
		const first = loads.load(ALL)
		answer(1)
		const { view } = await first
		loads.open()

		const filtered = await filter(UNUSED)
		expect([reads(), filtered.fleet.loadedAt, filtered.view]).toEqual([1, 1, view])

		const refreshed = loads.load(UNUSED)
		expect(reads()).toBe(2)
		answer(2)
		expect(await refreshed).toMatchObject({ fleet: { loadedAt: 2 }, view })
	})

	test('a filter chosen while a refresh runs waits for its answer instead of keeping the old one', async () => {
		const { loads, reads, answer, filter } = fleetLoads()
		void loads.load(ALL)
		answer(1)
		loads.open()
		void loads.load(ALL)
		const filtered = filter(UNUSED)
		expect(reads()).toBe(2)
		answer(2)
		expect((await filtered).fleet.loadedAt).toBe(2)
	})

	test('after a refresh that failed, a filter of the page that stayed open is answered by the data it still shows', async () => {
		const { loads, reads, answer, fail, filter } = fleetLoads()
		const first = loads.load(ALL)
		answer(1)
		await first
		loads.open()
		const refreshed = loads.load(ALL)
		fail(2)
		await expect(refreshed).rejects.toThrow('down')
		expect((await filter(UNUSED)).fleet.loadedAt).toBe(1)
		expect(reads()).toBe(2)
	})

	test('a filter chosen while a refresh runs that then fails is answered by the data the page shows', async () => {
		const { loads, answer, fail, filter } = fleetLoads()
		const first = loads.load(ALL)
		answer(1)
		await first
		loads.open()
		const refreshed = loads.load(ALL)
		const filtered = filter(UNUSED)
		fail(2)
		await expect(refreshed).rejects.toThrow('down')
		expect((await filtered).fleet.loadedAt).toBe(1)
		expect((await filter(ALL)).fleet.loadedAt).toBe(1)
	})

	test('an address the page did not choose reads, and starts the view over from it', async () => {
		const { loads, reads, answer, filter } = fleetLoads()
		const first = loads.load(ALL)
		answer(1)
		const { view } = await first
		loads.open()
		await filter(UNUSED)
		const linked = loads.load(ALL)
		expect(reads()).toBe(2)
		answer(2)
		expect((await linked).view).not.toBe(view)
	})

	test('nothing outlives the page: a filter whose navigation never came is forgotten when it closes', () => {
		const { loads, reads, answer } = fleetLoads()
		void loads.load(ALL)
		answer(1)
		const close = loads.open()
		loads.choose(UNUSED)
		close()
		// Opened again without the filter, then by a link to it: both read.
		void loads.load(ALL)
		expect(reads()).toBe(2)
		loads.open()
		void loads.load(UNUSED)
		expect(reads()).toBe(3)
	})
})

test('an address names its filter, and an unknown flag filters nothing', () => {
	expect(filterOf({ flag: 'unused', q: 'crm' })).toEqual({ flag: 'unused', query: 'crm' })
	expect(filterOf({ flag: 'retired' })).toEqual({ flag: null, query: '' })
})
