---
id: 0105
title: An open page learns of a change over a live connection
status: proposed
date: 2026-12-24
---

# 0105 — An open page learns of a change over a live connection

## Context

An open page shows what a query answered when it was loaded. Nothing tells it that somebody changed that since, so an
application either polls or shows stale data. Polling every visible query of every open page is slow for the reader and
costs a database read whether anything changed or not.

The browser has one way for a server to speak first that every platform we run on can carry: a WebSocket. Until now the
platform had no place for one (ADR-0012), for three reasons, and each is a decision here:

- **The proxy decides requests, and a connection outlives its request.** Everything ADR-0022 promises about a session
  that ends, a role that is taken away or a person who is disabled rests on the next request being decided again. An
  open connection has no next request.
- **A handshake has no protection of its own.** A browser sends it from any page, with the cookies of the host it goes
  to. CORS does not apply and no preflight asks.
- **Something has to hold the connections**, for days, and still cost nothing while nobody does anything.

## Decision

**A contract opts in with `realtime: true`.** The page then holds one connection to the application, over which the
server says only _that_ something changed, by topic. The page reads the change through its ordinary endpoints, so the
proxy stays the one place that decides what it sees. The connection carries no row, no field and no name of a table.

### The rows

A contract that declares it gets two framework rows under the reserved prefix `/__fabrika/live`:

| Row                          | Kind       | Callers                       | What it does           |
| ---------------------------- | ---------- | ----------------------------- | ---------------------- |
| `GET /__fabrika/live/socket` | `live`     | `human`, requirement `member` | becomes the connection |
| `POST /__fabrika/live/renew` | `mutation` | `human`, requirement `member` | extends the connection |

`live` is a new endpoint kind with exactly one form: that method, that path, those callers, no body, no other origin. The
manifest parser refuses any other. A visitor of a share link, a service, an agent and an anonymous page hold no
connection. Neither does a key, a person's own or a service's (401, and IAM is not asked): a connection follows a
browser session and ends with it.

### What the proxy checks

In this order, before any credential is read:

1. An `Upgrade` on any row but the `live` one is a 400 (`upgrade_not_allowed`), whatever protocol it names, on an
   installation entry and at every address the proxy answers itself too (sign-in, sign-out, account switch, OAuth
   metadata). HTTP would allow ignoring it, but a backend that took one up (`h2c`) would answer the rest of the
   connection without the proxy seeing it, and a handshake to the sign-out would sign the person out.
2. The `live` row without an upgrade to `websocket` is a 426.
3. `Origin` must be present and equal the application's own origin, scheme and port included. Otherwise the answer is a
   403. This is the only thing that keeps another site's page from opening a connection as the person reading it.

Then both rows are decided **as every other request is**: the session, the token from the cache while the revocation feed
vouches for it (ADR-0022), the caller kind, the requirement, and for the renewal the origin and the content type of any
mutation. Nothing about the decision knows that a connection hangs on it. The one difference is in the answer: a missing
or ended session is a 401 and never a redirect, because no navigation asks there.

The answer is a `101`, which both compositions broke. `withResponseHeaders` copies an answer to replace its headers, and
a copy of a `101` without its socket is no valid response; the copy now carries it. Caddy strips every 1xx answer of its
headers so that an early hint cannot smuggle the application's own, and a `101` is a 1xx whose headers are the handshake;
the `live` row gets a route of its own that keeps them. A `101` of any other row still loses them.

`connect-src 'self'` covers `wss:` of the same host in every browser the proxy admits a session's request from: WebKit
learned it before it learned `Sec-Fetch-Site`, without which the proxy refuses every write of a session. A browser that
blocks the connection anyway falls back to polling, like any other failed connection.

### How long a connection lives

**A connection has no life of its own. It lives on renewals, and a renewal is a request.** The hub closes a connection
40 s after the last decision that admitted it, however late that decision reached the hub, and at the latest when the
token it was admitted with ends. The proxy says when it decided, in `X-Fabrika-Decided-At` on these two rows, because the
application sees only when the request arrived. An older decision that arrives after a newer one changes nothing. Before
that the hub asks the page to renew, the page sends `POST /__fabrika/live/renew`, and the proxy decides that request as
it decides any other. So the end of a session, a disabled person, a lost role and a narrowed grant reach a connection by
the same path and the same code as they reach a click.

- **It ends within 70 s of the end of the session**: at most 30 s until the proxy stops serving the cached token
  (ADR-0022), and at most 40 s of the last renewal. A grant or a role that was only narrowed reaches it with the token,
  within 300 s, as it reaches a request.
