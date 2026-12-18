import { buildRouteTree, createMemoryNavigationAdapter, Router } from '@buzola/router'
import { BuzolaProvider } from '@buzola/router/react'
import { describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { endpointFacts, SurfaceSection, surfaceSummary } from '../components/app-detail/SurfaceSection'
import type { AppEnvDto, RunDto, SurfaceEndpointDto } from '../lib/api'

const FORM: SurfaceEndpointDto = {
	id: 'apply',
	method: 'POST',
	path: '/apply',
	kind: 'form',
	reach: 'anyone',
	callers: [],
	requirement: null,
	notes: ['no rate limit and no challenge'],
}
const GET: SurfaceEndpointDto = {
	id: 'api.get',
	method: 'POST',
	path: '/api/get',
	kind: 'query',
	reach: 'machine',
	callers: ['human', 'machine'],
	requirement: 'with `notes.read` (on `note`)',
	notes: [],
}
const SPA: SurfaceEndpointDto = {
	...GET,
	id: 'app',
	method: 'GET',
	path: '/*',
	kind: 'spa',
	reach: 'human',
	callers: ['human'],
	requirement: 'who are members',
}

const environment = (env: string, surface: SurfaceEndpointDto[]): AppEnvDto => ({
	appId: 'notes',
	env,
	domain: `${env}.notes.example.test`,
	publicOrigin: null,
	crossOrigins: [],
	triggerRef: null,
	authoring: false,
	protected: false,
	publishedRunId: surface.length === 0 ? null : `01a144a6-${env}`,
	deviationSubjects: [],
	surface,
	namespaceId: null,
	provider: 'zerops',
	target: { provider: 'zerops', version: 1, payload: {} },
	artifact: { provider: 'zerops', version: 1, payload: {} },
	createdAt: 0,
})

// The real route of a run, so the summary's link resolves to the path the console serves.
const section = (env: AppEnvDto, published: RunDto | null = null): string =>
	renderToStaticMarkup(createElement(BuzolaProvider, {
		router: new Router({
			routes: buildRouteTree([{ path: '/', component: () => null, isIndex: true }]),
			adapter: createMemoryNavigationAdapter(),
			pageRegistry: { 'runs/detail': '/runs/:id' },
		}),
	}, createElement(SurfaceSection, { env, published })))

describe('the surface in the console', () => {
	test('the summary counts the endpoints of each reach, most exposed first, and names only the reaches there are', () => {
		expect(surfaceSummary([FORM, GET, SPA, { ...SPA, id: 'app.prefix', path: '/' }])).toBe(
			'1 for anyone · 1 for machines and signed-in people · 2 for signed-in people',
		)
	})

	test('a machine endpoint reads "machines" only when no signed-in person may call it', () => {
		const machineOnly = { ...GET, id: 'api.sync', callers: ['machine'] }
		expect(surfaceSummary([GET, machineOnly])).toBe('1 for machines and signed-in people · 1 for machines')
		expect(surfaceSummary([machineOnly, GET])).toBe('1 for machines and signed-in people · 1 for machines')
		const markup = section(environment('prod', [GET, machineOnly]))
		expect(markup).toContain('<span class="chip">machines and signed-in people</span>')
		expect(markup).toContain('<span class="chip">machines</span>')
		expect(markup).toContain('<summary>Show 2 endpoints, for machines and signed-in people</summary>')
	})

	test('an environment shows its address, its counts by reach and a row per endpoint; only the public ones are in view at first', () => {
		const markup = section(environment('prod', [FORM, GET]))
		const folded = markup.slice(markup.indexOf('<details class="surface">'))
		expect(folded).toContain('<summary>Show the other 1 endpoint, for machines and signed-in people</summary>')
		expect(folded).not.toContain('anyone')
		expect(markup).toContain(
			'<p class="surface-summary"><code>prod.notes.example.test</code>'
				+ '<span>1 for anyone · 1 for machines and signed-in people, published by <a href="/runs/01a144a6-prod">its deploy</a></span></p>',
		)
		expect(markup).toContain('<span class="chip chip-accent">anyone</span>')
		expect(markup).toContain('<td class="wrap"><span class="muted">nothing</span></td><td><span>no rate limit and no challenge</span></td>')
		expect(markup).toContain(
			'<td class="wrap"><span class="muted small">human, machine</span> with <code>notes.read</code> (on <code>note</code>)</td>',
		)
	})

	test('the deploy that published the endpoints is named by its commit, not by a run id', () => {
		const env = environment('prod', [FORM])
		const run: RunDto = {
			id: env.publishedRunId ?? '',
			appId: 'notes',
			env: 'prod',
			ref: 'refs/heads/main',
			commitSha: 'd439edf'.padEnd(40, '0'),
			trigger: 'webhook',
			actor: null,
			status: 'succeeded',
			exitCode: 0,
			externalRunId: null,
			logKey: null,
			createdAt: 1,
			startedAt: 1,
			finishedAt: 2,
			cancelRequestedAt: null,
		}
		const markup = section(env, run)
		expect(markup).toContain('published by <a href="/runs/01a144a6-prod">the deploy of <code>d439edf</code></a>')
		expect(markup).not.toContain('01a144a6</code>')
	})

	test('a column lists only what widens an endpoint; what stands in front sits under its requirement, default limits said once', () => {
		const limits = 'waits at most 30 s for a body of at most 65536 bytes, then runs at most 10 s'
		const root = 'takes any `workspace` value under an application-wide grant: an opaque root, unchecked'
		const endpoint: SurfaceEndpointDto = {
			...GET,
			reach: 'anyone',
			notes: [root, 'no rate limit and no challenge', limits],
			noteFacts: [
				{ topic: 'opaque-root', text: root },
				{ topic: 'guards', text: 'no rate limit and no challenge' },
				{ topic: 'limits', text: limits, default: true },
			],
		}
		expect(endpointFacts(endpoint)).toEqual({
			widens: [{ topic: 'opaque-root', text: root }],
			inFront: [{ topic: 'guards', text: 'no rate limit and no challenge' }],
			defaultLimits: { topic: 'limits', text: limits, default: true },
		})
		const markup = section(environment('prod', [endpoint, { ...endpoint, id: 'api.other', path: '/api/other' }]))
		expect(markup).toContain('<th class="grow">Also allows</th>')
		expect(markup).not.toContain('Opens it further')
		// The default limits are said once, in the section's note, not on every row.
		expect(markup.split('at most 10 s')).toHaveLength(2)
		// Only procedures carry limits, so the note claims them for procedures, not for pages or downloads.
		expect(markup).toContain('Unless its row says otherwise, a procedure ')
		expect(markup).toContain('<span class="warn-text">takes any <code>workspace</code> value')
	})

	test('an environment with nothing published says so; a published release without endpoints to list says that instead', () => {
		const markup = section({ ...environment('dev', []), publishedRunId: null })
		expect(markup).toContain('Nothing is published on dev yet.')
		expect(markup).not.toContain('<table')
		expect(section({ ...environment('prod', []), publishedRunId: 'run-1' })).toContain(
			'The release published on prod declares no endpoints the console can list.',
		)
	})

	test('with nothing public, every endpoint folds under a count naming its reaches', () => {
		const markup = section(environment('prod', [GET, SPA, { ...GET, id: 'app.other', reach: 'app' }]))
		expect(markup).toContain('<summary>Show 3 endpoints, for other apps, machines and signed-in people</summary>')
	})
})
