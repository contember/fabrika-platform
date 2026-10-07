# @fabrika/installation-zerops

The Zerops implementation of `@fabrika/installation-contract` plus the typed
platform topology and generated installation artifacts.

Six public commands. `fabrika platform plan --provider=zerops` validates the
generated artifacts against the static supported installation schemas. `fabrika platform deploy
--provider=zerops` brings an EXISTING installation to this checkout, unattended
and idempotently — the full surface is in the `usage` string in `src/index.ts`,
which is also what the generated workflow is written against. `fabrika platform
init --provider=zerops <installation>` creates and maintains the operator's
sidecar repository that calls it. `fabrika platform install --provider=zerops`
CREATES one — in a project the operator made empty (`--project-id`), or in one it
creates itself (`--create-project`, optionally `--project-name`). `fabrika platform admin
--provider=zerops --email=<address>` admits the first human to what that
bring-up created. **`fabrika platform upgrade --provider=zerops --to=<tag>` is the
roll:** it checks the tag exists on the public repository, writes `fabrika.ref`,
commits it without `[skip ci]` (the push IS the trigger), pushes, prints the run
URL and watches it. A published tag stays the only acceptable pin (ADR-0025).

**`install` is the only command that creates an installation; `init` and `deploy`
both refuse to.** It runs first and hands `init` the provisioning key it generated.
The bring-up is two passes, because `zeropsSubdomain` names nothing until the proxy
has deployed HTTP ports while the manifest must be written before the proxy is
built: pass 1 gives the proxy the legal EMPTY manifest and builds it, and only then
can the three public hosts be READ off the subdomains it published.

**On Zerops `platform deploy` owns the WHOLE ordered sequence; on Cloudflare it
stays narrow and the scaffolded workflow keeps the order.** That asymmetry is
[ADR-0027](../../docs/decisions/0027-platform-deploy-is-as-wide-as-the-provider-needs.md)
and is deliberate — someone reading only one path will guess wrong about the other.

## Layout

- `src/index.ts` — exported `installationCli`, the `usage` text, and the real collaborators.
- `src/deploy.ts` — the ordered deploy sequence. `src/deploy-options.ts` — its flags and variables.
- `src/install.ts` — the from-scratch bring-up: the two passes, prompts, and stable exports.
  `src/install-environment.ts` — the environment matrix, secret-key metadata, and writes.
  `src/install-project.ts` — project creation and polling. `src/install-provisioning.ts` — topology and service provisioning.
  `src/install-collaborators.ts` — the injected collaborators and cancellation check.
  `src/install-options.ts` — its flags. `src/secrets.ts` — the seven values it generates.
- `src/init.ts` — the sidecar-repository flow, its prompts and its confirmed outward steps.
- `src/admin.ts` — the first-administrator command. `src/admin-options.ts` — its flags.
- `src/machine-key.ts` — the "next: mint a machine key" block `admin` and `init` both end with.
- `src/sidecar.ts` — what the sidecar repository contains + the tag rule. `src/templates/` — its four files.
- `src/manifest.ts` — composing the platform's apps with an installation's application entries.
- `src/hosts.ts` — where one installation answers. `src/log.ts` — progress, with no secret-taking helper.
- `src/proxy-manifest.ts` — the proxy manifest TEMPLATE type and `resolvePlatformProxyManifest`.
- `src/mcp.ts` — the operator's MCP client list and IAM's `FABRIKA_IAM_OAUTH_CONFIG` built from it.
- `zerops/setups.ts` — typed IAM, Operations, source, proxy, and control setup definitions.
- `zerops/topology.ts` — project and service topology.
- `zerops/proxy-manifest.ts` — the three fronted apps and their gates. **Dev-time only.**
- `zerops/console-schema.ts` — the console's `AppSchema`, copied from `@fabrika/control`. **Dev-time only.**
- `zerops/render.ts` — generated artifact writer and `--check` verifier.
- `zerops/generated/` — committed installation artifacts.
- `zerops/installation-schemas.ts` — static supported installation schemas.
- `zerops/schemas/` — pinned upstream documents, manual refresh and read-only drift check (`bun run check:schemas`).

## Invariants

- The generated root `zerops.yaml` is the only platform build specification.
  Do not add per-package `zerops.yaml` files.
- **`--create-project` builds its project document from the SAME compiled topology as
  the services import**, because `envIsolation` and `corePackage` are settable at project
  CREATION only. It is a `project:` block with `services: []`, rendered by `renderYaml`
  (`renderImportYaml` refuses a document with no services). The id is printed BEFORE the
  wait for `ACTIVE`, so an interrupted run resumes with `--project-id=<id>`.
- Keep credentials out of generated artifacts.
- Do not claim real-account support from schema validation or dry runs.
- Preserve the import-without-code → write service secrets → deploy bring-up
  order. `platform install` is that order, executed.
