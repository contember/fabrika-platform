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
module hands fabrika (ADR-0092 §3). Azure has the clients, the deploy of a contract application without a database,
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
2. **The object store on Blob Storage keeps the platform's objects only** (shared prerequisite N6 in
   [cloud-providers.md](../ideas/cloud-providers.md)): Control's run logs and Operations' payloads are built, over the
   Blob REST API with the managed identity's tokens. The `FileObjectStore` for an application's files comes with
   item 6.
3. **The platform's services and its proxy are rendered only**: IAM, Control and Operations with their scheduled jobs,
   the job that sets the database up, and the proxy with its hosts' certificates come from the installation model
   (ADR-0092), with the registry runs that build their two images. Nothing deploys them until item 4.
4. **No `platform install`, `upgrade`, `admin` or `init`**: the applier (it uploads the release, for the proxy with its
   manifest, and schedules the images' builds, writes the vaults, runs the setup's job to its end, deploys the services
   and then the proxy, and says which DNS records it needs before it asks for the certificates; built are the clients it
   stands on (a template's deployment, a vault's secrets, the operator's tokens from the Azure CLI), what it writes
   into the vaults, with the record of the install's choices, and the images' builds), the sidecar
   repository and its workflow, the deployer identity with a GitHub OIDC federated credential. The operator needs the
   repository writer role on `fabrika/platform/` and `Key Vault Secrets Officer` on the vaults.
5. **No namespace proxy**: no public entry to an application, no custom domains or managed certificates, no
   `republish`. **And no application logs**: a namespace's environment hands its logs to Azure Monitor and nothing makes
   the diagnostic setting that would keep them. Control makes one with the environment, into a workspace of the
   applications' group, with the actions that takes in its role.
6. **A contract with a database, jobs or files is refused**: the environment's database in the Flexible Server, the
   provisioning credential in the migration job, cron in the serving process (N7), files on the N6 store
   (its `FileObjectStore`), with the identity endpoint kept from the application's own code.
7. **No suite runs the module or the checks**: the OpenTofu module planned against a mock provider in CI (as
   provider-aws's `tofu` job does, with the lock file of item 1), and the reference page's live checks as a suite gated on `FABRIKA_LIVE_AZURE_*`
   that nothing in CI sets. Nor does CI run the server half of `packages/platform-node`'s `postgres-tls.test.ts`
   (`FABRIKA_TEST_POSTGRES_TLS_URL` and `_CA`), which holds that Bun checks a database server's certificate and name:
   a Bun upgrade could change it unseen.
8. **Parity after a first installation**: the registry run's log relay, a backup before destructive migrations and the
   backup view (N11), a restore runbook, the console's registration form (N10), `claimedResources`, removing a
   namespace's Azure resources, and a record of what an installation pays for at rest (as ADR-0095 for AWS).

## Touch points

`packages/provider-azure/` (`src/installation/`, a new `src/tofu/` and `tofu/`), `packages/platform-node/` (the
Blob Storage store), `.github/workflows/ci.yml` and `scripts/check-ci.ts` (the `tofu` job),
`docs/reference/azure-platform.md`, ADR-0096.

<!-- Origin: ../ideas/azure-provider.md -->
