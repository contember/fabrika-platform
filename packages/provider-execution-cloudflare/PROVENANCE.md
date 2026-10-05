# Offline execution provenance

## Native Worker artifact preparation

The private `prepareWorkerBuild` operation is separate from CHECK. The original
CHECK command, recipe digest and `bun-server-js-v1` output contract are unchanged.
Migration `0002-worker-artifacts.sql` records original CHECK inputs, immutable
build requests and output references before dispatch, exclusive nonexpiring
build ownership, completed output receipts, and tagged compiler approval custody.
Build and CHECK admissions share the project lane. Lost responses grant no resend.

`scripts/build-catalog.ts` bundles the installed 0.0.4 trusted data/auth/Cloudflare
workspace kernels, generated bridge, proxy and deny-only bootstrap with Bun
1.3.14's browser target. `cloudflare:workers` remains external. The image contains
that fixed operator catalog; runtime requests supply checked model source and
validated compiler constants, not trusted executable files, commands, dependency
URLs or package-install instructions. No dependency is installed inside the image
or at runtime. Generated imports are restricted to the two checked source modules.

The fixed trusted wrapper reads the uploader-owned installed identity from
`FABRIKA_CANDIDATE_IDENTITY_JSON`, checks the complete probe body before IAM calls,
and uses separate exact-target inspection and health-source credentials. The
only enrollment inspection binding is `IAM_DATA_ENROLLMENT_INSPECTION`, targeting
the `IamDataAuthorityInspection` entrypoint and `IamDataAuthorityInspectionRpc`.
It exposes only `inspectEnrollment`, with no enrollment mutation or binding alias.
`FABRIKA_DATA_INSPECTION_ID`, `FABRIKA_DATA_INSPECTION_KEY`, and
`FABRIKA_PROBE_SOURCE_KEY` remain independently provisioned credentials. The
physical D1 ID comes from `FABRIKA_DATABASE_ID`; the kernel and IAM use the
registration's logical dataset ID. Generated execution receives only DATA and
version metadata, never database or IAM/provider credentials.

The tested local image was inspected with `docker image inspect`:

- Local OCI ID: `sha256:8a9092c1287ae88998c433b30aad9c024b4f54143c97ebb42c0a7d5f7801e059`.
- Compiled broker SHA-256: `427b88963c1b0c90e7193ba1aa88d098dd017b4d207b71cf64f33fe6a9137955`.
- Fixed Worker catalog SHA-256: `62360fd52f092b96ef2ce4aca2874e1548004b8ef4f2d38b85a81d5d75308293`.
- Entrypoint: `/usr/local/bin/bun /broker/main.js`; user: `root`.
- Image environment: PATH, `BUN_RUNTIME_TRANSPILER_CACHE_PATH=0`, and
  `BUN_INSTALL_BIN=/usr/local/bin`; no application/provider credentials.

This image was rebuilt after the Zerops proxy-artifact route source freeze. The
shared compiler/runtime sources were checked before and after the build:

| Source                                     | SHA-256                                                            |
| ------------------------------------------ | ------------------------------------------------------------------ |
| `src/templates/trusted-runtime.ts`         | `b9528b07b68846b4e80843c46b47605fdb058df2ccc0a83c551cfe61ece7aae3` |
| `src/templates/trusted-candidate-probe.ts` | `e7e36645fff5d82d3f6655ff0130ace19352fe2aaf4cbc310a3d1bb6ee1043ad` |
| `src/trusted-compiler.ts`                  | `e8b95bbabe4111fbb69bd5cbd18a5e59300c17d4ccd3c2ca2c7e3323599c795d` |
| `src/hosted-compiler.ts`                   | `15e9de43c1b0a135c1d3514dda661e210dafc162f8f39fb06478b3599530b5b7` |

Paths in this table are relative to `packages/builder-hosted-spike`. The new
Zerops binding/configuration and Bun dispatcher emit through provider-specific
branches. Regeneration and a recursive byte comparison against the prior catalog
confirmed that the broker and all four Cloudflare catalog modules are unchanged.
The former `2f8d2068…` OCI is unavailable locally and remains historical evidence;
the OCI above is the newly built, available and inspected image. A local tag retains
the image, but tests use its immutable inspected ID. These local OCI identities do
not predict the ID of a future CI build.

The real Docker fixtures build all four modules, deny host/trusted imports in
model source, and exercise the emitted trusted/Data/generated probe against real
SQLite and IAM repositories, enrollment inspection, JWT minting/verification and
invocation-scoped Data RPC. Wrong credentials and a changed installed identity
refuse before inspection; live reader revocation refuses subsequent health.
The emitted runtime fixture uses the actual Control revision provisioner and SQL
custody to enroll exact reader targets through IAM's mutation authority. Operator
reader policy contains no future dataset/revision/action IDs: reciprocal reader
and provisioner registrations authorize the derived immutable target. Runtime
reads use the actual narrow native `IamDataAuthorityInspection` entrypoint.
Separate custody tests cover altered CHECK source, lost responses and completed
receipt recovery without another dispatch. Compiler tests cover separate CHECK
blob custody, immutable approvals, withdrawal and merged-source publication pins.
When an immutable test image is supplied, factory tests also persist real
Docker-emitted modules using the inspected image's broker/catalog receipts, and
reject changed CHECK blob bytes before artifact dispatch.

This OCI ID is local evidence, not a published registry digest. Builds and Docker
fixtures ran under CPU leases with the cached base and `--network=none`; no image
was published and no live Cloudflare Container or D1 service was exercised.

## Inputs and identities

- Generic contract: `packages/provider-contract/src/execution.ts`.
- Native SQL seam: `packages/platform/src/sql.ts`. Production uses its structural
  D1 surface directly; the SQLite adapter exists exclusively under `tests/`.
