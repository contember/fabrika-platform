# references/table-and-migration.md — the vocabulary, migrations and table policies

The order is fixed: the vocabulary, then the migration, then `fabrika db migrate` and `fabrika db codegen` (on
Cloudflare `codegen` only), then the table policies, which take the generated `columns`.

## The vocabulary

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
		'tasks.read': 'Read projects, tasks and comments',
		'tasks.write': 'Create and edit projects, tasks and comments',
		'tasks.assign': 'Assign a task to a member',
		'members.manage': 'Invite and remove members',
	},
	roles: {
		owner: {
			grants: ['tasks.read', 'tasks.write', 'tasks.assign', 'members.manage'],
			member: { scope: 'org', assignableBy: ['owner'] },
		},
		member: {
			grants: ['tasks.read', 'tasks.write'],
			member: { scope: 'org', assignableBy: ['owner'] },
		},
	},
})
```

- A **dimension** is a kind of scope value. `in` is its container: every task lies in one project, every project in
  one org. A grant on a container reaches everything inside it. A top-level dimension (`org`) is the value IAM grants
  roles in; no table needs to own it.
- An **action** is an exact name; a role lists actions and there is no `*`. Give an operation that only some roles
  may do its own action (`tasks.assign`). An action is a text, or `{ label, held: 'relation' }`
  (`references/relations.md`), or `{ label: 'Read finances', consent: 'explicit' }`: a person's agent holds that one only
  when the person allowed it by name (`references/endpoint.md`).
- Give each role a `label` and a `description` in the words of its people (`label: 'Head of lending', description: 'Lends and
  takes back books.'`): whoever gives a role in IAM's console picks by them, and reads the key without them.
