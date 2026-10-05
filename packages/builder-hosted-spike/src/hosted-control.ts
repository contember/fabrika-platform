import type { AuthContext, FetchLike, TokenVerifier } from '@fabrika/auth'
import {
	fitsDownstreamDelegationGrant,
	isOAuthResourceUri,
	parseDelegateAccessResult,
	parseDelegatedPermissions,
	parseDelegationTargets,
	permits,
	permitsDelegationTarget,
	uuidv7,
} from '@fabrika/auth-core'
import type { DownstreamDelegationGrant, IamDelegationRpc } from '@fabrika/auth-core'
import { z } from 'zod'
import { createRpcClient } from '../../app/src/client'
import type { DeliveryControlRpcContract } from '../../control-contract/src/index'
import { readBoundedBody } from '../../data-core/src/data-http'
import { type BuilderBinding, configuredBindings } from './bindings'
import { hostedDeliveryFlowSchema } from './hosted-lifecycle-contracts'
import type { HostedDeliveryCapability, HostedDeliveryConnector, HostedDeliveryFlow, HostedDeliverySession } from './hosted-lifecycle-contracts'
import { BuilderError } from './model'
import { sha256 } from './persistence/contracts'
import type { SqlBuilderStore } from './persistence/repository'

export interface HostedControlConnectorOptions {
	store: SqlBuilderStore
	bindings: readonly BuilderBinding[]
	sourceApp: string
	controlApp: string
	controlResource: string
	delegation: IamDelegationRpc
	verifier: TokenVerifier
	fetch?: FetchLike
}
const delegationRequestSchema = z.object({
	sourceApp: z.string().min(1),
	targetApp: z.string().min(1),
	resource: z.string().url(),
	permissions: z.unknown().transform(parseDelegatedPermissions).refine(value => value !== null),
	targets: z.unknown().transform(parseDelegationTargets).refine(value => value !== null),
	requestId: z.string().uuid(),
}).strict()
const delegationRowSchema = z.object({
	id: z.string().uuid(),
	status: z.enum(['admitted', 'ready', 'unknown', 'expired']),
	delegation_id: z.string().nullable(),
	consent_hash: z.string(),
	generation: z.number().int().nonnegative(),
	expires_at: z.number().int().nullable(),
	request: z.string(),
})
const actions = ['delivery.decide', 'source.pull-request.create', 'source.pull-request.merge', 'deploy.trigger']
const capabilityAction: Record<HostedDeliveryCapability, string> = {
	publication: 'source.pull-request.create',
	publish: 'source.pull-request.create',
	'pull-request': 'source.pull-request.create',
	merge: 'source.pull-request.merge',
	deploy: 'deploy.trigger',
	decision: 'delivery.decide',
	status: 'delivery.decide',
}

