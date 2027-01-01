# Rotating keys: the proxy secret, IAM's signing keys and data key, the vault key

The operator's procedure for the four installation credentials that no `fabrika` command rotates. The others are in
[Revoking and rotating](security-guarantees.md#revoking-and-rotating). Each step names the command, the setting or the
file it changes.

Every procedure handles key material in files, never on a command line, in a scratch directory only you can read:

```bash
umask 077 && cd "$(mktemp -d)"
```

Delete that directory when the procedure is done; keep the old value only where the procedure says. Every `zops`
command below acts on the installation's project: pass `-P <project id>` or set `ZEROPS_PROJECT`.

## The proxy secret of an application environment

`FABRIKA_PROXY_SECRET` proves to an application that a request came from its proxy (ADR-0022 rule 5). Control
generates one per application environment the first time it needs it, seals it in the vault under
`platform:proxy-secret:<app>@<env>`, and records only the vault ref in `app_env_proxy_secrets`
([`proxy-secret.ts`](../../packages/control/src/proxy-secret.ts)). A deploy writes it to both sides:

- **Zerops:** the namespace's `proxy` service holds it as `FABRIKA_PROXY_SECRET_<32 hex>` (`proxySecretVariable`), the
  application's service as `FABRIKA_PROXY_SECRET`, both sensitive.
- **Cloudflare:** the application Worker holds it as the Worker secret `FABRIKA_PROXY_SECRET` and forwards it to its
  Durable Object. An application on a framework release before 0.9 has none and nothing to rotate.

There is no rotation verb. Rotating means making Control forget the secret, so the next deploy generates a new one and
writes it to both sides.

1. **Read the vault ref** of the environment from Control's database:

   ```sql
   SELECT value_ref FROM app_env_proxy_secrets WHERE app_id = '<app>' AND env = '<env>';
   ```

   It answers `vault:<id>`. On Zerops, run it with `psql` against Control's database (see
   [Reaching Control's database on Zerops](#reaching-controls-database-on-zerops)). On Cloudflare:
   `npx wrangler d1 execute prod-fabrika-control --remote --command "<the statement>"` (an installation created before
   the `fabrika` names, whose GitHub Environment has no `FABRIKA_CLOUDFLARE_NAMES`, uses `prod-vozka`).

2. **Note the commit the environment runs:** `fabrika control runs list --app=<app> --env=<env> --limit=5 --json` lists
   its runs; take the `commitSha` of the newest `succeeded` one, not its `ref`, which may have moved since. Deploying
   that commit changes nothing but the secret.

3. **Delete the record and the vault row**, in this order, with the same tool as step 1:

   ```sql
   DELETE FROM app_env_proxy_secrets WHERE app_id = '<app>' AND env = '<env>';
   DELETE FROM vault WHERE id = '<id from step 1>';
   ```

   A failure between the two leaves an unreferenced vault row, which harms nothing; delete it when you can.

4. **Deploy the environment at once:** `fabrika control deploy --app=<app> --env=<env> --ref=<commit from step 2>`, or
   **Deploy** on the environment in the console. On a protected environment the command is a request: it names a
   merged commit and prints the link a person approves it at. `--wait` follows the run until it succeeds or fails, or
   follow it with `fabrika control runs get --run=<id>` until it is `succeeded`.

   - **On Zerops** the deploy first republishes the namespace proxy with the new secret, then builds the application
     with it. Between the two the application refuses every proxied request, for as long as its build and activation
     take. Any republish of the namespace after step 3 (another member's deploy, a domain change,
     `namespaces reconcile`) also hands the proxy the new secret, which is why the deploy follows step 3 at once.
   - **On Cloudflare** the Worker and its object get the new secret in one deploy.
   - If the deploy fails, the application keeps refusing proxied requests (Zerops) until a deploy of it succeeds. Fix
     the cause and deploy again; the new secret is already recorded and is reused.

5. **Check:** the environment answers through its domain, and `SELECT value_ref …` from step 1 names a new `vault:` id.

A `dev` environment's sandboxes each hold their own proxy secret (`dev_sandboxes.proxy_secret_ref`); a sandbox that is
removed and created again gets a new one.

## IAM's signing keys

`FABRIKA_IAM_SIGNING_KEYS` is a JSON array of private JWKs: EC P-256, which signs ES256 and is what every installation
starts with, or RSA of at least 3072 bits with the exponent 65537, which signs RS256
([Changing to an RSA key](#changing-to-an-rsa-key)). The algorithm follows from the key (`tokenKeyAlg` in
[`token.ts`](../../packages/auth-core/src/token.ts)); IAM refuses a key of another type, curve, size or exponent: it
starts, but answers every request that needs a key, the key set included, with an error. A verifier ignores such a key. IAM signs with the first and publishes every key at
`<IAM origin>/.well-known/jwks.json` ([`signing.ts`](../../packages/iam/src/signing.ts)). Every verifier (the proxies,
Control, Operations, the applications) caches that set for up to 600 s (610 s for an application object on Cloudflare,
whose cold start may read it up to 10 s before its first verification) and refetches it at most every 30 s when it meets
an unknown key id ([`verifier.ts`](../../packages/jwks/src/verifier.ts)). IAM serves the set with `max-age=600`, so an
outside verifier (an identity client) that honours the header holds it no longer than 600 s. What IAM signs with the key:

| What                                 | Lifetime | When its key is gone                                                                |
| ------------------------------------ | -------- | ----------------------------------------------------------------------------------- |
| Access tokens, OAuth resource tokens | 300 s    | Refused until it expires                                                            |
| The OIDC sign-in flight cookie       | 600 s    | A sign-in started before the key went fails and is started again                    |
| The second-factor challenge cookie   | 300 s    | A sign-in waiting for its code fails and is started again                           |
| The known-device cookie              | 90 days  | The browser's next password sign-in is throttled by the shared buckets, not its own |

The three cookies are HMAC (HS256) under a key derived from the signing key, so they follow it through the steps below
like a signature. Releases before HMAC signed them ES256; IAM accepts such a cookie until it expires (90 days after the
upgrade at most), and none after 2027-06-08. An installation that upgrades from such a release on or after 2027-03-10 keeps
its known-device cookies only until 2027-06-08; each browser's next password sign-in is then throttled once by the shared
buckets.

Sessions and API keys are not signed with it and survive every step below.

Where the value lives:

- **Zerops:** the sensitive variable `FABRIKA_IAM_SIGNING_KEYS` of the `iam` service. The only readable copy is the
  secrets file `platform install` wrote (`--secrets-file`); `platform deploy` and `upgrade` never write the variable.
- **Cloudflare:** the secret `FABRIKA_IAM_SIGNING_KEYS` of the sidecar repository's GitHub Environment (named after the
  account), which the `platform` workflow pushes to IAM's Worker on every run. The readable copy is the installer env
  file `$XDG_CONFIG_HOME/fabrika/cloudflare/<account>/.env` (`~/.config/…` without `XDG_CONFIG_HOME`), which a re-run
  of `platform init` reuses, so it must follow every change.

### Planned rotation

1. **Write the current value** to `current.json`. Zerops:
   `( set -a && . <secrets file> && set +a && printf '%s' "$FABRIKA_IAM_SIGNING_KEYS" ) > current.json`. Cloudflare: the
   same with the installer env file in place of the secrets file.

2. **Generate the new key** from a checkout of the installation's release (the tag in the sidecar's `fabrika.ref`)
   after `bun install`, and build the three values the rotation goes through:

   ```bash
   ( cd <checkout>/packages/installation-init && bun -e "import { generateSigningKeys } from './src/secrets'; process.stdout.write(generateSigningKeys())" ) > new.json
   jq -c '. + input' current.json new.json > publish.json   # the old key signs, the new one is published
   jq -c '[.[1], .[0]]' publish.json > promote.json          # the new key signs, the old one still verifies
   jq -c '[.[0]]' promote.json > retire.json                 # the new key alone
   ```

   `current.json` holds one key unless an earlier rotation was left unfinished; retire that one first.

3. **Publish:** set `FABRIKA_IAM_SIGNING_KEYS` to `publish.json` and restart IAM ([Setting the value](#setting-the-value)).
   Check: `curl -s <IAM origin>/.well-known/jwks.json | jq -r '.keys[].kid'` lists the old key id first, then the new one
   (`jq -r '.[].kid' publish.json`).

4. **Wait 610 s**, so every verifier's cached set holds the new key before anything is signed with it.

5. **Promote:** set the variable to `promote.json` and restart IAM. Check: the JWKS lists the new key id first.

6. **Wait 600 s**, the longest an access token or a flight cookie signed with the old key stays valid. A known-device
   cookie signed with it (90 days) stops counting at step 7, and its browser is throttled by the shared buckets until
   its next password sign-in.

7. **Retire:** set the variable to `retire.json` and restart IAM. Check: the JWKS lists the new key id alone. Delete
   the scratch directory.

### Changing to an RSA key

The steps are those of a planned rotation, with `generateSigningKeys('RS256')` in step 2. What differs is who can verify
the result, so check it before step 3:

- **Everything that verifies tokens must run a release later than v0.9.0-dev.121:** the platform services, every
  namespace proxy (on Zerops each stays on its pinned release until
  `namespaces update --proxy-source=current`), and the `@fabrika/*` release every deployed application pins. An
  application or proxy on an older release does not recover by itself; it has to be upgraded and deployed, or the
  rotation taken back. What it answers:

  | Release                         | An RSA key is published, the EC key signs | The RSA key signs      |
  | ------------------------------- | ----------------------------------------- | ---------------------- |
  | up to v0.9.0-dev.81             | every request is refused with 503         | the same               |
  | v0.9.0-dev.82 to v0.9.0-dev.121 | works                                     | every token is refused |
  | later                           | works                                     | works                  |

  A Cloudflare proxy reads the set through its service binding and verifies both keys on these older releases too; the
  application behind it does not.
- **An outside verifier** (an identity client) must accept RS256 and read the key set again.
- **A token grows by 426 bytes.** A caller whose token was that close to its bound (8 KiB, or 24 KiB at a contract
  application) is refused with `token_too_large`. IAM's cookies do not grow.
- **The value grows** from about 0.3 KB to 2.7 KB while both keys are listed. Cloudflare allows 5 KB per Worker secret: two
  RSA keys (4.9 KB) fit, three do not.

To take it back before step 7, set the variable to `publish.json` again: the EC key signs and the RSA key still verifies
what it signed. After step 7 it is a new planned rotation.

### A leaked key

Skip the waits: set the variable to `retire.json` (the new key alone) and restart IAM.
A verifier that has not refetched yet keeps trusting the leaked key for up to 600 s (610 s after a Cloudflare cold
start), and a token minted before the switch (at most 300 s old) is refused, once its verifier has refetched, until it
expires.

### Setting the value

- **Zerops:** `zops env set --sensitive` refuses to update an existing sensitive variable
  ([zerops-platform.md](zerops-platform.md)), so delete it and create it again, then restart:

  ```bash
  zops env unset FABRIKA_IAM_SIGNING_KEYS iam
  zops env set FABRIKA_IAM_SIGNING_KEYS - iam --sensitive --restart < publish.json
  ```

  Or edit the secret variable of `iam` in the Zerops GUI and restart the service. Each restart interrupts sign-in and
  token minting while IAM's containers are replaced. IAM without a key answers no sign-in, so a restart between the two
  commands leaves sign-in down until the second one runs.
- **Cloudflare:** write the GitHub Environment secret and run the platform workflow, which deploys IAM, Operations and
  Control at the pinned release:

  ```bash
  gh secret set FABRIKA_IAM_SIGNING_KEYS --env <account> --repo <owner>/<sidecar repository> < publish.json
  gh workflow run platform.yml --repo <owner>/<sidecar repository>
  ```

  Wait for the run to succeed (`gh run list --workflow=platform.yml --repo …`) before the check.

After each change, replace the readable copy too: in the Zerops secrets file or the Cloudflare env file, replace the
`FABRIKA_IAM_SIGNING_KEYS='…'` line with `FABRIKA_IAM_SIGNING_KEYS='<the value just set>'`, so a procedure resumed later,
or a re-run of `platform init`, starts from what IAM holds.

## IAM's data key

`FABRIKA_IAM_DATA_KEY` wraps the data key of every administrator's sealed TOTP secret
([`data-key.ts`](../../packages/iam/src/data-key.ts)). It is a comma-separated list: the first key seals, every listed
key opens. A sealed secret names the key that wraps it. A rotation re-wraps only each secret's data key; no secret is
decrypted to anything but memory, none changes, and nobody enrols again.

1. **Write the current key** to `current.key`. Zerops:
   `( set -a && . <secrets file> && set +a && printf '%s' "$FABRIKA_IAM_DATA_KEY" ) > current.key`. Cloudflare: the same
   with the installer env file in place of the secrets file. On a Zerops installation from before IAM's data key, a
   deploy generated it and no file holds it: reveal the secret variable `FABRIKA_IAM_DATA_KEY` of `iam` in the Zerops
   GUI, which asks you to re-authenticate (sudo mode), and write it to `current.key`
   ([zerops-platform.md](zerops-platform.md)). On Cloudflare neither the GitHub secret nor the Worker secret can be read
   back: without the env file's copy the key cannot be rotated, only replaced, which resets every authenticator.
   `current.key` must hold exactly one key; a list means an earlier rotation is unfinished, so finish it (steps 4 and 5)
   first.

2. **Generate the new key and build the two values** the rotation goes through. The second line writes `rotate.key`
   only when `current.key` is one 32-byte key, so a missing old key never reaches the variable:

   ```bash
   head -c 32 /dev/urandom | base64 | tr -d '\n' > new.key
   [ "$(tr -d ' \n' < current.key | base64 -d | wc -c | tr -d ' ')" = 32 ] && ( cat new.key && printf ',' && tr -d ' \n' < current.key ) > rotate.key
   ```

3. **List the new key first**, only when `rotate.key` exists, and write the same value into the secrets file or the env
   file:

   ```bash
   # Zerops: an existing sensitive variable cannot be updated, so it is deleted and created again (Setting the value)
   test -s rotate.key && zops env unset FABRIKA_IAM_DATA_KEY iam && zops env set FABRIKA_IAM_DATA_KEY - iam --sensitive --restart < rotate.key
   # Cloudflare
   test -s rotate.key && gh secret set FABRIKA_IAM_DATA_KEY --env <account> --repo <owner>/<sidecar repository> < rotate.key \
     && gh workflow run platform.yml --repo <owner>/<sidecar repository>
   ```

   A list with an empty entry, a key that is not 32 bytes or the same key twice stops IAM from starting on Zerops, and
   fails every IAM request on Cloudflare. While the old instances are replaced, one that still holds the old key alone
   cannot open a secret a new one has already re-wrapped: that sign-in is refused as unavailable, and a retry or a
   recovery code works.

4. **Wait for the drain.** An administrator's next sign-in re-wraps their secret under the new key. The daily
   maintenance at 03:00 UTC re-wraps the rest and logs one line:
   `FABRIKA_IAM_DATA_KEY (2 keys): … authenticators re-wrapped, 0 not wrapped by the first key; every one is wrapped by
   the first key, so the other keys can be removed`. When the line says some were `opened by no configured key`, those
   people sign in with a recovery code or get an operator reset ([Human authentication](human-authentication.md)).

5. **Drop the old key:** set the variable to `new.key` alone, with the commands of step 3 and `new.key` in place of
   `rotate.key`, write it into the secrets file or the env file, and delete the scratch directory.

The rotation protects the database copies made after it. A re-wrap keeps each TOTP secret, so whoever holds the old
key and a copy of IAM's database made before step 5 (a backup, a dump) can still open those secrets, and they stay
valid authenticators. After a leaked key, rotate it and, if such a copy may have leaked as well, reset the affected
administrators' two-step sign-in and have them enrol again.

## The vault key (KEK)

`FABRIKA_CONTROL_VAULT_KEY` wraps the data key of every vault row: application secrets on Cloudflare and in `dev`
environments, proxy secrets, workload, membership, connector, token and ops keys, and the GitHub App credentials
([`vault.ts`](../../packages/control/src/vault.ts)). Only Control holds it. The rotation re-wraps each row's data key
under the new key; no secret value is decrypted to anything but memory, and none changes.

The script is `bun run --cwd packages/control rotate-vault-key`
([`rotate-vault-key.ts`](../../packages/control/src/bun/rotate-vault-key.ts)). It reads the keys from two environment
variables, `FABRIKA_CONTROL_VAULT_KEY` (the key the rows are sealed under now) and `FABRIKA_CONTROL_VAULT_KEY_NEW`, and
Control's database from exactly one of:

- `FABRIKA_CONTROL_DATABASE_URL`: Postgres, on Zerops.
- `FABRIKA_CONTROL_D1_DATABASE`: the remote name of Control's D1 database, on Cloudflare, reached over Cloudflare's D1
  HTTP API with `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN`
  ([`d1-http.ts`](../../packages/control/src/bun/d1-http.ts)).

It opens every row with both keys, re-wraps every row the current key opens (in ONE transaction on Postgres; in batches of
50 on D1, which bounds how long a batch may run), opens every row again, and exits 0 only when every row opens with the new key and none with the current
one. The re-wrap of a row is guarded on the data key it read, so a value written while the script runs is never
overwritten: it stays under the key it was written with, the final count shows it, and the run exits 1. `--check` writes
nothing: it counts, and sends one batch as large as the run's largest, of the run's own re-wrap statements naming no
row, so a database or a credential that would refuse the run's batch, or a column it writes, refuses the check. It prints counts and row ids, never a key or a value.

### Rotation on Zerops

Control is stopped for the whole procedure. Applications, IAM and the proxies keep serving; the console, deploys, the
GitHub push webhooks (a push during the window is not deployed: redeliver it from the GitHub App's advanced settings,
or deploy by hand afterwards), Control's maintenance pass and the mail relay stop with it. The relay carries IAM's
sign-in and invitation mail and the installation mail of applications on framework 0.7 or newer
([outbound-email.md](outbound-email.md)): a message sent during the window fails as the relay is unreachable.

1. **Prepare** a checkout of the installation's release (the tag in the sidecar's `fabrika.ref`) with `bun install`,
   Control's database URL in a file `control-db-url`
   ([Reaching Control's database on Zerops](#reaching-controls-database-on-zerops)), and the current key from the
   secrets file:
   `( set -a && . <secrets file> && set +a && printf '%s' "$FABRIKA_CONTROL_VAULT_KEY" ) > vault-key.old`.
2. **Generate the new key:** `head -c 32 /dev/urandom | base64 > vault-key.new`. It is base64, not base64url. Copy it
   into the secrets file now, as a line `FABRIKA_CONTROL_VAULT_KEY_NEW='<the new key>'`: from step 5 on, the vault opens
   only with it, and a scratch directory is no place for its one copy.
3. **Back up the database:** `zops backup create db`, then `zops backup list db` until the new backup is listed:
   the command returns while a long backup still runs. That backup opens only with the current key.
4. **Stop Control:** `zops service stop control`.
5. **Run the rotation:**

   ```bash
   FABRIKA_CONTROL_VAULT_KEY="$(cat vault-key.old)" FABRIKA_CONTROL_VAULT_KEY_NEW="$(cat vault-key.new)" \
     FABRIKA_CONTROL_DATABASE_URL="$(cat control-db-url)" bun run --cwd <checkout>/packages/control rotate-vault-key
   ```

   It ends with `complete: every vault row opens with the new key and none with the current one` and exit 0.
6. **Give Control the new key**, delete-and-create as for IAM's keys, without a restart (Control is stopped):

   ```bash
   zops env unset FABRIKA_CONTROL_VAULT_KEY control
   zops env set FABRIKA_CONTROL_VAULT_KEY - control --sensitive < vault-key.new
   ```

   Then, in the secrets file, put the new key on the `FABRIKA_CONTROL_VAULT_KEY='…'` line and delete the
   `FABRIKA_CONTROL_VAULT_KEY_NEW` line.
7. **Start Control:** `zops service start control`. Check: step 5's command with `--check` appended ends `complete`
   (it writes nothing), and a deploy of an environment that holds vault keys succeeds.
8. **Keep the old key** in `vault-key.old` for as long as `db` keeps backups taken before step 5: they open only with
   it. Then destroy it.

### Rotation on Cloudflare

Control's Worker cannot be stopped, so Control takes the new key first and the script re-wraps the rows right after.
From the moment the platform workflow deploys Control with the new key (step 5) until the script has run (step 6),
Control opens no row still under the old key: whatever needs one fails, and none is replaced. That stops deploys, the
console's secret actions, the GitHub push webhooks (redeliver a push from the GitHub App's advanced settings, or deploy
by hand afterwards), the maintenance passes that read a key, and approval requests that carry a secret: one approved
in the window closes `failed` or `unknown` and must be requested again. Applications, IAM and the proxies keep
serving. Start when no deploy runs, and keep the window short: run step 6 as soon as step 5's workflow succeeds.

1. **Prepare** a checkout of the installation's release (the tag in the sidecar's `fabrika.ref`) with `bun install`,
   and the current key from the installer env file
   (`$XDG_CONFIG_HOME/fabrika/cloudflare/<account>/.env`, `~/.config/…` without `XDG_CONFIG_HOME`):
   `( set -a && . <env file> && set +a && printf '%s' "$FABRIKA_CONTROL_VAULT_KEY" ) > vault-key.old`. Neither the
   GitHub secret nor the Worker secret can be read back: without the env file's copy the key cannot be rotated. The
   env file also holds `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN`, which the script uses. Find the database's
   name with `npx wrangler d1 list`: `<prefix>prod-fabrika-control`, where `<prefix>` is the installation's
   `FABRIKA_CLOUDFLARE_NAME_PREFIX` (usually empty), or `<prefix>prod-vozka` on an installation created before the
   `fabrika` names.
2. **Generate the new key:** `head -c 32 /dev/urandom | base64 > vault-key.new`. It is base64, not base64url. Copy it
   into the env file now, as a line `FABRIKA_CONTROL_VAULT_KEY_NEW='<the new key>'`: from step 5 on, Control needs it,
   and a scratch directory is no place for its one copy.
3. **Note a restore point:** `npx wrangler d1 time-travel info <database>` prints the bookmark of the database's current
   state. A restore to it (`npx wrangler d1 time-travel restore <database> --bookmark=<bookmark>`) opens only with the
   current key.
4. **Check before the window:** run step 6's command with `--check` appended. It reads every row and sends one batch
   as large as the run's largest, of re-wraps that name no row, so it writes nothing. It must end `not complete` after a line
   `before: <n> vault rows: <n> open with the current key, 0 with the new key, 0 with neither` and a line
   `batch probe: …`. That proves the database name, the token's access to it, that `vault-key.old` opens every row,
   and that the API takes a batch of that size. Anything else (a refusal, rows with neither key, fewer rows under the current
   key): stop here and find out why; nothing has changed yet.
5. **Give Control the new key** and wait for the workflow to succeed (`gh run list --workflow=platform.yml --repo …`):

   ```bash
   gh secret set FABRIKA_CONTROL_VAULT_KEY --env <account> --repo <owner>/<sidecar repository> < vault-key.new
   gh workflow run platform.yml --repo <owner>/<sidecar repository>
   ```

6. **Run the rotation:**

   ```bash
   ( set -a && . <env file> && set +a && FABRIKA_CONTROL_VAULT_KEY="$(cat vault-key.old)" \
     FABRIKA_CONTROL_VAULT_KEY_NEW="$(cat vault-key.new)" FABRIKA_CONTROL_D1_DATABASE=<database> \
     bun run --cwd <checkout>/packages/control rotate-vault-key )
   ```

   It ends with `complete: every vault row opens with the new key and none with the current one` and exit 0. When it
   ends `not complete`, a Control instance of the previous version wrote a row under the old key while the script
   ran: run it again until it ends `complete`.
7. **Update the env file:** put the new key on the `FABRIKA_CONTROL_VAULT_KEY='…'` line and delete the
   `FABRIKA_CONTROL_VAULT_KEY_NEW` line, so a re-run of `platform init` keeps the key Control runs with.
8. **Check:** a few minutes later, step 6's command with `--check` appended ends `complete` (it writes nothing), and a
   deploy of an environment that holds vault keys succeeds.
9. **Keep the old key** in `vault-key.old` for as long as D1 Time Travel can restore a point before step 6 (30 days on
   the Workers Paid plan), and as long as any copy of Control's database made before it exists: they open only with
   it. Then destroy it.

**Abort** after step 5, when step 6 cannot run or keeps failing: give Control the old key back with step 5's commands
and `vault-key.old` in place of `vault-key.new`, wait for the workflow, then run step 6's command with the two keys
swapped (`FABRIKA_CONTROL_VAULT_KEY="$(cat vault-key.new)" FABRIKA_CONTROL_VAULT_KEY_NEW="$(cat vault-key.old)"`) until
it ends `complete`. That re-wraps under the old key every row Control wrote under the new one, and every row step 6
already re-wrapped. Then delete the `FABRIKA_CONTROL_VAULT_KEY_NEW` line from the env file.

UNVERIFIED: this procedure has not been run against a live Cloudflare installation; the script is tested against a fake
of the D1 HTTP API (`packages/control/src/__tests__/rotate-vault-key-d1.test.ts`). The run re-wraps in several batches,
and Cloudflare does not document whether the API runs one batch in one transaction; nothing above relies on either: a
partial run leaves rows under both keys, and step 6 run again finishes it.

### An interrupted run

- **The run stopped (lost connection, killed process, refused row):** run the rotation command (step 5 on Zerops, step 6
  on Cloudflare) with `--check` first. On Postgres the re-wrap is one transaction, so it shows either every row under
  the current key (nothing committed) or every row under the new one (the commit landed before the run stopped). On
  Cloudflare it may show both. Then run the command again, which re-wraps what is left or nothing, and continue at the
  step after it.
- **A row neither key opens:** the run refuses before writing anything and names the row ids. When every row is
  counted so, `vault-key.old` is not the key the rows were sealed under. Such a row was sealed
  under a third key or altered in the database. Find out which before you delete anything: a value Control cannot open
  is lost either way.
- **On Zerops, Control ran with the old key after the run committed** (started before step 6): it can open no vault
  row, so its deploys fail, and every value it wrote then is under the old key. `--check` counts those rows under the
  current key. Stop Control, run step 5 again (it re-wraps only those rows), then continue at step 6.
- **On Zerops, Control runs with the new key and `--check` at step 7 still counts rows under the old one:** stop Control
  and run step 5 again; nothing in step 6 changes.
- **On Cloudflare, Control still runs with the old key after step 6** (step 5's workflow failed, or ran before the
  secret was set): it opens no vault row, and every value it writes is under the old key. Run step 5 again until its
  workflow succeeds, then step 6 again, which re-wraps those rows. When `--check` at step 8 counts rows under the old
  key, run step 6 again.

## Reaching Control's database on Zerops

Control's database is the `db` service's: `FABRIKA_CONTROL_DATABASE_URL` of `control` is
`${db_connectionTlsString}/${db_dbName}?sslmode=require`. Connect your machine to the project's private network with
`zcli vpn up <project id>`, read `connectionTlsString` and `dbName` of `db` in the Zerops GUI, and write
`<connectionTlsString>/<dbName>?sslmode=require` to `control-db-url`. `psql "$(cat control-db-url)"` runs the SQL above.
UNVERIFIED: this path has not been run against a live Zerops installation; the script itself is tested against
Postgres (`packages/control/src/__tests__/rotate-vault-key.test.ts`).
