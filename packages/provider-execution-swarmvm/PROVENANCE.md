# Swarm VM transport and custody

This private package contains an injected-fetch Swarm API client and a durable SQL custody store. It does not implement `ExecutionProvider` or a source broker.

## API evidence

The transport follows the official **Swarm orchestrator API**, OpenAPI 3.0.0, API version 1.0.0.
The supplied specification was read in full. Its SHA-256 was verified locally:

```text
39edb731a31a419f9dfa0e33008f29c3d6656e3c30763babb3a9babad31bbc6e
```

Load-bearing sections are acquire, specific-container exec, renew, release, stop, delete,
the lease header alternative, and the Container, Pool, Error, ErrorMeta, and ExecStreamLine schemas.

- The required Container fields include the service, stack, instance, network, version, lock, and dirty fields. Get/list omit leases; acquire must return one.
- Acquire has no upstream idempotency key. A lost response can leave a reservation. The client requires a nonzero TTL, at most 31,622,400 seconds.
- `Authorization: Bearer` carries only the operator's API token. `X-Swarm-Lease` carries only the lease. The client never sends an admin token or `force`.
- Refusals use HTTP 400 with `containerAction`. Machine reasons and retry flags are string arrays in `meta[].metadata`. Platform refusals can omit both.
- Unknown refusal reason strings are valid input but are discarded from diagnostics. Only known refusal enums are emitted. Unknown terminal reasons use the fixed `unknown` token. Upstream messages, meta error text, URLs, and exception causes are discarded.
- Release always requests `reset=true`. A failed reset retains the reservation upstream.
- Delete always requests `wait=true`. Only HTTP 200 confirms removal. HTTP 202 remains unknown, including an already-absent identifier.
- Exec is bounded NDJSON with strict base64. Normal exits, abnormal terminal reasons, and EOF without a complete newline-terminated terminal frame remain distinct.
- A terminal frame must be the last frame and the stream must close within the deadline. Truncated terminal frames remain unknown. Read failures, aborts, timeouts, invalid frames, and overflow throw a sanitized `SwarmError`; none proves the command did not run.
- Text output uses fatal UTF-8 decoding across the complete decoded byte stream. Binary output is an explicit option for artifact bytes.

The following **nine live probe checks were reported by the coordinating session before this unit**.
They were not repeated by this implementation:

| Check                      | Reported result                                                    |
| -------------------------- | ------------------------------------------------------------------ |
| Acquire                    | A container and lease were returned.                               |
| Inspection                 | Get/list did not disclose the lease.                               |
| Wrong lease                | HTTP 400, `containerAction`, `held-by-other`.                      |
| Exec                       | The runtime command ran as UID 2023.                               |
| Runtime facts              | Kernel 6.6, Docker 26.1.5.                                         |
| Runtime credentials        | No API/admin token was observed in the probed command environment. |
| Renew                      | The lease was renewed.                                             |
| Reset and reacquire        | Reset release produced fresh state on reacquire.                   |
| Delete and pool inspection | Removal completed and the pool no longer listed the container.     |

Both throwaway probe projects were reported deleted. These checks do not prove source-broker isolation,
network confinement, arbitrary offline workload enforcement, or production readiness.

## Local transport contract

Construct `SwarmClient` with a canonical HTTP(S) **origin**, an API token, and `fetch(url, RequestInit)`.
The origin must equal `URL.origin`; paths, userinfo, queries, fragments, and trailing slashes are rejected.
Pool scope is the configured origin. No API method accepts a pool, service, project, origin, or admin credential.
Container identifiers are encoded path segments, with URL dot segments rejected.

Requests use `redirect: 'manual'` and `credentials: 'omit'`. Fetch is called once; there is no retry or fallback.
Request bytes, actual response bytes, and NDJSON line bytes are bounded independently of Content-Length.
The default total body bound is 8 MiB; the default line bound is 256 KiB. Operators can lower these bounds
or increase them to the validated ceilings (64 MiB total, 1 MiB per line). The whole fetch and body read
deadline defaults to 600 seconds and cannot exceed it. Exec command timeouts are mandatory, 1–600 seconds.
Abort cancels body readers, including a body stalled after a terminal frame.

Fetch options are passed directly. Bun 1.3.14's Request constructor reports `credentials: 'include'`
even when constructed with `credentials: 'omit'`. The tests inspect the native fetch options directly.

## Custody data and lifecycle

The target payload is `{ poolBindingId }`; the future handle payload is `{ reference }` with a UUID.
Only the operator's statically configured binding ID is accepted. No remote coordinate or credential is a handle.
The store is fixed to one installation and pool binding.

`prepare({ attempt, target })` is local metadata work. It parses and durably binds the full
`ExecutionAttempt` and target. `bindInput(handle, input)` parses and binds the complete immutable
`ExecutionInput` before any mutation admission. SQL refuses admissions while the input is unbound.
This matches the existing contract's prepare/dispatch lifecycle. Preparation can also receive an
optional `input` to bind it in the same local call. Preview bytes are copied and stored as canonical
base64. SHA-256 of canonical JSON binds every input field and byte; a separate preparation hash binds
the attempt and target. Repeated preparation and input binding are idempotent only for the same body.
Changing a fence, holder, input, or binding does not replace a prepared or bound record.

References and admission IDs use the existing UUIDv7 utility. A unique installation/attempt mapping
durably selects one reference: concurrent and repeated preparation return the winner's reference and
require the same complete body hash. Timestamps are INTEGER Unix seconds; row decoders do not assume BIGINT is a number.

`execution_swarmvm_custody` retains:

