# SwarmVM execution provider

Private package `@fabrika/provider-execution-swarmvm`, version `0.0.4`.
`createSwarmVmExecutionProvider({ database, config, client? })` returns an async
`ExecutionProviderModule<'swarmvm-execution', SwarmVmTarget>`. Its `runtime` implements the
generic execution contract: prepare, dispatch, inspect, readArtifact, renew, stop, forward, and inventory.
Checks produce durable `bun-server-js-v1` artifacts. Preview dispatch and forwarding return `denied`.
The product still needs a trusted preview provisioner and installation integration.

## Composition

Run `swarmVmExecutionMigrationPlan()` through the existing Postgres migration runner before
constructing the provider. It includes `0001-custody.sql` and additive `0002_execution_artifacts.sql`,
with bundle `execution-swarmvm`, ledger `execution_swarmvm_schema_migrations`, and lock `47201931`.
The original custody-only migration helpers remain available through `./migrations`.
The factory performs local validation and key import; preparation writes local SQL metadata only.

```ts
import { createSwarmVmExecutionProvider } from '@fabrika/provider-execution-swarmvm'

const module = await createSwarmVmExecutionProvider({ database, config })
const target = module.encodeTarget({
	poolBindingReference: config.poolBindingReference,
})
const handle = await module.runtime.prepare({ attempt, target })
await module.runtime.dispatch(handle, checkInput, access)
const observation = await module.runtime.inspect(handle, signal)
```

The composition root supplies the existing `SqlDatabase` port and an `ExecutionAccess` whose
`assertCurrent()` checks the live control claim. The optional client port has the accepted
SwarmClient's acquire, get, exec, renew, and delete methods. Default HTTP uses that client with
manual redirects, omitted credentials, a whole-request deadline, and 65,536-byte request/response limits.

`SwarmVmConfigInput` is strict:

| Field                                    | Contract                                                                            |
| ---------------------------------------- | ----------------------------------------------------------------------------------- |
| `installationId`, `poolBindingReference` | Lowercase UUIDs; static installation and private pool binding                       |
| `apiOrigin`                              | Canonical HTTP(S) origin of the private Swarm API                                   |
| `apiToken`                               | Private API credential; operator custody only                                       |
| `encryptionKey`                          | 32 bytes; imported as a non-extractable AES-GCM key                                 |
| `brokerPath`                             | Fixed canonical executable path below `/opt/fabrika/`                               |
| `brokerSha256`                           | SHA-256 of the compiled, operator-provisioned executable                            |
| `brokerProtocol`                         | `1`                                                                                 |
| `recipe`, `recipeDigest`                 | Operator-approved recipe and SHA-256 of its original `JSON.stringify(recipe)` bytes |
| `leaseTtlSeconds`                        | 60–3,600 seconds; default 600; never an admission expiry                            |

The approved recipe has format 1, a repository image pinned with `@sha256:`, network `none`,
UID contract `non-root`, memory `128m`/`256m`/`512m`, CPUs `0.5`/`1`/`2`, and 16–128 PIDs.
Its command is fixed:

```sh
bun test src/app.test.ts && bun build src/server.ts --target=bun --outfile=/out/server.js
```

Preserve the original recipe field order when computing its digest. Dispatch checks the hash of
the caller's original recipe JSON before parsing. The broker repeats this check for its protected
operator configuration. Equivalent recipes with different raw JSON identities are rejected.

## Broker installation contract

An operator must provision `broker/main.ts` as a compiled Bun executable at `brokerPath` and
hash that exact binary in CI. The executable, `/usr/bin/docker`, `/etc/fabrika/swarmvm-broker.json`,
and their parent directories must be root-owned, free of symlinks, and unwritable by group/others.
The broker runs as UID/GID 2023. It needs access to the operator's Docker socket through an
operator-controlled group. Generated code never receives that group or socket.

`/etc/fabrika/swarmvm-broker.json` contains these fields only:

```json
{
	"workRoot": "/work",
	"hostWorkRoot": "/operator/docker-visible/workspace",
	"dockerHost": "unix:///var/run/docker.sock",
	"recipe": {
		"image": "oven/bun@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4",
		"command": "bun test src/app.test.ts && bun build src/server.ts --target=bun --outfile=/out/server.js",
		"network": "none",
		"uidContract": "non-root",
		"memory": "256m",
		"cpus": "1",
		"pids": 64,
		"format": 1
	},
	"recipeDigest": "<SHA-256 of the original recipe JSON>"
}
```

`workRoot` must be a persistent-in-the-outer-VM, UID-2023-owned, mode-0700 tmpfs mount with
capacity at most 16 MiB. This bounds generated output files as well as source and protocol metadata.
`hostWorkRoot` must name the same workspace in the Docker daemon's mount namespace. The daemon
must be dedicated to the execution VM so deleting that VM also terminates its Docker workloads.
The approved nested image must already be loaded, and `docker image inspect` must report the exact
approved repository digest. Every create uses `--pull never`.

The broker and image environment allowlist is `PATH`, `HOME`, `HOSTNAME`,
`BUN_RUNTIME_TRANSPILER_CACHE_PATH`, and `BUN_INSTALL_BIN`. Platform API/admin tokens, DB,
IAM, S3, OAuth, and JWT credentials must be absent. Each Docker CLI child receives a fresh fixed
environment. Generated children receive a fresh PATH/HOME/cache environment inside the nested container.
The receipt attests the broker binary hash, image pin, UID, and absence of inherited platform credentials.
Missing provisioning, an unexpected environment, or failed attestation yields a bounded refusal.

