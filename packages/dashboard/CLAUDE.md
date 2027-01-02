# @fabrika/dashboard

The unified console SPA (Delivery, Access, Operations): buzola file-based router + React 19, served by
control. Assumes the root CLAUDE.md.

Layout: `src/routes/` holds every page (`access/` and `operations/` included); plane-only code lives in
`src/access/` and `src/operations/`; `src/components/` and `src/lib/` are shared by all three planes.

## Commands (this package)

```bash
bun run gen          # regenerate src/buzola.gen.ts from src/routes/ (Buzola codegen via Bun)
bun run dev          # vite on :18292, proxies /api → :18291 (run the worker's `bun run dev` alongside)
bun run typecheck    # gen + tsrs --build
bun run build        # gen + tsc + vite build → dist/ (what the worker serves)
bun run test         # bun test src/__tests__ (excluded from tsc; no DOM), then the DOM tests in src/__tests__/dom, isolated
bun run ux           # UX checks against the seeded local stack (ux/README.md); `ux tasks` prints the task cards
```

A change to a console screen runs the UX review loop in `ux/` (personas, tasks, element map, exact checks, reviewer
brief): its personas and tasks are approved by a person, and a screen is judged against them, not added to them.

## Invariants

- **`src/buzola.gen.ts` is GENERATED: never edit it.** Run `bun run gen` after adding/moving a route
  under `src/routes/`. `typecheck` and `build` run `gen` first. It is the only route map: a page lives
  in its route file, never behind a re-export shim.
- **API DTO types come from runtime-neutral contract packages.** `src/lib/api.ts` re-exports
  `@fabrika/control-contract`; Access uses `@fabrika/iam-contract` and Operations
  `@fabrika/operations-contract`. Keep server code, persistence types and runtime bindings out. Keep browser code away from the runtime entrypoints of `@fabrika/control`, `@fabrika/iam`, and
  `@fabrika/runner-container` or `@fabrika/runner-cloudflare`.
- **Auth uses Fabrika IAM (no Cloudflare Access edge).** Delivery calls use the typed
  `ControlRpcContract` client in `src/lib/api.ts`. On the proxy's 401 for a `human` row, carrying a `loginUrl`, the shared
  RPC client opens IAM login with `redirect` rewritten to the current page. A short `sessionStorage`
  guard breaks the loop if IAM returns an identity that is still unauthorized. The overview's IAM
  snapshot uses `IamAdminRpcContract` directly with auth bounce disabled because that panel is
  best-effort; the Access routes use the same contract (`src/access/lib/api.ts`) with normal auth bounce.
  Operations uses `OperationsRpcContract` through control's `/operations/api/rpc` gateway
  (`src/operations/client.ts`). Every client is a plain `createRpcClient`, with no positional adapters.
- **The first page's code loads beside the session, not after it** (`main.tsx`, `lib/first-page.ts`). The root layout
  renders no page until `consoleSession()` answers, and the router preloads only later navigations, so `main.tsx` starts
  both before it renders. Only code is loaded early: a page's data waits for the gate.
- **Sign-out is IAM's, not the console's** (`src/lib/session.ts`). The account menu at the foot of the rail links to IAM's `GET /auth/logout`
  confirmation, whose same-origin POST revokes the IAM login and so every app session derived from it; IAM refuses a
  cross-site POST, so never post it from the console. IAM's origin comes from `/.well-known/fabrika-builder`. The
  signed-in name is Control's `consoleAccess` principal, or IAM's `me` when Control does not answer.
- **The console shows what its caller may use; it decides nothing** (`src/lib/console-access.ts`). `consoleSession()`
  reads, once per load and without a login bounce, Control's `consoleAccess`, IAM's `me` (answers administrators only:
  `iamAdministrationScope` of its permissions says whether of the installation or of some applications' people,
  ADR-0058) and `appPeople.apps`. `mayOpen` gives each rail page the rule its LOADER needs, so a page in the rail loads: the
  overview and Fleet need `app.manage`, `namespace.manage` and `deploy.read` globally (what Control asks for `fleet.list`), Applications `app.manage` globally,
  Deploy runs `deploy.read` in any scope, Data `data.read` in any scope, Operations `operations.read` in any scope, Access's Users any IAM administration, every other Access page (External applications included) and
  Settings → Branding, Passwords and Provisioning the installation's, Settings → Provider backups `namespace.manage` globally, and Settings itself any one of its tiles. The root layout drops the rest,
  answers a hidden page reached by URL with "not available", and shows the no-access page when nothing is left. A
  part no service answered is `null` and reads as usable, so an outage still shows its own page. Controls use
  `mayDo` at the object's app and environment (`ConsoleAccessContext`). The action names come from the contracts:
  `CONTROL_ACTIONS` (`@fabrika/control-contract`) and `OPERATIONS_ACTIONS` (`@fabrika/operations-contract/access`).
