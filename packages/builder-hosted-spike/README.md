# Hosted builder MCP spike

A local, executable experiment for coding through a user's MCP client. The client writes the code;
Fabrika runs no language model. This private package started as an opt-in experiment beside the local
builder. Baseline `6b79dba` remains the measured local experiment described below.

The approved [hosted-builder sprint](../../docs/sprints/sprint-2026-10-02-hosted-builder-productionization.md)
extends it for one organization: IAM-native OAuth with managed ChatGPT/Claude CIMD, Bun/Postgres/S3
durability, a dedicated Docker execution host, bounded writes to existing connected GitHub repositories,
and Control-owned application deployment: Zerops first, then independent Cloudflare, with both target
gates required. Platform capabilities separate PR,
merge and per-environment deploy; stricter project policies default to PR-only. Human review applies
where policy requires it. [ADR-0044](../../docs/decisions/0044-host-a-bounded-builder-through-iam-and-control.md)
and [ADR-0045](../../docs/decisions/0045-bound-hosted-git-writes-separately-from-source-delivery.md) define
the extension; [ADR-0042](../../docs/decisions/0042-connect-local-builders-through-human-consent.md)
continues to govern the local builder. Git operations stay in the provider-specific trusted private
source adapter; authenticated mutation RPC carries no GitHub keys or tokens to the builder. Source
never executes code or exposes a public port, and deployment tokens remain read-only. Zerops binds
`connectionId` + `installationId`; Cloudflare keeps its independent installation/source/Control path
without a Zerops connection row.

Implementation and CI approval does not certify a production installation. Public HTTPS, real managed
clients, GitHub permission upgrades, both cloud targets and host/backup recovery require the separate
[real-infrastructure witness](../../docs/backlog/92-verify-hosted-builder-on-real-infrastructure.md).
No live public deployment is part of the implementation sprint.

## Run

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

## Connect a local MCP client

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

## Tool workflow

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

## Implementation boundaries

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
independent test oracle is pending; skipping the assertions or treating them as acceptable permanent
failures is not the disposition.
