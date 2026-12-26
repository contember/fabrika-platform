import type { IssueMutation, IssueMutationDecision, PriorIssueState } from '@fabrika/operations-contract'

export function applyIssueMutation(prior: PriorIssueState, mutation: IssueMutation): IssueMutationDecision {
	if (mutation.kind === 'status') {
		return {
			status: mutation.status,
			activity: mutation.status === prior.status
				? null
				: { kind: 'status', data: { from: prior.status, to: mutation.status } },
		}
	}
	if (mutation.kind === 'comment') {
		const text = mutation.text.trim()
		if (text.length === 0 || text.length > 5000) throw new RangeError('Comment must contain between 1 and 5000 characters.')
		return { status: prior.status, activity: { kind: 'comment', data: { text } } }
	}
	if (mutation.kind === 'assign') {
		return {
			status: prior.status,
			assignedTo: mutation.principalId,
			assignedToLabel: mutation.principalLabel,
			activity: {
				kind: 'assigned',
				data: { to: mutation.principalLabel, toId: mutation.principalId },
			},
		}
	}
	if (mutation.kind === 'snooze_until') {
		if (!Number.isInteger(mutation.until) || mutation.until <= 0) throw new RangeError('Snooze time must be a positive integer.')
		return {
			status: 'ignored',
			snoozeUntil: mutation.until,
			snoozeUntilCount: null,
			resolvedInRelease: null,
			activity: { kind: 'snoozed', data: { until: mutation.until } },
		}
	}
	if (mutation.kind === 'snooze_count') {
		if (!Number.isInteger(mutation.additional) || mutation.additional <= 0 || mutation.additional > 100_000) {
			throw new RangeError('Snooze count must be between 1 and 100000.')
		}
		return {
			status: 'ignored',
			snoozeUntil: null,
			snoozeUntilCount: mutation.currentCount + mutation.additional,
			resolvedInRelease: null,
			activity: { kind: 'snoozed', data: { count: mutation.additional } },
		}
	}
	if (mutation.kind === 'resolve_in_release') {
		const release = mutation.release?.trim() || null
		return {
			status: 'resolved',
			snoozeUntil: null,
			snoozeUntilCount: null,
			resolvedInRelease: release,
			activity: { kind: 'snoozed', data: { release } },
		}
	}
	if (!mutation.target) throw new RangeError('Merge target is required.')
	return {
		status: prior.status,
		mergedInto: mutation.target,
		activity: { kind: 'merged', data: { into: mutation.target } },
	}
}