export class HostedControlConnector implements HostedDeliveryConnector {
	private readonly bindings: readonly BuilderBinding[]
	constructor(private readonly options: HostedControlConnectorOptions) {
		this.bindings = configuredBindings(options.bindings)
		const url = new URL(options.controlResource)
		if (
			!isOAuthResourceUri(options.controlResource) || options.sourceApp === options.controlApp
			|| url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
			|| url.pathname !== '/api/automation/rpc' || url.href !== options.controlResource
		) throw new Error('Invalid hosted Control configuration')
	}
	private grant(auth: AuthContext, binding: BuilderBinding, flow: HostedDeliveryFlow): DownstreamDelegationGrant {
		const configured = this.bindings.find(value => value.id === binding.id)
		if (!configured || JSON.stringify(configured) !== JSON.stringify(binding) || auth.principal?.type !== 'user') {
			throw new BuilderError('Delivery binding not found.', 404)
		}
		const flowActions = flow.capabilities
			? [
				'delivery.decide',
				'source.pull-request.create',
				...flow.capabilities.filter(value => value !== 'pull-request').map(value => capabilityAction[value]),
			]
			: auth.authentication?.kind === 'session'
			? ['delivery.decide', 'source.pull-request.create']
			: actions
		const selectedActions = flow.observer ? flowActions.filter(action => action !== 'deploy.trigger') : flowActions
		const grant: DownstreamDelegationGrant = {
			app: this.options.controlApp,
			resource: this.options.controlResource,
			permissions: selectedActions.map(action => ({ action, scope: { type: 'app', value: binding.application.appId } })),
			targets: selectedActions.map(action => ({ action, target: { appId: binding.application.appId, env: binding.application.environment } })),
		}
		if (auth.authentication?.kind === 'session') return grant
		if (auth.authentication?.kind !== 'oauth') throw new BuilderError('Interactive or OAuth delivery authority required.', 403)
		const consent = auth.authentication.downstream.find(value =>
			value.app === grant.app && value.resource === grant.resource
			&& value.permissions.some(permission =>
				permission.action === 'delivery.decide' && permission.scope.type === 'app' && permission.scope.value === binding.application.appId
			)
			&& permitsDelegationTarget(value.targets, 'delivery.decide', { appId: binding.application.appId, env: binding.application.environment })
		)
		if (!consent) throw new BuilderError('Exact downstream Control consent required.', 403)
		const permitted = grant.permissions.filter(permission =>
			fitsDownstreamDelegationGrant({
				...grant,
				permissions: [permission],
				targets: grant.targets.filter(target => target.action === permission.action),
			}, [consent])
		)
		return {
			...grant,
			permissions: permitted,
			targets: grant.targets.filter(target => permitted.some(permission => permission.action === target.action)),
		}
	}
	async connect(
		auth: AuthContext,
		binding: BuilderBinding,
		capability: HostedDeliveryCapability,
		rawFlow: HostedDeliveryFlow,
		sourceJwt?: string,
	): Promise<HostedDeliverySession> {
		const flow = hostedDeliveryFlowSchema.extend({ observer: z.boolean().optional() }).parse(rawFlow)
		const observer = flow.observer
		if (observer && capability !== 'status') throw new BuilderError('An observation grant cannot admit delivery effects.', 403)
		const grant = this.grant(auth, binding, flow)
		const principal = auth.principal
		if (!principal || !grant.permissions.some(value => value.action === capabilityAction[capability])) {
			throw new BuilderError('This delivery capability was not consented.', 403)
		}
		if (!sourceJwt || sourceJwt.length > 32768) throw new BuilderError('Verified request source credential required.', 403)
		const consentHash = sha256(JSON.stringify({ grant, authentication: auth.authentication }))
		const purpose = observer ? 'observer' : 'mutation'
		const previousRow = await this.options.store.db.prepare(`SELECT id, status, delegation_id, consent_hash, generation, expires_at, request
			FROM builder_hosted_delegations WHERE actor = ? AND binding_id = ? AND publication_operation_id = ? AND purpose = ? ORDER BY generation DESC LIMIT 1`)
			.bind(principal.id, binding.id, flow.publicationOperationId, purpose).first<unknown>()
		const previous = previousRow === null ? null : delegationRowSchema.parse(previousRow)
		const now = Math.floor(this.options.store.now() / 1000)
		const generation = observer && previous && (previous.status === 'expired' || previous.consent_hash !== consentHash
				|| previous.expires_at !== null && previous.expires_at <= now)
			? previous.generation + 1
			: previous?.generation ?? 0
		const id = uuidv7()
		const request = {
			sourceApp: this.options.sourceApp,
			targetApp: grant.app,
			resource: grant.resource,
			permissions: grant.permissions,
			targets: grant.targets,
			requestId: id,
		}
		await this.options.store.db.prepare(
			`INSERT INTO builder_hosted_delegations (id, actor, binding_id, publication_operation_id, consent_hash, purpose, generation, status, delegation_id, expires_at, request)
			SELECT ?, ?, ?, ?, ?, ?, ?, 'admitted', NULL, NULL, ? WHERE (SELECT COUNT(*) FROM builder_hosted_delegations) < ?
			ON CONFLICT (actor, binding_id, publication_operation_id, purpose, generation) DO NOTHING`,
		)
			.bind(
				id,
				principal.id,
				binding.id,
				flow.publicationOperationId,
				consentHash,
				purpose,
				generation,
				JSON.stringify(request),
				this.options.store.limits.maxOperations,
			).run()
		const row = await this.options.store.db.prepare(
			'SELECT id, status, delegation_id, consent_hash, generation, expires_at, request FROM builder_hosted_delegations WHERE actor = ? AND binding_id = ? AND publication_operation_id = ? AND purpose = ? AND generation = ?',
		)
			.bind(principal.id, binding.id, flow.publicationOperationId, purpose, generation).first<unknown>()
		if (!row) throw new BuilderError('Delegation capacity exceeded.', 429)
		const saved = delegationRowSchema.parse(row)
		const stored = delegationRequestSchema.parse(JSON.parse(saved.request))
		if (
			!stored.permissions || !stored.targets || stored.requestId !== saved.id || saved.consent_hash !== consentHash
			|| JSON.stringify(stored) !== JSON.stringify({ ...request, requestId: saved.id })
		) throw new BuilderError('Delegation request identity changed.', 409)
		if (!observer && saved.expires_at !== null && saved.expires_at <= now) {
			throw new BuilderError('Original publication delegation expired; start a new publication flow.', 403)
		}
		let token: string
		let actor: HostedDeliverySession['actor']
		try {
			const result = parseDelegateAccessResult(
				await this.options.delegation.delegateAccess({ ...stored, permissions: stored.permissions, targets: stored.targets, credential: sourceJwt }),
			)
			if (!result) throw new Error()
			if (!result.ok) {
				if (observer && result.reason === 'authority_lost') {
					await this.options.store.db.prepare("UPDATE builder_hosted_delegations SET status = 'expired' WHERE id = ?").bind(saved.id).run()
				}
				const reasons = {
					invalid_token: 'source credential is invalid or expired',
					not_allowed: 'the exact requested grant is not allowed',
					invalid_input: 'IAM rejected the exact delegation request',
					authority_lost: 'source or original delegation authority is no longer valid',
				}
				throw new BuilderError(`Live IAM delegation refused: ${reasons[result.reason]}.`, 403)
			}
			if (saved.delegation_id !== null && saved.delegation_id !== result.delegationId) {
				throw new BuilderError('Original delegation identity changed.', 409)
			}
			if (saved.expires_at !== null && result.expiresAt > saved.expires_at) throw new BuilderError('Original delegation expiry cannot be extended.', 403)
			token = result.token
			actor = await this.verify(token, principal.id, result.delegationId, grant, auth.authentication, result.expiresAt)
			await this.options.store.db.prepare(
				"UPDATE builder_hosted_delegations SET status = 'ready', delegation_id = ?, expires_at = ? WHERE id = ? AND (delegation_id IS NULL OR delegation_id = ?) AND (expires_at IS NULL OR expires_at >= ?)",
			)
				.bind(result.delegationId, result.expiresAt, saved.id, result.delegationId, result.expiresAt).run()
		} catch (error) {
			if (error instanceof BuilderError) throw error
			await this.options.store.db.prepare("UPDATE builder_hosted_delegations SET status = 'unknown' WHERE id = ? AND delegation_id IS NULL").bind(
				saved.id,
			).run()
			throw new BuilderError('IAM delegation exchange unavailable or outcome unknown.', 503)
		}
		const rpc = createRpcClient<DeliveryControlRpcContract>({
			baseUrl: this.options.controlResource,
			fetch: async (_input, init) => {
				const signal = AbortSignal.timeout(5000)
				try {
					if (typeof init?.body !== 'string' || new TextEncoder().encode(init.body).byteLength > 65536) throw new Error()
					const response = await (this.options.fetch ?? fetch)(this.options.controlResource, {
						...init,
						headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
						credentials: 'omit',
						redirect: 'manual',
						signal,
					})
					if (response.redirected || response.status >= 300 && response.status < 400) throw new Error()
					const bytes = await readBoundedBody(response.body, 524288, signal)
					return new Response(bytes, { status: response.status, headers: { 'content-type': 'application/json' } })
				} catch {
					throw new BuilderError('Private Control exchange unavailable.', 503)
				}
			},
		})
		const mutate = async <Result>(effect: () => Promise<Result>): Promise<Result> => {
			if (observer) throw new BuilderError('An observation grant cannot admit delivery effects.', 403)
			return effect()
		}
		return {
			actor,
			createPublication: input => mutate(() => rpc.deliveryPublications.create(input)),
			decide: input => mutate(() => rpc.deliveryAutomation.decide(input)),
			getDecision: input => rpc.deliveryAutomation.getDecision(input),
			publish: input => mutate(() => rpc.source.publishRevision(input)),
			createPullRequest: input => mutate(() => rpc.source.createPullRequest(input)),
			merge: input => mutate(() => rpc.source.mergePullRequest(input)),
			status: input => rpc.source.status(input),
			deploy: input => mutate(() => rpc.deploy(input)),
		}
	}
	private async verify(
		token: string,
		principalId: string,
		delegationId: string,
		grant: DownstreamDelegationGrant,
		source: AuthContext['authentication'],
		expiresAt: number,
	) {
		const result = await this.options.verifier.verify(token)
		if (
			!result.ok || result.claims.sub !== principalId || result.claims.ptype !== 'user' || result.claims.exp !== expiresAt
			|| result.claims.app !== this.options.controlApp || result.claims.aud !== this.options.controlResource
			|| !grant.permissions.every(permission => permits(result.claims.perms, permission.action, permission.scope))
			|| result.claims.authentication?.kind !== 'delegation' || result.claims.authentication.delegationId !== delegationId
			|| result.claims.authentication.sourceApp !== this.options.sourceApp
			|| JSON.stringify(result.claims.authentication.source) !== JSON.stringify(source)
			|| !grant.targets.every(target =>
				permitsDelegationTarget(
					result.claims.authentication?.kind === 'delegation' ? result.claims.authentication.targets : [],
					target.action,
					target.target,
				)
			)
		) {
			throw new BuilderError('Verified downstream actor required.', 403)
		}
		return { principalId, actorId: this.options.sourceApp, delegationId }
	}
}
