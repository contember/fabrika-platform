// A small application for what an open page may be told (ADR-0106). Every way a table can keep something from a reader is
// in it once: rows an action does not admit, a column of its own action, rows a relation alone narrows, rows a view
// lists, rows of one person, a person's own node, rows that hang on their parent's column or on a second path, rows whose
// place not all of their readers see. The key of a project and of a paper is unique only within what holds it.

import type { TypedColumnList } from '@fabrika/db'
import type { SqlDialect } from '../../database'
import { defineTables } from '../../policy'

export const liveMigration = (dialect: SqlDialect): string => {
	const timestamp = dialect === 'postgres' ? 'timestamptz' : 'timestamp'
	const no = dialect === 'postgres' ? 'false' : '0'
	const team = 'foreign key (team_id, org_id) references teams (id, org_id) on update cascade'
	const project = 'foreign key (project_id, org_id) references projects (id, org_id) on update cascade on delete cascade'
	const task = 'foreign key (task_id, project_id, org_id) references tasks (id, project_id, org_id) on update cascade on delete cascade'
	const thread = 'foreign key (thread_id, org_id) references threads (id, org_id) on update cascade on delete cascade'
	return `
create table orgs (id text not null primary key, name text not null);
create table projects (
	id text not null, org_id text not null references orgs (id) on update cascade on delete cascade, name text not null, budget integer,
	version integer not null default 1, unique (id, org_id)
);
create table project_people (
	id text not null primary key, project_id text not null, org_id text not null, principal_id text not null, role text not null,
	revoked boolean not null default ${no}, until ${timestamp}, ${project}
);
create table people (id text not null primary key, principal_id text);
create table project_contacts (
	id text not null primary key, project_id text not null, org_id text not null, person_id text not null references people (id) on delete cascade, ${project}
);
create table teams (id text not null primary key, org_id text not null references orgs (id) on update cascade on delete cascade, name text not null, unique (id, org_id));
create table team_people (
	id text not null primary key, team_id text not null, org_id text not null, principal_id text not null,
	foreign key (team_id, org_id) references teams (id, org_id) on update cascade on delete cascade
);
create table tasks (
	id text not null primary key, project_id text not null, org_id text not null, team_id text, title text not null, stage text not null default 'open',
	estimate integer, cursor integer not null default 0, version integer not null default 1, unique (id, project_id, org_id), ${project}, ${team}
);
create table task_guests (
	id text not null primary key, task_id text not null, project_id text not null, org_id text not null, principal_id text not null, ${task}
);
create table notes (
	id text not null primary key, task_id text not null, project_id text not null, org_id text not null, body text not null,
	visibility text, shared boolean not null default ${no}, cost integer, rate integer, ${task}
);
create table files (
	id text not null primary key, task_id text not null, project_id text not null, org_id text not null, name text not null, ${task}
);
create table remarks (
	id text not null primary key, project_id text not null, org_id text not null, body text not null, for_principal text, ${project}
);
create table offers (
	id text not null primary key, project_id text not null, org_id text not null, body text not null, seller text, version integer not null default 1, ${project}
);
-- Its key is not unique alone, which the checker refuses under an access view (ADR-0076): what is told must hold without that.
create table papers (
	id text not null, project_id text not null, org_id text not null, title text not null, state text not null, draft text, price integer,
	version integer not null default 1, unique (id, project_id, org_id), ${project}
);
create table paper_people (
	id text not null primary key, paper_id text not null, project_id text not null, org_id text not null, principal_id text not null,
	foreign key (paper_id, project_id, org_id) references papers (id, project_id, org_id) on update cascade on delete cascade
);
create view paper_readers as
	select p.paper_id, p.principal_id from paper_people p
	union select p.id, m.principal_id from papers p join project_people m on m.project_id = p.project_id where m.role = 'other' and not m.revoked;
create table desks (id text not null primary key, org_id text not null references orgs (id) on update cascade on delete cascade, owner text not null, unique (id, org_id));
create table reminders (
	id text not null primary key, desk_id text not null, org_id text not null, body text not null,
	foreign key (desk_id, org_id) references desks (id, org_id) on update cascade on delete cascade
);
create table threads (id text not null primary key, org_id text not null references orgs (id) on update cascade on delete cascade, title text not null, unique (id, org_id));
create table thread_people (
	id text not null primary key, thread_id text not null, org_id text not null, principal_id text not null, since integer not null, ${thread}
);
create table messages (
	id text not null primary key, thread_id text not null, org_id text not null, seq integer not null, body text not null, only_for text, ${thread}
);
create view message_readers as
	select m.id as message_id, p.principal_id from messages m join thread_people p on p.thread_id = m.thread_id and m.seq >= p.since
	where m.only_for is null or m.only_for = p.principal_id;
create table settings (id text not null primary key, kind text not null, value text not null, secret text);
create table labels (id text not null primary key, name text not null);
create table audits (id text not null primary key, project_id text not null, org_id text not null, line text not null, ${project});
`
}

