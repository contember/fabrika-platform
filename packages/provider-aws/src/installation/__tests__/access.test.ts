// The installation's access: the boundary covers every grant of the roles Control's stacks create (rendered here from
// the real stacks), Control's role can create no role without it and lift or widen it never, reaches nothing of the
// platform's own, writes a tag only as it creates the resource, and grants on `*` only the actions that take no
// resource; every policy fits IAM's bound.

import type { JsonValue } from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import { awsAppsPermissionsBoundary, awsEnvironmentStack } from '../../environment-stack'
import { awsNamespaceStack } from '../../namespace'
import {
	AWS_ACCESS_STACK,
	AWS_APPS_CLUSTER,
	AWS_MAX_MANAGED_POLICY,
	AWS_PLATFORM_CLUSTER,
	AWS_PLATFORM_FAMILY_PREFIX,
	AWS_PLATFORM_NAMESPACE,
	awsAccessEnvironment,
	type AwsAccessInput,
	awsAccessStack,
	awsAppsBoundaryStatements,
	awsControlPolicies,
	awsSourcesBucket,
	checkAwsAccessInput,
} from '../access'
import { awsBalancersStack } from '../balancers'
import { AWS_DEFAULT_PLATFORM_VPC_CIDR, awsNetworkLayout, awsNetworkOutputs, awsNetworkStack } from '../network'
import { awsRuntimeStack } from '../runtime'
import { AWS_TASK_RUNNER_SOURCE } from '../task-runner'

