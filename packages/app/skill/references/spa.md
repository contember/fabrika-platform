# references/spa.md — the SPA: React, the hooks over the typed client, and the component kit

The SPA of the paved road is React. `@fabrika/app/react` runs the typed client's calls and caches their answers;
`@fabrika/ui` holds the screens' components, a router and one theme stylesheet. Build every screen from them. Never
write a DOM element builder, a router, a cache or a component set of your own: when the kit lacks a piece, compose it
from the kit's components and the theme's tokens in the application's own stylesheet. `app-setup.md` shows the
dependencies, `tsconfig.json` (`"jsx": "react-jsx"`) and `build-web.ts`.

| Module                       | Holds                                                                                                                                                                                                                  |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@fabrika/app/client`        | `createClient(contract, 'api')`: one function per procedure, its answer parsed by the output schema                                                                                                                    |
| `@fabrika/app/client`        | `createGroupClient(groupMount<typeof contract>()('api', { app, prefix }), { tasks })`: some groups; not for the hooks                                                                                                  |
| `@fabrika/app/client`        | `connectLive({ spa, refresh, wipe, drop })`: a page's live updates over a store of its own; the hooks need no call (`realtime` below)                                                                                  |
| `@fabrika/app/client`        | `roomOf<typeof contract>()('task')`: a room for `usePresence`; `joinRoom`, `watchOnline` without React (`rooms` below)                                                                                                 |
| `@fabrika/app/react`         | `FabrikaProvider`, `useQuery`, `useInfiniteQuery`, `useMutation`, `useAction`, `useDownload`, `useFetchFile`, `useInvalidate`, `skip`, `useCaller`, `Can`, `useLiveStatus`, `usePresence`, `useOnline`, `FabrikaError` |
| `@fabrika/app/react/testing` | `installDom`, `type`, `controlByLabel`, `waitForText`: a screen test's DOM and typing                                                                                                                                  |
| `@fabrika/ui`                | the components below, `createRouter`, and `@fabrika/ui/styles.css`                                                                                                                                                     |
| `@fabrika/ui/challenge`      | `Challenge`: the ALTCHA widget of a public procedure's challenge, at `challengeUrl(api.<procedure>)`; needs the `altcha` package (`public-intake.md`)                                                                  |

## The provider and the routes

```ts web/routes.ts
import { createRouter } from '@fabrika/ui'

export const { Router, Link, href, navigate, useRoute } = createRouter({
	mine: '/',
	project: '/orgs/:orgId/projects/:projectId',
	task: '/tasks/:id',
})
```

```tsx web/start.tsx
import '@fabrika/ui/styles.css'
import './app.css'
import { FabrikaProvider, useCaller } from '@fabrika/app/react'
import { AppShell, EmptyState, ToastProvider } from '@fabrika/ui'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { api } from './api'
import { MyTasks } from './mine'
import { ProjectTasks } from './project'
import { href, Router, useRoute } from './routes'
import { TaskView } from './task'

function Screen() {
	const route = useRoute()
	switch (route?.name) {
		case 'mine':
			return <MyTasks />
		case 'project':
			return (
				<ProjectTasks
					orgId={route.params.orgId}
					projectId={route.params.projectId}
				/>
			)
		case 'task':
			return <TaskView key={route.params.id} id={route.params.id} />
		case undefined:
			return (
				<EmptyState title="Nothing here" text="This address names no screen." />
			)
	}
}

// The kit ships no icons: an item's `icon` is the application's own inline SVG, drawn in currentColor.
const tasksIcon = (
	<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
		<path d="M2.5 2.5h11v11h-11zM5.5 8l2 2 3-4" />
	</svg>
)

function Shell() {
	const route = useRoute()
	const caller = useCaller()
	return (
		<AppShell
			brand="Tasks"
			nav={[{
				label: 'My tasks',
				href: href('mine'),
				active: route?.name === 'mine',
				icon: tasksIcon,
			}]}
			user={caller?.label ?? caller?.email}
		>
			<Screen />
		</AppShell>
	)
}

const root = document.getElementById('root')
if (root !== null) {
	createRoot(root).render(
		<StrictMode>
			<FabrikaProvider clients={[api]}>
				<ToastProvider>
					<Router>
						<Shell />
					</Router>
				</ToastProvider>
			</FabrikaProvider>
		</StrictMode>,
	)
}
```

- `FabrikaProvider` holds the clients of the mounts the page calls. A hook takes a procedure of a client
  (`api.tasks.get`) as the typed name of the call and runs it on the provider's client of that mount; a test hands the
  provider a client over the test kit instead (below). An SPA mounted under a prefix passes it: `spa="/app"`. Its bare
  prefix (`/app`) redirects to `/app/`, so a link may name either. It also reports the page's uncaught errors to
  Operations (`reportErrors={false}` turns that off); never add an error-reporting SDK.
- `createRouter` answers typed paths: `href('task', { id })`, `navigate('project', { orgId, projectId })`, `<Link
  to="task" params={{ id }}>`, and `useRoute()`, the match or `null`. `<Router>` makes every plain `<a href>` under the
  SPA navigate without a reload: the kit's components render links that way. Pass `{ base: '/app' }` for a prefix.
- `ToastProvider` once at the root; `useToast().show({ tone: 'success', message })` anywhere below it.

## Reading: useQuery and useInfiniteQuery

```ts web/api.ts
import { createClient } from '@fabrika/app/client'
import type { PageAnswer, ProcedureResult } from '@fabrika/app/react'
import { contract } from '../fabrika.contract'

export const api = createClient(contract, 'api', { bounceOnAuth: true })

type ItemOf<P> = P extends PageAnswer<infer Item> ? Item : never

