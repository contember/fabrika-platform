import type { TypedColumnList } from '@fabrika/db'

export interface DB {
	projects: { id: string; name: string }
	mailboxes: { id: string; project_id: string; owner_id: string; address: string }
	messages: { id: string; mailbox_id: string; project_id: string; subject: string }
}

export const columns: TypedColumnList<DB> = {
	projects: { columns: ['id', 'name'], foreignKeys: [], notNull: ['id', 'name'] },
	mailboxes: {
		columns: ['id', 'project_id', 'owner_id', 'address'],
		foreignKeys: [{ columns: ['project_id'], table: 'projects', references: ['id'] }],
		notNull: ['id', 'project_id', 'owner_id', 'address'],
	},
	messages: {
		columns: ['id', 'mailbox_id', 'project_id', 'subject'],
		foreignKeys: [{ columns: ['mailbox_id', 'project_id'], table: 'mailboxes', references: ['id', 'project_id'] }],
		notNull: ['id', 'mailbox_id', 'project_id', 'subject'],
	},
}
