// The page that approves an environment's waiting secrets and variables together, against a fake Control: nothing starts
// ticked, a press sends exactly what is ticked, and the deploy's link waits until each one was carried out.

import { buildRouteTree, createMemoryNavigationAdapter, Router } from '@buzola/router'
import { BuzolaProvider, Outlet } from '@buzola/router/react'
import { afterAll, afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { act } from 'react'
import { byText, click, mount, type Mounted, query, queryAll } from '../../../../ui/src/__tests__/dom'
import type { ApprovalRequestDto } from '../../lib/api'
import page from '../../routes/approvals/environments/detail'

const NOW = Math.floor(Date.now() / 1000)

function secret(name: string, over: Partial<ApprovalRequestDto> = {}): ApprovalRequestDto {
	return {
		id: `r-${name}`,
		kind: 'apps.secrets.put',
		category: 'secrets',
		appId: 'notes',
		env: 'prod',
		state: 'pending',
		requester: { principal: { id: 'p-ada', type: 'user', label: 'ada@example.test' }, credential: 'oauth', personId: 'p-ada' },
		description: {
			summary: [{ text: 'Set secret ', agent: false }, { text: name, agent: true }],
			facts: [{ label: 'New value', value: { text: `20 characters, fingerprint of ${name}`, agent: false } }],
		},
		described: true,
		target: { type: 'secret', name },
		inputDigest: `sha256:${name}`,
		approvers: 1,
		requesterMayApprove: true,
		stepUp: 'none',
		deadline: NOW + 3600,
		createdAt: NOW - 60,
		updatedAt: NOW - 60,
		...over,
	}
}

const deploy = {
	run: {
		id: 'run-1',
		appId: 'notes',
		env: 'prod',
		commitSha: 'abcdef1'.padEnd(40, '0'),
		status: 'awaiting_approval',
		createdAt: NOW - 30,
		startedAt: null,
	},
}

let requests: ApprovalRequestDto[] = []
/** What approving a request leaves it as; `executed` when it names none. */
let outcome: Record<string, Partial<ApprovalRequestDto>> = {}
/** Why Control answers 409 to a decision on a request, which is left as `outcome` says or as it was. */
let conflicts: Record<string, string> = {}
let decided: { id: string; decision: string; inputDigest: string }[] = []
let mounted: Mounted | undefined

const fetching = spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
	if (init?.body === undefined) return Response.json({}, { status: 404 })
	const call: { method: string; input?: { id: string; decision: string; inputDigest: string } } = JSON.parse(String(init.body))
	const found = requests.find((request) => request.id === call.input?.id)
	switch (call.method) {
		case 'consoleAccess':
			return Response.json({
				result: { principal: { id: 'p-bob', type: 'user', label: 'bob' }, global: ['access.approve', 'secret.manage', 'app.manage'], scopes: [] },
			})
		case 'approvals.list':
			return Response.json({ result: { items: [deploy] } })
		case 'approvals.requests.list':
			return Response.json({ result: { items: requests.filter((request) => request.state === 'pending') } })
		case 'approvals.requests.get':
			return Response.json({ result: found })
		case 'approvals.requests.decide': {
			if (found === undefined || call.input === undefined) return Response.json({ error: { type: 'not_found', message: 'no' } }, { status: 404 })
			decided.push(call.input)
			const conflict = conflicts[found.id]
			if (conflict !== undefined) {
				requests = requests.map((request) => request.id === found.id ? { ...request, ...outcome[found.id] } : request)
				return Response.json({ error: { type: 'conflict', message: conflict } }, { status: 409 })
			}
			const next: ApprovalRequestDto = {
				...found,
				...(call.input.decision === 'reject' ? { state: 'rejected' as const } : { state: 'executed' as const, ...outcome[found.id] }),
			}
			requests = requests.map((request) => request.id === next.id ? next : request)
			return Response.json({ result: next })
		}
		default:
			return Response.json({ error: { type: 'unavailable', message: 'down' } }, { status: 503 })
	}
})

beforeEach(() => {
	outcome = {}
	conflicts = {}
	decided = []
})
afterEach(async () => {
	await mounted?.unmount()
	mounted = undefined
})
afterAll(() => fetching.mockRestore())

const settle = () =>
	act(async () => {
		await Bun.sleep(10)
	})

