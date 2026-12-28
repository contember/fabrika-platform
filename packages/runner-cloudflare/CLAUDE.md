# @fabrika/runner-cloudflare

The Cloudflare deploy executor Worker. It owns the per-run `RunnerContainer` Durable Object and relays
container logs and the terminal status to R2, where Control reads them back. It has
no public route and is called through a service binding — but a binding is not a capability, so it
also holds ONE credential, `FABRIKA_RUNNER_KEY`, and verifies it on every RPC.

The Worker↔container protocol comes from `@fabrika/provider-cloudflare/runner`. The plain-Bun process and Docker
image live in `@fabrika/runner-container`. `CloudflareRunnerJob` remains owned and validated by
`@fabrika/provider-cloudflare`.

## Commands

```bash
bun test
bun run oblaka
bun run bootstrap
```

## Invariants

- **Every RPC method verifies `FABRIKA_RUNNER_KEY` before any side effect** (`src/runner-key.ts`), and
  `startRun` parses the job with `cloudflareRunnerJobSchema` first and consumes its output — RPC delivers a structured clone.
  Any Worker on the account can bind `<env>-vozka-runner`, so "only the control plane holds the
  binding" authenticates nobody. An unset key denies every call; the refusal names nothing.
- **The key stops at this Worker.** The relay strips `runnerKey` from the job it POSTs to the container,
  which runs the checkout's own code as root; `cloudflareRunnerJobSchema` therefore treats it as OPTIONAL.
- **A run's container is addressed ONLY by its keyed name** — `runnerInstanceName(FABRIKA_RUNNER_KEY, runId)`,
  an HMAC in `src/runner-key.ts`. Never call `RUNNER.idFromName` with anything else: any Worker on the
  account can bind the class through a cross-script `durable_objects` binding and address an instance by
  name, so a name it can compute is a real run's container. Every `RunnerContainer` method that names a run
  (`startDeploy`, `recoverDeploy`, `armBackstop`, `backstopCheck`, `startExport`, `exportStatus`,
  `exportCheck`) first checks that this instance IS that
  run's keyed instance (`assertRunnerInstance`), so an instance someone else started cannot persist a real
  run's status or IAM reconcile. Rotate `FABRIKA_RUNNER_KEY` only with no run in flight: an in-flight run's
  container is no longer addressed, and its recovery reads it as never dispatched.
- **That is not "A6-4 closed".** Another Worker can still start instances of its OWN under names it picks
  and drive them (the whole inherited `Container` surface). They run the runner image with no Fabrika
  secret, but they cost money and count against `max_instances`. Backlog 89 records the residual and the
  full fix.
- **Every method of `VozkaRunner` and `RunnerContainer` is RPC-reachable**, TypeScript-private ones
  included (workerd exposes every prototype method). A helper that addresses a container or touches
  storage stays a module function.
- The Worker publishes no hostname of its own: `routes: []`, `workers_dev: false`, `preview_urls: false`.
- Never log credentials or secret values.
- **The Worker never writes Control's database.** Control is the only writer of a run's row (ADR-0044).
  The durable outcome is `runs/<id>/status.json` in R2, carrying the IAM reconcile the executor compiled:
  the relay writes it, the `RunnerContainer` backstop writes it when a Control self-deploy aborted the
  relay, and `recoverRun` reads it back. Without one, `recoverRun` has the run's DO settle it itself
  (`recoverDispatched`): fence a never-dispatched job (`untouched` when `startDeploy` had reached this instance), persist a terminal container status, or persist
  failed past the deadline counted from the stored dispatch time — so recovery never depends on the
  backstop, whose thrown callbacks `@cloudflare/containers` drops (`backstopTick` reschedules instead).
  A malformed `status.json` reads as failed. The dry-run flag on a persisted status comes from the job
  (relay) or DO storage, never from the container.
- **A run's object lies in the installation's data jurisdiction** (ADR-0113). `FABRIKA_DATA_JURISDICTION`, which the
  platform deploy writes, is part of the id `runnerInstanceId` answers, and `startDeploy` and `startExport` refuse an
  instance that lies elsewhere. Unset, or `none` after the setting ended, `jurisdiction()` is never called: local runtimes do not implement it.
- **A database export job has no run** (`startExport`, `exportStatus`, `src/export-run.ts`): its container is keyed to the
  dump's id, its outcome lives in the Durable Object's storage, and Control asks for it. It has its own limit,
  `EXPORT_DEADLINE_MS`, and `exportCheck` ends a job whose container hung or was replaced.
- **Until the container answers `/run`, a start that gets no answer is retried once on a fresh stub** (`src/dispatch.ts`):
  a Durable Object call Cloudflare leaves unsettled would otherwise get `startRun` cancelled as hung and the run
  recovered as never dispatched. Each call before that answer is bounded by a timer. After the answer nothing is
  retried, and every call goes to the stub that answered. `RunnerContainer.deployFetch` answers a `/run` 409 once the
  dispatch is stored, so a retry never hands the job to a fresh or finished container.
- **A container of an older release than Control refuses the job** (`src/repeat.ts`). A platform upgrade replaces the
  containers gradually, so a run right after it can meet the earlier image, which would silently leave out what it does
  not know. That container refuses the job before anything runs; `RunnerContainer.deployFetch` then forgets the dispatch
  and the backstop and destroys the container, and `relayUntilAccepted` starts the run again every 30 s for 10 minutes,
  writing each refusal to the run's log. After that the run fails `untouched` with the reason. The bound stays below the
  15 minutes Cloudflare gives the queue consumer in which Control awaits the run. A Control that dies meanwhile finds
  the refusal through `recoverRun`. A newer container takes the job, since the runner deploys before Control.
- **Past the deadline the container is stopped before the failure is persisted** (`settleRun`'s `stop`): the gate's
  tombstone first (`containerFetch` boots a stopped container, and a live relay still polls it), then `destroy()` at
  once, not queued behind an effect a wedged container holds. A failed stop leaves the run unsettled, so the next tick
  stops it again. Each settlement read of the container is bounded (`src/bounded.ts`): `/logs` streams until the run
  is terminal, so a hung run's log is read as a snapshot.
- The Worker must stay separate from the control plane so self-deploys cannot reset active runs.
- Each account deployment builds the container from its pinned fabrika checkout. Never restore a
  repository-wide registry tag or an upstream image publisher.
- Keep a 20-minute active rollout grace so runner replacement does not interrupt normal deploys. The runner's own deploy
  defers its objects' code update as long (`RUNNER_ROLLOUT_GRACE_S`, passed as `codeUpdateDelay` by `bootstrap-runner.ts`
  and the installation's pair deploy), so a run in flight keeps its `RunnerContainer` on the code it started with.
- `RUN_LOGS` adopts the control plane's existing R2 bucket. The Worker binds no database.
- `src/index.ts` exports the `VozkaRunner` class as a type only.
- Deploy this Worker out of band. It cannot safely deploy itself through itself.
