# Installing fabrika on Azure

**Under construction.** Nothing here has been run against a subscription. The steps below make the foundation, bring
the platform's services up on it and admit the first administrator. An application has no public address yet. Do not
plan a production installation on this page. What the provider takes from Microsoft's documentation alone, and the
checks a first live installation owes, are listed in `docs/reference/azure-platform.md`.

## What an installation is on Azure

- **Two resource groups** of its own, in one subscription and one location. The applications' group holds the network,
  the registry and what Control makes for namespaces and applications. Control's role covers every container app, job,
  managed environment and identity in it, so put nothing else there. The platform's group holds the
  identities, network, managed environment, logs, database, storage and key vaults of the platform's own services and,
  when they are built, those services: Control's role does not reach it.
- **One more resource group per namespace, which Azure makes and manages** (`ME_…` by default) for each managed
  environment in a network of your own, with a load balancer and public addresses in it. So an installation occupies,
  and is billed for, more than its two groups.
- **A virtual network.** Each namespace is a Container Apps managed environment in a subnet of its own, which Control
  makes. See "What keeps a namespace closed" below: it is a property of how applications are rendered, not of the
  network, and it is not verified.
- **A container registry** with no admin user. Control builds each application's image in it (a registry task) and
  each application environment pulls its own repository, and no other, through an identity of its own.
- **Control's user-assigned managed identity.** Control holds no key: it reads tokens for this identity from its
  container's identity endpoint.

## What is built, and what is not

Built: the foundation's template, Control's composition for Azure, the namespace's managed environment, an
environment's pull identity, and the deploy of a contract application, its files included. `install` and
`upgrade` bring up IAM, Control and Operations with their scheduled jobs and databases, and the platform's proxy with
the certificates of its three hosts, `admin` admits the first administrator, and `init` makes the sidecar repository
whose workflow upgrades the installation from then on.

A namespace's proxy is built from the release's public commit and run as soon as the namespace has an application. It
serves each application on its domain, with a certificate Azure manages, once the domain's DNS records are in place
("An application's domain").

An application's scheduled jobs run in its own process, which Azure keeps running all the time; nothing else is made for
them. The application must use `@fabrika/app` 0.9.0-dev.34 or newer.

**After a deploy that failed while the new version was starting, deploy the application again soon**, also when you go
back to the previous commit. Until then the failed version may still be running: it gets no requests, but its jobs may
run on the application's data with its code, in turns with the previous version's. A job that only the previous version
has may not run at all. Never activate an older revision in Azure by hand.

**Before a migration that drops, empties or rewrites something** the deploy checks that the database server can be
restored to that moment, and the run log names the moment ("can be restored to …"). The first deploy into a new
namespace may wait up to 15 minutes there for the server's first backup. If it fails for that, nothing has changed:
deploy again later. The server stays restorable to the moment for as many days as it keeps backups, 7 unless you changed
them, so look at the data soon after such a deploy. How to bring one application's data back, a namespace's lost server
or the platform's database: `docs/reference/restoring-on-azure.md` in the release's repository.

Not built: private services and applications that own their database.

## The foundation

1. Choose the subscription, the name of a new resource group for the applications, the location and a registry name
   (5 to 50 lowercase letters and digits, unique across Azure). The platform's group is the applications' group's name
   with `-platform`, the virtual network is `fabrika` on `10.80.0.0/16`, the platform's own network is on
   `10.81.0.0/16` and Control's identity is `fabrika-control` unless you name others. The two ranges must not overlap.
   The database server is the registry's name with `-platform`; it is unique across Azure too, so name another with
   `--database-server` if that one is taken. The storage account has the registry's own name, which has to be free among
   storage accounts too and 24 characters at most; otherwise name one with `--storage-account`. The account of the
   applications' files is the registry's name with `files`, under the same rules: name another with `--files-account` if
   it is taken, or if the registry's name is over 19 characters. The five key vaults are
   the registry's name with `-control`, `-iam`, `-ops`, `-proxy` and `-setup`, unique across Azure as well: name what
   comes before with `--key-vault-prefix` if one is taken, or if the registry's name is over 16 characters or starts
   with a digit. Neither group may exist with anything else in it.
