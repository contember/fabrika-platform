import { defineTables } from '@fabrika/db/tables'
import { vocabulary } from '../vocabulary'
import { columns } from './schema.generated'

export const tables = defineTables(vocabulary, columns)({
	departures: {
		scope: { app: 'the sign-outs the application asked for, which its job follows' },
		actions: { read: 'people.read', insert: ['account.use', 'people.manage'], update: 'people.follow' },
		insert: ['request_id', 'person_id', 'state', 'confirmed_at'],
		update: ['state', 'confirmed_at'],
	},
})
