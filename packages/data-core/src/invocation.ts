import { type DataAuthoritySnapshot, type DataAuthorityTarget, type PermissionEntry, permits, uuidv7 } from '@fabrika/auth-core'
import {
	DATA_LIMITS,
	type DataDefinition,
	type DataRequest,
	type DataResult,
	type JsonObject,
	jsonObjectSchema,
	stableIdSchema,
} from '@fabrika/data-contract'
import type { SqlDatabase } from '@fabrika/platform'
import { z } from 'zod'
import { type AuthorityPort, normalizeDataError, readAuthority } from './authority-port.js'
import { digest } from './cursor.js'
import { InvocationRepository, type StoredInvocation } from './invocation-repository.js'
import {
	bindingSchema,
	boundedJson,
	capabilityHash,
	createCapability,
	type DataBinding,
	invocationSnapshotSchema,
	operatorPolicySchema,
	parseDataRequest,
	parseDataResult,
} from './invocation-schema.js'
import { validateDataDefinition } from './model.js'
import { integrationSchema, type TrustedIntegration } from './outbox-schema.js'
import { encodeScalarValue } from './scalar.js'
import { SharedSqlDataEngine } from './sql-engine.js'
import { type AccessContext, type AuthorizedOutboxEffect, fail, type InvocationSqlFence, type TrustedOperatorPolicy } from './sql-seam.js'

const sourceSchema = z.strictObject({
	requestId: stableIdSchema,
	sourceApp: z.string().min(1).max(200),
	sourceAudience: z.string().min(1).max(2048),
	sourceJwt: z.string().min(1).max(32768),
	readOnly: z.boolean(),
})
export type InvocationSource = z.infer<typeof sourceSchema>
export interface OpenInvocationResult {
	invocationId: string
	capability: string
	expiresAt: number
}
export interface DataServiceOptions {
	database: SqlDatabase
	binding: DataBinding
	definition: DataDefinition
	operatorPolicy: TrustedOperatorPolicy
	cursorKey: CryptoKey
	authorizer: AuthorityPort
	integrations: readonly TrustedIntegration[]
	clock?: () => number
	randomBytes?: (length: number) => Uint8Array
	uuid?: () => string
}

export function authorityTarget(binding: DataBinding, actionId: string): DataAuthorityTarget {
	return {
		appId: binding.appId,
		environment: binding.environment,
		datasetId: binding.datasetId,
		revisionId: binding.revisionId,
		actionId,
		constraintsDigest: binding.constraintsDigest,
	}
}

export function snapshotPermissions(snapshot: DataAuthoritySnapshot): PermissionEntry[] {
	return snapshot.permissions.map(entry => ({ action: entry.action, scope: entry.scope ?? null, source: 'grant' }))
}

export async function sameAuthority(initial: DataAuthoritySnapshot, current: DataAuthoritySnapshot): Promise<boolean> {
	return await digest(initial) === await digest(current)
}

export class DataService {
	private readonly binding: DataBinding
	private readonly definition: DataDefinition
	private readonly policy: TrustedOperatorPolicy
	private readonly integrations: readonly TrustedIntegration[]
	private readonly clock: () => number
	private readonly uuid: () => string
	private readonly repository: InvocationRepository
	private readonly engine: SharedSqlDataEngine
	private readonly authorizer: AuthorityPort
	private readonly randomBytes: ((length: number) => Uint8Array) | undefined

	constructor(options: DataServiceOptions) {
		try {
			this.binding = bindingSchema.parse(options.binding)
			this.definition = structuredClone(validateDataDefinition(options.definition))
			this.policy = structuredClone(operatorPolicySchema.parse(options.operatorPolicy))
			this.integrations = options.integrations.map(value => integrationSchema.parse(value))
			if (new Set(this.integrations.map(value => value.id)).size !== this.integrations.length) fail('invalid_input')
			this.clock = options.clock ?? (() => Math.floor(Date.now() / 1000))
			this.uuid = options.uuid ?? uuidv7
			this.authorizer = options.authorizer
			this.randomBytes = options.randomBytes
			this.repository = new InvocationRepository(options.database, this.uuid)
			this.engine = new SharedSqlDataEngine({
				database: options.database,
				definition: this.definition,
				operatorPolicy: this.policy,
				cursorKey: options.cursorKey,
				uuid: this.uuid,
				nowSeconds: this.clock,
			})
		} catch {
			fail('invalid_input')
		}
	}