export interface DB {
	orgs: { id: string; name: string }
	projects: { id: string; org_id: string; name: string; budget: number | null; version: number }
	project_people: { id: string; project_id: string; org_id: string; principal_id: string; role: string; revoked: boolean; until: Date | null }
	people: { id: string; principal_id: string | null }
	project_contacts: { id: string; project_id: string; org_id: string; person_id: string }
	teams: { id: string; org_id: string; name: string }
	team_people: { id: string; team_id: string; org_id: string; principal_id: string }
	tasks: {
		id: string
		project_id: string
		org_id: string
		team_id: string | null
		title: string
		stage: string
		estimate: number | null
		cursor: number
		version: number
	}
	task_guests: { id: string; task_id: string; project_id: string; org_id: string; principal_id: string }
	notes: {
		id: string
		task_id: string
		project_id: string
		org_id: string
		body: string
		visibility: string | null
		shared: boolean
		cost: number | null
		rate: number | null
	}
	files: { id: string; task_id: string; project_id: string; org_id: string; name: string }
	remarks: { id: string; project_id: string; org_id: string; body: string; for_principal: string | null }
	offers: { id: string; project_id: string; org_id: string; body: string; seller: string | null; version: number }
	papers: {
		id: string
		project_id: string
		org_id: string
		title: string
		state: string
		draft: string | null
		price: number | null
		version: number
	}
	paper_people: { id: string; paper_id: string; project_id: string; org_id: string; principal_id: string }
	paper_readers: { paper_id: string | null; principal_id: string | null }
	desks: { id: string; org_id: string; owner: string }
	reminders: { id: string; desk_id: string; org_id: string; body: string }
	threads: { id: string; org_id: string; title: string }
	thread_people: { id: string; thread_id: string; org_id: string; principal_id: string; since: number }
	messages: { id: string; thread_id: string; org_id: string; seq: number; body: string; only_for: string | null }
	message_readers: { message_id: string | null; principal_id: string | null }
	settings: { id: string; kind: string; value: string; secret: string | null }
	labels: { id: string; name: string }
	audits: { id: string; project_id: string; org_id: string; line: string }
}

const org = { columns: ['org_id'], table: 'orgs', references: ['id'] } as const
const project = { columns: ['project_id', 'org_id'], table: 'projects', references: ['id', 'org_id'] } as const
const team = { columns: ['team_id', 'org_id'], table: 'teams', references: ['id', 'org_id'] } as const
const task = { columns: ['task_id', 'project_id', 'org_id'], table: 'tasks', references: ['id', 'project_id', 'org_id'] } as const
const desk = { columns: ['desk_id', 'org_id'], table: 'desks', references: ['id', 'org_id'] } as const
const thread = { columns: ['thread_id', 'org_id'], table: 'threads', references: ['id', 'org_id'] } as const