- A **membership role** (`member: { scope, assignableBy }`) is granted in one value of `scope`. `assignableBy` names
  who may give it there: a membership role of the same `scope`, held in that value, or a role with no `member`, which
  IAM grants app-wide (`staff`), held globally. Holding the role is not enough: IAM also requires `members.manage` and
  every action of the role given in that value, which a global grant covers. `external: true` on
  one lets a person from outside the organization (a partner's account) hold it; IAM gives such a person no other
  role. `{ member: true }` then admits them too, so a staff-only endpoint names an action only internal roles grant.
  `ctx.members` answers each member's `affiliation`.
  `members: { manage, list }` on a dimension gives `ctx.members` to the endpoints on, in or below it: a lookup of one
  member everywhere, the list with `list`, management with `manage` (`references/endpoint.md`).
- `admin` is reserved: IAM defines it for every application. `defineVocabulary` refuses it.
- `locale: 'cs'` (or `'en'`, `'uk'`) and `displayName: 'Tasks'` beside `app` set the language and the name IAM uses for
  the application on its sign-in, password and invitation pages and e-mails. Without `locale` IAM speaks the browser's
  language where it speaks it, else its default, `en`. A person's own language, named on their invitation
  (`references/endpoint.md`), beats the application's. Where the SPA lets a person pick a language, it calls
  `rememberSignInLocale('uk')` of `@fabrika/app/client` (`isLocale` narrows a string first; `null` forgets it): the
  host-only `__Host-fabrika_locale` cookie it writes makes the sign-in its proxy starts on this browser speak that
  language. It picks words only and is never a credential. Without `displayName` the sign-in and password pages and mails name no application, and an invitation
  names it by its id (`tasks@prod`). The approver sees each change.
- `mail` beside them words IAM's e-mails in the application's own way: per message (`invitation`, `enrollment`,
  `reset`, `signIn`) and language, a one-line `subject` and a plain `text` with `{{name}}` placeholders, for example
  `mail: { reset: { cs: { subject: 'Nové heslo do {{displayName}}', text: 'Heslo si nastavíte zde:\n{{actionUrl}}' } } }`.
  The text must hold `{{actionUrl}}`, the one-time link IAM builds, and the subject must not. Leave only a space or a
  line break on each side of it, no bracket and no full stop. Name no other address, in the subject and the HTML's words
  either: only `{{appUrl}}`, with a path after it if you need one, and an e-mail address. Without `html` IAM writes
  the HTML part itself. Every message fills
  `{{displayName}}`, `{{recipient}}`, `{{actionUrl}}`, `{{appUrl}}` and `{{expiry}}`; an invitation also `{{inviterLabel}}`,
  `{{companyLabel}}` and `{{message}}`. Another placeholder is refused. `signIn`, the message of an installation that
  signs people in by e-mail, is the exception: its `text` is an introduction of at most 1000 characters, IAM writes the
  link and the code below it, and it fills `{{displayName}}` alone, without `html`. A message or language without a template is IAM's
  own wording.
- An `html` beside `subject` and `text` is the message's own HTML body, in a closed subset: `<p>`, `<br>`, `<strong>`,
  `<b>`, `<em>`, `<i>`, `<u>`, `<span>`, `<div>`, `<h1>`–`<h3>`, `<ul>`, `<ol>`, `<li>`, `<blockquote>`, `<hr>` and
  `<a>`, lower case and balanced, with no attribute but a link's double-quoted `href`, which is exactly
  `{{actionUrl}}`, `{{appUrl}}` or a `mailto:` address. It holds at least one `<a href="{{actionUrl}}">`. No style,
  image, script, form, frame, comment or other origin: the checker and IAM's reconcile refuse each, and IAM escapes every
  value it fills in. `{{appUrl}}` is the application's first registered return origin; until one is registered, a
  template that names it is sent in IAM's own wording.
- `creator: '<role>'` on a top-level dimension lets an endpoint with `creates: '<dimension>'` make a new value and
  grant the caller that role there.

## The migration

```sql db/migrations/20261012090000_tasks.sql
-- An org is the scope IAM grants roles in; no table owns it. Every contained table repeats its container's chain and
-- references UNIQUE (id, <chain>) of its container, so a moved project moves its tasks.
CREATE TABLE projects (
	id UUID PRIMARY KEY,
	org_id TEXT NOT NULL,
	name TEXT NOT NULL,
	created_by TEXT NOT NULL,
	version INTEGER NOT NULL,
	UNIQUE (id, org_id)
);
CREATE INDEX projects_org ON projects (org_id);

CREATE TYPE task_status AS ENUM ('open', 'doing', 'done');

CREATE TABLE tasks (
	id UUID PRIMARY KEY,
	project_id UUID NOT NULL,
	org_id TEXT NOT NULL,
	title TEXT NOT NULL,
	status task_status NOT NULL DEFAULT 'open',
	assignee TEXT,
	assignee_label TEXT,
	due_on DATE,
	overdue BOOLEAN NOT NULL DEFAULT false,
	created_by TEXT NOT NULL,
	version INTEGER NOT NULL,
	UNIQUE (id, project_id, org_id),
	FOREIGN KEY (project_id, org_id) REFERENCES projects (id, org_id) ON UPDATE CASCADE
);
CREATE INDEX tasks_project ON tasks (project_id);

CREATE TABLE task_comments (
	id UUID PRIMARY KEY,
	task_id UUID NOT NULL,
	project_id UUID NOT NULL,
	org_id TEXT NOT NULL,
	body TEXT NOT NULL,
	created_by TEXT NOT NULL,
	created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	FOREIGN KEY (task_id, project_id, org_id) REFERENCES tasks (id, project_id, org_id) ON UPDATE CASCADE ON DELETE CASCADE
);
CREATE INDEX task_comments_task ON task_comments (task_id);

CREATE TABLE project_exports (
	id UUID PRIMARY KEY,
	project_id UUID NOT NULL,
	org_id TEXT NOT NULL,
	row_count INTEGER NOT NULL,
	created_by TEXT NOT NULL,
	created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	FOREIGN KEY (project_id, org_id) REFERENCES projects (id, org_id) ON UPDATE CASCADE ON DELETE CASCADE
);
CREATE INDEX project_exports_project ON project_exports (project_id);

-- A code list: shared rows that every endpoint reads, and only a migration writes.
CREATE TABLE priorities (
	code TEXT PRIMARY KEY,
	label TEXT NOT NULL,
	rank INTEGER NOT NULL
);
INSERT INTO priorities (code, label, rank) VALUES ('low', 'Low', 1), ('normal', 'Normal', 2), ('high', 'High', 3);
```

- `bunx fabrika db new <slug>` writes `db/migrations/<UTC YYYYMMDDHHMMSS>_<slug>.sql`. Without a shell, use that name.
- The key is `id`. A contained table has `<container>_id` and every column of its container's chain (`project_id`,
  `org_id`), `UNIQUE (id, <chain>)`, and a composite foreign key `(<container>_id, <chain>) → <container
  table> (id, <chain>)`. A child table (`task_comments`) does the same with its parent. Without the composite key the
  table policy is refused, and an `over` list cannot reach the table from an outer dimension.
