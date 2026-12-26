import { buildRouteTree, createMemoryNavigationAdapter, Router } from '@buzola/router'
import { BuzolaProvider } from '@buzola/router/react'
import { describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ToolsConsequences, ToolsSection } from '../components/app-detail/ToolsSection'
import type { AppEnvDto, DeploymentNamespaceDto, SurfaceEndpointDto } from '../lib/api'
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
const section = (
	env: AppEnvDto,
	actions: readonly string[],
	scoped: readonly string[] = [],
	namespace: DeploymentNamespaceDto | null = null,
): string => {
	const router = new Router({
		routes: buildRouteTree([{ path: '/', component: () => null, isIndex: true }]),
		adapter: createMemoryNavigationAdapter(),
		pageRegistry: { 'namespaces/detail': '/namespaces/:id' },
	})
	return renderToStaticMarkup(createElement(ConsoleAccessContext.Provider, {
		value: { principal: { id: 'p', label: 'eva@example.test' }, global: actions, scopes: [{ type: 'app', value: 'notes', actions: scoped }] },
	}, createElement(BuzolaProvider, { router }, createElement(ToolsSection, { env, namespace, onDone: () => {} }))))
}

const placement = (state: DeploymentNamespaceDto['state'], servesTools: boolean): DeploymentNamespaceDto => ({
	id: 'apps-prod',
	env: 'prod',
	provider: 'zerops',
	exclusiveAppId: null,
	target: { provider: 'zerops', version: 1, payload: {} },
	state,
	lastError: null,
	lastErrorCode: null,
	servesTools,
	createdAt: 0,
})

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
				'A change takes effect with a deploy of prod started after it; until then what the last deploy published applies.',
			)
		}
	})

	test('says that the proxy has not taken the last change while its namespace is not ready, and links it', () => {
		for (const mcp of ['off', 'cli'] as const) {
			for (const state of ['pending', 'provisioning', 'failed'] as const) {
				const waiting = section(environment([LIST], mcp), ['access.approve'], [], placement(state, true))
				expect(waiting).toContain(`</a> has not taken the last change: the namespace is ${state}.`)
				expect(waiting).toContain('href="/namespaces/apps-prod"')
			}
			expect(section(environment([LIST], mcp), ['access.approve'], [], placement('ready', true))).not.toContain('has not taken')
		}
	})

	test('a proxy of an older release gets no button to serve tools, and one set to serve them says that it serves none', () => {
		const off = section(environment([LIST], 'off'), ['access.approve'], [], placement('ready', false))
		expect(off).not.toContain('<button')
		expect(off).toContain('is of a release that serves no tools. Pin the namespace to a newer one first.')
		const on = section(environment([LIST], 'cli'), ['access.approve'], [], placement('ready', false))
		expect(on).toContain('Stop serving tools')
		expect(on).toContain('is of a release that serves no tools, so prod serves none.')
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
		const words = (mcp: 'off' | 'cli', namespaceId: string | null, isProtected = true) =>
			renderToStaticMarkup(createElement(ToolsConsequences, { env: { env: 'prod', namespaceId, protected: isProtected }, mcp }))
		expect(words('cli', 'apps-prod')).toContain('goes to the AI model the person&#x27;s agent uses')
		expect(words('cli', 'apps-prod')).toContain('once the updated proxy runs')
		expect(words('off', null)).toContain('with a deploy of prod started after it. One that is under way')
		expect(words('cli', null)).toContain('prod is protected, so a person approves each such change first')
		expect(words('cli', null, false)).toContain('A later version may add tools or change them without asking')
	})
})
