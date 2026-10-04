import {
	buildResourceAccessClaims,
	DEFAULT_TOKEN_TTL_SECONDS,
	type DelegationRefreshCaller,
	delegationTargetsMatchPermissions,
	type IamDelegationRefreshRpc,
	nativeDelegationClientId,
	parseAuthenticationProvenance,
	parseDelegatedPermissions,
	parseDelegationRefreshCaller,
	parseDelegationTargets,
	parseRefreshDelegationInput,
	parseRefreshDelegationResult,
	permitsDelegationTarget,
	type RefreshDelegationInput,
	type RefreshDelegationResult,
	uuidv7,
} from '@fabrika/auth-core'
import { liveDataAuthoritySource, parseDataAuthoritySource } from './data-authority-source'
import { canonicalAuthorityValue } from './data-authority-values'
import { principalStatus } from './db'
import type { DelegationRefreshRegistration } from './delegation-refresh-config'
import type { Env } from './env'
import { parseJsonOrNull } from './json'
import { permissionEntries } from './oauth-authority'
import { unixNow } from './repositories/sql'
import { hashToken, timingSafeEqualHex } from './secret'
import { buildServices, type Services } from './services'
import { getSigner } from './signing'

export async function authenticateDelegationRefreshCaller(services: Services, value: unknown): Promise<DelegationRefreshRegistration | null> {
	const caller = parseDelegationRefreshCaller(value)
	if (caller === null) return null
	const registration = services.config.delegationRefresh?.find((entry) => entry.registrationId === caller.registrationId)
	if (registration === undefined || !timingSafeEqualHex(await hashToken(registration.secret), await hashToken(caller.secret))) return null
	return registration
}

async function refreshDelegation(
	services: Services,
	env: Env,
	registration: DelegationRefreshRegistration,
	input: RefreshDelegationInput,
): Promise<RefreshDelegationResult> {
	const record = await services.repositories.oauth.delegationForRefresh(input.delegationId)
	if (
		record === null || record.expires_at <= unixNow() || record.source_permissions === null
		|| !registration.sourceApps.includes(record.source_app) || record.target_app !== registration.targetApp || record.resource !== registration.resource
	) {
		return { ok: false, code: 'forbidden' }
	}
	const original = parseAuthenticationProvenance(parseJsonOrNull(record.provenance))
	const authentication = parseAuthenticationProvenance(parseJsonOrNull(record.mint_provenance))
	const permissions = parseDelegatedPermissions(parseJsonOrNull(record.permissions)), targets = parseDelegationTargets(parseJsonOrNull(record.targets))
	if (
		original === null || authentication?.kind !== 'delegation' || original.kind === 'delegation' || original.kind === 'legacy'
		|| original.kind === 'capability' || authentication.delegationId !== record.id || authentication.sourceApp !== record.source_app
		|| canonicalAuthorityValue(authentication.source) !== canonicalAuthorityValue(original)
		|| permissions === null || targets === null || !delegationTargetsMatchPermissions(permissions, targets)
		|| canonicalAuthorityValue(authentication.targets) !== canonicalAuthorityValue(targets)
		|| !targets.every((target) => permitsDelegationTarget(registration.targets, target.action, target.target))
	) return { ok: false, code: 'forbidden' }
	const principal = await services.repositories.principals.getPrincipalById(record.principal_id)
	if (principal === null || principalStatus(principal) !== 'active') return { ok: false, code: 'forbidden' }
	const source = parseDataAuthoritySource({
		actorId: principal.id,
		principalType: principal.type,
		app: record.target_app,
		audience: record.resource,
		provenance: authentication,
		permissions,
		expiresAt: record.mint_expires_at,
		jti: record.jti,
	})
	const live = source === null ? null : await liveDataAuthoritySource(services, source)
	if (live === null) return { ok: false, code: 'forbidden' }
	const now = unixNow(), expiresAt = Math.min(now + DEFAULT_TOKEN_TTL_SECONDS, now + registration.maxTokenSeconds, record.expires_at, live.expiresAt)
	if (expiresAt <= now) return { ok: false, code: 'forbidden' }
	const tokenId = uuidv7()
	const token = await (await getSigner(env)).sign(buildResourceAccessClaims({
		iss: services.config.issuer,
		app: record.target_app,
		resource: record.resource,
		subject: principal.id,
		type: principal.type,
		label: principal.label,
		issuedAt: now,
		expiresAt,
		permissions: permissionEntries(permissions),
		authentication,
		clientId: original.kind === 'oauth' ? original.clientId : nativeDelegationClientId(record.source_app),
		scopes: original.kind === 'oauth' ? original.scopes : [...new Set(targets.map((entry) => entry.action))],
		tokenId,
	}))
	if (expiresAt <= unixNow()) return { ok: false, code: 'forbidden' }
	await services.repositories.oauth.recordDelegationMint({
		jti: tokenId,
		delegationId: record.id,
		provenance: JSON.stringify(authentication),
		grantIds: record.grant_ids,
		expiresAt,
	})
	return { ok: true, token, expiresAt, delegationId: record.id }
}

export function createIamDelegationRefreshRpc(env: Env): IamDelegationRefreshRpc {
	return {
		async refreshDelegation(caller: DelegationRefreshCaller, input: RefreshDelegationInput): Promise<RefreshDelegationResult> {
			try {
				const services = buildServices(env)
				if ((services.config.delegationRefresh?.length ?? 0) === 0) return { ok: false, code: 'not_configured' }
				const registration = await authenticateDelegationRefreshCaller(services, caller)
				if (registration === null) return { ok: false, code: 'unauthenticated' }
				const parsed = parseRefreshDelegationInput(input)
				if (parsed === null) return { ok: false, code: 'invalid_input' }
				return parseRefreshDelegationResult(await refreshDelegation(services, env, registration, parsed)) ?? { ok: false, code: 'unavailable' }
			} catch {
				return { ok: false, code: 'unavailable' }
			}
		},
	}
}
