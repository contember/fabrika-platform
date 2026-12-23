// Each environment's data state shows on the Applications list and the console overview, keyed by application and
// environment, and a state that needs a person is listed in "Needs attention", linking to its Data tab.

import { buildRouteTree, createMemoryNavigationAdapter, Router } from '@buzola/router'
import { BuzolaProvider } from '@buzola/router/react'
import type { RpcFetch } from '@fabrika/app'
import type { AppDto, AppEnvDto, AppSecretDto, ConsoleAccessDto, DataOperationDto, FleetDto, FleetEnvironmentDto } from '@fabrika/control-contract'
import {
	INSTALLATION_ENVIRONMENT,
	type OperationsHealthCheckDto,
	type OperationsHealthState,
	type OperationsIssueSummaryDto,
	type OperationsSourceHealthDto,
} from '@fabrika/operations-contract/operator-api'
import { describe, expect, test } from 'bun:test'
import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { z } from 'zod'
import { environmentKey, useEnvironmentStatesAcross } from '../components/app/AppFrame'
import { WaitingApprovals } from '../components/app/WaitingApprovals'
import { InFlight } from '../components/overview/Activity'
import { Applications } from '../components/overview/Applications'
import { Attention } from '../components/overview/Attention'
import { ApiError } from '../lib/api'
import type { ConsoleCaller } from '../lib/console-access'
import { ConsoleAccessContext } from '../lib/console-caller'
import type { EnvironmentState } from '../lib/environment-state'
import { loadOverview, type OverviewData, type OverviewRead } from '../lib/overview'
import approvalPage from '../routes/approvals/detail'
import dataPage from '../routes/apps/data'
import appPage, { EnvironmentRow } from '../routes/apps/detail'
import appsPage, { ApplicationStates, environmentsFailure, type EnvironmentsRead, waitingByApp } from '../routes/apps/index'
import secretsPage from '../routes/apps/secrets'
import fleetPage from '../routes/fleet'
import errorsPage from '../routes/operations/errors/index'
import healthPage, { sortedRows, sourceNote, sourceRow } from '../routes/operations/health/index'
import runsPage from '../routes/runs/index'

const pageRegistry = {
	apps: appsPage.route,
	'apps/detail': appPage.route,
	'apps/data': dataPage.route,
	'apps/secrets': secretsPage.route,
	'approvals/detail': approvalPage.route,
	fleet: fleetPage.route,
	runs: runsPage.route,
	'operations/health': healthPage.route,
	'operations/errors': errorsPage.route,
}

const render = (node: ReactNode, access: ConsoleAccessDto | null = null): string =>
	renderToStaticMarkup(
		<BuzolaProvider
			router={new Router({
				routes: buildRouteTree([{ path: '/', component: () => null, isIndex: true }]),
				adapter: createMemoryNavigationAdapter(),
				pageRegistry,
			})}
		>
			<ConsoleAccessContext.Provider value={access}>{node}</ConsoleAccessContext.Provider>
		</BuzolaProvider>,
	)

const environment = (appId: string, env: string): AppEnvDto => ({
	appId,
	env,
	kind: 'standard',
	domain: null,
	publicOrigin: null,
	crossOrigins: [],
	triggerRef: null,
	authoring: false,
	protected: false,
	publishedRunId: null,
	deviationSubjects: [],
	surface: [],
	namespaceId: null,
	provider: 'zerops',
	target: { provider: 'zerops', version: 1, payload: {} },
	artifact: { provider: 'zerops', version: 1, payload: {} },
	createdAt: 0,
})

const readingAt = (appId: string, actions: string[]): ConsoleAccessDto => ({
	principal: null,
	global: [],
	scopes: [{ type: 'app', value: appId, actions }],
})

const cell = (
	appId: string,
	read: EnvironmentsRead,
	states: ReadonlyMap<string, EnvironmentState>,
	access: ConsoleAccessDto | null = null,
	waiting?: ReadonlyMap<string, string>,
) => render(<ApplicationStates appId={appId} read={read} states={states} waiting={waiting} />, access)

