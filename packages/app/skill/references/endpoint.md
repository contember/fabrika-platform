# references/endpoint.md — endpoints, their handles and raw SQL

An endpoint is declared and handled in one place: `r.query({ input, output, access, … }).handle(async ({ input,
ctx }) => …)` inside `app.group({ callers }, (r) => ({ … }))` of a slice's `endpoints.ts`. The kit types the handler by
its endpoint: a missing or mistyped output field, a handle the access form does not give and a write in a query are
type errors at their line. A returned field the output does not declare is no error: the answer drops it.

## Schemas

```ts src/schemas.ts
import { z } from 'zod/v4'

export const TaskStatus = z.enum(['open', 'doing', 'done'])
export const Saved = z.strictObject({ id: z.uuid(), version: z.int() })
export const ById = z.strictObject({ id: z.uuid() })
export const Versioned = z.strictObject({
	id: z.uuid(),
	expectVersion: z.int().positive(),
})
export const Cursor = z.string().max(500)
export const OrgInput = z.strictObject({ orgId: z.string().min(1).max(100) })
export const WorkloadRow = z.strictObject({
	assignee: z.nullable(z.string()),
	open: z.int(),
	overdue: z.int(),
})
```

- `z` comes from `zod/v4`. Objects are `z.strictObject`, never `z.object`. No `transform`, `refine`, `pipe`,
  `preprocess`, `passthrough`, `lazy` or `custom`: the shell is read without running it.
- A large contract (hundreds of endpoints) imports `z` from `@fabrika/app/schema` instead. It is the same subset with the
  same names and types, and the same artifact. It holds each schema as data and builds the zod only when it validates,
  so the runtime does not hold the zod of every endpoint at once. Such a schema keeps `.shape`, `.extend`, `.pick`, `.omit`,
  `.partial` (objects), `.options`, `.enum`, `.exclude`, `.extract` (enums), `.parse` and `.safeParse`. For anything
  else of zod's API, call `zodOf(schema)` from `@fabrika/app/schema`. `@fabrika/app/schema`'s factories take a
  zod schema as a child, but `zod/v4`'s do not take a schema held as data. Wrap one with the builder that made it:
  `z.array(Row)`, where this `z` is the one that built `Row`.
- `src/schemas.ts` holds what several slices, or a slice and the SPA, share, as literal consts only. A slice declares
  its own schemas in its `endpoints.ts` (`Task`, `NewTask` in `SKILL.md`), and may declare other consts there too.
- A pure function both the server and the SPA run (a template fill, a label) lives in `src/shared/<name>.ts`, once: a
  handler and a `web/` module import the same function, so the preview and the e-mail cannot drift. A shared module
  imports only `zod/v4`, `@fabrika/app/schema` and other modules of `src/shared/` (`shared-import`); no slice, no `src/db/`, no `@fabrika/*`,
  no global object, no environment.
- `z.iso.datetime()` takes UTC (`…Z`) only; `z.iso.date()` is `YYYY-MM-DD`.
- Optional or nullable: on a create, a field the caller may leave out is `.optional()`, never a required
  `z.nullable(…)`, and the handler writes `?? null` (`NewTask.dueOn`). On an edit, a field the caller must send is required (`EditTask.title`), one the caller may
  clear is `z.nullable(…)` (`EditTask.dueOn`), and a patch that sends only what changed takes `.optional()` fields: an
  update that sets no column writes nothing and answers the row's current `{ id, version }`.
- A query that needs no input declares none: `r.query({ output, access })`, and the SPA calls it with no argument,
  `api.members.orgs()`.

## The access forms and their handles

