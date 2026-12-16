# The installation's bootstrap, applied with the operator's own credentials: what the CloudFormation path's ceilings and
# deployer stacks hold (`src/installation/ceilings.ts`, `deployer.ts`). The policy documents are rendered from those
# renderers (`src/tofu/policies.ts`); names and paths are the ones the platform's ceiling protects by ARN.

provider "aws" {
  region = var.region
  # Every operation, a targeted apply or a destroy included, stops under another account's credentials.
  allowed_account_ids = [var.account_id]
}

data "aws_caller_identity" "current" {}

locals {
  policy_variables = {
    account_id          = var.account_id
    region              = var.region
    repository_owner_id = var.repository_owner_id
    repository_id       = var.repository_id
    environment         = var.environment
  }
  platform_path       = "/fabrika/platform/"
  github_oidc_host    = "token.actions.githubusercontent.com"
  github_audience     = "sts.amazonaws.com"
  github_provider_arn = "arn:aws:iam::${var.account_id}:oidc-provider/${local.github_oidc_host}"
  # By its ARN, as the CloudFormation path names it; the deployer depends on the policy explicitly.
  platform_boundary_arn = "arn:aws:iam::${var.account_id}:policy${local.platform_path}fabrika-platform-boundary"
  trail_bucket          = "fabrika-trail-${var.account_id}"
  audit_bucket          = "fabrika-audit-${var.account_id}"
  ceilings_tags         = { "fabrika:platform" = "ceilings" }
}

resource "aws_iam_policy" "platform_boundary" {
  name        = "fabrika-platform-boundary"
  path        = local.platform_path
  description = "fabrika: the ceiling of every platform role and of the sidecar workflow's"
  policy      = templatefile("${path.module}/policies/platform-boundary.json.tftpl", local.policy_variables)
  tags        = local.ceilings_tags

  lifecycle {
    precondition {
      condition     = data.aws_caller_identity.current.account_id == var.account_id
      error_message = "The credentials are another account's than account_id."
    }
  }
}

resource "aws_iam_policy" "apps_boundary" {
  name        = "fabrika-apps-boundary"
  path        = "/fabrika/"
  description = "fabrika: the ceiling of every role Control's stacks create"
  policy      = templatefile("${path.module}/policies/apps-boundary.json.tftpl", local.policy_variables)
  tags        = local.ceilings_tags
}

# The installation's trail: every management event of every region, each hour's files signed in a digest.
resource "aws_s3_bucket" "trail" {
  count  = var.cloudtrail ? 1 : 0
  bucket = local.trail_bucket
  tags   = local.ceilings_tags

  # Its name is global and predictable, so a deleted one could be another account's next.
  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_versioning" "trail" {
  count  = var.cloudtrail ? 1 : 0
  bucket = aws_s3_bucket.trail[0].bucket
  versioning_configuration {
    status = "Enabled"
  }

  # Kept with the bucket, as CloudFormation keeps its properties (README: turning it off).
  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_public_access_block" "trail" {
  count                   = var.cloudtrail ? 1 : 0
  bucket                  = aws_s3_bucket.trail[0].bucket
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true

  # Kept with the bucket, as CloudFormation keeps its properties (README: turning it off).
  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_ownership_controls" "trail" {
  count  = var.cloudtrail ? 1 : 0
  bucket = aws_s3_bucket.trail[0].bucket
  rule {
    object_ownership = "BucketOwnerEnforced"
  }

  # Kept with the bucket, as CloudFormation keeps its properties (README: turning it off).
  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "trail" {
  count  = var.cloudtrail ? 1 : 0
  bucket = aws_s3_bucket.trail[0].bucket
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }

  # Kept with the bucket, as CloudFormation keeps its properties (README: turning it off).
  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_policy" "trail" {
  count  = var.cloudtrail ? 1 : 0
  bucket = aws_s3_bucket.trail[0].bucket
  policy = templatefile("${path.module}/policies/trail-bucket-policy.json.tftpl", local.policy_variables)

  # S3 refuses a policy and a public access block changed at once on one bucket.
  depends_on = [aws_s3_bucket_public_access_block.trail]
}

resource "aws_cloudtrail" "trail" {
  count                         = var.cloudtrail ? 1 : 0
  name                          = "fabrika-platform"
  s3_bucket_name                = aws_s3_bucket.trail[0].bucket
  enable_logging                = true
  is_multi_region_trail         = true
  include_global_service_events = true
  enable_log_file_validation    = true
  tags                          = local.ceilings_tags

  depends_on = [aws_s3_bucket_policy.trail]
}

