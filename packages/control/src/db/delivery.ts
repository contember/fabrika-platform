import {
	assertDeliverySourceMutationResult,
	type CreateDeliveryPullRequestRequest,
	type DeliveryApprovalDto,
	type DeliveryDecisionDto,
	type DeliverySourceMutationResultDto,
	type MergeDeliveryPullRequestRequest,
	parseCreateDeliveryPullRequestRequest,
	parseDeliveryApproval,
	parseDeliveryDecision,
	parseMergeDeliveryPullRequestRequest,
	parsePlatformDeliveryPolicy,
	parseProjectDeliveryPolicy,
	type PlatformDeliveryPolicyDto,
	type ProjectDeliveryPolicyDto,
	sameDeliverySubject,
} from '@fabrika/control-contract'
import type { SqlDatabase } from '@fabrika/platform'
import { type HostedDeliveryBinding, parseHostedDeliveryBinding } from '../hosted-delivery-binding'
import type { DeliveryRegistryFence } from './delivery-admission'
import { DeliveryWorkflowRepository } from './delivery-workflow'
import { RevisionEnrollmentRepository } from './revision-enrollments'

interface PlatformPolicyRow {
	revision: number
	organization: string
	policy_json: string
}

interface ProjectPolicyRow {
	app_id: string
	revision: number
	policy_json: string
}

interface DecisionRow {
	decision_id: string
	app_id: string
	env: string
	decision_json: string
	revoked_at: number | null
}

interface ApprovalRow {
	approval_id: string
	decision_id: string
	approval_json: string
	revoked_at: number | null
}

interface SourceOperationRow {
	operation_id: string
	decision_id: string
	request_json: string
	actor_json: string
	result_json: string | null
}

export class DeliveryOperationConflict extends Error {
	constructor() {
		super('delivery operation identity changed')
	}
}

export class DeliveryPolicyConflict extends Error {
	constructor() {
		super('delivery policy revision changed')
	}
}

export class DeliveryRepository {
	readonly workflow: DeliveryWorkflowRepository
	readonly revisions: RevisionEnrollmentRepository
	constructor(private readonly db: SqlDatabase, private readonly now: () => number) {
		this.workflow = new DeliveryWorkflowRepository(db)
		this.revisions = new RevisionEnrollmentRepository(db)
	}

	async hasHostedBinding(appId: string, env: string): Promise<boolean> {
		return await this.db.prepare('SELECT binding_id FROM delivery_hosted_bindings WHERE app_id = ? AND env = ?')
			.bind(appId, env).first<{ binding_id: string }>() !== null
	}

	async getHostedBinding(appId: string, env: string): Promise<HostedDeliveryBinding | null> {
		const row = await this.db.prepare('SELECT binding_id, app_id, env, binding_json FROM delivery_hosted_bindings WHERE app_id = ? AND env = ?')
			.bind(appId, env).first<{ binding_id: string; app_id: string; env: string; binding_json: string }>()
		if (row === null) return null
		const binding = parseHostedDeliveryBinding(JSON.parse(row.binding_json))
		if (binding.bindingId !== row.binding_id || binding.registration.appId !== row.app_id || binding.registration.env !== row.env) {
			throw new Error('hosted binding persisted identity mismatch')
		}
		return binding
	}

	async enrollHostedBinding(binding: HostedDeliveryBinding, fence: DeliveryRegistryFence): Promise<void> {
		const bindingJson = JSON.stringify(binding)
		const inserted = await this.db.prepare(`INSERT INTO delivery_hosted_bindings (binding_id, app_id, env, binding_json)
			SELECT ?, ?, ?, ? WHERE ${fence.predicate} ON CONFLICT DO NOTHING RETURNING binding_id`)
			.bind(binding.bindingId, binding.registration.appId, binding.registration.env, bindingJson, ...fence.bindings).first<{ binding_id: string }>()
		if (inserted !== null) return
		const previous = await this.db.prepare(`SELECT binding_id FROM delivery_hosted_bindings
			WHERE binding_id = ? AND app_id = ? AND env = ? AND binding_json = ? AND ${fence.predicate}`)
			.bind(binding.bindingId, binding.registration.appId, binding.registration.env, bindingJson, ...fence.bindings).first<{ binding_id: string }>()
		if (previous === null) throw new Error('hosted binding enrollment conflict or registration changed')
	}

