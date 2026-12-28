# Installing Fabrika on AWS

**Under construction.** No installation has run this yet; the first run against an account is the provider's live
check. The commands below make an installation's infrastructure and services, register the console with IAM and
admit the first administrator.

## What you need first

1. **An AWS account of its own, a region, and administrator access in that account.** Give the installation an
   account that holds nothing else: the workflow that upgrades it later may change what other workloads in the same
   account run, which no permissions boundary prevents. The run creates IAM roles and
   policies (under `/fabrika/`), which is as much as an administrator's power, so a narrower policy buys nothing. It
   creates: two VPCs with their subnets and gateways, two load balancers, an RDS PostgreSQL instance, ECS clusters,
   services and task definitions, a Service Connect namespace (Cloud Map), CodeBuild projects, ECR repositories,
   CloudWatch log groups, Lambda functions, S3 buckets, Parameter Store values, CloudFormation stacks (the ceilings
   first: the permissions boundaries every platform role carries, which only your own credentials change), and the ECS
   service-linked role on a fresh account. Export your credentials as the standard variables:
   `eval "$(aws configure export-credentials --format env)"`. The run checks first that they are the account you name.
2. **Four hosts, and access to their DNS**: IAM's, Control's (the console), Operations', and the applications'
   listener's default host, which must be none of the other three. Each gets a certificate of exactly its host (ACM,
   validated by DNS, in the installation's region): the install requests them, and you add the records it prints.
