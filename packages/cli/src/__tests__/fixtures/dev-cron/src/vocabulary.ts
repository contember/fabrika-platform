import { defineVocabulary } from '@fabrika/app/contract'

export const vocabulary = defineVocabulary({
	app: 'ticker',
	locale: 'en',
	dimensions: {},
	actions: { 'runs.read': 'Read which jobs ran', 'runs.record': 'Record a run' },
	roles: { reader: { grants: ['runs.read'] } },
})
