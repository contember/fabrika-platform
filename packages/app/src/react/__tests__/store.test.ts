// The provider's cache when the page learns of changes by itself (ADR-0105): a read behind the view changes what is
// shown only when the answer changed, and a wipe leaves nothing of what a person saw before.

import { describe, expect, test } from 'bun:test'
import { RpcError } from '../../client/transport'
import { toFabrikaError } from '../errors'
import { type PagesEntry, type QueryEntry, QueryStore } from '../store'

const refusal = (httpStatus: number, type = 'other') => new RpcError({ type, message: `answered ${httpStatus}`, httpStatus })

/** A store over `answer`, which a test sets, and the inputs it was asked with. */
function world() {
	const asked: unknown[] = []
	const state: { answer: (input: unknown) => unknown } = { answer: () => ({ n: 1 }) }
	const store = new QueryStore(toFabrikaError)
	const target = (id: string) => ({
		id,
		run: async (input: unknown) => {
			asked.push(input)
			return state.answer(input)
		},
	})
	/** Shows `entry`, and counts how often what it shows changed. */
	const show = (entry: QueryEntry | PagesEntry) => {
		const seen = { changes: 0, hide: entry.subscribe(() => seen.changes++) }
		return seen
	}
	return { asked, state, store, target, show }
}

/** An answer that a test gives when it wants to. */
function later() {
	const waiting: ((value: unknown) => void)[] = []
	return { ask: () => new Promise((resolve) => waiting.push(resolve)), give: (value: unknown) => waiting.shift()?.(value) }
}

describe('a read behind the view', () => {
	test('changes nothing while the answer is the same, and shows a new one without a loading state', async () => {
		const { state, store, target, show } = world()
		const entry = store.query(target('api.get'), { id: 'a' })
		const seen = show(entry)
		await entry.load()
		const before = entry.snapshot
		seen.changes = 0
		state.answer = () => ({ n: 1 })
		expect(await store.refresh(false)).toBe(true)
		expect([seen.changes, entry.snapshot === before]).toEqual([0, true])
		state.answer = () => ({ n: 2 })
		expect(await store.refresh(false)).toBe(true)
		expect(seen.changes).toBe(1)
		expect(entry.snapshot).toEqual({ status: 'success', data: { n: 2 }, error: null, fetching: false })
	})

	test('a refusal takes the data away; no answer, too many requests and a server in trouble leave it and say so', async () => {
		const { state, store, target, show } = world()
		const entry = store.query(target('api.get'), undefined)
		show(entry)
		await entry.load()
		for (const status of [0, 429, 500, 503]) {
			state.answer = () => Promise.reject(refusal(status))
			expect(await store.refresh(false)).toBe(false)
			expect(entry.snapshot).toMatchObject({ status: 'success', data: { n: 1 } })
		}
		state.answer = () => Promise.reject(refusal(403, 'forbidden'))
		expect(await store.refresh(false)).toBe(true)
		expect(entry.snapshot).toMatchObject({ status: 'error', data: undefined, error: { kind: 'forbidden' } })
	})

	test('a refusal of anything but the person leaves what the page shows, beside it', async () => {
		const { state, store, target, show } = world()
		const entry = store.query(target('api.get'), undefined)
		const list = store.pages(target('api.list'), {}, 1)
		state.answer = () => ({ items: ['a'], next: null })
		for (const shown of [entry, list]) {
			show(shown)
			await shown.load()
		}
		// A deploy may take another input, or answer in a form this page does not read.
		for (const [status, type, kind] of [[400, 'validation', 'validation'], [409, 'conflict', 'conflict'], [422, 'other', 'other']] as const) {
			state.answer = () => Promise.reject(refusal(status, type))
			expect(await store.refresh(false)).toBe(false)
			expect(entry.snapshot).toMatchObject({ status: 'error', data: { items: ['a'] }, error: { kind } })
			expect(list.snapshot).toMatchObject({ status: 'error', items: ['a'], error: { kind } })
		}
		state.answer = () => Promise.reject(refusal(404, 'not-found'))
		expect(await store.refresh(false)).toBe(true)
		expect([entry.snapshot.data, list.snapshot.items]).toEqual([undefined, []])
	})

	test('what waits for a sign-in is read only when it is asked for again', async () => {
		const { asked, state, store, target, show } = world()
		const entry = store.query(target('api.get'), undefined)
		show(entry)
		state.answer = () => Promise.reject(refusal(401, 'auth'))
		await entry.load()
		expect([await store.refresh(false), asked.length]).toEqual([true, 1])
		state.answer = () => ({ n: 1 })
		expect([await store.refresh(true), asked.length, entry.snapshot.status]).toEqual([true, 2, 'success'])
	})

	test('gives way to a load that a person started, before or after it', async () => {
		const { state, store, target, show } = world()
		const entry = store.query(target('api.get'), undefined)
		show(entry)
		await entry.load()
		const answers = later()
		state.answer = answers.ask
		const behind = store.refresh(false)
		const mine = entry.load()
		// Beside a load under way it asks for nothing.
		expect(await store.refresh(false)).toBe(false)
		answers.give({ n: 'old' })
		expect(await behind).toBe(false)
		answers.give({ n: 'new' })
		await mine
		expect(entry.snapshot).toMatchObject({ data: { n: 'new' }, fetching: false })
	})

	test('forgets what no view shows, so its next view loads', async () => {
		const { asked, store, target, show } = world()
		const entry = store.query(target('api.get'), undefined)
		const seen = show(entry)
		await entry.load()
		seen.hide()
		expect([await store.refresh(false), asked.length]).toEqual([true, 1])
		expect(store.query(target('api.get'), undefined).snapshot.status).toBe('loading')
	})
})

