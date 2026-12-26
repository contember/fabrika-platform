// `FabrikaProvider` and `useLiveStatus` over a browser's WebSocket of the test's own: the mount's browser config decides
// how the page learns of changes, and an access that ended takes away what the page shows (ADR-0105).

import { mount, press, settle } from './dom'

import { createClient, type RpcFetch } from '@fabrika/app/client'
import { FabrikaProvider, useCaller, useLiveStatus, useQuery } from '@fabrika/app/react'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { act, type ReactNode, useState } from 'react'
import { LIVE_CLOSE } from '../../live/protocol'
import { contract } from './fixture'

const names = createClient(contract, 'api', { fetch: () => Promise.reject(new Error('the module client is never called')) })

class Socket extends EventTarget {
	static readonly OPEN = 1
	static opened: Socket[] = []
	readyState = 1
	readonly sent: string[] = []
	readonly url: string

	constructor(url: string | URL) {
		super()
		this.url = String(url)
		Socket.opened.push(this)
	}

	send(text: string): void {
		this.sent.push(text)
	}

	close(): void {
		this.readyState = 3
	}

	async says(frame: Record<string, unknown>): Promise<void> {
		await act(async () => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) })))
		await settle()
	}

	async hello(): Promise<void> {
		await act(async () => this.dispatchEvent(new Event('open')))
		await this.says({ type: 'hello', v: 1, epoch: 'e', connection: 'c1', version: 'v1', cursor: 'x' })
	}

	async closes(code: number): Promise<void> {
		await act(async () => this.dispatchEvent(new CloseEvent('close', { code })))
		await settle()
	}
}

const real = globalThis.WebSocket
beforeEach(() => {
	Socket.opened = []
	Object.assign(globalThis, { WebSocket: Socket })
})
afterEach(() => {
	Object.assign(globalThis, { WebSocket: real })
})

/** An application whose note and answers a test changes, and the requests of its page. */
function application(live?: string) {
	const requests: string[] = []
	const state = { title: 'First', status: 200, renewal: 200 }
	const fetch: RpcFetch = async (input) => {
		const path = new URL(String(input), 'http://app.test').pathname
		requests.push(path)
		if (path === '/__fabrika-config.json') {
			return Response.json({ dsn: null, release: 'v1', environment: 'prod', ...(live === undefined ? {} : { live }) })
		}
		if (path === '/__fabrika/live/renew') return new Response(null, { status: state.renewal })
		if (state.status !== 200) {
			return Response.json({ error: { type: 'auth', message: 'Sign in', loginUrl: 'https://iam.test/login' } }, { status: state.status })
		}
		if (path === '/__fabrika-me.json') {
			return Response.json({ label: 'Ann', email: 'ann@example.com', actions: { app: [], scopes: [] } })
		}
		return Response.json({ result: { items: [{ id: 'n1', title: state.title, version: 1 }], total: 1 } })
	}
	return { requests, state, fetch }
}

let renders = 0
function Notes(): ReactNode {
	const [limit, setLimit] = useState(1)
	const notes = useQuery(names.notes.window, { workspaceId: 'w1', limit, offset: 0 }, { keepPrevious: true })
	const caller = useCaller()
	renders++
	return (
		<button type="button" onClick={() => setLimit(limit + 1)}>
			{notes.status === 'error' ? notes.error.kind : `${notes.status}: ${notes.data?.items[0]?.title ?? 'nothing'} for ${caller?.label ?? 'nobody'}`}
		</button>
	)
}

function Bar(): ReactNode {
	const { state, connection, newVersion } = useLiveStatus()
	return <p>{`${state} ${connection ?? '-'}${newVersion ? ' new' : ''}`}</p>
}

