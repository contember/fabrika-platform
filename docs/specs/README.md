# specs

Approved pre-build designs. Acceptance freezes the design; implementation evidence
and unresolved gates belong in the active sprint. Supersede an accepted design
rather than silently changing its architecture.

- [Hosted builder trusted data](hosted-builder-trusted-data.md) — approved per-app/
  environment trusted front door, isolated generated server code, native Worker/D1
  and Bun/Postgres data kernels, invocation ceilings and durable outbox authority.
  See [ADR-0054](../decisions/0054-isolate-generated-code-from-app-data.md) and the
  [active sprint](../sprints/sprint-2026-10-02-hosted-builder-productionization.md)
  for rationale and implementation gates.
- [Zerops trusted startup](zerops-trusted-startup.md) — canonical manifest, version
  assignment, upload custody and automatic trusted-runtime initialization contract.
