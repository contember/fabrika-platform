import { describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ToolsConsequences, ToolsSection } from '../components/app-detail/ToolsSection'
import type { AppEnvDto, SurfaceEndpointDto } from '../lib/api'
import { ConsoleAccessContext } from '../lib/console-caller'

const TOOL = 'callable by agents as the tool `list_notes`, which only reads'
const LIST: SurfaceEndpointDto = {
	id: 'api.notes.list',
	method: 'POST',
	path: '/api/notes.list',
	kind: 'query',
	reach: 'human',
	callers: ['human', 'agent'],
	requirement: 'with `notes.read`',
	notes: [TOOL],
	noteFacts: [{ topic: 'tool', text: TOOL }],
}

const environment = (surface: SurfaceEndpointDto[], mcp?: 'off' | 'cli'): AppEnvDto => ({
	appId: 'notes',
	env: 'prod',
	kind: 'standard',
	domain: 'notes.example.test',
	publicOrigin: 'https://notes.example.test',
	crossOrigins: [],
	...(mcp === undefined ? {} : { mcp }),
	triggerRef: null,
	authoring: false,
	protected: false,
	publishedRunId: null,
	deviationSubjects: [],
	surface,
	namespaceId: 'apps-prod',
	provider: 'zerops',
	target: { provider: 'zerops', version: 1, payload: {} },
	artifact: { provider: 'zerops', version: 1, payload: {} },
	createdAt: 0,
})

/** The section as a person who holds `actions` globally, and `scoped` at the application alone, reads it. */
const section = (env: AppEnvDto, actions: readonly string[], scoped: readonly string[] = []): string =>
	renderToStaticMarkup(createElement(ConsoleAccessContext.Provider, {
		value: { principal: { id: 'p', label: 'eva@example.test' }, global: actions, scopes: [{ type: 'app', value: 'notes', actions: scoped }] },
	}, createElement(ToolsSection, { env, onDone: () => {} })))

describe('the MCP tools of an environment in the console', () => {
	test('an application without a tool shows nothing, unless its environment is still set to serve them', () => {
		expect(section(environment([{ ...LIST, notes: [], noteFacts: [] }]), ['access.approve'])).toBe('')
		expect(section(environment([]), ['access.approve'])).toBe('')
		expect(section(environment([], 'cli'), ['access.approve'])).toContain('Stop serving tools')
	})

	test('names each tool and its endpoint, says whether they are served, and at which address', () => {
		const off = section(environment([LIST], 'off'), ['access.approve'])
		expect(off).toContain('prod is set to serve no tools.')
		expect(off).not.toContain('next deploy')
		expect(off).toContain('<code>api.notes.list</code>: callable by agents as the tool <code>list_notes</code>, which only reads')
		expect(off).toContain('Serve tools')
		expect(off).not.toContain('/mcp')
		// A Control before the setting sends none, and its environments serve none.
		expect(section(environment([LIST]), ['access.approve'])).toBe(off)
		expect(section(environment([LIST], 'cli'), ['access.approve'])).toContain('<code>https://notes.example.test/mcp</code>')
	})

	test('says that a deploy applies the setting where no namespace proxy does, whichever it is', () => {
		for (const mcp of ['off', 'cli'] as const) {
			expect(section({ ...environment([LIST], mcp), namespaceId: null }, ['access.approve'])).toContain(
				'A change takes effect with the next deploy of prod; until then what the last deploy published applies.',
			)
		}
	})

	test('an environment without a public origin names no address, because no agent can sign in at its domain', () => {
		const bare = section({ ...environment([LIST], 'cli'), publicOrigin: null }, ['access.approve'])
		expect(bare).not.toContain('notes.example.test')
		expect(bare).toContain('An agent can sign in once the environment has a public origin.')
		expect(section(environment([LIST], 'cli'), ['access.approve'])).not.toContain('An agent can sign in once')
	})

	test('a dev environment names no address of its own, because each workspace has one', () => {
		const dev = section({ ...environment([LIST], 'cli'), kind: 'dev', publicOrigin: null }, ['access.approve'])
		expect(dev).not.toContain('notes.example.test')
		expect(dev).toContain('Each workspace serves them at its own address, under <code>/mcp</code>.')
	})

	test('only a holder of access.approve for the whole installation gets the button', () => {
		for (const markup of [section(environment([LIST]), ['app.manage']), section(environment([LIST]), [], ['access.approve'])]) {
			expect(markup).not.toContain('<button')
			expect(markup).toContain('A person with access.approve for the whole installation changes this.')
		}
	})

	test('the confirmation says who gets the answers and when the change takes effect', () => {
		const words = (mcp: 'off' | 'cli', namespaceId: string | null) =>
			renderToStaticMarkup(createElement(ToolsConsequences, { env: { env: 'prod', namespaceId }, mcp }))
		expect(words('cli', 'apps-prod')).toContain('goes to the AI model the person&#x27;s agent uses')
		expect(words('cli', 'apps-prod')).toContain('once the updated proxy runs')
		expect(words('off', null)).toContain('with the next deploy of prod')
	})
})
