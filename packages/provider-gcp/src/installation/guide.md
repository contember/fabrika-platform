# Installing fabrika on Google Cloud

**Under construction.** Nothing here has been run against a project. The steps below make the infrastructure, bring the
platform's services up on it and admit the first administrator. **No application can be deployed yet**: Control refuses
every deploy but a dry run until a check of the builds has passed on a live installation. Do not plan a production
installation on this page. What is taken from Google's documentation alone, and what the first installation has to check,
is listed in `packages/provider-gcp/tofu/README.md` and `docs/ideas/gcp-provider.md`.

## What an installation is on Google Cloud

- **One project of its own**, with billing on and nothing else in it: Control's rights cover the whole project.
- **A GKE Autopilot cluster** in one region. The platform's services run in one namespace of it, and each Fabrika
  namespace is one more. Its API server has no public address: you reach it through Google's DNS endpoint, with your own
  sign-in.
- **A Cloud SQL for PostgreSQL instance** for the platform, and one more for each Fabrika namespace whose applications
  have a database. None has a public address.
- **An image repository, four buckets, one public address** with a TLS policy and a certificate map, and one secret in
  Secret Manager, which holds the installation's credentials.
- **No service account key.** Control and Operations reach Google as their Kubernetes service accounts, and the workflow
  that upgrades the platform signs in through GitHub's own tokens.

## The infrastructure

An OpenTofu module makes it: `packages/provider-gcp/tofu/installation/` in fabrika's repository, at the release tag you
install. Its `README.md` says what it makes, what rights applying it takes and where to keep its state.

1. Choose the project and the region. A changed region later is a new installation.
2. Copy the module into your own infrastructure repository, add a backend block there, and apply it with your own
   sign-in:

   ```bash
   gcloud services enable cloudresourcemanager.googleapis.com serviceusage.googleapis.com --project=<project>
   tofu init
   tofu plan -var-file=installation.tfvars
   tofu apply -var-file=installation.tfvars
   ```

3. Save its outputs in a file, which every command below reads. It holds names and one public address, no secret:

   ```bash
   tofu output -json > outputs.json
   ```

## The platform

`install` brings the platform's services up on the infrastructure, and `upgrade` moves them to another release. Both run
on your machine, from a clone of fabrika's repository with the release's tag checked out and nothing changed in it: the
images are built from that commit, and the cluster's objects come from its code. They need `git` 2.38 or newer, the
Google Cloud CLI, and Bun at the version in the clone's `.bun-version`. After every checkout, before the command:

```bash
bun install --frozen-lockfile
```

1. Choose three host names for IAM, the console and Operations, each of at least three labels, such as
   `id.apps.example.com`.
2. Sign in with `gcloud auth login`, as somebody with Owner of the project. The commands take their tokens from that
   sign-in and store none.
3. With single sign-on or a mail service, put their credentials into the environment, not on the command line:
   `FABRIKA_IAM_OIDC_CLIENT_SECRET` and the mail provider's own variables. In a shell, `read -rs NAME && export NAME`
   keeps a value out of its history. To admit accounts of one organization only, export
   `FABRIKA_IAM_OIDC_REQUIRED_CLAIMS` too, for Google `{"hd":"example.com"}`.
4. Run the install:

   ```bash
   bun packages/cli/src/index.ts platform install --provider=gcp \
     --coordinates=outputs.json --base-image=<image@sha256:...> --environment=production \
     --iam-host=<host> --control-host=<host> --operations-host=<host>
   ```

   It checks that the database serves, says what it will do and asks once. Then it requests the hosts' certificates,
   writes the credentials, builds the two images, writes the cluster's objects, sets the database up and starts the
   services and the proxy. The images take most of the time.
5. Make the DNS records it printed, for each host two: an A record with the installation's address, and a CNAME that
   proves the host is yours. Keep both: Google renews the certificate by the CNAME. If the zone has CAA records, one must
   allow `pki.goog`. Google issues the certificates once the records answer. `upgrade` says how far each one is.
