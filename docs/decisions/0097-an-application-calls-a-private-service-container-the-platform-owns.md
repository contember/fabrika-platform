---
id: 0097
title: An application calls a private service container that the platform owns
status: proposed
date: 2026-12-10
---

# 0097: An application calls a private service container that the platform owns

## Context

Some applications need work that does not fit a handler: a CPU-bound solver, a library that exists only for Python or
another runtime, a long numeric job. The request that started this (`contember/fabrika-platform` issue 696) is an
authenticated application that sends a calculation to a stateless OR-Tools solver. The application Worker must stay the
only public entry point.

On Cloudflare nothing allows it today:

- **The bounds.** `assertGeneratedEntry` (`packages/provider-cloudflare/src/bounds.ts`) refuses `containers` and any
  Durable Object binding except `FABRIKA_APPLICATION`, because the generated entry exports only `FabrikaApplication`.
  `assertGeneratedConfigs` refuses a second application Worker.
- **The isolated build.** It refuses a container ([ADR-0086](0086-a-cloudflare-deploy-builds-without-credentials-and-deploys-without-repository-code.md)).
  The runner is itself a Cloudflare Container with no Docker engine, so it cannot build an image from the checkout.
- **Handlers.** A contract handler gets no raw Worker binding. The object hands it only IAM, the SPA assets and the
  connectors (`packages/app/src/cloudflare/bindings.ts`).

A live trial on 2026-12-10 (wrangler 4.170.0, the release the runner pins, on a Cloudflare account shared with other
Workers) settled the platform facts this decision rests on:

1. **Container model.** A container belongs to a Durable Object class of the same Worker and is reachable only
   through that class. Its container application has no ingress of its own.
2. **Images.** A registry reference pinned by digest (`docker.io/<repo>@sha256:…`) deploys with no Docker on the
   deploying machine. A Dockerfile needs one.
3. **No internet.** With `enableInternet: false` an undeclared host does not resolve. A connection to a raw IP is
   accepted locally, then reset unless its TLS server name or `Host` matches an intercept, so no data leaves.
   A declared host, intercepted to a `WorkerEntrypoint` of the same Worker, is forwarded. With the internet on, every
   host, DNS and raw TCP is reachable.
4. **Host checks.** An intercept matches HTTPS by the TLS server name, but the request the handler receives names the
   `Host` the container chose: a forged `Host` behind a declared server name reached the handler. The handler must
   check the origin itself.
5. **Environment.** The container gets only Cloudflare's own variables and the image's. No Worker variable or secret
   reaches it.
6. **Name takeover.** wrangler refuses a container name that another Durable Object namespace holds, but it refuses
   only after it has uploaded the Worker. The account API lists each container application with its `namespace_id`.
7. **Foreign binding.** Another Worker on the account can bind the class by `script_name` and call it, so it reaches
   whatever the class does on request.
8. **Removal.** Removing the `containers` entry, or deleting the Worker, leaves the container application in place, and
   it keeps running.
9. **Capacity.** At `max_instances`, `start()` fails without throwing and the caller sees a 1101.
10. **Cold start.** 6–7 s on a node without the image cached (11.8 s once), about 1 s on a node that has it.
11. **Local.** `ctx.exports` (needed for intercepts) works on an older compatibility date with the
    `enable_ctx_exports` flag. Lopata runs containers with `enableInternet: false` but has no intercepts.

The forces:

