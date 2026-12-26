# @fabrika/proxy

The **Caddy deployment** of the auth enforcement point: the configuration that fronts the decision
service, plus the Bun process that serves it. Nothing reaches an app until the endpoint the proxy
selects admits the request
([ADR-0022](../../docs/decisions/0022-the-proxy-is-the-only-enforcement-point.md), which supersedes
0007/0008/0010/0021). Assumes the root CLAUDE.md.

**The decision itself is [`@fabrika/proxy-core`](../proxy-core/CLAUDE.md)** — runtime-neutral, public,
and shared verbatim with the Cloudflare proxy Worker. This package is an ARTIFACT rather than an API
and stays `private: true`: `bun run build` compiles `src/main.ts` into a static musl binary with
`caddy.json` beside it. The manifest wire contract and its strict parser live in
`@fabrika/proxy-core/manifest`; the endpoint planner and its compiled table live in `@fabrika/auth-core`.

Most of the invariants below are properties of the DECISION and therefore hold in `proxy-core`; they
are documented here because this is where the enforcement point is described end to end. What is
specific to this package is the Caddy configuration, `src/env.ts`, and the process lifecycle.

## Commands (this package)

```bash
bun run dev           # run src/main.ts directly
bun run build         # generate caddy.json + compile the fabrika-proxy binary (musl, static)
bun run build:check   # the same against fixtures/empty.manifest.json
bun test              # the Caddy config and env; the authorization truth tables live in proxy-core — keep them exhaustive
FABRIKA_TEST_CADDY_BIN=./caddy bun test src/__tests__/caddy.live.test.ts src/__tests__/mcp.live.test.ts   # the chain in a real caddy 2.10.2
bun run --filter @fabrika/provider-aws proxy-image:check   # build `Dockerfile` as the AWS build does (committed tree + a manifest), start it once, run the live suites on its Caddy; needs docker
```

`Dockerfile` is the proxy's container image, as a namespace proxy on AWS is built. It lives here rather than in a
provider because a namespace keeps its pinned proxy commit through a Control upgrade, and only the commit knows how its
own proxy is built. Its build context is the commit's repository root with the manifest beside it at
`proxy.manifest.json`. CI's `proxy-image` job builds and starts it on every change, and runs the
`caddy*.live.test.ts` suites on the image's own Caddy; there a skipped test fails (`scripts/test-live.ts`).

## Invariants

- **Every `catch` maps to a deny.** Nothing in `proxy-core`'s `src/authorize.ts` returns an allow on an
  unexpected condition. A request that selects no endpoint is denied (403 `no_endpoint`).
- **A session admits only `ptype: 'user'`.** A valid token is not a human: `mintFromKey` signs
  `ptype: 'service'` for a machine key and no `ptype` for a share link. The caller `human` admits a session
  or a `user` key; `machine` admits only a `service` key.
  Browser authentication starts from the host-only opaque `__Host-px_session`; the short-lived JWT
  exists only in the proxy cache and the injected header.
- **A bearer on a credentialed row is a `px_` key.** Any other `Authorization` credential is a 401 with no IAM call,
  except on an installation row that admits `oauth`, where it is verified as an OAuth resource token, and on an
  application row that lists `agent`, where it is an agent's resource token of the host: verified locally first, and
  only then exchanged at IAM for the person's token (ADR-0090). A share link is a `px_` key as a bearer.
- **A `human` row reached without a usable session answers in the shape the caller can act on.** `Sec-Fetch-Mode: navigate`, or
  the header absent, → the 302 bounce; any other value → **401** with
  `{ error: { type: 'auth', message, loginUrl } }`, the envelope `@fabrika/app`'s browser RPC client
  bounces on. A redirect a page's `fetch` cannot follow is an opaque failure, and a 302 turns an
  in-flight POST into a bodyless GET. The signal is `Sec-Fetch-Mode` and not `Accept` because `Sec-`
  is a forbidden header prefix — the browser states it and page JS cannot, so it describes the caller
  instead of letting the caller choose the answer. Both forms carry the SAME login URL (`app=` +
  `redirect=`, ADR-0022), plus `locale=` when the application left a language IAM speaks in
  `__Host-fabrika_locale` on its host (ADR-0077). That value picks IAM's words only and changes no
  decision. Verified against caddy 2.10.2: `forward_auth` forwards `Sec-Fetch-*`
  verbatim and returns a non-2xx auth response — status, `Content-Type` and body — to the client.
