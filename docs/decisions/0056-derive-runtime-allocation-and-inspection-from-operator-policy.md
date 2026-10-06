---
id: 0056
title: Derive runtime allocation and inspection from operator policy
status: accepted
date: 2026-10-05
amends: [0052, 0054, 0055]
---

# 0056 — Derive runtime allocation and inspection from operator policy

## Context

The default hosted roots now consume actual compiler, Source, IAM and provider
ports. Three remaining installation boundaries prevent automatic revision
preview: native Zerops allocation lacks an authoritative role template; static
IAM inspection policy requires future target identities in operator configuration;
and static proxy hash claims do not prove the configuration serving requests.

The user approved completing these boundaries after their concrete limitations
were reported. This approval covers local implementation and mocked external
transport acceptance. It grants no live deployment or publication authority.

## Decision

1. Resolve Zerops allocation requests from an operator-configured template scoped
   to the exact creation binding, application, environment and repository. The
   template declares trusted/execution project identities, native role prefixes,
   proxy/IAM coordinates, service sizing and hard allocation ceilings. Provider
   code derives revision-specific native role names and import documents through
   the existing parsers and authoring machinery. Model input cannot choose or
   widen these coordinates or ceilings.
2. Persist the template identity and recorded execution-service inventory with
   the immutable allocation reservation before native effects. Exact retries and
   read-only inspection use that reservation. Unknown native effects cannot
   reallocate or adopt unrelated existing services. Compilation continues to
   consume only completed allocation receipts.
3. Let private Control provisioning enroll an exact IAM inspection target after
   actual compiler-pinned data enrollment. Operator policy binds the allowed
   inspection registration, data registration, application/environment, published
   source, constraints and registered source application/audience. IAM owns
   immutable enrollment and live invalidation. A reader cannot enroll itself;
   credentials alone do not create target authority. No future-target wildcard
   or generic administrator fallback is introduced.
4. Give full trusted runtimes a separate read-only IAM inspection entrypoint and
   distinct scoped credential. The entrypoint exposes only `inspectEnrollment`.
   It exposes no provisioning mutation, credential reference or refresh key.
   Generated runtimes receive neither the binding nor the credential. The live
   result supplies policy generation and trusted full-definition model identity;
   actual candidate health independently verifies actor grants.
5. Bake the exact hosted proxy auth manifest and clean build-source identity into
   the hosted auth artifact. Validate its relationship to the Caddy artifact at
   startup. Independently inspect Caddy's actual loaded configuration with its
   administrative mutation API disabled. A declared hash, environment value or
   health response alone is insufficient evidence.
6. Run the project-local read-only proxy inspector through the existing trusted
   revision service in the proxy's Zerops project. Source resolves that service
   through immutable candidate custody, including when no previous candidate is
   selected. Use its authenticated private probe and the existing private health
   listener. Add no public route or new service. Unavailable or mismatched proof
   remains unknown and cannot advance the approved proxy head.

## Consequences

New revisions can acquire exact read-only probe authority without an operator
editing a future UUID allowlist. The operator still explicitly selects templates,
projects, readers and ceilings. Control does not infer installation authority
from employee or model input.

Hosted proxy gate and routing identity belong to the same immutable artifact
custody. The classic/local configuration contract remains available. Public gate
evaluation remains exclusively at the proxy under ADR-0022.

Logical retirement fences and external execution closure remain different
observations. These decisions do not authorize treating a timeout, version
switch, service absence or completed deletion process as termination proof.

## Alternatives considered

- Per-revision operator allocation and inspection configuration cannot provide
  the approved automatic employee flow.
- Letting Builder or generated code mutate IAM inspection policy would move
  private authorization custody outside Control and IAM.
- A static claimed proxy digest can survive an independent routing modification;
  the real Caddy experiment demonstrated this failure.
- Cross-project direct inspection is not a generally available Zerops private
  transport. Reusing the existing project-local trusted service preserves the
  approved topology.
