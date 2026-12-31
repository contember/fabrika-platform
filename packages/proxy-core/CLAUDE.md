# @fabrika/proxy-core

The auth enforcement **decision**, as a runtime-neutral library: take a forwarded request, decide,
and mint or refuse. Nothing reaches an app until the endpoint the proxy selects admits the request
([ADR-0022](../../docs/decisions/0022-the-proxy-is-the-only-enforcement-point.md), which supersedes
0007/0008/0010/0021). Assumes the root CLAUDE.md.

There are two enforcement points and they run the same code from here: the Bun service answering
Caddy's `forward_auth` subrequest on Zerops (`@fabrika/proxy`), and the Cloudflare proxy Worker
calling it in-process (`@fabrika/provider-cloudflare`). The manifest wire contract and its strict
parser are `src/manifest.ts`, exported as `@fabrika/proxy-core/manifest`; the endpoint planner and the token claims are `@fabrika/auth-core`;
the JWKS token verifier is `@fabrika/jwks`, the same class `@fabrika/auth` wraps.

**The behavioural invariants live in [`../proxy/CLAUDE.md`](../proxy/CLAUDE.md)** — deny semantics,
the three-state `verify`, the answer shape of a `human` row, the client-coordinate table, and the
session handoff. They are properties of the decision, so they apply here; that file is not repeated.

## Commands (this package)

```bash
bun test   # deny-matrix (fail-closed), endpoint-matrix (application tables) and installation-matrix (installation entries) are the truth tables — keep them exhaustive
```

## Invariants

- **Runtime-neutral by construction.** No Caddy, no filesystem, no process, no `Bun.*`. If something
  here needs to know how it is deployed, it belongs in `@fabrika/proxy` or in the provider bundle.
  This is what lets one decision serve a Worker and a Bun process without a second implementation.
- **This package is PUBLIC; `@fabrika/proxy` is not.** The split exists because
  `@fabrika/provider-cloudflare` is published and needs the decision — it must never need the Caddy
  deployment. Anything added here becomes public API; the release gate (`bun run release:validate`)
  enforces the direction and the public inventory in `scripts/release.ts` is deliberate.
- **`@fabrika/proxy-core/manifest` imports only zod, `@fabrika/auth-core`, `./headers`, `./oauth-resource` and `./brand`.** Producers
  (providers, control, local-stack) import it without the decision, so never import `jose`, the
  verifier, or anything else from `src/` into `src/manifest.ts`. Malformed input never becomes a
  partially accepted manifest.
- **`@fabrika/proxy-core/headers` is the one definition of the response header policy and the file
  treatment** (ADR-0022), imported by the framework, Caddy's config and the Cloudflare Worker. It imports
  nothing at runtime, so the browser-safe `@fabrika/app/contract` can use `isPolicyOrigin`. Every answer
  `createVerifyService` writes for a request carries it — the contract app's policy (its metadata 404
  included), the file treatment when the request selects a `download` endpoint, the base policy otherwise
  (a 404 or 405 on the service itself included); the allow (a 204 to Caddy) and the liveness probe carry
  none. `appHeaderPolicy` and `appFileTreatment` add HSTS (`transportPolicy`) for an `https` entry, never for
  `http`; `headerPolicy`, `FILE_TREATMENT` and `BASE_HEADER_POLICY` never carry it, because only the manifest
  knows the public scheme. A producer of the proxy's answers uses the `app…` forms. A refusal before the request is
  read gets the base policy plus the transport of the application host it names (`earlyPolicy`). `applyHeaderPolicy`
  also deletes `REMOVED_RESPONSE_HEADERS` and `TRANSPORT_HEADERS` before it sets the policy, so an application's own
  HSTS never passes on `http`, nor any `Access-Control-*` header of its own; the Caddy config uses the same lists. A manifest CSP origin is an exact `https://` origin with a literal host (`new URL`
  accepts `*` in a host, so `isPolicyOrigin` checks the host itself), at most `MAX_CSP_ORIGINS` (16) per
  directive — the same bound the contract build applies. The entry's `csp` may also carry `camera: true` and
  `wasm: true`, only when its contract declares them: `Permissions-Policy` then has `camera=(self)` (never another
  origin) and `script-src` `'wasm-unsafe-eval'`; every other feature stays `=()` and nothing else changes (ADR-0022).
