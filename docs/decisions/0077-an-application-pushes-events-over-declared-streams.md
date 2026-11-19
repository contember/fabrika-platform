---
id: 0077
title: An application pushes events to the browser over declared streams
status: proposed
date: 2026-11-19
---

# 0077 — An application pushes events to the browser over declared streams

> **TLDR.** Add two declared stream forms, both plain HTTP answers in the Server-Sent Events format. The first is a
> **streamed answer**: a credentialed mutation whose output is a stream of events. It covers an AI assistant's
> token-by-token answer and runs under the caller's own capabilities. The second is a **subscription**: a `GET`
> endpoint bound to the one object, scope or principal its access form authorized, which receives the events that
> declared publishers send after their commit. It covers processing status and cache invalidation. Every connection is
> one request that the proxy plans and admits like any other, and nothing flows from the client to the server. That
> keeps ADR-0012's "no WebSocket upgrade" rule in force. The cheapest step that covers chat is the streamed answer
> (about 3 days). Processing status by polling adds about 0.5 days; by subscriptions, about 2.5 days.

## Context

The first application that moves onto the platform uses server push in four places:

1. **A conversation with an AI assistant.** A `POST` sends the user's message, and the answer streams back in the
   same request as `text/event-stream` frames (`delta`, then `done` or `error`). A WebSocket to a per-user Durable
   Object serves the same turn behind a feature flag. The assistant's tool calls act with the user's own access.
2. **Regenerating a project's AI summary.** A `POST` streams the new summary token by token, in the same shape as
   the chat answer, so the page renders it progressively instead of showing a spinner. It is the same form as use 1.
3. **Processing status.** Background work (a queue that prepares an item, a task an agent works on) tells the open
   tabs that an item is ready or that a task changed state. The "item ready" event, with its task and project ids, goes
   to every connected user, not only to the actor or the project's owners.
4. **Cache invalidation.** About a hundred mutation sites emit one of nine event kinds (`project.changed`,
   `task.changed`, `inbox.changed`, `chat.message`, …). Each event carries ids only. The client maps it to the queries
   it invalidates and refetches them. The audience is the actor alone, or the owners of a project or a company,
   resolved when the event is emitted. Delivery is best effort: a lost event costs staleness until the next refetch,
   never a wrong answer.

Today the application runs one global hibernating WebSocket hub (a Durable Object). It sends to the sockets of the
listed user ids, or to every socket, and ignores every client message.

The platform has no way to express any of these:

- [ADR-0012](0012-fabrika-app-runtime.md) §2: "There is no slot for middleware, raw routes, `authenticate`, a custom
  server or a WebSocket upgrade." The point of that rule is that the contract and the proxy's table describe the whole
  surface. A WebSocket breaks this twice. The proxy sees only the upgrade, and every later client message reaches the
  application as input that no endpoint planned, no requirement checked and no admission bounded.
- §11 caps a handler at 60 s. An answer is one JSON body, projected through the output schema after the handler
  returns, and the invocation's transaction commits only then.
- On Cloudflare an environment is one Durable Object, which runs every handler in its own thread
  ([ADR-0065](0065-an-application-on-cloudflare-runs-in-one-durable-object-per-environment.md)). A writing transaction
  blocks every other event, and one that runs longer than the platform's limit (measured: 40 s) resets the object. So
  a minute-long streamed answer cannot hold the invocation's transaction.
- The proxy re-mints a session's token once fewer than 30 s of its 300 s remain (`TOKEN_REFRESH_SKEW_SECONDS`,
  `DEFAULT_TOKEN_TTL_SECONDS` in `@fabrika/auth-core`). IAM's revocation therefore takes effect within 300 s. A
  connection that outlives its token would carry an authorization that IAM had already withdrawn.

What already streams: both proxies pass a response body through without buffering it. The Cloudflare proxy Worker
rewraps the answer as `new Response(answer.body, …)` (`withResponseHeaders` in `@fabrika/proxy-core`), and Caddy's
`reverse_proxy` flushes `text/event-stream` answers at once (Caddy's documented default, not yet covered by
`caddy.live.test.ts`).

