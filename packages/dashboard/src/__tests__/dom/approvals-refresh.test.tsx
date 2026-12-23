// An approvals page left open follows what another tab, or a newer deploy's approval, did to the runs it shows.

import { buildRouteTree, createMemoryNavigationAdapter, Router } from '@buzola/router'
import { BuzolaProvider, Outlet } from '@buzola/router/react'
import { afterAll, afterEach, expect, spyOn, test } from 'bun:test'
import { act } from 'react'
import { byText, click, mount, type Mounted } from '../../../../ui/src/__tests__/dom'
import list from '../../routes/approvals'
import detail from '../../routes/approvals/detail'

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
let one: object = {
	...waiting('run-older', 'aaaaaaa'),
	approvers: 2,
	outcome: 'widening',
	endpoints: [],
	candidateDigest: 'c',
	baselineDigest: 'b',
	baselineRunId: null,
	protected: true,
	categories: [],
	approval: null,
}
let refusing = false
const calls: string[] = []
let mounted: Mounted | undefined
const fetching = spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
	const call: { method: string } = JSON.parse(String(init?.body))
	calls.push(call.method)
	if (call.method === 'approvals.get') return Response.json({ result: one })
	if (call.method === 'approvals.complete') {
		one = { ...one, partialApproval: { principalId: 'p-ada', label: 'ada', approvedAt: 1 } }
		return Response.json({ result: one })
	}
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

async function open(component: typeof list.component | typeof detail.component, path: string, at: string): Promise<HTMLElement> {
	const router = new Router({
		routes: buildRouteTree([{ path, component }]),
		adapter: createMemoryNavigationAdapter({ initialURL: `http://localhost${at}` }),
		pageRegistry: {
			apps: '/apps',
			approvals: '/approvals',
			'apps/detail': '/apps/:id',
			'approvals/detail': '/approvals/:id',
			'runs/detail': '/runs/:id',
		},
	})
	mounted = await mount(
		<BuzolaProvider router={router}>
			<Outlet />
		</BuzolaProvider>,
	)
	await settle()
	return mounted.container
}

async function comeBack(): Promise<void> {
	calls.length = 0
	await act(async () => {
		document.dispatchEvent(new Event('visibilitychange'))
		window.dispatchEvent(new Event('focus'))
	})
	await settle()
}