Only the fixed broker path is executed through the outer Swarm API. The broker constructs fixed
Docker arguments and executes generated source only inside the nested container. Its flags enforce
network `none`, user `2023:2023`, read-only root/source, `--cap-drop ALL`, `no-new-privileges`,
memory and equal swap limits, CPU/PID limits, and a bounded `/tmp` tmpfs. The generated process sees
only `/app` source and `/out` output mounts. Output has a file-size limit and a bounded backing tmpfs.
The trusted nested PID 1 drains at most 65,536 bytes of generated stdout/stderr and terminates the
whole nested PID namespace on completion or timeout. Generated output never becomes protocol JSON.

Ship operator provisioning through a separately authorized CI deployment. `Dockerfile.witness`
is a local test fixture for these prerequisites.

## Protocol 1

Invocation is exactly `[brokerPath, base64(JSON metadata)]`. stdout contains one JSON receipt.
Successful receipts are strict and carry every immutable binding plus a digest of the exact request.
Refusals use literal `protocol: 1`, `error: "refused"`, a fixed stage enum, and exit 78.
Raw workload logs, leases, exception messages, and private configuration are never returned.

Every request binds `jobId`, `sourceId`, `inputHash`, `sourceDigest`, and `recipeDigest`.
Both IDs are the custody reference UUID. Begin binds a fixed ordered manifest for exactly
`src/app.ts`, `src/server.ts`, `src/app.test.ts`, and `.fabrika/intent/brief.md`.
Source must be canonical UTF-8, without NUL, and at most 256,000 total bytes. Check timeouts are
1–300 seconds. Artifact content is UTF-8, 1–1,000,000 bytes, with SHA-256 identity.

| Action      | Behavior                                                                                                                |
| ----------- | ----------------------------------------------------------------------------------------------------------------------- |
| `begin`     | Creates immutable local job metadata; repeating identical metadata is safe                                              |
| `putchunk`  | Writes one immutable `(fileIndex, chunkIndex)` fragment with its exact digest; identical repeats are safe               |
| `run`       | Irrevocably creates a local run marker before Docker mutation; repeats consult status and never launch another workload |
| `status`    | Reports positive closed completion only from the bound Docker workload's exited state and PID 0                         |
| `artifact`  | Reads a bounded regular, single-link, non-symlink file; serves at most 12,000 bytes at the requested offset             |
| `terminate` | Removes only the exact named, label-bound nested workload and positively lists its absence                              |

Chunks are at most 12,000 bytes before base64; the entire outer exec request remains under
65,536 bytes. Source fragments can contain arbitrary text without becoming shell arguments.
The provider validates each receipt's exact request identity, input/source IDs, broker hash, and image.
Artifacts are assembled and hashed again, then stored in SQL before closing execution or cleanup.

Fragment idempotency is independent of unsafe acquire/run transport uncertainty. The provider never
automatically retries HTTP mutations. A run marker without positive completion stays unknown;
an absent container or timeout does not turn it into a safe retry or cleanup confirmation.

## Custody and recovery

The public target payload is `{ poolBindingReference }`; the handle payload is `{ reference }`.
Credentials and owned external coordinates remain in provider-private custody. Dispatch freezes
the complete source/recipe input before any admission. Allocate, execute, renew, and cleanup all
use the durable installation/project lane across references and processes.

Sent/lost requests keep their active lane permanently. Clocks, lease TTLs, restarts, new references,
and higher fences cannot transfer the owner token or reopen admission. Acquire has no idempotency
key; losing its response never permits guessed leases or reacquisition. A live original execution
sender may use a positively attested `status` to finish the same immutable input. Restarted senders
cannot inherit that capability. Only the original paused sender can prove `not-sent`.

Stop first persists a tombstone. Any active project admission makes stop unknown. A late valid
allocation response records the private coordinates and encrypted lease, closes its own admission,
and permits cleanup without source execution. Cleanup has its own exclusive admission, terminates
the fixed nested job, and deletes the owned outer VM with `wait=true`. Confirmation needs HTTP 200
and a subsequent positive `container-not-found` GET. HTTP 202, aborts, lost responses, and unresolved
old requests remain unknown. No release without reset or clock-based reservation-loss inference occurs.

Artifact metadata binds reference, installation, revision, recipe, provider, input hash, digest, and
bytes. Content and metadata are checked on every read and survive confirmed stop. Inventory uses
only scoped SQL custody records, a validated cursor, and limits 1–100. Renew requires a live claim
and its own lane; completed checks return `not-required`. Check observations have health `null`.

## Verification

```sh
cpu-lease run -n 1 -- bun run typecheck
cpu-lease run -n 1 -- bunx --no-install tsc --noEmit -p broker/tsconfig.json
cpu-lease run -n 1 -- bun run test
cpu-lease run -n 1 -- bun broker/witness.ts
```

The Docker witness requires the exact preloaded fixture image and a local Docker daemon. It
compiles a local binary, builds with `--network=none --pull=false`, uses a bounded tmpfs workspace,
and removes its owned containers/volume/image. It never pulls an image or calls Swarm/cloud APIs.
Generated build contexts stay under ignored `broker/.work/` for inspection.

Unit witnesses count literal HTTP effects through SwarmClient and include a separate-process
allocation/stop race. They cover lost responses, aborts, false attestations, input drift, bounded
chunks, positive/nonzero completion, durable artifacts, corruption, renewal, and 200/202 deletion.
Existing Postgres custody witnesses require `FABRIKA_TEST_POSTGRES_URL`.
The local witness validates the nested broker boundary only. Swarm base hosting/network behavior,
operator broker deployment, new full-path cloud source execution, and preview provisioning remain
unverified in this unit. The earlier nine manual cloud lifecycle probes concern the accepted API
transport, not this new source execution path.
