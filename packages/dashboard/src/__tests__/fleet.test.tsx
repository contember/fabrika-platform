// The Fleet page: Control's environments joined with what IAM and Operations say of each. A plane that refused or
// failed costs its own columns and flags, and never turns into a claim about an application.

import { buildRouteTree, createMemoryNavigationAdapter, Router } from '@buzola/router'
import { BuzolaProvider } from '@buzola/router/react'
import type { RpcFetch } from '@fabrika/app'
import type { FleetDto, FleetEnvironmentDto, FleetRunDto, FleetSandboxesDto } from '@fabrika/control-contract'
import type { PrincipalListItem } from '@fabrika/iam-contract'
import type { OperationsSourceActivityDto } from '@fabrika/operations-contract/operator-api'
import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { z } from 'zod'
import type { ConsoleCaller } from '../lib/console-access'
import {
	flagCount,
	type FleetData,
	type FleetFlag,
	isUnused,
	loadFleet,
	sandboxesIdle,
	UNUSED_AFTER_DAYS,
	UNUSED_AFTER_SECONDS,
	visibleFleet,
} from '../lib/fleet'
import appPage from '../routes/apps/detail'
import fleetPage, { FleetView } from '../routes/fleet'
import namespacePage from '../routes/namespaces/detail'
import errorsPage from '../routes/operations/errors/index'
import runPage from '../routes/runs/detail'
import backupsPage from '../routes/settings/backups'

const NOW = Math.floor(Date.now() / 1000)
const DAY = 86_400
const everything: ConsoleCaller = {
	access: { principal: null, global: ['app.manage', 'deploy.read', 'namespace.manage', 'operations.read'], scopes: [] },
	iam: { kind: 'installation' },
	administersPeople: false,
}

const run = (finishedAt: number | null, overrides: Partial<FleetRunDto> = {}): FleetRunDto => ({
	runId: 'run-1',
	commitSha: '0123456789',
	actor: 'user:ada',
	finishedAt,
	...overrides,
})

const environment = (appId: string, overrides: Partial<FleetEnvironmentDto> = {}): FleetEnvironmentDto => ({
	appId,
	env: 'prod',
	kind: 'standard',
	domain: null,
	publicOrigin: null,
	protected: false,
	authoring: false,
	ownerId: 'ada',
	namespaceId: null,
	createdAt: NOW - 200 * DAY,
	published: run(NOW - DAY),
	lastRelease: run(NOW - DAY),
	framework: { release: '1.2.0', standing: 'current' },
	sandboxes: null,
	workspaces: { open: 0, oldestCreatedAt: null },
	backup: { lastSucceededAt: NOW - 3600, daily: true },
	...overrides,
})

const person = (id: string, overrides: Partial<PrincipalListItem> = {}): PrincipalListItem => ({
	id,
	type: 'user',
	label: `${id} surname`,
	email: `${id}@example.test`,
	externalId: null,
	status: 'active',
	affiliation: 'internal',
	createdAt: 1,
	...overrides,
})

const activity = (appId: string, overrides: Partial<OperationsSourceActivityDto> = {}, id = `source-${appId}`): OperationsSourceActivityDto => ({
	source: { id, appId, environment: 'prod', serviceKey: 'web', displayName: appId, publicOrigin: null, enabled: true },
	openIssues: 2,
	lastEventAt: (NOW - 7200) * 1000,
	...overrides,
})

const sandboxes = (overrides: Partial<FleetSandboxesDto> = {}): FleetSandboxesDto => ({
	creating: 0,
	ready: 2,
	removing: 0,
	parked: 2,
	oldestActivityAt: NOW - DAY,
	...overrides,
})

const refusal = (status: number, type: string) => Response.json({ error: { type, message: 'refused' } }, { status })
const requestBody = z.object({ method: z.string(), input: z.unknown().optional() })
const signInsInput = z.object({ apps: z.array(z.string()) })
const principalInput = z.object({ principalId: z.string() })

