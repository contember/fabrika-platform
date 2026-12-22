# What the platform's own services run in, in the platform's group, as `src/installation/platform-template.ts` renders
# it: a network apart from the applications', the managed environment in a subnet of it, and its logs. The names and
# settings are the template's, read from `generated/foundation.json`.

locals {
  platform = local.foundation.platform
  # The shorter prefix of the two ranges: they overlap when their networks under it are one.
  shared_prefix = min(tonumber(split("/", var.address_space)[1]), tonumber(split("/", var.platform_address_space)[1]))
}

resource "azurerm_virtual_network" "platform" {
  name                = local.platform.name
  location            = var.location
  resource_group_name = azurerm_resource_group.platform.name
  address_space       = [var.platform_address_space]

  lifecycle {
    precondition {
      condition     = cidrhost("${split("/", var.address_space)[0]}/${local.shared_prefix}", 0) != cidrhost("${split("/", var.platform_address_space)[0]}/${local.shared_prefix}", 0)
      error_message = "platform_address_space overlaps address_space: name a range apart from it."
    }
  }
}

# The first /24 of the range, as the template's.
resource "azurerm_subnet" "environment" {
  name                            = local.platform.environment_subnet.name
  resource_group_name             = azurerm_resource_group.platform.name
  virtual_network_name            = azurerm_virtual_network.platform.name
  address_prefixes                = [cidrsubnet(var.platform_address_space, 24 - tonumber(split("/", var.platform_address_space)[1]), 0)]
  default_outbound_access_enabled = local.platform.environment_subnet.default_outbound_access

  delegation {
    name = local.platform.environment_subnet.delegation_name

    service_delegation {
      name    = local.platform.environment_subnet.delegation
      actions = ["Microsoft.Network/virtualNetworks/subnets/join/action"]
    }
  }
}

# Its two shared keys are in the state: the provider exports them with the resource. They open nothing while local
# authentication is off, and they would again if someone turned it on.
resource "azurerm_log_analytics_workspace" "platform" {
  name                         = local.platform.name
  location                     = var.location
  resource_group_name          = azurerm_resource_group.platform.name
  sku                          = local.platform.workspace.sku
  retention_in_days            = local.platform.workspace.retention_days
  local_authentication_enabled = local.platform.workspace.local_authentication
}

# External, as a namespace's: the platform's proxy is the one app with a public ingress. It hands its logs to Azure
# Monitor and holds no workspace key.
resource "azurerm_container_app_environment" "platform" {
  name                           = local.platform.name
  location                       = var.location
  resource_group_name            = azurerm_resource_group.platform.name
  infrastructure_subnet_id       = azurerm_subnet.environment.id
  internal_load_balancer_enabled = false
  zone_redundancy_enabled        = false
  logs_destination               = local.platform.logs_destination

  workload_profile {
    name                  = local.platform.workload_profile.name
    workload_profile_type = local.platform.workload_profile.type
  }
}

resource "azurerm_monitor_diagnostic_setting" "platform" {
  name                       = local.platform.name
  target_resource_id         = azurerm_container_app_environment.platform.id
  log_analytics_workspace_id = azurerm_log_analytics_workspace.platform.id

  dynamic "enabled_log" {
    for_each = toset(local.platform.log_categories)

    content {
      category = enabled_log.value
    }
  }
}