describe("the Applications list's State column", () => {
	const envs = [environment('notes', 'prod'), environment('notes', 'test')]

	test('a refused environment list reads as not readable, any other failure as unavailable', () => {
		const refusal = (httpStatus: number) => new ApiError({ type: 'error', httpStatus, message: 'refused' })
		expect(environmentsFailure(refusal(403))).toBe('forbidden')
		expect(environmentsFailure(refusal(404))).toBe('forbidden')
		expect(environmentsFailure(refusal(500))).toBe('unavailable')
		expect(environmentsFailure(new TypeError('Failed to fetch'))).toBe('unavailable')
	})

	test('each environment shows its lamp and label, linked to its Data tab', () => {
		const html = cell('notes', { kind: 'read', items: envs }, new Map([[environmentKey('notes', 'prod'), { kind: 'mode', mode: 'closed' }]]))
		expect(html).toContain('href="/apps/notes/data/prod"')
		expect(html).toContain('href="/apps/notes/data/test"')
		expect(html).toContain('title="Open the data of prod"')
		expect(html).toContain('<span class="sr-only">: open the data of prod</span>')
		// The name opens the application, not its database: a first click on "prod" means the environment.
		expect(html).toContain('<a href="/apps/notes" title="Open notes on its overview"><strong>prod</strong></a>')
		expect(html).toContain('status-stop')
		expect(html).toContain('Closed')
		// An environment whose state has not answered reads as such, and holds nothing else.
		expect(html).toContain('Reading…')
	})

	test('an environment whose data the caller may not read is plain text, not a link', () => {
		const html = cell('notes', { kind: 'read', items: envs }, new Map(), readingAt('other', ['data.read']))
		expect(html).toContain('<strong>prod</strong>')
		expect(html).not.toContain('/apps/notes/data/')
	})

	test('an environment list that has not answered, failed, was refused or is empty says which', () => {
		expect(cell('notes', { kind: 'reading' }, new Map())).toContain('Reading…')
		expect(cell('notes', { kind: 'failed', reason: 'unavailable' }, new Map())).toContain('Environments unavailable')
		expect(cell('notes', { kind: 'failed', reason: 'forbidden' }, new Map())).toContain('Environments not readable')
		expect(cell('notes', { kind: 'read', items: [] }, new Map())).toContain('No environments')
	})

	test('two applications with the same environment name keep their own state', () => {
		const crm = [environment('crm', 'prod')]
		const notes = [environment('notes', 'prod')]
		// Only notes' data is readable: crm's prod is not asked and says so, notes' prod waits for its read.
		function Both() {
			const states = useEnvironmentStatesAcross([...crm, ...notes])
			return (
				<>
					<ApplicationStates appId="crm" read={{ kind: 'read', items: crm }} states={states} />
					<ApplicationStates appId="notes" read={{ kind: 'read', items: notes }} states={states} />
				</>
			)
		}
		const html = render(<Both />, readingAt('notes', ['data.read']))
		const [crmCell = '', notesCell = ''] = html.split('aria-label="Environments of notes"')
		expect(crmCell).toContain('State not readable')
		expect(crmCell).not.toContain('Reading…')
		expect(notesCell).toContain('Reading…')
		expect(notesCell).not.toContain('State not readable')
	})
})

const application = (id: string): AppDto => ({
	id,
	repoUrl: `https://example.test/${id}`,
	defaultBranch: 'main',
	workerDir: null,
	buildCmd: null,
	configPath: null,
	githubInstallationId: null,
	createdAt: 1,
})

const failedRestore: DataOperationDto = {
	id: 'op-1',
	appId: 'crm',
	env: 'test',
	kind: 'restore',
	step: 'restrict',
	targetMode: 'closed',
	generation: 3,
	state: 'failed',
	errorCode: 'restore_failed',
	actor: 'principal-1',
	createdAt: 1_790_000_000,
	updatedAt: 1_790_000_010,
	finishedAt: 1_790_000_010,
	recoversOperationId: null,
	resolution: null,
	runId: null,
	recordsBookmark: false,
	migrationFailure: null,
	revertRunId: null,
	candidateRecovered: false,
}

const requestBody = z.object({ method: z.string(), input: z.unknown() })
const appInput = z.object({ appId: z.string() })
const caller: ConsoleCaller = { access: null, iam: { kind: 'installation' }, administersPeople: false }

