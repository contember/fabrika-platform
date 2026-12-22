# The identities the platform's services run as beside Control's, the storage account their objects are in, and what each
# identity reaches, as `src/installation/platform-storage.ts` renders it. Settings are the template's, read from
# `generated/foundation.json`.

locals {
  storage         = local.foundation.storage
  storage_account = coalesce(var.storage_account, var.registry)
  # Each service's principal, by the name `generated/foundation.json` knows the service by.
  platform_principals = {
    control    = azurerm_user_assigned_identity.control.principal_id
    iam        = azurerm_user_assigned_identity.iam.principal_id
    operations = azurerm_user_assigned_identity.operations.principal_id
    proxy      = azurerm_user_assigned_identity.proxy.principal_id
    setup      = azurerm_user_assigned_identity.setup.principal_id
  }
}

resource "azurerm_user_assigned_identity" "iam" {
  name                = local.foundation.identities.iam
  location            = var.location
  resource_group_name = azurerm_resource_group.platform.name
}

resource "azurerm_user_assigned_identity" "operations" {
  name                = local.foundation.identities.operations
  location            = var.location
  resource_group_name = azurerm_resource_group.platform.name
}

resource "azurerm_user_assigned_identity" "proxy" {
  name                = local.foundation.identities.proxy
  location            = var.location
  resource_group_name = azurerm_resource_group.platform.name
}

# The job that sets the services' database up runs as it, and no service does.
resource "azurerm_user_assigned_identity" "setup" {
  name                = local.foundation.identities.setup
  location            = var.location
  resource_group_name = azurerm_resource_group.platform.name
}

# Every platform service runs from an image of the platform's repositories, and reads no application's.
resource "azurerm_role_assignment" "platform_reader" {
  for_each = local.platform_principals

  scope              = azurerm_container_registry.registry.id
  role_definition_id = "${local.builtin_role}/${local.foundation.platform_reader.role_id}"
  principal_id       = each.value
  principal_type     = "ServicePrincipal"
  condition          = local.foundation.platform_reader.condition
  condition_version  = local.foundation.platform_reader.condition_version
}

# No key opens it: a request carries an Entra token of an identity with a role on the container. The provider still
# exports the account's two keys into the state, where they open nothing while shared key access is off.
resource "azurerm_storage_account" "platform" {
  name                             = local.storage_account
  location                         = var.location
  resource_group_name              = azurerm_resource_group.platform.name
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
    # The run logs and Operations' objects are in it. It has no delete lock, which would also keep the role assignments
    # below from ever being changed.
    prevent_destroy = true
  }
}

resource "azurerm_storage_container" "platform" {
  for_each = local.storage.containers

  name                  = each.key
  storage_account_id    = azurerm_storage_account.platform.id
  container_access_type = "private"

  lifecycle {
    # A container that is renamed or dropped goes with everything in it; the account's own guard does not cover it.
    prevent_destroy = true
  }
}

# Each container is one service's, and no other's identity reaches it.
resource "azurerm_role_assignment" "container" {
  for_each = local.storage.containers

  scope              = azurerm_storage_container.platform[each.key].id
  role_definition_id = "${local.builtin_role}/${local.storage.role_id}"
  principal_id       = local.platform_principals[each.value]
  principal_type     = "ServicePrincipal"
}