- Installed native SDK: `@cloudflare/containers` 0.0.30, inspected at
  `dist/lib/container.d.ts`, `dist/types/index.d.ts` and `dist/lib/container.js`.
  Confirmed signatures: `startAndWaitForPorts`, `getState`, `containerFetch`,
  `destroy`; confirmed startup settings: `envVars`, `enableInternet`.
  SDK port readiness sets state to `healthy`; `destroy` awaits native destruction.
  Startup also supplies an explicit 30-second abort signal: SDK 0.0.30's port
  timeout calculation can otherwise interpret the millisecond value as retries.
- Original recipe: `packages/builder-hosted-spike/src/persistence/contracts.ts`.
  Base image: `oven/bun@sha256:5acc90a93e91ff07bf72aa90a7c9f0fa189765aec90b47bdbf2152d2196383c0`.
  This exact cached image reports **Bun 1.3.14**, not 1.3.12. Neither the image pin
  nor the raw JSON recipe digest has been rewritten.
- Compiler: local Bun 1.3.14. The broker bundles the installed approved workspace
  dependencies outside the image; the Dockerfile installs and downloads nothing.
  `scripts/build-broker.ts` writes the bundle and SHA-256 under ignored `docker/dist/`.
  The broker reports the SHA-256 of its own immutable compiled file at runtime.

## Process boundary verified against the image

The user approved Bun's standard-library `node:child_process.spawn` API, with no
external Node host or dependency. A direct probe showed its `uid`/`gid` options
are ignored in Bun 1.3.14. The same image's POSIX `process.setgroups`, `setgid`, and
`setuid` APIs work. The trusted bootstrap clears groups, drops UID/GID, checks every
existing thread identity, and sends the root broker a private FD receipt before
starting the fixed recipe. Generated code cannot run if those checks fail.

The fixed shell launcher lowers Linux `RLIMIT_NPROC` soft and hard ceilings to 64.
The real fixture verifies `/proc/self/limits` and refusal to raise the hard ceiling.
Source and broker permissions, synchronous/asynchronous read refusal, refusal to
regain UID 0, credential exclusion, loopback mutation refusal, process-group cleanup,
escaped detached descendant cleanup, timeout and stdio overflow are checked using
the actual prebuilt image. Generated stdout/stderr never become a platform response.

## Acceptance limits

SQLite is real local SQLite, not a live D1 binding. SDK destruction, R2 persistence,
DO storage and RPC fault behavior are verified through ports/mocked native base classes.
The Docker network test proves only local `--network=none` behavior. Native
Cloudflare egress, resource limits, process namespace layout, root privileges and
full lifecycle need native acceptance through the future infrastructure pipeline.

No immutable registry broker image, production resource graph, preview placement,
trusted-data integration or hosted product acceptance is claimed. The future
composition must pin the published broker image independently of the unchanged
recipe base image, record its compiled source digest, and enforce the declared
native CPU/memory/disk/instance ceilings. No cloud resource was provisioned and
no image was published. Native SDK has no read-only root-filesystem switch.

## Local checks

The P1/P2 repair uses the actual installed SDK, with only native Cloudflare base
classes and `ctx.container`/storage ports mocked. A control probe demonstrates
that SDK 0.0.30's ordinary `startContainerIfNotRunning` helper can inject env,
entrypoint and internet settings on a raw SDK object. None of that SDK prototype
is present on the exported facade. The equivalent unauthenticated probes record
no native startup, signal, destruction or scheduling override. Valid-key malformed
execution/cleanup DTOs also reject before application custody or SDK effects.

The completion-handoff regression pauses DO persistence immediately after D1
closes the execution admission, admits cleanup, and verifies that authenticated
cleanup waits, retains its exact durable owner, then destroys once and confirms.
Native SDK startup/broker pauses and unresolved expiry continue to retain
non-expiring execution admission instead of treating time or status as closure.

Composition is supported by the SDK constructor's use of the supplied native
`ctx.container`; it does not require the exported facade to inherit the SDK.
Cloudflare documents both direct native DurableObject container ownership and
SDK inheritance at <https://developers.cloudflare.com/containers/concepts/architecture/>.
The alarm bridge is a system handler, not another RPC method: `alarm` is disallowed
over Worker/DO RPC according to
<https://developers.cloudflare.com/workers/runtime-apis/rpc/reserved-methods/>.

- Strict package typecheck: passed.
- Package tests with the explicit local broker image under a two-vCPU lease:
  **40 passed, 0 failed**, including all six real Docker broker tests, nine
  Worker/facade tests using the real SDK, and the separate-process SQLite lane test.
  The nine facade tests also passed in a targeted run before the complete suite.
- Broker compilation and image build: passed under a two-vCPU lease, using the
  preloaded pinned base with `docker build --network=none --pull=false`.
- Package-scoped dprint format/check and Biome lint: passed.
- Final tested compiled broker SHA-256:
  `72cccf021925c905c653d3ba98ae34ea2059b52affb926c2927942a3e546b532`.
- Final tested local image ID:
  `sha256:e3598200c65675cb9d57e37a93af473ca12c3c38e15e54c67e7666ded89dcb5a`.
- Fixture containers were removed; the local test image and ignored compiled
  bundle remain available for repeat offline checks.

The P1/P2 repair does not change the broker or its image. It replaces the exported
DO's SDK inheritance with private composition, adds serialized execution/cleanup
handoff, and restricts internal expiry to proven-closed custody. No error string,
HTTP status, elapsed time or public busy response is used as zero-effect proof.

The image ID is a local OCI image identity, not a registry manifest digest suitable
for production deployment configuration. Early version-attestation and fixture
failures were corrected and the complete package suite rerun against this image.