- **`platform install` GENERATES credentials, which is why it is a third command
  and not a flag on either of the other two.** It writes seven generated secrets plus
  a minted Zerops integration token, and prints exactly ONE value — the provisioning
  key, once, at the end, because `platform init` asks the operator for it. IAM and
  Control retain remote copies for operator recovery. That is the only exception to the no-secret-in-a-log rule on
  this path; `src/log.ts` still has no helper that takes a value.
- **`install` REFUSES a stdin that is not a terminal unless `--yes` is passed.**
  Every confirmation defaults to yes, so a pipe carrying blank lines answers all
  six of them with nobody reading what they agree to. `--yes` makes an
  unattended bring-up an explicit choice on the command line, and it has no
  environment variable beside it. The gate is `installPrompts` in `src/install.ts`,
  applied before anything is contacted.
- **`install` is a BRING-UP and never a reconcile.** It refuses a project that
  already carries its generated secret KEYS (checked by key, never by value) —
  re-rolling the vault KEK is unrecoverable and re-rolling the signing keys logs
  everyone out — and it skips the provisioning import when the services already
  exist, because re-applying `startWithoutCode` at a service carrying code activates
  an EMPTY app version. A partial set of services is refused, not completed.
- **The import step WAITS on every process it is handed, before it reads or writes
  anything.** Live-measured: `importServices` returns immediately, the services are
  created sequentially in `priority` order ~15 s apart, and a service holds NO
  environment at all — not even the platform's generated keys — until it leaves
  `NEW`. Never replace that wait with a sleep, and never assume the process count:
  it is 1 per managed service and 2 per runtime one. A service already reading `NEW`
  when the command starts is refused, because no process id for it exists here.
- **`install` never restates the deploy order.** Pass 2 is `deployPlatform`, whole;
  pass 1 reuses `deployPlatformService` for the proxy alone. One service is not an
  order.
- **`platform deploy` builds iam, operations and source AT ONCE, then proxy, then
  control — and the proxy's position is a SECURITY property, not a dependency.** The
  three concurrent services order nothing against each other: none calls a sibling at
  boot, each readiness gate hits its own `/healthz`, and no variable one's deploy
  writes is read by another's build. Since ADR-0022 the
  application enforces nothing, so control at a new version behind the previous,
  more permissive manifest is an open `/api/*` for the length of the deploy.
  Operations owns separate `operationsdb` and `operationsstorage` services; only
  the proxy may expose its ingest and source-map paths.
- **`platform deploy` MERGES the proxy manifest, never replaces it.** On the light
  tier an application shares the project and therefore the platform proxy's one
  `FABRIKA_PROXY_MANIFEST_JSON`; the generator emits only the three platform apps,
  so composing them with the application entries is the deploy's job. A live entry
  standing on one of the platform's own public hosts is superseded and reported —
  a host belongs to exactly one app.
- **`platform deploy` writes no credential, and reads every credential it holds
  from the environment.** There is no `--token` and no `--admin-key`; an unknown
  flag is an error precisely so one cannot arrive on a command line. Every secret
  an installation holds is placed at bring-up.
- **`platform init` keeps deployment credentials off disk.** Both GitHub Environment
  secrets already belong to the installation (the operator's Zerops integration
  token, and the `px_` provisioning key IAM was seeded with). The source upgrade
  generates one RPC key only when neither source nor control has one, and writes
  it directly to those Zerops services. A valid key on only one side repairs the
  absent side; a matching pair is reused; invalid or mismatched values are refused.
  It also creates a missing nonsecret Control project binding. Normal init leaves
  GitHub source anonymous. GitHub App setup is an authenticated Control UI flow.
  Init only reports a complete legacy or atomic source credential set for Control
  adoption; it refuses partial, invalid, or mismatched state. It never prompts for,
  writes, prints, or stores locally a GitHub App private key or webhook secret,
  and it never accesses an XDG recovery path.
- **Old XDG recovery files are an explicit compatibility case.** This release never
  discovers, opens, or deletes them. If remote credentials are complete, the operator
  adopts them in Control and deletes the old file only after Control reports connected.
  If remote state is empty or partial and the file is the only complete copy, the
  operator must use the last compatible CLI release to finish remote persistence.
- **`init` confirms before every step that leaves the operator's disk**: reading
  the project, configuring source, creating or pushing the repository, writing
  the Environment, and triggering the run.
  Declining stops the outward steps and prints what to run; a re-run is safe.
- **Keep the sidecar pin a published TAG**, checked by `assertPinnedTag` and the generated workflow.
  Install and deploy require `--source-dir` for the clean checkout containing the executing installation
  module. Prepare one committed archive before remote writes, share it across both install passes,
  and build explicitly reserved version IDs. Reject mutable Git-source installation flags; never
  fall back after upload failure. Namespace proxy source identity is a separate contract (ADR-0045).
- **The sidecar Environment holds no admission list.** No bootstrap-admin variable
  is written, because the deploy neither reads nor writes one — so there is no
  escape hatch here for an operator to remember to close later.
