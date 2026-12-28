---
id: 0090
title: A device grant reaches an application as the person, narrowed to one scope value
status: accepted
date: 2026-11-26
---

# 0090 — A device grant reaches an application as the person, narrowed to one scope value

## Context

An agent or a script that calls a deployed application holds a `px_` key, because no other credential reaches an
application row. The device grant ([`cli-device-grant.md`](../reference/cli-device-grant.md)) is narrow, short,
approved in the browser and revocable, but it reaches Control and Operations only. There are three reasons:

- IAM serves only the console's resources.
- The proxy verifies an OAuth bearer only on installation rows ([ADR-0022](0022-the-proxy-is-the-only-enforcement-point.md),
  "Principal kinds").
- The framework presents an OAuth token as no caller.

A key either carries the person's whole live authority at the application for up to 30 days, or belongs to a service
principal that no person is accountable for.

The design [`agent-login-into-applications.md`](../specs/agent-login-into-applications.md) settles how such a grant
reaches an application: an exchange at the proxy, the caller `agent`, and the scopes `read` and `write`. It leaves one
question open, a grant narrowed to one value of a dimension. That question matters most for an agent that works on
one project of a multi-project application: with the person's whole set it reads and changes every project the person
can.

[ADR-0089](0089-oauth-clients-are-registered-in-iam-at-runtime.md) left per-application OAuth resources to a later
decision. This is that decision. It needs no client row: the command-line agent client is built in, as `fabrika-cli`
is.

## Decision

### 1. An application environment is an OAuth resource, served to the built-in client `agent-cli`

The resource is the environment's origin, `https://<host>`. IAM resolves it through the return origins Control already
registers for `<app>@<env>`. It is a resource only while the environment's approved schema admits the caller `agent`,
which the schema reconcile records. An origin registered for two ids, or for none, is `invalid_target`.

`agent-cli` is public, has no secret, uses the device and refresh grants only, and is served application resources
alone. `fabrika-cli` keeps Control and Operations. Neither client reaches the other's resources.

The proxy serves RFC 9728 metadata at `/.well-known/oauth-protected-resource` on such a host, and a refused bearer
carries the `resource_metadata` challenge. The spec's shared client profile (discovery, RFC 8628, rotating refresh,
RFC 7009) is the client's whole contract.

### 2. The scope is `read` or `write`, optionally narrowed to one value: `read:<dimension>=<value>`

A grant holds exactly one of the following scope tokens, and the device page shows its meaning in words. It may also be cut to named actions, below.

| Scope token                 | Endpoint kinds it admits                  | Permissions at each exchange                            |
| --------------------------- | ----------------------------------------- | ------------------------------------------------------- |
| `read`                      | `query`, `download`                       | the person's live set                                   |
| `write`                     | `query`, `mutation`, `upload`, `download` | the person's live set                                   |
| `read:<dimension>=<value>`  | as `read`                                 | the person's live set narrowed to `<dimension>=<value>` |
| `write:<dimension>=<value>` | as `write`                                | the person's live set narrowed to `<dimension>=<value>` |

No scope admits an `spa` row. `read` is the default when the client asks for none.

A narrowed scope has the following rules:

- The dimension must be one the environment's approved schema declares. IAM checks it at the device start
  (`invalid_scope`) and again at every exchange. The value is opaque: IAM never checks that it exists (ADR-0022 rule 6).
  The value is text of a parameterized scope, as the command-line client's `deploy:<app>` on the console's resource already takes (`isScopeParameterText`: at
  most 100 characters of `[A-Za-z0-9._@-]`, starting with a letter or digit).
- The device page names the dimension and the value. Where the dimension lists values
  ([ADR-0085](0085-a-grant-holds-a-set-of-scope-values.md)), the page also shows the value's label; otherwise it says that
  nothing checks the value.
- The person may approve a narrower grant than the agent asked for, never a wider one: `write` may become `read`, and
  the narrowing can be neither dropped nor changed.
- The narrowing is part of the grant row (`oauth_grants.scopes`) that the person approved. IAM reads it from there at
  every exchange, never from the request or from the token the agent holds.

**A grant may be cut to named actions.** Beside its scope token the client asks for `action:<action>` tokens
(`write:project=p-1 action:deals.read action:deals.update`), and the grant then carries those actions and no other the
person holds. Without them it carries every action, as the table says, except one the application asks a person to allow
by name (ADR-0109 §1). The following rules hold:

- Each action is one the environment's approved contract declares, by its exact name and never a pattern. IAM checks it
  at the device start (`invalid_scope`). An action a later deploy removes opens no procedure of its own. While the
  person still holds it, it counts as one of the actions they hold, below, and it works again if a deploy brings it back.
