import { createRpcClient, RpcError, type RpcFetch } from '@fabrika/app'
import { type AppEnvDto, type AppSecretDto, CONTROL_ACTIONS, type FleetEnvironmentDto } from '@fabrika/control-contract'
import type { ApiKeyDetail, IamAdminRpcContract } from '@fabrika/iam-contract'
import { OPERATIONS_ACTIONS } from '@fabrika/operations-contract/access'
import type { OperationsSourceHealthDto } from '@fabrika/operations-contract/operator-api'
import { type AppNames, appNames as appNamesOf } from '../access/lib/app-names'
import { actorIdsToResolve, resolveActors } from '../access/lib/audit-actors'
import { grantHolderIds } from '../access/lib/audit-labels'
import { createOperationsClient } from '../operations/client'
import { createControlClient } from './api'
import { cellAt, layersByName } from './config-layers'
import { type ConsoleCaller, holdsAtApp, holdsGlobally, mayDo, mayOpen } from './console-access'
import { sharedGrantRequests } from './grant-requests-read'
import { runtimeHealth } from './health'
import { recentAuditChangePage } from './iam'
import { type WaitingDecisions, waitingDecisions } from './waiting-decisions'

export type OverviewRead<T> = { data: T; problem: null } | { data: null; problem: 'unavailable' | 'forbidden' }

/** A part of the overview: what its read answered, or that it has not answered yet. */
export type OverviewPart<T> = OverviewRead<T> | { data: null; problem: 'reading' }

export const READING = { data: null, problem: 'reading' } as const

/** Whether every one of these reads answered, with data or with a problem: what a section waits for. */
export function answered(...parts: readonly OverviewPart<unknown>[]): boolean {
	return parts.every((part) => part.problem !== 'reading')
}

/** Independent planes may refuse or fail without taking the whole overview down or looking empty. */
export async function overviewRead<T>(allowed: boolean, read: () => Promise<T>): Promise<OverviewRead<T>> {
	if (!allowed) return { data: null, problem: 'forbidden' }
	try {
		return { data: await read(), problem: null }
	} catch (cause) {
		return { data: null, problem: cause instanceof RpcError && cause.httpStatus === 403 ? 'forbidden' : 'unavailable' }
	}
}

export const OVERVIEW_RUN_LIMIT = 200
export const OVERVIEW_ISSUE_LIMIT = 100
export const OVERVIEW_KEY_LIMIT = 25
export const OVERVIEW_CHANGE_LIMIT = 6
/**
 * Applications the table shows before it links to the full list, so the panels below it stay within reach. Their
 * secrets and live data states, a call or more each, are read for these alone.
 */
export const OVERVIEW_APP_LIMIT = 8
/**
 * IAM audits every admin read, the console's own included, so a timed refresh reads Access again only after this
 * long; navigating to the page or pressing refresh reads it at once.
 */
export const OVERVIEW_ACCESS_REFRESH_MS = 10 * 60_000
/** A grant-request read this young, the rail's own one included, answers the overview's read of Access too. */
const OVERVIEW_GRANTS_SHARED_MS = 15_000

/** The Access half of the overview: everything it reads from IAM, and when its reads began. */
export interface OverviewAccess {
	keys: OverviewPart<{ items: ApiKeyDetail[]; limited: boolean }>
	audit: OverviewPart<Awaited<ReturnType<typeof recentAuditChangePage>>>
	auditActors: Awaited<ReturnType<typeof resolveActors>>
	grantRequests: OverviewPart<Awaited<ReturnType<typeof sharedGrantRequests>>>
	appNames: AppNames
	readAt: number
}

/**
 * Reads the Access half and gives each part to `publish` as it answers. `readsGrants` asks for the grant requests the
 * caller administers or made, which the Approvals page lists; IAM answers them to more callers than its Access pages.
 */
