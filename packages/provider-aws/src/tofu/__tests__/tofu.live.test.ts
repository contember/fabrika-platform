// The OpenTofu bootstrap module against the CloudFormation path, run by OpenTofu itself: `tofu test` plans the module
// with a mock AWS provider and compares each policy document and setting it would apply with what the renderers make
// (`awsCeilingsStack`, `awsDeployerStack`), every expected value taken from them. Needs a tofu binary: FABRIKA_TEST_TOFU_BIN names it, at the version
// `tofu/.opentofu-version` pins (`bun run --filter @fabrika/provider-aws tofu:check`). `tofu init` fetches the providers
// the lock file pins unless the CLI configuration names a mirror.

import type { JsonValue } from '@fabrika/provider-contract'
import { afterAll, describe, expect, test } from 'bun:test'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import { GITHUB_OIDC_AUDIENCE, GITHUB_OIDC_HOST } from '../../aws/iam'
import { awsCeilingsStack } from '../../installation/ceilings'
import { awsDeployerStack } from '../../installation/deployer'
import { at, awsBootstrapPolicies, type BootstrapPolicyInput } from '../policies'

const TOFU = process.env['FABRIKA_TEST_TOFU_BIN'] ?? ''
const TOFU_DIR = resolve(import.meta.dir, '../../../tofu')
const MODULE = join(TOFU_DIR, 'bootstrap')
const INPUT: BootstrapPolicyInput = {
	account_id: '123456789012',
	region: 'eu-central-1',
	repository_owner_id: '1100',
	repository_id: '2200',
	environment: 'production',
}
const REPOSITORY = 'operator/sidecar'

if (TOFU === '') {
	console.info('tofu.live.test.ts: skipped; set FABRIKA_TEST_TOFU_BIN to a tofu binary (tofu/.opentofu-version) to run it')
}

const run = async (args: readonly string[], cwd: string): Promise<{ readonly code: number; readonly output: string }> => {
	const child = Bun.spawn([TOFU, ...args], { cwd, stdout: 'pipe', stderr: 'pipe', env: { ...process.env, TF_IN_AUTOMATION: '1', NO_COLOR: '1' } })
	const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
	return { code, output: `${stdout}${stderr}` }
}

const expectSuccess = (result: { readonly code: number; readonly output: string }): void => {
	if (result.code !== 0) throw new Error(result.output)
	expect(result.code).toBe(0)
}

type Scalar = string | number | boolean

/** An HCL literal: JSON's quoting, with `templatefile`'s and HCL's own syntax escaped. */
const hcl = (value: Scalar): string =>
	typeof value === 'string' ? JSON.stringify(value).replaceAll('${', '$${').replaceAll('%{', '%%{') : String(value)

const scalar = (value: JsonValue): Scalar => {
	if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value
	throw new Error(`tofu.live.test.ts: ${JSON.stringify(value)} is not a scalar`)
}

const AUDIT_DAYS = 365
const CEILINGS = awsCeilingsStack({ accountId: INPUT.account_id, region: INPUT.region, auditBucketDays: AUDIT_DAYS, cloudTrail: true })
const DEPLOYER = awsDeployerStack({
	accountId: INPUT.account_id,
	repository: REPOSITORY,
	repositoryOwnerId: INPUT.repository_owner_id,
	repositoryId: INPUT.repository_id,
	environment: INPUT.environment,
})
/** A property of a resource the CloudFormation path renders. */
const ceiling = (resource: string, ...path: readonly (string | number)[]): Scalar =>
	scalar(at(CEILINGS.template, ['Resources', resource, 'Properties', ...path]))
const deployer = (...path: readonly (string | number)[]): Scalar =>
	scalar(at(DEPLOYER.template, ['Resources', 'DeployerRole', 'Properties', ...path]))

const assertion = (condition: string, message: string): string =>
	`  assert {\n    condition     = ${condition}\n    error_message = ${hcl(message)}\n  }\n`
const equal = (address: string, expected: Scalar): string =>
	assertion(`${address} == ${hcl(expected)}`, `${address} differs from the CloudFormation path's`)
const document = (address: string, name: string): string =>
	assertion(`jsondecode(${address}) == jsondecode(file("expected/${name}.json"))`, `${name} differs from the CloudFormation path's`)
const tagged = (address: string, tags: Readonly<Record<string, string>>): string[] =>
	Object.entries(tags).map(([key, value]) => equal(`${address}.tags[${hcl(key)}]`, value))

