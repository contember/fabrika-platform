import { permits, uuidv7 } from '@fabrika/auth-core'
import { DATA_LIMITS, type DataDefinition, type JsonObject, jsonObjectSchema, stableIdSchema } from '@fabrika/data-contract'
import type { SqlDatabase } from '@fabrika/platform'
import { type AuthorityPort, normalizeDataError, readAuthority } from './authority-port.js'
import { digest } from './cursor.js'
import { readBoundedBody } from './data-http.js'
import { InvocationRepository } from './invocation-repository.js'
import { bindingSchema, boundedJson, type DataBinding, operatorPolicySchema } from './invocation-schema.js'
import { authorityTarget, snapshotPermissions } from './invocation.js'
import { validateDataDefinition } from './model.js'
import { integrationSchema, type OutboxEvent, type OutboxStatus, type TrustedIntegration } from './outbox-schema.js'
import { fail, type TrustedOperatorPolicy } from './sql-seam.js'

export type IntegrationHttpTransport = (url: string, init: RequestInit) => Promise<Response>
export interface OutboxDispatcherOptions {
	database: SqlDatabase
	binding: DataBinding
	definition: DataDefinition
	operatorPolicy: TrustedOperatorPolicy
	authorizer: AuthorityPort
	integrations: readonly TrustedIntegration[]
	httpTransport?: IntegrationHttpTransport
	clock?: () => number
	uuid?: () => string
}

export class OutboxDispatcher {
	private readonly binding: DataBinding
	private readonly definition: DataDefinition
	private readonly policy: TrustedOperatorPolicy
	private readonly integrations: readonly TrustedIntegration[]
	private readonly repository: InvocationRepository
	private readonly clock: () => number
	private readonly uuid: () => string
	private readonly authorizer: AuthorityPort
	private readonly transport: IntegrationHttpTransport

	constructor(options: OutboxDispatcherOptions) {
		try {
			this.binding = bindingSchema.parse(options.binding)
			this.definition = structuredClone(validateDataDefinition(options.definition))
			this.policy = structuredClone(operatorPolicySchema.parse(options.operatorPolicy))
			this.integrations = options.integrations.map(value => integrationSchema.parse(value))
			if (new Set(this.integrations.map(value => value.id)).size !== this.integrations.length) fail('invalid_input')
			this.uuid = options.uuid ?? uuidv7
			this.clock = options.clock ?? (() => Math.floor(Date.now() / 1000))
			this.repository = new InvocationRepository(options.database, this.uuid)
			this.authorizer = options.authorizer
			this.transport = options.httpTransport ?? ((url, init) => fetch(url, init))
		} catch {
			fail('invalid_input')
		}
	}

	private async validate(event: OutboxEvent): Promise<{ integration: TrustedIntegration; payload: JsonObject } | null> {
		const invocation = await this.repository.byId(event.invocation_id)
		const action = this.definition.actions.find(value => value.id === event.action_id)
		const integration = this.integrations.find(value => value.id === event.integration_id && value.targetId === event.target_id)
		if (
			invocation === null || action === undefined || integration === undefined || event.dataset_id !== this.binding.datasetId
			|| event.revision_id !== this.binding.revisionId || event.policy_generation !== this.binding.generation
			|| event.actor_id !== invocation.actor_id || event.action_id !== invocation.action_id || invocation.snapshot.readOnly
			|| invocation.state === 'cancelled' || !action.integrationIds.includes(event.integration_id)
			|| !(this.policy.integrationIds ?? []).includes(event.integration_id) || event.max_attempts > integration.maxAttempts
			|| event.expires_at <= this.clock() || !await this.repository.isCurrent(this.binding)
			|| await digest(invocation.snapshot.binding) !== await digest(this.binding)
			|| await digest(invocation.snapshot.action) !== await digest(action)
		) return null
		let payload: JsonObject
		try {
			if (new TextEncoder().encode(event.payload_json).byteLength > integration.maxPayloadBytes) return null
			const raw: unknown = JSON.parse(event.payload_json)
			const parsed = jsonObjectSchema.safeParse(raw)
			if (!parsed.success) return null
			payload = parsed.data
		} catch {
			return null
		}
		if (await digest(payload) !== event.payload_digest) return null
		const result = await readAuthority(() =>
			this.authorizer.refresh({ requestId: this.uuid(), authorityRef: event.authority_ref, target: authorityTarget(this.binding, event.action_id) })
		)
		if (!result.ok) {
			if (result.code === 'unavailable') return fail('unavailable')
			return null
		}
		if (
			result.authority.authorityRef !== event.authority_ref || result.authority.actorId !== event.actor_id
			|| result.authority.authorityGeneration !== event.authority_generation || result.authority.expiresAt !== event.expires_at
			|| result.authority.principalType !== invocation.snapshot.authority.principalType
			|| await digest(result.authority.provenance) !== await digest(invocation.snapshot.authority.provenance)
			|| await digest(result.authority.permissions) !== await digest(invocation.snapshot.authority.permissions)
			|| await digest(result.authority.grantIds) !== await digest(invocation.snapshot.authority.grantIds)
			|| !permits(snapshotPermissions(result.authority), action.permission, this.binding.scope)
		) return null
		return { integration, payload }
	}

