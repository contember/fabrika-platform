import type { AuthContext } from '@fabrika/auth'
import {
	assertDeliveryDecision,
	type DeliveryDecisionDto,
	type DeliveryDelegatedActorDto,
	evaluateDeliveryAutomation,
	resolveDeliveryPolicy,
	type TriggerDeployRequest,
} from '@fabrika/control-contract'
import { ACTIONS } from './actions'
import { fail } from './api/domain'
import { type ControlRepositories, type RunRow } from './db'
import { deliveryRegistrationIdentity } from './delivery-registration'
import { canAtCoordinates } from './iam'
import { parseGitHubRepo } from './repo-source'

export function deliveryDelegatedActor(auth: AuthContext): DeliveryDelegatedActorDto {
	const authentication = auth.authentication
	if (auth.principal !== null && authentication?.kind === 'oauth') {
		return { principalId: auth.principal.id, actorId: authentication.clientId, delegationId: authentication.grantId }
	}
	if (auth.principal === null || authentication?.kind !== 'delegation') fail(403, 'verified OAuth or downstream delegation required')
	return { principalId: auth.principal.id, actorId: authentication.sourceApp, delegationId: authentication.delegationId }
}

export async function authorizeDecisionDeploy(
	repositories: ControlRepositories,
	auth: AuthContext,
	input: TriggerDeployRequest,
	ref: string,
	resource?: string,
): Promise<{ decision: DeliveryDecisionDto; expectedCommitSha: string; registrationSha256: string }> {
	const actor = deliveryDelegatedActor(auth)
	if (!canAtCoordinates(auth, ACTIONS.DEPLOY_TRIGGER, input.appId, input.env, resource)) fail(404, 'app env not found')
	if (input.decisionId === undefined) fail(403, 'a persisted delivery decision is required')
	const stored = await repositories.delivery.getDecision(input.decisionId)
	if (stored === null || stored.subject.kind !== 'deploy') fail(404, 'delivery decision not found')
	const { subject } = stored
	if (
		subject.revision.registration.appId !== input.appId || subject.revision.registration.env !== input.env || subject.trigger !== 'manual'
		|| subject.ref !== ref
	) {
		fail(409, 'delivery decision deployment coordinates changed')
	}
	if (input.expectedCommitSha !== undefined && input.expectedCommitSha !== subject.expectedCommitSha) {
		fail(409, 'expected commit does not match delivery decision')
	}
	try {
		await revalidateStoredDeployDecision(repositories, stored, actor)
	} catch {
		fail(409, 'delivery decision is no longer valid')
	}
	return { decision: stored, expectedCommitSha: subject.expectedCommitSha, registrationSha256: subject.revision.registration.sha256 }
}

export async function revalidateStoredDeployDecision(
	repositories: ControlRepositories,
	decision: DeliveryDecisionDto,
	actor: DeliveryDelegatedActorDto,
): Promise<void> {
	if (decision.subject.kind !== 'deploy') throw new Error('deployment decision required')
	const { subject } = decision
	const { appId, env } = subject.revision.registration
	const registration = await deliveryRegistrationIdentity(repositories, appId, env)
	const app = await repositories.registry.getApp(appId)
	const source = subject.revision.source
	const repository = app === null ? null : parseGitHubRepo(app.repo_url)
	if (
		app === null || repository === null || source.owner.toLowerCase() !== repository.owner.toLowerCase()
		|| source.repository.toLowerCase() !== repository.repo.toLowerCase()
		|| source.installationId !== app.github_installation_id || (source.provider === 'zerops' && source.connectionId !== app.github_connection_id)
	) throw new Error('delivery decision source registration changed')
	const platform = await repositories.delivery.getPlatform()
	if (platform === null) throw new Error('delivery policy is missing')
	const project = await repositories.delivery.getProject(appId)
	const policy = resolveDeliveryPolicy(platform, appId, project)
	const approval = await repositories.delivery.getApproval(decision.decisionId)
	const now = Math.floor(Date.now() / 1000)
	const current = evaluateDeliveryAutomation({
		decisionId: decision.decisionId,
		policy,
		subject: { ...subject, revision: { ...subject.revision, registration } },
		actor,
		...(approval === null ? {} : { approval }),
		now,
		expiresAt: decision.expiresAt,
	})
	if (current.outcome !== decision.outcome || current.approvalId !== decision.approvalId) throw new Error('delivery decision approval changed')
	assertDeliveryDecision({ decision, policy, subject: current.subject, actor, now })
}

export async function assertRunDeliveryRegistration(
	repositories: ControlRepositories,
	run: RunRow,
	authorize?: (decision: DeliveryDecisionDto) => Promise<void>,
): Promise<DeliveryDecisionDto | null> {
	const evidence = await repositories.runs.getDeliveryEvidence(run.id)
	if (evidence === null) throw new Error('delivery run disappeared')
	if (evidence.registrationSha256 !== null) {
		const registration = await deliveryRegistrationIdentity(repositories, run.app_id, run.env)
		if (registration.sha256 !== evidence.registrationSha256) throw new Error('delivery run registration changed')
	}
	if (evidence.decisionId === null) {
		if (await repositories.delivery.hasHostedBinding(run.app_id, run.env)) throw new Error('hosted deployment requires a delivery decision')
		return null
	}
	const decision = await repositories.delivery.getDecision(evidence.decisionId)
	if (decision === null || decision.subject.kind !== 'deploy') throw new Error('delivery run decision is unavailable')
	const { subject } = decision
	if (
		subject.expectedCommitSha !== run.commit_sha || subject.ref !== run.ref || subject.trigger !== run.trigger
		|| subject.revision.registration.appId !== run.app_id || subject.revision.registration.env !== run.env
	) throw new Error('delivery run decision identity changed')
	await revalidateStoredDeployDecision(repositories, decision, decision.actor)
	if (authorize === undefined) throw new Error('current IAM and source deployment authorization unavailable')
	await authorize(decision)
	const currentDecision = await repositories.delivery.getDecision(decision.decisionId)
	if (JSON.stringify(currentDecision) !== JSON.stringify(decision)) throw new Error('deployment decision changed during authorization')
	if (evidence.registrationSha256 !== (await deliveryRegistrationIdentity(repositories, run.app_id, run.env)).sha256) {
		throw new Error('deployment registration changed during authorization')
	}
	return decision
}