## Decision

**We will add two declared stream forms to the contract, both answered as Server-Sent Events over an ordinary HTTP
request: a streamed answer for one caller's request, and a subscription that receives events which declared
publishers send after their commit. Nothing reaches the application from the client except the request that opened
the stream, and that request is planned, authorized and admitted like any other.**

```mermaid
sequenceDiagram
    participant B as Browser
    participant P as Proxy
    participant O as Environment (DO / Bun process)
    B->>P: GET /api/tasks.status?projectId=… (Accept: text/event-stream)
    P->>P: plan endpoint, caller, requirement, admission
    P->>O: request + X-Fabrika-Token (exp ≤ 300 s)
    O->>O: access form → Ref<project> → register (subscription, project, id)
    O-->>B: 200 text/event-stream … ": ping" every 20 s
    Note over O: a mutation commits, then ctx.publish('tasks.status', ref, event)
    O-->>B: event: changed  data: {"taskId":"…"}
    O-->>B: event: expire   retry: 1000–3000 (at token exp)
    B->>P: reconnect (re-authorized), client refetches what it shows
```

### 1. The streamed answer: a mutation whose output is a stream

```ts
send: r.mutation({
	input: z.strictObject({
		conversationId: z.string(),
		content: z.string().max(8000),
	}),
	output: stream(z.discriminatedUnion('type', [Delta, Done, Failed])),
	access: { action: 'chat.write', on: 'conversation', from: 'conversationId' },
	egress: ['https://api.example-llm.com'],
	limits: { streamSeconds: 180 },
}).handle(async ({ input, ctx, emit }) => {/* … */})
```

- Only a credentialed RPC mutation may declare one: `human` or `machine` callers, never public, link or export. The
  proxy and the framework run every step of ADR-0012 §5 before the handler starts, and the handler holds the caller's
  capabilities, so an assistant's tool calls stay within the caller's reach. A job would act with the application's
  reach instead (Alternatives).
- **The site has no invocation transaction.** It reads outside a transaction and writes only in
  `ctx.transaction((tx) => …)`, as a job does (ADR-0012 §7). Each transaction commits on its own, and its capability
  stays the request's. A mutation that streams is therefore not all-or-nothing. The approval shows it as "streams;
  writes in its own transactions".
- `emit(event)` projects the event through the declared schema, so an undeclared field is dropped as from an output.
  It writes one SSE frame and awaits the connection's buffer (the writer's `ready`), which gives the handler
  backpressure. After the client disconnects, `emit` returns at once and does nothing. The handler runs on to its end
  or its limit, so it still persists the full answer. `ctx.signal` aborts at the limit or on disconnect, for a handler
  that wants to stop its upstream call. `emit` inside `ctx.transaction` is refused: on a Durable Object the frame
  would be held until the commit (§5), so a handler emits between its transactions.
- The browser sends it with `fetch` and reads the body, because `EventSource` cannot send a `POST` body. The typed
  client yields the parsed events (`useStreamedMutation` in `@fabrika/app/react`).

### 2. The subscription: a declared endpoint bound to an authorized key

```ts
status: r.subscription({
	input: z.strictObject({ projectId: z.string() }),
	event: z.discriminatedUnion('type', [TaskChanged, ItemReady]),
	access: { action: 'tasks.read', in: 'project', from: 'projectId' },
})
```

- A subscription is served at `GET <mount>/<name>` with `Accept: text/event-stream`. Its input comes from the URL's
  flat parameters (§11 `GET` rules). It has no handler: the framework runs the access form, registers the connection
  under its **key** and delivers what publishers send to that key. **This is an exception to ADR-0012 §9's corollary,
  "every request that touches application data runs a handler"**, and §7 lists it. The case for it: the declaration
  bounds who receives which events, the delivery is platform work like scheduling or signature verification, and the
  request reads no application data beyond the access form's own resolution. What it delivers was written by a
  publisher's handler under that handler's own reach. A subscription with a handler (`.handle` filtering or reshaping
  each event) is the alternative, at the cost of an invocation per event and subscriber.