export const liveColumns: TypedColumnList<DB, 'message_readers' | 'paper_readers'> = {
	orgs: { columns: ['id', 'name'], foreignKeys: [], notNull: ['id', 'name'] },
	projects: { columns: ['id', 'org_id', 'name', 'budget', 'version'], foreignKeys: [org], notNull: ['id', 'org_id', 'name', 'version'] },
	project_people: {
		columns: ['id', 'project_id', 'org_id', 'principal_id', 'role', 'revoked', 'until'],
		foreignKeys: [project],
		timestamps: ['until'],
		booleans: ['revoked'],
		notNull: ['id', 'project_id', 'org_id', 'principal_id', 'role', 'revoked'],
	},
	people: { columns: ['id', 'principal_id'], foreignKeys: [], notNull: ['id'] },
	project_contacts: {
		columns: ['id', 'project_id', 'org_id', 'person_id'],
		foreignKeys: [project, { columns: ['person_id'], table: 'people', references: ['id'] }],
		notNull: ['id', 'project_id', 'org_id', 'person_id'],
	},
	teams: { columns: ['id', 'org_id', 'name'], foreignKeys: [org], notNull: ['id', 'org_id', 'name'] },
	team_people: {
		columns: ['id', 'team_id', 'org_id', 'principal_id'],
		foreignKeys: [team],
		notNull: ['id', 'team_id', 'org_id', 'principal_id'],
	},
	tasks: {
		columns: ['id', 'project_id', 'org_id', 'team_id', 'title', 'stage', 'estimate', 'cursor', 'version'],
		foreignKeys: [project, team],
		notNull: ['id', 'project_id', 'org_id', 'title', 'stage', 'cursor', 'version'],
	},
	task_guests: {
		columns: ['id', 'task_id', 'project_id', 'org_id', 'principal_id'],
		foreignKeys: [task],
		notNull: ['id', 'task_id', 'project_id', 'org_id', 'principal_id'],
	},
	notes: {
		columns: ['id', 'task_id', 'project_id', 'org_id', 'body', 'visibility', 'shared', 'cost', 'rate'],
		foreignKeys: [task],
		booleans: ['shared'],
		notNull: ['id', 'task_id', 'project_id', 'org_id', 'body', 'shared'],
	},
	files: {
		columns: ['id', 'task_id', 'project_id', 'org_id', 'name'],
		foreignKeys: [task, { columns: ['task_id'], table: 'tasks', references: ['id'] }],
		notNull: ['id', 'task_id', 'project_id', 'org_id', 'name'],
	},
	remarks: {
		columns: ['id', 'project_id', 'org_id', 'body', 'for_principal'],
		foreignKeys: [project],
		notNull: ['id', 'project_id', 'org_id', 'body'],
	},
	offers: {
		columns: ['id', 'project_id', 'org_id', 'body', 'seller', 'version'],
		foreignKeys: [project],
		notNull: ['id', 'project_id', 'org_id', 'body', 'version'],
	},
	papers: {
		columns: ['id', 'project_id', 'org_id', 'title', 'state', 'draft', 'price', 'version'],
		foreignKeys: [project],
		notNull: ['id', 'project_id', 'org_id', 'title', 'state', 'version'],
	},
	paper_people: {
		columns: ['id', 'paper_id', 'project_id', 'org_id', 'principal_id'],
		foreignKeys: [{ columns: ['paper_id', 'project_id', 'org_id'], table: 'papers', references: ['id', 'project_id', 'org_id'] }, project],
		notNull: ['id', 'paper_id', 'project_id', 'org_id', 'principal_id'],
	},
	paper_readers: { columns: ['paper_id', 'principal_id'], foreignKeys: [], view: true },
	desks: { columns: ['id', 'org_id', 'owner'], foreignKeys: [org], notNull: ['id', 'org_id', 'owner'] },
	reminders: { columns: ['id', 'desk_id', 'org_id', 'body'], foreignKeys: [desk], notNull: ['id', 'desk_id', 'org_id', 'body'] },
	threads: { columns: ['id', 'org_id', 'title'], foreignKeys: [org], notNull: ['id', 'org_id', 'title'] },
	thread_people: {
		columns: ['id', 'thread_id', 'org_id', 'principal_id', 'since'],
		foreignKeys: [thread],
		notNull: ['id', 'thread_id', 'org_id', 'principal_id', 'since'],
	},
	messages: {
		columns: ['id', 'thread_id', 'org_id', 'seq', 'body', 'only_for'],
		foreignKeys: [thread],
		notNull: ['id', 'thread_id', 'org_id', 'seq', 'body'],
	},
	message_readers: { columns: ['message_id', 'principal_id'], foreignKeys: [], view: true },
	settings: { columns: ['id', 'kind', 'value', 'secret'], foreignKeys: [], notNull: ['id', 'kind', 'value'] },
	labels: { columns: ['id', 'name'], foreignKeys: [], notNull: ['id', 'name'] },
	audits: { columns: ['id', 'project_id', 'org_id', 'line'], foreignKeys: [project], notNull: ['id', 'project_id', 'org_id', 'line'] },
}

export const liveVocabulary = {
	app: 'live',
	dimensions: { org: {}, project: { in: 'org' }, team: { in: 'org' }, task: { in: 'project' }, desk: { in: 'org' }, thread: { in: 'org' } },
	actions: {
		'work.read': 'Read the work',
		'money.read': 'Read what it costs',
		'desk.read': 'Read what is theirs',
		'thread.open': 'Open a thread',
		'message.read': 'Read a message',
		'settings.read': 'Read the settings',
		'settings.all': 'Read every setting',
	},
	relations: {
		member: { dimension: 'project' },
		lead: { dimension: 'project' },
		contact: { dimension: 'project' },
		inTeam: { dimension: 'team' },
		guest: { dimension: 'task' },
		ownDesk: { dimension: 'desk' },
		inThread: { dimension: 'thread' },
		readsMessage: { dimension: 'thread' },
		readsPaper: { dimension: 'project' },
	},
	roles: {},
} as const

