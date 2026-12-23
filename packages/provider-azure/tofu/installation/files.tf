# The storage account of the applications' files, in the applications' group, as `src/installation/template.ts` renders
# it: the platform's account's settings (`storage.tf`), and Control's right to let an application's identity into the
# container Control makes for it. The containers are Control's and not in this module.

locals {
  files_account = coalesce(var.files_account, "${var.registry}files")
}

# No key opens it, as the platform's: its two keys are in the state, where they open nothing.
resource "azurerm_storage_account" "files" {
  name                             = local.files_account
  location                         = var.location
  resource_group_name              = azurerm_resource_group.installation.name
  account_kind                     = local.storage.kind
  account_tier                     = local.storage.tier
  account_replication_type         = local.storage.replication
  access_tier                      = local.storage.access_tier
  shared_access_key_enabled        = local.storage.shared_access_key
  allow_nested_items_to_be_public  = local.storage.public_blobs
  cross_tenant_replication_enabled = local.storage.cross_tenant_replication
  local_user_enabled               = local.storage.local_users
  min_tls_version                  = local.storage.min_tls_version
  https_traffic_only_enabled       = local.storage.https_only
  public_network_access            = local.storage.public_network_access

  blob_properties {
    delete_retention_policy {
      days = local.storage.blob_retention_days
    }

    container_delete_retention_policy {
      days = local.storage.container_retention_days
    }
  }

  lifecycle {
    # Every application's files are in it. It has no delete lock, which would also keep Control from taking a right back.
    prevent_destroy = true
  }
}

# Control may assign one role in it, the one on a container's blobs, and to service principals only, none of them a
# platform service's: its own identity never reads a file.
resource "azurerm_role_assignment" "files_role_assigner" {
  scope              = azurerm_storage_account.files.id
  role_definition_id = "${local.builtin_role}/${local.foundation.files_role_assigner.role_id}"
  principal_id       = azurerm_user_assigned_identity.control.principal_id
  principal_type     = "ServicePrincipal"
  condition          = replace(local.foundation.files_role_assigner.condition, "PLATFORM_PRINCIPALS", join(", ", values(local.platform_principals)))
  condition_version  = local.foundation.files_role_assigner.condition_version
}