6. Once the three hosts answer over HTTPS, admit the first administrator:

   ```bash
   bun packages/cli/src/index.ts platform admin --provider=gcp --coordinates=outputs.json --email=<address>
   ```

   It registers the console and IAM with IAM first: until it has run, nobody can sign in to the console. With a mail
   service the enrollment is emailed. Without one its URL is printed once, alone on the standard output: it sets the
   first password, so hand it over as you would a password. With single sign-on alone there is none, and the
   administrator signs in with that address. Run it again as often as you need: it admits nobody twice, and replaces an
   enrollment nobody used only with `--reissue`. Run it from the checkout the installation was last brought to.

7. Hand the upgrades to a repository of their own, the sidecar. You need `gh` signed in, and your Google sign-in still has
   to be an Owner's:

   ```bash
   bun packages/cli/src/index.ts platform init --provider=gcp --coordinates=outputs.json \
     --base-image=<image@sha256:...> --repo=<owner>/<name> --tag=<the installed release> \
     --checkout=<a folder outside this checkout>
   ```

   It asks before each step: it creates the private repository and pushes its workflow, lets that repository's workflow
   sign in as `fabrika-deployer`, the account the module made, writes three variables to the repository's GitHub
   Environment, named after the installation's, and starts the first run. No key is stored anywhere: Google lets in a job
   of that repository in that Environment alone. **Add the required reviewer** with the command it prints: the deployer
   administers the cluster, so whoever runs the workflow can run code as any of the platform's services. From then on bump
   `fabrika.ref` to a newer tag and push. Run `init` again after you apply the module with other names. An `init` for
   another repository shuts the earlier one out.

**A run that stopped is run again**: every step finds what is there. Do not run two at once.

**An upgrade from your machine** takes the file of the outputs and the base image alone. Everything else it reads from the installation's
secret, which the install wrote. Check out the new release's tag first and install its dependencies; the question names
the tag it found:

```bash
bun install --frozen-lockfile
bun packages/cli/src/index.ts platform upgrade --provider=gcp --coordinates=outputs.json --base-image=<image@sha256:...>
```

It sets the database up again before any service moves, and the old services serve until the new ones are ready. If one
never gets ready the run stops there, and the old one goes on serving. **When a release's notes name a change of the
module**, apply the module of that release first and save its outputs again, before the sidecar's workflow runs too: the
workflow's rights are in the module.

**To change the hosts, how people sign in, or the mail**, run `install` again and name every choice, the unchanged ones
too: what you leave out is set to its default. The one exception is `FABRIKA_IAM_OIDC_REQUIRED_CLAIMS`: where the
installation requires claims, a run that names none, or leaves OIDC out, is refused before it asks. Add
`--remove-oidc-required-claims` to admit accounts of every organization again. A release from before those claims does
not read an installation that names them. The platform's keys and passwords stay. An installation that moves to
another host does not answer there until the new host's certificate is issued, and no longer answers at the old one, so
make the new records as soon as the run prints them.

**The installation's secret is the only copy of the platform's keys** (the database key, IAM's and Control's) outside the
cluster. Never disable or destroy its version 1: every run takes the keys from it, and nothing makes a lost one anew.
Whoever may read secrets in the project reads all of it, so give that right to the platform's operators alone.

**Before a migration that may change stored data** the deploy waits until the namespace's Cloud SQL instance can be
restored to that moment, and writes the moment into the run's log. To go back to it, restore the instance to a new one at
that time in Google Cloud. The instance is shared by all applications of the namespace, so take from the copy only what
the migration changed. Google keeps the log for 7 days. If the instance's point-in-time recovery is turned off, such a
migration does not run.

**A private service** (an image an application declares under `services`) runs beside it, closed to everyone but that
application, and reaches nothing. All its `maxInstances` pods run all the time and are billed so. An image in an Artifact
Registry of another project needs the cluster's node account to be able to read it.

## What is not built

- **Deploying an application**, until the check above has passed.
- Calls out of a private service: a contract whose service declares `egress` is refused.
- A backup of applications' files beyond the seven days Google keeps a deleted one.
