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
object, or the nodes its relations reach. `liveReach` turns the capability into topics and names each gap, a change that
could alter the answer and that none of them tells. **It errs one way only: whatever no topic matches exactly adds none**
and leaves a gap, so the page also asks by the clock. Where a caller's relations reach is read from the database once for a request, by the same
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
for a log; a page that shows it asks by the clock.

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
only, and nobody is granted that node. The readers of a row of such a key ask by the clock. A longer text where a person's
id should be is nobody's, and is not written.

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
([ADR-0062](0062-a-platform-release-serves-older-framework-releases.md)). Its deploy logs that there are none, and its pages
ask by the clock.

**The way back below that release leads through a deploy without `realtime`.** The older release checks the database code
at every `fabrika db migrate` and refuses what no migration declares, so it does not migrate a database with live triggers.
The page that approves `realtime` says so.

**Inside a migration no change is written down.** An application deployed is a new release to every page, so they load
again anyway, and a backfill of a million rows would only slow the migration down. Whom it takes access away from nobody
knows, so it ends everybody's, as below.

**One row of the table says whose triggers stand**: the number of their form and a hash of what they were made of, which the
step writes once all of them are in place. Each migration puts "none" there in its own transaction, and so does the step
before it touches a trigger. A release that does not find its own there tells of no change. Its triggers may be gone, or
those that stand may leave out what its own rules let people read by.

**The same row decides what a page may be granted**: topics only where the table names the triggers of the release that
grants them, looked up after the validity of the grant began, and where they have stood since before it began. A deploy ends
everybody's access once, however many migrations it has. A page that came back between two of them, or a query that ran
across the second one, would otherwise hold a grant that nothing takes back, though that one may have taken its reader's
access away.

**The digest of a contract leaves the triggers out** (`tables.*.live`), as it is worked out of what the digest already
covers. Control reads the contract with its own release and the application with its own, and a release that improves the
triggers must not make the same contract look like another.

**So the application does not work out by itself which triggers are its own.** Where the platform puts them in place, the
deploy names them to the application that it starts (`FABRIKA_LIVE_TRIGGERS`), and that is what it looks for in the table.
Where its own release does it, in `fabrika db migrate` or at the boot of the object, it knows the name. The number of the
form says whether it can read what they write, and either of the two may be the older one. So it moves when a release writes
something that an older one would miss or take for something else, and also when a release relies on something that older
triggers do not write, such as an end they do not name. A test holds it to the triggers of one contract. So a platform of
another release changes nothing until the form moves, and then the application tells nothing instead of something wrong.

**A release that tells nothing says so.** A deploy under way is the ordinary reason, so it says nothing for ten minutes.
After that a deploy failed, an old process is left, or the two releases do not fit. Then the log and the operator get
`live_triggers_not_ours` with the reason, once an hour from each process, not at each write. What nobody will ever tell is
deleted after ten minutes in this state too.

### How it is told

Every site that writes (a request, a webhook, a step of a relay, a job and the claim of its queue) reads what the triggers
wrote down, as the last statement of its transaction. After the commit, and beside the answer, it asks the views, tells
the hub the fingerprints and deletes the rows. A transaction that was rolled back wrote nothing down. On Postgres the same
message first runs what was deferred to the commit (`set constraints all immediate`): a deferred trigger may write too, and
whom it takes access away from has to be known before the answer.

- **What was not told waits in the table.** The process may die between the commit and the hub, the hub may be away, and
  `psql` tells nobody. The next write of a process, whatever it writes, or the next page that renews its connection, finds
  what is older than 5 s and tells it. A page renews twice a minute, so wherever somebody listens somebody tells, and no job
  polls the database. A transaction whose last change is ten minutes old is deleted untold: whoever holds a grant by then
  read the rows later. Only whose access it took away is kept until it was told.
- **A change has one name, whoever tells it, and is told by itself**, so the hub hears it once, and one that the hub refuses
  holds up no other.