- **The rail holds day-to-day work; Settings holds what is set once** (`routes/settings/index.tsx`, `lib/settings.ts`).
  Namespaces, Provider backups, Source connection, Branding, Password policy, Provisioning, External applications and
  Telemetry sources are large tiles on `/settings`, grouped by plane, each with a state read after the page on its own (a failed
  read leaves the tile without one). Each keeps its address and its own `mayOpen` rule: `workspaceGate` reads the page's
  rule (`PAGES` in `_layout.tsx`), never Settings', and the rail's Settings item stays lit on all of them. Mail stays
  in the rail: it is a message log with a held-mail queue. Provider backups sits beside Namespaces, whose stores it
  reads: a status read, but of what the installation is set up with. A new page that is configured once goes to `SETTINGS_GROUPS`.
- **The rail stands in a 1440×900 window.** Home (the console overview), then the planes' sections; Settings and the
  person are pinned at its foot outside its scroll (`nav[aria-label="Installation settings"]`), and the scroll fades at
  its foot when items run on below it (`useScrollMore`). The drawer lists Settings last instead. Every item has its own
  icon. A new rail item costs 33px: check the full rail still fits before adding one. A "Skip to content" link is the
  page's first focusable element.
- **What waits for the viewer's decision is counted once, by `lib/waiting-decisions.ts`**: parked deploys, pending
  requests and plans, and other administrators' grant requests, less the ones the viewer cannot move on (their own
  first approval of two, their own request when its requester may not approve). The rail's count beside Approvals and
  the overview's first tile, "Waiting for you", both use it; the overview's "Needs attention" lists those decisions
  first. The rail reads Control's three lists on load, on a navigation at most every 15 seconds and once a minute while
  visible, with no sign-in bounce; IAM's grant requests no more often than `OVERVIEW_ACCESS_REFRESH_MS`, as IAM audits
  every read. The console decides nothing: each decision is checked again where it is made.
- **Settings → Branding edits the installation's client logo, which IAM keeps (ADR-0066).** The page calls IAM's
  `brand.set` / `brand.clear`, then Control's `namespaces.republishAll` when the caller holds `namespace.manage`, so the
  proxies of every namespace publish it; IAM's pages show it at once. `lib/branding.ts` holds a chosen file to
  proxy-core's own `brandImageProblem` before it is sent, so the page refuses what IAM would. The console itself keeps
  fabrika's mark: never draw the client logo in the shell.
- **Settings → Passwords sets the installation's minimum password length, which IAM keeps (ADR-0020).** The page calls
  IAM's `passwordPolicy.get` / `.set`; `lib/password-policy.ts` holds a typed value to the range IAM answers with
  (`minLengthFloor`–`maxLength`) and words the risk: a note below the default, a `notice-bad` warning below 8. IAM checks
  the value again.
- **Settings → Provisioning holds the installation's SCIM token, which IAM keeps (ADR-0091).** The page calls IAM's
  `scim.get` / `rotateToken` / `revokeToken`, shows the tenant URL, and shows a new token once (`SecretModal`). Rotation
  and removal confirm first: both stop the identity provider until it holds the new token.
- **Passkeys live on IAM's host, so the console runs no WebAuthn ceremony.** Account → Passkeys
  (`routes/account/passkeys.tsx`) and the account menu link to the passkeys section of the person's IAM account page
  (`ConsoleSession.passkeysUrl`, from `ACCOUNT_PAGE_PATH` and the discovered IAM issuer); without IAM's origin the page
  says so. The user page's Sign-in tab lets an installation administrator remove every passkey of a person
  (`passkeys.reset`).