export type Task = ProcedureResult<typeof api.tasks.get>
export type Comment = ItemOf<ProcedureResult<typeof api.comments.list>>
```

```tsx web/mine.tsx
import { Can, useInfiniteQuery, useMutation } from '@fabrika/app/react'
import {
	Button,
	type Column,
	DataTable,
	PageHeader,
	StatusPill,
	Tabs,
	useSelection,
	useToast,
} from '@fabrika/ui'
import { useState } from 'react'
import { api, type Task } from './api'
import { Link } from './routes'

type Tab = 'open' | 'doing'

const columns: readonly Column<Task>[] = [
	{
		key: 'title',
		header: 'Task',
		grow: true,
		rowLink: true,
		cell: (task) => <Link to="task" params={{ id: task.id }}>{task.title}</Link>,
		secondary: (task) => task.assigneeLabel,
	},
	{ key: 'due', header: 'Due', cell: (task) => task.dueOn ?? '' },
	{
		key: 'status',
		header: 'Status',
		cell: (task) => (
			<StatusPill
				tone={task.overdue
					? 'danger'
					: task.status === 'doing'
					? 'info'
					: 'neutral'}
			>
				{task.status}
			</StatusPill>
		),
	},
]

export function MyTasks() {
	const mine = useInfiniteQuery(api.tasks.mine, {})
	const start = useMutation(api.tasks.start)
	const toast = useToast()
	const selection = useSelection()
	const [tab, setTab] = useState<Tab>('open')
	const shown = mine.items.filter((task) => task.status === tab)
	const startAll = async (ids: readonly string[]) => {
		for (const task of shown.filter((candidate) => ids.includes(candidate.id))) {
			const outcome = await start.mutate({
				id: task.id,
				expectVersion: task.version,
			})
			if (!outcome.ok) {
				toast.show({ tone: 'danger', message: outcome.error.message })
			}
		}
		selection.clear()
	}
	return (
		<>
			<PageHeader
				title="My tasks"
				lead="Open tasks assigned to you, soonest first."
			/>
			<Tabs
				label="Task status"
				items={[
					{
						key: 'open',
						label: 'Open',
						count: mine.items.filter((task) => task.status === 'open').length,
					},
					{
						key: 'doing',
						label: 'In progress',
						count: mine.items.filter((task) => task.status === 'doing').length,
					},
				]}
				active={tab}
				onChange={setTab}
			/>
			<DataTable
				caption="My tasks"
				columns={columns}
				rows={shown}
				rowKey={(task) => task.id}
				status={mine.status === 'error'
					? 'error'
					: mine.status === 'success'
					? 'ready'
					: 'loading'}
				error={mine.error?.message}
				onRetry={() => void mine.retry()}
				empty="Nothing assigned to you."
				loadMore={{
					hasMore: mine.hasMore,
					loading: mine.loadingMore,
					onLoadMore: () => void mine.loadMore(),
				}}
				selection={tab === 'open' ? selection : undefined}
				selectRowLabel={(task) => `Select ${task.title}`}
				selectionActions={(ids) => (
					<Can action="tasks.write">
						<Button
							size="sm"
							variant="primary"
							loading={start.pending}
							onClick={() => void startAll(ids)}
						>
							Start
						</Button>
					</Can>
				)}
			/>
		</>
	)
}
```

- `useQuery(api.tasks.get, { id })` answers `{ status, data, error, fetching, refetch }`: `status` is `'loading'`,
  `'success'` (then `data` is the parsed answer, typed by the contract), `'error'` (then `error` is a `FabrikaError`)
  or `'idle'`. Read `data` only after checking `status`; the compiler insists. A procedure without input takes none:
  `useQuery(api.members.orgs)`.
- Pass `skip` as the input while a value it needs is not known yet: `useQuery(api.members.list, project ? { orgId } :
  skip)` sends nothing until then.
- Every view of one call with one input shares one request and one cached answer.
- `useInfiniteQuery(procedure, input)` is for a list that answers `{ items, next }` and takes `after`: `items` are the
  loaded pages, `hasMore` and `loadMore()` the next page. `{ pages: 'all' }` reads every page at once, for a picker's
  options; use it for small lists only.
- An offset list that answers `{ items, total }` and takes `limit` and `offset` is `useQuery` with `{ keepPrevious:
  true }`: while the answer of a new `limit` or `offset` loads, `data` stays the previous answer (`status: 'success'`,
  `fetching: true`), so the table keeps its rows. "Load more (n of N)" grows `limit` in the page's state:
  `useQuery(api.tasks.queue, { orgId, limit, offset: 0 }, { keepPrevious: true })` with `loadMore={{ hasMore:
  data.items.length < data.total, loading: queue.fetching, onLoadMore: () => setLimit(limit + 50) }}`; a pager sets
  `offset` instead. A filter change resets `limit` or `offset`.

## Writing: useMutation, forms and their errors

```tsx web/edit-task.tsx
import { type FabrikaError, useMutation } from '@fabrika/app/react'
import {
	DateInput,
	Field,
	FormDialog,
	type FormErrorLike,
	Input,
	useForm,
} from '@fabrika/ui'
import { z } from 'zod/v4'
import type { Task } from './api'
import { api } from './api'

/** What the person reads: the field errors as they are, a stale version and a missing role in plain words. */
export function shown(error: FabrikaError | null): FormErrorLike | null {
	if (error === null) return null
	if (error.kind === 'conflict') {
		return {
			message:
				'Someone changed this task meanwhile, so nothing was saved. Keep what you need of your text, then open the form again.',
		}
	}
	if (error.kind === 'forbidden') {
		return { message: 'Your role does not allow this.' }
	}
	return error
}

// What the person types, checked and turned into the input `tasks.edit` takes: an empty day clears it.
const TaskForm = z.object({
	title: z.string().trim().min(1, 'Enter a title').max(200),
	dueOn: z.string().transform((day) => (day === '' ? null : day)),
})

