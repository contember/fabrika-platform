---
id: 0065
title: An application on Cloudflare runs in one Durable Object per environment, over its SQLite or Postgres through Hyperdrive
status: proposed
date: 2026-10-22
---

# 0065 — An application on Cloudflare runs in one Durable Object per environment, over its SQLite or Postgres through Hyperdrive

## Context

A contract application on Cloudflare booted without a database: `@fabrika/db` ran on Postgres over Bun.SQL only, so
`ctx.db`, jobs, public procedures, webhooks and file kinds were refused at deploy. The paved road (`examples/crm`)
did not run on Cloudflare at all.

The framework promises an application's author more than statements. A handler runs in one transaction that commits
only after its output passed validation ([ADR-0012](0012-fabrika-app-runtime.md)); `getForUpdate` reads a row and
writes it later in the same transaction; a job's lease fences its writes; a webhook delivery completes in its
handler's transaction; a file reference is released when the transaction rolls back. All of that needs an
interactive transaction: one that stays open across the handler's awaits and rolls back as a whole.

The databases Cloudflare offers a Worker:

- **D1** runs statements and atomic batches. It has no `BEGIN`, so no interactive transaction.
- **Hyperdrive** reaches a Postgres outside Cloudflare, pooled per transaction. The data layer stays one dialect and
  keeps Postgres's roles, row locks and throughput, but the installation's operator runs the database on another
  cloud, and every statement crosses to it. Some applications already have such a database, or need more than one
  object's thread, Postgres's own tooling, or `database`-level isolation between roles.
- **A Durable Object's SQLite** runs in the object's own thread, next to its code. `ctx.storage.transaction(async)`
  is an interactive transaction: it rolls back across awaits, including a `fetch`, and the object serves no other
  event while it is open. Measured on a live account (2026-10): `BEGIN` in `sql.exec` is refused; a 10 s transaction
  commits, a 40 s one resets the object; 1000 concurrent small transactions finish in under a second; a Worker in
  Vienna reaches an object in Frankfurt in 15 ms (p50).

A Durable Object does not move, and placement cannot put a Worker next to one. A request that crosses from the Worker
to the object for every statement pays that latency per statement, and cannot hold a transaction across the calls.

A Worker can be placed near the database it calls (Smart Placement), and a Hyperdrive connection keeps a Postgres
transaction open across a handler's awaits, so an application on Postgres keeps every promise above without the
object.

## Decision

**On Cloudflare, an application environment runs in one Durable Object, which boots the application and owns its
SQLite database. The Worker serves the SPA and link mounts' files and runs relay handlers itself (§9), and forwards
every other request to it. An application that states `database: { kind: 'postgres', … }` in its config runs instead
in its Worker over Postgres through Hyperdrive, and its object only runs the jobs (§10).**

1. **One object per `<app>@<env>`.** The application's Worker exports the object class; its `fetch` forwards every
   request but a static or a relay one (§9) to the object named by the environment, and its `scheduled` handler forwards the repair tick (§5). The object
   boots the application once and runs every handler but a relay's (§9), job and webhook delivery itself, so a transaction never crosses
   a network hop. The Worker asks for the object with the files bucket's location (`FABRIKA_APPLICATION_LOCATION_HINT`:
   a relocated bucket's, else the installation's hint, written by the deploy when either is set), so Cloudflare is
   asked, best effort, to create a new object in that region instead of near its first caller; an existing object stays
   where it is.
