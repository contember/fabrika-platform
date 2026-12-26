// Turning an environment's MCP tools on, as the person in the console sees the answer.

import { afterAll, afterEach, expect, spyOn, test } from 'bun:test'
import { act } from 'react'
import { byText, click, mount, type Mounted } from '../../../../ui/src/__tests__/dom'
import { ToolsSection } from '../../components/app-detail/ToolsSection'
import type { AppEnvDto } from '../../lib/api'

const TOOL = 'callable by agents as the tool `list_notes`, which only reads'
const ENVIRONMENT: AppEnvDto = {
	appId: 'notes',
	env: 'prod',
	kind: 'standard',
	domain: 'notes.example.test',
	publicOrigin: 'https://notes.example.test',
	crossOrigins: [],
	mcp: 'off',
	triggerRef: null,
	authoring: false,
	protected: false,
	publishedRunId: null,
	deviationSubjects: [],
	surface: [{
		id: 'api.notes.list',
		method: 'POST',
		path: '/api/notes.list',
		kind: 'query',
		reach: 'human',
		callers: ['human', 'agent'],
		requirement: 'with `notes.read`',
		notes: [TOOL],
		noteFacts: [{ topic: 'tool', text: TOOL }],
	}],
	namespaceId: 'apps-prod',
	provider: 'zerops',
	target: { provider: 'zerops', version: 1, payload: {} },
	artifact: { provider: 'zerops', version: 1, payload: {} },
	createdAt: 0,
}

let answer: () => Response
let mounted: Mounted | undefined
const fetching = spyOn(globalThis, 'fetch').mockImplementation(async () => answer())
afterEach(async () => {
	await mounted?.unmount()
	mounted = undefined
})
afterAll(() => fetching.mockRestore())

/** Serves the tools through the dialog; how often the page read the environment again. */
async function serve(): Promise<{ readonly page: HTMLElement; readonly reads: () => number }> {
	let reads = 0
	mounted = await mount(<ToolsSection env={ENVIRONMENT} namespace={null} onDone={() => reads++} />)
	await click(byText(document.body, 'button', 'Serve tools on prod', HTMLButtonElement))
	await click(byText(document.body, 'button', 'Serve tools', HTMLButtonElement))
	await act(async () => {
		await Bun.sleep(5)
	})
	return { page: document.body, reads: () => reads }
}

test('a change whose proxy could not be published is read again, because the setting may be stored', async () => {
	answer = () => Response.json({ error: { type: 'unavailable', message: 'the proxy was not published' } }, { status: 502 })
	const { page, reads } = await serve()
	expect(page.textContent).toContain('the proxy was not published')
	expect(reads()).toBe(1)
})

test('a change that is not in the audit log says so', async () => {
	answer = () => Response.json({ result: { ...ENVIRONMENT, mcp: 'cli', warning: 'The change committed, but Control could not record it.' } })
	const { page, reads } = await serve()
	expect(page.textContent).toContain('The change committed, but Control could not record it.')
	expect(reads()).toBe(1)
})