export function EditTask(
	{ task, open, onClose }: {
		readonly task: Task
		readonly open: boolean
		readonly onClose: () => void
	},
) {
	const edit = useMutation(api.tasks.edit)
	const form = useForm(
		TaskForm,
		{ title: task.title, dueOn: task.dueOn ?? '' },
		{ version: task.version },
	)
	const close = () => {
		edit.reset()
		onClose()
	}
	return (
		<FormDialog
			open={open}
			title="Edit task"
			form={form}
			error={shown(edit.error)}
			onClose={close}
			onSubmit={async (values) => {
				const outcome = await edit.mutate({
					id: task.id,
					expectVersion: form.version,
					...values,
				})
				if (outcome.ok) close()
			}}
		>
			<Field label="Title" required {...form.field('title')}>
				<Input />
			</Field>
			<Field
				label="Due on"
				hint="Leave empty for no due date."
				{...form.field('dueOn')}
			>
				<DateInput />
			</Field>
		</FormDialog>
	)
}
```

- `mutate(input)` never throws: it answers `{ ok: true, data }` or `{ ok: false, error }`, and the hook keeps
  `status`, `pending`, `data` and `error`. It first checks the input with the procedure's own schema: a refused input
  is a `validation` error with its field paths, and nothing is sent.
- After a success, and after a `conflict`, it refetches what its group shows (`api.tasks` for `api.tasks.edit`).
  `useMutation(api.comments.add, { invalidates: [api.comments, api.tasks.get] })` names other procedures or groups;
  `invalidates: []` refetches nothing. `useInvalidate()(api.tasks)` refetches on demand.
- `FabrikaError` is one union for every refusal: `unauthenticated` (`loginUrl`: the client made with `bounceOnAuth`
  sends the person there itself), `forbidden` (the role lacks the action: tell the person, never loosen the contract),
  `conflict` (a stale `expectVersion`, or a `ConflictError` of the handler), `validation` (`fields`: input path →
  message, also a handler's `BadRequestError` without fields), `not-found`, `other` (`status`; `0` when no answer came).
- `useForm(schema, initial)` holds what a dialog's fields show. The schema is the form's own zod schema (any Standard
  Schema): it reads the text the person typed and turns it into the procedure's input (`transform` an empty text into
  `null`, a number's text into a number), with messages a person reads. `<Field label="Title" {...form.field('title')}>`
  binds one text field (an `Input`, `DateInput`, `Textarea` or `Select`) and shows its message; `form.set(name, value)`
  sets any other value.
- **A form that edits a versioned row says its version and saves over the one it holds**: `useForm(schema, initial,
  { version: task.version })`, then `expectVersion: form.version`. The row may change under an open form at any moment. A
  form nobody edited then starts over from it; an edited one keeps the typed text and its old `form.version`, so the save
  ends in a `conflict` the person sees, and so does every later one until they start again: a `FormDialog` does when it
  opens, any other form when `form.reset()` is called (after a success, and from a button beside the conflict). Never
  send `task.version` with what was typed: that writes over a change the person never saw. Never key a form by the
  version: it is mounted anew, and the text is gone. Without `version` a form starts over whenever its initial values
  change, also when it was edited.
- `FormDialog` is the dialog of one form: its title, the fields, Cancel and the submit button (`submitLabel`, `Save` by
  default). Submitting checks the values with the schema and calls `onSubmit` with its output only when they pass; the
  first refused field takes the focus. While `onSubmit` runs the button spins and the dialog stays open; each time it
  opens it starts from the initial values. `error` is the server's refusal: a summary on top, and each `fields[name]`
  under the `Field` of that `name`, which also takes the focus. `onSubmit` closes the dialog itself after a success.
- `Form` without the dialog shows its `error` the same way. `Field` gives its control the `name`, an `id`, its label and
  `aria-describedby`; the control needs nothing else. `Form` hands `onSubmit` the `FormData`: read the fields by name,
  and leave the checking to the procedure's schema.
- A call that is no procedure of a client runs through `useAction(async (input) => …)`, with the same state and error union; it refetches only what
  `invalidates` names.
- An attachment procedure (`output: attachment(…)`) or a file procedure (`output: file('<kind>')`) downloads through
  `useDownload(api.reports.exportProject)`:
  `mutate(input)` saves the file and answers it, with the same state and error union. It runs on the provider's client,
  so a screen test downloads over the kit; never call `download(api.…)` of the module's client from a screen.
- A screen that makes one file of several (a ZIP of exports) fetches each without saving it:
  `const fetchExport = useFetchFile(api.reports.exportProject)` answers a function on the provider's client, and
  `await fetchExport({ projectId })` answers the file and saves nothing. Call it as often as the work needs inside one
  `useAction(async (input) => …)`, which gives the state and the error union, and save only the result. Never call
  `fetchFile(api.…)` of the module's client from a screen, for the same reason as `download`; `fetchFile` of
  `@fabrika/app/client` is for a script.

## Who is signed in: useCaller and Can

```tsx web/project.tsx
import { Can, useCaller, useInfiniteQuery } from '@fabrika/app/react'
import {
	ButtonLink,
	Card,
	EmptyState,
	Field,
	FilterBar,
	Input,
	PageHeader,
	Select,
} from '@fabrika/ui'
import { useState } from 'react'
import { api } from './api'
import { href, Link } from './routes'

const STATUSES = [{ value: 'open', label: 'Open' }, {
	value: 'doing',
	label: 'In progress',
}, { value: 'done', label: 'Done' }]
const isStatus = (value: string): value is 'open' | 'doing' | 'done' =>
	STATUSES.some((status) => status.value === value)

