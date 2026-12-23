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
- **`service-account.ts`**: `inClusterCredentials(options)`: the API server's origin from `KUBERNETES_SERVICE_HOST` and
  `KUBERNETES_SERVICE_PORT` (read at each call, `https:` always), the projected token read again before every request
  (the kubelet rotates it), the cluster's CA read once, so a rotation of the cluster's CA takes a restart. A token or CA
  of another form is refused, never quoted.
- **`client.ts`**: `kubernetesClient(options)`: the one transport to the API server. A request is a method, an address
  `kubernetesPath` turns into a path (every name checked as one segment), a few allowed query parameters and a JSON
  body; `PATCH` is always a server-side apply under Fabrika's field manager with `force`, and a `PUT` without the
  body's `resourceVersion` is refused, so a replace is always conditional. A name is a DNS label: a name Kubernetes
  derives (a ReplicaSet's, a Pod's) may be longer, so those are read by list and label selector. The bearer goes with the
  cluster's CA as the only trust root, no redirect is followed, the answer is read within a bound and one deadline with
  the caller's schema. `KubernetesError` carries the `Status` reason, the HTTP status, whether a repeat may succeed and
  the `Retry-After` wait, never the server's message (it quotes the object it refused) or a token. With `dryRunAs` a
  write is judged as another service account's and never stored; the client has no way to write as another. `isNotFound`,
  `isAlreadyExists` and `isConflict` tell the answers a caller decides by.
- **`objects.ts`**: the renderers of what Fabrika writes: a namespace (labelled so that the API server refuses a pod
  outside the restricted Pod Security Standard), a NetworkPolicy that denies all ingress, one
  that admits named pods (never an empty selector) and one that admits address blocks (never the whole internet), a Deployment (`RollingUpdate` with `maxUnavailable: 0`, ten
  revisions kept for a revert, and with `drainSeconds` a stopping pod that serves on for so long), a ClusterIP Service, a
  Gateway API route of one exact host to one Service, a Gateway (HTTPS for the namespaces of a label, plain HTTP for its
  own redirect alone), a Job (no retry, a deadline, gone a day after it ends), a CronJob (in UTC, bounded, never two
  passes at once) and an immutable Secret, which can belong to a Job and go with it. Every pod runs under the restricted
  Pod Security Standard as a non-root user, with no service links and no service account token mounted unless its caller
  asks for one (`PodAccount.token`, for Control's own pods alone), its image by digest only and its requests equal to its limits. A dollar
  sign in a plain variable or a command is sent as two, since Kubernetes rewrites `$(NAME)` and `$$` there. An input
  of another form is refused by the argument's name, never its value.
- **`access.ts`**: who may do what: a service account, a ClusterRole (no wildcard, no `escalate`, `bind` for named roles
  only), its binding in the cluster or in one namespace, an administrator of the cluster (a pipeline's user, never a
  pod's account), and an admission policy that holds one service account's writes to conditions RBAC cannot express.
- **`workloads.ts`**: what a deploy reads and does: `applyObject`, `createObject` (`exists` when its own earlier create
  landed), `tryCreateAs` (what the server would answer an account's create), `deleteObject`, `rolloutState` (as `kubectl rollout status` reads one: progressing until the controller
  observed the generation, failed on `ProgressDeadlineExceeded`), `revertDeployment` (the ReplicaSet that carries the
  recorded revision, as its number or in its `revision-history`, has its template applied back under Fabrika's field
  manager with the read `resourceVersion` as a precondition, so a write in between is a `Conflict`, never lost; a
  template that is that revision's already is left alone, so a successor never writes it twice; with `from`, a template
  written since the caller's read is not taken back; with `ranked`, one variable comes back raised above every kept
  version's), `servingRevision` (the revision to go back to: the Deployment's own
  once it completed, else the first made of the versions with an available pod), `hasKeptVersion` (a write landed, told
  by the ReplicaSet made of it), `deniesAllIngress` (a default-deny policy checked by content), `readIdentity` and
  `listIdentities` (an object's name, `uid`, labels and whether it is being deleted, read as metadata alone, so a Secret's data never leaves the
  server), `unmentionedNames` (which names no kept version refers to) and `readJob`, `listJobs` and
  `jobState` (only the `Complete` or `Failed` condition ends a Job; a Job that is gone after its create was requested is
  an unknown outcome, never a reason to create it again).
- **`json.ts`**: `canonicalJson`, JSON compared by value (keys sorted), for the revert's and the fake's comparisons.
- **`testing.ts`** (`@fabrika/kubernetes/testing`): `fakeKubernetes(namespaces)`, the fake API server at the HTTP
  level. It checks each request's origin, bearer, CA, redirect mode, content type and apply parameters (a request a
  correct client would not send answers `FakeRequestRefused`), and answers `404`, `409 AlreadyExists`, `409 Conflict`,
  a `generation` that moves with the `spec` only, a write that changes nothing left without a new `resourceVersion`,
  an apply that creates, sets and removes what Fabrika's previous apply set and this one leaves out, a `PUT` that
  replaces, and a list by label equalities. A create under `dryRunAs` is answered by the test's own `admission`. It
  refuses what it does not model (any other dry run, a subresource write, a deletion other than background) as
  `FakeRequestRefused`. A test plays the controllers through `rollOut` (a
  ReplicaSet per template, revisions numbered as the Deployment controller numbers them) and `finishJob`, or through
  `update`, and injects an answer through `failNext`. A behaviour a deploy decides by is added here with a test of its own, and checked against
  a real cluster when one is first reached. Where it still differs from a real server: apply ownership is per top-level
  field, label and annotation (not per nested field), a `PUT` does not take fields over from Fabrika's apply, a list's
  selector takes equalities only, no admission or validation runs, and a deletion has no grace period or finalizers.

## Invariants

- **Nothing of a cloud.** No Google, AWS or Azure name, API or credential appears here; a provider hands in what it
  needs (an image reference, a label, a port) as plain values.
- **No `@kubernetes/client-node`** and no kubeconfig: the client reads the pod's projected service account token and
  the cluster's CA, as the kubelet mounts them.
- **A name is a path segment.** Every name is checked against `KUBERNETES_NAME` before it enters a request's path.
- **No real cluster in tests**: the fake API server answers at the HTTP level.
