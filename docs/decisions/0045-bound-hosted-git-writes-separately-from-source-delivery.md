---
id: 0045
title: Bound hosted Git writes separately from source delivery
status: accepted
date: 2026-10-02
---

# 0045 — Bound hosted Git writes separately from source delivery

## Context

[ADR-0029](0029-an-operator-owned-github-app-delivers-zerops-sources.md) put private source custody in
an operator-owned GitHub App and kept source delivery read-only and non-executing. Its later keyed
connection and tarball amendments remain in force. The shared GitHub client currently requests only
`contents: read` for deployment tokens (`packages/github-app/src/client.ts:142–155` at `6b79dba`).

The hosted workflow accepted in [ADR-0044](0044-host-a-bounded-builder-through-iam-and-control.md)
needs to turn checked immutable revisions into commits and PRs in existing connected repositories.
It also permits merging only when independently authorized. Read-only deployment credentials cannot
perform these writes; widening the existing token silently would also widen source's authority.

## Decision

We will add bounded hosted repository writes through each provider's existing trusted source adapter.
This supersedes **only ADR-0029's read-only App-permission ceiling and transport-only RPC/outcome
restriction for explicitly authorized hosted repository mutations**. Source's read-only delivery token,
no-execution boundary, authenticated private RPC, archive and destination checks, and provider recovery
checkpoints remain binding. It also extends ADR-0042's no-commit/no-push boundary **only for the
separate hosted mode**; local builders still do not write Git.

1. **Use provider-specific source bindings.** Bind each hosted project to its selected provider,
   organization, repository and allowed base branch. Zerops additionally requires its verified
   `connectionId` + `installationId` pair. Cloudflare uses its independent installation/source/Control
   path and installation binding; it does not look up or create a Zerops connection row. Dispatch
   through the selected provider's existing credential owner, never by the presence of a credential
   or a guessed common source service. The installation serves one organization in this scope. This
   does not remove existing multiple-connection support or add central App custody, repository
   creation, cross-organization import, or repository-selected credential origins. A binding for one
   provider must never select another provider's credentials.
2. **Enable exact App permissions.** Authoring connections require `contents: write` and
   `pull_requests: write`; GitHub owners must approve any App permission upgrade. These permissions
   are necessary upstream authority, not product policy. Every operation still checks platform
   capability and stricter project policy. No administration or workflow-edit permission is added.
3. **Mint separate token profiles.** Keep deployment/source tokens explicitly repository-scoped and
   `contents: read`, even when the underlying App can write. Authoring obtains a distinct short-lived,
   single-repository token with only the required write profile. No ambient default selects the write
   profile. Shared GitHub client code can implement both explicit requests; caller contracts retain
   the distinction. App private keys and write tokens remain with the provider's trusted source
   credential owner; neither is exported to the builder, generated workspaces or MCP responses.
4. **Perform Git operations in the trusted private source adapter.** The builder coordinates the use
   case and validates bounded files and paths. The provider-specific source adapter owns GitHub
   credential custody and performs blobs/trees/commits/refs, PR and authorized merge operations using
   the shared GitHub App client. On Zerops this is the private source service; Cloudflare retains its
   independent installation/source/Control path. Permit a credential-free mutation payload over
   authenticated private RPC, bound to the selected provider/source identity, project, revision digest,
   expected base/head, destination branch, operation identity and validated policy decision. Validate
   those bindings and current authorization before the mutation, and return only credential-free
   commit/branch/PR identities and outcomes. Never export App keys or tokens to the caller, expose a
   public source port, or run application hooks, builds or shell commands in source. Conflicts require
   rereading, never force-push. This adds a bounded mutation capability, not a common cross-provider
   source service or an execution API.
5. **Separate PR, merge and deploy.** The effective default permits PR creation only. Merging requires
   its own live capability and policy, exact reviewed/checked head where required, GitHub protection
   checks and expected-head matching. GitHub write permission alone never authorizes merging. Deploy
   follows the same explicit commit through typed Control RPC and IAM-owned, app-and-environment
   delegation; it receives neither the GitHub write token nor implicit authority from a merged PR.
6. **Reconcile lost responses.** Persist a credential-free intent before an external write and record
   its commit/branch/PR identity after confirmed success. Retries query the exact recorded destination
   and expected source identity before proceeding. An ambiguous outcome is visible and blocked until
   reconciled; it is not a license to create a duplicate commit/PR, move a changed branch or merge a
   different head. Removal of App access or policy authority fails closed and does not broaden a retry.

**Invariant: source delivery remains read-only and never executes application code; enabling hosted
authoring never widens a deployment token into a repository-write token.**

**Invariant: GitHub App keys and repository-write tokens stay in the selected provider's trusted source
credential custody; they never reach the hosted builder, application code, an agent-visible file, tool
result, provider deployment state or log.**

## Consequences

An existing provider-specific source binding can serve authoring and deployment without a new central credential service.
The GitHub App has greater upstream authority on opted-in repositories; short-lived separate token
profiles and product authorization are therefore required boundaries rather than naming conventions.

Operators must approve App permissions and select repositories before authoring works. Protected
branches can refuse an otherwise authorized merge, and the builder must report that outcome rather
than bypassing GitHub protection. The sprint must verify write-token separation, conflict handling and
response-loss recovery against a deterministic adapter. Negative witnesses must reject cross-provider
credential selection and unauthorized private mutation RPC. Live App and branch behavior require the
separate [infrastructure witness](../backlog/92-verify-hosted-builder-on-real-infrastructure.md).

## Alternatives considered

- **Move Git operations or credentials into the builder.** Simplifies the caller but exports App keys
  or tokens from their established custody owner. An authenticated, credential-free private mutation
  RPC keeps policy-bound Git operations with the trusted source adapter without executing code there.
- **Expose a public source mutation endpoint or a common cross-provider source service.** Adds a new
  authority/routing boundary and conflates independent provider bindings. Retain private authenticated
  source operations and provider-specific custody instead.
- **Use a personal GitHub token.** Avoids App setup changes but introduces a human credential and
  unnecessarily broad repository authority.
- **Reuse the deployment token with write permissions.** Less code, but removes the explicit
  read-only deployment boundary.
- **Create repositories automatically or install a central App.** Useful for a broader product, but
  neither is needed for existing connected repositories in one organization's installation.