- `version INTEGER NOT NULL` makes `expectVersion` and the 409 work; `created_by TEXT NOT NULL` records the caller.
  The data layer generates `id` and writes `version` and `created_by` of every dimension, child and application
  table that has them, without a policy line. A policy names `version: '<column>'` or `createdBy: '<column>'` only for
  another column; a column named `version` or `created_by` that the application writes itself, or a `version` that is
  not `INTEGER NOT NULL`, needs another name.
- A column with a fixed set of values is an `ENUM` type, not a `CHECK` on text: codegen types an enum as its literal
  union.
- Codegen types: `date` is a `YYYY-MM-DD` string; `timestamptz` reads a `Date` and takes a `Date` or a strict ISO 8601 string with `Z` or an offset;
  `int8` and `numeric` are strings; an enum is its literal union. `bytea`, arrays and domains are refused.
- A column of JSON is `jsonb` (`json` is refused: it keeps whitespace and duplicate keys). Declare its shape in the
  policy, `json: { metadata: LinkMetadata }`, a `zod/v4` schema of the contract's subset whose output is JSON: the
  handles then read the schema's output and write its input, the layer parses every write before it is stored (a
  mismatch is `invalid_value`) and every read value again, so a row `ctx.sql` or a migration wrote in another shape is
  `unexpected_row`, never a handler's. Tighten a schema only after migrating the rows that break it, or give the field a
  `.default()` or `.catch()`. Without a declared schema the column reads as `unknown`: parse it in the handler, never
  trust its shape. A write takes a JSON value (plain objects and arrays, strings,
  finite numbers, booleans; a `Date`, a `Map` or a class instance is refused), and `null` is SQL NULL. Type a value you
  write with a `type` alias or a zod-inferred type: an `interface` has no index signature, so it is not a
  `JsonColumnValue`. Postgres reorders an object's keys; compare values, not their `JSON.stringify` text. A `where`,
  `orderBy` or aggregate never names a JSON column: read a path of it with `ctx.sql` (`details ->> 'kind'`), and write
  one there as `${JSON.stringify(value)}`.
- A generated column (`GENERATED ALWAYS AS (…) STORED`) of any type codegen does not type (a `tsvector` for full-text
  search, a `json`, an array, a range) is left out of the generated types instead: every `fabrika db codegen` run,
  `--verify` too, prints `<table>.<column> (<type>, generated) is left out`, and `schema.generated.ts` has a comment
  where the column would stand. No `ctx.db` handle reads or writes it, a policy cannot name it, and only `ctx.sql`
  reaches it. An identity column and a generated column of a type codegen does type are never left out. A left-out
  column in the primary key, a unique key or a foreign key is refused, and so is a table whose every column would be
  left out.
- Plain SQL of the application's own schema only. Refused: another schema (`public.`, `app_…`), any `fabrika_*`
  object (a file column references `fabrika_files (id)`, `references/files.md`), `GRANT`, roles, `CREATE EXTENSION`, `COPY`,
  `SET`, transaction control, `SECURITY DEFINER`, a domain, `serial` and sequences (use `GENERATED ALWAYS AS IDENTITY`),
  a function overload, and calls outside the reviewed built-ins.
