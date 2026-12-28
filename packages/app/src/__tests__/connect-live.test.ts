// `connectLive` over a real hub and a real socket: a page with a store of its own, without React and `FabrikaProvider`.
// The browser is what `window` gives such a page and nothing else.

import { connectLive, type ConnectLiveOptions, createClient, type LiveStatus } from '@fabrika/app/client'
import { defineContract } from '@fabrika/app/contract'
import { LIVE_RENEW_PATH, LIVE_SOCKET_PATH } from '@fabrika/auth-core'
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { join } from 'node:path'
import { z } from 'zod/v4'
import { PagePerson } from '../client/caller'
import { BunLive, type LiveSocketData } from '../live/bun'
import { LIVE_CONNECTION_HEADER } from '../live/protocol'
import { after, caller, cleaned, grantOf, keys, until } from './fixtures/live-pages'

afterEach(cleaned)

const Notes = z.array(z.string())
const contract = defineContract({
	app: 'notes',
	dimensions: {},
	actions: { 'notes.read': 'Read notes' },
	roles: { reader: { grants: ['notes.read'] } },
}, (c) => ({
	api: c.rpc('/api', { callers: ['human'] }, {
		notes: {
			list: c.query({ output: Notes, access: { action: 'notes.read', app: true } }),
			add: c.mutation({ input: z.strictObject({ note: z.string() }), output: Notes, access: { action: 'notes.read', app: true } }),
		},
	}),
}))

/** An application served under `/desk`: its notes are its own, and its page learns of changes the way `way` says. */
function application(way?: 'socket' | 'poll') {
	const live = new BunLive({ keys, release: 'v1', channel: null })
	const asked: string[] = []
	const state = { notes: ['first'], allowed: true, person: 'ada' }
	/** What each call of the typed client said of the page's connection. */
	const named: [string, string | null][] = []
	const change = async (origin: string | null, ...notes: readonly string[]): Promise<void> => {
		state.notes.push(...notes)
		await live.publish({ ids: [crypto.randomUUID()], topics: keys.published(['notes@*']), at: Date.now(), origin })
	}
	const server = Bun.serve<LiveSocketData>({
		hostname: '127.0.0.1',
		port: 0,
		async fetch(request) {
			const { pathname, searchParams } = new URL(request.url)
			asked.push(pathname)
			switch (pathname) {
				case '/desk/__fabrika-config.json':
					return Response.json({ dsn: null, release: 'v1', environment: 'test', ...(way === undefined ? {} : { live: way }) })
				case '/desk/__fabrika-me.json':
					if (state.person === '') return new Response(null, { status: 401 })
					return Response.json({ label: state.person, email: `${state.person}@example.com`, actions: { app: [], scopes: [] } })
				case LIVE_SOCKET_PATH: {
					const response = await live.open(request, caller(state.person), searchParams.get('v'))
					return live.upgraded(request) ? undefined : response
				}
				case LIVE_RENEW_PATH:
					return new Response(null, { status: 404 })
				case '/api/notes.add':
				case '/api/notes.list': {
					const connection = request.headers.get(LIVE_CONNECTION_HEADER)
					named.push([pathname, connection])
					if (pathname === '/api/notes.add') {
						await change(connection, z.object({ note: z.string() }).parse(await request.json()).note)
						return Response.json({ result: state.notes })
					}
					const grant = grantOf('ada', ['notes@*'])
					return Response.json({ result: state.notes, ...(connection === null ? {} : { live: { grant, for: 60_000 } }) })
				}
				default:
					return state.allowed ? Response.json(state.notes) : new Response(null, { status: 403 })
			}
		},
		websocket: live.websocket,
	})
	live.serve(server)
	after(() => server.stop(true))
	after(() => live.stop())
	const origin = `http://127.0.0.1:${server.port}`
	return {
		live,
		asked,
		state,
		named,
		change,
		origin,
		fetch: (input: RequestInfo | URL, init?: RequestInit) => fetch(new URL(String(input), origin), init),
	}
}

/** What a browser gives a page, as far as a connection looks at it. */
function browser(href: string) {
	const document = Object.assign(new EventTarget(), { visibilityState: 'visible' })
	const page = Object.assign(new EventTarget(), { document, location: { href }, navigator: { onLine: true } })
	Reflect.set(globalThis, 'window', page)
	after(() => Reflect.deleteProperty(globalThis, 'window'))
	return {
		/** The person looks at another tab and comes back. */
		returns() {
			for (const visibility of ['hidden', 'visible']) {
				document.visibilityState = visibility
				document.dispatchEvent(new Event('visibilitychange'))
			}
		},
	}
}

