# references/jobs.md — cron jobs

Background work is a cron job: `app.cron(schedule, { actions })` with its `.handle(…)` in the
`endpoints.ts` of the slice whose data it works on, mounted under `jobs` in the contract. There are no timers, loops,
`setInterval` or self-scheduled work, and no `ctx.jobs.enqueue`: work for later is a row that a run picks up, usually
from a queue table with `claim` (below). A mutation, a webhook or another job that declares `kicks: ['<job>']` and
calls `ctx.kick('<job>')` starts a run within seconds of its commit (the outbox below), and `ctx.kick('<job>', { at })`
starts one at `at`; the schedule picks up whatever that run leaves.

```ts src/overdue/endpoints.ts
import { app } from '../app-kit'
import { isOverdue } from './logic'

/** Marks every open task past its due day, hourly; each is re-read under its lock, so a concurrent change is skipped. */
export const markOverdue = app.cron('15 * * * *', {
	actions: ['tasks.read', 'tasks.write'],
	limits: { timeoutMs: 600000 },
	retries: 2,
})
	.handle(async ({ ctx }) => {
		const today = new Date().toISOString().slice(0, 10)
		const tasks = ctx.db.over(ctx.within('tasks.read', 'project')).tasks
		let after: string | undefined
		do {
			const page = await tasks.list({
				where: [
					['overdue', '=', false],
					['status', '<>', 'done'],
					['due_on', '<', today],
				],
				limit: 100,
				after,
			})
			for (const task of page.items) {
				const ref = await ctx.ref('tasks.write', 'task', task.id)
				await ctx.transaction(async (tx) => {
					const locked = await tx.db.on(ref).getForUpdate()
					if (isOverdue(locked, today)) {
						await tx.db.on(ref).update({ overdue: true }, {
							expectVersion: locked.version,
						})
					}
				})
			}
			after = page.next ?? undefined
		} while (after !== undefined)
	})
```

The list's filter and the decision under the lock are one rule, a pure function of `logic.ts`. A task someone closed,
postponed or cleared the due day of between the list and the lock is left alone:

```ts src/overdue/logic.ts
/** An open task not yet marked, whose due day (`YYYY-MM-DD`) is before `today`. */
export const isOverdue = (
	task: {
		readonly status: 'open' | 'doing' | 'done'
		readonly overdue: boolean
		readonly due_on: string | null
	},
	today: string,
): boolean =>
	task.status !== 'done' && !task.overdue && task.due_on !== null
	&& task.due_on < today
```

```ts src/overdue/__tests__/logic.test.ts
import { expect, test } from 'bun:test'
import { isOverdue } from '../logic'

test('a task is overdue only while open, unmarked and due before today', () => {
	const task = { status: 'open', overdue: false, due_on: '2026-10-01' } as const
	expect(isOverdue(task, '2026-10-12')).toBe(true)
	expect(isOverdue({ ...task, due_on: '2026-10-12' }, '2026-10-12')).toBe(false)
	expect(isOverdue({ ...task, due_on: '2099-01-01' }, '2026-10-12')).toBe(false)
	expect(isOverdue({ ...task, due_on: null }, '2026-10-12')).toBe(false)
	expect(isOverdue({ ...task, status: 'done' }, '2026-10-12')).toBe(false)
	expect(isOverdue({ ...task, overdue: true }, '2026-10-12')).toBe(false)
})
```

```ts fabrika.contract.ts
import { app } from './src/app-kit'
import { comments } from './src/comments/endpoints'
import { members } from './src/members/endpoints'
import { markOverdue } from './src/overdue/endpoints'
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
	jobs: { markOverdue },
	health: c.health('/healthz'),
}))
```

- A job's key under `jobs` is a name, `^[A-Za-z][A-Za-z0-9_]*$` (`markOverdue`): it becomes a token of the generated
  crontab (`fabrika job run markOverdue`) and the variable its key travels under (`FABRIKA_JOB_MARK_OVERDUE_KEY`). It
  has no `.`, so it is never an action name like `tasks.markOverdue`; the build refuses one that is not a name.