- **The proxy stays the only enforcement point** ([ADR-0022](0022-the-proxy-is-the-only-enforcement-point.md)).
- **Ownership.**
  - An application owns only names of its own generation: no adoption of a foreign resource (#683), no binding of
    another installation's Worker (#692).
  - A raw binding names a resource of the deployment's own generation.
- **The contract is protocol** ([ADR-0062](0062-a-platform-release-serves-older-framework-releases.md)). What the
  approver must see has to be in what Control reads statically.
- **Code the platform never checks.** An image is code that `tsc`, the checker and the tests never read.

## Decision

We will let a contract application declare one private service, run from an image pinned by digest. The platform
writes, owns and fronts the container; the application reaches it only through `ctx.services`.

1. **Declaration (protocol, additive).**
   - The contract gains an optional top-level `services: { '<name>': { image, port, vcpu?, memoryMib?, maxInstances,
     egress? } }`.
     - `image` is a registry reference pinned by digest. A tag, or a reference without `@sha256:`, is refused.
     - `egress` lists exact HTTPS or HTTP origins, never `'public'`.
     - Sizing is provider-neutral.
   - A site that calls a service names it in its declaration (`services: ['<name>']`), as it names `connect` imports.
   - The format stays the same. A contract without `services` keeps its digest.
   - The MVP allows one service per application.
2. **Reach from code.** A declared site gets `ctx.services.<name>.fetch(request)`. Any other site has no such member.
   The call runs inside the site's own time limit; a long solve belongs in a job.
   - A full pool answers `unavailable`, as a connector does.
   - An answer that is not a `Response` is a contract violation.
3. **The platform's class.** From the gate release, the generated entry exports `FabrikaService` and
   `FabrikaServiceEgress`.
   - `withApplicationRuntime` writes three things:
     - the binding `FABRIKA_SERVICE` → `FabrikaService`;
     - the migration `v0002 new_sqlite_classes: [FabrikaService]`, for every application on the gate release, whether
       it declares a service or not, so the history never depends on the contract;
     - the `enable_ctx_exports` flag.
   - For a declared service it writes one `containers` entry from the **approved contract**, never from the checkout:
     - `class_name` `FabrikaService`;
     - name `<app>-service`, so the remote name is `<prefix><env>-<app>-service`;
     - the declared image;
     - the instance size and `max_instances` from the declaration.
   - The class starts the container only with options it fixes itself: `enableInternet: false`, no environment, and
     an intercept for HTTP and HTTPS per declared egress host, to `FabrikaServiceEgress`. Nothing in a request chooses
     an option.
   - It serves a call only with the environment's hop secret, the one the object already checks
     (`applicationHopSecret`). A Worker that binds the class from elsewhere (fact 7) is refused.
   - It routes each stateless call to one of `maxInstances` named instances, and maps a start that did not come up
     (fact 9) to `unavailable`.
4. **The egress gate.** `FabrikaServiceEgress` forwards a request only when its scheme, host and port are a declared
   origin, checked on the request it receives, not on the matched server name (fact 4). It sends with
   `redirect: 'manual'`, so a redirect goes back to the container, not to its target. It adds no credential: a service
   holds none.
5. **The bounds.** On the gate release, `assertGeneratedEntry` admits only the binding, migration, flag and container
   entry the platform writes.
   - The container entry must have:
     - class `FabrikaService`;
     - exactly the generated name;
     - the approved image;
     - a size within the declaration.
   - It must have no `ssh`, `authorized_keys`, `image_vars`, `image_build_context`, `scheduling_policy`, `constraints`
     or `unsafe`.
   - An authored `containers` entry, and a `script_name` on the binding, stay refused.
   - The isolated build carries the declaration as data, and the deploy rebuilds the entry. No Dockerfile is read
     anywhere.
6. **Ownership.** `provision-resources` reads the account's container applications before any upload, so a refusal
   leaves nothing half-deployed (fact 6). For an application deploy, never a dry run:
   - **The name.** A container application of the generated name that is linked to any namespace other than the
     environment's own `FabrikaService` refuses the deploy.
   - **Removal.** When the approved contract declares no service, the deploy deletes an application of that name that
     is linked to its own namespace (fact 8).
   - **Reads.** The reads go through the `cloudflareApi` collaborator, with no redirect followed.
7. **Approval.** The approval diff shows a new service, a changed image digest, a changed size or instance cap, and a
   new service egress origin. Each is a closer-review line, so on a protected environment the run waits for a person
   ([ADR-0083](0083-an-environment-chooses-what-waits-for-approval.md)). A removed service narrows.
8. **Other providers.** Zerops, and every provider without a mapping, refuses a contract with `services` in both places
   `assertCloudflareContract` refuses today (Control before the clone, the deployer from the contract it serves),
   naming the provider.
9. **Local.** A local run starts the image through Lopata with no network and no intercepts. A declared egress origin
   is unreachable locally, and the local run says so once at start.

## Consequences

- **What this enables.** An application can run non-JavaScript or CPU-heavy work beside it, privately, without
  egress it did not declare and without the checkout's code meeting the account token. The approver sees which image
  runs, as a digest.
- **The image is code no check reads.** It sees every request body the application sends it and answers whatever it
  likes. It holds no secret, no IAM, no files bucket, no data access and no public route, and reaches only the
  declared origins. Choosing, scanning and pinning it is the organization's work. Changing it waits for a person in
  production.
- **The container's egress is enforced at the network** by the platform's class, not in-process like a handler's
  egress guard.
- **Private registry credentials are account-wide.** Cloudflare stores them per account (Secrets Store, `containers`
  scope), so every installation and Worker on a shared account can pull that registry's images. This exposes code,
  not data. A public image needs no credential.
- **Images pulled from Docker Hub, ECR or GAR are not cached by Cloudflare.** A cold start on a new node takes
  several seconds. Copying the image into the account's registry under the environment's own name is a later,
  additive step.
- **The gate release is a one-way door for rollbacks.** Its `v0002` migration creates `FabrikaService`, which an older
  generated entry does not export, and Cloudflare refuses a script that drops a class without a delete migration. An
  environment that ran the gate release does not deploy an older pin: the deployer refuses it before any upload,
  naming the gate. A rollback to an earlier commit at or above the gate works as before.
- **Deleting an environment leaves its container application**, as it leaves its Workers today
  ([backlog 203](../backlog/203-deleting-an-app-or-env-leaves-its-secrets-and-iam-keys.md)).
- **Cost.** Containers need Workers Paid, which an installation already has because its runner is a container.
  Billing runs per 10 ms of active instance, and `maxInstances` caps the spend.
- **Rollout on an existing installation.** No generated installation file, environment variable or provider state
  changes. The runner and Control converge on `fabrika platform upgrade` as a pair, as any provider change does.
  - The installation's account token needs Workers Containers read and write, which the recommended set already holds
    (`security-runtime.md` §1).
  - An application meets the change only when it pins the gate release and declares a service.
- **Docs.** ADR-0086's refusal of containers now covers an authored container only. The security reference pages carry
  this decision as decided, not built, until the implementation lands.

## Alternatives considered

- **An external HTTPS service through declared egress.** It needs no platform change and is available now. The
  service is public behind its own authentication, outside the installation. It stays the answer for a service that
  is already elsewhere.
- **A separate private Worker for the service, bound by a service binding.** It gives the service its own rollout and
  keeps the application Worker's migrations at `v0001`, which removes the one-way door. It costs a third Worker in
  the bounds, the deploy order, the Worker-ownership and foreign-reference checks, rollback and the local composition:
  roughly 26–32 agent hours against 17–22.
- **Let the author write the class or the `containers` entry.** It undoes the pinned generated entry and the premise
  of the bounds that the platform writes every binding. Fact 7 shows why the class must fix its own start options.
- **Build the image in the runner.** The runner has no Docker engine. A rootless builder inside a Cloudflare Container
  is unproven, and it would run checkout-supplied build steps in the half that ADR-0086 keeps free of repository code.
- **Copy every image into the account registry now.** Owned names and Cloudflare's cache are worth having. But it
  needs a registry client in the runner and a credential derived for the push, and the decision stands without it.
  It is left as the later step named above.
- **Leave service egress out of the MVP.** It would drop the gate and the local gap. The decision keeps declared
  egress, because a solver that fetches its input or reference data from a declared origin should not need a second
  design.