/** A page that keeps what it read in a field. */
function page(app: ReturnType<typeof application>, more: Partial<ConnectLiveOptions> = {}) {
	const store: { notes: unknown; wipes: number; again: boolean[] } = { notes: null, wipes: 0, again: [] }
	const statuses: LiveStatus[] = []
	const live = connectLive({
		spa: '/desk',
		fetch: app.fetch,
		async refresh(again) {
			store.again.push(again)
			const answer = await app.fetch('/notes')
			store.notes = answer.ok ? await answer.json() : null
			return true
		},
		wipe() {
			store.wipes++
			store.notes = null
		},
		...more,
	})
	after(live.stop)
	const unsubscribe = live.subscribe(() => statuses.push(live.status))
	return { store, statuses, live, unsubscribe }
}

const OFF: LiveStatus = { state: 'off', syncedAt: null, newVersion: false, connection: null }

describe('whose a page is', () => {
	const [ann, bob] = ['Ann', 'Bob'].map((label) => ({ label, email: `${label}@example.com`, actions: { app: [], scopes: [] } }))

	test('is another person’s only where somebody else had it', () => {
		const person = new PagePerson()
		expect(person.asks()(ann)).toBe('another')
		person.begins()(ann)
		expect([person.asks()(undefined), person.asks()(ann), person.asks()(bob), person.asks()(null)]).toEqual([null, 'same', 'another', 'another'])
		person.begins()(null)
		expect([person.asks()(null), person.asks()(bob), person.asks()(bob)]).toEqual(['same', 'signed in', 'same'])
	})

	test('is not learned from a document asked for before the page was emptied', () => {
		const person = new PagePerson()
		const [begun, asked] = [person.begins(), person.asks()]
		person.begins()(bob)
		begun(ann)
		expect([asked(ann), person.asks()(bob)]).toEqual([null, 'same'])
	})
})