- **The key is what the access form authorized, never a string from the client:** `(subscription, dimension, value)`
  for `on` and `in`, `(subscription, 'app')` for the `app` form, and `(subscription, principal)` for the principal's
  own topic (`access: { member: true }, topic: 'principal'`). The `over` form is deferred. It needs a delivery check
  against the `Within` resolved at subscribe time.
- **No key reaches every signed-in member.** The application's "item ready" event goes to every connected user today,
  and with it the task and project ids of projects a user may not read. On the platform it moves to `in` the item's
  project, or to `app` for holders of a global grant. That narrows the audience, and the application's author decides
  which.
- **A publisher declares what it publishes:** `publishes: ['<subscription>']` on a mutation, a job or a webhook, in the
  ADR-0012 §7 table beside `kicks`. `ctx.publish('<subscription>', ref, event)` takes a `Ref` of the subscription's
  dimension. That is `ctx.target`, or `ctx.ref(<action>, <dimension>, id)` in a job, which checks an action the job
  holds. For the principal's topic it takes `ctx.principal` in a mutation, and a principal id in a job, which the approval
  shows as "publishes to a principal the job names". The event goes through the subscription's schema.
- **Delivery happens after the commit and at most once.** Inside a transaction `ctx.publish` only queues the event. The
  framework delivers it after the commit, as it sends a kick (ADR-0012 §12), and drops it on a rollback. On a Durable
  Object this also falls in with the output gate, which holds the object's writes until storage confirms. Events carry
  no delivery guarantee. Clients refetch what they show when they reconnect (§4), so a lost event costs staleness and
  nothing else.
- Publishers are not read-checked against each subscriber. Every subscriber of a key holds the subscription's action
  on that object, which the proxy and the access form checked. What a publisher can get wrong is the key it names,
  just as it can write a wrong owner column. The declared event schema bounds the damage. Ids and status enums are the
  recommended payload: the client then reads the data through its own authorized queries.

### 3. Limits

Every bound below lands in the artifact, and the approval shows its effective value (ADR-0012 §11).

| Bound                              | Value                                                                                                                                                              |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Subscription duration              | until the token's `exp` (30–300 s after connect): then `event: expire` and `retry:` 1–3 s with jitter, and the client reconnects through the proxy (re-authorized) |
| Streamed answer duration           | `limits.streamSeconds`, 120 s by default, at most 300 s                                                                                                            |
| Event size                         | 16 KiB encoded, refused at `emit` / `publish`                                                                                                                      |
| Streamed answer total              | 4 MiB                                                                                                                                                              |
| Open streams per environment       | 1000 by default, until measured on a live object (Consequences); over it, `503` with `Retry-After`                                                                 |
| Open streams per principal per env | 16 (tabs and devices); over it, the oldest is closed                                                                                                               |
| Buffer per subscription connection | 32 KiB; on overflow the connection gets `event: reset` and closes, so a slow reader is cut off and memory never grows without bound                                |
| Heartbeat                          | an SSE comment every 20 s, below the idle timeouts of intermediaries                                                                                               |
| Subscribe rate                     | the procedure's `admission.rate.perCaller`, when declared                                                                                                          |

A publisher never waits for a subscriber. A streamed answer waits for its one connection's buffer.

### 4. Auth and isolation, in code

- **The proxy is still the only enforcement point** ([ADR-0022](0022-the-proxy-is-the-only-enforcement-point.md)).
  A stream is one endpoint row. The proxy plans it, checks the caller kind and the requirement, and admits it as it
  does any other row. A session stream must also carry `Sec-Fetch-Site: same-origin`, even on `GET`, so that another
  site cannot open streams under a visitor's session. The row has its own answer treatment:
  `Content-Type: text/event-stream`, `Cache-Control: no-store, no-transform` and no `Content-Length`, and only for
  this row.
- **The framework authorizes once, at connect** (ADR-0012 §5 steps 1–6). The subscription then lives no longer than
  the token that authorized it. The streamed answer runs within its own limit (300 s at most), the bound a running
  handler already has against revocation, at a longer ceiling. Revocation therefore takes effect within IAM's 300 s,
  as for every token. The application this draft serves today re-checks membership at every emit. That is stronger,
  and the price is an IAM-independent membership read per event, which the platform does not pay.
