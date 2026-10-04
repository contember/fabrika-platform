# @fabrika/data-core

Runtime-neutral trusted data kernel, invocation capabilities, generated-runtime
bridge and deferred integration dispatcher. Import the public API from
`@fabrika/data-core`.

`validateDataDefinition(unknown)` parses the closed data-contract DTO and returns
a fresh `DataDefinition`. It rejects global ID collisions, non-lowercase UUIDs,
missing references, unsupported indexes/filters, hidden-field filters/order,
invalid read actions and inconsistent workflows or assignments. UUIDs are never
normalized: source revision identity is preserved. Display labels, including
labels resembling kernel fields, never become physical SQL names.

`tableName`, `columnName` and `relationName` accept only canonical UUIDs and map
them to `e_`, `f_` and `r_` followed by the UUID without hyphens.
`canonicalStorageId` exposes the validated UUID suffix.

`encodeScalarValue(scalar, nullable, value)` returns a SQL string, number or null.
`decodeScalarValue(scalar, nullable, unknown)` validates storage and returns a JSON
value. Codecs use these representations on both database backends:

| Scalar  | JSON representation                                             | SQL representation              |
| ------- | --------------------------------------------------------------- | ------------------------------- |
| text    | Unicode string, maximum Unicode code points                     | text                            |
| integer | bounded int32 number                                            | integer                         |
| boolean | boolean                                                         | integer 0 or 1                  |
| decimal | canonical signed decimal string with exactly the declared scale | safe integer scaled by 10^scale |
| time    | exact `YYYY-MM-DDTHH:mm:ss.sssZ`, valid calendar date           | text                            |
| enum    | declared string value                                           | text                            |
| json    | JSON value within depth/UTF-8 byte bounds                       | serialized JSON text            |

Decimals reject scientific notation, leading zeros and signed zero. Precision
bounds the scaled integer's digits. Postgres integer/BIGINT results may be
canonical base-10 strings; no floating-point decimal parsing occurs. SQL NULL
requires explicit nullable fields. Text rejects NUL and unpaired surrogates.
JSON depth counts containers, with the root container at depth one; encoded
bytes include JSON punctuation and escaping. Cycles, non-JSON values and malformed
storage fail with sanitized `DataModelError` codes.

Shared JSON validation preserves every own enumerable data key, including
`__proto__`, `constructor` and `prototype`, without changing object prototypes.
It retains validated JSON values by reference. Callers own subsequent mutation
and transport byte limits; scalar codecs enforce depth and bytes on the complete
validated content.

`planDataMigration(beforeOrNull, after)` validates both definitions and compares
stable IDs. Its `MigrationPlan` records source/target revisions and typed changes
classified `additive`, `rebuild` or `destructive`. Label changes are additive and
preserve physical names. Required additions and nullable-to-required changes
need backfill. Removal, incompatible scalar changes and reduced bounds require
a restore witness. Unique additions require rebuild/validation of existing data.
Flags describe requirements; they grant no migration authority or evidence of
backup/restore, compatibility or execution safety.

Many-to-many joins validate distinct required many-to-one endpoint references.
Join entities may carry additional scalar fields. SQL lowering enforces pair
uniqueness, endpoint authorization, join CRUD protection, incoming deletion rules
and workflow-state write protection. Implicit join deletion uses the same incoming
restrict/unlink rules as an explicit deletion. Hidden references return the same
refusal as absent rows.
Permissions remain application labels, not IAM grants; wildcard permissions and
`iam.admin` are rejected. Binding to an application's permission namespace is a
trusted integration concern.

## Trusted runtime composition

`compileDefinitionInstall()` produces a fresh, revision-specific SQL installation.
`SharedSqlDataEngine` executes predetermined atomic batches through the platform
SQL port. Domain writes, relation effects, optimistic versions, invocation fences,
quotas, receipts, audit and outbox reservations commit or roll back together. Both
SQLite/D1 and PostgreSQL use the same logical engine.

`DataService` issues hash-only, short-lived invocation capabilities after live IAM
authorization through `AuthorityPort`. It rechecks immutable binding, action and
authority generations on calls. `createDataHttp()` supplies the private capability
transport. Requests and responses retain the limits in `@fabrika/data-contract`.

`createTrustedFrontdoor()` consumes a verified proxy identity, authorizes the
selected action and forwards sanitized input plus an invocation capability to
the generated service. Generated code receives a data client, never database,
IAM or integration credentials. Session writes require an exact allowed Origin.
The public gate remains exclusively owned by the platform proxy.

`OutboxDispatcher` uses separately committed child authority with live IAM
inspection. Normal parent completion or expiry preserves that child authority;
cancellation, revocation and policy/revision changes block new authorization.
Exclusive send admissions do not expire or transfer automatically. Unknown HTTP
outcomes remain unknown and are never blindly resent. Cancellation is a logical
fence and does not prove termination of an already-authorized sender.

Operator compositions own SQL installation, cursor keys, private transport,
integration credentials and lifecycle scheduling. Initial SQL installation refuses
to adopt existing domain tables. Migration classification does not execute or
authorize evolution of an existing dataset.

```sh
bun run typecheck
bun test
# Include the real PostgreSQL witnesses when FABRIKA_TEST_POSTGRES_URL is set.
```
