# The database IAM, Control and Operations share, in the platform's group, as `src/installation/platform-database.ts`
# renders it: a PostgreSQL Flexible Server in a subnet of the platform's network, with no public endpoint, and the
# private DNS zone such a server has to have. Settings are the template's, read from `generated/foundation.json`.

locals {
  database        = local.foundation.database
  database_server = coalesce(var.database_server, "${var.registry}-platform")
}

# The second /24 of the range, as the template's.
resource "azurerm_subnet" "database" {
  name                            = local.database.subnet.name
  resource_group_name             = azurerm_resource_group.platform.name
  virtual_network_name            = azurerm_virtual_network.platform.name
  address_prefixes                = [cidrsubnet(var.platform_address_space, 24 - tonumber(split("/", var.platform_address_space)[1]), 1)]
  default_outbound_access_enabled = local.database.subnet.default_outbound_access

  # The server's own way to the storage it archives to. Azure adds it with the first server; removing it may disrupt it.
  dynamic "service_endpoint" {
    for_each = toset(local.database.subnet.service_endpoints)

    content {
      service = service_endpoint.value
    }
  }

  delegation {
    name = local.database.subnet.delegation_name

    service_delegation {
      name    = local.database.subnet.delegation
      actions = ["Microsoft.Network/virtualNetworks/subnets/join/action"]
    }
  }
}

resource "azurerm_private_dns_zone" "database" {
  name                = local.database.zone
  resource_group_name = azurerm_resource_group.platform.name
}

resource "azurerm_private_dns_zone_virtual_network_link" "database" {
  name                 = local.platform.name
  private_dns_zone_id  = azurerm_private_dns_zone.database.id
  virtual_network_id   = azurerm_virtual_network.platform.id
  registration_enabled = false
}

resource "azurerm_postgresql_flexible_server" "platform" {
  name                          = local.database_server
  location                      = var.location
  resource_group_name           = azurerm_resource_group.platform.name
  version                       = local.database.version
  sku_name                      = local.database.sku
  delegated_subnet_id           = azurerm_subnet.database.id
  private_dns_zone_id           = azurerm_private_dns_zone.database.id
  public_network_access_enabled = false
  administrator_login           = local.database.admin
  # Write-only: neither the plan nor the state holds it. A new password takes a new version beside it.
  administrator_password_wo         = var.database_admin_password
  administrator_password_wo_version = var.database_admin_password_version
  storage_mb                        = local.database.storage_mb
  auto_grow_enabled                 = local.database.auto_grow
  backup_retention_days             = local.database.backup_days
  geo_redundant_backup_enabled      = local.database.geo_redundant_backup

  authentication {
    password_auth_enabled         = true
    active_directory_auth_enabled = false
  }

  depends_on = [azurerm_private_dns_zone_virtual_network_link.database]

  lifecycle {
    # The users, the applications and the run history are in it.
    prevent_destroy = true

    # Azure picks the zone, and grows the storage by itself: the module's first size would then be a shrink, which
    # replaces the server.
    ignore_changes = [zone, storage_mb]
  }
}

# prevent_destroy stops this module alone. The lock stops a deletion from anywhere, the platform's group's included; the
# backups would go with the server. On the server and not on its network or zone, which a lock could interfere with.
resource "azurerm_management_lock" "database" {
  name       = local.database.lock.name
  scope      = azurerm_postgresql_flexible_server.platform.id
  lock_level = local.database.lock.level
  notes      = local.database.lock.notes
}
