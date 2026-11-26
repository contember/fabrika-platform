# The application detail, designed again (console IA draft)

> Draft for review, not merged. Task T1429. Screenshots of every current screen are kept outside the repository and
> listed in the report that hands this draft over.

## TLDR

- Today the application detail is one page of thirteen stacked sections. An environment's state, data, maintenance and
  recovery sit behind an `env` chip, on a page that nothing else links to and that has no state of its own on the
  application page. The approval policy shows 20 rules with up to four dropdowns each, all at their defaults.
- Proposal: rebuild the detail around what a person comes to do. Two structures are laid out: **A, environment first**
  (application → environment → tab) and **B, tasks as tabs** (application → tab, the environment a filter or a column).
- **Recommended: B.** It is two levels deep instead of three, and three of its tabs (Overview, Secrets and variables,
  Approvals) compare environments side by side, which A cannot do without hopping between pages. Data, with
  maintenance and recovery, is a tab of its own, and every place that shows an environment shows its state lamp.
- The approval policy becomes a summary per environment (preset, then only the rules changed from it), edited in a
  compact matrix: one row per rule, one radio column per mode, defaults collapsed per group.
- The user decides: the structure (A or B), and the four questions in [Questions for the user](#questions-for-the-user).

## What a person comes to the application detail to do

The current page is only an input here. These are the tasks, with who does them and how often; the screens below
are judged against them.

| #   | Task                                                                                        | Who                                   | How often                 |
| --- | ------------------------------------------------------------------------------------------- | ------------------------------------- | ------------------------- |
| T1  | See whether each environment is up, what it runs, and whether something needs attention     | everyone who opens the application    | every visit               |
| T2  | Deploy an environment and follow the run; see why a run failed or waits                     | developer, deployer                   | daily                     |
| T3  | In an incident: find the environment that is not open, see why, recover it, set maintenance | on-call operator                      | rare, under time pressure |
| T4  | Restore data to a point in time, check backups                                              | operator                              | rare                      |
| T5  | Set or rotate a secret, set a variable, see how environments differ                         | developer                             | weekly                    |
| T6  | Decide what waits for approval on this application; set what needs approval on production   | approver, security owner              | decide: weekly; set: rare |
| T7  | See who and what can reach the application (endpoints, roles, steps off the paved road)     | security owner, reviewer              | at review time            |
| T8  | Grant myself admin on an environment; manage the application's people                       | IAM administrator, application admin  | occasional                |
| T9  | Change an environment's address, trigger branch or placement; add or delete an environment  | installation administrator            | rare                      |
| T10 | Change the source repository or build; connect the local builder; delete the application    | installation administrator, developer | rare                      |
| T11 | See the application's errors and health                                                     | developer, operator                   | daily                     |

T3 sets the bar: it is rare, urgent, and it is the task the current page failed today. T1 and T2 are the most frequent.

## What the console holds per application today

From the code (`packages/dashboard/src/routes/apps/detail.tsx`, `components/app-detail/*`, `routes/apps/data.tsx`),
grouped by the object it belongs to:

| Belongs to                 | Data and actions                                                                                                                                                                                                                                                                                                       |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The application            | id, repository, default branch, created; source and build config (edit); builder connection instructions; recent runs (10, all environments); delete                                                                                                                                                                   |
| An environment: config     | name, provider, public URL, routing domain, trigger ref, placement (namespace), cross-origin pages, manifest/config path; add, edit, delete; Deploy                                                                                                                                                                    |
| An environment: protection | protected on/off; a mode for each of 20 rules; for 19 of them (all but console grants) approvers (1 or 2), whether the requester may decide, a passkey to decide; three request settings (commits, key ceiling, hours a request waits); presets Strict and Permissive                                                  |
| An environment: access     | surface (endpoints by reach), access by role, steps off the paved road; "Grant me Admin" per environment                                                                                                                                                                                                               |
| An environment: data       | (separate page) maintenance mode, generation, framework release, database size, boot failure (message on demand), a running or failed operation with "Recover and resume / open", maintenance switch, point-in-time restore, backups and their daily schedule, tables, jobs, files, webhook deliveries, operations log |
| Secrets and variables      | name, layer (all environments or one), vault reference or value; add, set value, rotate, delete                                                                                                                                                                                                                        |
| Not shown at all           | an environment's suspension (`suspendedAt` is in the DTO; nothing renders it); the run an environment currently publishes (`publishedRunId`); its errors and health (they are in Operations, unlinked)                                                                                                                 |

Observed problems, each tied to a screenshot in the evidence set:

1. **No state.** Nothing on the application page says an environment is closed, read-only, suspended, failing to boot,
   or stuck in a failed operation. The only way in is the `Data` section's environment chip, a category marker that
   does not look clickable.
2. **One page, thirteen sections, no order by task.** Builder instructions lead the page; the deploy button is in the
   environments table's last column; recent runs are at the foot, below secrets.
3. **The approval policy is unreadable.** Per protected environment, 20 rows with up to four dropdowns each: 80
   controls on the seeded `prod` (measured: 79 selects and one number field), every one showing its default. A changed
   rule looks the same as an unchanged one, and the policy alone is about 1 900 px of a 4 300 px page at 1440 wide.
4. **Access sections repeat per environment** in long prose blocks (Surface, Access by role, Off the paved road), with
   no way to see one environment at a time.
5. **The data page is reachable only from the application page**, which needs `app.manage`. A person who may read data
   but not manage applications reaches it only by its URL.

## Constraints the design keeps

- Each environment's state comes from what exists: `maintenance.mode` (open, read-only, closed), `suspendedAt`,
  `bootFailure`, the newest data operation (running or failed), `publishedRunId`, the newest run. No new backend state
  is needed for the state lamp, though reading it per environment on the overview costs one `data.view` per environment
  (see [Q3](#q3-reading-every-environments-state-on-the-overview)).
- Authorization stays where it is: Control decides every call, the console only shows or hides by `mayDo`. Control's
  `apps.get` admits `app.manage` at the application, but the console opens `/apps/…` only for a holder of it
  globally (the rail's Applications rule covers every page under `/apps`). A tab whose loader needs another action
  (Data: `data.read`; Secrets: `secret.manage`; policy editing: `access.approve`) is hidden for a caller without it.
- The console's own patterns stay: status is a lamp, a category is a chip; one filled button per page; irreversible
  acts in the danger zone; a page head is back link, title, one line of purpose.
- The approval policy's semantics do not change: the same 20 categories, the mode matrix, presets, the loosening
  confirmation, the passkey step-up.

## Structure A: environment first

The application is a set of places. Its home lists the environments as cards; each environment is a page of its own
with tabs.

```mermaid
flowchart LR
  apps[Applications] --> app["notes (home): environment cards"]
  app --> appRuns[Deploys: all environments]
  app --> appSettings[Settings: source, build, shared secrets, delete]
  app --> prod["notes / prod"]
  prod --> pOverview[Overview]
  prod --> pDeploys[Deploys]
  prod --> pData[Data]
  prod --> pSecrets[Secrets and variables]
  prod --> pAccess[Access]
  prod --> pApprovals[Approvals]
  prod --> pSettings[Settings]
```

```
┌ notes ─────────────────────────────────────────────────────────────────────────────┐
│ ‹ Applications                                                                      │
│ notes   github.com/acme/notes · main                     [Environments] Deploys Settings │
├─────────────────────────────────────────────────────────────────────────────────────┤
│ ┌ prod ──────────────────────────┐  ┌ test ──────────────────────────┐               │
│ │ ● Closed · failed restore 14:02│  │ ● Open                         │               │
│ │ runs 3f2a91c · 2 h ago          │  │ runs 8c01d2e · 10 min ago       │               │
│ │ 3 open errors · 1 waits approval│  │ 0 open errors                   │               │
│ │ [Recover…]          [Deploy]    │  │                     [Deploy]    │               │
│ └─────────────────────────────────┘  └─────────────────────────────────┘               │
└─────────────────────────────────────────────────────────────────────────────────────┘

┌ notes / prod ───────────────────────────────────────────────────────────────────────┐
│ ‹ notes                                                                              │
│ prod  ● Closed   https://notes.example.com                                [Deploy]   │
│ Overview  Deploys  [Data]  Secrets and variables  Access  Approvals  Settings        │
├──────────────────────────────────────────────────────────────────────────────────────┤
│ (the tab's content for this one environment)                                         │
└──────────────────────────────────────────────────────────────────────────────────────┘
```

- **For:** the incident path is the shortest to say: open the application, the card that is red, its page. Every tab
  is about one environment, so no tab needs an environment switcher. A person scoped to one environment sees one card.
- **Against:** three levels (application → environment → tab). Comparing environments needs two pages: is a variable
  set on test but not on prod, does test approve less than prod. Secrets of the all-environments layer have no
  environment, so they need a second home on the application's Settings and show as inherited on each environment.
  The approval policy is edited one environment at a time with no view across them. Seven tabs repeat for every
  environment, most of them identical in shape.

## Structure B: tasks as tabs (recommended)

The application is one page with a tab per task. A tab that works on one environment at a time carries an environment
switcher; a tab whose task compares environments shows them as columns.

```mermaid
flowchart LR
  apps[Applications] --> app[notes]
  app --> overview["Overview: one row per environment, its state"]
  app --> deploys["Deploys: runs, filter by environment"]
  app --> data["Data: environment switcher"]
  app --> secrets["Secrets and variables: environments as columns"]
  app --> access["Access: environment switcher"]
  app --> approvals["Approvals: waiting decisions; policy per environment"]
  app --> settings["Settings: source, build, environments, builder, delete"]
```

Routes: `/apps/:id` (Overview), `/apps/:id/deploys`, `/apps/:id/data/:env`, `/apps/:id/secrets`, `/apps/:id/access/:env`,
`/apps/:id/approvals`, `/apps/:id/approvals/:env/edit`, `/apps/:id/settings`. The environment is in the path where a
tab works on one, so a link can name it (an alert, the console overview, a colleague's message). The current
`/apps/:id/environments/:env/data` keeps answering by redirecting to `/apps/:id/data/:env`.

- **For:** two levels; every task is one tab away and has a stable address. The three comparisons the tasks need are
  on one screen: environments' state (Overview), which secrets and variables differ (Secrets), what each environment
  lets through (Approvals). The all-environments layer is a column, not a second home. Fewer page shapes to build and
  to keep consistent.
- **Against:** one environment's things are spread across tabs (prod's data on Data, its secrets on Secrets). The
  Overview row is what ties them together: it shows each environment's state and links into the tab that explains it,
  with the environment preselected. With many environments (more than about five) the column tabs get wide; the fleet
  this console serves has two or three per application.

### Header (every tab)

```
‹ Applications
notes                                                   prod ● Closed   test ● Open
github.com/acme/notes · main · Zerops
Overview   Deploys   Data ●   Secrets and variables   Access   Approvals 1   Settings
```

The environment pills on the right are each environment's state lamp; a click opens that environment's Data tab. A
tab label carries a lamp or a count when it holds something to act on: Data when an environment is not open,
Approvals when a decision waits.

### Overview (T1, T2, T3, T11)

```
┌ Environments ────────────────────────────────────────────────────────────────────────────────┐
│ Environment  State                       Running                  Last run         Errors  │  │
│ prod         ● Closed                    3f2a91c "fix login"      ● failed 14:02   3 open  [Deploy] │
│              Failed restore at 14:02. Open Data to recover. →                                 │
│ test         ● Open                      8c01d2e "add labels"     ● passed 10 min  0       [Deploy] │
│              notes-test.example.com                                                           │
└──────────────────────────────────────────────────────────────────────────────────────────────┘
┌ Needs a decision ─────────────────────────────────────────────────────────────────────────────┐
│ Deploy 8c01d2e to prod waits for approval: a new public endpoint, a migration that may change │
│ stored data.                                                                    [Review →]    │
└──────────────────────────────────────────────────────────────────────────────────────────────┘
┌ Recent runs (5) ──────────────────────────────────────────────────────── All runs → ───────┐
│ ...                                                                                          │
└──────────────────────────────────────────────────────────────────────────────────────────────┘
```

- **State** is one lamp per environment, worst first: suspended, closed, a failed or running data operation, a boot
  failure, read-only, open. The sentence under it names the cause and links to the tab that acts on it.
- **Running** is the published run (`publishedRunId`), not a guess from the newest run.
- **Errors** comes from Operations (open issues of the environment's source, 24 h) and links to Operations → Errors
  filtered to that source. It reads "unavailable" when Operations does not answer; the rest of the page stays.
- **Deploy** is an outline button per environment. The page has no filled button: no single step is its primary.

### Deploys (T2)

The runs of this application, filtered by environment (`env:` in the query field, as the global Deploy runs list does).
Each environment's Deploy button sits above the table. A run row opens the existing run page. This is the global Deploy
runs list scoped to the application, one component for both.

### Data (T3, T4)

```
‹ Applications / notes
Data      [prod ●] [test]
──────────────────────────────────────────────────────────────────────────────────────────────
┌ ● Closed — a restore failed at 14:02 at step "import" ─────────────────────────────────────┐
│ The serving object is frozen; ordinary traffic still goes to the original.                  │
│ [Recover and open]   [Recover and resume]                         What each does ▾          │
└──────────────────────────────────────────────────────────────────────────────────────────────┘
State      Mode ● closed · generation 14 · release 0.9.2 · database 412 MB · boot failure: none
Maintenance   ( ) Open   ( ) Read-only   (•) Closed                        [Apply]
Restore       Restore to a point in time within the last 30 days            [Restore…]
Backups       Daily backup ☑ · last 03:00, rehearsed ●                     (table, 25 newest)
Contents ▸    Tables 12 · Jobs 3 · Files 1 240 · Webhook deliveries 0     (disclosure)
Operations    (log, newest first)
```

- The page opens on the state. When an operation is stuck, its callout and the recover buttons are the first thing on
  the page; today they are the third section.
- Maintenance is a three-way choice showing the current mode, not a select defaulting to the opposite mode.
- Restore, a constructive but disruptive act, opens a dialog with its time field and its effect; it is not inline.
- Contents (tables, jobs, files, webhooks) is a disclosure: diagnostic, not on the incident path.
- A caller with `data.read` but no `app.manage` cannot open the rest of the application; for them this tab is the page
  (see [Q2](#q2-where-a-data-reader-without-appmanage-lands)).

### Secrets and variables (T5)

```
Secrets                                                                          [Add secret]
Name               All environments     prod                 test
DATABASE_KEY       —                    ● set · rotated 3 d  ● set · 12 d     [⋯]
SMTP_PASSWORD      ● set · 40 d         (inherits)           (inherits)       [⋯]
STRIPE_KEY         —                    ● set                — missing        [⋯]

Variables                                                                         [Add variable]
Name               All environments     prod                 test
LOG_LEVEL          info                 warn                 (inherits)       [⋯]
FEATURE_LABELS     —                    —                    true             [⋯]
```

One row per name, one column per layer. A cell that differs from its neighbours is visible at a glance; a secret set
on one environment but not another is a visible gap. Values of secrets are never shown, as today. A cell's menu sets,
rotates or deletes that layer's value; Add opens a three-field form (name, layer, value) in a modal.

### Access (T7, T8)

Environment switcher, then three sections for that environment only: **Endpoints** (the surface, grouped by reach,
most exposed first), **Roles** (what each role's actions reach), **Off the paved road** (only when the environment
takes any step off it). The long explanations move to one line of purpose each, with a "How this is computed" link to
the reference. "Grant me Admin" is a small panel at the top of this tab, shown only where IAM offers it. A link to
People (`/people`) for the application's roles.

### Approvals (T6)

Two parts: what waits now, and what each environment lets through.

```
Waiting for a decision (1)
  Deploy 8c01d2e to prod · 2 lines need closer review · asked by agent · 3 h left      [Review →]

What lets a change through
  Environment   Approval   Policy
  prod          ● On       Strict, 3 changes                                       [Edit]
                           Secrets ............ No approval        (Strict: a person approves)
                           A new role ......... A person approves  (Strict: no approval)
                           Hours a request waits  24               (Strict: 72)
  test          ○ Off      Every deploy publishes at once.                         [Turn on]
                                                                Show all 20 rules ▸
```

- An environment reads as its preset and **only the rules that differ from it**, each with what the preset says. "Show
  all 20 rules" is the one disclosure for the rest.
- Turning approval off keeps today's confirmation with the waiting runs it does not decide; turning it on applies at
  once, as today.

#### Editing an environment's policy (`/apps/:id/approvals/:env/edit`)

```
‹ Approvals
What lets a change through on prod                         Start from: [Strict] [Permissive]
                                                                         3 changes from Strict

                                   No approval   Plan or person   A person   Refused   Deciding
▾ Closer review (7 rules, 1 changed)
  Steps off the paved road              ○             ◉•              ○                  1 person
  Something anyone sets off             ○             ◉•              ○                  1 person
  Migrations that may change data       ○             ○               ◉•                 2 people · passkey   ← changed
  …
▸ Permissions (4 rules, all Strict)
▸ Pages (2 rules, all Strict)
▾ What an agent or a key does (7 rules, 2 changed)
  Secrets                               ◉             –               ○•        ○                       ← changed
  …
▸ Agent requests (3 settings, 1 changed)

                                                         3 changes  [Discard]  [Save approvals]
```

- One row per rule, one radio column per mode. A mode the rule does not take is an empty cell (the matrix of
  `LINE_MODES`, `GRANT_MODES`, `ACTION_MODES`). The preset's choice is marked with a dot; a changed row is highlighted
  and has a reset link.
- A group whose rules all follow the preset is collapsed and says so; a group with a change opens.
- **Deciding** is one compact cell for the 19 rules that take approvers (every rule but console grants): it reads "1 person" by default and lists only
  what differs ("2 people", "passkey", "not the requester"). A click opens that row's three settings under it, the one
  second level of disclosure. This replaces three dropdowns per row.
- The three request settings (commits an agent may ask to deploy, actions a key may hold, hours a request waits) are
  their own group.
- The save bar names the number of changes; a save that loosens anything keeps today's confirmation listing what
  loosens, and the passkey prompt when it weakens a passkey.
- 20 rows of radios replace 80 dropdowns, and with the groups collapsed the default view of a Strict environment is
  five group lines.

### Settings (T9, T10)

Source and build; Environments (the table of address, trigger branch, placement, cross-origin pages, with Add, Edit,
Delete per row: the current environment form, unchanged); Work locally with the builder (the current instructions);
danger zone: delete the application.

## How the rest of the console meets the application detail

Only where the detail touches it:

- **Console overview:** it already has an "Applications & environments" table (runtime health, published release,
  open errors per environment) and a "Needs attention" list. The application's Overview tab reuses that table's row
  component, scoped to one application, and both gain the data state (maintenance mode, a stuck operation, a boot
  failure), so a closed environment shows on the console overview and in "Needs attention" too, linking to its Data
  tab.
- **Applications list:** a State column with each environment's lamp, so a closed or failing environment is visible
  before opening the application.
- **Deploy runs** and **Approvals** stay global queues in the rail; the application's Deploys tab and the waiting part
  of its Approvals tab are those same lists filtered to the application (`app:` already exists on Deploy runs).
- **Operations:** stays its own plane. The Overview's errors count links into Operations → Errors filtered to the
  environment's source (`?source=`); no errors tab is duplicated in the application.
- **Links into the detail** (command palette, Deploy runs, run page, Approvals, approval and request pages, namespace
  page, console overview) keep `/apps/:id`; the run and approval pages may link to the tab they concern.
- **Rail:** unchanged by this design, except as [Q1](#q1-an-environments-page-in-the-rail) proposes. Observed in
  passing: at 1440 × 900 the rail's 21 items do not fit, and the Operations items below its overview sit under the
  account menu until the rail scrolls. Folding Source connection, Branding and Passwords into one Settings item would
  fix that; it is outside the application detail, so it is only noted here.

## Questions for the user

### Q1: an Environments page in the rail

A cross-application list of every environment with its state lamp, worst first, in the Delivery section of the rail.
For: the incident path starts from "something is broken", not from "which application"; a data reader without
`app.manage` gets a page in the rail. Against: an eighth Delivery item, and it repeats the Applications list's State
column. Recommendation: no for now; the Applications State column and the console overview's attention block cover it.

### Q2: where a data reader without `app.manage` lands

`apps.get` needs `app.manage` at the application, so such a person cannot load the application's header. Options: (a)
the Data tab renders without the application header for them (today's behaviour, now reachable from the console
overview's attention list or through Q1); (b) Control's `apps.get` admits any action at the application (a backend
change, outside T1429). Separately, the console could open `/apps/:id` to a holder of `app.manage` at that application
only, which Control already admits (a console-only change). Recommendation: (a), and the console-only change in the
first Phase 2 pull request.

### Q3: reading every environment's state on the overview

The state lamp needs `data.view` per environment: one read each, which the application object answers. For two or
three environments it is cheap; it is not cached. Alternative: Control returns the maintenance mode and the newest
operation's state in `apps.environments.list` (a contract change). Recommendation: per-environment reads now, the
contract change only if the page is slow.

### Q4: the order of the Phase 2 pull requests

1. The tabs shell, Overview and Settings (the old sections move, nothing is lost); 2. Data as a tab, its state-first
   layout, the redirect from the old address; 3. Approvals, the summary and the matrix editor; 4. Secrets and variables
   as a matrix; 5. Access; 6. the Applications list's State column and the console overview's attention block.
   Each is a pull request with before/after screenshots and a ux-review pass.

## Current screens

The before screenshot of every route, and what each shows and lets a person do, is in
[Appendix: inventory of current screens](#appendix-inventory-of-current-screens).

## Appendix: inventory of current screens

Seeded local stack (`local:up` then `local:smoke`: application `notes`, one protected environment `prod`, one approved
deploy, one Operations error), 1440 × 900, full-page screenshots. The screenshot names are those of the evidence set
handed over with this draft. 45 of the 50 page routes are shown; the other five need an object the seed does not
create (a mail message, an agent request, an external application, a grant to edit on a user and on a key).

The local `notes` environment has no ops channel, so its Data page shows "This environment has no ops channel yet" in
place of the state, maintenance, restore and recovery sections. The user's own screenshot of the application page's
Data chip is the before for that path.

| Route                                                                             | Shows                                                                                                                                                                                        | Lets a person                                                                                                                            | Screenshot                                                                                                                                                |
| --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/`                                                                               | readings, needs attention, applications × environments (health, release, errors), in flight, recent changes, trends                                                                          | refresh, new application, all/production toggle                                                                                          | `before-overview.png`                                                                                                                                     |
| `/apps`                                                                           | applications: id, repository, default branch, registered                                                                                                                                     | search, new application, add external application                                                                                        | `before-apps.png`                                                                                                                                         |
| `/apps/new`                                                                       | registration form: id, repository, environment, domain, origin, trigger, placement, source                                                                                                   | register                                                                                                                                 | `before-apps-new.png`                                                                                                                                     |
| `/apps/:id`                                                                       | builder instructions, build config, environments, Data chips, your admin access, approvals policy, surface, access by role, off the paved road, secrets, variables, recent runs, danger zone | edit source/build, add/edit/delete environment, deploy, grant me admin, edit policy, add/rotate/delete secrets and variables, delete app | `before-app-detail.png`, `before-app-detail-fold.png`, `before-app-detail-policy.png`, `before-app-detail-env-edit.png`                                   |
| `/apps/:id/environments/:env/data`                                                | state, boot failure, stuck operation, maintenance, restore, backups, contents, operations log                                                                                                | recover, set maintenance, restore, schedule backups                                                                                      | `before-app-data.png`                                                                                                                                     |
| `/namespaces`                                                                     | namespaces: environment, provider, ownership, state                                                                                                                                          | provision                                                                                                                                | `before-namespaces.png`                                                                                                                                   |
| `/namespaces/new`                                                                 | provision form, provider plan                                                                                                                                                                | plan, apply, discard                                                                                                                     | `before-namespaces-new.png`                                                                                                                               |
| `/namespaces/:id`                                                                 | signature, served hosts (taken by application/environment), provider target                                                                                                                  | reconcile, edit target, remove placement                                                                                                 | `before-namespace-detail.png`                                                                                                                             |
| `/runs`                                                                           | runs: status, application, environment, ref, commit, trigger, duration                                                                                                                       | search (`app:`, `env:`), load more                                                                                                       | `before-runs.png`                                                                                                                                         |
| `/runs/:id`                                                                       | run facts and log                                                                                                                                                                            | cancel, deploy again, open its approval                                                                                                  | `before-run-detail.png`                                                                                                                                   |
| `/approvals`                                                                      | waiting deploys, agent requests, grant requests                                                                                                                                              | open, decide grant requests                                                                                                              | `before-approvals.png`                                                                                                                                    |
| `/approvals/:id`                                                                  | a deploy's access change: lines, roles, who gains access, data and runtime                                                                                                                   | approve and deploy, refuse                                                                                                               | `before-approval-detail.png`                                                                                                                              |
| `/approvals/requests/:id`                                                         | an agent's request and its outcome                                                                                                                                                           | approve, refuse                                                                                                                          | not seeded                                                                                                                                                |
| `/mail`                                                                           | held mail, messages, rules                                                                                                                                                                   | search (`state:`, `sender:`), set/remove rule                                                                                            | `before-mail.png`                                                                                                                                         |
| `/mail/:id`                                                                       | a message                                                                                                                                                                                    | release, drop, requeue                                                                                                                   | not seeded                                                                                                                                                |
| `/settings/source`                                                                | GitHub connections                                                                                                                                                                           | add, continue, repair                                                                                                                    | `before-settings-source.png`                                                                                                                              |
| `/settings/branding`                                                              | client logo                                                                                                                                                                                  | upload, clear                                                                                                                            | `before-settings-branding.png`                                                                                                                            |
| `/settings/passwords`                                                             | minimum password length                                                                                                                                                                      | set                                                                                                                                      | `before-settings-passwords.png`                                                                                                                           |
| `/people`                                                                         | an application's people and roles                                                                                                                                                            | grant a role by e-mail, revoke                                                                                                           | `before-people.png`                                                                                                                                       |
| `/account/passkeys`                                                               | your passkeys                                                                                                                                                                                | add, remove                                                                                                                              | `before-account-passkeys.png`                                                                                                                             |
| `/builder/authorize`                                                              | builder connection: application, environment, access; your connections                                                                                                                       | approve, deny                                                                                                                            | `before-builder-authorize.png`                                                                                                                            |
| `/access`                                                                         | readings, recent changes, users, needs attention, credentials                                                                                                                                | invite user                                                                                                                              | `before-access-overview.png`                                                                                                                              |
| `/access/users`, `/new`, `/:id`, `/:id/grants/new`                                | users; invite form; a user's access, sign-in, activity, account; grant form                                                                                                                  | invite, grant, manage sessions and passkeys                                                                                              | `before-access-users.png`, `before-access-users-new.png`, `before-access-user-detail.png`, `before-access-user-grant.png`                                 |
| `/access/users/:id/grants/:grantId/edit`                                          | grant form                                                                                                                                                                                   | edit a grant                                                                                                                             | not seeded                                                                                                                                                |
| `/access/credentials`, `keys/new`, `keys/:id`, `keys/:id/grants/new`, `links/new` | API keys and share links; issue forms; a key's grants                                                                                                                                        | issue, rotate, revoke, grant                                                                                                             | `before-access-credentials.png`, `before-access-key-new.png`, `before-access-key-detail.png`, `before-access-key-grant.png`, `before-access-link-new.png` |
| `/access/credentials/keys/:id/grants/:grantId/edit`                               | grant form                                                                                                                                                                                   | edit a key's grant                                                                                                                       | not seeded                                                                                                                                                |
| `/access/permissions`, `policies/new`                                             | roles, actions, scope dimensions per application; policy form                                                                                                                                | create, edit, delete a policy                                                                                                            | `before-access-permissions.png`, `before-access-policy-new.png`                                                                                           |
| `/access/external-apps`, `/new`, `/:app`                                          | external applications, authoring clients; registration form                                                                                                                                  | register, edit, delete                                                                                                                   | `before-access-external-apps.png`, `before-access-external-app-new.png`; detail not seeded                                                                |
| `/access/audit`, `/auth-log`                                                      | IAM changes; sign-in decisions                                                                                                                                                               | search                                                                                                                                   | `before-access-audit.png`, `before-access-auth-log.png`                                                                                                   |
| `/operations`                                                                     | errors, sources, releases, health cards                                                                                                                                                      | navigate                                                                                                                                 | `before-operations.png`                                                                                                                                   |
| `/operations/errors`, `/:issueId`                                                 | issues; an issue with its events                                                                                                                                                             | search (`source:` and more), triage                                                                                                      | `before-operations-errors.png`, `before-operations-error-detail.png`                                                                                      |
| `/operations/sources`, `/:sourceId`, `/alerts`                                    | sources (application, environment, service); a source's HTTP checks; alert routing                                                                                                           | add and toggle checks, configure alerts                                                                                                  | `before-operations-sources.png`, `before-operations-source-detail.png`, `before-operations-source-alerts.png`                                             |
| `/operations/releases`, `/:releaseId`                                             | releases; a release's correlated issues                                                                                                                                                      | search                                                                                                                                   | `before-operations-releases.png`, `before-operations-release-detail.png`                                                                                  |
| `/operations/health`                                                              | health and telemetry per source                                                                                                                                                              | open a source                                                                                                                            | `before-operations-health.png`                                                                                                                            |
| any other path                                                                    | not found                                                                                                                                                                                    | —                                                                                                                                        | `before-not-found.png`                                                                                                                                    |