- **Isolation between environments and applications** is structural. The registry lives in the environment's own
  object or process, so no key, registry or delivery path crosses an environment, and a key names the subscription
  that owns it.
- **Client reconnect is the recovery path.** On every (re)open, the client hook invalidates the queries the view
  shows. This covers events lost at token expiry, a deploy that restarts the object, a reset after a long
  transaction, and a `reset` for overflow.

### 5. How it runs on Cloudflare

- The connection goes through the proxy Worker, then the application Worker (service binding), then the environment's
  Durable Object (`stub.fetch`). The object answers at once with a `ReadableStream` body and keeps the writer in its
  registry. The two Workers only pass the body through. They bill CPU time, and an idle stream uses almost none.
- **No hibernation.** An object can hibernate only through the WebSocket Hibernation API. An open HTTP streaming
  answer keeps the object in memory and billable. Worst case: one environment with a tab always open keeps its object
  awake around the clock. That is 0.128 GB × 2,592,000 s ≈ 332,000 GB-s a month, about $4.15 at the list price of
  $12.50 per million GB-s, **per environment**. The 400,000 GB-s that Workers Paid includes are **per account**,
  shared by every environment and every other Durable Object on it, so they cover at most one such environment.
  During working hours an environment in use is awake anyway.
- **Requests.** Every stream's open and each reconnect (every ≤ 300 s, about 12 an hour) is a Durable Object request
  and a Workers request. 1000 streams around the clock make 1000 × 12 × 720 ≈ 8.64 M a month. On the Durable Object
  meter that is 7.64 M above the 1 M included, × $0.15 per million ≈ $1.15 a month. On the Workers meter it is within
  the 10 M included, if nothing else uses them, and $0.30 per further million. Events on an open stream are not
  requests. These figures come from list prices, not a bill. The first live run measures them (Consequences).
- **Unverified: streams may stall during every writing transaction.** ADR-0065 §2 records that while a transaction's
  callback runs, the object's outgoing I/O started outside it is not sent until the transaction ends. If a frame
  written to an open streaming answer counts as such I/O, every stream of the environment, token streams included,
  pauses for the length of each writing mutation. On the paved road that is milliseconds. A handler that holds its
  transaction for seconds would freeze every open stream for those seconds, and a transaction reset would drop them.
  The live run measures the delay of a heartbeat across a deliberate 5 s writing transaction. If the stall is real and
  matters, the remedy is to keep handlers' transactions short, which ADR-0065 already asks; a stream cannot avoid it
  while it lives in the object that owns the database.
- **One thread.** Fan-out and frame writes run on the object's thread, inside the budget of about a thousand small
  requests a second (ADR-0065). A token stream goes to one connection; a subscription event goes to the connections
  of one key.
- Every deploy of the application Worker restarts the object and drops every stream, and so does a reset. Clients
  reconnect within the `retry` window and refetch.
- No new binding, Durable Object class or migration. The registry is memory in the object that already exists.

### 6. How it runs on Bun (Zerops, local)

- `Bun.serve` answers with a `ReadableStream`; Caddy forwards it unbuffered, behind `forward_auth` on the request
  only.
- With one serving process the registry is that process's memory, as on Cloudflare. With several containers a publish
  in one does not reach a subscriber in another. Step 3 adds a bus, a framework table `fabrika_events` that each
  process polls every second (one indexed read per process, whatever the number of subscribers). Until then the Zerops
  provider refuses a contract that declares a subscription on a service with `maxContainers` above 1. A streamed
  answer needs no bus.

### 7. What changes in ADR-0012 and ADR-0022 when this is accepted

ADR-0012 is rewritten in place, not superseded:

- §2: "There is no slot for middleware, raw routes, `authenticate`, a custom server or a WebSocket upgrade. Server
  push is a declared stream (§17), answered over the same request the proxy admitted."
