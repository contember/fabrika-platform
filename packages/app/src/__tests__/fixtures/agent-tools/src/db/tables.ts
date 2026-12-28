import { defineTables } from '@fabrika/db/tables'
import { vocabulary } from '../vocabulary'
import { columns } from './schema.generated'

export const tables = defineTables(vocabulary, columns)({
	projects: { scope: { dimension: 'project' }, actions: { read: 'work.read' } },
	tasks: {
		scope: { dimension: 'task' },
		actions: { read: 'work.read', update: 'work.write' },
		update: ['state'],
	},
	messages: {
		scope: { child: 'tasks' },
		actions: { read: 'work.read', insert: 'work.write' },
		insert: ['text'],
	},
})
