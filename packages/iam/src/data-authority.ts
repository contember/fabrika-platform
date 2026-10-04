import {
	type DataAuthorityCaller,
	type DataAuthorityResult,
	type DataAuthoritySnapshot,
	type DataAuthorityTarget,
	type EstablishDataAuthorityInput,
	type IamDataAuthorityRpc,
	isNonemptyText,
	type KeyGrant,
	parseDataAuthorityCaller,
	parseDataAuthorityDispatchEffect,
	parseDataAuthorityPermissions,
	parseDataAuthorityResult,
	parseDataAuthorityTarget,
	parseEstablishDataAuthorityInput,
	parsePrepareDispatchAuthorityInput,
	parseRefreshDataAuthorityInput,
	permits,
	permitsDelegationTarget,
	type PrepareDispatchAuthorityInput,
	uuidv7,
} from '@fabrika/auth-core'
import type { DataAuthorityRegistration } from './data-authority-config'
import { resolveEnrolledAuthorityTarget } from './data-authority-provisioning'
import {
	type DataAuthoritySource,
	type DataAuthorityWitness,
	dataSourceIdentity,
	liveDataAuthoritySource,
	parseDataAuthoritySource,
	verifyDataAuthoritySource,
} from './data-authority-source'
import { authorityPermissionEntries, canonicalAuthorityPermissions, canonicalAuthorityValue, compareAuthorityValues } from './data-authority-values'
import type { Env } from './env'
import { parseJsonOrNull, prop } from './json'
import { concreteAuthority } from './oauth-authority'
import type { DataAuthorityRow } from './repositories/data-authority'
import { unixNow } from './repositories/sql'
import { hashToken, timingSafeEqualHex } from './secret'
import { buildServices, type Services } from './services'

interface Evaluation {
	permissions: KeyGrant[]
	witnesses: DataAuthorityWitness[]
	grantIds: string[]
	generation: string
	expiresAt: number
}

export const DATA_AUTHORITY_INVOCATION_SECONDS = 30

function authorityGeneration(evaluation: Evaluation, row: DataAuthorityRow): Promise<string> {
	return hashToken(canonicalAuthorityValue({
		backing: evaluation.generation,
		kind: row.kind,
		expiresAt: row.expires_at,
		effect: row.effect_json === null ? null : parseJsonOrNull(row.effect_json),
	}))
}

function parseWitnesses(value: unknown): DataAuthorityWitness[] | null {
	if (!Array.isArray(value) || value.length > 128) return null
	const witnesses: DataAuthorityWitness[] = []
	for (const entry of value) {
		const app = prop(entry, 'app'), grantId = prop(entry, 'grantId')
		if (
			!isNonemptyText(app) || !isNonemptyText(grantId) || typeof entry !== 'object' || entry === null
			|| !Object.keys(entry).every((key) => key === 'app' || key === 'grantId')
		) return null
		witnesses.push({ app, grantId })
	}
	return witnesses
}

export async function authenticateDataAuthorityCaller(services: Services, value: unknown): Promise<DataAuthorityRegistration | null> {
	const caller = parseDataAuthorityCaller(value)
	if (caller === null) return null
	const registration = services.config.dataAuthority?.find((entry) => entry.registrationId === caller.registrationId)
	return registration !== undefined && timingSafeEqualHex(await hashToken(caller.secret), await hashToken(registration.secret)) ? registration : null
}

function registeredTarget(registration: DataAuthorityRegistration, target: DataAuthorityTarget) {
	if (registration.appId !== target.appId || registration.environment !== target.environment) return undefined
	return registration.targets.find((entry) =>
		entry.datasetId === target.datasetId && entry.revisionId === target.revisionId
		&& entry.actionId === target.actionId && entry.constraintsDigest === target.constraintsDigest
	)
}