const fleetEnvironment = (appId: string, env: string): FleetEnvironmentDto => ({
	appId,
	env,
	kind: 'standard',
	domain: null,
	publicOrigin: null,
	protected: false,
	authoring: false,
	ownerId: null,
	namespaceId: null,
	createdAt: 0,
	published: null,
	lastRelease: null,
	framework: null,
	sandboxes: null,
	workspaces: { open: 0, oldestCreatedAt: null },
	backup: null,
})

/** An installation of crm and notes, each with prod and test, and nothing else to attend to. */
const fetchOverview: RpcFetch = async (_url, init) => {
	const body = requestBody.parse(JSON.parse(String(init?.body)))
	switch (body.method) {
		case 'apps.list':
			return Response.json({ result: { items: [application('crm'), application('notes')] } })
		case 'fleet.list': {
			const items = ['crm', 'notes'].flatMap((appId) => [fleetEnvironment(appId, 'prod'), fleetEnvironment(appId, 'test')])
			return Response.json({ result: { platform: { release: '1.2.0', floor: '1.0' }, items, orphanedSandboxHosts: [] } satisfies FleetDto })
		}
		case 'health':
			return Response.json({ result: { sources: [] } })
		case 'issues':
			return Response.json({ result: { items: [], nextCursor: null, summary: { total: 0, open: 0, resolved: 0, ignored: 0 } } })
		default:
			return Response.json({ result: { items: [], nextCursor: null } })
	}
}

const STATES: ReadonlyMap<string, EnvironmentState> = new Map([
	[environmentKey('crm', 'prod'), { kind: 'mode', mode: 'closed' }],
	[environmentKey('crm', 'test'), { kind: 'operation', operation: failedRestore }],
	[environmentKey('notes', 'prod'), { kind: 'serving', published: true, source: 'object' }],
	[environmentKey('notes', 'test'), { kind: 'boot-failure', at: '2026-10-24T09:30:00.000Z' }],
])

const attention = (data: OverviewData, states: ReadonlyMap<string, EnvironmentState>): string => render(<Attention data={data} states={states} />)

describe('the console overview', () => {
	test("the applications table shows each environment's data state, linked to its Data tab", async () => {
		const data = await loadOverview(caller, fetchOverview)
		const html = render(<Applications data={data} states={STATES} />)
		expect(html).toContain('<th>State</th>')
		expect(html).toContain('href="/apps/crm/data/prod"')
		// Each link names its environment for a screen reader, not only "Closed".
		expect(html).toContain('<span class="sr-only">crm / prod data:</span>')
		expect(html).toContain('Closed')
		expect(html).toContain('Restore failed')
		expect(html).toContain('Fails to boot')
		// A serving environment is "Live": "open" is what Errors calls an unresolved issue.
		expect(html).toContain('Live')
		expect(html).not.toContain('>Open<')
	})

	test('a state the caller may not read is not a link to its Data tab', async () => {
		const data = await loadOverview(caller, fetchOverview)
		data.caller = { ...caller, access: readingAt('notes', ['data.read']) }
		const html = render(<Applications data={data} states={new Map()} />)
		expect(html).toContain('href="/apps/notes/data/prod"')
		expect(html).not.toContain('/apps/crm/data/')
	})

	test('"Needs attention" lists a closed, a failing and a booting-failure environment, and not an open one', async () => {
		const data = await loadOverview(caller, fetchOverview)
		const html = attention(data, STATES)
		expect(html).toContain('crm / prod: Closed')
		expect(html).toContain('href="/apps/crm/data/prod"')
		expect(html).toContain('crm / test: Restore failed')
		expect(html).toContain('href="/apps/crm/data/test"')
		expect(html).toContain('notes / test: Fails to boot')
		expect(html).toContain('href="/apps/notes/data/test"')
		expect(html).not.toContain('href="/apps/notes/data/prod"')
		// Production first: a closed production environment outranks a failure in test.
		expect(html.indexOf('crm / prod')).toBeLessThan(html.indexOf('notes / test'))
	})

	test('an environment still being read says so instead of reporting nothing to do', async () => {
		const data = await loadOverview(caller, fetchOverview)
		const html = attention(data, new Map([[environmentKey('crm', 'prod'), { kind: 'reading' }]]))
		expect(html).toContain('Checking environment states…')
		expect(html).not.toContain('No attention items in the visible data.')
	})

	test('an environment that is not readable, offline or serving needs no one', async () => {
		const data = await loadOverview(caller, fetchOverview)
		const quiet: ReadonlyMap<string, EnvironmentState> = new Map([
			[environmentKey('crm', 'prod'), { kind: 'suspended', at: 1_790_000_000 }],
			[environmentKey('crm', 'test'), { kind: 'unknown', reason: 'not-allowed' }],
			[environmentKey('notes', 'prod'), { kind: 'serving', published: false, source: 'control' }],
		])
		const html = attention(data, quiet)
		expect(html).not.toContain('/data/')
		expect(html).toContain('No attention items in the visible data.')
	})

	test('an unavailable state read is disclosed rather than read as nothing to do', async () => {
		const data = await loadOverview(caller, fetchOverview)
		const html = attention(data, new Map([[environmentKey('crm', 'prod'), { kind: 'unknown', reason: 'unavailable' }]]))
		expect(html).toContain('Some checks could not be read')
	})
})

