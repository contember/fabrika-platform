import { defineVocabulary } from '@fabrika/app/contract'

export const vocabulary = defineVocabulary({
	// The application the harness mints tokens for.
	app: 'notes',
	dimensions: { workspace: {}, item: { in: 'workspace' } },
	actions: { 'media.read': 'Read media', 'media.write': 'Add media' },
	roles: { editor: { grants: ['media.read', 'media.write'] } },
})
