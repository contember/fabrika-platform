# A private container service beside a Cloudflare application

A proposal (T3106, `contember/fabrika-platform` issue 696): let an application call a private, stateless, CPU-bound
service that runs in a Cloudflare Container, with the application Worker staying the only public entry point.

**TLDR.** Today the bounds refuse it, and so does the isolated build. Even with the bounds lifted, a contract
handler could not reach the container, because handlers get no raw Worker bindings. There are three variants:

- **V0** calls an external HTTPS service through declared egress. It needs no platform change and is available now.
- **V1** has the platform own the container: one generated Durable Object class in the application Worker, an image
  pinned by digest, and egress enforced at the network. It costs about 17–22 agent hours.
- **V2** puts the container in a separate private Worker. It costs about 26–32 h and buys little.

Recommendation: answer the issue with V0 now. Build V1 only if the user wants native support. Drop V2.

## What blocks it today

- `packages/provider-cloudflare/src/bounds.ts` `assertGeneratedEntry` refuses `containers` and `workflows` on the
  application Worker. It also refuses every Durable Object binding except `FABRIKA_APPLICATION`, because the
  generated entry exports only `FabrikaApplication`.
- `assertGeneratedConfigs` refuses a second application config ("only the application Worker and its proxy are
  deployable").
- The isolated build refuses a container. `build-manifest.ts` leaves `container` out of `BUILD_RESOURCE_KINDS`
  ("a container builds an image"). ADR-0086 lists it among the consequences.
- Image builds: the runner is itself a Cloudflare Container and has no Docker engine. wrangler builds a
  Dockerfile image with a local Docker (see below), so no variant can build an image from the checkout in the runner.
- Reach from code: a contract handler gets no raw `env`. `packages/app/src/cloudflare/bindings.ts` hands the object
  only IAM, the SPA assets and the `FABRIKA_CONNECT_*` connectors. A container binding would need a framework surface
  of its own, as `connect` has.
- Time: a procedure or webhook handler is capped at 25 s (`CLOUDFLARE_MAX_HANDLER_MS`) and a job segment at 14 min.
  A long solve belongs in a job in every variant.

## Cloudflare facts (checked against the docs on 2026-12-10)

Sources: developers.cloudflare.com/containers/ (overview, pricing, limits, architecture, image management, outbound
traffic, FAQ) and /workers/wrangler/configuration/#containers.

- **Binding.** A container is linked to a Durable Object class "defined in the same Worker", either by
  `containers[].class_name` or through `exports.<Class>.container`. The documented container entry has no
  `script_name`. "A Container can only be accessed through its Durable Object". The docs describe no public IP or
  port, and container Workers get no preview URLs.
- **Image.** `image` is either a Dockerfile path or a registry reference.
  - With a Dockerfile, "the CLI builds your container image locally using Docker, then pushes it" to the account's
    registry, `registry.cloudflare.com/<account id>/…`.
  - A registry reference needs no Docker. Under the default scheduling policy it may come from the Cloudflare
    registry, Docker Hub, ECR (private only) or GAR.
  - Private registry credentials are account-wide (Secrets Store, `containers` scope).
  - Cloudflare does not cache images pulled from Docker Hub, ECR or GAR.
  - The `durable_object` scheduling policy accepts only digest-pinned references to the Cloudflare registry.
- **Egress.** `ctx.container.start({ enableInternet: false })` blocks the public Internet. Intercepts
  (`interceptOutboundHttp/Https`) then forward chosen hosts to a `WorkerEntrypoint` in the same Worker, which sees the
  bindings. That handler can hold secrets the container never sees. A container has at most 128 intercepts.
- **Billing.** Containers need Workers Paid ($5/month).
  - Billing runs per 10 ms while the container runs: memory and disk on the provisioned size, CPU on active use.
  - Included per month: 25 GiB-h memory, 375 vCPU-min and 200 GB-h disk. Overage costs $0.0000025/GiB-s,
    $0.000020/vCPU-s and $0.00000007/GB-s.
  - Egress costs $0.025/GB in NA/EU, with 1 TB included.
  - The Worker and Durable Object behind each container are billed as usual.
  - Billing stops when the instance sleeps after its idle timeout.
- **Limits.**
  - Instance types run from `lite` (1/16 vCPU, 256 MiB) to `standard-4` (4 vCPU, 12 GiB, 20 GB disk).
  - `max_instances` defaults to 20.
  - The account holds at most 50 GB of image storage.
  - A cold start is "often" 1–3 s.
  - A container application's `name` is account-wide and defaults to Worker + class + environment.
- **Local.** Lopata implements `containers` over Docker (`lopata/src/env.ts`). Intercepts and `enableInternet` there
  are not verified.

## Rules every variant keeps

- The proxy stays the only enforcement point (ADR-0022). A request reaches the container only after the proxy's
  decision and the handler's authorization, and only from the application's own object.
- No public route. The application Worker keeps `routes: []` and `workers_dev`/`preview_urls` off.
- Ownership:
  - #683: adopt nothing the installation does not own.
  - #692: bind no Worker of another installation by name.
  - T3070, option (a): a raw binding names only a resource of the deployment's own generation.
  - For a container, this means the platform writes the binding, the class and the account-wide container name; the
    author writes none of them.
- Protocol versus framework API (ADR-0062). A new contract declaration is protocol: it is added additively behind a
  `releaseFrom` gate. Zerops refuses it in both places that `assertCloudflareContract` checks, until Zerops has a
  mapping of its own.

## V0: an external HTTPS service through declared egress (no platform change)

**What changes:** nothing in the platform.

- The application declares the solver's origin in the endpoint's or job's `egress`. A new origin waits for a
  person in production (security-guarantees rule 4).
- The call authenticates with a shared secret header from a declared application secret. A client certificate is
  not available here: ADR-0093 certificates work on Bun only, and a Worker refuses to boot with one.
- A long solve runs as a job (14 min segment).

**Isolation and ownership:** the service lives outside the installation, on any host, including a Worker plus
Container that the team deploys outside fabrika. Data leaving the platform is what the egress approval already covers.
The service's endpoint is public behind its own authentication, which is the trade-off.

**Security docs:** no change. The row "An application sends data out" already describes this.

**Estimate:** 0 h to answer the issue. 1–2 h for a recipe in the application docs with a worked example.

## V1: a platform-owned container in the application Worker (recommended if native support is wanted)

**What changes:**

1. **Contract (protocol, additive, gated).** The contract declares one compute service: its instance type, its
   instance cap and its own `egress` origins. A site declares that it calls it, as it declares `connect`. Handlers get
   `ctx.services.<name>.fetch(request)`. The image is not in the contract. It is in `fabrika.config.ts` as a registry
   reference pinned by digest (`…@sha256:…`), and the application's own CI builds it.
2. **Framework (`@fabrika/app/cloudflare`).** The generated entry also exports a platform class, `FabrikaService`.
   - It is a Durable Object that starts the container with `enableInternet: false`, with one intercept per declared
     egress origin, no secrets, no environment and a short idle timeout.
   - It routes each stateless request to one of N named instances.
   - Its migration is a fixed `v0002 new_sqlite_classes: [FabrikaService]`, written for every application on the
     gated release whether it declares a service or not. The history is then append-only and never changes when a
     service is added or removed. This is the same reasoning as the fixed `v0001`.
   - The MVP allows one service per application. More services later get fixed tags.
3. **Provider bounds (`bounds.ts`).** `assertGeneratedEntry` admits exactly the platform's `FABRIKA_SERVICE` →
   `FabrikaService` binding, with no `script_name`, and at most one `containers` entry. That entry must have:
   - `class_name` `FabrikaService`;
   - `name` exactly `<prefix><env>-<app>-service`, a name of the deployment's own generation (T3070);
   - an `image` equal to the declared digest-pinned reference, from an allowlisted registry;
   - `instance_type` and `max_instances` within the declaration;
   - no `ssh`, `authorized_keys`, `image_vars`, `image_build_context`, `unsafe` or `scheduling_policy`.

   `withApplicationRuntime` writes the entry. An authored `containers` entry stays refused.
4. **Isolated build.** The build manifest carries the service declaration as plain data. The deploy half rebuilds the
   entry from it. No Dockerfile is ever read, and wrangler needs no Docker for a registry reference.
5. **Ownership check (`worker-ownership.ts` sibling).** The container application name is account-wide. With a name
   prefix the bounds already refuse a foreign name. Without one, `provision-resources` reads the container
   application of that name: one that exists must be linked to the Durable Object namespace of the deployment's own
   Worker, otherwise the deploy is refused. A live probe must first show what wrangler does with a name that another
   Worker's application already holds.
6. **Control.** The approval diff shows a change of image digest, instance cap or service egress. In production it
   waits for a person, as a new egress origin does.
7. **Docs.**
   - A new ADR.
   - ADR-0086's consequence line changes: a container referenced by an image is allowed; one built from a
     Dockerfile still is not.
   - ADR-0065 notes the second Durable Object class.
   - `cloudflare-platform.md` and `provider-cloudflare/CLAUDE.md` are updated.

**Isolation:**

- The container is reachable only through `FabrikaService`. Only the application Worker binds that class, and that
  Worker has no route.
- Durable Object namespaces are per script, so no other installation or application reaches it. The bounds refuse a
  `script_name`, and #692 already refuses a foreign one.
- The container gets no secret, no IAM, no files bucket and no Internet.
- Its egress is enforced at the network by the platform's class. This is stronger than the in-process egress guard.

**Security docs:**

- `security-guarantees.md`:
  - The row "An application sends data out" gains the container's network-level allowlist.
  - A new limit: the image is code that `tsc`, `fabrika-check` and the tests never see. Its digest change is a
    rule-4 item.
  - A private registry credential is account-wide, so every installation on the account can pull that registry's
    images. This exposes code, not reach to any data.
- `security-deployment.md`: a new row, "image pinned by digest, from an allowlisted registry".
- `security-runtime.md` §3, what an environment holds: the container holds nothing.

**Image sub-decision:**

- **(i) Reference only, the recommended default.** The application's CI pushes to Docker Hub, GAR or private ECR. A
  private registry needs the operator to configure account-wide registry credentials.
- **(ii) Copy into the account registry (+3–4 h).** The deploy half copies the pinned image into
  `registry.cloudflare.com/<account>/<prefix><env>-<app>-service` without running it (skopeo/crane in the runner
  image). This gives an owned name, Cloudflare's cache and faster cold starts.

**Estimate (agent hours, elapsed):**

| Part                                                                             | Hours                                |
| -------------------------------------------------------------------------------- | ------------------------------------ |
| Framework: contract field, `ctx.services`, `FabrikaService`, entry and migration | 4–6                                  |
| Provider: bounds, runtime writer, build manifest, ownership check                | 5–7                                  |
| Control approval diff and Zerops refusal                                         | 2                                    |
| Docs and ADR                                                                     | 1–2                                  |
| Live probe on a test account (name takeover, intercepts, cold start)             | 2                                    |
| Review rounds and CI                                                             | 3                                    |
| **Total**                                                                        | **17–22** (+3–4 for image option ii) |

## V2: a separate private service Worker

**What changes:** the platform deploys a third Worker, `<prefix><env>-<app>-service`, from a fixed entry in
`@fabrika/app`. That Worker holds the container's Durable Object class, and the application Worker binds it with a
service binding, the way connectors are bound. On top of V1 this needs:

- `assertGeneratedConfigs` admitting a third config of a fixed shape;
- a place in the deploy order;
- the issuer mark and the Worker-ownership check on it;
- an exemption in the foreign-reference check;
- rollback and code-update handling;
- the local composition;
- a build manifest with two Workers.

**Isolation:** the same as V1, plus one more Worker that must carry the installation's mark and must never get a
route.

**Benefit:** its own rollout, and the application Worker's migration history stays `v0001` alone. V1's fixed `v0002`
already gives the second benefit.

**Estimate:** 26–32 h. Not recommended.

## Dropped

Letting the author write the Durable Object class or a Worker of their own. That undoes the pinned generated entry
(`pinsGeneratedEntry`) and the premise of the bounds that the platform writes every binding.

## To decide

1. Answer the requester with V0 now and close the issue, or keep it open for V1.
2. If V1: image option (i) or (ii); one service per application in the MVP or several.
3. Whether a change of image digest waits for a person in production, as a new egress origin does. Recommended: yes.

## Not verified

- What wrangler does when `containers[].name` names a container application that another Worker holds.
- Whether intercepts work under the default scheduling policy and in Lopata.
- Cold start with an image pulled from Docker Hub, which Cloudflare does not cache.

Each needs a live probe before V1 is built.
