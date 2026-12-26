# references/relations.md — relation grants and conditions

A relation gives a role its actions at the nodes where a row of the application names the person: "the assistants of
this project, until their assignment ends". A condition (`when`) narrows an action to the rows it admits: "no task is
written in a project past its end". Both are declarations the approver reads; the data layer applies them to every
statement. This file is an application of its own (`tasks` with assistants); its `package.json`, `tsconfig.json`,
`src/app-kit.ts`, `src/app.ts` and `src/schemas.ts` are those of `app-setup.md` and `endpoint.md`.

Ask the human before you add a relation, a role's `via`, a table's `confers` or its `assign`: each lets someone reach
more, and the approver sees each as a widening. A `when` only narrows; removing or changing one widens. They need
`@fabrika/app` `0.9.0-dev.13` or later, and a `relationWhen` `0.9.0-dev.14` or later: Control refuses to publish them for
an application pinned to an earlier release. A relation held inside the node of a scoped grant needs `0.9.0-dev.14`;
an earlier release holds nothing through it. A table's `access` needs `0.9.0-dev.14` or later, and an action held through
a relation only `0.9.0-dev.114` or later, which Control checks the same way.

## The vocabulary: a relation and a role's `via`

```ts src/vocabulary.ts
import { defineVocabulary } from '@fabrika/app/contract'

export const vocabulary = defineVocabulary({
	app: 'tasks',
	dimensions: {
		org: { members: { manage: 'members.manage', list: 'tasks.read' } },
		project: { in: 'org' },
		task: { in: 'project' },
	},
	actions: {
		'tasks.read': 'Read projects and tasks',
		'tasks.write': 'Create projects and tasks, and finish tasks',
		'assistants.assign': 'Assign an assistant to a project',
		'members.manage': 'Invite and remove members',
	},
	relations: {
		assisting: { dimension: 'project' },
		auditing: { dimension: 'org' },
	},
	roles: {
		owner: {
			grants: ['tasks.read', 'tasks.write', 'assistants.assign', 'members.manage'],
			member: { scope: 'org', assignableBy: ['owner'] },
		},
		coordinator: {
			grants: ['tasks.read', 'assistants.assign'],
			member: { scope: 'org', assignableBy: ['owner'] },
		},
		assistant: {
			grants: [],
			via: { assisting: ['tasks.read', 'tasks.write'] },
		},
		auditor: {
			grants: [],
			via: { auditing: ['tasks.read'] },
		},
	},
})
```

- `relations: { <name>: { dimension } }` names a relation and the dimension of the node its rows name.
- `via: { <relation>: [<action>, …] }` on a role: a holder of the role holds those actions at each node where a source
  row names them, and nowhere else. Its `grants` still hold globally, so an assistant's are empty.
- `via` is for an internal role. A global grant of it (an operator gives `assistant` application-wide, in IAM's
  console) holds the relation wherever the rows name its holder. A grant of it in a scope value, a membership role in
  the value it is held in included, holds the relation only inside that value: a member row in another organization
  reaches nothing, and a table or a reveal above the value gets nothing through it. A membership role's `via` names a
  relation whose dimension is the role's own or lies inside it (`project` inside `org`), and the build refuses any
  other. A person from outside the organization (`external: true`) holds no relation, and an external role takes no
  `via`.
- Whoever gives a membership role with `via` holds every action of the role, its `via` actions included, at that value
  through a grant; an action they hold only through a relation does not count. The exception is an action held through a
  relation only (below): nobody holds it through a grant, so nobody needs it to give the role.
- The token says only that the role holds those actions through `assisting`. The data layer reads the source rows on
  every statement, so an inserted row grants at the next request and a deleted one stops access at the next request.
  Nothing caches it.
- A principal a row names reaches nothing unless IAM grants it a role whose `via` names the relation.

### An action only a relation gives

A relation adds a way to hold an action. It takes none away: an administrator of the application holds every ordinary
action, and an operator may grant any of them by hand. Where the data belongs to the person the row names (a mailbox, a
private note, a direct message), declare the action so that a relation is the only way to it: in `actions`, write
`'mail.read': { label: 'Read the own mailbox', held: 'relation' }` in place of the text alone.

- A role names it under `via` only. IAM refuses it in a grant, a policy and a key, and an administrator does not hold it.
- Its endpoints use `over`, `in`, `on` or `capabilities`. The build refuses it for `app: true`, `anyOf` and `creates`, and
  in a share link, a webhook, a public procedure, an export, `members` and an application table (`scope: { app }`), whose
  rows lie in no node a row could name.