- **A decision that takes a passkey is confirmed on IAM's step-up page first** (`lib/decision-step-up.ts`
  `startDecision`, `components/PasskeyCheckPrompt.tsx`, the approval, request and plan pages). Under `stepUp: webauthn` the page asks
  Control's `approvals.challenge` / `approvals.requests.challenge` / `approvals.plans.challenge` for a challenge bound to that one decision and posts
  nothing yet: the person opens the challenge's `url` in a new tab (a plain link, never a popup: the console's
  `Cross-Origin-Opener-Policy: same-origin` severs the opener), confirms there, and Continue posts the decision with
  `stepUp: { challengeId }`; Control refuses an unanswered one. `{ kind: 'no-passkey' }` is announced with a link to
  Account → Passkeys (`components/DecisionFailureNotice.tsx`). Saving or turning off an environment's approvals goes the
  same way when `weakensStepUp` says the change takes a passkey (`lib/environment-protection.ts`
  `setEnvironmentProtection`, on `apps.environments.protectChallenge`).
- **A plan is decided at `/approvals/plans/:id`** (`routes/approvals/plans/detail.tsx`, `lib/approval-plans.ts`): its
  `plan` lines under the subject entry that holds them (`ApprovalPlanLineDto.entry`, Control's key, never recomputed
  here), its superseded lines (a SQL statement planned before statements had entries) with a hint to plan again, its
  `person` lines as still waiting at the deploy, its `off` lines folded. The Approvals page lists pending plans and approved ones that still cover a deploy, so a person finds
  one to revoke. `components/app-detail/PlanSettings.tsx` edits `planBinding`, `planTtlDays` and `planEvidence`. A parked run's page
  reads only the lines no approved plan covers (`planCoverageSplit` over `ApprovalDto.planCoverage`, which Control
  computes when it reads the run); the covered lines sit folded under the plans that cover them (`PlanCovered`).
- **An environment's waiting secrets and variables are approved together at `/approvals/environments/:app/:env`**
  (`routes/approvals/environments/detail.tsx`, `lib/approve-together.ts`; ADR-0083 §5). `VALUE_KINDS` names the kinds that
  may be ticked: a new kind stays on its own page until it is added there, never by its category. Unknown access offers no
  checkbox, unlike a control elsewhere. A press posts each request's own decision, and its end is read from the
  request's state, never from the call having succeeded (`stale` is a successful answer). The deploy's link waits until
  every ticked request is `executed` (`deployHolds`). Never start one ticked, add a "select all" or fold a request.
