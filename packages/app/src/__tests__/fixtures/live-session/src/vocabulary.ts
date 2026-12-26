// Named 'notes' because the harness serves the audience notes@prod.
import { defineVocabulary } from '@fabrika/app/contract'

export const vocabulary = defineVocabulary({
	app: 'notes',
	dimensions: { mailbox: {} },
	actions: { 'mail.read': 'Read the mailboxes', 'mail.send': 'Send from the mailboxes' },
	roles: { sender: { grants: ['mail.read', 'mail.send'] } },
	terminal: { identify: '/identify' },
})
