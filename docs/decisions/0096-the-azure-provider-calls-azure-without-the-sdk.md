---
id: 0096
title: The Azure provider calls Azure without the SDK
status: proposed
date: 2026-12-09
---

# 0096: The Azure provider calls Azure without the SDK

## Context

`@fabrika/provider-azure` ([the Azure idea](../ideas/azure-provider.md)) calls Azure Resource Manager for Container
Apps, Container Registry and its tasks, PostgreSQL Flexible Server and deployments, and Blob Storage for the source
upload. Every Resource Manager call is JSON over HTTPS with an `api-version` and a bearer token from Microsoft Entra;
a long-running one answers with a URL to poll. Blob Storage takes the upload under a shared access signature that the
registry hands out, so that request carries no token and needs no signature of ours.

A provider package is installed by every application on its cloud, because it carries `defineApp`, and by Control's
composition. What it depends on is what every such install pulls. The other providers call their clouds over plain
HTTP: Zerops through its own REST client (ADR-0003), AWS through its own signer and clients
([ADR-0081](0081-the-aws-provider-calls-aws-without-the-sdk.md)).

Azure is the easier case of the two. There is no request signing: a token is read from the container's managed identity
endpoint with one `GET`, and each call is a JSON `PUT`, `GET`, `POST` or `DELETE`. The provider reads no XML: Blob
Storage's errors name their code in a header, and the one XML body the upload sends (the block list) is written, not
read.

Every Azure fact on this page follows Microsoft's published documentation and REST references. None was checked
against a subscription: the managed identity protocol, that each long-running call the provider makes can be followed
by reading its resource, and that Blob Storage names an error's code in the `x-ms-error-code` header. The first test
installation settles them, and this page is rewritten where one does not hold.

## Decision

We will call Azure with code of our own, inside `@fabrika/provider-azure` and, for what a platform service itself
needs of Azure, `@fabrika/platform-node`:

1. **A token source of our own** for the managed identity of the container a service runs in: one `GET` to the endpoint
   the platform names in `IDENTITY_ENDPOINT`, with the header value it names in `IDENTITY_HEADER`, for one resource
   (`https://management.azure.com/` for Resource Manager, `https://storage.azure.com/` for Blob Storage), held until
   shortly before it expires. It lives in `@fabrika/platform-node` under a subpath of its own
   (`@fabrika/platform-node/azure-identity`), which imports nothing, because the provider and the object store both use
   it and a public package may not depend on this private one. A service runs as a user-assigned identity,
   and the endpoint answers for the system-assigned one unless the request names another, so the request names
   the service's identity by its client id (`client_id`), which the installation hands the container as a plain variable:
   a client id is a name, not a credential. No MSAL and no `@azure/identity`: Control
   never signs in as a user, never holds a client secret and never exchanges a certificate. The sidecar workflow signs
   in with Microsoft's own GitHub action through a federated credential, which is outside this package.
2. **A small Resource Manager client**: one request under one deadline, the `api-version` its caller states, the
   answer read with a strict schema. A long-running operation is followed by reading the resource it changes (a
   container app's revision, a job's execution, a registry run), never by the status URL its answer names: the bearer
   goes to Resource Manager's own origin only, and a deploy step's checkpoint holds a name, not a URL. What this gives
   up is the operation's own error, which only the status URL carries: a failed update is reported with the resource's
   state (a revision's or an execution's, or the container app's `provisioningState` when the update failed before a
   revision existed), not with Azure's reason. A failed update is told from one not yet visible by that state alone:
   a resource that shows nothing of the run yet is waited for until the run's deadline, never read as failed. Each service
   client (Container Registry, Container Apps, PostgreSQL) sits on it and names only its own resource provider's paths.
3. **Blob Storage over its REST API**: the source upload as `Put Block` calls and one `Put Block List` under the
   registry's upload URL. The requests name no service version of their own: a signed URL's requests run at the version
   its signature names, so the upload stays within what the oldest version allows (blocks of 4 MiB).
4. **The platform's objects and an application's files over the same REST API** (`AzureBlobStore` in
   `@fabrika/platform-node`: the `BlobStore` of Control's run logs and Operations' payloads, and the `FileObjectStore`
   of an application's file kinds): with a token of the service's identity, never an account key or a
   signed URL, at a service version the store names (`AZURE_BLOB_VERSION`). Which store a service opens is its
   connection's variables' choice (`_CREDENTIALS=managed-identity`), read strictly: the endpoint is a storage account's
   blob host in the public cloud and nothing else, so the bearer goes nowhere else.

Every client follows the repository's rules for a credentialed request: `redirect: 'manual'`, a 3xx is not ok, and no
error carries a request, a token, a signed URL or an answer's message. The fakes the tests run against sit at the HTTP
level.

## Consequences

- The package adds no dependency beyond the workspace and `zod`; an application on Azure installs no SDK.
- Each Azure call the provider needs is written and tested by hand, and what an SDK would give for free (waiting for a
  long-running operation, retries with backoff, pagination) is ours to write where it is needed.
- The token source is security-critical code we own: it reads a bearer that can change the installation's resources.
  It is small (one request, one cache), and a change to it is reviewed as one.
- An `api-version` is a constant beside each client. Azure retires old versions on a published schedule, so each one is
  a pin somebody has to move; a stable (non-preview) version is the rule. One call breaks it: the registry's
  `scheduleRun` is sent at `2025-03-01-preview`, the first version whose run request names the identity a run reaches
  its own registry as. The installation's registry is in the ABAC repository mode, where a run has no access to itself
  unless it runs as its caller, so without that field no build can push. A preview may change or be retired sooner than
  a stable version; the pin moves to the first stable version that carries the field.
- The token source is shared through `@fabrika/platform-node`, not through a small public package of its own as the AWS
  signer is (`@fabrika/aws-signing`). A new public package name stops every release until an npm owner has published it
  once by hand, and both users of the token source already are, or may depend on, `@fabrika/platform-node`.
- An application's process can ask for the token of the identity that opens its files. The framework takes
  `IDENTITY_ENDPOINT` and `IDENTITY_HEADER` out of the environment before the application loads, as it does ECS's
  variables, which stops a copy and not hostile code in the same process (backlog 301). So the identity a provider names
  for the files is given the application's own container and nothing more, and the job that migrates its database, which
  opens no file, does not run as it. The older names Azure may set for the same endpoint, `MSI_ENDPOINT` and
  `MSI_SECRET`, leave the environment too, and a deploy refuses an application's own variable by any of the four.
- No installation changes: the package is private and builds nothing an existing installation runs.

## Alternatives considered

- **The Azure SDK for JavaScript in this package** (`@azure/identity` and one `@azure/arm-*` client per resource
  provider, `@azure/storage-blob`). It handles tokens, long-running operations and pagination, and would save a few
  days. `@azure/identity` brings MSAL for browsers and Node and their transitive tree into a package every Azure
  application installs (the size of the tree is an estimate, not measured), for one `GET` the managed identity
  endpoint answers. It would be the one SDK among providers that call their clouds over plain HTTP, against the reasons
  ADR-0081 gives.
- **The SDK clients in Control's Azure composition root**, handed to the provider through a small client port. As for
  AWS, that puts a wide dependency tree into the process that holds every installation credential and the vault key,
  and the provider's tests would fake the port and leave the real requests untested.
- **The `az` command line in Control's image.** It is a Python application of several hundred megabytes, started per
  call, whose output is text to parse. Rejected without measuring.