- **The service binds to LOOPBACK.** It answers "is this request allowed" and hands back a signed
  token, so a publicly routable instance is a token oracle. Caddy is the only thing that may dial it.
- **The request being authorized is described ENTIRELY by the forwarded headers.** Never read this
  request's own method or path; a missing `X-Forwarded-Uri` or `X-Forwarded-Method` must deny, not
  fall back. A non-canonical raw path (`isCanonicalPath`) is a 400 before any endpoint is planned.
- **The generated Caddy config deletes every `X-Fabrika-*` hop header (`FABRIKA_HOP_HEADERS` in
  `@fabrika/auth-core`), the request id AND every name a client address travels under from the inbound
  request before `forward_auth` runs** (the Cloudflare Worker deletes the same list). Caddy's `copy_headers` skips empty values rather than deleting, so without the strip a client
  could present its own token header on an anonymous endpoint and have it reach the app — and the request id
  it chose would land in IAM's `auth_log` and `audit_events`. The token and the request id are written
  back from the auth response on a 2xx; the client address is not, because it describes the request as
  the EDGE saw it and no inner hop gets a vote. A header a client can set never reaches a decision.
- **A tool's call is the one hop this service makes itself** (`src/forward.ts`, ADR-0109). Caddy sends `/mcp` of an entry
  with `mcp`, method and body kept, to the service's `/mcp` and returns that answer. `createForwarder` dials the
  application with what Caddy's own hop would set: the proxy secret of the entry, `upstreamHost`, the forwarding headers.
  `mcp.live.test.ts` compares the two in a real Caddy, header by header; a header added to `contractUpstream` is added
  here in the same change. `main.ts` lifts the idle timeout of these requests alone.
- **Endpoint rows are NOT compiled into Caddy routes** — every request goes to `/verify` and the
  endpoint is planned once, in TypeScript. Caddy's `path` matcher is case-insensitive, its interior `*`
  stops at `/`, and it merges `//`; `planEndpoint` reads the raw, case-sensitive path and selects the most
  specific row, and the caller, requirement and admission checks need a resolved credential, which no
  matcher has. Any of those mismatches silently widens or narrows an authorization rule. Read the header
  of `src/caddy.ts` before revisiting this.
- **One pass over one selected endpoint.** Array order means nothing, the most specific endpoint wins,
  and an absent credential falls through to no other endpoint; a presented key is terminal (ADR-0022
  rule 3; the steps are in `../proxy-core/CLAUDE.md`).
- **The endpoint and the delegation grant are proxy-asserted like the token.** Step 1 deletes a
  client's `X-Fabrika-Endpoint`, `X-Fabrika-Delegation` and `X-Fabrika-Decided-At`; the 2xx branch copies them back from the
  auth response. For a contract app, the caller's `px_` key never reaches the app, unless the auth response carries
  `X-Fabrika-Forward-Authorization: 1` (a `basic` or `bearer` webhook), which keeps `Authorization` unchanged. An allow
  without a token (an anonymous endpoint) deletes `Authorization`; one `vars` matcher ORs its keys, so the marker is a
  `not` beside it in the same matcher set. An allow with a token, after the token copy, sets `Authorization` to
  `Bearer <minted>` only when the request carried one (a session gains none: the app tells bearer from session by its
  presence); a `not` negates the OR of its sets, so the token, the marker and the header are three sets under it.
  A key bound to no app would otherwise let one app act as its principal at another (ADR-0022 rule 6). An installation entry
  (`isApplicationEntry` false) keeps it: IAM's `/admin/*` reads its
  own bearer, and a `protocol` row is one the service authenticates itself.
- **A dev sandbox entry's hop sends its `upstreamHost` as `Host`** (ADR-0022 "Dev sandbox entries"): the Box router
  on `zbox:8081` routes a sandbox's port by `Host` alone. It is a header op beside the proxy secret on the upstream
  hop, for an application entry only, and proven in a running Caddy. Routing, the `?app=` pin and the secret variable
  stay keyed by `app.id` (`dev:<app>:<workspace>`); only what goes to IAM or the verifier is `audienceOf(app)`. The
  same hop deletes the `X-Forwarded-For` Caddy adds: the Box router refuses a request carrying one on a `project`-access
  port.
