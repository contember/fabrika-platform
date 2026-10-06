# Git-first Builder

This opt-in variant implements [ADR-0057](../../docs/decisions/0057-use-git-first-zerops-workspaces.md).
Control owns workspaces, Git operations and preview deployment. Builder stores only immutable
delegated-operation identity in PostgreSQL. Git contains source files and ordinary commits.
Start with the application template in [`examples/git-first-app`](../../examples/git-first-app).

## Start

Inject these variables into the Builder process, then run from the repository root:

```sh
bun run --cwd packages/builder-hosted-spike serve:git-first
```

| Variable                           | Value                                                                |
| ---------------------------------- | -------------------------------------------------------------------- |
| `FABRIKA_BUILDER_ORIGIN`           | Public HTTPS origin, with no trailing slash                          |
| `FABRIKA_BUILDER_APP_ID`           | IAM application identity; defaults to `fabrika-builder-spike`        |
| `FABRIKA_IAM_ISSUER`               | IAM HTTPS issuer origin                                              |
| `FABRIKA_IAM_RPC_ORIGIN`           | Trusted private IAM RPC origin                                       |
| `FABRIKA_IAM_RPC_KEY`              | Trusted IAM service-RPC key, used by the existing authentication SDK |
| `FABRIKA_IAM_DELEGATION_KEY`       | Separate trusted IAM delegation-service key                          |
| `FABRIKA_BUILDER_DATABASE_URL`     | PostgreSQL connection URL for the delegation journal                 |
| `FABRIKA_BUILDER_CONTROL_APP`      | Control IAM application; defaults to `vozka`                         |
| `FABRIKA_BUILDER_CONTROL_RESOURCE` | Exact HTTPS resource ending in `/api/automation/rpc`                 |
| `FABRIKA_BUILDER_GIT_BINDINGS`     | JSON array of descriptors below; 1–100 distinct IDs                  |
| `PORT`                             | Private HTTP listener port; defaults to `3000`                       |

Example descriptor (replace the ID with an actual approved Control binding):

```json
[
	{
		"id": "approved-control-binding-id",
		"label": "Example application",
		"appId": "example-app",
		"env": "preview"
	}
]
```

The descriptor contains only an opaque Control binding ID, label and authorization coordinates.
Builder does not accept repository/provider coordinates, actor IDs, recipes or path allowlists from
MCP callers. Control resolves the binding against its live registry and approved Source connection.
No execution target, data registration, Docker, S3, compiler or provider token is required at startup.

Startup applies the separate `builder-git` migration bundle under `builder_git_schema_migrations`.
It does not run historical Builder migrations. Keep this database durable across process restarts.
Journal entries contain digests, IAM request/delegation IDs and expiry, never JWTs or refresh tokens.

## IAM and proxy registration

Keep the listener private behind the existing Fabrika auth proxy. Import `gitBuilderSchema` and
`createGitBuilderGates(resource)` from `@fabrika/builder-hosted-spike/git-first/schema` during
operator provisioning. The gate declaration admits `/healthz` and the protected-resource metadata
publicly, requires OAuth at `/mcp`, and requires an interactive human session for browser pages.
Builder locally verifies only the proxy-injected `X-Fabrika-Token`; a direct Bearer header is not
an application authentication path.

Register the exact OAuth resource `${FABRIKA_BUILDER_ORIGIN}/mcp`, scope `builder`, and metadata URL
`${FABRIKA_BUILDER_ORIGIN}/.well-known/oauth-protected-resource/mcp`. Use the configured issuer as
authorization server. The token audience is the complete `/mcp` resource, not the Builder app ID or
origin. Configure managed OAuth clients and their callbacks in IAM using the existing installation
procedure.

Grant Builder actions on scope `{type: "binding", value: bindingId}`:

- `project.read`: binding inspection, workspace/source/status/log reads.
- `project.create`: workspace creation, also requiring `project.read`.
- `project.write`: batched edits.
- `project.deploy`: preview requests.
- `project.pull-request.create`: explicit PR creation.

Configure an IAM delegation route from Builder's `/mcp` resource to the exact Control resource.
OAuth consent must include the downstream actions below, scoped to the descriptor's app and with
exact `{appId, env}` delegation targets. The user also needs live Control grants for them:

| Capability                               | Downstream action            |
| ---------------------------------------- | ---------------------------- |
| Binding/workspace/source/operation reads | `source.workspace.read`      |
| Create workspace and edit                | `source.workspace.write`     |
| Preview                                  | `deploy.trigger`             |
| Run logs                                 | `deploy.read`                |
| Explicit PR                              | `source.pull-request.create` |