- **A connection past its end is told nothing**, although the wake-up that closes it may come late. The hub handles each
  message (a frame, a change, a renewal, a wake-up) at one time, the one it began at, and judges every end by it. So what
  goes out after the end of a connection or a grant is at most that something changed, from a message whose handling
  began before that end, and never content. A close is not judged by time: once a connection is closed, no frame follows,
  also none of the message that is being handled.
- **The hub keeps the clock, not the page.** It asks 15 to 20 s before the end, and again every 5 s until the renewal
  came. A page in the background answers a frame at once, while a timer of its own would run once a minute there. A proxy
  that does not answer for ten seconds costs nothing but two more frames.
- **The moment is random**, for each renewal anew. Pages that a deploy brought back in the same second part again.
- `renew` extends only the connection it names and only for its own person. Two tabs are two connections. Any other id is
  a 404, whether it exists or not, and so is one that is over. A container that does not hold the connection asks the
  others, and answers 503 when none says yes: it cannot tell a no from an answer that is late, and the hub asks the page
  again anyway.
- **An application's own rule for its people** (ADR-0079) is asked with every handshake and every renewal. Whom it
  refuses loses every connection they hold.

**An application ends them at once with `ctx.live.close(person)`**, for access it took away itself: from a mutation, a
webhook or a job's transaction, with `{ connection }` for one of them only. The hub is told after the commit, so a
rollback ends nothing. The page drops what it shows and asks the proxy again. The hub does not know a connection's
session, although a person's token may name it ([ADR-0104](0104-an-endpoint-may-need-a-live-browser-session.md)). So a
connection's id, which its page knows, is the finest thing an application can name.

The hub never sends content, so the most that leaks in those 70 s is that something changed.

### Which came first, the handshake or the end

The handshake and the end come over different paths, either may be late, and an end may be told twice. So the order in
which they arrive decides nothing. Each carries the time of its decision, and the hub compares those:

- **The end's time is taken after the commit** of the transaction that took the access away. The transaction's own time
  is when it began, and a handshake decided while it ran was decided on what it was still taking away. The hub takes that
  time as it is told, also when it is later than its own: cut to the moment it arrives, the same end told twice would be
  two.
- **The handshake's time is from before the proxy looked at the session and the permissions**
  (`X-Fabrika-Decided-At`), not from after.
- An end closes every connection of the person whose handshake is not later than it, and refuses such a handshake that
  arrives after it. A later one stays, however late or often the end is told. A renewal does not count as later: the
  connection still holds what it was granted before. For the same reason a grant read before the end covers nothing.
- A process in memory cannot know whom others ended before it started, or while it did not hear them. It takes no
  handshake from before that. A Durable Object keeps the ends in its storage.

**Two machines tell the two times, so up to 5 s after the end count as before it** (`LIVE_LIMITS.clocksMs`). The
database cannot tell both: the proxy has no access to it, and on Cloudflare the proxy is a Worker beside the
application's. A margin is simpler than a clock of our own, and it errs to one side only. A connection ended without need
opens again and the proxy decides it anew; one left open would be of a person without access. Its price is that somebody
who is let in again, and every page of a process that just started, gets a connection only after those 5 s, and after
the difference of the clocks. The same margin says which changes a query may have missed, and it covers the clock of a
Worker, which stands still while the Worker computes.

**Two bounds hold whatever the clocks say:**

- **A connection ends 40 s after the last new decision about its person reached the hub, and never outlives the token of
  that decision.** Both are measured by the hub's own clock. A renewal that is no later than the one the connection lives
  on, because it is told twice or was overtaken, adds nothing. So a proxy whose clock is an hour ahead holds nothing open.
- **An end told by a clock that is too far behind misses the connection, and the next renewal ends it**, within the 70 s
  above, when the proxy or the application's own rule for its people refuses the person. Of an access that neither of
  them knows of, the connection keeps what it was granted until the grant ends. What the page then reads is still decided
  by the endpoint.

An end told by a clock that is an hour ahead keeps its person without a connection for that hour, and their pages refresh
by the clock. Nobody loses anything by it, but nobody would know why either. So whoever takes in a time says it in the
log when it is more than 30 s from its own (`live_clocks_apart`), at most once a minute: the hub for an end, the
application's runtime for the proxy.

### What it costs

For 30 people with the application open 10 hours a day, on Cloudflare's paid plan and its public prices of December 2026,
in 30 days:

| What                                                                      | How much                                     | At the price, before what the plan includes |
| ------------------------------------------------------------------------- | -------------------------------------------- | ------------------------------------------- |
| Renewals: one Worker request each                                         | 1.44 million (160 an hour per connection)    | $0.43                                       |
| Requests to objects: the hub, the application's own (on SQLite), an alarm | 3.5 million                                  | $0.53                                       |
| Reads by the clock, until answers carry grants: one request each          | 2.16 million for each query a page shows     | $0.65                                       |
| Rows written by `setAlarm`                                                | 0.6 million                                  | $0.60, all of it included (50 million)      |
| Duration of the hub                                                       | a few milliseconds a call, under 10 000 GB-s | $0.13, all of it included (400 000 GB-s)    |

Thirty connections share most of their alarms: 68 an hour for each of them, counted by a test, where one connection
alone needs 320. Beyond the plan that is about half a dollar a month. An object with hibernating sockets that waits for
its next alarm is not billed for duration, whether it has left memory yet or not, so the short period keeps nothing awake
that costs anything. Even if it did, 10 hours a day at 128 MB are 138 000 GB-s, still within the plan. Nobody connected
means no alarm.

What the hub remembers is rows in its object: a change writes 8 of them and reads 11, however many pages listen. A query
that is subscribed reads the changes since it was read, about 30 rows for ten of them, and one subscription frame reads
them once for all its grants. The most it can read is the whole log, 20 000 rows for 100 grants over 10 000 changes, in
15 ms on local workerd. The plan includes 50 million rows written a month and 25 billion read.

**It is meant for some hundred open pages that show the same thing.** Every page that shows what changed reads it again
within 100 ms, and once a second while the changes go on: a hundred pages are a hundred requests in that time, a thousand
are a thousand a second for as long as somebody writes. A read that got no answer is left to the clock of 15 s, so a server
that has too much to do gets no more of it from the changes. For more pages than that the reads would have to be spread
over a longer time, which nothing does yet.

IAM writes nothing for a connection, and answers one mint per session every 4.5 minutes, as for any page that is
being used. An application with a rule for its people reads their row with each renewal.

### Who is external

What an open connection gives away differs from what a request gives away: that something changed is itself news, about a
company the reader may never have heard of. The rules for outside people are therefore stricter, and the application
has to know who they are.

A person's token carries `aff`, their affiliation in IAM (ADR-0051). `isExternalPerson` is the one function that reads
it, and **a missing claim counts as external**. IAM leaves it out in one case of its own: a token so large that the claim
would push it over its bound, or into another layout, is signed as it was before the claim existed. The name of a
connection gives way before it, so a connection never says less of the person than their requests do. The person decides,
never the host or the mount they came through. A renewal reads it again; if it changed, every subscription of the connection ends and the page loads anew.

### The hub

The connections of an environment end in one place, the hub: one module that knows no provider, given sockets, a store
and a clock by an adapter.

- **On Cloudflare** it is a Durable Object of its own, one per environment, with hibernating sockets, so an open
  connection costs nothing while nothing happens. Pings are answered without waking it. Its class (`FabrikaLiveObject`)
  and binding are created for every application from the gate release on (`LIVE_SINCE`, a `releaseFrom` gate), as the
  private service's are (ADR-0097), because a conditional migration would renumber the ones after it. An object nobody
  calls is never created. The object of a SQLite application is not involved: it admits the handshake and its Worker
  opens the socket at the hub, so a connection never keeps the object with the data awake. The hub answers only a call
  with the environment's hop secret, which its own Worker holds. It lies in the environment's data jurisdiction, as the
  application's other objects do (ADR-0113), because it keeps who was connected and when. Sockets survive a deploy here,
  so an object that starts with another release than it last ran as sends its pages to connect again: only a new
  connection tells a page the release. On Bun the process ends with the deploy, which does the same.
- **On Bun** it runs in the serving process. Containers of one application tell each other of a change, a renewal and a
  removed person with `pg_notify`; an application on SQLite has one process and tells nobody. Any role that may connect
  to the database can listen and send there, so every message is sealed with the environment's key. The line takes two of
  the connections the application may open, one to listen and one to send, and leaves it at least the two a job needs
  (ADR-0043). A deploy sizes the application's own database for that. Where a shared database has no four connections for
  each process there is no hub, and pages refresh by the clock.
- **The line of a process has one database client for as long as the process runs.** After a lost connection the client
  connects and listens again by itself (`Bun.SQL`, probed on PostgreSQL 18: a terminated backend, a restarted server, an
  outage of 15 s). What was said meanwhile is lost, so the process then starts its log anew, and its pages come back and
  read their queries again. Each process sends itself a beat every 15 s. One that does not hear it takes no connection
  until it does, because its pages would wait for news that cannot come. A pooler in transaction mode, which answers
  `LISTEN` and delivers nothing, ends there too.