- A cron job may hold it (`actions: ['mail.read']`), to synchronize or delete across every person's rows. The approval
  shows that on a line of its own. Ask the human before you give it to a job.
- `ctx.holds('mail.read')` is always `false`: it answers for the whole application.
- In a test, `kit.testCaller([{ action: 'mail.read' }])` throws. Give the caller a role that holds it under `via` and seed
  the row that names them. Write a test in which another holder of the same role gets 404 and a person who holds every
  ordinary action gets 403.
- Marking an action that is already deployed takes it from everybody a grant gave it to. Removing the mark gives it to
  every administrator: ask the human first.

## The migration

```sql db/migrations/20261104090000_assistants.sql
CREATE TABLE projects (
	id UUID PRIMARY KEY,
	org_id TEXT NOT NULL,
	name TEXT NOT NULL,
	ends_at TIMESTAMPTZ,
	created_by TEXT NOT NULL,
	version INTEGER NOT NULL,
	UNIQUE (id, org_id)
);
CREATE INDEX projects_org ON projects (org_id);

-- A condition's path follows a single-column foreign key: project_id carries one beside the composite key.
CREATE TABLE tasks (
	id UUID PRIMARY KEY,
	project_id UUID NOT NULL REFERENCES projects (id),
	org_id TEXT NOT NULL,
	title TEXT NOT NULL,
	done BOOLEAN NOT NULL DEFAULT false,
	created_by TEXT NOT NULL,
	version INTEGER NOT NULL,
	FOREIGN KEY (project_id, org_id) REFERENCES projects (id, org_id) ON UPDATE CASCADE
);
CREATE INDEX tasks_project ON tasks (project_id);

-- A relation source: each row names one principal at one project until it expires.
CREATE TABLE project_assistants (
	id UUID PRIMARY KEY,
	project_id UUID NOT NULL,
	org_id TEXT NOT NULL,
	principal_id TEXT NOT NULL,
	expires_at TIMESTAMPTZ NOT NULL,
	created_by TEXT NOT NULL,
	FOREIGN KEY (project_id, org_id) REFERENCES projects (id, org_id) ON UPDATE CASCADE ON DELETE CASCADE
);
CREATE INDEX project_assistants_principal ON project_assistants (principal_id, project_id);

-- An access view: the finished tasks of each organization, for whoever audits it there.
CREATE VIEW finished_tasks AS
	SELECT id AS task_id, org_id FROM tasks WHERE done;
```

- A source table is an ordinary child or dimension table with a principal column (`TEXT`, an IAM principal id), the
  node column (by default the table's column of the relation's dimension: `project_id`) and, for a bounded
  delegation, an expiry (`TIMESTAMPTZ NOT NULL`).
- Give it an index on `(principal, node)`. Every statement under the relation runs
  `node in (select node from <source> where principal = $me …)`, and nothing creates the index for you.
- After the migration run `fabrika db migrate` and `fabrika db codegen` (on Cloudflare `codegen` only): the policies
  below read the generated `columns`, its foreign keys and which columns are `NOT NULL`.

## The policies

```ts src/db/tables.ts
import { defineTables } from '@fabrika/db/tables'
import { vocabulary } from '../vocabulary'
import { columns } from './schema.generated'

export const tables = defineTables(vocabulary, columns)({
	projects: {
		scope: { dimension: 'project' },
		actions: { read: 'tasks.read', insert: 'tasks.write' },
		insert: ['name', 'ends_at'],
		version: 'version',
		createdBy: 'created_by',
	},
	tasks: {
		scope: { dimension: 'task' },
		actions: { read: 'tasks.read', insert: 'tasks.write', update: 'tasks.write' },
		insert: ['title'],
		update: ['done'],
		version: 'version',
		createdBy: 'created_by',
		when: {
			'tasks.write': {
				anyOf: [
					{ 'project_id.ends_at': { isNull: true } },
					{ 'project_id.ends_at': { gt: { now: true } } },
				],
			},
		},
		access: {
			auditing: { view: 'finished_tasks', row: 'task_id', member: 'org_id' },
		},
	},
	project_assistants: {
		scope: { child: 'projects' },
		actions: {
			read: 'tasks.read',
			insert: 'assistants.assign',
			delete: 'assistants.assign',
		},
		insert: ['principal_id', 'expires_at'],
		createdBy: 'created_by',
		confers: {
			assisting: {
				principal: 'principal_id',
				expires: 'expires_at',
				assign: { maxDays: 30 },
			},
		},
	},
})
```

