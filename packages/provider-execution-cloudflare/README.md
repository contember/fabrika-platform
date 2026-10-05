# Cloudflare offline execution adapter

Private Cloudflare-native implementation of the open `ExecutionProvider` contract.
The deployment provider is an independent static choice. Runtime custody uses D1,
artifact storage uses R2, and the isolated executor uses its own Container Durable
Object. The Worker exposes private authenticated RPC and returns HTTP 404.

## Verification scope

The adapter, native Worker/DO composition, custody migration, fixed broker and
Dockerfile are implemented. Offline tests use real SQLite, fake SDK/R2/DO storage
ports and a locally built broker image from the preloaded immutable base. No
Cloudflare resource has been provisioned, published or deployed. Native Cloudflare
egress, resource enforcement and lifecycle behavior still require native acceptance.

The exact approved base digest reports **Bun 1.3.14**, despite its earlier 1.3.12
description. The image pin and original recipe JSON digest remain unchanged.

## API

### Private native Worker preparation

Apply both `0001-custody.sql` and `0002-worker-artifacts.sql`. The latter also
retains CHECK's original bounded input so preparation can verify exact successful
source custody instead of reconstructing its timeout or changing its recipe.

`createPrivateWorkerBuildClient` in `src/artifact-protocol.ts` calls the private
Worker methods `readCheckedSource`, `prepareWorkerBuild` and `inspectWorkerBuild`.
All authenticate the installation's execution key before reading custody. Build
requests contain only checked model files, compiler constants and immutable receipt
pins. The Container builds the operator-owned catalog with a fixed browser target;
it accepts no command, artifact URL or runtime dependency download.

Trusted candidate probes bind `IAM_DATA_ENROLLMENT_INSPECTION` to the narrow
`IamDataAuthorityInspection` entrypoint. Its `IamDataAuthorityInspectionRpc`
contract exposes only `inspectEnrollment`. Independent inspection credentials
remain `FABRIKA_DATA_INSPECTION_ID` and `FABRIKA_DATA_INSPECTION_KEY`; the health
source credential remains `FABRIKA_PROBE_SOURCE_KEY`. Enrollment mutations are
not available through this runtime service binding.

Candidate trusted/generated Worker names and the physical D1 name use the
immutable build reference's operation UUID. The fixed builder derives the probe's
compiled operation pin from that reference; no separate operation is accepted in
the request. The wrapper compares the installed identity's operation and resource
names to that pin. Source revision, logical dataset and IAM/model identities remain
their original values. Proxy and router names stay stable across operations.

Set `EXECUTION_CONFIG.catalogDigest` to the compiled catalog digest in addition to
the broker image/source pins. `bun run build:broker` builds both the fixed catalog
and the broker into the offline Docker context. CHECK and build instances are
separate, but admissions share the installation/project lane. An unresolved build
owns its lane indefinitely; inspection can observe durable completion after a lost
response and cannot authorize another send.

The hosted compiler factory lives in
`packages/builder-hosted-spike/src/cloudflare-artifact-compiler.ts`. It uses separate
Builder CHECK blobs and execution artifact storage, copies a verified CHECK witness
into native artifact custody, and records immutable Worker references. Preview and
published-source approvals are tagged separately. Published approval requires an
actual admitted Control run and exact observed merged source.

### CHECK execution

```ts
const execution = await createCloudflareExecutionProvider({
	database, // native D1Database structurally satisfies SqlDatabase
	config, // strict operator preset; immutable image identities and recipe
	containers, // private execute/terminate port, composed by worker.ts
	artifacts, // native R2 BlobStore adapter, composed by worker.ts
})

const handle = await execution.runtime.prepare({
	attempt,
	target: execution.encodeTarget({ operatorPresetReference }),
})
```

The factory is asynchronous because recipe/input/config identities use Worker
Web Crypto. Each public handle contains only `{ reference: UUID }` in the standard
versioned envelope. `prepare` writes only D1 metadata. It never resolves or starts a
DO. Dispatch validates four exact source paths and the immutable recipe before a
D1 transaction admits one sender per installation/project lane. Inputs and JSON
broker bodies are limited to 256,000 bytes. Artifacts are limited to 1,000,000 bytes.

Admission cannot expire. Higher fences, clocks, repeated dispatch and other
attempts cannot replace an unresolved sender. The DO records its original owner
before SDK startup. Positive trusted terminal receipts close that owner's D1
admission after artifact persistence. A lost Worker RPC response can still leave
the DO's durable completion visible through `inspect`. If a broker receipt is
missing or invalid, only that original recorded executor may substitute an awaited
positive SDK whole-instance `destroy()` result for workload closure. Failure to
prove destruction, or a DO crash without closure, leaves the lane unknown.

Stop first writes a monotonic tombstone. It cannot admit independent cleanup while
an execution sender remains admitted. A late healthy startup after tombstoning
does not send generated code; the original controller closes and admits exclusive
cleanup. The same applies to a late terminal receipt. Termination requires an
awaited positive SDK `destroy()` return and closure of that cleanup owner.
`getState()` absence, sleep expiry and child timeout are not termination proof.

Inventory pages only local D1 records for the configured installation, with a
UUID cursor and limit 1–100. Preview dispatch and forwarding are explicitly denied.

