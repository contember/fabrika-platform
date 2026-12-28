import { describe, expect, test } from 'bun:test'
import { actionLists, type DeclaredAction, declaredActions, relationOnlyActions } from '../schema-actions'

describe('the action lists of a schema', () => {
	const declared: readonly DeclaredAction[] = [
		{ action: 'work.read', description: 'Read the work' },
		{ action: 'mail.read', held: 'relation' },
		{ action: 'finance.read', description: 'Read finances', consent: 'explicit' },
		{ action: 'mail.send', held: 'relation', consent: 'explicit' },
	]

	test('hold each action once, by its marks, and read back to the same actions', () => {
		const lists = actionLists(declared)
		expect(lists).toEqual({
			actions: [{ action: 'work.read', description: 'Read the work' }],
			relationActions: [{ action: 'mail.read' }],
			consentActions: [{ action: 'finance.read', description: 'Read finances' }, { action: 'mail.send', held: 'relation' }],
		})
		expect(declaredActions(lists)).toEqual([...declared])
		expect(relationOnlyActions(lists)).toEqual(['mail.read', 'mail.send'])
	})

	test('leave out the lists of marks no action has', () => {
		expect(actionLists([{ action: 'work.read' }])).toEqual({ actions: [{ action: 'work.read' }] })
	})
})
