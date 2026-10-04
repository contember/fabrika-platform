# Offline execution provenance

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
