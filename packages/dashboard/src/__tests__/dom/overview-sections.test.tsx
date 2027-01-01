// The console overview shows each section as its reads answer: a slow or failed one holds back only its own section, an
// environment's state is read as soon as the environments are known, and the list a pointer is on does not change under it.

import { buildRouteTree, createMemoryNavigationAdapter, Router } from '@buzola/router'
import { BuzolaProvider, Outlet } from '@buzola/router/react'
import type { FleetEnvironmentDto } from '@fabrika/control-contract'
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { act } from 'react'
import { z } from 'zod'
import { mount, type Mounted } from '../../../../ui/src/__tests__/dom'
import { forgetEnvironmentState } from '../../components/app/AppFrame'
import { attentionRoom } from '../../lib/attention-room'
import type { ConsoleCaller } from '../../lib/console-access'
import { startOverview } from '../../lib/overview'
import auditPage from '../../routes/access/audit'
import keyPage from '../../routes/access/credentials/keys/detail'
import approvalsPage from '../../routes/approvals/index'
import dataPage from '../../routes/apps/data'
import appPage from '../../routes/apps/detail'
import newAppPage from '../../routes/apps/new'
import fleetPage from '../../routes/fleet'
import overviewPage, { OverviewPage } from '../../routes/index'
import mailPage from '../../routes/mail/index'
import namespacesPage from '../../routes/namespaces/index'
import errorsPage from '../../routes/operations/errors/index'
import healthPage from '../../routes/operations/health/index'
import runPage from '../../routes/runs/detail'
import runsPage from '../../routes/runs/index'

const pageRegistry = {
	'access/audit': auditPage.route,
	'access/credentials/keys/detail': keyPage.route,
	approvals: approvalsPage.route,
	'apps/new': newAppPage.route,
	'apps/detail': appPage.route,
	'apps/data': dataPage.route,
	fleet: fleetPage.route,
	mail: mailPage.route,
	namespaces: namespacesPage.route,
	'operations/errors': errorsPage.route,
	'operations/health': healthPage.route,
	'runs/detail': runPage.route,
	runs: runsPage.route,
}
const caller: ConsoleCaller = { access: null, iam: { kind: 'installation' }, administersPeople: false }
const app = {
	id: 'crm',
	repoUrl: 'https://example.test/crm',
	defaultBranch: 'main',
	workerDir: null,
	buildCmd: null,
	configPath: null,
	githubInstallationId: null,
	createdAt: 1,
}
const env: FleetEnvironmentDto = {
	appId: 'crm',
	env: 'prod',
	kind: 'standard',
	domain: 'crm.example.test',
	publicOrigin: null,
	protected: true,
	authoring: false,
	ownerId: null,
	namespaceId: null,
	createdAt: 1,
	published: { runId: 'published', commitSha: 'abc123', actor: null, finishedAt: 1 },
	lastRelease: null,
	framework: null,
	sandboxes: null,
	workspaces: { open: 0, oldestCreatedAt: null },
	backup: null,
}
const failedRun = {
	id: 'failed-run',
	appId: 'crm',
	env: 'prod',
	ref: 'main',
	commitSha: 'abc123',
	trigger: 'manual',
	actor: null,
	status: 'failed',
	exitCode: 1,
	externalRunId: null,
	logKey: null,
	createdAt: 1,
	startedAt: 1,
	finishedAt: 2,
}
const request = z.object({ method: z.string() })
const empty = { items: [], nextCursor: null }
const ANSWERS: Record<string, unknown> = {
	'apps.list': { items: [app] },
	'fleet.list': { platform: { release: '1.2.0', floor: '1.0' }, items: [env], orphanedSandboxHosts: [] },
	health: { sources: [] },
	'data.view': { maintenance: { mode: 'open' }, bootFailure: null },
	issues: { ...empty, summary: { total: 0, open: 7, resolved: 0, ignored: 0 } },
}

const realFetch = globalThis.fetch
let mounted: Mounted | undefined
/** The methods asked for that have not answered, each with its answer. */
let pending: Map<string, ((response: Response) => void)[]>