2. **The invocation transaction is `ctx.storage.transaction`.** `@fabrika/db` runs on a `DatabaseEngine` of its
   dialect; the SQLite engine compiles with a SQLite compiler and opens each transaction through the object's storage.
   A row lock is not needed: the object serves no other event while a transaction is open. The handler runs inside the
   transaction's callback, from its first statement to its commit (`InvocationTransaction.enclose`): while the callback
   runs, the object's own outgoing I/O started outside it is not sent until the transaction ends, so a handler
   awaiting I/O outside the callback would wait for its own transaction to end. A transaction opened inside the callback
   nests as a savepoint (workerd's `ActorSqlite::ExplicitTxn`) and commits only with the enclosing one. A transaction
   longer than the platform's limit resets the object, so a handler keeps slow I/O out of its transaction, as it does
   on Postgres. A read-only invocation (a query, an export) is not enclosed: each of its statements runs in a
   `storage.transactionSync` of its own, which holds nothing across an await and rolls back a statement whose cursor
   reports `rowsWritten`, below the data layer's refusal of every write. The object serves other events while a query
   awaits, so two of its reads may see different committed states, as under Postgres's READ COMMITTED; a writing
   transaction excludes every other event, so a read never sees uncommitted data.
3. **The application's migrations are SQLite and run in the object.** An application on Cloudflare writes its
   migrations in SQLite; the object applies the framework bundle `fabrika` (`@fabrika/db/migrations-sqlite`) and then
   the application's bundle when it boots, in a ledger of its own, before it serves a request. Timestamps are UTC ISO
   text, booleans 0 or 1.
4. **The object answers only its own Worker.** Every forwarded request carries the environment's proxy secret, which
   the object verifies, so another Worker on the account that binds the exported class reaches nothing. Control issues
   the secret per environment because the provider declares the `ControlProvider.applicationHopSecret` capability; the
   deploy writes it as a Worker secret.
5. **Jobs run on the object's alarm, armed from durable wakes.** Every job's pending work is a row of
   `fabrika_wakes` (a `cron` row at its next fire per declared job; `kick`, `claim` and `retry` rows beside it). The
   alarm is a projection, never state of its own: the earliest due wake of a job whose lease is free or expired, or the
   earliest expiry of a held lease (the deadman). Every transaction that changes a wake or a lease recomputes it and
   calls `setAlarm` or `deleteAlarm` there; on a SQLite-backed object the alarm commits and rolls back with the
   transaction. The alarm's own work is the one exception: its startup repair on a cold instance and its takes arm
   nothing, and it arms once, after the last of them. An alarm names no object, so each object records in its KV (`fabrika:object`, outside the SQLite a dump
   carries) the name its first verified event reached it under; `alarm()` runs jobs only in the object whose recorded
   name is the one ordinary traffic reaches, and only in its `open` maintenance mode, and otherwise returns without
   re-arming. Then, per job with a due wake and in one transaction, it reaps an expired holder and takes the lease
   without waiting (or marks the job pending), and hands each taken lease to `waitUntil`; after the last job it arms
   the alarm once, at the next wake, in a transaction of its own, however it ends while the object is still `open`. Cloudflare bills each `setAlarm` as a row written, so
   an alarm sets it once, not once per declared job. A take arms nothing: an alarm that ends before its arm (an
   eviction) is retried by the platform, and one whose arm fails re-arms as below; either finds the taken lease's
   expiry among the wakes. It consumes no wake. A run owns the wakes due when it took
   its lease, marked in that transaction (`owned`); a wake written or merged into afterwards is not its, except a cron
   wake scheduled again, whose next fire its finish schedules. Only the transaction of that run's fenced finish consumes
   or retries what it owns, and a finish or a reap leaves none owned, so a crash at any point leaves the wakes or a held
   lease whose expiry is armed. It never throws, because the platform stops retrying an alarm after six failures:
   on an internal error in `open` it re-arms 30 s later and reports `AlarmFailed` to Operations; a transition that
   restricted the object meanwhile is no error. A wake within 50 ms is waited
   for, because `Date.now()` is pinned between I/O, so no run starts before its wake. A run the alarm started retries
   durably: a failed attempt keeps its wakes, moves them to now + backoff and counts the attempt; past the job's
   `retries` it is reported failed and its cron wake advances to the next fire. Each attempt is one segment: the IAM
   exchange and the handler end before it by a finish reserve (30 s, at most a tenth), and no finish starts past it;
   the lease then expires and its reap runs the job again. An exchange the attempt stopped waiting for still counts in
   the drain, and the next attempt asks IAM afresh. The Worker's cron trigger forwards the repair tick (and
   the object repairs once when it boots): it reaps every expired holder, a removed job's too, deletes the wakes of an undeclared job or of a changed expression,
   inserts each missing cron wake at the next fire, keeps an overdue one so missed fires coalesce into one run, and
   re-arms. It arms the first alarm of an environment nobody called and recovers an alarm whose retries ran out. A kick
   writes a `kick` wake in its site's transaction, due now by the database's clock or at its `at`, so it commits with
   the writes it follows; a kick without a time also runs in the object after its commit, inline, and
   `ctx.kick(job, { at })` writes only the wake. A claim that leased rows sets its job's `claim` wake in its fenced
   transaction to the next row it could claim, at least 1 s ahead (at once after a claim that filled its limit); the
   claims of one attempt keep the earliest, and its first replaces what an earlier run left. The alarm takes no job
   whose lease holder owns every due wake, because that run consumes them, and a run failed past its inline retries
   consumes the wakes it owned. On Bun the same wakes drive one timer per serving process: a write lowers it in its
   transaction by the delay on the database's clock, the 60 s job check refreshes it and finds a wake another container
   wrote, and it kicks each job with a due wake through the kick path, so the lease admits one run; crontab still runs
   the schedule. A wake the timer was lowered for but a refresh cannot see yet, its write still committing, is looked
   for again within 15 s.
