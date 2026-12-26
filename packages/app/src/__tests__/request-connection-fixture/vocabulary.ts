import { defineVocabulary } from '@fabrika/app/contract'

export const vocabulary = defineVocabulary({
	app: 'desk',
	dimensions: {
		team: {},
		project: { members: { manage: 'members.manage', list: 'projects.read' }, directory: 'labels' },
		task: { in: 'project' },
	},
	actions: {
		'people.read': 'Read the staff',
		'teams.read': 'Read teams',
		'projects.read': 'Read projects',
		'projects.rename': 'Rename projects',
		'members.manage': 'Manage the members of a project',
		'tasks.read': 'Read tasks',
		'tasks.write': 'Create and write tasks',
	},
	relations: { teamMember: { dimension: 'team' }, passHolder: { dimension: 'project' } },
	roles: {
		guest: { grants: [], via: { passHolder: ['projects.read'] } },
		member: { grants: [], via: { teamMember: ['teams.read', 'tasks.read', 'tasks.write', 'projects.rename'] } },
		lead: {
			grants: ['projects.read', 'projects.rename', 'tasks.read', 'tasks.write', 'members.manage'],
			member: { scope: 'project', assignableBy: ['lead'] },
		},
	},
	notifications: true,
})
