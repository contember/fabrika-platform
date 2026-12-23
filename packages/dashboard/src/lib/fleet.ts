import type { RpcFetch } from '@fabrika/app'
import { appEnvironmentId } from '@fabrika/auth-core'
import type { FleetDto, FleetEnvironmentDto, FleetSandboxesDto } from '@fabrika/control-contract'
import { type AppSignInsDto, MAX_SIGN_IN_APPS } from '@fabrika/iam-contract'
import { OPERATIONS_ACTIONS } from '@fabrika/operations-contract/access'
import type { OperationsSourceActivityDto } from '@fabrika/operations-contract/operator-api'
import { createOperationsClient } from '../operations/client'
import { createControlClient } from './api'
import { type ConsoleCaller, mayDo, mayOpen } from './console-access'
import { quietIamClient } from './iam'
import { boundedCount, type OverviewRead, overviewRead } from './overview'
import { type OwnerRead, readOwner } from './owner'

const DAY = 86_400
/** An environment this long without a sign-in and without a release is unused; a younger one has not had the time. */
export const UNUSED_AFTER_DAYS = 90
export const UNUSED_AFTER_SECONDS = UNUSED_AFTER_DAYS * DAY

export const FLEET_FLAGS = [
	'no-owner',
	'unused',
	'framework-refused',
	'framework-floor',
	'framework-behind',
	'framework-unknown',
	'idle-sandboxes',
] as const

export type FleetFlag = (typeof FLEET_FLAGS)[number]

/** The open errors of an environment over its enabled sources; `sourceId` when there is exactly one to open. */
export interface EnvironmentErrors {
	readonly sources: number
	readonly open: number
	/** Epoch seconds, as every other time on the page. */
	readonly lastEventAt: number | null
	readonly sourceId: string | null
}

export interface FleetRow {
	readonly env: FleetEnvironmentDto
	/** Null while the application names nobody. */
	readonly owner: OwnerRead | null
	readonly signIns: OverviewRead<AppSignInsDto>
	readonly errors: OverviewRead<EnvironmentErrors>
	/** Null where a plane that did not answer leaves the flag undecided. */
	readonly flags: Readonly<Record<FleetFlag, boolean | null>>
}

/** Whether nobody can be asked about the application: no owner, or one IAM says is disabled or gone. */
export function lacksOwner(owner: OwnerRead | null): boolean | null {
	if (owner === null || owner.kind === 'gone') return true
	return owner.kind === 'unread' ? null : owner.disabled
}

/** No person signed in and nothing was released for `UNUSED_AFTER_SECONDS`, in an environment older than that. */
export function isUnused(
	env: Pick<FleetEnvironmentDto, 'createdAt' | 'lastRelease'>,
	signIns: OverviewRead<Pick<AppSignInsDto, 'lastSignInAt'>>,
	now: number,
): boolean | null {
	const longAgo = (at: number) => now - at > UNUSED_AFTER_SECONDS
	if (!longAgo(env.createdAt)) return false
	// A release with no recorded end cannot be called old.
	if (env.lastRelease !== null && (env.lastRelease.finishedAt === null || !longAgo(env.lastRelease.finishedAt))) return false
	if (signIns.data === null) return null
	return signIns.data.lastSignInAt === null || longAgo(signIns.data.lastSignInAt)
}

/** A dev environment that keeps sandboxes nobody works in: every one of them is parked. */
export function sandboxesIdle(sandboxes: FleetSandboxesDto | null): boolean {
	if (sandboxes === null) return false
	const kept = sandboxes.creating + sandboxes.ready + sandboxes.removing
	return kept > 0 && sandboxes.parked === kept
}

/** Published, by a snapshot that does not say which framework release it pins. */
export function frameworkUnknown(env: Pick<FleetEnvironmentDto, 'published' | 'framework'>): boolean {
	return env.published !== null && env.framework === null
}

/** `null` data where the caller may not read the environment's errors, though Operations answered for others. */
function environmentErrors(
	caller: ConsoleCaller,
	env: FleetEnvironmentDto,
	activity: OverviewRead<OperationsSourceActivityDto[]>,
): OverviewRead<EnvironmentErrors> {
	if (activity.data === null) return activity
	if (!mayDo(caller.access, OPERATIONS_ACTIONS.READ, { app: env.appId, env: env.env })) return { data: null, problem: 'forbidden' }
	const own = activity.data.filter(({ source }) => source.enabled && source.appId === env.appId && source.environment === env.env)
	// Operations leaves out what the caller may not read, so with their access unknown no source is no fact either.
	if (own.length === 0 && caller.access === null) return { data: null, problem: 'unavailable' }
	const events = own.flatMap(({ lastEventAt }) => lastEventAt === null ? [] : [lastEventAt])
	return {
		data: {
			sources: own.length,
			open: own.reduce((sum, { openIssues }) => sum + openIssues, 0),
			lastEventAt: events.length === 0 ? null : Math.max(...events) / 1000,
			sourceId: own.length === 1 ? own[0]?.source.id ?? null : null,
		},
		problem: null,
	}
}