const secret = (appId: string, name: string, env: string | null): AppSecretDto => ({
	appId,
	env,
	name,
	storage: 'vault',
	valueRef: `vault:${appId}-${name}-${env ?? 'all'}`,
	createdAt: 0,
})

/** `fetchOverview`, whose crm holds these secrets; `secretsFail` answers the secrets read with that status instead. */
const withSecrets = (secrets: AppSecretDto[], secretsFail: number | null = null): RpcFetch => async (url, init) => {
	const body = requestBody.parse(JSON.parse(String(init?.body)))
	if (body.method !== 'apps.secrets.list') return fetchOverview(url, init)
	if (secretsFail !== null) return Response.json({ error: { type: 'error', message: 'no' } }, { status: secretsFail })
	const { appId } = appInput.parse(body.input)
	return Response.json({ result: { items: appId === 'crm' ? secrets : [], nextCursor: null } })
}

describe("the overview's missing secrets", () => {
	test('a secret set on one environment only is listed as missing on the other, linked to Secrets', async () => {
		const data = await loadOverview(caller, withSecrets([secret('crm', 'PAYMENT_API_KEY', 'prod'), secret('crm', 'SESSION_KEY', 'prod')]))
		const html = attention(data, new Map())
		expect(html).toContain('crm / test: 2 secrets missing')
		expect(html).toContain('PAYMENT_API_KEY, SESSION_KEY are set on another environment, not on test')
		expect(html).toContain('href="/apps/crm/secrets"')
		expect(html).not.toContain('crm / prod: ')
	})

	test('a secret only a deleted environment held is no gap: no current environment has it', async () => {
		const data = await loadOverview(caller, withSecrets([secret('crm', 'OLD_KEY', 'stage')]))
		expect(attention(data, new Map())).not.toContain('missing')
	})

	test('a value for all environments, or an own value everywhere, leaves no gap', async () => {
		const data = await loadOverview(
			caller,
			withSecrets([secret('crm', 'A', null), secret('crm', 'A', 'prod'), secret('crm', 'B', 'prod'), secret('crm', 'B', 'test')]),
		)
		expect(attention(data, new Map())).not.toContain('missing')
	})

	test('secrets are not read where the caller may not manage them, and a failed read is disclosed', async () => {
		const scoped: ConsoleCaller = {
			...caller,
			access: { ...readingAt('notes', ['secret.manage']), global: ['app.manage', 'namespace.manage', 'deploy.read'] },
		}
		const refused = await loadOverview(scoped, withSecrets([secret('crm', 'A', 'prod')]))
		expect(refused.secrets.get('crm')?.problem).toBe('forbidden')
		expect(refused.secrets.get('notes')?.problem).toBeNull()

		const failed = await loadOverview(caller, withSecrets([], 500))
		expect(attention(failed, new Map())).toContain('Some checks could not be read')
	})
})

