import { defineTables } from '@fabrika/db/tables'
import { vocabulary } from '../vocabulary'
import { columns } from './schema.generated'

export const tables = defineTables(vocabulary, columns)({
	media: {
		scope: { dimension: 'item', key: 'id', in: { dimension: 'workspace', column: 'workspace_id' } },
		actions: { read: 'media.read', insert: 'media.write', update: 'media.write' },
		insert: ['recording', 'original', 'clip'],
		update: ['recording'],
		files: { recording: 'recordings', original: 'originals', clip: 'clips' },
		version: 'version',
	},
})
