import {
	deliveryEnvironmentRule,
	deliveryIdentifier,
	deliveryInteger,
	deliveryObject,
	deliveryOrganization,
	deliveryString,
	deliveryVersion,
	parseDeliveryPolicyRevision,
} from './delivery-policy.js'
import type { DeliveryAutomationRuleDto, DeliveryPolicyRevisionDto, EffectiveDeliveryPolicyDto } from './delivery-policy.js'

/** IAM supplies this attribution after verifying its downstream delegation, never from RPC input. */
export interface DeliveryDelegatedActorDto {
	readonly principalId: string
	readonly actorId: string
	readonly delegationId: string
}

/** SHA-256 of the canonical persisted source, namespace, target, artifact and build configuration. */
export interface DeliveryRegistrationIdentityDto {
	readonly appId: string
	readonly env: string
	readonly provider: string
	readonly sha256: string
}

interface DeliverySourceCoordinatesDto {
	readonly installationId: number
	readonly owner: string
	readonly repository: string
	readonly ref: string
	readonly baseRef: string
}

export interface DeliveryZeropsSourceBindingDto extends DeliverySourceCoordinatesDto {
	readonly provider: 'zerops'
	readonly connectionId: string
}

export interface DeliveryCloudflareSourceBindingDto extends DeliverySourceCoordinatesDto {
	readonly provider: 'cloudflare'
}

export type DeliverySourceBindingDto = DeliveryZeropsSourceBindingDto | DeliveryCloudflareSourceBindingDto

export interface DeliveryPublicationIdentityDto {
	readonly publicationId: string
	readonly revisionId: string
	readonly source: DeliverySourceBindingDto
	readonly registration: DeliveryRegistrationIdentityDto
	readonly expectedBaseCommitSha: string
	readonly expectedHeadCommitSha: string | null
	readonly trustedConfigSha256: string
	readonly intentSha256: string
}

/** Authorizes exact publication inputs before the resulting Git commit exists. */
export interface DeliveryPublicationSubjectDto {
	readonly kind: 'publish'
	readonly publication: DeliveryPublicationIdentityDto
}

/** The immutable proposed revision; a merge produces a separate commit, not a replacement revision. */
export interface DeliveryRevisionDto {
	readonly revisionId: string
	readonly source: DeliverySourceBindingDto
	readonly registration: DeliveryRegistrationIdentityDto
	readonly baseCommitSha: string
	readonly commitSha: string
}

export interface DeliveryPullRequestEvidenceDto {
	readonly number: number
	readonly baseCommitSha: string
	readonly headCommitSha: string
	readonly mergeCommitSha: string | null
}

export type DeliveryRequiredCheckDto =
	| { readonly kind: 'check-run'; readonly name: string; readonly appId: number }
	| { readonly kind: 'status'; readonly context: string }

export interface DeliveryCheckEvidenceDto {
	readonly checkId: string
	readonly name: string
	readonly identity: DeliveryRequiredCheckDto
	readonly commitSha: string
	readonly conclusion: 'pending' | 'success' | 'failure' | 'cancelled' | 'skipped' | 'neutral' | 'timed-out' | 'action-required'
}

export interface DeliveryPullRequestSubjectDto {
	readonly kind: 'pull-request'
	readonly revision: DeliveryRevisionDto
	readonly expectedCommitSha: string
}

export interface DeliveryMergeSubjectDto {
	readonly kind: 'merge'
	readonly revision: DeliveryRevisionDto
	readonly expectedCommitSha: string
	readonly pullRequest: DeliveryPullRequestEvidenceDto
	readonly checks: readonly DeliveryCheckEvidenceDto[]
	readonly method: 'merge' | 'squash' | 'rebase'
}

export interface DeliveryDeploySubjectDto {
	readonly kind: 'deploy'
	readonly revision: DeliveryRevisionDto
	readonly expectedCommitSha: string
	readonly trigger: 'manual' | 'webhook' | 'poll'
	readonly ref: string
	readonly pullRequest: DeliveryPullRequestEvidenceDto & { readonly mergeCommitSha: string }
}

