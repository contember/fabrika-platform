// `usePresence` and `useOnline` over a browser's WebSocket of the test's own (ADR-0112): who is there reaches the
// component, and the hub hears of the person while the component is mounted.

import { mount, press, settle } from './dom'

import { createClient, roomOf, type RpcFetch } from '@fabrika/app/client'
import { defineApp, defineVocabulary } from '@fabrika/app/contract'
import { FabrikaProvider, useOnline, usePresence } from '@fabrika/app/react'
import { afterAll, beforeEach, expect, test } from 'bun:test'
import { act, type ReactNode, StrictMode, useLayoutEffect } from 'react'
import { z } from 'zod/v4'
import { liveContract } from './fixture'

const talk = defineApp(defineVocabulary({
	app: 'talk',
	dimensions: { thread: {} },
	actions: { 'talk.read': 'Read' },
	roles: { member: { grants: ['talk.read'] } },
	realtime: true,
})).contract((c) => ({
	web: c.spa('/', { dir: 'dist/web', access: { member: true } }),
	rooms: { thread: { on: 'thread', action: 'talk.read', state: z.strictObject({ typing: z.boolean() }), expires: { typing: 5 } } },
}))
const thread = roomOf<typeof talk>()('thread')

class Socket extends EventTarget {
	static readonly OPEN = 1
	static opened: Socket[] = []
	readyState = 1
	readonly sent: string[] = []

	constructor() {
		super()
		Socket.opened.push(this)
	}

	send(text: string): void {
		this.sent.push(text)
	}

	close(): void {
		this.readyState = 3
	}
}
const real = globalThis.WebSocket
Object.assign(globalThis, { WebSocket: Socket })
afterAll(() => void Object.assign(globalThis, { WebSocket: real }))
beforeEach(() => {
	Socket.opened = []
})

const fetch: RpcFetch = async (input, init) => {
	const path = new URL(String(input), 'http://app.test').pathname
	if (path === '/__fabrika-config.json') return Response.json({ dsn: null, release: null, environment: null, live: 'socket', looks: true })
	if (path === '/__fabrika/live/join') return Response.json({ room: String(init?.body), grant: 'g', for: 300_000, expires: { typing: 5 } })
	return Response.json({ label: 'Ann', email: 'ann@example.com', actions: { app: [], scopes: [] } })
}

const says = async (frame: Record<string, unknown>): Promise<void> => {
	await act(async () => Socket.opened.at(-1)?.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) })))
	await settle()
}
const roomOfThread = (threadId: string): string => JSON.stringify({ room: 'thread', key: { threadId } })
const shows = (principal: string, room: string) =>
	says({ type: 'room', op: 'state', room, others: [{ principal, state: { typing: true }, since: 1 }] })
const said = (): string[] =>
	(Socket.opened.at(-1)?.sent.splice(0) ?? []).filter((text) => text.includes('"op"')).map((text) => {
		const { op, room, hidden } = JSON.parse(text)
		return [op, JSON.parse(room).key?.threadId ?? 'online', ...(hidden === true ? ['hidden'] : [])].join(' ')
	})

function Talk({ id, hidden = false }: { readonly id: string | null; readonly hidden?: boolean }): ReactNode {
	const { others, set } = usePresence(thread, id === null ? null : { threadId: id }, { hidden })
	return (
		<button type="button" onClick={() => set({ typing: true })}>
			{others.map(({ principal, state }) => `${principal}${state.typing ? ' types' : ''}`).join()}
		</button>
	)
}
const People = (): ReactNode => <p>{useOnline().map(({ principal }) => principal).join()}</p>
const inApp = (node: ReactNode): ReactNode => (
	<StrictMode>
		<FabrikaProvider clients={[createClient(liveContract, 'api', { fetch })]} fetch={fetch}>{node}</FabrikaProvider>
	</StrictMode>
)

async function open(node: ReactNode) {
	const page = await mount(inApp(node))
	await settle()
	await act(async () => Socket.opened.at(-1)?.dispatchEvent(new Event('open')))
	await says({ type: 'hello', v: 1, epoch: 'e', connection: 'c'.repeat(22), version: null, cursor: 'x' })
	return { ...page, text: () => page.container.textContent }
}

test('a component is in the room it names while it is mounted, and shows who else is', async () => {
	const page = await open(<Talk id="t1" />)
	expect(said()).toEqual(['join t1'])
	await shows('bob', roomOfThread('t1'))
	expect(page.text()).toBe('bob types')
	await press(page.container.querySelector('button'))
	expect(said()).toEqual(['set t1'])
	// Another object: nobody of the last one is shown, and the hub hears that the person went.
	await page.render(inApp(<Talk id="t2" />))
	await settle()
	expect(page.text()).toBe('')
	await act(async () => await Bun.sleep(150))
	expect(said()).toEqual(['join t2', 'leave t1'])
	await page.render(inApp(<Talk id={null} />))
	await act(async () => await Bun.sleep(150))
	expect(said()).toEqual(['leave t2'])
	await page.unmount()
})

test('no render for another room shows those of the last one', async () => {
	const renders: string[] = []
	function Who({ id }: { readonly id: string }): ReactNode {
		const { others } = usePresence(thread, { threadId: id })
		useLayoutEffect(() => void renders.push(`${id}: ${others.map(({ principal }) => principal).join()}`))
		return null
	}
	const page = await open(<Who id="t1" />)
	await shows('bob', roomOfThread('t1'))
	expect(renders.splice(0).at(-1)).toBe('t1: bob')
	await page.render(inApp(<Who id="t2" />))
	await settle()
	expect(new Set(renders)).toEqual(new Set(['t2: ']))
	await page.unmount()
})

test('to hide shows the same room again without the person', async () => {
	const page = await open(<Talk id="t1" />)
	said()
	await page.render(inApp(<Talk id="t1" hidden />))
	await act(async () => await Bun.sleep(150))
	expect(said()).toEqual(['join t1 hidden'])
	await page.unmount()
})

test('who is online reaches every component that asks, over one place', async () => {
	const page = await open(
		<>
			<People />
			<People />
		</>,
	)
	expect(said()).toEqual(['join online'])
	await shows('ann', JSON.stringify({ online: true }))
	expect(page.text()).toBe('annann')
	await page.unmount()
})
