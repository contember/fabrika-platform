import type { AppSchema } from '@fabrika/auth'

export const NOTES_APP_ID = 'git-first-notes'

export const notesSchema: AppSchema = {
	scopes: [],
	actions: [
		{ action: 'notes.read', description: 'Read your own notes' },
		{ action: 'notes.write', description: 'Create, edit and delete your own notes' },
	],
	roles: {
		author: { name: 'Author', permissions: ['notes.read', 'notes.write'] },
	},
}
