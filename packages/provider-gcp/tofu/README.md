# OpenTofu module of the Google Cloud provider

The infrastructure of a Google Cloud installation. On Google Cloud this module is the only way to make it
([ADR-0101](../../../docs/decisions/0101-the-google-cloud-provider-runs-on-gke-autopilot-without-an-sdk.md), decision 6).

**Never applied.** No installation runs on Google Cloud. `fabrika platform install --provider=gcp` brings the platform up on
what this module makes; `fabrika platform guide --provider=gcp` has the whole procedure. CI checks that it is formatted and valid, and plans it with a mock Google provider
(`installation/tests/`), which reaches no project. Whether Google takes each setting, role and permission is for the first
installation to show; [what to check](#to-check-on-the-first-installation) is listed below.

OpenTofu `1.13.2` (`.opentofu-version`), the `hashicorp/google` provider at exactly `8.12.0`.

## `installation/`

- **The network**: the cluster's subnet, a NAT for what the pods ask of the internet (the nodes have no public address), and
  a subnet with the policy that lets Google put a database's endpoint in it. Control gets no right to the network.
- **The cluster**: GKE Autopilot in one region. Its API server has no public address; from outside, whoever holds
  `container.clusters.connect` goes through its DNS endpoint with a Google sign-in. The nodes run as an account of their
  own, which may do GKE's system tasks and pull images.
- **The image repository**, without a cleanup policy: Google cannot tell which images still run.
- **Two buckets of the builds**, for the source archives (deleted after 3 days) and the builds' logs (after 30).
- **Two buckets of the platform**, for Control's runs' logs and for Operations' objects. Each is open to that service's
  Kubernetes service account alone. **Nothing in them expires yet**, neither by a rule nor by the service, the payloads of
  applications' errors included, which can hold personal data
  ([backlog 199](../../../docs/backlog/199-operations-keeps-every-event-forever.md)). A rule by age would delete source
  maps too and leave database rows that point at nothing.
- All four are closed: each policy is written whole, because a new bucket lets every viewer of the project read it. None
  keeps a deleted or overwritten object.
- **The platform's database**: one Cloud SQL for PostgreSQL instance for IAM, Control and Operations, with daily backups
  and a restore to any point of the last seven days. It has no public address and takes TLS alone. Its endpoint
  answers in the whole network, so Control keeps every application's pods out of `database_range` with a network policy
  and opens to them only their own namespace's database. The module sets no password, so nobody can sign in before the
  installation does it. `database_availability = "REGIONAL"` adds a standby in another zone.
- **The build account**: reads a source archive, writes a log, pushes an image. Every application's build runs as it,
  and so do the builds of the platform's own images, which the operator's command starts.
- **Control's rights**: the calls its clients make and no other (`access.tf`), granted to its Kubernetes service account.
  The two for databases hold only for instances named like a namespace's, so none reaches the platform's own. There is no
  service account key.
- **The balancer's address, TLS policy** (1.2 at least) **and certificate map.** The Gateway that uses them is an object of
  the cluster, so it is not here: `src/installation/cluster.ts` renders it with Control's rights in the cluster, and
  `src/installation/apply.ts`, which `platform install` and `upgrade` run, applies both.

- **The secret of the installation's credentials**, in Secret Manager and in the installation's region alone. The module
  makes it empty; the installation writes one document into it (`src/installation/platform-credentials.ts`), which is the
  only copy of the platform's keys once the cluster is gone. Whoever may read secrets in the project reads all of it, so
  give that right to nobody but the platform's operators. A changed choice adds a version, and the older ones stay.
  Never disable or destroy version 1: every run takes the platform's keys from it.

- **The deployer** (`deployer.tf`): the account the sidecar's workflow upgrades the platform as, its rights, and the pool
  GitHub's tokens come in through. The module lets nobody use it; `fabrika platform init` admits one GitHub Environment of
  one repository. **It is an administrator of the cluster**, so whoever runs that workflow can act as any of the platform's
  services.

## Use

`installation/` is a root module. Copy it, at the release tag the installation runs, into the operator's own
infrastructure repository, add a backend block there, and apply it with the operator's own sign-in:

```bash
gcloud services enable cloudresourcemanager.googleapis.com serviceusage.googleapis.com --project=<project>
tofu init
tofu plan -var-file=installation.tfvars
tofu apply -var-file=installation.tfvars
```

`installation.tfvars` names `project_id` and `region`; everything else has a default. The project exists already, with
billing on, and holds nothing else: Control's role covers all of it, and a second cluster in it could name a pod that
Google takes for Control. Applying needs Owner of the project, or the rights to manage its services, its IAM policy and
custom roles, its service accounts, and the storage, network, cluster, database, registry and certificate
resources.

Keep the state in a bucket of another project, so nobody with a role in this one reads or changes it. It holds no
password and no key.

The ranges (`node_range`, `pod_range`, `database_range`) must not overlap each other or a network this one will be
connected to. No application's pod reaches `database_range`, except its own database there: put nothing else in it.

The output `fabrika_coordinates` is the envelope fabrika reads (`readGcpCoordinates` in
`src/installation/coordinates.ts`). It holds names and one public address, no credential. Save what `tofu output -json`
prints in a file, which `install`, `upgrade` and `admin` take as `--coordinates`.

The network, the cluster, the image repository, the platform's two buckets, its database and its credentials' secret, the
balancer's address and the certificate map are under `prevent_destroy`, so a plan that would delete or replace one (a changed `region`,
`network`, `node_range`, `cluster`, `repository`, `bucket_prefix`, `database_instance` or `certificate_map` among them)
stops. A changed `pod_range` is not among them: the plan shows it as an
update in place, so leave it as it was installed. The namespaces' databases are Control's, not in this module: Google keeps the
network while one of them has an endpoint in it.