const certificate = (n: number) => `arn:aws:acm:eu-central-1:123456789012:certificate/00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
/** A network's outputs over `prefix.0.0/16`, its subnet ids numbered from `first`. */
const outputsOf = (prefix: string, first: number) => {
	const subnet = (n: number) => `subnet-0123456789abcde${(first + n).toString(16)}`
	return awsNetworkOutputs({
		VpcId: `vpc-0123456789abcdef${first}`,
		VpcCidr: `${prefix}.0.0/16`,
		TaskSubnetIds: [subnet(0), subnet(1)].join(','),
		TaskSubnetCidrs: `${prefix}.0.0/20,${prefix}.16.0/20`,
		BalancerSubnetIds: [subnet(2), subnet(3)].join(','),
		BalancerSubnetCidrs: `${prefix}.240.0/24,${prefix}.241.0/24`,
	})
}

const LISTENER = 'arn:aws:elasticloadbalancing:eu-central-1:123456789012:listener/app/fabrika-apps/0123456789abcdef/fedcba9876543210'
const BROKER = 'arn:aws:lambda:eu-central-1:123456789012:function:fabrika-certificate-broker'
const RUNNER = 'arn:aws:lambda:eu-central-1:123456789012:function:fabrika-task-runner'
const NAMESPACE = 'arn:aws:servicediscovery:eu-central-1:123456789012:namespace/ns-0123456789abcdef'
const HOSTS = ['iam.example.com', 'control.example.com', 'operations.example.com', 'apps.example.com']
const input: AwsAccessInput = {
	accountId: '123456789012',
	region: 'eu-central-1',
	appsListenerArn: LISTENER,
	vpcId: 'vpc-0123456789abcdef0',
	taskSubnetIds: ['subnet-0123456789abcdef0', 'subnet-0123456789abcdef1'],
	installationHosts: HOSTS,
	platformNamespaceArn: NAMESPACE,
}
const installation = { accountId: '123456789012', region: 'eu-central-1', cluster: AWS_APPS_CLUSTER, sourcesBucket: awsSourcesBucket('123456789012') }

interface Statement {
	readonly Effect: string
	/** Empty for a statement of `NotAction`. */
	readonly Action: readonly string[]
	readonly NotAction?: readonly string[]
	readonly Resource: readonly string[]
	readonly Condition?: Readonly<Record<string, Readonly<Record<string, string | readonly string[]>>>>
}

/** The statements as IAM reads them: one action and one resource list each. */
function statementsOf(statements: readonly JsonValue[]): readonly Statement[] {
	const parsed: readonly (Omit<Statement, 'Action'> & { readonly Action?: readonly string[] })[] = JSON.parse(JSON.stringify(statements))
	return parsed.map((statement) => ({ ...statement, Action: statement.Action ?? [] }))
}

/** Whether IAM's pattern `pattern` (`*` any run, `?` one character) matches `value`. */
function matches(pattern: string, value: string): boolean {
	const source = [...pattern].map((char) => (char === '*' ? '.*' : char === '?' ? '.' : char.replace(/[.\\+^$|()[\]{}]/g, '\\$&'))).join('')
	return new RegExp(`^${source}$`).test(value)
}

/** Every grant of the IAM roles in a rendered template: its role's inline policies, resolved where they are literals. */
function roleGrants(template: JsonValue): readonly Statement[] {
	const parsed = JSON.parse(JSON.stringify(template))
	const grants: Statement[] = []
	for (
		const resource of Object.values<{ Type: string; Properties: { Policies?: { PolicyDocument: { Statement: Statement[] } }[] } }>(parsed.Resources)
	) {
		if (resource.Type !== 'AWS::IAM::Role') continue
		for (const inline of resource.Properties.Policies ?? []) grants.push(...inline.PolicyDocument.Statement)
	}
	return grants
}

/** Every grant of the IAM roles in rendered templates, with the ARN of the role it is on (its path and its name). */
function namedRoleGrants(templates: readonly JsonValue[]): readonly { readonly roleArn: string; readonly grant: Statement }[] {
	const named: { roleArn: string; grant: Statement }[] = []
	for (const template of templates) {
		const parsed = JSON.parse(JSON.stringify(template))
		for (
			const resource of Object.values<{
				Type: string
				Properties: { RoleName?: string; Path?: string; Policies?: { PolicyDocument: { Statement: Statement[] } }[] }
			}>(parsed.Resources)
		) {
			if (resource.Type !== 'AWS::IAM::Role') continue
			const roleArn = `arn:aws:iam::123456789012:role${resource.Properties.Path ?? '/'}${resource.Properties.RoleName ?? ''}`
			for (const inline of resource.Properties.Policies ?? []) {
				for (const grant of inline.PolicyDocument.Statement) named.push({ roleArn, grant: { ...grant, Action: [grant.Action].flat() } })
			}
		}
	}
	return named
}

/** Every IAM role of rendered templates: its ARN with its path, and as IAM names a role that does not exist yet. */
function roleArnsOf(templates: readonly JsonValue[]): readonly { readonly pathed: string; readonly pathless: string }[] {
	const arns: { pathed: string; pathless: string }[] = []
	for (const template of templates) {
		const parsed = JSON.parse(JSON.stringify(template))
		for (const resource of Object.values<{ Type: string; Properties: { RoleName?: string; Path?: string } }>(parsed.Resources)) {
			if (resource.Type !== 'AWS::IAM::Role') continue
			const name = resource.Properties.RoleName ?? ''
			arns.push({
				pathed: `arn:aws:iam::123456789012:role${resource.Properties.Path ?? '/'}${name}`,
				pathless: `arn:aws:iam::123456789012:role/${name}`,
			})
		}
	}
	return arns
}

/** The platform services' stack, as an installation renders it. */
function runtimeStack() {
	return awsRuntimeStack({
		accountId: '123456789012',
		region: 'eu-central-1',
		platform: outputsOf('10.81', 4),
		balancers: { platformBalancerGroupId: 'sg-0123456789abcdef9' },
		logRetentionDays: 30,
		bucketVersioning: 'off',
		noncurrentVersionDays: 7,
		auditBucket: false,
	})
}

const control = awsControlPolicies(input).flatMap((managed) => statementsOf(managed.statements))
const allows = control.filter((statement) => statement.Effect === 'Allow')

describe("the installation's access", () => {
	test("the boundary covers every action, on its resource, that an environment's and a namespace proxy's roles are granted", () => {
		const boundary = statementsOf(awsAppsBoundaryStatements(input))
		const environment = awsEnvironmentStack('notes', 'prod', installation, { vpcId: input.vpcId }, { securityGroupId: 'sg-0123456789abcdef1' }, 30)
		const namespace = awsNamespaceStack({ id: 'shared', env: 'prod' }, installation, { vpcId: input.vpcId }, {
			securityGroupId: 'sg-0123456789abcdef1',
			vpcCidr: '10.80.0.0/16',
			listenerArn: LISTENER,
			installationHosts: ['iam.example.com'],
			balancerSubnetCidrs: ['10.80.240.0/24', '10.80.241.0/24'],
		}, 30)
		const grants = [...roleGrants(environment.template), ...roleGrants(namespace.template)]
		expect(grants.length).toBeGreaterThan(0)
		for (const grant of grants) {
			for (const action of grant.Action) {
				for (const resource of grant.Resource) {
					const covered = boundary.some((statement) =>
						statement.Action.includes(action) && statement.Resource.some((pattern) => matches(pattern, resource))
					)
					expect({ action, resource, covered }).toEqual({ action, resource, covered: true })
				}
			}
		}
	})

	test('every role Control creates, and every policy it writes on one, carries the boundary; no managed policy reaches one', () => {
		const roleWrites = allows.filter((statement) => statement.Action.some((action) => action === 'iam:CreateRole' || action === 'iam:PutRolePolicy'))
		expect(roleWrites.length).toBeGreaterThan(0)
		for (const statement of roleWrites) {
			expect(statement.Condition).toEqual({ StringEquals: { 'iam:PermissionsBoundary': awsAppsPermissionsBoundary(input.accountId) } })
		}
		for (const action of ['iam:AttachRolePolicy', 'iam:PutRolePermissionsBoundary', 'iam:DeleteRolePermissionsBoundary', 'iam:CreatePolicyVersion']) {
			expect(allows.some((statement) => statement.Action.includes(action))).toBe(false)
		}
		const denies = control.filter((statement) => statement.Effect === 'Deny')
		expect(denies.find((statement) => statement.Action.includes('iam:DeleteRolePermissionsBoundary'))?.Resource).toEqual(['*'])
		expect(denies.find((statement) => statement.Action.includes('iam:CreatePolicyVersion'))?.Resource).toEqual([
			'arn:aws:iam::123456789012:policy/fabrika/*',
		])
		expect(denies.find((statement) => statement.Action.includes('iam:*'))?.Resource).toEqual(['arn:aws:iam::123456789012:role/fabrika/platform/*'])
	})

	test("no grant reaches the platform's own: its roles, stacks, cluster, parameters or balancer", () => {
		for (const statement of allows) {
			for (const resource of statement.Resource) {
				expect(resource).not.toContain('fabrika/platform')
				expect(resource).not.toContain('fabrika-platform')
				expect(resource).not.toContain(`/${AWS_PLATFORM_CLUSTER}/`)
				if (resource.includes(':listener/') || resource.includes(':listener-rule/')) {
					expect([LISTENER, `${LISTENER.replace(':listener/', ':listener-rule/')}/*`]).toContain(resource)
				}
			}
		}
	})

	test("a service Control creates or updates runs in the applications' task subnets alone", () => {
		const subnets = { 'ecs:subnet': ['subnet-0123456789abcdef0', 'subnet-0123456789abcdef1'] }
		expect(allows.find((statement) => statement.Action.includes('ecs:CreateService'))?.Condition).toEqual({
			'ForAllValues:StringEquals': subnets,
			// Present on a create: a `ForAllValues` test of no value at all would pass.
			Null: { 'ecs:subnet': 'false' },
		})
		expect(allows.find((statement) => statement.Action.includes('ecs:UpdateService'))?.Condition).toEqual({ 'ForAllValues:StringEquals': subnets })
		expect(() => checkAwsAccessInput({ ...input, taskSubnetIds: [] })).toThrow('task subnets')
		expect(() => checkAwsAccessInput({ ...input, taskSubnetIds: ['subnet-X'] })).toThrow('task subnets')
	})

	test("the platform's task definitions are never registered into, or named by a service of Control's", () => {
		const platform = 'arn:aws:ecs:eu-central-1:123456789012:task-definition/fabrika_platform_*'
		const denies = control.filter((statement) => statement.Effect === 'Deny')
		expect(denies.find((statement) => statement.Action.includes('ecs:RegisterTaskDefinition'))).toMatchObject({
			Action: ['ecs:RegisterTaskDefinition'],
			Resource: [platform],
		})
		expect(denies.find((statement) => statement.Action.includes('ecs:CreateService'))).toMatchObject({
			Action: ['ecs:CreateService', 'ecs:UpdateService'],
			Resource: ['*'],
			// By its ARN or by its family, whichever the request names.
			Condition: { StringLike: { 'ecs:task-definition': [platform, 'fabrika_platform_*'] } },
		})
		// No application or namespace family falls under the prefix: an application's has one `_`, a namespace's starts `ns_`.
		for (const family of ['notes_prod', 'notes_prod-init', 'ns_shared_prod_proxy', 'fabrika_prod']) {
			expect(matches(`${AWS_PLATFORM_FAMILY_PREFIX}*`, family)).toBe(false)
		}
		expect(matches('fabrika_platform_*', 'fabrika_platform_iam')).toBe(true)
	})

	test("no stack of the platform's tags a resource with a key Control's grants read", () => {
		const stacks = [
			awsNetworkStack(awsNetworkLayout(), 'apps'),
			awsNetworkStack(awsNetworkLayout(AWS_DEFAULT_PLATFORM_VPC_CIDR), 'platform'),
			awsAccessStack(input, 30),
			// Its target group and groups above all: a tag-scoped grant on either would reach the platform's.
			awsBalancersStack({
				apps: outputsOf('10.80', 0),
				platform: outputsOf('10.81', 4),
				hosts: { iam: 'iam.example.com', control: 'control.example.com', operations: 'operations.example.com' },
				certificates: { iam: certificate(1), control: certificate(2), operations: certificate(3) },
				appsDefault: { host: 'apps.example.com', certificate: certificate(4) },
				platformBalancer: 'own',
			}),
			// The platform services' groups, roles and namespace.
			runtimeStack(),
		]
		for (const stack of stacks) {
			const keys = new Set(Object.keys(stack.tags))
			const resources = Object.values<{ Properties?: { Tags?: readonly { Key: string }[] } }>(JSON.parse(JSON.stringify(stack.template)).Resources)
			for (const resource of resources) for (const tag of resource.Properties?.Tags ?? []) keys.add(tag.Key)
			expect([...keys].filter((key) => key === 'fabrika:env' || key === 'fabrika:namespace')).toEqual([])
		}
	})

	test('Control attaches no certificate to a listener: only the broker does, which Control may invoke and nothing more', () => {
		for (const action of ['elasticloadbalancing:AddListenerCertificates', 'elasticloadbalancing:RemoveListenerCertificates']) {
			expect(allows.some((statement) => statement.Action.includes(action))).toBe(false)
			expect(control.find((statement) => statement.Effect === 'Deny' && statement.Action.includes(action))?.Resource).toEqual(['*'])
		}
		// The broker and the task runner are the only functions Control reaches, and it may only invoke them.
		const invoke = allows.filter((statement) => statement.Action.some((action) => action.startsWith('lambda:')))
		expect(invoke.map((statement) => [statement.Action, statement.Resource])).toEqual([
			[['lambda:InvokeFunction'], [RUNNER]],
			[['lambda:InvokeFunction'], [BROKER]],
		])
		const notActions = control.filter((statement) => statement.NotAction !== undefined)
		expect(notActions.map((statement) => [statement.Effect, statement.NotAction, statement.Resource])).toEqual([
			['Deny', ['lambda:InvokeFunction'], [BROKER]],
			['Deny', ['lambda:InvokeFunction'], [RUNNER]],
		])
	})

	test("no service of Control's joins the platform's Service Connect namespace, named by its ARN or its name", () => {
		const denies = control.filter((statement) => statement.Effect === 'Deny')
		expect(denies.find((statement) => JSON.stringify(statement.Condition ?? {}).includes('ecs:namespace'))).toMatchObject({
			Action: ['ecs:CreateService', 'ecs:UpdateService'],
			Resource: ['*'],
			Condition: { StringLike: { 'ecs:namespace': [NAMESPACE, AWS_PLATFORM_NAMESPACE] } },
		})
		expect(() => checkAwsAccessInput({ ...input, platformNamespaceArn: 'fabrika-platform' })).toThrow("platform's namespace")
		expect(() => checkAwsAccessInput({ ...input, platformNamespaceArn: NAMESPACE.replace('123456789012', '210987654321') })).toThrow(
			"platform's namespace",
		)
	})

	test("Control's run logs: its own bucket alone, the platform's other buckets out of reach", () => {
		const s3 = allows.filter((statement) => statement.Action.some((action) => action.startsWith('s3:')))
		expect(s3.flatMap((statement) => statement.Resource)).toEqual([
			`arn:aws:s3:::${awsSourcesBucket('123456789012')}/sources/*`,
			'arn:aws:s3:::fabrika-run-logs-123456789012/*',
			'arn:aws:s3:::fabrika-run-logs-123456789012',
		])
		// Each held to this account's buckets: a bucket's name is global.
		for (const statement of s3) expect(statement.Condition).toEqual({ StringEquals: { 's3:ResourceAccount': '123456789012' } })
		const bucket = JSON.parse(JSON.stringify(awsAccessStack(input, 30).template)).Resources.SourcesBucket
		expect(bucket).toMatchObject({ DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain' })
	})

	test('Control starts no task itself: the task runner does, which Control may invoke and nothing more', () => {
		for (const action of ['ecs:RunTask', 'ecs:StartTask']) {
			expect(allows.some((statement) => statement.Action.includes(action))).toBe(false)
			expect(control.find((statement) => statement.Effect === 'Deny' && statement.Action.includes(action))?.Resource).toEqual(['*'])
		}
		const resources = JSON.parse(JSON.stringify(awsAccessStack(input, 30).template)).Resources
		expect(resources.TaskRunner.Properties).toMatchObject({
			FunctionName: 'fabrika-task-runner',
			Handler: 'index.handler',
			// The applications' cluster and task subnets: the runner's own, never a request's.
			Environment: { Variables: { CLUSTER: AWS_APPS_CLUSTER, SUBNETS: input.taskSubnetIds.join(',') } },
		})
		expect(resources.TaskRunner.Properties.Code.ZipFile).toBe(AWS_TASK_RUNNER_SOURCE)
		expect(AWS_TASK_RUNNER_SOURCE.length).toBeLessThanOrEqual(4096)
		// The source's own platform prefix is the one the policies deny.
		expect(AWS_TASK_RUNNER_SOURCE).toContain(`const PLATFORM = '${AWS_PLATFORM_FAMILY_PREFIX}'`)
		expect(resources.TaskRunnerRole.Properties.Path).toBe('/fabrika/platform/')
		const grants = statementsOf(resources.TaskRunnerRole.Properties.Policies[0].PolicyDocument.Statement)
		expect(grants.map((statement) => [statement.Effect, statement.Action, statement.Resource, statement.Condition])).toEqual([
			[
				'Allow',
				['ecs:RunTask'],
				['arn:aws:ecs:eu-central-1:123456789012:task-definition/*'],
				{ ArnEquals: { 'ecs:cluster': `arn:aws:ecs:eu-central-1:123456789012:cluster/${AWS_APPS_CLUSTER}` } },
			],
			['Deny', ['ecs:RunTask'], ['arn:aws:ecs:eu-central-1:123456789012:task-definition/fabrika_platform_*'], undefined],
			[
				'Allow',
				['iam:PassRole'],
				['arn:aws:iam::123456789012:role/fabrika/apps/*', 'arn:aws:iam::123456789012:role/fabrika/namespaces/*'],
				{ StringEquals: { 'iam:PassedToService': 'ecs-tasks.amazonaws.com' } },
			],
			[
				'Allow',
				['logs:CreateLogStream', 'logs:PutLogEvents'],
				['arn:aws:logs:eu-central-1:123456789012:log-group:/aws/lambda/fabrika-task-runner:*'],
				undefined,
			],
		])
	})

	test("the broker: the applications' listener's certificates and the certificates' names alone, configured with the installation's hosts", () => {
		const resources = JSON.parse(JSON.stringify(awsAccessStack(input, 30).template)).Resources
		expect(resources.CertificateBroker.Properties).toMatchObject({
			FunctionName: 'fabrika-certificate-broker',
			Handler: 'index.handler',
			Environment: { Variables: { LISTENER_ARN: LISTENER, RESERVED_HOSTS: HOSTS.join(',') } },
		})
		expect(resources.CertificateBroker.Properties.Code.ZipFile.length).toBeLessThanOrEqual(4096)
		expect(resources.CertificateBrokerRole.Properties.Path).toBe('/fabrika/platform/')
		const grants = statementsOf(resources.CertificateBrokerRole.Properties.Policies[0].PolicyDocument.Statement)
		expect(grants.map((statement) => [statement.Action, statement.Resource])).toEqual([
			[['elasticloadbalancing:AddListenerCertificates', 'elasticloadbalancing:RemoveListenerCertificates'], [LISTENER]],
			[['acm:DescribeCertificate'], ['arn:aws:acm:eu-central-1:123456789012:certificate/*']],
			[['logs:CreateLogStream', 'logs:PutLogEvents'], ['arn:aws:logs:eu-central-1:123456789012:log-group:/aws/lambda/fabrika-certificate-broker:*']],
		])
		expect(() => checkAwsAccessInput({ ...input, installationHosts: [] })).toThrow("installation's own hosts")
		expect(() => checkAwsAccessInput({ ...input, installationHosts: ['IAM.example.com'] })).toThrow("installation's own hosts")
	})

	test('a tag is written only in the call that creates its resource, and never by ACM', () => {
		const tagWrites: Record<string, string> = {
			'ecs:TagResource': 'ecs:CreateAction',
			'ec2:CreateTags': 'ec2:CreateAction',
			'elasticloadbalancing:AddTags': 'elasticloadbalancing:CreateAction',
		}
		for (const [action, key] of Object.entries(tagWrites)) {
			const statements = allows.filter((statement) => statement.Action.includes(action))
			expect(statements.length).toBeGreaterThan(0)
			for (const statement of statements) expect(Object.keys(statement.Condition?.['StringEquals'] ?? {})).toEqual([key])
		}
		for (const action of ['acm:AddTagsToCertificate', 'elasticloadbalancing:RemoveTags', 'secretsmanager:TagResource']) {
			expect(allows.some((statement) => statement.Action.includes(action))).toBe(false)
		}
	})

	test("Cloud Map's tag write is held to a namespace stack's create through CloudFormation, never Control's own call", () => {
		// Cloud Map authorizes a create's tags as `TagResource`; a standalone tag write would let Control tag another
		// namespace into the ones it reaches by the tag.
		expect(allows.filter((statement) => statement.Action.includes('servicediscovery:TagResource'))).toEqual([{
			Effect: 'Allow',
			Action: ['servicediscovery:TagResource'],
			Resource: ['*'],
			Condition: {
				Null: { 'aws:RequestTag/fabrika:namespace': 'false' },
				'ForAnyValue:StringEquals': { 'aws:CalledVia': ['cloudformation.amazonaws.com'] },
			},
		}])
	})

	test("no existing resource is adopted into a stack of Control's, whatever else is granted", () => {
		// The Cloud Map tag grant above is safe only while a stack tags what it created alone.
		const adopting = [
			'cloudformation:CreateChangeSet',
			'cloudformation:ExecuteChangeSet',
			'cloudformation:CreateStackRefactor',
			'cloudformation:ExecuteStackRefactor',
			'cloudcontrol:*',
		]
		expect(control.filter((statement) => statement.Effect === 'Deny' && statement.Action.includes('cloudcontrol:*'))).toEqual([{
			Effect: 'Deny',
			Action: adopting,
			Resource: ['*'],
		}])
		for (const statement of allows) {
			for (const action of statement.Action) {
				expect(action.startsWith('cloudcontrol:') || action.includes('ChangeSet') || action.includes('StackRefactor') ? action : '').toBe('')
			}
		}
	})

	test("a stack's role is read by its bare name through CloudFormation alone, never written or deleted by it", () => {
		const bare = ['_task', '_execution', '_build'].map((suffix) => `arn:aws:iam::123456789012:role/*${suffix}`)
		const reads = ['iam:GetRole', 'iam:GetRolePolicy', 'iam:ListRolePolicies', 'iam:ListAttachedRolePolicies']
		expect(allows.filter((statement) => statement.Resource.some((resource) => bare.includes(resource)))).toEqual([{
			Effect: 'Allow',
			Action: reads,
			Resource: bare,
			Condition: { 'ForAnyValue:StringEquals': { 'aws:CalledVia': ['cloudformation.amazonaws.com'] } },
		}])
		// Every role an environment's or a namespace's stack creates, as IAM checks it before the create (no path) and after.
		const environment = awsEnvironmentStack('notes', 'prod', installation, { vpcId: input.vpcId }, { securityGroupId: 'sg-0123456789abcdef1' }, 30)
		const namespace = awsNamespaceStack({ id: 'shared', env: 'prod' }, installation, { vpcId: input.vpcId }, {
			securityGroupId: 'sg-0123456789abcdef1',
			vpcCidr: '10.80.0.0/16',
			listenerArn: LISTENER,
			installationHosts: ['iam.example.com'],
			balancerSubnetCidrs: ['10.80.240.0/24', '10.80.241.0/24'],
		}, 30)
		const created = roleArnsOf([environment.template, namespace.template])
		expect(created.length).toBe(6)
		for (const { pathed, pathless } of created) {
			expect({ pathless, read: bare.some((pattern) => matches(pattern, pathless)) }).toEqual({ pathless, read: true })
			const roles = ['arn:aws:iam::123456789012:role/fabrika/apps/*', 'arn:aws:iam::123456789012:role/fabrika/namespaces/*']
			expect({ pathed, written: roles.some((pattern) => matches(pattern, pathed)) }).toEqual({ pathed, written: true })
		}
		// None of the platform's roles answers to a bare-name pattern, with its path or without it.
		const platform = roleArnsOf([awsAccessStack(input, 30).template, runtimeStack().template])
		expect(platform.length).toBeGreaterThan(3)
		for (const { pathed, pathless } of platform) {
			expect({ pathed, matched: bare.some((pattern) => matches(pattern, pathed) || matches(pattern, pathless)) }).toEqual({ pathed, matched: false })
		}
		// No write, delete or pass of a role reaches a bare name: a rollback deletes by name, and such a name may be another's.
		for (const statement of allows) {
			if (!statement.Resource.some((resource) => bare.includes(resource))) continue
			for (const action of statement.Action) expect(reads).toContain(action)
		}
	})

	test("CloudFormation's reads back after a create are granted: the repository's policy, the target group's health, the log group's policies", () => {
		const granted = (action: string, resource: string) =>
			allows.some((statement) => statement.Action.includes(action) && statement.Resource.some((pattern) => matches(pattern, resource)))
		expect(granted('ecr:GetRepositoryPolicy', 'arn:aws:ecr:eu-central-1:123456789012:repository/fabrika/namespaces/shared/prod/proxy')).toBe(true)
		expect(granted('elasticloadbalancing:DescribeTargetHealth', 'arn:aws:elasticloadbalancing:eu-central-1:123456789012:targetgroup/x/0')).toBe(true)
		expect(granted('logs:GetDataProtectionPolicy', 'arn:aws:logs:eu-central-1:123456789012:log-group:/fabrika/namespaces/shared/prod/proxy')).toBe(true)
		expect(granted('iam:ListAttachedRolePolicies', 'arn:aws:iam::123456789012:role/fabrika/apps/notes_prod_task')).toBe(true)
		expect(granted('iam:GetPolicy', awsAppsPermissionsBoundary(input.accountId))).toBe(true)
		// The repository's policy is read, never written.
		expect(allows.some((statement) => statement.Action.includes('ecr:SetRepositoryPolicy'))).toBe(false)
	})

	test("a rollout's reads are granted on the service as well as on its deployment or revision, in the applications' cluster alone", () => {
		const granted = (action: string, resource: string) =>
			allows.some((statement) => statement.Action.includes(action) && statement.Resource.some((pattern) => matches(pattern, resource)))
		const at = `arn:aws:ecs:eu-central-1:123456789012`
		const reads: readonly (readonly [string, string])[] = [
			['ecs:DescribeServiceDeployments', 'service-deployment'],
			['ecs:DescribeServiceRevisions', 'service-revision'],
		]
		for (const [action, kind] of reads) {
			// IAM requires both resource types: a live rollout read was refused on the service's ARN (2026-12-03).
			expect(granted(action, `${at}:service/${AWS_APPS_CLUSTER}/ns_shared_prod_proxy`), action).toBe(true)
			expect(granted(action, `${at}:${kind}/${AWS_APPS_CLUSTER}/ns_shared_prod_proxy/abc`), action).toBe(true)
			expect(granted(action, `${at}:service/fabrika-platform/fabrika-platform-control`), action).toBe(false)
		}
		// A call's deployment ECS named none of is found in the service's list of them.
		expect(granted('ecs:ListServiceDeployments', `${at}:service/${AWS_APPS_CLUSTER}/ns_shared_prod_proxy`)).toBe(true)
		expect(granted('ecs:ListServiceDeployments', `${at}:service/fabrika-platform/fabrika-platform-control`)).toBe(false)
	})

	test("an application's secret: Control creates it and writes versions, never reads a value, shares one or copies it out", () => {
		const appSecrets = 'arn:aws:secretsmanager:eu-central-1:123456789012:secret:fabrika/apps/*'
		const granted = allows.filter((statement) => statement.Action.some((action) => action.startsWith('secretsmanager:')))
		expect(granted).toEqual([{
			Effect: 'Allow',
			Action: [
				'secretsmanager:CreateSecret',
				'secretsmanager:DescribeSecret',
				'secretsmanager:PutSecretValue',
				'secretsmanager:ListSecretVersionIds',
				'secretsmanager:UpdateSecretVersionStage',
			],
			Resource: [appSecrets],
		}])
		const denies = control.filter((statement) => statement.Effect === 'Deny')
		const guard = denies.find((statement) => statement.Action.includes('secretsmanager:GetSecretValue'))
		expect(guard?.Resource).toEqual(['*'])
		for (const action of ['secretsmanager:BatchGetSecretValue', 'secretsmanager:PutResourcePolicy', 'secretsmanager:ReplicateSecretToRegion']) {
			expect(guard?.Action).toContain(action)
		}
		// The applications' ceiling lets an application environment's execution role alone read its secret; a namespace has none.
		const ceiling = statementsOf(awsAppsBoundaryStatements(input)).filter((statement) =>
			statement.Action.some((action) => action.startsWith('secretsmanager:'))
		)
		expect(ceiling).toEqual([{
			Effect: 'Allow',
			Action: ['secretsmanager:GetSecretValue'],
			Resource: [appSecrets],
			Condition: { ArnLike: { 'aws:PrincipalArn': ['arn:aws:iam::123456789012:role/fabrika/apps/*_execution'] } },
		}])
		// An execution role is passed to ECS tasks alone, never made a build's role, whose buildspec and log are Control's.
		const passes = denies.find((statement) => statement.Action.includes('iam:PassRole') && JSON.stringify(statement.Resource).includes('_execution'))
		expect(passes).toMatchObject({
			Resource: ['arn:aws:iam::123456789012:role/fabrika/apps/*_execution', 'arn:aws:iam::123456789012:role/fabrika/namespaces/*_execution'],
			Condition: { StringNotEquals: { 'iam:PassedToService': 'ecs-tasks.amazonaws.com' } },
		})
	})

	test('a value is read through the ceiling only by the role that needs it: an execution role its values, a build role its URL', () => {
		const boundary = statementsOf(awsAppsBoundaryStatements(input))
		const reads = boundary.filter((statement) =>
			statement.Action.includes('ssm:GetParameters') || statement.Action.includes('secretsmanager:GetSecretValue')
		)
		// Every read is held to a role by name; none is open to every role the boundary bounds.
		expect(reads.length).toBe(3)
		for (const statement of reads) expect(Object.keys(statement.Condition?.['ArnLike'] ?? {})).toEqual(['aws:PrincipalArn'])
		// Each role of a rendered stack that reads a value is one the condition names; its other roles are not.
		const environment = awsEnvironmentStack('notes', 'prod', installation, { vpcId: input.vpcId }, { securityGroupId: 'sg-0123456789abcdef1' }, 30)
		const namespace = awsNamespaceStack({ id: 'shared', env: 'prod' }, installation, { vpcId: input.vpcId }, {
			securityGroupId: 'sg-0123456789abcdef1',
			vpcCidr: '10.80.0.0/16',
			listenerArn: LISTENER,
			installationHosts: ['iam.example.com'],
			balancerSubnetCidrs: ['10.80.240.0/24', '10.80.241.0/24'],
		}, 30)
		const readable = (roleArn: string, action: string, resource: string): boolean =>
			reads.some((statement) => {
				const allowed = [statement.Condition?.['ArnLike']?.['aws:PrincipalArn'] ?? []].flat()
				return statement.Action.includes(action) && statement.Resource.some((pattern) => matches(pattern, resource))
					&& allowed.some((pattern) => matches(pattern, roleArn))
			})
		let checked = 0
		for (const { roleArn, grant } of namedRoleGrants([environment.template, namespace.template])) {
			for (const action of grant.Action.filter((candidate) => candidate === 'ssm:GetParameters' || candidate === 'secretsmanager:GetSecretValue')) {
				for (const resource of grant.Resource) {
					checked++
					expect({ roleArn, action, resource, readable: readable(roleArn, action, resource) }).toEqual({ roleArn, action, resource, readable: true })
				}
			}
		}
		expect(checked).toBeGreaterThan(3)
		// A task role and a build role read no value; a build role reads its URL and nothing under `env/`.
		const app = 'arn:aws:iam::123456789012:role/fabrika/apps/notes_prod'
		expect(
			readable(`${app}_task`, 'secretsmanager:GetSecretValue', 'arn:aws:secretsmanager:eu-central-1:123456789012:secret:fabrika/apps/notes/prod-AbC123'),
		)
			.toBe(false)
		expect(
			readable(
				`${app}_build`,
				'secretsmanager:GetSecretValue',
				'arn:aws:secretsmanager:eu-central-1:123456789012:secret:fabrika/apps/notes/prod-AbC123',
			),
		)
			.toBe(false)
		expect(
			readable(`${app}_build`, 'ssm:GetParameters', 'arn:aws:ssm:eu-central-1:123456789012:parameter/fabrika/apps/notes/prod/env/01900000.API_TOKEN'),
		)
			.toBe(false)
		expect(readable(`${app}_task`, 'ssm:GetParameters', 'arn:aws:ssm:eu-central-1:123456789012:parameter/fabrika/apps/notes/prod/builds/x/source-url'))
			.toBe(false)
	})

	test('a grant on `*` is an action that takes no resource, or one held by a condition', () => {
		const unscoped = new Set([
			'ecs:RegisterTaskDefinition',
			'ssm:DescribeParameters',
			'acm:RequestCertificate',
			'acm:DescribeCertificate',
			'elasticloadbalancing:DescribeRules',
			'elasticloadbalancing:DescribeListenerCertificates',
			'elasticloadbalancing:DescribeTargetGroups',
			'elasticloadbalancing:DescribeTargetGroupAttributes',
			'elasticloadbalancing:DescribeTargetHealth',
			'elasticloadbalancing:DescribeTags',
			'elasticloadbalancing:DescribeListeners',
			'elasticloadbalancing:DescribeLoadBalancers',
			'cloudformation:ListStacks',
			'logs:DescribeLogGroups',
			'logs:DescribeIndexPolicies',
			'logs:DescribeResourcePolicies',
			'ec2:DescribeSecurityGroups',
			'ec2:DescribeSecurityGroupRules',
			'ec2:DescribeVpcs',
			'servicediscovery:GetOperation',
		])
		for (const statement of allows.filter((candidate) => candidate.Resource.includes('*'))) {
			if (statement.Condition !== undefined) continue
			for (const action of statement.Action) expect(unscoped.has(action) ? action : `${action} on *`).toBe(action)
		}
	})

	test("services and security groups are created in the applications' cluster and the installation's VPC alone", () => {
		expect(allows.find((statement) => statement.Action.includes('ecs:CreateService'))?.Resource).toEqual([
			`arn:aws:ecs:eu-central-1:123456789012:service/${AWS_APPS_CLUSTER}/*`,
		])
		const groups = allows.filter((statement) => statement.Action.includes('ec2:CreateSecurityGroup')).flatMap((statement) => statement.Resource)
		expect(groups).toContain('arn:aws:ec2:eu-central-1:123456789012:vpc/vpc-0123456789abcdef0')
		expect(groups.some((resource) => resource.endsWith(':vpc/*'))).toBe(false)
		const passRole = allows.find((statement) => statement.Action.includes('iam:PassRole'))
		expect(passRole?.Resource).toEqual(['arn:aws:iam::123456789012:role/fabrika/apps/*', 'arn:aws:iam::123456789012:role/fabrika/namespaces/*'])
	})

	test("each of Control's policies keeps the logical id it was created under, whatever its place in the list", () => {
		// Written out, never derived: an installation holds each policy under this id, and a new id for the same name would
		// make CloudFormation create a policy of a name that exists, which it refuses (a live upgrade did, 2026-11-30). A new
		// policy is added here with a new id; an existing line never changes.
		const held: Readonly<Record<string, string>> = {
			ControlPolicy0: 'fabrika-control-runtime',
			ControlPolicy1: 'fabrika-control-roles',
			ControlPolicy2: 'fabrika-control-network',
			ControlPolicy3: 'fabrika-control-balancer',
			ControlPolicy4: 'fabrika-control-guards',
			ControlPolicy5: 'fabrika-control-secrets',
		}
		const policies = awsControlPolicies(input)
		expect(Object.fromEntries(policies.map((policy) => [policy.logicalId, policy.name]))).toEqual(held)
		expect(new Set(policies.map((policy) => policy.logicalId)).size).toBe(policies.length)
		// The stack takes each policy's own id.
		const resources = JSON.parse(JSON.stringify(awsAccessStack(input, 30).template)).Resources
		for (const [logicalId, name] of Object.entries(held)) {
			expect({ logicalId, name: resources[logicalId]?.Properties.ManagedPolicyName }).toEqual({ logicalId, name })
		}
	})

	test("each of Control's policies, and the boundary, fits IAM's bound on a managed policy", () => {
		for (const managed of awsControlPolicies(input)) {
			const length = JSON.stringify({ Version: '2012-10-17', Statement: managed.statements }).length
			expect({ name: managed.name, fits: length <= AWS_MAX_MANAGED_POLICY }).toEqual({ name: managed.name, fits: true })
		}
		expect(JSON.stringify({ Version: '2012-10-17', Statement: awsAppsBoundaryStatements(input) }).length).toBeLessThanOrEqual(AWS_MAX_MANAGED_POLICY)
	})

	test("the stack: the boundary at the name every role names, Control's role taken by ECS tasks alone, both clusters, a private bucket", () => {
		const stack = awsAccessStack(input, 30)
		expect(stack.stackName).toBe(AWS_ACCESS_STACK)
		const resources = JSON.parse(JSON.stringify(stack.template)).Resources
		// The applications' ceiling is the ceilings stack's (`ceilings.ts`), which the sidecar workflow's role may not change.
		expect(resources.AppsBoundary).toBeUndefined()
		// `policy/fabrika/fabrika-apps-boundary`: the ARN every role write requires.
		expect(awsAppsPermissionsBoundary('123456789012')).toBe('arn:aws:iam::123456789012:policy/fabrika/fabrika-apps-boundary')
		expect(resources.ControlRole.Properties.Path).toBe('/fabrika/platform/')
		// Every platform role here carries the platform's ceiling.
		for (const role of ['ControlRole', 'CertificateBrokerRole', 'TaskRunnerRole']) {
			expect({ role, boundary: resources[role].Properties.PermissionsBoundary }).toEqual({
				role,
				boundary: 'arn:aws:iam::123456789012:policy/fabrika/platform/fabrika-platform-boundary',
			})
		}
		expect(resources.ControlRole.Properties.AssumeRolePolicyDocument.Statement[0]).toMatchObject({
			Principal: { Service: 'ecs-tasks.amazonaws.com' },
			Condition: { StringEquals: { 'aws:SourceAccount': '123456789012' } },
		})
		const policies = Object.values<{ Type: string; Properties: { Roles?: unknown } }>(resources).filter((resource) =>
			resource.Type === 'AWS::IAM::ManagedPolicy' && resource.Properties.Roles !== undefined
		)
		expect(policies.length).toBe(awsControlPolicies(input).length)
		expect(resources.AppsCluster.Properties.ClusterName).toBe(AWS_APPS_CLUSTER)
		expect(resources.PlatformCluster.Properties.ClusterName).toBe(AWS_PLATFORM_CLUSTER)
		expect(resources.SourcesBucket.Properties.PublicAccessBlockConfiguration).toEqual({
			BlockPublicAcls: true,
			BlockPublicPolicy: true,
			IgnorePublicAcls: true,
			RestrictPublicBuckets: true,
		})
		expect(resources.SourcesBucketPolicy.Properties.PolicyDocument.Statement[0]).toMatchObject({
			Effect: 'Deny',
			Condition: { Bool: { 'aws:SecureTransport': 'false' } },
		})
	})

	test("an input of another form is refused, and Control's coordinates come from it", () => {
		expect(() => checkAwsAccessInput({ ...input, accountId: '1234' })).toThrow('account')
		expect(() => checkAwsAccessInput({ ...input, region: 'Frankfurt' })).toThrow('region')
		// Another account's listener, or another region's.
		expect(() => checkAwsAccessInput({ ...input, appsListenerArn: LISTENER.replace('123456789012', '210987654321') })).toThrow('listener')
		expect(() => checkAwsAccessInput({ ...input, appsListenerArn: LISTENER.replace('eu-central-1', 'us-east-1') })).toThrow('listener')
		expect(() => checkAwsAccessInput({ ...input, vpcId: 'vpc-X' })).toThrow('VPC')
		expect(awsAccessEnvironment(input)).toEqual({
			FABRIKA_AWS_ACCOUNT_ID: '123456789012',
			FABRIKA_AWS_REGION: 'eu-central-1',
			FABRIKA_AWS_CLUSTER: AWS_APPS_CLUSTER,
			FABRIKA_AWS_SOURCES_BUCKET: 'fabrika-sources-123456789012',
		})
	})
})