3. **The release**: its full commit id (`git rev-parse <tag>^{commit}` in your checkout of the release's tag), and
   the Bun image applications build from, by digest (`docker.io/oven/bun@sha256:...`).

## Install

```bash
fabrika platform install --provider=aws \
  --account-id=<12 digits> --region=<region> --environment=production \
  --iam-host=<host> --control-host=<host> --operations-host=<host> --apps-host=<host> \
  --cloudtrail=<on|off> \
  --commit=<40 hex> --base-image=<image@sha256:...>
```

**`--cloudtrail` has no default.** Name `on` in an account that neither it nor its organization records with a trail
(an account kept for the installation alone, as recommended below, usually is one): the installation's trail is then
the account's first, which costs only its bucket. Name `off` where a trail already records the account's management
events in every region: another would be a second copy, charged per event. See
[Keep the audit trail out of reach](#keep-the-audit-trail-out-of-reach).

**One balancer serves the platform and the applications** unless you name `--platform-balancer=own`
(`FABRIKA_AWS_PLATFORM_BALANCER`). One balancer saves about 27 USD a month. In exchange, the platform proxy's target
group is one that Control's role, used against its code, could join an application's task to. A guard detects and
removes such a target within a minute, but nothing prevents it. With `own`, the platform keeps a balancer of its own in
its own network, where that join is impossible. ADR-0095 weighs the two. The guard checks every minute. It also reacts
at once to the calls that open the hole, but only while a CloudTrail trail logs the region: the installation's own
(`--cloudtrail=on`) or the account's. The guard reports to the SNS topic `fabrika-platform-alerts`, and so do two
alarms, for a guard that fails or stops running. Subscribe an address that somebody reads:
`aws sns subscribe --topic-arn arn:aws:sns:<region>:<account id>:fabrika-platform-alerts --protocol email --notification-endpoint <address>`,
then confirm it from the message SNS sends.

**The certificates first.** For each host the run takes the account's certificate of exactly that host (an
issued one before one waiting for its record, the newest of each); for a host with none it asks, then requests one. Until every one is issued it prints
the DNS records to add (`CNAME <name> -> <value>`) and stops before anything else. Add them, and keep them: ACM renews
each certificate with its record. Run the same command again once ACM has issued them (minutes, once the records
resolve); it finds the same certificates and goes on. To use a certificate you already have, name it
(`--iam-certificate=<ARN>`, and so on): it must be this account's and region's, of exactly its host, and issued.

It records these choices in the account (`/fabrika/platform/installation/record`), asks once, then applies the
platform's stacks in order, builds the release's two images, runs the database setup and starts the services. It
takes most of an hour, the database most of it. A run that stops part way (a stack still settling, a refused call)
is finished by running the same command again, with the same choices. One that stopped once its services were being
created is finished by `platform upgrade` instead (below), which the install's refusal says.

People sign in with a password unless you name `--auth-methods`. OIDC takes `--oidc-issuer`, `--oidc-client-id` and
`FABRIKA_IAM_OIDC_CLIENT_SECRET` in the environment. To admit accounts of one organization only, set
`FABRIKA_IAM_OIDC_REQUIRED_CLAIMS` too, for Google `{"hd":"example.com"}`. `email` beside either lets people sign in with a
link or a code sent by e-mail, once an administrator allows it in the console (Settings → Sign-in by e-mail); it needs a
mail provider. Mail takes `--email-provider` and its variables; to keep it in
the account, send it through SES (next section).

## Send mail through Amazon SES

IAM's sign-in mail and the applications' mail (through Control's relay) can go through SES in the installation's own
account, signed with the services' task roles: no key is stored anywhere.

1. **Verify the sending domain in SES**, in the region you send from (any region SES runs in; it need not be the
   installation's):

   ```bash
   aws sesv2 create-email-identity --region <ses region> --email-identity <domain>
   ```

   It answers three DKIM tokens (`DkimAttributes.Tokens`, also on the identity's page in the SES console). Publish
   one CNAME per token, `<token>._domainkey.<domain>` pointing at `<token>.dkim.amazonses.com`, and keep them: SES
   signs every message with them. The identity is verified once SES sees them (`aws sesv2 get-email-identity`,
   `VerifiedForSendingStatus: true`). A domain that publishes DMARC passes it through these DKIM signatures.
   Optionally give it a custom MAIL FROM domain (a subdomain, `aws sesv2 put-email-identity-mail-from-attributes`) with
   exactly one MX record `10 feedback-smtp.<ses region>.amazonses.com` and a TXT record
   `"v=spf1 include:amazonses.com ~all"`, so SPF aligns too.
2. **Leave the sandbox.** A new account's SES sends only to verified addresses, 200 messages a day. Request production
   access for that region (the SES console's Account dashboard, or `aws sesv2 put-account-details`) before people
   rely on it.
3. **Keep bad addresses out.** Turn on the account's suppression list for bounces and complaints:
   `aws sesv2 put-account-suppression-attributes --region <ses region> --suppressed-reasons BOUNCE COMPLAINT`. SES
   then accepts a message to a suppressed address and drops it, which keeps the account's bounce rate down. Fabrika
   does not read SES's bounce and complaint events yet; without event destinations SES mails them to the sender's
   address (its Return-Path), so that address should be one somebody reads.
4. **Install with SES** on the task role:

   ```bash
   FABRIKA_EMAIL_SES_REGION=<ses region> FABRIKA_EMAIL_SES_CREDENTIALS=task-role \
   fabrika platform install --provider=aws ... --email-provider=ses --email-from=<address at the domain>
   ```

   The install grants IAM's and Control's task roles `ses:SendEmail` on that domain's identity alone (and on the
   account's configuration sets, which a message names only when `FABRIKA_EMAIL_SES_CONFIGURATION_SET` is set). It is
   one of the installation's choices, `--ses-identity`: the sender's domain unless you name another identity (a
   verified address, or a parent domain). An existing installation gets the grant from an upgrade that names it
   (`platform upgrade ... --ses-identity=<domain>`); `--ses-identity=none` removes it. The mail transport itself is
   set once, at install, like any other; an upgrade does not change it.

A configuration set (`FABRIKA_EMAIL_SES_CONFIGURATION_SET`) is where SES's event destinations and per-set suppression
live; a second one for newsletters (`FABRIKA_EMAIL_SES_BROADCAST_CONFIGURATION_SET`) lets the installation send
broadcast mail, kept apart from sign-in mail's reputation. Without it SES sends no broadcast.

## Point the hosts

The run ends by naming the DNS name to point IAM's, Control's and Operations' hosts at (a CNAME, or an alias record in
Route 53). With one balancer it is the applications' balancer, which every application's host points at as well. With
`own`, the platform's hosts go to the platform's balancer, and the applications' hosts to the applications' balancer.
Both are named in the outputs of the CloudFormation stack `fabrika-platform-balancers`.

## Admit the first administrator

Once the hosts resolve to the balancer:

```bash
fabrika platform admin --provider=aws --account-id=<12 digits> --region=<region> --email=<address>
```

It registers the console and IAM's own vocabulary with IAM, then admits the address as the first administrator. IAM's
provisioning key is read from the installation, never typed. Without a mail service it prints an enrollment URL that
sets the first password: a credential, printed once and stored nowhere, to hand to that person yourself. Running it
again admits nobody twice; `--reissue` replaces an enrollment that expired unopened.

## Keep the keys

The installation's generated keys exist only in Parameter Store, under `/fabrika/platform/<service>/`. Losing
Control's vault key (`/fabrika/platform/control/FABRIKA_CONTROL_VAULT_KEY`) loses every application's secrets, and
losing IAM's signing keys ends every session. Copy them, and the database's passwords under
`/fabrika/platform/database/`, to the password manager you keep such things in. This prints every one of them:

```bash
aws ssm get-parameters-by-path --path /fabrika/platform/ --recursive --with-decryption --output json > fabrika-keys.json
```

Its output is every secret of the installation. Write it to a file you move into the password manager and then
delete, never to a terminal whose scrollback is logged or a shell history that others read. An upgrade refuses to run
with a key missing rather than make a new one.

## Restore the database

RDS keeps seven days of the database's backups, to the second. To bring IAM, Control and Operations back to their
state at a past time:

```bash
fabrika platform restore --provider=aws --account-id=<12 digits> --region=<region> --to=<latest|2026-12-01T10:14:59Z>
```

It restores a copy of the database instance as of that time, renames the instance aside (kept, deletion-protected,
with everything written after that time), gives the copy its identifier, so no endpoint or setting changes, and
redeploys the three services. They fail requests from the first rename until the redeploy ends. The same command with
the same `--to` resumes a run that stopped.

**Before you run it, write down who and what lost access since that time, and which secrets changed**: the restore brings
the removed people, keys, grants and old secrets back, and the restored console no longer shows them. What is and is not restored, how to check the result, how to delete the
replaced instance and the same steps by hand: `docs/reference/restoring-on-aws.md` in the release's repository.

## A stack whose create failed

Control creates a namespace's stack (`fabrika-ns-…`) and an application environment's (`fabrika-app-…`) with
CloudFormation, which deletes what a failed create made. When the create failed before the stack's IAM roles existed,
that delete can end `DELETE_FAILED` on those roles: IAM checks the delete of a role that was never made against its
name without the `/fabrika/…/` path, which Control's role may not touch. Control then refuses the stack ("an operator
must repair or delete it"). Look at the stack's resources in the CloudFormation console; when the only ones left are
roles `DELETE_FAILED` whose names `aws iam get-role --role-name <name>` answers with `NoSuchEntity`, delete the stack
keeping those logical ids, which keeps nothing real:

```bash
aws cloudformation delete-stack --region <region> --stack-name <stack> --retain-resources <LogicalId> <LogicalId>
```

A namespace's Service Connect namespace can outlive the rollback: Cloud Map creates it asynchronously, and when the
rollback's delete comes before that create finishes, CloudFormation marks it deleted while it is still being made. A
Cloud Map namespace named like the stack (`fabrika-ns-…`, tagged `fabrika:namespace`) that remains blocks the next
create; delete it:

```bash
aws servicediscovery list-namespaces --region <region> --query "Namespaces[?Name=='<stack>'].Id"
aws servicediscovery delete-namespace --region <region> --id <namespace id>
```

Then fix what failed the create (its first `CREATE_FAILED` event says what) and create the namespace again, or
reconcile it in the console; for an environment, deploy again. A role that does exist is not retained: find why its
delete failed first.

## Upgrade

The account, the region and the new release; every other choice is the installation's own, read from its record:

```bash
fabrika platform upgrade --provider=aws --account-id=<12 digits> --region=<region> \
  --commit=<40 hex> --base-image=<image@sha256:...>
```

It builds the release's images (or finds them built), runs the database setup before any service moves, rewrites what
the release derives, rolls the services, and registers the console's vocabulary with IAM again, since a release may
change it. An upgrade that finishes an install whose hosts point nowhere yet cannot reach IAM: it says so and names
`platform admin`, which registers both once they do. An answer from IAM that refuses fails the run.

The record (`/fabrika/platform/installation/record`) is in the keys' backup above. If it is lost, restore it from
there, or run the upgrade naming every choice the install named, `--mcp-authoring`, `--ses-identity` (or `none`), the
three retentions, the settings of [Availability and backups](#availability-and-backups) (`--aws-backup=off`, or `on`
with its lock, days and copy region) and the audit bucket's days (or `off`, [The audit export](#the-audit-export))
included: it writes the record back. The ranges must be the networks' own, the hosts, the environment's name and the
retentions the ones the installation holds, and the settings the ones its stacks were last applied with, or it refuses.
A sign-in method or a mailer you changed by hand stays as you set it.

To admit accounts of one organization only on an installation that signs people in with OIDC, write the claims its
provider's token must carry, then run `platform upgrade`, which starts IAM with them:

```bash
aws ssm put-parameter --region <region> --name /fabrika/platform/iam/OIDC_REQUIRED_CLAIMS --type SecureString \
  --value '{"hd":"example.com"}'
```

Name a certificate (`--control-certificate=<ARN>`, after renewing it under a new ARN), `--mcp-authoring`,
`--ses-identity`, a retention or a setting of availability and backups to change it; the run names the change before it asks. A changed network range, host or environment name is refused: those
would replace the networks or rewrite what every service derives. An upgrade requests no certificate: each one, the
record's or the one named, must be issued, so one that expired or was revoked is refused until you name another.

### One balancer for an installation that has two

An installation made before the shared balancer has two balancers (`own`), and keeps them through upgrades. To move
to one without an outage, in three steps:

1. **`platform upgrade ... --platform-balancer=both`.** The networks are joined by a peering, and the applications'
   balancer takes the platform's three hosts as well, with their certificates. The platform's own balancer keeps
   serving. Upgrade with this release once first, without the flag: a namespace whose host rule an earlier release
   put at priority 1, 2 or 3 makes this step fail ("priority in use", and the balancers' stack rolls back). Deploying
   that namespace again moves its rule.
2. **Move the platform's hosts** to the applications' balancer's DNS name, which the run names. Wait until the old
   records' TTL has passed and the hosts answer from it.
3. **`platform upgrade ... --platform-balancer=shared`.** The platform proxy leaves the old balancer, and then the old
   balancer, its group and its target group are deleted.

`--platform-balancer=own` from `both` goes back. From `own`, `shared` is refused, since the hosts would still point at
the balancer it deletes. Subscribe to the alert topic (see [Install](#install)) at step 1.

**Expect a short gap on every upgrade with one balancer.** When an upgrade replaces the platform proxy's task, IAM,
Control and the console can fail requests for about ten seconds, plus the guard's run, because ECS does not wait for
the shared balancer's target group (backlog 319).

### Retention

How long the installation keeps its logs is a choice of the install, and an upgrade may change it:

- `--iam-auth-log-retention-days=<days>` (`FABRIKA_IAM_AUTH_LOG_RETENTION_DAYS`): IAM's sign-in log, 30 days unless
  named; IAM's daily prune deletes older rows.
- `--iam-audit-retention-days=<days|forever>` (`FABRIKA_IAM_AUDIT_RETENTION_DAYS`): IAM's audit events, kept forever
  unless named. `forever` takes a retention back.
- `--log-retention-days=<days>` (`FABRIKA_AWS_LOG_RETENTION_DAYS`): every CloudWatch log group of the installation
  (the platform's tasks, its image builds and Lambdas, each application environment's and namespace proxy's) but the
  audit export's (below), 30 days unless named; one of CloudWatch Logs' retentions (1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731,
  1096, 1827, 2192, 2557, 2922, 3288, 3653).

A requirement of twelve months is `--iam-auth-log-retention-days=400 --iam-audit-retention-days=400
--log-retention-days=400`. The install records them; an upgrade keeps them unless it names another. A run that changes
one writes it to IAM's and Control's parameters, restarts the services whose values changed, applies it to the
platform's log groups through their stacks and sets it on every application's and namespace's existing log group.
Control renders the new value into each of those stacks at its next deploy or reconcile.

### Availability and backups

How available the platform is and how its data is backed up is a choice of the install, and an upgrade may change it.
Unless named, an installation has what every installation had before these were choices, and an upgrade that names
none changes nothing:

- `--database-multi-az=<on|off>` (`FABRIKA_AWS_DATABASE_MULTI_AZ`): a synchronous standby of the database in a second
  zone, which RDS fails over to. Off unless named. It roughly doubles the instance's and its storage's cost.
- `--database-backup-days=<1-35>` (`FABRIKA_AWS_DATABASE_BACKUP_DAYS`): how many days of daily backups RDS keeps, with
  point-in-time recovery within them. 7 unless named. Fewer days delete the older backups.
- `--database-backup-copy-region=<region|none>` (`FABRIKA_AWS_DATABASE_BACKUP_COPY_REGION`): a second region RDS
  replicates the backups to, kept as many days, encrypted with that region's `aws/rds` key. None unless named; `none`
  stops it. It costs the replicated storage and the transfer between the regions. RDS replicates between some region
  pairs only: a pair it refuses fails the database's stack, and the record keeps the region until an upgrade names
  another one or `none`.
- `--platform-tasks=<1-4>` (`FABRIKA_AWS_PLATFORM_TASKS`): how many tasks IAM, Control, Operations and the platform
  proxy each run, spread over two zones. 1 unless named. Each task holds up to two database connection pools on a small
  instance, and the bound of 4 is not derived from its connection limit: watch the database's connections before
  raising it.
- `--bucket-versioning=<on|off>` (`FABRIKA_AWS_BUCKET_VERSIONING`): versioning on the run logs' and Operations'
  buckets, each earlier version of an object kept as many days as the database's backups. Off unless named. S3 never
  takes a versioned bucket back to unversioned: `off` suspends it, and the earlier versions still expire. An object
  deleted from a versioned bucket, an erasure included, stays as an earlier version until it expires.

The run applies them through the database's, the runtime's and the services' stacks. RDS turns Multi-AZ on or off and
changes the backup days in place, with a short interruption at most.

The account itself can still delete these backups: an administrator can shorten the days or delete a snapshot. The
backups below cannot be deleted that way.

### AWS Backup with a locked vault

An installation may also back the database up through AWS Backup, into a backup vault with a Vault Lock and a copy in a
second region. Off unless named; an install or an upgrade turns it on:

- `--aws-backup=on` (`FABRIKA_AWS_BACKUP`): a daily backup of the database (at 03:00 UTC) into the vault
  `fabrika-platform` in the installation's region, each one copied to the vault of the same name in the copy region.
- `--aws-backup-copy-region=<region>` (`FABRIKA_AWS_BACKUP_COPY_REGION`): the second region, required with
  `--aws-backup=on`; not the installation's own.
- `--aws-backup-days=<7-3650>` (`FABRIKA_AWS_BACKUP_DAYS`): how long each backup and its copy are kept. 35 unless named.
  Both vaults' locks take it as their minimum and maximum retention.
- `--aws-backup-lock=<governance|compliance>` (`FABRIKA_AWS_BACKUP_LOCK`): the lock's mode. **Governance unless named.**
  - **Governance** stops everyone the installation's ceiling binds (the sidecar workflow, every platform service) from
    deleting a backup early, shortening its days, lifting the lock or deleting a vault. You, with your own administrator
    credentials, can still lift it (`aws backup delete-backup-vault-lock-configuration`) and then delete backups.
  - **Compliance: irreversible.** Seven days after it is set, nobody can lift or change the lock: not you, not the
    account's root user, not AWS support. No backup can be deleted before its days end, the days cannot change, and
    neither vault can be deleted while it holds a backup. Every backup is paid for until its days end, an erasure
    request (a person's right to erasure) cannot reach the backups before then, and a backup kept too long by mistake
    is kept anyway. Within the seven days you can still lift it by hand. The run asks a question of its own before it
    sets compliance mode.

What it costs (AWS's Price List API, read 2026-12-01; check the prices of your regions before choosing):

- The lock itself is free ([AWS Backup Vault Lock](https://docs.aws.amazon.com/aws-backup/latest/devguide/vault-lock.html):
  "available at no additional charge").
- Each backup is an RDS snapshot billed as RDS backup storage, in each of the two regions: USD 0.095 per GB-month in
  eu-west-1 (Ireland), 0.103 in eu-central-1 (Frankfurt) (`AmazonRDS`, usage types `EU-RDS:ChargedBackupUsage` and
  `EUC1-RDS:ChargedBackupUsage`; [RDS for PostgreSQL pricing](https://aws.amazon.com/rds/postgresql/pricing/), "Backup
  storage"). What each daily snapshot adds depends on how much changed: check the bill after the
  first week.
- Each copy crosses regions: USD 0.02 per GB from eu-central-1 to eu-west-1 or eu-west-2 (`AWSDataTransfer`, usage
  types `EUC1-EU-AWS-Out-Bytes` and `EUC1-EUW2-AWS-Out-Bytes`;
  [EC2 data transfer pricing](https://aws.amazon.com/ec2/pricing/on-demand/#Data_Transfer)). See also
  [AWS Backup pricing](https://aws.amazon.com/backup/pricing/).

An upgrade keeps AWS Backup as it is unless it names a change: governance may become compliance, and governance's days
may change. It never undoes what the account holds: an upgrade refuses `--aws-backup=off` (a locked vault keeps its
backups anyway), another copy region (the old one's vault keeps its backups), and, under compliance, another mode or
other days. A run that stopped before it applied the backup stacks (a copy region not enabled in the account, say) has
locked nothing yet: the next upgrade may name another copy region, or `--aws-backup=off`. Never delete either backup
stack: its vault stays, and the next run cannot create the stack again over it.

Its two stacks (`fabrika-platform-backup`, and `fabrika-platform-backup-copy` in the copy region) are yours alone, like
the ceilings: the sidecar workflow may only read them, so the run that turns AWS Backup on or changes it is one you run
with your own credentials. The workflow's later upgrades find them unchanged and go on. A release that changes their
template stops the workflow after the database stack, which it has already applied: run that upgrade once yourself.

To restore, AWS Backup restores a backup into a new RDS instance (`aws backup start-restore-job`, or the console's
"Restore"), with your own credentials: a restore passes a role to AWS Backup, which no platform role may.
`platform restore` does not read these backups.

### The audit export

IAM copies every sign-in decision (`auth_log`) and audit event (`audit_events`) as one JSON line to the log stream
`export` of the log group `/fabrika/audit/iam`, which the runtime stack creates and keeps when the stack goes
(ADR-0094). Each line carries `seq`, its place in the export, and `source`, the table it came from. The copy is made
within seconds; a newly configured stream first receives every row the database still keeps. The group has no
retention: it keeps the records after IAM's own retention prunes them, so it keeps the client addresses and user agents
they hold as well. Set a retention on it yourself if your policy bounds that. While the export is behind, IAM's prune
keeps the rows the stream does not hold yet. The group has deletion protection: nobody deletes it until it is turned
off.

`--audit-bucket-retention-days=<1-36500|off>` (`FABRIKA_AWS_AUDIT_BUCKET_RETENTION_DAYS`) exports to an S3 bucket
instead, `fabrika-audit-<account id>`, under Object Lock in compliance mode: each version of an object is kept that
many days, and nobody, the account's root user included, deletes or changes it before they end. Off unless named. Each
append is one object of JSON lines under `iam/`, named by its first line's `seq`, and an object already there is never
written again, so the bucket holds each line once. The bucket's policy lets IAM's task role alone write to it. A
deletion without a version id still adds a delete marker, which hides an object from a plain listing while its locked
version stays: an auditor lists the object versions (`aws s3api list-object-versions`), not only the objects. The ceilings stack makes the bucket, so naming it on an upgrade is an upgrade
run with your own credentials (below). IAM then copies every row the database still keeps into the bucket, oldest first;
the log group keeps what it already holds. Choose the days with care:

- Object Lock never comes off a bucket, so `off` is refused once the bucket exists. A changed number applies to objects
  written after it; each existing object keeps the days it was written with.
- The bucket holds client addresses and user agents for those days, and no erasure request removes them sooner. Name a
  period your records of processing can justify.
- S3 keeps a bucket that holds locked objects: deleting the ceilings stack leaves it, and it costs its storage until
  the last object's days end.

## Upgrade from GitHub (the sidecar)

From then on, a GitHub workflow can run the upgrade for you, in a private repository of your own, with no key stored
anywhere. With `gh` signed in (rights to create the repository) and your own credentials exported:

```bash
fabrika platform init --provider=aws --account-id=<12 digits> --region=<region> \
  --repo=<owner>/<name> --tag=<published tag> --base-image=<image@sha256:...>
```

It asks before each step:

1. It creates the repository, or refreshes it, with the workflow and `fabrika.ref`, which pins the release.
2. It sets the repository's OIDC subject to its numeric ids, and applies the deployer: the role AWS gives to a job of
   that repository running in the installation's GitHub Environment (named after its environment) alone.
3. It writes that Environment's four variables (the account, the region, the role's ARN, the base image). There is no
   secret to write.

To upgrade, bump `fabrika.ref` to a newer tag and push.

**Require a person to approve every upgrade.** The deployer is an administrator of the account inside the installation's
ceiling: it can make no IAM user, key or identity provider, can neither widen nor re-trust itself, and passes roles only
to the installation's services. Whoever can run the workflow in that Environment can still do what the platform's
stacks can. In particular, a role it makes may be given a trust pointing outside the account, and whoever takes it gets
the ceiling and no more. So add yourself as a required reviewer of the Environment (init prints the `gh` command), keep
it restricted to `main`, and keep the account for the installation alone: in an account shared with other workloads,
the deployer could change what they run.

A release that changes the ceilings (the boundaries every platform role carries) stops the workflow before anything
moves. Run that one upgrade yourself, with your own credentials; the workflow runs the next ones.

## Keep the audit trail out of reach

The installation keeps a record of what happens in the account and makes it hard to remove (ADR-0094):

- **CloudTrail records the account's management events.** Every account keeps 90 days of them in CloudTrail's event
  history, in each region, free and beyond anyone's reach to change or delete. A trail keeps them longer, in a bucket.
  The installation makes no trail of its own unless you name `--cloudtrail=on` (`FABRIKA_AWS_CLOUDTRAIL`): an
  account's first trail of management events costs nothing but its bucket, and a second copy is charged per event
  (about 6 to 10 USD a month for a small installation, ADR-0095). An install has no default for it; choose:
  - **The account or its organization already has a trail** of management events in every region: `--cloudtrail=off`.
    That trail is the record. The platform's boundary keeps every platform role from stopping, deleting or
    changing any trail of the account (an organization trail is out of the account's reach anyway), but not from
    deleting the files in that trail's bucket when the bucket is in this account: deliver the trail to another
    account, or add your bucket to the service control policy below.
  - **The account has no trail** (a dedicated account usually has none): `--cloudtrail=on`. Off would leave only the
    event history: nothing older than 90 days, no signed copy, and a search region by region. The trail
    `fabrika-platform` records every management event in every region into the versioned bucket
    `fabrika-trail-<account id>`. Log file validation signs each hour's files in a digest, so a changed or removed file
    is found: `aws cloudtrail validate-logs --trail-arn arn:aws:cloudtrail:<region>:<account id>:trail/fabrika-platform
    --start-time <time>`. The bucket has no lifecycle and grows with the account's activity; the platform's roles may
    not add one, so any expiry of the trail's files is yours to set, with your own credentials.

  An installation an earlier release made has the trail and keeps it until an upgrade names `--cloudtrail=off`, which
  is an upgrade with your own credentials (the ceilings stack changes). CloudFormation then deletes the trail and
  leaves its bucket with every file in it; delete the bucket yourself once you no longer need them. To turn the trail
  on again later, delete that bucket first: the stack makes it anew under the same name.
- **IAM's audit export** goes to a log group with deletion protection, or to the audit bucket under Object Lock
  ([The audit export](#the-audit-export)).
- **The platform's boundary** keeps every platform role, the sidecar workflow's deployer included, from deleting a log
  group under `/fabrika/audit/` or changing its retention, key or data protection policy, and every one but IAM's from
  writing to it; from stopping, deleting or changing any trail of the account or a CloudTrail Lake event data store;
  from changing
  the trail's or the audit bucket's policy, Object Lock, versioning, lifecycle, ownership, encryption or public access
  block, or deleting either bucket; and from deleting an object or an object version in them or changing its retention.
  The trail and both buckets belong to the ceilings stack, which only your own credentials apply. A release that adds
  them stops the workflow once; run that upgrade yourself.

What the boundary does not hold is your own administrator access and the account's root user: either can stop the
trail, delete the log group or empty the trail's bucket. Only the audit bucket's objects resist them, through Object
Lock. To hold them too, put the account in an AWS Organization, not as its management account (a service control
policy does not apply there), and attach this service control policy to the account from the management account.
Replace `<account id>`, and name a break-glass role that alone may still change these resources, with its path: a role
of IAM Identity Center lives under `aws-reserved/sso.amazonaws.com/<region>/`, so its pattern is
`arn:aws:iam::<account id>:role/aws-reserved/sso.amazonaws.com/*/AWSReservedSSO_<permission set>_*`.
`KeepTheTrail` holds every trail and CloudTrail Lake event data store of the account, not only the installation's:
where other automation owns one (a security baseline deployed by StackSets, a landing zone's trail), add its execution
role to that statement's exception beside the break-glass role, or it can no longer update its trail:

```json
{
	"Version": "2012-10-17",
	"Statement": [
		{
			"Sid": "KeepTheTrail",
			"Effect": "Deny",
			"Action": [
				"cloudtrail:StopLogging",
				"cloudtrail:DeleteTrail",
				"cloudtrail:UpdateTrail",
				"cloudtrail:PutEventSelectors",
				"cloudtrail:PutInsightSelectors",
				"cloudtrail:DeleteEventDataStore",
				"cloudtrail:UpdateEventDataStore",
				"cloudtrail:StopEventDataStoreIngestion"
			],
			"Resource": [
				"arn:aws:cloudtrail:*:<account id>:trail/*",
				"arn:aws:cloudtrail:*:<account id>:eventdatastore/*"
			],
			"Condition": {
				"ArnNotLike": {
					"aws:PrincipalArn": "arn:aws:iam::<account id>:role/<break-glass role>"
				}
			}
		},
		{
			"Sid": "KeepTheAuditLogGroups",
			"Effect": "Deny",
			"Action": [
				"logs:DeleteLogGroup",
				"logs:DeleteLogStream",
				"logs:PutRetentionPolicy",
				"logs:DeleteRetentionPolicy",
				"logs:AssociateKmsKey",
				"logs:DisassociateKmsKey",
				"logs:PutDataProtectionPolicy",
				"logs:DeleteDataProtectionPolicy"
			],
			"Resource": "arn:aws:logs:*:<account id>:log-group:/fabrika/audit/*",
			"Condition": {
				"ArnNotLike": {
					"aws:PrincipalArn": "arn:aws:iam::<account id>:role/<break-glass role>"
				}
			}
		},
		{
			"Sid": "OnlyIamWritesTheExport",
			"Effect": "Deny",
			"Action": ["logs:PutLogEvents", "logs:CreateLogStream"],
			"Resource": "arn:aws:logs:*:<account id>:log-group:/fabrika/audit/*",
			"Condition": {
				"ArnNotLike": {
					"aws:PrincipalArn": [
						"arn:aws:iam::<account id>:role/fabrika/platform/fabrika-platform-iam",
						"arn:aws:iam::<account id>:role/<break-glass role>"
					]
				}
			}
		},
		{
			"Sid": "KeepTheAuditBuckets",
			"Effect": "Deny",
			"Action": [
				"s3:DeleteBucket",
				"s3:PutBucketPolicy",
				"s3:DeleteBucketPolicy",
				"s3:PutBucketObjectLockConfiguration",
				"s3:PutBucketVersioning",
				"s3:PutLifecycleConfiguration",
				"s3:PutBucketAcl",
				"s3:PutBucketOwnershipControls",
				"s3:PutBucketPublicAccessBlock",
				"s3:PutEncryptionConfiguration"
			],
			"Resource": [
				"arn:aws:s3:::fabrika-trail-<account id>",
				"arn:aws:s3:::fabrika-audit-<account id>"
			],
			"Condition": {
				"ArnNotLike": {
					"aws:PrincipalArn": "arn:aws:iam::<account id>:role/<break-glass role>"
				}
			}
		},
		{
			"Sid": "KeepTheAuditObjects",
			"Effect": "Deny",
			"Action": [
				"s3:DeleteObject",
				"s3:DeleteObjectVersion",
				"s3:PutObjectRetention",
				"s3:PutObjectLegalHold",
				"s3:BypassGovernanceRetention"
			],
			"Resource": [
				"arn:aws:s3:::fabrika-trail-<account id>/*",
				"arn:aws:s3:::fabrika-audit-<account id>/*"
			],
			"Condition": {
				"ArnNotLike": {
					"aws:PrincipalArn": "arn:aws:iam::<account id>:role/<break-glass role>"
				}
			}
		}
	]
}
```

Without the installation's own trail, put your account trail's bucket (when it is in this account) in place of
`fabrika-trail-<account id>`. Attach it after the upgrade that made the trail and the buckets. From then on, a release that changes them, and a
changed `--audit-bucket-retention-days`, run as the break-glass role. Keep that role's use rare and watched: the trail
records each of its calls.

## Remove an installation

There is no `fabrika platform uninstall` for AWS yet. A removal is done with your own administrator credentials, in
dependency order. If the service control policy from [Keep the audit trail out of reach](#keep-the-audit-trail-out-of-reach)
is attached, it denies those credentials the trail, the `/fabrika/audit/*` log groups and the trail and audit buckets:
delete `-ceilings` and those retained resources as the break-glass role, or after detaching the policy. This is what
removing a test installation of 0.9.0-dev.66 with one application took:

1. **The sidecar**, if the installation has one: disable its workflow, or delete the repository's Environment, so a
   push to `fabrika.ref` cannot upgrade a half-removed installation. The GitHub OIDC provider `init` ensured is
   account-wide: leave it unless nothing else uses it.
2. **Each application environment**: its ECS service in `fabrika-apps` and its namespace's proxy service (Control
   created both, outside every stack), then the ECR repositories of the application and of the namespace's proxy
   (`aws ecr delete-repository --force`: CloudFormation does not delete a repository that holds images), then the
   stacks `fabrika-nh-*` (the namespace's hosts), `fabrika-app-*` and `fabrika-ns-*`, the environment's secret
   `fabrika/apps/<app>/<env>` (with `--force-delete-without-recovery`: without it the secret is only scheduled for
   deletion, and Control refuses its name until then) and the certificate of its domain.
3. **The platform's stacks**, newest dependency first: `fabrika-platform-services`, `-setup`, `-images` (after its two
   ECR repositories), `-runtime`, `-access`, `-database` (after turning off the instance's deletion protection; its
   `DeletionPolicy: Snapshot` leaves a final snapshot to delete), `-balancers`, `-network-platform`, `-network-apps`,
   then `fabrika-platform-deployer` (when there is a sidecar) and `fabrika-platform-backup` and
   `fabrika-platform-backup-copy` (the latter in the copy region, when `--aws-backup=on`), whose roles carry the
   boundary `-ceilings` holds, and `-ceilings` last. Wait for each with `aws cloudformation wait stack-delete-complete`.
   The Service Connect services of Cloud Map go with their ECS services, and the balancers' guard and its alert topic
   go with `-services`.
4. **What the stacks do not hold**: the four certificates of the installation's hosts, the SSM parameters under
   `/fabrika/`, and the DNS records you added (each host and its certificate's validation record).
5. **What the stacks keep on purpose** (`DeletionPolicy: Retain`): the buckets `fabrika-operations-<account id>`,
   `fabrika-run-logs-<account id>`, `fabrika-sources-<account id>`, `fabrika-trail-<account id>` and, when
   `--audit-bucket-retention-days` was named, `fabrika-audit-<account id>`; the log group `/fabrika/audit/iam`, which
   also has deletion protection; and with `--aws-backup=on` the two backup vaults named `fabrika-platform`. A full
   bucket does not hold up its stack, so none of this has to go before the stacks do. Delete them yourself once nothing
   in them is needed, the trail's bucket last (stop the `fabrika-platform` trail if `-ceilings` is still there, delete
   every object version, then the bucket). An audit bucket under Object Lock in compliance mode cannot be emptied or
   deleted until its last object's retention ends, nor a compliance-locked vault while it holds a recovery point. Also
   deregister the task definition revisions Control registered for each environment; `aws ecs delete-task-definitions`
   then removes the inactive revisions.

## Install again

A removed installation is installed again from scratch: [What you need first](#what-you-need-first), then
[Install](#install) with the release's commit and base image, the four hosts (their certificates are requested anew,
so add the validation records it prints), then [Point the hosts](#point-the-hosts) and
[Admit the first administrator](#admit-the-first-administrator). The retained buckets, log group and vaults above keep
their names, so delete them first or the stacks that create them fail. When one cannot be deleted yet (a locked audit
bucket or vault), install without the option that creates it (`--audit-bucket-retention-days`, `--aws-backup=on`) until
its retention ends, or install into another account. Applications are registered and deployed again; a secret deleted
without `--force-delete-without-recovery` must be restored first (`aws secretsmanager restore-secret`, which brings back
its old values) or its deletion awaited. An environment's domain needs its certificate's validation record and a record
pointing at the applications' load balancer before its first deploy, or the proxy has no rule for it and answers 404.