const waiting = (appId: string, env: string) => ({
	run: {
		id: `run-${appId}-${env}`,
		appId,
		env,
		ref: 'refs/heads/main',
		commitSha: '35d7f69'.padEnd(40, '0'),
		trigger: 'webhook',
		actor: null,
		status: 'awaiting_approval',
		exitCode: null,
		externalRunId: null,
		logKey: null,
		createdAt: 1,
		startedAt: null,
		finishedAt: null,
		cancelRequestedAt: null,
	},
	changes: [
		{ effect: 'widens', review: 'closer', line: 'Migration `0001_init.sql` declares function `trim`' },
		{ effect: 'narrows', line: 'Endpoint `a` body limit changes' },
	],
})

/** `fetchOverview` with one deploy of crm prod waiting for approval. */
const withWaiting: RpcFetch = async (url, init) => {
	const body = requestBody.parse(JSON.parse(String(init?.body)))
	if (body.method === 'approvals.list') return Response.json({ result: { items: [waiting('crm', 'prod')] } })
	return fetchOverview(url, init)
}

describe("the overview's waiting deploy", () => {
	test('is summarized in plain words, as the application page summarizes it, without a raw change line', async () => {
		const data = await loadOverview(caller, withWaiting)
		const html = attention(data, new Map())
		expect(html).toContain('crm / prod · Deploy of 35d7f69: more access in 1 place, less access in 1 place')
		expect(html).not.toContain('Migration')
		expect(html).not.toContain('widening')
		expect(render(<WaitingApprovals waiting={data.approvals.data?.items ?? []} />)).toContain(
			'Deploy of 35d7f69: more access in 1 place, less access in 1 place',
		)
	})

	test('is not repeated under In flight', async () => {
		const data = await loadOverview(caller, withWaiting)
		expect(render(<InFlight data={data} />)).not.toContain('approval')
	})
})

const source = (appId: string, env: string, telemetryState: OperationsHealthState): OperationsSourceHealthDto => ({
	source: { id: `src-${appId}-${env}`, appId, environment: env, serviceKey: 'app', displayName: appId, publicOrigin: null, enabled: true },
	httpChecks: [],
	telemetryState,
})

const issue = (appId: string, env: string): OperationsIssueSummaryDto => ({
	id: `issue-${appId}-${env}`,
	source: source(appId, env, 'healthy').source,
	title: 'TypeError',
	culprit: null,
	level: 'error',
	status: 'open',
	assignedTo: null,
	regressedAt: null,
	firstSeen: 1,
	lastSeen: 1,
	count: 1,
	trend: [],
})

/** `fetchOverview` whose Operations knows these sources and open issues. */
const withTelemetry = (sources: OperationsSourceHealthDto[], issues: OperationsIssueSummaryDto[]): RpcFetch => async (url, init) => {
	const body = requestBody.parse(JSON.parse(String(init?.body)))
	if (body.method === 'health') return Response.json({ result: { sources } })
	if (body.method === 'issues') {
		return Response.json({ result: { items: issues, nextCursor: null, summary: { total: 0, open: 0, resolved: 0, ignored: 0 } } })
	}
	return fetchOverview(url, init)
}

/** One environment's Errors cell of the console overview: the text between its row's last two cells. */
const errorsCell = (html: string, appId: string, env: string): string => {
	const row = html.split(/<tr[ >]/).find((candidate) => candidate.includes(`href="/apps/${appId}"`) && candidate.includes(`>${env}<`)) ?? ''
	return row.slice(row.lastIndexOf('<td>'))
}