	async replaceDecision(expected: DeliveryDecisionDto, replacement: DeliveryDecisionDto): Promise<void> {
		const parsed = parseDeliveryDecision(replacement)
		if (
			parsed.decisionId !== expected.decisionId || !sameDeliverySubject(parsed.subject, expected.subject)
			|| JSON.stringify(parsed.actor) !== JSON.stringify(expected.actor) || JSON.stringify(parsed.policy) !== JSON.stringify(expected.policy)
		) {
			throw new DeliveryOperationConflict()
		}
		const row = await this.db.prepare(`UPDATE delivery_decisions SET decision_json = ?
			WHERE decision_id = ? AND decision_json = ? AND revoked_at IS NULL RETURNING decision_id`)
			.bind(JSON.stringify(parsed), expected.decisionId, JSON.stringify(expected)).first<{ decision_id: string }>()
		if (row === null) throw new DeliveryOperationConflict()
	}

	async approveDecision(expected: DeliveryDecisionDto, approval: DeliveryApprovalDto, replacement: DeliveryDecisionDto): Promise<void> {
		const parsed = parseDeliveryDecision(replacement)
		const reviewed = parseDeliveryApproval(approval)
		if (
			expected.decisionId !== parsed.decisionId || reviewed.decisionId !== expected.decisionId
			|| !sameDeliverySubject(expected.subject, parsed.subject) || !sameDeliverySubject(reviewed.subject, expected.subject)
			|| JSON.stringify(expected.actor) !== JSON.stringify(parsed.actor) || JSON.stringify(expected.policy) !== JSON.stringify(parsed.policy)
		) {
			throw new DeliveryOperationConflict()
		}
		const identity = expected.subject.kind === 'publish' ? expected.subject.publication : expected.subject.revision
		const assertionId = reviewed.approvalId
		try {
			await this.db.batch([
				this.db.prepare('UPDATE delivery_platform_policy SET revision = revision WHERE id = 1').bind(),
				this.db.prepare('UPDATE delivery_project_policy SET revision = revision WHERE app_id = ?').bind(identity.registration.appId),
				this.db.prepare(`UPDATE delivery_decisions SET decision_json = ? WHERE decision_id = ? AND decision_json = ? AND revoked_at IS NULL
					AND EXISTS (SELECT 1 FROM delivery_platform_policy WHERE id = 1 AND revision = ?)
					AND COALESCE((SELECT revision FROM delivery_project_policy WHERE app_id = ?), 0) = ?`)
					.bind(
						JSON.stringify(parsed),
						expected.decisionId,
						JSON.stringify(expected),
						expected.policy.platformRevision,
						identity.registration.appId,
						expected.policy.projectRevision ?? 0,
					),
				this.db.prepare(`INSERT INTO delivery_transaction_assertions (assertion_id, valid)
					SELECT ?, CASE WHEN EXISTS (SELECT 1 FROM delivery_decisions WHERE decision_id = ? AND decision_json = ? AND revoked_at IS NULL) THEN 1 ELSE 0 END`)
					.bind(assertionId, expected.decisionId, JSON.stringify(parsed)),
				this.db.prepare('INSERT INTO delivery_approvals (approval_id, decision_id, approval_json) VALUES (?, ?, ?)')
					.bind(reviewed.approvalId, reviewed.decisionId, JSON.stringify(reviewed)),
				this.db.prepare('DELETE FROM delivery_transaction_assertions WHERE assertion_id = ?').bind(assertionId),
			])
		} catch {
			throw new DeliveryOperationConflict()
		}
	}

	async getPlatform(): Promise<PlatformDeliveryPolicyDto | null> {
		const row = await this.db.prepare('SELECT revision, organization, policy_json FROM delivery_platform_policy WHERE id = 1').first<
			PlatformPolicyRow
		>()
		if (row === null) return null
		const data: unknown = JSON.parse(row.policy_json)
		const policy = parsePlatformDeliveryPolicy(data)
		if (policy.revision !== row.revision || policy.organization !== row.organization) throw new Error('delivery platform policy identity mismatch')
		return policy
	}

	async setPlatform(value: PlatformDeliveryPolicyDto, expectedRevision: number | null): Promise<PlatformDeliveryPolicyDto> {
		const policy = parsePlatformDeliveryPolicy(value)
		if (policy.revision !== (expectedRevision ?? 0) + 1) throw new DeliveryPolicyConflict()
		const statement = expectedRevision === null
			? this.db.prepare(`INSERT INTO delivery_platform_policy (id, revision, organization, policy_json)
				VALUES (1, ?, ?, ?) ON CONFLICT (id) DO NOTHING RETURNING revision, organization, policy_json`)
				.bind(policy.revision, policy.organization, JSON.stringify(policy))
			: this.db.prepare(`UPDATE delivery_platform_policy SET revision = ?, policy_json = ?
				WHERE id = 1 AND revision = ? AND organization = ? RETURNING revision, organization, policy_json`)
				.bind(policy.revision, JSON.stringify(policy), expectedRevision, policy.organization)
		if (await statement.first<PlatformPolicyRow>() === null) throw new DeliveryPolicyConflict()
		return policy
	}

