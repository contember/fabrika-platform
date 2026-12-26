// Named 'notes' because the harness serves the audience notes@prod.
import { defineVocabulary } from '@fabrika/app/contract'

export const vocabulary = defineVocabulary({
	app: 'notes',
	dimensions: { team: {} },
	actions: {
		'account.use': 'Use the own account',
		'people.read': 'See the people',
		'people.manage': 'Manage the people',
		'people.follow': 'Record what became of a sign-out',
	},
	roles: {
		member: { grants: ['account.use', 'people.read'] },
		manager: { grants: ['account.use', 'people.read', 'people.manage'] },
	},
	members: { manage: 'people.manage', list: 'people.read', signOut: 'people.manage' },
})