2. Print the template. This calls nothing, and the template does not name the subscription: it applies to whichever
   one it is deployed at.

   ```bash
   fabrika platform plan --provider=azure --location=<location> --resource-group=<name> --registry=<name> > foundation.json
   ```

3. Read `foundation.json`. It makes the two resource groups and fills each by a nested deployment: the platform's with an
   identity for each of Control, IAM, Operations, the proxy and the database's setup, a network, a managed environment, a
   Log Analytics workspace, a diagnostic setting between the two, a PostgreSQL server with its private DNS zone and a
   delete lock, a storage account with two containers and a role on each, and a key vault for each identity with a role
   on it; the applications' with the virtual network, a Log Analytics workspace for the applications' logs, the registry,
   an empty storage account for the applications' files, a custom role for Control's identity and four role assignments,
   and one more for each of the five identities.
4. Deploy the template at the subscription with your own tools and your own sign-in, for example
   `az deployment sub create --location <location> --template-file foundation.json`. It creates both groups; fabrika
   does not run it for you. The deployment needs the right to create resource groups in the subscription and to define
   and assign roles in them (Owner of the subscription, or User Access Administrator beside Contributor).
   It asks for `databaseAdminPassword`, the password of the database's administrator (`fabrika_admin`): 32 to 128
   letters and digits, with a capital letter, a small one and a digit. Generate it and keep it in your own secret store
   first. Type it at the prompt, not on the command line, which your shell's history keeps. `install` reads it
   from a variable and keeps it in the setup's key vault; no output answers it. Another deployment of the template asks
   again and sets what you type: give the same password unless you mean to change it. After a change, write the new one
   into the setup's key vault as well (a new version of `fabrika-azure-database-admin-password`), or the next upgrade
   cannot sign in to the database.
5. Save the deployment's outputs in a file, which `install` and every `upgrade` read. They hold names and ids, no
   secret. The deployment is named after the template's file unless you named it:

   ```bash
   az deployment sub show --name foundation --query properties.outputs --output json > outputs.json
   ```

**The database's backups** are daily, kept 7 days and stay in the installation's region. The days can be raised to 35 at
any time. The restore, step by step: `docs/reference/restoring-on-azure.md` in the release's repository.

**Decide before you deploy whether the backups are also kept in a second region.** `--database-geo-backup=true` has Azure
copy them to the location's paired region, which you cannot choose, and it takes the choice only when it makes the
server: afterwards it takes a new one. Without it, losing the region loses the installation's users, applications and run
history. With it, the server can also be restored in the paired region, and in no other, as it was up to an hour before.
That makes a new server, in a virtual network you make in that region first. The copies count as backup storage a second
time. A location without a pair does not offer it.

**The database server has a delete lock** (`fabrika-database`), because its backups are deleted with it. While the lock is
there, neither the server nor the platform's resource group can be deleted, by anyone. To remove an installation on
purpose, delete the lock first.

**The platform's storage account** holds Control's run logs (`run-logs`) and what Operations stores (`operations`), each
reached by that service's identity alone. It takes no access key and no signature made with one; its address is public, and a request
without a token of an identity with a role is refused. To look into it yourself, give yourself `Storage Blob Data Reader`
on it: owning the subscription does not open the data. A deleted or overwritten blob can be brought back for 7 days. The
data is kept in one datacenter (`Standard_LRS`). Each of the two services can also delete its own container, which can be
brought back for the same 7 days.

**The storage account has no delete lock**, unlike the database server: a lock would also stop anyone from changing who
reaches a container. The server's lock keeps the whole resource group, but the account alone can be deleted, by anyone
with the right to. The 7 days do not help then, because they are the account's own. Microsoft can recover a deleted
account within 14 days at best and does not promise it.