async function readAccess(
	allowed: boolean,
	readsGrants: boolean,
	viewer: string | null,
	fetcher: RpcFetch,
	publish: (part: Partial<OverviewAccess>) => void,
): Promise<void> {
	// IAM's 401 starts no sign-in: Control and Operations answer the same expired session, and their clients do.
	const iam = createRpcClient<IamAdminRpcContract>({ baseUrl: '/iam/admin/rpc', fetch: fetcher, bounceOnAuth: false })
	const audit = async (): Promise<void> => {
		const read = await overviewRead(allowed, () => recentAuditChangePage(OVERVIEW_CHANGE_LIMIT, fetcher))
		const items = read.data?.items ?? []
		// The actors and the holders of the grants the feed names: one audited read per distinct person. The names of its
		// applications, as the Access pages show them, are one more, and none when the feed is empty; failing, each keeps its id.
		const [auditActors, appNames] = await Promise.all([
			resolveActors([...new Set([...actorIdsToResolve(items), ...grantHolderIds(items)])], (principalId) => iam.principals.get({ principalId })),
			items.length === 0 ? new Map() : iam.apps.list().then((apps): AppNames => appNamesOf(apps.items), (): AppNames => new Map()),
		])
		publish({ audit: read, auditActors, appNames })
	}
	await Promise.all([
		overviewRead(allowed, async () => {
			// Each row carries its live credential, so expiry costs no read per key: every IAM read is an audited one.
			const page = await iam.apiKeys.list({ limit: OVERVIEW_KEY_LIMIT })
			return { items: page.items.filter((key) => key.status === 'active'), limited: page.nextCursor !== null }
		}).then((keys) => publish({ keys })),
		audit(),
		overviewRead(
			readsGrants,
			() => sharedGrantRequests(viewer, fetcher, OVERVIEW_GRANTS_SHARED_MS, () => iam.grantRequests.list({}).then((list) => list.items)),
		).then((grantRequests) => publish({ grantRequests })),
	])
}

type ControlClient = ReturnType<typeof createControlClient>
type OperationsClient = ReturnType<typeof createOperationsClient>
type Answer<T extends (...args: never[]) => Promise<unknown>> = OverviewPart<Awaited<ReturnType<T>>>

export interface OverviewData {
	caller: ConsoleCaller
	apps: Answer<ControlClient['apps']['list']>
	fleet: Answer<ControlClient['fleet']['list']>
	/** By application, once every one's read answered. */
	secrets: ReadonlyMap<string, OverviewRead<AppSecretDto[]>> | null
	namespaces: Answer<ControlClient['namespaces']['list']>
	runs: Answer<ControlClient['runs']['list']>
	activeRuns: Answer<ControlClient['runs']['list']>
	failures: Answer<ControlClient['runs']['latestFailures']>
	approvals: Answer<ControlClient['approvals']['list']>
	approvalRequests: OverviewPart<Awaited<ReturnType<ControlClient['approvals']['requests']['list']>>['items']>
	approvalPlans: OverviewPart<Awaited<ReturnType<ControlClient['approvals']['plans']['list']>>['items']>
	health: Answer<OperationsClient['health']>
	issues: Answer<OperationsClient['issues']>
	mailHeld: Answer<ControlClient['mail']['messages']['list']>
	mailFailed: Answer<ControlClient['mail']['messages']['list']>
	access: OverviewAccess
	/** When the newest of these answers arrived, in epoch milliseconds. */
	loadedAt: number
}

/** A running load of the overview: what it holds now, and `done` once every read answered. */
export interface OverviewLoad {
	current(): OverviewData
	/** Calls `listener` whenever a read answers, until the returned function is called. */
	subscribe(listener: () => void): () => void
	readonly done: Promise<OverviewData>
}

/**
 * Starts every plane's reads for the overview; each part is there as soon as its own read answers. `previous` is the
 * Access half of the last load, which a timed refresh passes: it is kept while younger than `OVERVIEW_ACCESS_REFRESH_MS`.
 */
