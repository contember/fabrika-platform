# @fabrika/cli

The single public `fabrika` executable. It parses the top-level `platform`,
`app`, `namespace`, `control`, `env`, `operations`, `agent`, `builder`, `db`, `job`, and `connect` command areas, resolves one provider where a
command has one, then delegates to an installation or provider package. It
contains no provider implementation and never branches on a provider id. `src/namespace.ts` is the Control RPC
half of `fabrika namespace`: the provider's `NamespaceCli` plans and builds the namespace, this package holds
Control's origin and credential, calls it and prints, so no provider depends on `control-contract`.

## The `control` area

`src/control.ts` is the operator's non-browser client for the Delivery control
plane ([ADR-0033](../../docs/decisions/0033-operate-the-control-plane-from-the-cli.md)).
It is the ONE area that resolves no provider and loads no installation module,
because the control API is provider-neutral. `--provider` reaches it only to
label the envelope a registration carries.

- It adds no server surface: every verb is one procedure of `ControlRpcContract`,
  called through the same `createRpcClient` the console uses. A procedure is
  reachable from both clients or neither.
- Output contract, as in `zops`: stdout carries DATA ONLY, progress and errors go
  to stderr, `--json` prints the result verbatim. An empty list prints no row and says
  so on stderr. A `failed` namespace or run is an answer, not an error: the exit code
  stays 0 and stderr names the command that follows up (`namespaces reconcile`, `runs log`).
- Credentials come from the ENVIRONMENT ONLY and have no flag, so they cannot
  reach a CI log or a process listing. The origin is not a credential and takes both.
- **Two credentials, one transport.** `controlTransport` sends `FABRIKA_CONTROL_KEY` when it is set. Otherwise it sends an
  access token from the device grant that `FABRIKA_CONTROL_CREDENTIAL_HELPER` holds (`src/control-oauth.ts`,
  [`cli-device-grant.md`](../../docs/reference/cli-device-grant.md)), for the one resource the request calls.
  `control auth device` obtains that grant. Its invariants:
  - the refresh token goes to the helper and never to stdout or a message;
  - a refresh runs under the per-origin file lock in `$XDG_CACHE_HOME/fabrika/control-credentials` (lock, `get`,
    refresh, `store`, unlock), because IAM rotates the token and revokes the grant on a replay; a dead holder's lock is
    taken over only under the `.takeover` guard;
  - neither a device code nor a refresh token is sent again after a lost answer;
  - IAM is found from Control's origin through RFC 9728 and RFC 8414 metadata, with no redirect followed, and every
    endpoint must sit on the issuer's https origin;
  - a Control bearer never leaves Control's origin, and the `admin` grant's never leaves IAM's (`FABRIKA_IAM_RPC_URL`).
    `connect` uses the same grant for Control's RPC.
- `connectControl` is the one Control client, shared with the `env` area. It parses the origin before the key goes
  anywhere: `https:`, or `http:` to `localhost`, `*.localhost` (RFC 6761 loopback), 127.0.0.0/8 or `[::1]` only, and scheme, host and port alone (no
  userinfo, path, query or fragment). It follows no redirect. A JSON answer that carries `FABRIKA_CONTROL_KEY`, also
  behind a JSON escape, is dropped whole, and every error the area raises has the key cut out (`withoutControlKey`).
- `control key issue` is the bootstrap: a fresh installation's provisioning key is
  held in env and never in the DB, so the proxy — which resolves bearers through
  IAM's `mintFromKey` — cannot admit it. The command mints a DB-backed key instead.
  `--expires-in` is required and at most `MAX_KEY_LIFETIME_SECONDS` (30 days), the
  bound IAM enforces; the CLI checks it first only to say so before the call.
  `FABRIKA_IAM_RPC_URL` is IAM's PUBLIC origin; the private hostname services use
  between themselves resolves only inside the provider's project, so the help text
  and the unreachable-IAM message both say so. The origin passes the same check as
  Control's (`credentialOrigin`: https or loopback http, origin only) before either key
  is read into a request, and a redirect is refused, never followed.
