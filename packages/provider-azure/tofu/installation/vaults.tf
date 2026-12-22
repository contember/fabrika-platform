# The key vaults with the passwords and keys of the platform's own services, one for each identity and read by it alone,
# as `src/installation/platform-vaults.ts` renders them. Settings are the template's, read from
# `generated/foundation.json`. The module writes no secret into them and reads none, so none is in its state.

data "azurerm_client_config" "current" {}

locals {
  vaults           = local.foundation.vaults
  key_vault_prefix = coalesce(var.key_vault_prefix, var.registry)
}

# Roles alone open a vault: it holds no access policy.
resource "azurerm_key_vault" "platform" {
  for_each = local.vaults.suffixes

  name                          = "${local.key_vault_prefix}-${each.value}"
  location                      = var.location
  resource_group_name           = azurerm_resource_group.platform.name
  tenant_id                     = data.azurerm_client_config.current.tenant_id
  sku_name                      = local.vaults.sku
  rbac_authorization_enabled    = true
  purge_protection_enabled      = local.vaults.purge_protection
  soft_delete_retention_days    = local.vaults.soft_delete_days
  public_network_access_enabled = local.vaults.public_network_access

  lifecycle {
    # Control's vault key is in one of them: without it every application's stored secret is lost.
    prevent_destroy = true
  }
}

# Each identity reads its own vault and no other; none writes one.
resource "azurerm_role_assignment" "vault_reader" {
  for_each = local.vaults.suffixes

  scope              = azurerm_key_vault.platform[each.key].id
  role_definition_id = "${local.builtin_role}/${local.vaults.role_id}"
  principal_id       = local.platform_principals[each.key]
  principal_type     = "ServicePrincipal"
}