- Only a client whose server fell silent is given up, after 60 s without a beat or 10 s without an answer to a message,
  because it notices no such thing itself. The next one opens once the old one is known to be closed. While that is not
  known the process has no line, says so in the log (`live_line_stuck`) and serves no live connection: it never holds
  more than its two.
- A process that stops sends its pages away first, and leaves the line when its last request is answered.
- **A person holds at most 20 connections in one hub**; one more closes the one the proxy admitted first, which of two
  that open together need not be the one that arrived first. It bounds what one person costs a
  process, so where several containers share an environment each counts its own.
- **In `fabrika app dev`** it runs in the development server, behind the same decision of the proxy, with a key of its
  own that lives as long as the server.
- **On AWS, Azure and Google Cloud** there is no hub. A contract with `realtime` deploys there, and its pages refresh
  visible queries every 15 s.

**What a page may hear about is a grant** the application signed while it answered a query of that person: whose it is,
which topics, and until when. The hub checks the signature and the person, and needs no database for it. The keys are
the environment's own: Control keeps 32 random bytes in its vault and hands them over as `FABRIKA_LIVE_KEYS`, for a
contract that declares `realtime`, and only where the provider says that it runs a hub. Topics are HMACs under the same
key, so neither the page nor the hub learns the name of a table or an id.

The hub tells a page of a change once. When a query is subscribed, its grant says when it was read, and the hub sends at
once what changed since then, except what a grant the connection still holds told it already. So a page that reads a
query again because of a change is not sent back to read it once more. One frame brings up to 100 grants and costs one
look at the history, back to the oldest of them.

A page that lost its connection comes back with the id of the last change it saw and the grants the lost connection had
taken, and the hub sends what it missed: it keeps the last 10 000 changes with at most 100 000 topics, for at most 10
minutes. When it cannot tell, it says so and the page loads its visible queries again.

**What a page learns does not depend on changes it may not see.** Every frame with an id carries it encrypted anew, so a
page cannot tell whether two of them name the same change, which would say that nobody did anything in between. Whether
the hub still knows what a page missed is decided by how long it was away, never by what happened meanwhile. One thing
remains: more than 10 000 changes or 100 000 topics within 10 minutes, whoever's they were, also end in reading again. A
person from outside is the exception: they are not told that the hub forgot
([ADR-0106](0106-a-change-is-told-only-to-whoever-reads-all-of-it.md)). An external person gets no id at all, and their
page reads everything again when it comes back.

### When there is no connection

`__fabrika-config.json` of a signed-in person's page says which to expect, `live: 'socket'` or `live: 'poll'`, by
whether the environment has the keys. A public page is told nothing, since its visitor may open no connection.

A page that cannot connect refreshes its visible queries every 15 s and when its window comes back, and keeps trying. A
blocked WebSocket, a provider without a hub and an older platform all end there. An application is never wrong without
the connection, only slower.

**A connected page keeps the same 15 s clock for what no grant covers**, since nothing else tells it of such a change
([ADR-0106](0106-a-change-is-told-only-to-whoever-reads-all-of-it.md)). The connection also brings it the end of an access
within the 70 s above, and the news that another release is deployed; a page that has none does not learn of a release.
That clock is what costs most: 240 requests an hour for each query that no grant covers, or for every query of a page
without a connection, while somebody looks at it, whether anything changed or not. A page whose contract has no `realtime`
reads nothing by it. All it does more than before is to ask again for its browser config when that read failed.

**A page that learns that its access ended drops everything it read**, also what no view shows, and asks again for what
a view does. It learns that from a refused renewal, from a renewal of a connection that is no longer its own, as after
another person signed in, and from the hub's `removed`, after which it waits out the margin of the clocks before it
connects again. Nobody renews anything for a page without a connection, so it asks for the caller document: once it has
one again, before each round of the clock until then, and when its person comes back to it. That is one small request
more every 15 s for a page that polls. Refused as `removed` again, without a connection between, as when the clocks
differ by more than that margin, it reads and waits longer each time: emptied each time, it would show nothing for as
long as they differ. A request without an answer is none of these: a page keeps what it shows through a network that
fails, and beside a refusal that says nothing of the person, as of an input that a new release takes no more. Only a
refusal of the person, or a row that is gone, takes away what a query showed. A person who has more than 20 pages open
keeps the ones they look at: a page whose place was taken comes back for it when it is looked at.

