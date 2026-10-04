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
