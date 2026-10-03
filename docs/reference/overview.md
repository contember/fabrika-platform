# What fabrika-platform is

## Product purpose

**Fabrika's product goal is to let employees in small and medium-sized companies build their own
applications through AI-assisted coding, with controlled authentication, authorization, previews,
central management and observability.** This is the authoritative product requirement, not a claim
that the implementation already provides every guarantee or an approval of a new architecture.

Employees use their own ChatGPT or Claude through MCP. Fabrika runs no language model. They must be
able to propose app-specific entities, fields, relations, UI and workflows. A fixed starter can prove
one implementation path; a predefined requests-only API cannot be the general product target.

The initial product scope also includes generated application-specific server code, not only UI and
declarative processes. Both providers must operate independently using their native platform services,
following the existing shared-core/runtime-adapter pattern: Cloudflare does not require external
Node/Postgres hosting. These are requirements; the trusted data-service topology, engine and restricted
invocation contract still require a detailed proposal and approval.

The required security boundary is platform-owned and independent of generated application code:

- SSO identity and backend data authorization, with scoped data access by default.
- Data and integration permission ceilings that generated code cannot widen.
- Security-sensitive runtime controls, secret custody and job/preview isolation.
- Publication policy, audit and operations controls.

Generated authorization checks alone cannot establish this guarantee. Arbitrary backend SQL, raw
secret access or shared-realm authentication that lets generated code bypass the trusted boundary
cannot serve as the security guarantee. The data topology and editable metadata/schema policy need
a detailed proposal and explicit approval. Validated declarative data-type/schema/workflow definitions are
a proposal to evaluate, not a selected or implemented design. The accepted ADRs remain in force.

The platform can enforce identity, access scope, isolation, capability ceilings and publication
policy independently of business correctness. Authorized code can still misuse data it is allowed
to access or implement the wrong workflow. The goal does not promise bug-free applications or absolute
protection against every authorized misuse.

Central management should provide an application inventory with ownership, source/revision, policy,
live environments, cost limits, errors, health and backup visibility. This describes the product aim;
it does not approve implementation of new features. The
[active hosted-builder sprint](../sprints/sprint-2026-10-02-hosted-builder-productionization.md)
records the revised runtime-spec gate and the proposed two-application acceptance scenario separately
from current implementation evidence.

## Platform shape

fabrika-platform is a **single-tenant application platform** with three product
planes for applications that run entirely on **one** cloud platform:

- **Delivery** declares, provisions, and deploys applications.
- **Access** owns identity, policy, and audit.
- **Operations** ingests and groups errors, correlates releases and source maps,
  supports triage, and monitors active health.

Delivery and Access came from two previously separate, Cloudflare-only projects
([ADR-0001](../decisions/0001-merge-propustka-and-vozka.md)); Operations absorbed
the first useful Poplach slice under
[ADR-0016](../decisions/0016-independent-operations-plane.md):

- **propustka** — IAM & audit: OIDC SSO, opaque `px_` API keys, AWS-IAM-style
  policies over app-owned scope dimensions, per-path gates, an audit log.
- **vozka** — deploy control plane: an app declares its cloud resources, its
  authorization schema and its build pipeline in one config file; a control-plane
  Worker hands each deploy to a Cloudflare Container that clones the repo and runs
  the deploy engine.

## Why it exists in this shape