- The device page lists each asked action with the contract's description and where the person holds it now. All are
  selected except those the application asks a person to allow by name. The person may take actions away and add none. A request for actions keeps at least one, and a request that
  names none cannot be approved as one that does.
- **The list says which actions the agent gets, not which procedures it calls.** A procedure that asks only for
  membership stays open to it while the person holds at least one of the actions, as it does to a person with any grant. The device page says so.
- The tokens stand in `oauth_grants.scopes` beside the scope token, at most 32 actions and 2048 characters in all.

**Invariant: one parser reads an agent's scope tokens, and it refuses what it does not know** (`parseAgentGrantScope`).
A grant whose stored tokens it cannot read gives nothing. So a release that adds a token never has an older one read the
grant as wider than the person approved.

### 3. The proxy exchanges the grant for the person's application token, narrowed

The exchange works as the spec describes:

1. On a row that lists `agent`, the proxy verifies a non-`px_` bearer locally as a resource token of this host.
2. Only then does it call IAM's `mintFromGrant`, on the mint surface beside `mintFromKey`. The call is refused over an
   application Worker's binding.
3. IAM checks the grant's authority (live, not revoked, the approving login usable, an active user). It resolves the
   person's live permissions at `<app>@<env>` and applies the narrowing below.
4. IAM mints an ordinary application token: `ptype: 'user'`, the person's identity, those permissions, and
   `act: { sub: 'agent-cli', grant, label?, scope }`. It expires at the earliest of 300 s, the resource token's expiry and
   the authority deadline.

`callerOf` maps a user token that carries `act` to the caller `agent`. The scope admits endpoint kinds by the table
above, in the proxy's decision and again in the framework.

**The narrowing.** For a grant narrowed to `D=v`, each of the person's live entries becomes:

| Entry the person holds                                                | Entry the token carries  |
| --------------------------------------------------------------------- | ------------------------ |
| global (`scope: null`)                                                | the same action at `D=v` |
| at `D=v`                                                              | unchanged                |
| a relation held inside `D=v` (`~relin r:D:v`, ADR-0073)               | unchanged                |
| a relation held anywhere (`~rel`)                                     | dropped                  |
| at any other value of `D`, at any other dimension, any other `~relin` | dropped                  |

It is `narrowPermissions` (the ceiling an OAuth scope and a terminal already apply) under `*` at `D=v`, plus the
relations the person holds inside `D=v`: one function in `@fabrika/auth-core`, which IAM and the test kit's stand-in IAM
both call. It never adds an entry or a reach the person does not hold.

Three kinds of entry are dropped rather than moved to the value, and each fails closed:

- **An entry at a container of `D=v`, or at a node inside it.** IAM does not know which values lie in which, because
  containment is application data.
- **A relation held anywhere.** An access view bound to its member gives such a hold nothing and gives a hold inside a
  node that node's rows ([ADR-0076](0076-an-access-view-decides-the-rows-a-relation-reaches.md)), so moving it inside
  `D=v` would widen it.
- **Everything at another value or dimension.**

**The cut to actions** follows the narrowing to a value (`narrowToAgentGrant`): `narrowPermissions` under the granted
actions, so a pattern the person holds becomes the granted actions it covers, each where it is held. The `act` claim does not
name the actions: the token's entries are the cut.

A person whose access to `v` comes only through one of these gets a token that reaches less, or nothing. The device page
shows the narrowed actions before they approve.

**Invariant: a narrowed token carries no entry outside its value.** Every entry is global-turned-`D=v`, at `D=v`, or a
relation the person holds inside `D=v`. `parseAccessClaims` refuses a token with `act` whose entries do not all lie
there, so neither the proxy nor the framework reads one.

### 4. Isolation: a token narrowed to project A reaches what A's grants reach

**The property:** a token narrowed to project A reaches exactly what a person would reach whose only grants were the
person's own grants at A and their global grants moved to A. That is never more than the person reaches.

The checks that decide it read the token's entries alone:

- **The proxy.**
  - An `app` row and an `anyOf` row need the action held as a global grant, and the token holds none: 403.
  - An action row needs the action in some scope, so it passes, and the access form decides what it reaches.
  - A `member` row passes with any entry. Its handler gets no capability, so it reads only reference tables, the
    caller's own row (ADR-0079) and what it declares `unscoped` or through `sql`.
- **The framework's access forms.**
  - Apart from what the application declares (below), `in` and `on` mint a capability for an object in B only through
    an entry that matches B's chain, and the token has none. Otherwise the data layer's own check refuses: 403 for
    `in`, 404 for `on`.
  - `over` gets a `Within` of A, and the data layer matches each row to it in the same statement.