async function open(env = 'prod'): Promise<HTMLElement> {
	const router = new Router({
		routes: buildRouteTree([{ path: '/approvals/environments/:app/:env', component: page.component }]),
		adapter: createMemoryNavigationAdapter({ initialURL: `http://localhost/approvals/environments/notes/${env}` }),
		pageRegistry: {
			approvals: '/approvals',
			'apps/detail': '/apps/:id',
			'approvals/detail': '/approvals/:id',
			'approvals/requests/detail': '/approvals/requests/:id',
			'approvals/environments/detail': '/approvals/environments/:app/:env',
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

const boxes = (root: HTMLElement) => queryAll(root, 'input[type=checkbox]', HTMLInputElement)
const boxOf = (root: HTMLElement, name: string) => query(root, `[aria-label="secret ${name}"] input[type=checkbox]`, HTMLInputElement)
const approveButton = (root: HTMLElement) => query(root, 'button.primary', HTMLButtonElement)
const deployLink = (root: HTMLElement) => queryAll(root, 'a', HTMLAnchorElement).find((link) => link.textContent === 'Review the deploy')

async function press(root: HTMLElement): Promise<void> {
	await click(approveButton(root))
	await settle()
}

test('nothing starts ticked; a press sends exactly what is ticked, and the deploy follows with a warning about the rest', async () => {
	requests = [secret('ONE'), secret('TWO'), secret('LEFT'), secret('LAYER', { env: '*' })]
	const root = await open()
	expect(boxes(root)).toHaveLength(3)
	expect(boxes(root).some((box) => box.checked)).toBe(false)
	expect(approveButton(root).disabled).toBe(true)
	expect(root.textContent).toContain('fingerprint of ONE')

	await click(boxOf(root, 'ONE'))
	await click(boxOf(root, 'TWO'))
	expect(approveButton(root).textContent).toBe('Approve 2: 2 secrets')
	expect(deployLink(root)).toBeUndefined()

	await press(root)
	expect(decided).toEqual([
		{ id: 'r-ONE', decision: 'approve', inputDigest: 'sha256:ONE' },
		{ id: 'r-TWO', decision: 'approve', inputDigest: 'sha256:TWO' },
	])
	expect(root.textContent).toContain('2 of 2 done.')
	expect(deployLink(root)?.getAttribute('href')).toBe('/approvals/run-1')
	const warning = query(root, '.together-deploy .notice', HTMLElement).textContent
	expect(warning).toContain('2 requests still wait')
	expect(warning).toContain('LEFT')
	expect(warning).toContain('LAYER')
})

test.each<[string, Partial<ApprovalRequestDto>, string]>([
	['goes out of date', { state: 'stale', error: 'the secret changed since' }, 'TWO was not carried out'],
	['fails', { state: 'failed', error: 'the provider refused it' }, 'TWO was not carried out'],
	['ends unknown', { state: 'unknown' }, 'How TWO ended is not known yet'],
	[
		'takes a second person',
		{ state: 'pending', approvers: 2, partialApproval: { principalId: 'p-bob', label: 'bob', at: NOW } },
		"a second person's approval",
	],
])('a ticked request that %s keeps the deploy back though its call succeeded', async (_how, after, says) => {
	requests = [secret('ONE'), secret('TWO')]
	outcome = { 'r-TWO': after }
	const root = await open()
	await click(boxOf(root, 'ONE'))
	await click(boxOf(root, 'TWO'))
	await press(root)
	expect(root.textContent).toContain('1 of 2 done')
	expect(root.textContent).toContain(says)
	expect(deployLink(root)).toBeUndefined()
	expect(boxes(root)).toHaveLength(0)

	// Nothing is left to press again, but the end may be read: once Control says it is done, the deploy follows.
	requests = requests.map((request) =>
		request.id === 'r-TWO' && ['pending', 'unknown'].includes(request.state) ? { ...request, state: 'executed' } : request
	)
	const followed = requests.every((request) => request.state === 'executed')
	await click(byText(root, 'button', 'Check again', HTMLButtonElement))
	await settle()
	expect(deployLink(root) !== undefined).toBe(followed)
})

test('a request that arrives later is not ticked, and one it replaces loses its tick for good', async () => {
	requests = [secret('ONE'), secret('TWO')]
	const root = await open()
	await click(boxOf(root, 'ONE'))
	await click(boxOf(root, 'TWO'))
	const first = requests
	requests = [...first, secret('ONE', { id: 'r-newer', inputDigest: 'sha256:newer', createdAt: NOW })]
	await comeBack()
	expect(approveButton(root).textContent).toBe('Approve 1: 1 secret')
	requests = first
	await comeBack()
	expect(boxOf(root, 'ONE').checked).toBe(false)
	await press(root)
	expect(decided.map(({ id }) => id)).toEqual(['r-TWO'])
})

const comeBack = async () => {
	await act(async () => {
		window.dispatchEvent(new Event('focus'))
	})
	await settle()
}
const byCy = { principalId: 'p-cy', label: 'cy', at: NOW }
const card = (root: HTMLElement, name: string) => query(root, `[aria-label="secret ${name}"]`, HTMLElement)

test('another person giving the first approval during the press leaves this reader the second, once they tick again', async () => {
	requests = [secret('ONE', { approvers: 2 })]
	conflicts = { 'r-ONE': 'another decision landed first' }
	outcome = { 'r-ONE': { partialApproval: byCy } }
	const root = await open()
	await click(boxOf(root, 'ONE'))
	expect(card(root, 'ONE').textContent).toContain('yours is the first')
	expect(query(root, '.together-plate', HTMLElement).textContent).toContain('a second person after you')
	await press(root)

	expect(card(root, 'ONE').textContent).toContain('1 of 2 approvals given, by cy')
	expect(card(root, 'ONE').textContent).toContain('Yours carries it out')
	expect(card(root, 'ONE').textContent).not.toContain('First approval recorded')
	expect(query(root, '[aria-label="Refuse secret ONE"]', HTMLButtonElement).disabled).toBe(false)
	expect(boxOf(root, 'ONE').checked).toBe(false)
	expect(approveButton(root).disabled).toBe(true)
	expect(root.textContent).toContain('Another person approved ONE since you ticked it')
	expect(deployLink(root)).toBeUndefined()

	conflicts = {}
	outcome = {}
	await click(boxOf(root, 'ONE'))
	await press(root)
	expect(decided).toHaveLength(2)
	expect(deployLink(root)).toBeDefined()
})

test('a first approval by another person after a press that changed nothing shows on the card and takes the tick', async () => {
	requests = [secret('ONE', { approvers: 2 })]
	conflicts = { 'r-ONE': 'the environment is deploying' }
	const root = await open()
	await click(boxOf(root, 'ONE'))
	await press(root)
	expect(card(root, 'ONE').textContent).toContain('the environment is deploying')
	expect(boxOf(root, 'ONE').checked).toBe(true)

	requests = requests.map((request) => ({ ...request, partialApproval: byCy }))
	await comeBack()
	expect(card(root, 'ONE').textContent).not.toContain('yours is the first')
	expect(card(root, 'ONE').textContent).toContain('1 of 2 approvals given, by cy')
	expect(boxOf(root, 'ONE').checked).toBe(false)
	await press(root)
	expect(decided).toHaveLength(1)
	expect(deployLink(root)).toBeUndefined()
})

test('the warning before the deploy leaves out a request a newer one replaces', async () => {
	requests = [secret('ONE'), secret('ONE', { id: 'r-newer', createdAt: NOW })]
	const root = await open()
	expect(query(root, '.together-deploy .notice', HTMLElement).textContent).toContain('1 request still waits')
})

test('after a press the focus goes to what it did', async () => {
	requests = [secret('ONE')]
	const root = await open()
	await click(boxOf(root, 'ONE'))
	approveButton(root).focus()
	await press(root)
	expect(document.activeElement?.textContent).toBe('1 of 1 done.')
})

test('a ticked request refused by somebody else keeps the deploy back; one refused here does not', async () => {
	requests = [secret('ONE'), secret('TWO')]
	const root = await open()
	await click(boxOf(root, 'ONE'))
	requests = requests.map((request) => request.id === 'r-ONE' ? { ...request, state: 'rejected' } : request)
	await act(async () => {
		window.dispatchEvent(new Event('focus'))
	})
	await settle()
	expect(root.textContent).toContain('ONE was not carried out')
	expect(deployLink(root)).toBeUndefined()
	expect(decided).toEqual([])

	await mounted?.unmount()
	requests = [secret('ONE'), secret('TWO')]
	const again = await open()
	await click(boxOf(again, 'ONE'))
	await click(byText(query(again, '[aria-label="secret ONE"]', HTMLElement), 'button', 'Refuse', HTMLButtonElement))
	await click(byText(document, '[role=dialog] button', 'Refuse', HTMLButtonElement))
	await settle()
	expect(decided).toEqual([{ id: 'r-ONE', decision: 'reject', inputDigest: 'sha256:ONE' }])
	expect(deployLink(again)).toBeDefined()
})