- Never edit, rename or delete a committed migration; add a new one. Change a schema by expand, switch, contract, and
  ask before you drop or rename anything. A migration statement that is not known to keep every stored value (it
  drops a table or a column, empties, deletes, updates or upserts rows, changes a column's type, renames, or calls its
  own database code) shows a separate line that says it deletes, overwrites or may change data. That line waits for a
  person on a protected environment, and the platform backs an environment that holds data up, or records a restore point, before the migration
  runs.

## On Cloudflare: SQLite migrations

An application on Cloudflare (its `fabrika.config.ts` imports `defineApp` from `@fabrika/provider-cloudflare`) writes
its migrations in SQLite, unless its config chooses Postgres (`database: { kind: 'postgres', … }`, `app-setup.md`): then
they are Postgres, everything above holds, and the deploy migrates each environment's database, so `fabrika db migrate`
runs only against a loopback database. Before a migration that changes data there, tell the human that the platform takes
no backup: the operator's own backups are all that stand behind it.

On SQLite the application's Durable Object applies them when it boots, each file once in name order, every file still
pending in one transaction, so there is no `fabrika db migrate`; `fabrika db codegen` applies them to an in-memory database and needs
no URL. The rules above for keys, chains, composite foreign keys, `version` and `created_by` hold unchanged, and the
database enforces foreign keys.

- The declared types codegen reads: `TEXT` (a UUID too), `INTEGER`, `REAL`, `BLOB`; `BOOLEAN`, stored as 0 or 1 and
  read as a boolean; `TIMESTAMP`, stored as UTC ISO text and read as a `Date`; `DATE`, `YYYY-MM-DD` text; `JSONB`,
  stored as JSON text and handled as Postgres's `jsonb` above (`JSON` is refused). Any other declared type is refused.
  A generated column of another declared type (`JSON`) is left out as on Postgres; one with no declared type is
  refused, so declare it. A `STRICT` table admits only `INTEGER`, `REAL`, `TEXT` and `BLOB`, so a table with a
  `BOOLEAN`, `TIMESTAMP`, `DATE` or `JSONB` column is not `STRICT`. `ctx.sql` reads a `JSONB` column as its text, or
  as a number when the value is one; parse the text with `JSON.parse`.
- A primary key column is `NOT NULL` or the table is `STRICT`: SQLite lets any other key hold NULL, but a plain
  `INTEGER PRIMARY KEY` (the rowid), so codegen refuses `id TEXT PRIMARY KEY` and `INTEGER PRIMARY KEY DESC` without
  either.
- SQLite has no `ENUM`: a column with a fixed set of values is `TEXT` with `CHECK (<column> IN ('a', 'b'))`.
- Keep every transaction, a migration's too, below about 20 MB of rows written. Above 64 MiB of log, indexes included,
  Cloudflare cannot export the database, and the environment may get no new backup for weeks. More migration files do
  not help: all that one deploy brings run in one transaction. To rebuild a large table, create the new one in the
  first deploy and repeat every insert, update and delete in it, and copy the old rows with a cron job
  (`references/jobs.md`) that writes each batch with one `INSERT … SELECT` in its own `ctx.transaction`, keeps its last copied key in a row
  of its own and skips rows the new table already has. Once no old row is missing, and while the application still
  writes both, rebuild every table that references the old one the same way, onto the new one. One deploy then switches
  to all the new tables, and a later one drops the old ones, the referencing ones first.
- Never drop a table that another one still references: the drop deletes its rows first, and `ON DELETE CASCADE` deletes
  the other table's.
- No transaction control (`BEGIN`, `COMMIT`, `SAVEPOINT`) and no Postgres syntax (`timestamptz`, `::` casts,
  `GENERATED ALWAYS AS IDENTITY`, `CREATE TYPE`).
