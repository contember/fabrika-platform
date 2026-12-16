variable "account_id" {
  description = "The account the installation runs in; the plan stops when the credentials are another account's."
  type        = string
  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "account_id is the 12-digit AWS account id."
  }
}

variable "region" {
  description = "The installation's region, e.g. eu-central-1."
  type        = string
  validation {
    condition     = can(regex("^[a-z]{2}(-[a-z]+)+-[0-9]$", var.region))
    error_message = "region is a region name such as eu-central-1."
  }
}

variable "repository" {
  description = "The operator's sidecar repository, <owner>/<name>; only the deployer role's description names it."
  type        = string
  validation {
    condition     = can(regex("^[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9._-]{1,100}$", var.repository))
    error_message = "repository is <owner>/<name>."
  }
}

variable "repository_owner_id" {
  description = "GitHub's numeric id of the sidecar repository's owner, which the deployer's trust compares."
  type        = string
  validation {
    condition     = can(regex("^[1-9][0-9]{0,19}$", var.repository_owner_id))
    error_message = "repository_owner_id is GitHub's numeric id."
  }
}

variable "repository_id" {
  description = "GitHub's numeric id of the sidecar repository, which the deployer's trust compares."
  type        = string
  validation {
    condition     = can(regex("^[1-9][0-9]{0,19}$", var.repository_id))
    error_message = "repository_id is GitHub's numeric id."
  }
}

variable "environment" {
  description = "The GitHub Environment the sidecar workflow runs in."
  type        = string
  validation {
    condition     = can(regex("^[A-Za-z0-9._-]{1,64}$", var.environment))
    error_message = "environment is a name of letters, digits, ., _ and -."
  }
}

variable "cloudtrail" {
  description = "Whether the installation keeps its own CloudTrail trail of every region's management events (ADR-0095). No default: only the operator knows whether the account already has one."
  type        = bool
}

variable "audit_bucket_days" {
  description = "The audit bucket's default retention under Object Lock in compliance mode, 1 to 36500 days; null for no audit bucket (ADR-0094). No default."
  type        = number
  nullable    = true
  validation {
    condition     = var.audit_bucket_days == null ? true : (floor(var.audit_bucket_days) == var.audit_bucket_days && var.audit_bucket_days >= 1 && var.audit_bucket_days <= 36500)
    error_message = "audit_bucket_days is a whole number of days from 1 to 36500, or null."
  }
}

variable "create_github_oidc_provider" {
  description = "Whether this module creates and keeps the account's OIDC provider for GitHub Actions; false where the account held one before, which the plan reads and which must list the sts.amazonaws.com audience. A provider this module created stays in its state: see the README before setting false."
  type        = bool
  default     = true
}