- `external-apps` and `oauth-clients` are the exception to "one procedure of `ControlRpcContract`": they call IAM's
  `IamAdminRpcContract` at `<FABRIKA_IAM_RPC_URL>/admin/rpc` (`iamAdminClient`), with FABRIKA_IAM_PROVISIONING_KEY as the
  bearer, the credential Control's own IAM provisioning client sends ([ADR-0089](../../docs/decisions/0089-oauth-clients-are-registered-in-iam-at-runtime.md)).
  The origin passes `credentialOrigin`, no redirect is followed, an answer that echoes the key is dropped and every
  error has the key cut out. `put` reads the whole record from `--file` and checks it with the contract's predicates
  before anything is sent; `external-apps get` prints that same file. Without the key, `iamAdminClient` sends an access
  token of the person's `admin` device grant (`auth device --preset=admin`, ADR-0049 rule 2), whose refresh token the
  helper holds under IAM's origin and which is refreshed against IAM's own metadata (`iamAdminOAuthBearer`); the key
  wins when both are set.
- `namespaces create` commits the plan it just read, never a second derivation —
  the console's two-step form has the same rule for the same reason.
- `apps variables` writes an app's operator-set values, and a name the app's
  artifact does not declare is REFUSED rather than stored
  ([ADR-0035](../../docs/decisions/0035-the-platform-owns-the-application-iam-issuer.md)).
  A platform-owned name — the IAM issuer, the release, the Operations keys — is
  refused too: the deploy writes those.
- `apps secrets` writes an app's secrets, whose values are write-only. `put` reads
  the value from STDIN only (one trailing newline dropped) and refuses a terminal,
  an empty value and a `--value` flag, so a value never reaches argv or shell history.
  No verb prints a value: `list` shows scope, name and storage, and a refusal has the
  value cut out. A deploy that refuses a platform-owned secret name names
  `apps secrets delete` as the fix.
- `register` CREATES; a changed manifest goes through `apps environments put`,
  which replaces one environment's envelopes and clears every placement field
  left out. Both are one procedure of the contract, so neither invents a merge.
- `register --worker-dir=<path>` registers the application root inside the checkout (`workerDir`, which only a
  Cloudflare deploy reads; `app register` refuses the flag), checked and
  normalized as the console checks it: relative, no `..`, no whitespace or control character; the root is left out.
  The CLI has no verb that changes it later: the console's build settings do (`apps.update`).
- `--cross-origin=<origin>` is the one REPEATABLE option (`Flags.repeated`; every other option keeps its last value):
  the flags given are the environment's whole cross-origin list on `register` and `apps environments put`. Unlike the
  placement flags, `put` without it keeps the stored list, and a lone empty `--cross-origin=` clears it; an empty one
  beside another is refused. Every option takes `=<value>`, which is why clearing is the empty value, not a `--no-` flag.
- `app register` compiles the manifest in memory and sends the create-only request `register`
  builds (`registerCompiledManifest` in `src/control.ts`). Control may answer either verb with an approval request
  (`directWrite`: the link and exit 75, or `--wait`). The router loads the app code in the `app`
  area — provider inference included — and hands over only the provider and the compiled text; the
  `control` area still loads no app code. That code can read the environment, so either phase's
  message has `FABRIKA_CONTROL_KEY`'s value cut out before it is reported.
- `register` and `app register` with `--variable`, `--secrets-stdin` or `--deploy` create ONE `setup` request
  (`sendRegistration`) instead of calling `register`, and answer as a waiting write does (exit 75, or `--wait`). Secrets
  come as a JSON object on stdin, read before the compile; no refusal quotes the input, and a Control refusal has every
  value cut out. The fingerprints on stderr are the CLI's own.
- `control access request-people --file=<changes.json>` passes the file's lists on as one `people` request. The application
  and environment come only from the flags, and Control alone parses the lists and refuses a key it does not know.
- `control dump` (`src/dump.ts`) is one `data.dump` call and a download of the link it answers: into a new `0600` file
  (refused before the link is spent when the path exists), under `<file>.partial` until the body is whole, with no
  redirect followed. The link reaches no output and no error; a transport error is reported as the fact only.
  With `--backup=<id>` it reads the manifest link first, downloads the data under the same rules and writes a new
  SQLite file with `@fabrika/app/dump`'s `writeDumpSqliteFile` (imported only by this form), which checks each part's
  digest, each table's count and hash and the foreign keys, and leaves no file when any check fails.
