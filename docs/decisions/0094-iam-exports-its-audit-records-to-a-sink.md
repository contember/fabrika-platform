---
id: 0094
title: IAM exports its audit records to a sink outside its database
status: proposed
date: 2026-12-01
---

# 0094: IAM exports its audit records to a sink outside its database

## Context

IAM's audit trail is two tables in its own database: `auth_log` (every sign-in decision) and `audit_events` (every
change IAM owns and every administrator's request). Whoever can write that database can rewrite the trail, and IAM's
retention deletes `auth_log` rows after 30 days by default. A regulated customer's supplier questionnaire asks for a
copy of these records that the platform's own operators cannot quietly change or delete, kept for a period the
customer chooses.

Which service gives that guarantee differs by cloud and by customer. On AWS a CloudWatch log group under a deny in the
permissions boundary is cheap and enough for many; others need storage with write-once retention, such as an S3
bucket under Object Lock in compliance mode, or AWS CloudTrail Lake's immutable event data store. The copy must not
miss a record or hold one twice across IAM restarts and replicas, and the SQL port has no interactive transaction
(only atomic batches), so the usual "read, write, commit the cursor" loop needs care.

## Decision

We will export every `auth_log` and `audit_events` row as one JSON line to an **audit sink** the installation names, in
an order IAM assigns, from IAM's long-running process.

1. **Order.** Migration 0051 adds `export_seq` to both tables and a one-row `audit_export_state` (the configured sink,
   the highest place given, the highest place the sink holds, a lease). A row's place is given after it committed, by
   the one process holding the lease, so a row whose transaction commits late is placed after every row already
   exported. Neither table's id is that order: `auth_log`'s identity is taken before commit, `audit_events`' UUIDv7 by
   the caller's clock.
2. **One exporter at a time.** Every IAM process runs the loop (`src/audit-export/exporter.ts`); the lease in
   `audit_export_state` lets one export. Every write the exporter makes names the holder, and the batch that places
   rows is fenced on the state's compare-and-set, so a process whose lease another took writes nothing. It is not a
   scheduled job: an installation service has one, and a minute between passes would leave a sign-in unexported for
   that long.
3. **No gap; a repeat only where the sink's read-back lags.** The database records how far the sink holds the rows.
   After each takeover of the lease, its own lapsed lease included, and after any append that failed, the exporter
   first asks the sink for the last place it holds and takes that as its position. A crash between an append and the
   database's record of it is then read back, not sent again. The lease is renewed right before each append, which a
   sink ends within half the lease (`callTimeoutSeconds`), so no second process appends meanwhile. A sink whose
   read-back can lag says so; each line's `seq` identifies a repeat.
4. **Retention waits for the export.** While a sink is configured, IAM's prune deletes only rows the sink holds. A
   process that boots without a sink records none, which lifts the hold. A new or changed sink starts from nothing and
   receives every row the database still keeps.
5. **The sink is an interface** (`AuditSink`: an identity, its size and time limits, `lastSequence`, `append`) chosen by
   `FABRIKA_IAM_AUDIT_EXPORT`, a JSON value parsed once at boot. Each line carries `seq` and `source`; an audit event
   too large for its sink keeps every field but `diff` and `metadata` and says `truncated`.

Adapters:

| Adapter                                | State                                                             | Guarantee                                                                                           | Notes                                                                                                                                                                                                                           |
| -------------------------------------- | ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CloudWatch Logs (`kind: cloudwatch`)   | implemented; AWS installations use it                             | append-only to IAM's role (Put/Get only); deletion and retention changes are the boundary's to deny | `PutLogEvents` has no idempotency key: a restart inside CloudWatch's read-after-write delay may repeat a line, which its `seq` identifies                                                                                       |
| S3 with Object Lock (`kind: s3`)       | implemented; AWS, when the operator names the audit bucket's days | write-once objects nobody, root included, deletes before the retention ends                         | one object per batch, keyed by its first `seq` (zero-padded), written with `If-None-Match: *`, so a retried batch cannot land twice; read back by listing after the database's position and reading the last object's last line |
| AWS CloudTrail Lake (`PutAuditEvents`) | designed only                                                     | an immutable event data store, queryable in SQL                                                     | each event's `id` is the line's `seq`; read back by a query of the store's highest `seq`, whose delay must be measured before it is relied on                                                                                   |

QLDB is not an option: AWS ended it.

## Consequences

- An AWS installation gets the log group `/fabrika/audit/iam` with the stream `export` in its runtime stack, kept when
  the stack goes and with no retention of its own, and IAM's task role may only append to and read that stream.
  `FABRIKA_IAM_AUDIT_EXPORT` is a derived IAM variable. On `fabrika platform upgrade` the runtime stack creates the
  group, the stream and the grant; the parameters step writes the variable; the restarted IAM task records the sink and
  exports every row the database still keeps, oldest first. No operator step.
- The copy keeps client addresses and user agents for as long as the group keeps its events, which is forever unless
  the operator sets a retention on it. An installation whose policy bounds that sets one.
- A sink that keeps refusing holds back IAM's retention: the tables grow until the export recovers, and the failure is
  logged by IAM on every attempt.
- Cloudflare and Zerops installations name no sink and behave as before; the columns stay NULL.
- The guarantee against IAM's own operators lies in the sink and its account's policies. On AWS the ceilings stack,
  which only the operator's own credentials apply, holds them: where `--cloudtrail=on` names it, a CloudTrail trail of
  every management event in every region with log file validation, into its own versioned bucket (otherwise the
  account's trail, or CloudTrail's 90 days of event history, records the account: ADR-0095); the audit bucket under
  Object Lock in compliance mode where `--audit-bucket-retention-days` names its days; and the platform boundary's denies
  on deleting a log group under `/fabrika/audit/` or changing its retention, on stopping, deleting or changing any trail
  of the account or a CloudTrail Lake event data store, on changing either bucket's
  policy, lock, versioning, lifecycle or ownership, and on deleting their objects. Only IAM's task role writes the
  export: the boundary refuses every other platform role `PutLogEvents` on the audit groups, and the audit bucket's own
  policy refuses every other principal `PutObject`. A line or an object another principal planted could carry a later
  `seq`, which the read-back would take as exported, and the trail records management events, not those writes. The
  audit log group has deletion protection. The operator's own administrator and the account's root are outside the boundary; the operator's guide
  recommends a service control policy for them.
- The audit bucket replaces the log group as IAM's sink: naming it changes the sink's identity, so the export starts
  over into the bucket with every row the database still keeps, and the log group keeps what it holds. Object Lock never
  comes off a bucket, so the installation refuses to turn the bucket off once made.
- On `fabrika platform upgrade` the ceilings stack gains the trail and its bucket. The sidecar workflow's role may not
  change the ceilings, so an existing installation upgrades once with the operator's own credentials, as for any
  ceilings change; the runtime stack sets the log group's deletion protection in place.

## Alternatives considered

- **A cursor over the tables' ids.** Simpler, but an id is taken before its transaction commits, so a late commit
  lands behind the cursor and is never exported.
- **Triggers filling a pending table.** Ordered by commit as well, but two more tables in both dialects, and triggers
  where the code holds every other invariant; the column and a partial index do the same.
- **A scheduled job per minute.** Leaves records unexported for a minute, and an installation service declares one
  job (ADR-0092).
- **CloudWatch only, no interface.** The second customer who needs write-once storage would rewrite the exporter.