export type DeliveryAutomationSubjectDto =
	| DeliveryPublicationSubjectDto
	| DeliveryPullRequestSubjectDto
	| DeliveryMergeSubjectDto
	| DeliveryDeploySubjectDto

export interface DeliveryApprovalDto {
	readonly version: 1
	readonly approvalId: string
	readonly decisionId: string
	readonly policy: DeliveryPolicyRevisionDto
	readonly subject: DeliveryAutomationSubjectDto
	readonly actor: DeliveryDelegatedActorDto
	readonly reviewerPrincipalId: string
	readonly outcome: 'approved' | 'rejected'
	readonly createdAt: number
	readonly expiresAt: number
}

export type DeliveryDecisionReason = 'automation-enabled' | 'automation-disabled' | 'approval-required' | 'approval-approved' | 'approval-rejected'

export interface DeliveryDecisionDto {
	readonly version: 1
	readonly decisionId: string
	readonly policy: DeliveryPolicyRevisionDto
	readonly subject: DeliveryAutomationSubjectDto
	readonly actor: DeliveryDelegatedActorDto
	readonly outcome: 'allowed' | 'denied' | 'approval-required'
	readonly reason: DeliveryDecisionReason
	readonly approvalId: string | null
	readonly createdAt: number
	readonly expiresAt: number
}

export interface DecideDeliveryAutomationRequest {
	readonly subject: DeliveryAutomationSubjectDto
}

export interface RecordDeliveryApprovalRequest {
	readonly decisionId: string
	readonly outcome: 'approved' | 'rejected'
}

export interface GetDeliveryDecisionRequest {
	readonly decisionId: string
}

export interface EvaluateDeliveryAutomationInput {
	readonly decisionId: string
	readonly policy: EffectiveDeliveryPolicyDto
	readonly subject: DeliveryAutomationSubjectDto
	readonly actor: DeliveryDelegatedActorDto
	/** A trusted Control record, not caller-supplied approval evidence. */
	readonly approval?: DeliveryApprovalDto
	readonly now: number
	readonly expiresAt: number
}

/** This is policy evaluation only. IAM permission checks and source/registration observation remain mandatory. */
export function evaluateDeliveryAutomation(input: EvaluateDeliveryAutomationInput): DeliveryDecisionDto {
	const subject = parseDeliveryAutomationSubject(input.subject)
	const actor = parseDeliveryDelegatedActor(input.actor)
	assertPolicySubject(input.policy, subject)
	assertLifetime(input.now, input.expiresAt)
	const rule = ruleForSubject(input.policy, subject)
	const approval = input.approval === undefined ? undefined : parseDeliveryApproval(input.approval)
	const matchingApproval = approval !== undefined
		&& approval.decisionId === input.decisionId
		&& approval.createdAt <= input.now && approval.expiresAt > input.now
		&& samePolicyRevision(approval.policy, input.policy.revision)
		&& sameDeliverySubject(approval.subject, subject)
		&& sameActor(approval.actor, actor)
	let outcome: DeliveryDecisionDto['outcome'] = 'allowed'
	let reason: DeliveryDecisionReason = 'automation-enabled'
	if (!rule.enabled) {
		outcome = 'denied'
		reason = 'automation-disabled'
	} else if (rule.approvalRequired) {
		if (!matchingApproval) {
			outcome = 'approval-required'
			reason = 'approval-required'
		} else if (approval.outcome === 'rejected') {
			outcome = 'denied'
			reason = 'approval-rejected'
		} else {
			reason = 'approval-approved'
		}
	}
	return {
		version: 1,
		decisionId: input.decisionId,
		policy: input.policy.revision,
		subject,
		actor,
		outcome,
		reason,
		approvalId: matchingApproval && rule.enabled && rule.approvalRequired ? approval.approvalId : null,
		createdAt: input.now,
		expiresAt: matchingApproval && rule.approvalRequired ? Math.min(input.expiresAt, approval.expiresAt) : input.expiresAt,
	}
}

