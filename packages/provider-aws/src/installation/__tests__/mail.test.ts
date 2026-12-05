// The installation's SES grant: `ses:SendEmail` on the one identity the operator names, held by IAM's task role (always
// there, holding nothing else) and Control's, recorded with the installation's choices, absent without an identity.

import { describe, expect, test } from 'bun:test'
import { AWS_CONTROL_MAIL_POLICY, type AwsAccessInput, awsAccessStack } from '../access'
import { awsDatabaseOutputs } from '../database'
import { awsSesSendStatement, isAwsSesIdentity } from '../mail'
import { awsNetworkOutputs } from '../network'
import { awsChoicesFrom, awsInstallChoices, parseAwsInstallArgs, parseAwsUpgradeArgs } from '../options'
import { awsChoiceChanges, encodeAwsInstallationRecord, parseAwsInstallationRecord } from '../record'
import { AWS_IAM_TASK_ROLE, type AwsRuntimeInput, awsRuntimeOutputs, awsRuntimeStack } from '../runtime'
import { type AwsServicesInput, awsServicesStack } from '../services'

const ACCOUNT = '123456789012'
const platform = awsNetworkOutputs({
	VpcId: 'vpc-0123456789abcdef9',
	VpcCidr: '10.81.0.0/16',
	TaskSubnetIds: 'subnet-0123456789abcdef4,subnet-0123456789abcdef5',
	TaskSubnetCidrs: '10.81.0.0/20,10.81.16.0/20',
	BalancerSubnetIds: 'subnet-0123456789abcdef6,subnet-0123456789abcdef7',
	BalancerSubnetCidrs: '10.81.240.0/24,10.81.241.0/24',
})
const runtimeInput: AwsRuntimeInput = {
	accountId: ACCOUNT,
	region: 'eu-central-1',
	platform,
	balancers: { platformBalancerGroupId: 'sg-0123456789abcdef9' },
	logRetentionDays: 30,
	bucketVersioning: 'off',
	noncurrentVersionDays: 7,
	auditBucket: false,
}
const accessInput: AwsAccessInput = {
	accountId: ACCOUNT,
	region: 'eu-central-1',
	appsListenerArn: `arn:aws:elasticloadbalancing:eu-central-1:${ACCOUNT}:listener/app/fabrika-apps/0123456789abcdef/fedcba9876543210`,
	vpcId: 'vpc-0123456789abcdef0',
	taskSubnetIds: ['subnet-0123456789abcdef0', 'subnet-0123456789abcdef1'],
	installationHosts: ['iam.example.com', 'control.example.com', 'operations.example.com', 'apps.example.com'],
	platformNamespaceArn: `arn:aws:servicediscovery:eu-central-1:${ACCOUNT}:namespace/ns-0123456789abcdef`,
}
const servicesInput: AwsServicesInput = {
	accountId: ACCOUNT,
	region: 'eu-central-1',
	platform,
	runtime: awsRuntimeOutputs({
		NamespaceArn: accessInput.platformNamespaceArn,
		IamGroupId: 'sg-0123456789abcdef1',
		ControlGroupId: 'sg-0123456789abcdef2',
		OperationsGroupId: 'sg-0123456789abcdef3',
		ProxyGroupId: 'sg-0123456789abcdef4',
		SetupGroupId: 'sg-0123456789abcdef5',
	}),
	database: awsDatabaseOutputs({
		DatabaseHost: 'fabrika-database-abcdefgh.c1a2b3c4d5e6.eu-central-1.rds.amazonaws.com',
		DatabasePort: '5432',
		DatabaseClientGroupId: 'sg-0123456789abcdef6',
	}),
	balancers: {
		platformProxyTargetGroupArn: `arn:aws:elasticloadbalancing:eu-central-1:${ACCOUNT}:targetgroup/fabrika-platform-proxy/0123456789abcdef`,
	},
	images: { services: `sha256:${'a'.repeat(64)}`, proxy: `sha256:${'b'.repeat(64)}` },
	variables: { iam: ['ISSUER'], control: ['FABRIKA_AWS_REGION'], operations: ['OPERATIONS_SYNC_KEY'], proxy: ['FABRIKA_IAM_KEY'] },
	tasks: 1,
}