- **The views are asked after that, by one round at a time in a process**, about all that came meanwhile, for two seconds
  each at most on Postgres. So a view that takes 300 ms holds one connection, however much is written, and its readers hear
  a moment later than the others. Whoever wrote waits, after the answer, for the round that asks about its own rows and for
  none after it. A job is over before that, with its lease free. What a view does not answer nobody asks again, nor what a
  process that died had yet to ask: those readers find out by the clock.
- **A process remembers only what spares work**: when it last looked, which rows a view is still to be asked about, that a
  round is under way, and when it last said that it tells nothing. A Worker may forget all of it after each request. Then
  it looks with every write, several requests ask a view at once, the readers of the rows find out by the clock, and it
  says it more often. No promise rests on any of it.
- **Many rows are one word.** Where a transaction changed more than 200 of the innermost nodes under the same one, such as
  the tasks of a project, the hub hears one topic for all of them instead of each by its name, beside that of the project.
  Whoever may read all tasks of the project is granted it with each of them, so the page of one task reads again, whatever
  task it shows. Whoever may read that task alone hears nothing, as a word would be about the others too, and their page
  reads when its grant ends, after five minutes at most. An import then takes little of what the hub remembers, and
  a page that was away for a moment still learns what it missed. It is counted for each node and each stream by itself:
  how a change is told says nothing of what else changed elsewhere, and a thousand rows changed inside say nothing where
  what is shown outside stayed as it was.
- **One transaction takes a tenth of what a hub remembers at most**, 10,000 topics. Where more are left, the innermost nodes
  are one word under every other node, and past that nothing is told for what lies deepest: whoever looks at one place
  reads it when their grant ends. The same goes for rows that are for one person each, as a notification for everybody, and
  for access that so many people gained: none of them is told by name. Only up to there does how a change is told say nothing of what else changed: past it one
  row changed in a project is told as many, so whoever may read all of the project learns that a transaction was large, and
  not where or what it changed.
- **That the hub forgot is not told to a person from outside.** It forgets when others change much at once, which is not
  theirs to know. They hear what is still known, and what was forgotten with their next grant. Everybody else reads anew.
- **The page names its own connection** in `Fabrika-Connection`, and the hub hands it on as the change's `origin`, only to
  that connection. A page is not told by whom something changed.
- Where an environment runs no hub, nobody listens, and what a request or a job wrote down is deleted with its own
  transaction. What `psql` wrote and the end that a deploy wrote stay: a few rows, which the next hub is told of.

### What a page is granted

**A query's answer carries what its page may be told of**, and nobody declares it. The data layer keeps which tables the
query read and by which capability. Once its transaction is over, the policy turns that into topics, and the answer brings
them beside its `result`: `{ result, live: { grant, for, ends?, poll? } }`. The page hands the `grant` to the hub as it is.

- **Only a page that waits gets one**: a person's request that names the page's connection in `Fabrika-Connection`, or `-`
  before there is one. Every other answer is what it was, to the byte, also in an application with `realtime`. So are an
  answer that is no success, a file, and what a mutation, an agent, a share link or an export is answered.
- **A grant says nothing to whoever holds it.** It is the person, the fingerprints of the topics, when the query started and
  until when it holds, signed under the environment's key. Neither a table nor an id is in it. It is in the body, since a
  person on thirty projects who reads five tables is granted 181 topics, 2.8 KB, and a proxy may take no more than 4 KB of
  headers. A grant has 500 topics at most, and the nodes a person reaches are looked up to the same number, also for an
  answer about one of them. Whoever is past either hears only that they gained access to something, and asks by the clock.
- **It holds for five minutes at most**, and no longer than the person's token, the soonest end of a relation it took to ask
  (`confers.expires`), whether anything was read by it or not, and what the query says itself (`ctx.live.until(date)`). Where one of the last two comes
  first, the answer says `ends`: what the page shows is over then, and it drops it before it asks again.