describe('a cursor list', () => {
	const page = (input: unknown) => {
		const after = typeof input === 'object' && input !== null && 'after' in input ? input.after : null
		return after === null ? { items: ['a'], next: '1' } : after === '1' ? { items: ['b'], next: '2' } : { items: ['c'], next: null }
	}

	test('is read as far as it was loaded, and a refusal takes the rows away', async () => {
		const { asked, state, store, target, show } = world()
		state.answer = page
		const list = store.pages(target('api.list'), {}, 1)
		const seen = show(list)
		await list.load()
		await list.loadMore()
		asked.length = 0
		seen.changes = 0
		expect(await store.refresh(false)).toBe(true)
		expect([asked, seen.changes, list.snapshot.items]).toEqual([[{}, { after: '1' }], 0, ['a', 'b']])
		state.answer = () => Promise.reject(refusal(502))
		expect([await store.refresh(false), list.snapshot.items]).toEqual([false, ['a', 'b']])
		state.answer = () => Promise.reject(refusal(403, 'forbidden'))
		expect([await store.refresh(false), list.snapshot.items, list.snapshot.next]).toEqual([true, [], null])
	})

	test('a next page that a person asked for wins over the read behind the view', async () => {
		const { state, store, target, show } = world()
		state.answer = page
		const list = store.pages(target('api.list'), {}, 1)
		show(list)
		await list.load()
		const answers = later()
		state.answer = answers.ask
		const behind = store.refresh(false)
		const more = list.loadMore()
		answers.give({ items: ['z'], next: null })
		answers.give({ items: ['b'], next: '2' })
		await more
		expect([await behind, list.snapshot.items]).toEqual([false, ['a', 'b']])
	})
})

describe('a wipe', () => {
	test('takes everything at once, reads again what a view shows, and forgets the rest', async () => {
		const { asked, state, store, target, show } = world()
		const shown = store.query(target('api.get'), { id: 'shown' })
		const hidden = store.query(target('api.get'), { id: 'hidden' })
		const list = store.pages(target('api.list'), {}, 1)
		show(shown)
		show(list)
		state.answer = () => ({ items: ['a'], next: null })
		await Promise.all([shown.load(), hidden.load(), list.load()])
		asked.length = 0
		state.answer = () => Promise.reject(refusal(401, 'auth'))
		store.wipe()
		expect([shown.snapshot.data, list.snapshot.items]).toEqual([undefined, []])
		await Bun.sleep(0)
		expect(asked).toEqual([{ id: 'shown' }, {}])
		expect([shown.snapshot.error?.kind, list.snapshot.error?.kind]).toEqual(['unauthenticated', 'unauthenticated'])
		expect(store.query(target('api.get'), { id: 'hidden' }).snapshot.status).toBe('loading')
	})

	test('an answer that was under way does not bring back what the wipe took', async () => {
		const { state, store, target, show } = world()
		const entry = store.query(target('api.get'), undefined)
		show(entry)
		await entry.load()
		const answers = later()
		state.answer = answers.ask
		const behind = store.refresh(false)
		store.wipe()
		answers.give({ n: 'before' })
		expect([await behind, entry.snapshot.data]).toEqual([false, undefined])
		answers.give({ n: 'after' })
		await Bun.sleep(0)
		expect(entry.snapshot.data).toEqual({ n: 'after' })
	})
})
