---
id: 0106
title: A change is told only to whoever reads all of it
status: proposed
date: 2026-12-25
---

# 0106 — A change is told only to whoever reads all of it

## Context

A page of an application with `realtime` holds a live connection
([ADR-0105](0105-an-open-page-learns-of-a-change-over-a-live-connection.md)), over which the hub says that something
changed. Two things are open: how the hub learns of a change, and who may hear of which.

**A write has many authors.** A handler, a job, a webhook, a trigger of the application's own, a person in `psql`. What
the handler reports misses the others, and what it forgets to report nobody notices until a page is stale.

**That something changed is content.** A page whose list did not change, but which was told that it may have, learned that
there is a row it does not see. A count of such messages is how busy a hidden project is, and their times are when.
Reading again and finding nothing new is not a harmless miss: it is the leak. A table here can keep something from a
reader in six ways (a node they hold no grant on, a row an action does not admit, a column of an action of its own, a
relation narrower than the action, a list a view makes, a row of one person), and a change must not leak through any.

## Decision

**A trigger writes down each change as topics, and a read is subscribed only to the topics whose every row and column its
reader may read.** The two are worked out of the same table policies, so an application declares nothing.

### A topic

A topic is a _stream_ at a _node_: `notes@project/o1/p1` says that something of `notes` in the project `p1` of `o1`
changed.

- **A node** is a value of a dimension the table lies in, with every value above it, so two projects of one id in two
  organizations are two nodes. `@*` is the whole table. A row is told at every node on its chain, from the whole table
  inwards, so that a project's page and an organization's page each subscribe to one topic, however many rows they show.
- **A stream** is what one right reads. The rows of an action with a condition (`when`) are a stream of their own,
  `notes?<hash>`, and so are the rows a relation narrows further (`relationWhen`). A column with a read action of its own
  belongs to `notes:<hash>`. The plain `notes` carries every row and the columns everybody who reads the table sees. Whoever
  holds two actions with a condition each sees no column that names its readers, even one that names both, as no one
  action reads all their rows. Such a column belongs to a stream of its own too.

A row that enters a stream or leaves it is told there as well: a note that is published appears, and one that is hidden
disappears, without a word about what it was before. A change of a column that a stream does not carry is not told in it.

So nobody declares which column splits a table. What can be judged from the row itself, its policy already says. What
cannot be is not told: the page refreshes it by the clock, every 15 s, as every page does without a connection. That is

- a condition that reads another row or the time,
- rows that a view lists (`access`), unless the application asks for its readers by name (below),
- rows another row reveals (`reveals`, `readThrough`), and rows under a node that only a deeper grant reaches.

### Who hears a topic

A read knows the capability it ran with, and that says which rows it reads: every row (`@*`), the nodes of its scope, one
object, or the nodes its relations reach. `liveReach` turns the capability into topics and says whether they are the
`whole` of it. **It errs one way only: whatever no topic matches exactly adds none**, and the read is not `whole`, so its
page also asks by the clock. Where a caller's relations reach is read from the database once for a request, by the same
rows and conditions that the reads themselves use. So is the node of an id: two organizations may use one, and the
database may take a differently spelled id for the same. A node is named as the database spells it, or not at all. Where no
table owns the dimension there is no row to ask, and an id is taken as it stands, unless it is a uuid or a number written
as no column of that type prints it.

**The name of a topic never leaves the application.** It holds a table, a node and at times a person, and that alone says
what there is. The hub and the page know a topic by its fingerprint under the environment's key (ADR-0105).

**This is held by a test that knows nothing of topics.** `live-topics.test.ts` writes random rows into an application
that has every form of the policy once, and asks some two thousand reads what they answer after every one of them. A
reader whose topic was written while their answer stayed the same was told of something hidden; one whose answer changed
while no topic of theirs was written has a stale page. Both fail, on both databases.

### What an application may declare

Nothing has to be. Two things that change without being news:

- **`live: { ignore: ['…'] }`** names columns whose change is no news to anybody, such as the time a row was last opened.
- **The version column** moves with every write of its row. Where the row has columns that are ignored or kept for some
  readers, a new version alone would tell the others that one of those changed, so it is news only when none of them did.
  A page then keeps the older version until it reads again; a write with it is refused as any write with an old version is.

`live: { person: '…' }` names a column with the one person a row is for. A change of a row with a value in it is told to
that person alone, though others could read the row. A column with a read action of its own cannot say it: whom the change
is told to would say what the column holds. **`live: false`** says that nobody hears of the table, which is right
for a log.

**`live: { published: { when: { state: { eq: 'out' } }, columns: ['title'] } }`** is for what the application shows to
people who may not read the table, by a view or a query of its own: a stream `notes.published` of the rows that condition
admits, told when one of those columns changes. The condition reads the row alone, as a trigger has nothing else at hand.
The version column cannot be among them, or it would say that a column nobody showed them changed.