### `confers`: the rows that grant a relation

- `confers: { <relation>: { principal, node?, expires?, when?, assign? } }`. `node` defaults to the table's column of
  the relation's dimension. A row confers nothing once `expires` passed, nor while its own `when` does not admit it.
  With `realtime`, a row that goes, ends sooner or stops to meet its `when` also ends its person's live connections, and
  their pages read again what they may still read (`references/spa.md`). A `when` over another row takes effect with the
  next read only.
  A source's `when` never reads its `version`. It may follow one foreign key to the row the source names, such as
  `{ 'person_id.active': { eq: true } }`, the far side of a many-to-many table: no update of that table may write the
  column it tests, and the table is no view, queue or top-level dimension table. It takes no second foreign key and no
  `some`. That table joins the source table among those `ctx.sql` of a writing endpoint never names, so a writing
  statement that already names it fails at run time once the condition is added: move that write to `ctx.db` first.
- Inserting a row is delegation: the coordinator gives the assistant `tasks.read` and `tasks.write` without holding
  `tasks.write` itself. The insert's own action (`assistants.assign`) decides who may write it, and the layer bounds
  what it gives instead:
  - the node is stamped from the writer's `Ref`, so a coordinator delegates only in a project it reaches;
  - `assign.maxDays` caps the expiry; a later or a missing expiry is a 409, and `maxDays` needs `expires`;
  - a row naming its writer is a 409 unless `assign.self: true` allows it. `principal` may name the table's
    `createdBy`: then every row names its writer at the row's node. On `projects`, a relation at `project` makes a
    creator hold it at that project, and one at `org` at the project's org; on a child table such as
    `project_assistants` the writer holds it at the parent project, not at the row. So a table with an insert states
    `assign: { self: true }`, and the policy is refused without it;
  - a table that confers without `assign` takes no insert.
- `principal` may be read through one foreign key, `'<column>.<principal column>'`: `principal: 'person_id.principal_id'`
  on a staff row that names a person of a directory table, whose own row holds the principal id. `<column>` needs a
  single-column `REFERENCES <table> (id)` to the key of a contained dimension, child or application table (no view, no
  queue table, no top-level dimension), and is not the source's own key, version, file or containment column (an
  `org_id` a move rewrites). No other foreign key holds that column, but a composite one to the same row, such as
  `(person_id, org_id) REFERENCES people (id, org_id)`, and the referenced table's key references nothing. No update of that table may write the principal column, so a person row is replaced, never edited:
  deleting it, or the source row, ends the access at the next request. A row whose person names its writer is a 409
  without `assign.self`, as above. The foreign key needs only the referenced table's key, not a key that holds the
  tenant: a writer may name a person of another organization, which gives no more than naming that principal id
  directly. Index the referenced table on `(principal column, id)` too.
- A column that holds a principal, on the source or on the table a path reads, has no `REFERENCES`: a key that
  cascades on update would change whom every row names.
- A source row never moves, and no update writes its principal, node, expiry or a column its `when` reads. Change an
  assignment by deleting the row and inserting a new one. `ctx.sql` of a writing endpoint never names a source table,
  `unscoped` never writes one, and a queue table confers nothing.

### `when`: a condition narrows an action

- `when: { <action>: <condition> }` is ANDed onto every grant of that action on the table: global, IAM-scoped and
  through a relation alike. The owner cannot add a task to a project past its end either. A row the condition does
  not admit is not there for that action: a read or an update `on` it is 404, a list leaves it out, and an insert
  it refuses is a 409 with nothing written.
- A condition is data, never SQL: `{ <column>: { <operator>: <value> } }` with `eq`, `notEq`, `in`, `notIn`,
  `isNull`, `lt`, `lte`, `gt` and `gte`; several columns in one object must all hold; `allOf`, `anyOf` and `not` stand
  alone in their object. `{ now: true }` is the statement's clock (`{ gt: { now: true } }`), never the text `now`. A
  JSON column is never compared: extract the value into a typed column.
- A path follows foreign keys: `'project_id.ends_at'` reads the task's project. The column needs a single-column
  `REFERENCES <table> (id)`, and the hop must stay in the row's tenant: the row's own container or parent column, a
  key into a reference table, or a key that holds every ancestor the two tables share (below). An application table
  has no tenant, so its path may follow a key into another application table: `'order_id.closed': { eq: false }` as
  the lines' write condition refuses an insert, update or delete of a line once its order is closed. A dimension or
  child table's path never reaches an application table, and an application table's `some` never reads a dimension
  or child table's rows. A view's path starts at its parent column, which needs no foreign key.