beforeEach(() => {
	pending = new Map()
	localStorage.clear()
	forgetEnvironmentState('crm', 'prod')
	globalThis.fetch = Object.assign((_url: unknown, init?: RequestInit) => {
		const { method } = request.parse(JSON.parse(String(init?.body)))
		const { promise, resolve } = Promise.withResolvers<Response>()
		pending.set(method, [...(pending.get(method) ?? []), resolve])
		return promise
	}, { preconnect: realFetch.preconnect })
})

afterEach(async () => {
	await mounted?.unmount()
	mounted = undefined
	globalThis.fetch = realFetch
})

/** Answers every pending call of `method`. */
async function answer(method: string, result: unknown = ANSWERS[method] ?? empty): Promise<void> {
	const calls = pending.get(method) ?? []
	expect(calls, method).not.toEqual([])
	pending.delete(method)
	await act(async () => {
		for (const resolve of calls) resolve(result instanceof Response ? result : Response.json({ result }))
		await Bun.sleep(1)
	})
}

/** Answers what is asked until nothing but `held` waits. */
async function answerAllBut(...held: string[]): Promise<void> {
	for (;;) {
		const next = [...pending.keys()].find((method) => !held.includes(method))
		if (next === undefined) return
		await answer(next)
	}
}

async function open(): Promise<HTMLElement> {
	const load = startOverview(caller, fetch)
	const router = new Router({
		routes: buildRouteTree([{ path: '/', component: () => <OverviewPage load={load} opening refresh={() => {}} />, isIndex: true }]),
		adapter: createMemoryNavigationAdapter(),
		pageRegistry,
	})
	mounted = await mount(<BuzolaProvider router={router} />)
	return mounted.container
}

function section(page: HTMLElement, title: string): HTMLElement {
	const heading = [...page.querySelectorAll('h2')].find((candidate) => candidate.textContent === title)
	const found = heading?.closest('section')
	if (!(found instanceof HTMLElement)) throw new Error(`no section ${title}`)
	return found
}

const unavailable = (): Response => Response.json({ error: { type: 'error', message: 'down' } }, { status: 503 })

/** The feet whose links are still held back. */
const heldFeet = (page: HTMLElement): number =>
	page.querySelectorAll('.ov-changes-foot.ov-room, .ov-panel-foot.ov-room, .ov-page-foot.ov-room').length

const tile = (page: HTMLElement, label: string): string =>
	[...page.querySelectorAll('.instrument')].find((candidate) => candidate.textContent.includes(label))?.textContent ?? ''

