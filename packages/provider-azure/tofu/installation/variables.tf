# The operator's choices, each in the form `azureInstallationModel` (`src/installation/model.ts`) holds it to, so a
# value the template path refuses is refused here before any plan.

variable "subscription_id" {
  description = "The subscription the installation lives in; the provider acts in it alone."
  type        = string

  validation {
    condition     = can(regex("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", var.subscription_id))
    error_message = "subscription_id is a subscription id in lowercase."
  }
}

variable "resource_group" {
  description = "The applications' resource group, which this module creates and Control acts in. Hold nothing else in it: Control's role covers every container app, job and identity of the group."
  type        = string

  validation {
    condition     = can(regex("^[A-Za-z0-9]([A-Za-z0-9_.-]{0,88}[A-Za-z0-9_-])?$", var.resource_group))
    error_message = "resource_group is 1 to 90 letters, digits, hyphens, underscores and periods, not ending in a period."
  }
}

variable "platform_resource_group" {
  description = "The platform's resource group, which this module creates: the platform's own resources, Control's identity among them, out of reach of Control's role. The applications' group's name with -platform unless named."
  type        = string
  default     = null

  validation {
    condition     = var.platform_resource_group == null || can(regex("^[A-Za-z0-9]([A-Za-z0-9_.-]{0,88}[A-Za-z0-9_-])?$", var.platform_resource_group))
    error_message = "platform_resource_group is 1 to 90 letters, digits, hyphens, underscores and periods, not ending in a period."
  }
}

variable "location" {
  description = "The location of every resource, such as germanywestcentral."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9]{2,39}$", var.location))
    error_message = "location is a location's name, such as germanywestcentral."
  }
}

variable "registry" {
  description = "The container registry's name, unique in Azure."
  type        = string

  validation {
    condition     = can(regex("^[a-z0-9]{5,50}$", var.registry))
    error_message = "registry is 5 to 50 lowercase letters and digits."
  }
}

variable "virtual_network" {
  description = "The virtual network every namespace's subnet is made in, by Control."
  type        = string
  default     = "fabrika"

  validation {
    condition     = can(regex("^[A-Za-z0-9]([A-Za-z0-9_.-]{0,62}[A-Za-z0-9_])?$", var.virtual_network))
    error_message = "virtual_network is a virtual network's name."
  }
}

variable "address_space" {
  description = "The virtual network's IPv4 range, a /16 to /22 on its network address: room for 32 to 2048 namespaces of a /27 each."
  type        = string
  default     = "10.80.0.0/16"

  validation {
    condition     = can(regex("^([0-9]{1,3}\\.){3}[0-9]{1,3}/(1[6-9]|2[0-2])$", var.address_space)) && can(cidrhost(var.address_space, 0)) && try(cidrhost(var.address_space, 0) == split("/", var.address_space)[0], false)
    error_message = "address_space is an IPv4 range of /16 to /22 on its network address, such as 10.80.0.0/16."
  }
}

variable "platform_address_space" {
  description = "The IPv4 range of the platform's own network, a /16 to /22 on its network address, apart from address_space."
  type        = string
  default     = "10.81.0.0/16"

  validation {
    condition     = can(regex("^([0-9]{1,3}\\.){3}[0-9]{1,3}/(1[6-9]|2[0-2])$", var.platform_address_space)) && can(cidrhost(var.platform_address_space, 0)) && try(cidrhost(var.platform_address_space, 0) == split("/", var.platform_address_space)[0], false)
    error_message = "platform_address_space is an IPv4 range of /16 to /22 on its network address, such as 10.81.0.0/16."
  }
}

variable "control_identity" {
  description = "The user-assigned identity Control acts as."
  type        = string
  default     = "fabrika-control"

  validation {
    condition     = can(regex("^[A-Za-z0-9][A-Za-z0-9_-]{2,127}$", var.control_identity))
    error_message = "control_identity is an identity's name."
  }
}
