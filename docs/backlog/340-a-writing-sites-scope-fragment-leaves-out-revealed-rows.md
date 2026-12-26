---
id: 340
title: A scope fragment on a writing site leaves out the rows a member reveal reaches, without a refusal
blocked-by: []
---

# 340 — A scope fragment on a writing site leaves out the rows a member reveal reaches, without a refusal

**Summary.** On a site that declares `sql: 'write'`, `ctx.sql.scope` of a `Within` whose node a `memberReveals` row also
reveals answers fewer rows than the caller may read, and says nothing about it. It never answers more. Refusing it
would break statements that run today, so that needs a decision of its own. Effort: S.

## Problem

A `Within` can hold a container in two ways: by its own nodes, and by a grant at an object whose `memberReveals` row
reveals that container. `ctx.db` lists both. On a `sql: 'read'` site the fragment does too. On a `sql: 'write'` site
`scopeTerms` (`packages/db/src/store.ts`) renders column tests only, because a statement there never names a table that
hands out access (ADR-0073). Every other form that needs such a table is refused as `unenforceable`. This one renders
the nodes and drops the reveal.

A caller with a grant at project `p3` and at a task that reveals project `p1` reads `p1` and `p3` through `ctx.db` and
on a reading site, and only `p3` on a writing one. A report or a check written there works with an incomplete list.

## Approach / acceptance

Decide between:

- **Refuse it** (`unenforceable`), like the other forms. An existing application whose handler reads this way on a
  writing site then answers an error where it answered rows, and its approval diff does not show it. The migration
  guide has to say so, and which statement to move to `ctx.db` or to a reading site.
- **Keep it**, and report it: a warning in the log that names the table and the action, once per site.

Either way:

- `packages/db/src/__tests__/scope-fragment.test.ts` ("a site that writes gets no such fragment") holds the chosen answer;
  today it holds the smaller list.
- A `Within` without member reveals keeps its SQL text.

## Touch points

`packages/db/src/store.ts` (`scopeTerms`), `docs/decisions/0073-a-relation-grant-is-application-data-read-on-every-statement.md`,
`docs/reference/application-runtime.md`, `docs/reference/framework-migrations.md`.

<!-- Origin: review of the change that renders relation grants in a reading site's scope fragment. -->
