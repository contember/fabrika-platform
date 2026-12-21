---
id: 0100
title: An application relays a streamed request outside its transaction
status: accepted
date: 2026-12-21
---

# 0100 — An application relays a streamed request outside its transaction

## Context

Some applications must stand in front of another HTTP API: a client that speaks that API (a CLI configured with a
base URL, an SDK) sends its requests to the application, the application checks each one and forwards it upstream
with a credential the client never holds. Such a request has an arbitrary method and path below a prefix, carries the
client's own bearer in `Authorization`, may carry a large body (a deploy upload of tens of MiB), and waits on the
upstream for seconds.

No application row form admits that today:

- an application row is `GET` or `POST` only, and method `*` is installation-only (ADR-0022);
- an anonymous row loses `Authorization`, except a webhook row with `authorization: 'forward'`, which is `POST` at
  `<path>/:bindingId`, JSON or a form, at most 48 MiB, and verified against a stored binding secret;
- every handler runs inside the invocation's transaction. On Cloudflare that transaction is the environment's one
  Durable Object's, which workerd resets after about 30 s (`CLOUDFLARE_MAX_HANDLER_MS`, ADR-0065), and which serves
  all of the application's traffic: a handler that waits on an upstream for seconds holds every other request's
  storage, and a 100 MiB body would sit in the one object's memory.

The work splits naturally: the long, large and networked part needs no data, and the part that needs data (who is the
caller, may it do this, record what it did) is short and needs no network.

## Decision

**A `relay` mount** (`app.relay(prefix, options)`) serves every request below `prefix` with a handler that runs
**outside any transaction**, and reaches the application's data only through **steps**: short, declared functions
that run inside a transaction of their own.

### The rows

- `app.relay` writes one row per declared method, id `<mount>.<method in lower case>`, kind `relay`, path
  `<prefix>/*`, source the mount. The methods are a non-empty subset of `GET`, `POST`, `PUT`, `PATCH` and `DELETE`;
  `PUT`, `PATCH` and `DELETE` exist on no other application row.
- A relay row is anonymous (no callers, no requirement, no token) and carries `authorization: 'forward'`: the proxy
  keeps the request's own `Authorization` for the application and never reads it, and still removes a value that
  carries a `px_` key (ADR-0022 rule 3, "A webhook's own `Authorization`"), with the same
  `X-Fabrika-Forward-Authorization` marker. Webhook and relay rows are the only ones that may carry the field.
- Its admission is `{ contentTypes: ['*/*'], maxBytes }`: any media type, a body of at most `maxBytes`. `*/*` is a
  content type only a relay row may name, and the only one it names; the proxy admits any media type on it.
- A browser cannot use a relay row across origins: a request whose `Origin` is not the entry's own is refused
  (`cross_origin`), whatever its media type, and a preflight finds no admitted origin. The row has no `crossOrigin`.
- The digest covers the kind, the methods, the path, the admission and `authorization`, as for every row.

### The handler

The relay's handler takes `{ request, ctx }` and answers a `Response`. `request` is the client's request: its method,
raw path and query, its headers without the proxy's hop headers and the proxy secret, and its body as a stream that
fails once it passes `maxBytes` (a declared `Content-Length` above it is a 413 before the handler runs). `ctx` holds
`run` (the steps), `signal` (the request's end or the relay's `timeoutMs`) and `requestId`. The global `fetch` reaches
only the relay's declared `egress`, as for any site. The handler gets no `ctx.db`, no `deps` and no stored files.

- **On Cloudflare** the application's Worker answers a request that selects a relay row itself, before the object, as
  it answers a static request (ADR-0065 §9): it plans the request over the bundled artifact, checks the proxy's
  `X-Fabrika-Endpoint` against the selected row, and runs the handler. The object never sees the relay's body.
- **On Bun** the serving process dispatches it like any request, after the proxy secret and the endpoint check, and
  lifts the connection's idle timeout to the relay's `timeoutMs` for that request.

### The steps

`steps: { <name>: app.step({ input, output, limits? }).handle(fn) }` declares each step with strict input and output
schemas. `ctx.run.<name>(input)` validates the input, runs the step and answers its validated output; a step that
refuses with a 4xx rejects `ctx.run` with that status, type and message, a step maintenance refuses with the 503
`unavailable` (left to propagate, the relay answers the maintenance 503 and nothing is reported), any other failure
with the fixed 500.

- A step runs in one invocation's transaction (commit on return, rollback on a throw), with `ctx.app(action)`,
  `ctx.db.app(action)`, `ctx.signal` and `ctx.requestId`, as a public procedure's handler has them. It makes no network
  call: its site declares no egress.
