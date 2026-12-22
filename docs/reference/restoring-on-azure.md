# Restoring a database on Azure

The operator's procedures that bring data back to a past time on an Azure installation, all by hand with the `az` CLI:
one application's data after a bad migration or a mistake, a namespace's server that is gone, and the platform's own
database behind IAM, Control and Operations.

**Unverified on a subscription.** No installation runs on Azure yet ([azure-platform.md](azure-platform.md)). The SQL
of [One application](#one-application) was run against a PostgreSQL server in a container, with roles made as the
provider makes them; every `az` command is from Microsoft's documentation. Rehearse the procedure you would need on an
installation that serves no one before you rely on it.

## What Azure restores

Each PostgreSQL Flexible Server is backed up by Azure: a daily snapshot and the server's log between them, kept 7 days
unless you raised it. A restore goes to any moment of those days, up to about five minutes ago
([Microsoft](https://learn.microsoft.com/en-us/azure/postgresql/backup-restore/concepts-backup-restore)).

- **It always makes a new server, under a new name**, with everything the old one held at that moment. A server cannot
  be renamed, and one application cannot be restored alone.
- **The old server goes on serving meanwhile**, untouched.
- **The new server is billed like the old one** until you delete it.
- **Deleting a server deletes its backups.** Never delete the old one before the result is checked.

## The moment

- **After a migration:** the run log of the deploy names it, in the line `can be restored to 2026-12-01T10:00:00.000Z`.
  It is the time on Control's clock right before the first migration started. If the restored data already shows the
  migration, restore again to a minute earlier.
- **After a mistake:** the last minute before it.

The earliest moment that is still possible:

```bash
az postgres flexible-server show --resource-group <group> --name <server> --query backup.earliestRestoreDate
```

## One application

Applications of a namespace share one server, so the application's schema is copied out of a restored server into the
serving one. The namespace's other applications keep serving and keep their data. **Everything the application wrote
after the moment is replaced.** To keep some of it, take only the rows you need by hand in step 4.

An application `<app>` has the schema `app_<app>` with `-` written as `_`: `app_my_notes` for `my-notes`. The server's
name is on the namespace's page in the console, and the resource group is the applications'.

1. **Restore a copy** next to the server and wait until it is `Ready`, which takes minutes to hours:

   ```bash
   az postgres flexible-server restore --resource-group <group> --source-server <server> \
     --name <server>-copy --restore-time 2026-12-01T10:00:00+00:00
   az postgres flexible-server show --resource-group <group> --name <server>-copy --query '[state, network]'
   ```

   Its network must be the server's: the same subnet and private DNS zone. A server's name has at most 63 characters.
2. **Stop the application**, so that it writes nothing between the copy and the swap. Deactivate **every** revision the
   list shows, and note which one had the traffic: after a deploy that failed while starting, the failed version may
   run its jobs beside the one that serves. The application's hosts answer with an error from here to step 6. Let nobody
   deploy it.

   ```bash
   az containerapp revision list --resource-group <group> --name <container app> \
     --query '[].[name, properties.trafficWeight, properties.runningState]'
   az containerapp revision deactivate --resource-group <group> --name <container app> --revision <revision>
   ```

3. **Get the administrator's password.** Control derives it from a key in its vault and the server's name; the copy has
   the same one. You need the right to read that vault's secrets, as for `install`.

   ```bash
   key="$(az keyvault secret show --vault-name <vaults' prefix>-control --name fabrika-azure-database-key --query value --output tsv)"
   password="Fd1$(printf %s "fabrika-azure-database:<server>" | openssl dgst -sha256 -hmac "$key" | sed 's/^.* //')"
   ```

   This password opens the data of every application of the namespace. Keep it out of files and logs, but for the one
   in the next step.
4. **Swap the schema.** The servers have no public endpoint, so a job in the namespace's managed environment does it.
   Its transaction either replaces the whole schema or changes nothing. Write `restore.yaml`, readable by you alone:

   ```bash
   (umask 077 && cat > restore.yaml <<YAML
   location: <location>
   properties:
     environmentId: $(az containerapp env show --resource-group <group> --name <managed environment> --query id --output tsv)
     configuration:
       triggerType: Manual
       replicaTimeout: 3600
       replicaRetryLimit: 0
       manualTriggerConfig: { parallelism: 1, replicaCompletionCount: 1 }
       secrets: [{ name: password, value: $password }]
     template:
       containers:
         - name: restore
           image: docker.io/library/postgres:18
           resources: { cpu: 0.5, memory: 1Gi }
           env:
             - { name: PGUSER, value: fabrika_admin }
             - { name: PGPASSWORD, secretRef: password }
             - { name: PGSSLMODE, value: require }
             - { name: SCHEMA, value: <schema> }
             - { name: LIVE, value: <server>.postgres.database.azure.com }
             - { name: COPY, value: <server>-copy.postgres.database.azure.com }
           command: [bash, -c]
           args:
             - >-
               set -eu;
               pg_dump --host="\$COPY" --dbname=postgres --schema="\$SCHEMA" --file=/tmp/schema.sql;
               psql --host="\$LIVE" --dbname=postgres --no-psqlrc --set=ON_ERROR_STOP=1 --single-transaction
               --command="ALTER SCHEMA \$SCHEMA RENAME TO \${SCHEMA}_replaced" --file=/tmp/schema.sql
   YAML
   )
   az containerapp job create --resource-group <group> --name restore-app --yaml restore.yaml
   az containerapp job start --resource-group <group> --name restore-app
   az containerapp job execution list --resource-group <group> --name restore-app --query '[].properties.status'
   ```

   `Succeeded` means the schema is the moment's, with its owner, its privileges and its migration ledger. A failed job
   changed nothing; its output is in the workspace `fabrika-applications`. The job's temporary disk holds the dump, so a
   large schema needs a bigger `cpu` with it
   ([Microsoft](https://learn.microsoft.com/en-us/azure/container-apps/storage-mounts)).
5. **Think about what the past brings back** before the application runs again. Jobs that were waiting at the moment
   wait again, also those done since: their mails and calls to other services would go out twice. Files uploaded since
   stay in the storage without a row, and a file deleted since has a row but may have no content.
6. **Start the version that matches the data.** After a bad migration that is the version from before it, whose migrations are
   exactly the ledger's. The version that brought the migration would find it missing, and only a deploy runs migrations:

   - The revision that had the traffic was already the older version (the deploy failed): activate that one again, and
     only that one. The installation guide says never to activate an older revision by hand, because the data may be newer
     than it; here the data is from before the failed version, so it is the right one.
   - Otherwise first drop the replaced schema (step 7), then deploy the older commit, or one with a corrected migration.
7. **Clean up.** The replaced schema stays as `<schema>_replaced` for comparison. **Every deploy of the application is
   refused while it exists**, because its roles may own nothing outside their schema. Drop it with the same job, whose
   script is then only this, and check the application before you delete the copy:

   ```sql
   DROP SCHEMA <schema>_replaced CASCADE
   ```

   ```bash
   az containerapp job delete --resource-group <group> --name restore-app
   rm restore.yaml
   az postgres flexible-server delete --resource-group <group> --name <server>-copy
   ```

   The last command names the copy. The server's own backups are deleted with a server.

## A namespace's server that is gone

Control finds a namespace's server by its name, derives the password from it, and never puts an empty server in place
of one that served. So the server has to come back **under the same name**, in the applications' group, in the subnet
`databases` of the applications' network and with the zone `fabrika-applications.private.postgres.database.azure.com`.
Microsoft describes how to
[restore a deleted server](https://learn.microsoft.com/en-us/azure/postgresql/backup-restore/how-to-restore-deleted-server),
which works for a few days after the deletion and is not promised. Reconcile the namespace afterwards.

A namespace whose whole data should go back in time is several applications at once: do
[One application](#one-application) for each, from one copy.

## The platform's database

One server holds the databases of IAM, Control and Operations. A restored one has another name, and the installation is
then moved to it. The services fail from step 4 for some minutes at most; until then they serve, and **what they write
after the moment stays in the old server only**.

What goes back: people, groups and grants, applications, environments, runs, sealed secrets, approvals, issues. What
does not: the vaults, the applications' containers, images and databases, run logs and Operations' payloads. So:

- Control forgets the runs after the moment while the applications keep running what those runs deployed. Deploy each
  such application again. One registered after the moment is unknown to Control and still runs.
- A run that waited or ran at the moment may go on by itself and deploy its older commit. Look at the runs right after
  the switch and cancel it.
- A person admitted after the moment is gone.
- **Every right taken away after the moment is back**: a removed person or key, a revoked session or OAuth grant that has
  not expired, a role or a membership, a password or second factor that was changed since. They work from the switch
  until you take them away again, and by then the console no longer shows what was taken away. Steps 2 and 5 are for this.
- **An application's secret changed after the moment has its old value**, and the next deploy gives it to the
  application.
- The vaults' keys still open the restored data, because they never change.

1. **Restore a copy** in the platform's group (the applications' with `-platform`), under a name of its own, for good:

   ```bash
   az postgres flexible-server restore --resource-group <platform group> --source-server <old server> \
     --name <new server> --restore-time 2026-12-01T10:00:00+00:00
   ```

2. **Write down what was taken away since the moment**, while the old data still serves: after step 4 this is only in
   the old server, which has no public endpoint. In the console's Audit list everything after the moment that took
   something away or changed a credential: people, keys, sessions, OAuth grants, roles, memberships, passwords and second
   factors. Add every application's secret that was set or removed since, with where its present value is, because
   Fabrika does not show a stored secret. The audit of secrets is best effort, so ask whoever sets them too. From
   here to step 5 nobody changes access or secrets and nobody deploys: a change made now would not be on the list.
3. **Tell the foundation by hand.** Do not deploy the template again
   ([the guide](../../packages/provider-azure/src/installation/guide.md), "Deploy the template once"): that may remove the
   subnets Control made, and it sets the server's size, storage and backup days back to the template's. Two changes are
   enough. Put the delete lock on the new server, then write the new server's name into `databaseServer` of
   `fabrika_coordinates` in `outputs.json`, and change nothing else there:

   ```bash
   az lock create --name fabrika-database --lock-type CanNotDelete --resource-group <platform group> \
     --resource-type Microsoft.DBforPostgreSQL/flexibleServers --resource <new server>
   ```

   Compare the new server's size, storage and backup days with the old one's and set what differs.

   With the OpenTofu module the state has to follow. A changed name would replace the server, which the module refuses
   (`prevent_destroy`). Set `database_server` to the new name, take the old server and its lock out of the state with
   `tofu state rm`, then `tofu import` the new server and its lock, and read the plan: it must destroy nothing.
4. **Upgrade at the release that runs now**, with the changed `outputs.json`. It writes the databases' new addresses into
   the vaults, sets the databases' users up and starts the services on them, which migrate a restored older schema. **From
   here to the end of step 5 everything on the list of step 2 works again**, for whoever holds it.

   ```bash
   bun packages/cli/src/index.ts platform upgrade --provider=azure --coordinates=outputs.json --base-image=<image@sha256:...>
   ```

5. **Take away again what step 2 lists**, before anything else and as soon as the console answers: people and keys first,
   then sessions, OAuth grants, roles and memberships, then have the changed passwords and second factors reset. Cancel
   the runs that went on by themselves. Then set every secret on the list, and only after that deploy an application:
   a deploy before it gives the application the old secret.
6. **Update the sidecar repository**, or its next upgrade moves the installation back to the old server: replace its
   `coordinates.json` with the changed `outputs.json` before its workflow runs again.
7. **Check**: sign in to the console; something made after the moment is absent, something from before it is there, and
   nothing on the list of step 2 works.
8. **Clean up** once nothing in the old server is wanted: delete its lock `fabrika-database`, then the server. Its
   backups go with it. Until then you go back by steps 2 to 6 with the old name (the old server has its lock).
