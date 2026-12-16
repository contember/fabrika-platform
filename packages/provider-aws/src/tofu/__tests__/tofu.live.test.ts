// The OpenTofu bootstrap module against the CloudFormation path, run by OpenTofu itself: `tofu test` plans the module
// with a mock AWS provider and compares each policy document, name and path it would apply with what the renderers
// make (`awsCeilingsStack`, `awsDeployerStack`). Needs a tofu binary: FABRIKA_TEST_TOFU_BIN names it, at the version
// `tofu/.opentofu-version` pins (`bun run --filter @fabrika/provider-aws tofu:check`). `tofu init` fetches the providers
// the lock file pins unless the CLI configuration names a mirror.

import { afterAll, describe, expect, test } from 'bun:test'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import { AWS_PLATFORM_BOUNDARY, AWS_PLATFORM_PATH, awsPlatformBoundaryArn } from '../../installation/access'
import { AWS_AUDIT_TRAIL, AWS_DEPLOYER_ROLE, awsTrailBucket } from '../../installation/ceilings'
import { AWS_ADMINISTRATOR_ACCESS, AWS_DEPLOYER_SESSION_SECONDS } from '../../installation/deployer'
import { awsAuditBucket } from '../../installation/runtime'
import { awsBootstrapPolicies, type BootstrapPolicyInput } from '../policies'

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

/** An HCL string literal: JSON's quoting, with `templatefile`'s and HCL's own syntax escaped. */
const hcl = (value: string | number): string =>
	typeof value === 'number' ? String(value) : JSON.stringify(value).replaceAll('${', '$${').replaceAll('%{', '%%{')

/** The test file: one plan with everything, one without the trail and the audit bucket, one under another account. */
function parityTest(): string {
	const equal = (address: string, expected: string | number, what: string): string =>
		`  assert {\n    condition     = ${address} == ${hcl(expected)}\n    error_message = ${
			hcl(`${what} differs from the CloudFormation path's`)
		}\n  }\n`
	const document = (address: string, name: string): string =>
		`  assert {\n    condition     = jsondecode(${address}) == jsondecode(file("expected/${name}.json"))\n    error_message = ${
			hcl(`${name} differs from the CloudFormation path's`)
		}\n  }\n`
	return [
		`mock_provider "aws" {\n  mock_data "aws_caller_identity" {\n    defaults = { account_id = ${hcl(INPUT.account_id)} }\n  }\n}\n`,
		`variables {\n${
			[
				['account_id', INPUT.account_id],
				['region', INPUT.region],
				['repository', 'operator/sidecar'],
				['repository_owner_id', INPUT.repository_owner_id],
				['repository_id', INPUT.repository_id],
				['environment', INPUT.environment],
			].map(([name, value]) => `  ${name} = ${hcl(value ?? '')}\n`).join('')
		}  cloudtrail        = true\n  audit_bucket_days = 365\n}\n`,
		`run "parity" {\n  command = plan\n${
			[
				document('aws_iam_policy.platform_boundary.policy', 'platform-boundary'),
				document('aws_iam_policy.apps_boundary.policy', 'apps-boundary'),
				document('aws_s3_bucket_policy.trail[0].policy', 'trail-bucket-policy'),
				document('aws_s3_bucket_policy.audit[0].policy', 'audit-bucket-policy'),
				document('aws_iam_role.deployer.assume_role_policy', 'deployer-trust'),
				equal('aws_iam_policy.platform_boundary.name', AWS_PLATFORM_BOUNDARY, 'the platform boundary name'),
				equal('aws_iam_policy.platform_boundary.path', AWS_PLATFORM_PATH, 'the platform boundary path'),
				equal('aws_iam_policy.apps_boundary.name', 'fabrika-apps-boundary', 'the apps boundary name'),
				equal('aws_iam_policy.apps_boundary.path', '/fabrika/', 'the apps boundary path'),
				equal('aws_iam_role.deployer.name', AWS_DEPLOYER_ROLE, "the deployer's name"),
				equal('aws_iam_role.deployer.path', AWS_PLATFORM_PATH, "the deployer's path"),
				equal('aws_iam_role.deployer.max_session_duration', AWS_DEPLOYER_SESSION_SECONDS, "the deployer's session length"),
				equal('aws_iam_role.deployer.permissions_boundary', awsPlatformBoundaryArn(INPUT.account_id), "the deployer's boundary"),
				equal('aws_iam_role_policy_attachment.deployer_administrator.policy_arn', AWS_ADMINISTRATOR_ACCESS, "the deployer's access"),
				equal('aws_cloudtrail.trail[0].name', AWS_AUDIT_TRAIL, "the trail's name"),
				equal('aws_s3_bucket.trail[0].bucket', awsTrailBucket(INPUT.account_id), "the trail bucket's name"),
				equal('aws_s3_bucket.audit[0].bucket', awsAuditBucket(INPUT.account_id), "the audit bucket's name"),
			].join('')
		}}\n`,
		`run "without_trail_or_audit_bucket" {\n  command = plan\n  variables {\n    cloudtrail        = false\n    audit_bucket_days = null\n  }\n  assert {\n    condition     = length(aws_s3_bucket.trail) == 0 && length(aws_cloudtrail.trail) == 0 && length(aws_s3_bucket.audit) == 0\n    error_message = "a bucket or a trail the operator did not choose"\n  }\n}\n`,
		`run "another_account" {\n  command = plan\n  override_data {\n    target = data.aws_caller_identity.current\n    values = { account_id = "999999999999" }\n  }\n  expect_failures = [aws_iam_policy.platform_boundary]\n}\n`,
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
		expect(tested.output).toContain('3 passed, 0 failed')
	}, 600_000)
})