export function startOverview(caller: ConsoleCaller, fetcher: RpcFetch = fetch, previous: OverviewAccess | null = null): OverviewLoad {
	// The shared clients: a session that expired while the page stayed open signs in again rather than reading as an outage.
	const control = createControlClient(fetcher)
	const operations = createOperationsClient(fetcher)
	const readsOperations = mayOpen(caller, 'operations')
	const readsMail = caller.access === null || holdsGlobally(caller.access, CONTROL_ACTIONS.MAIL_READ)
	// The installation-wide run lists need `deploy.read` held globally, which the page itself requires.
	const readsRuns = caller.access === null || holdsGlobally(caller.access, CONTROL_ACTIONS.DEPLOY_READ)
	const readsApprovals = mayOpen(caller, 'approvals')
	const kept = previous !== null && Date.now() - previous.readAt < OVERVIEW_ACCESS_REFRESH_MS ? previous : null

	let data: OverviewData = {
		caller,
		apps: READING,
		fleet: READING,
		secrets: null,
		namespaces: READING,
		runs: READING,
		activeRuns: READING,
		failures: READING,
		approvals: READING,
		approvalRequests: READING,
		approvalPlans: READING,
		health: READING,
		issues: READING,
		mailHeld: READING,
		mailFailed: READING,
		access: kept ?? { keys: READING, audit: READING, auditActors: new Map(), grantRequests: READING, appNames: new Map(), readAt: Date.now() },
		loadedAt: Date.now(),
	}
	const listeners = new Set<() => void>()
	const publish = (part: Partial<OverviewData>): void => {
		data = { ...data, ...part, loadedAt: Date.now() }
		for (const listener of listeners) listener()
	}

	const readApps = async (): Promise<void> => {
		const apps = await overviewRead(mayOpen(caller, 'apps'), () => control.apps.list())
		publish({ apps })
		// Secrets need `secret.manage` at the application; an application the caller may not manage them on is not read.
		const secrets = await Promise.all(
			(apps.data?.items ?? []).slice(0, OVERVIEW_APP_LIMIT).map(async (app): Promise<[string, OverviewRead<AppSecretDto[]>]> => {
				const allowed = caller.access === null || holdsAtApp(caller.access, CONTROL_ACTIONS.SECRET_MANAGE, app.id)
				return [app.id, await overviewRead(allowed, () => control.apps.secrets.list({ appId: app.id }).then((list) => list.items))]
			}),
		)
		publish({ secrets: new Map(secrets) })
	}
	const done = Promise.all([
		readApps(),
		overviewRead(mayOpen(caller, 'fleet'), () => control.fleet.list()).then((fleet) => publish({ fleet })),
		overviewRead(mayOpen(caller, 'namespaces'), () => control.namespaces.list()).then((namespaces) => publish({ namespaces })),
		overviewRead(readsRuns, () => control.runs.list({ limit: OVERVIEW_RUN_LIMIT })).then((runs) => publish({ runs })),
		overviewRead(readsRuns, () => control.runs.list({ statuses: ['pending', 'running'], limit: OVERVIEW_RUN_LIMIT }))
			.then((activeRuns) => publish({ activeRuns })),
		overviewRead(readsRuns, () => control.runs.latestFailures()).then((failures) => publish({ failures })),
		overviewRead(readsApprovals, () => control.approvals.list()).then((approvals) => publish({ approvals })),
		overviewRead(readsApprovals, () => control.approvals.requests.list().then((list) => list.items))
			.then((approvalRequests) => publish({ approvalRequests })),
		overviewRead(readsApprovals, () => control.approvals.plans.list().then((list) => list.items)).then((approvalPlans) => publish({ approvalPlans })),
		overviewRead(readsOperations, () => operations.health()).then((health) => publish({ health })),
		overviewRead(readsOperations, () => operations.issues({ status: 'open', window: 'all', sort: 'recent', limit: OVERVIEW_ISSUE_LIMIT }))
			.then((issues) => publish({ issues })),
		overviewRead(readsMail, () => control.mail.messages.list({ state: 'held' })).then((mailHeld) => publish({ mailHeld })),
		overviewRead(readsMail, () => control.mail.messages.list({ state: 'failed' })).then((mailFailed) => publish({ mailFailed })),
		kept === null
			? readAccess(
				mayOpen(caller, 'access'),
				readsApprovals,
				caller.access?.principal?.id ?? null,
				fetcher,
				(part) => publish({ access: { ...data.access, ...part } }),
			)
			: undefined,
	]).then(() => data)
	return {
		current: () => data,
		subscribe(listener) {
			listeners.add(listener)
			return () => void listeners.delete(listener)
		},
		done,
	}
}

