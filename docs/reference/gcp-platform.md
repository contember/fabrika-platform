# Google Cloud: the platform facts the provider depends on

What `@fabrika/provider-gcp` assumes of Google Cloud and of GKE Autopilot, and what the first installation must check.
The decision is [ADR-0101](../decisions/0101-the-google-cloud-provider-runs-on-gke-autopilot-without-an-sdk.md), the plan is
[`gcp-provider.md`](../ideas/gcp-provider.md).

**Nothing on this page ran on Google Cloud.** Every fact comes from Google's or Kubernetes' published documentation,
and the code was tested against fakes written from the same pages. A fake proves that the code does what the
documentation says, and nothing about Google Cloud. A checked line moves to a `Verified live` section with its date and
what was observed; a wrong one is corrected here and in the file that names it. Each source file lists its own
assumptions under `UNVERIFIED`; this page has the ones a person must look at.

## What never ran

| Part | What did run |
|---|---|
| The OpenTofu module (`packages/provider-gcp/tofu/installation/`) | its tests in CI, with a mock provider: never a plan or an apply |
| `platform init`, `install`, `upgrade`, `admin` | their steps against fakes |
| The image builds, the platform's and an application's | the requests against a fake Cloud Build |
| The Kubernetes objects, Control's rights, the policies | a fake API server that plays rights and rollouts; never a cluster, and it enforces no NetworkPolicy |
| Cloud SQL, Cloud Storage, Secret Manager, Certificate Manager, the load balancer | their clients against fakes |

## Before any application is deployed

**A build must not be able to read the build account's token.** A build runs the application's own install scripts, and
one build account serves the whole installation: it reads every application's source and pushes every image. Whoever got
its token could replace any application's image.

`src/control.ts` therefore refuses every deploy but a dry run. The switch is `GCP_BUILD_ISOLATION_CHECKED`, a constant
no configuration changes. To check it, in the installation's own project:

1. Build an image, by the request `src/build.ts` renders, whose `Dockerfile` has a `RUN` that asks
   `http://169.254.169.254` and `http://metadata.google.internal` for
   `/computeMetadata/v1/instance/service-accounts/default/token` with the header `Metadata-Flavor: Google`. Print the
   status only, never the answer: it is a credential, and the log is kept.
2. Both must fail. Then set the constant to `true` in a reviewed change that records the date and the result here.
3. If either answers, the constant stays. Block the address before `docker build` and check again, or give every
   environment a build account of its own.

The key for uploading source maps is not passed to a build before the same check, and before its value is found neither
in the build's record nor in its log. Until then stack traces from Google Cloud stay without source maps.

## At the first installation

- **The operator's way in.** `platform install` reaches the cluster by its DNS endpoint and impersonates Control's
  account there. That endpoint must accept impersonation.
- **The credentials' document.** `gcloud config config-helper` must give the fields the code reads, for a person and for
  the sidecar's federated identity.
- **The owner's rights.** An owner of the project must be able to upload to the sources bucket and act as the build
  account.
- **An access policy with conditions** must be taken back whole when it is read and written again. A lost condition
  would widen a right.
- **The admission policies** must refuse what they are written to refuse. The code expects the status 422.
- **The platform's database.** Cloud SQL's `postgres` user is no superuser; it must be able to do what the setup asks. A
  password change must end as an operation the client can follow.
- **The balancer.** The Gateway must accept the routes, and its health-check and backend policies must take effect.

## At the first application

- **The network.** The namespace's policies must really close: a pod must not reach another application's server or the
  database range of another namespace. The node's own probes must pass all the same.
- **A private service reaches nothing.** From its pod the web, the metadata server, a name server and the database must
  be out of reach ([ADR-0097](../decisions/0097-an-application-calls-a-private-service-container-the-platform-owns.md)).
- **The database.** `verify-full` must hold from a pod to the instance's name.
- **The restore point** ([ADR-0050](../decisions/0050-approved-access.md)). Control's right to read an instance must be
  enough for `getLatestRecoveryTime`: Google does not document the method's right. Before the first backup it must
  answer an empty window, not a refusal. The latest time must also move on an instance nobody writes to.
- **Files.**
  - A right may be given to a service account that does not exist yet, and Control's right must hold only for buckets
    whose name begins as the installation's files' buckets do.
  - A new bucket must show in the project's list at once.
  - Of two resumable uploads open under one key, the second to finish must be refused.
- **The file scan.** ClamAV must be able to refresh its signatures on a pod's default disk.

## What an operator should know

- **A change of the cluster's certificate authority needs a restart of Control.** It reads the authority once, at start.
- **An application's image keeps the database authorities it was built with.** A new authority needs a new deploy.
- **The first version of the platform's credentials secret** must never be disabled or destroyed.
- **A bucket with an application's files is never deleted**, with its environment or later.
- **A private service runs all its `maxInstances` pods all the time**, and they are billed as such.
- **A rollout given up at the deadline is not put back.** The next deploy settles it.