describe('connectLive', () => {
	test('connects, reads again when the person comes back, and drops everything when their access ends', async () => {
		const app = application('socket')
		const tab = browser(`${app.origin}/desk/notes`)
		const { live, store, statuses } = page(app)
		expect(live.status).toEqual(OFF)
		await until(() => live.status.state === 'live')
		expect(live.status.connection).toBeString()
		expect(statuses.map(({ state }) => state)).toEqual(['connecting', 'live'])

		tab.returns()
		await until(() => live.status.syncedAt !== null)
		expect(store).toEqual({ notes: ['first'], wipes: 0, again: [true] })

		await app.live.remove([{ principal: 'ada' }], Date.now())
		await until(() => live.status.connection === null)
		expect(store).toEqual({ notes: null, wipes: 1, again: [true] })
		expect(live.status.state).toBe('connecting')
	})

	test('drops everything before it reads when the page comes back as another person’s', async () => {
		const app = application('socket')
		browser(`${app.origin}/desk/notes`)
		const log: string[] = []
		const { live } = page(app, {
			refresh: async () => log.push('read') > 0,
			wipe: () => void log.push('wipe'),
		})
		await until(() => live.status.state === 'live' && app.asked.includes('/desk/__fabrika-me.json'))
		await Bun.sleep(50)
		const restored = Object.assign(new Event('pageshow'), { persisted: true })
		window.dispatchEvent(restored)
		await until(() => log.length === 1)
		app.state.person = 'bob'
		window.dispatchEvent(restored)
		await until(() => log.length === 3)
		expect(log).toEqual(['read', 'wipe', 'read'])
		// And the one after them, which takes to know whose it was since the wipe.
		await Bun.sleep(50)
		app.state.person = 'carl'
		window.dispatchEvent(restored)
		await until(() => log.length === 5)
		expect(log.slice(3)).toEqual(['wipe', 'read'])
	})

	test('empties the page once for each person, and for nobody too', async () => {
		const app = application('socket')
		browser(`${app.origin}/desk/notes`)
		const log: string[] = []
		const { live } = page(app, {
			refresh: async () => log.push('read') > 0,
			wipe: () => void log.push('wipe'),
		})
		await until(() => live.status.state === 'live')
		await Bun.sleep(50)
		for (const person of ['bob', 'bob', '', '', 'carl']) {
			app.state.person = person
			const count = log.length
			window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
			await until(() => log.slice(count).includes('read'))
			await Bun.sleep(50)
		}
		expect(log).toEqual(['wipe', 'read', 'read', 'wipe', 'read', 'read', 'read'])
	})

	test('takes a person for another where it could not learn whose the page was', async () => {
		const app = application('socket')
		browser(`${app.origin}/desk/notes`)
		const log: string[] = []
		let down = true
		const { live } = page(app, {
			fetch: (input, init) => down && String(input).endsWith('me.json') ? Promise.reject(new TypeError('no answer')) : app.fetch(input, init),
			refresh: async () => log.push('read') > 0,
			wipe: () => void log.push('wipe'),
		})
		await until(() => live.status.state === 'live')
		down = false
		window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
		await until(() => log.length === 2)
		expect(log).toEqual(['wipe', 'read'])
	})

	test('drops everything once where the store has no `drop`, however many answers end together', async () => {
		const app = application('socket')
		browser(`${app.origin}/desk/notes`)
		const { live, store } = page(app)
		await until(() => live.status.state === 'live')
		const endsAt = Date.now() + 300
		for (let key = 0; key < 10; key++) {
			live.reading(`${key}`).live?.().answered({ live: { grant: grantOf('ada', ['notes@*']), for: endsAt - Date.now(), ends: true } })
		}
		await Bun.sleep(600)
		expect(store.wipes).toBe(1)
	})

	test('says which of its keys changed, and nothing of what its own write is read after anyway', async () => {
		const app = application('socket')
		browser(`${app.origin}/desk/notes`)
		const client = createClient(contract, 'api', { fetch: app.fetch })
		const store = new Map<string, readonly string[] | null>()
		const read = async (key: string): Promise<void> => void store.set(key, await client.notes.list(undefined, live.reading(key)))
		const dues: string[][] = []
		const { live } = page(app, {
			async refresh(_again, due) {
				const keys = [...store.keys(), 'elsewhere'].filter(due)
				dues.push(keys)
				await Promise.all(keys.filter((key) => store.has(key)).map(read))
				return true
			},
		})
		// Before anything is known of the hub.
		await read('notes')
		expect(app.named).toEqual([['/api/notes.list', '-']])
		await until(() => live.status.state === 'live')
		await Bun.sleep(200)
		await app.change(null, 'second')
		await until(() => store.get('notes')?.length === 2)
		expect(dues).toEqual([['notes']])
		await Bun.sleep(1_100)
		// Its own write, which it reads after as every store does.
		await client.notes.add({ note: 'third' }, live.writing())
		await read('notes')
		await Bun.sleep(300)
		expect([dues.length, store.get('notes')]).toEqual([1, ['first', 'second', 'third']])
		const connection = live.status.connection
		expect(app.named.slice(1)).toEqual([['/api/notes.list', connection], ['/api/notes.add', connection], ['/api/notes.list', connection]])
		// Without the options, a call is what it was.
		await client.notes.list()
		expect(app.named.at(-1)).toEqual(['/api/notes.list', null])
	})

	test('ends its connection when it is stopped, and leaves what the page shows', async () => {
		const app = application('socket')
		const tab = browser(`${app.origin}/desk/notes`)
		const { live, store, statuses, unsubscribe } = page(app)
		await until(() => live.status.state === 'live')
		tab.returns()
		await until(() => store.notes !== null)
		const connection = live.status.connection ?? ''
		expect(await app.live.renew(connection, caller('ada'))).toBe(true)
		live.stop()
		expect([live.status, statuses.at(-1)]).toEqual([OFF, OFF])
		await until(async () => !await app.live.renew(connection, caller('ada')))
		const told = statuses.length
		unsubscribe()
		live.stop()
		tab.returns()
		await Bun.sleep(50)
		expect([store.notes, store.wipes, store.again, statuses.length]).toEqual([['first'], 0, [true], told])
	})

	test('goes on when the page fails to read or to drop', async () => {
		const app = application('socket')
		const tab = browser(`${app.origin}/desk/notes`)
		const reported = spyOn(globalThis, 'reportError').mockImplementation(() => {})
		after(() => reported.mockRestore())
		const mistake = new Error('the store is broken')
		let reads = 0
		const { live } = page(app, {
			refresh: () => ++reads === 1 ? Promise.reject(mistake) : Promise.resolve(true),
			wipe() {
				throw mistake
			},
		})
		await until(() => live.status.state === 'live')
		tab.returns()
		await until(() => reads > 0)
		await Bun.sleep(5)
		expect([reads, live.status.syncedAt]).toEqual([1, null])
		tab.returns()
		await until(() => live.status.syncedAt !== null)
		expect([reads, reported.mock.calls]).toEqual([2, []])
		await app.live.remove([{ principal: 'ada' }], Date.now())
		await until(() => live.status.state === 'connecting')
		expect(reported.mock.calls).toEqual([[mistake]])
	})

	test('does nothing for a mount without realtime, and outside a browser', async () => {
		const app = application()
		const outside = page(app)
		await Bun.sleep(50)
		expect([outside.live.status, app.asked]).toEqual([OFF, []])
		const tab = browser(`${app.origin}/desk/notes`)
		const { live, store, statuses } = page(app)
		await until(() => app.asked.length > 0)
		await Bun.sleep(50)
		tab.returns()
		expect([live.status, statuses, store.again, app.asked]).toEqual([OFF, [], [], ['/desk/__fabrika-config.json']])
	})

	test('comes without React', async () => {
		const built = await Bun.build({
			entrypoints: [join(import.meta.dir, '..', 'client', 'index.ts')],
			target: 'browser',
			metafile: true,
		})
		const modules = Object.keys(built.metafile?.inputs ?? {})
		expect(modules.some((path) => path.endsWith('client/connect-live.ts'))).toBe(true)
		expect(modules.filter((path) => /node_modules\/react|src\/react\//.test(path))).toEqual([])
	})
})