/** The whole overview, once every read answered: what a refresh of the open page waits for. */
export function loadOverview(caller: ConsoleCaller, fetcher: RpcFetch = fetch, previous: OverviewAccess | null = null): Promise<OverviewData> {
	return startOverview(caller, fetcher, previous).done
}

/** Who the overview reads for, as Control names them; null for a credential bound to no principal, or Control unknown. */
export function overviewViewer(data: Pick<OverviewData, 'caller'>): string | null {
	return data.caller.access?.principal?.id ?? null
}

/**
 * What waits for the viewer's decision, for the first tile. Null when one of Control's three lists was not read: a
 * partial count would claim fewer than wait; so would one before IAM answered its grant requests. Refused or failed, those
 * are left out.
 */
export function overviewWaiting(
	data: Pick<OverviewData, 'caller' | 'approvals' | 'approvalRequests' | 'approvalPlans' | 'access' | 'loadedAt'>,
): WaitingDecisions | null {
	if (!answered(data.access.grantRequests)) return null
	if (data.approvals.data === null || data.approvalRequests.data === null || data.approvalPlans.data === null) return null
	return waitingDecisions(
		{
			approvals: data.approvals.data.items,
			requests: data.approvalRequests.data,
			plans: data.approvalPlans.data,
			grants: data.access.grantRequests.data,
		},
		overviewViewer(data),
		data.loadedAt / 1000,
	)
}

/** The environments of the applications the overview shows, application by application; none while they are not read. */
export function overviewEnvironments(data: Pick<OverviewData, 'apps' | 'fleet'>): FleetEnvironmentDto[] {
	const shown = data.apps.data?.items.slice(0, OVERVIEW_APP_LIMIT) ?? []
	return shown.flatMap((app) => data.fleet.data?.items.filter((env) => env.appId === app.id) ?? [])
}

/**
 * The secrets each environment lacks that another environment of its application has, by name: neither its own value
 * nor one for all environments. Control does not answer which secrets a release declares, so this is the gap the
 * Secrets tab marks "missing", not a deploy's verdict.
 */
export function missingSecrets(data: Pick<OverviewData, 'apps' | 'fleet' | 'secrets'>): { env: FleetEnvironmentDto; names: string[] }[] {
	const gaps: { env: FleetEnvironmentDto; names: string[] }[] = []
	const envs = overviewEnvironments(data)
	for (const env of envs) {
		const secrets = data.secrets?.get(env.appId)?.data
		if (secrets === undefined || secrets === null) continue
		const names = secretGaps(envs.filter((other) => other.appId === env.appId), secrets).get(env.env)
		if (names !== undefined) gaps.push({ env, names })
	}
	return gaps
}

/** The same gaps within one application: its current environments and its secrets, by environment name. */
export function secretGaps(envs: readonly Pick<AppEnvDto, 'env'>[], secrets: readonly AppSecretDto[]): Map<string, string[]> {
	const live = new Set(envs.map((env) => env.env))
	const rows = layersByName(secrets)
	const gaps = new Map<string, string[]>()
	for (const env of envs) {
		// A deleted environment's own secrets outlive it; only one a current environment holds makes a gap on another.
		const names = rows
			.filter((row) => [...row.byEnv.keys()].some((holder) => live.has(holder)) && cellAt(row, env.env).kind === 'missing')
			.map((row) => row.name)
		if (names.length > 0) gaps.set(env.env, names)
	}
	return gaps
}

