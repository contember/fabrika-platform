---
id: 0097
title: An application calls a private service container that the platform owns
status: accepted
date: 2026-12-10
---

# 0097: An application calls a private service container that the platform owns

## Context

Some applications need work that does not fit a handler: a CPU-bound solver, a library that exists only for Python or
another runtime, a long numeric job. The request that started this (`contember/fabrika-platform` issue 696) is an
authenticated application that sends a calculation to a stateless OR-Tools solver. The service must stay private: the
application's proxy Worker stays the only public entry point
([ADR-0022](0022-the-proxy-is-the-only-enforcement-point.md)).

On Cloudflare nothing allows it today:

- **The bounds.** `assertGeneratedEntry` (`packages/provider-cloudflare/src/bounds.ts`) refuses `containers` and any
  Durable Object binding except `FABRIKA_APPLICATION`, because the generated entry exports only `FabrikaApplication`.
  `assertGeneratedConfigs` refuses a second application Worker.
- **The isolated build.** It refuses a container
  ([ADR-0086](0086-a-cloudflare-deploy-builds-without-credentials-and-deploys-without-repository-code.md)). The runner
  is itself a Cloudflare Container with no Docker engine, so it cannot build an image from the checkout.
- **Reach from code.** No adapter reaches a container from a handler. A handler receives the application's own
  bindings (`captureEnvironment`). It never receives a framework-owned one: IAM, the SPA assets, the version metadata,
  or a `FABRIKA_*` name. The framework's bindings reach code only through the framework's own adapters, as
  `FABRIKA_CONNECT_*` reaches it through `ctx.connect`.

