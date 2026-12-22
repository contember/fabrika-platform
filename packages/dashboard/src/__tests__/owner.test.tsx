// The Owner section of an application's settings: who may change it, what each caller is offered, and what reaches
// `apps.update`.

import type { PrincipalListItem } from '@fabrika/iam-contract'
import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { OwnerSection } from '../components/app-detail/OwnerSection'
import { type AppDto, type ConsoleAccessDto, type ControlFetch, createControlClient } from '../lib/api'
import { ConsoleAccessContext } from '../lib/console-caller'
import { offeredOwners, saveOwner } from '../lib/owner'

const app = (ownerId: string | null): AppDto => ({
	id: 'notes',
	repoUrl: 'github.com/acme/notes',
	defaultBranch: 'main',
	workerDir: null,
	buildCmd: null,
	configPath: null,
	githubInstallationId: null,
	ownerId,
	createdAt: 0,
})

const manager: ConsoleAccessDto = { principal: null, global: [], scopes: [{ type: 'app', value: 'notes', actions: ['app.manage'] }] }
const reader: ConsoleAccessDto = { principal: null, global: ['deploy.read'], scopes: [] }

/** The names of the section's buttons. */
function controls(ownerId: string | null, { access = manager, readsPeople = true, viewerId = 'me' } = {}): string[] {
	const html = renderToStaticMarkup(
		<ConsoleAccessContext.Provider value={access}>
			<OwnerSection app={app(ownerId)} viewer={{ id: viewerId, label: 'Me' }} readsPeople={readsPeople} onDone={() => undefined} />
		</ConsoleAccessContext.Provider>,
	)
	expect(html).toContain('gives no rights')
	return [...html.matchAll(/<button[^>]*?(?:aria-label="([^"]*)"[^>]*)?>([^<]*)<\/button>/g)].map(([, label, text]) => label ?? text ?? '')
}

describe('the owner controls', () => {
	test('a manager who reads people chooses, takes or removes the owner', () => {
		expect(controls(null)).toEqual(['Choose owner', 'Make me the owner'])
		expect(controls('ada')).toEqual(['Change owner', 'Make me the owner', 'Remove owner'])
		expect(controls('me')).toEqual(['Change owner', 'Remove owner'])
	})

	test('a manager who may not read people gets no picker', () => {
		expect(controls(null, { readsPeople: false })).toEqual(['Make me the owner'])
		expect(controls('ada', { readsPeople: false })).toEqual(['Make me the owner', 'Remove owner'])
	})

	test('a caller without app.manage at the application changes nothing', () => {
		expect(controls('ada', { access: reader })).toEqual([])
	})

	test('the picker leaves out disabled accounts and the current owner', () => {
		const person = (id: string, status: PrincipalListItem['status']): PrincipalListItem => ({
			id,
			type: 'user',
			label: id,
			email: null,
			externalId: null,
			status,
			affiliation: 'internal',
			createdAt: 1,
		})
		const people = [person('ada', 'active'), person('bob', 'disabled'), person('eve', 'invited'), person('kim', 'active')]
		expect(offeredOwners(people, 'kim').map(({ id }) => id)).toEqual(['ada', 'eve'])
	})
})

describe('saving the owner', () => {
	const client = (bodies: unknown[], response: () => Response) => {
		const fetcher: ControlFetch = async (_url, init) => {
			bodies.push(JSON.parse(String(init?.body)))
			return response()
		}
		return createControlClient(fetcher)
	}

	test('sends the owner alone, and null to remove it', async () => {
		const bodies: unknown[] = []
		const saved = client(bodies, () => Response.json({ result: app(null) }))
		expect(await saveOwner(saved, 'notes', 'ada')).toBeNull()
		expect(await saveOwner(saved, 'notes', null)).toBeNull()
		expect(bodies).toEqual([
			{ method: 'apps.update', input: { appId: 'notes', app: { ownerId: 'ada' } } },
			{ method: 'apps.update', input: { appId: 'notes', app: { ownerId: null } } },
		])
	})

	test("a change that waits for an approval shows Control's message, which holds the link", async () => {
		const message = 'the change was not made: it waits for a person at https://console.example.test/approvals/requests/r1'
		const waiting = client([], () => Response.json({ error: { type: 'approval_requested', message } }, { status: 409 }))
		expect(await saveOwner(waiting, 'notes', 'ada')).toBe(message)
	})
})