interface Answers {
	fleet?: Partial<FleetDto>
	/** Applications IAM answers, by `<app>@<env>`; every asked one unless given. */
	signIns?: Record<string, number | null>
	people?: Record<string, PrincipalListItem>
	sources?: OperationsSourceActivityDto[]
	/** A response in place of a method's own. */
	instead?: Record<string, () => Response>
}

function answering(answers: Answers, calls: { method: string; input: unknown }[] = []): RpcFetch {
	return async (_url, init) => {
		const { method, input } = requestBody.parse(JSON.parse(String(init?.body)))
		calls.push({ method, input })
		const instead = answers.instead?.[method]
		if (instead !== undefined) return instead()
		switch (method) {
			case 'fleet.list':
				return Response.json({ result: { platform: { release: '1.2.0', floor: '1.0' }, items: [], orphanedSandboxHosts: [], ...answers.fleet } })
			case 'apps.signIns': {
				const asked = signInsInput.parse(input).apps
				const items = asked.flatMap((app) => {
					const at = answers.signIns === undefined ? NOW - DAY : answers.signIns[app]
					return at === undefined ? [] : [{ app, lastSignInAt: at, people30d: 3, people90d: 8 }]
				})
				return Response.json({ result: { items } })
			}
			case 'principals.get': {
				const { principalId } = principalInput.parse(input)
				const found = answers.people === undefined ? person(principalId) : answers.people[principalId]
				return found === undefined ? refusal(404, 'not_found') : Response.json({ result: found })
			}
			case 'sourceSummaries':
				return Response.json({ result: { items: answers.sources ?? [] } })
			default:
				throw new Error(`unexpected call ${method}`)
		}
	}
}

const pageRegistry = {
	fleet: fleetPage.route,
	'apps/detail': appPage.route,
	'runs/detail': runPage.route,
	'namespaces/detail': namespacePage.route,
	'operations/errors': errorsPage.route,
	'settings/backups': backupsPage.route,
}

function render(data: FleetData, flag: FleetFlag | null = null, query = ''): string {
	const router = new Router({
		routes: buildRouteTree([{ path: '/', component: () => null, isIndex: true }]),
		adapter: createMemoryNavigationAdapter(),
		pageRegistry,
	})
	return renderToStaticMarkup(
		<BuzolaProvider router={router}>
			<FleetView data={data} initialFilter={{ flag, query }} refresh={() => undefined} onFilter={() => undefined} />
		</BuzolaProvider>,
	)
}

/** The text of one row's cell, by its column's label. */
function cell(html: string, label: string): string {
	const start = html.indexOf(`<td data-label="${label}">`)
	expect(start).toBeGreaterThan(-1)
	return html.slice(start, html.indexOf('</td>', start)).replace(/<[^>]+>/g, '')
}

const flagsOf = (data: FleetData, index = 0) => data.rows[index]?.flags

