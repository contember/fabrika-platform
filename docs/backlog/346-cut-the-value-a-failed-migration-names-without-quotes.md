---
id: 346
title: Cut the value a failed migration's message names without quotes
blocked-by: []
---

# 346 — Cut the value a failed migration's message names without quotes

**Summary.** The report of a failed Postgres migration cuts what the server quotes unless it is a name. A message that names
a value without quotes passes whole, so a row's value can reach the run's log. Rare. Small.

## Problem

`quotesNames` (`packages/platform-node/src/postgres-failure.ts`) answers true for a message without a double quote. A cast to
`regclass` of a text with four or more parts separated by dots fails with SQLSTATE 42601 and
`improper relation name (too many dotted names): <the text>`. With `UPDATE person SET email = email::regclass::text` that text
is a person's address. `regproc`, `regconfig`, `regoper` and `regcollation` answer the same way. Reproduced on PostgreSQL 18.
Releases before v0.9.0-dev.113 withheld every error with SQLSTATE 42601.

## Approach / acceptance

Cut what follows `(too many dotted names):` in the report of an application's migration, whatever the message says before it.
Acceptance: a test on a real PostgreSQL runs such an `UPDATE` over a row and finds neither the value nor a part of it in the
report, which still names the file and the SQLSTATE; a misspelled table keeps its name.

## Touch points

`packages/platform-node/src/postgres-failure.ts` and its tests.

<!-- Origin: the review of #917. -->
