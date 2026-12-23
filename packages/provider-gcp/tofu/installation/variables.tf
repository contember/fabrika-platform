# The operator's choices. A name Control also reads is held to the form `src/google/forms.ts` holds it to
# (`src/tofu/__tests__/module.test.ts` compares them), so a value Control would refuse is refused before any plan.

variable "project_id" {
  description = "The project the installation lives in, which holds nothing else: Control's role covers the whole project."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{4,28}[a-z0-9]$", var.project_id))
    error_message = "project_id is a project's id: 6 to 30 lowercase letters, digits and hyphens, a letter first."
  }
}

variable "region" {
  description = "The region of every regional resource, such as europe-west3."
  type        = string

  validation {
    condition     = can(regex("^[a-z]{2,16}-[a-z]{2,16}[0-9]{1,2}$", var.region))
    error_message = "region is a region's name, such as europe-west3."
  }
}

variable "network" {
  description = "The VPC network of the cluster and of the namespaces' databases. Its subnets, its router and the balancer's address are named after it."
  type        = string
  default     = "fabrika"

  validation {
    condition     = can(regex("^[a-z](?:[a-z0-9-]{0,48}[a-z0-9])?$", var.network))
    error_message = "network is 1 to 50 lowercase letters, digits and hyphens, a letter first, no hyphen last."
  }
}

variable "node_range" {
  description = "The addresses of the cluster's nodes and of its internal endpoint."
  type        = string
  default     = "10.64.0.0/20"

  validation {
    condition     = can(cidrnetmask(var.node_range))
    error_message = "node_range is an IPv4 block, such as 10.64.0.0/20."
  }
}

variable "pod_range" {
  description = "The addresses of the cluster's pods. Autopilot gives each node 64 of them, so a /16 is room for 1024 nodes. It cannot be changed later."
  type        = string
  default     = "10.65.0.0/16"

  validation {
    condition     = can(cidrnetmask(var.pod_range))
    error_message = "pod_range is an IPv4 block, such as 10.65.0.0/16."
  }
}

variable "database_range" {
  description = "The addresses of the databases' endpoints, one for each instance. Control keeps applications' pods out of it."
  type        = string
  default     = "10.64.16.0/24"

  validation {
    condition     = can(cidrnetmask(var.database_range)) && can(regex("/([89]|[12][0-9]|3[0-2])$", var.database_range))
    error_message = "database_range is an IPv4 block with a prefix of 8 at least, such as 10.64.16.0/24."
  }
}

variable "cluster" {
  description = "The GKE Autopilot cluster's name."
  type        = string
  default     = "fabrika"

  validation {
    condition     = can(regex("^[a-z](?:[a-z0-9-]{0,38}[a-z0-9])?$", var.cluster))
    error_message = "cluster is 1 to 40 lowercase letters, digits and hyphens, a letter first, no hyphen last."
  }
}

variable "maintenance_start" {
  description = "When the cluster's four hours of daily maintenance start, in UTC. An upgrade restarts services that run one replica."
  type        = string
  default     = "01:00"

  validation {
    condition     = can(regex("^(?:[01][0-9]|2[0-3]):[0-5][0-9]$", var.maintenance_start))
    error_message = "maintenance_start is a time of day in UTC, such as 01:00."
  }
}

variable "repository" {
  description = "The Artifact Registry repository of every image."
  type        = string
  default     = "fabrika"

  validation {
    condition     = can(regex("^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$", var.repository))
    error_message = "repository is 1 to 63 lowercase letters, digits and hyphens, a letter first, no hyphen last."
  }
}

variable "bucket_prefix" {
  description = "What the buckets' names start with; a bucket's name is unique in all of Google Cloud. The project's id unless named."
  type        = string
  default     = null

  validation {
    condition     = var.bucket_prefix == null || can(regex("^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$", var.bucket_prefix))
    error_message = "bucket_prefix is 3 to 50 lowercase letters, digits and hyphens, no hyphen first or last."
  }
}

variable "database_instance" {
  description = "The Cloud SQL instance of the platform's own database. Google keeps a deleted instance's name taken for a week."
  type        = string
  default     = "fabrika-platform"

  # Control names a namespace's instance n<length>-<id>-<environment>.
  validation {
    condition     = can(regex("^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$", var.database_instance)) && !can(regex("^n[0-9]", var.database_instance))
    error_message = "database_instance is 1 to 63 lowercase letters, digits and hyphens, a letter first, no hyphen last, and not starting with n and a digit."
  }
}

variable "credentials_secret" {
  description = "The secret in Secret Manager the installation keeps its own credentials in."
  type        = string
  default     = "fabrika-platform"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,254}$", var.credentials_secret))
    error_message = "credentials_secret is 1 to 255 lowercase letters, digits and hyphens, a letter first."
  }
}

variable "database_tier" {
  description = "The machine of the platform's database, as db-custom-<vCPUs>-<MB of memory>. The default takes 100 connections. A change restarts the database."
  type        = string
  default     = "db-custom-1-3840"

  validation {
    condition     = can(regex("^db-custom-[1-9][0-9]?-[1-9][0-9]{3,5}$", var.database_tier))
    error_message = "database_tier is a custom machine, such as db-custom-1-3840."
  }
}

variable "database_availability" {
  description = "ZONAL, or REGIONAL for a standby in another zone at about twice the price. A change restarts the database."
  type        = string
  default     = "ZONAL"

  validation {
    condition     = contains(["ZONAL", "REGIONAL"], var.database_availability)
    error_message = "database_availability is ZONAL or REGIONAL."
  }
}

variable "certificate_map" {
  description = "The certificate map the balancer serves. Control adds an entry for each application's host."
  type        = string
  default     = "fabrika"

  validation {
    condition     = can(regex("^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$", var.certificate_map))
    error_message = "certificate_map is 1 to 63 lowercase letters, digits and hyphens, a letter first, no hyphen last."
  }
}

variable "control_namespace" {
  description = "The Kubernetes namespace the platform's own services run in. Only the platform may create pods in it: a pod there can run as Control."
  type        = string
  default     = "fabrika"

  # Control names an application namespace's Kubernetes namespace n<length>-<id>-<environment>.
  validation {
    condition     = can(regex("^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$", var.control_namespace)) && !can(regex("^(?:n[0-9]|kube-|gke-|gmp-)", var.control_namespace)) && var.control_namespace != "default"
    error_message = "control_namespace is 1 to 63 lowercase letters, digits and hyphens, a letter first, no hyphen last; not default, and not starting with n and a digit, kube-, gke- or gmp-."
  }
}

variable "control_service_account" {
  description = "The Kubernetes service account Control's pods run as, in control_namespace."
  type        = string
  default     = "control"

  validation {
    condition     = can(regex("^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$", var.control_service_account)) && !contains(["default", "iam", "operations", "proxy"], var.control_service_account)
    error_message = "control_service_account is 1 to 63 lowercase letters, digits and hyphens, a letter first, no hyphen last; not default, iam, operations or proxy, which other pods of the namespace run as."
  }
}
