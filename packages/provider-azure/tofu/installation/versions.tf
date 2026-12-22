terraform {
  required_version = "~> 1.13.0"

  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "5.16.0"
    }
  }
}

provider "azurerm" {
  features {
    # The storage account and its containers are made through Resource Manager alone: the account takes no key, and the
    # operator who applies this holds no role on its data.
    storage {
      data_plane_available = false
    }
  }

  subscription_id     = var.subscription_id
  storage_use_azuread = true
}