| Access                                         | Use it for                        | `ctx.db` (query)                                            | adds in a mutation                                                                          |
| ---------------------------------------------- | --------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `{ action, on: 'task', from: 'id' }`           | one object by id; 404 otherwise   | `target.get()`; a child table's `list`, `get`               | `getForUpdate()`, `update(v, { expectVersion })`, `remove({ expectVersion })`; child writes |
| `{ action, in: 'project', from: 'projectId' }` | a container; 403 when not held    | `target.get()` (the container's row); `target.<table>.list` | `target.<table>.insert(v)`                                                                  |
| `{ action, over: 'org' }`                      | a list across the caller's scopes | `within.<table>.list`, `.count`, `.aggregate`               | — (a list write: `sql` or `unscoped`)                                                       |
| `{ action, creates: 'org' }`                   | a new top-level scope from IAM    | —                                                           | `created.<table>.insert(v)`                                                                 |
| `{ action, app: true }`                        | data of the whole application     | `app.<table>.list`, `.get(id)`; every row of a scoped table | `app.<table>.insert(v)`, `.update(id, v, …)`, `.remove(id, …)` of an application table      |
| `{ member: true }`                             | any member, no application data   | nothing                                                     | nothing                                                                                     |

- Every endpoint also has `ctx.db.reference.<table>` (reference tables), `ctx.principal`
  (`{ kind: 'user', id, label, email }` for a `human` caller), `ctx.requestId`, `ctx.client` and `ctx.signal`, which
  aborts when the client leaves or the request runs past its time limit (`limits.timeoutMs`, 10 s by default); its
  transaction then rolls back. Pass it to every outbound call. `ctx.client` is `{ ip, userAgent }` as the proxy saw
  them: record it (consent evidence), never decide on it. `ip` is `null` where the platform cannot vouch for the
  address (behind the Zerops balancer), and `userAgent` is cut to 256 characters. An `on`, `in` or `over` endpoint also reads `ctx.db.app.<table>`: each application table whose read
  action is the endpoint's action, every row, read-only (below).
- `ctx.principal.email` is the mailbox IAM recorded for the person, lower-cased, from the token: the address to mail,
  not a proof that the person controls it. Mail "send it to me"
  there and take no recipient from the input (`references/public-intake.md`). A `machine` caller
  (`{ kind: 'service', id, label }`) has no address. `label` is for display: the address as the person spelled it.
- **An endpoint calls no outside service.** A request cannot undo the call when its transaction rolls back. Such an
  endpoint records an outbox row in its transaction, and a job makes the call with an attempt count and an idempotency
  key (`references/jobs.md`). A call that is the request's whole purpose lives in a `{ member: true }` endpoint. The
  framework's own calls (IAM, the file store, `ctx.connect`) are not outside.
- **An endpoint never sends e-mail**: it has no `ctx.mail`. It records the message in an outbox row
  and declares `kicks: ['<job>']` on the mutation and calls `ctx.kick('<job>')`, so the job that declares `mailer`
  sends it within seconds of the commit (`references/jobs.md`; the test e-mail in `references/public-intake.md`).
- `ctx.principal.label` is a `string`, never `null`: the label IAM holds for the person (the one its directory
  shows), or the id when the token carries none. When the caller owns what it writes (the creator of a deal, the
  assignee of a task nobody was picked for), store `ctx.principal.id` and `ctx.principal.label`, never a
  `ctx.members.get(ctx.principal.id)` lookup: it adds a directory read the approver sees. A picked person is
  `ctx.members.get` (Members below).
- `ctx.holds('<action>')` answers whether the caller holds an action of the vocabulary as a global grant, from its
  token: a flag the output carries (`canClose: ctx.holds('cash.manage')`) or a branch of the handler. A scoped grant, a
  relation's included, is not held. It grants nothing: `ctx.db` reaches only what the access form gives, so a write
  the flag guards still needs an endpoint whose action the table names.
- `ctx.caller` is the person's own row, when `src/app-kit.ts` declares one:
  `defineApp(vocabulary, tables, { caller: { table: 'people', principal: 'principal_id', missing: '<403 message>', refuse: [{ column: 'archived_at', not: null, message: '<403 message>' }] } })`.
  The framework reads it before every group procedure's handler and answers the 403 itself, so a handler never reads
  the caller's row or refuses an unbound or archived person: it uses `ctx.caller.id`. A procedure that must run before
  the row exists (binding the account to it) declares `caller: false`. A `machine` caller gets `ctx.caller === null`.
- `ctx.target` is the capability (a `Ref`); its id is `ctx.target.value`. `ctx.within` is the `over` capability.
- Two writes with the same `expectVersion` (two tabs, a double click) give one 200 and one 409, also when they arrive
  together: the second one finds the version moved.
- A delete is the exception: of two deletes of one row with the same `expectVersion`, the second finds the row gone and
  answers 404, not 409. So does any write that loses to a delete. A test of the race expects `[200, 404]`.
- A capability reads its own target, whatever its action: `tasks.assign` reads the task it assigns. A column with
  its own read action is left out for every other action.
- Never use `{ member: true }` for application data. `callers` is `['human']`, `['machine']` or both; every group of
  one mount names the same callers.
- `'agent'` beside `'human'` lets a person's agent with a device grant call the group as that person (ADR-0090):
  `ctx.principal` is the person, `ctx.agent` is `{ grant, label, scope }` (`null` when the person calls), and `ctx.via` is
  `'mcp'` when the agent called a tool, else `'http'`: record it, decide nothing by it. A `read` grant
  reaches queries and downloads only. Leave `agent` off a group whose procedures need the person in front of the screen,
  or check `ctx.agent` in the handler.

### A tool of an MCP client: `mcp` and `untrusted()`

A procedure of a group whose callers include `'agent'` may say that it is a tool (ADR-0109). Declare one only when the
human asks for tools: a protected environment waits for each new one and each change of its texts. An environment serves
them only after a person turns them on in the console, so tell the human that; `kit.fetch('/mcp')` with the token of `kit.agentGrant` tests one.

- `mcp: { name: 'get_task', description: 'Reads one task: its brief and its state.' }` beside `access`. The `name` is 3 to
  64 lowercase letters, digits and `_`, unique in the application. The `description` is what the model reads (at most 1,024
  characters): what the tool does and when to use it. A mutation also says `destructive: false` when it overwrites and
  removes nothing, and `idempotent: true` when repeating it changes nothing more.
- A text somebody outside wrote (the body of an e-mail, a chat message, a form's answer, a page of the web) is
  `untrusted(z.string().max(4000), 'email')` in the output, from `@fabrika/app/schema`; the source is `email`, `call`,
  `chat`, `form`, `file` or `web`. It goes around the text itself, `z.array(untrusted(z.string(), 'chat'))` for a list, and
  the checks go inside it. The API answers the plain text; a tool's result labels it, so a model reads it as content and
  not as an instruction.
- A mutation that is a tool answers no `untrusted()` text: answer the id, and read the text with a query. Its output has no
  `.default()` either: the handler fills the field, or the field is `z.optional()`.
- Data a person should hand over only knowingly (finances, health, salaries) takes an action of its own marked
  `consent: 'explicit'` in the vocabulary. A grant for "everything the person may" does not hold it: the person checks it on
  the consent page. Marking a deployed action takes it from every agent whose grant does not name it, so ask the human first. In a
  test, `kit.agentGrant(person, { scope: 'read' })` gets 403 there, and with `actions: ['finance.read']` it does not.
- A file, an attachment, a redirect, a urlencoded body, `http.query`, `session: 'live'` and a query with `issues` are not for a tool. Write a query that answers what
  the agent needs, not the whole screen: at most 64 tools in an application.

### Data of the whole application: `app: true`

A code list an administrator edits, operational counts, the log of an export of every record: data that belongs to no
dimension value takes `access: { action, app: true }`.

- The proxy admits it only for a caller who holds the action as a global grant (a role granted without a scope); a
  grant in any one scope is 403. So declare it only where every caller is application-wide; a list a scoped member
  also uses stays `over`.
- `ctx.db.app` holds every application table (`scope: { app: '<why>' }`, `references/table-and-migration.md`), with
  each operation's own action, and every scoped table, read-only and every row: `list`, `count` and `aggregate` where
  the endpoint's action is its read action or one its policy names in `actions.appRead`, with the columns of that
  action (a column whose own read action is another is left out, as for a `Ref`), and only `count({ where })` where it
  is one of `actions.appCount`. `ctx.app` is the capability.
- So an export, a bulk send or an operations counter runs under an action of its own, not the read action: the table
  names it (`appRead: ['candidates.export']`, `appCount: ['candidates.count']`), and a global holder of only the read
  action gets 403 from that endpoint. An `appCount` action has no `aggregate`: a group, a minimum or a sum is a row's
  value. Count each value of a known set with its own `where` (`count({ where: [['status', '=', status]] })`).
- An endpoint `on`, `in` or `over` a dimension reads an application table too, read-only and every row, where its
  action is the table's read action: `list`, `count`, `aggregate` and `get(id)` of `ctx.db.app.<table>`, and no write.
  With another action the table is a type error that names its read action, and a refusal at run time. So a code list
  an administrator edits is validated by reading it: an unknown or retired value answers `BadRequestError` (400) that
  names it (`decide` in `references/public-intake.md`), not a foreign key's 500.
- An audited export of every record is one `app` mutation of its own action, which the records' policy names in
  `appRead`: it lists the records through `ctx.db.app.<table>` and inserts its log row into an application table whose
  insert action is the export's action (`references/public-intake.md`). It needs no `sql` and no `unscoped`.
- An `app` endpoint has no `ctx.target`, `ctx.within`, `ctx.members` or `ctx.links`. A link procedure and an export
  keep their own forms.
- The approver sees it as "app-wide: a global grant", and a change of an endpoint to or from `app: true` widens.

### One endpoint for several actions: `anyOf`

A screen several application-wide roles read, each with its own reach, is one endpoint, not one per action:
`access: { anyOf: ['cash.read', 'cash.audit', 'cash.manage'], app: true }` on a group query or mutation.

- The proxy admits a caller who holds any listed action as a global grant; a grant in a scope only is 403. List two to
  sixteen distinct actions of the vocabulary; their order does not matter.
- `ctx.app` holds the listed actions the caller holds (`ctx.app.actions`), and `ctx.db.app` reaches the union of what
  each held action reaches alone: a table operation whose action list names a held action, and a row that the `when`
  of any held action admits (a held action without a `when` admits every row). A column with its own read action
  shows only where that action reads every row (no `when` of its own) or is the only held one reading; otherwise it
  is hidden. An update runs only under held actions that each write every column it changes, and only their `when`
  admits the row; when none does, it is refused, so update the columns of each action apart. An insert writes the
  table's one insert list under any held insert action; `onConflict: { do: 'update' }` needs one held action that
  both inserts and updates the table, under its own `when`. A file column opens on every row a list answers; a get
  through a held action that does not read the table keeps it closed. A save that took several mutations, one per
  action, is one `anyOf` mutation in one transaction.
- A refusal of the data layer answers 403 to a caller holding only some listed actions, and 500 to one holding all of
  them: then no caller could be allowed, so the handler's code is at fault and the failure is recorded.
- `ctx.holds('<action>')` tells the handler which of them the caller holds: `canClose: ctx.holds('cash.manage')`.
- The types show a column with its own read list only when every listed action of the endpoint is on that list and
  none of them has a `when` on the table, because which actions are held is known only per request; otherwise they
  hide it, and you read it in an endpoint of one action on the list. `ctx.app.action` is unavailable: read
  `ctx.app.actions`, or ask `ctx.holds`.
- A handle that reads more columns passes where a handle that reads fewer is expected: a shared read function typed for
  one action's `Pick<…, 'list' | 'get' | 'count'>` takes the handle of an action that also reads the column.
- An `anyOf` endpoint has no `ctx.target`, `ctx.within`, `ctx.members`, links or delegation, and takes no `capabilities`,
  `creates` or `issues`. A link procedure, an export, a public procedure and the scoped forms (`on`, `in`, `over`)
  take no `anyOf`.
- The approver sees "holding any of `cash.audit`, `cash.manage`, `cash.read` globally"; an action the list gains
  widens, one it loses narrows.

### Several capabilities: `capabilities`

An operation that reads one object and writes another (a copy from one deal to another, a handover between two
records) needs two capabilities. Declare each by name instead of reaching off the road with `sql` or `unscoped`:

```text
copyToTask: r.mutation({
	input: z.strictObject({ id: z.uuid(), fromTaskId: z.uuid(), toTaskId: z.uuid() }),
	output: Saved,
	access: {
		capabilities: {
			from: { action: 'tasks.read', on: 'task', from: 'fromTaskId' },
			to: { action: 'tasks.write', on: 'task', from: 'toTaskId' },
		},
	},
}).handle(async ({ input, ctx }) => {
	const source = await ctx.db.on(ctx.capabilities.from).task_attachments.get(input.id)
	return ctx.db.on(ctx.capabilities.to).task_attachments.insert({ file: source.file, name: source.name })
})
```

- At least two, each `{ action, on, from }`, `{ action, in, from }` or `{ action, over }`. `creates`, `app` and
  `member` are single forms only.
- The proxy checks every requirement. The framework mints them in the declared order, and the first refusal answers
  (`on` 404, `in` and `over` 403).
- The handler binds each with `ctx.db.on(…)`, `ctx.db.in(…)` or `ctx.db.over(…)`. It has no `ctx.target`,
  `ctx.within`, `ctx.db.app`, `ctx.members` or `ctx.links`.
- The `from` fields are gone from `input`, as under a single `on` or `in`: `input.toTaskId` is a type error. Each id
  is its capability's value, `ctx.capabilities.to.value`.
- Two capabilities may share an action. A join or a lock over many rows still needs `sql`.

### The methods of each handle

| Handle                                                 | Methods                                                                                                                                                                                                         |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `target` (the object of `on`, the container of `in`)   | `get()`; under `on`, in a mutation, `getForUpdate()`, `update(values, { expectVersion })`, `remove({ expectVersion })`                                                                                          |
| `target.<child table>` (`on`)                          | `list(options)`, `all(options)`, `get(id)`; in a mutation `insert(values)`, `update(id, values, { expectVersion })`, `remove(id, { expectVersion })`; no `getForUpdate`                                         |
| `target.<table>` (`in`), `created.<table>` (`creates`) | `list(options)`, `all(options)` of a contained table; in a mutation `insert(values)`                                                                                                                            |
| `within.<table>` (`over`)                              | `list(options)`, `all(options)`, `count({ where })`, `aggregate(spec)`                                                                                                                                          |
| `reference.<table>`                                    | `list(options)`, `all(options)`, `count({ where })`: no `get`; look a row up by its key with `where` (`priorities.get` below)                                                                                   |
| `app.<table>` (`app: true`), an application table      | `list(options)`, `all(options)`, `count({ where })`, `aggregate(spec)`, `get(id)`; in a mutation `getForUpdate(id)`, `insert(values)`, `update(id, values, { expectVersion })`, `remove(id, { expectVersion })` |
| `app.<table>` (`app: true`), a scoped table            | `list(options)`, `all(options)` (read action or `appRead`), `count({ where })` (also `appCount`), `aggregate(spec)`                                                                                             |
| `app.<table>` (`on`, `in`, `over`)                     | an application table whose read action is the endpoint's: `list(options)`, `all(options)`, `count({ where })`, `aggregate(spec)`, `get(id)`; no write                                                           |
| `unscoped.<table>` (declared)                          | `list`, `all`, `count`, `aggregate`, `get(id)` (not of a reference table, which has no key); with `'write'` also `insert`, `update`, `remove`                                                                   |

`{ expectVersion }` is taken only on a table with `version`.

### Which dimension `over` names

`over` names the nearest dimension of the listed rows' chain: the dimension the table's rows lie in (tasks lie in a
project: `over: 'project'`; projects lie in an org: `over: 'org'`), a child table's parent (`task_comments`:
`over: 'task'`), or a top-level table's own dimension. The caller's grants on that dimension and on every dimension
containing it count; a grant held only below it does not.

- A farther dimension reaches fewer rows: `over: 'org'` on tasks ignores a grant held on one project, which answers
  403. With roles granted only in the org, both list the same rows today, so the difference shows only later.
- The dimension is part of the endpoint's requirement, and the approver's diff shows any change of a requirement as a
  widening. Choose it by this rule when you write the endpoint; do not change it to pass a test.
- `ctx.db.within` reaches every table whose chain holds the dimension, so `over: 'org'` also types tasks two levels
  down. The rule still names `project` for a list of tasks.
- It also reaches the dimension's own table: `over: 'project'` lists the projects the caller holds the action in, or in
  whose org it holds it. That is for a dimension's value source, which is `over` its own dimension and labels its
  values from those rows; a list of projects still names `org` by the rule.

### The caller's scopes: `ctx.within.values`

`ctx.within.values` is the list of values of the `over` dimension in which the caller holds the action, or `'all'`
for a global grant (an operator's or an auditor's role granted without a scope), which cannot be listed.
`ctx.within.containers` holds the grants on dimensions above it. `orgs` below answers "the orgs I work in", for a
picker of the org a new project goes into; an `'all'` caller types the org instead.

## Lists

- `list({ where, orderBy, limit, after })` answers `{ items, next }`: a keyset page of at most `limit` rows (50 by
  default, 500 at most). Pass `next` back as `after`; it is `null` on the last page. A cursor is signed and belongs
  to its table and its order: one that does not decode, was edited, or that another `orderBy` issued, answers 400
  `list_cursor`.
- `all({ where, orderBy })`, wherever `list` is but in a public procedure, answers every matching row as an array, in
  one statement, never a page. Past 10 000 rows it throws (`too_many_rows`) instead of truncating: use it for a set
  that stays bounded (a container's children, a code list), and `list` pages for one that grows without bound.
- `where` is AND of `[column, operator, value]`: `=`, `<>`, `<`, `<=`, `>`, `>=`, `in` and `not in` (a list),
  `like`, `ilike`, `not like`, `not ilike`, `contains`, and `is` and `is not` with `null` on a nullable column
  (`['processed_at', 'is', null]`). Optional filters are conditional spreads, each tuple
  `as const` (`list` in `SKILL.md`): `...(input.status === undefined ? [] : [['status', '=', input.status] as const])`.
  There is no OR: write that in `ctx.sql`. `count` and a queue table's `claim` (`references/jobs.md`) take the same `where`.
- `orderBy` is `[[column, 'asc' | 'desc']]`; the key is added last as the tiebreak.
- `count({ where })` answers a number. `aggregate({ groupBy, count, sum, min, max })` takes lists of column names
  and answers one row per group: the `groupBy` columns, `count` as a string (Postgres `bigint`), and `sum_<column>`,
  `min_<column>`, `max_<column>` per listed column. Over a `deals` table, `{ groupBy: ['stage'], count: true, sum:
  ['value'] }` answers `{ stage, count, sum_value }` per stage.
  `sum_<column>` is typed `string | number | null` for every column: at runtime text for an integer or `numeric`
  column, a number for a floating-point one. It is `null` when no row of the group has a value: over no rows (no
  `groupBy`), or a nullable column that is null in every row of the group. `min_`/`max_` are `null` the same way. A
  caller whose capability reaches no value gets no row at all (`[]`).
- Convert a sum with a checked conversion, never a bare `Number(…)`: past 2^53 − 1 a number rounds silently.
  `exactInteger` in `logic.ts` below takes what the type gives without `null` and refuses instead; a missing sum is
  a total of zero (`exactInteger(row.sum_value ?? 0)`). A count is far from that limit, so `Number(…)` is fine
  there. Or keep the sum a string in the output (`z.string().regex(/^-?[0-9]+$/)`).

## Business rules: `logic.ts`

```ts src/tasks/logic.ts
export const canClose = (status: 'open' | 'doing' | 'done'): boolean =>
	status === 'doing'

/** An aggregate's sum, text or a number; one past 2^53 - 1 is refused, never rounded. */
export const exactInteger = (sum: string | number): number => {
	const value = Number(sum)
	if (!Number.isSafeInteger(value)) {
		throw new RangeError('the total is beyond the safe integer range')
	}
	return value
}
```

`logic.ts` takes and answers plain values: no `ctx`, no handle, no row it was not given. Test it without a database.

## A slice of its own

```ts src/projects/endpoints.ts
import { fromPage } from '@fabrika/app'
import { z } from 'zod/v4'
import { app } from '../app-kit'
import { Cursor, Saved } from '../schemas'

const Project = z.strictObject({
	id: z.uuid(),
	name: z.string(),
	version: z.int(),
})
const ProjectPage = z.strictObject({
	items: z.array(Project),
	next: z.nullable(z.string()),
})
const ByOrg = z.strictObject({
	orgId: z.string().min(1).max(100),
	after: Cursor.optional(),
})
const NewProject = z.strictObject({
	orgId: z.string().min(1).max(100),
	name: z.string().min(1).max(200),
})

export const projects = app.group({ callers: ['human'] }, (r) => ({
	list: r.query({
		input: ByOrg,
		output: ProjectPage,
		access: { action: 'tasks.read', in: 'org', from: 'orgId' },
	})
		.handle(async ({ input, ctx }) =>
			fromPage(
				Project,
				await ctx.db.target.projects.list({
					orderBy: [['name', 'asc']],
					after: input.after,
				}),
			)
		),
	create: r.mutation({
		input: NewProject,
		output: Saved,
		access: { action: 'tasks.write', in: 'org', from: 'orgId' },
	})
		.handle(({ input, ctx }) =>
			ctx.db.target.projects.insert({ name: input.name })
		),
}))
```

A child table is reached through its parent's `on` endpoint. A table without `version` answers `{ id }`:

```ts src/comments/endpoints.ts
import { fromPage } from '@fabrika/app'
import { z } from 'zod/v4'
import { app } from '../app-kit'
import { Cursor } from '../schemas'

const Comment = z.strictObject({
	id: z.uuid(),
	body: z.string(),
	createdBy: z.string(),
	createdAt: z.iso.datetime(),
})
const CommentPage = z.strictObject({
	items: z.array(Comment),
	next: z.nullable(z.string()),
})
const ByTask = z.strictObject({ taskId: z.uuid(), after: Cursor.optional() })
const NewComment = z.strictObject({
	taskId: z.uuid(),
	body: z.string().min(1).max(2000),
})
const Added = z.strictObject({ id: z.uuid() })

export const comments = app.group({ callers: ['human'] }, (r) => ({
	list: r.query({
		input: ByTask,
		output: CommentPage,
		access: { action: 'tasks.read', on: 'task', from: 'taskId' },
	})
		.handle(async ({ input, ctx }) =>
			fromPage(
				Comment,
				await ctx.db.target.task_comments.list({
					orderBy: [['created_at', 'asc']],
					after: input.after,
				}),
			)
		),
	add: r.mutation({
		input: NewComment,
		output: Added,
		access: { action: 'tasks.write', on: 'task', from: 'taskId' },
	})
		.handle(({ input, ctx }) =>
			ctx.db.target.task_comments.insert({ body: input.body })
		),
}))
```

A reference table belongs to no scope, so a `{ member: true }` endpoint reads it. It has no `get`: look a row up by its
key with a `where`:

```ts src/priorities/endpoints.ts
import { fromPage, fromRow, NotFoundError } from '@fabrika/app'
import { z } from 'zod/v4'
import { app } from '../app-kit'

const Priority = z.strictObject({ code: z.string(), label: z.string() })
const PriorityPage = z.strictObject({
	items: z.array(Priority),
	next: z.nullable(z.string()),
})
const ByCode = z.strictObject({ code: z.string().min(1).max(20) })

export const priorities = app.group({ callers: ['human'] }, (r) => ({
	list: r.query({ output: PriorityPage, access: { member: true } })
		.handle(async ({ ctx }) =>
			fromPage(
				Priority,
				await ctx.db.reference.priorities.list({ orderBy: [['rank', 'asc']] }),
			)
		),
	get: r.query({ input: ByCode, output: Priority, access: { member: true } })
		.handle(async ({ input, ctx }) => {
			const page = await ctx.db.reference.priorities.list({
				where: [['code', '=', input.code]],
				limit: 1,
			})
			const row = page.items[0]
			if (row === undefined) throw new NotFoundError('no such priority')
			return fromRow(Priority, row)
		}),
}))
```

Mount every group in `fabrika.contract.ts`:
`api: c.rpc('/api', { projects, tasks, comments, reports, members, priorities })`. A procedure is served at
`POST /api/<group>.<endpoint>`, and answers `{ result: <output> }` (`references/errors.md`).

## Rows and outputs

- `fromRow(Schema, row)` turns snake_case columns into the schema's camelCase fields, a `Date` into ISO text, drops a
  column the schema does not declare, and parses the rest. `fromPage(Schema, page)` does it for every row of a
  `list` answer and keeps its `next`: the whole handler of a list is `fromPage(Item, await ….list({ … }))`.
- A row always reaches an output through `fromRow`: the answer drops every field the output does not declare, so a raw
  row returned as is loses its snake_case columns silently when the output's camelCase fields are optional.
- `RowOf<typeof tables, '<table>'>` (`@fabrika/db/tables`) is the row a table's read action reads, for a function that
  takes one: `const toTask = (row: RowOf<typeof tables, 'tasks'>) => fromRow(Task, row)`.

## Changing an output while pages are open

A page stays open across a deploy and reads the new release's answers with the contract it was built with.

- **One release:** a new output field. The typed client leaves out a field its contract does not declare, at any depth.
  The client is the page's own code: a page built with a framework version that does not do this yet refuses the field
  until it reloads, so release the framework upgrade before the first field you add this way. A mount with
  `compatibility: 'backward'` takes no change of an output, a new field included.
- **Two releases:** a new enum value, a new branch of a union, another type, a field that goes away. The open page
  refuses such an answer (`RpcError`, type `invalid-response`). First release the contract and the page that admit the
  new form (the value in the enum, the field `.optional()`), then the handler that answers it.
- An object that becomes a union is not refused where a branch keeps all its fields: the open page reads that branch as
  the old object and shows it as one. Say the new state in a new field, or answer it from a new procedure. If the output
  itself has to be a union, declare it in one release and answer the new branch in the second.
- Write a union of objects as `z.discriminatedUnion`. In a plain `z.union` a new field looks the same as a new branch, so
  the open page refuses the answer.
- The input stays strict on the server: a new input field is `.optional()` or has a `.default()`, and an open page
  still sends a field you remove, which is a 400.

## A repeated submission: `requestKey`

A dialog whose answer may get lost (a dropped connection, a retry) sends one key per submission:
`await api.tasks.create(input, { requestKey })`, with `requestKey` created when the user submits
(`crypto.randomUUID()`) and kept for every retry of that submission. The framework answers a repeat with the same key and
input from the receipt of the first commit, without running the handler again. So write the mutation as if it runs
once: no `request_id` column, no lookup of an earlier write, no replay branch, and no replay test of your own.

- The same key with another input or another procedure is a 409 `request_key_reused`: a new submission (the user
  changed a field or picked another file) gets a new key.
- A stored answer the current output schema would change is a 409 `request_replay_incompatible`: read the state again.
- Only a mutation that answers JSON takes a key; a query, a file or attachment answer, a `redirect()`, a public
  procedure and a `creates` procedure refuse it with a 400.
- A rule of the business that deduplicates (one closing per day, a counter the server derives) stays in the handler:
  the key only tells a retry from a new submission.

## Shared data access: `queries.ts`

A function of the slice's `queries.ts` takes the handle as a parameter typed with `DbHandle` and returns plain values.
It decides no authorization: the capability already bounds the handle. `queries.ts` exports only functions: a schema
that the contract also reads (`WorkloadRow`, an output) lives in `src/schemas.ts`, or the contract would load
`queries.ts` and refuse its functions (`literal`).

```ts src/reports/queries.ts
import type { DbHandle, SqlHandle } from '@fabrika/app/contract'
import type { Ref } from '@fabrika/app/implement'
import type { app } from '../app-kit'
import { WorkloadRow } from '../schemas'

export const statusCounts = async (
	within: DbHandle<typeof app, 'over', 'project', 'tasks.read'>,
) => {
	const rows = await within.tasks.aggregate({ groupBy: ['status'], count: true })
	const count = (status: 'open' | 'doing' | 'done') =>
		Number(rows.find((row) => row.status === status)?.count ?? 0)
	return { open: count('open'), doing: count('doing'), done: count('done') }
}

export const workloadRows = (
	sql: SqlHandle<typeof app, 'read'>,
	org: Ref<'org', 'tasks.read'>,
	status: string | null,
) =>
	sql(WorkloadRow)`
		select t.assignee,
			count(*) filter (where t.status <> 'done')::int as open,
			count(*) filter (where t.status <> 'done' and t.due_on < current_date)::int as overdue
		from tasks t
		where ${sql.scope(org, 'tasks', { alias: 't' })}
			and (${status}::text is null or t.status::text = ${status})
		group by t.assignee
		order by t.assignee`
```

`DbHandle<typeof app, 'on' | 'in', '<dimension>', '<action>', 'mutation'>` is `ctx.db.target` of that form;
`DbHandle<typeof app, 'over', …>` is `ctx.db.within`. `SqlHandle<typeof app, 'read'>` is `ctx.sql` (a `'write'` site's
`ctx.sql` is one too; `SqlHandle<typeof app, 'write'>` for a helper that writes), and the capability is the endpoint's
`ctx.target` (`Ref<'<dimension>', '<action>'>`) or `ctx.within` (`Within<…>`), both types of `@fabrika/app/implement`.
`sql.scope(capability, '<table>')` is checked against the app's tables as it is in the handler. The types do not see how
the caller holds the capability: a `'read'` helper called from a `'write'` site compiles, and is refused at run time
(`unenforceable`) when the read goes through a relation, a reveal, `readThrough`, a view's parent row or a `when`. Call
such a helper from a site that declares `sql: 'read'`.

## Raw SQL: `sql: 'read'`

Raw SQL is legitimate for a join, a report, an `OR` filter, or a bulk write. Declare it on the endpoint;
`ctx.sql` exists only there. It runs on Postgres and, on Cloudflare over the object's SQLite, on SQLite (the rules of
each are below).

```ts src/reports/endpoints.ts
import { attachment } from '@fabrika/app/contract'
import { z } from 'zod/v4'
import { app } from '../app-kit'
import { TaskStatus, WorkloadRow } from '../schemas'
import { statusCounts, workloadRows } from './queries'

const Workload = z.strictObject({
	orgId: z.string().min(1).max(100),
	status: TaskStatus.optional(),
})
const ByProject = z.strictObject({ projectId: z.uuid() })
const WorkloadReport = z.strictObject({ rows: z.array(WorkloadRow) })
const Counts = z.strictObject({ open: z.int(), doing: z.int(), done: z.int() })
const TaskExportRow = z.strictObject({
	title: z.string(),
	status: TaskStatus,
	assignee: z.nullable(z.string()),
	dueOn: z.nullable(z.string()),
})
const TaskExport = attachment({
	format: 'csv',
	filename: 'tasks.csv',
	row: TaskExportRow,
	maxBytes: 5_000_000,
})

export const reports = app.group({ callers: ['human'] }, (r) => ({
	workload: r.query({
		input: Workload,
		output: WorkloadReport,
		access: { action: 'tasks.read', in: 'org', from: 'orgId' },
		sql: 'read',
	})
		.handle(async ({ input, ctx }) => ({
			rows: await workloadRows(ctx.sql, ctx.target, input.status ?? null),
		})),
	counts: r.query({
		output: Counts,
		access: { action: 'tasks.read', over: 'project' },
	})
		.handle(({ ctx }) => statusCounts(ctx.db.within)),
	exportProject: r.mutation({
		input: ByProject,
		output: TaskExport,
		access: { action: 'tasks.read', in: 'project', from: 'projectId' },
		sql: 'read',
	})
		.handle(async ({ ctx }) => {
			const rows = await ctx.sql(TaskExportRow)`
				select t.title, t.status, t.assignee, t.due_on::text as due_on
				from tasks t
				where ${ctx.sql.scope(ctx.target, 'tasks', { alias: 't' })}
				order by t.title
				limit 10000`
			await ctx.db.target.project_exports.insert({ row_count: rows.length })
			return rows
		}),
}))
```

- Every `${…}` of a value is a bound parameter, never SQL text. The one exception is `${ctx.sql.scope(…)}`: it is SQL
  (the predicate) around its own bound values, and it may have no value at all (`(true)`, `(false)`). Put no
  interpolation inside quotes, a quoted name, a dollar body or a comment: the tag refuses it.
- **Scope every scoped table the statement reads with `${ctx.sql.scope(capability, '<table>', { alias: '<alias>' })}`.**
  `ctx.sql` has no scope predicate of its own. The fragment is the capability's whole predicate on that table: for a
  `Ref` the object's column and every link of its chain, so a project moved to another org is out; for a `Within` its
  values, each container grant on its own column, every row for a global grant and none for an empty one. On a
  `sql: 'read'` site it also renders access held through a relation, a reveal, `readThrough`, a view's parent row or
  under a `when`, over the rows `ctx.db` lists; a `sql: 'write'` site is refused such a read, so read those rows through
  `ctx.db` there. The capability is the access form's: `ctx.target` for `on` and `in`, `ctx.within` for `over`; a job passes the `Ref` or
  `Within` it minted to `tx.sql.scope`. A table the capability does not reach is a type error at the table name; so is
  an application table read under an action that only writes it. A
  reference table is shared by every scope and needs no fragment, and no statement writes it. An application table
  needs none either (the intake job of `references/public-intake.md`).
- **A fragment states what it scopes.** `use` is `'read'` by default; the table an `update` or `delete` writes takes
  `{ use: 'update' }` or `{ use: 'delete' }`, which needs the table's own update or delete action
  (`ctx.within('tasks.write', 'project')` for `update tasks`) on a `'write'` site, so a read action never scopes a
  write. A column's own write action (`columns: { assignee: { write: 'tasks.assign' } }`) is enough for `use: 'update'`
  too; set only the columns it writes. `insert … on conflict do update … where ${…}` scopes the inserted table with
  `use: 'update'`. Each block takes its own fragment: a CTE that updates and a statement that deletes take one
  capability each, and another occurrence of the written table (a subquery, `from tasks other`) reads under its own
  alias. A refused fragment fails the call before anything is sent.
- **A fragment is a conjunct.** Put it alone, joined by AND, at the top level of a WHERE or JOIN … ON clause whose top
  level holds no OR: `where (<the whole filter>) and ${…}`, `join projects p on p.id = t.project_id and ${…}`. The tag
  does not read where it stands, which relation it filters or which columns a `set` assigns: the approver does, and a
  fragment under an `or` widens the statement to every row. Never scope by hand with `ctx.target.value` alone: it drops
  the chain.
- Rows are parsed like `fromRow` (snake_case to camelCase), then by the schema. Postgres sends `bigint` and `numeric`
  as text: cast a count (`count(*)::int`), and a sum to the type its output declares (`::int` for an integer sum that
  fits, `::float8` for a fractional one), or keep it a string. A sum over no rows is `null`: `coalesce(sum(…), 0)`.
- An optional filter is `(${value}::text is null or <column> = ${value})`.
- One statement: `select`, `with`, `values`, plus `insert`, `update` and `delete` on a `'write'` site (a mutation, a
  job or a webhook). Refused before anything is sent: DDL, `SET`, `COPY`, transaction control, and any `fabrika_*`
  name. On Postgres also another schema, any `pg_*` name, and calls outside the reviewed built-ins; a function your migrations declare is refused too: call it from a view. On SQLite also any `sqlite_*`
  name, `PRAGMA`, `ATTACH`, and a parameter you write yourself (`?`, `:x`, `@x`, `$x`): interpolate every value.
- On SQLite write SQLite: `count(*)` is already an integer, there is no `::` cast (`cast(x as text)`), and a list value
  binds as JSON (`t.status in (select value from json_each(${list}))`).
- A query runs in a read-only transaction; a mutation's `ctx.sql` runs in the same transaction as its handles. A
  `'read'` statement writes nothing, even in a mutation: one that tries fails the call.

## A file download: `attachment`

`output: attachment({ format: 'csv', filename, row, maxBytes, maxRows? })` (`@fabrika/app/contract`) makes the endpoint
answer a file: the handler returns the rows (an array of `row`), and the framework writes the CSV. `exportProject`
above is one. `format: 'xlsx'` writes a spreadsheet instead, from the same rows.

- `row` is a `z.strictObject` of scalar fields (string, number, boolean, enum, literal; nullable or optional); its
  field names are the header line, in their order. `filename` is fixed (`[A-Za-z0-9._-]`, ending in `.csv`, or
  `.xlsx` for an XLSX).
- The framework writes RFC 4180 CSV in UTF-8 with a byte order mark, and puts `'` before every text cell a spreadsheet
  would run as a formula (one that starts with `=`, `+`, `-`, `@`, a tab or a line break, also after spaces). Never
  write CSV by hand.
- An XLSX has one sheet with typed cells: a number cell, a boolean cell, and a date cell for a string column whose
  schema is `z.iso.date()` or `z.iso.datetime()` (shown in UTC); every other value is text, which no spreadsheet runs
  as a formula, so it keeps its `=`. Its parts take about 3.5 KB beyond the cells: declare `maxBytes` above that.
  Never write an XLSX by hand or add a library for it.
- `maxBytes` (at most 16 MiB) and `maxRows` (10 000 unless declared, at most 100 000) bound the file; a cell holds at
  most 32 767 characters. Past a limit the call fails with a 500 and sends no file. Bound the rows in the query too.
- **An audited export is a mutation** that writes its log row through `ctx.db` and returns the rows: `exportProject`
  inserts a `project_exports` row (who, when, how many rows) in the invocation's one transaction. The file is encoded
  before the transaction commits, so a file over its limit keeps no log row, and no file leaves without its row. The
  log table lies in the scope the export reads (a child of `projects`), so the export's own capability writes it. An
  export of every record is an `app` mutation that writes an application table instead (`app: true` above).
- A mutation may declare `sql: 'read'`: its statements only read, and its handles still write.
- The SPA calls `download(api.reports.exportProject, { projectId })` from `@fabrika/app/client`: it saves the file and
  answers it as a `File`. `api.reports.exportProject` is not a function. A refusal is an `RpcError`.
- A page that does something else with the file than save it (packs several exports into one ZIP, shows a preview)
  calls `fetchFile(api.reports.exportProject, { projectId })` from `@fabrika/app/client` instead (a screen, through
  `useFetchFile` of `@fabrika/app/react`): the same call and the same `File`, and the browser saves nothing. Pass it on
  as the `Blob` it is or read a large one through `stream()`; `arrayBuffer()` copies the whole file into memory. Its
  `save()` still offers it.
- An export (`app.export`) answers JSON only; an `attachment()` is for an RPC or a link procedure.

## Rows outside the capability: `unscoped`

`unscoped: { tasks: 'read' }` gives `ctx.db.unscoped.tasks` with no scope predicate (every org), still guarded and in
the invocation's transaction. `'write'` (a mutation, a job, a webhook) also inserts, updates and removes; an insert
then names the chain columns itself. Use it for an operator's cross-scope view, never to dodge a capability the caller
should hold.

## Admission and limits

Every procedure takes `admission` (who may send it, how often) and `limits` (how large, how long):

| Option                              | Credentialed and link procedures                                                                       | Public procedures (`references/public-intake.md`)                                                                     |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| `admission.rate` (calls per minute) | `perCaller`, `perEndpoint`; none by default                                                            | `perClient`, `perEndpoint`, `bytesPerHour`; a mutation 10 and 100                                                     |
| `admission.origins`                 | `'same-origin'` (default) or `'listed'`                                                                | `'same-origin'`, `'listed'` or `'any'`                                                                                |
| `admission.challenge`               | none                                                                                                   | `{ provider: 'altcha', secret, action?, cost?, maxAgeMs? }`, or `{ provider: 'turnstile', secret, siteKey, action? }` |
| `limits.maxBytes`                   | 64 KiB, at most 1 MiB; with file fields 64 KiB plus each file at its kind's `maxBytes`, at most 48 MiB | the same                                                                                                              |
| `limits.timeoutMs`                  | 10 s, at most 60 s; at most 25 s on Cloudflare                                                         | the same                                                                                                              |

- A declared `rate` merges into the default; `null` turns one bucket off. Past a bucket the answer is 429.
- Every bucket is charged before the body is read and stays charged whatever the handler does. A bucket is a database
  write per call, so a query declares one only where it needs one.
- The body must arrive within `max(30 s, maxBytes at 16 KiB/s)`: a stalled body is 408. The handler's time starts
  after the last byte, so a slow upload still commits.
- The approver sees every effective value. A higher bucket, a dropped challenge or a longer time limit widens.
- An `altcha` challenge adds the framework's own `GET /__fabrika/challenge/<action>`, which issues it from the
  procedure's origins under buckets of its own (30 per client and 600 in all, at least twice the procedure's). The approver sees that endpoint too.

