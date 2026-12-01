---
id: 310
title: The AWS platform services have no database connection budget
blocked-by: []
---

# 310 — The AWS platform services have no database connection budget

**Summary.** On AWS, nothing sizes the platform services' connection pools against the database's `max_connections`, so
`--platform-tasks` above 1, or a busy rolling deploy at 1, can exhaust a small instance. Effort: a day.

## Problem

IAM, Control and Operations each open `PostgresDatabase.connect(url)` with Bun.SQL's default pool (10) in the server
and again in the job container of every task (`packages/{iam,control,operations}/src/*/runtime.ts`). The installation's
database is a fixed `db.t4g.micro` (`packages/provider-aws/src/installation/database.ts`), whose `max_connections` is
about 80 by RDS's formula. With `--platform-tasks=N` (`services.ts`, at most 4) the worst case is 3 × N × 2 × 10, and
twice that while a rolling deploy at `MaximumPercent: 200` runs old and new tasks together: 120 already at N = 1.
Pools open lazily, so it bites under load, and IAM, which every sign-in needs, fails with SQLSTATE 53300 alike.

## Approach / acceptance

Size each service's pool from the installation, as Zerops' contract applications are sized
(`packages/provider-zerops/src/database-budget.ts`): a per-process `max` written as a parameter from the instance's
connection limit, the task count and the deploy's doubling, or an instance class chosen with the task count. Done when
the services' worst case at `AWS_MAX_PLATFORM_TASKS` during a deploy stays within the instance's limit, with a test of
the arithmetic, and the live check on the first AWS installation watches `DatabaseConnections` during a redeploy.

## Touch points

`packages/provider-aws/src/installation/{services,database,parameters}.ts`, the three services' runtime entry points.

<!-- Origin: review of contember/fabrika-platform#581. -->