export interface AssertDeliveryDecisionInput {
	/** Load by decisionId from trusted storage; a DTO alone does not prove authorization. */
	readonly decision: DeliveryDecisionDto
	readonly policy: EffectiveDeliveryPolicyDto
	/** Construct from freshly observed source and persisted registration, not the decision snapshot. */
	readonly subject: DeliveryAutomationSubjectDto
	readonly actor: DeliveryDelegatedActorDto
	readonly now: number
}

/** Re-check before every effect, including manual, webhook, poll and queued/reconciled deployment paths. */
export function assertDeliveryDecision(input: AssertDeliveryDecisionInput): void {
	const decision = parseDeliveryDecision(input.decision)
	if (!Number.isSafeInteger(input.now) || input.now < 0) throw new Error('invalid delivery evidence time')
	assertPolicySubject(input.policy, input.subject)
	if (decision.createdAt > input.now || decision.expiresAt <= input.now) throw new Error('delivery decision expired or not yet valid')
	if (!samePolicyRevision(decision.policy, input.policy.revision)) throw new Error('delivery decision policy changed')
	if (!sameActor(decision.actor, input.actor)) throw new Error('delivery decision actor changed')
	if (!sameDeliverySubject(decision.subject, input.subject)) throw new Error('delivery decision subject changed')
	const rule = ruleForSubject(input.policy, input.subject)
	if (!rule.enabled || decision.outcome !== 'allowed') throw new Error('delivery automation not allowed')
	if (rule.approvalRequired && (decision.reason !== 'approval-approved' || decision.approvalId === null)) {
		throw new Error('delivery approval required')
	}
}

export function sameDeliverySubject(left: DeliveryAutomationSubjectDto, right: DeliveryAutomationSubjectDto): boolean {
	return JSON.stringify(parseDeliveryAutomationSubject(left)) === JSON.stringify(parseDeliveryAutomationSubject(right))
}

function sameActor(left: DeliveryDelegatedActorDto, right: DeliveryDelegatedActorDto): boolean {
	return left.principalId === right.principalId && left.actorId === right.actorId && left.delegationId === right.delegationId
}

function samePolicyRevision(left: DeliveryPolicyRevisionDto, right: DeliveryPolicyRevisionDto): boolean {
	return left.platformRevision === right.platformRevision && left.projectRevision === right.projectRevision
}

function assertPolicySubject(policy: EffectiveDeliveryPolicyDto, subject: DeliveryAutomationSubjectDto): void {
	const identity = subject.kind === 'publish' ? subject.publication : subject.revision
	if (policy.appId !== identity.registration.appId) throw new Error('delivery policy app mismatch')
	if (policy.organization.toLowerCase() !== identity.source.owner.toLowerCase()) throw new Error('delivery policy organization mismatch')
}

function ruleForSubject(policy: EffectiveDeliveryPolicyDto, subject: DeliveryAutomationSubjectDto): DeliveryAutomationRuleDto {
	if (subject.kind === 'publish' || subject.kind === 'pull-request') return policy.rules.pullRequest
	if (subject.kind === 'merge') return policy.rules.merge
	return deliveryEnvironmentRule(policy.rules.deployments, subject.revision.registration.env) ?? { enabled: false, approvalRequired: false }
}