describe('what the page reads', () => {
	test('Control once, then all sign-ins in one call, each distinct owner once, and Operations once', async () => {
		const calls: { method: string; input: unknown }[] = []
		const items = [
			environment('crm'),
			environment('crm', { env: 'stage' }),
			environment('notes', { ownerId: 'bob' }),
			environment('wiki', { ownerId: null }),
		]
		const data = await loadFleet(everything, answering({ fleet: { items } }, calls))
		expect(calls[0]?.method).toBe('fleet.list')
		expect(calls.map(({ method }) => method).toSorted()).toEqual([
			'apps.signIns',
			'fleet.list',
			'principals.get',
			'principals.get',
			'sourceSummaries',
		])
		expect(calls.find(({ method }) => method === 'apps.signIns')?.input).toEqual({ apps: ['crm@prod', 'crm@stage', 'notes@prod', 'wiki@prod'] })
		expect(data.rows.map(({ owner }) => owner?.kind === 'person' ? owner.label : owner)).toEqual(['ada surname', 'ada surname', 'bob surname', null])
	})

	test('more applications than IAM takes in a call are asked for in several, and all of them answered', async () => {
		const calls: { method: string; input: unknown }[] = []
		const items = Array.from({ length: 1001 }, (_, index) => environment(`app-${index}`))
		const data = await loadFleet(everything, answering({ fleet: { items } }, calls))
		const asked = calls.filter(({ method }) => method === 'apps.signIns').map(({ input }) => signInsInput.parse(input).apps.length)
		expect(asked).toEqual([1000, 1])
		expect(data.rows.every(({ signIns }) => signIns.data !== null)).toBe(true)
	})

	test('a plane the caller may not use is not asked, and only its columns say so', async () => {
		const calls: { method: string; input: unknown }[] = []
		const restricted: ConsoleCaller = {
			access: { principal: { id: 'me', label: 'Me' }, global: ['app.manage', 'deploy.read', 'namespace.manage'], scopes: [] },
			iam: false,
			administersPeople: false,
		}
		const data = await loadFleet(restricted, answering({ fleet: { items: [environment('crm'), environment('mine', { ownerId: 'me' })] } }, calls))
		expect(calls.map(({ method }) => method)).toEqual(['fleet.list'])
		expect(data.unavailable).toEqual([])
		const html = render({ ...data, rows: data.rows.slice(0, 1) })
		expect([cell(html, 'Owner'), cell(html, 'Last sign-in, people'), cell(html, 'Errors')]).toEqual(['Not readable', 'Not readable', 'Not readable'])
		expect(cell(html, 'Last release')).toContain('0123456')
		// The caller's own name needs no read of IAM.
		expect(data.rows[1]?.owner).toMatchObject({ kind: 'person', label: 'Me' })
	})

	test("operations.read at one application answers that one's errors and no other's", async () => {
		const scoped: ConsoleCaller = {
			access: { principal: null, global: [], scopes: [{ type: 'app', value: 'crm', actions: ['operations.read'] }] },
			iam: false,
			administersPeople: false,
		}
		const data = await loadFleet(scoped, answering({ fleet: { items: [environment('crm'), environment('notes')] }, sources: [activity('crm')] }))
		expect(data.rows.map(({ errors }) => errors.data?.open ?? errors.problem)).toEqual([2, 'forbidden'])
	})

	test('no source while the access is unknown is not read as no telemetry', async () => {
		const unknown: ConsoleCaller = { ...everything, access: null }
		const data = await loadFleet(unknown, answering({ fleet: { items: [environment('crm'), environment('notes')] }, sources: [activity('crm')] }))
		expect(data.rows.map(({ errors }) => errors.data?.open ?? errors.problem)).toEqual([2, 'unavailable'])
	})

	test("Control's failure is the page's own", async () => {
		await expect(loadFleet(everything, answering({ instead: { 'fleet.list': () => refusal(500, 'error') } }))).rejects.toThrow()
	})
})

