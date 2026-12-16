---
id: 0098
title: An application on a foreign runtime may run behind the platform and owns its database
status: proposed
date: 2026-12-12
---

# 0098 — An application on a foreign runtime may run behind the platform and owns its database

**Proposal, nothing built.** It decides the platform's side of the idea it replaces (a foreign runtime behind the
platform). The first step that builds anything is named in Consequences.

## Context

Today only an application on `@fabrika/app` can be deployed:

- Control reads `fabrika.contract.ts`, `src/db/tables.ts` and `db/migrations/*` at the pinned commit
  (`packages/control/src/approval/read.ts`), and a commit without a contract fails with `ContractMissing`
  ([ADR-0050](0050-approved-access.md)).
- The Zerops build and start chain runs `@fabrika/app/build`, `fabrika-check` and `fabrika db migrate`
  (`packages/provider-zerops/src/execution.ts`).

Some Postgres-backed runtime frameworks guard their data layer themselves. They use separate database roles,
row-level security, guarded command execution, a migration ledger with checksums, and a start-up check of the catalog
against a declared schema. Applications on such a framework run standalone today: their own sign-in, deploy and
operations.

Two outcomes are worth avoiding:

- **Rewriting such an application onto `@fabrika/db`** throws its runtime away.
- **Requiring the platform** of every application on such a framework would burden the ones that stay standalone,
  for example a standalone client app with its own hosting and its own approval procedure.

What is missing is a way for one such application to **choose** the platform: shared sign-in, the proxy's
enforcement, the approval of who may call what, delivery and Operations. It keeps its framework's data layer.

The contract artifact (`ContractArtifact`, `packages/auth-core/src/contract.ts`) and the access snapshot carry three
layers:

| Layer         | Contents                                                                                                | Consumer                      |
| ------------- | ------------------------------------------------------------------------------------------------------- | ----------------------------- |
| 1. Surface    | the endpoint table, hosts, CSP                                                                          | the proxy manifest            |
| 2. Access     | actions, roles, dimensions, mounts, delegations, workloads                                              | the IAM schema, token `perms` |
| 3. Data reach | tables and their policies, `sql` and `unscoped` per endpoint, files, jobs, migrations and their verdict | the approval diff             |

## Decision

**An application on another runtime framework may opt in to the platform with a contract that declares layers 1
and 2 and states that it owns its database. The platform delivers, fronts and authenticates it, and never reads its
data layer. Opting in is the application's choice; nothing in the platform requires a framework's other applications
to do it.**

1. **Opt-in, never required.**
   - **Additive.** The platform's support is a protocol addition (ADR-0062 rule 4). A framework that offers it keeps
     its standalone composition as the default; an application that does not opt in changes nothing and depends on no
     `@fabrika/*` package at run time.
   - **Reversible.** An application leaves the platform by deploying standalone again. The platform keeps no data of
     its own about it beyond the run history, IAM's grants and Operations' events.

2. **The contract of an application that owns its database.**
   - **Generated and committed.** The framework generates `fabrika.contract.ts` from its own registry of operations,
     permissions and roles, and the application commits it. A CI gate in the application fails when the file drifts
     from the registry. Control reads it statically, without running code, as it reads any contract; an uploaded
     artifact stays refused (ADR-0062, Alternatives).
   - **Read by its own release's reader.** The application's lockfile resolves `@fabrika/app`: the contract kit it
     generates for. The contract carries no handler modules.
   - **The declaration.** The contract states `database: 'owned'`.
   - **What the reader does with it.** It decides ownership from the contract source first and then reads neither
     `src/db/tables.ts` nor `db/migrations/*`, even when they are present, and the snapshot carries no layer 3 beyond
     rule 4's marker. The approval page and the console say in words that the data layer is the application's and is
     not read.
   - **What it refuses.** Every field that describes or reaches the framework's own data layer: `files`, `jobs`,
     `services`, `tables`, `imports` and the staged kit's `declared` and `procedures`, each with a problem that names
     it, and an import of `src/db/tables.ts` or a migration from any of its modules, which is refused unread. Until the application's own caller kinds are designed, its RPC mounts admit `human` callers only, and it
     declares no `machine`, `agent` or `link` mount.
   - **Exports stay.** Another application may consume an export of it, through the proxy as any connector does. The
     platform cannot see that an export procedure only reads, because it reads none of the application's data layer:
     the approval labels each new export as read-only by the owner's own declaration.

3. **The first deploy says so once.** A deploy that introduces `database: 'owned'`, or removes it, carries one
   closer-review line, reason `off-road`, on the application: "this application owns its database; its data reach is
   not read". Under [ADR-0083](0083-an-environment-chooses-what-waits-for-approval.md) it takes the `off-road` mode
   (`plan` by default). Later deploys carry the line only when the declaration changes.