**The account of the applications' files** is in the applications' group, with the same settings: no key, a week to bring
a deleted blob back, no delete lock, one datacenter. Control fills it ("An application's files").

**The key vaults** hold the passwords and keys of the platform's services, one vault for each, read by that service's
identity alone. They are empty after this deployment and `install` fills them. Owning the subscription does not open
them. Do not give anyone else `Contributor` on the platform's group: it does not read a vault either, but it can write a
secret through Resource Manager and run a container as an identity that reads. A deleted secret or vault can be brought
back for 90 days, and nobody can purge it earlier. So the vaults' names stay taken for 90 days after you remove an
installation: a new one with the same registry name needs another `--key-vault-prefix`. A vault you bring back has its
secrets but not its role assignment: give its identity `Key Vault Secrets User` on it again.

**Deploy the template once.** Whether a second deployment leaves the subnets Control made in place is not verified: a
virtual network sent without its subnets has removed them in older API versions. Until that is seen on a live
installation, change the foundation by hand, not by deploying the template again.

**With OpenTofu instead.** `packages/provider-azure/tofu/installation/` in fabrika's repository, at the release tag
the installation runs, is the same foundation as an OpenTofu root module, both resource groups included. Its role actions,
conditions and registry settings are generated from this template, so both paths hold the same rights. Its one output,
`fabrika_coordinates`, carries what the template's `FABRIKA_AZURE_*` outputs carry, and the template's deployment answers
the same output: save what `tofu output -json` prints as the file `install` reads. Its `README.md` says how to apply it.
Use one path for the installation's whole life.

## The platform

`install` brings the platform's services up on the foundation, and `upgrade` moves them to another release. Both run on
your machine, from a clone of fabrika's repository with the release's tag checked out and nothing changed in it: the
images are built from that commit, and the templates come from its code. They need `git` 2.38 or newer, the Azure CLI,
and Bun at the version in the clone's `.bun-version`. After every checkout, before the command:

```bash
bun install --frozen-lockfile
```

The dependencies of another release would stop the command, or run it with code the release was not tested with.
Without `--frozen-lockfile` the install may change `bun.lock`, and the command then refuses the checkout.

1. Choose three host names for IAM, the console and Operations, each of at least three labels and none the apex of its
   zone, such as `id.apps.example.com`.
2. Give yourself two roles that owning the subscription does not bring. `Key Vault Secrets Officer` on the platform's
   resource group, to write the vaults. `Container Registry Repository Writer` on the registry, to push the platform's
   two images: a build in the registry pushes as whoever started it. The second one lets you write every repository; a
   condition that names `fabrika/platform/` is enough. A new role takes minutes to work.
3. Sign in with `az login`, to the subscription's tenant.
4. Put the credentials into the environment, not on the command line: the database administrator's password as
   `FABRIKA_AZURE_DATABASE_ADMIN_PASSWORD`, and with single sign-on the client's secret as
   `FABRIKA_IAM_OIDC_CLIENT_SECRET`. In a shell, `read -rs NAME && export NAME` keeps a value out of its history.
   To admit accounts of one organization only, export `FABRIKA_IAM_OIDC_REQUIRED_CLAIMS` too, for Google
   `{"hd":"example.com"}`.
5. Run the install:

   ```bash
   bun packages/cli/src/index.ts platform install --provider=azure \
     --coordinates=outputs.json --base-image=<image@sha256:...> --environment=production \
     --iam-host=<host> --control-host=<host> --operations-host=<host>
   ```

   It stops the first time, before it changes anything, and prints the DNS records to make: for each host a CNAME
   straight to the proxy's name in Azure, and a TXT record at `asuid.<host>` with Azure's code. Make them without a
   CDN's proxy in between, and keep them: the certificates are renewed with them. If the zone has CAA records, one must
   allow `digicert.com`.
6. Run it again once the records answer. It says what it will do and asks once, then writes the vaults, builds the two
   images, sets the database up, deploys the services and the proxy, and waits for the certificates. The
   images and the certificates take most of the time. Last, it registers the console and IAM with IAM.
