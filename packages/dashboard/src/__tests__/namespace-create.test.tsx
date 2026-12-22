// The namespace form asks how a new namespace is reached: it cannot change later, and the wrong one is unreachable.

import { buildRouteTree, createMemoryNavigationAdapter, Router } from '@buzola/router'
import { BuzolaProvider, Outlet } from '@buzola/router/react'
import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test'
import { act } from 'react'
import { byText, click, mount, type Mounted, query, queryAll } from '../../../ui/src/__tests__/dom'
import type { DeploymentNamespaceOperatorDto } from '../lib/api'
import create from '../routes/namespaces/create'

const CHOICES = [
	{ id: 'custom-domain', label: 'Custom domain', description: 'On a domain you bind.' },
	{ id: 'zerops-subdomain', label: 'Zerops subdomain', description: 'On generated hosts.' },
]

const operator = (publicAccess: DeploymentNamespaceOperatorDto['publicAccess']): DeploymentNamespaceOperatorDto => ({
	presets: [{ id: 'mid', label: 'Mid', description: 'Shared.', requiresExclusiveApp: false }],
	...(publicAccess === undefined ? {} : { publicAccess }),
})

/** What the form asked Control to plan; the plan itself is refused, so the form stays. */
const planned: unknown[] = []
let mounted: Mounted | undefined
const fetching = spyOn(globalThis, 'fetch')

afterEach(async () => {
	await mounted?.unmount()
	mounted = undefined
	planned.length = 0
})
afterAll(() => fetching.mockRestore())

async function openForm(publicAccess: DeploymentNamespaceOperatorDto['publicAccess']): Promise<HTMLElement> {
	fetching.mockImplementation(async (_url, init) => {
		const call: { method: string; input: unknown } = JSON.parse(String(init?.body))
		if (call.method === 'namespaces.list') return Response.json({ result: { items: [], operator: operator(publicAccess) } })
		if (call.method === 'apps.list') return Response.json({ result: { items: [] } })
		planned.push(call.input)
		return Response.json({ error: { type: 'conflict', message: 'not in this test' } }, { status: 409 })
	})
	const router = new Router({
		routes: buildRouteTree([{ path: '/', component: create.component, isIndex: true }]),
		adapter: createMemoryNavigationAdapter(),
		pageRegistry: { namespaces: '/namespaces' },
	})
	mounted = await mount(
		<BuzolaProvider router={router}>
			<Outlet />
		</BuzolaProvider>,
	)
	await act(async () => {
		await Bun.sleep(5)
	})
	return mounted.container
}

const accessField = (page: HTMLElement): HTMLSelectElement | undefined =>
	queryAll(page, 'label', HTMLLabelElement).find((label) => label.textContent?.startsWith('Public access'))?.querySelector('select') ?? undefined

/** Types an id and prepares the plan. */
async function prepare(page: HTMLElement): Promise<void> {
	await change(query(page, 'input[placeholder="apps-prod"]', HTMLInputElement), 'apps')
	await click(byText(page, 'button', 'Prepare plan', HTMLButtonElement))
}

/** Sets a field as a person does: past React's value tracking, then the events React reads. */
async function change(field: HTMLInputElement | HTMLSelectElement, value: string): Promise<void> {
	const prototype = field instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLSelectElement.prototype
	await act(async () => {
		field.focus()
		Reflect.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(field, value)
		field.dispatchEvent(new Event('input', { bubbles: true }))
		field.dispatchEvent(new Event('change', { bubbles: true }))
		// React may have loaded before happy-dom and then reads a text input's change on keyup.
		field.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }))
	})
}

describe('public access of a new namespace', () => {
	test("starts at the installation's own and goes into the plan", async () => {
		const page = await openForm({ choices: CHOICES, installation: 'zerops-subdomain' })
		expect(accessField(page)?.value).toBe('zerops-subdomain')
		expect(page.textContent).toContain('On generated hosts. It cannot be changed later.')
		expect(page.querySelector('[role="alert"]')).toBeNull()
		await prepare(page)
		expect(planned).toEqual([{ id: 'apps', env: 'prod', preset: 'mid', options: { publicAccess: 'zerops-subdomain' } }])
	})

	test('can be the other one', async () => {
		const page = await openForm({ choices: CHOICES, installation: 'zerops-subdomain' })
		const field = accessField(page)
		if (field === undefined) throw new Error('no public access field')
		await change(field, 'custom-domain')
		await prepare(page)
		expect(planned).toMatchObject([{ options: { publicAccess: 'custom-domain' } }])
	})

	test("warns when the installation's own cannot be read, and plans nothing before a choice", async () => {
		const page = await openForm({ choices: CHOICES, installation: null })
		expect(page.querySelector('[role="alert"]')?.textContent).toContain('could not read how this installation itself is reached')
		await prepare(page)
		expect(planned).toEqual([])
		const field = accessField(page)
		if (field === undefined) throw new Error('no public access field')
		await change(field, 'custom-domain')
		await prepare(page)
		expect(planned).toMatchObject([{ options: { publicAccess: 'custom-domain' } }])
	})

	test('is not asked where the provider offers no choice', async () => {
		const page = await openForm(undefined)
		expect(accessField(page)).toBeUndefined()
		await prepare(page)
		expect(planned).toEqual([{ id: 'apps', env: 'prod', preset: 'mid' }])
	})
})