describe('a plane that does not answer', () => {
	const fleet = { items: [environment('crm')] }

	test('IAM out: sign-ins and owners are unavailable, the rest stands, and no flag is claimed', async () => {
		const instead = { 'apps.signIns': () => refusal(503, 'error'), 'principals.get': () => refusal(503, 'error') }
		const old = environment('crm', { published: run(NOW - 150 * DAY), lastRelease: run(NOW - 150 * DAY) })
		const data = await loadFleet(everything, answering({ fleet: { items: [old] }, sources: [activity('crm')], instead }))
		const html = render(data)
		expect(html).toContain('Could not load owners and sign-ins.')
		expect([cell(html, 'Owner'), cell(html, 'Last sign-in, people')]).toEqual(['Unavailable', 'Unavailable'])
		expect(cell(html, 'Errors')).toContain('2 open')
		expect(flagsOf(data)).toMatchObject({ 'no-owner': null, unused: null })
		expect(flagCount(data.rows, 'unused')).toBe('not readable')
		const filtered = render(data, 'unused')
		expect(filtered).toContain('One environment could not be checked and is not listed.')
	})

	test('Operations out: errors are unavailable and the rest stands', async () => {
		const data = await loadFleet(everything, answering({ fleet, instead: { sourceSummaries: () => refusal(502, 'error') } }))
		const html = render(data)
		expect(html).toContain('Could not load errors.')
		expect(cell(html, 'Errors')).toBe('Unavailable')
		expect(cell(html, 'Owner')).toBe('ada surname')
		expect(cell(html, 'Last sign-in, people')).toContain('3 in 30 d, 8 in 90 d')
	})

	test('a refusal reads as not readable, not as an outage', async () => {
		const instead = {
			'apps.signIns': () => refusal(403, 'forbidden'),
			'principals.get': () => refusal(403, 'forbidden'),
			sourceSummaries: () => refusal(403, 'forbidden'),
		}
		const data = await loadFleet(everything, answering({ fleet, instead }))
		const html = render(data)
		expect(html).not.toContain('Could not load')
		expect([cell(html, 'Owner'), cell(html, 'Last sign-in, people'), cell(html, 'Errors')]).toEqual(['Not readable', 'Not readable', 'Not readable'])
	})

	test('an application IAM left out of its answer is not readable, never one nobody signed in to', async () => {
		const items = [environment('crm'), environment('notes')]
		const html = render(await loadFleet(everything, answering({ fleet: { items }, signIns: { 'crm@prod': null } })))
		expect(cell(html, 'Last sign-in, people')).toBe('Never')
		expect(cell(html.slice(html.indexOf('>notes<')), 'Last sign-in, people')).toBe('Not readable')
	})
})

describe('No owner', () => {
	const flagged = async (ownerId: string | null, answers: Answers = {}) =>
		flagsOf(await loadFleet(everything, answering({ ...answers, fleet: { items: [environment('crm', { ownerId })] } })))?.['no-owner']

	test('nobody named, a disabled account and one that is gone need a new owner; an invited one can answer', async () => {
		expect(await flagged(null)).toBe(true)
		expect(await flagged('ada', { people: { ada: person('ada', { status: 'disabled' }) } })).toBe(true)
		expect(await flagged('ada', { people: {} })).toBe(true)
		expect(await flagged('ada')).toBe(false)
		expect(await flagged('ada', { people: { ada: person('ada', { status: 'invited' }) } })).toBe(false)
	})

	test('IAM refusing to name the person leaves it undecided', async () => {
		expect(await flagged('ada', { instead: { 'principals.get': () => refusal(403, 'forbidden') } })).toBeNull()
		// A 404 that is not IAM's word about the person: the route to it is missing.
		expect(await flagged('ada', { instead: { 'principals.get': () => refusal(404, 'error') } })).toBeNull()
	})
})

describe('Unused', () => {
	const old = NOW - UNUSED_AFTER_SECONDS - 1
	const edge = NOW - UNUSED_AFTER_SECONDS
	const signedIn = (lastSignInAt: number | null) => ({ data: { lastSignInAt }, problem: null })
	const quiet = { createdAt: old, lastRelease: run(old) }

	test('needs age, no sign-in and no release, each for longer than the threshold', () => {
		expect(isUnused(quiet, signedIn(old), NOW)).toBe(true)
		expect(isUnused(quiet, signedIn(null), NOW)).toBe(true)
		expect(isUnused({ ...quiet, lastRelease: null }, signedIn(null), NOW)).toBe(true)
		expect(isUnused({ ...quiet, createdAt: edge }, signedIn(null), NOW)).toBe(false)
		expect(isUnused({ ...quiet, lastRelease: run(edge) }, signedIn(null), NOW)).toBe(false)
		expect(isUnused(quiet, signedIn(edge), NOW)).toBe(false)
	})

	test('sign-ins not read decide nothing, except where a release or the age already did', () => {
		const unread = { data: null, problem: 'unavailable' as const }
		expect(isUnused(quiet, unread, NOW)).toBeNull()
		expect(isUnused({ ...quiet, lastRelease: run(NOW - DAY) }, unread, NOW)).toBe(false)
		expect(isUnused({ ...quiet, createdAt: NOW - DAY }, unread, NOW)).toBe(false)
		expect(isUnused({ ...quiet, lastRelease: run(null) }, signedIn(null), NOW)).toBe(false)
	})
})