4. **Destructive migrations are a self-declared marker.**
   - **What the contract carries.** The framework's own migration lint runs in the contract generator. The contract
     lists the application's migration files by name and checksum, each with `destructive: true | false`: whether the
     lint found a statement that does not keep every stored value.
   - **What Control does.** Control compares the list with the environment's published snapshot. A new or changed file
     marked destructive is a `deletes-data` line (default `person`). The approval page names it as the application's
     own declaration, not a reading by the platform.
   - **Protected environments wait for the marker.** It is built before any opted-in application holds production
     data. Until it is built, Control refuses an owned-database contract on a protected environment, including one that
     starts protected (a new `prod`). It also refuses to protect an environment that publishes such a contract, so no
     protected environment publishes a migration nobody was asked about.

5. **Grants are split by what they describe.**
   - **IAM holds what a person is:** global role grants and scope values ([ADR-0085](0085-a-grant-holds-a-set-of-scope-values.md)),
     which the proxy decides on.
   - **The application holds what a person is assigned to in its data,** such as a tenant role or a per-record
     assignment, and checks it in process. In this vocabulary that check is authorization, not enforcement
     ([ADR-0022](0022-the-proxy-is-the-only-enforcement-point.md)). The reasoning is
     [ADR-0073](0073-a-relation-grant-is-application-data-read-on-every-statement.md)'s: a token minted for minutes
     cannot carry facts that change in seconds.
   - **Endpoint rows.** An endpoint whose check depends on such an assignment declares the app-wide action, as a
     contract application does when a dimension does not fit.
   - **Tenancy stays open.** A tenant as a partition dimension stays open ([one authorization model](../ideas/authorization-model.md)).

6. **Endpoints the application authenticates itself are public.** A provider's webhook, or a machine key the
   application issues and checks, is declared as an endpoint anyone reaches. Its line widens with `endpoint.public`
   (category `public`, default `person`). The application's key or signature check is authorization. Such an endpoint
   never uses the installation-only forms (`protocol`, `service`).

