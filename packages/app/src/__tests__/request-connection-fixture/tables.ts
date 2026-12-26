import type { TypedColumnList } from '@fabrika/db'
import { defineTables } from '@fabrika/db/tables'
import { vocabulary } from './vocabulary'

export interface DB {
	people: { id: string; principal_id: string; nickname: string; state: string }
	teams: { id: string }
	team_members: { id: string; team_id: string; principal_id: string }
	projects: { id: string; name: string; version: number }
	attachments: { id: string; project_id: string; file: string; filed_under: string | null }
	passes: { id: string; project_id: string; principal_id: string; valid_until: string }
	active_passes: { project_id: string | null; principal_id: string | null }
	tasks: { id: string; project_id: string; team_id: string | null; title: string; version: number }
}

const columns: TypedColumnList<DB, 'active_passes'> = {
	people: { columns: ['id', 'principal_id', 'nickname', 'state'], foreignKeys: [] },
	teams: { columns: ['id'], foreignKeys: [] },
	team_members: { columns: ['id', 'team_id', 'principal_id'], foreignKeys: [{ columns: ['team_id'], table: 'teams', references: ['id'] }] },
	projects: { columns: ['id', 'name', 'version'], foreignKeys: [] },
	attachments: {
		columns: ['id', 'project_id', 'file', 'filed_under'],
		foreignKeys: [
			{ columns: ['project_id'], table: 'projects', references: ['id'] },
			{ columns: ['filed_under'], table: 'projects', references: ['id'] },
		],
	},
	passes: {
		columns: ['id', 'project_id', 'principal_id', 'valid_until'],
		foreignKeys: [{ columns: ['project_id'], table: 'projects', references: ['id'] }],
		timestamps: ['valid_until'],
	},
	active_passes: { columns: ['project_id', 'principal_id'], foreignKeys: [], view: true },
	tasks: {
		columns: ['id', 'project_id', 'team_id', 'title', 'version'],
		foreignKeys: [{ columns: ['project_id'], table: 'projects', references: ['id'] }, { columns: ['team_id'], table: 'teams', references: ['id'] }],
	},
}

export const tables = defineTables(vocabulary, columns)({
	people: { scope: { app: 'the staff of the application' }, actions: { read: 'people.read' } },
	teams: { scope: { dimension: 'team' }, actions: { read: 'teams.read' } },
	team_members: { scope: { child: 'teams' }, actions: { read: 'teams.read' }, confers: { teamMember: { principal: 'principal_id' } } },
	projects: {
		scope: { dimension: 'project' },
		actions: { read: 'projects.read', update: 'projects.rename' },
		update: ['name'],
		version: 'version',
		access: { passHolder: { view: 'active_passes', row: 'project_id', principal: 'principal_id' } },
	},
	attachments: {
		scope: { child: 'projects' },
		actions: { read: 'projects.read', insert: 'projects.rename' },
		insert: ['file', 'filed_under'],
		files: { file: 'documents' },
	},
	passes: { scope: { child: 'projects' }, actions: { read: 'projects.read' } },
	tasks: {
		scope: { dimension: 'task' },
		actions: { read: 'tasks.read', insert: 'tasks.write', update: 'tasks.write' },
		insert: ['title'],
		update: ['title'],
		version: 'version',
		readThrough: { team: 'team_id' },
		writeThrough: { team: ['tasks.read', 'tasks.write', 'projects.read', 'projects.rename'] },
		reveals: { teamMember: { to: 'project', actions: ['projects.rename'], assign: { self: true } } },
		memberReveals: { team: { to: 'project', actions: ['projects.read'], assign: {} } },
	},
})
