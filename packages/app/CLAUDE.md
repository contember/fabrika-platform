# @fabrika/app

The first-party server framework for Fabrika applications. It provides the contract
framework, the installation services' service contracts, typed RPC, structural errors,
the runtime adapters, and a typed browser client.

[ADR-0012](../../docs/decisions/0012-fabrika-app-runtime.md) makes the contract the
target: an application declares `fabrika.contract.ts` with the staged kit and serves it through
`serve` (`@fabrika/app/implement`), booted by the generated entrypoint that
`fabrika app build` writes (`@fabrika/app/build`). The installation's own services
(IAM, Control, Operations) declare service contracts and serve them with `serveService`
(`@fabrika/app/service`). The runtime adapters (`@fabrika/app/bun`, `@fabrika/app/cloudflare`) serve a
`FetchService` (`{ fetch(request, env, exec) }`, `src/fetch.ts`). How it works:
[application runtime](../../docs/reference/application-runtime.md).

## Commands

```bash
bun run typecheck
bun run test                                    # every suite; the DOM tests of src/react in a run --isolate of their own
bun test src/__tests__/rpc.test.ts
bun test src/__tests__/contract-types.test.ts   # the contract mistakes, compiled by tsc
bun test src/__tests__/implement-types.test.ts  # the handler mistakes, compiled by tsc
bun test src/__tests__/kit-types.test.ts        # the staged kit: the API matrix and the kit mistakes, compiled by tsc
bun test src/__tests__/kit-scale.test.ts        # 200 kit endpoints in 10 group modules, within the scale budget
bun test src/__tests__/orm-dispatch.test.ts     # ctx.db through boot: the invocation's transaction, handle binding (needs FABRIKA_TEST_POSTGRES_URL)
bun test src/__tests__/orm-types.test.ts        # the data mistakes of a kit handler, compiled by tsc
bun test src/__tests__/implement.test.ts        # boot's request pipeline, with real tokens
bun test src/__tests__/foreign.test.ts          # @fabrika/app/foreign: the start checks and every answer of admit, with real tokens
bun test src/__tests__/owned-database.test.ts   # database: 'owned': the artifact, its refusals, the pinned unowned artifact
bun test src/__tests__/scoped-database.test.ts  # a handler tree over @fabrika/db (needs FABRIKA_TEST_POSTGRES_URL)
bun test src/__tests__/endpoint-access.test.ts  # the endpoint access kit: own target, seeds, link holder, runJob (needs FABRIKA_TEST_POSTGRES_URL)
bun test src/__tests__/membership-stand-in.test.ts  # the kit's IAM stand-in: delegations, creates, members, links, live roles
bun test src/__tests__/generated-cases-intake.test.ts  # the isolation kits beside public procedures, a challenge and a scanning kind (needs FABRIKA_TEST_POSTGRES_URL)
bun test src/__tests__/kit-tableless.test.ts    # defineApp(vocabulary): no tables, database: null, no ctx.db
bun test src/__tests__/test-kit.test.ts         # the test kit: the proxy decision in front of boot, a built SPA, the stand-in IAM
bun test src/__tests__/test-kit-links.test.ts   # a share link the app issued opens as its holder until revoked; devKit (needs FABRIKA_TEST_POSTGRES_URL)
bun test src/__tests__/client-types.test.ts     # the client, hook and test-kit mistakes, compiled by tsc
bun test --isolate src/react                    # the React hooks: cache, invalidation, the error union, the caller (DOM)
bun test src/__tests__/locators.test.ts         # on, in and over through nested containment (needs FABRIKA_TEST_POSTGRES_URL)
bun test src/__tests__/file-scan.test.ts        # a scanning file kind and the scan job (needs FABRIKA_TEST_POSTGRES_URL; FABRIKA_TEST_CLAMSCAN_BIN adds a real ClamAV)
bun test src/__tests__/clamscan.test.ts         # the ClamAV scanner: stand-in binaries, and a real clamscan with FABRIKA_TEST_CLAMSCAN_BIN
bun test src/__tests__/archive.test.ts          # the archive check: LZMA, damaged, encrypted, nested, bombs
bun test src/__tests__/multi-tenant.test.ts     # creates, ctx.members, share links, a webhook bound by binds (needs FABRIKA_TEST_POSTGRES_URL)
bun test src/__tests__/members-lookup.test.ts   # ctx.members below its dimension: types, the kit, a generated member field (needs FABRIKA_TEST_POSTGRES_URL)
bun test src/__tests__/members-isolation.test.ts  # the isolation kits over members-fixture/: a chain's policy probes, denied, leaked and own (needs FABRIKA_TEST_POSTGRES_URL)
bun test src/__tests__/terminal.test.ts        # a terminal: the identification page, ctx.principal.terminal, ctx.terminals over a fake IAM
bun test src/__tests__/test-kit-terminal.test.ts  # the kit's IAM opens identifications and answers ctx.terminals under IAM's rules
bun test src/__tests__/public-admission.test.ts # a public procedure's shared buckets and challenge through boot (needs FABRIKA_TEST_POSTGRES_URL)
bun test src/__tests__/challenge.test.ts        # the client key and the Turnstile verification, no database
bun test src/__tests__/public-kick.test.ts      # a public procedure's kicks: kicked runs, coalescing on the lease, the cron recovery (needs FABRIKA_TEST_POSTGRES_URL)
bun test src/__tests__/multipart.test.ts        # the streaming multipart reader a procedure with file fields reads its body through, no database
bun test src/__tests__/mutation-kick.test.ts    # a mutation's ctx.kick: a run after the commit, nothing on a refusal, stopKicks (needs FABRIKA_TEST_POSTGRES_URL)
bun test src/__tests__/claim-rearm.test.ts      # a claim re-arms its job from its own eligibility, on Postgres and under the Cloudflare alarm (Postgres half needs FABRIKA_TEST_POSTGRES_URL)
bun test src/__tests__/test-kit-due-jobs.test.ts # kit.runDueJobs: wakes due within a window run once through the alarm's scheduler (SQLite; FABRIKA_TEST_POSTGRES_URL adds Postgres)
bun test src/__tests__/dev-kit-cron.test.ts      # devKit's cronJobs: when each is due, a run beside a kicked one (SQLite)
bun test src/__tests__/job-mail.test.ts         # ctx.mail: the kit's stand-in, prefixed keys, the installation's and the own transport, an installation without mail, fail-closed boot (needs FABRIKA_TEST_POSTGRES_URL)
bun test src/__tests__/jobs.test.ts             # the job runner: leases, fenced writes, retries (needs FABRIKA_TEST_POSTGRES_URL)
bun test src/__tests__/error-reports.test.ts    # what a report carries: scrubbing, frames, causes, caps; crash reports of both adapters
bun test src/__tests__/intake.test.ts           # the intake recipe's job: each stop, bad records, batches, locks, keys (needs FABRIKA_TEST_POSTGRES_URL)
bun test src/__tests__/request-connection.test.ts # deciding access with a caller's row, and reading a stored file, hold one connection at a time; grants and people that end while a request waits (SQLite; FABRIKA_TEST_POSTGRES_URL adds the connections)
bun test src/__tests__/request-signal.test.ts   # ctx.signal of a request handler: a cancelled request, the budget
bun test src/__tests__/public-egress.test.ts    # a cron job's egress: 'public': the URL rules, the installation's hosts, redirects, bounds, the resolver, pinning (the job run needs FABRIKA_TEST_POSTGRES_URL)
bun test src/__tests__/public-egress-pinning.test.ts  # what a pinned hop relies on in Bun: Host, the certificate checked against the TLS serverName, no pooled connection (TLS half needs openssl)
bun test src/__tests__/request-budget.test.ts   # a writing mutation past REQUEST_BUDGET_MS: aborted, 500, nothing written (10 s; needs FABRIKA_TEST_POSTGRES_URL)
bun test src/__tests__/outbox-rule.test.ts      # endpointAccessKit's cases of an outbox write and of an outbound call (needs FABRIKA_TEST_POSTGRES_URL)
bun test src/__tests__/leak-sweep.test.ts       # the sweep's plan and hints; its cases: a count that forgets its scope, found only by the differential (cases need FABRIKA_TEST_POSTGRES_URL)
bun test src/__tests__/sample-input.test.ts     # the sweep's sample of an input schema
bun test src/__tests__/job-types.test.ts        # the job handler mistakes, compiled by tsc
bun test src/__tests__/connect.test.ts          # an export and an import, each in its own test kit
bun test src/__tests__/connect-hardening.test.ts # captured connect methods, a hostile owner, budgets and deadlines
bun test src/__tests__/export-read-only.test.ts # an export handler cannot write (needs FABRIKA_TEST_POSTGRES_URL)
bun test src/__tests__/cloudflare-runtime.test.ts          # the environment's Durable Object in Lopata: hop, migrations, ctx.db, alarm, R2
bun test src/__tests__/cloudflare-runtime-adapter.test.ts  # the object's bindings and crash reports, over bun:sqlite
bun test src/__tests__/cloudflare-relay.test.ts    # the Worker's relay against an object double: the step call, its wire and bounds, the stripped header, ctx.verify
bun test src/__tests__/relay-issuers.test.ts    # ctx.verify: every reason, the exact audience, the key set cache, redirects and bounds, the kit's jwksFetch
bun test src/__tests__/contract-relay-issuers.test.ts  # a relay's issuers in the artifact: build, refusals, canonical order, the digest without them
bun test src/__tests__/cloudflare-alarm.test.ts            # the object's alarm and repair tick: crash points, durable retries, the segment deadline
bun test src/__tests__/cloudflare-ops.test.ts       # the ops channel at the object: authentication, the uniform refusal, inspect
bun test src/__tests__/cloudflare-maintenance.test.ts  # the barrier: transitions published to R2, the drain, the write fence, cold starts
bun test src/__tests__/cloudflare-export.test.ts    # the dump producer over bun:sqlite and Lopata's R2: hashes, lossless values, part sizes, refusals
bun test src/__tests__/cloudflare-import.test.ts    # the importer: each step, retries, refusals, `seeded`, a round trip, a SQLite file's dump
bun test src/__tests__/cloudflare-restore.test.ts   # the point-in-time restore steps over a recovery double: sentinel, bookmarks, barrier turn
bun test src/__tests__/cloudflare-tracker.test.ts   # the isolate's pending-work tracker: timers and waitUntil, scrubbed bounded stacks
bun test src/__tests__/dev-launcher.test.ts     # the dev launcher against a stub of Control's source receiver: the digest decision, migrate and reset (the last two need FABRIKA_TEST_POSTGRES_URL)
bun test src/__tests__/dev-changes.test.ts      # what a dev sync's paths mean: a bootstrap, a migration, an SPA build
```

## Structure