	async dispatch(eventId: string): Promise<OutboxStatus> {
		try {
			if (!stableIdSchema.safeParse(eventId).success) return fail('invalid_input')
			const event = await this.repository.event(eventId) ?? fail('not_found')
			if (event.dataset_id !== this.binding.datasetId) return fail('not_found')
			if (event.status === 'sending') {
				// An abandoned admission has no clock-based takeover; its owner remains evidence of a possible send.
				await this.repository.markUnknown(event)
				return 'unknown'
			}
			if (event.status !== 'pending') return event.status
			if (event.cancel_requested !== 0) {
				await this.repository.cancelEvent(event)
				return 'cancelled'
			}
			const validated = await this.validate(event)
			if (validated === null) {
				await this.repository.cancelEvent(event)
				return 'cancelled'
			}
			const admitted = await this.repository.admitEvent(event, this.binding, this.uuid(), this.clock())
			if (admitted === null) return (await this.repository.event(event.id))?.status ?? fail('unavailable')
			const controller = new AbortController()
			let timer: ReturnType<typeof setTimeout> | undefined
			let transportInvoked = false
			let status: 'sent' | 'unknown' = 'unknown'
			try {
				const current = await this.validate(admitted)
				if (current === null) return await this.repository.closeUnsentAdmission(admitted)
				const headers = new Headers(current.integration.headers.map((header): [string, string] => [header.name, header.value]))
				headers.set('content-type', 'application/json')
				headers.set('idempotency-key', event.id)
				const init: RequestInit = {
					method: 'POST',
					headers,
					body: boundedJson(current.payload, current.integration.maxPayloadBytes),
					redirect: 'manual',
					credentials: 'omit',
					signal: controller.signal,
				}
				if (!await this.repository.canSend(admitted, this.binding, this.clock()) || admitted.expires_at <= this.clock()) {
					return await this.repository.closeUnsentAdmission(admitted)
				}
				timer = setTimeout(() => controller.abort(), current.integration.timeoutMs)
				// The final SQL response can still race cross-instance cancellation; invoking transport starts an uncertain remote effect.
				transportInvoked = true
				const request = this.transport(current.integration.url, init)
				const timeout = new Promise<never>((_, reject) =>
					controller.signal.addEventListener('abort', () => reject(new Error('Dispatch deadline')), { once: true })
				)
				const response = await Promise.race([request, timeout])
				await Promise.race([readBoundedBody(response.body, DATA_LIMITS.maxResponseBytes, controller.signal), timeout])
				if (response.status >= 200 && response.status < 300 && !response.redirected) status = 'sent'
			} catch (error) {
				if (!transportInvoked) {
					await this.repository.closeUnsentAdmission(admitted)
					throw error
				}
				status = 'unknown'
			} finally {
				if (timer !== undefined) clearTimeout(timer)
			}
			return await this.repository.finishEvent(admitted, status)
		} catch (error) {
			throw normalizeDataError(error)
		}
	}
}

export function createOutboxDispatcher(options: OutboxDispatcherOptions): OutboxDispatcher {
	return new OutboxDispatcher(options)
}
