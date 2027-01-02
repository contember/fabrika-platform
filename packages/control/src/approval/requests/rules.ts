// The rules an approval request is judged by, shared by its use cases and its execution (ADR-0083 §8).

import type { AuthContext } from '@fabrika/auth'
import { sha256Hex } from '@fabrika/auth-core'
import {
	ACTION_CATEGORIES,
	type ActionCategory,
	ALL_ENVIRONMENTS,
	type ApprovalPolicy,
	type ApprovalSettings,
	gate,
	PERMISSIVE_POLICY,
	type PolicyCategory,
	REQUEST_TTL_HOURS,
	requesterMayApprove,
	requesterPersonId,
	requiredApprovers,
	requiredStepUp,
	type StepUpMode,
	STRICT_SETTINGS,
} from '@fabrika/control-contract'
import { canAtCoordinates } from '../../api/runs'
import { type AppEnvRow, type ApprovalRequestRow, type ControlRegistryRepository, STARTS_PROTECTED_ENV } from '../../db'
import { appScope } from '../../iam'
import { appEnvPolicy, appEnvSettings } from '../categories'
import type { RequesterPerson } from '../human'
import type { RequestApprover, RequestCoordinates, RequestKind } from './kind'

/** What judges a request at an environment: its protection, its modes and its settings, by its coordinates. */
export type JudgedEnvironment = Pick<AppEnvRow, 'app_id' | 'env' | 'protected' | 'approval_categories' | 'approval_policy' | 'approval_settings'>

/** `sha256:<hex>` of a canonical JSON text. */
export function jsonDigest(text: string): string {
	return `sha256:${sha256Hex(text)}`
}

/** The person behind a request, as its row recorded the requester. */
export function requesterOf(row: ApprovalRequestRow): RequesterPerson {
	return { personId: requesterPersonId({ id: row.requester_id, type: row.requester_type }, row.requester_issuer_id), label: row.requester_label }
}

/** The modes a change of an environment meets: its own while protected, none otherwise (ADR-0083 §3). */
export function policyOf(appEnv: JudgedEnvironment): ApprovalPolicy {
	return appEnv.protected === 1 ? appEnvPolicy(appEnv) : PERMISSIVE_POLICY
}

/**
 * The settings a request of an environment meets: its own while protected, the defaults otherwise (ADR-0083 §2). The
 * creation, the decision and the execution all read them here.
 */
export function settingsOf(appEnv: JudgedEnvironment | null): ApprovalSettings {
	return appEnv !== null && appEnv.protected === 1 ? appEnvSettings(appEnv) : STRICT_SETTINGS
}

/** The category a stored request names, or null for one this release does not know. */
export function requestCategory(row: Pick<ApprovalRequestRow, 'category'>): ActionCategory | null {
	return ACTION_CATEGORIES.find((category) => category === row.category) ?? null
}

/**
 * Every category that judges a request, the strictest of which decides: its kind's, or those of its steps. Null where
 * this release does not know one, which takes the strictest reading.
 */
export type JudgedCategories = readonly PolicyCategory[] | null

/** Who decides a request, and what deciding it takes. */
export interface RequestDeciders {
	readonly approvers: 1 | 2
	readonly requesterMayApprove: boolean
	readonly stepUp: StepUpMode
}

/**
 * Who decides a request under its environment's settings now: how many people, whether the requester's person may, and
 * whether deciding takes a passkey.
 */
export function deciders(settings: ApprovalSettings, categories: JudgedCategories): RequestDeciders {
	if (categories === null) return { approvers: 2, requesterMayApprove: false, stepUp: 'webauthn' }
	return {
		approvers: requiredApprovers(settings, categories),
		requesterMayApprove: requesterMayApprove(settings, categories),
		stepUp: requiredStepUp(settings, categories),
	}
}

/**
 * The environments a request reaches: its own, or under `ALL_ENVIRONMENTS` every environment of its application. Null
 * when the environment, or the application, no longer exists.
 */