```text
skill/                the agent skill `fabrika-app`: the one text of the application rules
  SKILL.md            the paved road, the declared steps off it, the loop; `version` = this package's
  references/*.md     one topic each (setup, tables, endpoints, jobs, files, …); every code block is checked
src/
  index.ts            public surface
  from-row.ts         fromRow: a row as an output object (snake → camel, Date → ISO, then the schema); fromPage: a list's page
  agent-skill.ts      @fabrika/app/agent-skill — reads skill/; installedAppAgentSkill; renderAgentsFile (node:fs)
  fetch.ts            FetchService and RequestExecutionContext: what both runtime adapters serve
  cloudflare.ts       Worker module adapter and lifecycle types; createContractWorker: the Worker that serves the SPA
                      and link mounts' static requests itself (implement/statics.ts), forwards every other request
                      and the repair tick to the environment's Durable Object, and an ops request to the object its
                      body names; re-exports FabrikaApplication
  cloudflare/         what @fabrika/app/cloudflare runs (ADR-0065)
    application.ts    FabrikaApplication, the environment's one Durable Object: verifies the hop, migrates its SQLite,
                      boots the application once per isolate, serves requests, the alarm and the repair tick; registerApplication
    bound-object.ts   a named object of a bound namespace, in the environment's jurisdiction and with its location hint
    bindings.ts       the bindings the object boots with, read structurally: IAM (keys, membership, workload tokens),
                      ASSETS (a mount's index for a path that names no file), FABRIKA_CONNECT_<IMPORT>
    r2-files.ts       r2FileObjectStore: the FileObjectStore port over the FABRIKA_FILES bucket (conditional puts,
                      multipart above R2_PART_BYTES, the etag as the version)
    names.ts          the class and binding names the provider shares: FabrikaApplication, FABRIKA_APPLICATION,
                      FABRIKA_FILES, ASSETS, FABRIKA_VERSION, FabrikaService, FABRIKA_SERVICE, FabrikaServiceEgress,
                      FABRIKA_DATABASE (the Hyperdrive binding of an application on Postgres), FabrikaLiveObject,
                      FABRIKA_LIVE
    worker.ts         what both Cloudflare Workers share: the proxy secret, the object's name and location hint, the
                      bundled artifact's statics
    live.ts           the hub of the live connections (ADR-0105): FabrikaLiveObject, one per environment, with hibernating
                      sockets and its log in its own SQLite; bindingLive, the port `boot` calls it through;
                      withLiveSocket, which gives an admitted handshake its socket in the Worker
    postgres-runtime.ts  the Postgres Worker's and job object's shared half: the isolate's boot, one postgres.js
                      client per event (connectHyperdrive), the wake notice
  cloudflare-postgres.ts  @fabrika/app/cloudflare-postgres: createPostgresContractWorker (the Worker serves every
                      request over Postgres through Hyperdrive) and FabrikaJobObject (the alarm that runs the jobs)
                      (re-exported by @fabrika/app/build)
    service.ts        the private service (ADR-0097): serviceClasses (FabrikaService, its container started without
                      internet or environment, the hop secret first; FabrikaServiceEgress, the gate to declared origins)
                      over the entry's bundled contract, and bindingServices, the object's call to one of its instances
    migration-record.ts  the migrating boot (ADR-0069 §3): the record in the bucket, its reconciliation, every
                      pending file in one transaction, `booted`
    relay.ts          a relay at the Worker (ADR-0100): relayWorker answers a relay row before the object, each step a POST to
                      it at RELAY_STEP_PATH; serveStep, the object's answer to that call after the proxy secret
    ops.ts            Control's ops channel at the object (ADR-0069): authentication, the uniform refusal, the
                      inspect view read from storage alone, `state` and `migrate` over the barrier; routes `export`,
                      `import`, `restore` and `timers` (ADR-0070) to their modules
    maintenance.ts    MaintenanceBarrier: the object's mode and generation, published to the environment's bucket
                      before it is acknowledged, the drain, and the gate every invocation and write passes; runs a
                      data step in its turn (`step`)
    export.ts         the ops operation `export` (ADR-0070 §2–§4): begin, keyset parts as fixed-size gzip members,
                      complete with the manifest; reads sqlite_schema and the PRAGMAs, never boots the application
    dump-page.ts      one keyset page of a table for both of them, bounded by rows and by the size of their lines
    import.ts         the ops operation `import` (ADR-0070 §6): a consistent backup loaded into a fresh object step by
                      step; the import marker in KV commits with each step's rows; `begin` with `seeded` answers the
                      count, hash and stable hash of the rows the clone's migrations wrote before it changes any; a step that names
                      `digest` runs only on a manifest with that `opsImportDigest` (ADR-0099)
    restore.ts        the original object's point-in-time restore (ADR-0070 §9): prepare keeps the operation's
                      sentinel and bookmarks under its own KV key, arm arms the restore and resets the object in the
                      barrier's turn, verify reads the sentinel; a step naming a migration record is the in-place
                      rewind on the serving object, under its guards
    tracker.ts        the ops operation `timers` (ADR-0070 §10): the isolate's live timers and `waitUntil` promises
                      with scrubbed, bounded stacks, while switched on
  foreign/            @fabrika/app/foreign — the host of a foreign runtime that owns its database (ADR-0098 rule 7):
                      foreignHost checks the digest and variables at start, admit runs the hop checks of
                      implement/hop.ts and request-checks.ts. PLATFORM PROTOCOL: change it only additively
  live/               the hub of the live connections (ADR-0105)
    protocol.ts       the frames, close codes and limits, read by the page and the hub; imports neither
    grant.ts          LiveKeys: what a page may hear about, signed for one answer; the topics as HMACs; the line's seal
    hub.ts            LiveHub: who is connected, until when and to what; knows no provider, sends no content
    clocks.ts         ClockWatch: says in the log that a clock is far from this one's
    log.ts            what a page that comes back missed: ChangeLog, and MemoryChangeLog
    line.ts           LiveLine: what the processes of one environment tell each other, sealed, and whether it carries
    telling.ts        LiveTeller: what a transaction wrote down, told to the hub after its commit, and what others left untold
    bun.ts            BunLive: the hub over the Bun server's own sockets
    port.ts           LivePort: what `boot` needs of a hub
  dump-file.ts        @fabrika/app/dump — dumpSqliteFile: a SQLite file's consistent dump under the object `import`,
                      the export's own steps in one read transaction, its parts in memory (ADR-0099); Bun only.
                      dumpSqliteFileWithStoredFiles adds its stored files' keys from the same transaction
  bun.ts              Bun handler, background-task tracking, graceful drain; serveContract; the local `directory`
                      mail provider, which boot honours only under a loopback issuer
  disk-assets.ts      diskAssets: the SPA mounts from their build directories, as the Bun deploy and the test kit serve them
  service/            @fabrika/app/service — the installation services' own tables and dispatcher
    define.ts         defineServiceContract: an endpoint table with the installation forms
    serve.ts          serveService: the dispatcher over planEndpoint
  build.ts            @fabrika/app/build — the generated entrypoint fabrika app build writes; on Cloudflare also
                      fabrika/migrations.generated.ts (db/migrations as a module: a Worker reads no file system)
                      and fabrika/contract.generated.ts (the compiled contract, from build-contract-child.ts)
  build-recipe.ts     contractRecipe: a contract application's build, init, start and jobs in a Bun container, as
                      data a provider renders (re-exported by @fabrika/app/build). PLATFORM PROTOCOL: the
                      platform renders its own copy for older applications, so change it only additively
  build-image.ts      containerImage: the recipe as a two-stage Dockerfile for a container cloud's builder, with the
                      init and start commands the provider runs (re-exported by @fabrika/app/build); the schema check
                      runs at container start, the source-map bearer is a build secret, the jobs stay the provider's; an
                      application that scans files carries clamscan and a start that refreshes its signatures
  dev/                @fabrika/app/dev — the launcher of a `dev` environment (ADR-0017, ADR-0064); Bun only
    wire.ts           @fabrika/app/dev/wire — the source receiver's wire, which Control imports too (runtime-neutral)
    changes.ts        @fabrika/app/dev/changes — which paths need a bootstrap run; Control applies the same rule at bind_dev
    launcher.ts       runDevLauncher: the long poll, the sync, migrate, the SPA commands, the respawn, run_checks, reset_dev
    contract-digest.ts  the launcher's child that loads src/app.ts without any credential and prints the contract digest
    changes.ts        what a sync's paths mean: a bootstrap (the build owns it), a migration, an SPA build
    output.ts         the forwarded output and the ring of its newest lines, secret values redacted
  errors.ts           structural HTTP error mapping
  rpc/                procedure builder, types, and dispatcher
  client/             @fabrika/app/client — browser-safe
    contract.ts       createClient: the typed client of a contract mount; createGroupClient over groupMount: the same
                      client of some groups of an RPC mount, from the group values alone; download, the call of an
                      attachment procedure; ResultOf, InputOf
    answer.ts         readAnswer: an answer parsed with the page's own output schema, the fields it does not declare left out
    share.ts          shareKey: the key the share SPA's bootstrap kept
    caller.ts         parsePageCaller: the caller document an SPA mount serves at <prefix>/__fabrika-me.json; PagePerson:
                      whether it names another person than before, who is shown nothing of theirs
    locale.ts         rememberSignInLocale: the language the next sign-in its proxy starts speaks (ADR-0077)
    rpc.ts            createRpcClient: the client of the { method, input } wire protocol (exported from the root)
    browser-config.ts   withPageConfig: <prefix>/__fabrika-config.json as the page reads it (not exported)
    error-reporting.ts  the page's uncaught errors as Sentry error events to the DSN of that file
                      (not exported; FabrikaProvider starts it)
    live.ts           LiveClient: the page's live connection and its 15 s clock (ADR-0105), over ports that a test replaces
                      (not exported; FabrikaProvider and connectLive start it)
    live-reads.ts     LiveReads: what the page shows, the grant of each answer, and which key a change has read again (ADR-0106)
    connect-live.ts   connectLive: the same for a page with a store of its own, without React
    transport.ts      RpcError, the login bounce, reading the { result } / { error } envelope or a file
  react/              @fabrika/app/react — browser-safe; React is an optional peer dependency (ADR-0052)
    provider.tsx      FabrikaProvider: the clients by mount, the cache, the caller document, the page's error reporting
                      (reportErrors) and its live connection (live); a procedure's input checked first
    hooks.ts          useQuery (keepPrevious: an offset list), useInfiniteQuery, useMutation, useAction, useDownload, useFetchFile,
                      useInvalidate, skip
    testing.ts        @fabrika/app/react/testing: installDom (happy-dom over Bun's web platform, no navigation),
                      type, controlByLabel, waitForText; happy-dom's registrator is an optional peer dependency
    live.ts           useLiveStatus
    store.ts          the cache without React: entries by procedure and input, pages, sequence numbers, invalidation,
                      refresh (behind the view, for the clock) and wipe (nothing read stays)
    errors.ts         FabrikaError: the union every refusal maps to; fieldError
    caller.tsx        useCaller and <Can> over the caller document
    types.ts          ProcedureInput, ProcedureResult, PagedProcedure: the types read off a client procedure
  testing/            @fabrika/app/testing — no test-runner dependency
    kit.ts            testKit: boot behind the production proxy decision and a stand-in IAM; the module re-exports
                      the types its options take (IamMembershipRpc, ChallengeFetch, FileScanner); runDueJobs: repair,
                      then the wakes due within the window moved to the database's now (JobWakes.hasten, test-only),
                      then take and run for each due job; handlers keep real time, and a cron fire already run early
                      is skipped
    proxy.ts          endpointProxy: proxy-core's verify service over contractProxyTable, the contract's tools at `/mcp`
    caller.ts         test callers and their grants
    terminals.ts      kitIdentifications, the kit's stand-in for IAM's identifications at a terminal: openIdentification
                      opens one, ctx.terminals inspects, asserts and cancels it under IAM's rules
    membership.ts     kitMembership, every kit's stand-in IAM transport: member directories from the kit's callers,
                      the writes checked as IAM checks them, live in the directory and the next token; it records them,
                      accepts an invitation, seeds the invitations and links an endpoint access case cancels or revokes, and
                      resolves the key of a link it issued; it lists the invitations it sent (the dev mail view)
                      and writes each one's e-mail as IAM would (invitationMail, auth-core's iamMessageTemplate)
    dev.ts            devKit and the DevSeed types: the kit `fabrika app dev` serves, and its seed module's contract;
                      DEV_OUTBOX_ORIGIN, the DevMail of devKit's mails(), and the DevOutside the seed reads the dev
                      outbox (outbox()) and the jobs' mail (mails()) through
    challenge.ts      passingChallenge: a siteverify stand-in that passes every token, devKit's default;
                      TURNSTILE_TEST_TOKEN, the test widget's token devKit admits at every submission;
                      solveChallengeAt, which fetches an ALTCHA challenge and solves it (kit.solveChallenge)
    isolation.ts      @fabrika/app/testing/isolation: leakSweep, which an application opts into, and the kits behind it
                      and behind fabrika's own enforcement tests
    leak-sweep.ts     leakSweep: one case per on, in and over endpoint, planned in memory from the contract; fails only
                      on a leak, prints a hint for what it cannot check
    sample-input.ts   sampleOf: an input a schema shape admits, which the sweep sends when the author gives none
    policy-isolation.ts  policyIsolationKit and appPolicyIsolationKit: a probe contract over one table's policy
    endpoint-access.ts   endpointAccessKit: the application's own endpoints, asked from two scopes
    runner.ts         the test functions the isolation kits' cases register through
    status.ts         statusOf: the status an application's own test asserts (200, or the refusal's); the kits' too
  contract/           @fabrika/app/contract — browser-safe
    vocabulary.ts     defineVocabulary: the first module of the staged kit
    kit.ts            defineApp(vocabulary, tables): App (group, cron, webhook, link, export, contract), ContractKit
    group.ts          the endpoint builders of a group, a link and an export; .handle
    context.ts        what a kit handler receives: ctx by access form and declaration (types only)
    caller.ts         defineApp's `caller`: its types (ctx.caller, caller: false), parseCallerDeclaration, the refusal rules
    define.ts         defineContract, the c.* kit and every type an agent meets
    attachment.ts     attachment(): an output that answers a file of rows (the rows' array schema, marked)
    untrusted-marks.ts  the marks of an output schema as a tree beside the tool, never in its shape
    consent-actions.ts consentActionProblems: what `consent: 'explicit'` needs for a grant to name it
    mcp-tools.ts      mcpToolProblems: what a tool may be; the build and the artifact parser ask it alike
    url-scalar.ts     how a URL's or a form's parameter is read by its schema; the runtime and mcp-tools ask it alike
    token.ts          token(Claims, { maxDays }) of defineApp's options, signedToken('<purpose>'), the claims types
    declaration.ts    the contract as plain data, generic over its schema type
    schema-shape.ts   a zod 4 schema of the subset → SchemaShape
    compile.ts        compileContract / describeContract
    build.ts          buildArtifact: every check, default and generated endpoint
    defaults.ts       the defaults and generated paths, in one place
    artifact-schema.ts  parseContractArtifact, the zod parser of the artifact
    platform.ts       schemaFromContract: the IAM vocabulary a deploy reconciles
    connect.ts        exportDescription, ConnectSnapshot, describeSnapshot, parseExportDescription
    snapshot-source.ts  snapshotSource: the vendored snapshot module fabrika connect writes
    schema-from-shape.ts  schemaFromShape and declaredPath: what a connector validates with and reports
  schema/             @fabrika/app/schema — browser-safe: the contract subset's schemas held as data
    builder.ts        z: the subset's factories, each returning the DataSchema node of its call, typed as zod's
    data-schema.ts    DataSchema, DataObject, DataEnum; zodOf / zodSchemaOf, the bounded cache of builds (BUILT_SCHEMAS)
    replay.ts         replayStep: one factory or method replayed against zod, the checker's refusals word for word
    untrusted.ts      untrusted(schema, source): a text of outsiders, marked for a tool's result (ADR-0109); here, so src/schemas.ts may use it
    untrusted-mark.ts   the mark itself: a zod check that checks nothing, so every later check carries it along
  implement/          @fabrika/app/implement — serving a contract (node:async_hooks)
    implement.ts      ContractImplementation; implement, the framework tests' handler tree (not exported)
    serve.ts          serve(contract, { database, deps }) and defineDeps: serving a kit contract
    types.ts          the handler types: HandlersOf, ExactHandlers, AccessContext
    invocation.ts     siteHandler (serve's tree leaf), the declaration's parse, Invocation, ctx.db by access form
    boot.ts           boot: framework variables, refusals, handler binding; each runtime's issuer; workerSelection, the
                      Cloudflare Worker's one parse of the bundled artifact per env, which bootStatics (its static
                      endpoints) and bindWorkerRelays (its relays, from the relay leaves read off the contract) share
    dispatch.ts       ContractRuntime: the per-request pipeline and the error envelope
    hop.ts            the start and hop checks dispatch, the adapters and @fabrika/app/foreign share: the framework
                      variables, the contract digest, the proxy secret, the endpoint selection, the 5xx envelope
    request-checks.ts the proxy's endpoint decision, and a credentialed row's token, caller, requirement and admission
    statics.ts        the SPA and link mounts' answers, shared by dispatch and the Worker (answerStatic, ADR-0065 §9)
    capability.ts     Ref, Within, createCapabilityIssuer (a mint and its CapabilityAuthority)
    membership.ts     creates, ctx.members and ctx.links: requests to IAM through IamMembership
    sign-outs.ts      ctx.signOuts: a mutation's request to end a person's sessions, and the job that finishes it
    terminals.ts      ctx.terminals: the identifications at a terminal (ADR-0067), asked of IAM with the request's credential
    anonymous.ts      the bounded body read, the share bootstrap
    client-address.ts a public procedure's client bucket (`X-Fabrika-Client-Ip` only)
    multipart.ts      the `multipart/form-data` reader of a procedure with file fields: part by part as the body streams, strict
    challenge.ts      a public procedure's challenge: Turnstile's siteverify under a deadline, strictly read; an
                      ALTCHA challenge issued and verified in process (altcha-lib), and the replay key of each
    webhook.ts        a webhook's bindings (ctx.webhooks, a GitHub webhook's generated endpoints) and a delivery's principal
    verifiers.ts      a delivery's signature: the presets and the hmac shape, constant-time
    tokens.ts         signed tokens: FABRIKA_TOKEN_KEYS, ctx.tokens.sign, the verification of each token field
    urls.ts           ctx.url: an absolute link to a procedure, on FABRIKA_APP_ORIGIN, with the parameters its URL carries
    egress.ts         the guard on the global fetch: a site's handler reaches only its declared egress origins, or a
                      cron job's egress: 'public' only public hosts, every redirect hop checked, each request bounded
    caller.ts         resolveCaller: the caller's row before the access form, or the 403 (ADR-0079)
    faults.ts         ServerFault: a framework failure whose message only the log sees
    failures.ts       FailureReports: a 5xx as one log line and one rate-limited Operations event, by code
    crashes.ts        a boot that throws, an uncaught exception, an unhandled rejection: one crash report each
    principal.ts      caller kinds and principals from a verified token
    headers.ts        the response header policy
    project.ts        output projection over the output's zod schema
    receipts.ts       a keyed mutation's receipt (ADR-0078): Idempotency-Key, the input identity, replay and record
    environment.ts    captureEnvironment: the FABRIKA_* variables out of the process
    connect.ts        Connector, wireImports, connectContext (ctx.connect per request), connectVariables
    services.ts       servicesContext: ctx.services per request or attempt over the adapter's transport (ADR-0097)
    bounded.ts        readBoundedBytes: a body under a byte budget and a deadline
    issuers.ts        a relay's ctx.verify (ADR-0100 "Issuers"): the token checks, the per-isolate key set cache, jwksFetch
    attachment.ts     encodeCsv and the response of an attachment output: RFC 4180, formula escape, size bounds
    xlsx.ts           encodeXlsx: one sheet of typed cells in a stored ZIP, the framework's own writer
  files/              c.files: served by boot, never imported by an application
    handle.ts         the types of ctx.files (types only, browser-safe)
    scan.ts           the scan pass of scan: true file kinds and the FileScanner contract (FILE_SCAN_JOB)
    archive.ts        checkArchive: what a ZIP must be for the scanner's OK to cover it
    clamscan.ts       clamscanScanner: ClamAV's clamscan over a batch (Bun; @fabrika/app/bun only)
    sniff.ts          the declared type checked against the first bytes
    treatment.ts      FileDownload and the file treatment of ADR-0022
  jobs/               c.cron at runtime; bound by boot, run by `fabrika job run <name>` (runContractJob), on
                      Bun also by the serving process's WakeTimer, on Cloudflare by the object's alarm over the
                      durable wakes (JobScheduler)
    types.ts          JobContext, JobHandler, JobHandlersOf: handlers.jobs.<name>
    runner.ts         bindJobs, the run: lease, attempts, timeout, retries, reports, a site's kick; the framework's own jobs
    member-changes.ts who lost access (ADR-0111): the framework's job that asks IAM, and ctx/tx.memberChanges
    schedule.ts       five-field cron in UTC: the due minutes and the period
    report.ts         the Operations reporter: job runs, request failures and crashes as error events to its ingest
    exception.ts      a thrown value as Sentry exception values: type, message, parsed frames, cause chain, bounded
    scrub.ts          the scrubber: the environment's secret values and credential patterns out of a report
```

## Invariants

- `AuthContext` and `Scope` come from `@fabrika/auth`. Do not duplicate their shapes.
- The proxy's endpoint decision decides whether a request reaches the app; the proxy is
  the only enforcement point. `.require()` and the contract's requirement check are
  **authorization** in the vocabulary of `docs/reference/overview.md`; the same-origin
  check of `boot` is **admission**. Neither is the enforcement decision. Never add
  one here.
- `boot` and `serveService` answer 400 for a non-canonical raw path
  (`isCanonicalPath` from `@fabrika/auth-core`) and select only through `planEndpoint`,
  the planner the proxy selects with. A trailing `/` is significant, so `/a/` and `/a`
  are different paths. Never add a second router or normalize a path.
- Error handling is structural. Never rely on cross-package `instanceof`.
- The RPC wire protocol (`dispatchRpcRequest`, `createRpcClient`) is `{ method, input }`
  requests and `{ result }` or `{ error }` responses. `{ batch }` is removed: one request
  is one call, and a `{ batch }` body is a 400.
- Browser-safe procedure contracts may be implemented with `RpcRouterFor` and
  consumed with `createRpcClient`; they must not import a server runtime.
- The `FetchService` owns request behavior. Runtime adapters only supply lifecycle
  capabilities and must not fork routing or RPC semantics.
- Applications get no middleware, raw routes, `authenticate` or custom server.
  `serve` has no slot for them, and `@fabrika/app/service` is for the installation's
  own services only. `serveService` is never a way to serve a contract.
- The package root is runtime-neutral. Provider lifecycle APIs are exported only
  from `@fabrika/app/cloudflare` and `@fabrika/app/bun`. `@fabrika/app/implement`
  imports `node:async_hooks`, so neither the root nor `/contract` may import it:
  the SPA imports both.
- The Bun adapter tracks every `waitUntil()` task. Shutdown drains them before
  application resources close.
- The runtime-conformance tests (`src/__tests__/fixtures/runtime-conformance.ts`, used by IAM, Control and
  Operations) create fresh requests and environment state for every runtime.
- Contract schemas are zod 4 (`zod/v4`), restricted to a serializable subset:
  strict objects, no transforms, no `passthrough` (ADR-0012). `initRpc`
  procedures and validation inside a handler stay library-neutral (Standard Schema).
  `zod` is a peer dependency, so an application and the framework share one copy.
- Never log credentials, secret values, or request headers.
- No casts, `any`, `@ts-ignore`, or `@ts-expect-error`.
- **`skill/` is the only copy of the agent rules.** The builder installs every file of it from the application's
  pinned `@fabrika/app`, Control's MCP tool `get_app_rules` answers its body or one reference file by topic, and an
  application's `AGENTS.md` is `renderAgentsFile`; each test compares against `readAppAgentSkill()`. Describe what is
  built and say what is not; a change to a rule the skill states (a command, a refusal, an API, a provider gap)
  updates the skill in the same change. The template's `AGENTS.md` is not committed here: the example export
  (`release.ts example-pin`) and the local stack's Notes fixture render it. The frontmatter `version` is this package's; the
  release rewrites it in the tarball.
- **Every `ts`, `tsx`, `sql` and `json` block of the skill names its file** (`` ```ts src/tasks/endpoints.ts ``).
  `skill-code.test.ts` compiles the blocks as one application against the workspace (the base files: `SKILL.md`,
  `app-setup.md`, `table-and-migration.md`, `endpoint.md`, `tests.md`; each other reference file is a variant over
  it, except a `STANDALONE` one such as `public-intake.md`, an application of its own over the base's `package.json`,
  `tsconfig.json` and `src/app-kit.ts`; and `app-setup.md`'s Cloudflare section, an application of its own over
  `examples/app` with oblaka's two relaxed flags), classifies each application's migrations, and on Postgres checks that they
  migrate to its catalog (`src/__tests__/skill-app/catalog.json`, `skill-app/<name>/catalog.json`), from which the
  generated schema is rendered. Change a migration block, then regenerate that catalog.

## Contract framework

- `@fabrika/app/contract` is browser-safe: it imports `@fabrika/auth-core`,
  `@fabrika/db/tables`, `@fabrika/proxy-core/headers` (which imports nothing at runtime: `isPolicyOrigin`,
  `MAX_CSP_ORIGINS`, `WORKER_BLOB_SOURCE`) and `zod/v4` only. The SPA imports `fabrika.contract.ts` for
  the typed client, so never import a server runtime, `@fabrika/db`'s root or a
  Node/Bun API there.
- `defineContract(vocabulary, (c) => surface)` builds plain data and validates
  nothing at runtime. The surface holds mounts by name plus the sections
  `files`, `jobs`, `exports`, `imports`, `csp` (`SURFACE_SECTIONS`); a mount may
  not take one of those names.
- **`buildArtifact` is the one normalization.** `compileContract(contract, tables)`
  = `describeContract` (zod → `SchemaShape`) + `buildArtifact`. The static reader
  (B1) must produce the same `ContractDeclaration<SchemaShape>` from source and
  call `buildArtifact`, never a copy. Every default and generated path is in
  `defaults.ts`; add new ones there, nowhere else.
- **A builder never spreads its options.** Each copies only its option fields
  (`BUILDER_FIELDS`) and records every other key in `unknownOptions`, which
  `buildArtifact` refuses; the types make a field the builder sets (`kind`,
  `path`, `prefix`, `schedule`, …) `never` in its options. A spread would let a
  shared options const turn a webhook into something else.
- `buildArtifact` returns the canonical artifact (`canonicalizeArtifact` from
  `@fabrika/auth-core`, see its CLAUDE.md) after parsing it with
  `contractArtifactSchema`. A parse failure there is a check missing from
  `build.ts` or `schema-shape.ts`; add the check, never loosen the parser.
- **The schema subset is `@fabrika/check`'s.** `schema-shape.test.ts` covers each
  factory and method `packages/check/CLAUDE.md` lists, and `contract-check.test.ts`
  runs the checker over the fixtures. Change the checker, `schema-shape.ts` and
  `SchemaShape` together. A default becomes `optional`, so its value must be one
  its own schema admits (zod returns a default unchecked); a discriminated union
  becomes a `union` (so a discriminator may not have a default); `.describe()` adds nothing.
  The shape keeps a string's checks unordered, so a chain whose order matters is
  refused: two formats, `url` with any other check, an affix with a format.
- zod 4's types cannot tell `z.object` from `z.strictObject` (`$strip` and
  `$strict` are the same type), so the types refuse only loose objects;
  `compileContract` and the checker refuse `z.object`. Compose schemas through
  factories (`z.nullable(Note)`, `z.array(Note)`): the checker refuses a method
  call on a schema const.
- **A schema may be held as data.** `z` of `@fabrika/app/schema` is the subset with zod's names and types, but each
  call returns a frozen `DataSchema` recording the factory or method and its arguments, not a zod schema. Wherever the
  framework takes zod it takes one (`Schema`, `InputSchema`; the derived types go through `SchemaOutput`/`SchemaInput`,
  `ZodOf` of either), and builds the zod when it validates (`zodSchemaOf`), replaying the calls through `replayStep`.
  The builds sit in one LRU cache of `BUILT_SCHEMAS` (64; an endpoint holds two), so a runtime that served every
  endpoint of a large contract does not hold all their zod. `zodOf` carries the package's one type assertion: the replay calls
  exactly the zod functions whose types define the builder's, and `data-schema.test.ts` compares each replay with zod.
  `DataObject` keeps `.shape`, `extend`, `pick`, `omit`, `partial`; `DataEnum` keeps `options`, `enum`, `exclude`,
  `extract`; anything else of zod's API is `zodOf(schema)`'s. A zod schema may sit inside a data one. The checker's
  reader records the same nodes (`packages/check/CLAUDE.md`), so a contract of either kind compiles to one artifact.
- The type witnesses live in `src/__tests__/contract-mistakes/`, excluded from the
  package typecheck and compiled by `contract-types.test.ts`, which asserts the
  diagnostic text on the line after each `// mistake:` marker. A new rule the
  types enforce gets a fixture there. `contract-scale.test.ts` keeps 200
  procedures under its instantiation budget.
- `tables` is what `defineTables` returned or the artifact form of each table
  policy (`TablePolicyArtifact`); `@fabrika/db/tables`' `tablePolicies` converts
  the one into the other, so both paths share `@fabrika/db`'s one policy parse.
- Generated endpoints: a procedure is `POST <prefix>/<dotted.path>`, or a public procedure's own literal `http.path`
  (`procedurePath`, which the typed client calls too; outside every mount's prefix but the root SPA's); an SPA serves
  `GET <prefix>/*`, and below the root also `GET <prefix>` (row `<mount>.prefix`, `spaPrefixRowId`) under the same
  access, which answers 308 to `<prefix>/` so the bare prefix never falls through to the root SPA; both are anonymous
  (kind `public-spa`, no token) with `access: { public: true }`,
  which takes no other key, and answers `<prefix>/__fabrika-config.json` itself with `{ dsn, release, environment, live, public }` (the
  browser-safe `FABRIKA_OPERATIONS_DSN`, `FABRIKA_RELEASE` and `FABRIKA_ENVIRONMENT`, `null` when unset; `live`, `'socket'` or `'poll'`, only on a credentialed mount of a contract with `realtime`; `public`, present only when non-empty, the values of
  every public procedure's challenge `siteKey` and of the mount's own `browserConfig` list, `browserConfigs` in `browser-config.ts`, each one
  required at boot) and nothing else of the environment, and
  `<prefix>/__fabrika-me.json` (`PAGE_CALLER_FILE`) with the caller document (`pageCallerOf` in `principal.ts`) under
  the mount's own access, 401 on a public SPA; a credentialed SPA mount also answers `<prefix>/__fabrika-app.webmanifest`
  (`APP_MANIFEST_FILE`) and `<prefix>/__fabrika-icon-<180|192|512>.png` (`appIconFile`) itself, the manifest derived
  from the artifact and the icon drawn by `implement/installable.ts`, and every HTML answer of it gets their links at the
  start of its head (`injectIntoHead` in `implement/html.ts`, the one injection the share bootstrap uses too; it reads
  only the document's opening and never inserts before a DOCTYPE); the manifest link is
  `crossorigin="use-credentials"`, without which a browser fetches it without the session (ADR-0087). They add no row:
  never make them public or let a service worker cache an answer. `buildArtifact` refuses a contract in which another
  endpoint takes the `GET` of one of a mount's own files (`spaMountFiles`); no SPA or link mount serves a path ending in `.map` (404: the platform
  build uploads source maps to Operations, and a map holds the source); a link mount serves `GET <prefix>/*` (anonymous) and its procedures at
  `POST <prefix>/api/<name>`;
  exports under `/__fabrika/connect/<export>.v<version>.<procedure>`, each export's
  description at `/__fabrika/connect/<export>.v<version>`; a webhook
  appends `/:bindingId`; the vocabulary's `notifications: true` (ADR-0088) adds the push rows under the reserved
  `/__fabrika/push` (`PUSH_PREFIX`), today three: the service worker's, `GET /__fabrika/push/worker.js`
  (`PUSH_WORKER_ROW_ID`, source `push`, kind `query`, caller `human`, requirement `member`), which `boot` serves as the
  fixed script of `implement/push-worker.ts`: no `fetch` handler, no cache, no read of a push's payload; and the
  subscription row, `POST /__fabrika/push/subscription` (`PUSH_SUBSCRIPTION_ROW_ID`, kind `mutation`, the same caller
  and requirement, a JSON body of `PUSH_SUBSCRIPTION_LIMITS.maxBytes`, rules of its own in `procedures`: a bucket per
  caller and nothing else), which `implement/push-subscription.ts` reads (`op` `status`, `record` or `remove`) and
  `dispatch` answers as `{ status: 'mine' | 'other' | 'unknown', endpoint }` over `@fabrika/db`'s
  `fabrika_push_subscriptions`, in one transaction, under the token's subject. A terminal is a 403; a record's endpoint
  must be a URL of `PUSH_SERVICE_ORIGINS` as the URL parser writes it, and its `key` the environment's current VAPID
  public key (`BootOptions.pushKey`; without one a record is the 503 `push_key_missing`); an endpoint bound to another
  principal (409 `push_subscription_taken`) and a replacement of one that was not the caller's (409
  `push_replacement_refused`) roll back. The inbox row, `POST /__fabrika/push/inbox` (`PUSH_INBOX_ROW_ID`, the same
  form, `PUSH_INBOX_LIMITS`), takes `{ endpoint }` and answers the worker's `PushInboxAnswer`: for the caller's own
  subscription, the caller's rows of `@fabrika/db`'s `fabrika_notifications` it has not read (at most
  `PUSH_INBOX_LIMITS.rows`), of which only those the caller may read now (`#mayRead`: a row about an object takes
  `#onRef`, the `on` check; an application-wide one the action as a global grant; an undeclared action nothing);
  every row read is recorded as read (`fabrika_notification_reads`), shown or not, and `more` counts the rest, unchecked. Another principal's subscription is
  deleted and answered `mine: false`, as is one the table does not hold. A notifying contract does not boot without a
  `scoped(tables)` layer. The artifact parser admits exactly those three rows field for field, and only beside
  `notifications: true` and the reserved prefix. No authored path may lie under `/__fabrika`.
