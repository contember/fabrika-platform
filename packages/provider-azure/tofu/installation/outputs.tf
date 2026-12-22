# The one output fabrika reads (ADR-0092 §3): the envelope the template's deployment answers under the same name,
# read by `readAzureCoordinates` (`src/installation/coordinates.ts`). It holds names and ids, no credential, so it is
# not sensitive; the reader refuses one that is.
output "fabrika_coordinates" {
  value = {
    provider = "azure"
    version  = local.foundation.coordinates_version
    payload = {
      subscriptionId        = var.subscription_id
      resourceGroup         = azurerm_resource_group.installation.name
      platformResourceGroup = azurerm_resource_group.platform.name
      location              = var.location
      registry              = azurerm_container_registry.registry.name
      virtualNetwork        = azurerm_virtual_network.installation.name
      databaseServer        = azurerm_postgresql_flexible_server.platform.name
      storageAccount        = azurerm_storage_account.platform.name
      filesAccount          = azurerm_storage_account.files.name
      keyVaultPrefix        = local.key_vault_prefix
      control = {
        clientId   = azurerm_user_assigned_identity.control.client_id
        identityId = azurerm_user_assigned_identity.control.id
      }
    }
  }
}