/** A bucket's settings, which CloudFormation holds as the bucket's properties and the module as resources of their own. */
function bucket(name: 'trail' | 'audit', resource: string): string[] {
	const access = (key: string): Scalar => ceiling(resource, 'PublicAccessBlockConfiguration', key)
	return [
		equal(`aws_s3_bucket.${name}[0].bucket`, ceiling(resource, 'BucketName')),
		equal(`one(aws_s3_bucket_versioning.${name}[0].versioning_configuration).status`, ceiling(resource, 'VersioningConfiguration', 'Status')),
		equal(`aws_s3_bucket_public_access_block.${name}[0].block_public_acls`, access('BlockPublicAcls')),
		equal(`aws_s3_bucket_public_access_block.${name}[0].block_public_policy`, access('BlockPublicPolicy')),
		equal(`aws_s3_bucket_public_access_block.${name}[0].ignore_public_acls`, access('IgnorePublicAcls')),
		equal(`aws_s3_bucket_public_access_block.${name}[0].restrict_public_buckets`, access('RestrictPublicBuckets')),
		equal(
			`one(aws_s3_bucket_ownership_controls.${name}[0].rule).object_ownership`,
			ceiling(resource, 'OwnershipControls', 'Rules', 0, 'ObjectOwnership'),
		),
		equal(
			`one(one(aws_s3_bucket_server_side_encryption_configuration.${name}[0].rule).apply_server_side_encryption_by_default).sse_algorithm`,
			ceiling(resource, 'BucketEncryption', 'ServerSideEncryptionConfiguration', 0, 'ServerSideEncryptionByDefault', 'SSEAlgorithm'),
		),
		...tagged(`aws_s3_bucket.${name}[0]`, CEILINGS.tags),
		...['versioning', 'public_access_block', 'ownership_controls', 'server_side_encryption_configuration', 'policy'].map((setting) =>
			equal(`aws_s3_bucket_${setting}.${name}[0].bucket`, ceiling(resource, 'BucketName'))
		),
	]
}

/**
 * The test file: one plan with everything, one without the trail and the audit bucket, one under another account, and
 * two over a GitHub provider the account already holds.
 */