## Native composition

Export `CloudflareExecutionWorker` and `ExecutionContainer` from `src/worker.ts`.
Each Worker RPC verifies `FABRIKA_EXECUTION_KEY` before provider composition. DO
execute/terminate methods independently verify the same key. The key must be an
operator-generated secret with at least 32 characters. It never enters a handle,
broker body, container environment or R2 artifact. The exported DO extends native
`DurableObject`, not the SDK class. It holds the real SDK runtime in a JavaScript
private field, so ordinary SDK helpers, schedules and lifecycle hooks are absent
from its RPC surface, including future SDK additions. Its execution and termination
RPC methods authenticate and strictly parse their DTOs before entering a private
serialized handoff. Cleanup admitted during completion waits until the execution
controller finishes; it cannot be rejected as busy and strand its durable owner.

The facade forwards native `alarm` events to the private SDK. Cloudflare reserves
this method and disallows calling it over Worker/DO RPC. Monitor callbacks and
container networking remain internal. Inactivity expiry can admit cleanup only
for a durably completed workload with no active admission, then requires positive
SDK destruction. It cannot kill or close unresolved execution based on a clock.

Bindings:

- `EXECUTION_DB`: dedicated D1 custody database.
- `EXECUTION_ARTIFACTS`: dedicated R2 artifact bucket.
- `EXECUTION_CONTAINERS`: dedicated SQLite Container DO namespace.
- `EXECUTION_CONFIG`: strict operator JSON preset.
- `FABRIKA_EXECUTION_KEY`: private execution-caller secret.

The configuration pins the base recipe image separately from the immutable broker
image and broker source digest. The preset declares native outer CPU, memory,
disk and instance ceilings. A future infrastructure composition must enforce
those ceilings and bind the Container class to **that exact broker image digest**.
This package does not provision infrastructure or assert that this declaration is
an already deployed resource limit. The fixed child launcher lowers both the soft
and hard Linux per-UID process/thread limit to the recipe's 64 ceiling before
executing generated source; it cannot be raised by generated code.

Native startup passes `envVars: {}` and `enableInternet: false`. There are no
deployment runner, control, IAM, database or bucket bindings inside the container.
The DO itself owns trusted D1/R2 access; none is injected into generated code.
The SDK has no root-filesystem read-only option. The broker and source directories
are root-owned; source files have mode 0444 and the broker lives under a root-only
directory. UID 2023 can write `/out`. Artifact collection accepts one regular,
non-symlink, non-hardlinked `server.js`, bounded to 1 MB, then retains a root-memory
snapshot. This is a permission boundary, not a native read-only filesystem flag.

## Fixed broker

The image contains a compiled platform-owned broker and no package installer,
coding model, deployment runner, Docker socket, host mount or platform credential.
The root process accepts one immutable JSON job and returns 404 for unrelated
HTTP paths. Changed or repeated mutation input is rejected; an exact duplicate
receives the same terminal response. Generated code cannot submit another job
through loopback while its original job is executing.

The launcher uses the approved `node:child_process.spawn` API with detached group
and UID/GID options. Bun 1.3.14 ignores the UID/GID spawn options, so a fixed trusted
bootstrap explicitly clears supplementary groups and drops UID/GID through the
working POSIX `process.setgroups/setgid/setuid` APIs. It verifies all existing
thread identities and sends a private FD receipt before executing the recipe.
That FD closes before generated code starts. The image removes setuid/setgid file
bits. Parent environment values are restricted to fixed image/container metadata,
then cleared; the child receives only fixed non-secret runtime settings.

Stdout/stderr are independently drained and discarded with a combined 64 KiB cap.
Timeout and stdio overflow abort execution and are distinct from normal test
failure. Every exit triggers process-group SIGKILL and a UID/PID-namespace sweep
for escaped detached descendants. A stable kernel PID-generation check guards
the final absence scan against concurrent forks. Zombies are already incapable
of execution. An unconfirmed scan returns no terminal workload receipt; the DO's
original owner then needs positive whole-container destruction to close admission.

Apply `migrations/0001-custody.sql` through D1's native migration ledger. This
package contains no PostgreSQL driver, external Docker host, service-account
custody or deployment credentials.

## Checks

From this package after normal workspace dependency linking:

```sh
cpu-lease run -n 2 -- bun run typecheck
cpu-lease run -n 2 -- bun test tests
cpu-lease run -n 2 -- bun run build:broker
cpu-lease run -n 2 -- docker build --network=none --pull=false --tag fabrika-execution-cloudflare-offline-test:local docker
FABRIKA_TEST_CLOUDFLARE_BROKER_IMAGE=$(docker image inspect --format '{{.Id}}' fabrika-execution-cloudflare-offline-test:local) \
  cpu-lease run -n 2 -- bun test tests
```

Run dprint and Biome against `packages/provider-execution-cloudflare` from the
repository root. The broker fixture requires an explicit immutable local image ID;
otherwise its six tests skip. Tests never install dependencies, build/download an
image or contact a cloud. Docker fixtures use `--pull=never`, `--network=none`, CPU,
memory and process limits, with no published port or host mount. Their network
result is evidence about local Docker, not native Cloudflare egress certification.
