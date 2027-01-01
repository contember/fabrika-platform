# @fabrika/iam

The Access service: SSO and password login, session and `px_` credential custody, per-app token
minting, the administration API, and the audit log. It runs on **two** targets — a Cloudflare
`WorkerEntrypoint` and a long-running Bun process — from one shared body of code. Assumes the root
CLAUDE.md. Browser-safe admin DTOs live in `@fabrika/iam-contract`; the `IamRpc` contract, policy
evaluation, and token shapes live in `@fabrika/auth-core`.

It is published (`@fabrika/iam`) so that an application's own local stack can run it: the Worker builder is
`buildIamWorker` of `@fabrika/iam/fabrika.config`, and the package carries `src/` (no tests) and both migration sets.
Its main entry is the Worker (`cloudflare:workers`), so the release's tarball smoke loads `@fabrika/iam/service`.

## Commands (this package)

```bash
bun run dev                 # lopata dev on :18191 (cannot hash passwords until lopata is raised to 0.30, below)
bun run oblaka              # regenerate wrangler.jsonc — never hand-edit it
bun run serve               # the long-running Bun server (src/node/server.ts)
bun run migrate:postgres    # apply migrations-postgres/
bun run prune:auth-log      # the cron one-shot (platform crontab drives this, not a timer)
bun test src/__tests__/entrypoint-isolation.test.ts   # the import-graph guard, below
```

## Two entrypoints, one body of code

|            | Cloudflare                                | Bun process                                      |
| ---------- | ----------------------------------------- | ------------------------------------------------ |
| entrypoint | `src/index.ts` (`cloudflare:workers`)     | `src/node/server.ts` (`Bun.serve`)               |
| `IamRpc`   | service binding on the `WorkerEntrypoint` | HTTP via `src/rpc-http.ts`, shared-secret gated  |
| membership | `PropustkaApplication` methods            | `src/membership-http.ts`, per-application key    |
| cron       | `scheduled()` → `runIamMaintenance`       | platform crontab → `src/node/prune.ts`           |
| migrations | `migrations/` (SQLite/D1)                 | `migrations-postgres/` via `src/node/migrate.ts` |

`src/app.ts` (routes), `src/rpc.ts` (the `IamRpc` object), and `src/cron.ts` are the shared layer and
import **neither** runtime. `src/index.ts` is the only file that may import `cloudflare:workers`;
everything under `src/node/` is the only code that may import `bun:*`/`node:*` or
`@fabrika/platform-node`. `src/__tests__/entrypoint-isolation.test.ts` walks both import graphs and
fails if that stops being true — it is the guard, not documentation of one.

## Invariants

- **IAM is served through its service contract, `src/service.ts`, and nothing else** (ADR-0022
  "Installation entries"). `createIamApp` is `serveService` over `iamServiceContract(iamServiceOptions(options))`:
  a switched-off transport (management `/rpc/*` with an empty `rpcKey`, mint `/auth/mint/*` with an empty
  `proxyKey`, the applications' `/membership/*`, liveness) has no row, and `/auth/mint` and `/rpc` are
  reserved, so none of its paths falls to a broader row. Every row is `protocol`, because IAM authenticates
  each surface itself, so no row requires `X-Fabrika-Endpoint` and the private hops (Control's
  `HttpIamRpc` and admin gateway) carry whatever header they carry. On Zerops the platform proxy publishes
  `IAM_INSTALLATION_SERVICE_OPTIONS`' table; IAM's Cloudflare Worker stays unfronted, and there the table is
  only its router. `src/service.ts` imports only `@fabrika/app/service`, so strict consumers can import it.
- **AN APPLICATION BINDS `PropustkaApplication`, NOT THE DEFAULT EXPORT** (`src/index.ts`). It carries
  what an application's Workers call — the proxy's `mintToken`/`mintFromKey`/`exchangeAuthCode`, the
  SDK's `getJwks`/`listPrincipals`/`audit`, and the `IamMembershipRpc` operations — and nothing else. The default `Propustka` extends it with
  `issueKey`, `revokeKey`, device approval, `fetch` and the cron, for platform components only;
  `@fabrika/provider-cloudflare` refuses an application binding to it. Adding a method to the narrow
  class gives it to every application on the installation. `requestDelegation` answers `not_allowed` over a binding
  the deployer marked `props.worker: 'application'` (`binding-identity.ts`): only the proxy obtains a grant.
- **AN ENTRYPOINT CLASS HOLDS NO GETTER AND NO FIELD.** workerd serves every member of the prototype
  chain over RPC, getters included, and pipelines into what they return: a `get rpc()` made
  `env.IAM.rpc.issueKey(…)` callable through any entrypoint, and a `get iam()` returned the signing
  keys. Each method builds its surface with the module function `iamRpc(this.env, this.ctx)`.
  `index.test.ts` lists both classes' members.
- **`signInSignals` (`IamSignInSignalsRpc`, `src/sign-in-signals.ts`) IS SERVED ONLY BY THE FULL ENTRYPOINT**: the
  default `Propustka` class and the management `/rpc/*`, never `PropustkaApplication`, `/membership/*` or the proxy's
  `/auth/mint/*`. It takes no caller credential: the transport is the authentication, as for the other platform-only
  methods. It answers Operations' security alerts a bounded summary of one window of `auth_log` by `created_at`
  (`idx_auth_log_time`, at most a day): refused password sign-ins per known account, every counted refusal, and the
  privileged `allow` rows. What counts is decided per reason in `COUNTED_LOGIN_REFUSALS`, typed over `LoginRefusal`, so
  a new refusal reason fails the typecheck until it is decided there; the one counted refusal outside IAM's sign-in is
  `mintFromKey`'s `invalid_key`. No email, address or credential is in the answer.
- **Only the SHA-256 hash of a credential is stored** (`src/secret.ts`), for API keys, share links,
  and SSO sessions alike. Plaintext is shown once at issue. Compare digests with
  `timingSafeEqualHex`, never raw secrets.
- **IAM NEVER PICKS THE HEADER ITS CLIENT COORDINATE COMES FROM** (`src/client-address.ts`). Behind a
  balancer its socket peer is the balancer, and a forwarding header a caller can write is worse than
  no limiter because it looks like protection (backlog 21, 49). So each composition root names the one
  header its own ingress overwrites with the client's address — `CF-Connecting-IP` in `src/index.ts` (the
  Worker holds its own Custom Domain, so the hop in front of it is Cloudflare's edge) — and shared code reads
  that one and nothing else, through `clientAddressKey` (`@fabrika/auth-core`: an IPv6 client by its /64, the
  application runtime's rule). **Naming none is supported and means no per-client bucket at all**, never a
  guess. `src/node/server.ts` names what `FABRIKA_IAM_CLIENT_ADDRESS_HEADER` names (`IAM_CLIENT_ADDRESS_HEADER_VARIABLE`):
  the proxy's `X-Fabrika-Client-Ip` or nothing, any other name fails the boot. AWS sets it (its platform proxy trusts
  the balancer's subnets, so the proxy resolves the client), the local stack sets it (no balancer), Zerops does not:
  behind the Zerops balancer that header is the balancer for every client, and a bucket keyed on it is one
  installation-wide bucket. Never name a header the ingress does not overwrite with the client's own address.
- **`auth_log` AND `audit_events` STORE WHERE THE REQUEST CAME FROM** (`client_ip`, `user_agent`, migration 0050;
  `readRequestClient`, `RequestClient`). The address is the same header's, exact (an IPv6 address whole, RFC 5952
  text, `clientIpAddress`), never the /64 the bucket counts, and only for a request that is attributed (the proxy's
  secret, below); null wherever the composition names no header. The user agent is the caller's own word, control
  characters removed, at most `MAX_USER_AGENT_LENGTH` (512). The context computes it once (`IamAppContext.client`) and
  every sign-in, refusal, sign-out, terminal row and administrator record (`AdminContext.client`, `adminEvent`, the
  access row, `appPeople`) carries it; a row no client's request caused (a mint over a binding, a deploy's reconcile, a
  cron) has none. `audit.list` and `audit.listAuthLog` answer `clientIp` and `userAgent`.
- **A LONG-RUNNING IAM EXPORTS `auth_log` AND `audit_events` TO THE SINK `FABRIKA_IAM_AUDIT_EXPORT` NAMES**
  (ADR-0094, `src/audit-export/`, `src/repositories/audit-export.ts`, `src/node/audit-export/`, migration 0051). A row's
  place (`export_seq`) is given after it committed, by the one process holding the lease in `audit_export_state`, and
  every exporter write names the holder, so a fenced-out process writes nothing. After each takeover and each failed
  append the exporter reads the sink's last `seq` back before appending, and it renews the lease right before each
  append, which ends within half the lease: no gap, and a repeat only where the adapter's read-back lags (each line
  carries its `seq`). While a sink is
  configured, `pruneAuthLog`/`pruneAuditEvents` delete only rows the sink holds. A new column of either table reaches
  the export only when `src/audit-export/record.ts` names it. The Worker never exports. Adapters: CloudWatch Logs
  (`node/audit-export/cloudwatch.ts`) and S3 under Object Lock (`node/audit-export/s3.ts`, one object per batch written
  with `If-None-Match: *`).