- **Relations.** Only relations the person holds inside A remain. The data layer re-reads the relation rows per
  statement.
- **IAM's writes.**
  - A membership, link or delegation operation holds the caller to the token's entries intersected with its live
    permissions (`resolveMemberCaller`), checked at the target value.
  - `createScope` needs the action as a global entry, which a narrowed token never carries, so it creates no new
    top-level value.
  - A link revocation by its issuer is not checked against the caller's entries today, so IAM holds an agent's token
    to the links whose chain its entries reach: the mount's `issuedBy` on some value of the chain, as an issue checks.
  - A `read` token is refused every IAM write, as the spec says.
- **Re-narrowed at every exchange.** A grant the person gains in B later is dropped at the next exchange.

**What the application declares crosses values for every caller, and the narrowing keeps it.** A grant at A still
reaches what the contract opens from A, as it would for a person whose only grant is at A:

- a member reveal, which matches a grant at A to the ancestor the reveal names;
- a `readThrough` or `writeThrough` path whose column names A on an object that lies in B;
- an access view bound to a member, which maps A's node to the rows the view lists;
- a job the request kicks, which runs with its own workload authority, and a `connect` import;
- a site that declares `unscoped` or `sql`.

The approval diff shows each of these. An `agent` caller reaches them only on a group whose callers list `agent`. The
device page says that the grant reaches what the person's grants at A reach, and does not promise "nothing in B".

**The witness** is a test of an application that declares none of these. A token narrowed to project A calls a query
in A and gets an answer. The same calls in project B get 403 or 404, and a list over projects returns A's rows only.
The test runs through the test kit, which uses the production proxy decision and `boot`.

### 5. What stays as the spec decides

Several parts follow the spec unchanged:

- `ctx.agent`, the audit actor columns (`IamRpc.audit` reads `act` from the verified token) and the IAM grant records
  with the agent's label;
- the `read` refusals of IAM writes and the access token's lifetime (300 s);
- the rollout across proxy releases.

**The grant's lifetime is the person's choice of an hour, a day, a week or thirty days**, for `read` and `write` alike,
and never past the approving login. The spec stopped at a week. Thirty days serves an operator who runs agents with
month-long read and triage access and would otherwise approve them again every week. Only `agent-cli` is offered thirty
days. `fabrika-cli` keeps a week at most, and an `admin` grant an hour (ADR-0049 rule 2). A client may ask for one of
these lifetimes at the start (`lifetime`): the page preselects it, capped to that longest, and IAM approves nothing
longer, so the agent that knows how long its work takes says so and the person can only shorten it. The device page shows when the
approving login ends and says that the grant ends then if that comes first. A password login lasts thirty days from its
sign-in, so a thirty-day grant runs its full length only when approved right after a password sign-in. An OIDC login
lasts the installation's cap (`FABRIKA_IAM_OIDC_SESSION_HOURS`, 12 hours by default, at most 720), so under the default
cap a thirty-day grant lasts at most 12 hours.

The spec's two later steps, the `agent-write` category of protected environments and the person's own grant list,
follow this decision. IAM serves a `write` grant at an environment whose `agent-write` gate Control has mirrored as
`open` (unprotected, or protected with mode `off` and no passkey), and at one mirrored as `passkey` when a passkey
confirmed the grant's approval (ADR-0083 §1, §4). The strict default is `off` with `stepUp: webauthn`: approving
`write` there asks the person's passkey on the device page, on IAM's host, bound to the attempt, the scope, the
actions and the lifetime they chose. IAM records when it answered and which passkey answered on the attempt and on the grant
(`passkey_confirmed_at`, `passkey_credential_id`), and the person's account page names that passkey; a `write` grant
without a confirmation is refused there as under `refuse`. An administrator's passkey reset revokes the person's grants a
reset passkey confirmed, so a lost authenticator does not leave them live until the login ends; a person removing one
of their own passkeys revokes the grants that passkey confirmed. A person without a passkey is offered `read`, with a link to add
one. An environment with no gate mirrored reads `refuse`: the absence fails closed. IAM reads the gate on the device
page and at every exchange, so a gate that tightens refuses a `write` grant from its next exchange on
(`write_refused`), for as long as it holds. The
device page offers `read` for a `write` request it cannot serve, and says why.

**ADR-0022, changed.** An OAuth resource token still reaches no application endpoint as a bearer. What reaches the
application is the token the proxy exchanges it for, and only on a row that lists `agent`. ADR-0022's rule 3 (the
exchange in step 3, the scope's kinds in step 5) and "Principal kinds" say so.

## Consequences

- An agent works on one project with a grant a person approved in the browser, revocable within 300 s. It needs no
  service key and no machine-only group.