	async initializeCustody(): Promise<void> {
		await this.repository.initializeCustody()
	}

	async open(source: InvocationSource, actionId: string, input: JsonObject): Promise<OpenInvocationResult> {
		try {
			const parsedSource = sourceSchema.safeParse(source)
			if (!parsedSource.success || !stableIdSchema.safeParse(actionId).success) return fail('invalid_input')
			const action = this.definition.actions.find(value => value.id === actionId) ?? fail('forbidden')
			if (parsedSource.data.readOnly && action.mode !== 'read') return fail('forbidden')
			boundedJson(input, DATA_LIMITS.maxRequestBytes)
			const parsedInput = jsonObjectSchema.safeParse(input)
			if (!parsedInput.success || Object.keys(parsedInput.data).length !== action.input.length) return fail('invalid_input')
			const immutableInput = structuredClone(parsedInput.data)
			for (const field of action.input) {
				if (!Object.hasOwn(immutableInput, field.name)) return fail('invalid_input')
				try {
					encodeScalarValue(field.scalar, field.nullable, immutableInput[field.name] ?? null)
				} catch {
					return fail('invalid_input')
				}
			}
			if (!await this.repository.isCurrent(this.binding)) return fail('forbidden')
			const { readOnly, ...proof } = parsedSource.data
			const result = await readAuthority(() => this.authorizer.establish({ ...proof, target: authorityTarget(this.binding, actionId) }))
			if (!result.ok) return fail(result.code === 'unauthenticated' ? 'forbidden' : result.code)
			const parsedSnapshot = invocationSnapshotSchema.safeParse({
				binding: this.binding,
				action,
				input: immutableInput,
				readOnly: readOnly || action.mode === 'read',
				authority: result.authority,
			})
			if (!parsedSnapshot.success) return fail('forbidden')
			const snapshot = parsedSnapshot.data
			const now = this.clock()
			const expiresAt = Math.min(now + DATA_LIMITS.invocationDurationMs / 1000, snapshot.authority.expiresAt)
			if (
				!Number.isInteger(now) || now < 1 || expiresAt <= now
				|| !permits(snapshotPermissions(snapshot.authority), action.permission, this.binding.scope)
			) return fail('forbidden')
			if (
				this.binding.scope !== undefined && this.policy.scopes !== null
				&& !this.policy.scopes.some(scope => scope.type === this.binding.scope?.type && scope.value === this.binding.scope.value)
			) return fail('forbidden')
			const capability = createCapability(this.randomBytes)
			const invocationId = this.uuid()
			await this.repository.create(invocationId, await capabilityHash(capability), snapshot, expiresAt)
			return { invocationId, capability, expiresAt }
		} catch (error) {
			throw normalizeDataError(error)
		}
	}

	private async refresh(invocation: StoredInvocation, requestId: string): Promise<void> {
		const result = await readAuthority(() =>
			this.authorizer.refresh({
				requestId,
				authorityRef: invocation.authority_ref,
				target: authorityTarget(invocation.snapshot.binding, invocation.action_id),
			})
		)
		if (!result.ok) {
			if (result.code !== 'unavailable') await this.repository.close(invocation, 'cancelled')
			return fail(result.code === 'unavailable' ? 'unavailable' : 'forbidden')
		}
		if (!await sameAuthority(invocation.snapshot.authority, result.authority)) {
			await this.repository.close(invocation, 'cancelled')
			return fail('forbidden')
		}
	}