- **THE AUDIT CORRELATION ID FOLLOWS THE SAME RULE** (`src/request-id.ts`). The root names the header:
  `cf-ray` in `src/index.ts` (no proxy strips a caller's `X-Request-Id` in front of the Worker),
  `X-Request-Id` in `src/node/server.ts` (the proxy deletes and re-injects it). Naming none means a
  generated id. Any value — header or `IamRpc` `requestId` (`src/rpc.ts`) — must pass
  `acceptRequestId` (≤ 64 chars, `[A-Za-z0-9._:-]`) or it is REPLACED by a generated id, never
  truncated and never refused. No unvalidated caller string reaches `auth_log` or `audit_events`.
- **ON THE BUN ROOT THE REQUEST ID COUNTS ONLY BESIDE THE PROXY'S SECRET** (`src/proxy-proof.ts`). IAM is not
  publicly routed, but anything on the platform project's private network can reach its port. So the platform
  proxy sends `X-Fabrika-Proxy-Secret` on IAM's route (the session owner's, from
  `FABRIKA_INSTALLATION_PROXY_SECRET_IAM`), and IAM holds the same variable. A request without a matching secret
  (digests compared in constant time) keys its client bucket on the one shared `UNPROVEN_CLIENT_ADDRESS` and gets
  a generated request id. **It is attribution, not an enforcement decision: a missing secret is never a refusal by
  itself**, though the shared bucket refuses once exhausted. An unset variable turns the check off, so the Worker
  root, the local stack before a reset and an installation before the deploy that writes the secret behave as before. The platform
  proxy sends the same secret on every installation service's route, and Control's console gateway relays the
  console's request to `/admin/*` with its headers, so an administrator's records carry the proxy's request id and
  client address; a hop Control makes on its own (an approval's step-up) carries none and gets a generated id. A short
  value fails the boot like the transport keys. The Zerops deploy derives the value from `FABRIKA_IAM_PROVISIONING_KEY` (ADR-0022 rule 5).
- **The per-client bucket decides admission from the RETURNING of the statement that increments it.**
  The account and deployment-wide buckets read first and record afterwards, which a concurrent burst
  walks straight through; that is tolerable for a key an attacker cannot pick, not for the one bucket
  whose job is to bound a burst. It counts every attempt (a decision taken before the work cannot know
  the outcome) and a successful login does not clear it — `clearLoginFailures` is the account key
  only, or one valid credential would zero the bucket between bursts.
- **A known-device cookie exempts a password login from the client, account and deployment-wide buckets**
  (`auth/known-device.ts`, `Signer.signInternal`, audience `fabrika:iam:known-device`). It is
  `__Host-fabrika_device` (outside the `__Host-px_` prefix the Caddy proxy strips upstream), set only on a recorded password or e-mail login, and exempts only a login for the principal it names. That
  login spends the device's own bucket instead (`password-login:device:<id>`, 10 / 15 min), taken atomically before the
  check like the client bucket and cleared by a successful login; once it blocks, the attempt is throttled as if no
  cookie were sent. A known device's attempt is not recorded in the other three. They are keyed
  on a value anyone can pick or share, so without the exemption one client locks out a known account, or every password
  user behind one address. A request for a sign-in mail and a code from such a browser spend buckets of their own the same
  way, with no fallback to the shared ones (`auth/email-sign-in.ts`).
- **ONE MAILBOX RULE. `principals.email` is the NORMALIZED mailbox and nothing else; the spelling a
  human or an IdP used lives in `label`.** `PrincipalRepository` is the only place that applies
  `normalizeEmailIdentity`, so every caller may hand it any spelling, and every comparison is plain
  equality. Never ask the engine to case-fold an identity — SQLite's `LOWER()` is ASCII-only where
  Postgres's is full Unicode, so `LOWER(email) = LOWER(?)` used to make the BACKEND decide whether two
  addresses were one person. `principal_email_claims` is the second lock over the same rule and moves
  with a principal whose address changes. A move to another mailbox, at an OIDC sign-in (`refreshUserLabel`) and over SCIM
  alike, ends what `mailboxMoveChanges` (`src/repositories/mailbox-move.ts`) names; at a sign-in that moves between two bootstrap mailboxes the password stays. A user's token carries `principals.email` as its `email` claim
  (`mailboxClaim` in `src/tokens.ts`, on a session's and a user key's token alike), which an application reads as
  `ctx.principal.email` and mails; never put `label` there.
- **The OIDC flight cookie is signed AND `__Host-`** (`__Host-fabrika_oidc`; `Signer.signInternal`, audience
  `fabrika:iam:oidc-flight`). Its `state` cannot authenticate itself — whoever writes the cookie writes
  `state` too. The signature proves IAM issued the flight; the prefix proves this browser holds it, because
  a sibling host under a shared domain can toss in an attacker's validly signed flight under any other name.
  The callback never reads the legacy `px_oidc`. Every terminal outcome of `/auth/callback`, success or
  failure, clears both.
- **A handoff code is bound to the browser that started it.** The app proxy sends IAM an S256
  challenge and keeps the verifier in a host-only `__Host-` cookie. IAM integrity-binds the challenge
  into the hashed one-time code and requires the verifier during redemption. Consume the code before
  comparing the verifier: every redemption attempt remains single-use, including a wrong proof.
- **A proxy JWT proves identity across a first-party gateway, not IAM authority.** Control receives
  the short-lived app-audience token after the browser session stops at the proxy and forwards it as
  a bearer to IAM admin. IAM verifies its issuer and signed audience, then resolves the principal's
  IAM permissions live. Never authorize IAM from the token's calling-app `perms` snapshot.
- **ADMINISTRATION HAS ONE TRANSPORT. `/admin/*` REST IS A CLOSED PROVISIONING SURFACE.** Four
  operations: `GET|PUT /admin/apps/:app/schema` (a deploy's `reconcileSchema`, which runs outside
  the installation and has no service binding) and `POST /admin/api-keys` +
  `DELETE /admin/api-keys/:principalId` (the first machine caller, bootstrapped before a console
  exists). Every other `/admin/*` path is 404. About two dozen REST operations used to mirror
  `/admin/rpc` procedure for procedure with no caller at all, and each was a second place an
  authorization check could be forgotten (SEC-11) or an internal message could leak (CORR-4). Adding a route back means
  showing no `/admin/rpc` procedure can serve the caller — otherwise "policy, audit and
  hidden-object behaviour must not diverge by transport" becomes a property somebody has to
  maintain again. `extractCredentials`/`resolveAdmin` live in `admin/router.ts` and are shared by
  both, so the caller is resolved once.
- **`/admin/*` IS BEARER-ONLY.** `resolveAdmin` accepts a registered-audience proxy JWT (what
  Control's console gateway forwards as a bearer), a `px_` key, or the resource token of the command-line client's
  `admin` device grant, and reads no session cookie. The grant's token (`resolveAdminGrant`; resource
  `<issuer>/admin/rpc`, which `withIamAdminResource` adds to every OAuth configuration) is checked live through
  `grantAuthority`, carries the person's live permissions narrowed to `iam.admin`, and resolves with `session: false`
  and `grant` set, so every session-only procedure refuses it and every record it causes names the grant as its actor
  (`adminActor`). The REST provisioning routes refuse it (401), and a grant whose person no longer holds `iam.admin`
  is 403 at every procedure. Such a grant lasts one hour at most: the device page offers and accepts nothing longer, and
  `grantCeiling` refuses a longer one (ADR-0049 rule 2). The JWT must be a
  signed-in session's (`AccessTokenClaims.session`): one the proxy minted from a `px_` key is 403 before any permission
  is resolved, because the key's grants narrow it and the live IAM permissions would not. Device approval
  (`device.ts` `human()`) applies the same rule, for the same reason. With
  no ambient credential there is nothing for a CSRF check to defend, so IAM keeps no admin-origin
  registry. A bearer request without an `Origin` passes; admission of a console session is the
  proxy's (`Sec-Fetch-Site`, ADR-0022 rule 3), before Control's gateway forwards it. A request with no bearer is
  401 in every environment — there is no credential-less local caller.
- **REVOKING AN IAM SESSION REVOKES EVERY APP SESSION DERIVED FROM IT, AND THAT IS A JOIN, NOT A
  SWEEP.** `getActiveSessionByHash`/`ById` join to `parent_session_id` on every lookup, so a child
  stops resolving the moment the parent carries `revoked_at` — its own row is never rewritten, which
  is why `sessions.revoke` is one statement and why a child can read `active` in `sessions.list`
  while its parent is dead. Never "fix" that by walking children: IAM cannot set a cookie on the
  hosts they belong to, and the walk would be the thing that races.
- **A SESSION IS USABLE ONLY WHILE THE INSTALLATION STILL ENABLES ITS METHOD.** `sessionUsable`
  (`src/auth.ts`) is checked at USE — at mint and at `currentSession` — because
  turning OIDC or password off changes what the NEXT login may do and nothing about the thirty days
  already issued. The local-dev bypass carries its own `authentication_method` (`local_dev`) instead of an
  exemption inside the predicate: a local composition runs OIDC off, so
  "refuse an `oidc` session when OIDC is off" would have disabled the bypass itself. Anything that
  seeds a session must therefore name a method that composition enables — `src/node/browser-identity.ts`
  seeds `password` for exactly that reason. An `email` session is also refused once its person is not one the method is on
  for (`sessionAllowed`: `email_sign_in_at` and `EMAIL_SIGN_IN_FOR`), checked beside `sessionUsable` at every such use.
- **AN OIDC LOGIN IS USABLE FOR THE INSTALLATION'S CAP AFTER ITS SIGN-IN, AND THE CAP IS MEASURED AT USE**
  (`sessionUsable`/`sessionEndsAt`, `src/oidc-session.ts`, `Config.authentication.oidc.sessionCapSeconds`):
  `OIDC_SESSION_HOURS` (deploy var `FABRIKA_IAM_OIDC_SESSION_HOURS`, default 12, whole hours 1–720, anything else fails
  the boot in `buildServices` and `node/runtime.ts`). The sign-in is `signed_in_at`, which the session lookups and lists
  select as the PARENT's `created_at` for a child, so a console session opened an hour ago from a 13-hour-old login is
  refused; never measure it from the child's own row. Measuring at use ends logins issued before the cap was lowered; a
  new OIDC login also stores the cap as its `expires_at` and cookie `Max-Age`, a mint and an OAuth refresh clamp
  their token to `sessionEndsAt`, and `sessions.list` reports a capped login `expired`. Password logins are not capped.
- **A VISIT IS RECORDED IN `mintToken`, AFTER THE ANSWER, AND MOVES THE END OF AN E-MAIL SESSION ONLY** (ADR-0102,
  `recordVisit` in `tokens.ts` and in the session repository). A mint whose session or its login was last visited more
  than a day ago (less for an e-mail session of a day) returns `visit`, which the caller runs in `waitUntil`: it writes
  `last_used_at`, and for the e-mail method the new end, of the child and its login, in one `UPDATE` that decides by
  each row's own values, the end a new child took over from its login among them. The end is the installation's days
  from now, at most `EMAIL_SESSION_CAP_SECONDS` after the sign-in, and `sessionEndsAt` measures the days again at use,
  so a lowered setting ends older sessions. The cookies last until that cap (`cookieEnd`), because nothing can write
  them later; the row decides. An `ephemeral` session never moves, its cookies have no `Max-Age` on IAM's host and,
  through `ExchangeAuthCodeResult.ephemeral`, on the application's.
- **A SESSION ASSERTED AT A TERMINAL MINTS `(person ∩ ceiling) ∪ terminal`, ONLY FOR ITS ASSERTER** (ADR-0067 §4,
  `mintToken`). Each person entry is narrowed by the asserter's ceiling patterns it overlaps (`narrowPermissions`, as an
  OAuth scope narrows: a `*` under `a.read` keeps `a.read` with the entry's scope), then the terminal principal's own
  grants at the app follow with source `terminal`. Any other audience,
  a platform audience even as the asserter, a revoked terminal, an asserter the profile no longer lists and a disabled
  terminal principal are `invalid_session`. `exchangeAuthCode` copies `terminal_id`/`asserted_by` to the child and
  refuses a code for another app; `resolveAdmin` refuses a token carrying `terminal`, because it re-resolves the
  subject's own permissions. Mint and redemption `auth_log` rows take both values from the session row. A membership
  operation holds a token carrying `terminal` to `permissionsOnTerminal` (the same set, live), not to the person's own
  permissions, and refuses it (`invalid_token`) once the terminal could no longer mint there.
- **A TERMINAL IS ENROLLED BY A BROWSER, NEVER OVER `/admin`** (ADR-0067 §1, `auth/terminals.ts`). `/auth/terminals/enroll`
  needs a current login holding `iam.terminals.manage` at IAM; its same-origin POST writes, in one batch, the `service`
  principal, the `terminals` row (5-minute TTL, no asserter), the revocation of that login with its `logout` row and
  `iam.terminal.enrol`, then sets `__Host-px_terminal` (hash stored, 400 days, the browser's cap) and clears the login
  cookie. `terminals.*` of `/admin/rpc` (list, setProfile, revoke) require `iam.admin`; an asserter is a registered app
  that is not a platform audience. A terminal is not an API key: `apiKeys.*` neither list nor address one.
- **ONLY AN APP THAT DECLARES AN IDENTIFICATION PAGE IDENTIFIES PEOPLE AT A TERMINAL** (ADR-0067 §2). The schema
  reconcile stores the vocabulary's `terminal.identify` in `app_terminals` (`appSchema.getTerminalIdentifyPath(app)`,
  null when undeclared). Only a framework that knows terminals compiles the field, and only such a framework parses a
  token whose `perms` carry source `terminal`, so the row is what admits an asserter. The identification operations'
  wire is `IamTerminalRpc` (`@fabrika/auth-core`'s `terminal.ts`).
- **ONLY IAM ISSUES A TERMINAL'S CODE, AGAINST THE HANDOFF THE PROXY STARTED** (ADR-0067 §3, `identification.ts`). With no
  current login, `/auth/login` turns a terminal cookie into an identification (2 minutes, id hashed) holding the whole
  handoff, and 302s to the app's identify path on the handoff's return origin. Every bounce writes a new
  identification and its `auth_log` row, unthrottled: only an enrolled terminal's browser reaches it, an open one
  cannot be reused (IAM keeps only the id's hash) and the prune drops expired rows. The application's
  `inspectIdentification`/`assertIdentity`/`cancelIdentification` (the membership transport, `PropustkaApplication`)
  are pinned to the calling application by the transport: the membership key's app over HTTP, the binding's `ctx.props.app`
  (written by the deployer, `binding-identity.ts`) over `PropustkaApplication`, and the credential must verify for that
  app; a credential's `aud` alone proves nothing. Every dead id is `not_found`. `assertIdentity` consumes it and writes a login
  no browser holds (`terminal_assertion`, the terminal's TTL) with its `auth_log` row, in one batch guarded by the
  consumption (`consumedFor`), and answers IAM's completion URL, never a code. `/auth/terminals/complete` issues the code
  (`handoffLocation`) only to the browser holding the identification's own terminal cookie, once, within
  `COMPLETION_TTL_SECONDS`, while the login is valid.
- **`/auth/terminals/release` AND `/auth/terminals/complete` ARE CROSS-SITE `GET`S THAT CHANGE STATE**, the exceptions to
  `sameOrigin` below: the application's proxy sends the browser to the release from its sign-out, and the application
  sends it to the completion after its assertion. The release (`terminals.release`) increments the terminal's
  `generation`, ends its pending identifications and revokes its sessions in one transaction, and only after the
  redirect passed the app's return-origin registry. A login carries the generation of its identification and the
  validity join requires it to be the terminal's, so an assertion racing a release yields an invalid login. The completion completes only an identification its application
  already asserted, for the terminal whose cookie the browser holds.
- **WHICH APP'S PROXY TOKEN MAY ADMINISTER IS A REGISTRY.** `ADMIN_AUDIENCES` (deploy
  var `FABRIKA_IAM_ADMIN_AUDIENCES`, comma-separated app ids) is the `aud` allowlist `resolveAdmin`'s
  JWT branch checks; unset means the console gateway's own app id (`vozka`), explicitly empty means
  no JWT may administer at all. It has to be registered because EVERY application receives the injected
  `X-Fabrika-Token` in cleartext, so an unpinned audience let any app replay an administrator's token
  against `/admin/rpc`, and nothing else stands in the way of a bearer. A malformed entry is refused
  at boot.
- **A `px_` CREDENTIAL IS BOUND TO AN APP.** `credentials.app` is what `resolveCredential` checks at
  every mint. It is REQUIRED on an anonymous credential (a share link): its inline grants are frozen
  at issue and were delegation-checked against one app, so without the binding authority granted at
  one app was spendable installation-wide. A principal-bound credential may be cross-app (`NULL`) —
  it carries no frozen authority and its permissions resolve per app through `grants`. An app
  mismatch is reported as `invalid_key`, never as a distinct reason.
- **AN API KEY'S PERMISSIONS ARE ITS SERVICE PRINCIPAL'S GRANTS, RESOLVED AT EVERY EXCHANGE.** Both provisioning paths
  (`apiKeys.provision`, `issueKey`'s service mode) write the principal, one grant and a credential with no inline grants,
  so `resolveCredential` reads the grants live. Editing a key is `grants.create`/`grants.update`/`grants.delete` on its principal, an
  installation administrator's only (`requireGrantablePrincipal`), under the rules provisioning applies; the secret
  stays. A token minted before the change keeps its `perms` until it expires (`DEFAULT_TOKEN_TTL_SECONDS`, the
  proxy's cache included). A grant at an app other than the credential's binding never reaches the key's token.
  A key whose issuer is not its principal is delegation (S8): `issueKey` stores the grant and the key ending no later
  than the issuer's supporting grants, and every mint narrows the key to what its issuer still covers at the app
  (`issuerCoverage`, `src/delegation.ts`); a disabled or missing issuer is `invalid_key`. An issuer holding `iam.admin`
  covers everything, and `provisioning-admin` is a named exception.
- **EVERY KEY `issueKey` WRITES EXPIRES, AT MOST 30 DAYS OUT** (`MAX_KEY_LIFETIME_SECONDS`,
  `@fabrika/auth-core`), in all three modes — service, standalone, self-bound. A self-bound key
  carries the issuer's live permissions, so without a bound a 300-second access token could mint a
  permanent credential from itself; a service key is a new principal and a share link frozen
  authority, and neither may outlive the bound either. 30 days is the longest any current caller
  asks for (the builder's device-authorized key; `fabrika control key issue` requires
  `--expires-in`). The device repository caps its keys with the same constant,
  and an approval caps the key further at the approver's authority deadline (S8). `apiKeys.provision` (and
  `POST /admin/api-keys`) refuses a machine caller (a key, the admin device grant) an expiry later than the same bound,
  or none; a person in a signed-in session (`adminIssuer(c).person`) chooses any future expiry or none, and the grant
  takes the key's (ADR-0083 §8); `provisioning-admin` is exempt, and its local-stack machine key does not expire;
  `apiKeys.rotate` keeps the key's expiry unless it states one, under the same rule for the caller, and refuses a
  machine caller a kept expiry that is none or past the bound.
- **A MACHINE CALLER'S KEY ISSUANCE MEETS THE ENVIRONMENT'S `credentials` MODE** (ADR-0083 §8,
  `src/credentials-gate.ts`, `requireCredentialsMode` in `src/admin/context.ts`). Every issuing path
  (`apiKeys.provision`/`rotate`, `shareLinks.issue`, `workloads.issueKey`, `membershipKeys.issue`, `issueKey` for
  someone else) asks `credentialsRefusal` before it writes. A person in a signed-in session (`session` claim, `user`,
  no OAuth, link or terminal claim, at a registered admin audience, as `resolveAdmin` counts one; `ResolvedCaller.person`
  on the RPC path) and `provisioning-admin` pass; anyone else is refused (403) where the strictest environment
  the key acts in is `person` or `refuse`. An `<app>@<env>` id is one environment; an admin audience every environment
  of its `app` scope's application, or all; a cross-app key all. A missing mode, an id with no known environment, and
  a key reaching every application whatever the known modes (IAM cannot know an application registered later) read as
  `person`. Every application such a key reaches counts its `<app>@prod` too, existing or not, because `prod`
  starts protected and a key keeps acting in one created after it. IAM itself, Operations and plain ids are not judged. A new issuing mutation joins the gate and the
  table in `admin-rpc-approval-categories.test.ts`.
- **A MACHINE CALLER'S WIDENING OF A KEY MEETS THE SAME MODE.** Each of these judges where the keys it widens act, before
  it applies or waits as a grant request; the provisioning key, which every deploy reconciles with, keeps its rule.
  - `grants.create` and `grants.update` to a service principal judge the grant's reach (`requireKeyGrantMode` in
    `src/admin/grants.ts`).
  - `policies.create`, `policies.update` and `PUT /admin/apps/:app/schema` change what every holder of a role holds (a
    grant names its role by key alone, so a policy created under a deleted role's key reaches the keys still naming it);
    whether the change widens a key is not judged, so a machine caller is refused wherever the application's mode is not
    `off`. At IAM's own audience they are installation administration and not judged (ADR-0083 §9): a machine caller
    holding `iam.admin` may give a policy there `iam.admin`, which widens the keys its holders issued.
  - `principals.update` re-enabling a disabled principal: a service principal's grants, judged as `apiKeys.rotate` judges
    them; a workload principal's (a job, a webhook, a connector) own environment, whose schema declares what it holds.
    Disabling narrows and is not judged.
  - A key issued for another principal holds no more than its issuer covers (`issuerCoverage`, `issuerAuthority` in
    `src/delegation.ts`): nothing while the issuer is disabled, its whole set while the issuer holds `iam.admin` at IAM,
    otherwise what the issuer holds at the key's application. So `issuedKeysReach` in `src/credentials-gate.ts` judges
    every live key a principal issued for someone else, share links aside, when any principal, a user included, is
    re-enabled, and on a grant to any principal: a global `iam.admin` grant at IAM, or its extension, for every key bound
    to another principal; a grant at an application for what those keys hold there; a cross-app grant for all of them.
- **A KEY LISTS EXACT ACTIONS OF ITS APP'S CATALOG, NO WILDCARD.** `issueKey` refuses `*` and
  `prefix.*` in every mode and requires each action verbatim in `app_actions`, before delegation —
  so an issuer holding `*` still cannot mint a key for an action the app never declared, and a key
  never grows when the app declares more. (Policies and grants keep their pattern rule; that is not
  this.) No current caller issues a wildcard key: the builder's device keys are written by the device
  repository with exact actions, and the CLI passes the operator's list. An expiry or action refusal
  is `not_allowed` over RPC and a 400 naming the problem on the admin share-link path
  (`IssueOutcome.problem`).
- **A WORKLOAD KEY CARRIES EXACTLY WHAT THE SCHEMA DECLARES FOR ITS WORKLOAD (ADR-0022 "Principal kinds").** A job,
  webhook or public procedure principal (kind `public`, named by its full endpoint id, ADR-0063) is a `service` row (`external_id` `workload:<app>:<kind>:<name>`) with a `workload_principals`
  row naming its kind; a token minted from its key has `ptype` = that kind and `workload` = its name.
  `resolveCredential` resolves it to the actions of its `app_workloads` row (written by the schema reconcile from
  `AppSchema.workloads`, contract applications only, exact catalog actions), app-wide, and to nothing without one. A
  reconcile that drops a workload revokes its keys in the same batch. A `public` workload needs at least one action,
  and the reconcile refuses a schema in which any application role grants one of its actions, so a role change cannot
  widen what anyone may cause.
- **A WORKLOAD PRINCIPAL RESOLVES NO GRANT ON ANY PATH, AND HOLDS NONE.** The one grant read every permission goes
  through, `getActiveGrantsForApp`, excludes workload principals in its SQL; `createGrant` and
  `createRoleGrantUnlessHeld` throw `WorkloadGrantError` for one, and `grants.create` answers 409 before anything else.
  A workload token is refused before any permission is resolved: by `resolveAdmin`'s token branch, by `resolveCaller`
  for every management and membership operation. The one exception is `resolveJobOrMemberCaller`, for `issueLink`,
  `revokeLink` and `signOut` only: it admits a **job**, which `membership.ts` then holds to its current declaration
  (`app_workloads.issues`, reconciled from the approved artifact's `issues`): it issues only links of that mount,
  with its declared actions app-wide (never more than its token carries), and revokes only links it issued of that
  mount. Without the declaration, for another mount, another app, and for every webhook, public or connector token, the answer
  is a refusal. `createLinkCredential` inserts a job's link only while the job's whole checked declaration still holds. An
  issuing job is app-wide for its mount: the link is bound to one object, the job is not. `apiKeys.list`, `get`,
  `rotate` and `revoke` do not see workload principals.
- **AN APPLICATION SIGNS A PERSON OUT OF THE INSTALLATION ONCE PER REQUEST** (ADR-0104 §6, `src/sign-outs.ts`,
  `app_sign_outs`). A person asks on their own live browser session (the token's `sid` is looked up, so a token that
  outlived its session is refused), for themselves or, holding `app_members.sign_out` globally, for a holder of any role
  of the application. A job asks only while `app_workloads.finishes_sign_outs` is set, and only for a request its
  application says a person made: IAM checks that person's authority as it is now. `SignOutRepository.confirm` records
  the request, its audit row, the end of every session, of every open sign-in by mail and of every sign-in that waits for
  its second factor in one batch, and a repeat of the id answers the first time. A job's request asked at or before an earlier sign-out of the person answers that one's
  time (`endedSince`), and what is not the person's own click counts towards `MAX_SIGN_OUTS_PER_HOUR`; both are judged
  in the batch, behind the person's row lock. Every way a person is signed in must resolve through a `sessions` row: a
  new one that does not has to end in that batch, as the attempts of ADR-0102 do.
- **AN APPLICATION WITHOUT A BINDING CALLS `/membership/<method>`, AND ITS KEY ONLY PINS THE APPLICATION** (ADR-0022
  rule 6, `src/membership-http.ts`, mounted by the Bun composition only). The bearer is the environment's membership
  transport key (`membership_transport_keys`, hash only, no `credentials` row, so no `px_` path finds it and it mints
  nothing); a call whose `app` is not the key's is `not_allowed` before the operation runs. It serves `createScope`,
  `assignMember`, `revokeMember`, `listMembers`, `listAppMembers`, `findMember`, `issueLink`, `revokeLink`, `signOut` and `memberChanges`, never `requestDelegation`: only the
  proxy obtains a grant. The caller is still the token in the body. `membershipKeys.issue` (admin RPC) issues a key
  for an `<app>@<env>` id only, ≤30 days, numbered after every earlier key of the id
  (`membership_transport_key_counters`), and deletes only a key numbered below `keep` or issued on top of one below it
  (none without a known `keep`), so a concurrent issuer's key that may be recorded survives. Every reconcile of a whole
  schema deletes the app's keys in its batch while the app has no use for them (`dropUnusedKeysStatements`): no delegated
  endpoint, link mount, dimension that lists its members, people of its own (`app_members`), terminal (`app_terminals`),
  job that finishes sign-outs and job that declares `memberChanges` (the schema holds no per-endpoint list fact, so a
  members-declaring dimension keeps the key). What Control writes ahead of a publish says so (`?beforePublish=1`) and
  deletes no key: Control issued the coming version's before, and that write may declare neither its job nor its use of
  the transport.
- **`workloads.issueKey` REVOKES ONLY A KEY NO RECORD CAN NAME ANY MORE, never by a clock.** It creates the principal on
  first use and issues a key of at most 30 days under the workload's next number (`workload_principals.key_seq`,
  incremented in the issuing batch, so issuances of one workload take turns on that row; `0055_workload_key_sequence.sql`).
  The key records the number of `keep`, the credential id Control has recorded, as its parent. It revokes the keys numbered
  below `keep` and the keys issued on top of a key below it; it never revokes `keep`, a key issued on top of `keep` (a
  concurrent issuer may record that one), or anything when `keep` is null or unknown. Control replaces a record only with
  a key issued on top of it, so a late issuer that names a replaced key revokes nothing recorded since, whatever clock
  or second the keys were stamped in. An orphan of a failed record goes with the issuance that keeps the key recorded
  after it. A key issued before numbering counts as 0. `workloads.revokeKeys` with `through` revokes only keys numbered
  no higher than that credential, so a late revocation cannot reach a key issued for a record created again since.
- **A REQUESTED KEY LEAVES IAM ONLY ENCRYPTED TO THE AGENT'S PUBLIC KEY** (ADR-0083 §8, `apiKeys.provisionRequested`,
  `src/key-delivery.ts`). Control calls it when a person approves an agent's `credentials` request, with that person's
  console token: a signed-in session only (a key, the provisioning key included, is 403), `iam.admin`, the checks of
  `apiKeys.provision`, exact actions, an expiry at most 30 days ahead. The plaintext is encrypted before the answer (JWE
  compact, `ECDH-ES` with `A256GCM`, `kid` the recipient's RFC 7638 thumbprint) and is never stored, logged or audited.
  The approval request's id is the idempotency key: `requested_api_keys` (written in the issuing transaction) keeps the
  JWE, so a repeat answers the same key and issues no second, and a repeat that asks for something else (by
  `input_digest`) is a 409. `apiKeys.requested` answers that row to any `iam.admin` caller (Control uses the provisioning
  key), which is how Control follows an execution whose outcome it did not see; it revokes an unfetched key with
  `apiKeys.revoke`. IAM clears the JWE (the row stays, keeping the idempotency key) when Control reports the key fetched
  (`apiKeys.requestedFetched`, the provisioning key only) and in the maintenance pass once the key expired or the
  credential the JWE holds (`credential_id`) is revoked, rotated away or expired (`clearDeadRequestedKeys`);
  `apiKeys.requested` then answers `jwe: null`, and a
  repeat of `provisionRequested` is a 409. The records
  (`iam.apikey.create`, `iam.grant.create`) are the approver's and name the request and its requester.
- **`POST /auth/workload/token` IS PUBLIC, SO ITS COST IS BOUNDED BEFORE ANY LOOKUP** (`src/workload-token.ts`). In
  order: the key's exact format (`px_` + 27 base64url characters; no body is read without it), the body `{ app }`
  read to at most 4 KiB (`readBoundedText`, 413 past it), the per-client bucket of the password and device routes
  (`recordLoginFailure`, only where the composition names a client address; none otherwise, never a guess; 429), one
  lookup by the key's hash. `mintFromWorkloadKey` checks the kind and the app
  before it reads anything about the principal, so an absent, revoked, expired, disabled or non-workload key all
  answer the same `invalid_key`. A refusal writes no auth-log row; refusals are one aggregated warning per minute. A
  storage failure is a 503, never a refusal.
- **AN APPLICATION TOKEN CARRIES ONLY THE GRANTS OF ITS OWN APP ID (ADR-0022 rule 6).** Every
  permission question goes through `resolvePermissionsAt` (`src/resolve.ts`): a cross-app (`NULL`)
  grant and the bootstrap `admin` reach a token only when the app is a PLATFORM AUDIENCE
  (`Config.platformAudiences`: `propustka`, `vozka`, `operations`, plus every `ADMIN_AUDIENCES` entry).
  An application's id is `<app>@<env>` (`appEnvironmentId`, `@fabrika/auth-core`), so a grant, role or
  key of `notes@stage` never reaches `notes@prod`. The registry is separate from `ADMIN_AUDIENCES`
  on purpose: Operations is a platform service, not an admin gateway. Never resolve permissions with a
  hand-rolled grant query — the admin views and the delegation checks call the same function.
- **AN APPLICATION ISSUES NO CREDENTIALS.** `issueKey` and `revokeKey` answer `not_allowed` to every
  caller whose verified app is not a platform audience, the provisioning key included, on the binding
  and over `/rpc/*` alike (one `createIamRpc` object serves both). So does `listPrincipals`: an
  application lists the members of one value with `listMembers`.
- **A CONTRACT APPLICATION LISTS EXACT ACTIONS ON EVERY WRITE PATH (`src/contract-rules.ts`).** A
  schema reconciled with `contract: true` (`contract_apps`, written in the reconcile's own batch) makes
  IAM refuse a wildcard in its roles (`appSchemaSchema`), custom policies, grants — inline or through a
  role — provisioned keys and device keys. The one exception is the built-in `admin` granted to a person
  (`toPerson`): there it resolves to the declared actions minus the public procedures' (`listContractAdminActions`),
  never `*`; a service principal is refused it. The device exchange
  writes its grant by raw SQL (`repositories/device.ts`), so the rule is checked at approval, again
  at exchange, and inside the issuing batch's claim, which matches no row for a wildcard key of a
  contract application. A
  role declared with `member.scope` (`roles.member_scope`) is granted only in a value of that scope
  dimension, never globally — in EVERY app, contract or not. A cross-app grant is not checked: it
  reaches no application. Declaring a role a membership role while it has a grant outside its
  dimension is a 409 naming the grants, and a guard statement in the reconcile batch rolls it back if
  one was written after the check. Resolution is the third lock: such a grant contributes nothing.
- **AN EXTERNAL PRINCIPAL HOLDS ONLY GRANTS OF A ROLE ITS APPLICATION DECLARES EXTERNAL (ADR-0051).**
  `principals.affiliation` is `internal` (every service, every row before migration 0012) or `external`;
  `roles.external` is 1 only on a reconciled membership role (both `CHECK`ed). Three locks, like `member.scope`:
  every grant write carries `eligibleGrantSql` in the statement that writes (`repositories/grants.ts`, and the
  membership repository's assignment, acceptance and scope creation), after `externalGrantProblem`
  (`src/contract-rules.ts`) names the reason — so no inline permissions, custom policy, built-in role or cross-app
  grant for an external (on Postgres the condition holds the role row `FOR SHARE` to commit, which a reconcile's
  rewrite of the row waits for, and an acceptance rolls back if its grant writes nothing); an external issues only a
  self-bound key (`issueKey`, `credentialStatements`' guard, device approval and claim); a reconcile that declares a
  role not external while an external holds it is a 409 naming the grants, plus a guard statement in the batch; and
  `computePermissions` drops such a grant, and gives an external no bootstrap `admin` and no cross-app grant. OIDC never claims or creates an external principal: `resolveUserPrincipal`
  refuses it (`oidc_external_principal`), `claimInvitedUser` matches only an internal row, and the allowlist's
  known-principal bypass admits only an internal one. Only `principals.promote` (installation admin, audited) makes one
  internal, and it revokes the principal's sessions, spends its pending password actions, ends its open sign-in
  mails and clears `email_sign_in_at` in the same statement group (`promoteToInternal`): promotion widens what it
  reaches, a bootstrap mailbox to installation admin. No demotion.
  `principals.erase` (installation admin, audited by id only) deletes a DISABLED user (`erasePrincipal`), never an
  enabled one, a service, the caller or a bootstrap mailbox, and only `ERASE_AFTER_DISABLED_SECONDS` (in
  `@fabrika/iam-contract`, so the console waits the same) after the disabling: the revocation feed names a subject only
  from rows erasure deletes, so every proxy must have read the disabling first. Under the principal lock and only while
  the row is still such a user, it nulls `grants.granted_by` (grants it gave stay), REVOKES every key it issued for
  someone else before nulling `credentials.issued_by` (a key with no issuer resolves as self-issued, uncapped; a
  workload's key only loses its issuer, its authority never depended on one), DELETES every `membership_invitations` row
  sent to its mailbox (an open one would otherwise offer `create` on the same link, a new account with the invited
  role), clears `client_ip` and `user_agent` on its own `audit_events` and
  `auth_log` rows and sets their `principal_label` to the id (an application's `ctx.audit()` wrote the mailbox there;
  the rows stay, unlinked by `ON DELETE SET NULL`), deletes pending `grant_requests` about it, and lets the delete cascade
  to the rest, including `membership_invitations` it sent. A row an audit sink already received keeps its client there,
  and an application's own `diff` and `metadata` are beyond reach: erasure does not reach either (ADR-0094). A new table that references `principals` without an `ON DELETE` rule
  makes erasure fail until `erasePrincipal` handles it. Erasure keeps no tombstone, by decision: erasing forgets the
  person, so if single sign-on still signs them in and `admitted()` admits the mailbox, their next sign-in creates a new
  user with no grants, as for any newcomer. The confirmation tells the administrator to remove them at the identity
  provider first.
  On Postgres every transaction that writes more than one of a principal's rows among `principals`, `password_accounts`,
  `password_credentials`, `password_action_tokens` and `sessions` locks the principal row first
  (`principalLockStatements`): `promoteToInternal`, `refreshUserLabel`, `upsertCredential` (enrollment and login rehash),
  `completeAction` and action-token issuance. They wait at one row and never hold each other's; a new such writer must
  start there too. `disableCredential`, `secondFactors.reset`, `revokeSessionsForPrincipal` and `revokeOtherSessions` start
  with `endWaitingSignIns`, whose update takes the same lock. So does every write that removes a grant: its first statement moves `principals.grant_revision`
  on (`grantRemovalStatement`, `repositories/grants.ts`) — the admin `grants.revoke`, a membership revoke, a delegated
  revoke and every repository delete. The one exception, an API key's revoke, disables the principal in the same statement.
- **EVERY WRITE THAT ENDS OR RETURNS A PERSON'S ACCESS RUNS `accessChange` FIRST, IN ITS TRANSACTION** (ADR-0111,
  `repositories/access-changes.ts`, migration 0067). It is the one writer of `app_access_changes` (per application and
  person, the last time a grant was removed, a role withdrawn, or the person disabled, enabled or erased), and it reads
  what the write after it changes. `access-writers.test.ts` reads the sources and fails for a statement on `grants`,
  `roles` or `principals` that is neither beside `accessChange` nor listed there with the reason it changes nobody's
  access. On Postgres the locks go principal, schema revision, these rows, the rest. Grants given and grants that expire
  write no row: the reader finds them by `created_at` and `expires_at`. A write that gives a grant an OLDER `created_at`
  (an edit) names whom it gives access (`givenAt`), and one that declares a role names the grants it revives (`return`):
  no reader's window would find them. An erased person's rows go after 30 days (`pruneErased`).
- **`memberChanges` ANSWERS ONE JOB ABOUT ITS OWN APPLICATION'S PEOPLE** (`src/member-changes.ts`): the job whose
  reconciled declaration has it (`app_workloads.member_changes`), pinned to the transport's application. It names who holds or held a
  grant naming the application, or signed in to it, by id and state; about anyone else it says nothing.
- **A GRANT OF SEVERAL SCOPE VALUES IS ONE ROW PER VALUE** (ADR-0085, `repositories/grants.ts`). The rows share
  `grants.scope_set`, the grant's id; a grant of one value, and every grant before migration 0036, has none. Every
  reader of grants (resolution, membership, assigners, the unique indexes, deadlines) reads one value per row and
  needs no change; only the admin API groups rows (`grantSets`, `toGrantDto`) and addresses a grant by
  `COALESCE(scope_set, id)` (`getGrantSet`). A set is created (`createGrantSet`), replaced (`replaceGrantSet`, guarded
  by the principal's `grant_revision`, keeping the id and creation time) and revoked (`deleteGrantSet`) in one
  transaction with one record. Where grants wait (ADR-0083), a change of a set is ONE request: `grant_requests.scope_values`
  holds every value (`requestScopeValues`), and `applyRequest` writes, replaces or removes the whole set under its id,
  or nothing. A membership revoke of one value removes that row only, so the set shrinks. A
  dimension's listed values (`app_scopes.value_list`) are what the console offers; IAM never refuses a value outside
  them.
- **IAM ASKS AN APPLICATION FOR A DIMENSION'S VALUES WITH A 60-SECOND KEY THAT NEVER LEAVES IAM** (ADR-0085 §4,
  `src/admin/scope-values.ts`). `scopeValues.list` of `/admin/rpc` (one of `USER_ADMINISTRATION`) admits a user in a
  session whose administration covers the app (`requireManagedApp`), never a key. It reads the dimension's
  `app_scopes.value_source`, issues a self-bound key of that person bound to the app for
  `SCOPE_VALUE_KEY_TTL_SECONDS` whose inline grants are the person's entries of the source's action only, writes it
  with `iam.scope_values.read` in one transaction, and POSTs the procedure on the app's one registered return origin,
  https only (http in a local IAM), else `no_origin` (`sourceUrl`; `redirect: 'manual'`, 3 s, 256 KiB), so the application's proxy exchanges the key. Every failure of the application
  is `{ source: 'unavailable', reason }`, never an error. Never send the key anywhere else, log it, or widen its grants.
- **MEMBERSHIP IS EVALUATED BY IAM, AGAINST THE CALLER'S LIVE PERMISSIONS (`src/membership.ts`).**
  Every `IamMembershipRpc` operation resolves the caller from its own credential and never grants it
  more than that credential carries: a `px_` key is resolved live and downscoped by its own grants, and
  a token's `perms` (up to five minutes old) count only where `resolvePermissionsAt` still holds them —
  so a token minted from a read-only key stays read-only. An
  anonymous credential, a share link included, is never a member caller; a service principal creates
  no scope and manages no member (`userOnly`), which closes "a public procedure plus a job that invites the
  submitted email". Membership is ordinary role grants scoped to a value (compatible with backlog 91);
  a value is checked as itself, flat — "there" means that exact `(type, value)`, global grants included.
  Assigning needs the dimension's `members.manage` there, a role that the target role's `assignableBy`
  names, and every action of the target role there; revoking needs the same for every role it removes.
  `assignableBy` names membership roles of the same dimension or application-wide roles (no `member`, never a
  built-in); the assigning role counts held in that value, or for an application-wide role also as a global
  grant (`listAssigningGrants`, `ASSIGNING_GRANT` in `repositories/membership.ts`), so staff with a global
  role invite into any value. An external never holds an application-wide role, so it never assigns this way.
  A built-in role key (`BUILTIN_ROLE_KEYS`, `admin`) is never a membership role: the
  schema parser refuses it, and scope creation also applies `contractGrantProblem` to the creator role.
  Repeating an assign or a revoke answers the same result — an active grant is kept, an expired one is
  renewed in the same statement (backlog 82's 409 stays for
  the admin grant API); an `appPeople.grant` over an expired global role renews that row likewise, keeping its id. Every grant a delegation writes — an assignment, a self-assignment included, an accepted
  invitation (the inviter's grants read at acceptance), a scope's creator role and an `appPeople` grant — expires no later than the earliest
  expiry among the grants that authorize it (`delegationDeadline`, `authorityDeadline`; S8 of the authorization model). `listMembers` needs `members.list` there and shows ids and roles (an
  application's member directory); labels only to `members.manage`, or to `members.list` too where the dimension
  declares `directory: 'labels'` (`app_scopes.members_directory`) — a user's label spells its address; emails, last
  sign-ins and open invitations only to `members.manage`. A last sign-in is per application: the child session a
  handoff redemption opens writes `app_sign_ins` in its batch (`createSession`), never pruned with `auth_log`. `findMember` answers ONE principal for an endpoint on, in or below the
  dimension, from nothing the application asserts: the action must be one of the dimension's `lookups` (reconciled
  from the approved contract's `directories`, `app_scopes.members_lookup`) and the caller must hold it on the scope
  itself; IAM knows no containment below a value, so a grant on a contained object never counts. The answer is the
  member (label by the same rule) or `null`, the same for an unknown id.
- **AN APPLICATION'S OWN PEOPLE ARE ADMINISTERED BY ITS OWN ADMINISTRATOR, AS AUTHORIZATION, NOT ENFORCEMENT**
  (`src/admin/app-people.ts`, ADR-0022 rule 6). `app_members` (reconciled from the vocabulary's `members` and
  `directory`) names the action that manages and the one that lists the principals holding any role of the app
  (`APP_MEMBER_GRANT`: a membership role only in a value of its dimension, an external's only of an external role).
  `listAppMembers` needs `list` held globally and pages by principal id (`MAX_APP_MEMBERS_PAGE`); labels by
  `directory` or to `manage`, emails and last sign-ins only to `manage`. The `appPeople.*` procedures of `/admin/rpc`
  are one of the two exceptions to "every procedure requires `iam.admin`" (`admin-rpc-gates.test.ts` names both): a USER behind
  a session's console token (`AccessTokenClaims.session`, set only by `mintToken`; never a `px_` key, presented or
  exchanged by the proxy, whose own grants narrow it) holding `manage` globally at the app, resolved
  live there, grants and revokes the app's declared global roles (no `member`, no built-in, no custom policy) whose
  every action it holds globally, to a person IAM already has — never an invitation, which would let an application's
  administrator create a principal the OIDC allowlist's known-principal bypass admits. An app it does not administer
  and an unknown app are one 404. Each change writes `iam.grant.create`/`iam.grant.revoke` under the APP, in its own
  transaction, with `delegated: true` and no address, and only under the `DelegatedAuthority` its check read (the
  user's `grant_revision` and the app's schema revision, read first; principal rows first, then the revision row
  `FOR SHARE` on Postgres); a stale one writes nothing and answers 409.
- **A CONSOLE GRANT AT AN APPLICATION WHOSE GRANTS WAIT IS A REQUEST, AND A REQUEST GRANTS NOTHING** (ADR-0083,
  `src/admin/grant-requests.ts`). `app_grant_approvals` holds whether grants at an `<app>@<env>` id wait, and its
  `credentials` mode (null: not yet mirrored, read as `person`); only Control writes it (`grantApproval.set`, refused
  to every caller but the provisioning key), at Control's protection `revision`, and an older revision changes
  nothing. A call without `credentials` (an older Control) clears the mode, which then reads as `person`. There `grants.create/update/delete` and
  `appPeople.grant/revoke` run their checks, then write a `grant_requests` row and `iam.grant.request` and answer
  `pending`; a cross-app grant never waits. Nothing that resolves permissions reads `grant_requests`. An administrator
  of the app (`managesApp`), a person in a session and not the requester, approves (`grantRequests.decide`): the
  original checks run again as the approver, and `GrantRepository.applyRequest` claims the request (`pending` →
  `approved`, a fresh `decision_id`) and writes the guarded change with its own record in one batch; a change that
  writes nothing closes it `failed` in the same batch (no record exists). The requester may reject: a caller without
  an administration lists and withdraws its own requests only (`appPeople`), and decides nothing else (404). A request
  expires after `GRANT_REQUEST_TTL_SECONDS`.
- **A USER ADMINISTRATOR MANAGES THE PEOPLE OF APPLICATIONS AND STOPS AT THE INSTALLATION** (ADR-0058,
  `src/admin/user-admin.ts`). IAM's vocabulary is `IAM_APP_SCHEMA` (`@fabrika/iam-contract`), reconciled under
  `propustka` beside the console: `iam.admin`, `iam.users.manage` (global, or in `app` values `<app>@<env>`) and the
  `user-admin` role. `administrationOf` turns the caller into an `Administration` on `AdminContext`: `installation`
  for `iam.admin`, `users` for `iam.users.manage` held from a SIGNED-IN SESSION only (never a `px_` key, as for
  `appPeople`). The procedures in `USER_ADMINISTRATION` (`__tests__/helpers/admin-router.ts`) carry no `.require`;
  `context` refuses a caller without an administration. For a `users` caller: a grant write (`grants.create`,
  `grants.delete`) only at a registered app that is not a platform audience and is in its scope, never cross-app
  (`requireManagedApp`), never on a service principal, whose grants are an API key's (`requireGrantablePrincipal`),
  and with no "holds what it grants" rule, because nothing granted there reaches the
  installation; an action on a principal (`principals.update`, `sessions.revoke`/`sessions.revokeAll`, `passwords.*`) only when every active
  grant of that principal is one it could have written, and never on a service or a bootstrap mailbox
  (`requireActableTarget`); and never an invitation of a bootstrap mailbox, internal or external (`requireInvitableMailbox`). Without an email sender it receives no manual password URL: an enrollment or a reset
  answers 403, and only `iam.admin` receives one (`passwordDelivery`). Reads (`principals.list/get`, `sessions.list`, apps, roles, policies) are installation-wide
  (backlog 175), except `apps.signIns` (`admin/app-sign-ins.ts`): it leaves out every app outside `managesApp`, so a
  missing app is a refusal and one nobody signed in to answers null and zeros. It answers the last sign-in and the
  people of 30 and 90 days from `app_sign_ins`, never a principal; only a person has a row there (an external one and a
  disabled one too), since a key, a workload and a share link open no session.
  `apps.list` marks each platform audience `installation: true`. `user-admin.test.ts` is the witness, on
  both engines.
- **A MEMBERSHIP WRITE SPENDS A DELEGATION GRANT** (`delegation_grants`, ADR-0022 rule 6). IAM issues
  one only to a user principal, only for an endpoint the schema lists under `delegations`, bound to the
  caller, the endpoint and the request id, for `DELEGATION_GRANT_TTL_SECONDS`. It is consumed BEFORE
  its binding is compared, like a handoff code, and the endpoint's purpose and dimension are read from
  the schema again at use. One grant serves one operation, so a request makes one membership write.
  `listMembers`, `findMember` and the link operations take none: they spend no membership authority.
- **THE LAST CREATOR STAYS.** `createScope` records the value in `membership_scopes` and grants the
  creator role in one batch; a revoke removes a creator grant only while another principal holds the
  role there. Its batch first creates the value's `membership_scopes` row on demand (an administrator
  may have granted the role without `createScope`), then locks it with a row-locking UPDATE — the one
  lock statement both dialects share; D1 runs a batch serially anyway — so two concurrent revokes of
  the last two holders serialize (`membership-postgres.test.ts` fails without the lock).
- **AN INVITATION IS ACCEPTED ONLY BY THE OWNER OF THE INVITED MAILBOX.** Assigning by email always
  opens an invitation, also for an address a principal already has; IAM mails a one-time link
  (`#token=`, never in a log) and stores its hash. `/auth/invitations/accept` accepts it, same-origin,
  for the principal signed in on IAM's host whose normalized `email` equals the invitation's — the
  token proves the mailbox, the session the principal. The inviter's authority is checked again at
  acceptance against the declarations of one schema revision (`app_schema_revisions`, read BEFORE the check; every
  reconcile and custom-policy write increments it as its first statement), and the UPDATE that consumes the invitation
  writes only while that authority still holds (`checkedAuthority`, `InviterCheck`): the inviter not disabled, the
  revision unchanged, the inviter's `grant_revision` the one read before its live permissions (so the removal of ANY of
  its grants, one that only supplied an action of the role included, is seen), and its assigning grant in the value or
  global. On Postgres the batch first locks the inviter's
  principal row, then the revision row, both `FOR SHARE`, and the conditions then hold the assigning grant and the
  role row `FOR SHARE` (principal first, as every writer of a principal's rows starts); a D1 batch runs alone. A
  removal, a disable or a reconcile either commits first and the acceptance is `not_allowed` with the invitation still
  open, or waits until the acceptance committed. The guarded UPDATE stamps a fresh `acceptance_id`, and the grant is written in the same
  batch only for the attempt holding it — never on a timestamp a replay can share. Without an email service, an invitation is `invitations_disabled`; assigning an existing
  principal by id still works. Invitations live `INVITATION_TTL_SECONDS` (7 days). Every acceptance names the token's
  hash in its guarded write, so a resend (`invitation.resend`, `rotateInvitation`: a new hash and a new 7 days) ends the
  old link even mid-submission. An invitation's `company_label` and `message` are plain text, bounded by
  `invitationOptionsProblem` (`@fabrika/auth-core`), and reach the e-mail as `{{companyLabel}}`/`{{message}}`;
  `recipient_name` greets the person on the page and names no account.
  **IAM's words never promise a password the invitation does not offer.** `invitationAcceptance` (`enter`, `create`, `sign_in`,
  `no_account`) picks the catalog e-mail's sentence on how to accept, and the accept page's GET, which cannot see the
  token, stays neutral. A `no_account` invitation (no principal holds the mailbox, it creates none, and single sign-on
  is off or does not admit the mailbox) answers its POST without a session with a page naming the address and asking
  for an account, never a sign-in its owner cannot pass; the invitation stays open.
- **AN INVITATION CREATES A PRINCIPAL ONLY AT ACCEPTANCE, AND ONLY AN EXTERNAL ONE WITH NOTHING BEFORE IT** (ADR-0020,
  ADR-0051, `invitationOffer`, `acceptCreatingPrincipal`, `MembershipRepository.acceptAsNewPrincipal`). The offer is
  `create` only for an open invitation whose role is declared external, with password and e-mail enabled, a mailbox no
  principal holds and `organizationMailbox` does not name (a bootstrap admin, an exact `HUMAN_EMAILS` entry or a
  `HUMAN_EMAIL_DOMAINS` domain; `*` names nobody), and an inviter that can still give the role; then the accept POST
  without a password answers the set-password form and changes nothing. Its POST with the password writes in ONE batch,
  principal row first: the `external` principal (label = the invited mailbox, activated), its mailbox claim, the guarded
  acceptance, the grant, the enabled password account and verifier, and three records (`iam.principal.create`,
  `iam.member.accept`, `iam.password.enrollment.complete`). After the inviter's and the revision's locks, the principal
  INSERT carries the open invitation under this token hash, the same checked authority as the acceptance and the role's
  `external = 1` (`FOR SHARE` on Postgres), so a refusal writes nothing; a guard statement rolls the batch back if the principal ended without its grant. A mailbox claimed
  concurrently fails the unique mailbox and rolls back too (`account_exists` → sign in and accept), so two acceptances
  create one principal. Then the IAM session (`invitation_enrollment`) and the 302 to `landingUrl`. A browser signed
  in on IAM as anyone gets neither the form nor the creation (409, the invited address, sign out or another browser
  profile): the new session would replace its cookie silently while its applications keep the old identity. An existing
  principal, disabled or with password disabled included, never gets a password from an invitation. An assign to an
  external role for a mailbox `organizationMailbox` names is `internal_mailbox` before anything is written.
- **WHERE PEOPLE SIGN IN BY MAIL, THE CREATING INVITATION TAKES NO PASSWORD, AND NO INVITATION SIGNS IN AN ACCOUNT THAT
  EXISTS** (ADR-0102, `auth/invitation-by-mail.ts`, `invitation-pages.ts`; `auth/routes.ts` picks it by the installation's
  method, and `auth/invitations.ts` is untouched otherwise). The same `acceptAsNewPrincipal` batch runs with `password: null`:
  it sets `email_sign_in_at` and writes no password account. `POST /auth/invitations/inspect` only reads. For a mailbox with
  an account, and for a used or ended link, the page offers a sign-in mail, whose attempt carries `invitation_id`; it travels
  through the second-factor cookie (`iv`) to `issueSession`, which accepts it (`acceptAfterSignIn`) AFTER the session is
  written, under the checks of any acceptance. A refusal or a fault there never takes the sign-in away. An accepted
  invitation never sets `email_sign_in_at` on a principal that existed. A mailbox nobody holds that asks to sign in gets its
  open, creating invitation again (`reofferInvitation`): a new hash, the same expiry, charged to the installation's bucket
  BEFORE the old link is replaced, and looked up only after the answer. A message that did not go out puts the old hash
  back, and a first message that fails late removes only the invitation still under its own hash (`deleteInvitation`).
- **A PERSON SEES AND ENDS THEIR OWN LOGINS ON `/auth/account#sign-ins`, AND ONLY THEIR OWN** (ADR-0102,
  `auth/account-sign-ins.ts`). The list holds logins (`app IS NULL`) that `sessionUsable` and `sessionAllowed` would let in
  now, and never an address or a raw `User-Agent`: `sessions.client_label` and `client_country` are what IAM read at
  sign-in, the country only from `request.cf`, never from a header (`readClientCountry`). Another person's id, an app
  session's, an unknown one and an ended one get one answer, already ended (`isOwnSignIn`). Ending all the others or all ends the open sign-in mails too.
- **A SHARE LINK IS BOUND TO ITS MOUNT AND ITS CHAIN** (`credentials.link_mount`, `link_dimension`,
  `link_chain`). `issueLink` checks the chain against the schema's containment, requires an expiry of
  at most the mount's `maxDays`, stores the earlier of that and the issuer's authority deadline over every delegated
  action (a standalone anonymous key likewise), and requires the issuer to hold `issuedBy` and every granted action on
  some link of the chain; the grants are frozen on the object. Its token carries `link: { mount, chain }`
  and no `ptype`, and the framework re-checks the chain per request. `createLinkCredential` locks the
  mount row and inserts only while the schema still declares exactly what was checked (`CheckedLinkDeclaration`: the
  mount's dimension, grants, `issuedBy` and `maxDays`, the chain's containment, and an issuing job's actions and
  `issues`), so a reconcile in between either makes the write insert nothing (`not_allowed`) or comes after the
  committed key, which it revokes if it removes or moves the mount. Every mint checks the issuer again
  (`issuerAuthority`, `src/delegation.ts`; S8): it exists, is enabled and still holds the mount's `issuedBy` and every
  frozen action on some link of the chain (a job: its current declaration, `issues` naming the mount), and the token
  ends with the issuer's supporting grants. A standalone anonymous key is checked the same way for its frozen grants.
  A missing issuer, or one that lost any of it, is `invalid_key`; `provisioning-admin` is the named exception. The issuer or a holder of
  `members.manage` on a value of the chain revokes it (a job only as its issuer); a reconcile that removes the mount, or moves it
  to another dimension, revokes its keys in the same batch.
- **THE ORGANIZATION'S IDENTITY PROVIDER PROVISIONS USERS OVER SCIM, AND A DEPROVISIONING IS ONE TRANSACTION** (ADR-0091,
  `src/scim/`, `repositories/scim.ts`, migration 0044). `/scim/v2` (rows `scim-root`, `scim`) authenticates the
  installation's one token (`scim_tokens`, hash only, `px_` format, no `credentials` row); none refuses every request.
  `scim.*` of `/admin/rpc` (get, rotateToken, revokeToken) need `iam.admin` from a person in a signed-in session. A SCIM
  user is an INTERNAL `user` principal (SCIM id = principal id); `visible` hides an external one and a bootstrap mailbox,
  and `createUser` refuses a bootstrap mailbox before any lookup (its principal may not exist yet). The mailbox stays in
  `principals.email`, the provider's other attributes in `scim_users`, never `principals.external_id`. A mailbox move
  revokes the sessions, spends the password actions and switches password login off in its own group
  (`mailboxMoveChanges`, shared with the OIDC sign-in): a reset mailed to the new address must not open the account. A refused move leaves all of that
  and ends signing in by mail alone (`saveUser`, `disableEmailSignIn`), as a sign-in does whose mailbox somebody else
  holds (`resolveUserPrincipal`): the provider no longer vouches for the present address (ADR-0102). `active=false` and DELETE
  (`deprovisionChanges`) disable the principal and revoke its sessions, own `px_` keys and OAuth grants and spend its
  password actions in one audited group, after the principal lock. `active` is written only when it differs from what
  the write read (`activityStatements`); an enabling revokes the same set again and meets the `credentials` mode as a
  machine caller. DELETE keeps the principal and marks the link `deleted_at`. Every change is recorded under
  `principal_label` `scim` with the token's id in its metadata.
- **The admin router percent-decodes its path segments** (`decodedSegments`): an application id
  `notes@prod` arrives as `notes%40prod`, and registering the encoded spelling would create a second app.
- **IAM SIGNS NO ACCESS TOKEN ABOVE `MAX_ACCESS_TOKEN_BYTES` (8192, from `@fabrika/auth-core`)**, except a token
  `mintToken` or `mintFromKey` mints at a contract application, bounded by `MAX_APPLICATION_TOKEN_BYTES` (24576;
  `proxyMintedBound`). A client sends the 8 KiB kinds itself (OAuth, console bearers), through the proxy's auth service
  and to installation services, whose Bun keeps its 16 KiB header limit; only the proxy injects the application token,
  twice on a bearer request, toward an application started with a 64 KiB limit. A workload's token keeps 8 KiB. `signAccessToken` signs the
  compact layout of global grants (`gperms`) only when the entries layout is above the bound (`signAccessClaims`,
  `@fabrika/auth-core`), so an older reader never meets it on a token it accepted before. Every bearer passes `boundedToken`: both mint fronts answer
  `token_too_large`, a decided refusal the proxy turns into a 403 — never a login bounce, because a
  new login mints the same token — and the OAuth code exchange and refresh answer `invalid_grant`.
- **AN ACCESS TOKEN NEVER OUTLIVES THE GRANTS IT CARRIES** (`authorityDeadline`, `src/resolve.ts`). Every mint front
  (`mintToken`, `mintFromKey`, the OAuth exchange and refresh) caps `exp` at the earliest time some carried entry loses
  its last supporting grant: per entry the latest expiry among the grants that cover it (`NULL` is no deadline), then the
  earliest across entries, beside the session's or the key's own expiry. A grant in its last
  `TOKEN_REFRESH_SKEW_SECONDS` therefore costs the proxy a mint per request until it expires.
- **`revokeKey` ACTS ONLY ON A CREDENTIAL OF THE CALLER'S VERIFIED APP.** Any other credential,
  including a cross-app (`app IS NULL`) one, is `not_found` — the answer for an unknown id — so one
  app can neither end nor probe another app's keys.
- **`audit` RECORDS THE APP OF THE CALLER'S VERIFIED TOKEN, NEVER ONE THE EVENT NAMES.** `AuditInput`
  has no `app`; it carries the proxy-injected token, and `verifiedTokenApp` (`src/auth.ts`) reads a
  native token's `aud` or a resource token's signed `app`. Signature, issuer and token kind are
  strict; only `exp` gets `AUDIT_TOKEN_EXPIRY_GRACE_SECONDS` (1 h), because a request authenticated
  before its token expired may finish after it, and this decides where an event is filed, never what
  is allowed. Every authorizing verify stays strict. A token that does not verify drops the event
  with a warning. The principal fields are still the caller's word.
- **A mutating auth route requires `sameOrigin`, `/auth/logout` included.** The session cookie is
  `SameSite=Lax`, so a cross-site top-level GET carried it; GET renders a confirm form, POST acts.
  A sign-out (and "Use another account") whose return is IAM's `/auth/login` continues there with
  `prompt=select_account`, which the sign-in passes to the IdP as `accountChoicePrompt` of its published prompt values
  (`signedOutAnswer`, `selectsAccount`), and answers a page
  with a link to it (`signedOutPage`), not a 302, wherever that sign-in redirects off IAM at once (`signInLeavesIam`:
  OIDC only, the local bypass, a handoff on a terminal's browser): the browser applies the form's `form-action 'self'`
  to every redirect of the submission. A new redirecting branch of `handleLogin` belongs in `signInLeavesIam` too.
  Every 302 out of `src/auth/**` carries `cache-control: no-store` — those are the responses holding
  the session cookie and the single-use handoff code.
- **EVERY IAM-OWNED CHANGE WRITES ITS `audit_events` ROW IN THE CHANGE'S OWN TRANSACTION** (`repositories/audit.ts`).
  A use case builds the record (`adminEvent`, `memberEvent`, a login's or a principal's own event) and hands it to the
  repository that makes the change, or composes several repositories' builders into one `audit.commit([...])` or
  `audit.writer.run([...])`. A failed insert rolls the change back; never write a change's record afterwards or in
  `waitUntil`. This covers OIDC principal creation, claim and refresh, password completion and rehash, every password
  action token (an admin's or a public recovery's, the enrollment opt-in in the same batch), OAuth grant consent and
  revocation, and a workload's first key, whose principal is created in the key's batch. Out of scope, as transient
  single-use secrets or flow state that grants nothing by itself: delegation grants, handoff codes, OAuth codes and
  refresh tokens, device-flow steps before the claim (a builder device's claim writes `iam.credential.create`, an OAuth device
  redemption `iam.oauth.grant.create`), login throttles, and
  the retention prunes.
- **A GUARDED CHANGE IS RECORDED FROM WHAT IT CHANGED, NEVER FROM AN EARLIER EXISTENCE CHECK** (`AuditWriter`). Its
  SQL is a `SqlChange` ending in `RETURNING`. On Postgres the change and its record are ONE statement,
  `WITH c0 AS (<change>) INSERT INTO audit_events … WHERE EXISTS (SELECT 1 FROM c0)`, because another writer (an admin
  grant beside a membership one, a login beside a bulk revoke) can invalidate any check read before the change. SQLite/D1
  serializes writers, so there `INSERT … WHERE changes() > 0` right after the change is exact. The dialect is the
  composition's (`createIamRepositories(db, {}, dialect)`; `createPostgresIamRepositories`); a repository built
  without one assumes SQLite and fails loudly on Postgres (`changes()` does not exist there). A no-op — a held role, a
  revoked session, a disabled principal, a bulk revoke with nothing left — writes no row. A role revocation writes
  one row per role it removed. `writeAuditEvent` alone is only for rows that record no change of IAM's: an
  application's `audit` event, an admin's access, a failed email delivery. `IamRpc.audit` stays best-effort
  (backlog 71).
- **AN AUDIT ROW HOLDS NO EMAIL.** `principal_label` is `auditLabelOf(principal)`: a user's id (its label spells its
  mailbox), a service's key name. No metadata names an address. Application events through `IamRpc.audit` carry the
  application's own label.
- **A LOGIN, A REFUSED LOGIN AND A LOGOUT WRITE `auth_log` BEFORE THE ANSWER.** `createSession` takes the login's row and
  `revokeSessionByHash` writes the `logout` row from the session it ends, each in the session's batch; a refused
  password, OIDC, handoff or local login goes through `refuseLogin` with a fixed `LoginRefusal` reason, never what
  the caller submitted. A row that cannot be written answers 503 and opens or ends no session. A login of a principal
  holding `iam.admin`, or `iam.users.manage` in any scope, at IAM is `privileged = 1`. A handoff redemption writes its `allow` row in the child session's
  batch. Token-only mint rows (`mintToken`, `mintFromKey`, the workload token) and a refused redemption open no
  session and stay in `waitUntil`.
- **EVERY `/admin/*` REQUEST OF AN ADMINISTRATOR WRITES ONE `iam.admin.access` ROW BEFORE IT RUNS** (`admin/access.ts`),
  reads included: method, route template, and for `/admin/rpc` the procedure (a well-formed name, else null), under
  the app the admin's credential was verified for (the console gateway, or `propustka` for a `px_` key). A request whose
  access cannot be recorded answers 503 and does not run. A refused REST route is recorded too: a 405 under its
  template, a path that names no operation under the fixed `/admin/*`, never the raw path. An administrator is an
  installation admin or a user administrator (`administrationOf`). An RPC caller with neither reaches no procedure but
  `appPeople.*`, and is not recorded; each change it makes there is, and so is its `appPeople.holders` read (the role
  holder counts of one `<app>@<env>`, which an IAM administration reads where `managesApp`), which writes the same
  access row itself after its check, once per call. A mutation therefore writes two rows: the access and the
  change. `audit.list` with `changesOnly` leaves these rows out before the page is cut, so a feed of changes is one call.
- **RETENTION IS AN IAM SETTING, IN DAYS** (`src/retention.ts`, `Config.retention`): `AUTH_LOG_RETENTION_DAYS` (deploy
  var `FABRIKA_IAM_AUTH_LOG_RETENTION_DAYS`, default 30) and `AUDIT_RETENTION_DAYS` (`FABRIKA_IAM_AUDIT_RETENTION_DAYS`,
  unset keeps every audit row). Anything but a whole number of days from 1 to 99999 fails the boot, in
  `buildServices` and in `node/runtime.ts`.
- **`Origin: null` IS the same-origin case here, and `Sec-Fetch-Site` is what proves it.** Every page
  this service renders sets `Referrer-Policy: no-referrer`, under which Fetch serializes a form POST's
  origin as `null` and sends no `Referer` — so comparing `Origin` against the issuer refused EVERY
  form on the service (login, enrollment, reset, forgot-password, logout) in a real browser, while
  every unit test passed because it wrote `Origin: <issuer>` by hand. `Sec-` is a forbidden header
  prefix, so `Sec-Fetch-Site` is the browser's word and not the page's, and `cross-site` is already
  refused before the origin is read. Never "simplify" this back to an unconditional URL comparison.
- **THE LOGIN PAGE'S `form-action` MUST NAME THE HANDOFF DESTINATION.** Chromium applies `form-action`
  to the REDIRECT a submission answers with, not only to its action, so `'self'` alone silently blocks
  the 302 to `<app>/__fabrika/auth/callback` — the login succeeds, a code is issued and spent, and the
  browser never leaves the form. `loginDestinationFields` widens the directive by exactly one origin, and
  that origin comes from the REGISTERED return URL, so widening the CSP can never widen where a
  browser may be sent. The account question (`chooseAccountPage`) takes the same origin. A page rendered for no handoff stays at `'self'`, unless it has no return address
  either and lands on the console, whose registered origin it then admits. The set-password and
  invitation-password pages widen it the same way, by the one registered origin the completed action lands on
  (`actionLandingOrigin`: the application's, else the console's), and so does the sign-out confirmation that
  lands on the console; each stays at `'self'` when it lands on IAM. Every widening origin is one `normalizeOrigin`
  admitted, and it refuses a host carrying `;`, `,`, a quote or `*` — the URL parser keeps them in a host, and each
  would end or widen the directive. `presentationFor` checks a stored origin again.
- **IAM SPEAKS THE APPLICATION'S LANGUAGE, AND THE APPLICATION CHOOSES ONLY THE LANGUAGE AND THE NAME**
  (`src/app-presentation.ts`, `src/catalog/`). The contract's `locale` and `displayName` are reconciled into
  `app_presentation`; every page and IAM e-mail takes its words from the catalog of that locale, so a missing
  translation fails the typecheck, and escapes every value it inserts. The application of a request is a handoff
  login's `?app=`, a link's or a form's `?app=`/`app`, an invitation's app, or a password action's stored
  `password_action_tokens.app`; `presentationFor` names one only when IAM knows it (a presentation row or a
  registered return origin) and answers the installation's (`DEFAULT_LOCALE`, no name) otherwise, a stored locale
  IAM no longer speaks included. A hint picks words and a registered landing, never authority. A person's own
  language beats the application's (`src/person-locale.ts`, `chooseLocale`): an invitation's `locale`
  (`membership_invitations.locale`, from `InvitationOptions.locale`) becomes `principals.locale` at acceptance; a
  password action keeps the language of its mail (`password_action_tokens.locale`); a link's `?locale=` (`appQuery`)
  and the `__Host-fabrika_locale` cookie, set by `issueSession` for a principal with a language (and cleared by one
  without) and by an invitation's "sign in first" (`signInFirst`, whose sign-in the application's proxy starts),
  carry it to pages that know no person yet. The proxy's sign-in bounce may carry `?locale=` from the application's
  own cookie of that name on its host; IAM reads it as any other link's. The application's `locale` ranks above the
  browser's `Accept-Language`, which decides only where no application declares one, so an application with a locale keeps
  every page it showed before. All of them pick words only: `principals.locale` is written alone (`setLocale`),
  outside any principal's lock order and without an audit record. Why the person's language is theirs on the whole
  installation: ADR-0077.
  `messageTemplateFor` (`src/messages.ts`) is the one place a message's template is chosen. The e-mails' words and
  their rendering live in `@fabrika/auth-core` (`iamMailCatalog`, `iamMessageTemplate`), which `src/catalog/` spreads
  into each language's catalog, so `fabrika app dev`'s stand-in IAM shows the mail IAM of the same release sends. A refused
  browser-facing request answers `authFailurePage` with a typed `AuthFailure`, in the request's language where an application is known before the
  refusal; a failure before any application is known, logout and the terminal pages speak the reader's language
  (`readerLocale`: the request's hints, else the default). The account question speaks the signed-in principal's
  language. A form or link to IAM's own sign-in carries only `localeQuery` (its `?app=` would name a handoff).
- **THE INSTALLATION'S LOGO IS AN INSTALLATION ADMINISTRATOR'S, AND EVERY PAGE READS IT AT RENDER** (ADR-0066,
  `installation_brand`, `src/installation-brand.ts`). One row, key 1: `brand.get`, `brand.set` and `brand.clear` of
  `/admin/rpc` all require `iam.admin` (Control reads it with the provisioning key), never a user administrator. `set`
  checks it with `installationBrandSchema` (`@fabrika/proxy-core/brand`) whatever the console checked, a clear keeps the
  row without images so `updatedAt` stays, and each change writes `iam.brand.update` naming the image types, never the
  bytes; clearing an absent brand writes nothing. `presentationFor` and `installationPresentation` read it with every
  page (`AppPresentation.brand`; `htmlPage` requires it), once per request: a second presentation takes the brand the
  first one read, and an e-mail's takes `null`. `storedBrand` checks the row again only when its images differ from the
  ones it checked last (the key is the images, never `updated_at`, which two writes in one second share); a row the check refuses or a read that
  fails draws the fabrika mark, never a failed page. The page CSP adds `img-src data:` and nothing else: the logo is an
  `<img>` of a `data:` URI, an image runs no script and a `data:` URI loads nothing. Never widen `default-src` or
  `script-src` for it, and never render a logo as markup.
- **PASSWORDS ARE HASHED WITH ARGON2ID THROUGH ONE WEBASSEMBLY BUILD, WHICH EACH ROOT LOADS ITS OWN WAY** (ADR-0020
  "Password verifiers", `src/password-crypto.ts`). `PASSWORD_HASHING` is a required `Env` port: `src/index.ts` imports
  `@phi-ag/argon2/argon2.wasm`, which wrangler bundles as a compiled module (workerd refuses to compile WebAssembly at
  run time, so never compile bytes in shared code), and `src/node/password-hashing.ts` compiles the package's file. The
  shared code imports only the library's JavaScript. PBKDF2 is verify-only; a proved legacy or off-cost verifier is
  replaced by `rehashCredential`, a compare-and-swap on the verifier the login read, which revokes no session.
  `@phi-ag/argon2` is pinned exactly; a bump re-runs the reference vector in `password-crypto.test.ts`. The Worker dev
  server (`bun run dev`, lopata `^0.21`) cannot hash a password: lopata 0.21 has no `CompiledWasm` rule, so Bun hands
  the `.wasm` import over as a file path and the first password form fails. lopata 0.30 emulates the rule; until this
  package's pin is raised to it (and the dev server checked to a password hash), test passwords with `bun run serve`.
- **THE MINIMUM PASSWORD LENGTH IS AN INSTALLATION ADMINISTRATOR'S, AND EVERY PASSWORD FORM READS IT PER REQUEST**
  (ADR-0020, `password_policy`, `src/password-minimum.ts`). One row, key 1: `passwordPolicy.get` and `.set` of
  `/admin/rpc` require `iam.admin`, never a user administrator; `set` holds the value to
  `Config.authentication.password.minLengthFloor` (`PASSWORD_MIN_LENGTH_FLOOR`, 4, on both runtimes) and writes `iam.password_policy.update` only when the value changes. `validatePassword` takes
  the minimum as a required argument, so no call site falls back to a constant: the set-password and invitation-password
  forms read `passwordMinLength` once per request, render the rule with it and check the submission against it. No row,
  or a row outside the runtime's range, applies the default 15. A read that fails fails the request (500): a fallback
  would accept a password shorter than an installation that raised the minimum requires. The whole-password
  blocklist (`common-passwords.ts`, SecLists' 10k list, MIT, with its notice) applies at every minimum.
- **AN APPLICATION'S E-MAIL TEMPLATE IS PLAIN TEXT, OR HTML OF A CLOSED SUBSET IAM RENDERS FROM TOKENS; IAM PUTS IN THE
  LINK** (`app_mail_templates`, `src/messages.ts`). The contract's `mail` is a subject, a text and optionally an `html`
  per message and language, with placeholders from the closed set `MAIL_PLACEHOLDERS` (`@fabrika/auth-core`);
  `mailTemplateProblems` refuses another one, a text without `{{actionUrl}}`, a subject that names `{{actionUrl}}` (the
  token never goes into a header), is not one line or has no words besides placeholders, and an `html` that
  `mailHtmlTokens` refuses or that has no `<a href="{{actionUrl}}">`, at the build, in the checker and at IAM's
  reconcile. The build and the checker also refuse words that join `{{actionUrl}}` to other characters or name an address
  other than `{{appUrl}}` or a mailbox; the reconcile admits those (`mailTemplateFormProblems`, ADR-0062).
  `messageTemplateFor` checks a stored row against the whole rule and falls back to the catalog for one it refuses, and
  for one that names `{{appUrl}}` while the app has no registered return origin (`landingUrl`). IAM builds the action
  URL; the text carries every value as is, the subject with control characters collapsed and cut to the sender's
  `MAX_EMAIL_SUBJECT_LENGTH`. Without `html` the HTML part is IAM's: the escaped text as paragraphs and the catalog's
  button. With it, `renderHtml` (`@fabrika/auth-core`'s `iam-mail.ts`) writes each token, never the source: the
  subset's elements, the literal text (no `<`, no bare `&`), every value escaped and each `href` the escaped URL it names. Never render an application's HTML by
  string substitution over its source, and never log a template's body. A message or a language without a row is the
  catalog's.
- **A PASSWORD ACTION AND AN INVITATION THAT KEEP AN APPLICATION END IN IT.** A forgot-password request carries the
  sign-in's app, and an administrator's `passwords.issueEnrollment`/`issueReset` may name one (`app`); the issued
  action stores it, its link names it, and the completed action's 302 goes to the app's
  first registered return origin (`landingUrl`), never an address the request gave. An administrator's `app` must
  be one a user administrator administers (`requireManagedApp`, 403), the principal must hold an active grant at it
  (the grants its token would read) and it must have a registered origin, else 409 and nothing is issued: silently
  falling back to the installation's landing is what naming the app was meant to avoid. The registry is read last, so
  a user administrator learns nothing of an application outside its scope (`admin/passwords.ts`, `actionPresentation`). An accepted invitation does the
  same for its app. The application's proxy then signs the browser in through the normal handoff, which asks nothing
  because the IAM session is moments old (`JUST_SIGNED_IN_SECONDS`); `readHandoff` and `safeRedirect` are unchanged. An action without its own
  registered origin lands on the installation's landing, below. An invitation without one answers its outcome page.
- **A FLOW THAT NAMES NO DESTINATION LANDS ON THE INSTALLATION'S LANDING, NEVER ON IAM'S BARE ORIGIN**
  (`installationLanding`), which serves no page and which the Zerops proxy answers with 403. That is the console (the
  first admin audience with a registered origin), or IAM's sign-in page without one. It covers a login with no handoff
  and no accepted `?redirect=` (password, OIDC, local), a sign-out without one, and a password action or invitation
  enrollment without its own landing: `issueSession` lands a `redirect: null` there, and `handleLogout` a refused one.
  A same-origin `?redirect=` still wins; the landing is chosen by IAM from the registry, never by the request.
- **AN ENROLLED SECOND FACTOR IS ASKED IN `issueSession`, AND NOWHERE ELSE** (`auth/sessions.ts`,
  `auth/second-factor.ts`). Every login that opens a session ends there: password, OIDC, an e-mailed link or code, a
  completed password action, an invitation enrollment. A principal with a confirmed authenticator gets `challengeSecondFactor` instead: a signed
  `__Host-fabrika_second_factor` cookie (audience `fabrika:iam:second-factor`, 300 s) holding the pending login. Only
  `POST /auth/second-factor` finishes it, through `issueSession` again with `secondFactor: 'verified'`. Only
  `local_dev` is exempt, and a terminal's assertion (`terminal_assertion`, ADR-0067), which opens no session here:
  it reaches only the asserting application, and `resolveAdmin` refuses its token. Never open a session past this check: a new login path goes through `issueSession`. A failed
  read of the enrolment is a 503, never a session. Codes from the app spend `second-factor:account:<id>` in the login
  throttle table (5 per 15 min, then a 15-minute block that refuses a valid code too); a recovery code (80 bits) is
  neither counted nor blocked, so knowing the password cannot lock the person out. A success clears it, and the
  attempt that starts a block records `iam.second_factor.throttle`. A TOTP step is accepted once (`last_step`), and
  so is a recovery code (stored as a hash bound to its principal).
- **A LOGIN THAT WAITS FOR ITS CODE ENDS WITH THE ACCOUNT STATE IT BEGAN UNDER** (`principals.sign_in_revision`, migration
  0068). The cookie holds the revision the first factor saw, and `createWaitingSession` writes the session only while the
  principal is enabled and still at it, behind the principal lock; a mail sign-in's attempt must stand too. Whatever ends
  all of a principal's sign-ins or all others, changes or disables its password, removes its second factor, disables or
  promotes it, moves its mailbox, or enables it through SCIM, moves the revision on in the same transaction: with
  `endWaitingSignIns`, or in its own update of the principal row, because one Postgres statement updates a row once. A new
  change of that kind must do the same. The sign-in that moves the mailbox goes on under the revision `refreshUserLabel`
  returns. A revision, not a time: IAM's timestamps are whole seconds, and a sign-out with no open session leaves no other trace.
- **ONLY AN ADMINISTRATOR ENROLS, AND THE SECRET IS SEALED UNDER `FABRIKA_IAM_DATA_KEY`** (`src/data-key.ts`,
  `repositories/second-factors.ts`). Enrolment (`/auth/second-factor/enrol`) needs a current login whose principal
  `administersIam`. The secret is sealed with Control's vault construction (AES-256-GCM envelope), with the principal
  id as associated data on both layers. It is never stored in the clear, and a sealed value moved to another row
  opens nothing. The key is optional: `parseDataKeys` is null when it is unset, which makes enrolment unavailable and
  TOTP refused, while recovery codes and the reset still work. A malformed key fails the boot. It rotates as a list,
  `new,old`: each row names its key (`key_id`, migration 0053), the first key seals, any listed key opens, and a row
  under another key is re-wrapped (its data key only) at the next sign-in and by the daily maintenance
  (`src/second-factor-keys.ts`), with no audit record. The confirmation
  writes the authenticator, its ten recovery codes and `iam.second_factor.enrol` in one guarded change, a recovery
  code's use records `iam.second_factor.recovery_code.use`, and `secondFactor.reset` (`iam.admin` only) records
  `iam.second_factor.reset`, each in its change's own transaction.
- **A PASSKEY IS A PERSON'S OWN, ITS RELYING PARTY IS IAM, AND ONLY A PASSKEY THEY HOLD CHANGES THE SET** (`src/passkeys.ts`,
  `auth/passkey-pages.ts`, `admin/passkeys.ts`, `passkeys` and `passkey_challenges`, migrations 0039 and 0047). The RP ID
  is the issuer's host and the origin the issuer's (`relyingParty`), so every ceremony runs on IAM's own pages: the
  account page adds and removes one, `/auth/step-up` answers a step-up, and the device page asks one before an agent's
  `write` under a `passkey` gate (`iam:device:` binding, `oauth-device-page.ts`). Those pages post forms only (no fetch),
  same-origin, with the person's IAM login. Verification is `@simplewebauthn/server`'s, never hand-rolled, with user
  presence and verification required. A challenge lives five minutes, bound to its principal and to an opaque binding
  set at issue, at most ten open per person; a ceremony of the account page spends it with the DELETE that reads it, and
  the step-up page records the answer on it (a refused answer spends it) for `passkeys.verify` to spend. Registering a
  passkey while one exists takes an assertion bound to `PASSKEY_REGISTRATION_BINDING` first, which the creation
  challenge then carries as its binding; removing one takes an assertion bound to `passkeyRemovalBinding`; the first is
  registered with the session alone. `passkeys.challenge` and `verify` of `/admin/rpc` are the step-up seam Control's IAM
  client uses with the approver's console token (ADR-0050 §5): no `.require`, a signed-in session's token of a user, a
  `px_` key refused; they write no token claim. The counter is stored by compare-and-set. Each change writes
  `iam.passkey.register`/`remove` in its own statement; `passkeys.reset` (`iam.admin`) writes `iam.passkey.reset` and, in
  the same batch, revokes the person's live grants and denies the approved attempts that a reset passkey confirmed (one
  `iam.oauth.grant.revoke` per grant, filed under the grant with the reset's request id, `reason: 'passkey_reset'`; a
  grant confirmed before migration 0049 names no passkey and ends too when a passkey is reset); a person's own removal
  does the same for what the removed passkey confirmed (`reason: 'passkey_removed'`, recorded under the person; a grant
  naming no passkey stays). Each grant's record needs its own id, so the grants are read first and revoked one guarded
  change each (`AuditWriter.changedEach`); a guard rolls the batch back when a grant redeemed after the read is left
  live, and the operation reads again. An approval is written only while its confirming passkey is still held: on
  Postgres it holds the passkey row `FOR SHARE`, and a removal or a reset locks the passkey rows (a reset the principal
  too) before anything else, so an approval and a removal never both commit unseen by each other; and
  the maintenance pass writes one per passkey migration 0047 removed (`rp_moved`). Never log a challenge, a credential,
  a key or a verifier's message (it quotes the challenge).
- **THE LOGIN COOKIE BELONGS TO IAM'S HOST AND NOWHERE ELSE (ADR-0023).** There is no
  `SESSION_COOKIE_DOMAIN` and `CookieOptions` has no `domain` field, so a parent-domain cookie is not
  expressible. `SESSION_COOKIE` is `__Host-px_session`, and the prefix makes the BROWSER enforce the
  same rule: it refuses any cookie of that name without `Secure`, without `Path=/`, or with a
  `Domain`. A session reaches an application through the one-time code and nothing else, so an app
  sharing a domain with IAM is not a special case any more — it pays one extra redirect on first
  sign-in and gets the same cookie every other app gets.
- **A HELD LOGIN HANDS OFF AT ONCE ONLY TO AN APP IT ALREADY CHOSE** (`auth/login.ts`, ADR-0023 §6). `GET /auth/login`
  with a valid handoff and `currentLogin` (an active user's IAM session) issues the code only when
  `sessions.hasActiveChild(login, app)` or the login is younger than `JUST_SIGNED_IN_SECONDS`. Otherwise it answers
  `chooseAccountPage` and issues NO code. `POST /auth/login/account` is `sameOrigin`, reads the handoff
  (`readHandoff`) and the login (`currentLogin`) again, then issues the code (`continue`) or ends the login through
  `endLogin`, the same revocation as `/auth/logout`, and continues to IAM's sign-in page of the same handoff
  (`another`) through `signedOutAnswer`, as a `continue` whose login has ended does.
  Never issue a code from the GET, and never act on a posted session or label. The page's `form-action` admits the
  handoff's registered origin, below. Token renewal never reaches this: the proxy re-mints from its app session.
- **`readHandoff` has TWO outcomes once `?app=` is named**: the return address is in that app's
  registry and the browser gets a code, or it is not and this is a 400 NAMING THE ADDRESS. An empty
  registry is the second case, not an opt-out. Restoring a fallback recreates the login loop SEC-6
  found — a login that succeeds and lands the browser where it has no session, with nothing logged.
- **`safeRedirect` accepts IAM'S OWN ORIGIN AND NOTHING ELSE**, and answers null for anything else.
  Not the cookie domain (there is none), not `*.localhost` locally. The return-origin registry is the ONLY authority on sending a
  browser to another host, and `readHandoff` has consulted it before this ever runs; a second, weaker
  answer to the same question is how an open redirect gets in.
- **`Secure` is unconditional on every cookie this service writes**, including the clear-cookie on
  logout — a deletion must satisfy the same attribute rules or the browser keeps the original. It
  used to be derived from the issuer's scheme; `__Host-` removed the decision, because without
  `Secure` the browser stores nothing at all.
- **`ENVIRONMENT=local` IS REFUSED WHEN `ISSUER` IS NOT A LOOPBACK ORIGIN** (`readEnvironmentName`,
  `@fabrika/auth-core`). `local` is not a label — it is the one string `localDevLogin` and the ephemeral
  signing key are both gated on, and a live installation was
  measured carrying it (backlog 59). What proves a process is not local is the PUBLIC ORIGIN it serves
  on, because that value cannot be wrong quietly: it is the `iss` of every token it mints, the host
  its `__Host-` cookie belongs to, and the address a browser is sent back to. The COMPOSITION ROOT
  states it and shared code enforces it, the `client-address.ts` rule — and stating none is supported
  and means no claim, never a guess. Enforced in `buildServices` (both engines, the `buildOidc` shape)
  AND in `node/runtime.ts`, because a process that only fails per request still answers `/healthz` and
  would pass its readiness probe.
- **Signing keys come from `FABRIKA_IAM_SIGNING_KEYS`** (a JSON array of private JWKs). Index 0 is
  the active signer; every key is published in the JWKS so a rotation key verifies before it is
  promoted. A key is EC P-256 (ES256) or RSA of at least 3072 bits with the exponent 65537 (RS256), and its algorithm follows
  from it (`tokenKeyAlg`, `@fabrika/auth-core`), never from a token's header or an EC key's own `alg`; any other key fails every request that needs one, not the boot (`getSigner` reads them lazily). Every installation
  starts with ES256, and a verifier up to v0.9.0-dev.121 takes no RSA key (`docs/reference/key-rotation.md`).
  With no keys configured an EPHEMERAL key is generated per isolate — fine for dev, refused on stage/prod.
- **IAM'S OWN COOKIES ARE HMAC, NEVER SIGNED WITH THE SIGNING KEY** (`signInternal`/`verifyInternal`): the OIDC flight, the second-factor
  challenge and the known-device cookie are HS256 under a key HKDF derives from each signing key's private scalar,
  selected by its `kid`, so they need no secret of their own and rotate with the signing keys. Nobody but IAM reads
  them, and an ML-DSA signature would not fit a 4 kB cookie. `verifyInternal` still accepts the ES256 form an earlier
  release wrote, each until its own `exp` (at most 90 days after its installation upgraded), and none after
  `ES256_INTERNAL_ACCEPTED_UNTIL` (2027-06-08, so only an upgrade before 2027-03-10 keeps all 90 days); remove that branch after it.
- **NO KEY MEANS NO SURFACE.** An unset `rpcKey`/`proxyKey` makes the HTTP transports 404 as if they
  were never mounted. There is no path in which the check is skipped, and a misconfigured deploy
  loses RPC rather than publishing it.
- **The RPC shared secret is TRANSPORT auth, not caller identity.** It replaces what a service
  binding's unreachability gives on Workers, and does not substitute for the per-caller
  authorization the management RPCs already do. Never reuse `FABRIKA_IAM_PROVISIONING_KEY` for it —
  that key resolves to a synthetic global admin.
- **A DEPLOY NEVER OVERWRITES AN ADMIN'S POLICY.** `putAppSchema` 409s when a declared role key
  already exists as an `origin='custom'` row — symmetric with `createPolicyUseCase`, which 409s on an
  existing app role. `reconcileAppSchema`'s upsert carries `WHERE roles.origin = 'app'` as the second
  lock. Without both, a deploy flipped a custom policy to `origin='app'`, after which update and
  delete require `origin='custom'` and 404, and the policy became unmanageable.
- **A reconcile CLEARS THEN WRITES, so no statement's width depends on the catalog.** D1 allows 100
  bound parameters per query and the old `NOT IN (…)` prune spent one per kept value; an app with a
  hundred actions could not reconcile at all. The batch is one transaction, so there is no window in
  which the app has no vocabulary.
- **Permission resolution is fail-closed and pure.** `computePermissions` (`src/resolve.ts`) takes
  already-fetched rows, so it is unit-testable without a database. Unparseable inline grant JSON and
  an unresolvable role key both contribute ZERO permissions. Wildcards stay as patterns — `permits()`
  in `@fabrika/auth-core` matches them; never pre-expand. At a CONTRACT application a pattern contributes nothing
  (`exactActions`), so no grant tracks the catalog beyond its approved revision; only a platform audience still
  resolves one. An internal user's grant of the built-in `admin` at the application itself resolves to the declared
  actions instead (`contractAdmin`); a cross-app one, an external's and the bootstrap `admin` give nothing there. Migration `0027_application_exact_actions.sql` is the preflight: it refuses
  while a contract application holds a pattern in a grant, a role or a key, or a grant of `admin`.
- **A RELATION IS HELD ANYWHERE THROUGH A GLOBAL GRANT, AND INSIDE ITS NODE THROUGH A SCOPED ONE; IAM DERIVES THE ENTRY**
  (ADR-0073). `roles.via` (migrations `0029_role_via` and `0030_membership_role_via`, reconciled from a role's `via`;
  internal roles only, a membership role included) maps a relation to actions. `computePermissions` gives a global grant
  of such a role one `~rel` entry per action, and a grant at a node, a membership role's included, one `~relin` entry
  (`relationInsideScope`: `<relation>:<dimension>:<node>`) and never `~rel`; none for a name holding `:`. An external
  principal and an external role get none. A stored grant, inline grant or key grant whose scope type is reserved
  (`isReservedScopeType`) grants nothing, and still counts as the key's downscope, so a key whose only inline row is
  reserved mints no permission rather than its principal's full set. An application administrator, and a membership
  assigner, gives a role only when it holds every action the role carries, its `via` actions included
  (`delegatedActions`), through a grant: `permits` reads no `~` entry, so an action held through a relation counts
  for none.
- **AN ACTION HELD THROUGH A RELATION ONLY IS GIVEN BY NO GRANT** (ADR-0103, `app_actions.held = 'relation'`, migration
  `0060_relation_actions`). Four locks, each enough alone: every write of a list of actions refuses it
  (`relationActionsProblem` in `src/contract-rules.ts`, one sentence; `actionProblem` for a key); `computeAuthority` adds
  an entry of it only with a `~` scope, whatever row it came from; `signAccessToken` refuses to sign one for anything but
  a job and logs it; and `delegatedActions` asks no assigner for it. A schema can land between that check and the write, so
  the write carries the rule too (`repositories/ordinary-actions.ts`; the device claim states it in its own SQL) and throws
  `RelationOnlyActionError`, whose sentence every use case answers. A batch of several repositories names its actions in
  `AuditRepository.commit`. On Postgres each takes the app's `app_schema_revisions` row first, which a reconcile moves before
  it writes an action. A revocation lists the actions it takes away and carries no rule. `reconcileAppSchema` takes a newly
  marked action out of the stored grants and policies in its own batch (`iam.grant.revoke`, reason
  `action_relation_only`), locking their principals in the order `byPrincipal`, which every transaction that locks several
  principals keeps; its guard fails the batch when a grant slipped in between the read and the write;
  `?directHolds=keep` leaves them stored for a deploy that may still return to the version before it.
  `relation-actions.test.ts` lists every statement and caller that writes a list of actions: a new one belongs there,
  asks `relationActionsProblem` and carries the guard.
- **Both migration sets must land the same OUTCOME.** `migrations/` (SQLite/D1) and
  `migrations-postgres/` state the same schema; `src/db.ts` runs against both with one dialect switch (how a guarded
  change writes its record, above), and
  `src/__tests__/postgres-schema.test.ts` pins it against a real database. Add a change to both,
  knowingly. Bundle `iam`, its ledger, and advisory lock `7214839201` are durable identity; before 1.0
  the history may be squashed when installations are reinstalled (ADR-0017). A migration that cannot
  state a correct outcome for existing rows REFUSES rather than guesses. Bun's `Database.exec()`
  swallows a step error and runs on, so a test that proves a refusal applies the file one statement at
  a time, the way `wrangler d1 migrations apply` does (`migrationStatements`, `__tests__/helpers/migrations.ts`). A rebuild of a
  table on SQLite drops it, and the drop cascades: a file that rebuilds `sessions` or `oauth_grants` keeps aside and
  restores every table that references them, and `__tests__/sessions-method-migration.test.ts` finds those from the
  schema. A new such table belongs in the next rebuild.
- **THE DATABASE LISTS NO SIGN-IN METHODS; `sessionUsable` DOES** (ADR-0102, `src/auth.ts`). A new `AuthenticationMethod`
  gets a value in the type and an answer there, which the compiler asks for, and no migration. A method it does not know,
  which a later release left before a rollback, opens nothing. The `CHECK`s on `sessions` keep only the shape: `idp_sub`
  exactly with `oidc` and `local_dev`, a terminal exactly with `terminal_assertion`.
- **AN ATTEMPT TO SIGN IN BY MAIL IS SPENT BY ONE GUARDED UPDATE** (ADR-0102, `email_sign_in_attempts`,
  `repositories/email-sign-in.ts`). The link and the code race for the same row in `consume`, which never spends an
  attempt that names nobody. `spendCodeAttempt` counts a code before anybody compares it, so the caller decides by the
  count it returns. `open` ends the earlier attempts of the same browser and of no other. A change that takes a person's
  sign-ins away groups `endForPrincipalChange` with its own (`openMailSignIns`) in a transaction that starts with the
  principal's lock. It ends an attempt just spent too, because its login may wait for a second factor or be on its way:
  `createMailSession`, and `createWaitingSession` after a code, take the same lock and open a session only while the
  attempt stands. The row holds hashes only; the code is derived (`Signer.emailCode`), not stored. Maintenance deletes a
  row a day after it ended.
- **AN APPLICATION'S `signIn` WORDING IS AN INTRODUCTION; THE LINK, THE CODE AND THEIR ADVICE ARE IAM'S** (ADR-0102,
  `mailTemplateProblems` and `iamMessageTemplate` in `@fabrika/auth-core`). It fills `{{displayName}}` alone and holds
  no address, and IAM asks again once the name is in it (`filledWordsNameAddress`): with one, the message is IAM's alone. A new
  placeholder there must not be able to bring an address.
- **THE ANSWER TO A SIGN-IN MAIL REQUEST KNOWS NOTHING OF THE ADDRESS** (`auth/email-sign-in.ts`). `handleStart` answers
  the same page, headers and cookies whatever happened, and issues the same statements before it for every address; the
  lookup, `bindPrincipal` and the mail run in `deliver`, a turn of the event loop after the answer. Never read the
  principal of a typed address before the answer, never vary the answer by a limit, and charge the limits for unknown
  addresses too. The installation's bucket is only read before the answer and charged by a mail that goes out, so
  made-up addresses cannot spend it. The person, the permission and the address are checked again when the link or the
  code is used (`attemptPerson`). A refused code answers one page whatever refused it. A limit that a stranger can use
  up for somebody else needs a way around it for who showed that the address is theirs (`ownLimit`), and there is none
  on the codes of the installation.
- **OPENING A SIGN-IN LINK SPENDS NOTHING.** `GET /auth/email/open` is a static page, its script posts the token to
  `/auth/email/inspect`, which only reads, and the button's `POST /auth/email/open` signs in. A scanner that runs scripts
  reaches the button and no further, so no page of the flow may press it.
- **A MAIL SIGN-IN REPLACES THE LOGIN ITS BROWSER HOLDS** (`issueSession`, `createMailSession`'s `replaced`, ADR-0102), in the
  batch that opens the new one. The applications would go on with the old login's sessions otherwise, another person's too.
- **AN ADMINISTRATOR GIVES THE PERMISSION, NEVER A WAY IN AS THE PERSON** (`admin/email-sign-in.ts`). `emailSignIn.send` answers
  the address and the expiry, not the link; its attempt's `browser_hash` is `administrator:<person>`, which no cookie hashes
  to, so its code signs nobody in and neither the mail nor the page shows one. `enable` is guarded by the mailbox the
  administrator saw; `disable` ends the `email` sessions and the open attempts in one transaction, needs no switch, and starts
  with `principalLockStatements`; `enableExternals` counts and writes in one statement, so it gives the permission to the
  confirmed number or to nobody. The method's switches are the installation's configuration: no procedure writes them.
- **Never log a secret, a key, or an error object that may quote a connection string.** Log which
  surfaces are enabled, not what enabled them. `src/log.ts` (`logError`/`logWarn`) is the ONE place a
  caught value becomes a log line, and it emits only an `Error`'s own message — a driver error
  carries the DSN it failed on and a fetch error carries the URL. Never pass a caught value to
  `console.*` directly.
- **OIDC configuration is FATAL when incomplete, on both engines.** `buildOidc` requires
  `OIDC_ISSUER`/`OIDC_CLIENT_ID`/`OIDC_CLIENT_SECRET` whenever the method is enabled. The Bun path
  always did; the Worker substituted empty strings and served a method that could only fail at the
  redirect. Refusing to boot beats booting misconfigured — so a local `wrangler dev` is password-only.
- **`OIDC_REQUIRED_CLAIMS` IS CHECKED ON THE VERIFIED id_token, BEFORE ANYTHING ASKS WHO IT IS.** `verifyIdToken` answers
  `claim_mismatch` for a missing, other or non-string claim, and the callback refuses it (`oidc_claim_mismatch`, 403,
  `wrongAccountPage`) before the principal lookup, so no known person, invitation, bootstrap admin or allowlisted address
  goes around it. Never compare the address, and never log a claim's value. `hd` on the authorization URL is a hint for
  one required value and checks nothing. `parseOidcRequiredClaims` lives in `@fabrika/auth-core`, so the installers
  refuse what IAM would refuse; it is parsed with OIDC off too. The second-factor cookie holds a digest
  of the rule the token met (`claimRule`), and a changed rule ends the held sign-in as expired, so the five minutes of the
  code form do not go around a rule set meanwhile. The deploy var is `FABRIKA_IAM_OIDC_REQUIRED_CLAIMS` on
  Cloudflare; the Bun runtime reads the unprefixed name and refuses to start with the prefixed one.
- **A PROVIDER THAT FAILS ENDS ON `singleSignOnFailedPage`, NEVER ON `internal error`.** `OidcClient` throws
  `OidcProviderError`, whose message is safe to log and whose `unavailable` picks 503 or 502; every request to the provider
  has a time limit. The page links to `/auth/login` with the destination of the signed flight, never of the callback's URL,
  and is a link, not a redirect: with OIDC alone the sign-in page goes to the provider again. Of the callback's `error` only
  a standard code reaches the log, and `error_description` nothing. `handleCallback` alone spends the flight, on every
  answer it returns, so a page made deeper (a 503 of `refuseLogin` or `issueSession`) spends it too.
- **`OIDC_FIRST` AND `OIDC_DISPLAY_NAME` ARE PRESENTATION.** Only `loginPage` reads them: the provider's button first, the
  password form in a `<details>` under it (open again after a refused password). No route accepts or refuses anything by
  them. `parseOidcPresentation` in `@fabrika/auth-core` refuses the first with OIDC off, at boot, deploy and install.
- **IAM IS THE OAUTH 2.1 AUTHORIZATION SERVER FOR MCP CLIENTS, AND ONLY FOR REGISTERED ONES (ADR-0049).**
  `OAUTH_CONFIG` (on Bun the deploy var `FABRIKA_IAM_OAUTH_CONFIG`; on Cloudflare computed by `fabrika.config.ts` from
  the console's origin and hosts, with the console's `/mcp` while `FABRIKA_PLATFORM_MCP_AUTHORING` is on, checked with `parseOAuthConfig` at deploy; unset = every OAuth path 404s, malformed
  fails the boot) lists the resources with their scope ceilings and the installation's `hosts` (optional; both deploys
  write them). It lists no client: a `clients` key is an unknown key and fails the boot (ADR-0089). The clients, CIMD
  client ids (kind `claude`, `chatgpt` or `external`, a label only) with their exact redirect URIs, are rows in the
  registry, below. An unregistered client id is refused before any fetch, and a
  fetched metadata document can never add a redirect URI. A scope grant is a CEILING: the token's
  `perms` are the user's LIVE permissions at the resource's app narrowed by it (`narrowPermissions`),
  re-resolved at every code exchange and refresh together with the grant, its IAM session, and the
  principal. A grant expires with the session it was given under and cascades with its row. One code
  per grant, so the grant IS the refresh-token family: a replayed code or a reused rotated refresh
  token revokes it. Resource tokens are signed with `typ: at+jwt` (`Signer.signResourceToken`).
- **TWO CLIENTS ARE NO DOCUMENT: `fabrika-cli` (`OAUTH_CLI_CLIENT_ID`) AND `agent-cli` (`AGENT_CLIENT_ID`, both
  `@fabrika/auth-core`).** Both are public, have no redirect URI and are never registered: neither can complete
  `/oauth/authorize` or redeem a code; each obtains a grant through the device flow, below, refreshes and revokes it, and
  is refused when it sends an assertion (`EstablishedClient` kinds `cli` and `agent`). They are the only client ids that
  are not CIMD URLs (`isOAuthClientId`).
- **A GRANT MAY COVER SEVERAL RESOURCES OF ITS ONE APP** (`oauth_grants.resources`, NULL = `resource` alone). Each token
  names one of them, the `resource` of the exchange or refresh, and carries the ceiling of that resource's scopes;
  a resource the grant does not list is `invalid_grant`. A scope declared with a `parameter` (a scope dimension type)
  is requested only as `<scope>:<value>` and narrows each of its scope-less actions to that value
  (`resolveOAuthScopeToken`, `@fabrika/iam-contract`): `deploy:alpha` with parameter `app` holds its actions at app
  `alpha` only, whatever wider grant the person holds. A parameterized scope is never a default scope.
- **AN IDENTITY-ONLY CLIENT IS SERVED ITS OWN RESOURCE ALONE, AND ITS TOKEN CARRIES NO PERMISSION** (ADR-0084,
  `OAuthManagedClient.identity`). An `external` client may be bound to `{ app, resource, roles? }`; `externalApps.put`
  refuses a binding whose app is a platform audience or a registered resource's app, or whose resource is a registered
  one. `checkAuthorization` serves such a client that resource with the scope `identity` and nothing else, and
  `grantCeiling` mints its grant with `perms: []` and the person's `email`, and refuses any other grant it holds. With
  `roles`, `heldIdentityRoles` reads the person's GLOBAL grants of the declared role keys at the app (an internal
  principal only), the token names them in `roles` and ends with the earliest of their grants, and a person holding
  none is refused at the consent (`access_denied`), the exchange and every refresh. The roles are the app's vocabulary,
  each granting no action, read from the registry (`origin = 'app'`); registering an id adopts the roles an earlier
  release's deploy reconciled under it. No deploy reconciles them any more.
- **EVERY OAUTH PATH READS ITS CLIENT THROUGH `registeredClient` (`src/oauth-clients.ts`), FROM ONE SOURCE** (ADR-0089):
  the authorization request, client authentication at the token and revocation endpoints, and every exchange and
  refresh (`grantCeiling`). The source is the registry alone (`oauth_clients`, `external_apps`, migration 0038), whose
  row is parsed again with `parseManagedClientEntry` into a `ManagedOAuthClient`, so a row it refuses is no client.
  `oauth_registry` holds the import mark releases v0.9.0-dev.46 and dev.47 wrote; nothing reads it now, and it stays so
  a rollback to such a release finds its mark.
- **AN EXTERNAL APPLICATION IS WRITTEN WHOLE, BY AN INSTALLATION ADMINISTRATOR; AN AUTHORING CLIENT ONLY BY THE
  PROVISIONING KEY** (`admin/external-apps.ts`, `repositories/oauth-registry.ts`). `externalApps.put` writes the
  record, the name (`app_presentation`), the roles through the schema reconcile's own statements
  (`reconcileStatements`; no roles clears the vocabulary), the bound clients and the audit rows in one batch, which also
  revokes the grants of a client it drops and every grant for an earlier resource (one bulk `iam.oauth.grant.revoke`
  per reason, under the app: the batch, not the caller, decides the set); `delete` removes the same and fails whole
  when the record is gone. Every put refuses an id holding any other vocabulary (`foreignVocabulary`: actions, scopes,
  a role granting an action, a return origin, …), and the deploy's `PUT /admin/apps/:app/schema` refuses an external
  application's id (409). The resource is no registered resource and on no host of `OAUTH_CONFIG.hosts`, the issuer or
  a registered resource; a concurrent put that took it is `ExternalAppResourceTaken`, the same 409.
  `oauthClients.put | delete` answer 403 to anyone but `provisioning-admin`, like `grantApproval.set`.
  Each writer refuses a client id the other owns (409), and a guard statement rolls a put back if one was written in
  between. Both writers write whether or not an import ever ran.
- **A RESOURCE IS SERVED TO ONE KIND OF CLIENT** (`servesClient`, `oauth.ts`). `client: 'cli'` serves it to `fabrika-cli`
  alone, through the device grant; without it only the managed clients get it, through an authorization code. Every
  lookup (the authorization request, the device start, its consent page and each mint) filters by it, so an MCP client
  never holds a token for the console's RPC, nor the CLI one for `/mcp`. `agent-cli` is served no configured resource:
  application environments alone, below.
- **AN APPLICATION ENVIRONMENT IS A RESOURCE OF `agent-cli` ALONE, AND ITS RESOURCE TOKEN CARRIES NO PERMISSION**
  (ADR-0090, `agent-resource.ts`). The resource is an origin with no path (`https://<host>`), registered in
  `app_return_origins` by exactly one `<app>@<env>` id that is no platform audience and whose reconciled schema sets
  `agentCallers` (`app_agents`, migration 0042); anything else is `invalid_target`, at the start and at every mint. The
  grant holds one scope token (`read`, `write`, either narrowed to `<dimension>=<value>`; none asked is `read`), and
  `action:<action>` tokens when it is cut to actions. auth-core's `parseAgentGrantScope` is the only reader of both the
  request and the stored `scopes`, and refuses what it does not know: never read them another way. A
  narrowed dimension must be declared in `app_scopes`, at the start (`invalid_scope`) and at every mint, and an asked
  action in the schema's actions at the start. Its ceiling is
  `{ kind: 'application' }`: the resource token is `perms: []`, and the person's live permissions are resolved only by
  the exchange. The agent's `agent_label` (at most 64 characters, no control character, `isAgentLabel`) travels from the
  attempt to the grant; every `iam.oauth.grant.create`/`revoke` record names the label, the approving login and the
  expiry (`grantRecord`). Like every OAuth path, it needs `OAUTH_CONFIG`.
- **AN ACTION MARKED `consent: 'explicit'` IS IN A CLIENT'S TOKEN ONLY WHEN THE GRANT NAMES IT** (ADR-0109,
  `app_actions.consent`, migration `0066_action_consent`). Every token minted for a client of a person passes
  `grantConsentRule(services, grant)` to auth-core: `narrowToAgentGrant` at the agent's exchange, `narrowToClientGrant` for a client
  with a permission ceiling. The rule is a required argument, so a new mint cannot leave it out; `NO_CONSENT` only
  answers the device page what the person holds without it. Read live at every mint, it covers the grants given before the mark. The device page asks for
  such an action unchecked in a list of its own, and names those a request without a list does not get. A client that
  takes its scopes whole (a registered one, `fabrika-cli`) needs every box of its page checked. **The grant stores the
  answer** (`consent-boxes.ts`): `named_actions` are the boxes checked, and nothing else counts as named for such a client,
  because `scopeCeiling` reads today's configuration; `withheld_actions` are all marked actions the grant was given
  without, left out after the mark goes too. Every page posts `asked`, the id of the lists it showed, the passkey step
  included; another id approves nothing.
- **`write` IS SERVED ONLY WHERE CONTROL'S `agent-write` GATE IS `open`, OR `passkey` WITH A CONFIRMED APPROVAL** (ADR-0090 §5). Control mirrors each
  environment's gate into `app_grant_approvals.agent_write` beside `credentials` (`open` unprotected, `passkey` by default
  when protected, `refuse` when chosen); no row, NULL, a gate this release does not know, or one written at another
  revision than the row's (`agent_write_revision`, which a rolled-back IAM does not move) reads `refuse`.
  `agentModeServed` (`agent-resource.ts`) is the one place the rule lives, read at the device page and at every exchange,
  so a gate that tightens refuses a `write` grant from its next exchange on, while the gate holds. Under `passkey`, Allow on `write` renders a ceremony
  page (`confirmWithPasskey`, `oauth-device-page.ts`) whose assertion is bound to the attempt, the scope, the actions and the lifetime
  (`iam:device:<sha-256>`); its time and the passkey's credential id are stored as `passkey_confirmed_at` and
  `passkey_credential_id` on the attempt and copied to the grant and its `iam.oauth.grant.create` record, and a
  `write` grant without it is refused there. The device page offers `read` for a `write` request it cannot serve (no
  passkey held, or `refuse`) and says why (`approvableAgentScopes`: never wider than asked, the narrowing never dropped or changed), and the
  exchange answers `write_refused`.
- **ONLY THE PROXY EXCHANGES AN AGENT'S GRANT, FOR THE PERSON'S APPLICATION TOKEN WITH `act`** (`mintFromGrant`,
  `agent-grant.ts`; `POST /auth/mint/grant` behind `proxyKey`, the `mint-grant` row; on Cloudflare refused over a binding
  marked `props.worker: 'application'`). It verifies the resource token (signature, `typ`, `aud` = the resource, `oauth.app`
  = the app, client `agent-cli`), the grant row (client, app, person, resource) and `grantAuthority`, then signs the
  person's live permissions at the app, narrowed with `narrowToAgentGrant` to the grant's value and actions, with
  `act: { sub, grant, scope, label? }` and no session, under the proxy-minted bound. It expires at the earliest of 300 s,
  the resource token's `exp`, the grant, the login and the authority deadline. A revoked grant, an ended login or a
  disabled person refuses the next exchange (`invalid_grant`).
- **A TOKEN WITH `act` IS HELD TO ITS SCOPE AT IAM TOO** (`membership.ts`). A `read` token is refused
  `requestDelegation` and every membership, scope and link write (`memberCallerOf` with `writes`); reads stay open. An
  agent's `revokeLink` of its person's own link requires the token's entries to hold the mount's `issuedBy` on some value
  of the link's chain (`issuesOnChain`), as `issueLink` checks. No admin path accepts it (`resolveAdmin` requires a
  session token). `IamRpc.audit` and every record of a member, scope or link change (`memberEvent`) read
  `act` from the verified token, never from the event, and write `audit_events.actor_id` (`oauth:<grant id>`) and
  `actor_label` (`agentActor`, which `adminActor` uses for the command-line client's grant too).
- **A DEVICE GRANT IS EACH BUILT-IN CLIENT'S ONLY WAY TO A GRANT, AND IT IS BOUND TO THE SESSION THAT APPROVED IT** (RFC 8628,
  `oauth-device.ts`, `oauth-device-page.ts`, `oauth_device_authorizations`). `POST /oauth/device_authorization` takes
  `agent-cli` (above) or `fabrika-cli`, the latter with at least one scope and one to eight resources of one app (`resource` is the one parameter that may
  repeat), each scope resolvable on every resource, and stores only the hashes of both codes; an
  `agent-cli` attempt lives thirty minutes (its person reads the code on another screen), a `fabrika-cli` one five
  (`OAUTH_DEVICE_ATTEMPT_TTL_SECONDS`), each polled every five seconds. Starts are counted per client address first, where the composition names one (30 per 10 minutes), and only
  an admitted start counts against the client's bucket (10 000 per 10 minutes, then one minute refused): with one client
  that bucket is installation-wide and bounds a flood's rows, so it must never be small enough for a burst to fill.
  `/oauth/device` needs an IAM login. A GET never decides. With a well-formed `user_code` in the URL and a navigation
  the person started (`Sec-Fetch-Site` `none` or `same-origin`, or `same-site` or `cross-site` with `Sec-Fetch-User: ?1`
  on a top-level document navigation: a click on a link on a sibling host (the console, or an application) or on another
  site; `personStarted`) it counts an entry, looks the code up and goes straight to the decision, the code shown large
  to compare with the terminal (RFC 8628 §5.4). A signed-out person-started GET sets `__Host-fabrika_device_link` (the
  code's hash, 10 min) on its redirect to sign in, so the return from an OIDC provider, which arrives `cross-site`, does
  the same; the next GET spends it. Any other GET renders the code form and spends nothing: another page, same-site or
  cross-site, cannot burn the budget by script alone, since each entry it causes takes a user activation on it (a click
  or a keypress) or a completed sign-in (or a sign-out, then a sign-in).
  The cookie matters only for a sign-in return the browser does not mark user-activated. The same-origin POST
  counts the entry before it looks the code up, at most twenty entries per person per 10 minutes (then
  even a right code is refused), shows the scopes, the resulting actions narrowed by the person's live permissions, a warning for a scope bound
  to no value, the end of the approving login, and a lifetime of 1 h, 24 h or 7 days, 1 h only for `admin`, and
  30 days too for `agent-cli`, never longer than the start's optional `lifetime` (one of those, in seconds, else
  `invalid_request`; stored uncapped as `requested_lifetime_seconds`, migration 0054), which it preselects and caps to
  the client's longest (`lifetimeBounds`, refused above it at approval); for `agent-cli` it shows the application case (ADR-0090: the
  environment and origin, the scope in words, the narrowing with the value's label or a notice that nothing checks it,
  the agent's label as its own words, and a checkbox per asked action: the person takes some away, never adds one, and
  keeps at least one). Approval records the person, the IAM session and `min(lifetime, sessionEndsAt)` on
  the attempt, and for `agent-cli` the scope and actions approved. A redemption checks the grant's authority first, then writes the
  claim, the grant, its `iam.oauth.grant.create` record and its first refresh token in one batch guarded by the claim,
  so exactly one poll gives a grant. Polls are admitted once per
  interval (`slow_down` adds five seconds, at most 60); a spent device code presented again revokes its grant.
- **A PERSON LISTS AND REVOKES THEIR OWN GRANTS ON `/auth/account`, AND ONLY THEIR OWN** (ADR-0090 step 6,
  `auth/account.ts`). The page needs `currentLogin` (an active user's IAM login; none is a redirect to sign-in and back,
  a POST included, which then revoked nothing). It lists the person's grants in force (`listLiveForPrincipal`: not
  revoked, not expired, the approving login not revoked), newest first, at most `ACCOUNT_GRANTS_SHOWN`, each confirmed one
  with the label of the passkey that confirmed it (or that it was since removed). The same-origin
  POST revokes a grant by id with `revokeOwnGrant`, whose UPDATE names the person, so another person's id, an unknown
  one and a spent one all answer "already ended" and change nothing. A revocation writes `iam.oauth.grant.revoke` under
  the person, `reason: 'owner'`, in its own statement. Words come from the catalog in the person's language. The page
  is the console's wide frame (`htmlPage` `layout: 'workspace'`): passkeys first, then the person's sign-ins, then the grants grouped by what they reach,
  each with its last renewal (`lastRenewed`, the latest spent refresh token), and a revocation asks in a `<dialog>`
  before it posts (`CONFIRM_SCRIPT`; a browser without `<dialog>` posts at once, as before).
- **THE CLIENT'S DOCUMENT, NEVER THE REQUEST, PICKS HOW THE CLIENT AUTHENTICATES** (`oauth-client-auth.ts`).
  A `none` document is a public client and is refused if it sends an assertion; a `private_key_jwt` document
  (ChatGPT) must send a JWT assertion at `/oauth/token` and `/oauth/revoke`, verified against the `jwks_uri`
  the contract parser confined to the client id's origin. Authenticate before spending a code or refresh
  token. A `jti` is single-use per client (`oauth_client_assertions`), kept until `exp` plus the clock
  tolerance, because the verifier still accepts the assertion that long.
- **REVOCATION STOPS REFRESH, NOT AN ISSUED ACCESS TOKEN.** Revoking an OAuth grant or ending its
  session refuses the next code exchange or refresh; an access token already minted stays valid until
  its `exp`, at most `DEFAULT_TOKEN_TTL_SECONDS`. `verifyAccessToken` (every native caller) refuses a
  resource token; only `verifyResourceAccessToken` reads one, for `/oauth/revoke` and for the agent exchange.
- **THE REVOCATION FEED IS READ FROM THE TIMESTAMPS, NOT WRITTEN BESIDE THEM** (ADR-0022, `revocation-feed.ts`,
  `repositories/revocations.ts`). `revocations({ since })` lists, newest first, every subject with `principals.disabled_at`,
  `sessions.revoked_at`, `credentials.revoked_at` (an anonymous key is its own subject) or `oauth_grants.revoked_at`
  within the last `REVOCATION_FEED_WINDOW_SECONDS`, at most `REVOCATION_FEED_MAX_SUBJECTS` with `complete: false` past
  that. A new way to end a session, key, grant or principal must set one of those columns, and a prune must keep the row
  for that window (`pruneSessions` keeps a revoked session), or the proxy keeps serving its cached token up to 300 s. Only the proxy reads it: `POST /auth/mint/revocations` behind `proxyKey` (the
  `mint-revocations` row), and refused over a binding marked `props.worker: 'application'`. A failed read throws, so
  the proxy fails closed.

## Patterns

- Minting is two fronts over one resolve→sign core (`src/tokens.ts`): `mintToken` from the browser's
  opaque `__Host-px_session` cookie, `mintFromKey` from a `px_` credential; `mintFromGrant` (`src/agent-grant.ts`) signs
  through the same `signAccessToken` for an agent's grant. Both end in `signAccessToken`,
  so this runs about once per TTL per app — not per request.
- **`mintToken` alone names a session** (`sid`, ADR-0104), for a person and never for a service that is signed in: the id
  of the row the cookie resolved to, the application's child session, not the sign-in above it, which would join a
  person's movements across applications. An application compares it and keeps it, so it stays the row's id for the
  session's whole life; whatever renews a session must renew that row (`session-identity.test.ts`).
- **On D1 `mintToken` and `mintFromKey` read the database in ONE batch** (`MintReadRepository`, `src/repositories/mint-reads.ts`).
  On D1 each statement run alone is a round trip of tens of milliseconds, so the batch carries every read the decision
  may need: a read that depends on another's row is keyed on the cookie's or key's hash through a subquery, whether the
  decision looks at it or not. The decision code is unchanged and reads through `prefetchedRepositories`, which answers
  from the batch where it holds the key asked for and from the database otherwise, so a read the batch misses costs a
  round trip and never changes an answer. A new read in either mint's decision goes into the batch;
  `mint-reads.test.ts` counts the calls of each mint. On Postgres, where the port sends a batch's statements one by one,
  the batch would only add statements, so there the mints read the credential or session alone and the rest as the
  decision asks, as before. The batch is `MintReadRepository`'s own SQL: a composition root that replaces a capability
  it reads (principals, grants, credentials, sessions, workloads, terminals, app schema) replaces `mintReads` too.
  `resolveAdmin` reads a session token's principal and its authority at IAM the same way (`forPrincipal`), one round trip
  where it made four: after every check of the token, live at each request, and never kept for the next one.
  A call the console makes follows: the command-line client's grant (`forGrant`), one person's page
  (`forPrincipalEverywhere`) and the applications whose people a person administers (`forAppPeople`, whose batch also
  reads the schema revision a delegated change is checked against, so the revision is the one of the rows beside it).
  `appPeople.grant` and `.revoke` read the role they give or take live after it: a change that waits for approval has no
  revision guard at its write.
  `admin-reads.test.ts` pins the round trips of each such call. Read per row of a list with a join or a set
  (`listGrantsFor`, `grantRequests.listOpen`, `listDirectory`), never with a statement for each.
- Human authentication methods compose (ADR-0020); password support is `src/password-*.ts` and its
  transient rows are pruned by the same cron as `auth_log`.
- Every admin list is a PAGE: `before` (a keyset cursor over the UUIDv7 id) + `limit`, one query for
  the page and one for its fan-out. `principalStatus` is expressed in SQL rather than filtered after
  the read, because filtering afterwards made `limit` mean nothing. `cron.test.ts` asserts a row count
  per table, so adding or dropping a table the sweep owns is a visible test change.
- Background work goes through the `WaitUntil` port, so a Worker's `scheduled` writes settle and a
  process logs a failure instead of dying on an unhandled rejection. A change's audit row is never background work.