- §7 table: a `publishes: ['<subscription>']` row (mutation, job, webhook → `ctx.publish`).
- §9 corollary: "every request that touches application data runs a handler" gains its one exception, a
  subscription, which runs only its access form and delivers what publishers' handlers sent (§2). "The framework
  serves on its own only what the platform owns" adds "the delivery of published events to authorized
  subscriptions".
- §9 table: "What it carries" gains "a stream of events and its schema".
- §11: `limits.streamSeconds` beside `timeoutMs`, and the stream bounds of §3 above.
- A new §17 holds §1–§4 of this draft. This ADR then merges into ADR-0012 and is deleted, as `docs/CLAUDE.md`
  requires of two ADRs that decide one question.

ADR-0022 gains the stream row's answer treatment and the same-origin rule on `GET` for session streams. ADR-0065 gains
§5 above as a consequence.

### 8. The cheapest version first

| Step | Covers                                     | Scope                                                                                                                                                                                                                                                                                                                             | Days  |
| ---- | ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| 1    | chat and the streamed summary              | `stream()` output on a credentialed mutation: kit, artifact, reader, digest, approval (0.5); runtime: SSE answer, job-like transactions, `emit`, limits, heartbeat (1); proxy row on both proxies + Caddy live test (0.5); typed client + `useStreamedMutation` (0.5); checker, generated deny cases, skill, migration note (0.5) | 3     |
| 1a   | processing status, by polling              | `useQuery(…, { refetchEveryMs })`, paused while the tab is hidden                                                                                                                                                                                                                                                                 | 0.5   |
| 2    | processing status and invalidation, pushed | `r.subscription`, `publishes`, `ctx.publish`, registry, post-commit delivery on both engines, token-expiry close, limits, `useSubscription` with refetch on reconnect                                                                                                                                                             | 2.5   |
| —    | live verification on Cloudflare            | streams through both Workers and the object, measured connections per object and the billed duration over a day                                                                                                                                                                                                                   | 0.5   |
| 3    | Zerops with several containers             | the `fabrika_events` bus                                                                                                                                                                                                                                                                                                          | 1.5–2 |

**Recommended:** step 1 + 1a + live verification (about 4 days) covers chat with a token stream and processing status
at a polling interval of a few seconds. Step 2 (2.5 days) follows once invalidation latency or request volume matters.
Step 3 waits for a Zerops application that needs it. The live verification depends on the live Cloudflare account of
backlog 213.

**What could be dropped:**

- The principal's topic. The application models per-user data as a per-user scope and subscribes with `in`.
- Machine callers on streams (a CLI). Human only at first.
- The per-principal cap. The per-environment cap alone bounds memory.
- A replay buffer, which is already left out. A ring of recent events per object, served on `Last-Event-ID`, would
  spare the refetch on reconnect (about 0.5 day). Refetch on reconnect is simpler and always correct.
- Step 3, as long as Zerops applications run one container or use polling.

### 9. The polling alternative

The platform adds only step 1a (0.5 day; or nothing, with an interval around `refetch()` in the application). The
application replaces its invalidation hub with polling: a cheap "changed since" query per view or per scope, for about
1–2 days of the application's own work.

- **Latency:** half the interval on average, 2.5 s at 5 s.
- **Requests:** 20 people with one tab, one poll every 5 s for an 8-hour day over 22 days ≈ 2.5 M requests a month,
  within the 10 M that Workers Paid includes, or about $0.30 per further million. A poll keeps the object awake as an
  open stream does, so at this size neither transport costs more than a few dollars a month.
- **Chat cannot stream tokens by polling.** The answer appears whole when it is done (5–30 s), or the handler writes
  the partial answer into a row that the client polls every second: a storage write per chunk, with a jerky display.
  Streamed answers are the part polling cannot replace. Invalidation and status are the parts it replaces at the cost
  of latency.

## Consequences

- An application can push server→client events without a raw route or a WebSocket. Every stream is a contract row
  the proxy plans, the approval shows and the generated tests deny. A new stream, its event schema and every
  `publishes` site widen access (ADR-0050 §3).
