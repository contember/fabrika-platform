# OpenTofu modules of the AWS provider

For an operator who applies the installation's infrastructure with OpenTofu instead of fabrika's CloudFormation
stacks ([ADR-0092](../../../docs/decisions/0092-the-installation-is-a-model-each-provider-renders.md) §3). CloudFormation
stays what `fabrika platform install` applies; nothing here changes it. An installation uses one path for its whole
life: moving between them is a reinstall.

**Not usable on its own yet.** No `fabrika platform` command reads what these modules make: `init` and `install`
expect the CloudFormation ceilings stack and would collide with the module's names. The modules land first so their
parity with the CloudFormation path is checked in CI while the install learns to take an operator's coordinates.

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

`bootstrap/` is a root module. Copy it, at the release tag the installation runs, into the operator's own
infrastructure repository and add a backend block there, for example `backend.tf`:

```hcl
terraform {
  backend "s3" {
    encrypt      = true
    use_lockfile = true
  }
}
```

Without a backend block, `-backend-config` only warns and the state stays local. Keep the state where the deployer
cannot write it, in another account: the platform's ceiling does not protect a state bucket. Turn versioning on for
that bucket, so an overwritten state can be restored. `use_lockfile` (S3-native locking, OpenTofu 1.10 and later)
matters: without it, or a DynamoDB table, the S3 backend takes no lock and two applies can race. `encrypt` keeps the
state encrypted at rest; it holds no secret today, but a later module may add one. `backend.hcl` names the `bucket`,
`key` and `region`.

```bash
tofu init -backend-config=backend.hcl
tofu plan -var-file=installation.tfvars
tofu apply -var-file=installation.tfvars
```

`installation.tfvars` names `account_id`, `region`, `repository`, `repository_owner_id`, `repository_id`,
`environment`, `cloudtrail` and `audit_bucket_days` (a number of days, or `null`); `cloudtrail` and `audit_bucket_days`
have no default, because only the operator knows whether the account keeps a trail already. Every operation stops
when the credentials are another account's than `account_id` (`allowed_account_ids`).

The deployer's trust compares a customized OIDC subject (`repository_owner_id`, `repository_id`, `context`), which
`fabrika platform init` sets on the CloudFormation path and nothing here sets. Customize the repository's subject the
same way once, or the role can never be assumed:

```bash
echo '{"use_default":false,"include_claim_keys":["repository_owner_id","repository_id","context"]}' \
  | gh api -X PUT repos/<owner>/<repository>/actions/oidc/customization/sub --input -
```

The platform's ceiling names the deployer, the GitHub provider and both ceilings by ARN and denies every platform role
any change to them, so the names and paths here are fixed.

### What is never deleted

The module keeps what the CloudFormation path keeps, under `prevent_destroy`, so a plan that would delete it stops:

- **the trail's and the audit bucket's buckets with their settings** (versioning, Object Lock retention, public access
  block, ownership, encryption): their names are global and predictable, and the files are the installation's evidence.
  Turning `cloudtrail` off, or `audit_bucket_days` to `null`, on an installation that had them takes them out of the
  state first; the plan then deletes the trail and the bucket's policy, as CloudFormation does:

  ```bash
  tofu state rm 'aws_s3_bucket.trail[0]' 'aws_s3_bucket_versioning.trail[0]' \
    'aws_s3_bucket_public_access_block.trail[0]' 'aws_s3_bucket_ownership_controls.trail[0]' \
    'aws_s3_bucket_server_side_encryption_configuration.trail[0]'
  tofu state rm 'aws_s3_bucket.audit[0]' 'aws_s3_bucket_versioning.audit[0]' \
    'aws_s3_bucket_object_lock_configuration.audit[0]' 'aws_s3_bucket_public_access_block.audit[0]' \
    'aws_s3_bucket_ownership_controls.audit[0]' 'aws_s3_bucket_server_side_encryption_configuration.audit[0]'
  ```

  Turned on again, the apply fails on the bucket's name until the operator deletes the old bucket, as on CloudFormation.
- **the account's GitHub OIDC provider**, which other workflows may use. The module changes none of its audiences.
  Where the account held one before, set `create_github_oidc_provider = false`: the plan reads it and stops unless it
  lists `sts.amazonaws.com`. To hand over one the module created, `tofu state rm 'aws_iam_openid_connect_provider.github[0]'`
  before setting `false`.

The policy documents in `bootstrap/policies/` are generated from the CloudFormation renderers, so both paths hold the
same ceilings; `bun run --filter @fabrika/provider-aws tofu:policies` rewrites them, and CI's `tofu` job checks the
module against those renderers.