## To check on the first installation

- Google takes each setting as it is sent, the closed bucket policies and the empty list of authorized networks among
  them, and a pod still reaches the API server.
- Control's role is enough for a build and its cancel, a certificate with its map entry, and a database, and the build
  account's for a whole build. Google's guide gives the build account Storage Admin on the log bucket and Object Viewer on
  the sources; here it gets less: it writes, lists and deletes logs but reads none, and does not list the sources.
- An owner of the project reaches the cluster through its DNS endpoint with the token of `gcloud config config-helper`,
  and may ask the API server there as Control's service account (`Impersonate-User`), which Control's start waits on
  (`src/installation/operator-access.ts`, `apply.ts`).
- The sidecar's workflow signs in as the deployer, `gcloud config config-helper` answers its token there too, and its
  rights are enough for a whole upgrade: the password's condition holds for the platform's instance, reading the password's
  operation needs no more than it has, and the cluster takes the account for its administrator. A job of another
  repository or without the Environment is refused.
- An owner of the project uploads an archive to the sources bucket and starts a build as the build account, and both
  images of the platform are built within the hour (`src/installation/images.ts`).
- A caller that may not list a bucket gets 403 for an object that is not there. Control and Operations may list the buckets
  they read, so nothing breaks if Google answers 404 all the same.
- Control's pod writes, overwrites, reads and deletes an object in its runs' bucket and is refused in Operations', and
  Operations' pod the other way round. Operations' pod mounts no Kubernetes token and still gets Google's from the
  metadata server.
- The Gateway comes up on the reserved address with the certificate map, refuses TLS 1.1, and sends plain HTTP to HTTPS.
- As Control's service account, `kubectl auth can-i` says no to reading a Secret of the platform's namespace. Creating a
  namespace `test`, or binding `fabrika-control-namespace` in `kube-system` or to another account, is refused by the
  admission policy.
- A database's endpoint appears in `<network>-databases`, the platform's own among them.
- An application's pod cannot open a connection to the endpoint of the platform's database or of another namespace's, and
  opens one to its own. Names still resolve and the internet still answers it. The same holds for a migration's pod in
  the first seconds of its life.
- As Control, making and reading an instance named like a namespace's works, and reading the platform's is refused. So is
  making a replica of it under a namespace's name, with a `rootPassword` of the caller's in the request. If Google allows that one, the platform's database needs a project of
  its own, where Control has no right.
- The `postgres` user of the platform's database cannot sign in until it is given a password, and then may do all the setup
  asks (`src/installation/database-setup-main.ts`), a password sent as a SCRAM verifier among it.
- Control cannot start a build as another account. In a project where Cloud Build's legacy account is on,
  `cloudbuild.builds.create` alone starts a build as it.
- A viewer of the project reads none of the buckets, and not the secret of the installation's credentials.
- A secret's versions are numbered 1, 2, 3, and reading a disabled or a destroyed one by its number is refused with
  another status than the 404 of one that was never made.

The checks a build and a database wait for are in
[the Google Cloud idea](../../../docs/ideas/gcp-provider.md#before-the-first-deploy).
