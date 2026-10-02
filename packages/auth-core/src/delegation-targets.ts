import { isNonemptyText, prop } from './json'
import type { Scope } from './types'

export interface DelegationTarget {
	appId: string
	env: string
}

/** Each action is bound to one complete pair; entries never form a Cartesian product. */
export interface DelegationTargetPermission {
	action: string
	target: DelegationTarget
}

export interface DelegatedPermission {
	action: string
	scope: Scope
}

/** The consent ceiling for one downstream service, distinct from the caller's current admin grants. */
export interface DownstreamDelegationGrant {
	app: string
	resource: string
	permissions: DelegatedPermission[]
	targets: DelegationTargetPermission[]
}

function concreteIdentifier(value: unknown): value is string {
	return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(value)
}

export function parseDelegationTarget(value: unknown): DelegationTarget | null {
	const appId = prop(value, 'appId')
	const env = prop(value, 'env')
	return concreteIdentifier(appId) && concreteIdentifier(env) && typeof value === 'object' && value !== null
			&& Object.keys(value).every((key) => key === 'appId' || key === 'env')
		? { appId, env }
		: null
}

export function parseDelegationTargets(value: unknown): DelegationTargetPermission[] | null {
	if (!Array.isArray(value) || value.length === 0 || value.length > 64) return null
	const targets: DelegationTargetPermission[] = []
	for (const entry of value) {
		const action = prop(entry, 'action')
		const target = parseDelegationTarget(prop(entry, 'target'))
		if (
			!concreteIdentifier(action) || target === null || typeof entry !== 'object' || entry === null
			|| !Object.keys(entry).every((key) => key === 'action' || key === 'target') || permitsDelegationTarget(targets, action, target)
		) return null
		targets.push({ action, target })
	}
	return targets
}

export function permitsDelegationTarget(targets: readonly DelegationTargetPermission[], action: string, target: DelegationTarget): boolean {
	return parseDelegationTarget(target) !== null && concreteIdentifier(action)
		&& targets.some((entry) => entry.action === action && entry.target.appId === target.appId && entry.target.env === target.env)
}

export function parseDelegatedPermissions(value: unknown): DelegatedPermission[] | null {
	if (!Array.isArray(value) || value.length === 0 || value.length > 64) return null
	const permissions: DelegatedPermission[] = []
	for (const entry of value) {
		const action = prop(entry, 'action')
		const scope = prop(entry, 'scope')
		const type = prop(scope, 'type')
		const scopeValue = prop(scope, 'value')
		if (
			!concreteIdentifier(action) || !isNonemptyText(type) || !isNonemptyText(scopeValue)
			|| type.includes('*') || scopeValue.includes('*') || typeof entry !== 'object' || entry === null
			|| !Object.keys(entry).every((key) => key === 'action' || key === 'scope')
			|| typeof scope !== 'object' || scope === null || !Object.keys(scope).every((key) => key === 'type' || key === 'value')
			|| permissions.some((permission) => permission.action === action && permission.scope.type === type && permission.scope.value === scopeValue)
		) return null
		permissions.push({ action, scope: { type, value: scopeValue } })
	}
	return permissions
}

export function delegationTargetsMatchPermissions(
	permissions: readonly DelegatedPermission[],
	targets: readonly DelegationTargetPermission[],
): boolean {
	return permissions.every((permission) => targets.some((entry) => entry.action === permission.action))
		&& targets.every((entry) => permissions.some((permission) => permission.action === entry.action))
}

/** Both independent restrictions must fit the same consent record, never unrelated records or live grants. */
export function fitsDownstreamDelegationGrant(request: DownstreamDelegationGrant, ceiling: readonly DownstreamDelegationGrant[]): boolean {
	return ceiling.some((grant) =>
		grant.app === request.app && grant.resource === request.resource
		&& request.permissions.length > 0 && request.targets.length > 0
		&& request.permissions.every((permission) =>
			grant.permissions.some((allowed) =>
				allowed.action === permission.action && allowed.scope.type === permission.scope.type && allowed.scope.value === permission.scope.value
			)
		)
		&& request.targets.every((entry) => permitsDelegationTarget(grant.targets, entry.action, entry.target))
	)
}