**A call that a person started still tells them how it ended**, also when it took their own access away: the hub closes
their connection before the answer is there. The hooks hold the outcome until the caller document answers whose the page is, and while it does not answer the outcome
waits with it. The same person gets it whole; where the document names nobody, as after their last access ended, `mutate`
and `onSuccess` get it and the page shows nothing of it. Another person gets nothing of it, and neither does anybody where
no document had named the person when the call began: nobody can tell then whether it is still them.

**An application whose page keeps what it read in a store of its own starts the same connection** with `connectLive` of
`@fabrika/app/client`, and says how that store reads again and how it drops everything. When either happens is not its to
decide. `FabrikaProvider` does the same for the queries of the hooks.

## Consequences

- **An application may show what others change without a refresh button**, and without a second permission system: the
  connection says when to ask, the endpoint still decides what is answered.
- **ADR-0022 keeps its promise for connections**, because one place decides both: 300 s for a narrowed grant, and 70 s
  for a session that ended, where a request takes up to 30 s.
- **The proxy may close connections whenever it is replaced.** A Caddy that loads a new config or is redeployed drops them
  all, and an object whose code is replaced at once does too. Pages come back within a few seconds, spread at random, and
  catch up.
- **One more thing an application must not do:** put what a reader may not know into a topic. The framework names topics;
  an application cannot.

**Rollout.** Every step is additive.

1. IAM first: it starts to write `aff`. It keeps nothing about connections and has no migration. A verifier that predates
   the claim ignores it. An application in front of an older IAM sees a missing claim, and treats everybody as external.
   Nothing refuses such a deploy, because nobody learns more than they may and nothing is lost: a page gets no cursor, so
   it reads its visible queries again after every lost connection, and once more when a newer IAM says who is not
   external.
2. The proxy: a `live` row is refused by an older proxy's strict parser, as every new form is, so Control refuses such a
   deploy to a Zerops namespace pinned to an older proxy source and names the re-pin (ADR-0022). On Cloudflare the proxy
   Worker is deployed with the application.
3. Then the application. A contract without `realtime` compiles to the artifact and the digest it had, and its proxy
   configuration does not change. One with it needs a Control of this release, which keeps the keys of its grants
   (`app_env_live_keys`, one additive migration). An older Control reads no `realtime` and refuses the contract, as it
   refuses every form it does not know.

No variable, no generated installation file and no provider state changes with the first two.

**On Cloudflare the gate release is a one-way door for every application that deploys it**, with `realtime` or without,
as the services' one was: `v0003` creates `FabrikaLiveObject`, which an older generated entry does not export, and
Cloudflare refuses a script that drops a class. The deployer refuses such a pin before any upload and names the release
it needs. Rolling back within the releases that have the class is not affected.

## Alternatives considered

- **Server-Sent Events.** One direction is all a change needs, and it is ordinary HTTP. But a Durable Object cannot
  hibernate behind an open response, so every open page would keep an object awake and billed, and HTTP/1.1 allows a
  browser six connections to a host, which a person with seven tabs would run out of.
- **Let the connection carry the data.** One round trip less. It would need a second place that decides who may read which
  row, kept equal to the first one for every table policy, relation and access view. That is the thing ADR-0022 exists to
  avoid.
- **End the socket in the proxy**, which then calls the application. It keeps the application free of connections, and it
  puts the state of every application into the one component that must never fail or be restarted lightly.
- **Let the hub ask IAM which connections are over.** This was built and thrown away. IAM named each connection's token
  and recorded the name (`live_holds`), the hub asked every 15 s which names were over, and such a connection had to renew
  at once with a token minted for it. It would have ended a session's connections within 25 s instead of 70 s. But IAM
  answers a request from what is true now, and the question was about what had happened since: every way a person can
  lose and regain access between two questions (disabled and enabled, a grant removed and given back, a slow mint that
  overtakes a refusal) needed its own trace, and each review found another. A second place that decides who may stay
  has to be kept equal to the first one for as long as both exist. It also cost a write and a mint for every renewal, and
  let an application learn when a session ended.
- **Give the application a feed of its people's revocations**, as the proxy has one. The same second place, and IAM would
  have to decide who counts as an application's people.
- **Let the page renew by its own clock.** Browsers slow the timers of a hidden page to one a minute, and stop some
  altogether, so the period would have to be longer than that, and the end of a session as late.
- **Do not renew: end the connection with its token** and let the page connect again. Every page would reconnect and
  catch up every five minutes, and a session that ended would be served until then.
- **A hosted channel service.** Another party would see who is connected, from where and to what.
