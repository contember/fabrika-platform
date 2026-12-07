# A read-only console session from a device grant

**TLDR.** Today an agent cannot open the console in a browser. The console's `GET /*` row and every console page
admit only a person's IAM session. A device grant reaches only the two RPC paths, as a bearer that no browser
navigation carries. Proposal: a new `fabrika-cli` preset `view`. A person approves it on the device page as they
approve `deploy` today. IAM then issues the agent's browser a console session against the sign-in handoff that same
browser started. The session holds read actions only and lasts at most an hour. It ends with the grant, and the
console's services refuse every mutation to it. The proxy and the console's service table do not change. To decide:
the reach (one app or the whole installation), whether the console shows a reader's view or the person's, and the
lifetime. Estimate: about 5 h of agent time for one PR (IAM, auth-core, Control, Operations, CLI, docs). The user is
needed for the release and upgrade cards, and at the screen for the first device code.

This is a draft for a decision. On a yes it becomes an ADR (the next free number) and the PR that builds it.

## What is open at the source

Checked on `main` at `ae98bb005`:

- The console's last row is `'console': s.service('GET', '/*', { callers: ['human'] })`
  (`packages/control/fabrika.service.ts`). Every page of the SPA, and every row it reads through (`api-root`,
  `iam-admin-*`, `operations-api-root`), admits `human` and at most `machine`.
- `endpointCaller` (`packages/proxy-core/src/authorize.ts`) reads a non-`px_` bearer only on a row that admits
  `oauth` (or an application row that lists `agent`). On any other row a bearer is a `px_` key or `invalid_key`. No
  bearer and no `human` caller is a 401, and `human` is the session cookie alone.
- The device grant (`fabrika control auth device`, `docs/reference/cli-device-grant.md`) mints resource tokens for
  `/api/rpc` and `/operations/api/rpc` only, one resource per token. A browser cannot carry them: a navigation sends no
  `Authorization`, and one header scoped to the console's origin cannot carry two resources' tokens.
- ADR-0090's `agent-cli` grant reaches application rows that list `agent`, never installation rows, and no scope
  admits an `spa` row.

So no credential an agent can hold today renders a console page. Nothing in the backlog or in open PRs addresses it.

## The proposal

```mermaid
sequenceDiagram
  participant A as Agent (CLI)
  participant B as Agent's browser
  participant P as Console proxy
  participant I as IAM
  participant U as Person
  A->>I: device_authorization (fabrika-cli, preset view:<app>)
  I-->>A: user_code, verification_uri
  U->>I: approves on the device page (1 h, read-only)
  A->>I: token poll → resource token + refresh token
  B->>P: GET https://<console>/
  P-->>B: 302 to IAM sign-in (handoff: app, return, state, S256 challenge; verifier cookie on the console host)
  A->>I: POST /oauth/console-handoff (Bearer resource token, the sign-in URL)
  I-->>A: callback URL with a one-time code bound to the challenge and the grant
  B->>P: GET callback (code + verifier cookie)
  P->>I: exchangeAuthCode (unchanged)
  I-->>P: console child session, bound to the grant
  B->>P: console pages and RPC, as a session
```

### 1. A `view` preset on the console's RPC resource

`CONTROL_CLI_RPC_GRANTS` and `CONTROL_CLI_OPERATIONS_GRANTS` (`packages/control-contract/src/cli-access.ts`) gain
`view`:

| Preset | On Control's RPC                       | On Operations' RPC |
| ------ | -------------------------------------- | ------------------ |
| `view` | `deploy.read`, `data.read` (see below) | `operations.read`  |

It reads like `read`. The difference: a `view` grant is the only kind IAM accepts at the console handoff (§2), and an
`/api/rpc` or `/operations/api/rpc` token minted from it works on those paths like a `read` token. The device page
says what it is in words: "a read-only console in a browser, for at most an hour". It warns before Allow, as for
`admin`.

The reach is decision R (below): `view:<app>` narrows to one application, like every preset but `create`. A bare
`view` holds the read actions wherever the person holds them, like `create`.

The lifetime is decision L: one hour only, as `admin` has (`maxLifetime`, `grantCeiling`), or the usual 1 h / 24 h.

### 2. The console handoff: a code for the browser that asked, never a link to share

The agent's browser opens the console. The proxy bounces it to IAM's sign-in with the handoff it already sends today:
`app`, the return URL, `state`, the S256 challenge. The verifier stays in a `__Host-` cookie on the console's host.
The agent reads that sign-in URL from its browser and hands it to IAM with its grant:

`POST <issuer>/oauth/console-handoff`: `Authorization: Bearer <the view grant's /api/rpc resource token>`, a form
body `login_url=<the IAM sign-in URL>`. No redirect is followed, as for every credentialed request.

IAM checks, in this order, and refuses with one fixed reason each:

1. The token: a `fabrika-cli` resource token of the console's `/api/rpc` (`verifyResourceAccessToken`), signature,
   `typ`, expiry.
2. The grant, live: `grantAuthority`, as a refresh checks it (not revoked, not expired, its approving login usable,
   the person an active user). Its scope must be `view` or `view:<app>`; any other preset is `invalid_scope`.
3. The handoff: `readHandoff` on the URL's parameters, unchanged. The handoff's `app` must be an admin audience (the
   console's app id), and its return URL must be registered. Any other application is refused, so the endpoint never
   signs an agent into an application.

It answers `{ "location": "<console>/__fabrika/auth/callback?code=…&state=…" }` and writes an `auth_log` row and an
audit record (`iam.oauth.console_session`) naming the person, the grant, the agent's label and the client address. The
code is the existing handoff code (`auth_codes`), single-use, short-lived, integrity-bound to the challenge. It also
carries the grant id where a browser login's code carries the parent session.

The agent opens the location in the same browser. The proxy redeems it through `exchangeAuthCode` with the verifier
cookie, exactly as for a person. A leaked location therefore redeems nowhere but in the browser that started the
handoff. That is the reason for this shape over a sign-in link IAM would hand out: a link is a bearer credential, and
this code is not one.

The agent's browser never holds an IAM login cookie. IAM's own pages (the account page, the device page, passkeys)
never see it, so none of them needs a new refusal.

### 3. The session: a child of the approving login, narrowed to the grant

Redemption creates the console's app-bound child session as today. Its parent is the grant's approving login
(`oauth_grants.session_id`), and its new column `sessions.oauth_grant_id` names the grant. Three consequences:

- **Short-lived.** It expires at the grant's end, which is never after the approving login's end. Signing out of
  that login ends it through the existing parent join. Revoking the grant (the account page, RFC 7009 revoke, an
  administrator) ends it through the same join extended to `oauth_grants.revoked_at`.
- **Scoped.** `mintToken` for such a session signs the person's live permissions at the console, narrowed by the
  preset's actions (`narrowPermissions`, the ceiling OAuth scopes and terminals already apply, ADR-0067 §4). It
  re-reads the grant at every mint, and refuses (`invalid_session`) once the grant, the login or the person is no
  longer usable.
- **Marked.** The token does not carry `session: true`. Instead it carries a new claim,
  `grant: { id, preset: 'view' }`. `callerOf` still answers `human`, so the console's rows admit it with no change to
  the proxy, the service table or the manifest.

Revocation reaches the proxy's cache through the revocation feed. A revoked grant is already a feed subject
(`oauth_grants.revoked_at`), so a cached token is refused within the feed's interval, and the next mint refuses the
session.

### 4. No mutations: four locks, each enough on its own

1. **Permissions.** The token holds read actions only (§1). Every Control and Operations procedure checks its own
   action, as it does for a `read` grant today.
2. **Procedure kind.** Control's `/api/rpc` and Operations' RPC refuse every `mutation` procedure to a token carrying
   `grant` (403), before the procedure runs. This is one check per service at dispatch: the dispatcher already resolves
   the procedure and its `kind` (`packages/app/src/rpc/builder.ts`). It holds even if a read action were ever
   misnamed.
3. **Not a person.** `AuthContext` exposes the claim, and `isPerson` (`packages/control/src/iam.ts`) answers false for
   it. So every flow that needs the person in the console refuses it: approvals, protection, source connections and
   the GitHub `GET` routes behind `requireHuman`, builder pairing. `gateDirectWrite` (`isConsolePerson`) also stops
   treating it as a person. Without this line a view session would count as the person in the console and skip the
   approval gate; it is the one line the review must check first.
4. **IAM refuses it.** `resolveAdmin` already refuses a proxy token without `session: true`
   (`packages/iam/src/admin/router.ts`), so `/iam/admin/*` answers 403 and writes nothing. The same holds for
   `appPeople`, the step-up seam and the `credentials` gate's "person in a signed-in session". The console already
   reads IAM's 403 as "not an administrator" (`iamAdministration`, `packages/dashboard/src/lib/iam.ts`), so the shell
   renders.

The proxy's session admission is unchanged: a non-`GET` still needs `Sec-Fetch-Site: same-origin`.

### 5. Audited

- The grant: `iam.oauth.grant.create` (person, approving login, agent label, expiry), as every device grant.
- Each console handoff: its `auth_log` row and `iam.oauth.console_session` (§2).
- The redemption: the child session's `allow` row, which names the grant.
- Each mint: the existing mint `auth_log` row, from which the grant follows through the session.
- Control's and Operations' reads write no per-call record today, and this changes nothing there. "Audited" means
  who opened which console session under which grant, and when, not every page viewed.

### 6. What the console shows

The console hides what `consoleAccess` says the caller cannot do. A `view` token holds read actions, so the console
renders as a reader sees it: no Deploy button, no onboarding form, no Access tab (IAM refuses). This is decision V.

### 7. The CLI and the agent's procedure

- `fabrika control auth device --preset=view [--app=<app>]`, as for every preset (the device code lives five minutes,
  so the person is asked to be at the screen first).
- `fabrika control auth console --login-url '<the IAM sign-in URL>'` trades the grant's refresh token for an `/api/rpc`
  token, posts the handoff and prints the location on stdout. The location is useless outside that browser, but it is
  still not written to a log.
- In agent-browser: `open https://<console>/`, read the URL it landed on, run the command, `open` the printed location,
  then take the screenshots. One handoff per browser session; a new browser starts a new handoff with the same grant
  while it lasts.

### 8. What is not built

- The IAM part of the console (Access, people, audit) stays out of reach. A read-only IAM administrator needs
  `resolveAdmin` to resolve a narrowed administration. It also needs a decision on what IAM's reads may show an agent
  (sessions, the audit log with client addresses, people's mailboxes). That is a separate decision if it is ever
  needed.
- No console banner. A screenshot looks like the console. Adding a "viewing for agent X" bar is cheap if wanted.
- Nothing for `agent-cli` or applications: ADR-0090 already covers an agent at an application.

## Decisions for the user

```form
type: choice
id: reach
label: R. What may a view grant reach?
required: true
options:
  - {value: app, label: "One application (view:<app>) (recommended)", description: "Like every preset but create. The console lists only that app; installation pages (namespaces, sources, the app list beyond it) show empty."}
  - {value: both, label: "One application, or the whole installation", description: "A bare `view` also holds the read actions wherever the person holds them. Needed for screenshots of installation-level pages. The device page warns, as for create."}
  - {value: installation, label: "The whole installation only", description: "Simplest for screenshots, widest read."}
```

```form
type: choice
id: view
label: V. What does the console show the agent?
required: true
options:
  - {value: reader, label: "A reader's view (recommended)", description: "The token holds read actions; manager-only controls are hidden. Safest: no mutation is reachable by permission, kind or person."}
  - {value: person, label: "The person's view, every mutation refused", description: "The token holds the person's actions (narrowed by R), so screenshots show their buttons; locks 2–4 alone keep it read-only. A misclassified query with a side effect would be a hole."}
```

```form
type: choice
id: lifetime
label: L. How long may a view grant last?
required: true
options:
  - {value: hour, label: "One hour only (recommended)", description: "As for admin. A screenshot session is minutes; the person approves again next time."}
  - {value: day, label: "Up to a day", description: "The usual 1 h / 24 h choice; fewer approvals, a longer-lived read session."}
```

## Rollout path of an existing installation

1. **Generated files.** None change. The preset list is code. As with the `data` and `request` presets, Cloudflare
   recomputes IAM's `OAUTH_CONFIG` on every deploy, and Zerops' `platform deploy` rewrites `FABRIKA_IAM_OAUTH_CONFIG`
   from the regenerated template. No operator step.
2. **Environment variables.** No new variable.
3. **Provider state.** IAM gains two nullable columns, `sessions.oauth_grant_id` and the handoff code's grant id, in
   both migration sets. Existing rows carry NULL and behave as before.
4. **Floating pins.** None.

Before the upgrade, the new claim reaches no older reader. Control, Operations and IAM ship in one installation
release, so an older Control never receives a `grant`-marked token. An application never receives one: the handoff
refuses every app that is not an admin audience.

## Alternatives considered

- **The bearer in the browser** (agent-browser's `--headers`, origin-scoped). A console page reads three resources
  (`/`, `/api/rpc`, `/operations/api/rpc`) plus IAM's gateway, and a token names one resource. It would need a
  console-wide OAuth resource, which means a proxy-core change to bind one resource to several rows, a second resource
  in Control and Operations, `oauth` on the SPA row, and a header re-set every 300 s. It changes the enforcement point;
  the proposal does not.
- **A sign-in link IAM hands out.** It is one step shorter, but the link is a bearer credential to a session, and it
  needs an IAM login cookie in the agent's browser that every IAM page must then refuse. The handoff code (§2) binds
  the session to the browser that asked.
- **An `agent` caller on the console's rows** (ADR-0090's exchange). That exchange is a bearer per request, with the
  same header problem, and it would carry application-row semantics (`spa` kinds, `agentScopeAdmits`) onto
  installation rows.
- **The person's own Chrome profile** (`agent-browser --auto-connect`). It costs no code, but it hands the agent the
  person's whole authority, with no scope, no expiry, no audit of the agent and no read-only guarantee. That is what
  the task rules out.
- **A `px_` key with read actions.** The console's rows admit no key for `GET /*` (`human` only), and a key would
  live 30 days and carry no person to audit.

## Effort

One PR, about 5 h of agent time including two review rounds and CI. It touches authentication, so it gets two
reviewers. Parts:

- IAM: the endpoint, the code's and session's grant id with migrations on both dialects, the mint branch, the device
  page text.
- `@fabrika/auth-core` and `@fabrika/auth`: the claim and its `AuthContext` field.
- Control and Operations: `isPerson` and the kind check.
- control-contract: the preset.
- CLI: `auth console`.
- Docs: the ADR and `cli-device-grant.md`.

Tests: the deny cases of §2's order, a revoked grant ending the session at the next mint, every mutation refused at
both services, `isPerson` false, and `resolveAdmin` refusing the token.

After the merge come a release and the installation's upgrade, both on cards. Then the person is at the screen once
for the device code, and the agent takes the screenshots.
