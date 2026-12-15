# Sprint — an application on a foreign runtime, end to end on Zerops (2026-12-15)

**Goal.** Build [ADR-0098](../decisions/0098-an-application-on-a-foreign-runtime-owns-its-database.md) far enough to
achieve three things on a Zerops test installation:

- a fresh application from another runtime framework's template runs behind the proxy and IAM;
- a contract application reads its data through a connector;
- both report errors to Operations.

**Theme.** This is a spike, built to work end to end rather than to be complete.

- It builds only what that one path needs.
- The self-declared `deletes-data` marker (rule 4) stays unbuilt. Until it exists, Control refuses an owned-database
  contract on a protected environment, so the spike runs on an unprotected one.
- Success means the three acceptance observations under [Sequencing](#sequencing) hold on the installation.

## Refs re-verified at HEAD (2026-12-15, e5111efe4)

- ✔ **`defineContract` is the declaration-only form.**
  - It takes a vocabulary and a surface of mounts with zod schemas and no handlers (`packages/app/src/contract/define.ts:637`).
  - Exports already compile to endpoint rows (`packages/auth-core/src/contract.ts:773`, `packages/app/src/contract/build.ts:2120-2165`).
  - A foreign runtime can generate it; the fixture `packages/app/src/__tests__/fixtures/connect-catalog/fabrika.contract.ts`
    is that shape.
- ✔ **Request paths and bodies.**
  - An RPC procedure's path is `<prefix>/<dotted.path>`, unless a public procedure declares its own `http.path`
    (`packages/app/src/contract/defaults.ts:354-360`).
  - A declaration-only (`defineContract`) RPC procedure is a JSON `POST` (`packages/app/src/contract/build.ts:1294`).
- ✔ **The wire constants are public in `@fabrika/auth-core`** (`src/wire.ts:4,39,52`, exported at `src/index.ts:36`):
  `X-Fabrika-Token`, `X-Fabrika-Endpoint`, `X-Fabrika-Proxy-Secret`.
- ✔ **The framework's answers to a proxied request.**
  - A request without the hop secret is a 403, except on a health row, which a direct probe reaches
    (`packages/app/src/implement/dispatch.ts:473-477`). Zerops probes health directly
    (`packages/provider-zerops/src/execution.ts:269-271`).
  - A missing or disagreeing endpoint decision is a 503 (`packages/app/src/implement/request-checks.ts:71-85`).
  - Caller, permission and origin failures are 403, unavailable keys 503, a refused content type 400
    (`request-checks.ts:89-145`).
  - A query's answer is the `{ result }` envelope (`dispatch.ts:541-544`).
- ✔ **The framework's own checks of a proxied request** live in `packages/app/src/implement/boot.ts`. They cover the
  digest against `FABRIKA_CONTRACT_DIGEST` (`:328-370`) and the plan and digest per row (`:916`, `:1192`). The request
  checks are in `packages/app/src/implement/request-checks.ts`. Both are internal to `@fabrika/app` today.
- ⚠ **Control reads a contract with the reader of the pinned framework release** (`packages/control/src/approval/readers.ts:47-53`).
  - A missing `src/db/tables.ts` already reads as no tables (`packages/check/src/contract.ts:87-91`).
  - A present one is requested up front (`packages/check/src/inputs.ts:42`).
  - Control reads `db/migrations/*` before the contract and classifies them after it
    (`packages/control/src/approval/read.ts:192-215`).
  - So ownership must be known before either is read.
- ✔ **A Zerops application declares its own services, its PostgreSQL among them,** in `fabrika.config.ts`. The platform
  generates the run section of its `zerops.yaml` (ADR-0043).
- ⚠ **A contract application on Zerops receives one database variable.**
  - `FABRIKA_APP_DATABASE_URL` is the service's **superuser**, written as `${host_superUser}` references
    (`packages/provider-zerops/src/manifest.ts:403-411`). It reaches either the namespace's shared PostgreSQL or the
    application's one PostgreSQL (`:419-437`).
  - The Bun launcher derives `FABRIKA_APP_RUNTIME_DATABASE_URL` from it and drops the superuser URL before the
    application runs (`packages/app/src/bun.ts:369-379`).
  - An owned application runs no such launcher, so this path must not be reused (ADR-0098 rule 8).
- ✔ **The provider deploys the approved artifact.** Execution is locked to the artifact Control approved
  (`packages/provider-zerops/src/manifest.ts:481-504`). The projection of run facts drops `database` today
  (`packages/provider-zerops/src/execution.ts:125-139`).

## The seam

Three lanes build against this. Change it only by editing this section in the lane's PR and saying so in the PR
description.

1. **The contract source.**

   ```ts
   defineContract(
   	{ app, dimensions, actions, roles, database: 'owned' },
   	(c) => ({/* rpc, spa, health, webhook mounts; exports */}),
   )
   ```

   - **The vocabulary carries `database: 'owned'`.** The artifact carries `database?: 'owned'`, absent unless declared,
     so every existing digest stays.
   - **The owned contract has no layer 3.**
     - Ownership is decided from the contract source before `src/db/tables.ts` or `db/migrations/*` is read. For an
       owned contract, neither is read, even when present.
     - It refuses `files`, `fileKinds`, `jobs`, `services`, `tables`, `imports` and every staged-kit field (`declared`,
       `procedures`). Each refusal is a problem that names the field.
     - The approval page and the console say that the data reach is the application's and is not read (ADR-0098
       rule 2).
   - **Callers.** For the spike, an owned contract's RPC mounts admit `human` callers only. The reader refuses
     `machine`, `agent` and `link` mounts, each with a problem naming it. Export rows admit their consumers'
     `app:<id>`.
   - **It keeps `exports`.** Their read-only nature is the owner's own declaration, and the approval says so.