export function parseDeliveryAutomationSubject(value: unknown): DeliveryAutomationSubjectDto {
	const data = deliveryObject(value, ['kind', 'publication', 'revision', 'expectedCommitSha', 'pullRequest', 'checks', 'trigger', 'ref', 'method'])
	const kind: unknown = Reflect.get(data, 'kind')
	if (kind === 'publish') {
		deliveryObject(data, ['kind', 'publication'])
		return { kind, publication: parseDeliveryPublicationIdentity(Reflect.get(data, 'publication')) }
	}
	const revision = parseDeliveryRevision(Reflect.get(data, 'revision'))
	const expectedCommitSha = deliveryCommit(data, 'expectedCommitSha')
	if (kind === 'pull-request') {
		deliveryObject(data, ['kind', 'revision', 'expectedCommitSha'])
		if (expectedCommitSha !== revision.commitSha) throw new Error('pull request revision commit mismatch')
		return { kind, revision, expectedCommitSha }
	}
	if (kind === 'merge') {
		deliveryObject(data, ['kind', 'revision', 'expectedCommitSha', 'pullRequest', 'checks', 'method'])
		const pullRequest = parseDeliveryPullRequestEvidence(Reflect.get(data, 'pullRequest'))
		assertRevisionPullRequest(revision, pullRequest)
		if (expectedCommitSha !== revision.commitSha || pullRequest.mergeCommitSha !== null) throw new Error('merge revision commit mismatch')
		const checks = parseDeliveryChecks(Reflect.get(data, 'checks'))
		if (checks.some((check) => check.commitSha !== expectedCommitSha)) throw new Error('check commit mismatch')
		const method: unknown = Reflect.get(data, 'method')
		if (method !== 'merge' && method !== 'squash' && method !== 'rebase') throw new Error('invalid merge method')
		return { kind, revision, expectedCommitSha, pullRequest, checks, method }
	}
	if (kind === 'deploy') {
		deliveryObject(data, ['kind', 'revision', 'expectedCommitSha', 'pullRequest', 'trigger', 'ref'])
		const trigger: unknown = Reflect.get(data, 'trigger')
		if (trigger !== 'manual' && trigger !== 'webhook' && trigger !== 'poll') throw new Error('invalid delivery trigger')
		const pullRequest = parseDeliveryPullRequestEvidence(Reflect.get(data, 'pullRequest'))
		assertRevisionPullRequest(revision, pullRequest)
		const mergeCommitSha = pullRequest.mergeCommitSha
		if (mergeCommitSha === null || expectedCommitSha !== mergeCommitSha) throw new Error('deploy merge commit mismatch')
		return { kind, revision, expectedCommitSha, trigger, ref: deliveryRef(data, 'ref'), pullRequest: { ...pullRequest, mergeCommitSha } }
	}
	throw new Error('invalid delivery subject kind')
}

export function parseDeliveryRevision(value: unknown): DeliveryRevisionDto {
	const data = deliveryObject(value, ['revisionId', 'source', 'registration', 'baseCommitSha', 'commitSha'])
	const source = parseDeliverySourceBinding(Reflect.get(data, 'source'))
	const registration = parseDeliveryRegistrationIdentity(Reflect.get(data, 'registration'))
	if (source.provider !== registration.provider) throw new Error('delivery source provider mismatch')
	return {
		revisionId: deliveryIdentifier(data, 'revisionId'),
		source,
		registration,
		baseCommitSha: deliveryCommit(data, 'baseCommitSha'),
		commitSha: deliveryCommit(data, 'commitSha'),
	}
}

export function parseDeliverySourceBinding(value: unknown): DeliverySourceBindingDto {
	const source = deliveryObject(value, ['provider', 'connectionId', 'installationId', 'owner', 'repository', 'ref', 'baseRef'])
	const repository = deliveryString(source, 'repository', 100)
	if (!/^[A-Za-z0-9._-]{1,100}$/.test(repository) || repository === '.' || repository === '..') throw new Error('invalid delivery repository')
	const ref = deliveryRef(source, 'ref')
	const baseRef = deliveryRef(source, 'baseRef')
	if (!baseRef.startsWith('refs/heads/')) throw new Error('delivery base must be a branch')
	const coordinates = {
		installationId: deliveryInteger(source, 'installationId', 1),
		owner: deliveryOrganization(source, 'owner'),
		repository: repository.toLowerCase(),
		ref,
		baseRef,
	}
	const provider: unknown = Reflect.get(source, 'provider')
	if (provider === 'zerops') return { provider, connectionId: deliveryIdentifier(source, 'connectionId'), ...coordinates }
	if (provider === 'cloudflare') {
		deliveryObject(source, ['provider', 'installationId', 'owner', 'repository', 'ref', 'baseRef'])
		return { provider, ...coordinates }
	}
	throw new Error('invalid delivery source provider')
}