async function evaluate(
	services: Services,
	registration: DataAuthorityRegistration,
	target: DataAuthorityTarget,
	source: DataAuthoritySource,
	pinned?: { permissions: KeyGrant[]; witnesses: DataAuthorityWitness[] },
): Promise<Evaluation | null> {
	if (registration.appId !== target.appId || registration.environment !== target.environment) return null
	const enrolled = await resolveEnrolledAuthorityTarget(services, registration, target, source)
	const installed = enrolled === undefined ? registeredTarget(registration, target) : enrolled ?? undefined
	if (installed === undefined || !registration.sources.some((entry) => entry.app === source.app && entry.audience === source.audience)) return null
	if (source.provenance.kind !== 'delegation' && source.app !== registration.appId) return null
	const live = await liveDataAuthoritySource(services, source)
	if (live === null) return null
	const permissions = canonicalAuthorityPermissions(
		pinned?.permissions ?? installed.permissions.filter((permission) =>
			permits(live.permissions, permission.action, permission.scope ?? undefined)
			&& (source.permissions === null || permits(authorityPermissionEntries(source.permissions), permission.action, permission.scope ?? undefined))
		),
	)
	if (
		permissions.length === 0
		|| permissions.some((permission) =>
			!installed.permissions.some((allowed) =>
				canonicalAuthorityValue({ action: allowed.action, scope: allowed.scope ?? null }) === canonicalAuthorityValue(permission)
			)
			|| !permits(live.permissions, permission.action, permission.scope ?? undefined)
			|| source.permissions !== null && !permits(authorityPermissionEntries(source.permissions), permission.action, permission.scope ?? undefined)
		)
	) return null
	if (source.provenance.kind === 'delegation') {
		const targets = source.provenance.targets
		if (!permissions.every((permission) => permitsDelegationTarget(targets, permission.action, { appId: target.appId, env: target.environment }))) {
			return null
		}
	}
	let witnesses = pinned?.witnesses
	if (witnesses === undefined) {
		const covering = await concreteAuthority(services, source.actorId, source.app, canonicalAuthorityPermissions(permissions))
		if (covering === null) return null
		const all = [...live.witnesses, ...covering.grantIds.map((grantId) => ({ app: source.app, grantId }))]
		witnesses = all.filter((entry, index) => all.findIndex((candidate) => candidate.app === entry.app && candidate.grantId === entry.grantId) === index)
			.sort(compareAuthorityValues)
	}
	let expiresAt = Math.min(source.expiresAt, live.expiresAt)
	const evidence: string[] = [...live.evidence]
	for (const witness of witnesses) {
		const grant = await services.repositories.grants.getGrantById(witness.grantId)
		if (
			grant === null || grant.principal_id !== source.actorId || grant.app !== null && grant.app !== witness.app
			|| grant.expires_at !== null && grant.expires_at <= unixNow()
		) return null
		expiresAt = Math.min(expiresAt, grant.expires_at ?? Infinity)
		const role = grant.role_key === null
			? null
			: (await services.repositories.appSchema.listRoles(witness.app)).find((entry) => entry.role_key === grant.role_key) ?? null
		evidence.push(canonicalAuthorityValue({ app: witness.app, grant, role }))
	}
	const grantIds = [...new Set(witnesses.map((entry) => entry.grantId))]
	if (source.provenance.kind === 'oauth') grantIds.push(source.provenance.grantId)
	if (source.provenance.kind === 'delegation' && source.provenance.source.kind === 'oauth') grantIds.push(source.provenance.source.grantId)
	if (grantIds.length > 64 || witnesses.length > 128) return null
	const generation = await hashToken(canonicalAuthorityValue({
		issuer: services.config.issuer,
		source,
		target,
		permissions,
		witnesses,
		expiresAt,
		evidence: evidence.sort(),
		registration: {
			registrationId: registration.registrationId,
			appId: registration.appId,
			environment: registration.environment,
			sources: registration.sources.map(canonicalAuthorityValue).sort(),
			target: { ...installed, permissions: canonicalAuthorityPermissions(installed.permissions) },
			integrations: registration.integrations.map(canonicalAuthorityValue).sort(),
			maxDispatchSeconds: registration.maxDispatchSeconds,
			maxDispatchAttempts: registration.maxDispatchAttempts,
		},
	}))
	return { permissions, witnesses, grantIds: [...new Set(grantIds)].sort(), generation, expiresAt }
}