- **`realtime: true` adds the rows of the live connection and `tables.*.live`, what is told of each table (ADR-0106), and
  nothing else** (ADR-0105, `LIVE_ROWS`). `contractDigest` leaves `live` out, as it is worked out of the policies. The handshake
  `GET /__fabrika/live/socket` (kind `live`) and `POST /__fabrika/live/renew`, both `human` with requirement `member`.
  It needs an SPA of signed-in people and tables. `boot` hands an admitted handshake to `BootOptions.live`; without one
  both rows are the 503 `live_unavailable` and pages refresh by the clock. **The hub sends that a topic changed, never
  what**: nothing a row holds may reach `HubSocket.send`. A connection ends `LIVE_LIMITS.admittedMs` after the proxy last
  admitted it (`LiveCaller.askedAt`, from `X-Fabrika-Decided-At`, so a late or replayed renewal extends nothing), and with
  its token at the latest; the hub asks the page to `renew` before that (`tick`), and asks the end first before every
  frame it sends (`#tell`), since a wake-up may be late. **One call of the hub reads the clock once** and hands that `now`
  on, and one frame reads the history once (`#take`): never ask either again in between. An answer of the row never says whether
  another person's connection exists. `serveContract` opens a hub only with `FABRIKA_LIVE_KEYS`, and the same keys
  decide `live` in the browser config. On Postgres its line (`live/line.ts`) takes 2 of the process's database
  connections and the pool keeps at least 2 (`processShare`); a process with fewer than 4 runs none. It is one client for
  the life of the process, which `Bun.SQL` brings back by itself; only one that fell silent is replaced, and never before
  its `close` settled, so one that does not close leaves the process without a line. Every wait of the line has an end,
  because `up` promises that changes of other processes are heard here. A 503 `live_unavailable` is no
  failure report. A grant's `from` says since when the page was told: a topic it already hears is not told again when its
  query is read anew.
- **`ctx.live.close(person, { connection }?)` ends connections at once** (`implement/live-site.ts`), in every site that has
  `ctx.notify`, a job's transaction included. It records; `beforeCommit` writes a whole person down as `-#<person>`, so
  that the teller treats it as any loss of access and it survives a hub that is away; `Invocation.commit` opens a
  transaction for that where the site opened none. Only the end of one connection `send` tells the hub itself after the
  commit, once. Neither fails the site, and a job's attempt does not count the time. A job in a process of its own reaches
  the hubs over the line, which it only sends on. **The end carries the time after the commit**, and the hub compares it with when the proxy decided the handshake (`isBefore`): what is not later by
  `LIVE_LIMITS.clocksMs` ends or does not open, so neither the order nor a repetition of messages matters. Without
  `realtime` a site has no `ctx.live` at all. A test reads `kit.live.closed`.
- **`kit.live(person)` and `kit.live.audit()`** (`testing/live.ts`) open no socket and no hub: a page there is a grant and
  what `RecordingLive` was told since its read. `live-page.test.ts` runs the real client over the kit and the real hub.
- **A query's answer brings its page a grant** (ADR-0106, `implement/live-query.ts`), and only a page that asks for one:
  without `Fabrika-Connection` the answer is built as before, to the byte, which a test holds. `LiveQuery` is the
  `ReadLog` of the site's handles; `LiveAnswers.ticket` runs after the transaction, on `data.direct()`, and nothing in it may
  fail the query. **It signs nothing unless the release's own triggers have stood since before the query began**
  (`LiveChanges.stoodSince`): a deploy ends everybody's access once, and what its later migrations take away nobody says. **A reason why something is not told names a table, so it goes to `liveReport` (the test kit) and the log,
  never into the ticket.** `live` of a query stays beside its site (`withLive`, `handled.ts`), outside the artifact, since it
  decides nothing that Control approves. Whatever a site may newly read outside its handles counts as `outside` in
  `liveOfSite`, or its page is told that it hears of everything.
- **A site tells what it wrote after its commit** (ADR-0106, `live/telling.ts`): `LiveSite.written` reads
  `fabrika_live_changes` as the last statement of the transaction, `send` tells the hub fingerprints, deletes the rows and
  then asks the views (`Telling.after`: one round at a time in a process, never again about what failed; whoever asks waits
  for the round of its own rows alone, and a job's run not at all, only its process). Every new kind of site that commits must do both. **Whoever lost access is ended before anything is
  published**, and the answer waits for that alone (`Telling.ended`, 2 s at most), never for `told`. `LiveChange.at` is
  taken after the commit and before the views are asked: the hub tells nothing of a change to a person whose access ended
  since, so never take it later. **`#publish` looks for ends right before the change, with nothing awaited in between, tells every
  one, and rejects while one cannot be told. It tells nothing either while the triggers in the database are not those of
  this release's deploy** (`standing`, from `FABRIKA_LIVE_TRIGGERS` where the platform put them in place), and says so
  (`FailureReports.silent`) once that lasted ten minutes: never tell a change past it, add no exception, and keep no list of
  them elsewhere. The promise is that nobody hears of a change whose look began after their access ended.
  `live-rule.test.ts` puts everything that writes, tells and fails in random order and asks for it after every step; a new
  way for access to end or a change to be told belongs into it. What the teller remembers only spares work: an isolate may
  be gone after each request. What was not told is told by the
  next commit or the next renewal (`rest`), each batch by itself, or the hub could not leave out the one it knows. A trigger's topic may
  name a person, so nothing of it reaches a log. **`LivePort.publish` on Bun reaches the process's own pages over the line
  too**, or a page would hear of a change before an end that was told first.
- **The proxy reads the contract's endpoint table**, `contractProxyTable(artifact)` from
  `@fabrika/proxy-core/manifest`; nothing else describes an application to the proxy, and
  the strict manifest parser refuses any other form (ADR-0022 rule 3).
- **`schemaFromContract` (`platform.ts`) reads only the artifact**, so the static
  reader's artifact compiles to the same schema. It emits every
  field of A12's `AppSchema`, `workloads` included (each job and webhook with its sorted actions), and its output must parse unchanged with
  `@fabrika/auth`'s `appSchemaSchema`, which resolves every name it carries.
- **What IAM would refuse is refused at the source, not in the generator.** `buildArtifact`
  and `contractArtifactSchema` both refuse a `*` in any action name and a role named after
  `BUILTIN_ROLE_KEYS`; `buildArtifact` and the `CreatableDimension` type refuse `creates`
  for a dimension with `in`, because IAM's `createScope` makes only top-level values.
- Membership, scopes and share links are requests to IAM through `@fabrika/auth`'s
  `IamMembership`. The framework writes no grant and mints no credential.
- The framework generates no endpoint of its own for data: a webhook is bound by a procedure that declares
  `binds: '<webhook>'` (`ctx.webhooks('<name>').bind`), and a file is served by a procedure whose output is a file.

## The staged kit

The paved-road sprint (`docs/archive/sprint-2026-10-11-paved-road-core.md` and
`docs/archive/sprint-2026-10-11-paved-road-framework.md`) built it unit by unit; its
signatures are fixed, and each builder whose runtime a later unit adds throws `<builder> is not implemented (WU<n>)`
(`notImplemented` in `contract/problems.ts`). `defineVocabulary`, `defineTables(vocabulary, columns)`, `defineApp`
with its builders, `serve` and `defineDeps` run; the tables derive each key, container and child chain from the
vocabulary (`packages/db/CLAUDE.md`).

- **The file order is the type order:** `src/vocabulary.ts` (`defineVocabulary`) → `src/db/tables.ts`
  (`defineTables(vocabulary, columns)`, typed by the generated `TypedColumnList`) → `src/app-kit.ts` (`defineApp(vocabulary, tables)`)
  → `src/<slice>/endpoints.ts` (`app.group(…)`) → `fabrika.contract.ts` (`app.contract(…)`) → `src/app.ts`
  (`serve(…)`). Never type a table, a group or a handler by `typeof contract`: tsc reports TS7022 on the cycle.
- **`defineApp` computes the kit's types once** (`KitOf`, with `@fabrika/db`'s `DbIndex<DB, P>`); every context is a
  lookup in them. Keep per-endpoint types to lookups: `kit-scale.test.ts` holds 200 endpoints under the budget of
  `implement-scale.test.ts`.
- **A member a site may not use is an `Unavailable<'…'>` tuple**, never a missing property or `never`: a call fails at
  its line with the message, which names the fix. `kit-types.test.ts` compiles `kit-mistakes/` with `plain: true` (at
  most two lines, no `never`, no truncated or object type printed). A new rule the kit's types enforce gets a mistake
  there and a row in `kit-fixture/matrix.ts`.
- **`.handle` answers the endpoint without the handler's type.** The handler's return is checked against the output's
  input type only: a missing or mistyped declared field is a type error, a field the output does not declare is not,
  and the answer drops it (`project`, then the strict schema). So a misnamed optional field, or a raw row returned for
  an output whose camelCase fields are optional, is dropped silently; the skill sends every row through `fromRow`. A group does not nest; a mount nests groups. A group accepts an endpoint without `.handle`, because an options-first call cannot be checked
  against its own callback; `c.rpc` refuses it, naming `<group>.<endpoint>`, and refuses a group whose type is
  widened to admit one (`GroupInput`). A callback the group refused falls back to `GroupBuild`, which the mount
  skips, so the error is not repeated there.
- **A refused access form stays refused in the handler.** A written form is one object; when the compiler refuses it
  and falls back to the whole constraint (a union), `CheckedAccess` makes the capability and `ctx.db` an
  `Unavailable` that says so, never a union of every form.
- **A declaration exists only if the object carries it**: each off-road field is inferred from its optional field and
  then required (`DeclaredFields`), and an `unscoped` key that is no table is refused at its line, and so is
  a mode that may be `'write'` (a union or an optional one included) of a reference table
  (`ReadOnlyUnscoped`), which no site writes.
- **`connect` is a literal list and `issues` one literal**: a widened `string[]` or a union declares nothing, so the
  site refuses it with a message that shows the literal form.
- **The declared off-road fields** (`sql`, `unscoped`, `connect`, `issues`) are the only way to `ctx.sql`,
  `ctx.db.unscoped`, `ctx.connect` and `ctx.links`; a query and an export declare only `'read'`. The connectors are the
  kit's `imports`.
- **`DbHandle<typeof app, form, dimension, action, kind>`, `ReferenceHandle<typeof app>` and `SqlHandle<typeof app, mode>`**
  (`context.ts`) are the types of `ctx.db`'s handles and of `ctx.sql`, for a `queries.ts` function that takes one;
  `orm-handles.ts` pins them to the context. A bare `SqlTag` defaults to `AnyDbIndex`, under which a
  literal capability's `scope` finds no table; `SqlHandle` binds the app's index.
- **The runtime builds plain declarations, and `defineApp`'s signature is its only typed face.** `RuntimeApp` (in
  `kit.ts`) builds the same `ProcedureDeclaration`, `CronDeclaration`, `WebhookMountDeclaration`, link and export
  declarations `defineContract` builds, with `declared` (`declaredOf`: only the fields the options carry) and
  `unknownOptions` without the declared fields (`kitUnknownOptions`). The face answers a type no implementation can
  return (`contract`'s `imports` by the kit's imports), so the compiler relates the two nowhere else; `kit-runtime.test.ts` holds each builder to what its type says.
- **A site's handler is kept beside its declaration, never in it** (`contract/handled.ts`, a `WeakMap`): `.handle`
  returns a copy of the declaration, and a pending site carries `handle` on its prototype, so `compileContract`, the
  static reader and a spread see the declaration only, handled or not. The SPA's sliced bundle therefore evaluates to
  the same contract, without one handler.
- **`app.contract` derives the `imports` section** from the kit's imports and the RPC endpoints whose `connect` names
  each (`usedBy`, sorted), with `kitImportsSection`, which the static reader calls too; a kit contract that writes an
  `imports` section of its own is refused. The section exists exactly when `defineApp`'s options are given, so the two
  overloads keep them apart: `defineApp(vocabulary, tables)` promises no section, and `defineApp(vocabulary, tables,
  { imports })` requires both the options and their `imports`. Options or imports that may be absent, or imports given
  only as a type argument, would let the type promise a section the runtime does not build (`colocated-mistakes/05`–`07`). A kit import no endpoint connects is refused by `buildArtifact`, as before.
- **`buildArtifact` parses `declared`** (the static reader copies it unchecked): `sql` and each `unscoped` mode `read`
  or `write`, `read` only on a query and an export; `unscoped` names tables of `src/db/tables.ts` and never a
  `fabrika_*` one, and `'write'` never a reference table (its rows come from a migration); `connect` only on an RPC endpoint, naming the kit's imports; `issues` on an RPC endpoint, a link
  mount whose `issuedBy` on its dimension is the endpoint's own access, and on a cron job, a link mount whose
  `issuedBy` and every grant are among the job's actions (`schemaFromContract` hands it to IAM as the job's `issues`).
  The artifact's `declared` section holds
  each site that declares anything, by endpoint id or `job:<name>`. It is present for every contract with a kit site,
  empty included, and absent for a `defineContract` one: `boot` reads from it alone which reach rule applies.
- **A kit contract's reach is the approved artifact's, whatever the leaf.** `boot` runs every endpoint of a contract
  whose artifact has `declared` with that declaration (`approvedReach`; none when the site has no entry), a
  `siteHandler` leaf or a plain function `implement` bound alike: `ctx.links` only for the mount it `issues`,
  `ctx.connect` only for its `connect`. Only a `siteHandler` leaf gets `ctx.db`. A `defineContract` contract keeps its
  reach by its imports' `usedBy` and its link mounts (`kit-reach.test.ts`).
- **A kit without tables** is `defineApp(vocabulary)` (`NoTablesIndex`):
  `serve(contract, { database: null })`, and only then `null` (`kitOriginOf`, `handled.ts`: `serve` refuses a contract no kit built, a copy included, so the origin cannot be lost); its procedures are served
  without `ctx.db` (`servedWithoutData` in `boot.ts`), and a site that declares `sql` does not boot.
- **`implement` is not on the application surface.** `@fabrika/app/implement` exports `serve`; the mirrored handler
  tree (`implement/implement.ts`) is the framework's own test entry, imported by relative path. Never re-export it.
- **`serve(contract, { database, deps })` adapts the kit to `boot`**: it walks the contract and builds the handler tree
  `implement` would (RPC and link mounts by path, webhooks by name, `jobs.<name>`, `exports.<name>.<path>`); each
  entry is a `siteHandler(handler, declared)` leaf, its handler run with the boot's dependencies. It refuses (`ContractError`) every endpoint,
  job and webhook without `.handle(…)`, naming each by its path: the types refuse one in a group, and `serve` also
  catches what they skip (a callback the group refused, a job, a webhook, a link or export procedure). `c.rpc` cannot
  refuse it at runtime, because the SPA's sliced bundle carries no handler at all. The snapshots of the kit's imports
  reach `boot` from the contract (`snapshotsOf`). `defineDeps(build)` runs `build` at each `boot`, and each handler runs with its boot's result
  (`AsyncLocalStorage`), so `get()` answers the boot serving the invocation, two runtimes of one process included; it
  throws at module load.

## Service contracts (the installation's own services only)

- **`@fabrika/app/service` is for IAM, Control and Operations, never an application.** `@fabrika/check`
  refuses the import (`forbidden-import`), the static reader refuses `defineServiceContract`, and the
  manifest parser reads the installation forms only in an entry platform composition marks
  `installation: true` (ADR-0022 "Installation entries"). It imports only `@fabrika/auth-core`, so a
  service's table module stays dependency-light.
- `defineServiceContract(id, (s) => ({ endpoints, reservedPrefixes }))` keys each row by its id;
  `s.health`, `s.protocol` and `s.service` write the row, and `null` is a row this composition does not
  serve (a switched-off transport). It refuses an `<app>@<env>` id, an `oauth` caller without scopes or
  scopes without it, and every table `compileEndpointTable` refuses. The proxy reads the same artifact
  through `serviceProxyTable` (`@fabrika/proxy-core/manifest`); never write manifest rows by hand.
- **`serveService` dispatches only through `planEndpoint`**, in this order: non-canonical path 400, no
  row 404, a `service` row without `X-Fabrika-Endpoint` naming that row and its digest 503, a path
  parameter that does not decode 400, then the row's handler. A `protocol` or `health` row ignores the
  header: the service authenticates it itself, and it also arrives unfronted or over a private hop that
  carries the calling service's own header (ADR-0022 rule 5). It checks no proxy secret; the only installation
  service that gets one is IAM, which reads it for attribution only. It needs a handler for every row it serves.
- `dispatchRpcRequest`, `initRpc` and `createRpcClient` stay for the installation's typed RPC mounts;
  a row handler of a `{ method, input }` mount calls `dispatchRpcRequest`.

## Serving a contract

- **`boot` dispatches only through `planEndpoint`** over the compiled artifact's
  table. There is no second router: an unknown procedure under an RPC prefix is 404
  and never the SPA, and a non-canonical path is 400.
- **The proxy secret comes first** (ADR-0022 rule 5). When `FABRIKA_PROXY_SECRET` is set, a request
  without `X-Fabrika-Proxy-Secret` equal to it is a 403 before any other answer — also for an unknown or
  non-canonical path — and only a `health` endpoint is served without it. The 32-byte SHA-256 digests
  are compared with `node:crypto`'s `timingSafeEqual`, never the secrets and never with `===`. `serveContract` and the Cloudflare object pass `requireProxySecret`, so the application does not
  boot without one (or with one under 32 characters); the test kit sets none.