describe('the console overview while its reads arrive', () => {
	test('a section shows as soon as its own reads answered, and the states are read before the slow ones', async () => {
		const page = await open()
		expect(heldFeet(page)).toBe(4)
		expect(tile(page, 'Open errors')).toContain('Reading…')
		await answer('issues')
		expect(tile(page, 'Open errors')).toContain('7')
		expect(tile(page, 'Production incidents')).toContain('Reading…')

		await answer('apps.list')
		expect(pending.has('data.view')).toBe(false)
		await answer('fleet.list')
		const applications = section(page, 'Applications & environments')
		expect(applications.textContent).toContain('crm.example.test')
		expect(pending.has('health')).toBe(true)
		expect(pending.has('data.view')).toBe(true)
		// Each list waits for all of its reads, and claims nothing until then, nor does a tile that counts several.
		expect(section(page, 'Needs attention').querySelector('[aria-busy="true"]')).not.toBeNull()
		expect(section(page, 'Recent changes').querySelector('[aria-busy="true"]')).not.toBeNull()
		expect(section(page, 'In flight').textContent).toContain('Reading deploys…')
		await answerAllBut('grantRequests.list', 'audit.list')
		expect(tile(page, 'Waiting for you')).toContain('Reading…')
		expect(section(page, 'Needs attention').querySelector('[aria-busy="true"]')).not.toBeNull()
		expect(section(page, 'Recent changes').querySelector('[aria-busy="true"]')).not.toBeNull()
		await answerAllBut()
		expect(tile(page, 'Waiting for you')).toContain('Nothing waits')
		expect(page.querySelectorAll('[aria-busy="true"]')).toHaveLength(0)
		expect(heldFeet(page)).toBe(0)
	})

	test('the deploys in flight wait for the applications above them', async () => {
		const page = await open()
		await answerAllBut('apps.list')
		expect(section(page, 'In flight').textContent).toContain('Reading deploys…')
		await answerAllBut()
		expect(section(page, 'In flight').textContent).toContain('No deploys are running')
	})

	test('access requests that could not be read are not counted as none, and history that failed is named', async () => {
		const page = await open()
		await answer('grantRequests.list', unavailable())
		await answer('audit.list', unavailable())
		await answer('runs.latestFailures', { items: [failedRun], nextCursor: null })
		await answerAllBut()
		expect(tile(page, 'Waiting for you')).toContain('0+')
		expect(tile(page, 'Waiting for you')).toContain('Access requests not readable')
		expect(page.querySelector('.ov-read-notices')?.textContent).toContain('Access requests unavailable')
		expect(section(page, 'Recent changes').textContent).toContain('Some of the history could not be read')
		expect(section(page, 'Needs attention').textContent).toContain('crm failed to deploy')
		expect(section(page, 'Needs attention').textContent).toContain('Some checks could not be read')
	})

	test("the rows are remembered only once the environments' states are in the list", async () => {
		await open()
		await answerAllBut('fleet.list')
		await answer('fleet.list')
		expect(pending.has('data.view')).toBe(true)
		expect(localStorage.getItem('fabrika:overview-attention-rows')).toBeNull()
		await answer('data.view', { maintenance: { mode: 'open' }, bootFailure: { at: '2026-10-24T12:00:00Z' } })
		await answerAllBut()
		expect(localStorage.getItem('fabrika:overview-attention-rows')).toBe('1')
	})

	test('an installation with no application shows its list as being read, and its foot after the welcome', async () => {
		const page = await open()
		await answer('apps.list', { items: [] })
		await answer('runs.latestFailures', { items: [failedRun], nextCursor: null })
		expect(section(page, 'Needs attention').querySelector('[aria-busy="true"]')).not.toBeNull()
		await answerAllBut('namespaces.list')
		expect(page.querySelector('.ov-page-foot.ov-room')).not.toBeNull()
		await answerAllBut()
		expect(page.querySelector('.ov-page-foot.ov-room')).toBeNull()
	})

	test('a read that fails says so in its own sections, and leaves the others', async () => {
		const page = await open()
		await answer('health', unavailable())
		expect(tile(page, 'Production incidents')).toContain('Unknown')
		expect(page.textContent).toContain('Health unavailable')
		await answerAllBut()
		expect(tile(page, 'Open errors')).toContain('7')
		expect(section(page, 'Applications & environments').textContent).toContain('crm.example.test')
		expect(section(page, 'Needs attention').textContent).toContain('Some checks could not be read')
	})

	test('the list of what needs attention keeps its room, and does not change under the pointer', async () => {
		localStorage.setItem('fabrika:overview-attention-rows', '5')
		const page = await open()
		expect(section(page, 'Needs attention').querySelector('.ov-attention-foot')).not.toBeNull()
		const rows = () => section(page, 'Needs attention').querySelectorAll('.ov-attention-row')
		expect(rows()).toHaveLength(5)
		await answer('apps.list')
		await answer('fleet.list')
		await answer('runs.latestFailures', { items: [failedRun], nextCursor: null })
		await answerAllBut('data.view')
		expect(rows()).toHaveLength(5)
		expect(rows()[0]?.textContent).toContain('crm failed to deploy')

		const list = section(page, 'Needs attention').querySelector('.ov-attention-list')
		await act(async () => void list?.dispatchEvent(new PointerEvent('pointerover', { bubbles: true })))
		await answer('data.view', { maintenance: { mode: 'open' }, bootFailure: { at: '2026-10-24T12:00:00Z' } })
		expect(rows()[0]?.textContent).toContain('crm failed to deploy')
		await act(async () => void list?.dispatchEvent(new PointerEvent('pointerout', { bubbles: true })))
		expect(rows()[0]?.textContent).toContain('crm / prod')
		expect(rows()).toHaveLength(5)
	})

	test('the room of the list is a whole number of rows from 3 to 8, whatever the browser kept', () => {
		const roomFor = (stored: string): number => {
			localStorage.setItem('fabrika:overview-attention-rows', stored)
			return attentionRoom()
		}
		expect(['5', '0', '5000', '-1', '4.5', 'x', ''].map(roomFor)).toEqual([5, 3, 8, 3, 3, 3, 3])
	})
})

