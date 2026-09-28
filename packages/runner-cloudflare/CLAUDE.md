# @fabrika/runner-cloudflare

The Cloudflare deploy executor Worker. It owns the per-run `RunnerContainer` Durable Object, relays
container logs and status to R2, and writes terminal run status to the control-plane database. It has
no public route and is called through a service binding — but a binding is not a capability, so it
also holds ONE credential, `FABRIKA_RUNNER_KEY`, and verifies it on every RPC.

The Worker↔container protocol lives in `@fabrika/runner-contract`. The plain-Bun process and Docker
image live in `@fabrika/runner-container`. `CloudflareRunnerJob` remains owned and validated by
`@fabrika/provider-cloudflare`.

## Commands

```bash
bun test
bun run oblaka
bun run bootstrap
```

## Invariants

- **Both RPC methods verify `FABRIKA_RUNNER_KEY` before any side effect** (`src/runner-key.ts`), and
  `startRun` re-validates the job with `isCloudflareRunnerJob` first — RPC delivers a structured clone.
  Any Worker on the account can bind `<env>-vozka-runner`, so "only the control plane holds the
  binding" authenticates nobody. An unset key denies every call; the refusal names nothing.
- **The key stops at this Worker.** The relay strips `runnerKey` from the job it POSTs to the container,
  which runs the checkout's own code as root; `isCloudflareRunnerJob` therefore treats it as OPTIONAL.
- **`RunnerContainer`'s `heartbeat` / `armBackstop` / `backstopCheck` are still UNAUTHENTICATED** — a
  cross-script `durable_objects` binding would reach them (A6.md §5.2, open). Verifying the RPC methods
  closes the service-binding half of A6-4, not that one; do not read the invariant above as "A6-4 closed".
- The Worker publishes no hostname of its own: `routes: []`, `workers_dev: false`, `preview_urls: false`.
- Never log credentials or secret values.
- Keep the guarded `finishRun` update identical to the control plane's terminal-status write.
- **The IAM reconcile rides on the run ROW.** `finishRun` writes the reported `{ app, schemaJson }` into
  `runs.iam_reconcile_json` beside the terminal status (never for a dry run; an unrecordable one fails the
  run), from `startRun` and from the backstop. A control self-deploy loses the `startRun` return, so the
  control plane also applies the row from its maintenance sweep, under a lease, at least once (IAM's
  schema PUT is full-state). The column comes from control's migration `0024_run_iam_reconcile.sql`.
- **The upgrade that ships that column has a one-time gap.** The installation workflow deploys this Worker
  before control, so for that window `finishRun` fails against the old schema (logged, never thrown). Do not
  reorder the pair deploy for it: the old control's own `markRunFinished` still records the status and
  applies the reconcile from the RPC result. A run whose control was replaced mid-run in that window stays
  `running`: the stale-run sweep skips it, because the Cloudflare deploy records its run id as the external
  run id. Cancel such a run by hand.
- The Worker must stay separate from the control plane so self-deploys cannot reset active runs.
- Each account deployment builds the container from its pinned fabrika checkout. Never restore a
  repository-wide registry tag or an upstream image publisher.
- Keep a 20-minute active rollout grace so runner replacement does not interrupt normal deploys.
- `RUN_LOGS` and `DB` adopt the control plane's existing R2 and D1 resources.
- `src/index.ts` exports the `VozkaRunner` class as a type only.
- Deploy this Worker out of band. It cannot safely deploy itself through itself.