- An action never updates the column its own `when` follows a path from: the policy refuses that column in the
  action's `update` list or `write` (a line re-pointed at a closed order would be judged only under its old order).
  To move a line, insert a new one and delete the old, or let another action, whose own condition has no such path,
  write the key. The rule also covers a key into a reference table: `update: ['status_id']` beside
  `when: { 'status_id.final': { eq: false } }` on the same action is refused, so keep such a state in a plain column of
  the row (`status` with `in`/`notIn`) instead. A path on a read, insert-only or delete-only action, or on another
  action than the one that writes the key, is accepted.
- An insert locks the rows its path reads until it commits; an update or a delete does not, so an order that closes
  concurrently can still see one last change to its line commit.
- `{ some: { <table>: <condition> } }` holds when a row of `<table>` whose single-column foreign key names this row
  meets the condition, `none` when no such row does: on `projects`, `{ some: { tasks: { done: { eq: false } } } }` is
  a project with an open task. The rows' foreign key is held like a path's hop, so it keeps to the row's tenant, and
  a key into a reference table is not followed back: `{ tag_id: { some: { project_tags: … } } }` would count every
  tenant's rows that name the tag, so the policy refuses it.
- A path may end in `some` or `none`: on `tasks`, `{ project_id: { some: { project_tags: { 'tag_id.name': { eq:
  'urgent' } } } } }` is a task of a project tagged urgent, through the link table `project_tags`. A `null` foreign key
  reaches no row, so neither `some` nor `none` holds there. A `some` nests in a `some`.
- A `not` follows a path only through columns declared `NOT NULL`, at any depth: on a null key the path's lookup
  would turn on rows of every tenant. `{ not: { 'client_id.active': { eq: true } } }` with a nullable `client_id` is
  refused and names the column: declare it `NOT NULL` in a migration and run `fabrika db codegen`, or say what a row
  without a client gets, `{ anyOf: [{ client_id: { isNull: true } }, { 'client_id.active': { eq: false } }] }`. Like
  the `not`, it leaves out a row whose client's `active` is null.
- A path follows at most three foreign keys, the path before a `some`, the `some` and every hop inside it counted
  together. Each hop is one more subquery in every statement of the action; shorten a longer path with a stored column.
- An insert's condition is judged on the written row. One with a path runs in the insert's transaction, every row on
  its paths locked `FOR SHARE` first, so nobody changes the project while the task goes in. An insert action's
  condition may end a path in `some` (`{ project_id: { some: … } }`), whose rows are locked too. It takes no `none`,
  no `some` under `not`, no `some` straight on the inserted row, and no `some` of the inserted table's own rows
  (`{ project_id: { some: { tasks: … } } }` on `tasks`): a row inserted meanwhile could make the first two false,
  nothing names the new row yet, and the last would count the new task itself, since the condition is judged after
  the write. An upsert's conflict update is judged on the stored row.

### `relationWhen`: a condition on what one relation reaches

- `relationWhen: { <relation>: { <action>: <condition> } }` narrows only what that relation reaches of the table for
  the action: through `assisting`, only open tasks, while the owner's IAM grant still reaches every task. The table's
  own `when` still applies to every grant; a member reveal and an IAM grant are not narrowed by it.