2. **The foreign host: `@fabrika/app/foreign`.** It is a new public subpath, built by extracting the checks above, not
   by copying them.

   ```ts
   const host = foreignHost(contract, env)
   ```

   - **`foreignHost(contract, env)`** compiles the contract. It checks `FABRIKA_CONTRACT_DIGEST`,
     `FABRIKA_IAM_ISSUER`, `FABRIKA_IAM_APP_ID` and `FABRIKA_PROXY_SECRET`, and throws one error (`ForeignHostError`)
     that names the variables. It shares the framework runtime's start checks, so a problem may quote the application
     id or both digests; it never quotes the proxy secret. It refuses a contract without `database: 'owned'`.
     (Changed by WU1: the seam said "never a value".)
   - **`host.admit(request)`** resolves to one of two results:
     - `{ endpoint: id, row, principal }`. `principal` is `null` on an anonymous row, or the verified token's claims:
       `sub`, the `perms`, and the caller kind, `human` or `app:<id>`.
     - A `Response` that the runtime returns unchanged, with the framework's own answers (see the refs above):
       - 403 without the hop secret, except on the health row;
       - 503 on a missing or disagreeing endpoint decision;
       - 404 when no row serves the method and path;
       - 401 on a missing or invalid token while IAM's keys are available (`request-checks.ts:89-100`);
       - 403 on a caller or permission failure;
       - 503 when IAM's keys are unavailable;
       - 400 on a refused content type.

       The health row is admitted without either header. When a decision is present, it is checked.
   - **`host.exportDescription(name)`** answers the export description (`exportDescription`, `exportDigest`) in the
     same `{ result }` envelope as a query.
   - **`host.connectorAnswer(value)`** wraps an export procedure's result in that envelope.
