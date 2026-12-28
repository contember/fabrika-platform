// `connectLive` over a real hub and a real socket: a page with a store of its own, without React and `FabrikaProvider`.
// The browser is what `window` gives such a page and nothing else.

import { connectLive, type ConnectLiveOptions, type LiveStatus } from '@fabrika/app/client'
import { LIVE_RENEW_PATH, LIVE_SOCKET_PATH } from '@fabrika/auth-core'
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { join } from 'node:path'
import { BunLive, type LiveSocketData } from '../live/bun'
import { after, caller, cleaned, keys, until } from './fixtures/live-pages'

afterEach(cleaned)

/** An application served under `/desk`: its notes are its own, and its page learns of changes the way `way` says. */
function application(way?: 'socket' | 'poll') {
	const live = new BunLive({ keys, release: 'v1', channel: null })
	const asked: string[] = []
	const state = { notes: ['first'], allowed: true }
	const server = Bun.serve<LiveSocketData>({
		hostname: '127.0.0.1',
		port: 0,
		async fetch(request) {
			const { pathname, searchParams } = new URL(request.url)
			asked.push(pathname)
			switch (pathname) {
				case '/desk/__fabrika-config.json':
					return Response.json({ dsn: null, release: 'v1', environment: 'test', ...(way === undefined ? {} : { live: way }) })
				case LIVE_SOCKET_PATH: {
					const response = await live.open(request, caller('ada'), searchParams.get('v'))
					return live.upgraded(request) ? undefined : response
				}
				case LIVE_RENEW_PATH:
					return new Response(null, { status: 404 })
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
	return { live, asked, state, origin, fetch: (input: RequestInfo | URL, init?: RequestInit) => fetch(new URL(String(input), origin), init) }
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
