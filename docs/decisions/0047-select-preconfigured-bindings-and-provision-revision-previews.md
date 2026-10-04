---
id: 0047
title: Select preconfigured bindings and provision revision previews
status: accepted
date: 2026-10-02
amends: 0044
amended-by: 0049
---

# 0047 — Select preconfigured bindings and provision revision previews

## Context

[ADR-0044](0044-host-a-bounded-builder-through-iam-and-control.md) establishes hosted delegation,
dedicated execution and private project previews without defining how creation selects deployment
coordinates or who provisions preview identity and routing. The executable baseline keeps preview
selection on candidate failure, but its reusable preview data directory does not provide fresh data
for every revision.

The user approved preconfigured operator bindings, platform-automatic authorized preview provisioning
and fresh per-revision preview data. The core data API remains a separate design question awaiting a
detailed proposal and user approval; neither a per-app nor a central data API has been selected.

## Decision

We will extend ADR-0044's hosted creation and preview contract as follows. This amends **only creation
binding selection and preview provisioning/data lifecycle** in Decisions 5, 7 and 8. It grants no new
model administration authority and preserves proxy-only gates, IAM-owned delegation, typed Control
RPC and provider-specific source custody. [ADR-0046](0046-trust-exact-managed-cimd-endpoints.md)'s
managed-CIMD trust boundary remains unchanged.

1. **Select an existing operator binding at creation.** The operator preconfigures permitted
   repository, application and environment coordinates. MCP supplies only an opaque binding ID to
   select an authorized entry; it cannot create a binding or replace its coordinates. Resolve the
   entry server-side and show its concrete known coordinates in consent. Consent and subsequent
   use bind the same approved coordinates, not a model-supplied repository, app, environment or host.
   Preserve Zerops's connection/installation pair and Cloudflare's independent source binding.
2. **Keep administration outside model authority.** The selected binding limits what IAM can
   delegate. Binding existence alone grants no access; current caller authority and policy still
   apply. Creation grants no repository/app/environment/namespace provisioning permission to the
   model and exposes no operator, GitHub, provider or IAM administration credential in tools/source.
3. **Provision previews automatically through an authorized platform job.** Trusted platform
   orchestration derives placement from operator configuration, prepares an isolated network and
   performs proxy/IAM registration. It uses configured literal hosts, not a wildcard gate matcher or
   a model-chosen authority. This is platform-owned provisioning, not a model-callable administrative
   escape hatch. Generated code and model-facing tools receive no provisioning credentials.
4. **Allocate fresh preview data for every revision.** Every new revision's preview starts with its
   own fresh data, distinct from all earlier revisions. Preview does not reuse a project's prior
   preview dataset or copy real staging/production data into the revision. This specifies the data
   lifecycle, not a database/API implementation or topology.
5. **Activate only a healthy candidate.** Prepare and verify the new revision's preview before
   switching selection. Candidate provisioning, registration, startup or health failure retains the
   previously selected healthy preview and its data. Cleanup of the failed candidate cannot delete
   or modify the selected preview. Real staging/production data remains in its separate provider
   environment and is not reset or migrated by preview selection.

**Invariant: MCP creation selects only an authorized opaque operator binding; consent identifies its
concrete repository/app/environment coordinates, and the model cannot provision or administer them.**

**Invariant: preview provisioning is an authorized platform job using operator-configured literal
hosts, isolated networking and proxy/IAM registration; its credentials never enter model-visible
source, tools or generated workloads.**

**Invariant: a new revision's preview has fresh data; a failed candidate preserves the healthy selected
preview and its data, and preview lifecycle never mutates real staging/production data.**

## Consequences

Hosted creation becomes selection and consent over known coordinates, rather than administrative
setup by an agent. Operators must prepare bindings and literal preview placement before the workflow
can use them. Trusted platform provisioning can automate the remaining preview setup without
broadening hosted automation grants.

The runtime's older reusable-data behavior needs a new revision-scoped allocation and activation
contract, with real isolation/recovery witnesses. Existing unit tests and selected-preview availability
do not by themselves prove the new fresh-data contract.

The core data API remains **unapproved**. Two read-only design investigations are in progress, as
reported by the coordinating session. A detailed proposal must precede implementation approval for a
separate trusted data API/model-controlled process arrangement; per-app versus central topology is
unresolved. Affected template, consumer and data-provisioning work is held at that approval boundary.
This ADR accepts creation/preview requirements only; it does not accept a data API design.

Current review findings, proposal requirements, hold points and implementation/fault gates are in the
[active sprint](../sprints/sprint-2026-10-02-hosted-builder-productionization.md). Real provisioning,
per-revision freshness and previous-preview preservation also require the separate
[infrastructure witness](../backlog/92-verify-hosted-builder-on-real-infrastructure.md).

## Alternatives considered

- **Let MCP create repositories, apps or environments.** Makes setup agent-driven but grants model
  administration authority beyond approved delegation. Preconfigured binding selection meets the
  current requirement without that authority.
- **Require manual registration for each preview.** Retains narrow model authority but leaves an
  avoidable repeated operator step. An authorized platform job can register operator-configured
  literal hosts and isolated placement automatically.
- **Reuse one preview dataset across revisions.** Smaller storage lifecycle, but violates fresh
  revision previews and makes one candidate's changes affect another revision's data.
- **Replace or remove the old preview before candidate health.** Simplifies cleanup, but turns a
  failed candidate into loss of the healthy selected preview.
