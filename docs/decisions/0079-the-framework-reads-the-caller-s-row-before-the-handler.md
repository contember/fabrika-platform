---
id: 0079
title: The framework reads the caller's row before the handler
status: accepted
date: 2026-11-21
---

# 0079 — The framework reads the caller's row before the handler

## Context

An application usually keeps its own row per person: a staff card, a profile, an account, bound to the IAM principal
by a column that holds the principal id. IAM grants outlive what the application knows about the person: a card is
archived, a person is not yet bound to one, and the roles in IAM still admit them. So every handler starts the same
way: read the caller's row, refuse with 403 when there is none or when it is archived, then do the work.

A large application on the framework measured the cost: 1 116 handlers start with the same call, in 147 modules, and
only five procedures skip it on purpose (the one that binds the account to its card, for one). The refusal is a
convention: a new endpoint that forgets the line serves an archived person, and the application tests the refusal
through one endpoint, not through every one. It also reads the row through each endpoint's own `ctx.db`, which works
only because that table is readable by every action.

## Decision

1. **An application declares its caller row once, in `defineApp`'s options:**
   `caller: { table, principal, missing, refuse? }`. `table` holds one row per person, `principal` is the text column
   that holds the person's principal id, `missing` is the message of the 403 for a person without a row, and `refuse`
   lists rules `{ column, equals | not, message }`: the first rule the row meets is a 403 with its message. The rules
   are data, not a function, because `src/app-kit.ts` is part of the contract's literal source graph, which the static
   reader reads without evaluating it.
2. **Every procedure of an RPC group that names callers reads it, unless it opts out with `caller: false`.** The
   default is on, so a new endpoint cannot forget it. A public procedure, a link or export procedure, a job and a
   webhook read none; `caller: false` anywhere else is refused by the types and again by `serve`.
3. **The read runs in the invocation's transaction, after the access form was decided, and its refusal answers first.**
   Order: the requirement, admission, the input, the access form, the caller's row, a receipt
   ([ADR-0078](0078-a-repeated-request-is-answered-from-its-receipt.md)), then the handler. The access form reads the
   database before the transaction opens, each read on a connection it gives back. When it refuses, the row is read all
   the same, and a person without a row or with a refused one gets that 403 in place of the access form's 403 or 404.
   A `creates` access form reads no row and asks IAM to create a scope, so there the caller's row comes first and IAM is
   not asked for a refused person. A refused person's handler does not run, their receipt is not read, and the
   transaction rolls back. On SQLite a mutation's transaction encloses all of it, as it encloses every statement of the
   request. The handler gets the row as `ctx.caller`, typed as the table's row read with its read action; a file column
   of it is a reference the request may serve and open.
4. **Only a person has a row.** A `human` caller's principal id is looked up; any other caller kind of the group
   (`machine`) gets `ctx.caller === null`, which the type says (`Row | null` for a group of `['human', 'machine']`).
5. **The read is the framework's own, of one table, by the principal column only.** `@fabrika/db`'s handles gain
   `rowsNaming(table, column, value)`, an unscoped read of at most two rows that no application handle reaches. It
   reads the columns the table's read action reads, whatever the endpoint's action. Two rows for one principal are a
   500 (`caller_ambiguous`), never a pick of one; a refusal that names a column the row does not hold is a 500
   (`caller_column`), never a pass.
6. **It is framework API, not platform protocol.** Neither the declaration nor `caller: false` reaches the contract
   artifact: the static reader accepts both and the artifact is the one the same contract without them compiles to.
   The proxy, Control and IAM see nothing of it, and it decides no access: the proxy's decision already ran, and the
   access form still runs after it. It is authorization in the vocabulary of `docs/reference/overview.md`, like `.require`.

## Consequences

- The 403 for an unbound or archived person is tested once by the framework (`caller.test.ts`), not by each
  application endpoint, and a new endpoint has it without a line of code.
- An application reads its caller row with every procedure, also one whose handler would not have read it: one
  indexed select per request. The principal column should carry a unique index; without one, a second row is a 500.
- Until the handler runs, a request holds at most one connection: the access form's reads give theirs back before the
  transaction takes one. The caller's row adds one statement to the transaction and no connection.
- The caller's row and the handler's statements see the same `now()`, the time the transaction began, and each read of
  the access form the time it starts itself, as for a procedure without a caller's row.
- The access form is also decided for a person whose row then refuses them, so its reads run for them. The answer is the
  same whether the object exists or not (status, headers and body), but its time may differ: an object that exists can
  take more reads than a missing one, and a read may wait for a lock on the object's table. Seeing it takes a valid
  token of a refused person and the object's id. Reading the row once more before the access form would hide it, at the
  cost of one more transaction in every `on` and `in` request. When the access form fails rather than refuses, the
  failure is logged and reported although the row decides the answer.
- An access view (ADR-0076) may be read for a person whom the row then refuses, so it must have no side effect. Its reads
  run outside the request's transaction: what a function it calls writes is kept whatever the request answers.
- What commits after the access form was decided no longer counts for an `on` or `in` request: an access granted in that
  moment answers from the next request on. A person archived while it is decided is refused. One archived after the row
  was read, before the handler ends, is served that one request: the read takes no lock, and under `READ COMMITTED`
  nothing reads the row again. A handler that must not run for such a person locks and reads the row itself.
- A handler sees the caller's whole row (the columns of the table's read action) even where its own action could not
  read that table. That is the declaration's purpose: the row is the caller's own, named by the token's principal id.
- A procedure that must run before a row exists (binding an account to a card) declares `caller: false` and reads
  `ctx.principal` itself.
- No installation, environment variable or provider state changes; an application meets the API only when it raises
  its pin and declares `caller`.

## Alternatives considered

- **A refusal function in the declaration** (`refuse: (row) => string | null`). It reads naturally, but the static
  reader refuses a function in the contract's source graph, and moving the declaration out of `src/app-kit.ts` would
  separate it from the types that give `ctx.caller` its row type.
- **A group-level prologue** (`app.group({ callers, caller })`). Each group would have to repeat it, so a new group
  could forget it, which is what the convention already suffers from.
- **Reading the row first, and the access form while the transaction is open.** Each read of the access form then waits
  for a second connection while the request keeps its first, and as many requests at once as the pool has connections
  wait for each other for ever.
- **The access form in the invocation's transaction too.** One connection is enough, but Postgres answers `now()` in a
  transaction with the time it began. An access view (ADR-0076) that compares a grant's end with `now()` then admits a
  grant that ended while an earlier read of the request waited for a lock.
- **Reading the row before the access form, in a transaction of its own.** The row and the handler then see two different
  times. Where a person's card ends at the moment their access begins, a request that crosses that moment passes both
  checks, though the two never held together. A view that writes or locks rows also fails there, because that
  transaction can only be `READ ONLY`: otherwise a refused person's write would stay.
- **Reading through the endpoint's own `ctx.db`.** It works only where the endpoint's action reads the caller table,
  and member, `creates` and several-capabilities endpoints have no `ctx.db.app` at all.
- **Recording the declaration in the artifact for Control.** It decides nothing the platform enforces, and an artifact
  change is a protocol change (ADR-0062) for no reader.