export function ProjectTasks(
	{ orgId, projectId }: { readonly orgId: string; readonly projectId: string },
) {
	const caller = useCaller()
	const [status, setStatus] = useState('')
	const [title, setTitle] = useState('')
	const tasks = useInfiniteQuery(api.tasks.list, {
		projectId,
		...(isStatus(status) ? { status } : {}),
		...(title.trim() === '' ? {} : { title: title.trim() }),
	})
	return (
		<>
			<PageHeader
				title="Project tasks"
				back={{ href: href('mine'), label: 'My tasks' }}
				lead={caller === null ? undefined : `Signed in as ${caller.email}`}
				actions={
					<Can action="tasks.write" scope={{ type: 'org', value: orgId }}>
						<ButtonLink variant="primary" href={href('mine')}>New task</ButtonLink>
					</Can>
				}
			/>
			<FilterBar
				onReset={() => {
					setStatus('')
					setTitle('')
				}}
			>
				<Field label="Status">
					<Select
						value={status}
						onChange={(event) => setStatus(event.currentTarget.value)}
						placeholder="Any status"
						options={STATUSES}
					/>
				</Field>
				<Field label="Title">
					<Input
						type="search"
						value={title}
						onChange={(event) => setTitle(event.currentTarget.value)}
					/>
				</Field>
			</FilterBar>
			<Card title="Tasks">
				{tasks.items.length === 0
					? <EmptyState title="No tasks" text="No task of this project matches." />
					: (
						<ul>
							{tasks.items.map((task) => (
								<li key={task.id}>
									<Link to="task" params={{ id: task.id }}>{task.title}</Link>
								</li>
							))}
						</ul>
					)}
			</Card>
		</>
	)
}
```

- `useCaller()` answers `{ label, email, can(action, scope?) }` from the SPA mount's caller document, or `null` while
  it loads and on a public SPA. `can(action)` is the action held app-wide or in any scope value; `can(action, { type,
  value })` app-wide or in that value. A grant on a container is not seen from a value inside it: ask at the dimension
  the person holds the role in.
- `<Can action scope fallback>` shows its children only then. **It is information for the page, never a check**: the
  proxy and the endpoint decide every call again, so a hidden button protects nothing, and a shown one may still be
  refused (`forbidden`).
- A filter goes into the query's input (the server filters, the cache keys by it) when the procedure takes it, as
  `status` and `title` above; filter loaded rows in the page only for what the procedure does not take.

## What other people change: `realtime`

A page shows what it read until something reads it again. With `realtime: true` in `defineVocabulary({ … })`, beside
`roles`, the pages of a signed-in SPA keep up on their own; the screens do not change. The contract needs an SPA of
signed-in people (`access: { member: true }`) and tables. It is a change the approver sees.

- What somebody else changes is on the page within about a second: it reads those queries again whose answer the change
  concerns. What nobody can tell it of it reads every 15 s while the person looks at it, and everything where there is no
  connection. A view renders again only when the answer differs. Never write a `setInterval` over `refetch`. A read
  that is refused because the person may not, or because the row is gone, empties the view; any other refusal leaves
  `data` beside `error`, so show `data` where there is some.
- A query declares nothing for it, with one exception. What it reads by `ctx.sql`, a view or a service the framework does
  not see, so name the tables: `r.query({ …, sql: 'read', live: { reads: ['invoices'] } })`, every one of them: a table
  you leave out, a file that waits for its scan and another application are left to the clock. It widens nothing; the
  policies still say whose changes the caller hears of. `live: false` leaves a query to the clock, right for a report that
  nobody watches. Beside `sql` one of the two is required (`live_reads_missing`).
- Run the tests and read what the kit prints: `'api.board.list' is not live all the way, so its page asks again every
  15 s: invoices: …` names the table and the reason, and `kit.live.polls` has them all. Fix the ones on a screen people
  watch, and leave the rest. `kit.live.audit()` finds the table a query forgot to name (`references/tests.md`).
- `live_scope_too_wide` fails a test whose caller reads at more than 500 places. Name those the query really read, from its
  rows and not from its input, `ctx.live.nodes('project', items.map((item) => item.project_id))`, or read fewer. One the
  caller may not read leaves the page to the clock.
- `ctx.live.until(date)` in a query says that the answer is over at that time, such as an offer that ends at noon: the page
  drops it then and asks again.
- The page also holds one connection, which carries no data. When the person's access ends, because they signed out
  elsewhere or were disabled, it closes within 70 s, and the page drops everything it shows and asks again. So it does
  when another person signed in in the same browser: `useCaller()` is theirs then, too.
- A person whose access a row gave loses their connections with that row, before the answer of the request that took it
  away: a row of `confers`, the row `caller` reads, and one a table declares with `live: { access: … }`
  (`references/table-and-migration.md`). Their pages drop everything and ask again at once, and have a connection again
  after about 5 s. Somebody who took their own access away still gets the outcome of that mutation, so leave the screen in
  its `onSuccess`.
- For access that no such row gives, end the connections in the handler: `ctx.live.close(input.person)`, the principal's
  id. It takes effect after the commit, in a mutation, a webhook and a job's `ctx.transaction`; a query closes nothing.
  A test reads `kit.live.closed`.
- `useLiveStatus()` answers `{ state, syncedAt, newVersion, connection }` for a status bar. `state` is `live`;
  `connecting`; `polling` (no connection, the page reads by the clock); `offline`; or `off` (no `realtime`, or nobody is
  signed in). `syncedAt`: what the page shows is no older than this (ms), `null` before all of it was read. `newVersion`
  turns true when the application was deployed since the page loaded: offer a reload, never force it on somebody who types.
  Only a connection tells it, so on a page that polls it stays false.
- A row changes under a form while the person types. `useForm` with the row's `version` keeps the text and ends the save in
  a conflict (above, at the forms); without it the text is gone within a second of somebody else's save.
- `FabrikaProvider` does it by itself. `live={false}` turns it off for a page, as for a kiosk that asks on demand.
- A page that reads through a store of its own, not through the hooks, starts the same with
  `connectLive({ spa, refresh, wipe, drop })` of `@fabrika/app/client`; it answers `{ status, subscribe, reading, writing, stop }`.
  Hand each query of the typed client the options of the key its answer is shown under, `api.tasks.list(input,
  live.reading(key))`, and each mutation `live.writing()`. `refresh(again, due)` reads those of the keys on the page again
  for which `due(key)` is true, also where a request for one is still under way (`due` waits a minute for it), and answers
  whether all of it was answered. Number the reads of a query and drop an answer older than the one the store has. `wipe`
  drops everything the page read and asks again; an answer to a request from before it must not come back into the store.
  `drop(key)` does that for one answer whose end came; without it such an end wipes everything. It replaces the store's own
  timer. A form over a row of that store needs the row's `version` as any other (`useForm` above); one of the
  application's own keeps the typed text and the version it began with when the row changes, and sends that version.
  Beside a `FabrikaProvider`, set `live={false}` there.

## Who else is there: `rooms`

With `realtime`, a contract may declare rooms: people who have the same object open see each other, and who is typing.

```ts fabrika.contract.ts
import { z } from 'zod/v4'
import { app } from './src/app-kit'
import { comments } from './src/comments/endpoints'
import { members } from './src/members/endpoints'
import { priorities } from './src/priorities/endpoints'
import { projects } from './src/projects/endpoints'
import { reports } from './src/reports/endpoints'
import { tasks } from './src/tasks/endpoints'