- **Authority:** the relay is a workload. Its site in `declared` is `<mount>.relay`, whose `actions` (required,
  non-empty) are what IAM signs for its key; it is a workload of the existing kind `public`, named `<mount>.relay`, so
  IAM's schema and Control's keys need no new kind (`contractWorkloads` already enumerates every `declared` entry with
  actions). Every step runs under that token; an action the token lacks is refused as for a public procedure.
- **On Cloudflare** `ctx.run` is a `POST` from the Worker to the environment's object with the proxy secret and
  `X-Fabrika-Relay-Step: <mount>.<step>`, carrying `{ input, requestId }` (the relay request's id, so the step's
  `ctx.requestId` is the relay's) and answered `{ result }` or the error envelope, each at most a procedure's largest
  body. The object rolls back a step whose output would not fit before it commits; an input that does not fit, or
  that JSON would not carry unchanged (`NaN`, an `undefined` field, a `Date`), is never sent. Either is the fixed 500,
  reported. On every runtime a step serializes its `{ result }` before it commits, as the wire carries it, and its
  parsed-back result must meet the output schema again; that parsed-back value is what `ctx.run` answers, so an output
  JSON would lose rolls back on Bun as on Cloudflare. Before it requests the commit, the runtime checks the step's
  cancellation and its deadline against the clock it has, not only its abort timer, which synchronous work can delay.
  **What a failed `ctx.run` means.** A step that fails, or whose deadline passed, before its commit is requested rolls
  back. Past that point the outcome can be unknown on every runtime: a database can commit and lose its
  acknowledgement, a commit requested just before the deadline can finish after it, and on Cloudflare the answer can
  be lost on the wire or the Worker can see a deadline pass that the object could not (a deployed Worker's clock
  advances only on I/O, so `timeoutMs` bounds a step's waits, not its synchronous CPU, which the platform's CPU limit
  bounds). `ctx.run` makes one dispatch attempt per call and never retries. A step that writes must therefore be safe
  to run again: key its write on something the caller repeats (an id in its input), as a webhook keys on its delivery. The
  Worker removes that header from
  every request it forwards, as it removes `X-Fabrika-Tick`, so only the Worker's own call carries it, and the object
  honours it only after the proxy secret. A step is admitted by the maintenance barrier as a write. **On Bun**
  `ctx.run` calls the step in process.
- **Maintenance differs by runtime.** On Bun the barrier admits the relay's handler as a read, so `closed` and
  `inspect` refuse the relay request before the handler runs. On Cloudflare the handler runs in the Worker, which has
  no barrier, in every mode; only its steps are refused. An author who must not reach the upstream while the
  environment is in maintenance runs a recording or authorizing step before the upstream side effect: a refused step
  rejects `ctx.run`, and the request ends before anything leaves.
- A step's `timeoutMs` is 10 s by default and at most 25 s (`CLOUDFLARE_MAX_HANDLER_MS`), on every runtime, so a
  contract that runs on Bun also runs on Cloudflare.

### Limits

`limits.maxBytes`: 10 MiB by default, at most 100 MiB. `limits.timeoutMs`: 60 s by default, at most 240 s. At least
one step and one action.

## Consequences

- An application can front another API, check every request with its own data and forward it with a credential it
  keeps, on both providers, without holding its environment's transaction while it waits or streams.
- The proxy still decides first and alone (ADR-0022): a relay row is one more anonymous row of the endpoint table,
  selected by the one planner. The relay handler's checks of its own bearer are the application's authorization, not
  an enforcement decision.
- A relay's handler cannot read a secret directly; a step reads it in the object and answers what the handler needs.
  A handler that forwards a credential receives it from a step, as a value, and must not log it.
- **Rollout:** this is an additive protocol change (ADR-0062). The `relay` kind, the methods `PUT`, `PATCH` and
  `DELETE`, the content type `*/*` and the `relay` mount are refused by an older platform's artifact reader and by an
  older proxy's strict manifest parser, so an application that declares a relay deploys only to an installation whose
  platform release knows it, and a Zerops namespace pinned to an older proxy source refuses the deploy until its proxy
  is current. No existing row, artifact or digest changes, and no installation file, variable or provider state does.
- Control's approval diff shows a relay mount with its methods, prefix, limits, egress, actions and steps.

## Alternatives considered

- **Run the relay in the environment's object without the invocation's transaction.** Smaller, but it breaks "one
  invocation, one transaction" for every reader of the dispatcher, and it puts long waits and large bodies into the one
  object that serves all of the application's traffic.
- **A standalone Worker outside the application**, calling the application for its data. Cheapest, but the relay then
  lives outside Fabrika's deploy, approval and audit, and only on Cloudflare.
- **An installation service.** It already has method `*` and `protocol` rows, but it would make one application's
  concern part of every installation.
- **A new workload kind `relay`.** Clearer in IAM's records, but a new `ptype` is a protocol change in the token, IAM,
  Control's keys and every parser of the window, for no difference in authority: a public procedure and a relay are
  both anonymous endpoints whose code runs as its own workload.