export async function reachOf(
	registry: Pick<ControlRegistryRepository, 'getApp' | 'getAppEnv' | 'listAppEnvs'>,
	coordinates: RequestCoordinates,
): Promise<readonly AppEnvRow[] | null> {
	if (coordinates.env !== ALL_ENVIRONMENTS) {
		const appEnv = await registry.getAppEnv(coordinates.appId, coordinates.env)
		return appEnv === null ? null : [appEnv]
	}
	if ((await registry.getApp(coordinates.appId)) === null) return null
	return registry.listAppEnvs(coordinates.appId)
}

/**
 * The environments a request of `kind` reaches (`reachOf`). Under `ALL_ENVIRONMENTS` also each absent one that starts
 * protected (`absentStartingProtected`), which inherits the layer once created. For a kind that creates its environment
 * (`createsEnvironment`) an absent one that starts protected: its starting protection, the tombstone's or `prod`'s
 * (`getStartingProtection`), judges the request until the environment exists. One that creates its application too
 * (`createsApplication`) reaches the absent environment of an absent application, protected or not, and one that comes
 * before its environment (`precedesEnvironment`) any absent one. Null otherwise when absent.
 */
export async function requestReachOf(
	registry: Pick<ControlRegistryRepository, 'getApp' | 'getAppEnv' | 'listAppEnvs' | 'getStartingProtection' | 'listKeptProtectedEnvs'>,
	coordinates: RequestCoordinates,
	kind: Pick<RequestKind, 'createsEnvironment' | 'createsApplication' | 'precedesEnvironment'> | undefined,
): Promise<readonly JudgedEnvironment[] | null> {
	const reach = await reachOf(registry, coordinates)
	if (reach !== null && coordinates.env === ALL_ENVIRONMENTS) return [...reach, ...(await absentStartingProtected(registry, coordinates.appId, reach))]
	const precedes = kind?.precedesEnvironment === true
	if (reach !== null || (kind?.createsEnvironment !== true && !precedes) || coordinates.env === ALL_ENVIRONMENTS) return reach
	const newApplication = (await registry.getApp(coordinates.appId)) === null
	if (newApplication && kind?.createsApplication !== true && !precedes) return null
	const starting = await registry.getStartingProtection(coordinates.appId, coordinates.env)
	if (starting.protected !== 1 && !newApplication && !precedes) return null
	return [{ ...starting, app_id: coordinates.appId, env: coordinates.env }]
}

/**
 * The environments an all-environments write would reach once they exist and that start protected: an absent `prod`, or
 * an absent one whose kept protection is on (ADR-0083 §1). Each is judged by the protection it starts with.
 */
export async function absentStartingProtected(
	registry: Pick<ControlRegistryRepository, 'listKeptProtectedEnvs' | 'getStartingProtection'>,
	appId: string,
	reach: readonly Pick<AppEnvRow, 'env'>[],
): Promise<JudgedEnvironment[]> {
	const present = new Set(reach.map((appEnv) => appEnv.env))
	const absent = [...new Set([STARTS_PROTECTED_ENV, ...(await registry.listKeptProtectedEnvs(appId))])].filter((env) => !present.has(env))
	const starting = await Promise.all(absent.map(async (env) => ({ ...(await registry.getStartingProtection(appId, env)), app_id: appId, env })))
	return starting.filter((appEnv) => appEnv.protected === 1)
}

/** The environments whose modes and settings judge a request: the protected ones it reaches (ADR-0083 §1). */
export function judging<T extends JudgedEnvironment>(reach: readonly T[]): readonly T[] {
	return reach.filter((appEnv) => appEnv.protected === 1)
}

/** The first environment the request reaches that refuses one of its categories to a non-person, and which; null when none does. */
export function refusingEnvironment<T extends JudgedEnvironment>(
	reach: readonly T[],
	categories: readonly PolicyCategory[],
): { readonly appId: string; readonly env: string; readonly category: ActionCategory } | null {
	const actions = ACTION_CATEGORIES.filter((category) => categories.includes(category))
	for (const appEnv of judging(reach)) {
		const outcome = gate({ lines: [], actions }, policyOf(appEnv))
		const category = outcome.kind === 'refuse' ? outcome.categories[0] : undefined
		if (category !== undefined) return { appId: appEnv.app_id, env: appEnv.env, category }
	}
	return null
}

