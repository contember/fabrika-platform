# Installing fabrika on Zerops — the operator's guide

From an empty Zerops account to a serving application with invited people. This guide ships with the CLI, so it matches the
release you run. It gives the order and the traps. Each command's flags are in its own help, and that text
is authoritative:

```bash
fabrika platform --provider=zerops --help
fabrika control --help
```

Run the steps in order and check each one before the next. Every command refuses a missing value with a
message that names the flag or the variable to set. Read the message: it names the fix.

## Before you start

**Ask the human for these first.** You cannot produce them, and each one blocks a later step:

| What                                                                                     | Needed at  |
| ---------------------------------------------------------------------------------------- | ---------- |
| A Zerops PERSONAL access token of a client OWNER, generated in the Zerops GUI            | step 1     |
| A verified Zerops account (credit topped up once); an unverified one owns ONE project    | step 5     |
| A `gh` login allowed to create a repository in the organization that owns it             | step 3     |
| The administrator's e-mail address, and the human to open the enrollment URL             | step 2     |
| For a PRIVATE application repository: the GitHub App connected in the console            | step 5     |
| The fabrika release tag to install: the newest release (step 0); a branch is refused     | steps 0, 3 |
| The five decisions below                                                                 | steps 1, 5 |
| Single sign-on only: the identity provider's issuer, client id and secret, and its admin | steps 1, 2 |

The identity provider's admin is whoever can register the redirect URI that step 1 prints at its end; single sign-on
fails until it is registered.