- **`Server-Timing` goes to a person signed in by the session, and to nobody else** (`src/server-timing.ts`, ADR-0022).
  The allow carries `session` only when the cookie admitted the request, and the service then writes `fabrika-auth` and
  `fabrika-db` on its 2xx, which the Cloudflare Worker completes with `fabrika-app`; Caddy copies neither. The metric
  names are fixed and the values whole milliseconds: never put an id, a path or a reason there. No decision reads it.
- **A host is a NAME, never a pattern.** `isProxyHost` accepts a literal lower-cased LDH hostname
  (labels 1–63 chars, ≤ 253 total), and `proxyAppSchema` rejects the whole manifest when a host fails
  it. The manifest is the authority on hosts (ADR-0022), and Caddy's `host` matcher reads `*` as a
  wildcard label: on Zerops one proxy fronts every app in a namespace, so an accepted pattern captures
  the sibling apps' hostnames. Never relax it to accommodate a producer; fix the producer.
- **A navigation reads a page, every other caller the text** (`src/pages.ts`, ADR-0022's answers keep their status).
  `isPageNavigation` is `Sec-Fetch-Mode: navigate` exactly; unlike the login bounce, an absent header is NOT a
  browser here, so a client that sends none keeps reading `forbidden`. A page's text is fixed per status and names no
  deny reason, and its 403 says "does not exist, or no access", because a path no endpoint serves is a 403 too. The one
  exception is a `GET` of a session refused `insufficient_permission` (`signedIn` on the denial): its page
  (`accountRefusalPage`) says the account has no access and links, with the refused path and query as the return,
  `AUTH_SWITCH_ACCOUNT_PATH` for a personal login and `AUTH_SIGNOUT_PATH` for a terminal's session. A
  download endpoint's refusal stays the text: the file treatment makes every one of its answers an attachment. The
  callback refusal is always a page. Pages load nothing (no script, no external reference) and are served under the
  answer's own header policy; the same `errorPage` renders Caddy's own refusals and the Cloudflare Worker's failures.
- **`@fabrika/proxy-core/page-style` is the one stylesheet and frame of fabrika's own pages** (`src/page-style.ts`):
  the proxy's error pages, IAM's sign-in, account, invitation and consent pages, and Control's GitHub handoff, which
  adds only its steps. A page fills the window (`pageBody`): the mark over the page's words at the left, on
  off-white in light and near-black in dark, a navy wall with a lit door at the right in both (under the words on a narrow window), and a
  footer, "Runs on [mark] fabrika" (IAM's words in its language) with the status at the right where the page has one.
  The door opens once, on arrival. On a refusal (`refused`, or a `status`) it closes instead; an IAM page with an
  error status that still offers a form (`again`) has it open without the movement, because the person is here already and can
  try again. The wall is the only navy surface fabrika has: the console
  is grey, with a trace of the brand's hue, and one blue. Buttons are the console's: outlined, the brand blue only on a form's first
  button, or the first of its `.actions` row. A page a person works on (IAM's account page) adds `WORKSPACE_STYLE` and
  uses `workspaceBody`: the brand in a bar at the top, the content in the console's wide column on plates, its tables,
  chips, quiet destructive buttons and dialog. It imports nothing and loads nothing, and it repeats the console's tokens (`packages/dashboard/src/styles.css`)
  because it cannot read them: `page-style.test.ts` resolves the console's `light-dark()`, `var()` and `color-mix()`
  and fails on a drifted value, so change a colour in the console first and copy it here. Caddy serves it in a
  `static_response` body, so no `{` may be followed by a name. The footer links nowhere: the proxy's pages are read by
  an application's people, whom a link to fabrika would send to the wrong place for help.
- **`@fabrika/proxy-core/brand` is the one check of the installation's client logo** (`src/brand.ts`, ADR-0066): a
  PNG, WebP or SVG of at most `MAX_BRAND_IMAGE_BYTES` (32 KB) decoded, in canonical base64, whose leading bytes are
  what its type says (`brandImageProblem`). IAM's write, the manifest parser and the console's pre-check all run it, so
  a logo one admits the others admit; it imports only zod, so the browser can use it. `BRAND_IMAGE_TYPES` and
  `brandImageBase64` (the canonical spelling the check requires) are the one type list and the one encoder. The manifest's optional top-level
  `brand` is the installation's, the same on every host; a page shows it over its words in place of the mark
  (`pageArt`), as an `<img>` of a `data:` URI and never as markup, with a `<source>` for a dark page, and the footer
  still names fabrika. A producer sends `brand` only to a proxy whose parser knows the key: an older one refuses it.
- **Every `catch` maps to a deny.** Nothing in `src/authorize.ts` returns an allow on an unexpected
  condition. A request that selects no endpoint is denied (403 `no_endpoint`).
- **The request being authorized is described ENTIRELY by the forwarded headers.** Never read the
  incoming request's own method or path; a missing `X-Forwarded-Uri` or `X-Forwarded-Method` must
  deny, not fall back.
- **The forwarded path is checked RAW, before any URL is built.** `isCanonicalPath` from
  `@fabrika/auth-core` runs on the header's path; a non-canonical one is a 400 (`non_canonical_path`)
  before any endpoint is planned. Assigning a pathname resolves `..` and `%2e%2e`, so checking after it
  would match `/admin` while the upstream receives `/a/../admin`.
- **The token cache is best-effort and per-process.** Every entry is re-verified against the JWKS
  before it is trusted, and `null` (no cache) is a supported configuration that changes only how many
  times IAM is called. ADR-0022 requires the proxy to stay stateless, so never make it shared or persistent.
- **A cached token is served only through the revocation feed** (`revocations.ts`, `RevocationFeed`): its last read of
  IAM's `revocations` is under `REVOCATION_FEED_INTERVAL_SECONDS` (30 s) old and lists no revocation of the token's
  subject from 10 s before its `iat` on (a revocation is stamped before it commits). No feed (`revocations` unset or
  `null`), a failed or refused read, a read past its deadline, a stale read and an incomplete answer all mint instead:
  FAIL-CLOSED, and only ever a withheld cached token, never an allow. A request waits for a read, and a failed read
  keeps the cache off, at most `REVOCATION_FEED_READ_SECONDS` (5 s), apart from the bound. A new cache read path calls
  `this.revocations.admits` before it serves.
- **There is exactly one enforcement decision, and it is `src/authorize.ts`.** It composes
  `@fabrika/auth-core`'s planner (`planEndpoint`), `callerOf` and `satisfies`; it does not reimplement or
  extend them. A whole `:name` segment matches exactly one non-empty segment, a terminal `*` the rest of
  the path. Array order carries no meaning: the most specific endpoint wins.
- **A manifest app is exactly one of two forms.** `endpoints` (with `reservedPrefixes`, `snapshot` and
  `csp`) makes a contract app — an application; `installation: true` with `endpoints` makes an
  installation entry (ADR-0022 "Installation entries"). Both schemas and `proxyManifestSchema` are
  `.strict()`: a `gates` key, OAuth resources beside an application's table, an `installation` key on a
  contract app, or any other unknown key refuses the whole manifest, never read as one of the forms.
  `isApplicationEntry` is the one predicate every hop rule keys on (proxy secret, header policy, the
  `Authorization` delete, metadata routes); everything else is an installation service. A request is one
  pass over the row `planEndpoint` selects (ADR-0022 rule 3), with no fall-through: no row → 403; a
  presented `Authorization` header is a `px_` key and terminal, and its caller kind (`callerOf`,
  re-checked on cached tokens) must be one of the row's callers, and an `app:<id>` caller must be on an
  export path (`callerAdmittedAt`) → 403; a job or webhook key is no caller kind, so every row refuses
  it; no key and no `human` caller → 401, never a bounce; the session or the login bounce; `satisfies` →
  403; admission (a session non-`GET` needs `Sec-Fetch-Site: same-origin` → 403, the media type must be
  one the row admits → 400). An anonymous kind (`health`, `webhook`, `public`, `relay`, a 0.4/0.5/0.6 `form`) reads no
  credential and mints no token. The allow carries `X-Fabrika-Endpoint: <id>@<digest>`. A `webhook` row with `authorization:
  'forward'` (a `basic` or `bearer` verifier) and every `relay` row add `X-Fabrika-Forward-Authorization: 1` when the
  request's `Authorization` goes on to the app, never when it carries `px_` (`carriesPlatformKey`); no other row may
  carry `authorization: 'forward'`. A key is read by its position, as IAM and `readBearer` read one: the credential
  (or its scheme) starts with `px_`, or, for Basic, the decoded user or password (split at the first `:`) does; a long
  bearer that holds `px_` elsewhere passes. It is fail-closed: a value that is not exactly one `<scheme> <token68>`
  credential (a comma-joined list, two values `Headers` combined, an unreadable scheme) or whose Basic payload is not
  canonical base64 of `user:password` counts as carrying a key, so the request is still allowed but reaches the app
  without `Authorization`.
- **A relay row is the one row of `PUT`, `PATCH` and `DELETE`** (ADR-0100): the parser refuses them on every other
  row, installation rows included. It admits a relay row only as kind `relay`, a method of `RELAY_METHODS`, a path
  `<prefix>/*` (not `/*`, not at or under `/__fabrika`, no `:param` segment), `authorization: 'forward'`, and admission
  exactly `{ contentTypes: [RELAY_CONTENT_TYPE], maxBytes }` with `maxBytes` at most `RELAY_MAX_BYTES`
  (`@fabrika/auth-core`, 100 MiB), with no `crossOrigin`, `response` or `cache`; `*/*` is refused on every other row,
  an installation row's included. `admitBody` admits any media type on a row of kind `relay` (never by its admission),
  an absent `Content-Type` included; the body limit is the application's to enforce. An entry whose `reservedPrefixes`
  lacks a relay row's prefix is refused, so a method the relay does not declare is `no_endpoint`, never a root SPA's.
- **`/mcp` decides nothing** (`src/mcp.ts`, ADR-0109). `createMcpService` answers `POST /mcp` of an entry that carries
  `mcp`: a tool's call becomes an ordinary `ForwardedRequest` of its row and passes `Authorizer.authorize`, and the list
  shows the rows `callerRefusal` admits, the same function `decideRow` reads. Never check an action, a scope or a caller
  there. A tool outside the grant and one that does not exist answer alike, but the first is logged with the
  tool, the composed request, the grant and the reason; any other denial refuses the whole HTTP request, with its
  challenge, so a client signs in again, for a missing name too. `MCP_PROTOCOL_VERSIONS` names the versions served. The call is composed from nothing (`bareCall`): of the client's
  own headers it carries the credential, `User-Agent` and `Accept-Language`, and `upstreamHeaders` (`src/hop.ts`), which
  the Worker uses for every request, writes the rest. A composition gives `forward`, which sends the request and follows
  no redirect. The protocol library loads with the first call, so a proxy without a tool never runs it. A producer sends
  `mcp` only to a proxy that reads it: an older strict parser refuses the manifest.
- **An `Upgrade` is admitted on the row of kind `live` alone** (ADR-0105, `admitUpgrade`), and only to `websocket`: any
  on another row, an installation's, a preflight, and every address the proxy answers itself (sign-in, OAuth metadata, `/mcp`) included, is 400 `upgrade_not_allowed`;
  the live row without one is 426 `upgrade_required`; and `Origin` must equal the entry's own (`cross_site`), because a
  browser sends a handshake from any page with this host's cookies. All three come before a credential is read. **The
  decision itself knows nothing of a connection**: the socket and its renewal (`isLivePath`) go through the token cache
  and the revocation feed like any request, and the hub ends a connection that no renewal reached. Never add a rule of
  how long a connection may live here; an allow of either row only says when it was decided (`X-Fabrika-Decided-At`). Only the refusal differs on those two paths: 401 and never a bounce to sign in,
  and any `Authorization` header is one, before IAM is asked. The parser admits the row in one form only
  (`proxyEndpointRowSchema`). `withResponseHeaders` must keep `webSocket` of a 101 when it copies an answer.
- **A suspended entry serves nothing** (`ContractProxyApp.suspended`, only ever `true`). `createVerifyService` answers
  every request that selects it 503 (`suspended`), the callback and the sign-out included, before any credential is
  read or IAM is called. Older proxies' strict parsers refuse the key; a producer sends it only to a proxy that declares
  it reads it.
- **A dev sandbox entry names its audience; nothing else does** (ADR-0022 "Dev sandbox entries"). `audience` is
  admitted only on an entry whose id parses as `dev:<app>:<workspace>` (`parseDevSandboxEntryId`; build one with
  `devSandboxEntryId`), and such an entry must carry it, an `<app>@<env>` of the same `<app>`. Every app id handed to
  IAM or the verifier (mint, key exchange, redemption, delegation, resource verification, the login and release URLs)
  is `audienceOf(entry)`; routing, the cache key, logs and the proxy secret stay keyed by `entry.id`. Because several
  entries share one audience, a redeemed code's return URL must name the host the callback arrived on, and that host
  must be one of the entry's (`returnsToHost`). `upstreamHost` is an `isProxyHost` name the hop sends as `Host`.
  Older proxies' strict parsers refuse both fields; a producer sends them only to a proxy that declares it reads them.
- **The rows of the surface revision are new kinds or absent fields.** The `public` kind and the `capabilities`
  requirement (every named action in some scope) are new; a row's `response: 'file'` (the file treatment of
  `headers.ts` on every answer) and a public `GET` row's `cache` join the digest only when present. So every 0.4/0.5/0.6
  row keeps its digest, and an older proxy's strict parser refuses the new forms instead of serving them without their
  rule (ADR-0022).
- **The installation-only forms exist in installation entries alone, but for the ops row.** The parser refuses `protocol`,
  `service`, method `*`, caller `oauth`, requirement `authenticated` and an `oauth` row field in an
  application row, except the canonical ops row (ADR-0069): `opsProxyRow()`, equal field for field, digest included,
  which only `contractProxyTable(…, { ops: true })` adds and `proxyEndpointRowSchema` never admits; no other row lies
  under `OPS_PREFIX`. Like every `protocol` row it reads no credential, mints no token and keeps `Authorization`
  (`forwardsAuthorization`); and an installation entry whose id holds `@`, that carries `snapshot`, `csp` or
  `operationsOrigin`, or whose `oauth` row has no registered resource on its path (`oauthResourceOfRow`)
  or asks for an unsupported scope. On a row that admits `oauth`, a bearer that is not a `px_` key (or
  no bearer, when `human` is not a caller) takes the RFC 6750 path (`verifyOAuthBearer`): local verification for the row's resource, every row scope, the challenge on
  401/403, never a bounce; a refused `px_` key there keeps its status and reason and gets the challenge too
  (`withBearerChallenge`). A `protocol` row reads no credential like any anonymous kind; only its hop
  differs.
- **An application row that lists `agent` is the one application row that reads a non-`px_` bearer** (ADR-0090). The
  bearer is an agent's resource token of the request's host (`agentResourceOf`: resource `<scheme>://<host>`, no path),
  verified locally as `verifyOAuthBearer` verifies one, with `oauth.app` the entry's audience and `client_id`
  `agent-cli`; only then `exchangeGrant` calls IAM's `mintFromGrant` (`grants`, `POST /auth/mint/grant`) and caches the
  person's token under the bearer's SHA-256 (`grantCacheCredential`), never past the resource token's `exp`. A refusal
  is a 401 with the challenge (`token_too_large` 403, IAM unreachable 503), never the session; the exchanged token must
  carry `act` for the presented token's person and grant. Its scope's mode must admit the row's kind (`agentScopeAdmits`),
  else 403 `scope`. On every other application row such a bearer stays `invalid_key` with no IAM call. An entry with
  such a row publishes RFC 9728 metadata at `/.well-known/oauth-protected-resource` through the metadata route, and its own
  rows never serve that path; every other application serves it from its own rows as before.
- **A cross-origin request is decided from the row and the entry, never by the application** (ADR-0022 "Cross-origin
  endpoints"). A contract application's row may carry `crossOrigin` (`environment` on a `query`, `mutation`, `public`
  or a 0.4/0.5/0.6 `form`; `any` on a `public` or `form` row only; a procedure declares it as `admission.origins`), and
  its entry `crossOrigins`, the environment's exact origins (`isCrossOrigin`, at most
  `MAX_CROSS_ORIGINS`, each once, never one of its own hosts); the parser refuses either anywhere else. An `OPTIONS`
  with `Origin` and `Access-Control-Request-Method` is a preflight, planned for the REQUESTED method before any
  credential is read (`decidePreflight`): an admitted one is the `preflight` outcome, a 204 carrying the policy,
  `preflightHeaders` and `PREFLIGHT_HEADER`, which both compositions return as the whole answer without dialling the
  app; anything else is 403 (`cross_origin`, or `no_endpoint`). An installation entry's `OPTIONS` is an ordinary
  request. On any other request `admittedOrigin` gives the allow's `crossOrigin` (copied by the composition onto the
  app's answer with `applyCrossOriginHeaders`) and a denial's (set on it directly). A `public` row's multipart or `urlencoded` request, a 0.4/0.5/0.6
  form row that admits `multipart/form-data`, and every `relay` request (any media type, no preflight), is refused when its `Origin` is neither the entry's own
  (`<scheme>://<host>`) nor admitted (`admitFormOrigin`, 403 `cross_origin`): a browser sends those types without a
  preflight. A request without `Origin` passes; `Origin: null` does not (ADR-0022's browser admission matrix). A listed origin's request is never
  session-authenticated: without `Authorization` it is 401 `no_credential`, never a bounce. No answer carries
  `Access-Control-Allow-Credentials`.
- **A row with `session: 'live'` admits the session cookie alone** (ADR-0104). `decideRow` asks it after the caller kind and
  before `satisfies`: the credential was the cookie (`caller.session`) AND `liveSession(claims)` names a session. Keep both:
  the first is the proxy's own knowledge, the second is what the application can repeat. A key, a terminal's session and a
  token without `sid` are 403 `session_required`, answered to everything but a page navigation as the error envelope an RPC
  client reads. A session token cached before IAM signed `sid` is minted anew once, for such a row only
  (`authorizeSession(…, live)`). An installation entry's row has no such field.
- **A workload key opens no `machine` row.** The caller `machine` admits only a `service` key: a key whose token has
  a workload kind (`job`, `webhook`, `app`) is 403 `caller_kind` there, also from the cache (ADR-0022 "Principal
  kinds").
- **A row's digest is checked where the manifest is parsed.** The parser recomputes
  `requirementDigest` and refuses a row whose digest differs, so the digest the proxy sends always
  describes the rules it applied. Producers build rows with `contractProxyTable(artifact)` for an
  application and `serviceProxyTable(service, { oauth })` for an installation service's contract, never
  by hand. Without an authorization server (`oauth: false`) `serviceProxyTable` drops every row that
  admits `oauth`; the service must then serve the same table, or that path answers 503 there. A contract
  application's whole entry (placement, table, `operationsOrigin`, `crossOrigins`) is built by
  `contractProxyEntry`, which refuses what `contractProxyAppSchema` refuses and names the field, never its value.
- **A delegation grant is fresh per request.** A row marked `members` or `creates` gets a single-use
  grant from `delegations` (a structural subset of IAM's membership RPC) after every other check
  passed, also on a warm token cache, and it rides in `X-Fabrika-Delegation`. A refused grant is a
  403, an unreachable IAM a 503. Both compositions pass one: the Bun service its `HttpIamGateway`
  (`POST /auth/mint/delegation` on IAM's proxy surface), the Cloudflare Worker its `IAM` binding. The
  row's `delegation` is part of its digest, so a manifest cannot add or drop a grant unnoticed.
- **Test helpers are imported across packages.** `src/__tests__/helpers.ts` fakes IAM at the
  `IamGateway` seam and signs real ES256 tokens; `provider-cloudflare` and `local-stack` import it by
  relative path so the two enforcement points are tested against the same doubles. It is excluded
  from the published `files`. Moving or renaming it breaks those suites — grep before you do.