- Reference, installation, project, attempt, and binding IDs.
- Validated JSON documents for the attempt and target, and the input once bound.
- Input/preparation hashes and preparation time.
- A monotonic tombstone, the active admission pointer, and the last closed admission pointer.
- A private remote container coordinate, ownership flag, encrypted lease, and termination record.

`execution_swarmvm_admissions` retains:

- Admission ID, custody reference, installation/project IDs, random owner token, and request digest.
- Kind: `allocate`, `execute`, `renew`, or `cleanup`.
- State: `active` or `closed`; outcome: null, `completed`, or `not-sent`.
- Created and closed timestamps.

`execution_swarmvm_lanes` retains one row per installation/project, an active admission pointer, and
the last closed admission pointer. Lane rows have no expiry or automatic deletion.

Both row documents and stored JSON are parsed at read boundaries. Read/inventory also verify the hashes.
Inventory and admission history omit lease ciphertext, lease plaintext, and owner tokens. The API token,
admin token, and request authentication JWT are not store arguments and are never persisted by this package.

The operator must inject a stable AES-GCM CryptoKey with encrypt/decrypt usages. Each lease uses a new
96-bit random IV and authenticated additional data binding installation, pool binding, and reference.
Losing the key does not reopen admission; reading the private lease fails closed.

### Admission protocol

1. Prepare metadata and bind the complete immutable input locally. The input/hash remain null until bound.
2. Compute the concrete mutation request digest and call `admit`.
3. Call `markSent` synchronously before handing a request to the transport.
4. After a positive validated response, close the matching admission using `completeAllocation`,
   `complete`, or `completeCleanup`. Allocation stores the coordinate and encrypted lease atomically
   with admission closure. Cleanup accepts only externally proven `deleted`, `released-reset`, or `stopped`.
5. If no request was handed to transport, only the original store instance can call `closeNotSent`.
   This irrevocably revokes its local send capability before awaiting SQL.

Every admission, tombstone, and closure first updates the same durable installation/project lane
row to acquire its SQL write lock, then updates custody. Predefined atomic batches, guarded SQL
updates, and partial unique indexes allow only one active admission per project lane and per
reference across processes. A new attempt, reference, binding, higher fence, restart, or clock change
cannot bypass an unresolved admission in the same installation/project. Other projects and
installations use independent lanes. Cleanup uses the same lane and cannot bypass another reference.
Closure requires the matching admission ID, owner token, installation, reference, kind, and request digest.
It also requires the matching project lane and closes the custody, admission, and lane atomically.
An inventory/history read grants no closure authority. No interactive transaction callback is required from the SQL port.

**Unknown stays unknown.** A network error, lost response, paused sender, or process crash leaves the
active record in SQL indefinitely. Restarts, clocks, lease TTLs, fence changes, and cleanup refusals
cannot reclaim or close it. There is no expiry, retention deletion, or automatic recovery API.
The neutral orchestration core must still serialize and authorize related attempts. The store's
durable project lane independently enforces admission exclusion as a second layer; it does not
depend on the core behaving correctly and does not impose one global lane on unrelated projects.

`tombstone` returns whether a project-lane admission was active at the atomic update, including
admissions on another reference. Tombstoned records deny
new allocate/execute/renew admissions permanently. Cleanup is admitted only when there is no active
admission and a private owned coordinate and encrypted lease are known. A late successful allocation
retains its resource and lease after a tombstone, closes only its own admission, and permits subsequent cleanup.
It never enables execute. Failed or unconfirmed cleanup leaves its admission active.

`stopped` confirms only a tombstoned record with every admission in its project lane closed and a known termination
record. Prepared-only custody can record `never-allocated` atomically. If an active allocation is
closed as not-sent after a tombstone, calling `tombstone` again records this local no-resource proof.
Positive release/delete cleanup drops lease authority; positive stop retains ownership for further cleanup.

### Error boundaries

Every public SQL custody operation catches synchronous and asynchronous boundary failures and
returns a fresh `CustodyError`. Raw database exceptions become `storage-fault` with `outcome: 'unknown'`.
They never trigger closure, reclaim, or a retry. Failed atomic completion transactions retain their
active admission and lane. Known custody categories are preserved only after bounded enum validation
inside protected property access. Original messages, stacks, causes, getters, and extra fields are not copied.

Transport failures likewise become fresh `SwarmError` instances. Categories are closed enums, status
is null or a validated HTTP status, refusal reasons are known bounded enum strings, and retry flags
are booleans. Diagnostics carry at most 32 reasons and 32 retry flags. Invalid categories, malformed
fields, oversized source arrays, or throwing getters fall back to the fixed `transport` category.
Unknown/synthetic refusal reasons are discarded. No incoming error object is rethrown unchanged.

## Migrations and verification

`swarmVmMigrationBundle()` exposes the stable `execution-swarmvm/0001-custody.sql` bundle.
`swarmVmMigrationPlan()` exposes ledger `execution_swarmvm_schema_migrations` and advisory lock 47201931.
The additive DDL uses the SQLite/Postgres common subset. The composition root must run the bundle
through its migration flow before constructing the store. The package does not run migrations implicitly.

The test-only Bun SQLite adapter implements the existing SQL port without importing another private package.
Tests cover shared-store races, separate-process project admission across references, restart retention,
new-attempt/fence exclusion, unrelated-project progress, owner mismatches, late allocation after stop,
reset cleanup, encrypted leases, immutable preparation, bounded transport failures, contaminated error
objects/getters, every SQL custody operation's failure boundary, and transaction rollback after closure writes.
Postgres migration/admission behavior and a real fetch implementation are not integration-tested here.
No cloud call, dependency installation, commit, or change outside this package was made by this unit.