const open = async (fetch: RpcFetch, props: { readonly live?: boolean; readonly reportErrors?: boolean } = {}) => {
	const page = await mount(
		<FabrikaProvider clients={[createClient(contract, 'api', { fetch })]} fetch={fetch} {...props}>
			<Notes />
			<Bar />
		</FabrikaProvider>,
	)
	await settle()
	return { ...page, notes: () => page.container.querySelector('button'), bar: () => page.container.querySelector('p')?.textContent }
}

const comesBack = async (): Promise<void> => {
	await act(async () => window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true })))
	await settle()
}

describe('the provider and the live connection', () => {
	test('a mount that names it connects, and what a page shows is read again behind it when the page comes back', async () => {
		const { state, fetch } = application('socket')
		const page = await open(fetch)
		expect(Socket.opened.map(({ url }) => url)).toEqual(['ws://app.test/__fabrika/live/socket?v=1'])
		expect(page.bar()).toBe('connecting -')
		await Socket.opened[0]?.hello()
		expect([page.bar(), page.notes()?.textContent]).toEqual(['live c1', 'success: First for Ann'])
		renders = 0
		await comesBack()
		expect(renders).toBe(0)
		state.title = 'Second'
		await comesBack()
		expect(page.notes()?.textContent).toBe('success: Second for Ann')
		await page.unmount()
		expect(Socket.opened[0]?.readyState).toBe(3)
	})

	test('an access that ended takes everything away, the caller and what `keepPrevious` holds included', async () => {
		const { state, fetch } = application('socket')
		const page = await open(fetch)
		await Socket.opened[0]?.hello()
		await press(page.notes())
		expect(page.notes()?.textContent).toBe('success: First for Ann')
		// The next answers never come, so what is on the screen is only what the page kept.
		state.status = 401
		state.renewal = 401
		await Socket.opened[0]?.says({ type: 'renew' })
		expect([page.bar(), page.notes()?.textContent]).toEqual(['off -', 'unauthenticated'])
		expect(Socket.opened[0]?.readyState).toBe(3)
		await page.unmount()
	})

	test('closed by the application for another person’s sake, it shows nothing of before while it asks again', async () => {
		const world = application('socket')
		let hold = false
		const page = await open((input, init) => (hold ? new Promise(() => {}) : world.fetch(input, init)))
		await Socket.opened[0]?.hello()
		await press(page.notes())
		hold = true
		await Socket.opened[0]?.closes(LIVE_CLOSE.removed)
		expect(page.notes()?.textContent).toBe('loading: nothing for nobody')
		await page.unmount()
	})

	test('a caller that a failed read did not bring is asked for again with the next round', async () => {
		const world = application('socket')
		let broken = false
		const page = await open(async (input, init) => {
			if (broken && String(input).endsWith('/__fabrika-me.json')) return new Response(null, { status: 503 })
			return await world.fetch(input, init)
		})
		await Socket.opened[0]?.hello()
		broken = true
		await Socket.opened[0]?.says({ type: 'access' })
		expect(page.notes()?.textContent).toBe('success: First for nobody')
		broken = false
		await comesBack()
		expect(page.notes()?.textContent).toBe('success: First for Ann')
		await page.unmount()
	})

	test('a mount that names none, or a page that turned it off, connects nowhere and reads nothing by itself', async () => {
		const none = application()
		const page = await open(none.fetch)
		const before = none.requests.length
		await comesBack()
		expect([Socket.opened.length, page.bar(), none.requests.length]).toEqual([0, 'off -', before])
		await page.unmount()
		for (const props of [{ live: false }, { reportErrors: false }]) {
			const off = application('socket')
			const view = await open(off.fetch, props)
			expect([Socket.opened.length, view.bar()]).toEqual([0, 'off -'])
			await view.unmount()
		}
	})

	test('a page that reports no errors asks for it by name', async () => {
		const { requests, fetch } = application('poll')
		const page = await open(fetch, { reportErrors: false, live: true })
		expect([requests.filter((path) => path === '/__fabrika-config.json').length, Socket.opened.length, page.bar()]).toEqual([1, 0, 'polling -'])
		await page.unmount()
	})
})
