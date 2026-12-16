output "platform_boundary_arn" {
  description = "The platform's ceiling, every platform role's permissions boundary."
  value       = aws_iam_policy.platform_boundary.arn
}

output "apps_boundary_arn" {
  description = "The applications' ceiling, the boundary of every role Control's stacks create."
  value       = aws_iam_policy.apps_boundary.arn
}

output "deployer_role_arn" {
  description = "The role the sidecar workflow takes; its workflow names it."
  value       = aws_iam_role.deployer.arn
}

output "github_oidc_provider_arn" {
  description = "The account's OIDC provider for GitHub Actions, created here or already the account's."
  value       = local.github_provider_arn
}

output "trail_bucket" {
  description = "The trail's bucket, where the installation keeps its own trail."
  value       = var.cloudtrail ? aws_s3_bucket.trail[0].bucket : null
}

output "audit_bucket" {
  description = "The audit bucket IAM exports to, where the installation keeps one."
  value       = var.audit_bucket_days == null ? null : aws_s3_bucket.audit[0].bucket
}