**`live: { readers: ['<relation>'] }`** is for rows that a view lists, such as a conversation whose members each read from
the day they joined. No topic fits all its members, as a message that one of them must not see would be told to them too.

- **The trigger asks nobody.** It marks the row, `messages%member=<nodes>/<key>`, and whoever delivers the change asks the
  view who reads the marked rows, **once for a transaction and after its commit**, then tells those people by name. The
  write pays for one more row, and nothing waits for the view while the write holds its locks. A view lists a row by its
  key alone, so where another node has a row of the same key, only the marked one is told of.
- **Whoever has lost the right by then is not named**, even when the write began while they still had it. Nor is anybody
  told that a row left the view: their page finds out by the clock, as before.
- **A view that fails takes no write with it.** Whoever delivers logs the error with the names of the table and the view,
  each time, and the readers' pages ask by the clock. The other choice, the view inside the trigger, was built and
  measured. A write would then fail for a reason that is not its own, or the trigger would have to swallow the error.
- **An import asks about nobody.** A transaction that marks more than 100 rows for one view, or tells more than 1,000
  topics, is not asked about, and where the view answers with more than 1,000 pairs of a row and a reader, none of them
  is told. All of them learn of it by the clock, within 15 s, as they do of everything without this declaration. A person
  changes some rows at a time, so a larger write is an import or a backfill, and the limits keep what is asked after one
  transaction to a few milliseconds and what is told of it to one message to each hub.

The approval page of a deploy says which tables nobody hears of, which are told to one person, what is published, and which
views are asked for readers, which widens who learns that something happened. **None of these moves the digest of the contract**, so that page is where they are seen.

### Where it is written

`fabrika_live_changes` holds a topic once for each transaction, so a write of ten thousand rows into one project is a few
rows there. The table is created in every application and stays empty in one without `realtime`: a framework migration
cannot ask what the contract says.

On Postgres one trigger function for a table judges a whole statement at once over its transition tables. On SQLite there
are none, so a trigger for each event judges row by row; a policy whose rights would make it larger than the 100 KB that a
Durable Object takes for a statement gets several.

**A topic is a name and no text for people, so it is compared byte by byte** (`COLLATE "C"`), whatever language the
database sorts by. A large write compares its topics many times over, and by the rules of a language that was more
than half of what the triggers cost it where it was measured. It also lets a table have columns of collations of their own.

**A trigger function has no rights of its own** ([ADR-0017](0017-service-owned-postgres-migrations.md)): it runs with those
of whoever writes. Where a foreign key deletes or changes rows in its turn, Postgres does it as the owner of the table, and
since Postgres 18 the triggers of those rows run so too. The runtime role has every right a function needs. A role made by
hand that may write a live table needs `SELECT` and `INSERT` on `fabrika_live_changes` as well, or its writes fail.

**A trigger function takes its operators, functions and types from `pg_catalog` alone.** Its search path is fixed and it
names every table with its schema, so what it does depends on nobody's session. That is the only `SET` clause the check of
ADR-0017 lets a function have, and only one of these.

**A topic has 2,000 bytes at most**, as an entry of an index on Postgres takes 2,704, and a longer one would fail the
write, also the deletion of a row from before the triggers. A row in a node of a longer name is told for the whole table
only, and nobody is granted that node. The readers of a row of such a key ask by the clock.

**The triggers follow the contract, not the migrations.** They are the only database code that no migration declares, all
of it under `fabrika_live_`, which a migration may not use. The step that puts them in place is run

- on Postgres by the deploy, after the last migration and after the runtime role got its rights, from the approved
  contract; by `fabrika db migrate` locally, from the contract's source. The version still serving writes through the first
  trigger the moment it stands, so it has to hold the right to `fabrika_live_changes` by then,
- on SQLite by the object's boot, in the transaction of its migrations, from the contract of the release that boots.

It compares the catalog with what the contract asks for and touches only a table that differs, so an ordinary deploy
takes no lock for it. A contract without `realtime` asks for nothing, so taking the declaration away takes the triggers
with it, and an application that never had it is not changed by a line.

**It drops triggers and trigger functions, and nothing that could hold data.** One under the prefix that the contract does
not ask for was left by another release or made by hand, and either way it writes on every change of its table, so it goes
and the log names it. A table, a view, a sequence, a type or any other routine there stops the deploy with
`live_triggers_foreign` before anything is changed. Only after a rollback is it left as it is and logged: a later release
of the framework may have such a table.

**A write never fails because of a trigger.** A migration may drop a column that a trigger reads, make another type of it, or
rename the label of an enum that a condition names, and the version still serving would then fail on its next write.
Postgres checks the body of a function only when it runs. So the migration's own transaction ends by running the live
function of each table whose columns it wrote over an empty copy of the table, taken back at once, and drops the triggers of
one that fails; after a change of an enum it runs them all. The step puts them back in their new form. What is written in between is told to nobody, and a page asks again when its grant ends.

