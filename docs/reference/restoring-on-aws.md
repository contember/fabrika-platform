# Restoring an AWS installation's database

The operator's procedure that brings an AWS installation's platform database back to a past time and serves IAM,
Control and Operations from it: `fabrika platform restore --provider=aws`, what it does step by step, how to check the
result, how to clean up, and the same steps by hand. The command is
[`restore.ts`](../../packages/provider-aws/src/installation/restore.ts).

**Unverified on an account.** The AWS installation has not run on a live account yet
([the installation guide](../../packages/provider-aws/src/installation/guide.md)), and neither has this procedure.
Every time below is AWS's or an estimate; [Rehearsing a restore](#rehearsing-a-restore) is how the first rehearsal
measures them.

## What is restored, and what is not

One RDS PostgreSQL instance holds the three services' databases (`fabrika_iam`, `fabrika_control`,
`fabrika_operations`; [`database.ts`](../../packages/provider-aws/src/installation/database.ts)). RDS keeps seven
days of automated backups with point-in-time recovery, to the second, up to about five minutes ago.

| Restored to the chosen time                                                      | Not restored: stays as it is now                                                |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| IAM: people, groups, grants, sessions, enrollments, registered applications      | The installation's keys and passwords in Parameter Store (`/fabrika/platform/`) |
| Control: applications, environments, runs, the vault's sealed secrets, approvals | The applications' running ECS services, images and stacks                       |
| Operations: issues, events, releases, alert state                                | S3: Control's run logs and Operations' blobs (versioned buckets)                |
| The users and grants the database setup made, as they were then                  | The CloudFormation stacks, the balancers, the DNS records and the certificates  |

What follows from that:

- **Everything written after the chosen time is only in the replaced instance**, which the command keeps. A person
  enrolled after it is gone; a session opened after it ends, so people sign in again.
