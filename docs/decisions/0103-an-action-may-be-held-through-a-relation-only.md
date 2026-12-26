---
id: 0103
title: An action may be held through a relation only
status: accepted
date: 2026-12-24
---

# 0103: An action may be held through a relation only

## Context

A relation gives an action to the person a row names ([ADR-0073](0073-a-relation-grant-is-application-data-read-on-every-statement.md)).
That is how an application says "a mailbox is read by its owner". Nothing said "and by nobody else":

- The built-in `admin` role of an application receives every action its contract declares (ADR-0022, "Exact actions on
  every write path").
- An administrator can grant any exact action by hand, in a grant, in a policy of the application or in a key.
- Whoever assigns a membership role must hold every action of the role through a grant, its `via` actions included. So a
  person who may assign the role must first be able to read every mailbox.

For data that belongs to one person, each of these is a way to read it that no row of the application records.

## Decision

### 1. The vocabulary says it, per action

```ts
actions: {
	'work.read': 'Read the work of a project',
	'mail.read': { label: 'Read the own mailbox', held: 'relation' },
}
```

A text stays the ordinary form. The artifact lists the names in `relationActions`, sorted and present only when there is
one; `actions` keeps its shape. A contract that declares none keeps its artifact and its digest.

The contract build refuses the action wherever something other than a relation would hold it or be asked for it: a role's
`grants`, an external role, a share link's `grants` and `issuedBy`, a webhook, a public procedure and a relay, an export;
an endpoint that asks for a global grant (`app: true`, `anyOf`, `creates`); `members.manage`, `members.list` and the
source of a dimension's values, which IAM checks by the action itself; and an application table's policy, because a scoped
endpoint reads every row of such a table with its own action. It refuses the declaration too when no role gives the action
under `via` and no job holds it. `over`, `in`, `on` and `capabilities` take it, and so does a table's policy, inserts
included.

### 2. IAM gives it through a relation and in no other way

- **Writes.** Every path that writes a list of actions refuses it with one sentence: a grant, a request for a grant, a
  policy of the application, a key and a request for one, and a device grant. A test lists the statements that write such a
  list, so a new one that does not ask fails it.
- **Resolution.** An entry of the action counts only with the scope `~rel` or `~relin`. Every other one contributes
  nothing: `admin`'s, a role's stored before the upgrade, a row inserted into the database by hand.
- **Signing.** The signer refuses a token of a person, a machine, a link or an application that carries the action
  outside a relation, and logs it. A cron job's token is the one exception.
- **Assignment.** Whoever assigns a role needs every other action of it and not this one. The role alone gives nothing;
  the row does, and the table's `assign` bounds who writes it.

When a new version of the application marks an existing action, IAM removes the stored grants that name it and takes it out
of stored policies in the transaction that writes the schema. Each change is an `iam.grant.revoke` event with the reason
`action_relation_only`. The deploy's log says so before the write and lists what was taken after it, because a repeated
write finds nothing left to take. That write follows the publication, and what Control writes to IAM before
it leaves the action as it was, so a deploy that fails takes nothing from anybody. A key that names the action loses it at
its next token.

A deploy with a migration that may still return to the version before it
([ADR-0069](0069-control-reaches-an-application-environments-object.md) §3) publishes first and learns later whether the migration succeeded.
It asks IAM to keep the stored grants (`PUT /admin/apps/:app/schema?directHolds=keep`). They give nothing while the schema
holds the action this way, because resolution ignores them, and count again if the environment goes back. Once the
migration succeeded, Control writes the schema again without that word, and IAM takes them away. When IAM cannot be reached
then, the deploy still succeeds, because the grants give nothing. The next deploy takes them, and a version that no longer
holds the action this way is published only after they are gone.

A schema can land between the check of a write and the write itself. So the transaction of each write of a list of actions, a
grant, a policy, a key, a request or a device's attempt, carries the rule too. One that meets such a schema stores nothing
and is refused in the same words. Taking a grant away stores nothing, so neither its request nor its approval is refused.

### 3. The framework does not rely on it

An older IAM knows no such rule. So the framework reads a token by the contract it was built with: an endpoint of the
action answers 403 `relation_only`, before anything is read, when the token carries it as a grant. Every other endpoint
sees the token without it, so `ctx.holds` and a page's caller document never list it as held app-wide. The capability
mint keeps the same rule: outside a job, a capability of the action carries a relation and no value, container or "every
row".

### 4. A cron job may hold it, and the approval says so

A job runs without a person, so no row could name one. Synchronizing mailboxes or deleting old messages needs every row.
Its approval has a line of its own, in the application's first version too: ``Job `sync` holds the relation-only action
`mail.read`: it runs without a person, so it reaches the rows of everyone``. An action that stops being relation-only is a widening that names what it opens. Both lines belong to the
`role-actions` category ([ADR-0083](0083-an-environment-chooses-what-waits-for-approval.md)), so an environment that waits for
changes of role actions waits for them.

### 5. The rollout is the platform first

This is an additive protocol change ([ADR-0062](0062-a-platform-release-serves-older-framework-releases.md)). Control publishes the field
only to an application pinned to a framework release that enforces it (`RELATION_ACTIONS_SINCE`). An older IAM refuses the
schema, because the roles name actions it does not know, instead of storing an action anyone may be granted.

## Consequences

- An application can promise that a person's own data is read by that person and by the application's jobs. What it does
  not cover: whoever deploys the application decides its code and its jobs, and whoever reads the database reads its rows.
  The approval shows the first; the second is the operator's.
- An administrator of the application cannot help somebody with such data by reading it. The application needs another way,
  a row that names the helper for a while.
- An endpoint `in` a scope above the relation's dimension answers nobody for the action, unless the table reveals that
  scope to the relation.
- The test kit refuses a direct grant of the action. The generated isolation cases hold one action in one scope, so they
  boot the application as if the action were ordinary; the relation itself is the author's own test.

## Alternatives considered

- **Leave it to a rule in the application's tests** ("no role grants it"). It sees the contract and not the grants an
  administrator writes later.
- **Exclude the action from `admin` only.** The hand-written grant stays, and so does a policy that names it.
- **An end-to-end encrypted column.** It protects the data from the operator too, and the application could not search,
  synchronize or index it.
- **A condition on the table** (`when: { 'mail.read': { owner_id: … } }`). A condition compares a row with literals, not
  with the caller, and it would leave the token saying that an administrator holds the action.
