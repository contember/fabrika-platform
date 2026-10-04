import { type AuthenticationProvenance, parseAuthenticationProvenance } from './authentication'
import { isNonemptyText, prop } from './json'
import type { KeyGrant } from './rpc'
import type { PrincipalType } from './types'

export interface DataAuthorityCaller {
	registrationId: string
	secret: string
}

export interface DataAuthorityTarget {
	appId: string
	environment: string
	datasetId: string
	revisionId: string
	actionId: string
	constraintsDigest: string
}

export interface EstablishDataAuthorityInput {
	requestId: string
	sourceApp: string
	sourceAudience: string
	sourceJwt: string
	target: DataAuthorityTarget
}

export interface RefreshDataAuthorityInput {
	requestId: string
	authorityRef: string
	target: DataAuthorityTarget
}

export interface PrepareDispatchAuthorityInput extends RefreshDataAuthorityInput {
	operationId: string
	eventId: string
	integrationId: string
	targetId: string
	payloadDigest: string
	expiresAt: number
	maxAttempts: number
}

export type DataAuthorityDispatchEffect = Pick<
	PrepareDispatchAuthorityInput,
	'operationId' | 'eventId' | 'integrationId' | 'targetId' | 'payloadDigest' | 'expiresAt' | 'maxAttempts'
>

export interface DataAuthoritySnapshot {
	authorityRef: string
	actorId: string
	principalType: PrincipalType
	provenance: AuthenticationProvenance
	grantIds: string[]
	permissions: KeyGrant[]
	authorityGeneration: string
	expiresAt: number
}

export type DataAuthorityResult =
	| { ok: true; authority: DataAuthoritySnapshot }
	| { ok: false; code: 'invalid_input' | 'unauthenticated' | 'forbidden' | 'not_found' | 'conflict' | 'too_large' | 'quota' | 'unavailable' }

/** Held only by registered trusted data services, independently of generic IAM management. */
export interface IamDataAuthorityRpc {
	establish(caller: DataAuthorityCaller, input: EstablishDataAuthorityInput): Promise<DataAuthorityResult>
	refresh(caller: DataAuthorityCaller, input: RefreshDataAuthorityInput): Promise<DataAuthorityResult>
	prepareDispatch(caller: DataAuthorityCaller, input: PrepareDispatchAuthorityInput): Promise<DataAuthorityResult>
}

function hasOnlyFields(value: unknown, fields: readonly string[]): boolean {
	return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.keys(value).every((key) => fields.includes(key))
}

function identifier(value: unknown): value is string {
	return isNonemptyText(value) && !value.includes('*')
}

function digest(value: unknown): value is string {
	return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}

function seconds(value: unknown): value is number {
	return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 2147483647
}

function authorityRef(value: unknown): value is string {
	if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value)) return false
	try {
		const bytes = atob(value.replaceAll('-', '+').replaceAll('_', '/') + '=')
		return bytes.length === 32 && btoa(bytes).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '') === value
	} catch {
		return false
	}
}

export function parseDataAuthorityCaller(value: unknown): DataAuthorityCaller | null {
	const registrationId = prop(value, 'registrationId')
	const secret = prop(value, 'secret')
	return identifier(registrationId) && isNonemptyText(secret) && hasOnlyFields(value, ['registrationId', 'secret'])
		? { registrationId, secret }
		: null
}

export function parseDataAuthorityTarget(value: unknown): DataAuthorityTarget | null {
	const appId = prop(value, 'appId')
	const environment = prop(value, 'environment')
	const datasetId = prop(value, 'datasetId')
	const revisionId = prop(value, 'revisionId')
	const actionId = prop(value, 'actionId')
	const constraintsDigest = prop(value, 'constraintsDigest')
	return identifier(appId) && identifier(environment) && identifier(datasetId) && identifier(revisionId) && identifier(actionId)
			&& digest(constraintsDigest) && hasOnlyFields(value, ['appId', 'environment', 'datasetId', 'revisionId', 'actionId', 'constraintsDigest'])
		? { appId, environment, datasetId, revisionId, actionId, constraintsDigest }
		: null
}

export function parseEstablishDataAuthorityInput(value: unknown): EstablishDataAuthorityInput | null {
	const requestId = prop(value, 'requestId')
	const sourceApp = prop(value, 'sourceApp')
	const sourceAudience = prop(value, 'sourceAudience')
	const sourceJwt = prop(value, 'sourceJwt')
	const target = parseDataAuthorityTarget(prop(value, 'target'))
	return identifier(requestId) && identifier(sourceApp) && isNonemptyText(sourceAudience)
			&& typeof sourceJwt === 'string' && sourceJwt.length > 0 && sourceJwt.length <= 32768 && target !== null
			&& hasOnlyFields(value, ['requestId', 'sourceApp', 'sourceAudience', 'sourceJwt', 'target'])
		? { requestId, sourceApp, sourceAudience, sourceJwt, target }
		: null
}

