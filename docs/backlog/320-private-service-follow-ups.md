---
id: 320
title: Private service follow-ups: a local run, the call's edges and two unprobed API shapes
blocked-by: []
---

# 320 — Private service follow-ups: a local run, the call's edges and two unprobed API shapes

**Summary.** The review of the first implementation of
[ADR-0097](../decisions/0097-an-application-calls-a-private-service-container-the-platform-owns.md) left these items.
None widens what a service reaches; each costs an author a clear answer, or the deploy an early refusal.

## Problem

- **No local run.** Lopata's `ctx.container` ignores `enableInternet` (its runtime defaults to `true`) and has neither
  outbound intercepts nor `setInactivityTimeout` (read at 0.35.0). `FabrikaService` therefore starts nothing there, and
  every local call answers `unavailable` (`packages/app/src/cloudflare/service.ts`).
- **A retried call can run twice.** `callService` retries any rejection of the port's `fetch` until the start deadline,
  including one raised after the instance received the request. A non-idempotent call can then run twice. Live, a
  service asked to fetch an undeclared origin lost the connection, and the call was sent again for the whole 30 s. An
  image that exits right after it boots is started again on every attempt of that budget, and a start refused for
  good (an intercept the runtime rejects) is retried as long.
- **A platform refusal reads as the service's answer.** `FabrikaService` answers 404 for a missing hop secret or a
  bundled contract that is not the deployed one, and `ctx.services` reports it as `ok`
  (`packages/app/src/implement/services.ts`).
- **Two Cloudflare API shapes are read but not probed live.**
  - The one-way door reads `default_environment.script.migration_tag` from `GET /workers/services/{name}`. An absent
    field passes.
  - The ownership check assumes `?name=` filters `GET /containers/applications` to one page
    (`packages/provider-cloudflare/src/service-ownership.ts`).
- **The cleanup's read runs after the upload.** A deploy without a service lists the container applications after its
  Workers deployed. A token without Containers Read fails a run whose version already serves.
- **A later egress answer arrived without its body.** Live, an image's first request through the gate to a declared
  `http:` origin got the whole page. Each later one, a minute apart on the same instance, got 200 and the headers with
  an empty body, although the gate answered `ok` every time. The cause is not known. The likely one is the image
  reusing its connection to the intercepted origin.
- **The artifact parser refuses `services` only on a public procedure.** A link or export site that carries it is
  refused only by `buildArtifact`.

## Approach / acceptance

- **Lopata.**
  - `ctx.container.start()` honours `enableInternet`.
  - `setInactivityTimeout` and both intercepts exist. Its intercepts route to the given `Fetcher`, or the methods stay
    absent.
  - Raise the pin, and a Lopata test shows a local call answering through the gate.
- **The call's edges.**
  - Retry only while the port refuses the connection, or the pool refuses the start.
  - `FabrikaService` refuses with a marker that the binding maps to `unavailable`.
  - A test covers each.
- **The API shapes.**
  - Record both shapes in `docs/reference/cloudflare-platform.md` from a live probe.
  - Fail closed when a contract application's Worker answers no `migration_tag`.
- **The deploy.** Read the container applications in `provision-resources`, and keep only the delete after the deploy.
- **The reused connection.** A live probe sends two requests over one intercepted connection, then two over separate
  ones, and records which loses its body. The fix goes where the probe points, the gate or a platform report.
- **The parser.** It refuses `services` on a link or export site, as `buildArtifact` does.

## Touch points

`packages/app/src/cloudflare/service.ts`, `packages/app/src/implement/services.ts`,
`packages/app/src/contract/artifact-schema.ts`, `packages/provider-cloudflare/src/service-ownership.ts`,
`packages/provider-cloudflare/src/provider.ts`, Lopata's `src/bindings/container.ts`.

<!-- Origin: review round 1 of contember/fabrika-platform#706. -->
