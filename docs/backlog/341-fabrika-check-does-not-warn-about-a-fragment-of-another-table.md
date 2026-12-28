---
id: 341
title: fabrika check does not warn about a scope fragment whose table the statement does not read
blocked-by: []
---

# 341 — `fabrika check` does not warn about a scope fragment whose table the statement does not read

**Summary.** `ctx.sql.scope(capability, 'projects', { alias: 'x' })` renders the predicate of `projects` over whatever
`x` names. In a statement that says `from tasks x` it tests the wrong table's columns. The tag does not read where a
fragment stands, by design; a static check could point at the slip before a reviewer has to. Effort: S.

## Problem

The author states the table and the alias twice: in the fragment and in the statement. Where they differ, the statement
either fails on a missing column or, when the fragment has no column test (a global grant), runs as if it were scoped.
The reference and the app skill say that placement is the author's and the approver's to review, so the slip is easy to
make in a long join and easy to overlook.

## Approach / acceptance

- A warning in `fabrika check` for a `ctx.sql` template with a `ctx.sql.scope(…, '<table>', { alias: '<alias>' })` in it,
  when the template's static text holds no `<table> <alias>` or `<table> as <alias>` (without an alias: no `<table>`).
- A warning, not a refusal: the text is read as text, and a fragment kept in a variable, a CTE of the table's name or a
  table named by another expression cannot be judged this way.
- Tests: the pair present in a `from`, a `join` and an `update`; the pair missing; an alias of another table; a
  fragment in a variable, which is left alone.
- `docs/reference/application-runtime.md` and the app skill name the warning beside the rule it helps with.

## Touch points

`packages/check/src/` (the rules over `ctx.sql` templates), `docs/reference/application-runtime.md`,
`packages/app/skill/references/endpoint.md`.