describe('a refresh of the open overview', () => {
	let tick = (): void => {}
	let timers: { mockRestore(): void }

	beforeEach(() => {
		const setIntervalOfWindow = window.setInterval.bind(window)
		timers = spyOn(window, 'setInterval').mockImplementation((callback, delay, ...rest) => {
			if (typeof callback === 'function' && delay === 60_000) tick = () => callback(...rest)
			return setIntervalOfWindow(() => {}, 1_000_000)
		})
	})
	afterEach(() => timers.mockRestore())

	/** Opens the routed page, its loader included, up to the reads of its data. */
	async function visit(): Promise<HTMLElement> {
		const router = new Router({
			routes: buildRouteTree([{ path: '/', component: overviewPage.component, isIndex: true }]),
			adapter: createMemoryNavigationAdapter(),
			pageRegistry,
		})
		mounted = await mount(
			<BuzolaProvider router={router}>
				<Outlet />
			</BuzolaProvider>,
		)
		// A session no service answers hides nothing.
		if (!pending.has('apps.list')) {
			for (const method of [...pending.keys()]) await answer(method, unavailable())
		}
		expect(pending.has('apps.list')).toBe(true)
		return mounted.container
	}

	/** What the minute timer does; the reads it starts are then in `pending`. */
	async function timedRefresh(): Promise<void> {
		await act(async () => {
			tick()
			await Bun.sleep(1)
		})
		expect(pending.has('apps.list')).toBe(true)
	}

	const askedOfAccess = () => [...pending.keys()].filter((method) => ['apiKeys.list', 'audit.list'].includes(method))

	test('keeps what it shows until every read answered, and asks IAM again only when IAM itself has not answered', async () => {
		const page = await visit()
		await answerAllBut('health')
		expect(tile(page, 'Open errors')).toContain('7')
		expect(tile(page, 'Production incidents')).toContain('Reading…')

		// Operations still hangs: the refresh shows the old numbers and leaves IAM alone.
		await timedRefresh()
		expect(askedOfAccess()).toEqual([])
		expect(tile(page, 'Open errors')).toContain('7')
		await answer('issues', { ...empty, summary: { total: 0, open: 9, resolved: 0, ignored: 0 } })
		expect(tile(page, 'Open errors')).toContain('7')
		await answerAllBut()
		expect(tile(page, 'Open errors')).toContain('9')
	})

	test('the list keeps to the room it opened with', async () => {
		const failures = { items: Array.from({ length: 6 }, (_, index) => ({ ...failedRun, id: `run-${index}` })), nextCursor: null }
		const page = await visit()
		await answer('runs.latestFailures', failures)
		await answerAllBut()
		const rows = () => section(page, 'Needs attention').querySelectorAll('.ov-attention-row')
		expect(rows()).toHaveLength(3)
		await timedRefresh()
		await answer('runs.latestFailures', failures)
		await answerAllBut()
		expect(rows()).toHaveLength(3)
		expect(section(page, 'Needs attention').textContent).toContain('Show all 6 items')
	})

	test('a refresh while IAM still hangs does not keep its unanswered part', async () => {
		const page = await visit()
		await answerAllBut('audit.list')
		await timedRefresh()
		await answerAllBut()
		expect(page.querySelectorAll('[aria-busy="true"]')).toHaveLength(0)
	})

	test('an earlier visit whose IAM read ends late does not replace what a newer one read', async () => {
		await visit()
		await answerAllBut('audit.list')
		const late = pending.get('audit.list') ?? []
		pending.delete('audit.list')
		expect(late).toHaveLength(1)
		await mounted?.unmount()
		await Bun.sleep(2)

		const page = await visit()
		await answerAllBut()
		await act(async () => {
			for (const resolve of late) resolve(unavailable())
			await Bun.sleep(1)
		})
		await timedRefresh()
		expect(askedOfAccess()).toEqual([])
		await answerAllBut()
		expect(section(page, 'Recent changes').textContent).not.toContain('Some of the history could not be read')
	})
})