export function parseDeliveryRegistrationIdentity(value: unknown): DeliveryRegistrationIdentityDto {
	const registration = deliveryObject(value, ['appId', 'env', 'provider', 'sha256'])
	return {
		appId: deliveryIdentifier(registration, 'appId'),
		env: deliveryIdentifier(registration, 'env'),
		provider: deliveryIdentifier(registration, 'provider'),
		sha256: deliverySha256(registration, 'sha256'),
	}
}

export function parseDeliveryPublicationIdentity(value: unknown): DeliveryPublicationIdentityDto {
	const data = deliveryObject(value, [
		'publicationId',
		'revisionId',
		'source',
		'registration',
		'expectedBaseCommitSha',
		'expectedHeadCommitSha',
		'trustedConfigSha256',
		'intentSha256',
	])
	const source = parseDeliverySourceBinding(Reflect.get(data, 'source'))
	const registration = parseDeliveryRegistrationIdentity(Reflect.get(data, 'registration'))
	if (source.provider !== registration.provider) throw new Error('delivery source provider mismatch')
	if (!source.ref.startsWith('refs/heads/') || source.ref === source.baseRef) throw new Error('publication requires a distinct branch')
	return {
		publicationId: deliveryIdentifier(data, 'publicationId'),
		revisionId: deliveryIdentifier(data, 'revisionId'),
		source,
		registration,
		expectedBaseCommitSha: deliveryCommit(data, 'expectedBaseCommitSha'),
		expectedHeadCommitSha: Reflect.get(data, 'expectedHeadCommitSha') === null ? null : deliveryCommit(data, 'expectedHeadCommitSha'),
		trustedConfigSha256: deliverySha256(data, 'trustedConfigSha256'),
		intentSha256: deliverySha256(data, 'intentSha256'),
	}
}

export function deliverySha256(value: object, key: string): string {
	const result = deliveryString(value, key, 64)
	if (!/^[0-9a-f]{64}$/.test(result)) throw new Error(`invalid delivery ${key}`)
	return result
}

export function parseDeliveryPullRequestEvidence(value: unknown): DeliveryPullRequestEvidenceDto {
	const data = deliveryObject(value, ['number', 'baseCommitSha', 'headCommitSha', 'mergeCommitSha'])
	return {
		number: deliveryInteger(data, 'number', 1),
		baseCommitSha: deliveryCommit(data, 'baseCommitSha'),
		headCommitSha: deliveryCommit(data, 'headCommitSha'),
		mergeCommitSha: Reflect.get(data, 'mergeCommitSha') === null ? null : deliveryCommit(data, 'mergeCommitSha'),
	}
}

function assertRevisionPullRequest(revision: DeliveryRevisionDto, pullRequest: DeliveryPullRequestEvidenceDto): void {
	if (pullRequest.headCommitSha !== revision.commitSha || pullRequest.baseCommitSha !== revision.baseCommitSha) {
		throw new Error('pull request revision changed')
	}
}

export function parseDeliveryRequiredCheck(value: unknown): DeliveryRequiredCheckDto {
	const data = deliveryObject(value, ['kind', 'name', 'appId', 'context'])
	const kind: unknown = Reflect.get(data, 'kind')
	if (kind === 'check-run') {
		deliveryObject(data, ['kind', 'name', 'appId'])
		return { kind, name: deliveryString(data, 'name', 200), appId: deliveryInteger(data, 'appId', 1) }
	}
	if (kind === 'status') {
		deliveryObject(data, ['kind', 'context'])
		return { kind, context: deliveryString(data, 'context', 200) }
	}
	throw new Error('invalid delivery required check')
}

