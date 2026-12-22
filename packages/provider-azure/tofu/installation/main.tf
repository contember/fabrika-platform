# The installation's foundation, as `fabrika platform plan --provider=azure` renders it for Resource Manager
# (`src/installation/template.ts`), for an operator who applies it with OpenTofu instead. The platform's group with
# Control's identity and the platform's network, managed environment and logs (`platform.tf`); the applications' group with the virtual network, the registry in the ABAC repository mode,
# Control's custom role of that group and its two conditioned roles on the registry (`src/installation/model.ts` says
# why two groups). The role's actions, the conditions and the registry's settings are the template's, read from
# `generated/foundation.json`, which the renderer writes (never edit it by hand).
#
# UNVERIFIED, as the template is: nothing here was applied to a subscription. The provider's argument names follow its
# documentation at the pinned version.

locals {
  foundation     = jsondecode(file("${path.module}/generated/foundation.json"))
  platform_group = coalesce(var.platform_resource_group, "${var.resource_group}-platform")
  # A built-in role's id at the subscription, the form a role assignment names it by.
  builtin_role = "/subscriptions/${var.subscription_id}/providers/Microsoft.Authorization/roleDefinitions"
}

resource "azurerm_resource_group" "installation" {
  name     = var.resource_group
  location = var.location

  # Every namespace's environment and identity is in it. Removing the installation on purpose means editing this.
  lifecycle {
    prevent_destroy = true
  }
}

resource "azurerm_resource_group" "platform" {
  name     = local.platform_group
  location = var.location

  lifecycle {
    # The platform's own resources are in it, Control's identity first.
    prevent_destroy = true

    # Resource Manager compares a group's name without regard to case.
    precondition {
      condition     = length(local.platform_group) <= 90 && lower(local.platform_group) != lower(var.resource_group)
      error_message = "The platform's resource group is the applications' group, or the default name (the applications' group's with -platform) is too long: name platform_resource_group."
    }
  }
}

resource "azurerm_virtual_network" "installation" {
  name                = var.virtual_network
  location            = var.location
  resource_group_name = azurerm_resource_group.installation.name
  address_space       = [var.address_space]

  # Every subnet in it but the databases' (`namespace-databases.tf`) is a namespace's, made by Control. An apply must
  # never remove one, so the network neither holds nor compares them.
  lifecycle {
    ignore_changes = [subnet]
  }
}

# Every namespace's logs. Control makes the setting that sends them. Its two shared keys are in the state, as the
# platform's workspace's are (`platform.tf`), and open nothing while local authentication is off.
resource "azurerm_log_analytics_workspace" "applications" {
  name                         = local.foundation.applications_workspace.name
  location                     = var.location
  resource_group_name          = azurerm_resource_group.installation.name
  sku                          = local.foundation.applications_workspace.sku
  retention_in_days            = local.foundation.applications_workspace.retention_days
  local_authentication_enabled = local.foundation.applications_workspace.local_authentication
}

resource "azurerm_container_registry" "registry" {
  name                 = var.registry
  location             = var.location
  resource_group_name  = azurerm_resource_group.installation.name
  sku                  = local.foundation.registry.sku
  admin_enabled        = local.foundation.registry.admin_enabled
  role_assignment_mode = local.foundation.registry.role_assignment_mode
  # Anonymous pull stays at its default, off: the provider takes the argument only on the Standard and Premium tiers.

  lifecycle {
    # Every application's image is in it.
    prevent_destroy = true

    # The module leaves anonymous pull to the provider's default, which holds only while the template keeps it off on
    # the Basic tier. A template that changes either is one this module no longer follows.
    precondition {
      condition     = local.foundation.registry.sku == "Basic" && local.foundation.registry.anonymous_pull_enabled == false
      error_message = "generated/foundation.json asks for a registry tier or anonymous pull this module does not apply; change main.tf with the template."
    }
  }
}

# In the platform's group, so Control's role, which covers every identity of the applications' group, never reaches it.
resource "azurerm_user_assigned_identity" "control" {
  name                = var.control_identity
  location            = var.location
  resource_group_name = azurerm_resource_group.platform.name
}

# What Control calls in the group and nothing else. Its name carries the group and the subscription, so two
# installations in one directory hold two roles, as on the template path.
resource "azurerm_role_definition" "control" {
  role_definition_id = uuidv5("url", "${azurerm_resource_group.installation.id}/${var.control_identity}/role")
  name               = "fabrika Control of ${var.resource_group} in ${var.subscription_id}"
  scope              = azurerm_resource_group.installation.id
  description        = local.foundation.control_role.description
  assignable_scopes  = [azurerm_resource_group.installation.id]

  permissions {
    actions          = local.foundation.control_role.actions
    not_actions      = []
    data_actions     = []
    not_data_actions = []
  }
}

resource "azurerm_role_assignment" "control" {
  scope              = azurerm_resource_group.installation.id
  role_definition_id = azurerm_role_definition.control.role_definition_resource_id
  principal_id       = azurerm_user_assigned_identity.control.principal_id
  principal_type     = "ServicePrincipal"
}

# Control may assign one role on the registry, the repository reader, and to service principals only, none of them a
# platform service's: it cannot take a service's right to pull its image.
resource "azurerm_role_assignment" "role_assigner" {
  scope              = azurerm_container_registry.registry.id
  role_definition_id = "${local.builtin_role}/${local.foundation.role_assigner.role_id}"
  principal_id       = azurerm_user_assigned_identity.control.principal_id
  principal_type     = "ServicePrincipal"
  condition          = replace(local.foundation.role_assigner.condition, "PLATFORM_PRINCIPALS", join(", ", values(local.platform_principals)))
  condition_version  = local.foundation.role_assigner.condition_version
}

# A build's run pushes as Control: reads and writes of the applications' repositories alone.
resource "azurerm_role_assignment" "repository_writer" {
  scope              = azurerm_container_registry.registry.id
  role_definition_id = "${local.builtin_role}/${local.foundation.repository_writer.role_id}"
  principal_id       = azurerm_user_assigned_identity.control.principal_id
  principal_type     = "ServicePrincipal"
  condition          = local.foundation.repository_writer.condition
  condition_version  = local.foundation.repository_writer.condition_version
}