7. Admit the first administrator:

   ```bash
   bun packages/cli/src/index.ts platform admin --provider=azure --coordinates=outputs.json --email=<address>
   ```

   It reads IAM's provisioning key from IAM's key vault with your sign-in and calls IAM at its public host. With a mail
   service the enrollment is emailed. Without one its URL is printed once, alone on the standard output: it sets the
   first password, so hand it over as you would a password. With single sign-on alone there is none, and the
   administrator signs in with that address. Run it again as often as you need: it admits nobody twice, and replaces an
   enrollment nobody used only with `--reissue`. Run it from the checkout the installation was last brought to: it
   registers the console's and IAM's vocabulary of the release checked out.

8. Hand the upgrades to a repository of their own, the sidecar. You need `gh` signed in, and your Azure sign-in still
   needs the right to make and assign roles in both groups:

   ```bash
   bun packages/cli/src/index.ts platform init --provider=azure --coordinates=outputs.json \
     --base-image=<image@sha256:...> --repo=<owner>/<name> --tag=<the installed release> \
     --checkout=<a folder outside this checkout>
   ```

   It asks before each step: it creates the private repository and pushes its workflow, deploys the identity
   `fabrika-deployer` with its rights, writes four variables to the repository's GitHub Environment, named after the
   installation's, and starts the first run. No key is stored anywhere: Azure lets in a job of that repository in that
   Environment alone. **Add the required reviewer** with the command it prints: whoever runs the workflow can run code as
   any of the platform's services. From then on bump `fabrika.ref` to a newer tag and push. Run `init` again, from the
   new release, when an upgrade is refused with `AuthorizationFailed`, or when you have deployed the foundation again.
   Within some ten minutes of `init` a refusal (`AADSTS70021`, `AuthorizationFailed`) may only mean that Azure does not
   know the new identity yet: wait and run the workflow again first.

**A run that stopped is run again**: every step finds what is there. Once the services exist `install` refuses and names
`upgrade`, which finishes it. Do not run two at once.

**An upgrade from your machine** takes the file of the outputs and the base image alone. Everything else it reads from the record in the
setup's key vault (`installation-record`), which the install wrote. Check out the new release's tag first and
install its dependencies; the question names the tag it found:

```bash
bun install --frozen-lockfile
bun packages/cli/src/index.ts platform upgrade --provider=azure --coordinates=outputs.json --base-image=<image@sha256:...>
```

It sets the database up again before any service moves, and the old services serve until the new ones are ready. If one
never gets ready the run stops there, and the old one goes on serving.

**To change how people sign in, or the mail**, write a new version of the record, or of the credential in its service's
vault, and run `upgrade`. The claims a sign-in must carry are `OIDC_REQUIRED_CLAIMS` among the values of `iam` in the
record's `bringUp`, a JSON object written as text. A variable you change on a container app is overwritten by the next upgrade. The hosts and the
environment's name cannot be changed yet.

**Back the vaults up.** Control's vault key, IAM's keys and the record are made once and never again. Without them a
restored database cannot be read, and no run makes a lost one anew.

## Control's rights

- A custom role on the applications' resource group, made by the template, with the actions Control's clients call and no
  other: reading and writing container apps and jobs, starting and stopping a job, managed environments and their
  managed certificates, subnets of the network, user-assigned identities, the setting that sends a namespace's logs to
  the group's workspace, PostgreSQL servers with the right to join them to their DNS zone, containers of the group's
  storage accounts (not what is in them), and the registry's runs with their source upload and log. It holds no
  wildcard, no delete, no role assignment, and nothing that writes the registry itself or reads a credential of it. It may write any PostgreSQL server of that group, its administrator's password
  among it, so put no other server there. It may read the workspace's shared keys, which Azure asks
  for with that setting; the workspace takes no key, and Control may not change that. Each action's name
  is from Microsoft's documentation and unverified: a wrong one refuses a call of Control's and grants nothing more.
  The role still covers every container app, job and identity of that group, whoever made it. It gives nothing in the
  platform's group, where the platform's identities are.