describe('the Health page', () => {
	test('one lamp per source says its state and why, and the sources in trouble come first', () => {
		const rows = sortedRows([source('crm', 'prod', 'healthy'), source('crm', 'test', 'failed'), source('notes', 'prod', 'degraded')], 0)
		expect(rows.map((row) => [row.source.source.id, row.lamp, row.text])).toEqual([
			['src-crm-test', 'stop', 'Telemetry failed'],
			['src-notes-prod', 'run', 'Telemetry degraded'],
			['src-crm-prod', 'ok', 'Telemetry healthy'],
		])
	})

	test('a stale signal is trouble and sorts ahead of a disabled source listed before it', () => {
		const disabled = source('crm', 'prod', 'healthy')
		const rows = sortedRows([{ ...disabled, source: { ...disabled.source, enabled: false } }, source('notes', 'prod', 'stale')], 0)
		expect(rows.map((row) => row.text)).toEqual(['Telemetry stale', 'Disabled'])
	})

	test('an HTTP check worse than the telemetry is the reason the lamp gives', () => {
		const check: OperationsHealthCheckDto = {
			id: 'check',
			sourceId: 'src-crm-prod',
			path: '/healthz',
			enabled: true,
			intervalMs: 30_000,
			timeoutMs: 5_000,
			expectedStatus: 200,
			failureThreshold: 3,
			recoveryThreshold: 2,
			staleAfterMs: 90_000,
			current: { state: 'failed', observedAt: 1_000, latencyMs: 2, detailCode: 'http_500', consecutiveFailures: 3, consecutiveSuccesses: 0 },
			history: [],
		}
		const failing = { ...source('crm', 'prod', 'healthy'), httpChecks: [check] }
		expect(sourceRow(failing, 2_000)).toMatchObject({ lamp: 'stop', text: 'HTTP failing', telemetry: 'healthy' })
	})

	test("the installation's own source is named, not shown by its reserved coordinate", () => {
		expect(sourceNote(source('iam', INSTALLATION_ENVIRONMENT, 'healthy'))).toBe('the installation itself')
		expect(sourceNote(source('crm', 'prod', 'healthy'))).toBe('prod · app')
	})

	test('a disabled source is quiet, whatever its telemetry said', () => {
		const disabled = source('crm', 'prod', 'failed')
		expect(sourceRow({ ...disabled, source: { ...disabled.source, enabled: false } }, 0)).toMatchObject({ lamp: 'idle', text: 'Disabled' })
	})
})

describe('a row that opens its application', () => {
	test('holds exactly one way in, the stretched subject link', async () => {
		const data = await loadOverview(caller, fetchOverview)
		const rows = render(<Applications data={data} states={new Map()} />).split('<tr class="row-link"').slice(1).map((row) =>
			row.slice(0, row.indexOf('</tr>'))
		)
		expect(rows.length).toBeGreaterThan(0)
		for (const row of rows) expect(row.split('row-link-target').length - 1).toBe(1)
	})
})

describe("the console overview's State and Errors", () => {
	test('a published environment the console cannot reach the data of says so under its state', async () => {
		const data = await loadOverview(caller, fetchOverview)
		const html = render(
			<Applications data={data} states={new Map([[environmentKey('crm', 'prod'), { kind: 'serving', published: true, source: 'control' }]])} />,
		)
		expect(html).toContain('Published')
		expect(html).toContain('The console cannot read its data state')
		expect(render(<Applications data={data} states={STATES} />)).not.toContain('cannot read its data state')
	})

	test('recorded errors under stale telemetry are a count with its caveat, not "Unknown"', async () => {
		const data = await loadOverview(caller, withTelemetry([source('crm', 'prod', 'stale')], [issue('crm', 'prod')]))
		const cell = errorsCell(render(<Applications data={data} states={new Map()} />), 'crm', 'prod')
		expect(cell).toContain('1 open')
		expect(cell).toContain('Telemetry not current')
		expect(cell).not.toContain('Unknown')
	})

	test('none recorded is "Unknown" while telemetry is not current or absent, and none only while it is', async () => {
		const data = await loadOverview(caller, withTelemetry([source('crm', 'prod', 'stale'), source('crm', 'test', 'healthy')], []))
		const html = render(<Applications data={data} states={new Map()} />)
		expect(errorsCell(html, 'crm', 'prod')).toContain('Unknown')
		expect(errorsCell(html, 'crm', 'prod')).toContain('Telemetry not current')
		expect(errorsCell(html, 'crm', 'test')).toContain('0 open')
		expect(errorsCell(html, 'notes', 'prod')).toContain('Unknown')
		expect(errorsCell(html, 'notes', 'prod')).toContain('No telemetry source')
	})
})

const notRead: OverviewRead<null> = { data: null, problem: null }