Browser pages use the same live IAM delegation and Control authorization. IAM must also configure
its existing `nativeCeilings` for the interactive principal/session with read-only downstream grants.
A human session alone does not authorize downstream delegation. Browser mutation routes do not exist.
Requests carrying a foreign Origin or `Sec-Fetch-Site: cross-site` are refused.

## MCP workflow

1. `list_bindings`, then `inspect_binding` to obtain the current `baseSha`.
2. `create_workspace` with that SHA as `expectedHeadSha` and a new `operationId`.
3. `get_workspace`, `list_files` and `read_files` at an explicit `commitSha`.
4. `apply_changes` with one bounded put/delete batch and the exact `expectedHeadSha`.
5. `start_preview` for that head, then `get_operation` and `get_logs`.
6. `create_pull_request` only on the user's explicit request. No merge tool is registered.

Workspace tools take the selected opaque `bindingId` and `workspaceId`. Mutations take `operationId`.
Reuse the original operation ID and identical payload after response loss. Changed payloads conflict.
The journal retains the same initial IAM request ID even when its result is unknown. Mutation
delegation expiry cannot be extended: an expired original mutation cannot be replayed. Separate
read-only observation grants can inspect existing operations without renewing mutation authority.

Protected configuration and recipes are readable; protected writes are rejected by the shared
contract and independently by Control/Source. Listings expose immediate children, at most 100;
oversized/truncated trees must fail rather than silently omit entries. Batched file limits are owned
by the frozen shared contract (100 paths, 64 KiB per file, 256 KiB aggregate).

The minimal browser surface is `/` → `/workspaces?bindingId=…` →
`/workspace?bindingId=…&workspaceId=…`. Inspect an operation at
`/operation?bindingId=…&workspaceId=…&operationId=…`. All content is escaped and responses are no-store.

## Control and Source integration assumptions

- The same `/api/automation/rpc` route exposes `GitWorkspaceControlRpcContract`: `binding`, `list`,
  `create`, `get`, `readFiles`, `listFiles`, `edit`, `preview`, `pullRequest`, `operation`, plus `runs.tail`.
  There is no alternate Builder-to-Source protocol.
- An approved Control binding exists and belongs to the user. Builder's descriptor matches its app
  and environment. Foreign workspace ownership or a mismatched binding returns 404.
- Control reauthorizes binding/registry state and owns durable effect intent. Source owns GitHub
  credentials, expected-head checks, protected paths, exact-commit reads and durable reconciliation.
- Operation observation authenticates the current observer by principal/source app/binding. It uses
  the original persisted mutation authority when reconciling Source; it must not require the observer
  to have the original mutation delegation ID or a new mutation grant.
- Control pins the committed protected recipe and source SHA, provisions the stable isolated Zerops
  preview once, and serializes native builds through known remote completion. Builder never runs a
  repository build or CHECK. Requested SHA, branch head and observed active SHA remain distinct.
- A queued/successful Delivery run alone does not prove the requested SHA is active. Builder displays
  Control's preview evidence without promoting a run status to active-deployment evidence.

## Verification

```sh
cpu-lease run -n 2 -- bun run --cwd packages/builder-hosted-spike typecheck
cpu-lease run -n 2 -- bun test packages/builder-hosted-spike/src/git-first/handler.test.ts
FABRIKA_TEST_POSTGRES_URL="$FABRIKA_BUILDER_DATABASE_URL" \
  cpu-lease run -n 2 -- bun test packages/builder-hosted-spike/src/git-first/server.test.ts
bunx --no-install dprint check 'packages/builder-hosted-spike/src/git-first/**/*.ts' \
  packages/builder-hosted-spike/GIT_FIRST.md packages/builder-hosted-spike/README.md \
  packages/builder-hosted-spike/package.json
bunx --no-install biome lint packages/builder-hosted-spike/src/git-first
```

The HTTP test uses actual MCP handling, signed IAM OAuth/session contexts and real IAM delegation
with a fake Control transport. It covers two commits, preview/PR, immutable retries, lost initial
delegation, stale heads, protected writes, foreign workspaces, origin admission and revocation.
The PostgreSQL test starts the real new entrypoint and verifies its migration/health response.
These tests do not claim a live ChatGPT, GitHub or Zerops acceptance run.