- The schedule is five cron fields, UTC. A job is application-wide: it reaches every value.
- A job holds exactly its `actions`. `ctx.within(action, dimension)` is a `Within` of every value;
  `ctx.ref(action, dimension, id)` locates one object (404 when it is gone). Bind them with `ctx.db.over(within)`,
  `ctx.db.in(ref)` and `ctx.db.on(ref)`. `ctx.db.app('<action>')` reads the application tables with one of its
  actions, and `tx.db.app('<action>')` writes them; `ctx.app('<action>')` is that capability.
- `ctx.within` names the dimension an endpoint's `over` would: the nearest of the rows' chain (tasks lie in a
  project: `'project'`; `references/endpoint.md`). A job holds every value, so a farther one reaches the same rows;
  the rule keeps a job's capability the same as the list endpoint's. `ctx.ref` names the row's own dimension (`'task'`).
- "Today" is the UTC day (`new Date().toISOString().slice(0, 10)`), so a task turns overdue at the first run after its
  due day ends in UTC, hours off an org's own midnight. When the product needs the org's day, ask the human: the
  zone is a new column (an IANA name). The decision under the lock then takes the org's day, computed in `logic.ts`
  with `new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(now)`, and the list filters with the UTC day plus
  one, since no zone is a day further ahead.
- **Reads run outside the transaction; every write runs inside `ctx.transaction((tx) => …)`**, through `tx.db`, fenced
  by the attempt's lease. A write outside it is a type error that names `tx.db`.
- An attempt that fails or outlives `limits.timeoutMs` (default 14 minutes, at most a day; at most 14 minutes on Cloudflare) is retried up to `retries` times, so every write is
  idempotent. **Re-read each row under its lock before you write it:** `tx.db.on(ref).getForUpdate()` inside the
  transaction, decide again on what it answers with the list's whole filter (`isOverdue`), and write with its
  `version`. The listed row is already old: someone
  may have closed the task since, and writing with the listed version fails the whole attempt with a 409.
- Paging over a filter the job's own writes change is safe: `after` is a keyset cursor on the key, so a row that
  leaves the filter (`overdue` is now true) moves no other row to an earlier page.
- With `realtime`, open pages hear of what a job writes as they do of a mutation's: each `ctx.transaction` by itself, once
  it committed (`references/spa.md`). Nothing is declared for it. An import writes many rows in one transaction, not each in
  its own: past 200 rows under one node their pages are told by one word, and otherwise one after another.
- A bulk write declares `sql: 'write'` on the job and runs `tx.sql` inside the transaction:

  ``ctx.transaction((tx) => tx.sql(Marked)`update tasks set overdue = true, version = version + 1 where (…) returning id`)``

  The version bump is yours to write. **A job writes no scope fragment**: it is application-wide, so `tx.sql.scope` of
  its `Within` would be every row.
- `bun test --isolate` runs a job with `kit.runJob('markOverdue')` (`references/tests.md`). The platform runs
  `fabrika job run <name>` from the crontab it generates; never write a crontab or read `FABRIKA_JOB_*`.
- A job cannot create scopes or manage members, and has no `ctx.members`: a job holds no object chain. It issues share
  links only when it declares `issues: '<link mount>'` and its actions hold the mount's `issuedBy` and every grant:
  `ctx.links.issue(await ctx.ref('<issuedBy>', '<dimension>', id), { mount, days })`, and `ctx.links.revoke(id)` for
  a link it issued. It is a widening for closer review. `references/public-intake.md` is the whole recipe: a public
  procedure's row, the record, the link and its e-mail, each step recorded before the next.
- A contract that signs people out (`signsOut` in `references/endpoint.md`) has a job that asks IAM again for what it did
  not answer: `app.cron('* * * * *', { actions: […], signsOut: 'finish' })`. For each stored request still `pending` it
  calls `await ctx.signOuts.finish(requestId)` and writes the answer: `confirmed` with `confirmedAt` (unix seconds),
  `refused` with a `reason` (tell whoever asked), or `pending` again, which it leaves for the next run. It names requests,
  never people, and a repeat ends nothing twice, so running it late or twice is safe. The contract refuses the job where no
  mutation starts a sign-out, and the approver sees it for closer review: IAM takes the application's word for who asked.