const work = { read: ['work.read', 'money.read'] } as const

export const liveWorld = defineTables(liveVocabulary, liveColumns)({
	orgs: { scope: { dimension: 'org' }, actions: work },
	projects: { scope: { dimension: 'project' }, actions: work, columns: { budget: { read: 'money.read' } } },
	project_people: {
		scope: { child: 'projects' },
		actions: work,
		confers: {
			member: { principal: 'principal_id', expires: 'until', when: { role: { eq: 'member' }, revoked: { eq: false } } },
			lead: { principal: 'principal_id', expires: 'until', when: { role: { eq: 'lead' }, revoked: { eq: false } } },
		},
	},
	people: { scope: { app: 'one list for the application' }, actions: { read: 'settings.all' } },
	project_contacts: { scope: { child: 'projects' }, actions: work, confers: { contact: { principal: 'person_id.principal_id' } } },
	teams: { scope: { dimension: 'team' }, actions: work },
	team_people: { scope: { child: 'teams' }, actions: work, confers: { inTeam: { principal: 'principal_id' } } },
	tasks: {
		scope: { dimension: 'task' },
		actions: work,
		readThrough: { team: 'team_id' },
		columns: { estimate: { read: 'money.read' } },
		reveals: { guest: { to: 'project', actions: ['work.read'] } },
		live: { ignore: ['cursor'] },
	},
	task_guests: { scope: { child: 'tasks' }, actions: work, confers: { guest: { principal: 'principal_id' } } },
	notes: {
		scope: { child: 'tasks' },
		actions: work,
		// Both rights read the rate, but whoever holds the two reads rows by either, and then sees neither's column.
		columns: { cost: { read: 'money.read' }, rate: { read: ['work.read', 'money.read'] } },
		when: { 'work.read': { visibility: { in: ['team', 'all'] } }, 'money.read': { visibility: { notEq: 'nobody' } } },
		relationWhen: { guest: { 'work.read': { shared: { eq: true } } } },
	},
	files: { scope: { child: 'tasks' }, actions: work, when: { 'work.read': { 'task_id.stage': { notEq: 'closed' } } } },
	remarks: { scope: { child: 'projects' }, actions: work, live: { person: 'for_principal' } },
	// Whoever reads the work does not see which project an offer is for.
	offers: {
		scope: { child: 'projects' },
		actions: work,
		columns: { project_id: { read: 'money.read' } },
		live: { person: 'seller' },
	},
	papers: {
		scope: { child: 'projects' },
		actions: work,
		columns: { price: { read: 'money.read' } },
		access: { readsPaper: { view: 'paper_readers', row: 'paper_id', principal: 'principal_id' } },
		// The same rows by both rights, so that only the streams of a column keep them apart.
		relationWhen: { readsPaper: { 'work.read': { state: { notEq: 'draft' } }, 'money.read': { state: { notEq: 'draft' } } } },
		live: { ignore: ['draft'], readers: ['readsPaper'], published: { when: { state: { eq: 'out' } }, columns: ['title'] } },
	},
	paper_people: { scope: { child: 'projects' }, actions: work },
	desks: { scope: { dimension: 'desk' }, actions: { read: 'desk.read' }, confers: { ownDesk: { principal: 'owner' } } },
	reminders: { scope: { child: 'desks' }, actions: { read: 'desk.read' } },
	threads: { scope: { dimension: 'thread' }, actions: { read: 'thread.open' } },
	thread_people: { scope: { child: 'threads' }, actions: { read: 'thread.open' }, confers: { inThread: { principal: 'principal_id' } } },
	messages: {
		scope: { child: 'threads' },
		actions: { read: 'message.read' },
		access: { readsMessage: { view: 'message_readers', row: 'message_id', principal: 'principal_id' } },
		live: { person: 'only_for', readers: ['readsMessage'] },
	},
	settings: {
		scope: { app: 'one set for the application' },
		actions: { read: ['settings.read', 'settings.all'] },
		columns: { secret: { read: 'settings.all' } },
		when: { 'settings.read': { kind: { eq: 'open' } } },
	},
	labels: { scope: { reference: 'the same for everybody' }, actions: { read: 'work.read' } },
	audits: { scope: { child: 'projects' }, actions: work, live: false },
})