- **Caddy's header order is code, not JSON, so the chain is proven in a running Caddy** (`caddy.live.test.ts`).
  Within one `HeaderOps` a named delete runs AFTER the set, so the strip and the client-address set are two
  handlers. `reverse_proxy` deletes every header `Connection` names after the asserted headers are set, so a
  `Connection` value naming one (`FABRIKA_HOP_HEADERS` or the request id) is a 400 before anything else. The
  client address is the request var `{http.vars.client_ip}`; an unknown placeholder is sent as literal text.
- **A contract app's upstream hop carries its proxy secret on Zerops** (ADR-0022 rule 5): step 3 sets
  `X-Fabrika-Proxy-Secret` from `{env.<proxySecretVariable(app.id)>}`, so the secret is in no generated
  file. An unset variable sends an empty secret, which the application refuses; the auth service only
  warns at boot (`appsWithoutProxySecret`), because one proxy fronts a whole namespace. On the proxy that
  owns IAM's session (`iamSessionOwner`), every installation route carries IAM's secret, from
  `{env.FABRIKA_INSTALLATION_PROXY_SECRET_IAM}`: IAM's own, and Control's, whose console gateway relays it to IAM's
  `/admin/*`. It proves only who wrote the request id and the client address; without it IAM keys every request on one
  shared bucket and records no address. A proxy without an owner (a namespace proxy) sends installation services none,
  and the Cloudflare Worker sets none: its service binding is the authenticated hop. The owner is baked into
  `caddy.json` at build time (`FABRIKA_PROXY_SESSION_OWNER_JSON`, a build argument of `Dockerfile`, `null` by default).
- **The token cache is best-effort and per-process.** Every entry is re-verified against the JWKS
  before it is trusted, and `null` (no cache) is a supported configuration that changes only how many
  times IAM is called — never which requests are allowed. ADR-0022 requires the proxy to stay
  stateless, so never make it shared or persistent.
- **A cacheable row's 200 replaces `no-store` with its lifetime** (`http.cache`, `cacheControlOf`): one
  non-terminal route per lifetime, matched on the asserted endpoint like a download, holds a deferred
  `headers` handler with `require: { status_code: [200] }` that wraps the upstream, so its set runs after the
  upstream's own; every other answer of the row keeps `no-store`.
- **A contract app's answer gets the header policy with `set`, never a default** (ADR-0022 "Response
  headers"): step 3's `reverse_proxy` `headers.response` runs on the upstream's headers before they are
  copied, so the app's own value is replaced, never doubled. A download endpoint is selected by the
  `X-Fabrika-Endpoint` the decision asserted (`header` matcher on `<id>@*`) and gets the file treatment:
  the disposition type is forced to `attachment` keeping its parameters, two deferred `headers` handlers
  around the upstream add an absent one and turn it back to `inline` for an exact inert image type (on an
  `inline-file` row, which gets a route of its own, also an XML document: `inlineFileTypes`). Before
  that check a third joins repeated `Content-Type` fields through `{http.response.header.Content-Type}`:
  Caddy's header matcher accepts a field when ANY value matches, so `image/png` + `text/html` would be
  inline. Both routes delete `REMOVED_RESPONSE_HEADERS` (report-only CSP and the reporting headers), and
  a deferred `status_code: [1]` handler clears every header of a 1xx, which `reverse_proxy` forwards
  before its own operations (`Got1xxResponse`). A `101` is a 1xx too, so the row of kind `live` gets a route of its own
  (`liveRoute`, ADR-0105) that clears 100, 102 and 103 only and puts the policy on the handshake; without such a row
  the config has no such route. A deferred handler earlier in the chain runs LATER, so
  their order is code; `caddy.live.test.ts` proves each against a raw upstream.
  The `Connection` refusal and the unmatched-host 404 carry the policy as `static_response` headers; the
  auth service's denials carry the one `@fabrika/proxy-core` set. Caddy's own failures (a dial to the app or the
  auth service refused) answer through the server's `errors` routes: per contract app host its policy, a download
  endpoint's its file treatment, any other host the base policy, with Caddy's status and no body (a navigation's page
  aside, below). Both policy and
  file treatment carry HSTS on an `https` entry (`appHeaderPolicy`, `appFileTreatment`), whose `set` replaces the
  application's own; an `http` entry deletes `TRANSPORT_HEADERS` instead (`removedHeaders`): a named delete runs
  after the set, so `https` cannot list it. An installation service's answers are
  untouched: IAM and Control set their own per-response CSPs.
