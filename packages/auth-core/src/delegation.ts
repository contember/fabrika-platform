import { isNonemptyText, isOAuthResourceUri } from './authentication'
import {
	type DelegatedPermission,
	type DelegationTargetPermission,
	delegationTargetsMatchPermissions,
	parseDelegatedPermissions,
	parseDelegationTargets,
} from './delegation-targets'
import { prop } from './json'

/** IAM derives the actor and provenance from credential; neither is a caller assertion. */
export interface DelegateAccessInput {
	sourceApp: string
	credential: string
	targetApp: string
	resource: string
	permissions: DelegatedPermission[]
	targets: DelegationTargetPermission[]
	requestId: string
}

export type DelegateAccessResult =
	| { ok: true; token: string; expiresAt: number; delegationId: string }
	| { ok: false; reason: 'invalid_token' | 'not_allowed' | 'invalid_input' | 'authority_lost' }

/** Separate until both IAM transports implement it. No optional method on the existing IamRpc. */
export interface IamDelegationRpc {
	/** Reauthorize exact retries against original provenance, grants, targets and immutable expiry; each success mints a fresh JTI. */
	delegateAccess(input: DelegateAccessInput): Promise<DelegateAccessResult>
}

export function parseDelegateAccessInput(value: unknown): DelegateAccessInput | null {
	const sourceApp = prop(value, 'sourceApp')
	const credential = prop(value, 'credential')
	const targetApp = prop(value, 'targetApp')
	const resource = prop(value, 'resource')
	const requestId = prop(value, 'requestId')
	const permissions = parseDelegatedPermissions(prop(value, 'permissions'))
	const targets = parseDelegationTargets(prop(value, 'targets'))
	if (
		!isNonemptyText(sourceApp) || sourceApp.includes('*') || typeof credential !== 'string' || credential.length === 0 || credential.length > 32768
		|| !isNonemptyText(targetApp) || targetApp.includes('*') || sourceApp === targetApp || !isOAuthResourceUri(resource) || !isNonemptyText(requestId)
		|| permissions === null || targets === null || !delegationTargetsMatchPermissions(permissions, targets)
	) return null
	return { sourceApp, credential, targetApp, resource, permissions, targets, requestId }
}

export function parseDelegateAccessResult(value: unknown): DelegateAccessResult | null {
	const ok = prop(value, 'ok')
	if (ok === true) {
		const token = prop(value, 'token')
		const expiresAt = prop(value, 'expiresAt')
		const delegationId = prop(value, 'delegationId')
		return typeof token === 'string' && token.length > 0 && token.length <= 32768
				&& typeof expiresAt === 'number' && Number.isSafeInteger(expiresAt) && expiresAt > 0 && isNonemptyText(delegationId)
			? { ok, token, expiresAt, delegationId }
			: null
	}
	const reason = prop(value, 'reason')
	return ok === false && (reason === 'invalid_token' || reason === 'not_allowed' || reason === 'invalid_input' || reason === 'authority_lost')
		? { ok, reason }
		: null
}