	async getProject(appId: string): Promise<ProjectDeliveryPolicyDto | null> {
		const row = await this.db.prepare('SELECT app_id, revision, policy_json FROM delivery_project_policy WHERE app_id = ?').bind(appId).first<
			ProjectPolicyRow
		>()
		if (row === null) return null
		const data: unknown = JSON.parse(row.policy_json)
		const policy = parseProjectDeliveryPolicy(data)
		if (policy.appId !== row.app_id || policy.revision !== row.revision) throw new Error('delivery project policy identity mismatch')
		return policy
	}

	async setProject(value: ProjectDeliveryPolicyDto, expectedRevision: number | null, platformRevision: number): Promise<ProjectDeliveryPolicyDto> {
		const policy = parseProjectDeliveryPolicy(value)
		if (policy.revision !== (expectedRevision ?? 0) + 1) throw new DeliveryPolicyConflict()
		const statement = expectedRevision === null
			? this.db.prepare(`INSERT INTO delivery_project_policy (app_id, revision, policy_json)
				SELECT ?, ?, ? FROM delivery_platform_policy WHERE id = 1 AND revision = ?
				ON CONFLICT (app_id) DO NOTHING RETURNING app_id, revision, policy_json`)
				.bind(policy.appId, policy.revision, JSON.stringify(policy), platformRevision)
			: this.db.prepare(`UPDATE delivery_project_policy SET revision = ?, policy_json = ?
				WHERE app_id = ? AND revision = ?
				AND EXISTS (SELECT 1 FROM delivery_platform_policy WHERE id = 1 AND revision = ?)
				RETURNING app_id, revision, policy_json`)
				.bind(policy.revision, JSON.stringify(policy), policy.appId, expectedRevision, platformRevision)
		// This write locks the ceiling for the transaction on both databases, including PostgreSQL.
		const results = await this.db.batch<ProjectPolicyRow>([
			this.db.prepare('UPDATE delivery_platform_policy SET revision = revision WHERE id = 1 AND revision = ?').bind(platformRevision),
			statement,
		])
		if (results.at(1)?.results.length !== 1) throw new DeliveryPolicyConflict()
		return policy
	}

	async getProjectOwner(appId: string): Promise<string | null> {
		const row = await this.db.prepare('SELECT principal_id FROM delivery_project_owners WHERE app_id = ?').bind(appId).first<{ principal_id: string }>()
		return row?.principal_id ?? null
	}

	async bindProjectOwner(appId: string, principalId: string): Promise<void> {
		await this.db.prepare(`INSERT INTO delivery_project_owners (app_id, principal_id) VALUES (?, ?)
			ON CONFLICT (app_id) DO NOTHING`).bind(appId, principalId).run()
		if (await this.getProjectOwner(appId) !== principalId) throw new Error('delivery project already belongs to another principal')
	}

	async storeDecision(value: unknown): Promise<void> {
		const decision = parseDeliveryDecision(value)
		const identity = decision.subject.kind === 'publish' ? decision.subject.publication : decision.subject.revision
		await this.db.prepare(`INSERT INTO delivery_decisions (decision_id, app_id, env, decision_json)
			VALUES (?, ?, ?, ?)`).bind(decision.decisionId, identity.registration.appId, identity.registration.env, JSON.stringify(decision)).run()
	}

	async getDecision(decisionId: string) {
		const row = await this.db.prepare('SELECT * FROM delivery_decisions WHERE decision_id = ?').bind(decisionId).first<DecisionRow>()
		if (row === null || row.revoked_at !== null) return null
		const data: unknown = JSON.parse(row.decision_json)
		const decision = parseDeliveryDecision(data)
		const identity = decision.subject.kind === 'publish' ? decision.subject.publication : decision.subject.revision
		if (decision.decisionId !== row.decision_id || identity.registration.appId !== row.app_id || identity.registration.env !== row.env) {
			throw new Error('delivery decision identity mismatch')
		}
		return decision
	}

