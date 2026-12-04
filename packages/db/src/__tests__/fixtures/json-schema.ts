// The SQLite application of `sqlite-layer.ts` with a declared schema for its JSON column (`json`): a write is parsed by
// it before it is stored, and a read value is parsed again.

import { z } from 'zod/v4'
import { defineTables } from '../../policy'
import { sqliteColumns, sqliteVocabulary } from './sqlite-layer'

export const ProjectSettings = z.strictObject({
	theme: z.enum(['light', 'dark']),
	limits: z.array(z.number().int().min(0)).default([]),
	label: z.string().min(1).optional(),
})

export const jsonSchemaTables = defineTables(sqliteVocabulary, sqliteColumns)({
	organizations: {
		scope: { dimension: 'organization' },
		actions: { read: 'projects.read', insert: 'organizations.create' },
		insert: ['name'],
	},
	projects: {
		scope: { dimension: 'project' },
		actions: { read: 'projects.read', insert: 'projects.write', update: 'projects.write', delete: 'projects.write' },
		insert: ['name', 'archived', 'due_on', 'starts_at', 'rank', 'settings'],
		update: ['name', 'archived', 'due_on', 'starts_at', 'rank', 'settings'],
		version: 'version',
		json: { settings: ProjectSettings },
	},
	events: {
		scope: { child: 'projects' },
		actions: { read: 'projects.read', insert: 'projects.write', update: 'projects.write' },
		insert: ['at', 'urgent', 'note'],
		update: ['at', 'urgent', 'note'],
	},
})