export function isProduction(environment: string): boolean {
	return /^(prod|production)$/i.test(environment)
}

export function environmentSources(data: OverviewData, app: string, env: string): OperationsSourceHealthDto[] | null {
	if (data.health.data === null || !mayDo(data.caller.access, OPERATIONS_ACTIONS.READ, { app, env })) return null
	return data.health.data.sources.filter((source) => source.source.appId === app && source.source.environment === env && source.source.enabled)
}

export function productionHealth(data: OverviewData) {
	const environments = new Map<string, OperationsSourceHealthDto[]>()
	for (const source of data.health.data?.sources ?? []) {
		if (!source.source.enabled || !isProduction(source.source.environment)) continue
		const key = JSON.stringify([source.source.appId, source.source.environment])
		const group = environments.get(key) ?? []
		group.push(source)
		environments.set(key, group)
	}
	const states = [...environments.values()].map((sources) => runtimeHealth(sources, data.loadedAt))
	return {
		incidents: states.filter((health) => health.state === 'failed' || health.state === 'degraded').length,
		monitored: states.filter((state) => state.monitored).length,
	}
}

/** A bounded list reports a lower bound, including an empty slice whose older rows are unknown. */
export function boundedCount(count: number, limited: boolean): string {
	return `${count}${limited ? '+' : ''}`
}

const KEY_EXPIRY_WINDOW = 7 * 86_400

/**
 * The key's own expiry when it falls within a week or has passed (the key no longer works), else the nearest grant
 * expiry within a week either side: a lapsed grant stays a week, then it is history rather than something to act on.
 * An IAM whose list rows carry no `credential` yet answers grants only.
 */
export function expiringKey(key: ApiKeyDetail, now: number) {
	const expiry = key.credential?.expiresAt
	if (expiry !== undefined && expiry !== null && expiry <= now + KEY_EXPIRY_WINDOW) return { expiresAt: expiry, kind: 'Key' }
	const grantExpiry = key.grants.map((grant) => grant.expiresAt)
		.filter((value): value is number => value !== null && value > now - KEY_EXPIRY_WINDOW && value <= now + KEY_EXPIRY_WINDOW)
		.sort((a, b) => a - b)[0]
	return grantExpiry === undefined ? null : { expiresAt: grantExpiry, kind: 'Key permission' }
}

/** How long before the chart's window a run may have been created and still finish inside it, waiting for an approval. */
const DEPLOY_HISTORY_MARGIN = 7 * 86_400

/** Finished runs are bucketed by completion, on local calendar days (including DST changes). */
export function deployHistory(data: NonNullable<OverviewData['runs']['data']>, now: number) {
	const today = new Date(now)
	today.setHours(0, 0, 0, 0)
	const days = Array.from({ length: 14 }, (_, index) => {
		const date = new Date(today)
		date.setDate(date.getDate() - 13 + index)
		return { start: date.getTime() / 1000, ok: 0, failed: 0 }
	})
	for (const run of data.items) {
		if ((run.status !== 'succeeded' && run.status !== 'failed') || run.finishedAt === null || run.finishedAt > now / 1000) continue
		const day = [...days].reverse().find((day) => day.start <= (run.finishedAt ?? 0))
		if (day === undefined) continue
		if (run.status === 'succeeded') day.ok++
		else day.failed++
	}
	// The API orders by creation: a sample whose oldest run predates the window by the margin holds every run that
	// finished inside it, except one that waited longer than the margin.
	const oldest = data.items.at(-1)
	const windowStart = days[0]?.start ?? now / 1000
	const limited = data.nextCursor !== null && (oldest === undefined || oldest.createdAt > windowStart - DEPLOY_HISTORY_MARGIN)
	return { days, limited }
}
