---
id: 326
title: The Azure provider to a first real installation
blocked-by: []
---

# 326: The Azure provider to a first real installation

**Summary.** What the Azure provider lacks compared with AWS, in the order an operator meets it, so each PR of the
series closes the next item. Large: several PRs, and the last items need a real subscription.

## Problem

AWS got to "done" with: its own clients (ADR-0081), every installation stack rendered from data and applied by
`platform install|upgrade`, the platform's images built in the operator's account, the database setup, the namespace
proxy, an OpenTofu module of what the operator applies with their own credentials, checked against the rendered stacks
in CI with a mock provider (`tofu.live.test.ts`, gated on `FABRIKA_TEST_TOFU_BIN`), and coordinates an operator's
module hands fabrika (ADR-0092 §3). Azure has the clients, the deploy of a contract application without files,
the namespace's environment, a foundation template, and a build that pushes as Control
([azure-platform.md](../reference/azure-platform.md)). No installation runs yet.

## Approach / acceptance

In the order an operator meets them; each is done when its part of the reference page moves from "Not built" to
"What is built":

1. **The installation's infrastructure is a foundation only.** The foundation has its OpenTofu form
   (`packages/provider-azure/tofu/`) and both forms answer the `fabrika_coordinates` envelope, read strictly; the
   module still needs its lock file and its parity test in CI's `tofu` job, which need a machine where tofu reaches
   the registry. The platform has a resource group of its own, which Control's custom role does not reach, with an
   identity for each platform service, the platform's network, its Container Apps environment, its logs, its PostgreSQL
   Flexible Server (with its backups in a second region, if the operator chooses so), the storage account with
   Control's run logs and Operations' blobs, and a key vault for each identity, empty until item 4 writes it.
2. **The object store on Blob Storage is built and was never run against an account** (shared prerequisite N6 in
   [cloud-providers.md](../ideas/cloud-providers.md)): Control's run logs and Operations' payloads are built, over the
   Blob REST API with the managed identity's tokens. An application's files are item 6.
3. **The platform's services and its proxy are built and were never deployed**: IAM, Control and Operations with their
   scheduled jobs, the job that sets the database up, and the proxy with its hosts' certificates come from the
   installation model (ADR-0092), with the registry runs that build their two images.
4. **The installation's commands are built and were never run against a subscription**: `install`, `upgrade`, `admin`, and
   `init`, which makes the sidecar repository with its workflow and the deployer identity with a GitHub OIDC federated
   credential.
5. **The public entry to applications is built and was never run**: a namespace's proxy, built from its pinned commit and
   its members' contracts, with their domains and managed certificates. Nothing moves the pin of a namespace that
   exists yet (item 8). An application's logs are kept, in a workspace of the applications' group.
6. **A contract with files is refused.** One with a database is deployed on its namespace's Flexible Server, but for
   migrations that need a backup first (item 8), and its jobs run in the serving process (N7). The runtime stores
   files on Blob Storage already (N6), and keeps the identity endpoint's variables from the application's own code. The
   foundation makes the account for them and lets Control give an identity the role on its blobs. Still to do is the
   deploy's part: a container and an identity for each application environment, and the virus scan.
7. **No suite runs the module or the checks**: the OpenTofu module planned against a mock provider in CI (as
   provider-aws's `tofu` job does, with the lock file of item 1), and the reference page's live checks as a suite gated on `FABRIKA_LIVE_AZURE_*`
   that nothing in CI sets. Nor does CI run the server half of `packages/platform-node`'s `postgres-tls.test.ts`
   (`FABRIKA_TEST_POSTGRES_TLS_URL` and `_CA`), which holds that Bun checks a database server's certificate and name:
   a Bun upgrade could change it unseen.
8. **Parity after a first installation**: an operator's move of a namespace's proxy to a newer platform commit (ADR-0045),
   without which no fix of the proxy reaches a namespace that exists, a deploy of the previous release after a rollout
   that failed (ADR-0080 item 3), the registry run's log relay, a backup before destructive migrations and the
   backup view (N11), a restore runbook, the console's registration form (N10), `claimedResources`, removing a
   namespace's Azure resources, and a record of what an installation pays for at rest (as ADR-0095 for AWS).

## Touch points

`packages/provider-azure/` (`src/installation/`, a new `src/tofu/` and `tofu/`), `packages/platform-node/` (the
Blob Storage store), `.github/workflows/ci.yml` and `scripts/check-ci.ts` (the `tofu` job),
`docs/reference/azure-platform.md`, ADR-0096.

<!-- Origin: ../ideas/azure-provider.md -->
