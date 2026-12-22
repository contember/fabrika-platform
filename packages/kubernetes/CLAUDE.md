# @fabrika/kubernetes

What Fabrika drives of Kubernetes, neutral of any cloud
([ADR-0101](../../docs/decisions/0101-the-google-cloud-provider-runs-on-gke-autopilot-without-an-sdk.md)): the
in-cluster client, the renderers of the objects Fabrika writes, the rollout's reading and its revert, and a fake API
server for tests. The Google Cloud provider runs on it first; an EKS or AKS provider would reuse it. Assumes the root
CLAUDE.md. **Private** while one provider uses it.

```bash
bun run typecheck
bun test
```

## Modules

- **`names.ts`**: `KUBERNETES_NAME`, the one form of a name Fabrika writes: a DNS label with a letter first.

## Invariants

- **Nothing of a cloud.** No Google, AWS or Azure name, API or credential appears here; a provider hands in what it
  needs (an image reference, a label, a port) as plain values.
- **No `@kubernetes/client-node`** and no kubeconfig: the client reads the pod's projected service account token and
  the cluster's CA, as the kubelet mounts them.
- **A name is a path segment.** Every name is checked against `KUBERNETES_NAME` before it enters a request's path.
- **No real cluster in tests**: the fake API server answers at the HTTP level.
