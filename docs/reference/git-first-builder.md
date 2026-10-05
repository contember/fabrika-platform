# Git-first Builder

The Git-first variant implements [ADR-0052](../decisions/0052-use-git-first-zerops-workspaces.md).
An employee uses authenticated MCP to edit a working Git branch, deploy an ordinary
application to its stable private Zerops preview, and explicitly open a pull request.

## Runtime ownership

- **Builder:** OAuth resource admission, user-facing tools and immutable delegation
  identities. Its separate startup does not require CHECK, Docker, S3 or a data compiler.
- **Control:** approved bindings, workspace coordinates, operation receipts, exact
  deployment runs, authorization and durable exclusion of unresolved provider effects.
- **Source:** repository credentials, immutable file reads, expected-head edits,
  branch/PR effects and conservative recovery after lost responses.
- **Zerops provider:** provision-once service registration, native deployment and
  read-only evidence about active versions and remote process completion.
- **Application:** locally verifies proxy-injected identity and owns row/object
  authorization and its database. Administrative platform credentials stay outside it.

Git owns file contents and history. Control's cached head is not authoritative:
workspace inspection reads the live branch through Source. Edits require an exact
expected head. The GitHub REST ref update is non-force; it is not a strict
expected-old-SHA compare-and-swap against arbitrary external writers.

## Operator setup

1. Prepare an ordinary application and commit its protected build recipe. The
   [Bun/Postgres starter](../../examples/git-first-app/README.md) uses this monorepo
   as the source archive root; it is not a standalone exported repository.
2. Provision a dedicated Zerops namespace/project for each workspace binding, with
   its own application, database and SSO proxy. Register its app/environment and
   exact HTTPS public origin. Different workspaces must not share a project.
3. Configure the private Source service and migrate its durable database. Supply
   approved repository bindings with explicit writable directories and readable
   recipe paths. Never derive this policy from an MCP request.
4. Configure Control's namespace allowlist and Source connection, and apply the
   Control migrations. Follow [Control setup](../../packages/control/GIT_WORKSPACES.md)
   for the actual environment names and recovery behavior.
5. Configure Builder's binding descriptors, IAM delegation and exact OAuth resource.
   Follow [Builder setup](../../packages/builder-hosted-spike/GIT_FIRST.md), then run:

   ```sh
   bun run --cwd packages/builder-hosted-spike serve:git-first
   ```

The existing application database is reused across preview commits. The starter
applies checksummed migrations and a once-per-database synthetic seed. Returning to
an earlier code commit does not roll back database changes.

## Employee workflow

1. List bindings and inspect the selected binding to obtain its base SHA.
2. Create a workspace using that SHA and a stable operation ID.
3. List files and read selected contents at an explicit commit SHA.
4. Apply a bounded put/delete batch with the expected head and a new operation ID.
5. Start a preview and inspect its operation and logs.
6. Explicitly request a pull request when the changes are ready for GitHub review.

Each workspace keeps one branch and preview environment. Branch head, requested
preview SHA and observed active SHA are separate values. An unrecognized remote
version cannot be promoted to a known SHA merely because a run previously succeeded.
There is no automatic merge tool.

Reuse the same operation ID and identical payload after a lost response. Changed
payloads conflict. Read-only observation uses current authority without renewing
an expired mutation delegation. An unresolved external effect continues to block
successors; elapsed lock time alone does not authorize redispatch.

## Verification boundary

The connected local witness is
[`git-first-connected.test.ts`](../../packages/builder-hosted-spike/e2e/git-first-connected.test.ts).
It connects the real MCP, IAM delegation, Control SQL/RPC, Source SQL/HTTP, GitHub
client, deployment engine and ordinary Zerops provider. It verifies two commits,
two deployments to one service, explicit PR creation, foreign-user denial, stale
heads, historical reads, active-version attribution, duplicate queue delivery and
lost-response recovery.

Only external GitHub/Zerops HTTP responses are simulated. Service reconstruction
uses retained SQLite; it is not an operating-system restart. Separate Source and
application tests use PostgreSQL. This does not establish live ChatGPT acceptance,
executed Zerops build/start commands or live network isolation.

The [implementation record](../archive/sprint-2026-10-05-git-first-builder.md)
records verification results and broader repository test limitations.