Both ancestors assumed Cloudflare everywhere. Some clients want to run entirely
**off** Cloudflare — specifically on [zerops.io](https://zerops.io). That is the
whole driver for the merge and for every portability decision in
[`../decisions/`](../decisions/README.md).

Three constraints follow from it, and they are load-bearing:

1. **A client picks ONE platform for everything.** Control, IAM, Operations, and
   apps all run on the same platform. There is no cross-platform deployment.
2. **Deployments are single-tenant.** One client, one installation.
3. **App portability is explicitly out of scope.** An individual app targets one
   platform and may use that platform's primitives freely. It is _fabrika itself_
   that must be portable, not the apps it deploys.

Consequence worth internalising: "multi-cloud" here means _fabrika runs on either
platform_, never _an app runs on both_.

## The services an installation runs

The three planes say what the platform does. They are not the list of services an
installation stands up, and that list differs per provider.

A **Zerops** installation runs five platform services. `fabrika platform deploy`
owns their order — `iam`, `operations` and `source` first, then `proxy`, then
`control` — so the enforcement point is always ahead of the service whose gates
just widened
([ADR-0027](../decisions/0027-platform-deploy-is-as-wide-as-the-provider-needs.md)):

| Service      | What it is                                                           |
| ------------ | -------------------------------------------------------------------- |
| `iam`        | the Access plane                                                     |
| `operations` | the Operations plane                                                 |
| `source`     | resolves a repository ref and streams the archive Zerops builds from |
| `proxy`      | the enforcement point, one per deployment namespace                  |
| `control`    | the Delivery plane, and the origin that serves the console           |

A **Cloudflare** installation has no `source` service and no standalone proxy
service. IAM and Operations each deploy as their own platform config, and the
deploy executor and control deploy as a pair. The proxy is materialized per app
environment instead: a public proxy Worker in front of a private application
Worker.

`source` exists because Zerops builds from an archive it is handed, and its
native GitHub integration cannot be driven by an installation's project-scoped
token
([ADR-0029](../decisions/0029-an-operator-owned-github-app-delivers-zerops-sources.md)).
It is a transporter, not an execution environment. It resolves the requested ref
to an exact commit and to the SHA-256 of the repository-root `zerops.yaml`, then
streams GitHub's `git archive` tarball to the presigned Zerops upload URL that
control obtained — `gunzip → tar rewrite → gzip → PUT`, with no repository byte
staged on disk
([ADR-0037](../decisions/0037-stream-github-tarballs-for-zerops-sources.md)). The
rewrite keeps regular files only and refuses symlinks, `.gitmodules`, and trees
above 50,000 entries or 512 MiB. Public platform uploads explicitly enable validated relative symlinks
and check Git tree metadata to reject submodules even without their marker. `source` never executes repository code and
never returns repository content. It has no public route, and its RPC
authenticates control by key, because reachability on the project network is not
authorization.

Private repositories are read through operator-owned GitHub Apps — one App per
GitHub organization, created and verified from the authenticated console
([ADR-0031](../decisions/0031-manage-zerops-github-source-from-control.md),
[ADR-0032](../decisions/0032-support-multiple-private-github-source-connections.md)).
The App id and private key live only on `source`, one canonical bundle per
connection in its own environment slot; control holds the identifiers that select
it. `@fabrika/github-app` is the shared client both sides use: the least-authority
manifest builder, the bounded manifest-code exchange, installation-token minting,
and webhook configuration. A public repository is fetched anonymously and needs no
App at all.

## The packages

| Package                            | What it is                                                                                     |
| ---------------------------------- | ---------------------------------------------------------------------------------------------- |
| `@fabrika/auth-core`               | The authz kernel every auth component shares: policy model, gate matcher, token and RPC wire.  |
| `@fabrika/auth`                    | The published app-facing SDK. Verifies the proxy-injected token; enforces nothing.             |
| `@fabrika/jwks`                    | The one JWKS-backed token verifier the SDK and the proxy both wrap (ADR-0040).                 |
| `@fabrika/app`                     | Fetch routing, middleware, typed RPC, object authorization, client, explicit runtime adapters. |
| `@fabrika/iam`                     | The IAM service itself: human authentication, identity, keys, policies, and audit.             |
| `@fabrika/iam-contract`            | Runtime-neutral IAM admin REST DTOs and typed RPC contract.                                    |
| `@fabrika/iam-ui`                  | Access feature routes embedded in the unified console.                                         |
| `@fabrika/email`                   | Portable outbound email contract and fetch-based provider adapters.                            |
| `@fabrika/operations-contract`     | Runtime-neutral ingest, catalog, release, access, operator DTOs, and typed RPC contract.       |
| `@fabrika/operations`              | Error ingest, grouping, triage, releases, source maps, health, and runtime compositions.       |
| `@fabrika/operations-ui`           | Operations feature routes and views embedded in the unified console.                           |
| `@fabrika/provider-contract`       | Open runtime and control-provider interfaces plus versioned JSON envelopes.                    |
| `@fabrika/provider-cloudflare`     | Cloudflare app authoring, deploy plan, control adapter, runner job contract, and executor.     |
| `@fabrika/provider-zerops`         | Zerops app authoring, manifest compiler, API client, deploy plan, and control adapter.         |
| `@fabrika/engine`                  | Provider-neutral execution of an explicit `RuntimeProvider` session.                           |
| `@fabrika/platform`                | Runtime ports shared by control, IAM, and Operations.                                          |
| `@fabrika/platform-node`           | Bun/Postgres/S3 implementations of those runtime ports.                                        |
| `@fabrika/control`                 | Shared control-plane core plus separate Cloudflare Worker and Zerops/Bun composition roots.    |
| `@fabrika/control-contract`        | Runtime-neutral control DTOs, typed RPC contract, and deploy log line shape.                   |
| `@fabrika/installation-contract`   | Open contract for provider-specific platform `init`, `plan`, and `deploy` commands.            |
| `@fabrika/installation-cloudflare` | Cloudflare account bring-up and platform plan/deploy composition.                              |
| `@fabrika/installation-zerops`     | Zerops topology, generated installation artifacts, and platform plan validation.               |
| `@fabrika/installation-init`       | The operator-side `init` mechanics both installations share.                                   |
| `@fabrika/builder`                 | Guided specification, review, and agent-assisted implementation loop.                          |
| `@fabrika/cli`                     | The single public `fabrika` command and provider-aware command router.                         |
| `@fabrika/dashboard`               | Unified Delivery, Access, and Operations console served by control.                            |
| `@fabrika/runner-contract`         | Provider-neutral Worker↔container transport types and endpoints.                               |
| `@fabrika/runner-container`        | Plain-Bun process and container image that execute Cloudflare runner jobs.                     |
| `@fabrika/runner-cloudflare`       | Out-of-band Cloudflare Worker that hosts and relays the deploy container.                      |
| `@fabrika/source-zerops`           | The private Zerops `source` service: ref resolution and streamed repository upload.            |
| `@fabrika/github-app`              | Published GitHub App client: manifest builder and exchange, installation tokens, webhooks.     |
| `@fabrika/proxy-contract`          | Proxy manifest wire types, encoder, and fail-closed parser.                                    |
| `@fabrika/proxy-core`              | The runtime-neutral enforcement decision both proxy deployments run.                           |
| `@fabrika/proxy`                   | The Caddy deployment of that decision: generated config, Bun process, and binary.              |
| `@fabrika/local-stack`             | The Docker development stack behind every `local:*` command.                                   |

`@fabrika/auth` is the published application-facing IAM SDK; the rename from the
predecessor packages was a deliberate, one-time break — see
[ADR-0001](../decisions/0001-merge-propustka-and-vozka.md).

The narrow contract packages keep wire types away from runtime entrypoints:

- `@fabrika/control` and `@fabrika/dashboard` share RPC DTOs through
  `@fabrika/control-contract`; its `RunLogLine` also crosses the runner boundary.
- `@fabrika/iam` and `@fabrika/iam-ui` share admin REST DTOs through
  `@fabrika/iam-contract`. The `IamRpc` and policy domain stay in
  `@fabrika/auth-core`.
- `@fabrika/operations`, `@fabrika/operations-ui`, and control's transport-only
  gateway share DTOs through `@fabrika/operations-contract`.
- the Zerops provider and control composition produce
  `@fabrika/proxy-contract` manifests; `@fabrika/proxy-core` parses and evaluates
  them, and `@fabrika/proxy` is the Caddy deployment that runs it.
- `@fabrika/control` and `@fabrika/source-zerops` share the source RPC paths, request
  and response shapes, failure codes, and canonical credential bundle through
  `@fabrika/provider-zerops` — the source protocol is provider-owned, not a separate
  contract package.
- `@fabrika/runner-cloudflare` and `@fabrika/runner-container` communicate only
  through `@fabrika/runner-contract`. Provider job semantics remain in
  `@fabrika/provider-cloudflare`.
- `@fabrika/cli` invokes provider-specific installation packages through
  `@fabrika/installation-contract` and exposes the guided builder through
  `@fabrika/builder` under `fabrika builder …`.

## Operator console

Control serves one Fabrika console with Delivery, Access, and Operations
navigation. Delivery uses `ControlRpcContract` at `/api/rpc`. Access routes come
from `@fabrika/iam-ui` and use `IamAdminRpcContract` at `/iam/admin/rpc` on the
same control origin. Operations routes come from `@fabrika/operations-ui` and
use `OperationsRpcContract` at `/operations/api/rpc`. Control transports the
latter two requests to the corresponding private service. IAM and Operations
retain authentication, authorization, domain-data, and audit ownership.
Cross-origin mutations are rejected at both gateways.

IAM has no standalone SPA or public admin origin. Its public HTTP surface is
limited to native authentication and JWKS endpoints. Control-to-IAM RPC and admin
traffic use the platform's private service binding or network.

Operations also has no standalone SPA or public operator origin. Its public
hostname accepts only source-bound Sentry envelope ingest and authenticated,
bounded source-map upload. Catalog and release synchronization, operator API
requests, health, and IAM principal lookup stay on the private platform network.
An Operations outage does not roll back registry mutations or deploys; control
records desired projections and replays them during maintenance.

Each registered application environment may carry an explicit canonical
`publicOrigin`. It is independent of the provider routing domain and is the only
origin Operations uses for active HTTP health checks. Control does not infer it
from provider envelopes or DNS names.

## Application runtime

`@fabrika/app` is the server framework for Fabrika applications. It owns the
Fetch-based request pipeline: typed HTTP routes, middleware, nested RPC routers,
Standard Schema validation, structural error responses, and the typed browser RPC
client.

The package root is runtime-neutral. Cloudflare and Bun lifecycle APIs live under
`@fabrika/app/cloudflare` and `@fabrika/app/bun`.

The platform's own IAM, Delivery, and Operations services use the same model.
Each defines a runtime-neutral `app.ts` and keeps Cloudflare/Bun lifecycle code
in its composition root. Delivery and Operations authenticate through the IAM SDK;
IAM owns the identity boundary behind it. Control and Operations expose typed
RPC administration alongside protocol-specific HTTP and service bindings.
The three concrete compositions, protocol surfaces, and shared Postgres
migration wiring are documented in
[`core-application-composition.md`](core-application-composition.md).

The proxy and the application perform different checks. The proxy evaluates
static path gates before a request reaches the private app service. Each app's own
middleware calls `iam.authenticate(request)`, which verifies the injected Fabrika
token and provides the canonical `@fabrika/auth` `AuthContext` — the SDK ships no
middleware of its own. An RPC procedure's `.require(action, scope)` then
checks the application-owned object coordinate that a path gate cannot know. See
[`application-runtime.md`](application-runtime.md) and
[ADR-0012](../decisions/0012-fabrika-app-runtime.md) and
[ADR-0013](../decisions/0013-explicit-runtime-adapter-entrypoints.md).

## Provider composition

One installation has exactly one provider. The Cloudflare Worker entrypoint
statically imports `@fabrika/provider-cloudflare`; the Zerops Bun entrypoint
statically imports `@fabrika/provider-zerops`. Shared engine and control code do
not contain a provider registry, a provider-id union, or branches for either
provider ([ADR-0011](../decisions/0011-static-provider-bundles.md)).

App configs use the selected provider package as their authoring surface:

- Cloudflare configs import `defineApp` and Oblaka resources from
  `@fabrika/provider-cloudflare`. `fabrika app deploy` executes an app deployment.
- Zerops configs import `defineApp` and Zerops resource types from
  `@fabrika/provider-zerops`. `fabrika app build` evaluates the config and
  writes the static `fabrika.manifest.json` consumed during registration.

The public CLI infers the app provider from the object returned by the selected
provider's `defineApp()`. App commands therefore need `--provider` only when the
config is absent. Platform commands load one `@fabrika/installation-*` module
through `@fabrika/installation-contract`; official provider names are aliases,
and a package specifier can supply another installation module.

The control-plane registry persists provider-owned target and artifact data as
opaque `{ provider, version, payload }` JSON envelopes. The selected provider
validates and normalizes those envelopes. Shared control owns registry rows,
locks, run status, secret resolution, and queue semantics; the provider owns
deploy, cancellation, reconciliation, and optional provider-managed secret
operations. Providers may also own deployment namespaces: placement lifecycle,
resource claims, and operator plans behind the same static contract. Adding
another statically linked provider does not require a core schema column or a
core provider branch.

Runtime portability is separate from deployment-cloud semantics.
`@fabrika/platform` defines SQL, blob, queue, lock, asset, and lifecycle ports.
The installation composition root binds those runtime ports and its provider
bundle together. See [`provider-bundles.md`](provider-bundles.md) for the
boundary in detail.

## How a deploy works

The control plane accepts a deploy request, takes a per-app-environment lock,
resolves the source-scoped Operations ingest configuration, and calls the
statically selected `ControlProvider`. It supplies managed
`FABRIKA_OPERATIONS_DSN` and `FABRIKA_RELEASE` values separately from app-authored
configuration; providers reject collisions with those reserved names. The
provider opens or delegates an explicit runtime session. `@fabrika/engine`
executes the provider-supplied ordered plan without interpreting provider target
data, artifact data, or step kinds.

For non-dry Cloudflare deployments, Control verifies the recorded GitHub commit or resolves a concrete
ref, then persists the selected commit before freezing its release context. It
checks the detached Worker's authenticated source-protocol capability before
submitting work. `@fabrika/runner-cloudflare` starts a Cloudflare Container and
checks the image's health capability before POSTing the job. The
`@fabrika/runner-container` process fetches the exact commit, detaches HEAD and
compares it before installing dependencies or invoking the internal
`fabrika-cloudflare-executor`. Unavailable or mismatched source fails before
repository commands; there is no mutable-ref fallback. The run commit, checkout,
runtime release and source-map scope identify the same source
([ADR-0048](../decisions/0048-bind-cloudflare-delivery-to-the-recorded-commit.md)).
`@fabrika/runner-contract` is the transport-only boundary between Worker and image.
Keeping the runner Worker separate lets the control plane deploy itself without
resetting the container that owns the run.

The Cloudflare runner also owns the build filesystem, so it can upload bounded
source maps to the release-scoped Operations artifact endpoint. Zerops builds
inside its own platform and does not yet publish those artifacts; that remaining
gap is [backlog 36](../backlog/36-complete-zerops-release-artifact-correlation.md).

On Zerops, the app build runs `fabrika app build --env=<env>` and produces a
versioned `fabrika.manifest.json`. Registration stores manifest version 2 in the
Zerops artifact envelope version 2. Its structured import document is the source
for both service claims and the YAML sent to Zerops. The app target envelope
version 2 stores only the app service id; the assigned deployment namespace
supplies the Zerops project and proxy coordinates. A queued deploy never imports
app TypeScript: the Bun control process applies the compiled import, triggers the
service pipeline, polls its app-version, and reconciles the IAM schema.

The repository reaches Zerops through `source`. Before the Operations release
context exists, control asks `source` to resolve the requested ref, and fails the
run when the `zerops.yaml` digest at the resolved commit differs from the
registered artifact. It then creates the Zerops app version, hands `source` that
version's presigned upload URL to stream the archive to, and calls
`build-and-deploy` with the registered descriptor. `source` receives no Zerops
token, and control's Zerops token never leaves control. Each step commits a
credential-free checkpoint before the next irreversible call, so a crashed run is
reconciled from the recorded phase rather than guessed at
([ADR-0029](../decisions/0029-an-operator-owned-github-app-delivers-zerops-sources.md)).

The Zerops control provider requires its composition root to inject
`@fabrika/engine`; it has no fallback executor. It stores
the app-version id as soon as Zerops accepts the pipeline. Startup and scheduled
maintenance call the provider reconciliation capability for unfinished
platform-owned runs, so a self-deploy or restart does not lose the terminal state
or terminal Operations release projection
([ADR-0003](../decisions/0003-no-deploy-runner-on-zerops.md)). A release is
unique per source and immutable commit, while every deploy attempt keeps its own
run link. The release summary follows the latest `observedAt`, so a delayed
failure from an older attempt cannot replace a newer successful retry.

The Zerops provider currently writes managed environment values before it
triggers the asynchronous app pipeline. Activation consistency when that
pipeline fails still requires
[backlog 37](../backlog/37-activate-zerops-managed-environment-transactionally.md).

Secret edits follow the same registered service address but are not a deploy step.
The control plane writes or deletes them immediately through the service-env API
and stores only a `zerops:` reference. It never writes an app secret at project
scope.

## How auth works

Three kinds of check refuse a request, and only the first is what ADR-0022 calls
enforcement:

- **Enforcement** — the ordered path gates. There is exactly one gate evaluator,
  in `@fabrika/auth-core`, and the proxy is the only thing that runs it. It
  decides whether a request reaches a private service at all.
- **Authorization** — the action-and-scope check a service makes against an
  application-owned object coordinate. A path gate cannot make it, because the
  coordinate is known only once request data is validated. Every
  `.require(action, scope)`, every `can()` call, and control's per-route
  `authorize` is this layer.
- **Admission** — the confused-deputy guards in front of ambient credentials:
  control's origin guard on `/api/*`, the same-origin checks on the IAM and
  Operations console gateways, and IAM's registry of admin origins. They decide
  whether a cookie-bearing request is considered at all. They resolve no
  principal and read no policy, so none of them is a second gate evaluator.

A gate never replaces an authorization check, an authorization check never
replaces a gate, and an admission check substitutes for neither.

The **proxy is the only enforcement point**, on both providers
([ADR-0022](../decisions/0022-the-proxy-is-the-only-enforcement-point.md)). Only the
proxy is publicly routed; app services stay internal, so bypassing auth stops being
possible rather than merely discouraged. It is Caddy plus a loopback-bound Bun auth
service on Zerops, and a thin Worker calling the same code in-process on Cloudflare.
Caddy owns HTTP correctness and gets no vote on authorization: its configuration is a
fixed three-step chain per app — delete the injected token and request-id headers,
`forward_auth`, proxy to the private upstream — and gate rules are never compiled into
route matchers. Gates are evaluated once, in TypeScript, against the manifest.

Nothing downstream of the proxy enforces. An application reads the proxy-injected
`X-Fabrika-Token`, verifies it locally against IAM's JWKS, and builds its
`AuthContext`; `@fabrika/auth` cannot evaluate a gate, exchange a session, or write a
cookie.

A browser that authenticated at IAM reaches an app through a one-time code the proxy
redeems at a reserved callback path, whether or not the two share a domain. A browser-held
verifier binds that callback to the app host that started login. No cookie is ever shared
between two hosts, each host's session cookie carries the `__Host-` prefix, and the proxy
removes every Fabrika cookie before the application while preserving app-owned cookies
([ADR-0023](../decisions/0023-one-session-per-host.md),
[ADR-0026](../decisions/0026-bind-session-handoffs-to-the-browser.md)). See
[`cross-host-sso.md`](cross-host-sso.md).

The IAM service stays **global** — one identity database, one audit log, one admin
UI. The proxy is stateless and horizontally scalable. Zerops owns one proxy per
deployment namespace; the current Cloudflare app graph owns one proxy root per
app environment. Cloudflare application children have no routes and disable
`workers.dev`. For correlation, the proxy preserves or creates `X-Request-Id`
and copies it onto the allowed upstream request. IAM prefers that value, then
`cf-ray`, then a locally generated UUID for audit records.

On Zerops the proxy manifest is a baked deploy artefact. Before an app deploy, the
control plane compiles every registered app manifest assigned to that namespace,
writes the JSON to the namespace proxy's service-level
`FABRIKA_PROXY_MANIFEST_JSON` variable, and rolls the proxy. Cloudflare app
authoring embeds one app manifest in the proxy Worker's vars and binds the app
Worker under `APP`; the provider deploys the proxy and child configs together.
Missing or malformed JSON fails closed. The control plane never uses a project-level
variable for this path.

## Related reference

- [`human-authentication.md`](human-authentication.md) — OIDC and password login,
  enrollment and reset, sessions, and bootstrap behaviour.
- [`cross-host-sso.md`](cross-host-sso.md) — the session handoff: how a browser
  authenticated at IAM ends up authenticated at an app, on any host, with no shared
  cookie.
- [`deployment-namespaces.md`](deployment-namespaces.md) — placement lifecycle,
  resource claims, Zerops presets, and operator interfaces.
- [`zerops-platform.md`](zerops-platform.md) — the established facts about Zerops
  that the decisions rest on, with sources.
- [`portability-surface.md`](portability-surface.md) — every Cloudflare primitive
  currently in use and its portable counterpart, plus the IAM port assessment.
- [`provider-bundles.md`](provider-bundles.md) — the static provider contract,
  persistence boundary, and composition roots.