The personal token comes from the Zerops GUI, Settings → Access Tokens Management
([app.zerops.io/settings/token-management](https://app.zerops.io/settings/token-management)). It has the person's full
access and is shown once: the human saves it into a `0600` file.

Every namespace is a Zerops project of its own, so the first one fails with `clientProjectCountLimitExceededTopUp`
on an unverified account (observed 2026-10-15). Zerops' documentation allows such an account two projects; count one for
the installation and one for each namespace, so `stage` and `prod` make three. Only a real top-up lifts the limit, not a
promotional credit. Its smallest amount is in [Zerops' billing docs](https://docs.zerops.io/billing/overview).

Also needed on the machine: [Bun](https://bun.sh) ≥ 1.3, `git`, `gh`, `curl` and `jq`.

## Decisions: ask the human, with the prices

Each choice trades price against stability, and two of them cannot be undone. Show the human this section
and let them choose; do not pick for them. Prices are Zerops' list prices as of 2026-10-15
([zerops.io/pricing](https://zerops.io/pricing)): a shared core $0.60, a dedicated core $6.00, RAM $3.00 per
GB, disk $0.10 per GB and object storage $0.01 per GB, each per 30 days and billed per minute. A Lightweight
project core is free (15 build hours, 100 GB egress); a Serious one is $10 (150 build hours, 3 TB egress, a
highly available balancer). The figures below are the idle FLOOR. Every service scales up under load, to 8
cores and 48 GB per container, and costs more while it does.

**1. Platform tier** (`platform install --tier`, step 1). Cannot be changed later: a project's core package
is upgrade-only, and the data services differ.

| Tier              | What runs                                                                                                                                                                           | Idle floor  | Fails when                                       |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- | ------------------------------------------------ |
| `light` (default) | Lightweight core. Two single-node PostgreSQL (`oltp-hobby`): `db` for IAM and control, `operationsdb` for Operations; one shared bucket; one container each.                        | about $7.50 | any one container or `db` is down: sign-in stops |
| `standard`        | Serious core. HA PostgreSQL (3 nodes, `oltp-production`, dedicated CPU) for IAM and control; a second HA PostgreSQL and bucket for Operations; two containers of IAM and the proxy. | about $100  | survives the loss of one node of each            |

Most of `standard`'s price is the identity database's dedicated floor (about $72). `light` is right for an
evaluation and a small fleet that tolerates an outage; `standard` for sign-in that must stay up.

**What a lost node costs.** Zerops has no point-in-time recovery. Its backups are logical dumps of a whole
database service, daily between 00:00 and 01:00 UTC unless the service sets another schedule, and a restore is
manual (download, then `pg_restore`). A single-node PostgreSQL whose node fails loses everything written since
its last backup and stays down until someone restores it. An HA PostgreSQL (three nodes) keeps both its data and
its service. Zerops documents that a deploy starts the new container before it stops the old one, so a deploy
should not take a one-container runtime down; neither that nor how fast Zerops replaces a container lost with its
node is measured here. `platform install` and every `platform deploy` set the platform database `db` (users,
grants, deploy records) to back up hourly, unless someone chose another schedule; a light installation created
before `operationsdb` existed keeps its schedule. Hourly backups may shorten how far back the restore points
reach: if Zerops tags each one `daily`, the retention's daily count counts hours. Check `db`'s retention in the GUI. Operations' own `operationsdb`
keeps the daily default: its error history does not need that schedule.

**Presets.** The choices below combine into three shapes. Prices are the idle floor for three applications in
one production namespace; an application with a database runs at a 0.25 GB floor, about $1.35 per container.

| Preset     | Platform tier | Production namespace                                                                                | Idle floor | A lost node costs                                                 |
| ---------- | ------------- | --------------------------------------------------------------------------------------------------- | ---------- | ----------------------------------------------------------------- |
| evaluation | `light`       | `cheap`, single-node PostgreSQL, one container each                                                 | about $14  | the data written since that database's last backup, and an outage |
| data       | `light`       | `cheap` with `--postgres-type=postgresql:ha@18 --postgres-profile=oltp-staging`, one container each | about $24  | applications' data survives; platform data since its last backup  |
| stable     | `standard`    | `cheap` HA as above, `--core-package=SERIOUS`, two containers of each application                   | $125+      | a short failover; the namespace proxy has one container           |

A staging namespace (`cheap`, single-node) adds about $9 to any of them.

**2. Namespace preset** (`control namespaces create --preset`, step 5). A namespace is the Zerops project
applications run in. Each one adds its own proxy, about $1.08. A `cheap` namespace's shared PostgreSQL is
single-node unless `--postgres-type=postgresql:ha@18` asks for HA (about $11 at `--postgres-profile=oltp-staging`; the two flags go together);
the type is fixed once the namespace exists, the profile is not.

| Preset          | Where an application's database lives                                   | Use with                             |
| --------------- | ----------------------------------------------------------------------- | ------------------------------------ |
| `cheap`         | One shared single-node PostgreSQL in the namespace, about $1.45 for all | `fabrika.cheap.config.ts`            |
| `mid` (default) | Each application imports its own database into the namespace            | `fabrika.config.ts`                  |
| `full`          | The namespace belongs to ONE application (`--exclusive-app=<id>`)       | an application that must be isolated |

**3. The application's database** (the application's `fabrika.config.ts`, before step 5). The example
declares `postgresql:single@18` at `oltp-hobby`, about $1.45, plus its runtime at about $1.35 per
container (a deploy raises the floor of an application with a database to 0.25 GB). `postgresql:ha@18` survives a node failure: about $11 at `oltp-staging` (shared CPU), about $72 at
`oltp-production` (dedicated). Single to HA later means a new service and a data migration.

**4. Namespace core package** (`--core-package=LIGHT|SERIOUS`, step 5). `LIGHT` is free and the default on
every environment. `SERIOUS` adds $10 per namespace and a highly available balancer in front of its proxy,
and it can never be downgraded again.

**5. Sign-in method** (`platform install --auth-methods`, step 1). Free either way. `password` (the default)
needs nothing else: each person sets a password from an enrollment link. `oidc,password` adds single sign-on through
the organization's OpenID Connect identity provider beside it, and `oidc` alone removes passwords. `email` beside
either (`password,email`) lets people sign in with a link or a code sent by e-mail; it needs a mail provider, and an
administrator allows it in the console, for one person or for every external one. Single sign-on
needs the provider's client (see Before you start). Who it admits is step 4 of "Turn on single sign-on" below,
which also turns it on or off later by hand.

## Secrets: rules for an agent

- Every credential is read from the ENVIRONMENT ONLY. No command takes one as a flag.
- Never print a credential, never put one in a command line you echo, never commit one.
- `platform install` writes every credential it creates to `--secrets-file`, mode `0600`, before it places
  the first one. That file is the ONLY readable copy. Zerops stores them as sensitive variables and answers
  `REDACTED` when they are read back, so never try to read a secret from the Zerops API, and never ask the
  human for sudo mode to do it. Back the file up where the human keeps credentials.
- Load the file in a subshell, so its integration token never replaces the personal one in your shell:
  `( set -a && . <secrets file> && set +a && fabrika … )`.
- Keep any other credential in its own `0600` file (`umask 077` first) and pass it as `NAME="$(cat <file>)"`.
  Check a file with `wc -c`, never with `cat`.

## Step 0. Get the CLI at the release tag

`platform install` and `platform deploy` upload the source of the checkout the CLI runs from, and refuse
anything else (`--source-dir`). So the bring-up runs from a clean clone at the tag, not from a CLI installed
with `bun add --global`:

```bash
git clone --depth 1 --branch <tag> https://github.com/contember/fabrika-platform.git fabrika-platform
cd fabrika-platform && bun install --frozen-lockfile
```

In this guide, `fabrika` means `bun <clone>/packages/cli/src/index.ts`. Do not edit the clone: a dirty
checkout is refused, and a local commit is not on GitHub, so namespaces cannot fetch it.

Install a released tag, not a branch: the one marked Latest at
[github.com/contember/fabrika-platform/releases](https://github.com/contember/fabrika-platform/releases), unless you
were given another. A tag with a suffix, such as `-dev.7`, is a prerelease. Read this guide from the clone at that tag:
the one on `main` may describe what is not released yet. Every application build fetches `@fabrika/check` at the version of the
checkout, so `install` and `deploy` refuse a checkout whose version npm does not have yet: `this checkout is
version X, which is not published yet`. A `main` between a release's version bump and its publish is such a
checkout.

## Step 1. Install the platform

```bash
export FABRIKA_ZEROPS_ACCESS_TOKEN="$(cat <personal token file>)"
curl -s -H "Authorization: Bearer $FABRIKA_ZEROPS_ACCESS_TOKEN" \
  https://api.app-prg1.zerops.io/api/rest/public/user/info | jq '{email, clients: [.clientUserList[] | {clientId, name: .client.accountName, role: .roleCode}]}'
fabrika platform install --provider=zerops --create-project --client-id=<clientId> --env=<installation env> --tier=<light|standard> \
  --secrets-file=<path outside the clone> --source-dir=. --yes > install.log 2>&1
```

- Check the token kind first. The `email` of a personal token is the person's address, and its `role` on the
  client is `OWNER`. An `email` of `token-<id>@zerops.io` is an INTEGRATION token. The install refuses one before
  it creates anything, because an integration token may not mint the token the control plane needs. Ask the
  human for a personal token instead.
- Run it from the clone root. It runs for many minutes: it imports the tier's services, builds the proxy
  once to learn the public hosts, then deploys everything.
- `--yes` is required when stdin is not a terminal.
- `--env` names the INSTALLATION, for example after your organization. Its Zerops project is
  `fabrika-<installation env>`, and step 3 takes the same name. It is not an environment of your applications:
  those get their own names in step 5, and one installation serves both `stage` and `prod`. `local` is refused.
- `--secrets-file` names a NEW file outside the clone, for example `~/fabrika-<installation env>.secrets.env`. An existing
  file is refused. The log prints no credential.
- The project id is printed BEFORE the long wait. If the run is interrupted, re-run with
  `--project-id=<id>` instead of `--create-project`.
- A project that already holds generated secrets is refused. Do not try to force it: a second bring-up
  over the same project would destroy the vault key. Start over in a new empty project.
- The account must be in the default region, or set `FABRIKA_ZEROPS_API_URL` for every command.
- Mail is optional. Without `--email-provider` the installation sends no mail. With one, add
  `--email-provider=<provider> --email-from=<address>`, optionally `--email-from-name=<name>`, and export the
  provider's variables from their own `0600` files. `fabrika platform install --provider=zerops --help` lists the
  providers and their variables, each named after its provider (for Resend `FABRIKA_EMAIL_RESEND_API_KEY`). They have no flag. The install writes the set on `iam` and `control`, the credentials sensitive. They
  are the human's own, so they are not copied into the secrets file.
- Sign-in is password only unless `--auth-methods` says otherwise. For single sign-on from the start, add
  `--auth-methods=oidc,password --oidc-issuer=<issuer URL> --oidc-client-id=<client id>` and export
  `FABRIKA_IAM_OIDC_CLIENT_SECRET` from its own `0600` file; it has no flag. The install writes the client on `iam`,
  the secret sensitive and not into the secrets file. To admit accounts of one organization only, export
  `FABRIKA_IAM_OIDC_REQUIRED_CLAIMS` as well, for Google `{"hd":"example.com"}`. The IAM host exists only once pass 1 has run, so the log
  ends with a `REGISTER THE REDIRECT URI` box: register that URI at the identity provider. `--auth-methods=oidc`
  turns password sign-in off, and step 2 then admits the administrator without an enrollment. To add single sign-on later, see
  "Turn on single sign-on" below.

**Check.** The log ends with the `Hand off` step: where the credentials are, `The console answers at
https://<console host>`, and an `ADMIT YOURSELF` box that holds the step 2 command with `--iam-host` filled
in. The secrets file exists with mode `0600`. The three hosts are printed earlier, right after pass 1, as
`✓ iam <host>`, `✓ console <host>` and `✓ operations <host>`. Write them down.

## Step 2. Admit the first administrator

```bash
( set -a && . <secrets file> && set +a && \
  fabrika platform admin --provider=zerops --email=<address> --iam-host=<IAM host from step 1> )
```

Without a mail provider it prints one enrollment URL and the time it expires. Nothing is e-mailed then, so
do not tell the human to wait for a message. The URL is a credential: give it to the human only, and do not
log it. The human opens it, sets a password and signs in at the console origin. With a mail provider, IAM
e-mails the enrollment instead, and the command reports the address and the expiry. On an installation without
passwords (`--auth-methods=oidc`) it issues no enrollment: it reports that the administrator signs in with single
sign-on and exits 0. The identity provider must vouch for the same e-mail address.

The URL is valid for ONE HOUR. Hand it over at once. A re-run creates nothing new: while the enrollment is
unused it only reports that one is outstanding, and it never prints the URL again. To get a new URL, after
expiry or after a lost one, run the same command with `--reissue`. It replaces the old enrollment, so the old
URL stops working.

## Step 3. Create the sidecar repository

The sidecar is a GitHub repository the operator owns. Its workflow runs `platform deploy` at the pinned tag.

The installation from step 1 already runs, and the sidecar is what upgrades it later (step 6). But `init`
triggers the workflow, and its run redeploys every platform service, control included. A deploy that is in
flight when control restarts fails, and its log names no reason. So run this step BEFORE step 5, and wait for
its run to end before the first `control deploy` (see the check below). Step 4 can run meanwhile.

`init` takes the integration token step 1 minted, never the personal one. The secrets file holds it as
`FABRIKA_ZEROPS_ACCESS_TOKEN`, beside the provisioning key. Run `init` from a directory that is NOT inside
any git repository. The fabrika clone is a repository, and a home directory under dotfiles version control is
one too. Otherwise pass `--checkout=<dir>` outside one:

```bash
( set -a && . <secrets file> && set +a && \
  fabrika platform init --provider=zerops <installation> --repo=<owner>/<name> --tag=<tag> \
  --project-id=<project id> --env=<installation env> --yes < /dev/null )
```

- `<installation>` names the installation on GitHub's side: the repository's GitHub Environment and the local
  checkout, `fabrika-zerops-<installation>`. The installation env from step 1 is a good name for it.
- `--repo` is required: the repository in your own organization or account that `init` creates, private, when it does
  not exist. `<owner>/fabrika-zerops-<installation>` is the usual name.
- Keep the local checkout path. `platform upgrade` needs it later (`--sidecar=<dir>`).
- `--tag` is written only into a NEW sidecar. An existing one keeps its `fabrika.ref`. When that pins another
  tag, `init` writes the GitHub Environment and then refuses to trigger the run, which would deploy the other
  tag. Its message names the fix: `fabrika platform upgrade --provider=zerops --to=<tag> --sidecar=<dir>`.

**Check.** The `platform` workflow run in the sidecar repository ends green. Wait for it before step 5:

```bash
gh run list --repo <owner>/<name> --workflow=platform.yml --limit=1   # its id, status and conclusion
gh run watch <run id> --repo <owner>/<name> --exit-status              # returns when the run ends; non-zero if it failed
```

## Step 4. Mint a machine key for `fabrika control`

```bash
( umask 077 && mkdir -p ~/.fabrika && set -a && . <secrets file> && set +a && FABRIKA_IAM_RPC_URL=https://<IAM host> \
  fabrika control key issue --label=<name> --permissions=app.manage,namespace.manage,deploy.trigger,deploy.read \
  --expires-in=2592000 > ~/.fabrika/control.key )
wc -c ~/.fabrika/control.key && ls -l ~/.fabrika/control.key
```

The secrets file supplies `FABRIKA_IAM_RPC_KEY` and `FABRIKA_IAM_PROVISIONING_KEY`.

- stdout carries the key and nothing else; the credential id goes to stderr. Keep the redirect inside the
  `umask 077` subshell: `control.key` is then created with mode `0600` (`-rw-------`). Outside it, the file
  is readable by other users.
- Keep the key at this fixed path, outside every repository. The commands of step 5 run in the application's
  repository, and a key file there is one `git add` away from GitHub. If your home directory is itself under version
  control, make sure `~/.fabrika` is ignored there.
- `FABRIKA_IAM_RPC_URL` is IAM's PUBLIC `https://` origin. The private `http://iam:3000` answers only inside
  the Zerops project.
- A key expires after at most 30 days. Mint a new one when it does.
- This key cannot set an application's secrets. If your application declares any, a person sets their values in the
  console, or you add `secret.manage` to `--permissions` for `control apps secrets put`.

For every `fabrika control` command from here on:

```bash
export FABRIKA_CONTROL_URL=https://<console host>
FABRIKA_CONTROL_KEY="$(cat ~/.fabrika/control.key)" fabrika control apps list
```

**Check.** On a fresh installation `apps list` prints `no applications registered yet` (on stderr) and
exits 0. An authentication error means the key or the console origin is wrong.

## Step 5. Deploy the first application

The example is [`contember/fabrika-example-zerops`](https://github.com/contember/fabrika-example-zerops).
Its `fabrika.config.ts` places the app with its own database (`mid` preset), and `fabrika.cheap.config.ts`
places it on the namespace's shared PostgreSQL (`cheap` preset). Use the config that matches the preset.

**An application of your own** starts from that example, or from nothing with `packages/app/skill/references/start.md`
in the fabrika clone; `app-setup.md` beside it lists the files a repository needs. To see it before any deploy, run
`bun run build:web` when it has a web part, then `bunx fabrika app dev`: it serves the application on
`http://127.0.0.1:3000`, and `/__fabrika/dev` picks who you are. An application with a database needs a local PostgreSQL,
named in `FABRIKA_TEST_POSTGRES_URL`.

**Start on `stage`.** `<env>` below is the APPLICATION's environment, a name of its own: it need not be the
installation's from step 1, but the namespace and the application must use the same one. Use `stage` for the first
deploy. On an environment named `prod` a key can neither register an application nor deploy one without a person's
approval, so production comes last, in "Go to production" below.

**Repository access decides how you register** (step 5.2). Check it first:
`curl -s -o /dev/null -w '%{http_code}\n' https://api.github.com/repos/<owner>/<name>`.

- `200`: the repository is public. Register it with `--installation-id=none`. Control reads it without a token,
  or with the organization's GitHub App once that App is connected and installed on the repository.
- `404`: GitHub hides it from an anonymous caller, so it is private (or the name is wrong). `register` refuses
  it with `--installation-id=none`. Ask the human to connect the GitHub App in the console first (Settings →
  Source, a browser flow), then register without `--installation-id`.

**Use the installation's release in the application.** The application's `@fabrika/*` packages, the CLI
among them, must be exactly the version of the tag you installed: for `v1.2.3`, `1.2.3`, not a range such as
`^1.2.3`, which resolves a later patch. Another version can build a manifest this installation's control
refuses or reads differently. The example's `main` pins the latest release; for an older installation, from
the fabrika clone of step 0, run `bun scripts/release.ts example-pin <application checkout> --tag=<tag>`. It
pins every `@fabrika/*` package exactly and commits nothing. Run `bun install` in the application repository,
then commit and push `package.json` and `bun.lock`. Check that every `@fabrika/*` package, the transitive ones
included, is the tag's version: `bun pm ls --all | grep @fabrika/`. Releases up to v0.4.6 name their own
`@fabrika/*` dependencies by a range, so a transitive one can still resolve a later patch of that line. Then
install the newest patch instead (step 6 upgrades an installation).

**Build on a Bun that reads `bun.lock`.** The platform build runs `bun install --frozen-lockfile` on the
`build.base` of the application's `zerops.yaml` (`alpine/bun@1.3` when it names none), and an older Bun cannot
read a newer lockfile. A `bun.lock` that Bun 1.4 creates or regenerates has `"lockfileVersion": 2` (Bun 1.4 keeps
an existing version 1 lockfile at 1), which Bun 1.3 refuses, so the build fails with
`Unknown lockfile version ... lockfile is frozen`. Read the version with `head -2 bun.lock`. Versions 0 and 1 build
on `alpine/bun@1.3`, the oldest Bun base Zerops offers; version 2 needs `alpine/bun@1.4` or later. Raise
`build.base` to `alpine/bun@1.4`, or regenerate `bun.lock` with the base's Bun (delete it and run `bun install` with
Bun 1.3), which resolves every dependency afresh. `fabrika app build` and `app register` refuse a base that cannot
read the lockfile and name the one to use. A deploy checks the committed `bun.lock` against the base it builds on
(the commit's, when the commit changed `zerops.yaml`) the same way, so a lockfile regenerated after registration fails the run with that message before the build starts.

1. **Create a namespace** with the preset and core package the human chose (see Decisions). Without a
   custom domain bound to its proxy, pass `--public-access=zerops-subdomain`; the default is
   `custom-domain`, which serves no host until you bind one ("Bind a custom domain to an application" below).
   The access mode is fixed once the namespace exists.

   ```bash
   fabrika control namespaces plan   --namespace=<id> --env=<env> --preset=<cheap|mid|full> --public-access=zerops-subdomain
   fabrika control namespaces create --namespace=<id> --env=<env> --preset=<cheap|mid|full> --public-access=zerops-subdomain
   fabrika control namespaces get    --namespace=<id>
   ```

   The namespace's Zerops project is `fabrika-<env>-<namespace id>`, beside the installation's
   `fabrika-<installation env>`. Pass `--project=<name>` for another name; it cannot change after `create`.

   `create` returns while the state is `pending`. Provisioning takes several minutes. Poll `get` every
   30 seconds until it is `ready`.

   - If the state is `failed`, `get` prints the cause and the command that resumes it on stderr. Run
     `fabrika control namespaces reconcile --namespace=<id>` and poll `get` again. Provisioning resumes from
     where it stopped. Do not create a second namespace.
   - `get` lists one host per line as `<host> <port> free` or `<host> <port> taken by <app>/<env>`. A
     `zerops-subdomain` namespace has six hosts, one per public port of its proxy: 8080 and 8082–8086. No
     port is special or reserved; 8081 is the proxy's health port and is never listed. Use ANY `free` host,
     for example the first one. Each host serves exactly one application environment, so six is the limit
     per namespace.

2. **Build and register**, from the application's repository root. The repository must be pushed: control
   deploys the commit on GitHub, not your working tree.

   `--app=<id>` is the application id the manifest carries: `jq -r .app.id fabrika.manifest.json` after the
   build. The application's `fabrika.config.ts` sets it (`defineApp({ id })`); the example takes it from its
   contract's vocabulary, and it is `notes`.

   ```bash
   bun install
   bunx fabrika app build --env=<env>                           # cheap: add --config=fabrika.cheap.config.ts
   FABRIKA_CONTROL_KEY="$(cat ~/.fabrika/control.key)" bunx fabrika control register --provider=zerops --app=<id> \
     --repo=https://github.com/<owner>/<name> --env=<env> --manifest=fabrika.manifest.json \
     --namespace=<namespace id> --domain=<free host> --installation-id=none
   ```

   - `--installation-id=none` works only for a repository GitHub serves without a token. `register` reads it
     once and refuses one that is not publicly readable, so the failure shows here and not at deploy. A
     private repository needs the GitHub App connected in the console first (Settings → Source, a browser
     flow for the human); then omit the flag.
   - The public origin is where IAM returns a person after sign-in; without one, sign-in to the application
     fails with "… is not a registered return origin for this app". For a host the namespace lists, `register`
     sets `https://<free host>` itself and prints `public origin https://<host>` on stderr. For a custom domain
     the namespace cannot list, add `--public-origin=https://<domain>`.
   - `register` CREATES and refuses a second registration. A changed manifest goes through
     `control apps environments put` with the same placement flags. `put` derives no public origin.
   - `prod` is protected from the start, and so is an environment that was protected when it was deleted. There a
     key is not a person: `register` with a domain, a trigger ref or a public origin (a namespace host sets one)
     answers 403, and an application on Zerops always needs a domain. So register `stage` first and add `prod` as in
     "Go to production" below. A key's `control apps environments put` or `control apps secrets put` that changes
     something in a protected environment is not made: the command prints the approval request's link (and a
     secret's fingerprint) and exits 75. Hand the link to a person, who approves it in the console or makes the
     change there; `--wait` follows the request until it is decided. A put that changes nothing applies at once.
   - Without `--trigger-ref` the environment deploys only on `control deploy`. With it, a push deploys it:
     `--trigger-ref=deploy/prod` is a branch, stored as `refs/heads/deploy/prod`. A tag needs the full form,
     `--trigger-ref=refs/tags/v1.2.0`, or a glob, `--trigger-ref='refs/tags/v*'` (quote it for the shell). A push
     reaches control only through the GitHub App's webhook; a public repository without the App is polled once a
     minute instead. Each environment of an app needs its own trigger ref.

3. **Deploy and follow it.**

   ```bash
   FABRIKA_CONTROL_KEY="$(cat ~/.fabrika/control.key)" bunx fabrika control deploy --app=<id> --env=<env>
   FABRIKA_CONTROL_KEY="$(cat ~/.fabrika/control.key)" bunx fabrika control runs list --app=<id>
   FABRIKA_CONTROL_KEY="$(cat ~/.fabrika/control.key)" bunx fabrika control runs log --run=<run id>
   ```

   A failed run's log ends with `deploy failed: <reason>`. For example, `source resolve failed
   (ref_not_found)` means control could not read the repository or the ref. `GitHub rate limit for
   anonymous reads reached; resets at <time>` means GitHub refused control's tokenless reads: every tenant
   behind the cloud's egress address shares that limit. Deploy again after the reset, or connect the GitHub
   App in the console so reads of that organization's repositories carry a token. A namespace that hits the
   limit stays `provisioning` and retries on its own. A run that ends with
   `deploy interrupted: …; run the deploy again` lost Control mid-run, typically to step 3's workflow
   redeploying it: deploy again once Control is back.

   `source resolve failed (descriptor_mismatch): zerops.yaml at commit <sha> has sha256 <a>, expected sha256
   <b>` means the `zerops.yaml` at the deployed commit is not the one the environment's manifest was built
   from. Deploying again fails the same way. Either side can be the newer one:
   - The manifest is newer: it was built from a `zerops.yaml` that is not pushed yet. Commit and push it (or
     deploy the ref that has it), and deploy again. Do not rebuild the manifest from the older commit: that
     drops the change, and the next deploy succeeds without it.
   - The commit is newer: `zerops.yaml` changed (its `build.base`, say) after the manifest was built. From a
     checkout of that commit, rebuild the manifest (`fabrika app build --env=<env>`, plus `--config` if the
     app uses another config), send it with `control apps environments put`, and deploy again.

   The log line prints the `put` command with the environment's stored domain and trigger ref: `put` clears
   either one when the flag is left out. On a protected environment that `put` with a key exits 75 with the
   approval request's link (step 2); deploy again once a person has approved it.

4. **Give the administrator a role in the application.** The step 2 grant administers the installation; it
   holds none of the application's actions, so the application answers `forbidden` to the administrator.
   No `fabrika` command grants an application role. The human does it in the console: Access → Users → the
   administrator → Add access. Pick the application `<id>@<env>` (the example: `notes@<env>`) and a role it
   declares (the example's `editor` reads, writes and deletes notes). The scope is global unless "Advanced
   options" narrows it. It takes effect at the next sign-in.

5. **Invite the other people.** Also in the console, by the administrator:

   - Access → Users → Invite user. Enter the e-mail address, tick "Also grant a role now", and pick the
     application and the role as above. A role held in one workspace or team asks for its values. For a person from
     outside the organization tick "External person, from outside the organization" too: they can hold only a role
     the application declares `external`, and they never sign in with the organization's single sign-on. They need
     passwords or sign-in by e-mail turned on.
   - With passwords, open the person's Sign-in tab and create a setup link. With a mail provider the console
     e-mails it. Without one it shows the link ONCE, with its expiry: the link is a credential, so hand it to
     that person only, over a channel you trust. With single sign-on alone there is no link: a person of the
     organization signs in with the invited address.

**Check.** The run ends `succeeded`. `https://<host>/healthz` answers 200, and `/` redirects to the IAM
sign-in. A green run proves only that Zerops accepted the build: have the human sign in and use the app, and
have one invited person do the same.

### Go to production

An environment named `prod` is protected from the start: a key asks, and a person holding `access.approve` in the
console decides. The step 2 administrator holds it. Do this once the application runs on `stage`:

1. **Create a second namespace** with `--env=prod` (step 5.1). A namespace serves one environment name, so `prod`
   cannot share the one of `stage`. For a domain of its own, create it with `--public-access=custom-domain` and
   bind the domain first ("Bind a custom domain to an application" below).
2. **Ask for the environment.** The application exists, so this is `put`, not `register`, which answers a key 403
   for `prod`. `put` derives no public origin, so name it:

   ```bash
   bunx fabrika app build --env=prod                            # cheap: add --config=fabrika.cheap.config.ts
   FABRIKA_CONTROL_KEY="$(cat ~/.fabrika/control.key)" bunx fabrika control apps environments put --provider=zerops \
     --app=<id> --env=prod --manifest=fabrika.manifest.json --namespace=<prod namespace id> \
     --domain=<host> --public-origin=https://<host>
   ```

   It prints the approval request's link and exits 75. Nothing exists yet: hand the link to the person, who approves
   it in the console. A request expires after 24 hours unless the environment sets another time; then run the
   command again.
3. **Deploy one commit.** On a protected environment a key must name the commit by its full SHA. The commit must be
   merged into the environment's trigger ref, or into the repository's default branch when it has none, and pushed.
   On that branch:

   ```bash
   git rev-parse HEAD                                           # the 40-character SHA
   FABRIKA_CONTROL_KEY="$(cat ~/.fabrika/control.key)" bunx fabrika control deploy --app=<id> --env=prod --ref=<SHA>
   ```

   The run stops at `awaiting_approval` and the command prints a link again, because a deploy that a key starts is
   itself a request. Without `--ref`, or with a branch name, it is refused with 400. The first deploy waits for a person whoever starts it: its health
   endpoint answers anyone, and opening something to anyone needs approval on a protected environment. Later deploys
   that a push starts wait only when they change access in a way the environment holds for a person.
4. **Give people their roles again**, for `<id>@prod` (steps 5.4 and 5.5). A role on `stage` gives nothing on `prod`.

## Step 6. Upgrade later

```bash
fabrika platform upgrade --provider=zerops --to=<newer tag> --sidecar=<sidecar checkout>
```

It commits the tag to the sidecar's `fabrika.ref`, pushes, and follows the workflow run it triggers. It
needs only the `gh` login. When the sidecar's `.github/workflows/platform.yml` differs from the one this CLI
generates, the same commit rewrites it, so run `upgrade` with the newest CLI: a hand edit of that file does not
survive. The workflow installs the Bun release the pinned tag names in its `.bun-version` (1.3.14 for a tag
that has none), never the newest one. From 0.4.2 or earlier, skip 0.4.3: its deploy stops at "Compose the proxy
manifest" because the proxy's `FABRIKA_PROXY_MANIFEST_JSON` is sensitive. Do not re-save that variable. Upgrade to a
later tag: its deploy deletes the variable, and needs no sudo mode. Existing namespaces keep their proxy version. To move one to the proxy of the
new release, after the run succeeded:

```bash
fabrika control namespaces update --namespace=<id> --proxy-source=current
```

It re-pins the namespace and queues the reconcile that rebuilds its proxy; poll `namespaces get` until it is
`ready`. Re-pin every namespace after each upgrade. Until then, Control refuses a deploy into it that uses a form
newer than 0.6 (a public procedure, a file output, a capabilities requirement, a forwarded webhook `Authorization`),
also when its proxy reads the form, and a proxy older than the replacement of the caller's `Authorization` keeps
forwarding a caller's `px_` key to the application (`docs/reference/deployment-namespaces.md`). A namespace pinned to a release before the proxy manifest moved into the build archive carries it in a
service variable, which Zerops caps at about 32 KB: when a deploy fails with `serviceEnvValueTooLarge`, this is
the fix, and it also accepts a namespace in `failed`.

The platform services install only the workspace packages (`bun install --frozen-lockfile --filter './packages/*'`
in the generated `zerops.yaml`), not the repository's own tooling. An installation from before that change keeps the
tooling in each service's cached `node_modules`, because neither the filtered install nor a changed build command
clears the Zerops build cache. Nothing fails without clearing it. To shrink the artifacts of `iam`, `control` and
`operations` by about 160 MB each, invalidate their build cache once (service → Pipelines & CI/CD Settings →
Invalidate build cache); the next deploy of each builds clean. The platform `proxy` and each namespace's `proxy`
deploy no `node_modules`, so only their build cache would shrink; invalidating it is optional and costs one full
build of Caddy.

## Bind a custom domain to an application

A `*.zerops.app` host is for evaluation: Zerops calls its subdomains unsuitable for production. A production
application gets a domain of its own. Fabrika does not bind it. The human does, in the Zerops GUI and at the DNS
provider. Zerops describes the screens in
[its public access guide](https://docs.zerops.io/references/networking/public-access).

1. **Create the namespace with `--public-access=custom-domain`** (the default). The access mode cannot change after
   `create`, so an application on a `zerops-subdomain` namespace moves by registering an environment in a new
   namespace.
2. **Bind the domain** in the NAMESPACE's Zerops project (`fabrika-<env>-<namespace id>`), under the project's public
   access settings: a new domain access through the HTTP balancer, with SSL on, path `/`, to the service `proxy` on
   port `8080`. Bind it to no other service: the proxy is the only one that enforces who may call what. 8081 is its
   health port and is never published.
3. **Point DNS at it**, with no CDN or proxy in front. On the shared IPv4 the domain needs BOTH records, or routing
   fails without an error: `A` to the shared address the GUI shows and `AAAA` to the project's IPv6. Zerops advises a
   dedicated IPv4 for production, which it bills separately. The certificate issues over HTTP, so only once DNS leads
   there.
4. **Tell fabrika.** Register the environment with `--domain=<domain> --public-origin=https://<domain>` (step 5.2, or
   "Go to production" for `prod`). The namespace cannot list such a domain, so without `--public-origin` sign-in fails.
   Then deploy.

**Check.** `https://<domain>/healthz` answers 200 with a valid certificate, and signing in returns to `https://<domain>`.

One application domain on a namespace's proxy is confirmed on a production installation. Not confirmed yet: a second
custom domain on the same proxy, and custom domains for the platform's own hosts (IAM, console, Operations).

## Copy the databases outside the account

Zerops keeps every backup inside the installation's own Zerops account: losing the account, or a mistake in it, loses
the backups too. Keep a copy elsewhere. Control hands out the backups Zerops already takes (`db` hourly, `operationsdb`
and each namespace's database daily); it takes no other backup of its own. Object storage is not backed up at all, and
this procedure does not copy it.

**1. Mint a key that can do nothing else.** Run it like Step 4, with only `data.dump`:

```bash
( umask 077 && mkdir -p ~/.fabrika && set -a && . <secrets file> && set +a && FABRIKA_IAM_RPC_URL=https://<IAM host> \
  fabrika control key issue --label=off-account-copy --permissions=data.dump --expires-in=2592000 > ~/.fabrika/dump.key )
```

`data.dump` is granted on the whole installation: a key holding it downloads every database, IAM's users and
Control's vault rows included. It reads nothing else, and changes nothing but the backup `--fresh` adds. Every download is recorded in IAM's audit
log as `data.dump`. A key expires after 30 days, so mint the next one before then. No `auth device` preset carries
the action.

**2. Download**, in a directory outside every repository: the files land where you run it. One file per database, never
overwritten, mode `0600`:

```bash
export FABRIKA_CONTROL_URL=https://<console host>
FABRIKA_CONTROL_KEY="$(cat ~/.fabrika/dump.key)" fabrika control dump --store=db --out=db-<date>.zip
FABRIKA_CONTROL_KEY="$(cat ~/.fabrika/dump.key)" fabrika control dump --store=operationsdb --out=operationsdb-<date>.zip
FABRIKA_CONTROL_KEY="$(cat ~/.fabrika/dump.key)" fabrika control dump --app=<id> --env=<env> --out=<id>-<env>-<date>.zip
```

- Without `--fresh` it downloads the newest backup Zerops stored. `--fresh` takes a new one first, which is right
  before a risky change, and adds one backup to the database's backup storage. It waits up to 50 seconds; a larger
  database answers 504 while its backup goes on: run the command again without `--fresh` a few minutes later, and
  check that the backup's name is the new one, not the one before it.
- An application of a `cheap` namespace shares the namespace's database, so its file holds every application of that
  namespace, and stderr says so. One such file per namespace is enough. An application with its own database needs its
  own file.
- stdout prints the file, its size, the database, the backup's name and when it was taken. Control's answer carries
  a download link that works once and dies within 5 minutes unused; the command uses it at once and never prints it.

**3. Schedule it.** Once a day is a sensible default, at 02:00 UTC, after the namespaces' and `operationsdb`'s daily
backups (00:00–01:00 UTC). Run it where the Zerops account's credentials do not reach: a machine of yours, or a
scheduled workflow in a repository of its own (not the sidecar, whose Environment holds the Zerops token) with
`dump.key` as its only secret. A sketch (the recipient and the upload are yours to fill in):

```bash
set -eu
umask 077
export FABRIKA_CONTROL_URL=https://<console host>
FABRIKA_CONTROL_KEY="$(cat ~/.fabrika/dump.key)"
export FABRIKA_CONTROL_KEY
day=$(date -u +%Y-%m-%d)
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
for store in db operationsdb; do
  fabrika control dump --store="$store" --out="$dir/$store-$day.zip"
done
fabrika control dump --app=<id> --env=<env> --out="$dir/<id>-<env>-$day.zip"
for file in "$dir"/*.zip; do age -r <recipient> -o "$file.age" "$file"; done
# upload "$dir"/*.age to the off-account store
```

**4. Where to keep the copies.** Each copy holds secrets-grade data: hashed passwords and enrolled authenticators,
Control's vault rows (sealed by the vault key, which is in the secrets file, not in the dump) and every application's
data. Keep them:

- **outside this Zerops account and outside the people who administer it**: object storage at another provider, or
  another account whose credentials the Zerops administrators do not hold;
- **encrypted before they leave the machine** (`age` or `gpg` to a key kept offline), so the store never sees a
  database in the clear;
- **append-only**: a bucket with versioning and object lock, or credentials that can write but not delete, so a
  stolen upload credential cannot erase the history;
- **for long enough to notice a problem**: for example 30 daily copies and 12 monthly ones;
- **apart from the secrets file**, which holds the keys the dumps need (vault, IAM data and signing keys). Keep a copy
  of it off-account as well, but never in the same place as the dumps.

**5. Restore.** Each file is a zip of one `pg_dump` custom-format file per database, `<database>.dump` (Zerops also
includes `postgres.dump` and `template1.dump`; skip them). The platform's `db.dump` holds IAM's and Control's tables,
each service's migration ledger among them (`iam_schema_migrations`, `control_schema_migrations`).

- **Test a copy** each month, in a throwaway PostgreSQL 18 that nothing can reach: unzip under `umask 077`,
  `createdb db`, `pg_restore --no-owner --no-acl -d db db.dump`, and check that the tables and their rows are there.
  Delete it afterwards.
- **Recover a lost database.** Zerops has no restore API, and no recovery from such a copy has been rehearsed yet
  (backlog 05 of the fabrika repository, item 4), so treat this as the outline: stop the services that use the
  database (for `db`: `iam` and `control`), connect to the project with `zcli vpn up <project id>`, restore with
  `pg_restore` into an empty database of the service or of a new PostgreSQL service you point the services at, and
  start them again. A restored `db` needs the vault key and IAM keys it was written with; they are in the secrets file.
  A restored `operationsdb` lacks what Operations received after the copy, and what Control's catalog sync restores
  there is not verified (backlog 200).
- **What a restored `db` brings back.** As with any restore, every right taken away after the copy was made is back: a
  removed person or key, a revoked session or OAuth grant that has not expired, a role or a membership, a password or
  second factor that was changed since. An application's secret changed since has its old value, and the next deploy
  gives it to the application. So:
  1. **Before you stop the services**, while the old data still serves, write down from the console's Audit everything
     of this kind since the copy, and every application's secret set or removed since, with where its present value is
     (Fabrika does not show a stored secret). From then on nobody changes access or secrets and nobody deploys. If the
     old database no longer answers, ask the installation's administrators for the same list.
  2. **Right after the services start again**, take away everything on the list before anything else: until then it all
     works again. Cancel the runs that went on by themselves. Then set the secrets, and only after that deploy an
     application.

## Set or rotate the mail transport

The installation's mail transport lives on the `iam` and `control` services. Zerops is its record (ADR-0004),
and Control hands a copy to every application whose job declares `mailer: 'installation'`. To add one to an
existing installation, change the provider, or rotate a key:

No `fabrika` command does this: `platform upgrade` and `platform deploy` write no `FABRIKA_EMAIL_*` and remove
none, and `install` cannot be re-run.

1. Pick a provider the RUNNING release accepts. The installation runs the tag in its sidecar's `fabrika.ref`; from a
   checkout of that tag, `fabrika platform install --provider=zerops --help` lists the accepted providers on its
   `--email-provider` line, and each provider's variables below it. A provider that only a newer release accepts needs
   `platform upgrade --to=<that tag>` first: IAM refuses to start on a provider its release does not know.
2. Set the `FABRIKA_EMAIL_*` variables on `control` first, in the Zerops GUI or with `zcli`: `FABRIKA_EMAIL_PROVIDER`,
   `FABRIKA_EMAIL_FROM`, optionally `FABRIKA_EMAIL_FROM_NAME`, and the provider's variables. Store the credentials
   (every variable that help marks secret) as SENSITIVE variables: a readable one is read by every member of the
   project, and `platform deploy` refuses to run while one is readable. A variable already stored readable does not
   become sensitive through `zops env set --sensitive`, which leaves an existing variable as it was: delete it and add
   it again as a secret one in the GUI. Delete the variables of a provider you leave.
3. Restart `control` and read its log. Control starts either way; an invalid transport prints
   `control: the installation's mail transport is invalid, …` naming the invalid variables, and every deploy that needs
   the transport is refused. Fix the values and restart until no such line appears.
4. Only then set the same variables on `iam` as in step 2 (credentials SENSITIVE, the old provider's variables deleted)
   and restart it. IAM reads the transport at boot and refuses to start on an invalid one, so an `iam` restart with
   values Control has not accepted takes sign-in down.
5. Redeploy every environment whose contract uses `installation` mail and whose application pins a framework release
   older than 0.7. Such an application holds its own copy of the transport and gets the new one only at its next
   deploy. Until then it sends with the old one, and a revoked key fails its mail with `provider_unauthorized`. An
   application on 0.7 or newer sends through Control's relay, which uses the new transport once step 3 restarted
   Control: it needs no redeploy.

Without a transport, a contract whose job declares `mailer: 'installation'` still deploys. On a release older than 0.7
its jobs see that mail is not available and leave their messages queued, and after step 5 the next run sends them. On
0.7 or newer the relay accepts and holds the messages, and Control sends them once it has a transport.

## Turn on single sign-on

An installation signs people in with a password unless it was installed with `--auth-methods`. To add sign-in through
an OpenID Connect identity provider to an existing installation:

No `fabrika` command does this, and none undoes it: `platform deploy` and `platform upgrade` write none of the variables
below and remove none, so what you set survives every later deploy and upgrade. `install` cannot be re-run.

1. At the identity provider, create a web application client and register its redirect URI as
   `https://<IAM host>/auth/callback`, with the IAM host from step 1. Note the issuer URL (IAM reads
   `<issuer>/.well-known/openid-configuration`), the client id and the client secret.
2. Set these variables on the `iam` service, in the Zerops GUI or with `zcli`. The `OIDC_*` names carry no `FABRIKA_IAM_`
   prefix: they are the names IAM reads.

   | Variable                       | Value                                                                   |
   | ------------------------------ | ----------------------------------------------------------------------- |
   | `FABRIKA_IAM_OIDC_ENABLED`     | `true`                                                                  |
   | `FABRIKA_IAM_PASSWORD_ENABLED` | `true` keeps password sign-in beside single sign-on, `false` removes it |
   | `OIDC_ISSUER`                  | the issuer URL                                                          |
   | `OIDC_CLIENT_ID`               | the client id                                                           |
   | `OIDC_CLIENT_SECRET`           | the client secret, stored SENSITIVE                                     |

   To admit accounts of one organization only, add `OIDC_REQUIRED_CLAIMS`: a JSON object of claims the provider's token
   must carry, with their exact values. For Google Workspace it is `{"hd":"example.com"}`, for several organizations
   `{"hd":["example.com","example.org"]}`, for one Entra ID tenant `{"tid":"<tenant id>"}`. It holds for everyone,
   people IAM knows included. Sessions already open run to their end, 12 hours after the sign-in unless you changed it.

   A readable `OIDC_CLIENT_SECRET` is read by every member of the project, and `platform deploy` refuses to run while it
   is readable. A variable already stored readable does not become sensitive through `zops env set --sensitive`: delete
   it and add it again as a secret one in the GUI.
3. Restart `iam`. It reads these at boot, and with `FABRIKA_IAM_OIDC_ENABLED=true` it refuses to start while any of the
   three `OIDC_*` of the table is missing, or while `OIDC_REQUIRED_CLAIMS` is not such an object, which takes sign-in down: read its log until it serves again. The sign-in page then
   offers single sign-on beside the password form, or, with password off, goes straight to the provider. To put the
   provider first, with the password form behind a link under it, set `FABRIKA_IAM_OIDC_FIRST=true`, and
   `FABRIKA_IAM_OIDC_DISPLAY_NAME` (such as `Microsoft`) to name it on its button. Password sign-in stays allowed.
4. Single sign-on admits only someone IAM already knows: an invited address or an existing user, matched by the e-mail
   the provider verified. Anyone else is refused (`not_admitted`). The first sign-in links the person to the provider's
   subject. With password off, `platform admin` admits the address and grants it the admin role without an enrollment;
   that person signs in with single sign-on. The Zerops installer offers no domain-wide admission (Cloudflare's
   `--human-email-domains`): to admit everyone of a domain without an invitation, set `HUMAN_EMAIL_DOMAINS` on `iam` to
   a JSON array such as `["example.com"]` (unprefixed, like the `OIDC_*` names) and restart it.

To turn single sign-on off again, set `FABRIKA_IAM_OIDC_ENABLED=false` with `FABRIKA_IAM_PASSWORD_ENABLED=true` and
restart `iam`; it refuses to start with both off. Delete `FABRIKA_IAM_OIDC_FIRST` first where it is set: `iam` refuses to
start with it `true` and single sign-on off.

## Turn on signing in by e-mail

People then sign in with a link or an eight-digit code sent to their mailbox, without a password. The installation needs
mail (`FABRIKA_EMAIL_*` on `iam` and `control`), and single sign-on or passwords stay on beside it for the
administrators. On an existing installation, set these on the `iam` service and restart it:

| Variable                            | Value                                                                       |
| ----------------------------------- | --------------------------------------------------------------------------- |
| `FABRIKA_IAM_EMAIL_SIGN_IN_ENABLED` | `true`                                                                      |
| `FABRIKA_IAM_EMAIL_SIGN_IN_FOR`     | optional: `external` (the default) or `everyone`                            |
| `FABRIKA_IAM_EMAIL_SESSION_DAYS`    | optional: 1 to 365, how long a sign-in lasts after the last visit; 90 unset |

`iam` refuses to start on another value, without mail, or with neither single sign-on nor passwords. The variable lets
nobody in by itself: allow it in the console, for one person on their Sign-in tab or for every external person at
Settings → Sign-in by e-mail. Setting it back to `false` ends the sign-ins made by e-mail.

## When something fails

- Every refusal names its flag or variable. Fix that one value and re-run. `init`, `admin`, `deploy` and
  `upgrade` are safe to re-run. `install` is not: see step 1.
- A failed install pass 2 is finished with `platform deploy`, with the credentials from the secrets file. The
  install prints the command.
- Lost the secrets file? Nothing in fabrika can recover it, and Zerops will not hand the values back. Start a
  new installation in a new project.
- A Zerops build or deploy failure: read the service log in the Zerops GUI or with
  `zcli service log -S <service id> --show-build-logs`.
- Do not work around a refusal by editing the clone or the generated sidecar. Report what failed, with the
  command and its message, to the people who maintain fabrika.