- **Do not add source-connection verbs.** Creating a GitHub App connection needs a
  human principal (ADR-0029); the console owns it.

## The `env` area

`src/data.ts` reads and operates one application environment's data through Control
([ADR-0069](../../docs/decisions/0069-control-reaches-an-application-environments-object.md),
[ADR-0070](../../docs/decisions/0070-data-protection-of-an-application-environment-on-cloudflare.md)): `inspect`
(`data.view`, or `data.content` with `--content`), `maintenance`, `operations`, `recover`, `backups`, `backups schedule`,
`restore --at=<time>`, `relocate-files` (ADR-0070 §12), `move-into-jurisdiction` and `erase-originals` (ADR-0113 §5) and `import <file.sqlite>` (ADR-0099),
each one `data.*` procedure but `import`, which is two. `erase-originals` without `--confirm=<digest>` only reads. It resolves no provider.

- It uses the `control` area's client (`connectControl`): the same origin rule, environment-only key, no redirect and
  dropped key-carrying answers. Every diagnostic has the key cut out.
- An answer is parsed before it prints: the view by `@fabrika/auth-core`'s strict `parseOpsView` / `parseOpsContentView`,
  an operation or a backup by a projection of its DTO's known fields (a field an older Control lacks gets a default
  only where the field is newer than the procedure) (ids are UUIDs, an error code is Control's
  snake_case rule, the coordinates are the ones asked about). An operation's kind and step are open words, not a closed
  list: a newer Control's prints as it is named, so `operations` keeps listing an environment after Control adds one.
  A command that prints one operation names its `filesRefusal` (a files request refused for good) on stderr.
- Human output and every diagnostic have control characters removed but tab and line feed: the content view's boot
  failure text is the application's own. `--json` prints the parsed value.
- `import` asks `data.imports.upload` for its presigned links, dumps the file with `@fabrika/app/dump` (imported only
  by this command), `PUT`s the data and then the manifest under Control's dump id, and starts the import with
  `opsImportDigest` of that manifest. With `--files-from=<env>` it checks the file's stored-file keys before asking for
  links (`storedFileKeys`, refused when there are none or past `IMPORT_FILES_KEYS_MAX_BYTES`), then dumps with
  `dumpSqliteFileWithStoredFiles`, which reads the keys in the dump's own read transaction, `PUT`s those as one line
  each to the third link, and names their SHA-256 and count in the start's `filesFrom`; a Control that hands no third
  link refuses the flag before any upload.
  The links are credentials: no output or error names one, a transport error is reported as the fact only, and a link
  that is not https (or http to loopback) is refused before anything is sent.
- A 501 means the control plane's release does not offer the procedure: the command exits 1 and says retrying will not
  help. A failed or running operation is an answer: exit 0, and stderr names the follow-up command.

## The `operations` area

`src/operations.ts` reads Operations through the console's `/operations/api/rpc`, the typed `OperationsRpcContract`
the console's Operations pages call: `issues`, `issue <id>`, `releases` and `health`. It resolves no provider and
holds no write: a triage, alert or health-check procedure is never reachable from it.

- The transport is the `control` area's (`controlTransport`): Control's origin, FABRIKA_CONTROL_KEY from the
  environment only, no redirect, a key-carrying answer dropped, the key cut out of every diagnostic. Operations
  verifies the console app's token, so the key is a `px_` key of the console app.
- Operations answers a key without `operations.read` with empty lists, as it answers one scoped elsewhere. Each
  command therefore first asks Control's `consoleAccess` (what the console's navigation asks) and exits 3 when the key
  holds `operations.read` in no scope.
- `--app`, `--env` and `--service` select sources. `issues` and `releases` take one `sourceId`, so a selection must
  match exactly one source of the `sources` answer; several is a usage error that lists them. `health` filters its
  whole answer.
- Answers are parsed by projections of the contract's DTOs (`z.ZodType<Dto>`), so a field a newer Operations adds is
  dropped. Issue and event text is the application's users' and code's, and agents read it: `issues` and `issue` print
  their rows between two lines that call them untrusted data and share one random marker (`emitEventText`); human output
  strips control characters, turns a tab or line break inside a cell into a space and cuts a cell at `CELL_LIMIT` and
  the rows at `ROWS_LIMIT`; `--json` prints the parsed value with every string cut at `JSON_STRING_LIMIT`, DEL, C1
  controls and line separators escaped too (`JSON.stringify` escapes C0 only), and a note on stderr.