- **What the data layer cannot see, the query names.** Beside a statement of its own (`ctx.sql`), a view or a service, a
  query says `live: { reads: ['notes'] }`. That is no way around a policy: which rows of `notes` it is told of is still
  what its own capability reads. It speaks of the tables it names, of views and of services: another table that is read by no
  capability is asked for by the clock, as are another application, an address outside and a file whose scan has no verdict
  yet, which changes no row of its table. `live: false` says that its page needs no more than the clock. A query of people that
  declares `sql` and says neither keeps the application from starting (`live_reads_missing`). A statement that
  `ctx.sql.scope` bounds is of the rows the query names: with `notes.published` it is told of those alone. The row of
  `ctx.caller` counts as read where it is a view's or its table says `live: false`; any other table's own row is told to
  its person, whatever they look at. Whom IAM knows no name stands for: with `ctx.members.list()` the clock asks as well.
- **Somebody from outside is told what they may read, or what the application shows of a table** (`notes.published`), and
  that only at the nodes their capability or `ctx.live.nodes('project', ids)` names. Who that is, the person's token says,
  never the address they came by.
- **Whatever could change untold is asked for by the clock**, and the answer says `poll`, without a reason: a reason names
  a table. The author hears it instead. The test kit prints each query that is not live all the way, with the table and
  the reason, and keeps them in `kit.live.polls`. A query that is granted nothing because it reads at too many places fails
  in a test (`live_scope_too_wide`) and is asked by the clock where it is deployed, or an application would lose a screen
  the day it gets one project more.
- **It never fails the query.** It is worked out after the query's transaction, on a connection that is free again, and
  where the database does not answer, the page asks by the clock and the log says `live_answer_failed`.
- **The triggers that stand decide, not the contract.** After each such query one statement looks whether they are the
  release's own and have stood since before the query began. Where not, the page gets no grant at all and asks by the
  clock. The database has a clock of its own, so two spans are compared, how long they have stood and how long ago the
  query began, and no difference between two clocks counts.

### What a page does with it

- **Whatever a page may wrongly take for fresh ends in one more read, never in one too few.** It reads a query again when a
  topic of its grant changed after the read began, when the change came while the request was under way, and by the clock
  when the hub was not heard for a while.
- **Its own change it hears too, by the name of its connection**, and reads nothing for it when the read began after its
  last write was answered. A write whose answer never came may be committed at any time, so nothing is skipped then.
- **It shows the hub its grants anew after a gap**, and no list of what it had heard: the hub answers what changed since
  each was read. A person from outside is told no such thing, so their page reads what it shows.
- **What it shows ends when the person's right to it does**, also while a new read is under way, was refused or got no answer:
  until the page has all of the new answer, the end of the old one counts.
- **Both ways to run a page do the same**: the hooks, and `connectLive` for one with a store of its own, which names what it
  shows and is told which of it to read again.
- **A test sees what a page is told.** `kit.live(person)` waits for a change or proves that none was heard, and
  `kit.live.audit()` fails a write that changed an answer nobody was told of. It finds what a query with SQL of its own
  forgot to name, which nothing else can know.

### Access taken away

A page holds what it was granted for up to five minutes. A person who lost their access would hear, for that long, that
something goes on where they may no longer look. The application need not remember to say it: **a row that gives access
says so when it goes.**

Such a row is a source of a relation (`confers`), the row of another table that holds the person's id where the relation
names it by a path, and the row `caller` reads where that is a table's, not a view's. `live: { access: { person, when, columns } }` declares any other: a
membership that a view reads, or a guest's row with what it lets them see in `columns`. Its trigger names the person, not
what they lost: `-#<person>` when the row goes, names somebody else, ends sooner, no longer meets its condition or moves
under another node, and `+#<person>` when it gives something more. A row that ended by itself more than a day ago does
neither, so clearing away old ones disturbs nobody. A trigger never reads another table, so a person at the end of a path is
looked up after the commit, and a row on such a path that changes its key says itself whom it held. Of the row `caller`
reads, every change of a column that a rule compares counts: the application compares the value it has read, and the
database may hold it in another form (JSON) or take two spellings for one. A person it still admits connects once more.
`ctx.live.close(person)` writes down the same, so it is told as surely. The end of a single connection is told once: that
person keeps their access, and where the hub does not take it, the page goes on until the proxy refuses it (ADR-0105).

