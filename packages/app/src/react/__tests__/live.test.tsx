// `FabrikaProvider` and `useLiveStatus` over a browser's WebSocket of the test's own: the mount's browser config decides
// how the page learns of changes, and an access that ended takes away what the page shows (ADR-0105).

import { mount, press, settle } from './dom'

import { createClient, type RpcFetch } from '@fabrika/app/client'
import { FabrikaProvider, useCaller, useLiveStatus, useMutation, useQuery } from '@fabrika/app/react'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { act, Activity, type ReactNode, useState } from 'react'
import { keys } from '../../__tests__/fixtures/live-pages'
import { PagePerson } from '../../client/caller'
import { LIVE_CLOSE, LIVE_CONNECTION_HEADER } from '../../live/protocol'
import { CallerSource } from '../provider'
import { contract, liveContract } from './fixture'

const names = createClient(contract, 'api', { fetch: () => Promise.reject(new Error('the module client is never called')) })

const CONNECTION = 'c'.repeat(22)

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
		await this.says({ type: 'hello', v: 1, epoch: 'e', connection: CONNECTION, version: 'v1', cursor: 'x' })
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
	const state = { title: 'First', status: 200, renewal: 200, grantMs: 60_000, ends: false, person: 'Ann' }
	/** What each call said of the page's connection. */
	const named: [string, string | null][] = []
	const fetch: RpcFetch = async (input, init) => {
		const path = new URL(String(input), 'http://app.test').pathname
		requests.push(path)
		const connection = new Headers(init?.headers).get(LIVE_CONNECTION_HEADER)
		if (path.startsWith('/api/')) named.push([path.replace('/api/', ''), connection])
		if (path === '/__fabrika-config.json') {
			return Response.json({ dsn: null, release: 'v1', environment: 'prod', ...(live === undefined ? {} : { live }) })
		}
		if (path === '/__fabrika/live/renew') return new Response(null, { status: state.renewal })
		if (state.status !== 200) {
			return Response.json({ error: { type: 'auth', message: 'Sign in', loginUrl: 'https://iam.test/login' } }, { status: state.status })
		}
		if (path === '/__fabrika-me.json') {
			return Response.json({ label: state.person, email: `${state.person}@example.com`, actions: { app: [], scopes: [] } })
		}
		if (path === '/api/notes.create') return Response.json({ result: { id: 'n2', title: 'New', version: 1 } })
		const [startedAt, until] = [Date.now(), Date.now() + state.grantMs]
		const grant = keys.sign({ principal: state.person, external: false, startedAt, until, topics: keys.topics(['notes@workspace/w1']) })
		const ticket = { grant, for: state.grantMs, ...(state.ends ? { ends: true } : {}) }
		return Response.json({
			result: { items: [{ id: 'n1', title: state.title, version: 1 }], total: 1 },
			...(connection === null || state.grantMs === 0 ? {} : { live: ticket }),
		})
	}
	return { requests, state, fetch, named, reads: () => named.filter(([path]) => path === 'notes.window').length }
}

const NOTHING: readonly [] = []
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

function Add(): ReactNode {
	const create = useMutation(names.notes.create, { invalidates: [] })
	return <button type="button" className="add" onClick={() => void create.mutate({ workspaceId: 'w1', title: 'New' })}>Add</button>
}

/** Lets the page's own timers run for `ms`. */
const pass = async (ms: number): Promise<void> => {
	await act(async () => await Bun.sleep(ms))
	await settle()
}

function Bar(): ReactNode {
	const { state, connection, newVersion } = useLiveStatus()
	return <p>{`${state} ${connection ?? '-'}${newVersion ? ' new' : ''}`}</p>
}

const open = async (fetch: RpcFetch, props: { readonly live?: boolean; readonly reportErrors?: boolean } = {}) => {
	const page = await mount(
		<FabrikaProvider clients={[createClient(props.live === undefined ? liveContract : contract, 'api', { fetch })]} fetch={fetch} {...props}>
			<Notes />
			<Bar />
			<Add />
		</FabrikaProvider>,
	)
	await settle()
	return { ...page, notes: () => page.container.querySelector('button'), bar: () => page.container.querySelector('p')?.textContent }
}

const comesBack = async (): Promise<void> => {
	await act(async () => window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true })))
	await settle()
}

