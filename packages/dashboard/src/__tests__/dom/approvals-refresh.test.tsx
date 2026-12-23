// An approvals page left open follows what another tab, or a newer deploy's approval, did to the runs it shows.

import { buildRouteTree, createMemoryNavigationAdapter, Router } from '@buzola/router'
import { BuzolaProvider, Outlet } from '@buzola/router/react'
import { afterAll, afterEach, expect, spyOn, test } from 'bun:test'
import { act } from 'react'
import { mount, type Mounted } from '../../../../ui/src/__tests__/dom'
import list from '../../routes/approvals'

const waiting = (id: string, commit: string) => ({
	run: {
		id,
		appId: 'crm',
		env: 'prod',
		ref: 'refs/heads/main',
		commitSha: commit.padEnd(40, '0'),
		trigger: 'webhook',
		actor: null,
		status: 'awaiting_approval',
		createdAt: 1,
		startedAt: null,
		cancelRequestedAt: null,
	},
	changes: [],
	approvers: 1,
	requesterMayApprove: true,
	stepUp: 'none',
})

let offered = [waiting('run-newer', 'bbbbbbb'), waiting('run-older', 'aaaaaaa')]
let refusing = false
const calls: string[] = []
let mounted: Mounted | undefined
const fetching = spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
	const call: { method: string } = JSON.parse(String(init?.body))
	calls.push(call.method)
	if (refusing) return Response.json({ error: { type: 'unavailable', message: 'down' } }, { status: 503 })
	return Response.json({ result: { items: call.method === 'approvals.list' ? offered : [] } })
})
afterEach(async () => {
	await mounted?.unmount()
	mounted = undefined
})
afterAll(() => fetching.mockRestore())

const settle = () =>
	act(async () => {
		await Bun.sleep(5)
	})

async function comeBack(): Promise<void> {
	calls.length = 0
	await act(async () => {
		window.dispatchEvent(new Event('focus'))
	})
	await settle()
}

test('coming back to an open approvals list drops the deploys no longer offered, and reloads only then', async () => {
	const router = new Router({
		routes: buildRouteTree([{ path: '/', component: list.component, isIndex: true }]),
		adapter: createMemoryNavigationAdapter(),
		pageRegistry: { apps: '/apps', 'approvals/detail': '/approvals/:id' },
	})
	mounted = await mount(
		<BuzolaProvider router={router}>
			<Outlet />
		</BuzolaProvider>,
	)
	await settle()
	const page = mounted.container
	expect(page.textContent).toContain('aaaaaaa')
	expect(page.textContent).toContain('bbbbbbb')

	// Nothing moved: one quiet read, and no reload, which would read IAM.
	await comeBack()
	expect(calls).toEqual(['approvals.list'])

	// A check that fails keeps the page.
	refusing = true
	await comeBack()
	refusing = false
	expect(page.textContent).toContain('aaaaaaa')

	// The newer deploy was approved in another tab, which retired the older one too.
	offered = []
	await comeBack()
	expect(page.textContent).not.toContain('aaaaaaa')
	expect(page.textContent).toContain('No deploy waits for approval')
})