async function revalidate(
	services: Services,
	registration: DataAuthorityRegistration,
	row: DataAuthorityRow,
): Promise<{ source: DataAuthoritySource; evaluation: Evaluation } | null> {
	if (row.revoked_at !== null || row.expires_at <= unixNow()) return null
	if (row.kind === 'dispatch') {
		const effect = parseDataAuthorityDispatchEffect(parseJsonOrNull(row.effect_json ?? ''))
		if (
			row.parent_id === null || effect === null || effect.expiresAt < row.expires_at
			|| effect.expiresAt > row.created_at + registration.maxDispatchSeconds || effect.maxAttempts > registration.maxDispatchAttempts
			|| !registration.integrations.some((entry) => entry.integrationId === effect.integrationId && entry.targetId === effect.targetId)
		) {
			await services.repositories.dataAuthority.revoke(row.id)
			return null
		}
	}
	const source = parseDataAuthoritySource(parseJsonOrNull(row.source_json))
	const target = parseDataAuthorityTarget(parseJsonOrNull(row.target_json))
	const permissions = parseDataAuthorityPermissions(parseJsonOrNull(row.permissions_json))
	const witnesses = parseWitnesses(parseJsonOrNull(row.witnesses_json))
	const evaluation = source === null || target === null || permissions === null || witnesses === null
		? null
		: await evaluate(services, registration, target, source, { permissions, witnesses })
	if (
		source === null || evaluation === null || await authorityGeneration(evaluation, row) !== row.generation || evaluation.expiresAt < row.expires_at
	) {
		await services.repositories.dataAuthority.revoke(row.id)
		return null
	}
	return { source, evaluation }
}

async function alias(services: Services, registration: DataAuthorityRegistration, row: DataAuthorityRow): Promise<DataAuthorityResult> {
	const valid = await revalidate(services, registration, row)
	if (valid === null) return { ok: false, code: 'forbidden' }
	const bytes = crypto.getRandomValues(new Uint8Array(32))
	const authorityRef = btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
	if (!await services.repositories.dataAuthority.alias(row, await hashToken(authorityRef))) return { ok: false, code: 'quota' }
	if (row.expires_at <= unixNow()) return { ok: false, code: 'forbidden' }
	if (row.kind === 'dispatch') {
		const parent = row.parent_id === null ? null : await services.repositories.dataAuthority.row(row.parent_id)
		if (parent === null || parent.revoked_at !== null || parent.expires_at <= unixNow()) return { ok: false, code: 'forbidden' }
	}
	const authority: DataAuthoritySnapshot = {
		authorityRef,
		actorId: valid.source.actorId,
		principalType: valid.source.principalType,
		provenance: valid.source.provenance,
		grantIds: valid.evaluation.grantIds,
		permissions: valid.evaluation.permissions,
		authorityGeneration: row.generation,
		expiresAt: row.expires_at,
	}
	return { ok: true, authority }
}

function authorityRow(
	registration: DataAuthorityRegistration,
	target: DataAuthorityTarget,
	source: DataAuthoritySource,
	evaluation: Evaluation,
	expiresAt: number,
): DataAuthorityRow {
	return {
		id: uuidv7(),
		registration_id: registration.registrationId,
		kind: 'invocation',
		parent_id: null,
		target_json: canonicalAuthorityValue(target),
		source_json: canonicalAuthorityValue(source),
		permissions_json: canonicalAuthorityValue(evaluation.permissions),
		grant_ids_json: canonicalAuthorityValue(evaluation.grantIds),
		witnesses_json: canonicalAuthorityValue(evaluation.witnesses),
		generation: evaluation.generation,
		effect_json: null,
		created_at: unixNow(),
		expires_at: expiresAt,
		revoked_at: null,
	}
}