export function parseDeliveryRequiredChecks(value: unknown): readonly DeliveryRequiredCheckDto[] {
	if (!Array.isArray(value) || value.length > 100) throw new Error('invalid delivery required checks')
	const checks = value.map((entry: unknown) => parseDeliveryRequiredCheck(entry))
	const keys = checks.map((check) => JSON.stringify(check))
	if (new Set(keys).size !== keys.length) throw new Error('duplicate delivery required check')
	return checks.sort((left, right) => JSON.stringify(left) < JSON.stringify(right) ? -1 : JSON.stringify(left) > JSON.stringify(right) ? 1 : 0)
}

export function parseDeliveryCheckEvidence(value: unknown): DeliveryCheckEvidenceDto {
	const data = deliveryObject(value, ['checkId', 'name', 'identity', 'commitSha', 'conclusion'])
	const identity = parseDeliveryRequiredCheck(Reflect.get(data, 'identity'))
	const name = deliveryString(data, 'name', 200)
	if (name !== (identity.kind === 'check-run' ? identity.name : identity.context)) throw new Error('delivery check name identity mismatch')
	const conclusion: unknown = Reflect.get(data, 'conclusion')
	if (
		conclusion !== 'pending' && conclusion !== 'success' && conclusion !== 'failure' && conclusion !== 'cancelled' && conclusion !== 'skipped'
		&& conclusion !== 'neutral' && conclusion !== 'timed-out' && conclusion !== 'action-required'
	) throw new Error('invalid delivery check conclusion')
	return {
		checkId: deliveryString(data, 'checkId'),
		name,
		identity,
		commitSha: deliveryCommit(data, 'commitSha'),
		conclusion,
	}
}

export function parseDeliveryChecks(value: unknown): readonly DeliveryCheckEvidenceDto[] {
	if (!Array.isArray(value) || value.length > 100) throw new Error('invalid delivery checks')
	const checks = value.map((entry: unknown) => parseDeliveryCheckEvidence(entry))
	if (new Set(checks.map((check) => check.checkId)).size !== checks.length) throw new Error('duplicate delivery check')
	return checks.sort((left, right) => left.checkId < right.checkId ? -1 : left.checkId > right.checkId ? 1 : 0)
}

export function parseDeliveryDelegatedActor(value: unknown): DeliveryDelegatedActorDto {
	const data = deliveryObject(value, ['principalId', 'actorId', 'delegationId'])
	return {
		principalId: deliveryString(data, 'principalId'),
		actorId: deliveryString(data, 'actorId'),
		delegationId: deliveryString(data, 'delegationId'),
	}
}

export function parseDeliveryApproval(value: unknown): DeliveryApprovalDto {
	const data = deliveryObject(value, [
		'version',
		'approvalId',
		'decisionId',
		'policy',
		'subject',
		'actor',
		'reviewerPrincipalId',
		'outcome',
		'createdAt',
		'expiresAt',
	])
	deliveryVersion(data)
	const outcome: unknown = Reflect.get(data, 'outcome')
	if (outcome !== 'approved' && outcome !== 'rejected') throw new Error('invalid delivery approval outcome')
	const createdAt = deliveryInteger(data, 'createdAt')
	const expiresAt = deliveryInteger(data, 'expiresAt')
	assertLifetime(createdAt, expiresAt)
	return {
		version: 1,
		approvalId: deliveryIdentifier(data, 'approvalId'),
		decisionId: deliveryIdentifier(data, 'decisionId'),
		policy: parseDeliveryPolicyRevision(Reflect.get(data, 'policy')),
		subject: parseDeliveryAutomationSubject(Reflect.get(data, 'subject')),
		actor: parseDeliveryDelegatedActor(Reflect.get(data, 'actor')),
		reviewerPrincipalId: deliveryString(data, 'reviewerPrincipalId'),
		outcome,
		createdAt,
		expiresAt,
	}
}