- A streamed mutation gives up the all-or-nothing invocation transaction. That is the price of not blocking the
  object for a minute; its author writes in short fenced transactions, as in a job.
- A subscriber learns of a change within the delivery latency. It learns of a revocation within 300 s, the same bound
  as every token.
- A Cloudflare environment with an open tab never hibernates. Its cost is bounded by one object awake around the
  clock, about $4.15 a month per environment at list price (the included GB-s are per account), plus about $1.15 a
  month of Durable Object requests at 1000 streams.
- The first live run measures: how many streams one object holds within 128 MB, the CPU per fan-out of 1000
  connections, the billed duration and requests with streams open, the stall of open streams during a writing transaction, the intermediaries' idle timeouts (the Cloudflare edge, the
  Zerops balancer), and that a Caddy 2.10.2 `reverse_proxy` flushes `text/event-stream` behind `forward_auth`. The
  1000-stream default stands until then.
- **Protocol** ([ADR-0062](0062-a-platform-release-serves-older-framework-releases.md)): the change is additive, a new
  row kind and a new answer treatment. A platform release without it refuses a contract that declares a stream: its
  reader does not know the kind and fails closed. Older framework releases are unaffected.
- **Rollout path of an existing installation.** No generated installation file, environment variable or provider
  resource changes in steps 1–2. The Cloudflare proxy Worker learns the row from the platform's own release, as
  ADR-0012 records for `authorization: 'forward'`. A Zerops namespace pinned to an older proxy source refuses a
  contract with a stream until its proxy is upgraded. Step 3 adds `fabrika_events` to the framework migration bundle
  `fabrika`, which an existing environment applies at its next boot.

## Alternatives considered

- **WebSocket, through the proxy.** It hibernates on Cloudflare, so an idle connection costs almost nothing, and it
  carries messages both ways. Rejected: after the upgrade, every client message is input that no endpoint row
  describes. Either the framework adds a second dispatch, with its own requirement and admission checks, or the proxy
  stops being the only enforcement point for that traffic. Neither use needs client→server messages: a client acts
  through ordinary procedures. **A one-way WebSocket for subscriptions only** (the server refuses every client frame)
  stays open as a cost optimization if the measured duration bill matters. The subscription declaration names no
  transport, so it could switch without a contract change.
- **The chat answer from a job that publishes deltas to a subscription.** One primitive instead of two, the answer
  survives a closed tab, and every tab sees it. Rejected for chat: a job holds the application's workload reach, not
  the caller's. An assistant's tool calls would then reach every user's data, and a prompt injection would turn that
  into a leak. The streamed answer keeps the caller's capabilities. A job that publishes stays the road for
  background processing.
- **A streamed answer inside the invocation transaction.** Keeps all-or-nothing. Rejected: on a Durable Object a
  minute-long writing transaction blocks every other request and resets the object past 40 s.
- **Long polling.** A query held until an event or 25 s: the same auth as a query, and the simplest client. Rejected
  as the main form: one request per event, and it cannot stream tokens. It would also keep the object awake.
- **Plain polling only** (§9). It covers status and invalidation for 0.5 day, but it cannot stream an assistant's
  answer.
- **Topics named by the client** (`subscribe('project:123')`) and authorized per event. Rejected: the platform would
  need an authorization check per event and subscriber, and a topic string is the kind of identifier-from-the-request
  that ADR-0012 removes. The key comes from the access form.
- **A separate hub Durable Object**, as the application runs today. Rejected: one more class, binding and migration
  per application, and an RPC per publish. The environment's object already holds every connection's process.
- **WebTransport.** Not served by Workers.
- **A durable event log with replay for every subscriber.** It would guarantee delivery that no use needs: each event
  is a hint to refetch, and refetching on reconnect already restores a correct view.

## Open questions

1. Chat: the streamed answer under the caller's capabilities (recommended), or a job that publishes deltas, which
   survives a closed tab but runs with the application's reach?
2. Processing status first by polling (0.5 day) or by subscriptions (2.5 days)?
3. Is step 3 (Zerops with several containers) needed for anything planned, or does it wait?
