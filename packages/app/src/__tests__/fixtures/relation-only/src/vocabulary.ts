// Two actions held through a relation only: a mailbox is read and written by the person its row names, and by nobody else.
// Named 'notes' because the harness serves the audience notes@prod.
import { defineVocabulary } from '@fabrika/app/contract'

export const vocabulary = defineVocabulary({
	app: 'notes',
	dimensions: { project: {}, mailbox: { in: 'project' } },
	actions: {
		'work.read': 'Read the projects',
		'mail.read': { label: 'Read the own mailbox', held: 'relation' },
		'mail.write': { label: 'Write into the own mailbox', held: 'relation' },
	},
	relations: { owner: { dimension: 'mailbox' } },
	roles: {
		member: { grants: ['work.read'], via: { owner: ['mail.read', 'mail.write'] } },
		reader: { grants: ['work.read'], member: { scope: 'project', assignableBy: ['reader'] }, via: { owner: ['mail.read'] } },
	},
})
