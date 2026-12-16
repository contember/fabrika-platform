# OpenTofu modules of the AWS provider

For an operator who applies the installation's infrastructure with OpenTofu instead of fabrika's CloudFormation
stacks ([ADR-0092](../../../docs/decisions/0092-the-installation-is-a-model-each-provider-renders.md) §3). CloudFormation
stays what `fabrika platform install` applies; nothing here changes it. An installation uses one path for its whole
life: moving between them is a reinstall.

OpenTofu `1.13.2` (`.opentofu-version`), the `hashicorp/aws` provider the lock files pin.

## `bootstrap/`

What the CloudFormation path's ceilings and deployer stacks hold, applied with the operator's own credentials, once and
whenever a release changes it:

- the platform's ceiling (`fabrika-platform-boundary`) and the applications' (`fabrika-apps-boundary`);
- where chosen, the installation's own CloudTrail trail and its bucket (`cloudtrail`, ADR-0095), and the audit bucket
  under Object Lock in compliance mode (`audit_bucket_days`, ADR-0094);
- the account's OIDC provider for GitHub Actions (`create_github_oidc_provider = false` where the account has one);
- the deployer, the role the sidecar workflow takes: administrator access inside the platform's ceiling, trusted only
  by one repository's workflow in one GitHub Environment, compared by GitHub's numeric ids.

```bash
cd bootstrap
tofu init                       # with the operator's state backend: a backend block or -backend-config
tofu plan -var-file=installation.tfvars
tofu apply -var-file=installation.tfvars
```

`installation.tfvars` names `account_id`, `region`, `repository`, `repository_owner_id`, `repository_id`,
`environment`, `cloudtrail` and `audit_bucket_days` (a number of days, or `null`); `cloudtrail` and `audit_bucket_days`
have no default, because only the operator knows whether the account keeps a trail already. The plan stops when the
credentials are another account's than `account_id`.

The platform's ceiling names the deployer, the GitHub provider and both ceilings by ARN and denies every platform role
any change to them, so the names and paths here are fixed. The trail's and the audit bucket's buckets are kept
(`prevent_destroy`): their names are global and predictable. Turning `cloudtrail` off on an installation that had it
removes the trail; take the bucket out of the state first (`tofu state rm`), as CloudFormation keeps it.

The policy documents in `bootstrap/policies/` are generated from the CloudFormation renderers, so both paths hold the
same ceilings; `bun run --filter @fabrika/provider-aws tofu:policies` rewrites them, and CI's `tofu` job checks the
module against those renderers.