type Resources = Record<string, { Type: string; Properties: Record<string, unknown> }>
const resourcesOf = (template: unknown): Resources => JSON.parse(JSON.stringify(template)).Resources
const SEND = {
	Effect: 'Allow',
	Action: ['ses:SendEmail'],
	Resource: [`arn:aws:ses:*:${ACCOUNT}:identity/example.com`, `arn:aws:ses:*:${ACCOUNT}:configuration-set/*`],
}

describe("the installation's SES grant", () => {
	test('names one identity of this account, a lower-case domain or address alone', () => {
		expect(awsSesSendStatement(ACCOUNT, 'example.com')).toEqual(SEND)
		for (const identity of ['example.com', 'mail.example.co.uk', 'noreply@example.com']) expect(isAwsSesIdentity(identity)).toBe(true)
		for (const identity of ['*', 'example', 'Example.com', 'a@b@example.com', 'example.com/*', '*.example.com', 'none']) {
			expect(isAwsSesIdentity(identity)).toBe(false)
		}
		expect(() => awsSesSendStatement(ACCOUNT, '*')).toThrow('aws: the SES identity is not a lower-case domain or address')
	})

	test("without an identity IAM's role is there with no mail policy, its task still names it, and Control has no mail policy", () => {
		// The role outlives the grant: removing the identity never leaves IAM's task definition naming a role that is gone.
		const role = resourcesOf(awsRuntimeStack(runtimeInput).template)['IamTaskRole']
		expect(role?.Properties['RoleName']).toBe(AWS_IAM_TASK_ROLE)
		expect(JSON.stringify(role?.Properties['Policies'])).not.toContain('"mail"')
		expect(resourcesOf(awsAccessStack(accessInput, 30).template)['ControlMailPolicy']).toBeUndefined()
		const iam = resourcesOf(awsServicesStack(servicesInput).template)['IamTaskDefinition']
		expect(iam?.Properties['TaskRoleArn']).toBe(`arn:aws:iam::${ACCOUNT}:role/fabrika/platform/${AWS_IAM_TASK_ROLE}`)
	})

	test("with one, IAM's own role and a policy on Control's role send as it, and nothing else", () => {
		const role = resourcesOf(awsRuntimeStack({ ...runtimeInput, sesIdentity: 'example.com' }).template)['IamTaskRole']
		expect(role?.Properties).toMatchObject({
			RoleName: AWS_IAM_TASK_ROLE,
			Path: '/fabrika/platform/',
			Policies: [{ PolicyName: 'audit-export' }, { PolicyName: 'mail', PolicyDocument: { Version: '2012-10-17', Statement: [SEND] } }],
		})
		expect(JSON.stringify(role?.Properties['AssumeRolePolicyDocument'])).toContain('ecs-tasks.amazonaws.com')
		expect(role?.Properties['PermissionsBoundary']).toBeDefined()

		const policy = resourcesOf(awsAccessStack({ ...accessInput, sesIdentity: 'example.com' }, 30).template)['ControlMailPolicy']
		expect(policy?.Properties).toEqual({
			ManagedPolicyName: AWS_CONTROL_MAIL_POLICY,
			Path: '/fabrika/platform/',
			Roles: [{ Ref: 'ControlRole' }],
			PolicyDocument: { Version: '2012-10-17', Statement: [SEND] },
		})
	})
})

