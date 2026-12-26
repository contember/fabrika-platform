import type { PriorIssueState } from '@fabrika/operations-contract'
import { describe, expect, test } from 'bun:test'
import { applyIssueMutation } from '../issues.js'

const resolved: PriorIssueState = {
	status: 'resolved',
	resolvedInRelease: null,
	snoozeUntil: null,
	snoozeUntilCount: null,
}

describe('issue lifecycle semantics', () => {
	test('normalises mutation data before persistence adapters see it', () => {
		expect(applyIssueMutation(resolved, { kind: 'comment', text: '  investigate this  ' }).activity).toEqual({
			kind: 'comment',
			data: { text: 'investigate this' },
		})
		expect(applyIssueMutation(resolved, { kind: 'snooze_count', additional: 5, currentCount: 12 })).toMatchObject({
			status: 'ignored',
			snoozeUntilCount: 17,
			activity: { kind: 'snoozed', data: { count: 5 } },
		})
		expect(applyIssueMutation(resolved, { kind: 'resolve_in_release', release: '  v3  ' })).toMatchObject({
			status: 'resolved',
			resolvedInRelease: 'v3',
		})
	})
})