export function parseDeliveryDecision(value: unknown): DeliveryDecisionDto {
	const data = deliveryObject(value, [
		'version',
		'decisionId',
		'policy',
		'subject',
		'actor',
		'outcome',
		'reason',
		'approvalId',
		'createdAt',
		'expiresAt',
	])
	deliveryVersion(data)
	const outcome: unknown = Reflect.get(data, 'outcome')
	const reason: unknown = Reflect.get(data, 'reason')
	if (outcome !== 'allowed' && outcome !== 'denied' && outcome !== 'approval-required') throw new Error('invalid delivery decision outcome')
	if (
		reason !== 'automation-enabled' && reason !== 'automation-disabled' && reason !== 'approval-required'
		&& reason !== 'approval-approved' && reason !== 'approval-rejected'
	) throw new Error('invalid delivery decision reason')
	const approvalId = Reflect.get(data, 'approvalId') === null ? null : deliveryIdentifier(data, 'approvalId')
	if (
		(outcome === 'allowed' && reason !== 'automation-enabled' && reason !== 'approval-approved')
		|| (outcome === 'denied' && reason !== 'automation-disabled' && reason !== 'approval-rejected')
		|| (outcome === 'approval-required' && reason !== 'approval-required')
		|| ((reason === 'approval-approved' || reason === 'approval-rejected') !== (approvalId !== null))
	) throw new Error('inconsistent delivery decision')
	const createdAt = deliveryInteger(data, 'createdAt')
	const expiresAt = deliveryInteger(data, 'expiresAt')
	assertLifetime(createdAt, expiresAt)
	return {
		version: 1,
		decisionId: deliveryIdentifier(data, 'decisionId'),
		policy: parseDeliveryPolicyRevision(Reflect.get(data, 'policy')),
		subject: parseDeliveryAutomationSubject(Reflect.get(data, 'subject')),
		actor: parseDeliveryDelegatedActor(Reflect.get(data, 'actor')),
		outcome,
		reason,
		approvalId,
		createdAt,
		expiresAt,
	}
}

export function parseDecideDeliveryAutomationRequest(value: unknown): DecideDeliveryAutomationRequest {
	const data = deliveryObject(value, ['subject'])
	return { subject: parseDeliveryAutomationSubject(Reflect.get(data, 'subject')) }
}

export function parseRecordDeliveryApprovalRequest(value: unknown): RecordDeliveryApprovalRequest {
	const data = deliveryObject(value, ['decisionId', 'outcome'])
	const outcome: unknown = Reflect.get(data, 'outcome')
	if (outcome !== 'approved' && outcome !== 'rejected') throw new Error('invalid delivery approval outcome')
	return { decisionId: deliveryIdentifier(data, 'decisionId'), outcome }
}

export function parseGetDeliveryDecisionRequest(value: unknown): GetDeliveryDecisionRequest {
	const data = deliveryObject(value, ['decisionId'])
	return { decisionId: deliveryIdentifier(data, 'decisionId') }
}

function assertLifetime(createdAt: number, expiresAt: number): void {
	if (!Number.isSafeInteger(createdAt) || createdAt < 0 || !Number.isSafeInteger(expiresAt) || expiresAt <= createdAt) {
		throw new Error('invalid delivery evidence lifetime')
	}
}

export function deliveryCommit(value: object, key: string): string {
	const result = deliveryString(value, key, 40)
	if (!/^[0-9a-f]{40}$/.test(result)) throw new Error(`invalid delivery ${key}`)
	return result
}

export function deliveryRef(value: object, key: string): string {
	const ref = deliveryString(value, key, 1024)
	if (!ref.startsWith('refs/heads/') && !ref.startsWith('refs/tags/')) throw new Error('delivery ref must be concrete')
	if (
		/[\s~^:?*[\\]/.test(ref) || ref.includes('..') || ref.includes('@{')
		|| ref.split('/').some((part) => part.length === 0 || part.startsWith('.') || part.endsWith('.') || part.endsWith('.lock'))
	) throw new Error('invalid delivery ref')
	return ref
}
