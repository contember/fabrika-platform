import { defineTables } from '@fabrika/db/tables'
import { vocabulary } from '../vocabulary'
import { columns } from './schema.generated'

export const tables = defineTables(vocabulary, columns)({
	runs: {
		scope: { app: 'a run of a job belongs to the whole application' },
		actions: { read: 'runs.read', insert: 'runs.record' },
		insert: ['job'],
	},
})
