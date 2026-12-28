import type { TypedColumnList } from '@fabrika/db'

export interface DB {
	projects: { id: string; name: string }
	tasks: { id: string; project_id: string; brief: string; reporter: string | null; state: string }
	messages: { id: string; task_id: string; project_id: string; text: string }
}

export const columns: TypedColumnList<DB> = {
	projects: { columns: ['id', 'name'], foreignKeys: [], notNull: ['id', 'name'] },
	tasks: {
		columns: ['id', 'project_id', 'brief', 'reporter', 'state'],
		foreignKeys: [{ columns: ['project_id'], table: 'projects', references: ['id'] }],
		notNull: ['id', 'project_id', 'brief', 'state'],
	},
	messages: {
		columns: ['id', 'task_id', 'project_id', 'text'],
		foreignKeys: [{ columns: ['task_id', 'project_id'], table: 'tasks', references: ['id', 'project_id'] }],
		notNull: ['id', 'task_id', 'project_id', 'text'],
	},
}
