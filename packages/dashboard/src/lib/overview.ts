import { createRpcClient, RpcError, type RpcFetch } from '@fabrika/app'
import { type AppEnvDto, type AppSecretDto, CONTROL_ACTIONS, type RunDto } from '@fabrika/control-contract'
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
 * Applications whose environments the table reads; past this it links to the full list. Control answers one
 * application's environments per call (docs/backlog/190), and each published run outside the run window is one more.
 */
export const OVERVIEW_APP_LIMIT = 8
/**
 * IAM audits every admin read, the console's own included, so a timed refresh reads Access again only after this
 * long; navigating to the page or pressing refresh reads it at once.
 */
export const OVERVIEW_ACCESS_REFRESH_MS = 10 * 60_000
/** A grant-request read this young, the rail's own one included, answers the overview's read of Access too. */
const OVERVIEW_GRANTS_SHARED_MS = 15_000

/**
 * The Access half of the overview: everything it reads from IAM, and when. `readsGrants` asks for the grant requests
 * the caller administers or made, which the Approvals page lists; IAM answers them to more callers than its Access pages.
 */
async function readAccess(allowed: boolean, readsGrants: boolean, viewer: string | null, fetcher: RpcFetch) {
	// IAM's 401 starts no sign-in: Control and Operations answer the same expired session, and their clients do.
	const iam = createRpcClient<IamAdminRpcContract>({ baseUrl: '/iam/admin/rpc', fetch: fetcher, bounceOnAuth: false })
	const auditPromise = overviewRead(allowed, () => recentAuditChangePage(OVERVIEW_CHANGE_LIMIT, fetcher))
	const [keys, audit, auditActors, grantRequests, appNames] = await Promise.all([
		overviewRead(allowed, async () => {
			// Each row carries its live credential, so expiry costs no read per key: every IAM read is an audited one.
			const page = await iam.apiKeys.list({ limit: OVERVIEW_KEY_LIMIT })
			return { items: page.items.filter((key) => key.status === 'active'), limited: page.nextCursor !== null }
		}),
		auditPromise,
		auditPromise.then((read) => {
			// The actors and the holders of the grants the feed names: one audited read per distinct person.
			const items = read.data?.items ?? []
			const ids = [...new Set([...actorIdsToResolve(items), ...grantHolderIds(items)])]
			return resolveActors(ids, (principalId) => iam.principals.get({ principalId }))
		}),
		overviewRead(
			readsGrants,
			() => sharedGrantRequests(viewer, fetcher, OVERVIEW_GRANTS_SHARED_MS, () => iam.grantRequests.list({}).then((list) => list.items)),
		),
		auditPromise.then(async (read): Promise<AppNames> => {
			// The names of the applications the feed names, as the Access pages show them: one more audited read, and none
			// when the feed is empty. Failing, every application keeps its id.
			if ((read.data?.items.length ?? 0) === 0) return new Map()
			try {
				return appNamesOf((await iam.apps.list()).items)
			} catch {
				return new Map()
			}
		}),
	])
	return { keys, audit, auditActors, grantRequests, appNames, readAt: Date.now() }
}

export type OverviewAccess = Awaited<ReturnType<typeof readAccess>>

/**
 * Every plane's reads for the overview. `previous` is the Access half of the last load, which a timed refresh passes:
 * it is kept while younger than `OVERVIEW_ACCESS_REFRESH_MS`.
 */