describe('the framework and sandbox flags', () => {
	test('each standing has its own flag, and an unknown framework is one of a published environment only', async () => {
		const items = [
			environment('current'),
			environment('behind', { framework: { release: '1.1.0', standing: 'behind' } }),
			environment('floor', { framework: { release: '1.0.0', standing: 'floor' } }),
			environment('refused', { framework: { release: '0.9.0', standing: 'refused' } }),
			environment('unknown', { framework: null }),
			environment('empty', { framework: null, published: null, lastRelease: null }),
		]
		const { rows } = await loadFleet(everything, answering({ fleet: { items } }))
		const apps = (flag: FleetFlag) => visibleFleet(rows, flag, '').map(({ env }) => env.appId)
		expect(apps('framework-behind')).toEqual(['behind'])
		expect(apps('framework-floor')).toEqual(['floor'])
		expect(apps('framework-refused')).toEqual(['refused'])
		expect(apps('framework-unknown')).toEqual(['unknown'])
	})

	test('sandboxes are idle when there are some and every one is parked', () => {
		expect(sandboxesIdle(sandboxes())).toBe(true)
		expect(sandboxesIdle(sandboxes({ parked: 1 }))).toBe(false)
		expect(sandboxesIdle(sandboxes({ creating: 1 }))).toBe(false)
		expect(sandboxesIdle(sandboxes({ ready: 0, parked: 0 }))).toBe(false)
		expect(sandboxesIdle(null)).toBe(false)
	})
})

describe('filters', () => {
	test('a count is a lower bound while some environments are undecided', async () => {
		const items = [environment('crm'), environment('notes', { ownerId: null })]
		const known = await loadFleet(everything, answering({ fleet: { items } }))
		expect([flagCount(known.rows, 'no-owner'), flagCount(known.rows, 'idle-sandboxes')]).toEqual(['1', '0'])
		const refused = await loadFleet(everything, answering({ fleet: { items }, instead: { 'principals.get': () => refusal(403, 'forbidden') } }))
		expect(flagCount(refused.rows, 'no-owner')).toBe('1+')
	})

	test('the search reads the application, the environment and the owner, within the chosen flag', async () => {
		const items = [environment('crm'), environment('notes', { env: 'stage', ownerId: 'bob' }), environment('wiki', { ownerId: null })]
		const { rows } = await loadFleet(everything, answering({ fleet: { items } }))
		const apps = (flag: FleetFlag | null, query: string) => visibleFleet(rows, flag, query).map(({ env }) => env.appId)
		expect(apps(null, 'CRM')).toEqual(['crm'])
		expect(apps(null, 'stage')).toEqual(['notes'])
		expect(apps(null, ' bob@example ')).toEqual(['notes'])
		expect(apps('no-owner', '')).toEqual(['wiki'])
		expect(apps('no-owner', 'crm')).toEqual([])
	})

	test('the active flag says what it means, and no other does', async () => {
		const data = await loadFleet(everything, answering({ fleet: { items: [environment('crm')] } }))
		expect(render(data, 'unused')).toContain(`in the last ${UNUSED_AFTER_DAYS} nobody signed in and nothing was released`)
		expect(render(data, 'idle-sandboxes')).toContain('every one of them is parked')
		expect(render(data)).not.toContain('nobody signed in')
	})

	test('no environment and no match read differently', async () => {
		expect(render(await loadFleet(everything, answering({})))).toContain('No environments yet')
		expect(render(await loadFleet(everything, answering({ fleet: { items: [environment('crm')] } })), null, 'zzz')).toContain('No environments match')
	})
})