test('a caller document that comes after a later one says nothing any more', async () => {
	const answers: ((action: string) => void)[] = []
	const caller = new CallerSource(
		'/__fabrika-me.json',
		() =>
			new Promise((resolve) =>
				answers.push((action) => resolve(Response.json({ label: 'Ann', email: 'ann@example.com', actions: { app: [action], scopes: [] } })))
			),
	)
	const allowed = () => caller.state.status === 'ready' ? caller.state.caller.actions.app : null
	caller.start()
	answers[0]?.('first')
	await settle()
	const asked = [caller.whose(), caller.whose()]
	answers[2]?.('third')
	expect(await asked[1]).toBe('same')
	answers[1]?.('second')
	expect([await asked[0], allowed()]).toEqual(['same', ['third']])
})

test('the first read of the caller document names no signal, and the ones after it do', async () => {
	const signals: boolean[] = []
	const caller = new CallerSource('/__fabrika-me.json', async (_input, init) => {
		signals.push(init?.signal != null)
		return Response.json({ label: 'Ann', email: 'ann@example.com', actions: { app: [], scopes: [] } })
	})
	caller.start()
	await settle()
	await caller.whose()
	caller.wipe()
	await settle()
	expect(signals).toEqual([false, true, true])
})

test('what a person asked for reaches nobody by an older answer than the latest', () => {
	const document = (label: string) => ({ label, email: `${label}@example.com`, actions: { app: [], scopes: [] } })
	const person = new PagePerson()
	person.begins()(document('Ann'))
	const ann = person.holder
	const [older, newer] = [person.asks(), person.asks()]
	newer(null)
	person.begins()(null)
	expect(person.reaches(ann)).toBe('gone')
	const [first, second] = [person.asks(), person.asks()]
	second(document('Bob'))
	first(document('Ann'))
	older(document('Ann'))
	expect(person.reaches(ann)).toBe('never')
})

test('a caller that a failed read did not bring is named by the next one, and nobody else comes for it', async () => {
	const answers = [() => new Response(null, { status: 503 }), () => new Response(null, { status: 401 })]
	let read = 0
	const caller = new CallerSource('/__fabrika-me.json', async () => {
		read++
		return answers.shift()?.() ?? Response.json({ label: 'Ann', email: 'ann@example.com', actions: { app: [], scopes: [] } })
	})
	caller.start()
	await settle()
	// Who is signed out is asked for once somebody signed in.
	await caller.refresh(false)
	await caller.refresh(false)
	expect([read, caller.state.status]).toEqual([2, 'error'])
	await caller.refresh(true)
	await caller.refresh(true)
	expect([read, caller.state.status, await caller.whose()]).toEqual([3, 'ready', 'same'])
})