export const contract = app.contract((c) => ({
	api: c.rpc('/api', {
		projects,
		tasks,
		comments,
		reports,
		members,
		priorities,
	}),
	site: c.spa('/', { dir: 'dist/web', access: { member: true } }),
	rooms: {
		task: {
			on: 'task',
			action: 'tasks.read',
			state: z.strictObject({ typing: z.boolean() }),
			expires: { typing: 5 },
		},
	},
	health: c.health('/healthz'),
}))
```

```tsx web/also-here.tsx
import { roomOf } from '@fabrika/app/client'
import { usePresence } from '@fabrika/app/react'
import { PresenceAvatars, TypingLine } from '@fabrika/ui'
import type { contract } from '../fabrika.contract'

const taskRoom = roomOf<typeof contract>()('task')

export function AlsoHere(
	{ taskId, nameOf }: {
		readonly taskId: string
		readonly nameOf: (principal: string) => string
	},
) {
	const { others, set } = usePresence(taskRoom, { taskId })
	return (
		<>
			<PresenceAvatars
				people={others.map(({ principal, state }) => ({
					id: principal,
					name: nameOf(principal),
					active: state.typing,
				}))}
			/>
			<textarea onChange={() => set({ typing: true })} />
			<TypingLine
				names={others.filter(({ state }) => state.typing).map(({ principal }) =>
					nameOf(principal)
				)}
			/>
		</>
	)
}
```

- The key is `<dimension>Id`. `null` for it is in no room yet. The person is there while the component is mounted.
- `others` never holds the person themself, and is empty while there is no live connection, so a screen works without it.
- `others` names principals. Take the names from a query of the application, such as one over `ctx.members.list()`.
- `set` says the whole state. Call it at every key: it sends once a second at most, and a field of `expires` turns off by
  itself. Keep what somebody writes out of the state: everybody in the room receives it.
- Whoever loses a role for one object, but may still open the application, stays in its room for a minute at most, as does
  whoever the object is hidden from because it moved or its row changed. Where that is too long for a role, call
  `ctx.live.close(input.person)` in the handler that takes it away.
- A room is for some tens of people who have one object open, not for everybody in the application: that is `online`.
- External people see nobody. `showToExternal: 'active'` shows them who is typing, while they are. Ask before you add it.
- `usePresence(room, key, { hidden: true })` watches without being shown, for a support view.
- `online: { action: 'people.list' }` in the contract and `useOnline()` list who has the application open. The action has to
  be granted everywhere, not in one scope.
- A reminder job skips whoever looks at the application now: `const here = await ctx.live.visible(principals)`.
- Without React: `joinRoom(connection, taskRoom, { taskId })` and `watchOnline(connection)` of `@fabrika/app/client`, over
  what `connectLive` answered.
- The test kit opens no connection: `others` is empty there.

## A detail screen

```tsx web/task.tsx
import { useInfiniteQuery, useMutation, useQuery } from '@fabrika/app/react'
import {
	Button,
	Card,
	Columns,
	ConfirmDialog,
	ErrorState,
	FieldList,
	Form,
	FormActions,
	LoadingState,
	PageHeader,
	Section,
	SidePanel,
	StatusPill,
	type StepItem,
	Steps,
	Textarea,
	Timeline,
	useToast,
} from '@fabrika/ui'
import { useState } from 'react'
import { api, type Task } from './api'
import { EditTask, shown } from './edit-task'
import { href } from './routes'

const STAGES = [
	{ status: 'open', label: 'Open' },
	{ status: 'doing', label: 'In progress' },
	{ status: 'done', label: 'Done' },
] as const

function stageSteps(status: Task['status']): StepItem[] {
	const at = STAGES.findIndex((stage) => stage.status === status)
	return STAGES.map((stage, index) => ({
		label: stage.label,
		state: index < at ? 'done' : index === at ? 'current' : 'upcoming',
	}))
}