- SQLite has no `gen_random_uuid()`. A backfill that inserts rows gives each one a key with this expression, a UUID v4
  that `z.uuid()` accepts (`hex(randomblob(16))` alone is not one). It is random, not time-ordered like the UUIDv7 an
  insert of the data layer stamps, so nothing may depend on the order of these keys.

  ```sql
  INSERT INTO deal_tags (id, deal_id, tag)
  SELECT lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-'
  	|| substr('89ab', 1 + (random() & 3), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))), id, label
  FROM deals WHERE label IS NOT NULL;
  ```

## Database code is a declared deviation

A function, trigger, view, rule, policy or `DO` block in a migration is allowed. The migration file declares it, and
the approver sees it marked "needs closer review". Prefer a handler when the rule is the application's; use database
code when it must hold for every writer.

```sql db/migrations/20261012110000_done_clears_overdue.sql
CREATE FUNCTION tasks_done_clears_overdue() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	IF NEW.status = 'done' THEN
		NEW.overdue := false;
	END IF;
	RETURN NEW;
END
$$;

CREATE TRIGGER tasks_done_clears_overdue BEFORE UPDATE ON tasks
	FOR EACH ROW EXECUTE FUNCTION tasks_done_clears_overdue();
```

Names that start with `fabrika_live_` are the framework's own triggers, which it keeps by the table policies. A migration
neither writes nor drops one.

The platform's build runs `fabrika db codegen --verify` on a database it migrates from scratch; it fails when the
committed `schema.generated.ts` is stale, or the schema holds database code that no migration declares.

## The table policies

```ts src/db/tables.ts
import { defineTables } from '@fabrika/db/tables'
import { vocabulary } from '../vocabulary'
import { columns } from './schema.generated'

export const tables = defineTables(vocabulary, columns)({
	projects: {
		scope: { dimension: 'project' },
		actions: { read: 'tasks.read', insert: 'tasks.write', update: 'tasks.write' },
		insert: ['name'],
		update: ['name'],
	},
	tasks: {
		scope: { dimension: 'task' },
		actions: {
			read: 'tasks.read',
			insert: 'tasks.write',
			update: 'tasks.write',
			delete: 'tasks.write',
		},
		insert: ['title', 'due_on'],
		update: ['title', 'status', 'due_on', 'overdue'],
		columns: {
			assignee: { write: 'tasks.assign' },
			assignee_label: { write: 'tasks.assign' },
		},
	},
	task_comments: {
		scope: { child: 'tasks' },
		actions: { read: 'tasks.read', insert: 'tasks.write' },
		insert: ['body'],
	},
	project_exports: {
		scope: { child: 'projects' },
		actions: { read: 'tasks.read', insert: 'tasks.read' },
		insert: ['row_count'],
	},
	task_attachments: {
		scope: { child: 'tasks' },
		actions: { read: 'tasks.read', insert: 'tasks.write', delete: 'tasks.write' },
		insert: ['file'],
		files: { file: 'attachments' },
	},
	priorities: {
		scope: { reference: 'the priority codes; a migration changes them' },
		actions: { read: 'tasks.read' },
	},
})
```