- **A navigation reads a page where everything else reads the text** (`@fabrika/proxy-core/src/pages.ts`). Each
  refusal Caddy writes itself (the `Connection` 400, the unmatched-host 404) and each error route is ONE handler, a
  subroute whose first route matches `Sec-Fetch-Mode: navigate` exactly and answers the status's page, and whose second
  is the old answer. An absent header keeps the text: curl and scripts read what they always read. An error route's
  page prints `{http.error.status_code}`, which Caddy expands in a `static_response` body, and the page's CSS holds no
  `{` followed by a non-space, so no part of it is read as a placeholder (served byte for byte by caddy 2.10.2). A
  download endpoint's failure never gets a page: its file treatment would save it as a file. The bodies are written
  ONCE, as the server's `named_routes` (`fabrika-page-400`, `-404`, `-503`, `-504`, `-failure`): a host's route sets its
  header policy and `invoke`s the page, whose `static_response` keeps the headers already set (verified on 2.10.2). An
  error route picks the page by the status, a `vars` matcher on `{http.error.status_code}`: a 503 and a 504 their own,
  every other status (a 502 above all) `-failure`, which prints it. The body is the
  installation's, the client logo of the manifest's `brand` in it (ADR-0066), so a copy per host would carry the logo
  once per application.
- **A cross-origin preflight and its decoration are the decision's, written by Caddy** (ADR-0022 "Cross-origin
  endpoints"). Only an entry with a `crossOrigin` row gets them, so every other entry's config is byte for byte what
  it was. `forward_auth`'s first `handle_response` entry matches a 2xx carrying `PREFLIGHT_HEADER` and answers it with
  `copy_response`, which copies the auth answer's headers itself (a `copy_response_headers` before it doubles them,
  measured on 2.10.2); a deferred delete drops only the marker. The 2xx branch keeps the admitted origin in the
  request var `fabrika_cross_origin` (a `vars` value is expanded as a placeholder), and a subroute in front of the
  answer route sets `Access-Control-Allow-Origin` from it and adds `Vary: Origin` unless it is `*`, deferred and never
  on a 1xx; the upstream's response operations already deleted the app's own `Access-Control-*`. A download is never
  cross-origin, so its route has no decoration. `caddy-cross-origin.live.test.ts` proves the chain in front of the
  real decision.
- **`verify` is three-state.** "This token is bad" (401/403) and "we could not check" (503) are
  different denials. Both deny; only the second is an incident — including on the human path, where a
  503 must NOT degrade into a bounce to login (that is a login loop hiding an outage). A cache entry
  is dropped only when it PROVED bad, never when it merely could not be checked. A session whose token
  IAM refuses as `token_too_large` is a 403 too, never a bounce: a new login would mint the same token.
- **Refusing to boot beats booting misconfigured** (`src/env.ts`). `FABRIKA_IAM_ISSUER` and
  `FABRIKA_IAM_KEY` are both REQUIRED — IAM's mint surface 404s without the key, so a proxy that boots
  without one 503s everything. The key is the only secret here: read once, never logged, never echoed,
  never put in a URL. `FABRIKA_IAM_ISSUER` is canonicalized to an ORIGIN once, in `readProxyEnv`, because
  the same string is compared byte-for-byte against a token's `iss` and used to build URLs. **This
  holds on the Bun path only.** The Cloudflare proxy Worker does not call `readProxyEnv`: it refuses
  a missing `IAM` binding and an empty manifest, but reads `FABRIKA_IAM_ISSUER ?? ''`, so a misconfigured
  issuer boots and fails every verification on `iss` instead.