function parityTest(): string {
	const lockRetention = (key: string): string => `one(one(aws_s3_bucket_object_lock_configuration.audit[0].rule).default_retention).${key}`
	const existingProvider = (name: string, audiences: readonly string[], body: string): string =>
		`run "${name}" {\n  command = plan\n  variables {\n    create_github_oidc_provider = false\n  }\n  override_data {\n    target = data.aws_iam_openid_connect_provider.github\n    values = { client_id_list = [${
			audiences.map(hcl).join(', ')
		}] }\n  }\n${body}}\n`
	return [
		`mock_provider "aws" {\n  mock_data "aws_caller_identity" {\n    defaults = { account_id = ${hcl(INPUT.account_id)} }\n  }\n}\n`,
		`variables {\n${
			[
				['account_id', INPUT.account_id],
				['region', INPUT.region],
				['repository', REPOSITORY],
				['repository_owner_id', INPUT.repository_owner_id],
				['repository_id', INPUT.repository_id],
				['environment', INPUT.environment],
			].map(([name, value]) => `  ${name} = ${hcl(value ?? '')}\n`).join('')
		}  cloudtrail        = true\n  audit_bucket_days = ${AUDIT_DAYS}\n}\n`,
		`run "parity" {\n  command = plan\n${
			[
				document('aws_iam_policy.platform_boundary.policy', 'platform-boundary'),
				document('aws_iam_policy.apps_boundary.policy', 'apps-boundary'),
				document('aws_s3_bucket_policy.trail[0].policy', 'trail-bucket-policy'),
				document('aws_s3_bucket_policy.audit[0].policy', 'audit-bucket-policy'),
				document('aws_iam_role.deployer.assume_role_policy', 'deployer-trust'),
				...[['platform_boundary', 'PlatformBoundary'], ['apps_boundary', 'AppsBoundary']].flatMap(([name, resource]) => [
					equal(`aws_iam_policy.${name}.name`, ceiling(resource ?? '', 'ManagedPolicyName')),
					equal(`aws_iam_policy.${name}.path`, ceiling(resource ?? '', 'Path')),
					equal(`aws_iam_policy.${name}.description`, ceiling(resource ?? '', 'Description')),
					...tagged(`aws_iam_policy.${name}`, CEILINGS.tags),
				]),
				...bucket('trail', 'TrailBucket'),
				...bucket('audit', 'AuditBucket'),
				equal('aws_s3_bucket.audit[0].object_lock_enabled', ceiling('AuditBucket', 'ObjectLockEnabled')),
				equal('aws_s3_bucket_object_lock_configuration.audit[0].bucket', ceiling('AuditBucket', 'BucketName')),
				equal(lockRetention('mode'), ceiling('AuditBucket', 'ObjectLockConfiguration', 'Rule', 'DefaultRetention', 'Mode')),
				equal(lockRetention('days'), ceiling('AuditBucket', 'ObjectLockConfiguration', 'Rule', 'DefaultRetention', 'Days')),
				equal('aws_cloudtrail.trail[0].name', ceiling('Trail', 'TrailName')),
				equal('aws_cloudtrail.trail[0].s3_bucket_name', ceiling('TrailBucket', 'BucketName')),
				equal('aws_cloudtrail.trail[0].enable_logging', ceiling('Trail', 'IsLogging')),
				equal('aws_cloudtrail.trail[0].is_multi_region_trail', ceiling('Trail', 'IsMultiRegionTrail')),
				equal('aws_cloudtrail.trail[0].include_global_service_events', ceiling('Trail', 'IncludeGlobalServiceEvents')),
				equal('aws_cloudtrail.trail[0].enable_log_file_validation', ceiling('Trail', 'EnableLogFileValidation')),
				...tagged('aws_cloudtrail.trail[0]', CEILINGS.tags),
				equal('aws_iam_openid_connect_provider.github[0].url', `https://${GITHUB_OIDC_HOST}`),
				assertion(
					`toset(aws_iam_openid_connect_provider.github[0].client_id_list) == toset([${hcl(GITHUB_OIDC_AUDIENCE)}])`,
					"the GitHub provider's audiences differ from the CloudFormation path's",
				),
				equal('aws_iam_role.deployer.name', deployer('RoleName')),
				equal('aws_iam_role.deployer.path', deployer('Path')),
				equal('aws_iam_role.deployer.description', deployer('Description')),
				equal('aws_iam_role.deployer.max_session_duration', deployer('MaxSessionDuration')),
				equal('aws_iam_role.deployer.permissions_boundary', deployer('PermissionsBoundary')),
				...tagged('aws_iam_role.deployer', DEPLOYER.tags),
				equal('aws_iam_role_policy_attachment.deployer_administrator.role', deployer('RoleName')),
				equal('aws_iam_role_policy_attachment.deployer_administrator.policy_arn', deployer('ManagedPolicyArns', 0)),
			].join('')
		}}\n`,
		`run "without_trail_or_audit_bucket" {\n  command = plan\n  variables {\n    cloudtrail        = false\n    audit_bucket_days = null\n  }\n${
			assertion(
				'length(aws_s3_bucket.trail) == 0 && length(aws_cloudtrail.trail) == 0 && length(aws_s3_bucket.audit) == 0',
				'a bucket or a trail the operator did not choose',
			)
		}}\n`,
		`run "another_account" {\n  command = plan\n  override_data {\n    target = data.aws_caller_identity.current\n    values = { account_id = "999999999999" }\n  }\n  expect_failures = [aws_iam_policy.platform_boundary]\n}\n`,
		existingProvider(
			'existing_github_provider',
			['another-audience', GITHUB_OIDC_AUDIENCE],
			assertion('length(aws_iam_openid_connect_provider.github) == 0', "a second GitHub provider beside the account's"),
		),
		existingProvider(
			'existing_github_provider_without_audience',
			['another-audience'],
			'  expect_failures = [data.aws_iam_openid_connect_provider.github]\n',
		),
	].join('\n')
}

const scratch: string[] = []

afterAll(async () => {
	await Promise.all(scratch.map((path) => rm(path, { recursive: true, force: true })))
})

describe.skipIf(TOFU === '')('the OpenTofu bootstrap module', () => {
	test('runs the pinned OpenTofu', async () => {
		const pinned = (await readFile(join(TOFU_DIR, '.opentofu-version'), 'utf8')).trim()
		const version = await run(['version'], TOFU_DIR)
		expect(version.output.split('\n')[0]).toBe(`OpenTofu v${pinned}`)
	})

	test('is formatted', async () => {
		expectSuccess(await run(['fmt', '-check', '-recursive', '-diff'], TOFU_DIR))
	})

	test('plans the ceilings, the trail, the audit bucket and the deployer the CloudFormation path applies', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'fabrika-tofu-bootstrap-'))
		scratch.push(dir)
		await cp(MODULE, dir, { recursive: true, filter: (source) => relative(MODULE, source).split(sep)[0] !== '.terraform' })
		await mkdir(join(dir, 'expected'))
		await mkdir(join(dir, 'tests'))
		for (const [name, document] of Object.entries(awsBootstrapPolicies(INPUT))) {
			await writeFile(join(dir, 'expected', `${name}.json`), JSON.stringify(document))
		}
		await writeFile(join(dir, 'tests', 'parity.tftest.hcl'), parityTest())
		expectSuccess(await run(['init', '-backend=false', '-input=false', '-lockfile=readonly'], dir))
		expectSuccess(await run(['validate'], dir))
		const tested = await run(['test'], dir)
		expectSuccess(tested)
		expect(tested.output).toContain('5 passed, 0 failed')
	}, 600_000)
})
