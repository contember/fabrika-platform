import { assertDeliverySourceObservation } from '@fabrika/control-contract'
import type { DeliveryCheckEvidenceDto, DeliverySourceObservationDto } from '@fabrika/control-contract'
import type { GitHubCheckEvidence, GitHubPullRequest } from '@fabrika/github-app'
import { createHash } from 'node:crypto'
import { sourceAbortable as abortable } from './kernel-repository'
import type { SourceRepositoryClientFactory } from './kernel-repository'
import { parseSourceObservationRequest } from './mutation-codecs'
import type { SourceObservationRequest } from './mutation-codecs'
import { resolveSourceBuilderBinding } from './mutation-config'
import type { SourceBindingResolver, SourceBuilderBinding } from './mutation-config'
import { SourceMutationError } from './mutation-store'

export interface SourceObservationsOptions {
	readonly repositoryClient: SourceRepositoryClientFactory
	readonly bindingResolver: SourceBindingResolver
	/** Epoch seconds, matching the Delivery contract. */
	readonly now?: () => number
}

/** Fresh read-only evidence behind authenticated Control RPC; it neither claims nor releases mutation ownership. */
export class SourceObservations {
	private readonly now: () => number
	constructor(private readonly options: SourceObservationsOptions) {
		this.now = options.now ?? (() => Math.floor(Date.now() / 1000))
	}

	async observe(raw: SourceObservationRequest, signal: AbortSignal): Promise<DeliverySourceObservationDto> {
		const input = parseSourceObservationRequest(raw)
		const binding = resolveSourceBuilderBinding(this.options.bindingResolver, input.sourceBinding, input.registration)
		try {
			if (signal.aborted) throw new SourceMutationError('unavailable')
			const client = await abortable(this.options.repositoryClient(binding, signal), signal)
			const baseBranch = binding.baseRef.slice(11)
			const headBranch = binding.ref.slice(11)
			const base = await abortable(client.readRef(baseBranch, signal), signal)
			const head = await abortable(client.readRef(headBranch, signal), signal)
			if (base === null || base.branch !== baseBranch || (head !== null && head.branch !== headBranch)) throw new SourceMutationError('refused')
			if ((await abortable(client.readCommit(base.sha, signal), signal)).sha !== base.sha) throw new SourceMutationError('refused')
			if (head !== null && (await abortable(client.readCommit(head.sha, signal), signal)).sha !== head.sha) throw new SourceMutationError('refused')
			const pr = input.pullRequestNumber === undefined ? null : await abortable(client.readPullRequest(input.pullRequestNumber, signal), signal)
			if (
				pr !== null && (pr.number !== input.pullRequestNumber || pr.head.branch !== headBranch || pr.base.branch !== baseBranch
					|| pr.head.sha !== head?.sha || (!pr.merged && pr.base.sha !== base.sha))
			) throw new SourceMutationError('refused')
			if (pr?.merged) {
				if (pr.mergeCommitSha === null) throw new SourceMutationError('refused')
				if ((await abortable(client.readCommit(pr.base.sha, signal), signal)).sha !== pr.base.sha) throw new SourceMutationError('refused')
				if ((await abortable(client.readCommit(pr.mergeCommitSha, signal), signal)).sha !== pr.mergeCommitSha) throw new SourceMutationError('refused')
			}
			const evidence = head === null ? null : await abortable(client.readCheckEvidence(head.sha, signal), signal)
			if (evidence !== null && evidence.sha !== head?.sha) throw new SourceMutationError('refused')
			const checks = evidence === null ? [] : observationChecks(evidence)
			const currentBase = await abortable(client.readRef(baseBranch, signal), signal)
			const currentHead = await abortable(client.readRef(headBranch, signal), signal)
			if (currentBase?.sha !== base.sha || (currentHead?.sha ?? null) !== (head?.sha ?? null)) throw new SourceMutationError('conflict')
			if (signal.aborted) throw new SourceMutationError('unavailable')
			const headCommitSha = head?.sha ?? null
			const baseCommitSha = pr?.merged ? pr.base.sha : base.sha
			return assertDeliverySourceObservation(input.sourceBinding, input.registration, {
				source: input.sourceBinding,
				registration: input.registration,
				observedAt: this.now(),
				baseCommitSha,
				...(pr?.merged ? { currentBaseCommitSha: base.sha } : {}),
				headCommitSha,
				requiredChecks: binding.requiredChecks,
				checks,
				pullRequest: pr === null
					? null
					: { number: pr.number, baseCommitSha: pr.base.sha, headCommitSha: pr.head.sha, mergeCommitSha: pr.mergeCommitSha },
				protection: { baseCommitSha, headCommitSha, state: protectionState(pr, binding, checks) },
			}, input.pullRequestNumber)
		} catch (error) {
			throw new SourceMutationError(error instanceof SourceMutationError ? error.code : 'unavailable')
		}
	}
}

function observationChecks(evidence: GitHubCheckEvidence): readonly DeliveryCheckEvidenceDto[] {
	if (evidence.checks.length + evidence.statuses.length > 100) throw new SourceMutationError('refused')
	type ObservedCheck = Pick<DeliveryCheckEvidenceDto, 'identity' | 'conclusion'>
	const entries: ObservedCheck[] = [
		...evidence.checks.map((check): ObservedCheck => ({
			identity: { kind: 'check-run', name: check.name, appId: check.appId },
			conclusion: check.status !== 'completed' ? 'pending' : checkConclusion(check.conclusion),
		})),
		...evidence.statuses.map((status): ObservedCheck => ({
			identity: { kind: 'status', context: status.context },
			conclusion: status.state === 'error' ? 'failure' : status.state,
		})),
	]
	return entries.map((entry, index) => ({
		checkId: `observation-${createHash('sha256').update(JSON.stringify(entry.identity)).digest('hex')}-${index}`,
		name: entry.identity.kind === 'check-run' ? entry.identity.name : entry.identity.context,
		identity: entry.identity,
		commitSha: evidence.sha,
		conclusion: entry.conclusion,
	}))
}

function checkConclusion(value: string | null): DeliveryCheckEvidenceDto['conclusion'] {
	if (value === 'success' || value === 'failure' || value === 'cancelled' || value === 'skipped' || value === 'neutral') return value
	if (value === 'timed_out') return 'timed-out'
	if (value === 'action_required') return 'action-required'
	return 'failure'
}

function protectionState(
	pr: GitHubPullRequest | null,
	binding: SourceBuilderBinding,
	checks: readonly DeliveryCheckEvidenceDto[],
): DeliverySourceObservationDto['protection']['state'] {
	if (pr === null) return 'unknown'
	if (pr.state !== 'open' || pr.draft || pr.merged || pr.mergeable === false) return 'blocked'
	if (
		pr.mergeableState === 'dirty' || pr.mergeableState === 'blocked' || pr.mergeableState === 'behind' || pr.mergeableState === 'unstable'
		|| pr.mergeableState === 'draft'
	) return 'blocked'
	if (pr.mergeable !== true || pr.mergeableState !== 'clean') return 'unknown'
	return binding.requiredChecks.every((required) => {
			const matching = checks.filter((check) => JSON.stringify(check.identity) === JSON.stringify(required))
			return matching.length === 1 && matching[0]?.conclusion === 'success'
		})
		? 'satisfied'
		: 'blocked'
}