- **What is promised: once access was taken away, a page of that person may hear only of a change whose look for ends began
  before that was committed.** It hears that something changed. It hears of nothing later and never what it was, and the
  server refuses to read at once.
- **Right before a change is told, the teller looks for ends in the table and tells every one**, whoever wrote it down and
  however lately, and takes it out. While one cannot be told, nothing is told at all: the pages read again when their
  grants run out, and the log says `live_publish_failed`. That is the one order to keep, whichever process tells and
  whatever failed before, also for an end of a site that wrote nothing else, one of `psql`, and one that was committed while
  a view was asked. The person's page drops everything it shows and comes back with what it may read now.
- **The look and the change are two steps**, since the database and the hub share no transaction. An end that is committed
  in between comes after the change. With one hub, as on Cloudflare, that is heard only where the hub did not take the end
  by then: one it took has closed the connection.
- **The answer of the write waits for its own ends**, for two seconds at most. So once the one who took the access away
  sees it done, nothing more reaches the other person. If the hub does not answer in time, the end waits in the table, and
  the grants run out by themselves.
- **Where several processes hold connections, all of them hear ends and changes in one order** (Bun on Postgres, ADR-0105),
  that of `NOTIFY`. A process tells its own pages of its own changes only once it heard them there too. So the same is
  promised, and it is wider in one thing: such a change may come although the end was taken and the answer given, for as
  long as another process lags behind the line. Waiting until each process says that it is done would need a list of who is
  there, which nobody has for certain.
- **A deploy ends everybody's access once** (`-*`). A migration may delete a membership without a word, and the release
  before it may let people in by a relation that the next contract gave up, whose rows nobody watches any more. Neither
  says whose access ended. So the first migration, and the first trigger that the step touches, write down the end of
  everybody, and so does an end by a relation that the release telling it does not know, as after a rollback. The hub closes
  all connections, and takes neither a grant nor an admission from before that. Most of these people lost nothing, so their
  pages keep what they show, connect again after 5 to 8 s, each at a moment of its own, and read.
- **A grant is good only under the contract it was decided by.** A deploy that changes nothing but which action or role
  reads a table migrates nothing, and the triggers stand as they stood, so nobody's access ends by it. The digest of the
  contract is therefore signed into every grant, and the hub of the next release answers `stale` to one of the release
  before. Its page reads again, and whoever may read no more is refused.
- **So does a restore and an import.** The rows are then of another time or another object, while the hub remembers the
  time before. On Cloudflare the object keeps the maintenance generation it last opened at beside its rows, where a restore
  takes it back too. An object that opens at another one writes `-*` before it serves anything, also after a maintenance
  that changed nothing. A Postgres that its operator restored says nothing by itself, so writing `-*` is a step of the
  restore ([application-runtime.md](../reference/application-runtime.md)).
- **An end whose person cannot be looked up is the end of everybody**, such as one that names a key by a value that the
  column's type does not take since. Waiting for it would hold back every change.
- **After that the release before tells of nothing**, as the row that says whose triggers stand is not its own. Its pages
  ask by the clock until they load the next release. After a rollback the step puts the older triggers and the older row
  back, which ends everybody's access once more, and that release tells again, also what waited.
- **An end told late ends what was opened up to the moment it is told.** Nothing says when a transaction was committed, and
  until then a connection was admitted by what it took away. A page that came back meanwhile connects once more.
- **A write that was under way does not come after it either.** A change carries the time its teller knew that it was
  committed and before it asked whom it is for. The hub tells nothing of a change to a person whose access ended after that
  time, neither at once nor when they come back.
- Whoever gained something hears one topic of their own, and their page reads again.

Not covered at once: a relation that ends because a condition in another table's row changed, a view's list without a
declared `access`, and a role taken away in IAM. Somebody whom the proxy no longer admits at all loses the connection
within 70 s; somebody who stays with fewer roles keeps what the connection holds until its grant ends, 300 s at most
(ADR-0105).

## Consequences

- A query that a page waits for asks the database twice more, after its transaction: since when the triggers stand, and
  where its caller's relations reach and how the nodes it names are spelled. One whose capability is of the whole
  application asks the first alone.