function Comments({ task }: { readonly task: Task }) {
	const comments = useInfiniteQuery(api.comments.list, { taskId: task.id }, {
		pages: 'all',
	})
	const add = useMutation(api.comments.add)
	const [formKey, setFormKey] = useState(0)
	return (
		<Section title="Comments">
			<Timeline
				items={comments.items.map((comment) => ({
					id: comment.id,
					at: comment.createdAt.slice(0, 16),
					title: comment.createdBy,
					body: comment.body,
				}))}
				empty="No comments yet."
			/>
			<Form
				key={formKey}
				error={shown(add.error)}
				onSubmit={async (form) => {
					const body = form.get('body')
					if (
						(await add.mutate({
							taskId: task.id,
							body: typeof body === 'string' ? body : '',
						})).ok
					) setFormKey(formKey + 1)
				}}
			>
				<Textarea name="body" rows={2} aria-label="Comment" />
				<FormActions>
					<Button type="submit" loading={add.pending}>Comment</Button>
				</FormActions>
			</Form>
		</Section>
	)
}

function TaskScreen({ task }: { readonly task: Task }) {
	const close = useMutation(api.tasks.close)
	const toast = useToast()
	const [editing, setEditing] = useState(false)
	const [closing, setClosing] = useState(false)
	return (
		<>
			<PageHeader
				title={task.title}
				back={{ href: href('mine'), label: 'My tasks' }}
				meta={
					<StatusPill tone={task.overdue ? 'danger' : 'neutral'}>
						{task.status}
					</StatusPill>
				}
				actions={
					<>
						<Button onClick={() => setEditing(true)}>Edit</Button>
						<Button variant="danger" onClick={() => setClosing(true)}>
							Close task
						</Button>
					</>
				}
			/>
			<Steps label="Task status" items={stageSteps(task.status)} />
			<Columns>
				<Comments task={task} />
				<SidePanel>
					<Card title="Details">
						<FieldList
							items={[{ label: 'Assignee', value: task.assigneeLabel }, {
								label: 'Due on',
								value: task.dueOn,
							}]}
						/>
					</Card>
				</SidePanel>
			</Columns>
			<EditTask task={task} open={editing} onClose={() => setEditing(false)} />
			<ConfirmDialog
				open={closing}
				title="Close this task?"
				message="A closed task leaves the lists of open work."
				confirmLabel="Close task"
				tone="danger"
				pending={close.pending}
				onCancel={() => setClosing(false)}
				onConfirm={async () => {
					const outcome = await close.mutate({
						id: task.id,
						expectVersion: task.version,
					})
					setClosing(false)
					toast.show(
						outcome.ok
							? { tone: 'success', message: 'Task closed' }
							: { tone: 'danger', message: outcome.error.message },
					)
				}}
			/>
		</>
	)
}

export function TaskView({ id }: { readonly id: string }) {
	const task = useQuery(api.tasks.get, { id })
	if (task.status === 'success') return <TaskScreen task={task.data} />
	if (task.status === 'error') {
		return (
			<ErrorState
				text={task.error.message}
				onRetry={() => void task.refetch()}
			/>
		)
	}
	return <LoadingState />
}
```

## A document trail

A record made from another (a quote, the order made from it, the order's invoice) shows the chain with `Steps`
`variant="trail"`: each document a link, the shown one current.

```tsx web/document-trail.tsx
import { Steps } from '@fabrika/ui'

export interface LinkedDocument {
	readonly id: string
	readonly number: string
	readonly kind: string
	readonly href: string
}

