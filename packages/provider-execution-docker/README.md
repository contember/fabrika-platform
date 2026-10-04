# Docker execution provider

Private Bun adapter for credential-free offline checks. `createDockerExecutionProvider({ database, config, processRunner? })` returns an
`ExecutionProviderModule<'docker-execution', DockerExecutionTarget>` from `@fabrika/provider-contract`. It has no dependency on the builder.

## Composition

- Inject an atomic `SqlDatabase`. Apply `dockerExecutionMigrationBundle()` before creating records. Its SQL uses the SQLite/Postgres common subset.
- On Postgres, use `dockerExecutionPostgresMigrationPlan()` with the platform-node migration runner and a single-connection migration pool. The stable
  ledger is `execution_docker_schema_migrations`; the bundle is `execution-docker`.
- Parse operator configuration with `dockerExecutionConfigSchema`. Supply `installationId`, `operatorPresetReference`, `dataRoot`, `hostDataRoot`,
  `dockerHost`, non-root `uid`/`gid`, and an approved `recipe` plus `recipeDigest`. Both references are lower-case UUIDs.
- Supply the original approved recipe object. Its digest is SHA-256 of its **original `JSON.stringify` output**, before schema parsing. Property order is
  part of this existing identity. Incoming recipes must match its fields and digest; incoming field order is irrelevant.
- `dockerHost` is a local Unix Docker socket. Preload the approved image, pinned with `@sha256:<64 lowercase hex characters>`. The adapter never pulls.
- `dataRoot` and `hostDataRoot` must map to the same operator-controlled filesystem tree as seen by the adapter and Docker daemon. They must be canonical
  absolute paths without symlink ancestors. The operator controls their parent directories. Docker can access only one reference's read-only source and
  writable output mounts.
- The process receives only configured `PATH` and `HOME`, defaulting to `/usr/bin:/bin` and `/var/empty`. It does not inherit the platform environment.

The target payload is exactly `{ operatorPresetReference }`. It must match the configured approved preset. The version-1 handle payload is exactly
`{ reference: UUID }`; installation, complete attempt identity, configuration identity, input binding, results, and admissions remain in private SQL tables.
`prepare` is local-only and idempotent by installation plus attempt ID. Changes to the attempt or approved configuration are rejected.

## Checks and isolation

Checks accept exactly `src/app.ts`, `src/server.ts`, `src/app.test.ts`, and `.fabrika/intent/brief.md`, once each. Each source is strict UTF-8, has no NUL, and
is at most 256,000 bytes. The adapter validates the attempt's 64-hex revision digest; the builder owner remains responsible for validating the full
revision digest, including the plan which is absent from `ExecutionInput`.

The full check input is immutably bound before filesystem staging or a Docker mutation. The approved command runs with network `none`, non-root UID/GID,
a read-only root filesystem, all capabilities dropped, `no-new-privileges`, recipe resource limits, bounded `/tmp`, and no Docker log driver. Only source
and output are mounted; no data allocation, Docker socket, platform credentials, or other host directory enters the container.

`stdout` and `stderr` drain independently with a 65,536-byte retention bound. Generated output and Docker stderr are never returned. Docker JSON is parsed
and schema-validated before use, including provider/installation/attempt labels and the deterministic container name. Inventory output overflow cannot
prove absence.

A successful check produces `/out/server.js`, a non-symlink, single-link regular file from 1 to 1,000,000 bytes. Metadata binds its actual digest, bytes,
revision digest, approved recipe digest, provider, and `bun-server-js-v1` format. `readArtifact` checks the stored metadata against the actual bytes again.
Artifacts remain available after confirmed stop; local custody files are retained for operator-managed retention.

## Durable admission and stop

`execution_docker_lanes`, `execution_docker_records`, and `execution_docker_admissions` are provider-private. Each installation/project lane has at most
one active execution or cleanup admission across every attempt reference, with a random owner token, mutation kind, and full input digest. Transactions
write the persistent lane row before the metadata row and admission guards, providing a Postgres lane lock and SQLite batch serialization. SQL also
enforces a unique active admission per lane. There is **no admission expiry**, timeout reclamation, fence takeover, or automatic orphan cleanup.

- Concurrent duplicate dispatches cannot send another Docker run.
- New attempts and higher fences cannot bypass an unresolved admission in the same project. Dispatch is refused with `capacity`, and cleanup stays
  `unknown`, without Docker calls. Different projects have independent lanes. Only an owner's positive completion or irrevocable not-sent proof releases
  an execution admission; cleanup requires positive termination proof.
- A transport failure, interrupted process, malformed response, lost completion response, or crash leaves the admission active indefinitely. `inspect`
  reports `unknown`; neither time nor container absence closes an execution admission.
- A normal named container exit, verified against its ownership labels and run exit code, permits its own sender to atomically persist the result and
  close the admission. This includes ordinary failed checks and positively exited checks with invalid artifacts.
- A sender blocked before its first invocation can close only its own admission as irrevocably `not-sent`, after a tombstone or access denial prevents
  sending. Access ownership and abort are checked again immediately before invocation.
- `stop` atomically tombstones the record. An active prior admission produces `unknown` without concurrent removal.
- After every prior admission is closed, `stop` admits exclusive cleanup. It removes only the owned deterministic name. Positive absence, or positive
  removal followed by positive absence, atomically persists termination and closes the cleanup admission. Ambiguous cleanup remains active indefinitely.
- `inventory` reads only the configured installation's records, including prepared, unresolved, and stopped records. Limits are 1–100 with a keyset cursor.
  It contains no external coordinates, environment, or process output.

`renew` returns `not-required` after handle and access validation. Preview dispatch and `forward` explicitly return `ExecutionContractError('denied')`.
Provisioner/trusted-data integration is required before preview or forwarding can be implemented.

## Verification

```sh
cpu-lease run -n 1 -- bun test packages/provider-execution-docker/tests/provider.test.ts packages/provider-execution-docker/tests/process.test.ts
cpu-lease run -n 1 -- bun run --filter @fabrika/provider-execution-docker typecheck
FABRIKA_DOCKER_OFFLINE_TESTS=1 cpu-lease run -n 1 -- bun test packages/provider-execution-docker/tests/docker.live.test.ts
```

The live test uses only the preloaded approved image on `unix:///var/run/docker.sock`, reads the requests starter source as test data, checks non-root,
network denial, read-only source/root, absent platform credentials, bounded tmpfs, artifact custody, and owned cleanup. It skips explicitly when disabled
or when the local daemon/image is absent. A skipped live test does not verify Docker execution. Its cleanup preserves custody if termination is unknown.
