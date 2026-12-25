// A page whose reload fails keeps what it showed, says so, and goes on: its poll runs again and its refresh button ends.

import { buildRouteTree, createMemoryNavigationAdapter, createPage, Router } from '@buzola/router'
import { BuzolaProvider, Outlet } from '@buzola/router/react'
import { afterAll, afterEach, expect, spyOn, test } from 'bun:test'
import { join } from 'node:path'
import { act } from 'react'
import { byText, click, mount, type Mounted, query } from '../../../../ui/src/__tests__/dom'
import { pageRegistry } from '../../buzola.gen'
import { reloadable } from '../../components/Reloadable'
import { Snapshot } from '../../components/Snapshot'
import data from '../../routes/apps/data'
import namespace from '../../routes/namespaces/detail'
import source from '../../routes/settings/source'

const down = () => Response.json({ error: { type: 'unavailable', message: 'secret host 10.0.0.1 is down' } }, { status: 503 })

/** What Control answers by procedure; absent, or while `failing`, it does not answer. */
let answers: Record<string, object> = {}
let failing = false
const calls: string[] = []
const fetching = spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
	if (typeof init?.body !== 'string') return down()
	const { method }: { method: string } = JSON.parse(init.body)
	calls.push(method)
	const answer = answers[method]
	return failing || answer === undefined ? down() : Response.json({ result: answer })
})

/** The timers of a poll, run by the test and not by the clock. */
let polls: (() => void)[] = []
const setTimeoutOfWindow = window.setTimeout.bind(window)
const timers = spyOn(window, 'setTimeout').mockImplementation((callback, delay, ...rest) => {
	if (typeof callback !== 'function' || delay === undefined || delay < 1_000 || delay > 10_000) return setTimeoutOfWindow(callback, delay, ...rest)
	polls.push(() => callback(...rest))
	return setTimeoutOfWindow(() => {}, 0)
})

let mounted: Mounted | undefined
afterEach(async () => {
	await mounted?.unmount()
	mounted = undefined
	failing = false
	polls = []
	calls.length = 0
})
afterAll(() => {
	fetching.mockRestore()
	timers.mockRestore()
})

const settle = () =>
	act(async () => {
		await Bun.sleep(5)
	})

async function open(component: typeof namespace.component, path: string, at: string): Promise<HTMLElement> {
	const router = new Router({
		routes: buildRouteTree([{ path, component }]),
		adapter: createMemoryNavigationAdapter({ initialURL: `http://localhost${at}` }),
		pageRegistry,
	})
	mounted = await mount(
		<BuzolaProvider router={router}>
			<Outlet />
		</BuzolaProvider>,
	)
	await settle()
	return mounted.container
}

/** Fires the poll that waits; there must be exactly one. */
async function poll(): Promise<void> {
	const due = polls
	polls = []
	expect(due).toHaveLength(1)
	await act(async () => due[0]?.())
	await settle()
}

const NOTICE = 'could not be refreshed'

const envelope = { provider: 'harbor', version: 1, payload: {} }
const settling = {
	id: 'apps-prod',
	env: 'prod',
	provider: 'harbor',
	exclusiveAppId: null,
	target: envelope,
	state: 'provisioning',
	lastError: null,
	lastErrorCode: null,
	createdAt: 1,
	presentation: null,
}
const running = {
	id: 'op-1',
	appId: 'notes',
	env: 'prod',
	kind: 'maintenance',
	step: 'restrict',
	targetMode: 'read-only',
	generation: 7,
	state: 'running',
	errorCode: null,
	actor: 'p-ada',
	createdAt: 1,
	updatedAt: 1,
	finishedAt: null,
	recoversOperationId: null,
	resolution: null,
}

test.each([
	['a settling namespace', 'namespaces.get', () => open(namespace.component, '/namespaces/:id', '/namespaces/apps-prod')],
	['a pending GitHub setup', 'sourceConnection.list', () => open(source.component, '/settings/source', '/settings/source')],
	['a running data operation', 'data.operations.list', () => open(data.component, '/apps/:id/data/:env', '/apps/notes/data/prod')],
])('the poll of %s goes on after a failed read', async (_name, method, openPage) => {
	answers = {
		'namespaces.get': settling,
		'sourceConnection.list': {
			items: [],
			nextCursor: null,
			workflow: { provider: 'harbor', kind: 'github-app', state: 'setup-pending', connectionId: 'c', phase: 'persisting' },
		},
		'data.operations.list': { items: [running], nextCursor: null },
		'apps.get': { id: 'notes', repoUrl: 'github.com/acme/notes', defaultBranch: 'main', createdAt: 1 },
		'apps.environments.list': { items: [] },
	}
	const reads = () => calls.filter((call) => call === method).length
	await openPage()
	expect(reads()).toBe(1)
	failing = true
	await poll()
	await poll()
	expect(reads()).toBe(3)
	failing = false
	await poll()
	expect(reads()).toBe(4)
	expect(polls).toHaveLength(1)
})

test('every page with a loader renders through the wrapper that says its reload failed', async () => {
	const routes = join(import.meta.dir, '../../routes')
	const silent: string[] = []
	for await (const path of new Bun.Glob('**/*.tsx').scan(routes)) {
		const text = await Bun.file(join(routes, path)).text()
		if (text.includes('.loader(') && !text.includes('.render(reloadable(')) silent.push(path)
	}
	expect(silent).toEqual([])
})

test('a failed refresh keeps the page and its unsaved input, says so without the server message, and ends', async () => {
	let read = 0
	let broken = false
	const page = createPage()
		.loader(async () => {
			if (broken) throw new Error('secret host 10.0.0.1 is down')
			return { loadedAt: ++read }
		})
		.route('/')
		.render(reloadable(({ data, invalidate }) => (
			<>
				<Snapshot loadedAt={data.loadedAt} label="Refresh" onRefresh={invalidate} />
				<p>read {data.loadedAt}</p>
				<input name="note" />
			</>
		)))
	const container = await open(page.component, '/', '/')
	expect(container.textContent).toContain('read 1')
	expect(container.textContent).not.toContain(NOTICE)
	const input = query(container, 'input', HTMLInputElement)
	input.value = 'not saved yet'

	broken = true
	await click(query(container, 'button[aria-label="Refresh"]', HTMLButtonElement))
	await settle()
	expect(container.textContent).toContain('read 1')
	expect(container.textContent).toContain(NOTICE)
	expect(container.textContent).not.toContain('secret host')
	expect(container.textContent).not.toContain('Refreshing…')
	expect(query(container, 'input', HTMLInputElement)).toBe(input)
	expect(input.value).toBe('not saved yet')

	broken = false
	await click(byText(container, 'button', 'Try again', HTMLButtonElement))
	await settle()
	expect(container.textContent).toContain('read 2')
	expect(container.textContent).not.toContain(NOTICE)
	expect(input.value).toBe('not saved yet')
})