	async findDeployDecision(
		appId: string,
		env: string,
		trigger: 'webhook' | 'poll',
		ref: string,
		commitSha: string,
	): Promise<DeliveryDecisionDto | null> {
		const rows = await this.db.prepare(`SELECT * FROM delivery_decisions WHERE app_id = ? AND env = ? AND revoked_at IS NULL
			ORDER BY decision_id DESC LIMIT 100`).bind(appId, env).all<DecisionRow>()
		for (const row of rows.results) {
			const decision = parseDeliveryDecision(JSON.parse(row.decision_json))
			if (
				decision.subject.kind === 'deploy' && decision.subject.trigger === trigger && decision.subject.ref === ref
				&& decision.subject.expectedCommitSha === commitSha && decision.outcome === 'allowed'
			) return decision
		}
		return null
	}

	async storeApproval(value: unknown): Promise<void> {
		const approval = parseDeliveryApproval(value)
		await this.db.prepare(`INSERT INTO delivery_approvals (approval_id, decision_id, approval_json)
			VALUES (?, ?, ?)`).bind(approval.approvalId, approval.decisionId, JSON.stringify(approval)).run()
	}

	async getApproval(decisionId: string) {
		const row = await this.db.prepare('SELECT * FROM delivery_approvals WHERE decision_id = ?').bind(decisionId).first<ApprovalRow>()
		if (row === null || row.revoked_at !== null) return null
		const data: unknown = JSON.parse(row.approval_json)
		const approval = parseDeliveryApproval(data)
		if (approval.approvalId !== row.approval_id || approval.decisionId !== row.decision_id) throw new Error('delivery approval identity mismatch')
		return approval
	}

	async revokeDecision(decisionId: string): Promise<void> {
		const now = this.now()
		await this.db.batch([
			this.db.prepare('UPDATE delivery_decisions SET revoked_at = COALESCE(revoked_at, ?) WHERE decision_id = ?').bind(now, decisionId),
			this.db.prepare('UPDATE delivery_approvals SET revoked_at = COALESCE(revoked_at, ?) WHERE decision_id = ?').bind(now, decisionId),
		])
	}

	async beginSourceOperation(
		value: CreateDeliveryPullRequestRequest | MergeDeliveryPullRequestRequest,
		trustedDecision: DeliveryDecisionDto,
	): Promise<DeliverySourceMutationResultDto | null> {
		const request = value.subject.kind === 'pull-request' ? parseCreateDeliveryPullRequestRequest(value) : parseMergeDeliveryPullRequestRequest(value)
		const decision = parseDeliveryDecision(trustedDecision)
		if (request.decisionId !== decision.decisionId || !sameDeliverySubject(request.subject, decision.subject)) throw new DeliveryOperationConflict()
		const requestJson = JSON.stringify(request)
		const actorJson = JSON.stringify(decision.actor)
		await this.db.prepare(`INSERT INTO delivery_source_operations (operation_id, decision_id, request_json, actor_json)
			VALUES (?, ?, ?, ?) ON CONFLICT (operation_id) DO NOTHING`).bind(request.operationId, decision.decisionId, requestJson, actorJson).run()
		const row = await this.db.prepare('SELECT * FROM delivery_source_operations WHERE operation_id = ?').bind(request.operationId).first<
			SourceOperationRow
		>()
		if (row === null) throw new Error('delivery source operation disappeared')
		if (row.decision_id !== decision.decisionId || row.request_json !== requestJson || row.actor_json !== actorJson) {
			throw new DeliveryOperationConflict()
		}
		if (row.result_json === null) return null
		const result: unknown = JSON.parse(row.result_json)
		return assertDeliverySourceMutationResult(request, result)
	}

	async completeSourceOperation(
		request: CreateDeliveryPullRequestRequest | MergeDeliveryPullRequestRequest,
		value: unknown,
	): Promise<DeliverySourceMutationResultDto> {
		const parsedRequest = request.subject.kind === 'pull-request'
			? parseCreateDeliveryPullRequestRequest(request)
			: parseMergeDeliveryPullRequestRequest(request)
		const result = assertDeliverySourceMutationResult(parsedRequest, value)
		const resultJson = JSON.stringify(result)
		const row = await this.db.prepare(`UPDATE delivery_source_operations SET result_json = ?
			WHERE operation_id = ? AND decision_id = ? AND request_json = ?
			AND (result_json IS NULL OR result_json = ?) RETURNING operation_id`)
			.bind(resultJson, parsedRequest.operationId, parsedRequest.decisionId, JSON.stringify(parsedRequest), resultJson).first<{ operation_id: string }>()
		if (row === null) throw new DeliveryOperationConflict()
		return result
	}
}