## Another origin: `admission.origins: 'listed'`

A page on another site (a partner's page, a separate marketing site, another application in the browser) calls an RPC
procedure only when it declares `admission: { origins: 'listed' }`, and an operator lists that page's origin for the
environment in Control (`--cross-origin=https://partner.example` on `fabrika control apps environments put`). Both
halves are needed: the contract says which procedures, the environment says from where, so staging and production can
list different pages. The approver sees the change like any other access change.

- **A key, never a session.** The page sends `Authorization: Bearer px_…` (a machine key, or a person's own key). A
  person's session is never read for a request from a listed origin: the answer is 401 without a login bounce.
- **The proxy answers CORS, the handler never does.** The proxy answers the preflight and sets
  `Access-Control-Allow-Origin` on the answer; it deletes every `Access-Control-*` header a handler sets.
- **Only RPC procedures.** A link procedure, an export, an SPA and a webhook have no other origin. A public procedure
  may also declare `'any'` (`references/public-intake.md`).
- **Test it** with `testKit(app, { crossOrigins: ['https://partner.example'] })` and a request carrying that `Origin`.

## A step only a signed-in person takes: `session: 'live'`

`callers: ['human']` admits a person's own `px_` key too, so a script may call the procedure as that person. For a step a
person decides at a browser (sending in their name, approving a price, giving someone access), write `session: 'live'`
beside `input` and `access`. A key then gets 403 `session_required`, and so does a session asserted at a terminal.

- **Only in a group with `callers: ['human']`.** Not on a public, link or export procedure, and not with
  `admission: { origins: 'listed' }`. An agent or a machine that needs the same work gets a procedure of its own.
- **`ctx.session.id`** names the session, in these handlers only. It is the same for as long as that session lives and
  another one on every device: store it with a one-time value, and show the value only when the asking request has the
  same id. On a mismatch answer `NotFoundError` and let the page offer the step again. It is not a credential, but the
  page has no use for it, so leave it out of the output.
- It is no permission: the access form still decides. It is no proof that a person sits there: an agent that drives a
  signed-in browser passes. Do not promise more in the UI.
- **Test it** with the kit's default caller, who is signed in, and with `testCaller(grants, { via: 'key' })`, who is
  refused. The leak sweep (`references/tests.md`) asks every such procedure with a key by itself.

## Sign a person out on every device: `signsOut`

For "sign out everywhere" after a lost phone, and for the person who leaves. IAM ends every session the person has, in every
application, the agents working for them and the sign-in mails already sent. Their own API keys stay, and so do their
password and their login at the identity provider: tell a person who lost a phone to sign it out there and in their mail too.

Declare it on a mutation, `r.mutation({ session: 'live', signsOut: 'self', output, access })`. The handler calls
`const started = await ctx.signOuts.start()`, stores `started.requestId` with `started.state`, and answers.

- **`'self'`** ends the caller's sessions, this one included. **`'members'`** ends another person's:
  `ctx.signOuts.start({ principalId })`, under the action the vocabulary names in
  `members: { manage, list, signOut: 'people.manage' }`, with `app: true`. A person without a role of the application is 404.
  Never offer `'members'` for another purpose than taking a device or access away; the approver sees it for closer review.
- **IAM may not answer.** `start` waits two seconds and answers `pending`; that is no error, and the mutation commits. Store
  the `requestId` and tell the person it is under way. A cron job with `signsOut: 'finish'` finishes it
  (`references/jobs.md`); the contract does not build without one.
- **Return, do not throw, after `start`.** A handler that fails later rolls its rows back, not the sign-out.
- After a `'self'` sign-out the page's next call is 401: show a goodbye, not an error.
- To take access away, revoke the role too (`ctx.members`, or IAM's console). A person who is only signed out signs in again.
  Sign out first, and remove their last role of the application only once the request is `confirmed`, after `start` or in the
  job: IAM signs out only somebody who holds a role when it decides, so a request still `pending` then ends as
  `not_a_member` and the person stays signed in elsewhere.

## The HTTP shape: `http`

A procedure is `POST <prefix>/<group>.<procedure>` with a JSON body by default. `http: { method?, query?, body?,
cache?, path? }` changes the wire, never what the handler does:

- `method: 'GET'` on a query reads its input from flat scalar URL parameters (a number as written, `true`/`false`,
  `null`; a name twice is refused). A query whose output is a file is `GET` by default. A session mutation is never
  `GET`.
- `query: z.strictObject({ … })` on a `POST` reads a flat schema from the URL beside the body; the handler gets it as
  `query`, beside `input`.
- `body: 'urlencoded'` takes a native `<form>` post of flat scalar fields. A file field makes the body multipart by
  itself: its JSON input part first, then the files.
- `cache: { maxAgeSeconds }` or `cache: 'immutable'` on a public `GET` query lets a browser or a CDN reuse a
  successful answer (`Cache-Control: public, …`). Every other answer is `no-store`. `'immutable'` needs an input that
  names a value that never changes (a file id), so a new value changes the URL.
- `path: '/register'` on a public procedure serves it at that literal path instead, for a caller you do not ship: a
  page on another origin, or a URL published elsewhere (a 0.5 form's). It lies outside every mount's prefix (the root
  SPA's excepted) and under no `/__fabrika`; the endpoint id and the typed client's call stay the same. Any other
  procedure takes no `path`: its caller is your own page, through the typed client.
- `api.<group>.<procedure>.url(input)` is the URL of a `GET` procedure for a same-origin page.

**A redirect.** `output: redirect({ origins? })` (`@fabrika/app/contract`): the handler returns `{ to }`, and the
framework answers 303 after a `POST` and 302 after a `GET`. A target is a path of the application's own origin, a URL
of an origin `origins` lists, or a URL a verified signed token of this request carries; anything else is a 500 and a
log line, never an open redirect. A native form then posts, redirects and loads the next page. The typed client gets
`{ to }` instead and decides whether to navigate.

## Signed tokens: `signs` and `signedToken`

A token is a signed, single-purpose value in a URL: an unsubscribe link, a tracked click, the link that manages one
booking. It is no credential and opens no mount. Declare each purpose once, in the kit:

```text
export const app = defineApp(vocabulary, tables, {
	tokens: { unsubscribe: token(Recipient, { maxDays: 400 }) },
})
```

- `token(Claims, { maxDays })` (`@fabrika/app/contract`): the claims are a strict object, `maxDays` the longest
  lifetime.
- A site that issues tokens declares `signs: ['<purpose>']` and calls
  `ctx.tokens.sign('<purpose>', claims, { days })`, `days` at most `maxDays`. An RPC procedure, a job and a webhook
  sign; an export and a link procedure never do.
- `signedToken('<purpose>')` is a top-level field of an input or of `http.query`. The framework verifies it as it
  parses the input (a bad or expired token is 400), and the handler gets the typed claims.
- A public mutation whose input holds a required `signedToken` may be `http: { method: 'GET' }` and answer
  `redirect()` or a schema. The approver reads "changes state on GET; link scanners may trigger it". A page that
  needs certainty keeps a `POST` behind a button.
- A public procedure updates or removes a row only by an id a verified token of its request carries, with
  `expectVersion`.
- Single use and revocation are your state (a row the token names). The keys are the platform's: Control generates
  and rotates them, and an old key verifies until its last token expires.

## Outside calls: `egress`

A credentialed procedure, a webhook or a job that calls an outside HTTPS API declares its origins:
`egress: ['https://api.example.com']`, exact origins, no path, at most 16. `fetch` to any other origin is refused
while the site runs (`capability_refused: undeclared_egress`). A public, link or export procedure declares none. The
checker's `cross-app-fetch` accepts an absolute URL only under an origin some site declares. The approver sees every
origin. The guard stops mistakes; it is no sandbox.

A provider with one host per customer is one pattern: `egress: ['https://*.tenants.example.com']` reaches
`https://acme.tenants.example.com`, exactly one label in front of the domain, over `https` on the default port
(`https://*.tenants.example.com:8443` for another). It does not reach `a.b.tenants.example.com`,
`tenants.example.com` or `evil-tenants.example.com`. Write it in lower case and punycode, without a trailing dot; the
build names the spelling it wants. It refuses `http`, a second wildcard, and a wildcard on a public suffix (`*.com`,
`*.co.uk`). The checker accepts ``fetch(`https://${tenant}.tenants.example.com/v1`)`` under it. The approver reads a
pattern as every host under that domain, so prefer exact origins when there are a few.

On Cloudflare a procedure waits for its outside call inside the object's transaction, so the whole environment waits
with it (`SKILL.md`). A mutation records a row and kicks a job, which declares the `egress` and calls outside
`ctx.transaction` (`references/jobs.md`).

A cron job that calls hosts nobody knows when the contract is written (the websites its operators enter: a crawler, an
auditor, a link checker) declares `egress: 'public'` instead of a list (`references/jobs.md`). Only a cron job may: a
procedure, a mutation and a webhook name their origins. Never keep `fetch` from before boot or open sockets to get past
the list; that is hidden reach.

A partner that requires a client certificate (mutual TLS) gets one declared beside the origin, never passed to `fetch`:

```text
egress: ['https://api.partner.example'],
clientCertificates: {
	'https://api.partner.example': { cert: 'PARTNER_TLS_CERT', key: 'PARTNER_TLS_KEY', passphrase: 'PARTNER_TLS_PASSPHRASE', ca: 'PARTNER_TLS_CA' },
},
```

Each value is the name of an application variable (set it as a secret of the environment), never the PEM itself;
`passphrase` (an encrypted key) and `ca` (the partner's own CA, in place of the default roots) are optional. Name the key
and the passphrase so they read as secrets (`…_KEY`, `…_PASSPHRASE`): reports and logs scrub a variable by its name.
The handler calls `fetch('https://api.partner.example/…')` as usual and the framework presents the certificate on every
request to that origin, and to no other (a redirect elsewhere goes without it), always checking the partner's
certificate. A `fetch` that passes its own `tls`, `proxy` or `unix` is refused (`capability_refused: refused_transport`).
The application does not boot when a named variable is missing or is not PEM, nor on Cloudflare, whose Worker `fetch`
presents no client certificate. The approver sees the certificate as its own line beside the origin.

## Links to your own procedures: `ctx.url`

`ctx.url('<endpoint id>', { input?, query? })` builds an absolute URL of one of the application's own procedures, on
every site: the environment's public origin, the procedure's path, and the parameters its HTTP shape reads from the
URL (the input of a `GET`, the `query` of a `POST`). The endpoint id is `<mount>.<group>.<procedure>`
(`'api.mail.unsubscribe'`). The checker's `url-endpoint` refuses a literal id that names no procedure. Never build an
origin from a variable of your own.

## A promise to integrations: `compatibility`

An integration calls RPC procedures with a service key (caller `machine`). Promise it a stable API with
`c.rpc('/api/v1', groups, { compatibility: 'backward' })`: Control then refuses a deploy that removes a procedure,
narrows its input, changes its output, its HTTP shape, its file answer or its access. A breaking change is a new mount
(`/api/v2`) beside the old one. The default is `'unchecked'`.

## Members

`ctx.members` of an endpoint `on` or `in` a dimension reads the members of the nearest dimension, its own or one
containing it, that declares `members`: a task endpoint reads its org's. A dimension with no such container has none.

- Every such endpoint: `ctx.members.get(principalId)` answers `{ principalId, label, disabled }` when that principal
  is a member of the value the object lies in, and `null` otherwise (another org's member, an unknown id). IAM checks
  the endpoint's own action on the org itself, so `tasks.assign` validates the person it assigns without a second
  action; a caller who holds the action only on a project is refused (403). Use it for every picked person: store
  `member.principalId` and `member.label`, never a label from the input.
- `disabled` is a person an operator disabled in IAM: still a member, but unable to sign in. Refuse to assign one
  (`assign` in `SKILL.md`), and leave them out of a picker.
- The approver sees each endpoint that can read a directory ("can look up one member of `org`"): the first one of an
  action and its callers widens; another endpoint of the same action and callers is shown as unchanged.
- With the directory's `members.list` action (`tasks.read` here) also `ctx.members.list()`, answering
  `{ principalId, label, roles, disabled }` per member, for an assignee picker. IAM checks that action on the org
  itself too.
- `label` is `null` unless the caller also holds `members.manage` there, or the dimension opts in with
  `directory: 'labels'`, which widens like any other access change: then every endpoint below it reads labels too.
- Under `directory: 'labels'` IAM answers every member's label, so `label` is a `string` in `get` and `list()` of every
  endpoint below it (an IAM answer without one is a 500). Elsewhere it is `string | null`: store it in a nullable column
  or output, never with `!` or a cast.
- With the dimension's own `members.manage` action: `list(ref)`, `assign(ref, { email } | { principalId }, role)` and
  `revoke(ref, …)`, one change per request. `list(ref)` adds each member's `email` and `lastSignInAt` (unix seconds of
  its last sign-in to this application, `null` for one that never signed in) and the open `invitations`: show a person
  as invited, active or disabled from these, never from a column of your own.
- An application whose roles are global grants (staff, no dimension with members) declares its own people in the
  vocabulary: `members: { manage: 'people.manage', list: 'people.list' }`, plus `directory: 'labels'` to name them.
  An `app: true` endpoint of `people.list` reads `ctx.members.list({ after })`: everyone holding a role of the
  application, `{ principalId, label, email, lastSignInAt, roles: [{ role, scope }], disabled, affiliation }`, 100 a page
  with `next`. Name the author of a stored change from it, never from a copied label. A holder of `people.manage`
  grants the roles in IAM's console; build no role management of your own (`references/public-intake.md`).
- A partner company's people: a role with `external: true` whose `assignableBy` names an app-wide staff role.
  `assign(ref, { email }, 'partner', { recipientName: contact.name, label: company.name, message })` mails the invitation
  with the company's name (≤ 200 characters, one line) and a note (≤ 1000 characters); `recipientName` (≤ 100 characters,
  one line) is whom the page behind the link greets, and is kept with the invitation only. A new address enters with one
  button where the installation signs external people in by mail, else it chooses its password there, and lands in the
  application either way. `{ locale: 'uk' }` (a `Locale` of `@fabrika/app/implement`: `'en'`, `'cs'` or `'uk'`) is the
  invited person's own language when the application knows it, for example from the inviter's form or the person's
  record: IAM writes the invitation and the pages its link opens in it and keeps it as the person's, so their later
  password mail and pages speak it too, and a browser they signed in with keeps it on IAM's sign-in page. Without it the
  person keeps the language they have, else the application's `locale`. `{ resend: true }` sends an open invitation again with a new link and 7 days;
  `revoke(ref, { invitationId })` cancels one; `revoke(ref, { principalId })` removes a person, whose access ends
  within the 300 s token lifetime. An address the organization names is refused (409 `internal_mailbox`). A company's
  deactivation is the application's own flag: check it where the endpoint loads the company row.
- Name a picked person's field by its role (`assignee`, `newOwner`), not `ownerId` or `userId`: the checker reads
  those as the caller's own identity (`client-identity`).

```ts src/members/endpoints.ts
import { z } from 'zod/v4'
import { app } from '../app-kit'
import { OrgInput } from '../schemas'

const Member = z.strictObject({
	principalId: z.string(),
	label: z.nullable(z.string()),
})
const Members = z.strictObject({ items: z.array(Member) })
const MyOrgs = z.strictObject({ all: z.boolean(), orgs: z.array(z.string()) })
const Invite = z.strictObject({
	orgId: z.string().min(1).max(100),
	email: z.email(),
	role: z.enum(['owner', 'member']),
})
const Invited = z.strictObject({ invitationId: z.string() })
const Remove = z.strictObject({
	orgId: z.string().min(1).max(100),
	principalId: z.string(),
})
const Removed = z.strictObject({ ok: z.boolean() })

export const members = app.group({ callers: ['human'] }, (r) => ({
	list: r.query({
		input: OrgInput,
		output: Members,
		access: { action: 'tasks.read', in: 'org', from: 'orgId' },
	})
		.handle(async ({ ctx }) => ({
			items: (await ctx.members.list())
				.filter((member) => !member.disabled)
				.map((member) => ({
					principalId: member.principalId,
					label: member.label,
				})),
		})),
	orgs: r.query({
		output: MyOrgs,
		access: { action: 'tasks.read', over: 'org' },
	})
		.handle(({ ctx }) =>
			ctx.within.values === 'all'
				? { all: true, orgs: [] }
				: { all: false, orgs: [...ctx.within.values].sort() }
		),
	invite: r.mutation({
		input: Invite,
		output: Invited,
		access: { action: 'members.manage', in: 'org', from: 'orgId' },
	})
		.handle(async ({ input, ctx }) => {
			const result = await ctx.members.assign(
				ctx.target,
				{ email: input.email },
				input.role,
			)
			return {
				invitationId: 'invited' in result
					? result.invited.invitationId
					: result.assigned.principalId,
			}
		}),
	remove: r.mutation({
		input: Remove,
		output: Removed,
		access: { action: 'members.manage', in: 'org', from: 'orgId' },
	})
		.handle(async ({ input, ctx }) => {
			await ctx.members.revoke(ctx.target, { principalId: input.principalId })
			return { ok: true }
		}),
}))
```

IAM answers the directory. A lookup only reads, so it may come before the write that needs its answer (`assign` in
`SKILL.md`); do every other data work first.