- A grant is dropped with the end of any relation of the person that the query's capability may rest on, also one that
  this answer did not need. The page then reads again a little sooner than it had to.
- An application turns `realtime` on, and its pages hear of whatever any writer changes. Nobody writes a topic by hand.
- **Every write of a live table costs more.** The trigger reads the changed rows once and writes a few rows of topics. In a
  table of 300,000 rows with `readers`, on Postgres, one insert took 0.1 to 0.2 ms longer (median), and a statement of
  10,000 rows about half as long again. The view was asked for 2 ms after the commit. Asked in the trigger it had made the
  same insert 1.5 to 3 ms longer, all of it inside the application's own locks.
  An import pays for each row: over 50,000 rows about 6 µs of the server's processor time where one statement inserts them,
  8 µs where one inserts 500, and 18 µs where one updates them all, on top of the 20 µs that the write takes itself. Such an
  update is about twice the work, and that is known: every row is compared with what it was. To read the topics back and
  make them fewer takes 2 µs more. Measured on macOS, on a busy machine.
- A narrow right makes a stream of its own, so a table with many conditions is told under many names. The application
  pays for that with each write, and a reader with several of those rights subscribes to several topics.
- A relation whose rows a view lists refreshes by the clock, or costs a query after each transaction that wrote the table.
  That is the price of a view: it can say anything.
- **A transaction is told by its statements.** A row that somebody could read only between two of them, inserted open and
  closed by the next, is told as one that came and went, though nobody saw it. A row for few people is written as such at
  once. Readers of a view are asked about after the commit, so they are told of what the row became.
- Taking access away from many people at once ends all their connections, a hundred in one message, and their pages all
  come back and read. It is meant for a list of members, and an import into one is a deploy or `psql`.
- A deploy with a migration or with other triggers ends every connection once or twice, and once more when the Bun
  processes are replaced. Each time costs a page one handshake and one read of what it shows.
- **Ids are compared byte by byte**, as the proxy and IAM compare them. Where the collation of a column that names a node
  takes two spellings for one (`citext`, `NOCASE`), a row spelled otherwise than its node is told under a name nobody
  listens to, and its readers find out when their grant ends. So does a person whose id a row spells otherwise than IAM, and
  so do the readers whom a view on SQLite lists by a foreign key of another type than the key, with a text the key's type
  would write differently (`'007'` for `7`).
- **Not told:** `truncate` on Postgres, and on SQLite the row that `insert or replace` removes. Neither is a statement the
  data layer writes.
- The triggers of an application on Postgres on Cloudflare come from the release of the platform that deployed it, and the
  topics of a read from the release the application runs. As long as both know the same form, they work together. Once it
  moves, the pages of every application on the other one refresh by the clock until the two are brought together.

## Alternatives considered

- **Take the triggers from the artifact that the application's build wrote.** Control and the application would have one
  source. But the build runs the application's code, and what decides who hears of a change would come from there. Control
  reads a contract by itself for that reason (ADR-0050), and the approval page shows what it read. Comparing the two would
  bring back the question whether they agree.
- **Every query declares what it depends on.** It would be wrong the first time somebody adds a join, and wrong towards
  telling too much where the declaration is wider than what the caller reads. A query names only what it reads past the
  data layer, and the policy still decides.
- **The hub asks the application what a page may hear.** The grant then needs no signature, but the hub needs the
  application, and the question a second evaluation of an answer that is already gone.
- **A frame that takes single grants back.** The page would keep the rest. But the hub knows no names, the page would have
  to say which of its screens are left, and a grant that was missed leaks. Ending all is one thing that either happened or
  did not, and access is taken away seldom.
- **Keep an end that a release cannot read until one tells it that can.** It was built. It needed to be known when the
  other release is gone for good, and that is a guess: ten minutes after the write was one, and a transaction open for longer
  than five broke it. And it did not see the migration that deletes a membership at all.
- **A number of a person's access in the database**, moved with each change and compared with each grant. It would catch
  what no hub heard. An update of one row for each person makes two writes that take away the access of the same people
  wait for each other, or fail, and grants end within five minutes anyway.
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