export async function loadOverview(caller: ConsoleCaller, fetcher: RpcFetch = fetch, previous: OverviewAccess | null = null) {
	// The shared clients: a session that expired while the page stayed open signs in again rather than reading as an outage.
	const control = createControlClient(fetcher)
	const operations = createOperationsClient(fetcher)
	const readsOperations = mayOpen(caller, 'operations')
	const readsAccess = mayOpen(caller, 'access')
	const readsMail = caller.access === null || holdsGlobally(caller.access, CONTROL_ACTIONS.MAIL_READ)
	// The installation-wide run lists need `deploy.read` held globally, which the page itself requires.
	const readsRuns = caller.access === null || holdsGlobally(caller.access, CONTROL_ACTIONS.DEPLOY_READ)
	const readsApprovals = mayOpen(caller, 'approvals')
	const accessPromise = previous !== null && Date.now() - previous.readAt < OVERVIEW_ACCESS_REFRESH_MS
		? Promise.resolve(previous)
		: readAccess(readsAccess, readsApprovals, caller.access?.principal?.id ?? null, fetcher)
	const appsPromise = overviewRead(mayOpen(caller, 'apps'), () => control.apps.list())
	const environmentsPromise = appsPromise.then(async (apps) => {
		const environments = new Map<string, OverviewRead<Awaited<ReturnType<typeof control.apps.environments.list>>>>()
		await Promise.all(
			(apps.data?.items ?? []).slice(0, OVERVIEW_APP_LIMIT).map(async (app) => {
				environments.set(app.id, await overviewRead(true, () => control.apps.environments.list({ appId: app.id })))
			}),
		)
		return environments
	})
	// Secrets need `secret.manage` at the application; an application the caller may not manage them on is not read.
	const secretsPromise = appsPromise.then(async (apps) => {
		const secrets = new Map<string, OverviewRead<AppSecretDto[]>>()
		await Promise.all(
			(apps.data?.items ?? []).slice(0, OVERVIEW_APP_LIMIT).map(async (app) => {
				const allowed = caller.access === null || holdsAtApp(caller.access, CONTROL_ACTIONS.SECRET_MANAGE, app.id)
				secrets.set(app.id, await overviewRead(allowed, () => control.apps.secrets.list({ appId: app.id }).then((list) => list.items)))
			}),
		)
		return secrets
	})
	const [
		apps,
		environments,
		namespaces,
		runs,
		activeRuns,
		failures,
		approvals,
		approvalRequests,
		approvalPlans,
		health,
		issues,
		mailHeld,
		mailFailed,
		access,
	] = await Promise.all(
		[
			appsPromise,
			environmentsPromise,
			overviewRead(mayOpen(caller, 'namespaces'), () => control.namespaces.list()),
			overviewRead(readsRuns, () => control.runs.list({ limit: OVERVIEW_RUN_LIMIT })),
			overviewRead(readsRuns, () => control.runs.list({ statuses: ['pending', 'running'], limit: OVERVIEW_RUN_LIMIT })),
			overviewRead(readsRuns, () => control.runs.latestFailures()),
			overviewRead(readsApprovals, () => control.approvals.list()),
			overviewRead(readsApprovals, () => control.approvals.requests.list().then((list) => list.items)),
			overviewRead(readsApprovals, () => control.approvals.plans.list().then((list) => list.items)),
			overviewRead(readsOperations, () => operations.health()),
			overviewRead(readsOperations, () => operations.issues({ status: 'open', window: 'all', sort: 'recent', limit: OVERVIEW_ISSUE_LIMIT })),
			overviewRead(readsMail, () => control.mail.messages.list({ state: 'held' })),
			overviewRead(readsMail, () => control.mail.messages.list({ state: 'failed' })),
			accessPromise,
		],
	)
	const secrets = await secretsPromise
	const publishedRuns = new Map<string, OverviewRead<RunDto>>()
	const publicationIds = new Set(
		[...environments.values()].flatMap((read) => read.data?.items.flatMap((env) => env.publishedRunId === null ? [] : [env.publishedRunId]) ?? []),
	)
	await Promise.all([...publicationIds].map(async (id) => {
		const known = runs.data?.items.find((run) => run.id === id)
		publishedRuns.set(id, known === undefined ? await overviewRead(true, () => control.runs.get({ runId: id })) : { data: known, problem: null })
	}))
	return {
		caller,
		apps,
		environments,
		secrets,
		namespaces,
		runs,
		activeRuns,
		publishedRuns,
		failures,
		approvals,
		approvalRequests,
		approvalPlans,
		grantRequests: access.grantRequests,
		health,
		issues,
		mailHeld,
		mailFailed,
		keys: access.keys,
		audit: access.audit,
		auditActors: access.auditActors,
		access,
		loadedAt: Date.now(),
	}
}

export type OverviewData = Awaited<ReturnType<typeof loadOverview>>

/** Who the overview reads for, as Control names them; null for a credential bound to no principal, or Control unknown. */
export function overviewViewer(data: Pick<OverviewData, 'caller'>): string | null {
	return data.caller.access?.principal?.id ?? null
}

/**
 * What waits for the viewer's decision, for the first tile. Null when one of Control's three lists was not read: a
 * partial count would claim fewer than wait. IAM's grant requests are counted when IAM answered them.
 */
export function overviewWaiting(
	data: Pick<OverviewData, 'caller' | 'approvals' | 'approvalRequests' | 'approvalPlans' | 'grantRequests' | 'loadedAt'>,
): WaitingDecisions | null {
	if (data.approvals.data === null || data.approvalRequests.data === null || data.approvalPlans.data === null) return null
	return waitingDecisions(
		{ approvals: data.approvals.data.items, requests: data.approvalRequests.data, plans: data.approvalPlans.data, grants: data.grantRequests.data },
		overviewViewer(data),
		data.loadedAt / 1000,
	)
}

/** Every environment the overview read, of the applications whose environments it reads. */
export function overviewEnvironments(data: Pick<OverviewData, 'environments'>): AppEnvDto[] {
	return [...data.environments.values()].flatMap((read) => read.data?.items ?? [])
}

/**
 * The secrets each environment lacks that another environment of its application has, by name: neither its own value
 * nor one for all environments. Control does not answer which secrets a release declares, so this is the gap the
 * Secrets tab marks "missing", not a deploy's verdict.
 */
export function missingSecrets(data: Pick<OverviewData, 'environments' | 'secrets'>): { env: AppEnvDto; names: string[] }[] {
	const gaps: { env: AppEnvDto; names: string[] }[] = []
	for (const env of overviewEnvironments(data)) {
		const secrets = data.secrets.get(env.appId)?.data
		if (secrets === undefined || secrets === null) continue
		const names = secretGaps(overviewEnvironments(data).filter((other) => other.appId === env.appId), secrets).get(env.env)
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