- `Role Based Access Control Administrator` on the registry, under a condition: Control may assign and remove one
  role only (`Container Registry Repository Reader`), only for service principals, and never for a platform service's
  identity: it cannot take a service's right to pull its image. Control gives that role to each environment's identity
  under a second condition that names the environment's own repository.
- The same administrator's role on the account of the applications' files, under the same condition with another role:
  `Storage Blob Data Contributor`, only for service principals, and never for a platform service's identity. So Control
  can let an application's identity in, and cannot let in its own. Control gives the role on one environment's container
  each time. It could give it on the whole account: the condition cannot tell the two apart.
- `Container Registry Repository Writer` on the registry, under a condition: Control's identity reads and writes the
  applications' repositories (those starting `fabrika/apps/`) and no other. A build runs in the registry as its
  caller, Control, because in this registry's mode a run has no access to the registry of its own; this role is what
  lets it push the image it built.
- `Container Registry Repository Reader` on the registry, under a condition: the platform's own images (those starting
  `fabrika/platform/`), which IAM's, Operations' and the proxy's identities may read too. None of the three may do
  anything else in the registry, and Control cannot write there.
- `Storage Blob Data Contributor` on the container of the run logs, in the platform's group. Control's identity holds
  nothing else in that group.

The registry is in the `AbacRepositoryPermissions` role assignment mode, the only one that honours a condition on a
repository. In that mode the classic `AcrPull` and `AcrPush` roles grant nothing.

## Control's variables

Control's process reads these at start and refuses to start if any is missing. `install` sets them all from the
foundation's outputs:

- `FABRIKA_AZURE_CLIENT_ID`, `FABRIKA_AZURE_SUBSCRIPTION_ID`, `FABRIKA_AZURE_RESOURCE_GROUP`,
  `FABRIKA_AZURE_LOCATION`, `FABRIKA_AZURE_REGISTRY`, `FABRIKA_AZURE_VIRTUAL_NETWORK`, `FABRIKA_AZURE_FILES_ACCOUNT`: the
  deployment's outputs of the same names.
- `FABRIKA_AZURE_BASE_IMAGE`: the Bun image applications build from, pinned by digest.
- `FABRIKA_AZURE_PROXY_REPOSITORY`, `FABRIKA_AZURE_PROXY_COMMIT_SHA`: the public platform repository and the commit of
  the release being installed. A new namespace's proxy is pinned to them, and an upgrade does not move that pin
  ("A namespace").
- `FABRIKA_AZURE_PROXY_IAM_URL`, `FABRIKA_AZURE_PROXY_IAM_KEY`: IAM's public origin, which every namespace's proxy asks,
  and the key IAM knows a proxy by. The key is a credential: `install` puts it into Control's vault, and Control writes
  it into each proxy's app as a secret.
- `FABRIKA_AZURE_DATABASE_KEY`: what the password of every namespace's database server is derived from, a credential.
  `install` makes it once in Control's vault. **It must never change or be lost while a namespace has a database**:
  Control could sign in to none of them, and a run of `install` or `upgrade` that finds it gone stops. So there is no
  rotation yet, of the key or of one server's password, not even after a leak.
- `IDENTITY_ENDPOINT` and `IDENTITY_HEADER`: Container Apps sets both in a container whose app holds an identity.

## A namespace

A namespace is created through Control (the console; `fabrika namespace` has no Azure options yet), with the `cheap`
preset and the address prefix of its subnet, `{ "subnetPrefix": "10.80.1.0/27" }`, a /23 to /27 inside the
virtual network's range that no other subnet overlaps (Azure refuses an overlap). The range's first /24 is taken by the
namespaces' databases. Control makes the subnet and the managed environment and waits for it, which takes minutes. A
second option, `databaseSku`, is the size of the namespace's database server (see below).