- **Per request, in this order** (ADR-0012 §5): proxy secret → canonical path → `planEndpoint` →
  the proxy's endpoint (`X-Fabrika-Endpoint`) → token verification with `@fabrika/jwks`'s shared verifier → caller kind →
  requirement (`satisfies`) → admission → strict input (a string or key holding U+0000, which Postgres `text` cannot
  store, is a 400 like any other refused value; so is a path parameter holding one) → access form → the caller's row (`ctx.caller`,
  ADR-0079; its refusal answers first, and a `creates` form comes after it) → remove the `from` field → a keyed mutation's receipt (ADR-0078) → handler → output projection → the header policy. Caller kind,
  requirement and access form are authorization; same-origin and content type are
  admission. Neither is the proxy's enforcement decision; never reorder them so that admission or input
  parsing answers a caller the requirement refused.
- **A mark of `untrusted()` is metadata beside a tool, never part of a shape** (ADR-0109). `SchemaShape` does not hold it,
  so the rows, an export's description, the snapshots and every comparison of shapes stay as they were. It is read only
  from the output of a procedure that declares `mcp`, into `ContractArtifact.mcpTools`. Both forms of a schema carry it: a
  zod schema as a check that checks nothing, a `DataSchema` as a replayed step. `McpField` (`group.ts`) refuses `mcp` in
  the types where no agent calls; `mcpToolProblems` is the check, because Control reads contracts nobody type-checked.
- **`ctx.caller` is the caller's row, read by the framework before the handler** (ADR-0079). `defineApp`'s
  `caller: { table, principal, missing, refuse? }` (`contract/caller.ts`, parsed by `parseCallerDeclaration`) is kept
  beside the contract (`withCaller`, `handled.ts`), never in it, and a procedure's `caller: false` beside its site
  (`withoutCaller`); `kitUnknownOptions` lets `caller` through (`RUNTIME_PROCEDURE_FIELDS`) and the static reader
  accepts both, so the artifact is the one the same contract without them compiles to. `serve` gives every RPC group
  procedure that is not public and does not opt out the declaration (`SiteHandler.caller`), and refuses `caller:
  false` anywhere else. `dispatch` decides the access form first and then
  reads the row (`admitted`), through `@fabrika/db`'s `rowsNaming` in the invocation's transaction with the request's
  file binding (`implement/caller.ts`). Never the other way round: each read of the access form takes a connection of its
  own, and a request that kept one and waited for a second would wait for ever once as many of them as the pool has
  connections ran at once (`request-connection.test.ts`). The row's refusal still answers before the access form's. Only
  a `creates` form comes after the row, because it asks IAM to create a scope and reads no row. A `user` principal without
  a row, or with one a `refuse` rule meets, is a 403 and neither IAM's scope nor the handler runs; two rows are
  `caller_ambiguous`, a rule naming a column the row lacks `caller_column`; any other principal gets `null`. It decides
  no access and the proxy sees none of it.
- **An endpoint validates with its schema once its shape is the approved one** (`approved.ts`). Boot reads the
  bundled artifact and checks its digest, not the evaluated schemas. So the first time an endpoint takes an input or
  answers JSON, `approvedInput`/`approvedOutput` describe the schema the application evaluated and compare its
  canonical shape with the row's. The same shape validates with the application's own schema (its messages, defaults,
  transforms); another is a 500 with `framework_fault: schema_unapproved` for that endpoint alone. A redirect, an
  attachment and a file output are not compared; a query's input is already built from the row's shape.
  What else boot still takes from the evaluated contract it compares with the artifact at boot and refuses to start on a
  difference: a procedure's kind and whether it has an input and an output, an SPA's and a link's prefix and directory, a
  webhook's actions (served from the artifact) and a token purpose's claims shape.
- **The proxy names the endpoint, and the application agrees or answers 503**
  (ADR-0022 rule 5). `X-Fabrika-Endpoint: <id>@<digest>` must name the endpoint
  `planEndpoint` selected, with this version's `requirementDigest` of its row; a
  missing, malformed or different header is a 503 before the token is read. Only a
  `health` endpoint may arrive without it, because the platform's liveness probe dials
  the application directly. Tests reach the runtime through the harness's `bootApp`,
  which adds the header the way the proxy does.