describe('a row', () => {
	const row = async (overrides: Partial<FleetEnvironmentDto>, answers: Answers = {}) =>
		render(await loadFleet(everything, answering({ ...answers, fleet: { items: [environment('crm', overrides)] } })))

	test('sums the errors of its enabled sources, reads their milliseconds, and links only to a single source', async () => {
		const worker = activity('crm', { openIssues: 5, lastEventAt: (NOW - 60) * 1000 }, 'worker')
		const off = activity('crm', { openIssues: 100 }, 'off')
		const disabled = { ...off, source: { ...off.source, enabled: false } }
		const several = await row({}, { sources: [activity('crm'), worker, disabled] })
		expect(cell(several, 'Errors')).toBe('7 openlast 1m ago')
		expect(several).not.toContain('source=')
		const single = await row({}, { sources: [activity('crm'), disabled] })
		expect(single).toContain('window=all')
		expect(single).toContain('source=source-crm')
		expect(cell(await row({}), 'Errors')).toBe('No telemetry')
	})

	test("states Control's facts of its state and framework", async () => {
		expect(cell(await row({}), 'State and framework')).toBe('Published1.2.0')
		expect(cell(await row({ suspendedAt: NOW - 3 * DAY }), 'State and framework')).toContain('Offline · 3d ago')
		expect(cell(await row({ published: null, framework: null }), 'State and framework')).toBe('Not published')
		expect(cell(await row({ framework: null }), 'State and framework')).toContain('framework unknown')
		expect(cell(await row({ framework: { release: '0.9.0', standing: 'refused' } }), 'State and framework')).toContain('0.9.0 refused')
	})

	test("sends an environment Control does not back up to the provider's page, and tells it from no access, no backup yet and a schedule switched off", async () => {
		const elsewhere = await row({ backup: null })
		expect(cell(elsewhere, 'Last backup')).toBe('Provider backups')
		expect(elsewhere).toContain('href="/settings/backups"')
		expect(cell(await row({ backup: undefined }), 'Last backup')).toBe('Not readable')
		expect(cell(await row({ backup: { lastSucceededAt: null, daily: true } }), 'Last backup')).toBe('Never')
		expect(cell(await row({ backup: { lastSucceededAt: NOW - 7200, daily: false } }), 'Last backup')).toBe('2h agodaily off')
		// On its operator's Postgres the backups are the operator's: neither "Never" nor the provider's page.
		const operator = await row({ backup: null, storage: 'postgres' })
		expect(cell(operator, 'Last backup')).toBe('Operator&#x27;s backups')
		expect(cell(operator, 'Last backup')).not.toContain('Never')
	})

	test('says what development keeps open, and nothing where there is nothing', async () => {
		const dev = await row({ env: 'dev', kind: 'dev', sandboxes: sandboxes({ parked: 1 }), workspaces: { open: 1, oldestCreatedAt: NOW - 4 * DAY } })
		const text = dev.replace(/<[^>]+>/g, '')
		expect(text).toContain('Dev sandboxes: 1 ready, 1 parked, oldest use 1d ago')
		expect(text).toContain('1 open workspace, oldest 4d ago')
		expect((await row({})).replace(/<[^>]+>/g, '')).not.toContain('Dev sandboxes')
	})

	test('names the releasing person only when they are an owner the page already read', async () => {
		expect(cell(await row({}), 'Last release')).toContain('ada surname')
		expect(cell(await row({ lastRelease: run(NOW - DAY, { actor: 'user:eve' }) }), 'Last release')).toContain('by a person')
		expect(cell(await row({ lastRelease: run(NOW - DAY, { actor: 'webhook:connection' }) }), 'Last release')).toContain('by a push')
	})
})

test('a sandbox host whose dev environment is gone is told apart from the environments and opens its namespace', async () => {
	const html = render(await loadFleet(everything, answering({ fleet: { items: [environment('crm')], orphanedSandboxHosts: ['old-apps'] } })))
	expect(html).toContain('A namespace keeps a dev sandbox host with no dev environment')
	expect(html).toContain('href="/namespaces/old-apps"')
})