function refreshCoordinates(value: unknown): RefreshDataAuthorityInput | null {
	const requestId = prop(value, 'requestId')
	const ref = prop(value, 'authorityRef')
	const target = parseDataAuthorityTarget(prop(value, 'target'))
	return identifier(requestId) && authorityRef(ref) && target !== null ? { requestId, authorityRef: ref, target } : null
}

export function parseRefreshDataAuthorityInput(value: unknown): RefreshDataAuthorityInput | null {
	return hasOnlyFields(value, ['requestId', 'authorityRef', 'target']) ? refreshCoordinates(value) : null
}

export function parsePrepareDispatchAuthorityInput(value: unknown): PrepareDispatchAuthorityInput | null {
	const coordinates = refreshCoordinates(value)
	const effect = dispatchEffect(value)
	return coordinates !== null && effect !== null && hasOnlyFields(value, [
			'requestId',
			'authorityRef',
			'target',
			'operationId',
			'eventId',
			'integrationId',
			'targetId',
			'payloadDigest',
			'expiresAt',
			'maxAttempts',
		])
		? { ...coordinates, ...effect }
		: null
}

function dispatchEffect(value: unknown): DataAuthorityDispatchEffect | null {
	const operationId = prop(value, 'operationId')
	const eventId = prop(value, 'eventId')
	const integrationId = prop(value, 'integrationId')
	const targetId = prop(value, 'targetId')
	const payloadDigest = prop(value, 'payloadDigest')
	const expiresAt = prop(value, 'expiresAt')
	const maxAttempts = prop(value, 'maxAttempts')
	return identifier(operationId) && identifier(eventId) && identifier(integrationId) && identifier(targetId)
			&& digest(payloadDigest) && seconds(expiresAt) && typeof maxAttempts === 'number' && Number.isInteger(maxAttempts)
			&& maxAttempts >= 1 && maxAttempts <= 3
		? { operationId, eventId, integrationId, targetId, payloadDigest, expiresAt, maxAttempts }
		: null
}

export function parseDataAuthorityDispatchEffect(value: unknown): DataAuthorityDispatchEffect | null {
	return hasOnlyFields(value, ['operationId', 'eventId', 'integrationId', 'targetId', 'payloadDigest', 'expiresAt', 'maxAttempts'])
		? dispatchEffect(value)
		: null
}

function grantIds(value: unknown): string[] | null {
	if (!Array.isArray(value) || value.length > 64) return null
	const ids: string[] = []
	for (const id of value) {
		if (!identifier(id) || ids.includes(id)) return null
		ids.push(id)
	}
	return ids
}

export function parseDataAuthorityPermissions(value: unknown): KeyGrant[] | null {
	if (!Array.isArray(value) || value.length === 0 || value.length > 64) return null
	const grants: KeyGrant[] = []
	for (const entry of value) {
		const action = prop(entry, 'action')
		const scope = prop(entry, 'scope')
		if (!isNonemptyText(action) || !hasOnlyFields(entry, ['action', 'scope'])) return null
		if (scope === undefined) grants.push({ action })
		else if (scope === null) grants.push({ action, scope: null })
		else {
			const type = prop(scope, 'type')
			const scopeValue = prop(scope, 'value')
			if (!isNonemptyText(type) || !isNonemptyText(scopeValue) || !hasOnlyFields(scope, ['type', 'value'])) return null
			grants.push({ action, scope: { type, value: scopeValue } })
		}
	}
	return grants
}

export function parseDataAuthoritySnapshot(value: unknown): DataAuthoritySnapshot | null {
	const ref = prop(value, 'authorityRef')
	const actorId = prop(value, 'actorId')
	const principalType = prop(value, 'principalType')
	const provenance = parseAuthenticationProvenance(prop(value, 'provenance'))
	const ids = grantIds(prop(value, 'grantIds'))
	const grants = parseDataAuthorityPermissions(prop(value, 'permissions'))
	const authorityGeneration = prop(value, 'authorityGeneration')
	const expiresAt = prop(value, 'expiresAt')
	return authorityRef(ref) && identifier(actorId) && (principalType === 'user' || principalType === 'service') && provenance !== null
			&& ids !== null && grants !== null && digest(authorityGeneration) && seconds(expiresAt)
			&& hasOnlyFields(value, ['authorityRef', 'actorId', 'principalType', 'provenance', 'grantIds', 'permissions', 'authorityGeneration', 'expiresAt'])
		? { authorityRef: ref, actorId, principalType, provenance, grantIds: ids, permissions: grants, authorityGeneration, expiresAt }
		: null
}

export function parseDataAuthorityResult(value: unknown): DataAuthorityResult | null {
	const ok = prop(value, 'ok')
	if (ok === true) {
		const authority = parseDataAuthoritySnapshot(prop(value, 'authority'))
		return authority !== null && hasOnlyFields(value, ['ok', 'authority']) ? { ok, authority } : null
	}
	const code = prop(value, 'code')
	return ok === false && hasOnlyFields(value, ['ok', 'code'])
			&& (code === 'invalid_input' || code === 'unauthenticated' || code === 'forbidden' || code === 'not_found' || code === 'conflict'
				|| code === 'too_large' || code === 'quota' || code === 'unavailable')
		? { ok, code }
		: null
}
