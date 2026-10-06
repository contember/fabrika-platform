# Hosted builder MCP spike

## Git-first variant (ADR-0057)

The current opt-in Git-first runtime starts with `bun run --cwd packages/builder-hosted-spike serve:git-first`.
It provides authenticated MCP and read-only browser status over Control-owned Git workspaces.
See [Git-first setup](./GIT_FIRST.md) for environment variables, IAM/proxy registration, delegation,
the ordinary Bun/Postgres template, and verification commands. It does not start the legacy
data/compiler/execution runtime described in the historical sections below.

A local, executable experiment for coding through a user's MCP client. The client writes the code;
Fabrika runs no language model. This private package started as an opt-in experiment beside the local
builder. Baseline `6b79dba` remains the measured local experiment described below.

The authoritative [product purpose](../../docs/reference/overview.md#product-purpose) is employee-
built applications in small and medium-sized companies using their own ChatGPT/Claude through MCP,
with controlled authentication, authorization, previews, central management and observability.
Employees must be able to propose their own entities, fields, relations, UI and workflows. The fixed
starter is a focused witness, not a requests-only ceiling on the product. Platform-owned identity,
backend data authorization, default scoped data/integration ceilings, runtime/secrets, job/preview/
publication policy and audit/operations must enforce the boundary independently of generated code.
Authorized code can still misuse authorized data; this is not a bug-free or absolute-security claim.

Subsequent user selections add authoritative initial-product requirements: the independent Cloudflare
data backend uses **Cloudflare services only**, without requiring external Node/Postgres hosting;
**custom model-generated server-side business logic** is in scope, beyond UI/declarative workflows.
Following the user's IAM/services analogy, the acknowledged native pairing is shared contracts/logical
core with Cloudflare Worker/D1 and Zerops Bun/Postgres. On 2026-10-04 the user approved the detailed
[trusted-data spec](../../docs/specs/hosted-builder-trusted-data.md) and
[ADR-0054](../../docs/decisions/0054-isolate-generated-code-from-app-data.md): one trusted front door/
data service per application/environment, separate generated server execution, restricted versioned
schema/policy/workflow definitions, invocation capabilities and operator ceilings. Mutations compile
to predetermined atomic SQL batches; bounded committed outbox authority survives normal invocation
completion but requires live reauthorization before every send. Generated code receives no DB/IAM/
provider/integration credentials. Cloudflare managed roles/secret targeting change together; Zerops
trusted data and generated execution occupy different projects. Use existing dependency versions.
This is approved design, not implementation acceptance. No broad backend adoption or Contember
Node/Postgres engine as a native Worker/D1 implementation is claimed.

The sprint requires two distinct models and two differently authorized SSO users; equipment loans
and purchase approval make that witness concrete, with preview/edit/PR/policy-enabled merge/deploy
and central errors. These workflows have not passed E2E. Central inventory/owner/source/revision/
policy/live environments/cost limits/errors/health/
backups describe the product aim, not new feature implementation authorization.

The approved [hosted-builder sprint](../../docs/sprints/sprint-2026-10-02-hosted-builder-productionization.md)
extends it for one organization: IAM-native OAuth with managed ChatGPT/Claude CIMD, Bun/Postgres/S3
durability, independently selected dedicated execution, bounded writes to existing connected GitHub repositories,
and Control-owned application deployment: Zerops first, then independent Cloudflare, with both target
gates required. Platform capabilities separate PR,
merge and per-environment deploy; stricter project policies default to PR-only. Human review applies
where policy requires it. [ADR-0049](../../docs/decisions/0049-host-a-bounded-builder-through-iam-and-control.md)
and [ADR-0050](../../docs/decisions/0050-bound-hosted-git-writes-separately-from-source-delivery.md) define
the extension; [ADR-0042](../../docs/decisions/0042-connect-local-builders-through-human-consent.md)
continues to govern the local builder. Git operations stay in the provider-specific trusted private
source adapter; authenticated mutation RPC carries no GitHub keys or tokens to the builder. Source
never executes code or exposes a public port, and deployment tokens remain read-only. Zerops binds
`connectionId` + `installationId`; Cloudflare keeps its independent installation/source/Control path
without a Zerops connection row.

[ADR-0051](../../docs/decisions/0051-trust-exact-managed-cimd-endpoints.md) defines managed CIMD
retrieval: fetch only exact operator-configured HTTPS ChatGPT/Claude metadata URLs, reject redirects
with manual handling and never fetch unregistered client URLs. The operator trusts those endpoints'
DNS authority; this version does not claim public-only DNS enforcement or generic SSRF-safe egress.
Arbitrary CIMD and dynamic client registration remain excluded. Real-client setup requires current
official CIMD/callback/OAuth documentation and operator-approved registrations.

[ADR-0052](../../docs/decisions/0052-select-preconfigured-bindings-and-provision-revision-previews.md)
adds creation by opaque selection of preconfigured operator repository/app/environment bindings,
consent over concrete coordinates and automatic authorized platform preview provisioning from
configured literal hosts, isolated networking and proxy/IAM registration. Each revision's preview
gets fresh data; a failed candidate preserves the healthy selected preview. Real staging/production
data remains separate in its provider environment. No model provisioning/admin authority is added.

The former core data proposal is now the approved spec. Its concrete data/IAM/provider contracts,
atomic assertion/fencing behavior on D1/Postgres and custody/preview witnesses remain implementation
gates. Shared-realm/raw-credential template findings, unnecessary service-ID registration and
pagination/body limits must be resolved against it; the prior data-design hold is removed.

[ADR-0053](../../docs/decisions/0053-separate-execution-providers-from-deployment.md) puts the public
execution contract in `@fabrika/provider-contract`, using the existing open versioned-envelope pattern.
Private `provider-execution-docker` and `provider-execution-swarmvm` implementations are statically
selected one at a time, independently of Cloudflare/Zerops application deployment. Handles carry no
credentials; external lease secrets stay in provider-private custody. External mutation admission
uses an exclusive SQL-CAS marker before effects and cannot auto-expire or be lease-reclaimed.
Monotonic stop tombstones prohibit new admission; stop confirmation requires every admitted sender
proven closed plus external termination proof. Paused/crashed/lost-response senders remain unknown
despite clock advance, new fences, budgets or new attempts in the same project lane. Late acquire
responses persist only for private cleanup, never execution. Swarm acquire has no idempotency key;
GET cannot recover its lease secret, and TTL is not termination proof.

Implementation and CI approval does not certify a production installation. Public HTTPS, real managed
clients, GitHub permission upgrades, both cloud targets and host/backup recovery require the separate
[real-infrastructure witness](../../docs/backlog/92-verify-hosted-builder-on-real-infrastructure.md).
No live public deployment is part of the implementation sprint. Its sole live exception was a
separately authorized temporary LIGHT Swarm VM probe in `prg1`, minimum 0/maximum 1 VM, 1 CPU,
1 GB RAM and 5 GB disk, followed by deletion. The
[sprint witness](../../docs/sprints/sprint-2026-10-02-hosted-builder-productionization.md#zerops-swarm-vm--approved-adapter-and-bounded-manual-lifecycle-witness)
records the official OpenAPI version/digest, the first incorrect wrong-lease oracle and the corrected
HTTP-400 `containerAction`/`held-by-other` oracle. All nine corrected manual checks passed; both
temporary projects were deleted and independently absent from project listing. This scratch harness
is not committed or a regression suite, and proves neither hostile isolation, broker/firewall
enforcement nor the full hosted product. Further cloud deployment requires separate approval.

The following foundation checkpoint precedes the current connected-root work; data and Delivery
integration still belong to the full goal.
Execution contract `36184ca` is accepted after fresh codec-error normalization, clean independent
review and leader normal-workspace typecheck/tests. Durable CHECK coordinator `a39ad24`, bounded
Swarm custody `1b30d76`, data-boundary/effect contracts and CF trusted role graphs are committed.
Subsequent accepted foundation packages and their exact witnesses are recorded in the leader's
chronological sprint log. Connected preview/staging/CRUD hosting, default-root attachments and
publication/rollout acceptance remain unfinished. Package tests and native dry-runs do not establish
cloud acceptance or a complete product.

On 2026-10-05 the user instructed completion after approving all three remaining production seams.
[ADR-0055](../../docs/decisions/0055-connect-private-preview-routing-artifacts-and-delivery-flows.md)
accepts private Cloudflare candidate routing, Zerops unpublished prepared-preview identity and
publication-flow-scoped delegation. These are implementation tasks, not unanswered approval
questions. Default startup is incomplete until the roots attach these collaborators and connected
tests exercise the production compositions. The leader's last whole hosted gate remains
**8 passed / 2 failed**; fixture passes are not native preview acceptance.

## Operator startup and private collaborators

This inventory follows source inspected on 2026-10-05. Roots are being integrated; linked schemas
define exact configuration shapes. This is not a completed production-startup or deployment recipe.
Do not infer an environment variable, endpoint or service binding from a collaborator's type name.

### Node configuration and static execution

The Node entrypoint is [src/server.ts](src/server.ts), listening on private port 3000 behind the
existing proxy. [consumer/config.ts](src/consumer/config.ts) parses these existing inputs:

| Purpose                                 | Operator inputs                                                                                                                                                                         |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Immutable coordinates                   | `FABRIKA_BUILDER_BINDINGS`, `FABRIKA_BUILDER_INSTALLATION_ID`                                                                                                                           |
| Separate origins                        | `FABRIKA_BUILDER_ORIGIN`, `FABRIKA_BUILDER_PREVIEW_ORIGIN`, `FABRIKA_BUILDER_STAGING_ORIGIN`, `FABRIKA_IAM_ISSUER`                                                                      |
| Metadata                                | `FABRIKA_BUILDER_DATABASE_URL`                                                                                                                                                          |
| Immutable artifact storage              | `FABRIKA_BUILDER_S3_BUCKET`, `FABRIKA_BUILDER_S3_ENDPOINT`, `FABRIKA_BUILDER_S3_REGION`, `FABRIKA_BUILDER_S3_ACCESS_KEY_ID`, `FABRIKA_BUILDER_S3_SECRET_ACCESS_KEY`                     |
| Private IAM verification                | `FABRIKA_IAM_RPC_ORIGIN`, `FABRIKA_IAM_RPC_KEY`                                                                                                                                         |
| Hosted composition, configured together | `FABRIKA_BUILDER_HOSTED_CONFIG`, `FABRIKA_BUILDER_COMPILER_KEY`, `FABRIKA_IAM_DELEGATION_KEY`                                                                                           |
| Static execution selection              | `FABRIKA_BUILDER_EXECUTION_CONFIG`; omission selects local Docker configuration                                                                                                         |
| Local Docker configuration              | `FABRIKA_BUILDER_OPERATOR_PRESET_REFERENCE`, `FABRIKA_BUILDER_DATA_ROOT`, `FABRIKA_BUILDER_HOST_DATA_ROOT`, `FABRIKA_BUILDER_DOCKER_HOST`, `FABRIKA_BUILDER_UID`, `FABRIKA_BUILDER_GID` |

Hosted configuration must match immutable bindings, organization and IAM issuer. Its Control
resource is the exact HTTPS `/api/automation/rpc` resource; see
[hosted-config.ts](src/consumer/hosted-config.ts) and
[hosted-composition.ts](src/consumer/hosted-composition.ts).

[node-execution-config.ts](src/node-execution-config.ts) and [node-execution.ts](src/node-execution.ts)
select one `docker-execution` or `swarmvm-execution` provider for the process, matching every operator
binding's target and the original CHECK recipe identity. Docker is the local default; the approved
Node production composition statically selects Swarm. Existing Swarm JSON configuration includes
its private API token and a canonical base64-encoded 32-byte custody encryption key. Keep those values
in trusted operator custody, never source, MCP results or logs. Broker prerequisites are in the
[Swarm provider README](../provider-execution-swarmvm/README.md).

The Node main and `createConfiguredNodeBuilder` now use `createNodeExecution`; main applies its
selected execution migration plan and the Builder plan. This corrects the earlier Docker-only root.
**Remaining root contradiction:** they still supply neither `preview` nor the read-only Zerops
allocation resolver to `createNodeBuilder`. Hosted construction
refuses missing preview collaborators; shared composition also refuses Zerops compilation without
completed-allocation receipt lookup. Configuration alone therefore does not enable a connected
hosted Node service. The root owner is implementing the attachments; no new startup pass is implied.

### Private collaborator and secret inventory

| Boundary                           | Existing interface/configuration                                                                                                                                                                                                                                                                | Custody and remaining attachment                                                                                                                                                                                                                                                                                      |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Control revision provisioning      | [ControlRevisionProvisioning](../control/src/revision-provisioning-worker.ts) exposes `enrollRevision`; [hosted-provisioning.ts](src/consumer/hosted-provisioning.ts) supplies native/HTTP clients. Node path: `/private/revision-provisioning/enrollRevision`.                                 | Private binding on Workers or authenticated private HTTP on Node. Existing inputs: `FABRIKA_CONTROL_REVISION_PROVISIONING_KEY`, `FABRIKA_CONTROL_HOSTED_BINDINGS`, `FABRIKA_CONTROL_REVISION_BINDINGS`. Not model-callable administration.                                                                            |
| IAM/source enrollment and compiler | Control requires `IAM_DATA_PROVISIONING`, `DELIVERY_SOURCE_COMPILER`, `DELIVERY_SOURCE_REVISION_ENROLLMENT`; the Worker can derive its bound compiler and Cloudflare Source enrollment adapters.                                                                                                | `FABRIKA_IAM_DATA_PROVISIONING_REGISTRATION`, `FABRIKA_IAM_DATA_PROVISIONING_KEY`, `FABRIKA_DELIVERY_COMPILER_KEY` stay with trusted owners. IAM and Control provisioning keys must differ. See [private transport](../control/src/revision-provisioning-transport.ts).                                               |
| Source enrollment                  | [Source config](../source-zerops/src/config.ts): `FABRIKA_SOURCE_DATABASE_URL`, `FABRIKA_SOURCE_BUILDER_BINDINGS`, paired `FABRIKA_SOURCE_REVISION_BINDINGS`/`FABRIKA_SOURCE_REVISION_PROVISIONING_KEY`, existing separate `FABRIKA_SOURCE_RPC_KEY`. Path: `/private/revision-bindings/enroll`. | Static ceilings bound immutable revision/compiler evidence. Explicitly migrate before revision enrollment. Source owns GitHub custody; Builder receives no GitHub token.                                                                                                                                              |
| Unpublished Zerops preview         | [createZeropsPreparedArtifactPort](../source-zerops/src/prepared-artifact.ts) resolves checked compilation and completed allocation from private custody. [prepared-transport.ts](../source-zerops/src/prepared-transport.ts) supplies private HTTP attachment/client.                          | Preview identity binds revision, compilation and prepared-artifact digests; published delivery retains its real commit path. Source runtime accepts an injected `preparedArtifacts` port/key; default startup does not supply it.                                                                                     |
| Native CF probe router             | [NativeRuntimeProbeRouting](../provider-cloudflare/src/runtime-rollout-native-probe-worker.ts), `RUNTIME_PROBE_ROUTING`, `RUNTIME_PROBE_ROUTER_CONFIG`, `RUNTIME_ROLLOUT_DB`; configuration names approved scope/proxy/router/fixed binding/initial version.                                    | Orchestration owns `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`, `FABRIKA_ROLLOUT_KEY`, `FABRIKA_PROBE_KEY`. The [private router](../provider-cloudflare/src/runtime-rollout-native-probe-router.ts) receives only its probe key and exact-candidate `APP` binding; no DB/IAM/provider credential or public route. |

The inspected [CF resource recipe](src/cloudflare.ts) describes Builder D1/R2/Queue, execution
D1/R2/Containers and optional rollout custody/proxy-selection resources. Its optional rollout input
still names `candidateProbeService` and generates the older `RUNTIME_CANDIDATE_PROBE` binding.
It does not yet describe ADR-0055's routing namespace/configuration or private Control provisioning
attachment. The default Worker factory also constructs Builder without a preview port. Treat the
recipe and default Worker as incomplete for connected hosting until their owner integrates those
resources; injected test fetchers do not establish production candidate connectivity.

The prepared-artifact transport now uses `/private/zerops/prepared-artifacts/{action}` for
`prepare`, `inspect`, `binding`, `registration`, `manifest`, `install` and `upload`. Its provisioning
key must differ from the mutation RPC key. The runtime's `preparedArtifacts` option attaches it;
[Source main](../source-zerops/src/server.ts) still calls `createSourceRuntime()` without that option.
The inspected files therefore establish an injectable private transport, not completed default
prepared-preview startup. No environment variable for that attachment is established here.

Publication delegation binds one durable publication operation/chain. New flows may request fresh
bounded delegation using the ephemeral source OAuth credential. Exact retries retain original
identity/expiry. Builder never persists the source JWT or holds Control's refresh key; a fresh
authorized observer cannot replace a mutation's historical identity.

### Migration and startup order

1. Apply IAM/Control migrations before their consumers. The owning
   [Control instructions](../control/CLAUDE.md#commands-this-package) describe Node migration startup;
   the CF recipe exposes migration directories and initialization bundles.
2. **Migrate Source explicitly before enabling revision enrollment.** From `packages/source-zerops`,
   with its trusted database configuration loaded:

   ```bash
   bun run migrate
   ```

   [src/migrate.ts](../source-zerops/src/migrate.ts) installs mutation and revision-binding DDL.
   Source startup does not install revision-binding DDL; it checks that the table exists.
3. Apply Builder and selected execution-custody migrations before consumers. Node main now obtains
   the selected Docker/Swarm plan from `createNodeExecution` and applies it with the Builder plan.
   The Swarm provider README requires migrations before construction, while the inspected main
   constructs the adapter before applying its plan; that ordering needs owner verification.
   CF uses the recipe's Builder/execution
   directories and rollout custody initialization. The router additionally needs
   `RUNTIME_PROBE_ROUTER_CUSTODY_SQL` and Durable Object registration in the owner's integrated recipe.
   Do not manufacture a migration tag or edit generated deployment configuration.
4. Load separate trusted keys/configuration, attach private compiler/enrollment/artifact/router
   collaborators, then start private services behind the proxy. Source's existing command is
   `bun run serve` from `packages/source-zerops`; Node Builder's executable is
   `bun packages/builder-hosted-spike/src/server.ts` from the repository root. The contradictions above
   prevent treating that Builder command as completed hosted startup.
5. Rerun connected provider/E2E acceptance using the real roots/private transports with external APIs
   mocked. The leader records exact scopes/counts. Startup is not done because an injected constructor
   works or a generic landing page is healthy. Keep the baseline stack's historical containers separate.

## Baseline local workflow

The instructions below describe the measured spike at `6b79dba`. The in-progress hosted integration
has not passed a fresh complete workflow gate; use the sprint's current checks and blockers when
assessing HEAD.

### Run

From the repository root:

```bash
bun install
cpu-lease run -n 2 -- bun run builder:spike:up
cpu-lease run -n 2 -- bun run builder:spike:e2e
bun run builder:spike:status
```

Open <http://builder.fabrika.localhost:18080/>. The local stack's existing IAM development sign-in
creates a real human session. Review submission still requires a human principal and `project.review`;
MCP has no review-approval tool.

The E2E run creates a demonstration application. Its review and staging addresses are recorded in
`packages/local-stack/.state/builder-witness.json`. It exercises the official MCP SDK client over
Streamable HTTP, the real IAM/proxy, actual container tests/builds and actual application processes.
It uses a scripted client, not a ChatGPT/Claude web session.

The composition uses the project name `fabrika-builder-spike`, five `/24` networks in
`172.16.240.0/24` through `172.16.244.0/24`, and the local stack's usual ports `18080` and `18081`.
The normal local stack cannot run on those ports at the same time. All generated state stays in
this checkout's ignored `packages/local-stack/.state/`. Do not run the normal stack's reset command
against a checkout used by this spike.

Stop it with:

```bash
bun run builder:spike:down
```

This stops its labeled application containers and composition, while retaining database volumes and
files. After a full stop/start, request `start_preview` and `publish_staging` again to restart application
containers. Restarting only the builder process preserves running applications and their routing.

### Connect a local MCP client

- URL: `http://builder.fabrika.localhost:18080/mcp`.
- Transport: Streamable HTTP.
- Protocol: `2026-07-28` only. Legacy `initialize` clients are rejected.
- Request header: `Authorization: Bearer <IAM service key>`.
- Required builder actions: `project.create`, `project.read`, `project.write`, `project.publish`.
- Scope existing-project grants with `{ type: 'project', value: '<project UUID>' }`.
- A service credential cannot submit human approval even if it has `project.review`.

The stack provisions `FABRIKA_LOCAL_MACHINE_KEY` in the ignored `.state/machine.env`, used by the
integration test. It is a broad local development key. For a narrower client credential, use the
existing Access credential API or console to issue an app-bound key for `fabrika-builder-spike` with
the actions above. Keep credentials in the client's configuration, not the conversation or source.
Browser access to preview/staging uses the separate `fabrika-builder-runtime-spike` app and
`runtime.read` permission. The local bootstrap administrator already has authority for both apps.

The client must support the modern per-request protocol. Every request includes protocol version and
client capabilities in `_meta`, plus matching `MCP-Protocol-Version`, `Mcp-Method` and applicable
`Mcp-Name` headers. Client identity metadata is recommended; authorization uses the verified IAM
principal, never self-reported MCP identity. There is no `initialize` handshake or protocol session.
`server/discover` is available but optional before calling a tool; GET and DELETE return HTTP 405.

With the official SDK v2 client, explicitly select the modern revision (its default is still legacy):

```typescript
import {
	Client,
	StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client'

const client = new Client(
	{ name: 'fabrika-client', version: '1.0.0' },
	{ versionNegotiation: { mode: { pin: '2026-07-28' } } },
)
await client.connect(
	new StreamableHTTPClientTransport(
		new URL('http://builder.fabrika.localhost:18080/mcp'),
		{
			requestInit: { headers: { Authorization: 'Bearer <IAM service key>' } },
		},
	),
)
```

For a host that supports `2026-07-28`, the connection configuration may have this shape (field names
depend on the host; this JSON alone does not enable modern protocol support):

```json
{
	"mcpServers": {
		"fabrika-builder": {
			"url": "http://builder.fabrika.localhost:18080/mcp",
			"headers": { "Authorization": "Bearer <IAM service key>" }
		}
	}
}
```

An example first request:

> Create an equipment-request application. Read the starter code and change the heading and form
> labels to match. Add meaningful acceptance tests. Run checks and inspect their result. Start a
> preview and give me the review URL. Wait for my saved review before publishing staging.

When resuming in another conversation, start with `list_projects` and `get_project`.

### Tool workflow

1. `create_project` stores the name, brief, plan and initial source revision.
2. `read_files` returns source and the current revision ID.
3. `apply_changes` replaces selected files against `baseRevision`. Conflicting edits are refused.
4. `check_revision` returns a durable job ID. `get_job` reports the actual outcome and bounded logs.
5. `start_preview` starts the built artifact in a private application container.
6. The person opens the review UI, tries the application and approves or requests changes.
7. `get_project` returns saved feedback and the exact reviewed revision.
8. `publish_staging` requires a passed check and saved human approval for the current revision.

New source or plan changes create a new immutable revision and need new checks and approval.
Publication rechecks approval immediately before selecting the healthy container. A failed startup
keeps the previous routing selection. Preview and staging use separate SQLite directories; changing
the selected staging revision reuses its data directory.

### Implementation boundaries at baseline

- `store.ts`: SQLite records for projects, immutable source/plan revisions, jobs, human reviews and
  runtime selection. Stored documents are parsed with explicit schemas on read.
- `service.ts`: shared use cases and project-scoped authorization for MCP and review UI.
- `mcp.ts`: official SDK v2 modern-only handler. A fresh server serves each request using its verified caller.
- `runtime.ts`: actual test/build containers and preview/staging processes.
- `server.ts`: proxy-injected JWT verification, review HTTP routes and runtime forwarding.
- `ui.ts`: escaped source/plan display and revision-bound feedback. Generated source never executes on
  the review origin. Preview/staging open on separate browser origins.
- `packages/local-stack/src/builder-spike.ts`: operator-side composition and IAM registration.

The existing proxy remains the path-gate enforcement point. The builder has no public service port;
it verifies the injected JWT through `@fabrika/auth` and checks object permissions. Runtime forwarding
strips bearer credentials, session cookies and the injected JWT before calling generated application
code. Apps receive an `x-fabrika-base-path` header to generate links under `/p/<project ID>`.

Checks run without a network, platform secrets or a Docker socket. Generated application containers
receive only their built artifact and data directory. Both use an unprivileged UID, a read-only root
filesystem, dropped capabilities and CPU/memory/process limits. The trusted builder itself has the
Docker socket and IAM RPC credential. This is a local orchestration boundary, not a hardened execution
platform: running apps share one private network, one preview origin and one staging origin. It is
not isolation between mutually untrusted projects.

## Deliberate spike limits at baseline `6b79dba`

- One fixed Bun/SQLite request-form starter. Four editable files: `src/app.ts`, `src/server.ts`,
  `src/app.test.ts`, `.fabrika/intent/brief.md`. No dependency installation or arbitrary shell tool.
- Source snapshots live in SQLite, not Git; repository creation/push/export is not implemented.
- Review uses a structured plan and source before/after text. It does not run the existing JSX canvas
  compiler or implement the full eight-phase builder workflow.
- Local Docker staging is outside the Control/provider deployment path. No cloud deployment,
  production promotion, migration safety or rollback guarantee is claimed.
- No OAuth authorization server, public HTTPS endpoint or tested web-chat connector. This spike proves
  the protocol/lifecycle loop; it does not establish web-client tool-loop usability or subscription limits.
- Checks interrupted by a builder restart become `interrupted`; start a new check. Orphan compute,
  disk retention, distributed concurrency and retry idempotency need a subsequent design.
- Application-generated tests are reviewable evidence, not independent proof of correct authorization
  or business behavior. No separate browser-test executor is exposed to the model yet.

## Verification

The coordinating session recorded the following results at `6b79dba`: modern MCP/scripted workflow
E2E passed **4 tests / 88 assertions**, store tests passed **6 tests / 17 assertions**, and full
typecheck, lint, formatting and release checks passed. These are supplied baseline results, not tests
rerun by the documentation unit or hosted production evidence. The active sprint records subsequent
implementation gates and actual execution results separately.

```bash
bun test packages/builder-hosted-spike/src
cpu-lease run -n 2 -- bun run builder:spike:e2e
cpu-lease run -n 4 -- bun run typecheck
cpu-lease run -n 4 -- bun run test
bun run lint
bun run format:check
```

The E2E scenario checks invalid code, path traversal, actual test/build results, preview writes,
credential-free workspaces, human-only review, cross-origin refusal, read-only client refusal,
feedback-driven correction, stale edits/reviews, approval invalidation, staging data separation and
preservation, and builder-process restart recovery. Run it only against the dedicated spike stack.
Separate raw HTTP protocol tests bypass the SDK client. They verify direct tool calls before discovery,
per-request metadata and header validation, modern discovery, complete result envelopes, rejection of
legacy/unsupported versions, ignored session headers and HTTP 405 for GET/DELETE.

At base commit `2e2a2a5`, two existing tests in
`packages/installation-zerops/zerops/__tests__/example-app.test.ts` fail because they expect original
descriptor text but receive normalized YAML. Both failures were reproduced in a clean base checkout
without this spike. The root test command stops before its separate agent-interface and builder suites;
those suites were run separately and passed.

The coordinating session's triage identifies those two assertions as stale under
[ADR-0043](../../docs/decisions/0043-validate-and-render-one-zerops-descriptor-meaning.md): canonical
execution YAML is required while original source bytes/digest remain unchanged. Correction with an
independent test oracle passed review and is committed in `d2f3c2c`. The leader reports the YAML
witness passing **21 tests / 67 assertions** and a focused regression check passing **276 tests / 851
assertions**. The two stale baseline failures are fixed, not skipped. These are supplied historical
focused results, not tests rerun by DOCS or a full-suite pass.

Earlier historical checkpoints: auth/local-port fix approved, auth/GitHub **304 tests / 1,198
assertions**, independent GitHub **68 tests / 417 assertions**, and proxy real-Caddy/native-port
**226 tests / 728 assertions** passed. Earlier commits remain auth `2a486e4`, GitHub `9bbf5b9` and
SDK transport `62ab52d`. Earlier IAM gate **201 passed / 2 failed / 870 assertions** and owner SQL
check **122 passed / 0 failed / 0 skipped** in six files are superseded by the final full package gate.
Its intermediate 597-test run (**596 passed / 1 failed / 2,373 assertions**) was corrected, not waived.
Earlier source **30 passed / 1 skipped / 197 assertions** and separate real-Postgres **5 passed / 44
assertions**, no skips, remain overlapping historical evidence; counts are not summed.

Verified package checkpoint (2026-10-03); supplied results, not DOCS-run tests or whole-repository CI/E2E:

- SDK transport: leader **33 tests / 389 assertions**, leased auth typecheck and scoped Biome/dprint/
  diff checks passed. A separate real Bun HTTP SDK → actual IAM `handleDelegationHttp` probe passed
  success/denial/wrong separate-key cases with a stubbed delegation use case; not full OAuth lifecycle.
- IAM/iam-contract SQL and scope repairs approved, committed `7632b0d`. Full CPU-leased real-Postgres
  `bun test packages/iam packages/iam-contract`: **597 passed / 0 failed / 2,389 assertions / 52 files**.
  Actual OIDC-session Worker fixture mints before live grant with empty token permissions; bare JWT
  Worker/RPC inspect/approve/deny/list attempts are refused. Independent review
  `ses_eff0c36c8ffeRidtc4k5NEZaOd` reports no findings. All IAM/contract typechecks green; changed 43
  TypeScript files lint-clean, entire IAM + changed contract dprint and diff clean. Broader IAM lint
  exits 0 with four unchanged warnings in `admin/api-keys.ts` / `policies.ts`, not full-repository lint.
- Source/GitHub narrow dispatch repair verified; final review reports no findings. Leader both-suite
  real-Postgres run: **245 passed / 0 failed / 0 skipped / 12 files**, including hard-crash recovery.
  GitHub/source/provider-Zerops typechecks and scoped lint/dprint/diff clean. Self-contained optional
  GitHub guard committed `d9d0789`; source **remains uncommitted on unfrozen Delivery contracts**.
  Full source workflow is not accepted; Delivery/Control route re-gate is still needed.
- Runtime leader seven-file check: **20 tests / 113 assertions**, including actual Postgres concurrent
  acceptance, fenced finish, edit CAS and snapshot restore with MemoryBlobs, not S3. Separate real-
  Docker credential-free offline check: **1 test / 3 assertions**, under an enforcing CPU lease.
  Earlier independent integrity review **19/108** passed without findings. **Full runtime remains
  partial and unaccepted**; healthy-old-preview/fresh-revision data behavior still needs implementation
  witnesses under the now-approved data spec.
- Proxy repairs close all three P2 findings; independent final review `ses_eff160c5cffevZ8OndO3fVbSwA`
  has no findings, committed `c84b3c0`. Leader real-Caddy image `2.10.2`: **290 passed / 0 failed /
  0 skipped / 1,502 assertions / 17 files**; all three leased typechecks and scoped 13-file lint/
  dprint/diff green. One shared authorizer and transport-observable escaped paths are preserved;
  Cloudflare `Request.url` is normalized, not the original raw wire path, so no raw-wire parity claim.
- Consumer reports **16 boundary tests / 94 assertions**, but remains incomplete; the approved data
  spec and independently accepted core seams must be integrated. No live E2E is reported.
- Delivery requires another gated fix round; Control webhook/poll policy enforcement is incomplete.
  Templates/consumer/data provisioning now follow the approved spec and still require acceptance witnesses.

Earlier supplied checkpoint (2026-10-04); detailed evidence is in the sprint:

- Execution contract `36184ca`: accepted/committed after fresh error normalization and clean review;
  leader normal typecheck, **25 tests / 364 assertions**, scoped lint/format/diff passed.
- CHECK `a39ad24`: actual-PG leader **41 passed / 0 skipped**, legacy **1/6**. JSON `2577b90`:
  accepted independent **60/280**. Swarm custody `1b30d76`: leader **65/530**, including actual PG;
  full adapter/broker still unfinished. Nested pages/byIds/atomic-effect contracts `16f6d5f`:
  independent **84 passed / 0 failed**, typecheck; core behavior still requires implementation.
- CF role graphs `735b18b`: leader **44/88**, normal typecheck, native dry-run only. Native broker
  author offline **27 SDK/SQLite + 6 real local-image tests**, Bun **1.3.14**; POSIX thread-verified
  privilege drop fixes ignored Node UID/GID options. User approved `node:child_process.spawn`;
  independent review pending, no CF cloud acceptance.
- Latest full IAM actual-PG gate **696 passed / 3 FAILED / 0 skipped / 3,287 assertions / 53 files**;
  hook/dispatch-race diagnosis pending. Focused metadata review **13 SQLite / 13 PG skips** and
  private HTTP client **19 author / 43 independent combined**, normal typecheck, **64 KiB / 5 s**
  are narrower evidence; core IAM uncommitted. Source author **266 passed / 0 skipped** actual PG
  missed an epoch-seconds P1 with old millisecond fixtures; repair active, integration unaccepted.
- Bound creation author **44 passed / 2 PG skips**; server bindings/backup still integrating.
  Generic starter real-Bun landing/health/build is not CRUD hosting. SQL/invocation/outbox and
  publication/rollout work are active, unaccepted. Shutdown scope AND current provider/install labels
  passed author **9 real-Docker tests**, foreign containers retained; alias-fixed leader local gate pending.
- Leader `bun install --ignore-scripts` preserved **423 existing dependency identities**; workspace
  aliases only, existing `zod` version. Integrated typecheck must establish the earlier six-error
  checkpoint's disposition. Earlier counts are history and are not combined with new witnesses.
- Delivery re-gate is approved and underway, not frozen: exact private ingress, server-owned
  publication/source observations, opt-in profiles and one native `/api/rpc`/OAuth `/api/automation/rpc`
  handler; **64 KiB/file and 256 KiB total trusted files**, including generated files, with ancestor
  collision refusal. Preserve files-plus-plan revision identity; any files-only helper is separate.
  Source/Control orchestration remains unaccepted on underway policy contracts. No repository creation, workflow edits,
  force-push or cloud deployment is authorized. Full Data/Delivery integration, repository/CI and
  complete hosted-product acceptance remain open.

Current approval checkpoint (2026-10-05): ADR-0055 accepts all three remaining connectivity/source/
delegation seams; implementation owners are active. The leader's chronological sprint log records
subsequent package commits/tests separately. The last whole hosted gate remains 8 passed / 2 failed
until connected production-composition reruns replace incomplete preview fixtures. This maintenance
run inspected startup/configuration and checked docs only; it reran no code tests.
