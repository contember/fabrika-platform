# What the namespaces' database servers need before Control makes the first of them, in the applications' group, as
# `src/installation/platform-database.ts` renders it: one subnet for all the servers and their private DNS zone. The
# servers themselves are Control's and not in this module.

# The first /24 of the applications' range, as the template's. No namespace may take it.
resource "azurerm_subnet" "namespace_databases" {
  name                            = local.foundation.namespace_databases.subnet.name
  resource_group_name             = azurerm_resource_group.installation.name
  virtual_network_name            = azurerm_virtual_network.installation.name
  address_prefixes                = [cidrsubnet(var.address_space, 24 - tonumber(split("/", var.address_space)[1]), 0)]
  default_outbound_access_enabled = local.foundation.namespace_databases.subnet.default_outbound_access

  # A server's own way to the storage it archives to. Azure adds it with the first server; removing it may disrupt it.
  dynamic "service_endpoint" {
    for_each = toset(local.foundation.namespace_databases.subnet.service_endpoints)

    content {
      service = service_endpoint.value
    }
  }

  delegation {
    name = local.foundation.namespace_databases.subnet.delegation_name

    service_delegation {
      name    = local.foundation.namespace_databases.subnet.delegation
      actions = ["Microsoft.Network/virtualNetworks/subnets/join/action"]
    }
  }

  # Every namespace's server is in it.
  lifecycle {
    prevent_destroy = true
  }
}

resource "azurerm_private_dns_zone" "namespace_databases" {
  name                = local.foundation.namespace_databases.zone
  resource_group_name = azurerm_resource_group.installation.name

  # Every namespace's server is named in it.
  lifecycle {
    prevent_destroy = true
  }
}

resource "azurerm_private_dns_zone_virtual_network_link" "namespace_databases" {
  name                 = var.virtual_network
  private_dns_zone_id  = azurerm_private_dns_zone.namespace_databases.id
  virtual_network_id   = azurerm_virtual_network.installation.id
  registration_enabled = false
}
