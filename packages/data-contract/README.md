# @fabrika/data-contract

Runtime-neutral, strict Zod v4 schemas and inferred DTOs for the version-1
trusted data API. Import the public API from `@fabrika/data-contract`.

Parse definitions with `dataDefinitionSchema`, calls with `dataRequestSchema`,
results with `dataResultSchema`, and public faults with `dataFaultSchema`.
Discriminated unions use `type`; results contain either a query `page` or a
mutation `receipt` (including transitions). A capability is the canonical
unpadded base64url encoding of 32 bytes. Shape validation does not authenticate it.

The schemas reject unknown properties, duplicate local IDs/selections, unsupported
variants, invalid scalar bounds, invalid relation deletion/join shapes, and
queries/results beyond two relation edges. Query pages default to 25 rows.
Queries allow at most 64 nodes and 128 selected fields across the entire tree.
Definitions allow 64 entities, 128 fields per entity, 128 relations, 128 actions,
and 128 transitions in total. `DATA_LIMITS` publishes the remaining bounds.

The root query page contains `{ rows, count, next }`. Each relation on each parent
row contains flat `{ relationId, direction, rows, count, next }` at both supported
relation edges. Counts and cursors are explicitly required and nullable; each
page contains at most 100 rows. A relation page's count and next cursor belong to
that parent and relation, independently of root and sibling pagination.

Queries may include `byIds`, a unique array of 1–100 row UUIDs, at the root or
either relation edge. Omission stays absent without a default. Root
`byIds: [parentId]` can narrow a relation continuation request to its parent;
nested `byIds` selects target rows. ID selection only narrows reads and must be
intersected with every existing filter and authorization ceiling. A row ID is
not permission to read it.

The core must issue and verify signed relation cursors bound to the local query
definition and parent chain, and apply the same authorization restrictions to
relation rows and counts. Local cursor identity must preserve the child node's
predicates, ordering, projection, and target selection; narrowing root `byIds`
to the signed parent does not replace those restrictions or widen authority.
Schema validation checks only shape and bounds; it does not verify cursor
signatures, parent binding, or authorization. Those core guarantees remain
implementation requirements.

Mutations and transitions may include `effects`, a readonly array of 1–32
`OutboxEffect` objects shaped as `{ integrationId, payload }`. Each payload is a
losslessly validated JSON object. Integration IDs refer to trusted operator
integration policy; effect envelopes accept no URL, target, headers, credentials,
actor, authority, caller digest, or separate idempotency key. Multiple effects may
use the same integration. The enclosing command's idempotency key covers them.

An effect-only call uses `mutate` with `steps: []` and nonempty `effects`.
Mutations with neither steps nor effects are rejected. Omitted effects stay
absent; present empty arrays are rejected. Queries never accept effects.
Receipts can contain `changes: []` and committed `outboxIds`.

The core owns integration/action authorization, live IAM checks, reservation,
kernel-generated event IDs and payload digests, and committing effects, dispatch
authority, domain changes, and receipts in one guarded SQL batch. DTO parsing
does not establish permission, atomicity, or dispatch authority. Transport
request-byte limits also apply to effect payloads.

Transport owners must enforce actual UTF-8 request/response sizes before parsing
or sending, and reject non-JSON/cyclic JavaScript values at their transport
boundary. These schemas validate decoded JSON shapes; they do not measure encoded
bytes or enforce runtime invocation, statement, or affected-row budgets.

The core owns foreign references and global ID collisions, scalar value typing,
workflow state/input consistency, protected fields, supported filter combinations
(including JSON filter refusal), policy intersection, live authority, cursor
integrity, SQL lowering, atomicity, and storage identity. Names are display labels,
never SQL identifiers. A parsed permission or policy DTO grants no authority.
Public faults must use generic messages without credentials, row values, or raw
exception details; bounded string validation alone cannot establish redaction.

Operator policy/integration, invocation/outbox authority, service, and migration
DTOs are intentionally pending their owning units' frozen contracts.

```sh
bun run typecheck
bun test
```