- Every table has a policy. Its scope is one of: `{ dimension: '<d>' }` (the table owns the dimension's values),
  `{ child: '<table>' }` (rows that belong to one row of the parent), `{ app: '<why>' }` (rows of the whole
  application, such as a code list an administrator edits) or `{ reference: '<why>' }` (shared rows every endpoint
  reads and none writes; a migration changes them).
- An application table takes `actions`, `insert`, `update`, `version`, `createdBy` and `columns` like a dimension
  table, and no container. An `app: true` endpoint reads and writes it (`ctx.db.app.<table>`, `references/endpoint.md`),
  for a caller who holds the operation's action as a global grant. An `on`, `in` or `over` endpoint whose action is
  its read action reads it, every row and read-only, so its read action decides who reads it.
- An application table that every `app: true` endpoint, job and webhook reads says so: `actions: { read: 'any', … }`.
  Each of them reads it under its own action, and none needs to be listed. A public procedure, an `on`, `in` or `over`
  endpoint, a link procedure and an export do not read such a table through `ctx.db`; give it a read list for them. Its
  writes keep their actions, a column with its own read action is still read only with that action, and a `when` keyed
  by an action narrows only that action's writes (a `when` of an action that writes nothing is refused). Write `'any'` only on a table with nothing sensitive in it: it is a widening the
  approver sees. A dimension, child or reference table names its read actions.
- A reference table (`priorities`) takes `actions: { read: '<action>' }` and, at most, `columns` with read actions: no
  `insert`, `update`, `version` or `createdBy`. Its rows change by a migration only. No handle writes it, and
  `unscoped: { priorities: 'write' }` is refused by tsc and the checker.
- The key (`id`), the container column (`<container>_id`), a child's column (`<parent dimension>_id`) and the chain
  are derived. State `in: { column }` or `column` only off that convention.
- `actions` maps `read`, `insert`, `update` and `delete` to vocabulary actions. `insert` and `update` list the columns
  that those actions write; nothing else is writable. Each operation names one action or a list, any of which allows
  it: a table that staff and a public procedure both read names both (`read: ['crm.read', 'catalog.read']`). Never let
  a role hold a public procedure's action to share a table: list the actions.
- A dimension or child table may also list `appRead: ['<action>', …]`, actions besides `read` with which an `app: true`
  endpoint lists every row, read-only (an export, a bulk send), with the columns of that action, and
  `appCount: ['<action>', …]`, actions with which it only counts rows (`count({ where })`) and reads none, no aggregate
  (an operations counter). Each is a widening the approver sees.
- `columns: { <column>: { read: '<action>' } }` hides a column from every capability of another action, in the data
  and in the types; `read: ['<action>', '<action>']` lets each listed action read, filter and sort by it, so a column
  most handlers read is hidden from just the actions the list leaves out. `columns: { <column>: { write: '<action>' } }` lets only that action update the column (and that
  action updates nothing else, unless it is a table update action, which keeps its update list too); the column is then
  not in `update`. `write: ['<action>', '<action>']` lets each listed
  action update the column: several actions write one column (a settlement flag set by checkout, a write-off and the
  order editor) without each getting the table's whole update list. A listed table update action writes the column
  beside its update list; a list of exactly the update actions is refused, since `update` says that.
- `files: { <column>: '<kind>' }` makes a column a file column of a kind the contract declares (`c.files`):
  `task_attachments.file` holds the files of a task (`references/files.md`). Its migration writes
  `<column> UUID REFERENCES fabrika_files (id)` and an index the column leads; the checker's `file-column-migration`
  refuses a file column without either.
- `queue: { attempts: '<column>', due: '<column>', maxAttempts? }` makes the table a queue a job claims
  (`references/jobs.md`). It needs `version` and an `update` action; `<due>` is a timestamp with a default of `now()`
  that allows `null`, `<attempts>` an integer with a default of 0. The data layer writes both; an insert may set
  `<due>`, never `<attempts>`.
- `insert(values, { onConflict: { columns, do: 'nothing' | 'update' } })` writes idempotently (a webhook delivery, an
  unsubscribe): `columns` must be a unique index the migrations create (`UNIQUE`, a primary key, or a
  `CREATE UNIQUE INDEX` without `WHERE`), which the checker's `on-conflict-index` verifies. `'nothing'` needs the
  insert action and answers `{ inserted: false }` on a conflict; `'update'` also needs the update action and writes
  only the table's update columns.
- A column has one write action. A state that two actions change is two columns: in `references/public-intake.md` the
  link holder's `candidates.verify` sets `verified_at`, HR's `candidates.review` sets `status`, and `logic.ts` derives
  the stage HR sees from both (`stageOf`).
- `live` says what open pages hear of the table's changes, in an application with `realtime` (`references/spa.md`). Leave
  it out: whoever may read a changed row or column is told that it changed, and nobody else is. Six cases need it.
  `live: { ignore: ['last_opened_at'] }` for a column that changes often and that no page shows; `live: { person:
  '<column>' }` for rows that others may read but that concern only the person named there; `live: false` for a table no
  page shows, such as a log; `live: { published: { when: { state: { eq: 'out' } }, columns: ['title'] } }` for what a
  public or guest page shows of a table its reader may not read, where `when` reads the row alone; `live: { readers:
  ['<relation>'] }` for rows a view lists (`access`), whose readers are otherwise not told: the view is then asked after
  every transaction that wrote the table, so declare it for a conversation and not for a list that may be 15 s old;
  `live: { access: { person: 'principal_id', when: { state: { eq: 'active' } }, columns: ['sections'] } }` for a row that
  gives its person access through a view or the application's own code: once the row goes, no longer meets `when` or
  changes one of `columns`, that person's open pages drop what they show. A row of `confers` and the row `caller` reads do
  it without a word. A row
  condition that reads another table is not told: its pages read again by the clock. A migration that drops a column the
  policy still reads fails the deploy (`live_triggers_missing`), and so does one that retypes a column a `when` compares
  while the policy keeps the old literal (`live_triggers_unfit`).
- An audit or history table is an ordinary child table that a handler writes in its own transaction:
  `project_exports` logs each export of a project's tasks, so its insert action is the export's read action
  (`references/endpoint.md`). The log of an export across every record is an application table instead
  (`references/public-intake.md`). There is no framework audit API.
- IAM already audits sign-ins (its auth log, refusals included) and every grant and revocation (its admin events
  `iam.grant.create` and `iam.grant.revoke`): do not rebuild either in the application. An operator's access to the
  database or to the provider's console is outside Fabrika.

## A view read as a table

`fabrika db codegen` reads every view a migration creates (not a materialized view: read one with `ctx.sql`): its
interface is `<Pascal>View`, every column is `| null`, and its column list entry says `view: true`. A view needs no
policy; without one only `ctx.sql` reads it. With one, `ctx.db` reads it like a child table, typed and scoped, and nothing writes it:

- `scope: { child: '<parent>' }` puts it under its parent: the view selects the parent column (`<parent dimension>_id`,
  or `column: '<name>'`), and needs none of the parent's chain columns. A view of one row per parent states
  `key: '<parent column>'` (`{ child: 'deals', key: 'deal_id' }`), and a handler `on` the parent reads that row with
  `ctx.db.target.<view>.get(ctx.target.value)`.
- `scope: { reference: '<why>' }` is a view every endpoint reads, through `ctx.db.reference.<view>`.
- A child view takes a `when` on its read actions, as a table does (`references/relations.md`): a path may start at
  its parent column (`'deal_id.stage'`), though no foreign key declares it, and follows the parent's foreign keys from
  there. The parent's own `when` does not narrow the view; state the view's. Every view column is nullable, so a
  `not` over such a path is refused: state the condition without the `not`.
- It takes `actions: { read, appRead?, appCount? }`, column `read` actions and a child view's `when` only. `insert`, `update`, `delete`,
  `version`, `createdBy`, `queue`, `files`, a column `write` and `unscoped: { <view>: 'write' }` are refused by tsc and
  the checker; its handles' writes are `Unavailable`, and the data layer refuses them.
- Every read reaches a view's rows through the parent row their parent column names: a `Ref` of the parent, a
  `Within` that reaches the parent (its relations and reveals included) and `ctx.db.within.<view>` wherever the
  parent is listed, under the parent's own dimension too (a view of `deals` under a `Within` of `deal`). A row whose
  parent column is null, or names a parent that does not exist or that the capability does not reach, is never read
  through a `Ref` or a `Within`, one of every value included (only `ctx.db.app` lists every row of a view); a chain
  column the view carries does not place a row. The view's SQL decides which parent each row names, and the approver
  reviews it. `ctx.sql.scope` reads a view the same way on a `sql: 'read'` site; a `sql: 'write'` site reads it through
  `ctx.db`.
- A column of a type the data layer does not read (an array, `numeric` on SQLite) is left out, and every codegen run
  names it. On SQLite an expression has a type only through `CAST(… AS INTEGER | REAL | TEXT)`; on Postgres cast a
  count you want as a number (`count(*)::int4`).