- A job reads a file column through a capability it minted and opens a file with `ctx.files.open(ref)`, to hand it to
  another service; it removes files by deleting the rows that hold them, inside its transaction (`references/files.md`).
  The framework's own `fabrika-file-sweep` then deletes a file no column references; never write a sweep.
- A job may also declare `kicks` (another job; the edges never form a cycle), `signs` (`ctx.tokens.sign`),
  `egress` (the HTTPS origins its `fetch` calls) and `issues` (`references/endpoint.md`). `ctx.url('<endpoint id>', …)`
  builds an absolute link to one of the application's procedures, for an e-mail.
- A job that calls the websites its operators enter (a crawler, an auditor) declares `egress: 'public'`:
  `app.cron('*/5 * * * *', { actions: ['sites.read'], egress: 'public' })`. Its `fetch` reaches any public host over
  HTTPS or HTTP on the default port. It is refused (`capability_refused: refused_egress`) for an IP address, a name of
  one label (`localhost`, an internal service), a name under `.local`, `.internal`, `.workers.dev`, `.zerops.app` and similar, a port,
  the installation's own hosts (IAM, Control, Operations, every application's domain) and, on Bun (Zerops), a name
  that resolves to a private address. Every redirect is checked again: `redirect: 'manual'` gets the redirect, the default
  follows at most 10. A request has 60 s, a response body at most 16 MiB (`oversized_egress`), read whole before `fetch` answers; a
  compressed answer is refused (`encoded_egress`: the guard asks for `identity`); pass `ctx.signal`, or
  `AbortSignal.any([ctx.signal, AbortSignal.timeout(8_000)])` for a shorter bound per page. The approver reviews it
  closely, as reach to anywhere public. Keep the sites operators enter in a table the job reads.
- `ctx.signal` aborts when the attempt ends (its timeout, a lost lease). Call `ctx.signal.throwIfAborted()` before
  each external effect and pass the signal to `fetch`, so a stale attempt starts nothing after its replacement.
- A failed attempt names its failure in `kit.runJob`'s answer and the log: `handler_failed`, a framework failure
  with its reason (`query_refused: undeclared_reach`, `capability_refused: undeclared_action`,
  `framework_fault: url_unbuildable`; `references/errors.md`), or `mail_failed` with the transport's code (`mail_failed: provider_rejected`).

## E-mail: `mailer` and `ctx.mail`

Only a cron job that declares `mailer` sends e-mail, through `ctx.mail`. An endpoint has no `ctx.mail` (a type error
that says so): it records an outbox row and kicks the job (below). `references/public-intake.md` shows both jobs whole.

- `mailer: 'installation'` sends through the installation's transport: the operator configures one provider, and
  each message goes to the platform's mail relay, which records it and sends it with that provider. The application
  holds no provider key and writes no transport code. An accepted send means the platform took the message
  (`ctx.mail.capabilities.confirmation` is `'queued'`): an operator may hold it, or drop it by a rule, before it leaves.
- `mailer: 'own'` sends through the application's own transport: `serve(contract, { database, mail: (env) => sender })`,
  where `sender` is an `EmailSender` (`@fabrika/app/implement`) built from the application's own variables, or `null`
  when they configure none. Never name a variable `FABRIKA_EMAIL_*`: those are the installation's.
- `mailer` is reach the approver sees (`installation` for closer review). Declare it only after the human said yes.
  Without it, `ctx.mail` is a type error that names the declaration. A boot without the declared transport fails and
  says which job needs it; the test kit and `fabrika app dev` stand one in (`kit.mail`, `references/tests.md`).
- `ctx.mail.send({ to, subject, text, html?, replyTo?, fromName?, idempotencyKey }, signal?)` hands one message to the
  transport and answers `{ status: 'accepted', provider, messageId }`. It always aborts with the attempt's
  `ctx.signal`; pass `AbortSignal.timeout(ms)` for a deadline of the message's own. The sending address is the
  transport's; `fromName` and `replyTo` are the application's, per message.
