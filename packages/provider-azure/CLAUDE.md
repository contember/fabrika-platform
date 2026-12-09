# @fabrika/provider-azure

The Azure provider bundle, on Container Apps, under construction ([the Azure idea](../../docs/ideas/azure-provider.md),
"The checklist"). Assumes the root CLAUDE.md. **Private until it can deploy**: no release publishes it, and nothing an
installation runs imports it yet. `packages/provider-aws` is the shape it follows; where the AWS provider learned
something the Azure idea did not know, the AWS code wins.

```bash
bun run typecheck
bun test
```

## Modules

- **`codecs.ts`**: `AZURE_PROVIDER` and what Control persists. The app target (subscription, resource group, location,
  registry, all installation-wide; nothing of one environment's own, which is derived from its ids, and not the
  Container Apps environment, which is its namespace's), the artifact (the contract's digest and health path), the
  namespace target (its Container Apps environment and sizing), the run checkpoint (`buildToken`, `runId`,
  `migrationRequested`, `jobExecution`, `appUpdateRequested`: a marker recorded before each submitting call, the id
  Azure answers after it; the revision's suffix is derived from `buildToken`).
- **`authoring.ts`**: `defineApp({ id })` and `isAzureAppConfig`: the config `authoredAppProvider` reads as `azure`,
  under the contract's app id rule.
- **`azure/identity.ts`**: `managedIdentityTokens(options)`: the bearer tokens of the managed identity the container
  runs as, for one resource (`ARM_TOKEN_RESOURCE`). One `GET` to `IDENTITY_ENDPOINT` with `IDENTITY_HEADER`, both read
  from the environment at each fetch; `http:` only to the loopback or a link-local address (`isIdentityEndpoint`). A
  token is held until five minutes before it expires, then replaced in the background; a failed refresh keeps the held
  one. No error or log line holds a token, the header or the endpoint.
- **`azure/arm.ts`**: `armClient(options)`: the one transport to Azure Resource Manager. A request is a method, a path
  `armResourcePath` built (every name checked as one path segment), its provider's `api-version` and a JSON body; the
  answer is read with the caller's schema, within a bound and one deadline, and no redirect is followed. `AzureError`
  carries Resource Manager's error code, the status, the request id, whether a repeat may succeed and the `Retry-After`
  wait, never a message, the input or a token. A long-running operation's status URL is never fetched: the caller reads
  the resource instead (ADR-0096).

## Invariants

- **No Azure SDK** ([ADR-0096](../../docs/decisions/0096-the-azure-provider-calls-azure-without-the-sdk.md)). The
  clients are this package's own: a token source for the managed identity, a small Resource Manager client, Blob
  Storage over REST. Never add an `@azure/*` dependency.
- **Every codec is strict and bounded.** A payload with a field this release does not know is refused, not dropped; a
  refusal names fields, never a value; every identifier has a bounded form, so no state nears Control's 16 KiB
  (`MAX_PROVIDER_STATE_BYTES`). Persisted state holds coordinates only, never a credential.
- **A name is a path segment.** Resource Manager addresses a resource by a path built from names, so every name is
  checked against its form before it is put into one; a form never admits `/`, `?`, `#` or `%`.
- **Unverified facts stay marked `UNVERIFIED:`.** The identifier forms and API shapes follow Microsoft's published
  references; none was checked against a subscription. Promote one only after a live check.
- **The bearer goes to Resource Manager's origin only.** No client fetches a URL an answer named (a status URL, a
  `nextLink`) with the token; a service client that needs the next page asks for it by a parameter of its own.
- **No real subscription, resource or spend in tests**: fakes at the HTTP level (`__tests__/helpers/fake-arm.ts` checks
  every request's origin, bearer, `api-version` and redirect mode).