- **The manifest is the authority on hosts.** `parseProxyManifest` rejects two apps claiming one host,
  a host carrying a `:port`, and any host that is not a literal LDH hostname (`isProxyHost`) — not just
  `buildCaddyConfig`, which only sees the manifests it generates from. A pinned `?app=` is additionally
  cross-checked against that app's declared hosts, because `X-Forwarded-Host` is client-controllable
  and then builds URLs.
- **A suspended entry's hosts answer 503 from Caddy itself** (`suspendedRoute`): one host-matched terminal route, the
  503 page to a navigation and `unavailable` to anything else, under the entry's header policy. It has no
  `forward_auth` and no upstream, so neither the auth service nor the application is dialled; the decision answers the
  same 503 (`suspended`) if it is ever asked.
- **If the auth service dies, Caddy answers 502 and every request is denied.** `start.sh` restarts it
  in a loop; that failure mode is by design, not a gap to paper over.

## The client coordinate — who owns which header, at every hop

The proxy is the only hop that can see the real client, so it is the only one that may say who it was.
It observes and injects; it holds no counter (ADR-0022 forbids proxy state a decision depends on, and
a per-isolate counter on Cloudflare would be defeated by the next colo anyway). The upstream that owns
the state keys its per-client abuse bucket on what arrives: a contract application's public procedures
(and a 0.4/0.5/0.6 application's forms), whose buckets `@fabrika/app` keeps in the application's database. IAM
keys on, and records, the header its own ingress writes: `CF-Connecting-IP` on Cloudflare, `X-Fabrika-Client-Ip` on AWS
(Caddy trusts only the balancer's subnets) and locally, and none behind the Zerops balancer.

| Hop                        | `X-Fabrika-Client-Ip`                         | `X-Forwarded-For`              | `CF-Connecting-IP`         |
| -------------------------- | --------------------------------------------- | ------------------------------ | -------------------------- |
| client → edge              | may send it; means nothing                    | may send it; means nothing     | may send it; means nothing |
| Cloudflare edge            | passed through untouched                      | client value + the real client | **written by the edge**    |
| Cloudflare proxy Worker    | **deleted, then set** from `CF-Connecting-IP` | deleted                        | deleted                    |
| Zerops balancer            | passed through untouched                      | client value + a gateway hop   | passed through untouched   |
| Caddy (`appRoute`, step 1) | **deleted, then set** from `{client_ip}`      | deleted                        | deleted                    |
| app upstream               | trust it beside the proxy secret              | the previous hop's socket peer | absent                     |

- **`{http.vars.client_ip}` is the socket peer unless `trusted_proxies` names the balancer.** Caddy
  resolves it once in `PrepareRequest`, before any handler, so the strip above cannot affect it. With
  no range configured every client behind the balancer shares one bucket — which is exactly what
  happened before this existed, and the only safe fallback. `CaddyBuildOptions.trustedProxies` /
  `--trusted-proxies` / `FABRIKA_PROXY_TRUSTED_PROXIES` set it; it is **empty by default and staying
  that way on a shared IPv4**: measured in production, the balancer appends one gateway address for
  every IPv4 client and keeps a caller-supplied prefix (`docs/reference/zerops-platform.md`, "Public
  access"). Configuring the wrong range makes the limiter caller-chosen, which is worse than none.
- **Setting `trusted_proxies` also makes `X-Forwarded-Host`/`-Proto` client-supplied**, because Caddy
  retains a prior value when the immediate peer is trusted (`addForwardedHeaders`, v2.10.2). The proxy
  already defends both — `selectApp` cross-checks a pinned `?app=` against the app's declared hosts,
  and the login bounce takes its scheme from the manifest — but nothing new may start trusting them.
- **`CF-Connecting-IP` is deleted on the way to an app even on Cloudflare, where it is genuine.** One
  header with one meaning on both clouds beats a provider-specific one that silently means "a caller
  wrote this" on the other. IAM's own Worker is the exception and reads it directly — it holds its own
  Custom Domain and is not behind a proxy Worker, so the edge is the hop in front of it.
- **A rate limiter is admission control, not authorization.** It lives nowhere near the endpoint
  decision and must never grow its semantics; there is still exactly one enforcement decision, in
  `@fabrika/proxy-core` over `@fabrika/auth-core`'s planner.

## The session handoff (ADR-0022, ADR-0023)

- **The proxy writes a long-lived app session on EXACTLY ONE path**: successful redemption at the
  reserved callback. Starting login additionally writes one short-lived browser verifier cookie,
  named `__Host-px_handoff_<state>` so parallel tabs do not overwrite each other; the callback clears
  it on every terminal outcome. IAM receives only its S256 challenge. A callback without the matching
  state and verifier cannot redeem or replace a browser's session; its code is redeemed with a verifier made for no
  challenge (`unmatchedVerifier`), which only spends it, so whoever started that sign-in cannot redeem it elsewhere.
  IAM binds a code to the audience, which the sandboxes of one dev environment share, so a redeemed code sets no
  session unless its return URL names the host the callback arrived on, one of the entry's (`returnsToHost`).
- **The sign-out clears it** (ADR-0067 §5): `GET /__fabrika/auth/signout?redirect=<path>`, answered before endpoint
  selection, only with `Sec-Fetch-Site: same-origin` (absent is refused), clears the session cookie, drops its cached
  token and redirects to IAM's `/auth/terminals/release`. A return that is not a path on the app's origin is a 400.
- **The account switch clears it too**: `GET /__fabrika/auth/switch-account?redirect=<path>`, the action of the 403 page
  a `GET` navigation reads when a personal login's session is refused `insufficient_permission` (a terminal session's
  page links the sign-out instead). Same admission and the same clearing as the
  sign-out, then it starts a handoff (its verifier cookie) and redirects to IAM's `/auth/logout` with that handoff's
  `/auth/login` URL as the return, so IAM's login ends and the next sign-in asks for an account.
- **Fabrika cookies stop before application upstreams.** Caddy and the Cloudflare proxy Worker remove every
  `__Host-px_*` cookie only from the request sent upstream. Application-owned cookies remain intact;
  the app receives identity through the verified `X-Fabrika-Token` header only.
  Caddy preserves only IAM's exact login cookie on the trusted `iamSessionOwner` route (sole host,
  scheme and upstream must match). Supply the owner through platform composition, never app IDs or
  endpoint rows; namespace builds set `FABRIKA_PROXY_SESSION_OWNER_JSON` to `null`. A manifest with installation
  entries is a platform proxy's, and `generate-config.ts` refuses to build it unless the owner names exactly one of
  its routes (`requireIamSessionOwner`): without it IAM's route strips IAM's own login cookie and every sign-in loops.
- **The session cookie's attributes are fixed by its `__Host-` prefix**: `Secure`, `Path=/`, no
  `Domain`. `Secure` is UNCONDITIONAL and no longer follows `ProxyApp.scheme` — the prefix requires
  it, so a conditional could only emit a cookie the browser discards. It is right behind a
  TLS-terminating balancer (plain HTTP socket, HTTPS browser) and on `*.localhost`, which browsers
  treat as potentially trustworthy; measured in Chromium 151, not assumed.
- **`/__fabrika/auth/callback` is reserved on every app host** and is answered BEFORE an endpoint is
  planned — it is how a browser obtains a session, so it cannot be behind an endpoint. It must not shadow
  an application route, the same hazard `src/caddy.ts` documents for the health route. Its `?code=`
  and `?state=` are stripped from structured request logs; the Cloudflare proxy disables automatic
  invocation logs because they would otherwise capture the raw callback URL.
- **`ProxyApp.scheme` is configuration no header may supply.** A TLS-terminating balancer forwards
  plain HTTP and the next hop rewrites `X-Forwarded-Proto` to what _it_ received, so the login bounce
  and the callback are built from the manifest. Absent parses as `https`.

## Patterns

- `src/generate-config.ts` runs at BUILD time: `proxy.manifest.json` → `caddy.json`, baked into the
  artifact, so an endpoint table change ships with the app's next deploy rather than being pushed to Caddy's
  admin API.
- Deny reasons are coarse on purpose — they are logged, never returned to clients. The one exception is
  `session_required` (ADR-0104): its JSON envelope names the reason, which says nothing about data or grants.