export function DocumentTrail(
	{ documents, currentId }: {
		readonly documents: readonly LinkedDocument[]
		readonly currentId: string
	},
) {
	const at = documents.findIndex((document) => document.id === currentId)
	return (
		<Steps
			label="Related documents"
			variant="trail"
			items={documents.map((document, index) => ({
				label: document.number,
				meta: document.kind,
				state: index < at ? 'done' : index === at ? 'current' : 'upcoming',
				...(index === at ? {} : { href: document.href }),
			}))}
		/>
	)
}
```

## The components

All are named exports of `@fabrika/ui`, keyboard operable, and labelled for assistive technology. Text they render
themselves ("Load more", "Clear selection", "Close", "Retry") is a prop with an English default.

| Component                                                                                                             | What it is                                                                                                                                                                                                                                                                                                                                                                                                             |
| --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AppShell({ brand, nav, user, actions, topBar, navStyle })`                                                           | sidebar navigation (items `{ label, href, active, count, icon }` and groups `{ label, items }`, which a narrow screen shows in a drawer), a top bar with the caller (none without `user` or `actions`, or with `topBar={false}`), the main region; `navStyle="filled"` fills the current item                                                                                                                          |
| `PageHeader({ title, lead, back, actions, meta })`                                                                    | the screen's `h1`, a line of purpose, a back link, its buttons; one `primary` button per screen                                                                                                                                                                                                                                                                                                                        |
| `Tabs({ label, items, active, onChange, variant })`                                                                   | tabs with counts; arrow keys, Home and End; `variant="boxed"` frames each tab, its count after a dot                                                                                                                                                                                                                                                                                                                   |
| `FilterBar({ onReset })` + `Field`                                                                                    | a row of filters with a reset                                                                                                                                                                                                                                                                                                                                                                                          |
| `Field({ label, name, hint, error, required, bind })`                                                                 | label, hint and error around one control; the error comes from the `Form` by `name`; `bind` (from `form.field`) its value                                                                                                                                                                                                                                                                                              |
| `Input`, `Textarea`, `Select({ options, placeholder })`                                                               | the controls; native props pass through                                                                                                                                                                                                                                                                                                                                                                                |
| `DateInput`, `DateRange({ from, to, onChange })`                                                                      | a day, and a from–to pair of days                                                                                                                                                                                                                                                                                                                                                                                      |
| `Checkbox({ label, checked, onChange, indeterminate })`                                                               | one checkbox                                                                                                                                                                                                                                                                                                                                                                                                           |
| `RadioGroup({ label, name, options, value, onChange })`                                                               | a fieldset of radios                                                                                                                                                                                                                                                                                                                                                                                                   |
| `Button({ variant, size, loading })`, `ButtonLink`                                                                    | `primary`, `secondary` (default), `ghost`, `danger`; `loading` disables and shows a spinner                                                                                                                                                                                                                                                                                                                            |
| `DataTable({ columns, rows, rowKey, status, selection, selectionActions, loadMore, empty })`                          | compact rows, loading/error/empty rows, a selection toolbar, a load-more button; a column takes `width` (`'xs'`…`'xl'`) and `wrap` (keeps at least its `width`, else 180 px, 260 px with `grow`), `secondary` (a muted line under the cell, such as an email under a name) and `rowLink` (its cell holds the row's one link, and a click anywhere on the row follows it; the row's checkbox and buttons stay operable) |
| `useSelection()`                                                                                                      | the `selection` a `DataTable` takes, with `clear()`                                                                                                                                                                                                                                                                                                                                                                    |
| `StatusPill({ tone, dot })`                                                                                           | `neutral`, `info`, `success`, `warning`, `danger`, `accent`; `dot={false}` leaves the dot out                                                                                                                                                                                                                                                                                                                          |
| `FieldList({ items, columns })`                                                                                       | label/value pairs; an empty value shows a dash                                                                                                                                                                                                                                                                                                                                                                         |
| `Stats({ items })`                                                                                                    | a row of key figures: each `{ label, value, delta, deltaTone, hint }`, a tile with a large value and an optional change (`success`, `danger`, `neutral`) and a line under it; the CRM's pipeline (`examples/crm/web/views/pipeline.tsx`)                                                                                                                                                                               |
| `Progress({ label, value, max, valueText, tone })`                                                                    | a labelled bar over the native `<progress>`, its label its name and `valueText` ("3 of 8") what a reader says; `tone` `accent` (default), `success`, `warning`, `danger`; the CRM's tasks (`examples/crm/web/views/tasks.tsx`)                                                                                                                                                                                         |
| `Steps({ label, items, variant, doneLabel })`                                                                         | an ordered process: `{ label, state, href, meta }` with `state` `done`, `current` (`aria-current="step"`) or `upcoming`; `variant="stepper"` numbers the steps and joins them by a line, `"trail"` chains related documents after a separator; the task screen above, and the CRM's deal stage (`examples/crm/web/views/deal.tsx`)                                                                                     |
| `Card({ title, actions, footer })`, `Section({ title, description, actions })`                                        | a framed block, and a titled block without the frame                                                                                                                                                                                                                                                                                                                                                                   |
| `Columns` + `SidePanel`                                                                                               | the main column and a side column, stacked on a narrow screen                                                                                                                                                                                                                                                                                                                                                          |
| `Dialog({ open, title, onClose })`, `ConfirmDialog`                                                                   | modal: focus moves in and is trapped, Escape closes, focus returns                                                                                                                                                                                                                                                                                                                                                     |
| `ToastProvider`, `useToast().show({ tone, message })`                                                                 | short notices that leave by themselves                                                                                                                                                                                                                                                                                                                                                                                 |
| `Timeline({ items, empty })`                                                                                          | history and notes: `{ id, at, title, body }`                                                                                                                                                                                                                                                                                                                                                                           |
| `PresenceAvatars({ people, label, max, activeLabel })`                                                                | whoever has the same open: `{ id, name, active }`, by initials; nothing without anybody                                                                                                                                                                                                                                                                                                                                |
| `TypingLine({ names, text })`                                                                                         | who is typing; keeps its height while nobody is                                                                                                                                                                                                                                                                                                                                                                        |
| `EmptyState({ title, text, action, icon })`, `ErrorState({ text, onRetry })`, `LoadingState`, `Spinner`, `CountBadge` | the states of a region; an empty state's `icon` is a decorative illustration above its title                                                                                                                                                                                                                                                                                                                           |
| `Stack({ gap })`, `Inline({ gap, align, justify, wrap })`                                                             | layout with the spacing scale                                                                                                                                                                                                                                                                                                                                                                                          |
| `Form({ onSubmit, error })`, `FormActions`                                                                            | a form that shows a hook's error: the summary and each field's message                                                                                                                                                                                                                                                                                                                                                 |
| `useForm(schema, initial, { version })`, `FormDialog({ open, title, form, onSubmit, onClose, error })`                | a form's values checked by its schema, and the dialog around it: fields, Cancel, a pending submit, the server's refusal                                                                                                                                                                                                                                                                                                |
| `createRouter(routes, { base })`                                                                                      | `Router`, `Link`, `useRoute`, `href`, `navigate`, typed by the patterns                                                                                                                                                                                                                                                                                                                                                |

## Theming

`@fabrika/ui/styles.css` holds the tokens (`theme.css`) and the components' rules, which read the tokens only. The
application imports it first, then its own stylesheet, which overrides tokens and styles only what the kit lacks:

```css
/* web/app.css */
:root {
	--fui-accent: #0f766e;
	--fui-accent-hover: #115e59;
	--fui-accent-soft: #e6f4f2;
}

body {
	margin: 0;
	background: var(--fui-bg);
}
```

- The palette is neutral with one accent (`--fui-accent*`), plus tones for status (`--fui-success`, `--fui-warning`,
  `--fui-danger`, `--fui-info`, each with `-soft` and `-text`). Typography (`--fui-font-family`, `--fui-text-*`),
  spacing (`--fui-space-1`…`8`), radii, borders and shadows are tokens too.
