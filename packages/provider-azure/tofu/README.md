# OpenTofu module of the Azure provider

For an operator who applies the installation's infrastructure with OpenTofu instead of the Resource Manager template
`fabrika platform plan --provider=azure` prints ([ADR-0092](../../../docs/decisions/0092-the-installation-is-a-model-each-provider-renders.md)
§3). The template stays the documented path; nothing here changes it. An installation uses one path for its whole
life: moving between them is a reinstall.

**Not usable on its own yet.** No installation runs on Azure (`docs/reference/azure-platform.md`), and no
`fabrika platform` command reads what this module makes. It lands now so the two paths hold the same rights from the
start.

**Never applied, and not yet checked in CI.** The module was written where no OpenTofu could run, so it has no lock
file and CI's `tofu` job does not run it. Its parity test (`src/tofu/__tests__/tofu.live.test.ts`) runs only where
`FABRIKA_TEST_TOFU_BIN` names a tofu binary. Before the first live Azure installation: `tofu init` to write and commit
`installation/.terraform.lock.hcl`, the parity test green, and the `tofu` job in `.github/workflows/ci.yml` and
`scripts/check-ci.ts` extended to this package.

OpenTofu `1.13.2` (`.opentofu-version`), the `hashicorp/azurerm` provider at exactly `5.16.0`.

## `installation/`

The foundation the template holds:

- the applications' resource group, which holds nothing else: Control's role covers every container app, job and
  identity in it;
- the platform's resource group, which Control's role does not reach, with Control's user-assigned identity in it and, in
  `platform.tf`, the platform's own network, managed environment, Log Analytics workspace and diagnostic setting,
  in `database.tf` its PostgreSQL server with the server's subnet, private DNS zone and delete lock, in `storage.tf`
  the other identities and the storage account, with each service's right to its own container and to the platform's
  images in the registry, and in `vaults.tf` a key vault for each identity, which it alone reads. The module puts no
  secret into a vault;
- the virtual network with no subnet of its own; every subnet in it is a namespace's, made by Control, and the module
  ignores them (`ignore_changes = [subnet]`) so an apply never removes one;
- the registry, in the ABAC repository mode, with no admin user and no anonymous pull;
- Control's custom role of the applications' group with the actions Control's clients call and no other, the right to
  assign the repository reader on the registry, and the repository writer on `fabrika/apps/`;
- in `files.tf` the storage account of the applications' files, which the deploys fill, and Control's right to assign the one role on its
  blobs, never to a platform service's identity.

`installation/` is a root module. Copy it, at the release tag the installation runs, into the operator's own
infrastructure repository, add a backend block there (`azurerm` in a storage account outside both of the
installation's resource groups, so Control's role never reaches the state), and apply it with the operator's own sign-in:

```bash
tofu init -backend-config=backend.hcl
tofu plan -var-file=installation.tfvars
tofu apply -var-file=installation.tfvars
```

`installation.tfvars` names `subscription_id`, `resource_group`, `location` and `registry`;
`platform_resource_group`, `virtual_network`, `address_space`, `platform_address_space`, `database_server`,
`database_geo_backup`, `storage_account`, `files_account`, `key_vault_prefix` and `control_identity` have the template
path's defaults. Each is held to the form the installation model holds it to. Applying needs what the template's deployment needs: the
right to create resource groups in the subscription and to define and assign roles in them (Owner, or User Access
Administrator beside Contributor).

**The database administrator's password** comes from `TF_VAR_database_admin_password`, never from a file: 32 to 128
letters and digits, with a capital letter, a small one and a digit. The variable is ephemeral and the server's argument
write-only, so neither a plan file nor the state holds it, and every plan asks for it. To change it, raise
`database_admin_password_version` in the same apply. Read it into the variable from your secret store: an `export` with
the value typed in stays in the shell's history.

**Database backups in a second region** have to be chosen before the first apply: `database_geo_backup = true` also copies
them to the location's paired region. Changing it later replaces the server, which `prevent_destroy` refuses. The guide
(`src/installation/guide.md`) says what it gives and costs.

**Keep the state private all the same.** It holds the two shared keys of the Log Analytics workspace and the two of each
storage account, which the provider exports. They open nothing while the workspace's local authentication and the
accounts' shared key access are off, as the module keeps them.

The output `fabrika_coordinates` is the envelope fabrika reads (`readAzureCoordinates` in
`src/installation/coordinates.ts`): the subscription, both groups, the location, the registry, the virtual network, the
names of the database server and the two storage accounts, what the key vaults' names start with, and Control's identity. It
holds no credential. `tofu output -json` prints it.

Removing either resource group, the registry, the database server, a storage account or a key vault ends the
installation or loses its data: every namespace's environment, every image, Control's identity and the platform's data
and keys are in them. All of them, and the platform's containers, are under `prevent_destroy`, so a plan that
would delete or replace one (a changed `resource_group`, `platform_resource_group`, `location`, `registry`,
`database_server`, `storage_account`, `files_account` or `key_vault_prefix` among them) stops. The database server also has a delete lock,
which stops a deletion from outside the module, its resource group's included. Removing the installation on purpose means
editing the module; the vaults' names then stay taken for 90 days.

The registry leaves anonymous pull to the provider's default, off. A precondition stops the plan if
`generated/foundation.json` ever asks for another tier or for anonymous pull, since the module would not apply it.

## Generated, never edited

`installation/generated/foundation.json` holds the custom role's actions, the conditions, the built-in role ids, the
registry's settings and those of the platform's identities, network, environment, logs, database, storage and key
vaults, read out of the rendered template; `bun run --filter @fabrika/provider-azure tofu:foundation` rewrites it, and `src/tofu/__tests__/foundation.test.ts` fails while it is stale. A change to the template's rights
regenerates it in the same commit.