- **`platform admin` writes a CROSS-APP (`app: null`) `admin` grant and prints the
  enrollment URL ONCE; a re-run invites nobody twice, grants nothing twice and
  issues no second enrollment.** An app-scoped grant produces a console that is
  two-thirds working — Delivery and Operations admit the session while the Access
  plane refuses — which is harder to diagnose than one that fails outright. The URL
  is a credential in transit: it goes to stdout on a line of its own and through no
  logging helper. An outstanding enrollment is REPORTED, and `--reissue` is the only
  way to replace one; a password already set is never re-enrolled. It is why nothing
  here seeds `IAM_BOOTSTRAP_ADMINS`. The mechanics are
  `@fabrika/installation-init`'s `ensureFirstAdministrator`; `src/admin.ts` holds
  only where this installation's IAM answers.
- **`admin` and `init` both end with `src/machine-key.ts`'s block, and it is built
  from an ORIGIN and variable NAMES only.** No function there takes a key, so a
  verb holding the real values cannot leak one through it. `init` reads the origin
  off the live `control` service's `FABRIKA_IAM_ISSUER` and prints NO origin when
  that value is absent or disagrees with the hosts the operator named: a printed
  origin is one an operator pastes without checking, so it is never a derivation
  this command could get wrong.
- **The block must survive being PASTED into a shell.** The origin is an `export`
  (a bare `NAME=value` sets a shell variable no child process sees) and every other
  line is a `#` comment — including the command line, whose `<name>` and
  `<seconds>` placeholders are shell redirections. Keep both properties: the tests
  assert the origin line starts with `export` and that nothing else is an
  assignment.
- **Every write is read-compare-write, so a re-run changes nothing.** `GET
  /service-stack/{id}/env` works on every service (`docs/reference/zerops-platform.md`),
  which is what makes the comparison possible; `putServiceEnv` stays write-first
  because it must also work on a service that has never been deployed.
- Every managed service names its `profile` explicitly. An import cannot change
  one afterwards, and omitting it silently buys `oltp-production` on HA.
- Every setup declares both `run.healthCheck` (liveness) and
  `deploy.readinessCheck` (the deploy gate), with every duration written as a
  quoted Go duration inside `[10s, 1h]`. `zerops/installation-schemas.ts` declares the six
  probe-duration fields as strings; generated-artifact tests enforce the interval.
  Run `bun run check:schemas` to report upstream drift without changing pinned documents.
- A PostgreSQL URL is always
  `${<host>_connectionTlsString}/${<host>_dbName}?sslmode=require` — the TLS
  port, because `postgresql:ha@18` offers TLS on no other, and it keeps the
  session state the migration lock needs.
- **`zerops/proxy-manifest.ts`, `zerops/console-schema.ts` and `zerops/render.ts` are EXCLUDED from the
  published `files`, and that is load-bearing.** All three import `@fabrika/control` — a PRIVATE package
  — through a devDependency, so shipping any of them would put an unresolvable import in the tarball.
  What ships instead is `src/proxy-manifest.ts` (types + resolver) plus
  `zerops/generated/platform-proxy-manifest.ts` (the gate sets) and
  `zerops/generated/platform-console-schema.ts` (the console's vocabulary), both as DATA. `src/deploy.ts`
  reads the generated pair and never reaches a generator; if you add a file here that imports a
  devDependency, exclude it in the same change.
- **The proxy manifest is split into a committed template and a deploy-time placement.** The template
  is installation-independent (ids, upstreams, listener ports, gates) and `gen:check` proves it still
  matches the gate modules. Hosts and scheme are one installation's, so they are arguments. A
  `ProxyManifest` cannot carry the template alone — `parseProxyManifest` refuses an app with no hosts —
  which is why the template is a type of its own rather than a manifest with the hosts left empty.
- **MCP authoring is opt-in, and ONE input turns on both halves** (ADR-0049,
  [`mcp-authoring.md`](../../docs/reference/mcp-authoring.md)). `FABRIKA_PLATFORM_MCP_CLIENTS_JSON` /
  `--mcp-clients` makes `resolvePlatformProxyManifest` gate the console's `oauthResource` and register it,
  and `desiredServiceEnv` write `FABRIKA_IAM_OAUTH_CONFIG` for the SAME resource URI. Without it the
  manifest carries no `oauth` rule and the IAM variable is left untouched — never cleared, because an empty
  write on Zerops is unverified. The template's `oauthResource` is generated from `CONTROL_MCP_PATH` /
  `CONTROL_MCP_SCOPE`; `zerops/__tests__/proxy-manifest.test.ts` pins the resolved gates to
  `controlProxyGates(origin)`.
- `enableSubdomainAccess` in a generated artifact is a DECLARATION, never a mechanism: the platform
  accepts it and drops it. Applying a `zerops-subdomain` artifact publishes nothing until an operator
  calls `PUT /service-stack/{id}/enable-subdomain-access` on the deployed proxy, and the artifact's
  generated header says so. Do not remove that header note without removing the field too.