describe('the SES identity as an installation choice', () => {
	const COMMIT = 'a'.repeat(40)
	const BASE_IMAGE = `docker.io/oven/bun@sha256:${'b'.repeat(64)}`
	const certificate = (n: number) => `arn:aws:acm:eu-central-1:${ACCOUNT}:certificate/00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
	const SETTLED = { iam: certificate(1), control: certificate(2), operations: certificate(3), apps: certificate(4) }
	const ARGV = [
		`--account-id=${ACCOUNT}`,
		'--region=eu-central-1',
		`--commit=${COMMIT}`,
		`--base-image=${BASE_IMAGE}`,
		'--cloudtrail=off',
		'--environment=production',
		'--iam-host=iam.example.com',
		'--control-host=control.example.com',
		'--operations-host=operations.example.com',
		'--apps-host=apps.example.com',
	]
	const SES_TASK_ROLE = { FABRIKA_EMAIL_SES_REGION: 'eu-west-1', FABRIKA_EMAIL_SES_CREDENTIALS: 'task-role' }
	const mail = ['--email-provider=ses', '--email-from=Fabrika <No-Reply@Mail.Example.com>']

	test('an install on SES with the task role grants the sender domain unless it names another identity', () => {
		const install = parseAwsInstallArgs([...ARGV, ...mail], SES_TASK_ROLE)
		expect(awsInstallChoices(install, SETTLED).plan.sesIdentity).toBe('mail.example.com')
		const named = parseAwsInstallArgs([...ARGV, ...mail, '--ses-identity=example.com'], SES_TASK_ROLE)
		expect(awsInstallChoices(named, SETTLED).plan.sesIdentity).toBe('example.com')
		const none = parseAwsInstallArgs([...ARGV, ...mail, '--ses-identity=none'], SES_TASK_ROLE)
		expect(awsInstallChoices(none, SETTLED).plan.sesIdentity).toBeUndefined()
	})

	test('an install without SES, or with keys, grants none unless named', () => {
		expect(awsInstallChoices(parseAwsInstallArgs(ARGV, {}), SETTLED).plan.sesIdentity).toBeUndefined()
		const keys = {
			FABRIKA_EMAIL_SES_REGION: 'eu-west-1',
			FABRIKA_EMAIL_SES_CREDENTIALS: 'keys',
			FABRIKA_EMAIL_SES_ACCESS_KEY_ID: 'AKIAIOSFODNN7EXAMPLE',
			FABRIKA_EMAIL_SES_SECRET_ACCESS_KEY: 'not-a-real-secret',
		}
		expect(awsInstallChoices(parseAwsInstallArgs([...ARGV, ...mail], keys), SETTLED).plan.sesIdentity).toBeUndefined()
		const fromVariable = parseAwsInstallArgs(ARGV, { FABRIKA_AWS_SES_IDENTITY: 'Example.com' })
		expect(awsInstallChoices(fromVariable, SETTLED).plan.sesIdentity).toBe('example.com')
	})

	test('a value of another form is refused by its flag, never quoting it', () => {
		expect(() => parseAwsInstallArgs([...ARGV, '--ses-identity=*.example.com'], {})).toThrow(
			'--ses-identity is not an SES identity (a domain or an address), or none',
		)
		expect(() => parseAwsInstallArgs([...ARGV, '--ses-identity=*.example.com'], {})).not.toThrow('*.example.com')
	})

	test('an upgrade keeps the recorded identity, names a change, and removes it with none', () => {
		const held = awsInstallChoices(parseAwsInstallArgs([...ARGV, ...mail], SES_TASK_ROLE), SETTLED)
		const recorded = parseAwsInstallationRecord(encodeAwsInstallationRecord(held))
		expect(recorded).toEqual(held)
		const fromRecord = (extra: readonly string[]) => {
			const argv = [`--account-id=${ACCOUNT}`, '--region=eu-central-1', `--commit=${COMMIT}`, `--base-image=${BASE_IMAGE}`, ...extra]
			const options = parseAwsUpgradeArgs(argv, {})
			return awsChoicesFrom(options, options.named, recorded)
		}

		expect(fromRecord([]).plan.sesIdentity).toBe('mail.example.com')
		const changed = fromRecord(['--ses-identity=example.com'])
		expect(awsChoiceChanges(recorded, changed)).toEqual({ refused: [], named: ['the SES identity from mail.example.com to example.com'] })
		const removed = fromRecord(['--ses-identity=none'])
		expect(removed.plan.sesIdentity).toBeUndefined()
		expect(awsChoiceChanges(recorded, removed).named).toEqual(['the SES identity from mail.example.com to none'])
	})

	test('a record an earlier release wrote, with no identity, reads as none and stays valid', () => {
		const held = awsInstallChoices(parseAwsInstallArgs(ARGV, {}), SETTLED)
		const text = encodeAwsInstallationRecord(held)
		expect(text).not.toContain('sesIdentity')
		expect(parseAwsInstallationRecord(text).plan.sesIdentity).toBeUndefined()
	})
})