3. **What the provider runs.** The Zerops `defineApp` of an owned-database application declares:

   ```ts
   runtime: {
   	owned: {
   		bootstrap, build, migrate, start
   	}
   }
   ```

   Each field is a shell command run in the application's checkout. Lane 2 fixes the exact field names and states them
   in its PR description.
   - **Selection.**
     - The owned branch is selected by the approved artifact's `database: 'owned'`, never by the authored config
       alone.
     - An approved owned artifact without `runtime.owned`, or `runtime.owned` without an owned artifact, is refused.
     - The pinned package-replacement check stays mandatory and runs outside the application's commands (ADR-0098
       rule 9).
   - **The database.**
     - The application declares exactly one PostgreSQL service of its own. A shared namespace PostgreSQL is refused.
     - It names two logins: the one it migrates with and the one it serves with.
     - The provider generates each login's password once and keeps it across redeploys. It writes a password only
       when it is absent, because a sensitive variable cannot be read back.
   - **Bootstrap.**
     - Runs once per database with `FABRIKA_BOOTSTRAP_DATABASE_URL` (the service's superuser) and each login's
       password (`FABRIKA_DATABASE_<LOGIN>_PASSWORD`). It creates or updates the logins and the application's roles.
     - The superuser reaches no runtime service's variables. The present `${host_superUser}` path is not reused.
   - **Migrate** receives `FABRIKA_APP_DATABASE_URL`, the migrating login.
   - **Start** receives only `FABRIKA_APP_RUNTIME_DATABASE_URL`, the serving login.
   - **The framework variables** are `FABRIKA_IAM_ISSUER`, `FABRIKA_IAM_APP_ID`, `FABRIKA_CONTRACT_DIGEST`,
     `FABRIKA_PROXY_SECRET`, `FABRIKA_OPERATIONS_DSN`, `FABRIKA_RELEASE`, `FABRIKA_ENVIRONMENT` and
     `FABRIKA_APP_ORIGIN`.

## Work units

### WU1 — The owned contract in the reader, Control and the checker (effort M)

- **Problem.** No reader accepts `database: 'owned'` (`packages/check/src/contract.ts:87-91` reads every contract with
  its tables), and the hop checks a foreign runtime would need are internal to `@fabrika/app`
  (`packages/app/src/implement/request-checks.ts:71-145`, `boot.ts:328-370`).
- **Verify first.** `readContractSource` on a `defineContract` without tables: what does it refuse today?
- **Scope.**
  - Seam items 1 and 2.
  - The one-time `off-road` line (rule 3).
  - Control refuses an owned-database contract on a protected environment, and refuses protecting an environment that
    publishes one (rule 4, until the marker exists).
  - The checker's framework rules are exempted (rule 9).
  - Docs: ADR-0098 and `docs/reference/application-runtime.md`.
- **Acceptance / witness.**
  - The static reader and `compileContract` agree on an owned fixture (`differential.test.ts`).
  - The approval diff shows one application-level `off-road` line when ownership is added, one when it is removed,
    and none when it is unchanged, independent of other changes (`packages/control/src/approval/diff.ts:760-775`).
  - An existing unowned fixture's serialized artifact and digest are pinned, unchanged by this work (ADR-0062).
  - With `src/db/tables.ts` and `db/migrations/*` present, an owned contract reads neither (a source that fails on
    access proves it).
  - Both refusals have tests.
  - `foreignHost` tests cover:
    - a 503 without an endpoint decision;
    - a 503 on a wrong endpoint digest;
    - a 403 without the hop secret;
    - a direct probe of the health row, admitted without either header;
    - a valid decision for another route, refused;
    - a 401 on a missing token and on an invalid one;
    - an admitted human request with the token's claims;
    - an admitted `app:<id>` request on an export row;
    - a refused start on a digest mismatch.
- **Touch points.** `packages/auth-core/src/contract.ts`, `packages/app/src/contract/`, `packages/app/src/foreign/`
  (new), `packages/check/src/reader/`, `packages/control/src/approval/`.

### WU2 — The owned runtime on Zerops (effort M–L)

- **Problem.** The Zerops deploy generates the run section of an application's `zerops.yaml` from the approved artifact
  (`packages/provider-zerops/src/manifest.ts:481-504`), writes only the superuser database URL
  (`manifest.ts:403-437`), and has no step that runs an application's own commands or bootstrap.
- **Verify first.**
  - How the provider writes the run section and the application's variables today.
  - Whether a one-off command with the superuser can run in the application's project without becoming a variable of
    a runtime service.
- **Scope.**
  - Seam item 3.
  - The owned branch beside the generated chain: build, then migrate before start. A release with a `drain` flag stops
    the old processes before migrate.
  - A `cheap` namespace refuses an owned-database application.
  - The bootstrap step, if it is feasible. Otherwise a documented operator step, named as such in the PR.
- **Acceptance / witness.**
  - Provider tests:
    - the generated setup of an owned application;
    - the selection from the approved artifact, and refusal of either mismatch;
    - refusal in `cheap` and on a shared PostgreSQL;
    - the superuser in no runtime service's variables;
    - bootstrap runs once, and start sees only the serving login;
    - login passwords survive a redeploy.
  - A run against the Zerops emulator of the local stack, or the test installation, deploys a stub application whose
    contract is owned.
- **Touch points.** `packages/provider-zerops/src/`, `packages/platform-artifacts/` if generated files change.

## Out of scope (explicit)

- **The self-declared `deletes-data` marker (rule 4).** Protected environments keep refusing; the spike needs none.
- **Imports into an owned contract, and connector commands (writes).** Not needed for the spike.
- **A separate worker process.** The first application drains its queue in its web process.
- **Cloudflare, AWS and Azure.** Rule 8 runs owned applications on Zerops only.

## Decisions

- **The foreign runtime calls `@fabrika/app/foreign` instead of reimplementing the hop checks.** That keeps one
  implementation of the protocol (ADR-0062), and a foreign runtime takes it from the release its contract pins.
- **An owned contract keeps `exports`.** Their read-only nature is the owner's own declaration, so the approval page
  labels it that way. This extends ADR-0098 rule 2 in the same change.

## Sequencing

| Step | What                                                                                                          | Runs in parallel with |
| ---- | ------------------------------------------------------------------------------------------------------------- | --------------------- |
| 1    | This plan (the seam)                                                                                          | —                     |
| 2    | WU1 and WU2, in their own worktrees                                                                           | each other            |
| 3    | A release with both, then an upgrade of the Zerops test installation                                          | —                     |
| 4    | The opted-in application, and one contract application that imports its export, deployed to that installation | —                     |

**Acceptance on the installation:**

- A person signs in once through IAM and completes the opted-in application's flow.
- The contract application reads the export.
- Errors from both arrive in Operations.

## Run log
