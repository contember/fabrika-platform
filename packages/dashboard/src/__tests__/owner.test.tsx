// The Owner section of an application's settings: who may change it, what each caller is offered, and what reaches
// `apps.update`.

import type { PrincipalListItem } from '@fabrika/iam-contract'
import { describe, expect, test } from 'bun:test'
import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { OwnerChoices, OwnerLine, OwnerSection } from '../components/app-detail/OwnerSection'
import { OwnerLabel } from '../components/app/OwnerName'
import { type AppDto, type ConsoleAccessDto, type ControlFetch, createControlClient } from '../lib/api'
import { ConsoleAccessContext } from '../lib/console-caller'
import { findOwnerCandidates, type OwnerCandidates, type OwnerRead, saveOwner } from '../lib/owner'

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
})

describe('who the owner is', () => {
	const text = (node: ReactNode) => renderToStaticMarkup(<>{node}</>).replace(/<[^>]+>/g, '')
	const ada = { kind: 'person', label: 'Ada', email: 'ada@example.test', disabled: false } as const
	const states: [string, string | null, OwnerRead | null, string, string][] = [
		['nobody', null, null, 'No owner', 'no owner'],
		['a name still being read', 'id-1', null, 'id-1 · reading the name…', 'owner…'],
		['a person', 'id-1', ada, 'Ada ada@example.test', 'owner Ada'],
		['a disabled account', 'id-1', { ...ada, disabled: true }, 'Ada ada@example.test· the account is disabled', 'owner Ada (account disabled)'],
		['an account that is gone', 'id-1', { kind: 'gone' }, 'id-1 · the account no longer exists', 'owner’s account is gone'],
		[
			'a person IAM did not name',
			'id-1',
			{ kind: 'unread', problem: 'forbidden' },
			'id-1 · the name is not readable',
			'owner’s name not readable',
		],
	]
	test.each(states)('%s', (_state, ownerId, owner, inSettings, inHead) => {
		expect(text(<OwnerLine ownerId={ownerId} owner={owner} />)).toBe(inSettings)
		expect(text(<OwnerLabel ownerId={ownerId} owner={owner} />)).toBe(inHead)
	})
})

describe('the picker', () => {
	const person = (id: string): PrincipalListItem => ({
		id,
		type: 'user',
		label: id,
		email: `${id}@example.test`,
		externalId: null,
		status: 'active',
		affiliation: 'internal',
		createdAt: 1,
	})
	const choices = (found: OwnerCandidates | null | undefined) =>
		renderToStaticMarkup(<OwnerChoices found={found} selected="ada" onSelect={() => undefined} />)

	test('asks IAM for active people only and leaves out the current owner', async () => {
		const bodies: unknown[] = []
		const found = await findOwnerCandidates('a', 'kim', async (_url, init) => {
			bodies.push(JSON.parse(String(init?.body)))
			return Response.json({ result: { items: [person('ada'), person('kim')], nextCursor: 'older' } })
		})
		expect(bodies).toEqual([{ method: 'principals.list', input: { type: 'user', status: 'active', q: 'a', limit: 20 } }])
		expect(found).toEqual({ people: [person('ada')], limited: true })
	})

	test('a refusal or an outage of IAM is no list', async () => {
		expect(await findOwnerCandidates('', null, async () => new Response('', { status: 403 }))).toBeNull()
		expect(choices(null)).toContain('People could not be read')
		expect(choices(undefined)).toContain('Reading people…')
	})

	test('a cut list says so and never that nobody matches', () => {
		expect(choices({ people: [person('ada')], limited: true })).toContain('Search by name or email to find the rest.')
		expect(choices({ people: [], limited: true })).not.toContain('No other active person')
		expect(choices({ people: [], limited: false })).toContain('No other active person matches.')
		const whole = choices({ people: [person('ada'), person('eve')], limited: false })
		expect(whole).not.toContain('class="hint"')
		expect(whole.match(/checked=""/g)).toHaveLength(1)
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