- Stable exit codes (`OPERATIONS_EXIT`): 0 answered, 1 call failed, 2 usage, 3 the key (missing, refused, no
  `operations.read`), 4 not found. `runOperationsCli` returns the code and takes its environment, fetch and output as
  `OperationsIo`; `packages/operations/src/__tests__/cli-read.test.ts` runs it against the real operator RPC on the
  Cloudflare Worker adapter.

## The `agent` area

`src/agent.ts` gives an agent access to one deployed application as the person who approves it
([ADR-0090](../../docs/decisions/0090-a-device-grant-reaches-an-application-as-the-person.md),
[`cli-device-grant.md`](../../docs/reference/cli-device-grant.md#with-the-cli)). It calls neither Control nor a provider.

- It runs `control-oauth.ts`'s device grant and refresh as IAM's client `agent-cli`, with every invariant of the console
  grant above. IAM is found from the application's own resource metadata.
- **One stored grant per IAM, origin, scope and set of actions** (`agentCredentialKey`): a helper keys by origin alone, so each grant gets an
  origin of its own under `.invalid`, and an application that names another IAM finds no grant to send there. Changing that key orphans every stored grant.
- `--action` needs `agent_action_scopes_supported` in IAM's metadata: every command stops without it, before anyone is asked
  or a refresh is spent.
- The access token never leaves the process: `call` sends it to the application's origin alone, follows no redirect, and
  drops an answer that repeats it. stdout carries the procedure's `result` only.
- `mcp` (`src/agent-mcp.ts`) relays an MCP client's stdio messages to `<origin>/mcp` and answers what the proxy answered.
  stdout holds JSON-RPC lines alone: a note goes to stderr. It knows no tool and checks no access, so it never needs an
  update with an application; keep it so.
- `packages/local-stack/__tests__/agent-login.e2e.test.ts` runs `login`, `call` and `mcp` against IAM and the proxy.

## The `db` area

`src/db.ts` serves an application's database schema, run from the application root
([ADR-0017](../../docs/decisions/0017-service-owned-postgres-migrations.md)). It resolves
no provider. The runner is `@fabrika/platform-node`'s application wrapper and the
renderer is `@fabrika/db/codegen`; this file only parses arguments and reports.

The dialect is `@fabrika/check`'s `applicationDialect`, read statically from `fabrika.config.ts` (`targetAt`): an
application whose config default-exports `@fabrika/provider-cloudflare`'s `defineApp` is on SQLite, in its Durable
Object ([ADR-0065](../../docs/decisions/0065-an-application-on-cloudflare-runs-in-one-durable-object-per-environment.md)),
and every other one, a missing config included, on Postgres. A Cloudflare config whose `database` chooses Postgres
through Hyperdrive (`database: { kind: 'postgres', provisioningSecret }`) is on Postgres as well. `src/config-database.ts`
(`settleTarget`) is that read: `@fabrika/check`'s `applicationTarget`, as Control and the checker read it, refused when it
names a `database` it cannot read, and checked against the loaded config where the read cannot follow it (`unsettled`, or
always in `app build`). On SQLite no command needs a database URL or `FABRIKA_APP_ID`: `migrate` refuses and `codegen`
runs the migrations in memory. `db-cloudflare.test.ts` holds those paths and that a Zerops application, and one on
Postgres through Hyperdrive, keep their own.

- `db new <slug>` writes `db/migrations/<UTC YYYYMMDDHHMMSS>_<slug>.sql`, the name the
  checker's `migration-name` rule accepts, and never overwrites.
- `db migrate` is the template's `run.initCommands` entry. It validates the files before
  it connects, then runs the wrapper's `migrate`: the provisioning credential
  `FABRIKA_APP_DATABASE_URL` creates and checks the role family, and the files are applied as
  the migration role `app_<id>` over ONE connection (the advisory lock is session state)
  (ADR-0017). It applies the framework's tables (`@fabrika/db/migrations`, bundle `fabrika`)
  before `db/migrations/`, then puts the contract's live triggers in place (ADR-0106), which it works out of the source
  with the static reader and never by loading a module; tables that do not read leave the triggers as they stand,
  and a release (`FABRIKA_RELEASE`) with such tables, or with a contract that does not read, migrates no live database.
  `codegen` reads the catalog with the provisioning credential. On SQLite `db migrate`
  refuses and says why: the object applies the migrations itself when it boots. On Postgres through Hyperdrive it
  takes only a loopback database (`isLoopbackHost` of `@fabrika/platform-node`): the deploy provisions each
  environment's database with roles and a schema marker of its own, and this command's `app_<id>`/`run_<id>` and
  unmarked schema would make that environment's first deploy refuse it. The refusal names the recovery (drop them) and
  never the URL.
- `db codegen [--verify]` writes `src/db/schema.generated.ts` from the migrated schema; `--verify` writes nothing and
  fails when the file differs. Both first print a `<table>.<column> (<type>, generated) is left out` line for each
  generated column the module leaves out. On SQLite the schema is the bundles the object applies,
  `SQLITE_FRAMEWORK_MIGRATIONS` then `db/migrations` (`applicationMigrations` of `@fabrika/app/build`, the files the
  build bundles), run in an in-memory database by `@fabrika/db/codegen-sqlite`.
- `db codegen` takes `--config=<path>`, the config whose provider decides the dialect (`fabrika.config.ts` by default),
  as `app build` does: the Cloudflare deploy's check step names a config of another name. A release before it refuses
  the flag, so the deploy names it only from `SCHEMA_CHECK_CONFIG_SINCE` of `@fabrika/provider-cloudflare`.
- `db test-isolation` runs nothing and exits 0: a platform release up to 0.9.0-dev.18 still runs it as an init command
  with the application's own CLI, and its reader admits a newer prerelease of the same version (ADR-0062). Keep it while
  such a release is in the window.
- `src/__tests__/fixtures/db-app/` is an application whose committed `schema.generated.ts` `db.test.ts` compares with
  what codegen writes for its migrations.
- `FABRIKA_APP_ID` and `FABRIKA_APP_DATABASE_URL` (Postgres) come from the ENVIRONMENT ONLY.
  An error reaches the output only as the runner's own message (a `PostgresMigrationError`, which every refusal of
  the bundle is: it names files, never a URL) or a server-reported Postgres error, less what it quotes that may be a
  row's value (`postgresFailureText`, `@fabrika/platform-node`); any other driver error is replaced, because it may
  quote the URL.

## The `job` area

`src/job.ts` runs one `c.cron` job of a contract application: `fabrika job run <name>`, the command each entry
of the platform's generated crontab runs. It resolves no provider. The run is
`@fabrika/app/bun`'s `runContractJob`, which boots the application like the server; this file only parses
arguments and reports.

- Run from the application root; it refuses a directory without `fabrika.contract.ts`.
- One line to stdout, exit 1 when the job failed, 0 when it succeeded or another run holds the lease. The process
  exits when the run ends, so nothing a handler left running outlives it.
- Handed `FABRIKA_APP_DATABASE_URL`, `runContractJob` runs the command again as the runtime role (the launcher, as
  the server's); the job runs in that second process.
- A failure prints its fixed code. Only an `instanceof` `BootError` or `JobError` keeps its message; any other error,
  whatever its name, is `boot_failed`, because its name or message may carry a secret or `FABRIKA_APP_DATABASE_URL`.

## The `connect` area

`src/connect.ts` vendors another application's export into the consumer's
`fabrika/connect/<app>.<export>.v<version>.ts`, from the description the owner's environment approved, as Control's
`connectors.describe` answers it (`POST <control>/api/rpc`). It resolves no provider. The snapshot source is
`@fabrika/app/contract`'s `snapshotSource`; this file only fetches, checks and writes.

- `connect add <app>/<export>@<version> --consumer=<app> --env=<env>` writes a new snapshot and never overwrites;
  `connect pull` with the same arguments rewrites an existing one and says whether the digest changed. Control's
  origin is `--url` or `FABRIKA_CONTROL_URL`.
- The Control key comes from `FABRIKA_CONTROL_KEY` in the ENVIRONMENT ONLY and is the only bearer sent; it needs
  `deploy.read` on the consumer. No message carries it, nor the answer's body. The origin is https, plain http only
  for `localhost`. Nobody sets an import's `FABRIKA_CONNECT_<IMPORT>_*`: Control writes them when it deploys the
  consumer.
- A description is written only when `parseExportDescription` accepts it — its digest is the digest of what it
  describes — and it names the requested `<app>/<export>@<version>`. A redirect is an error and never
  followed (`redirect: 'manual'`); the body must be `application/json` and at most
  `CONNECT_LIMITS.maxDescriptionBytes`; a body that contains the key is refused, so it never reaches a
  committed snapshot.
- Every diagnostic is fixed text, a top-level field and zod's code at most, never what the owner wrote; the
  key is cut out of every error and line regardless.
- stdout carries the snapshot's path; what to add to `defineApp`'s `imports` and to each calling endpoint's `connect`
  goes to stderr.

## The `app` area

- `app build` writes `fabrika/entry.generated.ts` (`@fabrika/app/build`) when
  `fabrika.contract.ts` sits next to the config: the Bun entrypoint on Zerops, then
  the provider's build; on Cloudflare the Worker entrypoint, which exports `FabrikaApplication`, and
  `fabrika/migrations.generated.ts` (the `.sql` files of `db/migrations`, which the object applies when it boots), and
  `fabrika/contract.generated.ts` (the compiled contract, which the object reads instead of compiling), and
  nothing else. An application without a contract builds as before. A Cloudflare application on Postgres through
  Hyperdrive gets the `cloudflare-postgres` entry, and only with `--database=postgres`
  (`@fabrika/provider-contract/app-cli`'s `appBuildDatabaseArgument`, which the deployer passes when it composed the
  database): without it the build refuses and names the release to upgrade the platform to, and with it a config on
  SQLite is refused (`entryRuntimeAt`, `index.test.ts`).
- `app dev` (`src/app-dev.ts`) resolves no provider: it loads `src/app.ts` with `@fabrika/app/bun`'s
  `implementationAt` and serves it through `@fabrika/app/testing`'s `devKit` (the test kit and its stand-in IAM), on
  a throwaway schema of `FABRIKA_TEST_POSTGRES_URL` (`@fabrika/db/testing`), or for an application on Cloudflare (the
  same `settleTarget` read; on Postgres through Hyperdrive it takes the Postgres path) on an in-memory SQLite database of `@fabrika/db/testing-sqlite`, migrated from
  `db/migrations` and gone on exit (`app-dev-cloudflare.test.ts`). It is the kit and nothing else: never add
  a proxy rule, an IAM or a second enforcement decision here.
  - The seed (`src/app-dev-seed.ts`): `--seed=<module>`, or `dev/seed.ts` when it exists, default-exports a `DevSeed`
    that gets the kit before the first request. Its answer is parsed at the boundary: a persona is a person that kit
    made, a link is a local path. A seed that throws is printed whole, message and stack (the developer's code on the
    developer's machine), and so is what a request's 5xx or a job attempt threw (a handler's own error, or a framework
    failure such as a refused `ctx.sql`), after the log line that names its code and reason (`revealHandlerErrors`); a
    wrong answer names the entry's position, never what the seed wrote. Nothing else of the application's errors is
    printed.
  - The cron schedules (`src/app-dev-cron.ts`, `app-dev-cron.test.ts`): `startCron` wakes at the start of each UTC minute
    and runs the due jobs of `devKit`'s `cronJobs()` through the kit; it decides only when, never how a job runs. Its
    `AppDevClock` is a test's to move (`AppDevOptions.clock`), so no test waits for a minute. A test that serves an
    application passes `--no-cron` unless the schedules are what it tests: a job due meanwhile changes what it reads.
    With schedules on, the process ends at most `STOP_LIMIT_MS` after its stop signal; a schema it could not drop by
    then is dropped by the next test database's reclaim. Without them nothing cuts what still runs short.
  - The outside (`src/app-dev-outside.ts`): `dev/dev.env` (`NAME=value`, no `FABRIKA_*`) sets the application's
    variables over the environment's; the dev outbox replaces the process's `fetch` for `DEV_OUTBOX_ORIGIN`
    (`https://outbox.invalid`) only, keeps each request's method, path, content type and body (never a header), and
    answers 200. The seed's second argument reads it (`outbox()`) and every message a job handed to the kit's mail
    stand-in (`mails()`). The mail view lists the stand-in IAM's invitations and the jobs' mail together, newest
    first; the dev outbox has its own section after it. A public procedure's challenge passes
    (`devKit`'s `passingChallenge`), and Turnstile's test-widget token passes at every submission
    (`TURNSTILE_TEST_TOKEN`); any other token is single use.
  - The routes under `/__fabrika/dev`: the picker, `as` (a persona, a role in a scope value, an accepted invitee, or
    anonymous; it sets the cookie the application never sees), `accept` (an invitation the stand-in IAM sent),
    `state` (the toolbar's JSON), `toolbar.js`, `outbox/<id>` (a captured request, as text) and `mail/<id>` (a job's
    message, or an invitation's e-mail as IAM writes it: `devKit`'s `invitationMail`, in the language IAM chooses,
    with this server's address as `{{appUrl}}`, from `@fabrika/auth-core`'s `iamMessageTemplate`, never strings of
    this package, with its row's accept or continue-as button, since the frame's link opens nothing; its fields, its
    text, and its HTML in a `sandbox=""` `srcdoc` frame under the page's own CSP, marked `lang` when the message's
    language is not the page's). Every `text/html` 200 of an SPA or link mount gets the toolbar's
    same-origin script tag; the kit's CSP already admits it, so `app dev` changes no header the kit answers.
  - The UI (`src/app-dev-ui.ts`) is self-contained HTML, CSS and a shadow-DOM script, colored by `--fd-*` custom
    properties, light and dark. The picker answers its own strict CSP and runs no script.
  - A contract with `realtime` gets its hub from `devKit` (`DevLive`), over this server's own sockets: `answer` keeps the
    server's request at hand, since the kit answers a copy of it, and only the original becomes a socket
    (`app-dev-live.test.ts`).
  - It refuses any host but loopback, answers 421 to a request whose `Host` is not its loopback name and port, and
    prints its address and the seed's counts only: no credential, link key or mailbox.

## Provider selection

- App commands first use `--provider`, then inspect the default-exported
  provider-authored `fabrika.config.ts`.
- `authoredAppProvider()` reads the provider identity attached by that
  provider's `defineApp()`.
- Platform commands use the same resolver. Pass `--provider` when the working
  directory has no provider-authored app config.
- A provider id (`[a-z][a-z0-9-]*`) names `@fabrika/provider-<id>`: platform commands load its `/installation`
  (`@fabrika/provider-contract/installation`), app and namespace commands its `/cli`, whose `appCli`
  (`@fabrika/provider-contract/app-cli`) declares the entry runtime, `build`, `deploy`, `registrationManifest` and
  `namespaces`. A command the provider does not declare is refused with its id. Any other `--provider` value of a
  platform command is loaded as a package specifier.

## Optional packages

`@fabrika/builder`, `@fabrika/provider-cloudflare` and `@fabrika/provider-zerops` are optional `peerDependencies`
(and workspace `devDependencies`), so an application installs only the provider its `fabrika.config.ts` imports.
Not `optionalDependencies`: an installer installs those regardless. Import them only with a dynamic `import()` in the
command that needs them, after `requireInstalled`, which names the package to add when it is absent. A static import
of one puts it back into every application's install; `scripts/__tests__/release-validation.test.ts` lists the
packages a Zerops application installs.

## Invariants

- Keep `fabrika` as the only public operator executable.
- Do not add provider-specific public executables.
- `fabrika-cloudflare-executor` is internal to the runner container.
- Keep command routing thin. Provider behavior belongs in the provider package
  or its `/installation` subpath.
- **How WIDE a platform command is, is the provider's answer, not this package's**
  ([ADR-0027](../../docs/decisions/0027-platform-deploy-is-as-wide-as-the-provider-needs.md)).
  Zerops' `platform deploy` owns a whole ordered sequence; Cloudflare's composes
  one runner/control pair and the scaffolded workflow keeps the order. `--help` on
  a platform command therefore prints the INSTALLATION's usage — that text is the
  provider's real surface, and on Zerops it is what an operator's workflow is
  generated from.
- Do not add a closed provider union to a shared contract.