- **An application's page is one tab per task** (`components/app/AppFrame.tsx`, `routes/apps/*`): Overview, Deploys,
  Data, Secrets and variables, Access, Approvals, Settings. The frame reads the application and its environments
  (`app.manage` at the app, so `workspaceGate` opens `/apps/:id/*` to a manager of that one application), and each
  environment's state on its own after the page (`lib/environment-state.ts`): a lamp never blocks a row. An environment
  whose `storage` is `postgres` keeps its data in its operator's Postgres: its state is not asked of a view (`source:
  'operator'`), and the Data tab reads Control's `operator_database` refusal (`OPERATOR_DATABASE_REFUSAL`) as its own
  state, which says where the data is and what the platform does not do there, never the no-channel advice. The Data tab is
  `/apps/:id/data/:env`; a data reader without `app.manage` gets it without the frame, and the old
  `/apps/:id/environments/:env/data` redirects to it. Such a reader finds it through Data (`/data`, `routes/data.tsx`),
  the names Control's `data.environments` answers; the rail shows Data only to a caller who cannot open the overview
  (`visibleNav`): whoever can reaches data through it and the applications. The Access tab is `/apps/:id/access/:env`, and `/apps/:id/access`
  opens prod, else the first environment. Its roles show how many hold each one (`lib/role-holders.ts`) to an IAM
  administration that manages the environment or a caller who administers its people: one `appPeople.holders` read per environment
  opened, which IAM records.
- **An application's owner is a contact, not a right** (`AppDto.ownerId`, `lib/owner.ts`). Settings → Owner sets, changes
  or removes it through `apps.update`; the picker searches IAM's active people and says when the list is cut, so a caller without an IAM administration gets
  only "Make me the owner" and Remove. Control never checks the id: `OwnerRead` keeps a deleted person (`gone`) apart
  from one IAM did not name (`unread`). The frame's head names the owner on every tab, one audited read of IAM per person
  and console load (`components/app/OwnerName.tsx`).
- **Fleet (`/fleet`) is one row per environment, joined from three planes** (`lib/fleet.ts`, `routes/fleet.tsx`). Control's
  `fleet.list` is the page and its failure the page's; IAM's `apps.signIns` and owners and Operations' `sourceSummaries`
  each fail into their own column as "Not readable" (a refusal) or "Unavailable" (an outage). An application missing from
  IAM's answer is a refusal, never one nobody signed in to. A flag is three-valued: null where an unread plane leaves it
  open, so its filter shows a lower bound or "not readable" and never claims 0. IAM audits every read, so the page has no
  timed refresh, only the Overview's button (`components/Snapshot.tsx`), and a filter, which only changes the address, is
  answered by the last read, also one still running (`lib/fleet-loads.ts`). The active flag says under the filters what it
  means. `backup` null says only that Control backs nothing up there, so the cell links to Provider backups, unless the
  environment's `storage` is `postgres` (its operator's Postgres through Hyperdrive), which reads "Operator's backups". The State column
  has Control's facts only and so no green lamp. Seven columns are what fits 1440px: a new fact joins a cell.
- **A pull request's access check opens at `/access-checks/:id/:env/:sha`** (`routes/access-checks/detail.tsx`), outside
  `/apps/:id`, so a caller with only `deploy.read` there reaches it. It renders the stored classification with the
  approval page's `ChangeSummary` and `ChangeBody`, without the surface column (`endpoints={null}`).
- **An application's page offers an IAM administrator "Grant me Admin" per environment** (`lib/self-admin.ts`,
  `components/app-detail/AdminAccessSection.tsx`): an ordinary `grants.create` of the built-in `admin` to the caller,
  no expiry by default (8 hours or 7 days selectable). A held Admin is revoked in place: `grants.delete` of its one
  grant. It is offered where IAM knows the environment, it is not an
  installation app, and the caller's `me` administers its people; IAM decides again on the write. At a contract
  application that grant holds the declared actions (ADR-0022 rule 6). The section is absent when IAM does not answer.
- **An IAM application reads as its display name** (`src/access/lib/app-names.tsx`). The Access layout reads
  `apps.list` once and provides the names; `AppName` renders the name with the id as its tooltip, and a picker
  option shows both. The console itself is `vozka`, named `Console`.

- **`src/styles.css` is the console's ONLY design system.** `src/access/styles.css` holds styles for the
  Access-only widgets (pickers, grant grid, JSON view) written in these tokens. Do not put base, shell,
  table, button or badge rules there. It is monochrome: every surface, rule and ink is one ramp of greys with a
  trace of the brand's hue (`--neutral-fill` in the surfaces, `--neutral-ink` in the rules and text), and `--brand` is the one colour, for what a person acts on (the filled button, a link, the focus). Only the
  status lamps stand outside, and only where there is a state. Brand as text on black is too dark: use `--blueprint`.
  The page and the rail share `--floor`, a hairline between them, and the place in the rail is a light grey fill. A page
  has two vertical edges. The title, the section headings, their filters and every card stand on the outer one, and
  nothing reaches past it; what lies in a card starts `--card-pad` further in, a list row's lamp included. A figure, data
  (a table, a list) or a group one acts on is one card. One rule in `styles.css` draws the card and lists who has it: add
  a new list there, never a border of its own. Cards are `--card-gap` apart, sections `--s-section`, the first of them
  `--s-head` below the page's head. At most one level: nothing inside a card is boxed again. Short texts, a form on a
  page of its own and an empty section stand on the floor.
  A changed token is copied to `@fabrika/proxy-core/page-style`, whose test compares them. The one kit component is `NavDrawer` from `@fabrika/ui`, the rail's navigation
  below 860px (`_layout.tsx`): `main.tsx` loads the kit's styles for it (every rule `.fui-` scoped), and `styles.css`
  dresses it as the rail (`.console-drawer`).
- **One copy of each shared piece.** `components/` (`Icon`, `Modal`, `Table`, `Clip`, `ConfirmDialog`, `Status`,
  `RouteError`, `Reading`, `FilterGroup`) and `lib/format.ts` serve all three planes. Formatters take epoch **seconds**;
  Operations timestamps are milliseconds, so divide by 1000 at the call site.
- The console Overview reads independent planes through `lib/overview.ts`. Control and Operations use their shared
  clients, so an expired session signs in again; IAM's reads stay without a bounce. A refusal, an outage and an empty
  answer stay distinct. Runtime health comes from enabled HTTP checks; publication comes
  from the environment's `published` run, never a recent-run guess. One `fleet.list` answers every environment; the table
  shows the first `OVERVIEW_APP_LIMIT` applications, and only their secrets and live data states are read. Active runs use the server-side status filter.
  Bounded histories disclose their limits. The error chart covers received occurrences of visible open errors over
  24 hours, the series Operations actually returns. Refresh runs once a minute while the page is visible; IAM audits every admin read,
  so the timed refresh reads Access again only every `OVERVIEW_ACCESS_REFRESH_MS` (navigation and the refresh button
  always do), asks for changes only (`changesOnly`) and lists keys with their credentials, never one read per key.
- **The Overview shows each section once its own reads answered; a refresh of the open page waits for all of them**
  (`startOverview`, `routes/index.tsx`). A read that has not answered is `problem: 'reading'`, never an empty list. Nothing
  with a link may move while the page fills: a new section either keeps its room from the start or stays without links until
  what stands above it is known. "Needs attention" keeps the rows of its last visit (`lib/attention-room.ts`), and its notes stand in a line that is always there.
- **The Operations layout keeps its own outage screen** ("Operations is unavailable" / "Retry
  connection"), not `RouteError`: an Operations outage must read as bounded to its plane
  (`tests/browser/operations-outage-isolation.test.ts`). A failed code chunk is no outage: both screens reload the
  page once for it (`useChunkRetry`, `lib/chunk-retry.ts`).
- **An error screen's Retry button is `location.reload()`**, which the router leaves to the browser since 0.0.17
  (`dom/retry-buttons.test.tsx`).
- **A failed reload keeps the page** (the router's `reloadError`), with the unsaved input in it. Every page with a loader
  renders through `reloadable` (`components/Reloadable.tsx`), which says so and offers another try; a test holds each page
  to it. A failed reload leaves the same data, so an effect that polls on the data also depends on `useReload()`, and stops once
  the reload was refused (403, 404)
  (`dom/failed-reload.test.tsx`).
- **The Access rail is five items and stays five: Overview · Users · Credentials · Permissions · Audit.** Each answers
  a different question: what is the state of access, who are the people, what gets in without a person, what does a
  grant mean, what happened. External applications, set once, is a Settings tile. It was seven pages that cut the same
  material three ways; don't add a sixth without retiring one.
  - **Users are people.** A service principal's page is its API key's, under Credentials
    (`credentials/keys/:id`, `apiKeys.get`), which edits its grants through `grants.*`; `apiKeys.list` returns every
    one of them, so Credentials is the complete machine list and the Users list filters to `?type=user`. The key's grant
    form offers only the app its key is bound to (`keyGrantTargets`).
  - **Credentials holds both API keys and share links**, both are `px_…` tokens shown once at issue.
    Neither section's button is filled: a page with two constructive steps has no single primary.
  - **Permissions is one page for roles, actions and scope dimensions**, with a policy edited inline in
    the roles table it belongs to. `roles.list({ app })` already returns custom roles; the page drops them and
    renders the policy rows instead, which carry what it takes to edit them.
- **External applications (`/access/external-apps`) is the installation administrator's (ADR-0089).** It lists
  `externalApps.list` and, read-only, the authoring clients of `oauthClients.list`, which only the provisioning key
  writes. One form (`access/components/ExternalAppForm.tsx`) registers and edits the whole application with
  `externalApps.put`: the id is fixed once created, and `access/lib/external-apps.ts` checks the draft with the contract's
  own predicates and names what a save ends (a client's or the resource's sign-ins, a removed role, roles added to an
  application that had none). The Applications page links to it for a caller who may open it.
- **People (`/people`) is outside the Access rail on purpose.** It serves an application's own administrator, who holds
  the application's `members.manage` and is no IAM administrator, so the Access layout's gate would refuse
  them. It only asks IAM's `appPeople.*`; IAM decides which applications and roles it lists and audits each change.
  One role for another is the one call `appPeople.change`, never a grant and a revoke from the page. A role is shown by
  the name IAM holds (`roleName` in `lib/people.ts`), one the caller cannot give from `otherRoles`.
- **A user administrator (ADR-0058) works in Access's Users.** The Access layout waits for `me` and provides its
  `IamAdministrationScope` (`src/access/lib/administration.tsx`); `grantTargets` gives a grant form the applications in
  the caller's scope, never an `installation: true` app and never the cross-app option, and the user page hides
  promotion. It decides nothing: IAM refuses a grant, or an action on a person, outside the caller's administration.

## Patterns

- A route is `createPage().loader(...).route('/path').render(...)` (default export) under `src/routes/`.
- Delivery calls use named `ControlRpcContract` procedures through `src/lib/api.ts` at `/api/rpc`.
  IAM calls use named `IamAdminRpcContract` procedures at `/iam/admin/rpc`; Operations calls use named
  `OperationsRpcContract` procedures at `/operations/api/rpc`. The shared RPC client sends same-origin credentials. Keep public
  health checks and static asset delivery outside RPC; do not add path-string REST helpers for domain calls.
- **Status is a lamp, category is a chip or badge** (`components/Status.tsx`).
  All three planes speak this one language; nothing renders a coloured pill for a lifecycle state.
- **One filled button per page**, and it is that page's single constructive step. Filtering, editing and
  repairing are outline or ghost; irreversible acts live in a `.danger-zone` at the foot of the page.
- **A page head is: back link, title, one line of purpose.** Every list filters through one `.filters`
  bar; every table marks the column(s) that should absorb slack with `className="grow"` on the `<th>`.
- **In a shared table (`Table`, `.table-wrap`) with a grow column, only the grow column wraps.** A table with a layout
  of its own (the Overview's `.ov-app-table`) keeps its own white-space. Every other cell keeps its value on one line at its
  natural width, so an id, a branch or an environment never breaks at a hyphen (`styles.css` pairs each `th.grow` with
  the body cells under it by position, up to the tenth column, `table-columns.test.tsx` holds that). Put a sentence in
  the grow column, or under the name in one cell. A long identifier there (a repository, a ref, a path, a host) is a
  `Clip`: one line, an ellipsis where the column ends, the whole value in its tooltip. A cell with `colSpan` wraps, and
  so does a `td` marked `wrap` (16rem at least): a sentence that has to stand beside its row's value in another column.
  A table wider than the screen scrolls inside `.table-wrap`, with a shade on the cut edge.
- **A table's column heads stay in view under the page's folded head.** A box that scrolls sideways would catch them, so
  `tableFrame` (`lib/table-frame.ts`) marks the box of a table that fits, and only that one lets them stick. `Table` does
  it; a hand-written `.table-wrap` takes `ref={tableFrame}`. In a wider table (most of them on a phone) and in a table
  inside a card or a dialog the heads scroll away.
- **A list its service filters by fixed fields searches through `QuerySearch`** (`components/QuerySearch.tsx`,
  `lib/query-search.ts`): one GitHub-style field (`app:notes env:prod`), its qualifiers declared by the page, a closed
  set's values listed so the field refuses others, and bare words a text search only where the service has one. The
  field shows exactly what is applied, so a filter set by the address or by a click on a value in the table appears in
  it. A value in a table that is also a filter narrows the list to it (`filter-link`, `filter-value`); where it has a
  page of its own, a `value-page` arrow beside it opens that. A list with only a text search keeps `SearchField`.
- **Two `grow` columns fight.** With `table-layout: auto` the surplus does not split evenly: whichever
  column has the larger max-content wins and the other collapses. If a row has a name AND a sentence
  about it, put them in one cell (name, then a `.muted.small` line) rather than two columns.