- `attachments: [ref]` attaches files the job read from a file column (at most 20). Only a live file is sent: a
  pending or quarantined one fails the send with 409 `file_not_ready`, a rejected one with `file_rejected`. The
  transport bounds the bytes of all attachments together (`maxAttachmentBytes`), and a transport without attachments
  refuses the message as `invalid_message`.
- `unsubscribe: { url }` writes `List-Unsubscribe` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click`
  (RFC 8058), so a mailbox offers one-click unsubscribe. The URL is a public procedure of your own with a signed token
  (`ctx.url('api.mail.unsubscribe', { query: { t: ctx.tokens.sign('unsubscribe', claims, { days: 400 }) } })`,
  `references/endpoint.md`). There are no free headers. A transport without the header refuses the message.
- `broadcast: true` marks one message of a send to many recipients (a newsletter, an announcement to every student),
  as opposed to mail a recipient's own action triggers (a sign-in link, a confirmation). Providers keep the two apart
  and pause an account whose transactional channel carries broadcast mail, so mark every message of a bulk send. It
  needs `unsubscribe`. A transport without `ctx.mail.capabilities.broadcast` refuses it as `invalid_message`. Under
  `mailer: 'installation'` the capability is true even where the installation's provider sends none; the first
  message then fails `invalid_message`, so stop a bulk send at its first refusal instead of failing every row.
- The idempotency key covers the attachments, the unsubscribe URL and `broadcast`: a repeated key with other content
  is refused.
- `idempotencyKey` is 1 to 200 visible ASCII characters, unique per message in the application environment, and
  derived from the outbox row (`intake-link-<link id>`), never random. `ctx.mail` puts a prefix of the installation
  and the environment in front of it, so no other application on the same provider account shares it.
- `ctx.mail.available` is false where no transport reaches the job: a local composition that configures none, or a
  test kit with `mail: 'none'`. Every send then fails `mail_not_configured` (`not_sent`). Check it before the batch:
  when it is false, return and leave every row as it is, so no attempt is spent. The rows leave on the first run after
  a transport is configured.
- A refused send throws `EmailDeliveryError` (`@fabrika/app/implement`): a fixed `code` and an `outcome`, `not_sent`
  (the message did not leave) or `unknown` (it may have). `ctx.mail.mayRetry(error)` says whether the message may go
  again: false for a refused message or configuration, and for an `unknown` outcome over a transport that does not
  deduplicate a key (`ctx.mail.capabilities.idempotent` is false). Where it is false, never send again: the row is
  dead, for a person.
- A send error the handler does not catch fails the attempt as `mail_failed`, and the runner retries the attempt only
  where `mayRetry` holds. Catch it per row instead, as the outbox below does.
- Never log a message, its address or its key: log the row's id and the error's `code`.

## Who lost access: `memberChanges`

IAM shuts a person out by itself: a disabled person, or one without a role, gets no token. What the application holds for
that person stays until the application removes it: a connected account, a provider's token, a delegation, assigned work.
One cron job of the contract declares `memberChanges: true` and does it:

```text
export const offboard = app.cron('17 3 * * *', { actions: ['accounts.manage'], memberChanges: true })
	.handle(async ({ ctx }) => {
		for (;;) {
			const changes = await ctx.memberChanges.pending({ limit: 50 })
			for (const change of changes) {
				await ctx.transaction(async (tx) => {
					if (!(await tx.memberChanges.done(change))) return
					if (change.state !== 'active') await disconnect(tx, change.principalId)
				})
			}
			if (changes.length < 50) return
		}
	})