The Cloudflare behaviour this decision rests on was probed live on 2026-12-10 and is recorded in
[`cloudflare-platform.md`](../reference/cloudflare-platform.md#containers). In short:

- A container is reachable only through its class.
- An image pinned by digest deploys without Docker.
- With the internet off, only intercepted hosts leave the container. The intercept matches HTTPS by server name, while
  its handler sees the `Host` the container sent.
- wrangler refuses a container name held by another namespace, but only after uploading the Worker.
- Another Worker can bind the class by `script_name`.
- A container application outlives a removed entry and a deleted Worker.
- At capacity, a start fails silently.
- A cold start takes several seconds on a node without the image.

The forces:

- **The proxy stays the only enforcement point.**
- **Ownership.** An application deploy adopts no resource its installation does not own
  (`src/resource-ownership.ts`) and binds no other installation's Worker by name (`src/foreign-references.ts`). A name
  it binds is one of its own generation.
- **The contract is protocol** ([ADR-0062](0062-a-platform-release-serves-older-framework-releases.md)). What the
  approver must see has to be in what Control reads statically.
- **Code nobody checks.** An image is code that `tsc`, the checker and the tests never read.

## Decision

We will let a contract application declare one private service, run from an image pinned by digest from an allowed
registry. The platform writes and owns the container; the application reaches it only through `ctx.services`.

1. **Declaration (protocol, additive).**
   - The staged kit's contract gains an optional top-level field:
     `services: { '<name>': { image, port, vcpu?, memoryMib?, maxInstances, egress? } }`.
     - `image` is `<registry>/<repository>@sha256:<64 hex>`. A tag alone is refused.
     - `egress` lists exact `https:` or `http:` origins, never `'public'`.
     - Sizing is provider-neutral.
   - **The registry must be on a fixed list:**
     - `docker.io`;
     - a private Amazon ECR host (`<account>.dkr.ecr.<region>.amazonaws.com`);
     - a Google Artifact Registry host (`<region>-docker.pkg.dev`).

     The account registry `registry.cloudflare.com` is refused in this version: its images are account-wide, those of
     every installation on a shared account included.
   - A site that calls a service names it in its declaration (`services: ['<name>']`), as it names `connect` imports.
   - Both fields are absent unless declared, so a contract without them keeps its digest. The new arrays are sorted
     in the canonical form. A `defineContract` contract, which has no `declared`, cannot call a service.
   - The format stays the same. The MVP allows one service per application.
   - The contract reader in Control and the deployer both refuse an image that is not pinned, or not from the list.
2. **Reach from code.** A declared site gets `ctx.services.<name>.fetch(request)`; any other site has no such member.
   - The call is outbound I/O like a connector's or an egress `fetch`, and the same rules apply. A writing
     invocation holds the object across it, so every other request of the environment waits for it (a cold start
     included). A query, or a job calling outside `ctx.transaction`, does not.
   - The site's time limit bounds the call. A long solve belongs in a job.
   - A full pool, or an instance that did not come up, answers `unavailable`, as a connector does.
3. **The platform's class.** From the gate release (`SERVICES_SINCE`, `0.9.0-dev.91`, a `releaseFrom` gate), the generated entry exports `FabrikaService`
   and `FabrikaServiceEgress`.
   - `FabrikaService` is a plain Durable Object, not the Containers SDK's class. Its only callable surface is `fetch`.
   - On every call it first checks the environment's hop secret, the value the application object already checks
     (`FABRIKA_PROXY_SECRET`, from `applicationHopSecret`). A Worker that binds the class from elsewhere is refused
     before anything starts.
   - It builds the request it forwards to the container afresh. That request carries neither the hop secret nor any
     `FABRIKA_HOP_HEADERS` name, so the image never holds the secret.
   - It starts the container only with options it fixes itself: `enableInternet: false`, no environment, and one
     intercept for HTTP and HTTPS per declared egress host, to `FabrikaServiceEgress`. Nothing in a call chooses an
     option.
   - It routes each stateless call to one of `maxInstances` named instances.
   - It holds its object with an alarm until 10 minutes after the last call, whose time it keeps in storage so a
     reconstructed object keeps the hold. The platform stops an instance seconds after its object goes idle, so
     without the hold every call a minute apart would cold-start.
   - A call retries a start the platform refuses, as it retries the connection, within one 30 s budget. It watches
     the instance (`monitor()`), so a stopped one starts again on the next call.
4. **The egress gate.** `FabrikaServiceEgress` forwards a request only when its scheme, host and port are a declared
   origin.
   - It checks the request it receives, not the server name that matched the intercept.
   - It sends with `redirect: 'manual'`, so a redirect goes back to the container, not to its target.
   - It adds no credential: a service holds none.
   - It gives the container an answer with a length. An answer that declares its length goes back unread, and
     workerd passes its bytes and length through, encoded or not. One without is read whole, up to 4 MiB
     (`SERVICE_MAX_UNSIZED_ANSWER_BYTES`), and sent with its length; a longer one is a 502. A `gzip` or `br` body,
     which workerd decodes as it is read, loses its encoding header; any other encoding stays as it came. A decoded
     partial answer (206) goes back unread, because its range counts encoded bytes. Live, a chunked answer through
     the intercept reached the image's HTTP client as an empty body. The bound is small because every request of the
     isolate shares its 128 MB and egress is for API calls; a download that needs more must declare its length.
   - It is a plain-object named export, not a `WorkerEntrypoint`, which the intercept reaches through `ctx.exports`
     (`enable_ctx_exports`).
   - Another Worker on the account can bind it as a named entrypoint. It then gets a forwarder to the declared origins
     that carries nothing of the application's, which is no more than calling those origins itself.
5. **What the platform writes, and from what.** `withApplicationRuntime` writes the following for every contract
   application on the gate release:
   - the binding `FABRIKA_SERVICE` → `FabrikaService`, framework-owned and so withheld from handlers;
   - the migration `v0002 new_sqlite_classes: [FabrikaService]`;
   - the `enable_ctx_exports` flag, below compatibility date 2025-11-17; from that date `ctx.exports` is the default and
     workerd refuses the flag.

   For a declared service, the deploy half writes one `containers` entry from the job's
   `approvedAccess.contract`:
   - class `FabrikaService`;
   - name `<app>-service`, so the remote name is `<prefix><env>-<app>-service`;
   - the approved image;
   - the size and `max_instances` derived from the declaration.

   The build manifest carries nothing about the service, and no Dockerfile is read anywhere.
6. **The bounds.** On the gate release, `assertGeneratedEntry` admits exactly what step 5 writes:
   - the binding with no `script_name`;
   - the migration and the flag;
   - at most one container entry, equal field for field to the one derived from the approved contract, with no
     `ssh`, `authorized_keys`, `image_vars`, `image_build_context`, `scheduling_policy`, `constraints` or `unsafe`.

   An authored `containers` entry stays refused.
7. **Ownership and removal.** These rules cover an application deploy, never a dry run, and every read goes through
   the `cloudflareApi` collaborator with no redirect followed.
   - **Before any upload.** `provision-resources` reads the account's container applications. One with the generated
     name that is linked to another namespace than the environment's own `FabrikaService` refuses the deploy. That
     includes an application left behind by a deleted Worker. The refusal names the application, and the operator
     step that clears it is to delete that container application.
   - **After the Worker deploys.** When the approved contract declares no service, the deploy deletes a container
     application of the generated name that is linked to its own namespace. Like the stale-secret sweep, this runs only
     after the Worker deploys, so a failed deploy never leaves the running version without its container.
8. **Approval.**
   - **New, changed or resized service.** A new service, a changed image digest and a changed size or instance cap
     are lines of a new review reason, `service`.
   - **Category mode.** Its category takes one mode on a protected environment: `person`. An environment cannot set
     it to `off` or `plan`, and a plan does not cover it. On a protected environment (`prod` by default) such a run waits for a person whatever else the policy says, under
     every preset ([ADR-0083](0083-an-environment-chooses-what-waits-for-approval.md)).
   - **New egress or call site.** A new service egress origin, and a site that newly names a service, are `off-road`
     lines, as a new egress origin or `connect` import is.
   - **Removal.** A removed service or site reference narrows.
9. **Other providers and older pins.**
   - **Providers.** The control provider declares whether it serves services. Control refuses a contract with
     `services` for a provider that does not, before the clone (Zerops, AWS and Azure today).
   - **Google Cloud** runs the image as a Deployment in the environment's namespace, from pin `0.9.0-dev.110` on. The
     server finds it by `FABRIKA_SERVICE_ORIGINS`.
     - Its NetworkPolicy admits the application's server alone and lets the pods reach nothing. There is no hop secret:
       the network is what refuses anyone else.
     - `maxInstances` pods run all the time, since nothing there starts one on a call.
     - It refuses what it cannot keep: declared egress, because a NetworkPolicy knows no host names, and a private ECR
       image, which its nodes cannot read. The image must run as a user other than root.
     - The service changes before the migrations and the server, so an image that cannot start fails the deploy with the
       data untouched. Until the server's rollout ends the old version calls the new image, and a rollout that is put
       back leaves the new image in place. The service's address does not depend on the declared port.
   - **Older pins.** On Cloudflare, `assertCloudflareContract` also refuses `services` on a pin below the gate, in
     Control and in the deployer.
10. **Local.** The local composition binds the service object as a deploy does, but the local run starts no
    instance: Lopata's `ctx.container` ignores `enableInternet: false` and has no outbound intercepts, and
    `FabrikaService` starts a container only where both are honoured. A local call answers `unavailable`, and the local
    run says so once at start ([backlog 320](../backlog/320-private-service-follow-ups.md)). A local deploy
    (`fabrika app deploy` without Control) refuses a contract that declares a service: only Control names the release
    the gate reads.

## Consequences

- **What this enables.** An application can run non-JavaScript or CPU-heavy work beside it, privately, without the
  checkout's code meeting the account token. The approver sees which image runs, as a digest, and a person approves
  every new or changed one on a protected environment (`prod` by default).
- **What the limits bind: the image, not the application's own code.** The image holds no secret, no IAM, no files
  bucket, no data access and no route. It reaches only the declared origins. It sees every request body the
  application sends it and answers whatever it likes. Choosing, scanning and pinning it is the organization's work.
- **The class and the gate are framework code in the application's bundle.** That bundle is built from the checkout.
  So a hostile commit or dependency can start the container differently, as it can already reach the network itself.
  The application's code is bounded as a handler is, in-process.
- **Private registry credentials are account-wide.** Cloudflare stores them per account (Secrets Store, `containers`
  scope), so every Worker on a shared account can pull that registry's images and read the image's contents. A public
  image needs no credential.
- **Cold starts are slow.** Cloudflare does not cache images pulled from the allowed registries, so a first start on a
  node takes several seconds. Copying the image into the account's registry under the environment's own name is a
  later, additive step.
- **The gate release is a one-way door for every application that deploys it**, with a service or without one.
  - Its `v0002` creates `FabrikaService`, which an older generated entry does not export, and Cloudflare refuses a
    script that drops a class without a delete migration.
  - In `provision-resources` the deployer reads the script's migration tag through `cloudflareApi`. When the tag is
    `v0002` or later, it refuses a pin below the gate before any upload, naming the gate.
  - A rollback to an earlier commit at or above the gate works as before.
- **Deleting an environment leaves its container application**, as it leaves its Workers
  ([backlog 203](../backlog/203-deleting-an-app-or-env-leaves-its-secrets-and-iam-keys.md)). Re-creating the
  environment then needs the operator step named in Decision 7.
- **Cost.** Containers need Workers Paid, which an installation already has because its runner is a container.
  Billing runs per 10 ms of active instance, and `maxInstances` caps the spend. The hold keeps an instance, and its
  object's alarm, running for up to 10 minutes after each call.
- **Rollout on an existing installation.**
  - **Installation.** Upgrading changes no generated installation file, environment variable or installation-level
    provider state. The runner and Control converge on `fabrika platform upgrade` as a pair.
  - **Token.** The account token needs Workers Containers read and write, which the recommended set holds
    (`security-runtime.md` §1).
  - **Application.** It meets the change when it raises its pin to the gate release: from then its Worker carries
    `v0002` and the rollback limit above. A container is provisioned only once it declares a service.
- **Docs.** ADR-0086's refusal of containers now covers an authored container only, and ADR-0083's permissive preset
  leaves `service` at `person`. The security reference pages describe the built rules.
- **Verified so far.** On a live account, a container intercept hands the request to the plain-object gate and an
  undeclared origin gets no answer. Another Worker that binds the class gets 404 and places no instance. A chunked
  answer the gate streamed reached the image's client empty on seven calls of eight; read whole and sent with its length,
  it arrived whole on every call.

## Alternatives considered

- **An external HTTPS service through declared egress.** It needs no platform change and is available now. The
  service is public behind its own authentication, outside the installation. It stays the answer for a service that
  is already elsewhere.
- **Attach the container to `FabrikaApplication` itself** (`containers.class_name: FabrikaApplication`). It needs no
  new class and no `v0002`, so there is no one-way door. It loses on everything else:
  - An environment has one application object. Several service instances would be several application objects, each
    booting the application and owning its own SQLite.
  - A call would run in the object that holds the environment's transaction.
  - The application object's surface would grow by the container's lifecycle.
- **A separate private Worker for the service, bound by a service binding.** It gives the service its own rollout and
  keeps the application Worker's migrations at `v0001`. It costs a third Worker in the bounds, the deploy order, the
  Worker-ownership and foreign-reference checks, rollback and the local composition: roughly 26–32 agent hours
  against 17–22.
- **Let the author write the class or the `containers` entry.** It undoes the pinned generated entry and the bounds'
  premise that the platform writes every binding. The foreign-binding fact shows why the class must fix its own start
  options.
- **Build the image in the runner.** The runner has no Docker engine. A rootless builder inside a Cloudflare Container
  is unproven, and it would run checkout-supplied build steps in the half that ADR-0086 keeps free of repository code.
- **Copy every image into the account registry now.** Owned names and Cloudflare's cache are worth having. It needs a
  registry client in the runner and a credential derived for the push, and the decision stands without it.
- **Let an environment choose the mode of the `service` category**, as it does for every other category. The decision
  is that a person sees every image change in production. A plan approved with the pull request does not show the
  digest that will run, so `person` is the only mode.
- **Leave service egress out.** It would drop the gate and the local gap. The decision keeps declared egress, because a
  solver that fetches reference data from a declared origin should not need a second design.