/**
 * Who decides a request among the environments it reaches: the most approvers any asks for, the requester's person only
 * where every one allows it, and a passkey where any asks for one, or the kind always does. With none protected, the
 * defaults.
 */
export function decidersOf(
	reach: readonly JudgedEnvironment[],
	categories: JudgedCategories,
	kind: Pick<RequestKind, 'alwaysPasskey'> | undefined,
): RequestDeciders {
	const judged = judging(reach).map((appEnv) => deciders(settingsOf(appEnv), categories))
	const each = judged.length === 0 ? [deciders(STRICT_SETTINGS, categories)] : judged
	return {
		approvers: each.some((who) => who.approvers === 2) ? 2 : 1,
		requesterMayApprove: each.every((who) => who.requesterMayApprove),
		stepUp: kind?.alwaysPasskey === true || each.some((who) => who.stepUp === 'webauthn') ? 'webauthn' : 'none',
	}
}

/** How long a request waits for a decision: the shortest `requestTtlHours` among the environments it reaches. */
export function requestTtlHoursOf(reach: readonly JudgedEnvironment[]): number {
	const hours = judging(reach).map((appEnv) => settingsOf(appEnv).requestTtlHours)
	return hours.length === 0 ? REQUEST_TTL_HOURS.default : Math.min(...hours)
}

/**
 * Whether the caller holds a kind's action where the request acts: unscoped where the input's use case requires that, at
 * the application when the kind's route requires it there or the request reaches every environment, else at the
 * application or the environment.
 */
export function holdsKindAction(
	auth: AuthContext,
	kind: Pick<RequestKind, 'requesterAction' | 'requesterAt'>,
	coordinates: RequestCoordinates,
): boolean {
	if (kind.requesterAt === 'global') return auth.can(kind.requesterAction)
	if (kind.requesterAt === 'app' || coordinates.env === ALL_ENVIRONMENTS) return auth.can(kind.requesterAction, appScope(coordinates.appId))
	return canAtCoordinates(auth, kind.requesterAction, coordinates.appId, coordinates.env)
}

/**
 * Whether the caller may carry the request out, as approving does: the decider its kind names, or else the action
 * carrying it out takes (`carriedOutBy`, or the kind's own) where it acts.
 */
export async function mayExecute(
	approver: RequestApprover,
	kind: Pick<RequestKind, 'requesterAction' | 'requesterAt' | 'approverMayDecide' | 'carriedOutBy'>,
	coordinates: RequestCoordinates,
): Promise<boolean> {
	if (kind.approverMayDecide !== undefined) return kind.approverMayDecide(approver, coordinates)
	return carriesOut(approver.auth, kind, coordinates)
}

/** Whether the caller holds every action a kind's change is carried out with, where it takes it. */
export function carriesOut(
	auth: AuthContext,
	kind: Pick<RequestKind, 'requesterAction' | 'requesterAt' | 'carriedOutBy'>,
	coordinates: RequestCoordinates,
): boolean {
	if (kind.carriedOutBy === undefined) return holdsKindAction(auth, kind, coordinates)
	return kind.carriedOutBy.every((by) => holdsKindAction(auth, { requesterAction: by.action, requesterAt: by.at }, coordinates))
}

/**
 * Whether the caller holds `action` at a request's coordinates: at its environment, or under `ALL_ENVIRONMENTS` at every
 * protected environment the request reaches, and at the application when none is protected.
 */
export async function holdsAtReach(
	auth: AuthContext,
	registry: Pick<ControlRegistryRepository, 'getApp' | 'getAppEnv' | 'listAppEnvs'>,
	action: string,
	coordinates: RequestCoordinates,
): Promise<boolean> {
	if (coordinates.env !== ALL_ENVIRONMENTS) return canAtCoordinates(auth, action, coordinates.appId, coordinates.env)
	const judges = judging((await reachOf(registry, coordinates)) ?? [])
	if (judges.length === 0) return auth.can(action, appScope(coordinates.appId))
	return judges.every((appEnv) => canAtCoordinates(auth, action, appEnv.app_id, appEnv.env))
}
