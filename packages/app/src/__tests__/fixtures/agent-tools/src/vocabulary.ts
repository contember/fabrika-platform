// Named 'notes' because the harness serves the audience notes@prod.
import { defineVocabulary } from '@fabrika/app/contract'

export const vocabulary = defineVocabulary({
	app: 'notes',
	dimensions: { project: {}, task: { in: 'project' } },
	actions: { 'work.read': 'Read tasks', 'work.write': 'Change tasks' },
	roles: {
		worker: { grants: ['work.read', 'work.write'] },
		reader: { grants: ['work.read'] },
	},
})