- **Every right taken away after the chosen time is back**: a removed person or key, a revoked session or OAuth grant
  that has not expired, a role or a membership, a password or second factor that was changed since. They work from step
  4 until you take them away again ([Take away what came back](#take-away-what-came-back)), and the restored console no
  longer shows what was taken away. So the list of them is made [before you restore](#before-you-restore).
- **An application's secret changed after the chosen time has its old value**, and the next deploy gives it to the
  application.
- **A run that waited or ran at the chosen time** may go on by itself and deploy its older commit.
- **Control forgets the runs after the chosen time, but the applications keep running what those runs deployed.** The
  next deploy of an environment converges it on what Control records. An application registered after the chosen time
  is unknown to Control, while its stack and service still exist in the account.
- **The vault key is not restored**, so every secret the restored Control holds opens with it: the key never changes
  (an upgrade refuses a missing one), unless it was rotated after the chosen time
  ([key rotation](key-rotation.md)). Then restore the old key's parameter from the keys' backup first.
- **A restore to before an upgrade** brings back the older schema. Each service runs its migrations as it starts, so
  the redeploy brings the restored databases to the running release's schema.

## Before you restore

1. **Your own credentials** for the installation's account, as for an upgrade:
   `eval "$(aws configure export-credentials --format env)"`. The command checks they are the named account's.
2. **The keys' backup** (the guide's "Keep the keys") is where a lost parameter comes from; the restore needs none.
3. **The time.** RDS restores to any second between the earliest and the latest restorable time:

   ```bash
   aws cloudformation describe-stack-resource --stack-name fabrika-platform-database --logical-resource-id Database \
     --query 'StackResourceDetail.PhysicalResourceId'
   aws rds describe-db-instance-automated-backups --db-instance-identifier <that identifier> \
     --query 'DBInstanceAutomatedBackups[0].RestoreWindow'
   ```

   Pick the last second before what you are undoing happened, with its offset (`2026-12-01T10:14:59Z`), or `latest`.
4. **Write down what was taken away since that time**, while the old data still serves, because the command goes from the
   copy to the switch without a stop. In the console's Audit list everything after the time that took something away or
   changed a credential: people, keys, sessions, OAuth grants, roles, memberships, passwords and second factors. Add
   every application's secret that was set or removed since, with where its present value is, because Fabrika does not
   show a stored secret. The audit of secrets is best effort, so ask whoever sets them too. From here until the list is
   applied nobody changes access or secrets and nobody deploys: a change made now would not be on the list.

   If the console no longer answers, read the same events from the audit export, which a restore does not touch
   ([the guide](../../packages/provider-aws/src/installation/guide.md), "The audit export").

## Restore

```bash
fabrika platform restore --provider=aws --account-id=<12 digits> --region=<region> --to=<latest|ISO 8601 time>
```

It names the database instance, the time and the steps left, asks once (`--yes` answers it), then:

1. **Restores a copy** of the instance as of that time into `fabrika-restore-<yyyymmdd>-<hhmmss>`, made like the
   instance: its class, subnet group, security groups, parameter group, storage, Multi-AZ, deletion protection and
   backup retention, and tagged `fabrika:restored-from`. It waits until the copy is available. The platform still
   serves from the instance meanwhile. This is most of
   the run: RDS replays the logs from the last daily backup up to the time, so the time grows with the database and
   with how far past that backup the chosen time is.
2. **Renames the instance aside** to `fabrika-replaced-<yyyymmdd>-<hhmmss>`, once it is available (a backup or
   maintenance that started meanwhile is waited out). RDS reboots an instance it renames, deletes its old DNS name at
   once and makes the new one effective in about ten minutes. From here until step 4 ends, IAM, Control and
   Operations fail requests: the instance's endpoint is gone.
3. **Renames the copy into the instance's identifier.** An RDS endpoint is the identifier under the account's and
   region's suffix, so the endpoint is the one the stack's outputs and every service's database URL already name.
   Nothing in Parameter Store and no stack changes, and the database stack keeps managing the instance under that
   identifier.
4. **Redeploys IAM, Control and Operations** and waits until each rollout completes. The rename's reboot closed every
   connection, but a task may hold a stale DNS answer, and each new task runs its migrations as it starts. Until then,
   after a restore to before an upgrade, the running tasks may reconnect to the copy and fail against its older
   schema. The platform proxy holds no database connection and is not redeployed.

It logs how long each step took and the whole. A run that stops part way (a timeout, a lost connection, Ctrl-C) is
resumed by the same command with the same `--to`: the copy's and the replaced instance's names derive from the time
alone, so it reads which step it reached from which instances exist. A run with `--to=latest` prints the time it
resolved; resume it with that time. A rename an earlier run started is waited for, not sent again. A state that no
step of this restore makes (the copy gone, two instances missing) is refused, naming the three instances: finish it
[by hand](#by-hand).

Do not run an upgrade, or let the sidecar workflow run one, during a restore: a change of the database stack between
the two renames would find no instance under the identifier. The command refuses to start while that stack is being
updated, but cannot stop an upgrade that starts after it.

## Take away what came back

**Until this is done, everything on the list from [before the restore](#before-you-restore) works again**, for whoever
holds it. Do it before anything else, as soon as the console answers, also after a restore by hand:

1. Remove the people and keys on the list, then the sessions, OAuth grants, roles and memberships. Have the changed
   passwords and second factors reset.
2. Cancel the runs that went on by themselves.
3. Set every secret on the list, and only then deploy an application: a deploy before it gives the application the old
   secret.

## Check the result

1. **ECS**: each of `fabrika-platform-iam`, `-control` and `-operations` has one deployment, `COMPLETED`:

   ```bash
   aws ecs describe-services --cluster fabrika-platform --services fabrika-platform-iam fabrika-platform-control fabrika-platform-operations \
     --query 'services[].[serviceName,deployments[0].rolloutState]'
   ```

2. **IAM and Control**: sign in to the console (Control's host). A person who signed in after the chosen time signs in
   again.
3. **The data is the chosen time's**: something you know was created after it (an application, a person, an issue)
   is absent, and something from before it is present.
4. **Operations**: its issues page opens in the console and lists issues from before the chosen time.

## Clean up

The replaced instance is billed as long as it exists (the instance's hourly price and its storage). Once the
restore is checked and nothing in it is wanted, delete it, keeping a final snapshot and its automated backups:

```bash
aws rds modify-db-instance --db-instance-identifier fabrika-replaced-<stamp> --no-deletion-protection --apply-immediately
aws rds delete-db-instance --db-instance-identifier fabrika-replaced-<stamp> --final-db-snapshot-identifier fabrika-replaced-<stamp>-final \
  --no-delete-automated-backups
```

The copy's own backups reach back only to its creation. The replaced instance's retained automated backups keep the
time before the restore restorable until their retention ends (seven days), with `--source-dbi-resource-id` instead of
an identifier; RDS deletes them by default, leaving only the final snapshot. Retained backups are billed as backup
storage until then.

To read something from it first, it is reachable from the platform's network only, like the instance it was.

## Undoing a restore

The replaced instance is the way back, by the same swap the other way: rename the serving instance aside, rename
`fabrika-replaced-<stamp>` to the instance's identifier, and redeploy the three services ([by hand](#by-hand), steps
2 to 4, with the names exchanged). Everything written to the restored copy in between is then only in the copy.

## By hand

The same steps with the AWS CLI, for an operator without the command or a state it refuses. Make the list from
[Before you restore](#before-you-restore) first, and apply it right after step 4. `<id>` is the database
stack's instance:

```bash
aws cloudformation describe-stack-resource --stack-name fabrika-platform-database --logical-resource-id Database \
  --query 'StackResourceDetail.PhysicalResourceId'
```

1. Restore a copy like the instance (read the instance's subnet group, security groups and class with
   `aws rds describe-db-instances --db-instance-identifier <id>`):

   ```bash
   aws rds restore-db-instance-to-point-in-time --source-db-instance-identifier <id> \
     --target-db-instance-identifier fabrika-restore-<stamp> --restore-time <time> \
     --db-instance-class <class> --db-subnet-group-name <subnet group> --vpc-security-group-ids <group> \
     --no-publicly-accessible --no-multi-az --max-allocated-storage 100 --backup-retention-period 7 \
     --deletion-protection --copy-tags-to-snapshot
   aws rds wait db-instance-available --db-instance-identifier fabrika-restore-<stamp>
   ```

2. Rename the instance aside once it is available, and wait until its old identifier is free:

   ```bash
   aws rds wait db-instance-available --db-instance-identifier <id>
   aws rds modify-db-instance --db-instance-identifier <id> --new-db-instance-identifier fabrika-replaced-<stamp> --apply-immediately
   aws rds wait db-instance-available --db-instance-identifier fabrika-replaced-<stamp>
   ```

3. Rename the copy into the identifier:

   ```bash
   aws rds modify-db-instance --db-instance-identifier fabrika-restore-<stamp> --new-db-instance-identifier <id> --apply-immediately
   aws rds wait db-instance-available --db-instance-identifier <id>
   ```

4. Redeploy the three services and wait for them:

   ```bash
   for service in iam control operations; do
     aws ecs update-service --cluster fabrika-platform --service fabrika-platform-$service --force-new-deployment > /dev/null
   done
   aws ecs wait services-stable --cluster fabrika-platform --services fabrika-platform-iam fabrika-platform-control fabrika-platform-operations
   ```

## Times

| Step                        | What decides it                                                        | Estimate, not measured           |
| --------------------------- | ---------------------------------------------------------------------- | -------------------------------- |
| 1. Restore the copy         | the database's size, and the logs replayed since the last daily backup | 15 to 40 minutes for a small one |
| 2. and 3. The two renames   | RDS's reboot and its DNS change, about ten minutes each (AWS's figure) | 10 to 15 minutes each            |
| 4. Redeploy the three       | a task's start, its migrations and the balancer's health checks        | 3 to 10 minutes                  |
| The platform fails requests | steps 2 to 4                                                           | 25 to 40 minutes                 |
| Whole run                   |                                                                        | 40 to 80 minutes                 |

Only the renames' ten minutes is AWS's figure; the rest are this document's estimates, as RDS publishes no restore
duration. [Rehearsing a restore](#rehearsing-a-restore) measures them, and its numbers replace the column above.

## Rehearsing a restore

A rehearsal runs the procedure on an installation that serves no one, in an account of its own, and records the
command's measured times. It needs a working installation, so it follows the installation's first live run.

1. Install (the guide), admit an administrator, and register one application, so each of the three databases holds
   rows.
2. Note a time `T`. Then create markers after it: enroll a second person, register a second application, and send
   one error event to Operations.
3. Wait five minutes, so `T` is within the restorable window, and run `platform restore --to=T`, timing it with
   `time`.
4. Check the result as above: the three markers are gone, the first application and the administrator are present,
   and each service's rollout completed. Record the per-step times the command logged and the window in which the
   console failed requests (a loop of `curl -s -o /dev/null -w '%{http_code}\n'` against Control's host, once a second).
5. Run `platform upgrade` at the same release and check it changes nothing in the database stack (the stack's
   template is unchanged, so CloudFormation is not asked to update the instance).
6. Delete the replaced instance as above.

## Facts this rests on

Each follows AWS's documentation and is unverified until the rehearsal:

- A point-in-time restore creates a new instance and never changes the source
  ([restoring to a point in time](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_PIT.html)).
- Renaming an instance changes its endpoint to the new identifier's, and renaming a restored instance to the
  identifier of the one it replaces keeps clients' endpoint unchanged
  ([renaming a DB instance](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_RenameInstance.html)).
- Renaming reboots the instance, deletes its old DNS name at once and makes the new one effective in about ten
  minutes (the same page).
- CloudFormation identifies the database stack's instance by its identifier, and updates it only when the stack's
  template changes, so the stack goes on managing the copy under the same identifier.