async function existingOperation(
	services: Services,
	registration: DataAuthorityRegistration,
	kind: DataAuthorityRow['kind'],
	key: string,
	digest: string,
): Promise<DataAuthorityRow | DataAuthorityResult | null> {
	const operation = await services.repositories.dataAuthority.operation(registration.registrationId, kind, key)
	if (operation === null) return null
	if (operation.input_digest !== digest) return { ok: false, code: 'conflict' }
	const row = await services.repositories.dataAuthority.row(operation.authority_id)
	return row ?? { ok: false, code: 'forbidden' }
}

async function establish(
	services: Services,
	env: Env,
	registration: DataAuthorityRegistration,
	input: EstablishDataAuthorityInput,
): Promise<DataAuthorityResult> {
	const source = await verifyDataAuthoritySource(services, env, input)
	if (source === null) return { ok: false, code: 'forbidden' }
	const identity = dataSourceIdentity(source.provenance)
	const digest = await hashToken(
		canonicalAuthorityValue({
			target: input.target,
			sourceApp: input.sourceApp,
			sourceAudience: input.sourceAudience,
			actorId: source.actorId,
			principalType: source.principalType,
			identity,
		}),
	)
	const key = input.requestId
	const evaluation = await evaluate(services, registration, input.target, source)
	if (evaluation === null) return { ok: false, code: 'forbidden' }
	let existing = await existingOperation(services, registration, 'invocation', key, digest)
	if (existing !== null) {
		if ('ok' in existing) return existing
		const frozen = parseDataAuthorityPermissions(parseJsonOrNull(existing.permissions_json))
		if (
			frozen === null
			|| !frozen.every((permission) => permits(authorityPermissionEntries(evaluation.permissions), permission.action, permission.scope ?? undefined))
		) return { ok: false, code: 'forbidden' }
		return alias(services, registration, existing)
	}
	const expiresAt = unixNow() + DATA_AUTHORITY_INVOCATION_SECONDS
	if (evaluation.expiresAt < expiresAt) return { ok: false, code: 'forbidden' }
	const row = authorityRow(registration, input.target, source, evaluation, expiresAt)
	row.generation = await authorityGeneration(evaluation, row)
	await services.repositories.dataAuthority.reserve(row, key, digest)
	existing = await existingOperation(services, registration, 'invocation', key, digest)
	if (existing === null) return { ok: false, code: 'quota' }
	if ('ok' in existing) return existing
	const frozen = parseDataAuthorityPermissions(parseJsonOrNull(existing.permissions_json))
	if (
		frozen === null
		|| !frozen.every((permission) => permits(authorityPermissionEntries(evaluation.permissions), permission.action, permission.scope ?? undefined))
	) return { ok: false, code: 'forbidden' }
	return alias(services, registration, existing)
}

async function refresh(
	services: Services,
	registration: DataAuthorityRegistration,
	input: { authorityRef: string; target: DataAuthorityTarget },
): Promise<DataAuthorityResult> {
	const row = await services.repositories.dataAuthority.byRef(registration.registrationId, await hashToken(input.authorityRef))
	if (row === null) return { ok: false, code: 'not_found' }
	if (canonicalAuthorityValue(input.target) !== row.target_json) return { ok: false, code: 'conflict' }
	const valid = await revalidate(services, registration, row)
	if (valid === null) return { ok: false, code: 'forbidden' }
	return {
		ok: true,
		authority: {
			authorityRef: input.authorityRef,
			actorId: valid.source.actorId,
			principalType: valid.source.principalType,
			provenance: valid.source.provenance,
			permissions: valid.evaluation.permissions,
			grantIds: valid.evaluation.grantIds,
			authorityGeneration: row.generation,
			expiresAt: row.expires_at,
		},
	}
}