- **Caller kinds** come from the token through `@fabrika/auth-core`'s `callerOf`, the
  mapping the proxy applies too (`presentedBy` only adds the principal): `ptype:
  'user'` is `human`, `ptype: 'service'` is `machine`, `ptype: 'app'` is `app:<workload>`, an
  anonymous token (a share link) is `link`, and a person's token with `act` is `agent` (ADR-0090): the person's
  `UserPrincipal` plus `ctx.agent` and `ctx.via` (`mcp` for a tool's call, ADR-0109: information, never a check), and only
  a group that lists `agent` has them. The dispatcher repeats the
  proxy's scope check (`agentScopeAdmits`) after the caller check. A job or webhook token and an OAuth resource token
  are no caller. Never map a token to a caller kind anywhere else. A `human` principal's `email` is the token's
  `email` claim and nothing else (never derived from `label`); a `human` token without it is 401 (`no_mailbox`).
- **The caller document is information for the page, never a check.** `pageCallerOf` lists the token's grants as
  the contract's actions each covers (a pattern included), global ones apart from each scope value's, and asks IAM
  nothing. Never let an endpoint, or the framework, decide by it.
- **Admission** treats a request without an `Authorization` header as a session
  request: when it is not a `GET` it needs `Sec-Fetch-Site: same-origin`. A
  cross-site page cannot add that header without a preflight, and the application
  answers none. Every RPC request needs `Content-Type: application/json`.
- **`Ref` and `Within` are bound to their request** with `AsyncLocalStorage`.
  The runtime's authority refuses a value its runtime did not mint, one whose
  request has ended, and one from another live request; `@fabrika/db` checks kind,
  dimension and action itself. Both classes keep their grant and their issuer in
  private fields and need a module-private token to construct; never export that
  token.
- **Every `boot` call makes its own issuer, and only that call holds the mint.** `createCapabilityIssuer`
  answers a mint and the one authority that accepts what it mints. `boot` binds the data layer, the stored
  files, the membership requests and `deps` to the authority, and hands the mint to `ContractRuntime`
  and `bindJobs` as a parameter, never through a module export: an application can load any module of the
  package by URL (the package ships `src/`). So a mint application code makes, or a second runtime it boots
  with keys of its own, mints what the served runtime's stores refuse. There is no process-wide authority:
  the Worker adapter's runtime per environment and a retried boot each have their own. Tests mint through an
  issuer of their own. Never export a runtime's mint, nor a handle on the running request beyond
  `isActiveRequest` (`capability-mint.test.ts`). The checker refuses an application import of `boot`.
- **An action held through a relation only is refused twice when it arrives as a grant** (ADR-0103). `authorize`
  (`request-checks.ts`) answers 403 `relation_only` before any read for an endpoint of the action, and hands every other
  endpoint the token's entries without it, so read a caller's permissions from `Caller.perms`, never from the token again.
  The mint has the same lock (`createCapabilityIssuer(relationActions)`): outside a job a capability of the action carries
  a relation and no value, container, reveal or path. The contract refuses it in every place `relation-actions.ts` lists,
  an application table among them, since a scoped endpoint reads every row of one with its own action. `testKit` keeps the
  rule; the generated isolation cases boot `directlyHeld` of the contract (`testing/direct-holds.ts`), because each of
  their callers holds one action in one scope.
- **`session: 'live'` is checked in `request-checks.ts` too** (ADR-0104), after the caller kind, over the token's claims
  (`liveSession`): 403 `session_required`. The proxy's check is the first one; this one holds where the proxy is older or
  missing. `ctx.session` exists only in a handler of such a row, in the types (`SessionContext`) and at run time
  (`dispatch.ts`), so a value of it is never missing by surprise. Every builder carries the field to `buildArtifact`, the
  `defineContract` one as well, because a guard a builder drops looks declared and is not. `testKit` signs a session of
  its own into the token of every person who is not `via: 'key'`; `leakSweep` asks each such procedure with a key.
- **A capability's facts are frozen at mint, and every resolution is a fresh copy.**
  The chain is stored as frozen pairs, copied into a new `Map` through built-ins
  captured at load, and `resolve` returns a new frozen grant each time. Whoever
  changes a returned chain changes only their copy; the data layer's next
  resolution still carries the chain that was checked. Never hand out the stored
  chain itself (`capability-chain.test.ts`).
- **`@fabrika/db` is bound by `boot`, once.** An application passes `scoped(tables)`
  as `serve(contract, { database })`. `boot` binds only an object `scoped` created
  (`@fabrika/db/framework`'s `bindScopedDatabase`), with the adapter's connection and
  the runtime's authority, and keeps the locator the bind answers for `on` and `in`. The
  application never receives the connection or the locator; a copy or a wrapper of
  the layer does not boot. A `ContractDatabase` (`tables` and `locate`) of the
  application's own is served as it is and gets no connection.
  `serveContract` and `runContractJob` import `@fabrika/db` before the application (it
  captures its built-ins and freezes the Kysely compiler at load), take `openPostgres` (`@fabrika/db/postgres`)
  then, and open it on `app_<FABRIKA_APP_ID>` as the runtime role `run_<FABRIKA_APP_ID>`, from
  `FABRIKA_APP_RUNTIME_DATABASE_URL` (ADR-0017), with at most `FABRIKA_APP_DATABASE_CONNECTIONS` connections, which a
  Zerops deploy sizes from the database's limit (ADR-0043; 10 without it, a value outside 1–100 is a `BootError`).
  Handed the provisioning credential `FABRIKA_APP_DATABASE_URL`
  instead, both are launchers: they load no application module, derive the runtime URL (`applicationRuntimeUrl`) and
  run the same command again without the provisioning credential (stdio inherited, signals forwarded, exit code
  propagated; `launcher.test.ts`), after making themselves non-dumpable (`src/undumpable.ts`, `prctl` through
  `bun:ffi`) so another process of the same user cannot read their `/proc/<pid>/environ`. That does not hold against
  `sudo`: on Zerops the application has it and reads the launcher's environment, provisioning credential included,
  until backlog 198 runs it without `sudo` (ADR-0082). Never load application code in a process that holds it, and never open the layer
  on it. On Cloudflare the application's object opens `openSqlite` (`@fabrika/db/sqlite`) over its own
  `ctx.storage` (see "The Cloudflare runtime"). No connection or a layer bound before boot is a `BootError`.
  `boot.ts` imports only `@fabrika/db/framework` at runtime (browser-safe), because the Worker adapter
  imports `boot`.
- **`on` needs a table that owns its dimension** (`ContractDatabase.tables`), and every
  access form needs a table for each dimension on its containment path that lies in
  another; `boot` refuses the contract otherwise, because a grant on that container
  would reach nothing. The chain is read per request (`locate`), never cached, so a
  moved object's next `Ref` carries its new chain. `on` checks the action on the
  object or any container of its chain and answers 404 for both "missing" and "not
  yours". `in` does the same check but answers 403 when not held; it reads the
  database only when the caller holds the action on the value or in a container
  dimension, and a missing scope is 404 only to a caller holding the value itself.
  `over` reads nothing: its `Within` carries the direct values and, separately, the
  container grants (`{ dimension, values }` per container on the chain) and the contained
  grants (`contained`: the action's grants on dimensions inside the `over` dimension, the
  listed resource's own included, S4), and the data layer matches each against the row's
  own key or chain columns in the same statement, so a list returns what a single read admits.
  Never expand a container grant into values: a scope moved out after the check would
  stay reachable. A `Within` over `MAX_WITHIN_VALUES` values in total is refused at mint
  (`CapabilityLimitError`: 403 to the caller, one log line).
- **`app` is the action held as a global grant, and the proxy alone decides it.** `{ action, app: true }` (an RPC
  procedure or an SPA; never a link procedure or an export, whose v1 reads one dimension) compiles to `{ form: 'app' }`,
  which `satisfies` meets only with an entry without a scope, so a scoped holder is the proxy's 403. `#access` reads
  nothing and mints `ctx.app` (`AppCapability`, `mint.app`); `ctx.db.app` (`endpointData`) holds every application
  table (`scope: { app }`) and, read-only, every dimension and child table whose read action or `appRead` holds the
  action, with the columns of that action (`count` only for an `appCount` action). It has no
  `ctx.members`, `ctx.links` or delegation. Never add a check of the grant's scope here: the requirement is the check.
  An `on`, `in` or `over` endpoint's `ctx.db.app` is built from its `Ref` or `Within` (`endpointData`): every
  application table, read-only, read where the endpoint's action is the table's read action.
- **A `~rel` entry is an action held through a relation, and the data layer decides where** (ADR-0073). The proxy's
  requirement counts it like any grant of the action. A `~relin` entry holds it only inside its node (`#heldRelations`
  reads it as a `RelationHold` with `inside`): it counts only where the relation's dimension, and a reveal's, is the
  node's dimension or lies inside it; `on` and `in` keep it where its dimension is the object's or on its chain
  (`#atObject`, which compares no node) and ask the db's `holdsThrough`, in batches of at most `MAX_WITHIN_VALUES`
  nodes, which compares the object's column with it in the statement and answers it narrowed to the node that column
  stores, so `on`, `in` and `over` equate the same spellings of a key; `over` carries the hold into its
  `Within`, where the db narrows each table's term by its own column. `on` and `in` mint a `Ref` through a relation only when a row of
  it names the caller at the object or a container on its chain, or reaches a row that reveals one of them for the
  action, now (`Ref`'s relations; empty for an IAM grant); `over` puts the relations into its `Within` beside the IAM
  values. An entry of a relation the contract does not declare counts for none. `memberReveals` adds the caller's
  grants at nodes whose rows reveal the `over` dimension to their members; `on` and `in` mint a `Ref` through such a
  row (`#revealedOn`, the db's `revealsToMembers`) and carry the grants it matched (`Ref`'s revealing). A table's
  `writeThrough` lets them mint a `Ref` through its path (`#throughCandidates`, the db's `holdsThrough`, asked in batches
  of at most `MAX_WITHIN_VALUES` values as `#revealedOn` asks), carrying the grants and relations at the path's dimension
  that matched (`Ref`'s paths). Every statement then re-reads the
  relation, revealing and path rows (`@fabrika/db`'s CLAUDE.md), so the framework caches nothing about them. The request
  frame's `standing` hands the db what the caller holds of an action in a dimension (empty when it holds none), which
  bounds the writer of a path column and of a member reveal's path under `assign`; a frame with no caller has none, so a
  job or webhook that names a node there is refused.
- **An `attachment()` output answers a file, encoded by the framework only** (`implement/attachment.ts`). Its value
  is the zod schema of the rows' array, marked (`attachmentOf`), so the handler's types, projection and validation are
  a list's; `describeContract` describes it as that array beside `attachment`, and `buildArtifact` writes the row's
  `output` as an `AttachmentShape` (format, fixed file name, limits within `ATTACHMENT_LIMITS`, scalar columns in
  order), refused nested in a schema, as an input and on an export. `dispatch` hands the handler's result to the encoder
  unprojected: it checks the row count before it reads a row, then projects, validates and encodes one row at a time,
  each field counted against `maxBytes` before the next is read, so neither a long result nor a wide row is copied
  or built past a limit. It encodes **before** the invocation commits, so an audited export (a mutation that writes
  its log row) keeps the row only with its file. Every text cell that starts with `=`, `+`, `-`, `@`, a tab, CR or LF, also after leading whitespace,
  or their full-width forms, gets a leading `'` before RFC 4180 quoting; a number keeps its sign. Rows over
  `maxRows`, a cell over `maxCellLength` and the first field past `maxBytes` (UTF-8, counted field by field) are
  `ServerFault`s (`attachment_rows`, `attachment_cell`, `attachment_size`): a 500, no file, a rollback. An XLSX
  (`xlsx.ts`) keeps the same bounds, every other part and header counted in `maxBytes` from the start, and writes every
  text as an inline string, never a formula; keep it free of a dependency and of Bun APIs, as the Worker adapter serves
  it too. The answer
  takes the header policy like any procedure (the proxy applies it there too); `Content-Type` and the
  `Content-Disposition` of `files/treatment.ts`'s `contentDisposition` stay. The client's attachment procedure is
  not a function: `download(api.<procedure>, input)` posts, saves the file in a browser and answers it as a `File`;
  `fetchFile(api.<procedure>, input)` is the same call that saves nothing.
- **Every handler's `ctx.signal` ends with its request** (`handlerSignal` in `bounded.ts`): the request's own signal
  (the client left, the runtime closed the connection) or `REQUEST_BUDGET_MS`, which equals `Bun.serve`'s default
  `idleTimeout`. A procedure commits only while it is live (`request_cancelled` otherwise). A webhook delivery's ends
  with its time limit alone (`deadline`), and it commits regardless (`commit(null)`): its claim fences a second copy, and a rollback would make the provider
  send the same slow work again until it gives up. A copy that finds the claim held gets 503 with `Retry-After`; only a
  completed delivery is answered as received (`webhook-delivery.test.ts`).
- **Output is projected, then validated:** `project` walks the output's zod schema
  and keeps the fields it declares; a union takes the first branch, in order, whose
  schema accepts the value reduced to it. The strict output schema then validates
  the result. No accepting branch, or a refused value, is a 500.
- **One error envelope**, `{ error: { type, message, issues? } }`. A client error
  (4xx) keeps its message and issues; `@fabrika/db`'s `NotFoundError` and
  `ConflictError` are read by `name` (404, 409), and so is its `QueryRefusedError`
  `list_cursor`, a list cursor the caller sent that is not this list's (400 `list_cursor`).
  Every other refusal of the data layer stays a 500. Every 5xx and every refused
  capability answers the fixed `Internal error` (or `Service unavailable` for 503)
  with no metadata, because a message may quote a connection string.
- **A 5xx is reported as a fixed code** (`implement/failures.ts`): `framework_fault`, `unavailable`,
  `capability_refused`, `query_refused`, `handler_status` (a thrown 5xx status) or `handler_failed`, chosen by
  `instanceof` against the framework's own classes, never by `name`. The server log gets one line,
  `fabrika: <endpoint>: <code>`, plus a framework failure's `reason` and its fixed catalog text (`SERVER_FAULTS`,
  `CAPABILITY_REFUSALS`, `@fabrika/db`'s `QUERY_REFUSALS` and `CAPABILITY_ERRORS`, whose `CapabilityError` is
  `capability_refused` too); never a message, which can quote request data, and nothing
  of any other error, its name included. Each of those classes takes its reason first: a new failure picks one. Every other runtime
  log line follows the same rule: a failed webhook delivery logs `delivery_failed`, a file cleanup or sweep the step that
  failed (`object_delete_failed` …), a job its failure code; none interpolates an error, its name or message, or a
  request value. With an Operations DSN it is also one `RequestFailed` event (logger `fabrika.requests`): fingerprint
  `fabrika-request-failed`/endpoint/code, tags endpoint, code, reason, status and the proxy's request id when it is a bounded
  token, at most `MAX_FAILURE_REPORTS_PER_MINUTE` per process and minute. Never the input, a header or a row. The
  delivery is not awaited; the Worker adapter hands it to `waitUntil` (`ContractApp.fetch(request, exec)`).
- **The author's own run sees what was thrown** through `BootOptions.revealHandlerErrors` (a `HandlerErrorSink`,
  `implement/failures.ts`), which only `fabrika app dev` and a test that passes it to the kit set: after the log line,
  `FailureReports` hands it what a request's 5xx threw, whole, and a job attempt what it threw (never a lost lease or a
  mail failure). Every call goes through `reveal`: a sink that throws logs one fixed line and changes nothing of the
  failure, its classification, retries or report. The log line is the same with or without it; a deployed
  application never sets it. The kit leaves it off unless a test passes one: the platform build's test step echoes the
  test run's output into its build log, and a refusal's message may quote a value.
- **A report carries what was thrown, scrubbed; a log line never does** (ADR-0059). `OperationsReport.error` is sent
  before the framework's own exception, which stays last so the fingerprint and the title do not change
  (`jobs/exception.ts`): the type (an identifier `name`, else `Error`), the message, frames parsed from Bun's and V8's
  `stack`, causes. A framework failure (`failureReason` is not `null`) sends its reason and catalog text, never its
  message. Every text passes `environmentScrubber` (`jobs/scrub.ts`) first: every `FABRIKA_*` value except the
  public ones in `PUBLIC_FRAMEWORK_VARIABLES`, application variables whose name matches `SECRET_NAME`, URL
  credentials of either, and the credential patterns. Caps: `MAX_MESSAGE_LENGTH`, `MAX_FRAMES`, `MAX_CAUSE_DEPTH`,
  `MAX_EXCEPTION_BYTES` (Operations refuses an ingest message above 120 KiB). A new credential the platform hands the
  application is a `FABRIKA_*` variable and is scrubbed by default; keep `PUBLIC_FRAMEWORK_VARIABLES` to values a
  browser may see.
- **A crash is reported only with a DSN, once, and fails as before** (`implement/crashes.ts`). `serveContract` reports a
  startup that throws, then rethrows; once it serves it listens (`ContractServerOptions.crashes`, `process` by
  default), reports the first uncaught exception or unhandled rejection, waits at most `CRASH_FLUSH_MS`, removes its
  listeners and raises the value again so Bun prints it and exits with 1. On Cloudflare the object reports an isolate's
  first failed boot and, once booted, each unhandled rejection (`ContractWorkerOptions.rejections`, the global event
  by default), within the per-minute budget. Listeners start only after a successful boot, so a boot failure is not
  reported twice; a request's and a job's failures are caught before any listener. Tests inject the event source:
  never let a test install a listener on the real `process`.
- **`boot` refuses to start rather than answer nothing**: an SPA or a link mount without an asset server, a link mount
  whose dimension no table owns, a webhook or a procedure with buckets without a `scoped(tables)` layer, a public
  procedure whose challenge names an application variable (its secret or its site key) that is not set, a job that cannot run (see Jobs), an endpoint that asks IAM with no
  membership transport (`BootOptions.membership`), a handler outside the contract, a
  missing handler, an access form whose containment no table locates; on a SQLite database (`sqliteProblems`) a file
  kind with `scan: true`. Each refusal lifts when its work unit ships the runtime.
- **The framework asks IAM; IAM decides** (`membership.ts`). Every request carries the
  verified token, the proxy's `X-Request-Id` (a delegation grant is bound to it) and the
  proxy's `X-Fabrika-Delegation`; `creates` without one is 503 and IAM is not asked.
  `ctx.members` is management where the action is the dimension's `members.manage` (`endpointMembers`), and elsewhere
  on, in or below a dimension with members the read-only directory of the nearest one, as the artifact records it
  (`directories`, written by `buildArtifact` through `directoryReach`, read by `endpointDirectory`, all of
  `@fabrika/auth-core`): `get(principalId)` of the value the `Ref`'s chain holds everywhere (IAM's `findMember`
  checks the endpoint's own action, one of the dimension's `lookups`, on that value), `list()` only for its
  `members.list` (ids, roles and affiliation; labels only where the dimension declares `directory: 'labels'`, never emails;
  there the label's type is `string` and a null from IAM is the `iam_answer_unlabelled` fault); and
  `ctx.links` only where the `Ref`'s action is a link mount's `issuedBy` for its
  dimension: the types (`ContractContext`) and `facilitiesOf` in `boot.ts` decide the
  same, so change them together. A `Ref` passed to IAM must be this request's, for the
  endpoint's own dimension and action. A webhook gets neither; a job gets `ctx.links` only as Jobs says. A directory
  does not need the transport to boot: without one only its `list()` and `get()` calls answer 503.
- **`ctx.signOuts` ends sessions once per request** (ADR-0104 §6, `implement/sign-outs.ts`). `start` writes the framework's row
  (`@fabrika/db`'s `sign-out-requests.ts`) in the invocation's transaction and asks IAM with the caller's token for two
  seconds; anything but an answer is `pending`. `finish` reads whom the request names from that row, never from the job's
  code, asks with the job's token and settles the row under the job's fence. The rules over `signsOut` are one module,
  `contract/sign-outs.ts`, asked by `build.ts` and `artifact-schema.ts` alike: `session: 'live'`, the action of
  `members.signOut`, a job that finishes, and no such job where nothing starts. `packages/check`'s reader and `boot.ts` (no membership transport) follow it.
- **A link procedure re-reads the object's chain on every request** and answers 404 when
  it differs from the chain the key was issued for, so a link stops working once its
  object moves. It admits only a key of its own mount.
- **Revocation takes effect within the token lifetime** (ADR-0022 rule 6): a
  removed member or revoked link keeps access until its cached token expires, at most
  300 s. The framework checks the token, not IAM, per request; never add an IAM call per
  request to close that window.
- **The share SPA's bootstrap is the document's first script.** `withBootstrap` inserts
  `<script src="<prefix>/__fabrika-share.js">` right after `<head>`, so it runs before
  every module and every telemetry script; it removes the fragment and keeps the key in a
  closure (`shareKey()`). Never serve the key anywhere else, and never read
  `location.hash` in application code.
- **The anonymous kinds read no token.** A public procedure runs its handler as the endpoint's own workload; a webhook
  as the webhook's. Their body limit is enforced while reading (413), because the proxy never sees a body.
- **A procedure's buckets are charged before its body is read and stay charged whatever follows** (`#admit`,
  `bucketsOf` in `public.ts`): each take is one statement of `@fabrika/db`'s `Admissions`, keyed by the endpoint id
  (`PUBLIC_MUTATION_RATE` holds a public mutation's defaults), never a counter in the process; `bytesPerHour` reserves
  the body's declared length. The client is `clientBucket`: `X-Fabrika-Client-Ip` only, an IPv6 address by its /64
  (`clientAddressKey` in `@fabrika/auth-core`, shared with IAM), kept as a digest; never read another forwarding header. Admission is not authorization.
- **`ctx.kick` sends its jobs only after the commit, and the answer never depends on it** (`#kickAll`): each declared
  job once, to the request's `waitUntil` or detached, never rejecting, and nothing for a refused, rolled-back or
  cancelled request. The kicked run is the job's own (its key, its lease, its retries), never the request's. Never
  await the kick, and never give it a payload: the job reads its rows. Every kick writes a `kick` wake in the site's
  transaction (`#recordKicks`, before the answer), due now by the database's clock (`JobWakes.now`);
  `ctx.kick(job, { at })` writes only that wake, deduplicated per job and due second (`kick:<job>:<s>`). A job's kicks
  are written after its attempt succeeded, before its finish.
- **`ctx.notify` writes a row of the person's inbox in the site's transaction, and nothing else** (ADR-0088 §6,
  `implement/notify.ts`): a mutation's (public and link ones included), a webhook delivery's, a job's as `tx.notify`
  inside `ctx.transaction`; a query, an export and a job outside its transaction have none, and a vocabulary without
  `notifications: true` gets one that only refuses (`undeclared_notify`). `about` is `{ action, on: { <dimension>: key } }`
  or `{ action, app: true }`, the **recipient's** action, which grants nothing and the writer need not hold. Everything
  the inbox's `#mayRead` will read is checked before the row exists, because a row it cannot check fails every read of
  that person's inbox: the person, the plain-text title and body (`NOTIFY_LIMITS`, no control character but a body's
  `\n`, no lone surrogate, no bidirectional control), a path whose `GET` plans to a `spa` or `public-spa` row
  (canonical, an optional query, no fragment; a link SPA needs its key, so none), a declared action and dimension, and,
  for a dimension a table owns, the key located in the site's own transaction, so a key the table cannot read (a UUID
  column handed other text) fails the writer there. That one refusal cannot be caught and gone on after: the data layer
  has no savepoint, so on Postgres the statement fails the whole transaction, while SQLite writes the row. A missing
  object is written all the same: refusing it would tell the handler's caller whether it exists, and the inbox shows
  nothing about it. Every refusal is `refused_notification`. The check covers the contract the writer ran under: a
  deploy within a row's seven days that gives a dimension an owning table can still make an older row fail the inbox.
  Nothing kicks a sender yet: the sending job is a later slice.
- **A public procedure's challenge is verified after its buckets and its body, before its handler, and recorded once it
  passed** (`challenge.ts`). The provider list is closed (`turnstile`, `altcha`) and each one's browser sources are
  fixed (`CHALLENGE_ORIGINS`: Turnstile's origin, which `buildArtifact` adds to `scriptSrc`/`frameSrc`; ALTCHA's
  `blob:` workers, which it writes as `csp.workerSrc`, a directive no contract declares). The record keys on
  the passed verdict's `replayKey` for its `recordMs`: the token for Turnstile, the challenge's signature for ALTCHA,
  whose one solution can be spelled as many tokens. Never key the record on an ALTCHA token. Turnstile's siteverify gets one deadline for the call and the
  body (`CHALLENGE_LIMITS`), a byte budget and no redirect; it passes only `success` for the request's host, the
  widget action the artifact records (`challenge.action`, by default `challengeAction` of the endpoint id; `buildArtifact`
  refuses one two procedures share) and a fresh `challenge_ts`. A token the visitor got wrong is 400
  (`challenge_failed`), as a 0.5 form answered; an unreachable provider or one that refuses the secret is a 503
  `ServerFault`. A passed token's digest is recorded under the action (`recordChallenge`): a second use is a replay,
  whatever the provider answers.
  Only `devKit` exempts one token (`repeatableChallengeToken`, Turnstile's test-widget token, which never changes);
  never set it outside `app dev`. The secret is the application variable the contract names (`challenge.secret`), read
  by `boot`, which refuses to start without it; never put the value in the contract or a log.
- **An ALTCHA challenge is the application's own, issued at a row the build adds and verified in process**
  (`altchaChallenge`). `buildArtifact` writes, beside each such procedure, the row `<endpoint>.challenge` (source
  `challenge`, `GET /__fabrika/challenge/<action>`, the procedure's `crossOrigin`, no body or schemas) with its own
  buckets (`CHALLENGE_ISSUE_RATE`), and `contractArtifactSchema` refuses a challenge without exactly that row, a row
  without its challenge, and `workerSrc` without either; a `challenge` row is no workload (`declared` holds no
  actions for it). `boot` serves it as the `challenge` kind beside the procedure: the anonymous share, its buckets,
  then a challenge signed over its parameters (the contract's `cost` and `maxAgeMs`, the action and the request's
  host). Verification reads the payload strictly (exactly the parameters `issue` signs; the widget's `test` payload
  and a server-signed one are refused unread), checks the action, the host and the expiry, then the two HMACs
  `verifySolution` computes with keys derived from the variable for each use. Its verdict carries the replay key
  and retention through the signed expiry plus clock skew, even after a deploy reduces `maxAgeMs`, so the payload is
  read once. It never makes a network call, so it has no `unavailable`. `boot` refuses a key under
  `ALTCHA_LIMITS.minKeyLength` (every challenge publishes a signature a short key could be guessed from); the build
  refuses a `cost` a slow phone would not solve in time (`altchaSolvable`); the counter is drawn from 1, so no solver
  skips attempts the widget makes; the issuer's buckets are at least twice the procedure's (`challengeIssueBucket`) and
  `CHALLENGE_PREFIX` is reserved; the widget's `footer`, which it renders as HTML, is no prop of `Challenge`. Only `BootOptions.challengeWork` (the kit's and `devKit`'s `MINIMAL_CHALLENGE_WORK`) lowers the
  work; never set it in a runtime adapter. `challengeUrl(api.<procedure>)` (`@fabrika/app/client`) is the one place a
  page learns the path, from `declaredChallengeAction`, the build's own rule; `@fabrika/ui/challenge` renders the widget.
- **A webhook's verifier is framework code** (`verifiers.ts`): a preset (`github-sha256`, `slack`, `standard-webhooks`,
  `stripe`, `twilio`), an `{ hmac }` shape, or `{ basic }` / `{ bearer }`, over the raw body, a signed timestamp within
  `WEBHOOK_TIMESTAMP_TOLERANCE_MS`. Twilio signs the public URL: the delivery's `url` is `FABRIKA_APP_ORIGIN` and the
  raw request target, never the `Host` header. A `basic` or `bearer` row declares `authorization: 'forward'`, the only
  way `Authorization` reaches an anonymous endpoint (ADR-0022 rule 3), and a value carrying `px_` never does, so
  `setSecret` refuses such a secret. Only `github-sha256` checks the account the payload names.
- **A signed token is verified as its input is parsed** (`implement/tokens.ts`): only a top-level field of a procedure's
  input or `http.query` carries one (`buildArtifact` refuses it anywhere else, an export included). The HMAC covers the
  key id, the purpose, the expiry and the claims; the claims are parsed again by the purpose's schema. The keys are
  `FABRIKA_TOKEN_KEYS`, the signing key first; a retired key stays there while a token it signed may live (Control).
  The texts a verified token carries are the only absolute redirect targets a request may name besides the listed
  origins. A token is no credential: it opens no mount.
- **While a staged-kit site's handler runs, the global `fetch` reaches only its `egress`** (`implement/egress.ts`):
  `boot` wraps `fetch` once, and `runAsSite` scopes each handler. An entry is an exact origin or a one-label pattern;
  `parseEgressEntry` and `egressAdmits` of `@fabrika/auth-core` are the one rule the build, the artifact parser, this
  guard, the checker and the approval diff apply. A framework facility a handler calls (mail, a
  connector, IAM, the object store, the JWKS) runs through `platformCall`/`platformFacility`, outside the site's scope;
  a new facility that makes its own requests must too, or every site that uses it needs an egress it never declared.
  A declared call goes out with `redirect: 'manual'` and the guard follows its redirects itself (`declaredFetch`, the
  same `follow` loop public egress uses): each hop must be a declared origin (`undeclared_egress` otherwise), a 307 or
  308 sends the buffered body again, a cross-origin hop drops the credential headers. Never hand a site's request to the
  runtime with `follow`: a partner's redirect would carry its body and headers to any host.
  It is no sandbox: code that kept the `fetch` it found before boot, or opens sockets, escapes it.
- **The guard alone sets a hop's transport** (ADR-0093): a handler's `tls`, `proxy` or `unix` is refused
  (`refused_transport`), never dropped. A site's `clientCertificates` names the application variables of the client
  certificate it presents to an exact origin of its `egress`; `boot` reads them once (`readCertificateVariables`,
  refusing a missing or non-PEM one, and every one on a runtime whose adapter does not set `presentsClientCertificates`:
  a Worker), `siteEgress` turns them into `DeclaredOrigins`, and `declaredFetch` attaches `tls` (`cert`, `key`,
  `passphrase`, `ca`, `rejectUnauthorized: true`, `serverName` the origin's host) with `keepalive: false` and no `Host`
  of the handler's to each hop to that origin, and to no other. Never let a handler's value reach `tls`.
- **A cron job's `egress: 'public'` reaches public hosts only** (ADR-0075): `runAsSite` takes the job runner's
  `PublicEgressRules` (`publicEgressRules`: the hosts the framework variables and `FABRIKA_EGRESS_REFUSED_HOSTS` name,
  and the adapter's `resolveHost`, which only the Bun adapter passes). Each hop goes out with `redirect: 'manual'` after
  `publicEgressRefusal` (`@fabrika/auth-core`, shared with the checker) and the resolver admit it, to the checked
  address with the checked name as `Host` and `keepalive: false` (Bun pools by address; `public-egress-pinning.test.ts`
  holds Bun to both); the guard follows redirects itself and bounds each request (`PUBLIC_EGRESS_LIMITS`): it
  reads the body whole before `fetch` answers and aborts the hop's request at the cap or when it drops a redirect, since
  cancelling a reader leaves Bun downloading, and asks for `identity` with Bun's `decompress: false`, refusing an encoded
  answer (`encoded_egress`). No other
  site runs with the rules: `siteEgress` turns a `'public'` it was never meant to hold into no reach.
- **A webhook's `limits` bound its body and its handler** (`WEBHOOK_LIMITS`): `maxBytes` (1 MiB by default and at most)
  is its row's body limit, read within the deadline `bodyDeadlineMs` derives from it; `timeoutMs` (10 s, at most 60 s)
  is its handler's, which the artifact records on the mount and the delivery claim's lease outlasts.
- **A binding is written by a procedure that declares `binds: '<webhook>'`** (`webhookBindings`): `ctx.webhooks('<name>')`
  names only that webhook, `.bind(capability, account)` and `.unbind(capability, id)` take a capability of this
  request on the bound value (a `Ref` of the webhook's dimension, an `AppCapability` for `'app'`) and run in the
  procedure's transaction. A `Ref` held through a relation, a member reveal or a secondary path is refused
  (`conditional_binding`): a binding outlives the rows every statement of such a `Ref` re-reads. A webhook bound to `'app'` has one row per binding with the scope `APP_BINDING_SCOPE`; its
  handler mints `ctx.app('<action>')` for a declared action, as a job does, and holds no `ctx.refs`.
- **A webhook delivery is checked in a fixed order**: binding (404), signature over the
  raw body with that binding's secret (401), account (403), input after dropping every
  undeclared field (400, `project` then the strict schema), the webhook's credential (503:
  IAM refused or could not sign its key, or the token lacks a declared action), delivery
  key. The credential is asked before the key is recorded, so GitHub redelivers a delivery
  that could not run. Never verify the signature after parsing.
- **Replay protection keys on authenticated content only**: the delivery key is
  the SHA-256 of the binding id, the id the scheme signs (if any) and the raw body, kept per binding for `WEBHOOK_REPLAY_RETENTION_MS`
  (30 days). `X-GitHub-Delivery` is unsigned, the caller's word: it decides nothing and reaches no log line. A redelivery of one event therefore has the same key and is ignored.
- **A webhook handler is at-least-once, and a delivery is recoverable.** The key is claimed before the handler runs,
  outside its transaction, under a lease of the handler's time limit plus `WEBHOOK_CLAIM_GRACE_MS`; a copy that finds
  the claim held is told to come back at once, without waiting. The handler's transaction completes the claim
  (clears the lease, fenced by it) right before it commits, so the work and the completion commit together. A failure
  gives the claim back, so the provider's redelivery runs it again; a crash before the commit leaves the claim to expire,
  and the next redelivery takes it over. A completion that finds its claim taken over fails the delivery
  (`webhook_claim_lost`) and commits nothing. A row without a lease is a completed delivery, as every row an older
  release recorded is. The handler gets the key as `ctx.delivery.key`; idempotent writes key on it (or use
  `insert(…, { onConflict })`). Never move the claim into the handler's transaction (a concurrent copy would wait on
  it), and never complete it outside that transaction (a crash between the two would lose the delivery).
- **A staged-kit site runs in its invocation's transaction** (`invocation.ts`). `serve` puts each site
  into the handler tree as `siteHandler(handler, declared)`; `boot` parses the leaf's declaration (a query's `'write'`, a
  table outside `src/db/tables.ts` and a `fabrika_*` table are `BootError`s) and runs the site with the approved
  artifact's (`approvedDeclaration`: by endpoint id or `job:<name>`, under the contract's digest), refusing a leaf whose
  declaration differs, filters `ctx.connect` to the declared connectors
  and `ctx.links` to the declared mount, and refuses a site without a `scoped(tables)` layer. `dispatch` opens an
  `Invocation` per request (`READ ONLY` for a query and an export), builds `ctx.db` by the access form
  (`endpointData`), ends the frame when the handler returns, validates the output, and only then commits; a throw, a
  refused output or an aborted request rolls back. A request, a public procedure and a webhook delivery run from the
  handler to the commit inside `Invocation.enclose` (`enclosedAnswer`): on SQLite the Durable Object's transaction
  encloses the handler, whose own I/O would otherwise wait for the transaction to end (`@fabrika/db`'s
  `InvocationTransaction.enclose`); on Postgres it only runs the work. Kicks run after the enclosure, and a failed
  COMMIT still cancels a file answer's object stream. Every handle checks `boundTo(frame)`: a handle kept past its
  handler, or called from another request or another `boot`, is a `CapabilityRefusedError`. `ctx.sql` runs only on
  a site that declares `sql`: `Invocation.sql(mode)` (a job's `tx.sql`: `jobSql`) asks `@fabrika/db`'s `DataAccess.sql`
  for the tag over the same session as the site's handles, bound by `boundTo` too. On a site without `sql`, `ctx.sql`
  (`tx.sql`) is `undeclaredSql`, which only refuses with `undeclared_reach` and names the declaration, and a declaring
  job's `ctx.sql` outside `ctx.transaction` is `jobSqlOutsideTransaction` (`sql_outside_transaction`), so an untyped
  call is no `TypeError`.
- **The framework's variables are every `FABRIKA_*` name, and they leave the process
  before any application module loads.** So do the container credentials variables of ECS and Azure Container Apps
  (`CONTAINER_CREDENTIAL_VARIABLES`): whoever reads them fetches the container's own credentials, which open the stored
  files. The runtime adapter calls
  `captureEnvironment`, which keeps them in a frozen record and deletes them from
  `process.env` and `Bun.env`; only then does the generated entrypoint's `import()`
  load `src/app.ts`, so a dependency that copies the environment at module load
  copies none of them. They stay in the initial environment block (`/proc/self/environ` on Linux), which code in the
  process can still read: the capture stops a copy, not hostile code (backlog 301). Never import the application
  statically from the entrypoint.
  `boot` reads `FABRIKA_IAM_APP_ID` — the token audience `<app>@<env>`, whose
  application part must equal `contract.app` — `FABRIKA_CONTRACT_DIGEST`, which must
  equal `contractDigest` of the compiled contract (a missing or different one stops
  the boot), `FABRIKA_IAM_ISSUER` and
  `FABRIKA_OPERATIONS_DSN` (its origin joins `connect-src`), and hands `deps` the
  rest. `FABRIKA_APP_ID` is the Operations ingest coordinate and the application's
  database schema (`app_<id>`), never an audience. The
  Cloudflare object also keeps the `IAM` and `ASSETS` bindings from `deps`.
- **`handlers` is a function of what `deps` returned.** TypeScript cannot infer
  `deps`' type into `ctx` through the contract's conditional handler types, so a
  handler reaches its dependencies through that closure, not `ctx.deps`.
- The handler type witnesses live in `src/__tests__/implement-mistakes/` (the
  parser spike's 05–10), compiled by `implement-types.test.ts` like the contract
  mistakes. `implement-scale.test.ts` keeps 200 handlers under the same budget as
  `contract-scale.test.ts`; both generate their source in `scale-fixture.ts`.
- **An export is served read-only.** Its procedures are handlers under `handlers.exports.<export>`,
  each run in a `RequestFrame` with `readOnly`; `boot` binds the data layer with `requestIsReadOnly`, so
  `@fabrika/db` refuses every write and lock in that request and reads `READ ONLY` — the access check's
  locator and the framework tables included, because every session asks the runtime. `buildArtifact`
  refuses an export procedure whose action a table writes with or that manages a dimension's members. An export's context carries its
  capability only: no `ctx.connect`, no membership or file API.
- **An export's callers are its consumers' `app:<id>`, and only an export row has one.** `RpcCaller` has no
  `app:<id>`, and `buildArtifact`, the reader and `parseContractArtifact` refuse one on any other row.
  `schemaFromContract` declares each consumer as an `app` workload holding the actions of the export rows it may
  call: what the key Control issues for that consumer resolves to at IAM. `presentedBy` gives an `app` token an
  `AppPrincipal`. An export procedure names its action: `{ member: true }` would give the consumer's key no action
  to hold, so the types (`ExportAccessDeclaration`), `buildArtifact`, the reader and `parseContractArtifact` refuse
  it. `<export>.v<n>` (no procedure) serves the export's description, the
  schemas and digest a consumer vendors, to the same callers and with the same requirement as its
  procedures: v1 exports declare one action in one dimension for every procedure, and `buildArtifact`
  refuses one that does not. Never give the description a weaker requirement.
- **`ctx.connect` exists only in the handlers an import's `usedBy` names**, both in the types
  (`ConnectContext`) and at runtime (`wireImports`). Its methods are built per request
  (`connectContext`) and bound to that `RequestFrame`: one kept past its request, called from another
  request, from an export's request or from an endpoint the import does not name answers `denied` and
  sends nothing. The kit's imports (`defineApp(vocabulary, tables, { imports })`) carry the vendored snapshot
  of each import; `boot` refuses one whose app, export or version differ, whose digest is not the
  import's, whose schemas no longer describe to its own digest (edited), or that lacks an imported
  procedure, and an import without `FABRIKA_CONNECT_<IMPORT>_URL` (an http(s) origin, no credentials)
  and `_KEY` (a `px_` key). Both are `FABRIKA_*`, so the application never reads them; Control writes them
  (`connectVariables` in `@fabrika/auth-core` names them). A connector validates
  against zod schemas the framework builds from the checked, deep-frozen description (`schemaFromShape`),
  never against the snapshot's own schema objects, which application code could replace after `boot`.
- **A connector call never throws for the owner's answer.** It validates the input against the
  snapshot (`invalid_input`, nothing sent), posts to `<origin>/__fabrika/connect/<export>.v<n>.<path>`
  with the edge key as the bearer, and answers `ok`, `denied` (401/403/404), `invalid_input` (400),
  `unavailable` (408, 429, 5xx, network, any 3xx: `redirect: 'manual'`, never followed), `timeout` or
  `contract_violation` (an answer that is not `application/json`, is larger than
  `CONNECT_LIMITS.maxAnswerBytes`, is no JSON, or that the vendored output schema refuses; logged once). A
  message names a fixed code and the path as the vendored schema declares it (`declaredPath`), never a
  record key or anything else the owner wrote, and the edge key is cut out of every message regardless.
  The deadline aborts the fetch and cancels the body reader (`readBoundedBytes`). The import's
  `timeoutMs` (3 s by default, at most 10 s, `CONNECT_LIMITS`) bounds the call and its two retries on
  `unavailable` and `timeout`; the remaining time is shared by the attempts left.
- **`ctx.services` exists only at a site whose approved declaration names the service** (ADR-0097): a credentialed
  procedure, a webhook or a job, never a public, link or export procedure. The contract's `services` section (at most
  `MAX_SERVICES`, each within `serviceProblem` of `@fabrika/auth-core`) is parsed by `buildArtifact`; a service no site
  calls, or a contract of `defineContract`, is refused. `boot` refuses a contract that declares one without
  `BootOptions.services` (on Bun `originServices` over `FABRIKA_SERVICE_ORIGINS`, which only Google Cloud writes), and binds the adapter's call to the approved `maxInstances`. A call never
  throws: the service's own answer is `ok`, a transport that rejects is `unavailable` (`timeout` once the site's signal
  aborted). On Cloudflare the generated entry always exports `FabrikaService` and `FabrikaServiceEgress`
  (`serviceClasses(approvedContract)`, parsed lazily); the class answers 404 without the hop secret or when the bundled
  contract is not the deployed digest, starts the container with `enableInternet: false` and one intercept per declared
  origin (with its port; one start under way per container, retried with the connection within `SERVICE_START_MS`, and none on a runtime without the intercepts: Lopata), watches it with `monitor()` (one it finds running too), holds its object with an alarm until `SERVICE_IDLE_MS` after the last call (its time kept in storage, so a reconstructed object keeps the hold), and forwards no `FABRIKA_HOP_HEADERS`. The gate is a plain object entrypoint, not a `WorkerEntrypoint`; it hands back unread an answer that declares its length (workerd passes it through, encoded or not) and reads one without whole within `SERVICE_MAX_UNSIZED_ANSWER_BYTES` to send it with its length (502 above; a `gzip` or `br` body loses its encoding header, a decoded 206 goes back unread) (`sizedAnswer`).
- **On Cloudflare a `FABRIKA_CONNECT_<IMPORT>` service binding carries the call** (the deployer generates
  it; the Cloudflare object keeps it from `deps`); the request URL names the owner's host, which its proxy Worker
  selects the application by. `connect-binding.test.ts` pins in Lopata that a binding routes by the binding,
  and that the consumer's app key reaches the owner through it. Without a binding the call uses `fetch`.
- **`incompatibleChanges` (`contract/connect.ts`) is the rule Control applies to an owner deploy.** Over the
  procedures a consumer imports, a removed procedure, less accepted input, any output change and a changed
  audience break the edge; an output may not gain a field, because `schemaFromShape` builds strict objects.
  `incompatibleMountChanges` applies the same rule to every procedure of an RPC mount whose approved artifact says
  `compatibility: 'backward'`, and adds its query, HTTP shape, file answer and access. It reads the approved side's
  promise, so the publication that drops it is still held to it.
- The header policy and the file treatment are ADR-0022's, defined once in
  `@fabrika/proxy-core/headers`; `headers.ts` and `files/treatment.ts` only apply them, and the
  proxy applies the same definition. Never restate a header value here. A public GET query's `http.cache` turns its
  200's `Cache-Control` into its lifetime (`applyAnswerCache`), in-process and in the proxy; the row carries it.
- **A relay (ADR-0100) is served only where `BootOptions.servesRelays` says so** (`implement/relay.ts`): `serveContract`
  and the kit set it; elsewhere a relay row is the 503 `relay_elsewhere`. `serve` binds the relay and each step
  (`<mount>.steps.<step>`) and refuses one without `.handle`; `boot` refuses a relay without its `public`
  `<mount>.relay` key or without a `scoped(tables)` layer. The handler gets the request with every `FABRIKA_HOP_HEADERS`
  name removed (`Authorization` kept), its body a stream bounded by the row's `maxBytes` (a larger declared length is a
  413 before it runs), `ctx` `{ run, signal, requestId }` (and `verify` when it declares issuers) and no transaction, under its `egress`; the gate counts it a
  `read`. The relay's `timeoutMs` bounds the answer's streaming too: once it passes, the answer's body fails
  (`clearingAtEnd`, which keeps the handler's headers, a `Content-Length` included). On Bun the request's idle timeout is
  extended past the relay's `timeoutMs` (`RequestExecutionContext.idleTimeout`), which Bun caps at 255 s: hence
  `RELAY_LIMITS.maxTimeoutMs` of 240 s. **Maintenance differs by runtime:** on Bun `closed` and `inspect` refuse the
  handler before it runs; on Cloudflare the Worker, which has no barrier, runs it in every mode and only its steps are
  refused. A relay that must not reach its upstream during maintenance runs a recording or authorizing step before the
  upstream side effect, so a refused step ends the request before anything leaves (ADR-0100).
- **A step runs through `ContractRuntime.runStep`, never through a header** (the step header is a hop header): a
  `write`, its input validated by the approved shape, as the relay's workload with the relay's actions (insert and read
  only), no egress, within its `timeoutMs`, its output validated before the commit. Before the commit it also
  serializes `{ result }` as the wire carries it (`wireResult`) and validates the parsed-back result again: an output
  JSON loses or changes into one the schema refuses (`undefined`) is the `step_output_unencodable` fault, and on every
  runtime the relay gets the parsed-back value, whose text (`StepOutcome.body`) is the answer, serialized once. The
  commit passes the step's absolute deadline (`Deadline.at`, `Invocation.commit`'s optional `deadlineAt`), so a step
  whose synchronous work kept its abort timer from firing rolls back (`request_cancelled`); an
  ordinary procedure passes its own (`request-deadline.test.ts`). The check runs before the commit is requested, so past it the outcome can still be unknown on every
  runtime (a lost commit acknowledgement; on Cloudflare a lost answer, or a deadline the object's frozen clock could
  not see, since a deployed Worker's clock moves only on I/O). `ctx.run` makes one attempt and never retries; a step
  that writes must be safe to run again, its write keyed on something the caller repeats (an id in its input), as a
  webhook keys on its delivery (ADR-0100). It answers a `StepOutcome`: a 4xx
  keeps its status, type and message; maintenance is the 503 `unavailable`, unreported, which `ctx.run` rejects with a
  `RelayStepError` the dispatcher answers as `maintenanceRefusal()` (`isMaintenanceStepRefusal`); anything else is the
  fixed 500, reported. The relay's own handler gets no `deps` (its steps do). `encodeStepCall`/`decodeStepCall` and
  `stepOutcomeResponse`/`decodeStepOutcome` are its wire for another isolate: `{ input, requestId }` (the relay request's
  id, a UUID, required) and the outcome, each at most `STEP_WIRE_MAX_BYTES` (a procedure's largest body).
  `encodeStepCall` sends only a plain JSON value (`isPlainJson`: no `NaN`, infinity, `undefined`, `toJSON`, `Date`,
  `Map`, class instance, bigint, sparse array or cycle), so JSON never changes what the step validates; `answerRelay`'s
  `ctx.run` applies the same rule on every runtime, a refused input being the fixed 500 reported as `step_wire` and
  never reaching the step. A caller whose
  answer crosses that wire passes `StepRunContext.maxOutputBytes`: an encoded `{ result }` above it is the
  `step_output_too_large` fault before the commit, so nothing it wrote is kept. On Cloudflare see "The Cloudflare runtime".
- **A relay's `issuers` give its handler `ctx.verify`, and nothing else does** (ADR-0100 "Issuers",
  `implement/issuers.ts`). `answerRelay` adds `verify` to `ctx` only when the approved mount holds `issuers`
  (`RelayHandler.verifiers`); the types make it an `Unavailable` otherwise, and a step never has it. `boot` (Bun and
  `bindWorkerRelays`) refuses a relay whose declared issuers, with the build's defaults (`RELAY_ISSUER_LIMITS`), differ
  from the approved artifact's in any field (`declaredIssuersApproved`). The skew covers `exp`, `nbf` and a future
  `iat`; `maxAgeMs` is a strict cutoff. A time is a safe integer of ms within `maxTimeSeconds`, else `malformed`, so
  `acceptedUntil` is always finite. `ctx.verify.<name>(token, { audience })` never
  throws for the token: every fault is a reason, `unavailable` only when no key set could be had; a missing or empty
  `audience` rejects with a `TypeError`, the handler's mistake. The algorithm allow-list is checked before a key is
  looked up, and only keys of a declared algorithm are kept. Never log the token, a claim or a key set answer, and
  never keep an error's cause: `JwksUnavailable` is thrown fresh. The key set is fetched through `platformCall`, so it
  is no egress of the relay, with `redirect: 'manual'`, `readBoundedBytes` and a deadline (`JWKS_LIMITS`). The cache
  (`JwksRegistry`, `isolateJwks()` per isolate) holds received sets only, keyed by the algorithms and the URL, never a
  request under way (a promise another Workers request started may never settle); with none held, a failed fetch
  (not one its own request ended) holds the next one back for `refetchIntervalMs`. A refresh replaces a set only with
  a newer usable one and answers the newest set held. A set past `maxAgeMs` whose refresh failed or was held back
  verifies for `staleGraceMs`, or not at all for an issuer that declares `keysUnavailable: 'refuse'` (written into the
  artifact only when declared). That policy is applied in `currentSet` when the set is read, never in the cache key. A usable key is an RSA modulus of at least `minRsaBits` or a point
  on P-256, checked before import. Bun's boot and the Worker's `bindWorkerRelays` take `isolateJwks()`; only the test kit passes
  `jwksFetch`, a registry private to that boot. Never let a runtime adapter set it.

## Stored files

- **A file is a value in a table column** (`files/kinds.ts`, `@fabrika/db`'s `stored-files.ts`): `c.files({ types,
  maxBytes, scan?, inline? })` declares a kind, a table's `files: { <column>: '<kind>' }` a column of it, and the table's actions
  are the file's authority. The framework generates no file endpoint; a procedure takes a file (`file('<kind>')` in its
  input) or answers one (`file('<kind>')` as its output), and the dispatcher checks it like every row first.
- **The pending row is written before the object and is the cleanup intent**, on a connection of its own, never the
  handler's transaction. A known rollback deletes what the request staged (`StoredFileKinds.release`), and so does a
  job's `ctx.transaction` the job threw out of (from its `FileWork.mark`); after an uncertain outcome nothing is deleted
  and the sweep decides from the database, past `FILE_PENDING_GRACE_MS`. Never write an object without a row first.
  On SQLite there is one database, so a put inside a handler's enclosure writes its pending row in that transaction and
  it rolls back with it: the work records each object it wrote (`FileWork.wrote`), and a known rollback deletes an
  object whose row is gone (`writtenKey`). A commit refused past the request's time or by the maintenance fence (`MaintenanceFenceError`) is a known
  rollback. An incoming file is staged before the enclosure opens, so its pending row commits on its own; such a put's
  object has no durable intent until its commit, and an eviction before it leaks the bytes.
- **A file's state is read in the transaction the work holds** (`StoredFileSite.read`: the invocation's, or `tx.files` of
  a job; a job's `ctx.files` is outside its transaction like its `ctx.db`), or on a connection of its own before one is open; the handler may open it meanwhile, so `Invocation.read` orders the two. Never read a file's state
  on a second connection beside an open transaction: as many such requests at once as the pool has connections wait for
  each other for ever (`request-connection.test.ts`). The mark of a replaced object is still written there, because the
  409 it comes with rolls the transaction back (backlog 339).
- **Every answer of a file output carries the file treatment**, denials and errors included: `ContractRuntime.fetch`
  chooses it by the planned endpoint's row, and a file is a `FileDownload`, never a `Response`, so no handler or store
  can set its headers. Keep the treatment equal to ADR-0022's. Only a kind declared `inline: true` shows a non-image
  (an XML document); its row is `response: 'inline-file'`, and `buildArtifact` and `contractArtifactSchema` refuse an
  inline kind with any type outside `inlineFileTypes('inline-file')`, and a procedure input that takes a file of an
  inline kind. Never let a file choose its own disposition.
- **The type is the sniffed one.** A file is stored only when its first `SNIFF_BYTES` are the declared type, and the
  recorded type is what a download sends. The size bound is the object store's (`FileObjectStore.write`), enforced
  while the body streams.
- **`ctx.files` is `put` and `open` only** (`storedFilesHandle`): `open` reads a live file whose reference this request
  holds and may read (an input file, a put, or a file column read under its table's read action, or claimed with its queue row while the job holds that action), and refuses any
  other (`wrong_capability`). A query creates no file. Never read a file by its id alone.
- **The sweep job is a framework job** (`FILE_SWEEP_JOB`, hourly, `StoredFileKinds.sweep(signal)`): it deletes the
  files no declared column references once past the grace, row and deletion record first, in bounded batches; the
  deletion record is a tombstone, and the object goes only once its key was queued longer than `fileRetentionMs`
  (`boot`'s option: zero on Bun; on Cloudflare the object reads `FABRIKA_FILE_RETENTION_DAYS` at boot with
  `parseFileRetentionDays`, absent the default 60, out of bounds a `BootError`), claimed before the delete.
  `cancelDeletions` takes keys out of the queue; no flow calls it. A file kind named `__fabrika`
  or starting with it is refused: the framework keeps its own objects under that prefix. Its name and schedule are in `files/job-names.ts`, which `contractRecipe` schedules: platform protocol, so change them only additively (ADR-0062).
  `serveContract` opens the object storage from `FABRIKA_APP_STORAGE_*` (all or none). Never return a storage URL or
  presign one.
- **Only a completed clean verdict promotes a file** (`scan.ts`). A file of a `scan: true` kind is
  `quarantined`; a byte consumer answers 409 `file_not_ready` until the scan job writes `live`, and 409 `file_rejected` once `rejected`. The pass reads each
  object whole, checks its size and SHA-256 against the upload's and checks it as an archive (`archive.ts`) before the
  scanner sees it, and promotes only a file the scanner called clean whose bytes verified; an empty upload is refused
  (400 `empty`), so no file skips the scanner. Never add a
  path that makes a file live without that, or that treats a scanner error, a timeout or a missing verdict as clean. A
  rejection deletes the object before it writes `rejected`; a failed delete leaves the file quarantined and defers it
  like a retry (`deferScan`), so failing deletes never fill every batch.
- **ClamAV's OK never vouches for an archive.** `checkArchive` admits a ZIP only when every entry, nested ZIPs to one
  level included, is stored or deflated, unencrypted, CRC- and size-consistent and laid out without gaps, within the
  entry and unpacked bounds; every other archive format is refused, at the top or inside. ClamAV finds a ZIP by its
  local header at any offset, so the rule is coarse and fail-closed: a ZIP-based type (`ZIP_TYPES`) starts its local
  header at offset 0, any other file or entry holding a ZIP signature anywhere is `embedded_archive`, and a second end
  record in the tail or a comment that does not end the file is `ambiguous_directory`. The rare false rejection of a
  binary file is accepted; never replace the rule with an emulation of ClamAV's parser. Keep it a framework check:
  never rely on a scanner flag for it.
- **A download of a scanning kind serves only the scanned version** (`FileObjectStore.readVersion`, one
  conditional read): a mismatch, or a live row without a version, answers 409 and quarantines the file again. Never
  read the object by key alone for such a file.
- **A file without a verdict is retried, alone, with backoff** (`deferScan`, `SCAN_LIMITS.maxAttempts`): the batch
  takes the due files that waited longest first (`dueSince`, across every scanning kind) and scans a file that
  failed before on its own, so neither old failures nor a busy kind starve anything. Installation failures (no scanner;
  missing, stale or unusable signatures) count no try. A scanner that was killed
  or could not write its temporary files only makes its files wait (`#waitUncounted`): a rejection deletes the object, so a failure known to be the installation's never leads to one. A timeout still counts.
- **A verdict is written only under the scan job's lease.** `StoredFiles.promote`, `reject`, `deferScan` and `postponeScan`
  refuse to run without a fence and are one conditional update each (still quarantined, same digest), so a pass that lost its lease or timed out, or a file removed meanwhile, changes nothing. The scan job is
  a framework job of `bindJobs` (`FrameworkJob`): a reserved name with `-`, which no `c.cron` name can take, no handler
  and no key; the runner refuses its writes before it signals the run to stop.
- **The scanner comes from the runtime adapter.** `runContractJob` passes `clamscanScanner()` (ClamAV on `PATH`), which
  runs with only `PATH` in its environment, its own limits alerting (`--alert-exceeds-max`, `--alert-encrypted`), and
  `--fail-if-cvd-older-than=3`; one deadline covers opening and writing the objects, the run and the cleanup, and no
  scanner is spawned once it passed. `clamscanVerdicts` reads only an exact `<path>: OK` as clean, and none once stderr reports a
  failed temporary file, after which clamscan may still answer OK; `--tempdir` is the batch directory. Every write of
  the batch is awaited: Bun reports a full disk to no other caller, and a cut file would come back clean. `boot` without a
  scanner still serves: the scan job reports `scanner_missing` and leaves every file quarantined.

## Who lost access

- **`MEMBER_CHANGES_JOB` is a framework job that exists only for a contract whose job declares `memberChanges`** (ADR-0111,
  `jobs/member-changes.ts`). It asks IAM with that job's credential over the membership transport. A page is recorded, and
  the job's kick written as a durable wake, in one transaction fenced by the reading's own lease; the cursor moves only
  after the last page, to IAM's clock from before the first. Keep that order: each step may be the last one a process
  makes (`member-changes.test.ts` crashes between every two, and runs random orders of changes, outages and crashes).
- **A change is marked in the transaction that handled it** (`tx.memberChanges.done`), and only while it is the person's
  newest. Nothing else marks one, and the reading never deletes one that waits.
- An IAM that does not answer fails no run: the cursor stays, and Operations hears after 15 minutes without a whole
  reading, so the daily listing failing alone is heard of too. IAM's error is logged as a fixed code, since its text may
  quote an address.
- **Only IAM's word makes a person `erased`; absence from a listing never does**, not of one person and not after any time:
  the job that hears `erased` deletes, and another IAM or an old backup of ours looks the same (ADR-0111 point 8). The person
  keeps its state and Operations hears daily (`MemberListingDoubted`), one issue per set of missing people. People already
  known to be erased are missing as expected; once handled, their ids go.

## The typed client and the test kit

- **`createClient` builds its tree from the contract value**, never a `Proxy`: only
  declared procedures exist, and each path comes from `joinPath` and
  `LINK_API_SEGMENT` in `contract/defaults.ts`, the code that gives the artifact its
  paths. Never compute a procedure path anywhere else.
- **A group client is the contract client's subtree** (`createGroupClient(groupMount<typeof contract>()(mount, { app,
  prefix }), { <name>: <group> })`): the tree comes from the group values under the names the contract mounts them,
  through the same `clientTree`, so each procedure has the contract client's path, node and output schema. It exists so
  a page bundles only the groups it calls: the contract is imported as a type only, and the types refuse a name the
  mount does not have and a group the contract mounts under another name. `prefix` and `app` are the mount's and the
  application's as written in the contract, which the client cannot read; the bounce scope is `<app>:<mount>`, as the
  contract client's. It takes groups by name, each one whole and a nested name with all its groups; a single-group mount
  (`c.rpc(prefix, group)`) has no group client. A group in another group's place is refused only when their endpoint
  types differ. `group-client.test.ts` holds it to `createClient`; `@fabrika/check`'s `vite.test.ts` holds a page's
  bundle to its groups. `FabrikaProvider` takes one client per mount, so a page that uses the hooks keeps `createClient`.
- **A file procedure's client answers a file handle** (`download(api.x, input)`, `api.x.url(input)` for a GET one);
  the client never imports `files/`, which the examples' SPA bundle test refuses.
- **An answer is parsed with the procedure's output schema** before the caller sees
  it. The tree's type is tied to the value by one structural check (`coversTree`),
  not a cast.
- **A page built before the release that answers it reads the answer without the fields it does not know**
  (`client/answer.ts`, `client-newer-server.test.ts`): it deletes them from its own decoded value, then the strict schema
  judges the rest, so it is never loosened. In a plain `z.union` it deletes nothing: no rule that picks a branch there
  (the first that accepts the reduced value, as the server's `project` does, or the one whose literals match) keeps a new
  branch or a new enum value refused. One pass, no strict parse before it, which costs more than the whole reading; no
  value of an answer reaches a zod error map.
- **A key client sends no cookie** (`credentials: 'omit'`): a request presents one
  credential. A link mount's client requires its key. In a browser (`location` set) a
  client with a key refuses a `baseUrl` of another origin; a script names its target.
- **The transport builds the request inside its guard** (`exchange` takes a builder):
  an input that does not serialize rejects with `RpcError`, it never throws.
- **The kit runs the real `boot` and dispatcher behind the real proxy decision**; only
  IAM is a stand-in (`kit.iam`, an `IamGateway`). The decision is production's:
  proxy-core's `createVerifyService` over `contractProxyTable(artifact)`, asked the way
  the Cloudflare proxy Worker asks it. Its answer reaches the test verbatim, and an
  allow forwards what the proxy asserts — the token, the request id,
  `X-Fabrika-Endpoint` — and drops `Authorization` on an anonymous endpoint. There is
  one decision and no option to swap it. Never re-implement proxy semantics here:
  `test-kit-differential.test.ts` holds the kit to proxy-core's `Authorizer` over the
  same table for every credential on every kind of path. The kit's IAM is `kitMembership`
  unless a test passes `options.membership` (an `IamMembershipRpc`): either one is both the proxy's delegation issuer
  and `boot`'s membership transport. `kitMembership` answers the writes under IAM's rules for the caller's grants and
  records them; a role it gives or removes is live, in its directory and in the next token the kit signs
  (`permsOf`), as in IAM. `kit.acceptInvitation` closes an invitation it holds and gives its role. The endpoint
  access kit (`standInIamKit`) keeps a handle on it to seed what a case names. On Bun the transport is
  `HttpIamMembership` (`@fabrika/auth`) on `FABRIKA_IAM_RPC_URL` with the environment's own
  `FABRIKA_IAM_RPC_KEY`, both written by the platform; on Cloudflare the `IAM` binding.
- `options.database` is the connection `boot` binds a `scoped(tables)` database to, as
  the runtime adapter supplies it; the kit compiles the artifact exactly as `boot` does.
- **One process runs many test files** (`bun test --parallel=N --no-isolate`). The kit compiles a contract once per
  process (`compiledOnce`, by contract and tables) and hashes it natively (`kitContractDigest`, equal to
  `contractDigest`); `boot` reads that artifact through `BootOptions.compiledContract`, which only the kit passes. A
  later `testKit` of the same `scoped(tables)` layer takes the layer over: the earlier kit stops its kicks, releases its
  binding (`ContractApp.release`) and throws on every later request, job or due-job run. A kit with a request or job run
  still running, or work its requests left (a kicked job), is not taken over: the next kit throws until `kit.drain()`
  waited for them. The shared artifact and proxy table are frozen through. Everything else is a new boot's.
- The kit stands in for Control and IAM for workloads too: each job and webhook gets a random `px_` key, and the
  kit's token exchange signs its declared actions for it, with the kit's own key. A job's key and the tokens signed for
  it are its credential at `kitMembership`'s link operations (`jobByCredential`), held to IAM's rules for a job: its
  declared actions app-wide, issuing for its declared `issues` mount only, revoking only links it issued; every other
  membership call of a workload answers `invalid_token`, as IAM's `resolveCaller` does.
- **An agent's grant** (`kit.agentGrant(person, { scope, actions, label })`, ADR-0090) is a resource token of `agent-cli` for
  the kit's origin. The kit's proxy exchanges it through the stand-in `mintFromGrant` (`grantExchange`), which signs the
  person's live permissions narrowed with auth-core's `narrowToAgentGrant`, as IAM does, and refuses a `write` grant
  (`write_refused`) as IAM does where the environment's `agent-write` gate is not `open`, unless the kit's `agentWrite`
  is `off`. The endpoint
  access kit sets it `off` and asks a row whose only caller is `agent` with an unnarrowed grant, `read` for a read-only
  row and `write` otherwise. The exchanged token is signed from the person's own permissions with no terminal claims,
  even for a caller on a terminal, as IAM's `mintFromGrant` resolves the person. `kitMembership` holds it as IAM does:
  to its own entries the person still holds, a write refused under a `read` grant, and a link of the person revoked
  only where the agent could issue one.
- **A test caller on a terminal** (`testCaller(grants, { terminal })`, ADR-0067) is a person's session in a contract
  that declares `terminal`, as IAM refuses any other. Its token carries `session`, `amr` and `terminal`, and its
  permissions are `signedPermissions`: its own entries narrowed by the ceiling (auth-core's `narrowPermissions`, IAM's
  own) plus the terminal's grants with the source `terminal`. `kitMembership`'s `permsOf` resolves its membership
  requests against the same set, as IAM does.
- **The kit's IAM opens identifications at a terminal** (`testing/terminals.ts`), for a contract that declares one,
  unless a test passes `options.terminals`. `kit.openIdentification({ id, label })` is the terminal's browser arriving at
  IAM with no login: it answers the id and the identification page's URL. `ctx.terminals` is then answered as IAM answers:
  the credential must be a token the kit signed for the application (a public procedure's workload token included), an
  identification lives `IDENTIFICATION_TTL_SECONDS` (IAM's 120 s), an assertion consumes it and answers IAM's completion
  URL, a principal that is not an enabled internal person of the kit is `invalid_principal` and leaves it open, and
  every other id is `not_found`. `kit.identification(id)` tells what became of it: open, asserted (for whom, with the
  completion URL), cancelled, or expired unused.
- `options.connect` wires each import to an owner: its origin, the edge key, and the `fetch` that reaches
  it — usually the owner kit's own `fetch`, so the call meets the owner's real proxy decision. The owner kit's
  `testCaller(grants, { kind: 'app', app })` is the consumer's key: an `app` token naming the consumer.
- Its tokens are signed with a generated key and verified by the application's own
  verifier, so a test cannot reach a handler the production pipeline would refuse. A human caller's token carries
  its `email` (`PersonTestCaller`), normalized as IAM normalizes it; the stand-in directories answer that address.
- **The kit answers only its own origin.** `kit.fetch` refuses another host, and
  `kit.browser` reads the effective request (a `Request` input's headers, `init`'s
  `credentials: 'omit'`) before it adds the session. A token above
  `MAX_ACCESS_TOKEN_BYTES` (`@fabrika/auth-core`) is 403, as IAM and the proxy answer.
- **Only test files load the kit.** `@fabrika/check`'s `test-only-import` refuses
  `@fabrika/app/testing`, and any test module, in a non-test file.
- **A request is stripped like the proxy strips it**: every `X-Fabrika-*` header,
  `X-Request-Id` and `UNTRUSTED_FORWARD_HEADERS` before the decision, the `__Host-px_*`
  cookies before the application. The proxy's token and request id are then set.
- The client and test-kit type witnesses live in `src/__tests__/client-mistakes/`,
  compiled by `client-types.test.ts` like the contract mistakes; the hooks' witnesses (`15`–`21`) too.
- **A client keeps what each value is beside it** (`clientNodeOf`, a `WeakMap`): a procedure's mount, path, type and
  input schema, a group's prefix. A procedure function also carries its output schema as `output` (part of
  `ProcedureCall`'s type), which `coversTree` checks.
- **`@fabrika/app/react` names a call by a client procedure and runs it on the provider's client of that mount**, so a
  test hands the provider a client over the test kit. Every answer is read back through the procedure's `output`
  schema, never cast; a cached value the schema refuses is an error. A procedure's input is checked with its own
  schema before it is sent (a refused one is a 400 `validation` `RpcError`, unsent). `toFabrikaError` reads the
  refusal structurally (`httpStatus`, `type`, `issues`, `loginUrl`), never by `instanceof`. A mutation invalidates
  its own group unless `invalidates` says otherwise; an invalidation refetches the entries a view shows and forgets
  the rest. `useCaller` and `<Can>` read the caller document and decide nothing.
- The hook tests are DOM tests (`src/react/__tests__/*.test.tsx`, happy-dom through `dom.ts`, which keeps Bun's
  `fetch`): run them with `bun test --isolate src/react`. The root `bun run test` runs them in `test:dom`.
- **The isolation kits (`@fabrika/app/testing/isolation`) add no second pipeline.** They back fabrika's own
  enforcement tests (`policy-enforcement.property.test.ts`, the kit tests over `access-fixture/`, and
  `members-isolation.test.ts` and `app-access.test.ts` over `members-fixture/` and `app-wide-fixture/`) and the leak sweep; the skill teaches an application `leakSweep` only.
  **The leak sweep is opt-in and generates no file.** `leakSweep` compiles the contract, plans a case per endpoint
  `on`, `in` or `over` called by a person or a script (none for one that declares `unscoped`, a hint instead), and
  runs each through `endpointAccessKit`'s `swept`: `leaked`, then, on a query, the own scope asked again, and once more
  after `seedWorlds` added a row of every dimension and child table in fresh chains; a changed answer, or a refusal
  that appears only then, is a leak. `swept` never throws for what it cannot set up: that, a refused own answer, an
  answer that changes by itself, a table the seeder could not vary and a failed cleanup are hints, and a leak the first
  answer showed stays found. A case fails only on a leak. `@fabrika/check` requires no sweep.
  `policyIsolationKit` defines a probe contract over the application's vocabulary whose
  procedures each run one operation of `@fabrika/db/testing`'s `tableProbe`, served by
  `testKit` on a `scoped(tables)` layer of its own: it proves the policy, not the
  application. `endpointAccessKit` boots the application's own `serve(…)` through
  `standInIamKit`, once per file (a later kit in the process takes the application's layer over), with in-memory object
  storage: `kit.file` seeds one file per scope through the real upload endpoint. It boots the application with only the
  variables `boot` requires and no case uses (`unusedVariables`): a challenge's secret and site key, an SPA mount's
  `public` ones, and a client certificate's, whose certificate, key and CA get a PEM block with nothing inside, which no
  partner could accept; a handler that calls the partner answers 500, as one that calls out does. A case's file input is `sampleFile`'s file
  of its kind (the type's leading bytes and a marker), or the author's file fixture (`EndpointAccessOptions.files`, by
  endpoint and field, read once and typed by its bytes), for a handler that inspects the content. A 400 whose type the
  author declares for the endpoint (`EndpointAccessOptions.refusals`, never `validation`) is the handler's answer in
  the `own` case and in the other scope's first request of a leak case (`Refusals`), where it comes back as the status;
  the answer a leak case checks, and a global or capability case, throw on it, as on every other 400.
  `EndpointAccessOptions.pins` give text columns of the addressed row known values (`seedWorlds`' `pins`: the own row's
  value, `<value>-other` in the other row, among its markers), so a handler that ties a column to a file fixture
  answers the own scope in full. A `from` field that admits a fixed set (an enum) gives the two scopes its first two
  values (`knownScopes`), counted as leaked values only as whole JSON strings (`"eu"`), as is each text of a stored
  row the own row does not share, and the case removes what it seeded in them. Its cases are `denied` (exact 404/403),
  `leaked` (`{ answered, leaked }`: answered unless a 401, 403, 404 or 5xx, so a precondition's 409 passes; `in`
  across every table that lies in the dimension), and `own` (a caller with only the endpoint's action, or a link
  holder, reaches its own object; on an endpoint that manages members, also on the target's value one assigning role
  and the actions of the roles its input names, and on one that issues links the actions they grant, as IAM requires); each takes the author's seed, the state
  `seedWorlds` writes into both rows. `leaked` and `own` also take the author's application rows (`appRows`), which
  `seedApplicationRows` writes before they ask and removes, with every row that refers to them, once the case and the runs
  it kicked are over; both scopes may see them, so their values are never counted as the other scope's. An `app` or `creates` procedure gets `scoped` (a holder of the action in one
  scope: exactly 403, from the proxy or IAM) and `global` (a global holder: answered unless a 401, 403 or 5xx; the
  kit's one global principal (a UUID, a person or a script as the endpoint admits), whose `EndpointAccessOptions.callerRows` are seeded before its first case,
  each `GENERATED_CALLER` value becoming its id, and kept: a row a handler wrote that refers to them stays, as in
  production), and an application table `appPolicyIsolationKit`, whose probe procedures are
  `app` endpoints over one row `seedRow` writes. A leak scans every value of
  the other row's chain, so an outer dimension's value is a leak too. A subpath of its
  own, because it loads `@fabrika/db/testing` (Bun SQL, the migration runner) and the root
  kit does not.
- **`testKit(…).runJob(name)` runs a cron job once** through `boot`'s own job runner (`application.jobs.run`): its
  lease, its key's signed actions, its fenced writes. A `link` test caller binds its key with `{ link: { mount, chain } }`.
- **The isolation kits catch mistakes; the data layer is the enforcement.** They catch what an
  author gets wrong. A deliberately hostile author runs in the
  same process and can always subvert them. Never rely on them for a guarantee `@fabrika/db` or
  the pipeline does not give.
- **The isolation kits' cases register through captured runner functions** (`testing/runner.ts`).
  `@fabrika/app/testing/preload`, when a run preloads it, captures Bun's
  `test`, `describe`, `expect` and `afterAll` in a non-configurable global before any
  application module loads; without it the module's own import is used. A case that ran no
  `expect` fails. `endpointAccessKit` fails a case whose input the endpoint refuses (400) and
  counts a text marker of the other scope's rows as a leak, wherever it is in the answer.
- **The test kits refuse a serving process.** The generated entrypoint calls
  `markProductionProcess` (`@fabrika/db/production`, re-exported by both adapters) before it
  imports the application; `@fabrika/app/testing*`, `@fabrika/db/testing` and `@fabrika/db/testing-sqlite` then refuse to
  load, and `testKit` to run. `boot` does not mark: `testKit` and the adapter tests call it
  in-process. `generated-entry.test.ts` runs the entrypoint with each kit.

## The Cloudflare runtime

An application environment runs in one Durable Object
([ADR-0065](../../docs/decisions/0065-an-application-on-cloudflare-runs-in-one-durable-object-per-environment.md)).
`cloudflare-runtime.test.ts` runs `cloudflare-fixture/` in Lopata; `cloudflare-runtime-adapter.test.ts` constructs the
object directly over `bunSqliteStorage` (the IAM binding, the assets, the crash reports).

- **The generated Cloudflare entry exports `FabrikaApplication` and the Worker.** `fabrika app build` writes
  `fabrika/entry.generated.ts` and `fabrika/migrations.generated.ts`, the `.sql` files of `db/migrations` by name with
  their text verbatim, so their checksums stay the files'. It also writes `fabrika/contract.generated.ts`, the contract
  compiled in a child process, in the shared encoding (`encodeArtifact`); `boot` decodes it (`parseEncodedArtifact`)
  and checks its digest instead of compiling the contract, which would not fit a large contract's evaluated schemas
  and its compile in the isolate's 128 MB.
  `createContractWorker(load, { migrations, approvedContract })` registers the loader; the Worker's `fetch` answers a
  GET or HEAD a static endpoint serves itself (`answerStatic` over `bootStatics`, built once per env from the Worker's
  selection, with the object's endpoint check, authorization and header policy; any refusal goes to the object), and
  for every other request removes `X-Fabrika-Tick` (`TICK_HEADER`), sets the proxy secret and forwards the request
  to the object `FABRIKA_APPLICATION_OBJECT` names in `FABRIKA_APPLICATION` (`application` without the object
  variables, an older deploy); its `scheduled` sends the repair tick there with the `scheduledTime`. Without
  `FABRIKA_PROXY_SECRET` or the binding it forwards nothing. Every stub it asks for, ops included, carries
  `FABRIKA_APPLICATION_LOCATION_HINT` as `locationHint` when it names a hint `parseApplicationLocationHint` knows, and
  none otherwise; Cloudflare reads it only when it creates the object. With `FABRIKA_APPLICATION_JURISDICTION` it sends no hint and asks
  for the stub in that data jurisdiction (`cloudflare/jurisdiction.ts`, ADR-0113), the private service's too, and every
  object class refuses to start in another one than the variable says. A value it does not know throws: the same name
  is another, empty object in each jurisdiction, so never fall back to the plain namespace. Absent, as from an older
  platform and locally, means none. Its `fetch` first records the proxy's
  `X-Request-Id` on its trace (`recordRequestId`), which the proxy records on its own, so the two traces of one request
  share the attribute.
- **The Worker answers a relay row itself; the object only runs its steps** (ADR-0100, `cloudflare/relay.ts`). On a
  non-ops request no static answer took, the Worker plans over its selection (`workerSelection`: the decoded artifact,
  the compiled table, the rows' digests and the header policy, built once per env and shared with the static answers).
  A Worker whose artifact holds no `"kind":"relay"` (`mayDeclareRelay`, one scan of the bundled text per isolate) builds
  it only for a GET or HEAD, as before relays, so its other requests never wait for the parse. A relay row's request
  gets the endpoint check against the artifact's row first, so an unfronted request never loads the application, then
  the relay bound by `bindWorkerRelays` (once per env, after the environment's capture and `load()`): the relay leaf read off the
  contract (`handlerOf`), never the handler tree, so no `deps` are built, no step handler, database, workload credential
  or IAM is bound; the egress guard on the isolate's `fetch`; a relay that declares `clientCertificates` refused. A
  relay that did not bind answers the fixed 503 (`relay_unbound`, logged once) and never reaches the object. Errors take
  `errorResponse` and the header policy, a step's maintenance refusal is `maintenanceRefusal()`, and another 5xx is
  reported through `FABRIKA_OPERATIONS_DSN` (`relayFailures`, built from the selection). `ctx.run.<step>` is a `POST` to `RELAY_STEP_PATH` (`/__fabrika/relay-step`,
  which no row serves) on the object ordinary traffic reaches, with the proxy secret, `RELAY_STEP_HEADER`
  `<mount>.<step>`, the proxy's `X-Request-Id` and `redirect: 'manual'`, its answer read within `STEP_WIRE_MAX_BYTES`
  under the relay's signal. An input JSON cannot represent or whose call passes the bound is never sent; it, a failed or
  aborted transport, and an answer past the bound or off the wire are the fixed 500, as a step the signal cancelled in
  process is, each reported once as the `step_wire` fault under `<mount>.steps.<step>` with no request data. The
  object's own fixed 500 of a failed step is not reported again: the object reported it where the step ran. The Worker deletes `RELAY_STEP_HEADER` beside `X-Fabrika-Tick` from
  every request it forwards, and builds the forwarded request from its parts (Lopata merges the headers of
  `new Request(request, { headers })`, keeping a deleted one). The object takes the header only after its proxy secret,
  in `#serve` under the event's barrier: anything but a `POST` to `RELAY_STEP_PATH` naming `<mount>.<step>` with a
  strict `{ input, requestId }` body is a 400, an unknown step the 404 outcome, else `ContractApp.runStep` (a `write`)
  with `maxOutputBytes` `STEP_WIRE_MAX_BYTES`, so an output its answer could not carry rolls back instead of committing.
  The object boots with `servesRelays` unset, so a relay row that reaches it is still the 503 `relay_elsewhere`. Lopata
  shows neither workerd's request body limits, streaming back-pressure, a Worker's CPU limit nor the stub's abort
  propagation; and its global `Response` is a subclass of which `Response.json(…)` makes no instance, so a relay that
  answers `Response.json` fails `relay_answer` there (`cloudflare-relay-fixture/` builds its answers with `new Response`).
- **An ops request reaches only framework code and never boots the application** (ADR-0069, `cloudflare/ops.ts`). The
  Worker first runs `opsAuthenticated` (the ops row's method and `X-Fabrika-Endpoint` from `opsProxyRow()`, the key's
  digest against `FABRIKA_OPS_KEY_DIGESTS` in constant time), then sends the request to the object its body's `object`
  names, only when `FABRIKA_APPLICATION_OBJECTS` lists it. The object checks the hop secret and `opsAuthenticated` again,
  and only then waits for a boot under way; it never starts one or a retry. Every refusal is `opsRefusal()`. `inspect`
  reads storage only, never writes, skips a table name the wire refuses, and shows the last boot failure's text only in
  the content view; `state` and `migrate` go to the barrier.
- **The barrier holds the object's mode** (ADR-0069 §3, `cloudflare/maintenance.ts`). The published state is
  `__fabrika/ops/<object>.json` in `FABRIKA_FILES`, written by a conditional put on the version last read or written; a
  conflict re-reads it and adopts what `opsTransitionRefused` refuses (a higher generation, or the same in another mode),
  answering the 409; it never overwrites it. A transition is acknowledged only after that put succeeds and, for
  a restriction, after the drain: every invocation the new mode forbids has finished or `DRAIN_BOUND_MS` passed, and
  every kicked or scheduled run has been aborted through its admission's signal. A request below the published
  generation is the 409 `stale_generation` naming the published state. A cold start reads the state before it loads,
  boots or serves anything: absent is `open`, any other failure answers 503 to every request, ops included, and is
  retried by the next one. The cold start of an ordinary event or of the alarm reads the migration record beside it, and
  an ordinary event's also IAM's key set (`#readAhead`): a read that failed is no answer, and the boot or the
  verification reads again; the record read stands for the boot's own read only when no other boot and no ops request
  started since it (nor was one under way). The boot takes the record read only when it has answered by the time the
  boot enters `blockConcurrencyWhile`, and reads again otherwise; it never waits for it before entering, which would let
  a restriction be acknowledged before a boot allowed in `open` migrates. workerd delivers an I/O started outside a
  critical section only after the section ends: never await, inside a critical section (a boot, a storage transaction),
  a call started outside it.
  The isolate's verifier asks IAM through the key source of the instance whose event runs (`ObjectScope.keys`,
  `instanceKeySource`): its concurrent calls share one under way, never another instance's, since in workerd a promise
  another context started may never settle. `@fabrika/jwks` keeps no call under way in its cache for the same reason.
  `dispatch.ts`'s `runGated` admits each invocation by kind (`read`, `write`, `webhook`, `kick`, `job`,
  `framework-job`): `read-only` admits reads only, `closed` and `inspect` nothing, and `inspect` never boots. Every
  SQLite write of the object goes through the fenced storage adapter, which checks the mode and the generation the event
  was admitted under after the statement or transaction and before its commit, so a write admitted before a restriction
  rolls back. The fence throws `MaintenanceFenceError`, a `DatabaseError` `@fabrika/db` passes through unchanged, which
  dispatch answers as `maintenanceRefusal()` (503 with `Retry-After`) and records as no failure. Outside `open` the object applies no migration; a boot that finds one pending refuses ordinary traffic
  until `migrate` runs it under the published generation.
- **A migrating boot writes a record first** (ADR-0069 §3, `cloudflare/migration-record.ts`). After the application's
  `boot()`, the object reads `__fabrika/ops/<object>.migration.json` in `FABRIKA_FILES` (or takes the cold start's read
  of it, above); a record without an outcome is
  reconciled from its own ledger rows (none `rolled_back`, all `committed`, else `diverged`, which only marks it).
  With files pending it puts a new record (id, the `FABRIKA_VERSION` binding's id or `null`, the bookmark, the files)
  by a conditional put, applies every pending file of both bundles in one `transactionSync` that ends in
  `PRAGMA foreign_key_check` (`planSqliteMigrations`, which also brings the live triggers to the contract of the release that
  boots; a boot where only those differ writes no record), puts the outcome, and puts `booted` before the first ordinary
  event. A failed first put migrates nothing (`record_unwritable`, 503 to traffic); any later put that fails or
  conflicts admits nothing, and the next event reads the record and the ledger again, so it never migrates twice.
  `migrate` acknowledges with the record, or answers the 422 `migration_failed`. A boot that fails elsewhere (the module,
  a boot check) reads and reconciles the record: a commit without `booted` is the 422 `committed`, how Control learns
  of a migration never served; record I/O there is a 503 that keeps the boot's backoff. A boot never marks a `rewound` record.
  Both answers carry `version`, the id of the Worker version that answers (`null` without the binding), apart from the
  record's writer: after a rollback deploy Control tells the rolled-back version from the candidate by it. Older
  releases omit the field, so Control treats it as optional (ADR-0062).
- **The in-place rewind** (ADR-0070 §9, `restore.ts`): `prepare` and `arm` that name a record run on the serving
  object, in `inspect`, only while the record is that id, `committed`, not `booted`, has a bookmark and was written by
  the version that runs (`not_rewindable`, `version_changed`); `arm` only to the record's bookmark (`wrong_target`).
  `verify` that finds the sentinel absent records `rewound` in a record still `committed` and never `booted`.
- **The object answers only its own Worker.** A request without the environment's proxy secret is an empty 404 before
  anything else, the digests compared in constant time, so another Worker that binds the class learns nothing.
- **It boots once per isolate.** The first request or tick that needs the application starts the boot in
  `blockConcurrencyWhile`, and every later event shares it; the boot settles either way: a
  failed boot answers every request with its failure, is reported once, and is not kept, so the next instance boots
  again. For an application with a data layer, after the boot and for every later instance of the isolate, it applies (in `open`) `SQLITE_FRAMEWORK_MIGRATIONS` and the
  application's bundle through the migrating boot, then binds the layer to `openSqlite` over a storage it resolves
  per event from the object's `AsyncLocalStorage` scope (the layer binds once; a statement outside any event throws),
  so two objects in one isolate never share a database. It captures the environment without `IAM` and `ASSETS` (`CLOUDFLARE_ASSETS_BINDING`), and boots with
  `requireProxySecret`, `clientAddress: 'vouched'` (the proxy Worker sets the client address from `CF-Connecting-IP`),
  the R2 file store (`r2-files.ts`) and IAM's binding for keys, membership and workload tokens (`bindings.ts`).
- **The SPA files come from `ASSETS`, whose directory mirrors the request paths** (`bindingAssets`): the deploy stages
  each SPA and link mount's `dir` there at its prefix (`@fabrika/provider-cloudflare`'s `spa-assets.ts`), so the Worker
  asks for the request as it came, and a page route the binding answers 404 (`isPageRoute` in `spa-fallback.ts`: a GET
  or HEAD whose last segment has no extension, or that accepts `text/html`) asks once more for `<prefix>/`, which
  Workers Assets answers with the mount's `index.html`, as `diskAssets` serves it; a missing asset stays 404 under both.
- **Jobs run on the object's alarm** (ADR-0065 §5, `jobs.scheduler` in `runner.ts`). Every wake or lease change
  arms the alarm in its own transaction (`BootOptions.projectWakes`), except the alarm's own startup repair and takes (`ObjectScope.alarmArmsAfter`): the alarm arms once, after the last, while the object is `open`. `alarm()` runs jobs only in the object whose name,
  recorded in its KV at its first verified event (`OBJECT_NAME_KEY`), is the one ordinary traffic reaches, and only in
  `open`; otherwise, per job with a due wake (and per removed job a crashed run still holds, `orphans()`), it reaps and takes the lease or marks the job pending in one transaction, arms once after the last job, then
  runs the job in `waitUntil`. It consumes no wake (the fenced finish does), waits out a wake within `ALARM_SLACK_MS`,
  and never throws: an internal error in `open` re-arms `ALARM_RETRY_MS` later and is reported as `AlarmFailed`, a fence
  refusal is none. A run it started retries durably (`finish(fence, { kind: 'retry', at })`), a kicked run inline; its
  attempt ends `SEGMENT_FINISH_RESERVE_MS` before the segment, and no finish starts past it. The repair tick, and the object's first
  event after a boot or a reopen, reap, reconcile the cron wakes against the declared jobs and their expressions, and
  re-arm. A kick runs in the object after its commit. A scanning file kind does not boot there (`sqliteProblems`).
- **Every handler holds the object's transaction.** workerd resets an object whose transaction runs about 30 s, so the
  provider refuses a procedure's or a webhook's `timeoutMs` above 25 s (`CLOUDFLARE_MAX_HANDLER_MS`).

### On Postgres through Hyperdrive

A config with `database: { kind: 'postgres', … }` gets the `cloudflare-postgres` entry (`generatedEntry`,
`writeGeneratedEntry(root, 'cloudflare-postgres')`; `fabrika app build --database=postgres`), which writes the contract module and no
migrations module: the deployer migrates Postgres
([ADR-0065](../../docs/decisions/0065-an-application-on-cloudflare-runs-in-one-durable-object-per-environment.md) §10).

- **The Worker serves every request.** Statics and relays as on SQLite, ops refused (`opsRefusal`), the application
  booted once per isolate. Each request runs on a postgres.js client of its own (`connectHyperdrive`, at most
  `HYPERDRIVE_CLIENT_MAX`), ended after its `waitUntil` work; the request is rebuilt from its parts with the proxy
  secret set and `X-Fabrika-Tick`/`X-Fabrika-Relay-Step` dropped. The schema is `app_<app>` of `FABRIKA_IAM_APP_ID`.
- **`FabrikaJobObject` only schedules** (`kickRuns: 'scheduler'`): a wake notice lowers its alarm, each alarm takes
  leases and runs due jobs, and it re-arms at most `POSTGRES_ALARM_REFRESH_MS` ahead while the contract has a job. It
  stores nothing, never throws, and answers only the proxy secret. An alarm starts at most `JOB_ATTEMPTS_PER_ALARM` (1)
  run and leaves the other due jobs to the next alarm, which its arm sets to now. Every statement outside an attempt
  keeps the event's `JOB_CONTROL_CONNECTIONS` client, so the cancel of a timed-out attempt always has a connection; the
  run's attempts (a frame with a fence, `runsJobAttempt`) get a client of `JOB_ATTEMPT_CONNECTIONS` (2) of their own
  (`PostgresEvent.runAttempt`), because a job's `ctx.db` read inside its `ctx.transaction` needs a second connection.
  The three add up to `HYPERDRIVE_CLIENT_MAX`. Never route a lease statement through an attempt's client, and never let
  two attempts share one.
- **A private service is refused at boot** (`BootOptions.servicesRefused`); a relay runs in the Worker.
- The fixture is `src/__tests__/cloudflare-postgres-fixture/`; `cloudflare-postgres-adapter.test.ts` and
  `cloudflare-postgres-runtime.test.ts` (Lopata) need `FABRIKA_TEST_POSTGRES_URL`, and `cloudflare-bundle.test.ts`
  loads the entry in workerd. The SQLite entries are pinned byte for byte (`generated-entry.test.ts`).

## Jobs

- **A job runs only under its lease.** `fabrika job run <name>` (the crontab's command, `runContractJob` in `bun.ts`)
  captures the environment, boots like the server and takes the job's row in `fabrika_job_leases`. A live lease
  held by another run means this run does not start (`skipped`). Each attempt holds its own generation and a
  deadline the database enforces: `RequestFrame` carries the fence and the runtime's authority answers it (`fence()`), so
  `@fabrika/db` refuses every write of an attempt that timed out, failed or lost the lease, and cancels one still
  running when the attempt ends (`attemptOnce` calls `cancelInFlight` before the runner touches the lease again). A
  retry renews the lease to a new generation before its backoff. Never run a handler outside `attemptOnce`.
- **Lease times are the database's**: the runner passes durations, never a timestamp, so a container whose clock is
  minutes off cannot take a live lease over. `JobClock` has the waits, the jitter and the clock an attempt's one deadline (IAM exchange, handler, finish) is measured on.
- **Kicks coalesce on one shared flag: at most one run and one pending, across instances.** A kick takes the lease
  with `tryAcquire`, which never waits for a lock: it shares the request pool, and a run's attempt holds the lease
  row as its fence while it writes. Without the lease it sets `fabrika_job_kicks.pending` (`markPending`, a row no
  attempt locks) and tries once more. Every run clears the flag when it starts (it covers every kick before it) and,
  after it succeeded, takes it and runs once more, cron runs included; a failed run leaves it for the schedule. A run
  that took the flag but finds a newer run holding the lease sets it again (`handOver`): that run may have read before
  the kick's row. There is no process-local kick state; every kick asks the lease. Never let a kick wait on the lease, and never drop the cron of a kicked job: it is the recovery path. `serveContract` drains
  kicked runs on SIGTERM before it closes the database, and `kit.runJob` waits for them before it runs.
- **A claim that leased rows re-arms its job** (`rearmClaim` in `@fabrika/db`'s `job-wakes.ts`): in its fenced
  transaction it sets `claim:<job>` to its own next eligible due, at least now + 1 s; a full claim makes it due
  now + 1 ms; a claim that found nothing writes none. An attempt's claims keep the earliest re-arm (by its fence); its
  first replaces what an earlier run left.
- **On Bun the serving process's `WakeTimer` kicks due jobs through the kick path** (`ContractJobs.wake`):
  `projectWakes` lowers it by `JobScheduler.untilNext` (the database's clock), the 60 s check refreshes it, and an
  already-due wake waits `WAKE_RETRY_MS`. A projected wake a refresh cannot see yet (its write still committing) is
  looked for again at 1, 2, 4 and 8 s within `WAKE_SETTLE_MS`. `stop()` refuses new refreshes and resolves once the one
  under way ended; the server awaits it before `stopKicks` and the drain. `take` and `wake` skip a job whose holder
  owns every due wake (`Wake.owned`). A run failed past its inline retries consumes the wakes it owned.
- **Where no crontab runs, the serving process keeps the schedule** (ADR-0080, `BootOptions.jobSchedule`, which
  `serveContract` reads with `jobScheduleOf` from `FABRIKA_JOBS_SCHEDULE=process` and
  `FABRIKA_JOBS_SCHEDULE_GENERATION`). `wake` calls `keepSchedule` (one transaction: the generation and its deploy's
  cron keys; only the stored generation reconciles and adds missing fires), and that process reaps. Every process
  takes each due job's lease (`takeDue`, never the pending flag: a replica's acquire may still be committing) and runs
  it with durable retries only when the lease owns a due wake, else releases it (`JobLeases.release`); runs stop with
  `stopKicks`. A finish writes a next fire only under a key the stored schedule declares
  (`RunnerContext.guardsNextFire`, `nextCron.scheduled`). The timer and the projection count only the process's own
  jobs (`SchedulerInput.ownJobsOnly`). Keep the names out of the `FABRIKA_JOB_*` key family.
- **A job acts only with what IAM signs for its key** (`implement/workload.ts`, ADR-0022 "Principal kinds"). Control
  writes `FABRIKA_JOB_<NAME>_KEY`; each attempt exchanges it through the adapter's `WorkloadTokenSource` (on Bun
  `issuerWorkloadTokens`, IAM's public `WORKLOAD_TOKEN_PATH`), verifies the token with the application's own
  verifier and requires `ptype: 'job'` and `workload: <name>`. `ctx.within(action, dim)` is a `Within` over every
  value, `ctx.ref(action, dim, id)` a located `Ref`; both refuse an undeclared action, an action the token lacks, an
  unknown dimension and an ended attempt. A refused key fails the attempt `unauthorized`, an unreachable IAM
  `iam_unavailable`; no handler runs. The token is cached until `TOKEN_REFRESH_SKEW_SECONDS` before it expires; an exchange an attempt stopped waiting for is tracked in its admission and not reused (`abandon`). The
  grants' principal is `job:<name>`. There is no in-process mint and no unscoped handle; keep no second path. A job
  creates no scope and manages no member. **It issues links only for the mount the approved artifact says it
  `issues`** (`jobLinks` in `runner.ts`, by the artifact whatever the leaf; `boot` refuses one without a membership
  transport): `ctx.links.issue` takes a `Ref` of this attempt for the mount's `issuedBy` on its dimension and asks
  IAM with the job's current token (`WorkloadAuthority.token`) under the attempt's id; `ctx.links.revoke` ends a link
  the job issued. IAM checks the same declaration again, so a job never holds more than it declares. `ctx.links` of an
  attempt that ended asks IAM nothing (`CapabilityRefusedError` `ended`): a replacement attempt may already have acted.
  The check runs again synchronously right before each IAM call, because the token lookup it awaits can outlast the attempt.
- **A webhook's refs come from its key the same way** (`FABRIKA_WEBHOOK_<NAME>_KEY`, one per webhook declaration,
  not per binding: a binding is runtime data no snapshot names). `boot` refuses a job or webhook without its key or
  without a token exchange (`BootOptions.workloadTokens`); the test kit and the harness stand in for both.
- **`boot` refuses** a job scoped to a dimension (per-binding jobs are not built), a job without a bound
  `scoped(tables)` (the lease and the fence live in the application's schema), a schedule `schedule.ts` cannot read,
  a missing handler and a `handlers.jobs` entry the contract does not declare. An Operations DSN that is not an
  ingest DSN stops every boot, jobs or not: no failure would reach anyone.
- **A failure is a fixed code**: `timeout`, `lease_lost`, `handler_failed`, `query_refused`, `capability_refused`,
  `framework_fault`, `unavailable`,
  `driver_failed`, `crashed`, `unauthorized`, `iam_unavailable` in the run's result, its log lines and its report, and
  `boot_failed` in the CLI. The code is chosen by `instanceof` against the framework's own classes (`LeaseLostError`,
  then `failureCode`, so a refusal or a `ServerFault` is named as a request names it), never by `name`. IAM met inside
  the handler (`ServerFault` `iam_unavailable` or `workload_unauthorized`) is named as at the attempt's start,
  `iam_unavailable` or `unauthorized`, so an alert on the code sees both. A framework
  failure also carries its catalog `reason`: in the result, in each log line with its fixed text, and as the report's `reason` tag. An application error's
  name and message are never logged or returned: either may carry a secret. The report carries them scrubbed.
- **Reports go through the ingest every application has** (`FABRIKA_OPERATIONS_DSN`): a run that failed after its
  retries, or crashed (its lease expired before it finished, found by the next run or the check), is one `JobFailed`
  error event; a job that has not succeeded within twice its period (from its first-seen time when it never did) is
  `JobMissed`, claimed in the database at most once per period. The serving process (`serveContract`) registers
  every job and runs `jobs.check()` every `JOB_CHECK_INTERVAL_MS`, so a schedule that never fires is reported too.
  Operations ingests error events only, so successes stay in the lease row (`last_status`, `last_succeeded_at`,
  `last_started_at`, `last_duration_ms`) and out of Operations (backlog 96).
- **Job reports are informational, not authenticated.** They travel under the public ingest key, which any holder of
  the browser DSN has, so one can forge a `JobFailed` or `JobMissed` like any other error event. Operations gives the
  `fabrika-job-*` fingerprints no special meaning: no auto-resolve, no state change. The job's key could
  authenticate them, but Operations' ingest would have to ask IAM per event (backlog 96).
- **A staged-kit job reads outside its transaction and writes inside it.** Its `ctx.db` (`siteData` over `'job'`
  handles) reads each statement on its own and refuses every write; `ctx.transaction((tx) => …)` is one transaction
  fenced by the attempt's lease (`DataAccess.transaction`), refused outside the attempt, whose `tx.db` writes and whose
  handles refuse once it returned.
- An attempt is cancelled after its `limits.timeoutMs` (`JOB_LIMITS`: 14 min by default, one Cloudflare segment, `CLOUDFLARE_MAX_JOB_SEGMENT_MS`; at most a day), which the artifact
  records as the job's `timeoutMs`; the lease lasts the timeout
  plus `LEASE_GRACE_MS`. Retries back off exponentially from one second, capped at five minutes, half jittered.
- The type witnesses live in `src/__tests__/job-mistakes/`, compiled by `job-types.test.ts`.
