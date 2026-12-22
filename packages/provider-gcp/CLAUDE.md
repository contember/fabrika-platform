# @fabrika/provider-gcp

The Google Cloud provider bundle, on GKE Autopilot, under construction ([the Google Cloud idea](../../docs/ideas/gcp-provider.md),
"The checklist"; [ADR-0101](../../docs/decisions/0101-the-google-cloud-provider-runs-on-gke-autopilot-without-an-sdk.md)).
Assumes the root CLAUDE.md. **Private until it can deploy**: no release publishes it, and nothing an installation runs
imports it yet. `packages/provider-azure` is the shape it follows, and `packages/provider-aws` where Azure has no
counterpart; where they learned something the idea did not know, their code wins. What Kubernetes does (the in-cluster
client, the renderers, the rollout and its revert) is `@fabrika/kubernetes`'s, never this package's.

```bash
bun run typecheck
bun test
```

## Modules

- **`index.ts`**: `GCP_PROVIDER`, the id an authored config and an envelope carry.

## Invariants

- **No Google SDK** (ADR-0101). The clients are this package's own: a token source for the metadata server, a small
  REST transport. Never add `googleapis`, `@google-cloud/*` or `google-auth-library`.
- **No Kubernetes here.** A call to the API server or a Kubernetes object's shape goes through `@fabrika/kubernetes`,
  which knows nothing of Google.
- **Every codec is strict and bounded.** A payload with a field this release does not know is refused, not dropped; a
  refusal names fields, never a value; every identifier has a bounded form, so no state nears Control's 16 KiB
  (`MAX_PROVIDER_STATE_BYTES`). Persisted state holds coordinates only, never a credential.
- **A name is a path segment.** Google's APIs address a resource by a path built from names, so every name is checked
  against its form before it is put into one; a form never admits `/`, `?`, `#` or `%`.
- **Unverified facts stay marked `UNVERIFIED:`.** The identifier forms and API shapes follow Google's published
  references; none was checked against a project. Promote one only after a live check.
- **No real project, resource or spend in tests**: fakes at the HTTP level. A live suite runs only behind its
  `FABRIKA_LIVE_GCP_*` variables.