test('coming back to an open approvals list drops the deploys no longer offered, and reloads only then', async () => {
	const page = await open(list.component, '/approvals', '/approvals')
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

test('an open approval page whose first approval came to nothing says the run was superseded, never that it deploys', async () => {
	const page = await open(detail.component, '/approvals/:id', '/approvals/run-older')
	await click(byText(page, 'button', 'Approve and deploy', HTMLButtonElement))
	await settle()
	expect(page.textContent).toContain('Your approval is recorded')

	one = { ...one, ...waiting('run-older', 'aaaaaaa'), approvers: 2, supersededBy: 'run-newer', partialApproval: undefined }
	one = { ...one, run: { ...waiting('run-older', 'aaaaaaa').run, status: 'failed' } }
	await comeBack()
	expect(page.textContent).toContain('Superseded: a newer run was approved or published first')
	expect(page.textContent).not.toContain('The deploy runs now')
})

test('a deploy a second person approved reads as running only until it ends', async () => {
	const waits = { ...one, ...waiting('run-older', 'aaaaaaa'), approvers: 2, supersededBy: undefined, approval: null }
	one = waits
	const page = await open(detail.component, '/approvals/:id', '/approvals/run-older')
	await click(byText(page, 'button', 'Approve and deploy', HTMLButtonElement))
	await settle()
	expect(page.textContent).toContain('Your approval is recorded')

	const approval = { principalId: 'p-bob', label: 'bob', approvedAt: 2, holds: true }
	one = { ...waits, approval, run: { ...waits.run, status: 'failed' } }
	await comeBack()
	expect(page.textContent).toContain('Approved, then failed')
	expect(page.textContent).not.toContain('The deploy runs now')
})

test.each([
	['succeeds', { status: 'succeeded' }, 'Approved and published'],
	['fails', { status: 'failed' }, 'Approved, then failed'],
	['is cancelled', { status: 'failed', cancelRequestedAt: 3 }, 'Approved, then cancelled'],
])('an open approval page follows an approved run until it %s, and reloads only on a change', async (_how, end, says) => {
	const approval = { principalId: 'p-bob', label: 'bob', approvedAt: 2, holds: true }
	const base = { ...one, ...waiting('run-older', 'aaaaaaa'), supersededBy: undefined, partialApproval: undefined, approval }
	const at = (run: object) => ({ ...base, run: { ...base.run, ...run } })
	one = at({ status: 'pending' })
	const page = await open(detail.component, '/approvals/:id', '/approvals/run-older')
	expect(page.textContent).toContain('Approved, waiting to run')

	one = at({ status: 'running' })
	await comeBack()
	expect(page.textContent).toContain('Approved, running')

	// Nothing moved: one quiet read, and no reload, which would read IAM.
	await comeBack()
	expect(calls).toEqual(['approvals.get'])

	one = at(end)
	await comeBack()
	expect(page.textContent).toContain(says)

	// The run ended: nothing is left to ask.
	await comeBack()
	expect(calls).toEqual([])
})

test('the notice of a decision keeps the focus and announces how the run ended', async () => {
	const waits = { ...one, ...waiting('run-older', 'aaaaaaa'), approvers: 2, supersededBy: undefined, partialApproval: undefined, approval: null }
	one = waits
	const page = await open(detail.component, '/approvals/:id', '/approvals/run-older')
	await click(byText(page, 'button', 'Approve and deploy', HTMLButtonElement))
	await settle()
	const notice = document.activeElement
	expect(notice?.getAttribute('role')).toBe('status')
	expect(notice?.textContent).toContain('Your approval is recorded')

	const approval = { principalId: 'p-bob', label: 'bob', approvedAt: 2, holds: true }
	one = { ...waits, approval, run: { ...waits.run, status: 'running' } }
	await comeBack()
	expect(notice?.textContent).toContain('The deploy runs now')

	one = { ...waits, approval, run: { ...waits.run, status: 'failed' } }
	await comeBack()
	expect(notice?.isConnected).toBe(true)
	expect(document.activeElement).toBe(notice)
	expect(notice?.textContent).toContain('Approved, then failed')
	expect(notice?.textContent).not.toContain('The deploy runs now')
})

test('an approval that lapses after a decision here offers the decision again, and the notice says so', async () => {
	const approval = { principalId: 'p-ada', label: 'ada', approvedAt: 2, holds: true }
	const waits = { ...one, ...waiting('run-older', 'aaaaaaa'), approvers: 2, supersededBy: undefined, partialApproval: undefined, approval: null }
	one = waits
	const page = await open(detail.component, '/approvals/:id', '/approvals/run-older')
	await click(byText(page, 'button', 'Approve and deploy', HTMLButtonElement))
	await settle()
	const notice = document.activeElement
	one = { ...waits, approval, run: { ...waits.run, status: 'running' } }
	await comeBack()
	expect(notice?.textContent).toContain('The deploy runs now')

	// An older run published first, so Control parks this one again under the approval that no longer holds.
	const lapsed = { ...waits, approval: { ...approval, holds: false } }
	one = lapsed
	await comeBack()
	expect(notice?.textContent).toContain('Approval lapsed')
	expect(notice?.textContent).not.toContain('Your approval is recorded')
	expect(document.activeElement).toBe(notice)

	// The next decision answers the lapsed approval: its notice is about the new one, before the run moves on too.
	await click(byText(page, 'button', 'Approve and deploy', HTMLButtonElement))
	await settle()
	expect(document.activeElement).toBe(notice)
	expect(notice?.textContent).toContain('Your approval is recorded')
	expect([...page.querySelectorAll('button')].some((button) => button.textContent?.includes('Approve and deploy'))).toBe(false)
	one = { ...lapsed, approval: { ...approval, approvedAt: 3 }, run: { ...waits.run, status: 'running' } }
	await comeBack()
	expect(notice?.textContent).toContain('The deploy runs now')
})

test('an approval that was given and lapsed between two checks offers the decision again', async () => {
	const waits = { ...one, ...waiting('run-older', 'aaaaaaa'), approvers: 2, supersededBy: undefined, partialApproval: undefined, approval: null }
	one = waits
	const page = await open(detail.component, '/approvals/:id', '/approvals/run-older')
	await click(byText(page, 'button', 'Approve and deploy', HTMLButtonElement))
	await settle()
	expect(page.textContent).toContain('Your approval is recorded')

	// A second person approved and an older run published first, while this page did not look: it waits before and after.
	one = { ...waits, approval: { principalId: 'p-bob', label: 'bob', approvedAt: 2, holds: false } }
	await comeBack()
	expect(document.activeElement?.textContent).toContain('Approval lapsed')
	expect(byText(page, 'button', 'Approve and deploy', HTMLButtonElement)).toBeDefined()
})