describe('the provider and the live connection', () => {
	test('a mount that names it connects, and what a page shows is read again behind it when the page comes back', async () => {
		const { state, fetch } = application('socket')
		// It is told of nothing here, so the clock is all it has.
		state.grantMs = 0
		const page = await open(fetch)
		expect(Socket.opened.map(({ url }) => url)).toEqual(['ws://app.test/__fabrika/live/socket?v=1'])
		expect(page.bar()).toBe('connecting -')
		await Socket.opened[0]?.hello()
		expect([page.bar(), page.notes()?.textContent]).toEqual([`live ${CONNECTION}`, 'success: First for Ann'])
		renders = 0
		await comesBack()
		expect(renders).toBe(0)
		state.title = 'Second'
		await comesBack()
		expect(page.notes()?.textContent).toBe('success: Second for Ann')
		await page.unmount()
		expect(Socket.opened[0]?.readyState).toBe(3)
	})

	test('what a page shows is read again when the hub names it, and at no other time', async () => {
		const { state, fetch, named, reads } = application('socket')
		const page = await open(fetch)
		await Socket.opened[0]?.hello()
		await pass(200)
		expect([reads(), named]).toEqual([1, [['notes.window', '-']]])
		expect(Socket.opened[0]?.sent.filter((text) => text.includes('"sub"'))).toEqual([expect.stringMatching(/^{"type":"sub","grants":\["[\w.-]+"\]}$/)])
		await pass(1_000)
		renders = 0
		state.title = 'Second'
		await Socket.opened[0]?.says({ type: 'changed', cursor: 'y', topics: keys.topics(['notes@workspace/w2']) })
		await comesBack()
		await pass(100)
		expect([reads(), renders]).toEqual([1, 0])
		await Socket.opened[0]?.says({ type: 'changed', cursor: 'z', topics: keys.topics(['notes@workspace/w1']) })
		await pass(100)
		expect([page.notes()?.textContent, named.at(-1)]).toEqual(['success: Second for Ann', ['notes.window', CONNECTION]])
		await press(page.container.querySelector('.add'))
		await settle()
		expect(named.at(-1)).toEqual(['notes.create', CONNECTION])
		await page.unmount()
	})

	test('what the person may see only until then is gone when it ends, before anything is asked', async () => {
		const world = application('socket')
		Object.assign(world.state, { grantMs: 400, ends: true })
		let hold = false
		const page = await open((input, init) => (hold ? new Promise(() => {}) : world.fetch(input, init)))
		await Socket.opened[0]?.hello()
		expect(page.notes()?.textContent).toBe('success: First for Ann')
		hold = true
		await pass(600)
		// The caller is asked for by the page, not by a query, so it stays.
		expect(page.notes()?.textContent).toBe('loading: nothing for Ann')
		await page.unmount()
	})

	test('what `keepPrevious` leaves on the screen goes when the person may see it no longer', async () => {
		const world = application('socket')
		Object.assign(world.state, { grantMs: 600, ends: true })
		const page = await open((input, init) => (/"limit":2/.test(String(init?.body)) ? new Promise(() => {}) : world.fetch(input, init)))
		await Socket.opened[0]?.hello()
		await press(page.notes())
		expect(page.notes()?.textContent).toBe('success: First for Ann')
		await comesBack()
		await pass(800)
		expect(page.notes()?.textContent).toBe('loading: nothing for Ann')
		await page.unmount()
	})

	test('a page that is another person’s when it comes back shows nothing of the one before, their name included', async () => {
		const world = application('socket')
		const page = await open(world.fetch)
		await Socket.opened[0]?.hello()
		expect(page.notes()?.textContent).toBe('success: First for Ann')
		Object.assign(world.state, { person: 'Bob', title: 'Of Bob' })
		const seen: (string | null | undefined)[] = []
		const watch = new MutationObserver(() => seen.push(page.notes()?.textContent))
		watch.observe(page.container, { subtree: true, childList: true, characterData: true })
		await comesBack()
		watch.disconnect()
		expect(page.notes()?.textContent).toBe('success: Of Bob for Bob')
		expect(seen.filter((text) => text?.includes('Of Bob for Ann') === true || text?.includes('First for Bob') === true)).toEqual([])
		await page.unmount()
	})

	test('a page none of whose views names the caller is emptied for another person just as well, and only then', async () => {
		const world = application('socket')
		const seen: string[] = []
		function Titles(): ReactNode {
			const notes = useQuery(names.notes.window, { workspaceId: 'w1', limit: 1, offset: 0 })
			seen.push(notes.data?.items[0]?.title ?? notes.status)
			return null
		}
		world.state.grantMs = 0
		const page = await mount(
			<FabrikaProvider clients={[createClient(liveContract, 'api', { fetch: world.fetch })]} fetch={world.fetch}>
				<Titles />
			</FabrikaProvider>,
		)
		await settle()
		await Socket.opened[0]?.hello()
		await comesBack()
		seen.length = 0
		world.state.title = 'Second'
		await comesBack()
		expect([seen.at(-1), seen.includes('loading')]).toEqual(['Second', false])
		Object.assign(world.state, { person: 'Bob', title: 'Of Bob' })
		seen.length = 0
		await comesBack()
		expect([...new Set(seen)].filter((title) => title !== 'Second')).toEqual(['loading', 'Of Bob'])
		await page.unmount()
	})

	test('an answer that comes late brings nobody back, and an answer to another person empties the page by itself', async () => {
		const world = application('socket')
		const held: (() => void)[] = []
		let hold = false
		const fetch: RpcFetch = async (input, init) => {
			const answer = await world.fetch(input, init)
			if (hold && String(input).endsWith('me.json')) await new Promise<void>((resolve) => held.push(resolve))
			return answer
		}
		const page = await open(fetch)
		await Socket.opened[0]?.hello()
		expect(page.notes()?.textContent).toBe('success: First for Ann')
		hold = true
		Object.assign(world.state, { person: 'Bob', title: 'Of Bob' })
		// Nobody says whose the page is, but a query that the page sends by itself is answered to Bob.
		await comesBack()
		await press(page.notes())
		expect(page.notes()?.textContent).toBe('success: Of Bob for nobody')
		hold = false
		await comesBack()
		for (const answer of held.splice(0)) await act(async () => answer())
		await settle()
		expect(page.notes()?.textContent).toBe('success: Of Bob for Bob')
		await page.unmount()
	})

	test('who signs in after an access that ended is the caller of the page', async () => {
		const { state, fetch } = application('socket')
		const page = await open(fetch)
		await Socket.opened[0]?.hello()
		Object.assign(state, { status: 401, renewal: 401 })
		await Socket.opened[0]?.says({ type: 'renew' })
		expect(page.notes()?.textContent).toBe('unauthenticated')
		Object.assign(state, { status: 200, renewal: 200 })
		await comesBack()
		expect(page.notes()?.textContent).toBe('success: First for Ann')
		await page.unmount()
	})

	test('what a view hid and shows again is kept up to date, and goes when the access ends', async () => {
		const world = application('socket')
		world.state.grantMs = 0
		let show = (_on: boolean): void => {}
		function Hides(): ReactNode {
			const [on, set] = useState(true)
			show = set
			return (
				<Activity mode={on ? 'visible' : 'hidden'}>
					<Notes />
				</Activity>
			)
		}
		let hold = false
		const fetch: RpcFetch = (input, init) => (hold ? new Promise(() => {}) : world.fetch(input, init))
		const page = await mount(
			<FabrikaProvider clients={[createClient(liveContract, 'api', { fetch })]} fetch={fetch}>
				<Hides />
			</FabrikaProvider>,
		)
		await settle()
		await Socket.opened[0]?.hello()
		const text = () => page.container.querySelector('button')?.textContent
		await act(async () => show(false))
		await comesBack()
		await act(async () => show(true))
		await settle()
		world.state.title = 'Second'
		await comesBack()
		expect(text()).toBe('success: Second for Ann')
		hold = true
		await Socket.opened[0]?.closes(LIVE_CLOSE.removed)
		expect(text()).toBe('loading: nothing for nobody')
		await page.unmount()
	})

	test('what the page was refused does not come back while its next input loads', async () => {
		const world = application('socket')
		let hold = false
		const page = await open((input, init) => (hold ? new Promise(() => {}) : world.fetch(input, init)))
		await Socket.opened[0]?.hello()
		expect(page.notes()?.textContent).toBe('success: First for Ann')
		world.state.status = 403
		await pass(1_000)
		await Socket.opened[0]?.says({ type: 'changed', cursor: 'y', topics: keys.topics(['notes@workspace/w1']) })
		await pass(200)
		expect(page.notes()?.textContent).toBe('unauthenticated')
		hold = true
		await press(page.notes())
		expect(page.notes()?.textContent).toBe('loading: nothing for Ann')
		await page.unmount()
	})

	test('nor what another input showed, once nobody is signed in', async () => {
		const world = application('socket')
		let hold = false
		const page = await open((input, init) => (hold ? new Promise(() => {}) : world.fetch(input, init)))
		expect(page.notes()?.textContent).toBe('success: First for Ann')
		world.state.status = 401
		await press(page.notes())
		expect(page.notes()?.textContent).toBe('unauthenticated')
		hold = true
		await press(page.notes())
		expect(page.notes()?.textContent).toBe('loading: nothing for Ann')
		await page.unmount()
	})

	test('what the page showed before a refused read is no longer kept once the access ended', async () => {
		const world = application('socket')
		let hold = false
		const page = await open((input, init) => (hold ? new Promise(() => {}) : world.fetch(input, init)))
		await Socket.opened[0]?.hello()
		world.state.status = 403
		await press(page.notes())
		await settle()
		expect(page.notes()?.textContent).toBe('unauthenticated')
		hold = true
		await Socket.opened[0]?.closes(LIVE_CLOSE.removed)
		expect(page.notes()?.textContent).toBe('loading: nothing for nobody')
		await page.unmount()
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

	test('what the person before did goes with them, and what comes of it later says nothing', async () => {
		const world = application('socket')
		let held: Promise<void> | null = null
		const send: RpcFetch = async (input, init) => {
			if (String(input).endsWith('/api/notes.create')) await held
			return await world.fetch(input, init)
		}
		const heard: string[] = []
		const results: boolean[] = []
		const done = (note: { readonly title: string }) => void heard.push(note.title)
		function Create(): ReactNode {
			const create = useMutation(names.notes.create, { invalidates: NOTHING, onSuccess: done })
			const run = async () => void results.push((await create.mutate({ workspaceId: 'w1', title: 'New' })).ok)
			return <button type="button" onClick={() => void run()}>{`${create.status} ${create.data?.title ?? '-'}`}</button>
		}
		const page = await mount(
			<FabrikaProvider clients={[createClient(liveContract, 'api', { fetch: send })]} fetch={send}>
				<Create />
			</FabrikaProvider>,
		)
		await settle()
		await Socket.opened[0]?.hello()
		const button = () => page.container.querySelector('button')
		await press(button())
		expect([button()?.textContent, heard, results]).toEqual(['success New', ['New'], [true]])
		const { promise, resolve } = Promise.withResolvers<void>()
		held = promise
		await press(button())
		expect(button()?.textContent).toBe('pending -')
		world.state.person = 'Bob'
		await comesBack()
		expect(button()?.textContent).toBe('idle -')
		await act(async () => resolve())
		await settle()
		expect([button()?.textContent, heard, results]).toEqual(['idle -', ['New'], [true, false]])
		// The next one is of the person the page is of now.
		await press(button())
		expect([button()?.textContent, heard]).toEqual(['success New', ['New', 'New']])
		world.state.person = 'Eve'
		await comesBack()
		expect(button()?.textContent).toBe('idle -')
		await page.unmount()
	})

	describe('a call that was under way when the page was emptied', () => {
		/** A page that creates a note, whose answer waits for `answer`, and what became of each call. */
		const creating = async (first = 200) => {
			Socket.opened = []
			const world = application('socket')
			const { promise: answered, resolve: answer } = Promise.withResolvers<void>()
			const documents: { status: number; held: Promise<void> | null } = { status: first, held: null }
			let refusal: Response | null = null
			const send: RpcFetch = async (input, init) => {
				const path = String(input)
				if (path.endsWith('/api/notes.create')) {
					await answered
					return refusal ?? Response.json({ result: { id: 'n2', title: 'New', version: 1 } })
				}
				if (path.endsWith('/__fabrika-me.json')) {
					await documents.held
					if (documents.status !== 200) return new Response(null, { status: documents.status })
				}
				return await world.fetch(input, init)
			}
			const heard: string[] = []
			const results: string[] = []
			const done = (note: { readonly title: string }) => void heard.push(note.title)
			function Create(): ReactNode {
				const create = useMutation(names.notes.create, { invalidates: NOTHING, onSuccess: done })
				const run = async () => {
					const result = await create.mutate({ workspaceId: 'w1', title: 'New' })
					results.push(result.ok ? 'ok' : result.error.message)
				}
				return (
					<button type="button" className="create" onClick={() => void run()}>
						{`${create.status} ${create.data?.title ?? create.error?.kind ?? '-'}`}
					</button>
				)
			}
			const page = await mount(
				<FabrikaProvider clients={[createClient(liveContract, 'api', { fetch: send })]} fetch={send}>
					<Create />
					<Notes />
				</FabrikaProvider>,
			)
			await settle()
			await Socket.opened[0]?.hello()
			const button = () => page.container.querySelector('.create')
			await press(button())
			expect(button()?.textContent).toBe('pending -')
			return {
				...world,
				documents,
				unmount: page.unmount,
				notes: () => page.container.querySelector('button:not(.create)'),
				shown: () => [button()?.textContent, heard, results],
				answers: async (refused: Response | null = null) => {
					refusal = refused
					await act(async () => answer())
					await settle()
				},
			}
		}
		const DROPPED = 'the page was emptied while the call was under way and is not known to be the same person’s, so what became of it is not told'

		test('answers the person who took their own access away', async () => {
			const page = await creating()
			await Socket.opened[0]?.closes(LIVE_CLOSE.removed)
			expect(page.shown()).toEqual(['idle -', [], []])
			await page.answers()
			expect(page.shown()).toEqual(['success New', ['New'], ['ok']])
			await page.unmount()
		})

		test('tells them why it was refused, too', async () => {
			const page = await creating()
			await Socket.opened[0]?.closes(LIVE_CLOSE.removed)
			await page.answers(Response.json({ error: { type: 'conflict', message: 'Changed meanwhile' } }, { status: 409 }))
			expect(page.shown()).toEqual(['error conflict', [], ['Changed meanwhile']])
			await page.unmount()
		})

		test('waits until the page knows whose it is, and says nothing to another person', async () => {
			const page = await creating()
			const { promise, resolve } = Promise.withResolvers<void>()
			page.documents.held = promise
			page.state.person = 'Bob'
			await Socket.opened[0]?.closes(LIVE_CLOSE.removed)
			await page.answers()
			expect(page.shown()).toEqual(['idle -', [], []])
			await act(async () => resolve())
			await settle()
			expect(page.shown()).toEqual(['idle -', [], [DROPPED]])
			await page.unmount()
		})

		test('answers whoever holds nothing any more, and shows nothing of it to who signs in next', async () => {
			const page = await creating()
			Object.assign(page.state, { status: 403, renewal: 403 })
			await Socket.opened[0]?.says({ type: 'renew' })
			await page.answers()
			expect(page.shown()).toEqual(['idle -', ['New'], ['ok']])
			Object.assign(page.state, { status: 200, renewal: 200, person: 'Bob' })
			await comesBack()
			expect(page.shown()).toEqual(['idle -', ['New'], ['ok']])
			await page.unmount()
		})

		test('says nothing to another person who signed in after the access ended', async () => {
			const page = await creating()
			Object.assign(page.state, { status: 401, renewal: 401 })
			await Socket.opened[0]?.says({ type: 'renew' })
			Object.assign(page.state, { status: 200, renewal: 200, person: 'Bob' })
			await comesBack()
			await page.answers()
			expect(page.shown()).toEqual(['idle -', [], [DROPPED]])
			await page.unmount()
		})

		test('says nothing once an answer names another person, though no document does', async () => {
			const page = await creating()
			page.documents.status = 503
			page.state.person = 'Bob'
			await press(page.notes())
			await page.answers()
			expect(page.shown()).toEqual(['idle -', [], [DROPPED]])
			await page.unmount()
		})

		test('waits where nobody says whose the page is, until somebody does', async () => {
			const cases: [string, [string, string[], string[]]][] = [['Ann', ['success New', ['New'], ['ok']]], ['Bob', ['idle -', [], [DROPPED]]]]
			for (const [person, shown] of cases) {
				const page = await creating()
				page.documents.status = 503
				await Socket.opened[0]?.closes(LIVE_CLOSE.removed)
				await page.answers()
				expect(page.shown()).toEqual(['idle -', [], []])
				Object.assign(page.state, { person })
				page.documents.status = 200
				await comesBack()
				expect(page.shown()).toEqual(shown)
				await page.unmount()
			}
		})

		test('says nothing where no document had named the person who began it', async () => {
			const page = await creating(503)
			page.documents.status = 200
			page.state.person = 'Bob'
			await Socket.opened[0]?.closes(LIVE_CLOSE.removed)
			await page.answers()
			expect(page.shown()).toEqual(['idle -', [], [DROPPED]])
			await page.unmount()
		})

		test('waits for the person who comes back while nobody was signed in', async () => {
			const page = await creating()
			Object.assign(page.state, { status: 401, renewal: 401 })
			await Socket.opened[0]?.says({ type: 'renew' })
			const { promise, resolve } = Promise.withResolvers<void>()
			page.documents.held = promise
			Object.assign(page.state, { status: 200, renewal: 200, person: 'Bob' })
			await comesBack()
			await page.answers()
			expect(page.shown()).toEqual(['idle -', [], []])
			await act(async () => resolve())
			await settle()
			expect(page.shown()).toEqual(['idle -', [], [DROPPED]])
			await page.unmount()
		})

		test('answers once where the page is emptied again meanwhile', async () => {
			const page = await creating()
			const { promise, resolve } = Promise.withResolvers<void>()
			page.documents.held = promise
			await Socket.opened[0]?.closes(LIVE_CLOSE.removed)
			await page.answers()
			await comesBack()
			await act(async () => resolve())
			await settle()
			expect(page.shown()).toEqual(['success New', ['New'], ['ok']])
			await page.unmount()
		})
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

	test('a call of an application without `realtime` says nothing of a connection', async () => {
		const { fetch, named } = application()
		const page = await mount(
			<FabrikaProvider clients={[createClient(contract, 'api', { fetch })]} fetch={fetch}>
				<Notes />
				<Add />
			</FabrikaProvider>,
		)
		await settle()
		await press(page.container.querySelector('.add'))
		await settle()
		expect(named).toEqual([['notes.window', null], ['notes.create', null]])
		await page.unmount()
	})

	test('a page that reports no errors asks for it by name', async () => {
		const { requests, fetch } = application('poll')
		const page = await open(fetch, { reportErrors: false, live: true })
		expect([requests.filter((path) => path === '/__fabrika-config.json').length, Socket.opened.length, page.bar()]).toEqual([1, 0, 'polling -'])
		await page.unmount()
	})
})