- The condition is a `when` in every rule above: the same operators, paths, `not` rule and insert rules. The relation
  must be one the vocabulary declares and the action one the table names, and the relation must reach the table for
  it (its dimension in the table's chain, a `readThrough`, or a reveal of it for that action); otherwise the policy is
  refused. A view checks the relation against its parent, and its own `relationWhen` narrows its rows; the parent's
  does not apply to it.
- An `on` endpoint whose `Ref` the relation holds sees a row the condition does not admit as absent (404). An insert
  through the relation that the condition refuses, with no other relation to hold it, is a 409 with nothing written.
- A relation narrowed for an action does not count as holding it when a `writeThrough` column's writer is checked.

### `access`: a view decides what a relation reaches

When no declaration above says who reaches a row (a published row of another organization, a grant that is active only
under a join, several paths to one row), write the rule as SQL in a view and name it under the relation (ADR-0076):

- `access: { <relation>: { view, row, principal?, member? } }`. `row` is the view's column with the table's key.
  `member` is compared with the nodes the relation is held inside (a grant of the role in a scope value, at the
  relation's own dimension); `principal` with the caller's principal id. At least one is required.
- The data layer adds `key in (select <row> from <view> where …)` to every statement under the relation, beside the
  action's other grants. `when` and `relationWhen` still narrow it. A `member`-bound view is not narrowed to the node:
  it may list rows of other organizations, and that is how a cross-tenant rule is written.
- The view takes no policy, and a table's key needs a single-column primary or unique key (`access-view-key`).
- The view's SQL is the access rule. The approver reads it as database code that decides the relation, and nothing
  checks what it selects: a `cross join` or a missing tenant join widens access to everyone. Whoever writes the rows
  it reads changes who reaches the table, with no bound. Prefer `confers` when a row per grant fits.
- Test what each principal reads through it, as `an auditor` below does: one inside the node, one outside it, through
  an endpoint that filters nothing itself, so the test fails when the view's filter is wrong.

### A person directory: keep the person table in step with IAM

A port of an existing application often has a table of its people, one row per person with the IAM principal id in a
column, and a `principal`-bound access view over it ("read and update the entry whose identity is the caller"). The
view reaches only what the rows name. IAM neither writes that table nor tells the application who joined or left, so
the application keeps it in step:

- Write the row in the handler that changes the membership, in the same request, and call IAM last: insert the row
  (or clear its archive flag), then `ctx.members.assign(ref, { principalId }, role)`; archive the row, then
  `ctx.members.revoke(ref, { principalId })`. A refused IAM call throws and rolls the row back; the other order leaves
  a grant without a row.
- A person invited by `{ email }` has no principal id until they accept. Insert the row with the address, and bind
  the principal at their first sign-in in a `caller: false` procedure that matches `ctx.principal.email`. The view
  gives an unbound person no reach to the row, so the procedure declares it (`unscoped: { <table>: 'write' }`), and
  binds only a row whose principal id is still empty, in a scope the caller now holds a role in.
- When the table is also the far end of a `principal` path (above), no update may write its principal column: bind,
  unbind and rebind by deleting the row and inserting a new one.
- A role an operator grants or removes in IAM's console reaches no handler. In an application whose roles are global
  grants the console is the only path. Compare the table with the directory from an administrator's endpoint: with
  `ctx.members.list()` of the dimension's `members.list`, or page through `ctx.members.list({ after })` of an
  `app: true` endpoint (`references/endpoint.md`, Members). Insert the rows of principals it lists and the table
  lacks, and archive the rows of principals it no longer lists. A job has no `ctx.members`, so no job can run it.

When the two drift:

- A person IAM admits without a row reaches nothing through the view: the own entry is 404 and a list is empty. With
  a `caller` declaration every procedure without `caller: false` answers its `missing` 403 first.
- A removed person's row stays. Their access ends with their token, at most 300 s, but the table still lists them as
  a person, and a picker that reads the table still offers them.
- A row bound to the wrong principal gives that principal the entry: they read and update it, and the person it
  belongs to reaches nothing.

### A key that holds the tenant needs its ancestors NOT NULL

A path into another scoped table, other than the container or parent, and a `readThrough` follow a foreign key of
exactly the column and every ancestor the two tables share, `(team_id, org_id) REFERENCES teams (id, org_id)`, beside
the column's single-column key. Each ancestor column of that key must be `NOT NULL`: under SQL's matching a null
`org_id` skips the whole key, so a row written with one could point at another org's team. A policy over a nullable
one is refused and names the column: add a migration that sets it `NOT NULL`, then run `fabrika db migrate` and
`fabrika db codegen`, which writes the `notNull` list the policy is checked against.

### `readThrough`, `reveals` and `memberReveals`

- `readThrough: { <dimension>: <column> }` lets a `Within` of a dimension outside the table's chain, or a relation at
  it, read the row through that column's tenant-holding key: a task in a project, read by the members of the team its
  `team_id` names. No update writes the column. When the key
  lives on the row's container, name the container's path from the row's own containment column:
  `readThrough: { team: 'task_id.team_id' }` on a task's comments. The container declares `readThrough.team` through
  a column of its own; the row follows it wherever the container's column points now. Such a table takes no reveal
  matched through that path: declare the reveal on the container.
- `writeThrough: { <dimension>: [<actions>] }` beside `readThrough` lets the path hold those actions for an `on` or `in`
  endpoint too, writes included: a member of the team a task names updates the task. A path holds reads only without
  it. Whoever inserts a row naming a team must hold every listed action at that team (a grant there or above it, a
  relation row there, or a member-revealing row), or the insert answers 409; so must the container's writer for the actions its rows' paths list.
  A job or a webhook holds nothing there. A `Ref` held through the path never moves a row, the table is never written
  `unscoped` or by `ctx.sql`.
- `reveals: { <relation>: { to, actions, when? } }` on a table the relation reaches: such a row also gives the
  relation `actions` (those its roles name in `via`) at its ancestor node in `to` while `when` admits the row: an
  assignee of an open task reads its project. A reveal matched through `readThrough` on a table with an insert needs
  `assign: {}` (or `{ self: true }`), because the writer picks the node.
- `memberReveals: { <own dimension>: { to, actions, when? } }`: a grant at the row's own node holds `actions` at its
  ancestor in `to` too, while `when` admits the row: an `over` list reads through it, and an `on` or `in` endpoint of a
  listed action gets a `Ref` of the ancestor, writes included. A member of an open task renames its project; once the
  task closes, the next statement answers 404. Such a row is never written unscoped or by `ctx.sql`, and never moves.
- `memberReveals` may also be keyed by a dimension the table reads through: `memberReveals: { team: { to: 'project',
  actions: ['projects.read'], assign: {} } }` on tasks that name a team in `readThrough.team`: a grant at that team
  reads the project of each open task naming it. A link row (a child of the task naming a team) reveals its task the
  same way. Through a path `to` is the row's nearest container, and a table with an insert states `assign`: without
  `self`, inserting a row that names a team where the writer holds one of the listed actions answers 409, and a job or
  a webhook names no team there. An `on` or `in` endpoint gets a `Ref` through it only for an action the path's
  `writeThrough` also lists.
- A view under a parent takes none of them: it is read through its parent row, so a relation, a reveal, a member
  reveal or a secondary path that reaches the parent reaches the view's rows of that parent.

## The endpoints

```ts src/projects/endpoints.ts
import { z } from 'zod/v4'
import { app } from '../app-kit'
import { Saved } from '../schemas'

const DAY_MS = 86_400_000
const NewProject = z.strictObject({
	orgId: z.string().min(1).max(100),
	name: z.string().min(1).max(200),
	endsAt: z.iso.datetime().optional(),
})
const Assign = z.strictObject({
	id: z.uuid(),
	assistant: z.string().min(1).max(200),
	days: z.int().min(1).max(30),
})
const Unassign = z.strictObject({ id: z.uuid(), assignment: z.uuid() })
const Assignment = z.strictObject({ id: z.uuid() })

export const projects = app.group({ callers: ['human'] }, (r) => ({
	create: r.mutation({
		input: NewProject,
		output: Saved,
		access: { action: 'tasks.write', in: 'org', from: 'orgId' },
	})
		.handle(({ input, ctx }) =>
			ctx.db.target.projects.insert({
				name: input.name,
				ends_at: input.endsAt ?? null,
			})
		),
	assign: r.mutation({
		input: Assign,
		output: Assignment,
		access: { action: 'assistants.assign', on: 'project', from: 'id' },
	})
		.handle(({ input, ctx }) =>
			ctx.db.target.project_assistants.insert({
				principal_id: input.assistant,
				expires_at: new Date(Date.now() + input.days * DAY_MS),
			})
		),
	unassign: r.mutation({
		input: Unassign,
		output: Assignment,
		access: { action: 'assistants.assign', on: 'project', from: 'id' },
	})
		.handle(async ({ input, ctx }) => {
			await ctx.db.target.project_assistants.remove(input.assignment)
			return { id: input.assignment }
		}),
}))
```

```ts src/tasks/endpoints.ts
import { fromPage } from '@fabrika/app'
import { z } from 'zod/v4'
import { app } from '../app-kit'
import { Cursor, Saved, Versioned } from '../schemas'

const Task = z.strictObject({
	id: z.uuid(),
	title: z.string(),
	done: z.boolean(),
	version: z.int(),
})
const TaskPage = z.strictObject({
	items: z.array(Task),
	next: z.nullable(z.string()),
})
const ListTasks = z.strictObject({
	projectId: z.uuid(),
	after: Cursor.optional(),
})
const MyTasks = z.strictObject({ after: Cursor.optional() })
const NewTask = z.strictObject({
	projectId: z.uuid(),
	title: z.string().min(1).max(200),
})

export const tasks = app.group({ callers: ['human'] }, (r) => ({
	list: r.query({
		input: ListTasks,
		output: TaskPage,
		access: { action: 'tasks.read', in: 'project', from: 'projectId' },
	})
		.handle(async ({ input, ctx }) =>
			fromPage(
				Task,
				await ctx.db.target.tasks.list({
					orderBy: [['title', 'asc']],
					after: input.after,
				}),
			)
		),
	reachable: r.query({
		input: MyTasks,
		output: TaskPage,
		access: { action: 'tasks.read', over: 'project' },
	})
		.handle(async ({ input, ctx }) =>
			fromPage(
				Task,
				await ctx.db.within.tasks.list({
					orderBy: [['title', 'asc']],
					after: input.after,
				}),
			)
		),
	mine: r.query({
		input: MyTasks,
		output: TaskPage,
		access: { action: 'tasks.read', over: 'project' },
	})
		.handle(async ({ input, ctx }) =>
			fromPage(
				Task,
				await ctx.db.within.tasks.list({
					where: [['done', '=', false]],
					orderBy: [['title', 'asc']],
					after: input.after,
				}),
			)
		),
	create: r.mutation({
		input: NewTask,
		output: Saved,
		access: { action: 'tasks.write', in: 'project', from: 'projectId' },
	})
		.handle(({ input, ctx }) =>
			ctx.db.target.tasks.insert({ title: input.title })
		),
	finish: r.mutation({
		input: Versioned,
		output: Saved,
		access: { action: 'tasks.write', on: 'task', from: 'id' },
	})
		.handle(({ input, ctx }) =>
			ctx.db.target.update({ done: true }, {
				expectVersion: input.expectVersion,
			})
		),
}))
```

```ts fabrika.contract.ts
import { app } from './src/app-kit'
import { projects } from './src/projects/endpoints'
import { tasks } from './src/tasks/endpoints'

export const contract = app.contract((c) => ({
	api: c.rpc('/api', { projects, tasks }),
	health: c.health('/healthz'),
}))
```

- The handlers know nothing of relations. An assistant's `on`, `in` and `over` calls reach a project and its tasks
  exactly while a row names it there. Elsewhere an `on` call is 404, an `in` call 403 and an `over` list leaves the
  project out, as for any caller without the action there.
- `assign` takes the assistant's principal id from the input: that is the person picked, never the caller. `days`
  stops at the policy's `maxDays`, so of the layer's bounds only the writer naming itself answers 409.

## Tests

Grant the role app-wide (`{ role: 'assistant' }`, no scope), as IAM does, or in an organization to hold it only there, and let
the endpoints write the rows:

```ts src/__tests__/assistants.test.ts
import { createClient } from '@fabrika/app/client'
import { statusOf, testKit } from '@fabrika/app/testing'
import { testDatabase } from '@fabrika/db/testing'
import { afterAll, describe, expect, test } from 'bun:test'
import { contract } from '../../fabrika.contract'
import app from '../app'

const postgres = await testDatabase({
	migrations: new URL('../../db/migrations/', import.meta.url),
	label: 'assistants.test.ts',
})

if (postgres !== null) {
	afterAll(() => postgres.close())
	const kit = testKit(app, { database: postgres.database })
	const acme = kit.scope('org', 'acme')
	const assistant = kit.testCaller([{ role: 'assistant' }])
	const coordinator = kit.testCaller([{ role: 'coordinator', scope: acme }])
	const ownerApi = createClient(contract, 'api', {
		fetch: kit.browser(kit.testCaller([{ role: 'owner', scope: acme }])),
	})
	const coordinatorApi = createClient(contract, 'api', {
		fetch: kit.browser(coordinator),
	})
	const assistantApi = createClient(contract, 'api', {
		fetch: kit.browser(assistant),
	})

	describe('an assistant', () => {
		test('reaches a project only while a row names it there', async () => {
			const launch = await ownerApi.projects.create({
				orgId: 'acme',
				name: 'Launch',
			})
			const other = await ownerApi.projects.create({
				orgId: 'acme',
				name: 'Other',
			})
			expect(await statusOf(assistantApi.tasks.list({ projectId: launch.id })))
				.toBe(403)
			const assignment = await coordinatorApi.projects.assign({
				id: launch.id,
				assistant: assistant.id,
				days: 7,
			})
			const task = await assistantApi.tasks.create({
				projectId: launch.id,
				title: 'Brief',
			})
			expect((await assistantApi.tasks.mine({})).items.map((item) => item.id))
				.toEqual([task.id])
			expect(await assistantApi.tasks.finish({ id: task.id, expectVersion: 1 }))
				.toEqual({ id: task.id, version: 2 })
			expect(
				await statusOf(
					assistantApi.tasks.create({ projectId: other.id, title: 'No' }),
				),
			).toBe(403)
			await coordinatorApi.projects.unassign({
				id: launch.id,
				assignment: assignment.id,
			})
			expect(
				await statusOf(
					assistantApi.tasks.finish({ id: task.id, expectVersion: 2 }),
				),
			).toBe(404)
			expect((await assistantApi.tasks.mine({})).items).toEqual([])
		})

		test('a coordinator does not assign itself', async () => {
			const project = await ownerApi.projects.create({
				orgId: 'acme',
				name: 'Self',
			})
			expect(
				await statusOf(coordinatorApi.projects.assign({
					id: project.id,
					assistant: coordinator.id,
					days: 1,
				})),
			).toBe(409)
		})

		test('a grant of the role in an organization reaches only its projects', async () => {
			const project = await ownerApi.projects.create({
				orgId: 'acme',
				name: 'Scoped',
			})
			const inAcme = kit.testCaller([{ role: 'assistant', scope: acme }])
			const inGlobex = kit.testCaller([
				{ role: 'assistant', scope: kit.scope('org', 'globex') },
			])
			for (const scoped of [inAcme, inGlobex]) {
				await coordinatorApi.projects.assign({
					id: project.id,
					assistant: scoped.id,
					days: 1,
				})
			}
			const acmeApi = createClient(contract, 'api', { fetch: kit.browser(inAcme) })
			const globexApi = createClient(contract, 'api', {
				fetch: kit.browser(inGlobex),
			})
			expect((await acmeApi.tasks.list({ projectId: project.id })).items).toEqual(
				[],
			)
			expect(await statusOf(globexApi.tasks.list({ projectId: project.id }))).toBe(
				403,
			)
		})
	})

	describe('an auditor', () => {
		test('reads the finished tasks of the organization it audits, and only those', async () => {
			const project = await ownerApi.projects.create({
				orgId: 'acme',
				name: 'Audited',
			})
			const open = await ownerApi.tasks.create({
				projectId: project.id,
				title: 'Open',
			})
			const done = await ownerApi.tasks.create({
				projectId: project.id,
				title: 'Done',
			})
			await ownerApi.tasks.finish({ id: done.id, expectVersion: 1 })
			const auditorApi = createClient(contract, 'api', {
				fetch: kit.browser(kit.testCaller([{ role: 'auditor', scope: acme }])),
			})
			const outsiderApi = createClient(contract, 'api', {
				fetch: kit.browser(
					kit.testCaller([{ role: 'auditor', scope: kit.scope('org', 'globex') }]),
				),
			})
			// `reachable` filters nothing itself: only the view keeps the open task from the auditor.
			const audited = (await auditorApi.tasks.reachable({})).items.map((item) =>
				item.id
			)
			expect(audited).toContain(done.id)
			expect(audited).not.toContain(open.id)
			expect((await outsiderApi.tasks.reachable({})).items).toEqual([])
		})
	})

	describe('a project past its end', () => {
		test('is read, and takes no new task from anyone', async () => {
			const ended = await ownerApi.projects.create({
				orgId: 'acme',
				name: 'Ended',
				endsAt: '2026-01-01T00:00:00Z',
			})
			await coordinatorApi.projects.assign({
				id: ended.id,
				assistant: assistant.id,
				days: 7,
			})
			expect((await assistantApi.tasks.list({ projectId: ended.id })).items)
				.toEqual([])
			expect(
				await statusOf(
					assistantApi.tasks.create({ projectId: ended.id, title: 'Late' }),
				),
			).toBe(409)
			expect(
				await statusOf(
					ownerApi.tasks.create({ projectId: ended.id, title: 'Late' }),
				),
			).toBe(409)
		})
	})
}
```

## Not built yet

- No widening condition (`admits`): a `when` only narrows. A row that some other rule should open to more people is
  reached by a grant, a relation or an access view, never by a condition.
- A relation for a person from outside the organization is not built.
- A view is never a relation source: write the source rows to a table, under `assign`.
- An assignment never changes in place: delete the row and insert a new one.
- No raw SQL and no JSON column in a condition, and no path longer than three foreign keys.