6. **Files are R2 objects.** The provider binds a bucket per application environment; the object's file store is R2.
   The bucket is created near the installation's location hint (`FABRIKA_CLOUDFLARE_LOCATION_HINT`), when it sets one;
   an older bucket elsewhere is moved by a person's `relocate` operation (ADR-0070 §12).
   A kind that scans its uploads is refused on Cloudflare until a scanner runs there.
7. **`ctx.sql` runs on SQLite under text rules of its own.** A Durable Object has no roles, so the boundary under an
   application's raw SQL is what runs before and around it: workerd's authorizer (no `ATTACH`, no `PRAGMA` that writes,
   no `_cf_*` table, no transaction statement), the maintenance fence on every write, and the tag's text rules over a
   SQLite lexer (`lexSqlite` in `@fabrika/platform-node/sql`, beside Postgres's): one statement, a read or DML first
   keyword, values only as `?N` parameters it binds (a `?`, `:x`, `@x`, `$x` or `#x` the text writes is refused), and no
   `fabrika_*` or `sqlite_*` name in any spelling, a string included, because SQLite reads `FROM 'name'` as a table.
   There is no function list on SQLite: its built-ins reach nothing outside the database. A `'read'` site's statement
   runs in a `transactionSync` of its own, also inside a writing invocation, and one whose cursor reports
   `rowsWritten` rolls back and fails the invocation. An application migration runs verbatim, so the checker refuses
   one that names a `fabrika_*` table but `REFERENCES fabrika_files`, the file column's key (`cloudflare-framework-name`),
   and an `INSTEAD OF` trigger, which would make a read-only view writable ([ADR-0072](0072-a-view-is-a-read-only-table.md),
   `cloudflare-view-trigger`).
   The provider deploys a site that declares `sql` from the release that serves it (`servesRawSql`, `0.9.0-dev.5`) on
   and refuses it for an older pin, whose boot would refuse it.
8. **The platform's services stay on D1.** IAM, Control and Operations write through repository operations that are
   atomic per statement or batch ([portability surface](../reference/portability-surface.md)); they promise no
   interactive transaction, serve every application of the installation, and keep D1's export, Time Travel and
   read replicas.

9. **The SPA's files are Workers Assets the deploy stages.** Workers Assets gives a Worker one directory, and a
   contract may declare several SPA and link mounts, each with a build directory of its own. When the application
   Worker declares no `assets`, the deploy binds `ASSETS` to a directory beside its config and, after the
   application's build, copies each mount's directory into it at the mount's prefix, the most specific mount owning a
   path, without what the mount's own `.assetsignore` excludes (wrangler's rules, which read only the uploaded
   directory's root) and without version control metadata; the binding is asked for the request path as it is, and for a path that names no file for the mount's
   `index.html`. A Worker that declares its own `assets` keeps them.

   **The Worker answers a static request itself.** A GET or HEAD whose endpoint, selected by the planner over the
   bundled artifact's table, is an SPA mount, its bare prefix or a link mount's shell reads no data and writes nothing,
   so it never needs the object: a file, a page route's `index.html`, the browser config, the caller document, the web
   app manifest and icons, the share bootstrap. The Worker builds those endpoints once per isolate from the artifact
   the build bundled (its digest checked against `FABRIKA_CONTRACT_DIGEST`) and the environment, without the
   application's module, and serves them with the object's own code: the proxy's endpoint decision checked, a
   credentialed mount's token verified through the `IAM` binding and its caller and requirement authorized, the
   header policy applied. Any refusal or failure, and every other request, goes to the object untouched, so every
   error answer stays the object's. Measured on a production installation before this change, a cold first load spent
   about 0.5 s of each page's HTML and 0.7 s of a 1 MB chunk in the hop to the object and its Assets pass-through, and
   a static request that met a booting object waited for its boot.

   **The Worker answers a relay request itself, and the object runs only its steps**
   ([ADR-0100](0100-an-application-relays-a-streamed-request-outside-its-transaction.md)). A request whose selected
   endpoint is a relay row streams a large body and waits on an upstream, which in the object would hold every other
   request's storage and put the body in the one object's memory. The Worker plans the request over the bundled
   artifact, checks the proxy's `X-Fabrika-Endpoint` against the selected row and runs the relay's handler outside any
   transaction; the object never sees the body. Each `ctx.run.<step>` is a `POST` from the Worker to the environment's
   object with the proxy secret and `X-Fabrika-Relay-Step: <mount>.<step>`, carrying `{ input }` and answered
   `{ result }` or the error envelope. The Worker removes that header from every request it forwards, as it removes
   `X-Fabrika-Tick`, so only its own call carries it, and the object honours it only after the proxy secret. The
   maintenance barrier admits a step as a write. A step runs within the object's handler limit (at most 25 s).

10. **An application may choose Postgres through Hyperdrive.** The author writes
    `database: { kind: 'postgres', provisioningSecret: '<SECRET>' }` in `defineApp`, with string literals. The
    environment's operator supplies the Postgres cluster: the secret, set in Control per environment, holds the direct
    (not pooled) URL of a role that may create roles. SQLite stays the default, an environment's database never changes
    once a run of it deployed, and nothing changes for an application that does not choose Postgres. Control's record of
    runs decides that, not the publication, which precedes the provider: an environment whose every deploy failed may
    still change its database, so a first deploy on a platform that could not read the choice does not strand it. What
    such a deploy left in the earlier store stays there
    ([Cloudflare platform](../reference/cloudflare-platform.md#hyperdrive)).
    - **Control reads the choice statically** from the root `fabrika.config.ts` and records `storage: 'postgres'` in the
      access snapshot; the field is not the contract's `database: 'owned'`, which is refused beside it
      ([ADR-0098](0098-an-application-on-a-foreign-runtime-owns-its-database.md) rule 8). The approval page says that the environment's
      backups are its operator's, and a data-changing migration on a protected environment waits for a person, as on
      Zerops.
    - **The deployer provisions, never the checkout.** The isolated build copies `db/migrations/*.sql` and the
      framework's migrations at the application's release into the bundle as data, and asks the application's CLI for
      the `cloudflare-postgres` entry (`fabrika app build --database=postgres`). The step `provision-database`, between
      `provision-resources` and `deploy-worker`, runs those migrations from the runner's own code over the provisioning
      URL ([ADR-0086](0086-a-cloudflare-deploy-builds-without-credentials-and-deploys-without-repository-code.md) holds), creates the schema
      `app_<id>` and the environment's own migration and runtime roles, sets the runtime role's default `search_path` to
      the schema, and writes the Hyperdrive config `<prefix><env>-<app>-database` over the runtime role with caching
      disabled, read back before any Worker binds it. The runtime role's password derives from the provisioning
      credential, so an ordinary deploy rewrites the config with the password the role already has. The runtime role
      has two slots granted alike, so a changed credential is a rotation: the deploy reads which slot the config holds
      from the config itself, sets the other to the new derived password and moves the config to it; a later deploy ends the old slot's login (before
      its migrations, or in `retire-database-role`) once the database records that the config has held the new slot
      for 15 minutes and no session of the old one, whenever it started, is busy or was active in the last 15 minutes. That never
      fails a deploy, nor waits for its Worker: a retirement it cannot make now is a warning the next deploy retries,
      and until it is made every run ends with a notice that says when a deploy makes it and the statement that makes
      it by hand. Until then both slots log in, and the config never holds a password its role lacks. A credential
      changed again before that retires the old slot first once the record qualifies, and otherwise waits for it. The
      provisioning needs Postgres 15 or later. A slot whose password was changed in the database, a disabled login (both slots, or the one the config holds, which
      no credential turns back on), a slot disabled between its preparation and the config's move to it, or
      a rotation overtaken by another credential with no record of the earlier one is refused before any migration or
      password write. The provisioning URL is read from a secret only and
      reaches no log, the sandbox, the checkout or the Worker; a variable of its name is refused by Control and the
      runner, and its value is refused under any other secret or variable, a variable before the build gets it.
    - **The build checks the schema on a throwaway PostgreSQL 18.** `fabrika db codegen --verify` reads a live database,
      and the environment's URL never enters the build. So the build's check step creates an empty cluster in a private
      temporary directory, behind a random password and a unix socket alone, migrates it from scratch with the
      application's `fabrika db migrate`, verifies the committed schema types on it, and stops and removes it, also after a
      failure or an abort. It runs as the build user, without network (ADR-0086 holds), and matches what the Zerops build
      does ([ADR-0043](0043-validate-and-render-one-zerops-descriptor-meaning.md)). A migration that does not apply to an empty
      database fails the build under its own name, before the environment's database is touched. The runner image carries the
      server binaries; a build on a machine without them fails and says what to install, and never skips the check.
    - **One environment per schema, roles per environment.** `COMMENT ON SCHEMA app_<id>` carries
      `<installation>/<app>@<env>`, written when the schema is created and compared on every deploy. A foreign marker,
      or an unmarked schema on a first deploy, fails closed, so two environments, or two installations, never share a
      schema: each environment needs a database of its own. Roles belong to the cluster, so they are the environment's:
      `mig_<id>_<hash>` and the runtime slots `dml_<id>_<hash>` and `dm2_<id>_<hash>`, the hash over the application and the remote environment
      `<prefix><env>`. Environments in separate databases of one cluster share no role and no password; a role of the
      environment that is used in another database (the same remote environment elsewhere) is refused before it
      changes. The marker names the installation by its IAM issuer's host; the operator rewrites it after that domain
      changes ([Cloudflare platform](../reference/cloudflare-platform.md#hyperdrive)).
    - **The Worker serves, the object schedules.** The platform binds `FABRIKA_DATABASE` (the Hyperdrive config) and
      Smart Placement; an authored `hyperdrive` or `placement` is refused. Each request gets a postgres.js client of its
      own (at most 3 connections, unprepared), which ends after its `waitUntil` work; the schema is the runtime role's
      default `search_path`, checked on the isolate's first connection. A client that lost a connection in use is not
      used again: its later statements fail at once with SQLSTATE `08006`, and the next event opens its own client, the
      alarm that retries a failed job attempt (§5) included; in-process retries of a job run share the run's client, so
      after a loss they fail at once and the job's next run takes the work. The object (`FabrikaJobObject`, bound as
      `FabrikaApplication` under the same `v0001` class) stores nothing: its alarm is lowered by a wake notice from the
      Worker and re-armed at most 60 s ahead while the contract has a job, and it takes leases and runs due jobs over
      Postgres, as Bun's timer does (§5). Relays run in the Worker; a private service is refused on Postgres.
    - **No ops channel.** The environment has no ops row, no maintenance barrier, no Data Studio, export, import,
      backup or restore by the platform: the cluster is the operator's, and Control answers those operations a 409 of
      type `operator_database`.
    - **Suspension is a switch on the Worker.** Closing the object would stop only the jobs, so "Take offline" writes
      `FABRIKA_SUSPENDED` as a binding of a new version of the application Worker, deploys it again with an immediate
      Durable Object code update, and reports the environment offline once Cloudflare serves that version alone at 100%
      with the binding. The Worker then answers everything but its static files 503 and the job object runs nothing,
      as the SQLite object does in `closed`; a deploy of the suspended environment writes the binding again, and
      `resume` removes it. Control writes only to a Worker under the application's own name, so a deploy refuses an
      authored application Worker named otherwise than `<app>` or `<app>-…`; an environment under another name could
      not be taken offline. It touches no database role: cutting the data off too is the operator's `NOLOGIN` on the
      slot the config holds, which a deploy then refuses until that slot logs in again. It is an availability state of the environment's own runtime, like the maintenance barrier,
      and decides nothing about who: the proxy's enforcement decision is untouched (ADR-0022). The Worker reads it from
      `POSTGRES_DATABASE_SINCE`, the release Postgres starts at, so every Postgres environment honours it.
    - **The release gate.** The deploy and Control refuse a Postgres environment whose application pins a release below
      `POSTGRES_DATABASE_SINCE` (`packages/provider-cloudflare/src/postgres-gate.ts`), whose entry would run on the
      object's SQLite beside an empty database; `release:validate` refuses a gate that names a release tagged without
      the `@fabrika/app/cloudflare-postgres` runtime.

## Consequences

- The paved road runs on Cloudflare: `ctx.db`, jobs, kicks, webhooks, public procedures, relays, files and signed
  tokens. Cloudflare refuses a request body above the zone plan's limit before the Worker runs: 100 MB on the Free and
  Pro plans, no more than a relay's largest `maxBytes` (100 MiB), so there a relay receives at most what the plan
  admits.
- `@fabrika/db` has two dialects. Every framework statement has a SQLite text beside its Postgres one, and its tests
  run on both; the guard and the scoped query surface are shared.
- An application environment's throughput is one object's: one thread, about a thousand small requests a second.
  An application that needs more is not served by this road.
- An environment's data lives in one location, chosen when the object is first created; moving it is an export and an
  import.
- Operators read an environment's data in the dashboard's Data Studio. Control exports, backs up and imports an
  object's SQLite over the ops channel
  ([ADR-0070](0070-data-protection-of-an-application-environment-on-cloudflare.md)).
- Local runs and tests need Lopata 0.30 or newer, which implements an object's `storage.transaction` over
  `bun:sqlite` and nests it as workerd does.
- A static request neither wakes the object nor waits for it, and the object's thread serves only the
  application's calls. Building the static endpoints costs each new Worker isolate its first GET's parse and digest of
  the artifact (tens of ms for 200 endpoints), the same work the object's boot does. Each isolate also holds its own
  copy of IAM's key set: its first credentialed static request asks the `IAM` binding for it, and again once the
  600 s cache expires, where before only the environment's one object did; a cold page load whose chunk requests
  arrive in parallel at a new isolate may each ask, because workerd shares no in-flight I/O between requests. It is the framework's Worker,
  so an environment gets it when its application raises its framework pin and deploys; a platform upgrade alone
  changes no generated file, variable or binding, and an older framework's Worker keeps forwarding everything.
- An application declares no `assets` for its SPA. An existing environment converges on its next deploy: a Worker
  without `assets` gets the staged directory, and one whose committed config declares `assets` keeps serving from it.
  The staged layout is the request path, which an older object asks for unchanged, so only the `index.html` of a deep
  link needs the framework that asks for `<prefix>/`.
- The object runs from framework 0.9. An application on an older release keeps its stateless Worker: Control names the
  release it read the application with, and the deployer gives that Worker no object, bucket, tick or hop secret, and
  refuses what it cannot run (jobs, webhooks, public procedures, installation mail, token purposes), as before
  ([ADR-0062](0062-a-platform-release-serves-older-framework-releases.md)). On its first deploy at 0.9 the provider adds
  the object class, its migration and the bucket.

- An environment on Postgres through Hyperdrive (§10) runs in its Worker, near its database, at the throughput the
  operator's cluster gives. It pays a network round trip per statement, and its operator runs and backs up the
  cluster. A local deploy refuses `CLOUDFLARE_API_TOKEN` in `pipeline.secrets` or `pipeline.vars`, because it reads
  declared values from its own environment, where that name holds the operator's token.
- The Postgres road rolls out in two releases: the first parses the snapshot's `storage` without writing it, so a
  Control rolled back from the second still reads what it wrote, and refuses to publish or deploy a Postgres
  environment, so the rollback never moves one onto an empty SQLite; the second ships the runtime and names itself in
  the gate. A platform upgrade alone changes nothing for an environment on SQLite. Removing a Postgres environment
  deletes its Hyperdrive config once its Workers are gone and leaves the database, its schema and roles to the operator,
  naming them; platform backups for such an environment are a backlog item. Rotating the provisioning credential is a deploy, with no downtime; an environment provisioned before the second
  runtime slot existed gets it, unable to log in, on its next deploy.

## Alternatives considered

- **D1 with batches.** Loses the interactive transaction the framework promises; every handler would have to be a
  single batch, which `getForUpdate`, fenced jobs and validated output cannot be.
- **Hyperdrive to an external Postgres for every application.** Keeps one dialect, but needs a database outside
  Cloudflare and a network hop per statement for every installation. It is the opt-in of §10, not the default.
- **The application's own `fabrika db migrate` in the runner, with the provisioning URL.** It would run checkout code
  beside a credential, which ADR-0086 forbids; the deployer runs the migrations as data instead.
- **The schema check in the deploy, over the provisioning URL.** The migrated database is right there, but the check
  runs the application's own CLI, so it would put checkout code beside the credential, as above, and a stale schema would
  be found only after the environment's database was migrated.
- **A schema per application, shared by its environments.** Cheaper for an operator with one cluster, but a stage
  migration would change production's data; the schema marker refuses it.
- **The Worker handles the request and calls the object per domain operation.** Fewer round trips than per
  statement, but no transaction spans two calls, so the handler's transaction cannot be the object's.
- **An `ASSETS` binding the application declares, which the checker or the deploy requires.** It cannot serve two
  mounts with different directories from one Worker, and it leaves each application to repeat a line the contract
  already implies.
- **Placing the Worker next to its object.** Placement hints move a Worker towards a backend it calls, not towards a
  Durable Object, and do not affect a call to one.