**A deploy does not end well while a live table has no triggers.** Where a migration took away a column that the contract
still reads, the step fails with `live_triggers_missing`, and so does the deploy. It fails with `live_triggers_unfit` where
the new functions do not run on an empty copy either. It says so before it changes any trigger, so the release that serves
keeps those it has. A step that failed for another reason is made up by the next deploy, which compares the catalog again
though it has no migration to run. One case is let through: after a rollback the database is ahead of the release, which its
ledger shows, and may not fit the older contract. Refusing it would take away the way back. The log then names the tables,
and their pages ask by the clock.

On SQLite it is the object that does not boot without them, so no request meets a live table that tells nothing. A deploy
waits for that boot where it brings a migration (ADR-0069); one that changes the contract alone ends before the object
boots, as it did, and a failed boot shows as any other does.

A release whose contract does not read says nothing of its triggers. It is not migrated where the database has any
(`live_triggers_unread`), because its migrations might drop them, and nothing would say which to put back. An
application that never was live migrates as before.

**An application pinned to a framework release from before `fabrika_live_changes` gets no triggers.** On Cloudflare with
Postgres the platform's release writes the triggers and the application's brings the table
([ADR-0062](0062-an-application-may-run-an-older-framework-release.md)). Its deploy logs that there are none, and its pages
ask by the clock.

**The way back below that release leads through a deploy without `realtime`.** The older release checks the database code
at every `fabrika db migrate` and refuses what no migration declares, so it does not migrate a database with live triggers.
The page that approves `realtime` says so.

**Inside a migration nothing is written down.** An application deployed is a new release to every page, so they load
again anyway, and a backfill of a million rows would only slow the migration down.

**The digest of a contract leaves the triggers out** (`tables.*.live`), as it is worked out of what the digest already
covers. Control reads the contract with its own release and the application with its own, and a release that improves the
triggers must not make the same contract look like another.

## Consequences

- An application turns `realtime` on, and its pages hear of whatever any writer changes. Nobody writes a topic by hand.
- **Every write of a live table costs more.** The trigger reads the changed rows once and writes a few rows of topics. In a
  table of 300,000 rows with `readers`, on Postgres, one insert took 0.1 to 0.2 ms longer (median), and a statement of
  10,000 rows about half as long again. The view was asked for 2 ms after the commit. Asked in the trigger it had made the
  same insert 1.5 to 3 ms longer, all of it inside the application's own locks.
- A narrow right makes a stream of its own, so a table with many conditions is told under many names. The application
  pays for that with each write, and a reader with several of those rights subscribes to several topics.
- A relation whose rows a view lists refreshes by the clock, or costs a query after each transaction that wrote the table.
  That is the price of a view: it can say anything.
- **A transaction is told by its statements.** A row that somebody could read only between two of them, inserted open and
  closed by the next, is told as one that came and went, though nobody saw it. A row for few people is written as such at
  once. Readers of a view are asked about after the commit, so they are told of what the row became.
- **Ids are compared byte by byte**, as the proxy and IAM compare them. Where the collation of a column that names a node
  takes two spellings for one (`citext`, `NOCASE`), a row spelled otherwise than its node is told under a name nobody
  listens to, and its readers find out when their grant ends. So do the readers whom a view on SQLite lists by a foreign
  key of another type than the key, with a text the key's type would write differently (`'007'` for `7`).
- **Not told:** `truncate` on Postgres, and on SQLite the row that `insert or replace` removes. Neither is a statement the
  data layer writes.
- The triggers of an application on Postgres come from the release of the platform that deployed it, and the topics of a
  read from the release the application runs. The two may differ after an upgrade, so whatever promises a page that it will
  be told has to look at the triggers that stand, not at the contract alone.

## Alternatives considered

- **Handlers say what they changed.** Every write needs a second statement of what it did, nothing checks it, and a job
  or `psql` has none. The policy already knows the answer for every row.
- **Logical decoding of the write-ahead log.** It sees every write without a trigger. It needs a replication slot, which
  a managed database may not give, keeps the log while nobody reads it, and exists on Postgres alone.
- **Tell every reader of the table and let the page find nothing new.** The simplest, and exactly the leak above.
- **Let the hub ask the database whether the reader may see the row.** It would hold the topic back exactly. It is a query
  for each change and each open page, in a process that has no database on Cloudflare, and the answer is a decision about
  access made outside the endpoint that makes it.
- **Split a table by a column the application names** (`visibility`, say). It covers one form of a condition, and a wrong
  declaration leaks. The conditions are in the policy, so the split can be exactly them.
- **Ask the view in the trigger, who reads the row.** Nothing would be left for later. But every write waits for it, holding
  its locks, a view that fails takes the write with it, and SQLite, which has no trigger for a statement, would ask once
  for each row.
- **Migrations that create the triggers.** Every change of a policy would need one, an older migration would create a
  trigger of an older policy, and an application that turns `realtime` off would keep them.
