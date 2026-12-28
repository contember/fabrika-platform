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
		const seen = { changes: 0, hide: () => {} }
		seen.hide = entry.subscribe(() => seen.changes++)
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

	test('of what was asked for and never answered asks anew, and the answer that comes after all is dropped', async () => {
		for (const kind of ['query', 'pages'] as const) {
			const { asked, state, store, target, show } = world()
			const [slow, next] = [later(), later()]
			const entry = kind === 'query' ? store.query(target('api.get'), undefined) : store.pages(target('api.list'), undefined, 1)
			show(entry)
			state.answer = slow.ask
			void entry.load()
			// Whoever says that it is due knows for how long it has been under way.
			state.answer = next.ask
			const read = store.refresh(false, () => true)
			next.give({ items: ['new'], next: null })
			expect([await read, asked.splice(0).length]).toEqual([true, 2])
			slow.give({ items: ['old'], next: null })
			await Bun.sleep(0)
			expect(entry.snapshot).toMatchObject({ status: 'success', fetching: false })
			expect(JSON.stringify(entry.snapshot)).toContain('new')
			expect(JSON.stringify(entry.snapshot)).not.toContain('old')
		}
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

describe('an entry that a view holds and does not show yet', () => {
	test('is read again when it is shown, once the store let go of it, and from then on with all others', async () => {
		const { asked, state, store, target, show } = world()
		const entry = store.query(target('api.get'), undefined)
		await entry.load()
		await store.refresh(false)
		state.answer = () => ({ n: 2 })
		show(entry)
		await Bun.sleep(0)
		expect([asked.length, entry.snapshot.data]).toEqual([2, { n: 2 }])
		state.answer = () => ({ n: 3 })
		await store.refresh(false)
		expect(entry.snapshot.data).toEqual({ n: 3 })
		store.wipe()
		expect(entry.snapshot.data).toBeUndefined()
	})

	test('shows nothing from before a wipe, not even what was under way', async () => {
		for (const wiped of ['let go before', 'let go by it'] as const) {
			const { state, store, target, show } = world()
			const [entry, late] = [store.query(target('api.get'), 1), store.query(target('api.get'), 2)]
			await entry.load()
			const answers = later()
			state.answer = answers.ask
			void late.load()
			if (wiped === 'let go before') await store.refresh(false)
			store.wipe()
			expect([entry.snapshot.data, late.snapshot.fetching]).toEqual([undefined, false])
			// A view loads what is empty.
			for (const each of [entry, late]) {
				show(each)
				void each.load()
			}
			expect([entry.snapshot.data, late.snapshot.data]).toEqual([undefined, undefined])
			answers.give({ n: 'before' })
			await Bun.sleep(0)
			expect(late.snapshot.data).toBeUndefined()
			for (let answer = 0; answer < 2; answer++) answers.give({ n: 'after' })
			await Bun.sleep(0)
			expect([entry.snapshot.data, late.snapshot.data]).toEqual([{ n: 'after' }, { n: 'after' }])
		}
	})

	test('stays empty where an answer to a request from before a wipe comes', async () => {
		const { state, store, target } = world()
		const entry = store.query(target('api.get'), 1)
		const answers = later()
		state.answer = answers.ask
		void entry.load()
		await store.refresh(false)
		store.wipe()
		answers.give({ n: 'before' })
		await Bun.sleep(0)
		expect(entry.snapshot.data).toBeUndefined()
	})

	test('loses the one answer that ended, and nothing else', async () => {
		const { store, target } = world()
		const [ended, other] = [store.query(target('api.get'), 1), store.query(target('api.get'), 2)]
		await Promise.all([ended.load(), other.load()])
		await store.refresh(false)
		store.drop(ended.key)
		expect([ended.snapshot.data, other.snapshot.data]).toEqual([undefined, { n: 1 }])
	})

	test('is kept beside the entry another view asked for meanwhile', async () => {
		const { state, store, target, show } = world()
		const held = store.query(target('api.get'), undefined)
		await held.load()
		await store.refresh(false)
		const other = store.query(target('api.get'), undefined)
		show(other)
		await other.load()
		show(held)
		await Bun.sleep(0)
		state.answer = () => ({ n: 2 })
		const keys: string[] = []
		await store.refresh(false, (key) => keys.push(key) > 0)
		expect([new Set(keys).size, held.snapshot.data, other.snapshot.data]).toEqual([2, { n: 2 }, { n: 2 }])
	})
})

test('a load that finds nobody signed in takes the data away, and one that failed otherwise leaves it', async () => {
	const { state, store, target, show } = world()
	state.answer = () => ({ items: ['a'], next: '1' })
	const [entry, list, more] = [store.query(target('api.get'), 1), store.pages(target('api.list'), 2, 1), store.pages(target('api.list'), 3, 1)]
	for (const each of [entry, list, more]) {
		show(each)
		await each.load()
	}
	const again = () => Promise.all([entry.load(), list.load(), more.loadMore()])
	state.answer = () => Promise.reject(refusal(502))
	await again()
	expect([entry.snapshot.data, list.snapshot.items, more.snapshot.items]).toEqual([{ items: ['a'], next: '1' }, ['a'], ['a']])
	state.answer = () => Promise.reject(refusal(401, 'auth'))
	await again()
	expect([entry.snapshot.data, list.snapshot.items, more.snapshot.items]).toEqual([undefined, [], []])
	expect([entry.snapshot.error?.kind, list.snapshot.error?.kind, more.snapshot.error?.kind]).toEqual(Array(3).fill('unauthenticated'))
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
