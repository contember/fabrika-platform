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
  - An RPC procedure's path is `<prefix>/<dotted.path>` (`packages/app/src/contract/defaults.ts:358`).
  - A `defineContract` procedure is a JSON `POST` (`packages/app/src/contract/build.ts:1294`).
- ✔ **The wire constants are public in `@fabrika/auth-core`** (`src/wire.ts`): `X-Fabrika-Token`, `X-Fabrika-Endpoint`,
  `X-Fabrika-Proxy-Secret`.
- ✔ **The framework's own checks of a proxied request** live in `packages/app/src/implement/boot.ts`. They cover the
  digest against `FABRIKA_CONTRACT_DIGEST` (`:328-370`) and the plan and digest per row (`:916`, `:1192`). The request
  checks are in `packages/app/src/implement/request-checks.ts`. Both are internal to `@fabrika/app` today.
- ✔ **Control reads a contract with the reader of the pinned framework release** (`packages/control/src/approval/readers.ts`).
  That reader wants `src/db/tables.ts` (`readTablesDefinition`).
- ✔ **A Zerops application declares its own services, its PostgreSQL among them,** in `fabrika.config.ts`. The platform
  generates the run section of its `zerops.yaml` (ADR-0043).
- ✔ **A contract application on Zerops receives its database** as `FABRIKA_APP_DATABASE_URL` (owner) and
  `FABRIKA_APP_RUNTIME_DATABASE_URL` (DML only).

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
     - The reader accepts it without `src/db/tables.ts` and `db/migrations/*`.
     - It refuses `files`, `fileKinds`, `jobs`, `services`, `tables`, `imports` and every staged-kit field (`declared`,
       `procedures`). Each refusal is a problem that names the field.
   - **It keeps `exports`.** Their read-only nature is the owner's own declaration, and the approval says so.
2. **The foreign host: `@fabrika/app/foreign`.** It is a new public subpath, built by extracting the checks above, not
   by copying them.

   ```ts
   const host = foreignHost(contract, env)
   ```

   - **`foreignHost(contract, env)`** compiles the contract. It checks `FABRIKA_CONTRACT_DIGEST`,
     `FABRIKA_IAM_ISSUER`, `FABRIKA_IAM_APP_ID` and `FABRIKA_PROXY_SECRET`, and throws one error that names the
     variables and never a value.
   - **`host.admit(request)`** resolves to one of two results:
     - `{ endpoint: id, row, principal }`. `principal` is `null` on an anonymous row, or the verified token's claims:
       `sub`, the `perms`, and the caller kind, `human` or `app:<id>`.
     - A `Response` that the runtime returns unchanged: a 503 on a missing or wrong endpoint decision or hop secret,
       401 on a bad token.
   - **`host.exportDescription(name)`** answers the export description (`exportDescription`, `exportDigest`).
   - **`host.connectorAnswer(value)`** wraps an export's result in the connector's JSON envelope.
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
   - **Bootstrap.**
     - It receives `FABRIKA_BOOTSTRAP_DATABASE_URL` (the service's superuser) and one generated password per login the
       application declares (`FABRIKA_DATABASE_<LOGIN>_PASSWORD`).
     - The superuser URL reaches no runtime service.
   - **Migrate and start** receive the same variables a contract application gets, with their roles defined by the
     application's bootstrap:
     - `FABRIKA_APP_DATABASE_URL` is the login the application migrates with;
     - `FABRIKA_APP_RUNTIME_DATABASE_URL` is the login it serves with.
   - **The framework variables** are `FABRIKA_IAM_ISSUER`, `FABRIKA_IAM_APP_ID`, `FABRIKA_CONTRACT_DIGEST`,
     `FABRIKA_PROXY_SECRET`, `FABRIKA_OPERATIONS_DSN`, `FABRIKA_RELEASE`, `FABRIKA_ENVIRONMENT` and
     `FABRIKA_APP_ORIGIN`.

## Work units

### WU1 — The owned contract in the reader, Control and the checker (effort M)

- **Problem.** No reader accepts `database: 'owned'`, and there is no helper a foreign runtime can use to honour the
  proxy hop.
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
  - The approval diff shows one `off-road` line at the first deploy and none at the next.
  - Both refusals have tests.
  - `foreignHost` tests cover:
    - a 503 without an endpoint decision;
    - a 503 on a wrong endpoint digest;
    - a 503 without the hop secret;
    - a 401 on a bad token;
    - an admitted human request with the token's claims;
    - an admitted `app:<id>` request on an export row;
    - a refused start on a digest mismatch.
- **Touch points.** `packages/auth-core/src/contract.ts`, `packages/app/src/contract/`, `packages/app/src/foreign/`
  (new), `packages/check/src/reader/`, `packages/control/src/approval/`.

### WU2 — The owned runtime on Zerops (effort M–L)

- **Problem.** The Zerops deploy generates the run section of an application's `zerops.yaml`, and nothing runs an
  application's own commands or bootstrap.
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
  - Provider tests: the generated setup of an owned application; refusal in `cheap`; the superuser URL in no runtime
    service's variables.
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