- The application keeps every authorization check it runs for the person. The narrowing only removes entries or narrows a
  global one to the value, and never moves a relation, so nothing the person cannot do becomes possible.
- A person who reaches a project only through a container grant (an organisation's role) gets nothing from a grant
  narrowed to that project. Granting them a role at the project, or approving an unnarrowed grant, are the ways out.
  The same holds for a person whose relation access comes only from a global role: a narrowed grant carries none of
  it. The device page shows the narrowed actions, so they see it before approving.
- A thirty-day grant widens what a leaked refresh token is worth: until the grant is revoked, it refreshes for up to
  thirty days instead of a week. The refresh token rotates, so a replay revokes the grant. Revocation stays per grant:
  the person ends it on the account page or by ending the approving login, the agent by RFC 7009, and an administrator
  ends one grant, or all of a person's by ending their logins or disabling them. Wider levers exist but are not aimed
  at agent grants: a lower OIDC cap or a login method switched off ends the grants approved under those logins, an
  environment that stops admitting the caller `agent` ends every agent grant there, and a tightened `agent-write` gate
  refuses `write` grants. No single switch ends every agent grant of an installation. Every exchange still reads the person's live permissions, the
  `agent-write` gate and the grant, so a leaked token never reaches more than the person reaches at that moment.
- An agent writes at an unprotected environment, at a protected one whose `agent-write` is `off` without a passkey,
  and under the strict default once its person confirmed the approval with a passkey.
- A grant names one resource and one scope with its actions. An agent that works on two projects holds two grants. Its
  credential helper keys its refresh tokens by origin, scope and actions, an addition to the spec's custody step.
- **Rollout.**
  - The narrowing adds no column: the scope token is stored in `oauth_grants.scopes` as every scope is. The spec's
    migrations (the grant's label, the audit actor columns, the mirror, `passkey_confirmed_at`, `passkey_credential_id`)
    are additive. A `write` grant approved before `passkey_confirmed_at` existed carries NULL, so it keeps being served
    only where the gate is `open`. One confirmed before `passkey_credential_id` existed names no passkey: the account
    page says only that a passkey confirmed it, and a passkey reset of its person revokes it.
  - The cut to actions adds no column either. IAM announces it as `agent_action_scopes_supported` in its authorization
    server metadata, and a client that asks for actions stops where that is missing. An IAM from before the actions refuses
    such a request with `invalid_scope` in any case. An existing installation serves it once `fabrika platform upgrade` has
    upgraded IAM; the proxy and applications need no change. **After a downgrade** a grant cut to actions is refused at every
    refresh and exchange (`invalid_grant`), and a pending request for one shows as not available. The refused refresh does
    not spend the refresh token, so the grant works again after the next upgrade if it has not ended. A grant that is not
    cut is served as before.
  - No generated file or environment variable changes. An application that does not declare `agent` is served
    exactly as before.
  - A framework release that declares `agent` needs a platform release that knows it. Control reads the contract with
    its own release's artifact schema, which refuses an unknown caller, so the declaration never reaches an older proxy
    (ADR-0062). On Zerops a namespace proxy pinned to an older source refuses the deploy, and the message names the
    re-pin. On Cloudflare the proxy Worker ships with the environment's deploy.

## Alternatives considered

- **The application declares an `oauth` caller with its own scopes, and IAM registers per-application resources and
  scope ceilings at deploy.** The resource token would reach the application as its credential, so the framework
  would verify a second token shape and the scope ceilings would be a second vocabulary beside the roles. The exchange
  gives the application the person's ordinary token, and the scope removes only endpoint kinds.
- **A key of its own for an application's actions**, asked for through Control (`request-key`), approved by an administrator
  and handed to the agent encrypted. It works without the person, and that is why it was rejected: a stolen key works
  unnoticed until it expires, also after the person has left, and the application sees no person behind it. An agent stays
  bound to the sign-in of its person.
- **The granted actions in a column of their own.** An IAM from before the column would not read it and would serve the
  grant with every action the person holds. A token that release cannot read makes it refuse the grant.
- **A set of values (`read:project=A,B`).** It would be one grant for an agent that works on several projects, but each
  value multiplies token entries and the device page's explanation. One value covers the case that motivated this
  decision. A set can be added later as a scope form.
- **Narrowing a container grant to the value when the value lies inside the container.** IAM would need the
  application's containment data, or would have to trust the agent's word that A lies in the organisation. Dropping
  the entry fails closed.
- **The person picks the value on the device page instead of the agent asking for it.** The page would need the
  application's values for every dimension, which only a value source procedure answers (ADR-0085 §4), and the agent
  would not know what it got until it calls. The agent names the value; the page shows it, with a label where the
  dimension lists one.