```

- The framework asks IAM once a minute and starts the job as soon as a change waits, so the job hears within about two
  minutes. Its own schedule is the retry after a failure: give it one that runs at least daily.
- `change` is `{ principalId, state, changedAt }`, where the person stands now: `active` (access came back), `no_access` (no role
  here), `disabled`, `erased` (IAM knows the person no more). There is no name and no address: match your own rows by the
  principal id. Somebody who left and came back within the minute is no change.
- **Call `tx.memberChanges.done(change)` first in the transaction that does the work, and skip the work when it is
  `false`**: the person changed again meanwhile, and the newer change is read next. A thrown error undoes the mark with the
  work, and the change comes again.
- A change may come twice, so work outside the database bears repeating. Never call a provider inside the transaction:
  mark the account for removal there, and let the job call the provider and delete the row after it.
- A departure can be a mistake or a pause: a role taken by accident, an account disabled for a leave. Before the job
  destroys what nobody can restore, ask the human for a grace period: record the day, act once it passed, and clear it when
  an `active` change arrives.
- The first run after the deploy handles nobody: everyone is recorded as they stand. `pending({ limit, includeInitial: true })`
  also answers those people, for a one-time cleanup of the past, which the human asks for.
- Test it with `kit.disable(person)`, `kit.enable(person)`, `kit.revokeRoles(person)` and `kit.erase(person)`: run
  `kit.runJob(MEMBER_CHANGES_JOB)` (`@fabrika/app/implement`) once before the change, and again after it. The second run
  starts your job.
- The declaration is reach the approver sees. Without it `ctx.memberChanges` is a type error that names it.

## Queue tables: `queue` and `claim`

A table whose rows are work declares `queue: { attempts: '<column>', due: '<column>', maxAttempts? }` and a `version`
column (`references/table-and-migration.md`). The migration gives `<due>` a default of `now()` and allows `null`. A
row is waiting while `<due>` is set, and done when it is `null`.

```text
for (const row of await ctx.db.app('mail.send').outbox.claim({ limit: 50 })) {
	await send(ctx, row)
	await ctx.transaction((tx) =>
		tx.db.on(row.ref).update({}, { expectVersion: row.version, done: true })
	)
}
```

- `claim({ limit, where? })` (`limit` at most 500) leases due rows in a short transaction of its own, before the work: rows whose `<due>`
  has come and whose attempts are below `maxAttempts` (10 by default), `for update skip locked`. It adds one attempt
  and moves `<due>` by the backoff: the job's schedule period (60 s without one), doubled per attempt, at most 30
  days. Each row answers its columns, its new `version` and `ref`.
- `where` takes the conditions of a `list` (`references/endpoint.md`), a null test included: `[['result', 'is', null]]`
  claims only the rows without a result.
- Claim through the capability you read the table with: `ctx.db.app('<action>').<table>` for an application table,
  `ctx.db.over(ctx.within('<action>', '<dimension>')).<table>` for a scoped one. The action is the table's `update`
  action. `claim` runs only in a job and never inside `ctx.transaction`.
- A claimed row's file column is a reference the job opens (`ctx.files.open`) only when the job also declares the
  table's `read` action. With only the update action it carries the metadata, and `open` refuses it. A column with
  its own read action is in the claim's answer only when that action is the claim's own, and is then readable.

  ```text
  // uploads: read 'uploads.read', update 'uploads.process', files: { file: 'documents' }
  app.cron('*/5 * * * *', { actions: ['uploads.read', 'uploads.process'] }).handle(async ({ ctx }) => {
  	for (const row of await ctx.db.app('uploads.process').uploads.claim({ limit: 5 })) {
  		const document = await ctx.files.open(row.file)
  		…
  	}
  })
  ```
- Finish each row in its own transaction through `tx.db.on(row.ref)`: `.update(values, { expectVersion, done: true })`
  writes and clears `<due>`; `.remove({ expectVersion })` deletes the row (the table's delete action);
  `.requeue({ at? })` makes it due again at `at` (now by default) with no attempts, for a dead row or a reminder moved
  later.
- A failure or a crash leaves the row as the claim left it, due again after the backoff; nothing retries at once.
  Attempts count claims, so claim only what the run will reach.
- A claim that leased rows runs the job again when the same claim would next find one (its `where`, its scope, below
  `maxAttempts`), no sooner than a second later; a claim that took its full `limit` runs it again at once.
- A row past `maxAttempts` stays in the table, no longer due, for the application to show or requeue.
- One recipe covers an outbox, a per-record reminder (`<due>` is the reminder time) and asynchronous work: a mutation
  inserts a request row and kicks; the job claims it, renders, puts the result into a file column with
  `ctx.files.put` and marks it done; the page polls the row and downloads the file.

## An outbox: what a request asks a job to do

A request handler calls no outside service and sends no e-mail (`references/endpoint.md`). It records what to do in a
row, in its own transaction: a public procedure's row (`registrations`), an outbox row (`test_mails`), or a state of its record
(`link_state = 'due'`). A job does the work and calls the service. `references/public-intake.md` is the whole recipe.

**The kick.** A mutation that records such a row declares `kicks: ['<job>']` and calls `ctx.kick('<job>')`: once its
transaction committed, the job runs within seconds, under its own key, and the answer does not wait for it. A thrown
handler, a refused answer and a failed commit kick nothing. Kicks coalesce: at most one run is active and one pending,
however many calls arrive. A kick carries nothing; the job reads its rows, and its schedule stays the recovery.
The kick is written in the site's transaction, so a crash right after the commit still runs the job.
`kicks` names cron jobs of the contract, as literals (`r.mutation({ …, kicks: ['testMails'] })`); a mutation, a
webhook and a job declare it, and the kick edges never form a cycle.

**A kick for later.** `ctx.kick('<job>', { at })`, with `at` a `Date`, runs the job at that time instead of after the
commit: a reminder, a retry the application times itself. Kicks of one job in the same second are one; kicks at
different times stay apart, and a run takes only those already due. The second argument is the time and nothing else;
what to do stays in the job's rows (`where <due> <= now()`, or a queue table's `<due>`). On Cloudflare the object's
alarm runs it within seconds of `at`; on Bun the serving process that wrote it runs it at `at`, and another process
finds it within a minute.

The rules of the job:

- **Bounded batches.** Each run takes at most a fixed number of records (`order by received_at, id limit 50`), oldest
  first; the next run takes the rest.
- **Claim a record where you consume it**: a queue table's `claim` (above), or a read `for update skip locked` in the
  transaction that writes it (`sql: 'write'`), so a row another session holds waits for a later run and blocks nothing
  behind it.
- **Each record is its own work.** Run it in its own transactions, inside a `try`: a failure adds one to the record's
  `attempts`, keeps a fixed step code in `last_failure` (never the error's message, which can quote a value), and the
  run goes on with the next record. Rethrow when `ctx.signal` aborted: that failure is the attempt's, and the next
  run meets the record as it is. So give each external call a deadline of its own inside the attempt's
  (`AbortSignal.any([ctx.signal, AbortSignal.timeout(ms)])` for a `fetch`; `ctx.mail.send` adds `ctx.signal` itself,
  so it takes only `AbortSignal.timeout(ms)`): a call that hangs then fails its record, not the run.
- **A backoff per record.** `claim` sets it for you. Without a queue table, a failure sets the record's
  `next_attempt_at` one minute ahead, doubled per attempt up to an hour (`now() + least(interval '1 minute' * power(2, attempts), interval '1 hour')`), and a run takes only records
  whose time has come (`where next_attempt_at <= now()`). Kicks start runs seconds apart: without the wait, a short
  provider outage spends every attempt of a record at once. Set it, with the attempt, in the transaction that claims
  the record before the call (the test e-mail), and a run that dies during the call waits too. A record a person
  revives (a resend) is due at once again.
- **A dead state.** A record that failed `MAX_ATTEMPTS` times is dead: the batch skips it, the job logs it once by its
  id (never an address), and an operator fixes or deletes it. Give the record a way back when the cause can go away
  (a resend revives a dead delivery).
- **A key on every external call**, derived from the record: the e-mail's `idempotencyKey`, a provider's request id.
  A provider that deduplicates then acts once per key, however often the job hands the call over. A retry sends the
  same request under the same key: keep what it needs in the row until the call is known done (sealed, when it holds a
  secret).
- **A retry only where the transport allows it.** Mark the record `sending` before the send. A run that finds it still
  `sending` (a crash, a lost answer) sends it again only when `ctx.mail.capabilities.idempotent` holds, and otherwise
  makes it dead: the e-mail may have arrived, and a second one cannot be taken back. A failed send goes again only
  where `ctx.mail.mayRetry(error)` holds, and is dead at once otherwise; one whose `outcome` is `not_sent` returns to
  the state it had before `sending`.
- **Each step recorded before the next effect**, so the next run finishes a stopped one.