**After each upgrade of the platform, move every namespace's proxy to it.** The upgrade itself leaves the proxies as they
are, so a fix of the proxy reaches your applications only then:

```bash
fabrika control namespaces update --namespace=<id> --proxy-source=current
```

Control builds the proxy from the installation's commit and starts it, which takes minutes; the old one is meant to
serve until the new one is ready (not tried on Azure yet). No application of the namespace can be deployed meanwhile. The
command also repairs a namespace that failed on its old proxy. There is no way back to an older commit.

Removing a namespace deletes nothing in Azure: delete its proxy's app first (`p…`), then the managed environment, the
subnet, the pull identity of the proxy (`fabrika-proxy-…`), and its database server if it has one. **Azure deletes a
server's backups with it**, so take a dump first if anyone may still ask for the data.

Removing an application environment likewise leaves its pull identity, and its files with their identity. Deleting an
identity by hand leaves its role assignment, on the registry or on the files' container: delete the assignment too (it
shows there as an unknown principal).

The logs of every namespace go to one Log Analytics workspace of the applications' group, `fabrika-applications`. Put no
other Log Analytics workspace into that group: Control's role lets it read the keys of any workspace there.

## A namespace's database

A namespace has one PostgreSQL 18 Flexible Server, shared by its applications, and gets it only when the first of them
needs a database: for its own tables, or for scheduled jobs, webhooks, relays, rate limits or notifications, which the
framework keeps there. A namespace without one pays for none. Azure takes minutes to make it. Its name is on the namespace's page
in the console. Two applications that must not share a server belong in two namespaces.

**What it costs.** At Microsoft's list prices for Germany West Central (an estimate, without tax or discounts; check the
current price list), the default size, `Standard_B1ms` with one vCPU, 2 GiB of memory and 32 GiB of storage, is about
19 USD a month for each namespace that has a database, whether it is used or not. `Standard_B2s` is about 62 USD.
Storage grows by itself when it fills up, and never shrinks.

**The size** is chosen at the namespace's plan: `{ "subnetPrefix": "…", "databaseSku": "Standard_B2s" }`, a size of the
burstable (`B…`), general purpose (`D…`) or memory optimized (`E…`) tier. The default takes 50 connections, 15 of them
kept by Azure, for all the namespace's applications together. Each application holds at most 5, and 5 more while a deploy
replaces it, so the default carries about five of them. To change the size later, change it on the server in
Azure, which restarts it; Control never changes or deletes a server it made, so your change stays. High availability and
longer backups are changed there too.

**Its backups** are daily, kept 7 days, in the installation's region, with a restore to any point within them. Azure
restores into a new server. If a server is lost, restore it under the same name, in the same subnet and DNS zone: Control
puts no empty server in place of one that has served, and stops with a message instead. The server has no delete lock;
add one in Azure if you want it, Control does not need the right to delete.

If the server cannot be made (Azure does not offer the size in the region, or a quota is spent) or is stopped, the
namespace's page says why, with Azure's error code. Only the applications with a database cannot be deployed then; the
others are not affected. Every reconcile tries again, so raise the quota or start the server and reconcile. A server
that Azure accepted and still does not show after 15 minutes is reported the same way; until it is there, every deploy
in the namespace first waits those 15 minutes for it. The size is chosen only at the plan: if the region does not offer
it, plan another namespace with another size.

The servers of all namespaces are in one subnet (`databases`) with no public endpoint. An application of any namespace
can open a connection to any of them; what stops it is that each server has its own passwords. Within one namespace the
applications are not closed to each other: the job that migrates an application's schema runs that application's image
with the server administrator's password.

## An application's files

An application that stores files gets a container of its own in the account of the applications' files, for each of its
environments, and an identity of its own whose one right is on that container (`e…` and `fabrika-files-…`). Its deploy
makes both, and the application alone runs as that identity: the job that migrates its database does not. The
application must use `@fabrika/app` 0.9.0-dev.110 or newer.