function fleetRow(
	env: FleetEnvironmentDto,
	owner: OwnerRead | null,
	signIns: FleetRow['signIns'],
	errors: FleetRow['errors'],
	now: number,
): FleetRow {
	return {
		env,
		owner,
		signIns,
		errors,
		flags: {
			'no-owner': lacksOwner(owner),
			unused: isUnused(env, signIns, now),
			'framework-refused': env.framework?.standing === 'refused',
			'framework-floor': env.framework?.standing === 'floor',
			'framework-behind': env.framework?.standing === 'behind',
			'framework-unknown': frameworkUnknown(env),
			'idle-sandboxes': sandboxesIdle(env.sandboxes),
		},
	}
}

export interface FleetData {
	readonly platform: FleetDto['platform']
	readonly orphanedSandboxHosts: readonly string[]
	readonly rows: readonly FleetRow[]
	/** The owners IAM was asked about, by principal id. */
	readonly owners: ReadonlyMap<string, OwnerRead>
	/** The planes that did not answer, each named by what the page lacks for it. */
	readonly unavailable: readonly string[]
	readonly loadedAt: number
}

/**
 * Every environment as Control answers it, joined with what IAM and Operations say of each. Control's answer is the
 * page, so its failure is the page's; the other two fail into their own columns.
 */
export async function loadFleet(caller: ConsoleCaller, fetcher: RpcFetch = fetch): Promise<FleetData> {
	const fleet = await createControlClient(fetcher).fleet.list()
	// IAM audits every read, so the page asks once a load: the sign-ins in as few calls as IAM takes and each distinct owner once.
	const iam = quietIamClient(fetcher)
	const apps = fleet.items.map((env) => appEnvironmentId(env.appId, env.env))
	const ownerIds = [...new Set(fleet.items.flatMap((env) => env.ownerId === null ? [] : [env.ownerId]))]
	const [signIns, owners, activity] = await Promise.all([
		overviewRead(caller.iam !== false, async () => {
			const chunks = Array.from(
				{ length: Math.ceil(apps.length / MAX_SIGN_IN_APPS) },
				(_, index) => apps.slice(index * MAX_SIGN_IN_APPS, (index + 1) * MAX_SIGN_IN_APPS),
			)
			return (await Promise.all(chunks.map((chunk) => iam.apps.signIns({ apps: chunk })))).flatMap((answer) => answer.items)
		}),
		Promise.all(ownerIds.map(async (id): Promise<[string, OwnerRead]> => [
			id,
			await readOwner(caller, id, (principalId) => iam.principals.get({ principalId })),
		])).then((entries) => new Map(entries)),
		overviewRead(mayOpen(caller, 'operations'), async () => (await createOperationsClient(fetcher).sourceSummaries()).items),
	])
	const loadedAt = Date.now()
	const signInsByApp = new Map(signIns.data?.map((answer) => [answer.app, answer]))
	const rows = fleet.items.map((env) => {
		const answer = signInsByApp.get(appEnvironmentId(env.appId, env.env))
		return fleetRow(
			env,
			env.ownerId === null ? null : owners.get(env.ownerId) ?? null,
			// IAM leaves out an application the caller does not administer: a refusal, never an application nobody uses.
			signIns.data === null ? signIns : answer === undefined ? { data: null, problem: 'forbidden' } : { data: answer, problem: null },
			environmentErrors(caller, env, activity),
			loadedAt / 1000,
		)
	})
	return {
		platform: fleet.platform,
		orphanedSandboxHosts: fleet.orphanedSandboxHosts,
		rows,
		owners,
		unavailable: [
			...([...owners.values()].some((owner) => owner.kind === 'unread' && owner.problem === 'unavailable') ? ['owners'] : []),
			...(signIns.problem === 'unavailable' ? ['sign-ins'] : []),
			...(activity.problem === 'unavailable' ? ['errors'] : []),
		],
		loadedAt,
	}
}

/** The flag an address names; an unknown one filters nothing. */
export function fleetFlag(value: string | undefined): FleetFlag | null {
	return FLEET_FLAGS.find((flag) => flag === value) ?? null
}

/** How many environments carry a flag: a lower bound while some are undecided, and no number when only those are left. */
export function flagCount(rows: readonly FleetRow[], flag: FleetFlag): string {
	const count = rows.filter((row) => row.flags[flag] === true).length
	const undecided = rows.some((row) => row.flags[flag] === null)
	return undecided && count === 0 ? 'not readable' : boundedCount(count, undecided)
}

/** The rows with the flag whose application, environment or owner holds the words. */
export function visibleFleet(rows: readonly FleetRow[], flag: FleetFlag | null, query: string): FleetRow[] {
	const words = query.trim().toLowerCase()
	return rows.filter((row) => {
		if (flag !== null && row.flags[flag] !== true) return false
		const owner = row.owner?.kind === 'person' ? [row.owner.label, row.owner.email ?? ''] : []
		return [appEnvironmentId(row.env.appId, row.env.env), ...owner].some((value) => value.toLowerCase().includes(words))
	})
}
