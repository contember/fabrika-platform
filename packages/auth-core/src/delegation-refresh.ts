import { isNonemptyText, prop } from './json'

export interface DelegationRefreshCaller {
	registrationId: string
	secret: string
}

export interface RefreshDelegationInput {
	delegationId: string
}

export type DelegationRefreshCode = 'invalid_input' | 'unauthenticated' | 'forbidden' | 'not_configured' | 'too_large' | 'unavailable'

export type RefreshDelegationResult =
	| { ok: true; token: string; expiresAt: number; delegationId: string }
	| { ok: false; code: DelegationRefreshCode }

export interface IamDelegationRefreshRpc {
	refreshDelegation(caller: DelegationRefreshCaller, input: RefreshDelegationInput): Promise<RefreshDelegationResult>
}

function fields(value: unknown, names: string[]): boolean {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
		&& Object.keys(value).every((key) => names.includes(key))
}

export function parseDelegationRefreshCaller(value: unknown): DelegationRefreshCaller | null {
	const registrationId = prop(value, 'registrationId'), secret = prop(value, 'secret')
	return fields(value, ['registrationId', 'secret']) && isNonemptyText(registrationId) && isNonemptyText(secret)
		? { registrationId, secret }
		: null
}

export function parseRefreshDelegationInput(value: unknown): RefreshDelegationInput | null {
	const delegationId = prop(value, 'delegationId')
	return fields(value, ['delegationId']) && isNonemptyText(delegationId) ? { delegationId } : null
}

export function parseRefreshDelegationResult(value: unknown): RefreshDelegationResult | null {
	const ok = prop(value, 'ok')
	if (ok === true) {
		const token = prop(value, 'token'), expiresAt = prop(value, 'expiresAt'), delegationId = prop(value, 'delegationId')
		return fields(value, ['ok', 'token', 'expiresAt', 'delegationId']) && typeof token === 'string' && token.length > 0 && token.length <= 32768
				&& typeof expiresAt === 'number' && Number.isInteger(expiresAt) && expiresAt > 0 && expiresAt <= 2147483647 && isNonemptyText(delegationId)
			? { ok, token, expiresAt, delegationId }
			: null
	}
	const code = prop(value, 'code')
	return ok === false && fields(value, ['ok', 'code'])
			&& (code === 'invalid_input' || code === 'unauthenticated' || code === 'forbidden' || code === 'not_configured'
				|| code === 'too_large' || code === 'unavailable')
		? { ok, code }
		: null
}