**A file kind with `scan: true`** is scanned for viruses in the application's own container, by ClamAV. That needs memory,
so the container is twice the size of another application's (1 vCPU and 2 GiB) and costs twice as much. The container
downloads new virus signatures from `database.clamav.net` at start and twice a day. If it cannot for three days, new files
wait unserved until it can, and Operations reports `signatures_stale`.

**Right after an environment's first deploy with files, an upload or a download may fail**: Azure can take up to ten
minutes to apply a new right. The deploy asks for it before the build, so most of that time is usually over by then. If
files still fail later, check that the identity holds `Storage Blob Data Contributor` on the container.

**Bringing files back.** A deleted or overwritten file can be brought back for 7 days, by someone with
`Storage Blob Data Contributor` on the container. The application's right includes deleting its whole container, which
can be brought back for the same 7 days. **Do that before you deploy the application again**: a deploy makes an empty
container where it finds none, and Azure brings a container back only while its name is free. Then deploy, which gives the
right again.

Nothing deletes a container or its identity: not a release that dropped its files, and not the removal of the
environment. An environment registered again under the same names **in the same namespace** finds its files, so delete the
container by hand when they must be gone, and the identity with it. In another namespace it starts with an empty container,
because both names end with 16 digits that stand for the namespace. The same holds for a namespace made again under a
removed one's name: it is the same namespace to its applications' files.

## Names an application's variables may not take

A deploy is refused when a variable or a secret of the application has a name that belongs to the platform
(`FABRIKA_…` ones the platform manages), to Azure (`IDENTITY_ENDPOINT`, `IDENTITY_HEADER`, `MSI_ENDPOINT`,
`MSI_SECRET`), or to the runtime itself: `BUN_…`, `PATH`, `HOME`, `LD_PRELOAD`, `HTTP_PROXY`, `HTTPS_PROXY`,
`SSL_CERT_FILE`, `NODE_TLS_REJECT_UNAUTHORIZED`, `NODE_EXTRA_CA_CERTS` and a few more. Such a value would run code or move traffic that no commit
of the application shows. The message names the variable: delete it, or rename it if the application's code reads it.

## An application's domain

The namespace's proxy serves each application on the domain it was registered with. The namespace's page in the console
shows where each domain stands and its two DNS records, which you make in the domain's zone:

1. A CNAME of the domain straight to the proxy's name in Azure, not through a CDN's proxy. So the domain cannot be the
   apex of its zone.
2. A TXT record at `asuid.<domain>` with Azure's code.

If the zone has CAA records, one must allow `digicert.com`. Once both records answer, reconcile the namespace: Control
puts the domain on the proxy, asks Azure for the certificate and binds it, usually within minutes. Reconcile again if
it is still waiting for its certificate. Until then the domain does not answer over HTTPS; the other domains are served
meanwhile. Keep both records: Azure renews the certificate by them.

If a certificate failed, the page says so and names it. Correct the records, delete that managed certificate from the
namespace's managed environment, and reconcile. A domain whose application left is taken off the proxy, but its
certificate stays in the managed environment for you to delete.

## What keeps a namespace closed

Not the network. Every namespace's subnet is in the one virtual network, with no network security group, and subnets
of one network route to each other by default. Each managed environment is external, so it has a public inbound
address from its first day. What keeps an application from being reached is only that every app Control renders,
except the namespace's proxy, has internal ingress, which Container Apps limits to the app's own managed environment.
That is from Microsoft's documentation and nobody has seen it here. If the live check fails, the fix is a deny rule
between namespace subnets.

Outbound traffic of an application is not restricted: it reaches the internet, and anything else that is ever put
into this network.

## What to check first on a live installation

The list is kept in `docs/reference/azure-platform.md`, "What the first live installation should check first". The
ones this page depends on: that an application's code gets no token for its pull identity; that a pull through the
conditioned role works and another environment's repository is refused; that an application of one namespace is
unreachable from another namespace and from the internet; that the custom role admits every call Control makes; and
what a second deployment of the template does to the subnets.