	private async prepareEffects(request: DataRequest, invocation: StoredInvocation, operationId: string): Promise<readonly AuthorizedOutboxEffect[]> {
		if (request.command.type === 'query') return []
		const effects = request.command.effects ?? []
		if (effects.length === 0) return []
		const ids = effects.map(() => this.uuid())
		const authorized: AuthorizedOutboxEffect[] = []
		for (const [index, effect] of effects.entries()) {
			const integration = this.integrations.find(value => value.id === effect.integrationId) ?? fail('forbidden')
			if (
				!invocation.snapshot.action.integrationIds.includes(integration.id)
				|| !(this.policy.integrationIds ?? []).includes(integration.id)
			) return fail('forbidden')
			boundedJson(effect.payload, integration.maxPayloadBytes)
			const payloadDigest = await digest(effect.payload)
			const id = ids[index] ?? fail('unavailable')
			const expiresAt = this.clock() + integration.maxAgeSeconds
			const result = await readAuthority(() =>
				this.authorizer.prepareDispatch({
					requestId: this.uuid(),
					authorityRef: invocation.authority_ref,
					target: authorityTarget(invocation.snapshot.binding, invocation.action_id),
					operationId,
					eventId: id,
					integrationId: integration.id,
					targetId: integration.targetId,
					payloadDigest,
					expiresAt,
					maxAttempts: integration.maxAttempts,
				})
			)
			if (!result.ok) return fail(result.code === 'unavailable' ? 'unavailable' : 'forbidden')
			if (
				result.authority.actorId !== invocation.actor_id || result.authority.expiresAt > expiresAt || result.authority.expiresAt <= this.clock()
				|| !permits(snapshotPermissions(result.authority), invocation.snapshot.action.permission, this.binding.scope)
				|| await digest(result.authority.provenance) !== await digest(invocation.snapshot.authority.provenance)
				|| await digest(result.authority.grantIds) !== await digest(invocation.snapshot.authority.grantIds)
				|| await digest(result.authority.permissions) !== await digest(invocation.snapshot.authority.permissions)
			) return fail('forbidden')
			authorized.push({
				id,
				integrationId: integration.id,
				targetId: integration.targetId,
				payload: effect.payload,
				payloadDigest,
				authorityRef: result.authority.authorityRef,
				authorityGeneration: result.authority.authorityGeneration,
				expiresAt: result.authority.expiresAt,
				maxAttempts: integration.maxAttempts,
			})
		}
		return authorized
	}

	async execute(value: DataRequest): Promise<DataResult> {
		try {
			const request = parseDataRequest(value)
			const invocation = await this.repository.byTokenHash(await capabilityHash(request.capability)) ?? fail('forbidden')
			if (invocation.state !== 'active' || invocation.expires_at <= this.clock()) return fail('forbidden')
			if (
				!await this.repository.isCurrent(invocation.snapshot.binding) || await digest(invocation.snapshot.binding) !== await digest(this.binding)
				|| await digest(invocation.snapshot.action) !== await digest(this.definition.actions.find(value => value.id === invocation.action_id))
			) {
				await this.repository.close(invocation, 'cancelled')
				return fail('forbidden')
			}
			if (invocation.snapshot.readOnly && request.command.type !== 'query') return fail('forbidden')
			await this.refresh(invocation, request.requestId)
			const access: AccessContext = {
				...invocation.snapshot.binding,
				actionId: invocation.action_id,
				actorId: invocation.actor_id,
				authorityGeneration: invocation.authority_generation,
				permissions: snapshotPermissions(invocation.snapshot.authority),
				input: invocation.snapshot.input,
			}
			const fence: InvocationSqlFence = {
				invocationId: invocation.id,
				datasetId: invocation.dataset_id,
				revisionId: invocation.revision_id,
				actionId: invocation.action_id,
				actorId: invocation.actor_id,
				generation: invocation.generation,
				authorityGeneration: invocation.authority_generation,
				executionFence: invocation.execution_fence,
				nowSeconds: this.clock(),
			}
			const operationId = this.uuid()
			const hasEffects = request.command.type !== 'query' && (request.command.effects?.length ?? 0) > 0
			const replay = hasEffects && await this.engine.hasReceipt({ command: request.command, access, fence })
			const authorizedOutboxEffects = replay ? [] : await this.prepareEffects(request, invocation, operationId)
			return parseDataResult(
				await this.engine.execute({
					command: request.command,
					access,
					operationId,
					authorizedOutboxEffects,
					fence,
				}),
			)
		} catch (error) {
			throw normalizeDataError(error)
		}
	}

	async close(invocationId: string, reason: 'completed' | 'cancelled'): Promise<void> {
		try {
			if (!stableIdSchema.safeParse(invocationId).success || (reason !== 'completed' && reason !== 'cancelled')) return fail('invalid_input')
			const invocation = await this.repository.byId(invocationId) ?? fail('not_found')
			if (invocation.dataset_id !== this.binding.datasetId) return fail('not_found')
			await this.repository.close(invocation, reason)
		} catch (error) {
			throw normalizeDataError(error)
		}
	}
}

export function composeDataServiceSql(options: DataServiceOptions): DataService {
	return new DataService(options)
}
