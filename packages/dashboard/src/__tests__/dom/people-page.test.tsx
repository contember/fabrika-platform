// The People page changes one role for another by one call, and says what came of it, a wait for approval included.

import { buildRouteTree, createMemoryNavigationAdapter, Router } from '@buzola/router'
import { BuzolaProvider, Outlet } from '@buzola/router/react'
import { afterAll, afterEach, expect, spyOn, test } from 'bun:test'
import { act } from 'react'
import { byText, click, mount, type Mounted, query, queryAll } from '../../../../ui/src/__tests__/dom'
import people from '../../routes/people/index'

const APP = {
	app: 'library@prod',
	displayName: 'Library',
	roles: [{ key: 'reader', name: 'Reader', permissions: ['books.read'] }, { key: 'librarian', name: 'Head of lending', permissions: ['books.lend'] }],
	otherRoles: [{ key: 'auditor', name: 'Auditor', scope: null }],
}
const person = (id: string, role: string) => ({
	principalId: id,
	label: id,
	email: `${id}@library.example`,
	lastSignInAt: null,
	roles: [{ role, scope: null }],
	disabled: false,
	affiliation: 'internal',
})

/** The changes the page asked IAM for. */
const asked: { method: string; input: unknown }[] = []
let mounted: Mounted | undefined
const fetching = spyOn(globalThis, 'fetch')

afterEach(async () => {
	await mounted?.unmount()
	mounted = undefined
	asked.length = 0
})
afterAll(() => fetching.mockRestore())

const settle = () =>
	act(async () => {
		await Bun.sleep(5)
	})

async function openPage(change: () => Response): Promise<HTMLElement> {
	fetching.mockImplementation(async (_url, init) => {
		if (init?.body === undefined) return new Response(null, { status: 404 })
		const call: { method: string; input: unknown } = JSON.parse(String(init.body))
		if (call.method === 'appPeople.apps') return Response.json({ result: { items: [APP] } })
		if (call.method === 'appPeople.list') {
			return Response.json({ result: { app: APP.app, members: [person('ada', 'librarian'), person('hugo', 'auditor')], next: null } })
		}
		if (!call.method.startsWith('appPeople.')) return Response.json({ error: { type: 'forbidden', message: 'not in this test' } }, { status: 403 })
		asked.push(call)
		return change()
	})
	const router = new Router({
		routes: buildRouteTree([{ path: '/', component: people.component, loader: people.loader, isIndex: true }]),
		adapter: createMemoryNavigationAdapter(),
		pageRegistry: { people: '/people', 'access/users': '/access/users' },
	})
	mounted = await mount(
		<BuzolaProvider router={router}>
			<Outlet />
		</BuzolaProvider>,
	)
	await settle()
	return mounted.container
}

async function changeToReader(page: HTMLElement): Promise<void> {
	await click(query(page, 'button[aria-label="Change role of ada"]', HTMLButtonElement))
	await click(query(page, 'input[name="change-role-role"]', HTMLInputElement))
	await click(query(page, 'button[type="submit"]', HTMLButtonElement))
	await settle()
}

const CHANGE = { method: 'appPeople.change', input: { app: APP.app, principalId: 'ada', from: 'librarian', to: 'reader' } }

test('one role for another is one call, and the page says both by name', async () => {
	const page = await openPage(() => Response.json({ result: { principalId: 'ada', from: 'librarian', to: 'reader', changed: true } }))
	// A role the administrator cannot give is named and offers nothing.
	expect(page.textContent).toContain('Auditor')
	expect(queryAll(page, 'button[aria-label$="of hugo"]', HTMLButtonElement)).toEqual([])
	await changeToReader(page)
	expect(asked).toEqual([CHANGE])
	expect(page.textContent).toContain('ada now has Reader instead of Head of lending.')
	expect(queryAll(page, '[role="dialog"]', HTMLElement)).toEqual([])
})

test('a change that waits says the old role stays', async () => {
	const page = await openPage(() =>
		Response.json({ result: { principalId: 'ada', from: 'librarian', to: 'reader', changed: false, pending: { id: 'request' } } })
	)
	await changeToReader(page)
	expect(asked).toEqual([CHANGE])
	expect(page.textContent).toContain("waits for another administrator's approval. Head of lending stays until then.")
})

test('a refused change keeps the dialog open with the reason', async () => {
	const page = await openPage(() => Response.json({ error: { type: 'conflict', message: 'the access changed meanwhile' } }, { status: 409 }))
	await changeToReader(page)
	expect(query(page, '[role="dialog"]', HTMLElement).textContent).toContain('the access changed meanwhile')
	await click(byText(page, 'button', 'Cancel', HTMLButtonElement))
	expect(queryAll(page, '[role="dialog"]', HTMLElement)).toEqual([])
})