async function prepareDispatch(
	services: Services,
	registration: DataAuthorityRegistration,
	input: PrepareDispatchAuthorityInput,
): Promise<DataAuthorityResult> {
	const parent = await services.repositories.dataAuthority.byRef(registration.registrationId, await hashToken(input.authorityRef))
	if (parent === null) return { ok: false, code: 'not_found' }
	if (parent.kind !== 'invocation' || canonicalAuthorityValue(input.target) !== parent.target_json) return { ok: false, code: 'conflict' }
	const valid = await revalidate(services, registration, parent)
	if (valid === null || !registration.integrations.some((entry) => entry.integrationId === input.integrationId && entry.targetId === input.targetId)) {
		return { ok: false, code: 'forbidden' }
	}
	const now = unixNow()
	if (input.expiresAt <= now || input.expiresAt > now + registration.maxDispatchSeconds || input.maxAttempts > registration.maxDispatchAttempts) {
		return { ok: false, code: 'invalid_input' }
	}
	const effect = {
		operationId: input.operationId,
		eventId: input.eventId,
		integrationId: input.integrationId,
		targetId: input.targetId,
		payloadDigest: input.payloadDigest,
		expiresAt: input.expiresAt,
		maxAttempts: input.maxAttempts,
	}
	const key = canonicalAuthorityValue(['effect', parent.id, input.operationId, input.eventId])
	const requestKey = canonicalAuthorityValue(['request', input.requestId])
	const digest = await hashToken(canonicalAuthorityValue({ parentId: parent.id, target: input.target, effect }))
	const request = await existingOperation(services, registration, 'dispatch', requestKey, digest)
	if (request !== null && 'ok' in request) return request
	let existing = await existingOperation(services, registration, 'dispatch', key, digest)
	if (existing !== null && 'ok' in existing) return existing
	if (existing !== null && request !== null) return alias(services, registration, existing)
	const row: DataAuthorityRow = {
		...parent,
		id: uuidv7(),
		kind: 'dispatch',
		parent_id: parent.id,
		effect_json: canonicalAuthorityValue(effect),
		created_at: now,
		expires_at: Math.min(input.expiresAt, valid.evaluation.expiresAt),
		revoked_at: null,
	}
	row.generation = await authorityGeneration(valid.evaluation, row)
	await services.repositories.dataAuthority.reserve(existing ?? row, key, digest, parent.generation, requestKey)
	const claimedRequest = await existingOperation(services, registration, 'dispatch', requestKey, digest)
	if (claimedRequest === null) return { ok: false, code: 'quota' }
	if ('ok' in claimedRequest) return claimedRequest
	existing = await existingOperation(services, registration, 'dispatch', key, digest)
	if (existing === null) return { ok: false, code: 'quota' }
	return 'ok' in existing ? existing : alias(services, registration, existing)
}

export function createIamDataAuthorityRpc(env: Env): IamDataAuthorityRpc {
	async function invoke<T>(
		caller: DataAuthorityCaller,
		input: unknown,
		parse: (value: unknown) => T | null,
		run: (services: Services, registration: DataAuthorityRegistration, parsed: T) => Promise<DataAuthorityResult>,
	): Promise<DataAuthorityResult> {
		try {
			const services = buildServices(env)
			const registration = await authenticateDataAuthorityCaller(services, caller)
			if (registration === null) return { ok: false, code: 'unauthenticated' }
			const parsed = parse(input)
			if (parsed === null) return { ok: false, code: 'invalid_input' }
			return parseDataAuthorityResult(await run(services, registration, parsed)) ?? { ok: false, code: 'unavailable' }
		} catch {
			return { ok: false, code: 'unavailable' }
		}
	}
	return {
		establish: (caller, input) =>
			invoke(caller, input, parseEstablishDataAuthorityInput, (services, registration, parsed) => establish(services, env, registration, parsed)),
		refresh: (caller, input) => invoke(caller, input, parseRefreshDataAuthorityInput, refresh),
		prepareDispatch: (caller, input) => invoke(caller, input, parsePrepareDispatchAuthorityInput, prepareDispatch),
	}
}