7. **What the runtime implements.** All of it is platform protocol (ADR-0062), not framework API. A runtime may meet
   the token, endpoint, proxy-hop and digest duties below through `@fabrika/app/foreign`: `foreignHost(contract, env)`
   checks the digest and the variables at start, and `host.admit(request)` runs the framework's own hop checks and
   answers with the framework's own responses
   ([application runtime](../reference/application-runtime.md#a-foreign-runtimes-host)). The host is the same code the
   framework's runtime runs, so the two cannot drift; a runtime that implements the duties itself takes on keeping them
   equal.
   - **The token.** It verifies `X-Fabrika-Token` with `@fabrika/jwks` against `FABRIKA_IAM_ISSUER` and
     `FABRIKA_IAM_APP_ID`, and turns `perms` into its own principal. The token arrives on every request, so the
     application keeps no staff session of its own.
   - **The endpoint.** It serves a request only under `X-Fabrika-Endpoint: <id>@<digest>`, and only when its own
     selection over the contract's endpoint table (`planEndpoint`) picks the same endpoint and the endpoint's digest
     (`endpointDigest`) equals its own. A missing header or any disagreement is a 503; only a health endpoint may arrive
     without the header (ADR-0022). Every operation has its own method and path, and no envelope carries several
     endpoints in one request.
   - **The proxy hop.** On Zerops it refuses a request without the environment's `X-Fabrika-Proxy-Secret`.
   - **The digest.** At start it compares its contract's digest (`contractDigest`) with `FABRIKA_CONTRACT_DIGEST` and
     refuses to start on a mismatch (ADR-0022). It computes both digests with the `@fabrika/auth-core` of the same
     minor as the `@fabrika/app` its contract pins.
   - **Health.** It serves a health endpoint, and the workload key exchange for any declared workload.
   - **No staff login of its own.** Sessions, second factor, password reset and CSRF for staff are IAM's and the
     proxy's. An end customer's identity on a public route stays the application's (rule 6).
   - **Operations, optionally.** Any Sentry SDK pointed at `FABRIKA_OPERATIONS_DSN`, tagged with `FABRIKA_RELEASE`.

8. **The provider runs the application's own chain on its own database.**
   - **Where.** Only Zerops at first. Cloudflare refuses an owned-database contract: it offers an application no
     Postgres ([ADR-0065](0065-an-application-on-cloudflare-runs-in-one-durable-object-per-environment.md)). AWS and
     Azure follow when their providers run an application's own database.
   - **The database.** The application gets an application-owned PostgreSQL service: a `mid` or `full` namespace
     ([deployment namespaces](../reference/deployment-namespaces.md#presets)). A `cheap` namespace refuses it, because
     the framework needs cluster-level roles the shared service must not hold.
   - **The bootstrap.** The provider runs the application's declared bootstrap command with the service's superuser,
     for example to create its roles and a `BYPASSRLS` maintenance role. The bootstrap is a provider step of its own,
     and the superuser credential is never a variable of the application's services, so it never reaches the serving
     process or the worker. On Zerops it is the deploy step `bootstrap-database`: a throwaway service in the
     application's project, built from the deploy's commit, whose one init command runs the bootstrap with Zerops
     references to the superuser and the login passwords, deleted before the deploy service's version is reserved
     ([Zerops platform](../reference/zerops-platform.md#an-application-that-owns-its-database-adr-0098-rule-8)). The
     bootstrap runs on the first deploy and whenever its declaration changes (its command, its logins, or the
     database service, by hostname and id), and no person runs it: the deploy service keeps the fingerprint of the
     declaration that last ran, a deploy with the same one skips it, and deleting that variable forces a rerun. A
     bootstrap creates or updates, so a rerun is safe.
   - **Build, migrate and start.** The provider runs the application's own build, migrate and start commands, and a
     worker process when the contract declares one, as an explicit second branch beside the generated chain. The build
     step is protocol, so the first chain is not relaxed.

9. **The checker's framework rules do not apply.** The refusal of database drivers, storage clients, token
   libraries, raw network and process modules and `Bun.fetch` (`packages/check/src/rules/modules.ts`) is framework API.
   The package-replacement rule, which protects the packages the platform trusts by name, still applies.

10. **The first application is a test application.** The first to opt in is a fresh application made from such a
    framework's own template, deployed to a test installation on Zerops. No client application is the first, and none
    is required to follow.

**Invariant:** The platform never reads an owned-database application's data layer and never presents it as read. A
`deletes-data` line of such an application is labelled as its own declaration.

## Consequences

- An application on another runtime framework can share the installation's sign-in, enforcement, approval, delivery
  and Operations without being rewritten. Every other application of that framework stays standalone with no change.
- **Given up for such an application:**
  - The operator does not approve its data reach, and approves its destructive migrations only as far as its own
    marker is honest. A lint bug or a disguised statement passes.
  - The platform's isolation guarantees for application data (`run_<id>` without DDL, the scoped data layer) do not
    hold; the framework's own guarantees replace them, unverified by the platform.
  - The egress guard does not hold: it is `@fabrika/app`'s runtime wrapper, which such an application does not run,
    and the checker's refusal of raw network modules and `Bun.fetch` (rule 9) does not apply.
  - A public endpoint (rule 6) runs with the application's whole data reach. A contract application's public procedure
    runs as its own workload ([ADR-0063](0063-a-public-procedure-runs-as-its-own-workload.md)); here the application's
    own authorization is all that narrows it.
  - Backups are the provider's. On Zerops that is a logical dump, hourly at best, with no point-in-time recovery
    ([Zerops platform](../reference/zerops-platform.md)). An application that needs point-in-time recovery waits for a
    provider that offers it.
- **Two kinds of grant.** Administrators manage global roles in the console and assignments in the application.
  The console says which roles an application declares; it does not show the assignments.
- **The digest functions become public protocol.** `contractDigest` and `endpointDigest` are computed by the
  runtime as well as by the platform. Under ADR-0062 rules 1 and 2 a canonical form is fixed within a framework minor and
  may differ between minors. So the runtime takes them from the `@fabrika/auth-core` of the minor its contract pins.
- **Rollout.** Additive. No generated installation file, variable or provider state changes until an application
  deploys an owned-database contract. An existing installation converges on `fabrika platform upgrade` with nothing
  to do. An application already on the platform is unaffected: its contract has no `database` field and is read as
  before.
- **Build order.** Nothing is built by this record. When an application wants to opt in:
  1. the reader, the snapshot, the one-time line and the refusal on protected environments (rules 2, 3 and 4's
     last point);
  2. the Zerops branch with the dedicated database and the bootstrap (rule 8);
  3. the checker exemption (rule 9);
  4. on the framework's side, the generator, the token, endpoint and digest checks and the hop (rule 7).

  The test application of rule 10 proves them together on an unprotected environment. Rule 4's marker and its
  `deletes-data` line are a later step, built before any opted-in application holds production data.

## Alternatives considered

- **Rewrite such applications onto `@fabrika/app`.** It throws away a runtime whose concurrency and database guarantees
  the paved road does not yet match. It is still each application's option; it is not a requirement.
- **Only external sign-in** ([ADR-0084](0084-an-external-application-signs-people-in-through-iam.md)). The application
  stays outside the proxy and receives a person and their role names. It gives one login but no enforcement, approval,
  delivery or Operations. It stays available to standalone applications and is not replaced.
- **Read the framework's migrations.** Such migrations are often modules that compose SQL from helpers, which
  Control's classifier cannot read without running them, and would refuse in large part as written. A self-declared
  marker labelled as such is honest about what the platform knows.
- **No destructive-migration line at all.** It leaves a protected environment's data loss to the application's CI
  alone, with nothing on the approval page. Rejected for protected environments; rule 4 refuses them until the marker
  exists.
- **Grants only in IAM.** Assignments that change with application data would have to be mirrored into IAM and into
  tokens that live for minutes. Rejected for the same reason as ADR-0073's.