# The audit bucket IAM exports to, under Object Lock in compliance mode: no version of an object is deleted or changed
# before its days end, by anyone, the account's root included.
resource "aws_s3_bucket" "audit" {
  count               = var.audit_bucket_days == null ? 0 : 1
  bucket              = local.audit_bucket
  object_lock_enabled = true
  tags                = local.ceilings_tags

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_versioning" "audit" {
  count  = var.audit_bucket_days == null ? 0 : 1
  bucket = aws_s3_bucket.audit[0].bucket
  versioning_configuration {
    status = "Enabled"
  }

  # Kept with the bucket, as CloudFormation keeps its properties (README: turning it off).
  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_object_lock_configuration" "audit" {
  count  = var.audit_bucket_days == null ? 0 : 1
  bucket = aws_s3_bucket.audit[0].bucket
  rule {
    default_retention {
      mode = "COMPLIANCE"
      days = var.audit_bucket_days
    }
  }

  depends_on = [aws_s3_bucket_versioning.audit]

  # Kept with the bucket, as CloudFormation keeps its properties (README: turning it off).
  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_public_access_block" "audit" {
  count                   = var.audit_bucket_days == null ? 0 : 1
  bucket                  = aws_s3_bucket.audit[0].bucket
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true

  # Kept with the bucket, as CloudFormation keeps its properties (README: turning it off).
  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_ownership_controls" "audit" {
  count  = var.audit_bucket_days == null ? 0 : 1
  bucket = aws_s3_bucket.audit[0].bucket
  rule {
    object_ownership = "BucketOwnerEnforced"
  }

  # Kept with the bucket, as CloudFormation keeps its properties (README: turning it off).
  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "audit" {
  count  = var.audit_bucket_days == null ? 0 : 1
  bucket = aws_s3_bucket.audit[0].bucket
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }

  # Kept with the bucket, as CloudFormation keeps its properties (README: turning it off).
  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_policy" "audit" {
  count  = var.audit_bucket_days == null ? 0 : 1
  bucket = aws_s3_bucket.audit[0].bucket
  policy = templatefile("${path.module}/policies/audit-bucket-policy.json.tftpl", local.policy_variables)

  # S3 refuses a policy and a public access block changed at once on one bucket.
  depends_on = [aws_s3_bucket_public_access_block.audit]
}

# The account's OIDC provider for GitHub Actions, which an account holds once for every workflow: never deleted here,
# and the audiences other workflows add are left alone, as the CloudFormation path leaves them (`aws/iam.ts`).
resource "aws_iam_openid_connect_provider" "github" {
  count          = var.create_github_oidc_provider ? 1 : 0
  url            = "https://${local.github_oidc_host}"
  client_id_list = [local.github_audience]

  lifecycle {
    prevent_destroy = true
    ignore_changes  = [client_id_list]
    postcondition {
      condition     = contains(self.client_id_list, local.github_audience)
      error_message = "The account's GitHub OIDC provider lists no sts.amazonaws.com audience, which the deployer's trust requires."
    }
  }
}

# The provider the account already holds, read rather than trusted.
data "aws_iam_openid_connect_provider" "github" {
  count = var.create_github_oidc_provider ? 0 : 1
  arn   = local.github_provider_arn

  lifecycle {
    postcondition {
      condition     = contains(self.client_id_list, local.github_audience)
      error_message = "The account's GitHub OIDC provider lists no sts.amazonaws.com audience; it may serve other workflows, so it is not changed here. Add it: aws iam add-client-id-to-open-id-connect-provider."
    }
  }
}

# The role the sidecar workflow takes to upgrade the installation: administrator access inside the platform's ceiling,
# taken only by one repository's workflow in one Environment, compared by GitHub's numeric ids.
resource "aws_iam_role" "deployer" {
  name                 = "fabrika-platform-deployer"
  path                 = local.platform_path
  description          = "fabrika: taken by ${var.repository}'s workflow in its ${var.environment} Environment"
  max_session_duration = 10800
  permissions_boundary = local.platform_boundary_arn
  assume_role_policy   = templatefile("${path.module}/policies/deployer-trust.json.tftpl", local.policy_variables)
  tags                 = { "fabrika:platform" = "deployer" }

  depends_on = [aws_iam_policy.platform_boundary, aws_iam_openid_connect_provider.github, data.aws_iam_openid_connect_provider.github]
}

resource "aws_iam_role_policy_attachment" "deployer_administrator" {
  role       = aws_iam_role.deployer.name
  policy_arn = "arn:aws:iam::aws:policy/AdministratorAccess"
}
