// A delete of an environment, or of its application, shows what Control answered the provider deleted and left for it,
// or Control's refusal when the provider holds the delete.

import { buildRouteTree, createMemoryNavigationAdapter, Router } from '@buzola/router'
import { BuzolaProvider } from '@buzola/router/react'
import { STRICT_POLICY, STRICT_SETTINGS } from '@fabrika/control-contract'
import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test'
import type { ReactElement } from 'react'
import { byText, click, mount, type Mounted, query } from '../../../../ui/src/__tests__/dom'
import { EnvironmentsSection } from '../../components/app-detail/EnvironmentsSection'
import type { AppEnvDto } from '../../lib/api'
import { AppDeleted } from '../../routes/apps/settings'

const ENV: AppEnvDto = {
	appId: 'notes',
	env: 'stage',
	kind: 'standard',
	domain: null,
	publicOrigin: null,
	crossOrigins: [],
	triggerRef: null,
	authoring: false,
	protected: false,
	approvalCategories: [],
	approvalPolicy: STRICT_POLICY,
	approvalSettings: STRICT_SETTINGS,
	publishedRunId: null,
	deviationSubjects: [],
	surface: [],
	namespaceId: null,
	provider: 'cloudflare',
	target: { provider: 'cloudflare', version: 1, payload: {} },
	artifact: { provider: 'cloudflare', version: 1, payload: {} },
	createdAt: 0,
	storage: 'postgres',
}

const REMOVED = 'app env notes/stage: the Hyperdrive config `stage-notes-database`'
const KEPT = "app env notes/stage: the schema `app_notes` with its data in the operator's Postgres database"

const calls: { method: string; input: unknown }[] = []
let mounted: Mounted | undefined
const fetching = spyOn(globalThis, 'fetch')

afterEach(async () => {
	await mounted?.unmount()
	mounted = undefined
	calls.length = 0
})
afterAll(() => fetching.mockRestore())

const withRouter = (element: ReactElement): ReactElement => (
	<BuzolaProvider
		router={new Router({
			routes: buildRouteTree([{ path: '/', component: () => null, isIndex: true }]),
			adapter: createMemoryNavigationAdapter(),
			pageRegistry: { apps: '/apps' },
		})}
	>
		{element}
	</BuzolaProvider>
)

/** Mounts the section, opens the environment's editor and confirms its delete, which Control answers with `answer`. */
async function deleteEnvironment(answer: Response): Promise<{ page: HTMLElement; done: number }> {
	fetching.mockImplementation(async (_url, init) => {
		calls.push(JSON.parse(String(init?.body)))
		return answer
	})
	const state = { done: 0 }
	mounted = await mount(
		<EnvironmentsSection
			appId="notes"
			envs={[ENV]}
			deployed={new Map()}
			namespaces={[]}
			providerId="cloudflare"
			onDone={() => {
				state.done++
			}}
		/>,
	)
	const page = mounted.container
	await click(byText(page, 'button', 'Edit stage', HTMLButtonElement))
	await click(byText(page, 'button', 'Delete environment', HTMLButtonElement))
	await click(byText(document.body, '.modal-actions button', 'Delete environment', HTMLButtonElement))
	return { page, done: state.done }
}

const words = (element: Element): string => (element.textContent ?? '').replace(/\s+/g, ' ')

describe('deleting an environment', () => {
	test('names what the provider deleted and what stays the operator’s, with identifiers as code', async () => {
		const { page, done } = await deleteEnvironment(Response.json({ result: { ok: true, removed: [REMOVED], kept: [KEPT] } }))
		expect(calls.map((call) => call.method)).toEqual(['apps.environments.delete'])
		expect(done).toBe(1)
		const report = query(page, '.removal-report', HTMLElement)
		expect(report.getAttribute('role')).toBe('status')
		const text = words(report)
		expect(text).toContain('Deleted environment stage.')
		expect(text).toContain('Also deleted at the provider:app env notes/stage: the Hyperdrive config stage-notes-database')
		expect(text).toContain("Left for you to remove:app env notes/stage: the schema app_notes with its data in the operator's Postgres database")
		expect([...report.querySelectorAll('code')].map((code) => code.textContent)).toEqual(['stage-notes-database', 'app_notes'])
	})

	test('an answer with nothing to name shows no report', async () => {
		const { page, done } = await deleteEnvironment(Response.json({ result: { ok: true } }))
		expect(done).toBe(1)
		expect(page.querySelector('.removal-report')).toBeNull()
	})

	test('a delete the provider holds shows Control’s 409 in the dialog and deletes nothing here', async () => {
		const message =
			'app env notes/stage: the Worker `stage-notes` of the environment still exists, and the application Worker binds the environment’s Hyperdrive config; nothing was deleted'
		const { page, done } = await deleteEnvironment(Response.json({ error: { type: 'conflict', message } }, { status: 409 }))
		expect(done).toBe(0)
		expect(page.querySelector('.removal-report')).toBeNull()
		expect(words(query(document.body, '[role="alert"]', HTMLElement))).toContain('the Worker `stage-notes` of the environment still exists')
	})
})

describe('deleting an application', () => {
	test('stays on the page to name what the provider deleted and left, with the way back to the list', async () => {
		mounted = await mount(withRouter(<AppDeleted appId="notes" outcome={{ removed: [REMOVED], kept: [KEPT], warning: 'audit ref r-1' }} />))
		const text = words(query(mounted.container, '.removal-report', HTMLElement))
		expect(text).toContain('Deleted app notes.')
		expect(text).toContain('the Hyperdrive config stage-notes-database')
		expect(text).toContain('the schema app_notes')
		expect(text).toContain('audit ref r-1')
		expect(byText(mounted.container, 'a', 'Back to applications', HTMLAnchorElement).getAttribute('href')).toBe('/apps')
	})
})