const row = (props: Partial<Parameters<typeof EnvironmentRow>[0]> = {}) =>
	render(
		<table>
			<tbody>
				<EnvironmentRow
					app={{ id: 'notes', defaultBranch: 'main' }}
					env={environment('notes', 'test')}
					state={{ kind: 'serving', published: true, source: 'control' }}
					published={null}
					last={notRead}
					errors={{ sources: [], open: 0 }}
					missingSecrets={[]}
					secretsUnavailable={false}
					loadedAt={1_790_000_000_000}
					{...props}
				/>
			</tbody>
		</table>,
	)

describe("the application overview's environment row", () => {
	test('names a missing secret and links to Secrets, as the console overview does', () => {
		const html = row({ missingSecrets: ['PAYMENT_API_KEY'] })
		expect(html).toContain('<code>PAYMENT_API_KEY</code> missing here')
		expect(html).toContain('href="/apps/notes/secrets"')
		expect(row()).not.toContain('missing here')
		expect(row({ secretsUnavailable: true })).toContain('Missing secrets could not be checked')
	})

	test('keeps the State cell to one lamp and one word, and puts the first issue under the name with the rest counted', () => {
		const cells = (html: string) => html.split('<td>')
		const html = row({
			state: { kind: 'boot-failure', at: '2026-10-24T11:00:00Z' },
			missingSecrets: ['PAYMENT_API_KEY', 'LEGACY_EXPORT_TOKEN', 'SMTP_PASSWORD'],
		})
		expect(cells(html)[2]).not.toContain('failed to boot')
		expect(cells(html)[1]).toContain('The application failed to boot')
		expect(cells(html)[1]).toContain('<summary>1 more</summary>')
		expect(cells(html)[1]).toContain('3 secrets <code>PAYMENT_API_KEY, LEGACY_EXPORT_TOKEN</code> and more missing here')
		// The failing boot leads; the secrets wait behind the count.
		expect(cells(html)[1]?.indexOf('failed to boot')).toBeLessThan(cells(html)[1]?.indexOf('<summary>') ?? 0)
	})

	test('says the console cannot read the data state of a published environment, and links Data', () => {
		const html = row()
		expect(html).toContain('Published')
		expect(html).toContain('The console cannot read its data state')
		expect(html).toContain('href="/apps/notes/data/test"')
	})

	test('shows runtime health beside the state', () => {
		expect(row()).toContain('Not monitored')
		expect(row({ errors: { sources: null, open: null } })).toContain('Health is not readable')
	})

	test('Errors says 0 open only when the count is known to be zero, as the console overview does', () => {
		// The row's cells: environment, state, health, running, last run, errors, deploy.
		const errors = (html: string) => html.split('<td>')[6] ?? ''
		expect(errors(row({ errors: { sources: [source('notes', 'test', 'healthy')], open: 0 } }))).toContain('0 open')
		const stale = errors(row({ errors: { sources: [source('notes', 'test', 'stale')], open: 0 } }))
		expect(stale).not.toContain('0 open')
		expect(stale).toContain('Unknown')
		expect(stale).toContain('Telemetry not current')
		expect(errors(row({ errors: { sources: [source('notes', 'test', 'stale')], open: 2 } }))).toContain('2 open')
		expect(errors(row({ errors: { sources: [], open: 0 } }))).toContain('No telemetry source')
	})

	test('does not repeat the waiting decision, which "Waiting for a decision" lists', () => {
		expect(row()).not.toContain('waits for a decision')
	})
})

describe("the Applications list's waiting decisions", () => {
	test('an environment with a deploy waiting for a decision links to its review', () => {
		const byApp = waitingByApp([waiting('crm', 'prod')])
		const html = cell('crm', { kind: 'read', items: [environment('crm', 'prod'), environment('crm', 'test')] }, new Map(), null, byApp.get('crm'))
		expect(html).toContain('href="/approvals/run-crm-prod"')
		expect(html).toContain('Decision waits')
		expect(html.split('Decision waits').length).toBe(2)
		expect(cell('notes', { kind: 'read', items: [environment('notes', 'prod')] }, new Map(), null, byApp.get('notes'))).not.toContain(
			'Decision waits',
		)
	})
})
