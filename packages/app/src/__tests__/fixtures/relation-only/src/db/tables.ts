import { defineTables } from '@fabrika/db/tables'
import { vocabulary } from '../vocabulary'
import { columns } from './schema.generated'

export const tables = defineTables(vocabulary, columns)({
	projects: { scope: { dimension: 'project' }, actions: { read: 'work.read' } },
	mailboxes: {
		scope: { dimension: 'mailbox' },
		actions: { read: 'mail.read' },
		confers: { owner: { principal: 'owner_id' } },
	},
	messages: {
		scope: { child: 'mailboxes' },
		actions: { read: 'mail.read', insert: 'mail.write' },
		insert: ['subject'],
	},
})
