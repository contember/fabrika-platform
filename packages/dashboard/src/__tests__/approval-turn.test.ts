import { describe, expect, test } from 'bun:test'
import { waitingTurn } from '../lib/approval-turn'
import { tallyLine } from '../routes/approvals/index'

const OPEN = { requesterMayApprove: true, requesterPersonId: 'user-ana', firstApproverId: null }

describe('whose turn a waiting item is', () => {
	test('an item waits for the viewer, with the attention lamp, unless the viewer already moved', () => {
		expect(waitingTurn(OPEN, 'user-bo')).toEqual({ lamp: 'wait', text: 'Needs your decision' })
		expect(waitingTurn(OPEN, null)).toEqual({ lamp: 'wait', text: 'Needs your decision' })
	})

	test('the first of two approvers waits for a second person', () => {
		expect(waitingTurn({ ...OPEN, firstApproverId: 'user-bo' }, 'user-bo')).toEqual({ lamp: 'idle', text: 'You approved, a second person decides' })
		expect(waitingTurn({ ...OPEN, firstApproverId: 'user-bo' }, 'user-cy').lamp).toBe('wait')
	})

	test('the asker waits for another person only where the asker may not approve', () => {
		expect(waitingTurn({ ...OPEN, requesterMayApprove: false }, 'user-ana')).toEqual({ lamp: 'idle', text: 'You asked, another person decides' })
		expect(waitingTurn(OPEN, 'user-ana').lamp).toBe('wait')
	})
})

describe('the tally under the Approvals title', () => {
	const kind = (one: string, mine: number, all: number) => ({ one, many: `${one}s`, mine, all })

	test("it names the viewer's share by kind, leaves out a kind with none, and counts the rest as somebody else's", () => {
		expect(tallyLine([kind('deploy', 2, 3), kind('plan', 0, 1), kind('request', 1, 1), kind('grant', 0, 1)])).toBe(
			'3 wait for your decision: 2 deploys, 1 request. 3 wait for somebody else.',
		)
	})

	test('it says so when nothing waits, or nothing waits for the viewer', () => {
		expect(tallyLine([kind('deploy', 0, 0), kind('grant', 0, 0)])).toBe('Nothing waits for a decision.')
		expect(tallyLine([kind('deploy', 0, 1)])).toBe('Nothing waits for your decision. 1 waits for somebody else.')
		expect(tallyLine([kind('grant', 1, 1)])).toBe('1 waits for your decision: 1 grant.')
	})
})
