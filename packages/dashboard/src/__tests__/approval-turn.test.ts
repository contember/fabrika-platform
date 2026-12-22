import { describe, expect, test } from 'bun:test'
import { waitingTurn } from '../lib/approval-turn'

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