- So are the parts a design changes most: the main region's padding (`--fui-main-padding`, `-narrow` below the
  breakpoint), a field's label (`--fui-label-size`, `--fui-label-weight`, `--fui-label-color`), a table's column heads
  (`--fui-table-head-size`, `-weight`, `-color`, `-transform`, `-tracking`: `uppercase` and `0.04em` for small
  capitals), the column widths (`--fui-column-width-xs`…`xl`), a cell's padding (`--fui-table-cell-padding-x`, `-y`)
  and a hovered row (`--fui-table-row-hover`). Change the look through tokens and the components'
  props (`navStyle`, `variant`, `dot`, a column's `width`, `wrap`, `secondary` and `rowLink`); never restyle a kit class name (`.fui-…`), which
  is no contract and changes with the kit.
- An `icon` (a navigation item's, an empty state's) is the application's own inline `<svg>` drawn in `currentColor`; the
  kit sizes it (`--fui-nav-icon-size`, `--fui-state-icon-size`) and hides it from assistive technology. A group's label
  reads `--fui-nav-group-size`, `-transform` and `-tracking`. `examples/crm/web/app.tsx` groups its navigation and gives
  each item an icon.
- A key figure's tile reads `--fui-stat-min-width` (its narrowest in a row, which wraps below it) and
  `--fui-stat-value-size`; a progress bar `--fui-progress-height`, and a stepper's marker `--fui-step-marker-size`.
- The kit's resets of bare elements (the margins of `h1`–`h3`, `p`, `dl`, `dd`, `ol`, `ul`, `figure`; a link's colour
  and its hover underline) weigh no more than the element (`:where(.fui-app) p`), so the application's own class on such
  an element wins without a `.fui-app` prefix. A bare-element rule of the application's (`ul { … }`) wins too, and
  reaches the kit's own lists: scope such a rule to a class.
- Light is the default. `<html data-theme="dark">` switches to the dark token set; the page decides when (a toggle, or
  `matchMedia('(prefers-color-scheme: dark)')`).
- The kit loads nothing from another origin, so it runs under the default CSP. The font token is a system stack; for
  a typeface, put its files in the SPA's bundle (import its `@font-face` stylesheet from `web/start.tsx`) and
  override `--fui-font-family`, or name the font service's origins in the contract's `csp` (`styleSrc`, `fontSrc`,
  `app-setup.md`).

## Testing a screen

A screen test renders the page in happy-dom (`@happy-dom/global-registrator`, a devDependency) over the application
itself, behind the test kit's proxy decision: the provider gets a client whose `fetch` is the kit's browser for a
test caller. `installDom` of `@fabrika/app/react/testing` sets the DOM up.

```ts web/__tests__/dom.ts
import { installDom } from '@fabrika/app/react/testing'
import { afterAll } from 'bun:test'

const dom = installDom({ url: 'http://tasks.test/' })
afterAll(() => dom.uninstall())
```

```tsx web/__tests__/mine.test.tsx
import './dom'
import { createClient } from '@fabrika/app/client'
import { FabrikaProvider } from '@fabrika/app/react'
import { waitForText } from '@fabrika/app/react/testing'
import { testKit } from '@fabrika/app/testing'
import { testDatabase } from '@fabrika/db/testing'
import { ToastProvider } from '@fabrika/ui'
import { afterAll, expect, test } from 'bun:test'
import { createRoot } from 'react-dom/client'
import { contract } from '../../fabrika.contract'
import app from '../../src/app'
import { MyTasks } from '../mine'

const postgres = await testDatabase({
	migrations: new URL('../../db/migrations/', import.meta.url),
	label: 'web/mine.test.tsx',
})

if (postgres !== null) {
	afterAll(() => postgres.close())
	const kit = testKit(app, { database: postgres.database })
	const member = kit.testCaller([{
		role: 'member',
		scope: kit.scope('org', 'acme'),
	}])

	test('a member with nothing assigned sees the empty list, and no start button', async () => {
		const fetch = kit.browser(member)
		const root = createRoot(
			document.body.appendChild(document.createElement('div')),
		)
		root.render(
			<FabrikaProvider
				clients={[createClient(contract, 'api', { fetch })]}
				fetch={fetch}
			>
				<ToastProvider>
					<MyTasks />
				</ToastProvider>
			</FabrikaProvider>,
		)
		await waitForText('Nothing assigned to you.')
		expect(document.body.textContent).toContain('Nothing assigned to you.')
		expect(document.querySelector('[role="toolbar"]')).toBeNull()
		root.unmount()
	})
}
```

- `web/__tests__/dom.ts` comes first: imports run in order, and React reads `window` when it loads. `installDom` keeps
  Bun's `fetch`, `AbortController`, `URL`, `Blob`, `File`, `FormData` and its `ReadableStream`, `WritableStream` and
  `TransformStream`, because the clients, the kit, a challenge, a file field and a download run on them, and
  turns navigation off, so a download's link click leaves the page for the next test. Its `FormData` reads a form's
  controls as a browser does, so a submitted `Form` hands `onSubmit` the typed fields. A DOM registration of your own
  keeps the same classes of Bun, or an input with a file fails in the kit; with Bun's `FormData` kept, a `FormData` of a form is empty. Run the
  tests with `bun test --isolate`, which gives each file its own globals.
- `await type('Title', 'report')` types into the control whose label (or `aria-label`) is `Title` as React reads a
  person typing; a select takes the option's value. `controlByLabel(label)` answers the control, and
  `waitForText(text)` waits until the page shows it.
- Wait for what the page shows, as a person does; assert on text, roles and ARIA, never on layout (happy-dom lays out
  nothing). A refused twin is a caller without the role: the button is gone, and the endpoint still answers 403.
- Pure mapping (a label, a tone, a field's value) is a function of `web/` with a plain test.
