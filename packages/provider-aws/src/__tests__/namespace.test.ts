// The AWS provider's deployment namespaces over a fake of their AWS calls: the names derived from the namespace's id
// and environment, a target that is always the installation's, the namespace's stack (the proxy's group, admitting
// nothing yet, and the Service Connect namespace), provision and reconcile applying it, the claims of a namespace and of
// an environment placed in it, and each claim read back before Control may release it.

import { contractDigest } from '@fabrika/auth-core'
import type { JsonValue, ProviderDeploymentNamespace, ProviderNamespaceMember, ProviderNamespaceMutationInput } from '@fabrika/provider-contract'
import { ProviderNamespaceError } from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import { schemaFromContract } from '../../../app/src/contract/platform'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import type { StackDescription, StackSummary } from '../aws/cloudformation'
import type { EcsService } from '../aws/ecs'
import { AwsError } from '../aws/transport'
import { awsAppArtifactCodec, type AwsAppTarget, awsNamespaceTargetCodec } from '../codecs'
import { awsAppsPermissionsBoundary } from '../environment-stack'
import {
	awsNamespaceCapabilities,
	awsNamespaceResources,
	awsNamespaceStack,
	awsNamespaceTargetEnvelope,
	awsTrustedProxies,
	checkInstallationBalancer,
	namespaceOutputsOf,
	readNamespaceOutputs,
} from '../namespace'
import { AWS_PROXY_BUILD_IMAGE, AWS_PROXY_BUILDSPEC } from '../proxy-build'
import { awsNamespaceMemberHosts } from '../proxy-manifest'
import { awsEnvironmentResources } from '../resources'
import { AWS_STACK_TIMEOUT_MS } from '../stack'

const installation: AwsAppTarget = {
	accountId: '123456789012',
	region: 'eu-central-1',
	cluster: 'fabrika-apps',
	sourcesBucket: 'fabrika-sources-123456789012',
}
const network = { vpcId: 'vpc-0123456789abcdef0', subnets: ['subnet-0123456789abcdef0'], publicIp: true }
const LISTENER = 'arn:aws:elasticloadbalancing:eu-central-1:123456789012:listener/app/fabrika/0123456789abcdef/fedcba9876543210'
const balancer = {
	securityGroupId: 'sg-0123456789abcdef1',
	vpcCidr: '10.0.0.0/16',
	listenerArn: LISTENER,
	installationHosts: ['console.example.com', 'iam.example.com'],
	balancerSubnetCidrs: ['10.0.240.0/24', '10.0.241.0/24'],
}
/** The installation's proxy source; an older release's commit, which a namespace may keep. */
const PROXY_SOURCE = { repository: { owner: 'contember', name: 'fabrika-platform' }, commitSha: '0123456789abcdef0123456789abcdef01234567' }
const OLDER_COMMIT = 'fedcba9876543210fedcba9876543210fedcba98'
const STACK_ID = 'arn:aws:cloudformation:eu-central-1:123456789012:stack/fabrika-ns-6-shared-prod/0f1e2d3c'
const OUTPUTS = {
	ProxySecurityGroupId: 'sg-0123456789abcdef7',
	ServiceConnectNamespaceArn: 'arn:aws:servicediscovery:eu-central-1:123456789012:namespace/ns-abcdefghij123456',
	ProxyTargetGroupArn: 'arn:aws:elasticloadbalancing:eu-central-1:123456789012:targetgroup/fabri-Proxy-1A2B3C4D/0123456789abcdef',
}

const target = (change: Record<string, string> = {}) => ({
	provider: 'aws',
	version: 1,
	payload: awsNamespaceTargetCodec.encode({
		accountId: '123456789012',
		region: 'eu-central-1',
		stackName: 'fabrika-ns-6-shared-prod',
		sizing: 'cheap',
		proxyRepository: 'contember/fabrika-platform',
		proxyCommitSha: PROXY_SOURCE.commitSha,
		...change,
	}),
})
const NAMESPACE: ProviderDeploymentNamespace = { id: 'shared', env: 'prod', target: target() }

/** `value[key]` of a JSON object, or undefined for anything else. */
function at(value: JsonValue | undefined, ...keys: readonly string[]): JsonValue | undefined {
	let current = value
	for (const key of keys) current = typeof current === 'object' && current !== null && !Array.isArray(current) ? current[key] : undefined
	return current
}

/** A fake of the namespace's calls: a stack that is absent until created, then serves; a service; parameter names. */
class Fake {
	readonly calls: string[] = []
	stack: 'absent' | 'serving' = 'absent'
	template = ''
	service: EcsService['status'] | null = null
	parameters: string[] = []
	readonly clients = {
		cloudFormation: {
			findStack: async (name: string): Promise<StackSummary | null> => {
				this.calls.push(`findStack ${name}`)
				return this.stack === 'absent' ? null : { stackId: STACK_ID, status: 'CREATE_COMPLETE' }
			},
			describeStack: async (stackId: string): Promise<StackDescription> => {
				this.calls.push('describeStack')
				return { stackId, status: 'CREATE_COMPLETE', outputs: OUTPUTS }
			},
			getTemplate: async (): Promise<string> => this.template,
			createStack: async (input: { readonly name: string; readonly templateBody: string; readonly tags: Readonly<Record<string, string>> }) => {
				this.calls.push(`createStack ${input.name} ${JSON.stringify(input.tags)}`)
				this.template = input.templateBody
				this.stack = 'serving'
				return STACK_ID
			},
			updateStack: async (): Promise<string> => {
				throw new Error('no update expected')
			},
		},
		ecs: {
			describeService: async (address: { readonly cluster: string; readonly service: string }): Promise<EcsService | null> => {
				this.calls.push(`describeService ${address.cluster}/${address.service}`)
				if (this.service === null) return null
				return {
					name: address.service,
					arn: `arn:aws:ecs:eu-central-1:123456789012:service/${address.cluster}/${address.service}`,
					status: this.service,
					taskDefinitionArn: 'arn:aws:ecs:eu-central-1:123456789012:task-definition/notes_prod:1',
					deployments: [],
					currentDeploymentArn: null,
					network: null,
					events: [],
				}
			},
		},
		ssm: {
			listNames: async (path: string): Promise<readonly string[]> => {
				this.calls.push(`listNames ${path}`)
				return this.parameters
			},
		},
	}
	readonly capabilities = awsNamespaceCapabilities({
		installation,
		network,
		balancer,
		logRetentionDays: 30,
		proxySource: PROXY_SOURCE,
		clients: this.clients,
		sleep: async () => {},
	})
}

const mutation = (namespace: ProviderDeploymentNamespace = NAMESPACE): ProviderNamespaceMutationInput => ({
	namespace,
	members: [],
	signal: new AbortController().signal,
	events: { checkpoint: async () => {}, boundary: async () => {} },
})

describe('awsNamespaceResources', () => {
	test("names the stack and the Service Connect namespace from the id and the environment, the id's length between", () => {
		expect(awsNamespaceResources('shared', 'prod')).toEqual({
			stackName: 'fabrika-ns-6-shared-prod',
			hostsStackName: 'fabrika-nh-6-shared-prod',
			serviceConnectNamespace: 'fabrika-ns-6-shared-prod',
			repository: 'fabrika/namespaces/shared/prod/proxy',
			parameterPath: '/fabrika/namespaces/shared/prod',
			buildProject: 'fabrika_ns_shared_prod',
			buildRoleName: 'shared_prod_proxy_build',
			buildLogGroup: '/fabrika/namespaces/shared/prod/proxy/build',
			sourcePrefix: 'sources/_namespaces/shared/prod',
			service: 'ns_shared_prod_proxy',
			logGroup: '/fabrika/namespaces/shared/prod/proxy',
			taskRoleName: 'shared_prod_proxy_task',
			executionRoleName: 'shared_prod_proxy_execution',
		})
		// `a-b` + `c` and `a` + `b-c` would join to one name without the length.
		expect(awsNamespaceResources('a-b', 'c').stackName).not.toBe(awsNamespaceResources('a', 'b-c').stackName)
		// A hyphen only between letters or digits: each part is a segment of an ECR repository's name.
		for (
			const [id, env] of [['Shared', 'prod'], ['a_b', 'prod'], ['shared', 'pr.od'], ['x'.repeat(64), 'prod'], ['shared-', 'prod'], ['a--b', 'prod']]
		) {
			expect(() => awsNamespaceResources(id ?? '', env ?? '')).toThrow('aws: the namespace id')
		}
		// The longest role a namespace will hold fits IAM's 64, so adding it never refuses a namespace taken now.
		expect(awsNamespaceResources('x'.repeat(24), 'y'.repeat(23)).buildRoleName).toBe(`${'x'.repeat(24)}_${'y'.repeat(23)}_proxy_build`)
		expect(() => awsNamespaceResources('x'.repeat(24), 'y'.repeat(24))).toThrow('too long for an IAM role name')
	})

	test("no name is an application environment's, whatever the ids", () => {
		const app = awsEnvironmentResources('ns', 'shared', installation.accountId)
		const namespace = awsNamespaceResources('shared', 'env')
		// The application `ns` in `shared` and the namespace `shared` in `env` share no repository, parameter or project.
		expect(namespace.repository.startsWith('fabrika/namespaces/')).toBe(true)
		expect(namespace.parameterPath.startsWith(`${app.parameterPath}/`)).toBe(false)
		expect(namespace.buildProject).not.toBe(app.buildProject)
		expect(namespace.buildRoleName.split('_')).toHaveLength(4)
		expect(app.buildRoleArn.slice(app.buildRoleArn.lastIndexOf('/') + 1).split('_')).toHaveLength(3)
	})
})

describe('awsNamespaceStack', () => {
	const stack = awsNamespaceStack(NAMESPACE, installation, network, balancer, 30)
	const resources = at(stack.template, 'Resources')

	test("admits only the balancer, scopes the proxy's egress, and holds the proxy's target group", () => {
		const group = at(resources, 'ProxySecurityGroup', 'Properties')
		expect(at(group, 'SecurityGroupIngress')).toEqual([
			{ IpProtocol: 'tcp', FromPort: 8080, ToPort: 8080, SourceSecurityGroupId: 'sg-0123456789abcdef1', Description: 'the balancer' },
			{ IpProtocol: 'tcp', FromPort: 8081, ToPort: 8081, SourceSecurityGroupId: 'sg-0123456789abcdef1', Description: 'the balancer health checks' },
		])
		expect(at(group, 'SecurityGroupEgress')).toEqual([
			{ IpProtocol: 'tcp', FromPort: 3000, ToPort: 3000, CidrIp: '10.0.0.0/16', Description: 'the applications' },
			{ IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIp: '0.0.0.0/0', Description: 'HTTPS: IAM, the image registry, logs' },
		])
		expect(at(resources, 'ProxyTargetGroup', 'Type')).toBe('AWS::ElasticLoadBalancingV2::TargetGroup')
		expect(at(resources, 'ProxyTargetGroup', 'Properties')).toMatchObject({
			TargetType: 'ip',
			Protocol: 'HTTP',
			Port: 8080,
			VpcId: 'vpc-0123456789abcdef0',
			HealthCheckPort: '8081',
			HealthCheckPath: '/healthz',
		})
		expect(at(stack.template, 'Outputs', 'ProxyTargetGroupArn')).toEqual({ Value: { Ref: 'ProxyTargetGroup' } })
	})

	test("refuses a balancer's group or a VPC range of another form", () => {
		expect(() => checkInstallationBalancer({ ...balancer, securityGroupId: 'sg-X' })).toThrow('security group')
		expect(() => checkInstallationBalancer({ ...balancer, vpcCidr: '10.0.0.0/8' })).toThrow('VPC range')
		expect(() => checkInstallationBalancer({ ...balancer, vpcCidr: '0.0.0.0/0' })).toThrow('VPC range')
		// A block with host bits is not how AWS names a VPC's.
		expect(() => checkInstallationBalancer({ ...balancer, vpcCidr: '10.0.5.7/16' })).toThrow('network address')
		expect(() => checkInstallationBalancer({ ...balancer, vpcCidr: '10.0.0.16/27' })).toThrow('network address')
		const small = { ...balancer, vpcCidr: '10.0.0.32/27', balancerSubnetCidrs: ['10.0.0.48/28'] }
		expect(checkInstallationBalancer(small)).toEqual(small)
		expect(checkInstallationBalancer({ ...balancer, vpcCidr: '172.31.0.0/16', balancerSubnetCidrs: ['172.31.240.0/24'] }).vpcCidr).toBe('172.31.0.0/16')
		expect(() => checkInstallationBalancer({ ...balancer, listenerArn: 'arn:aws:s3:::bucket' })).toThrow('listener')
		// The installation's own hosts: at least one, each a lower-case host name, none twice.
		for (const installationHosts of [[], ['Console.example.com'], ['*.example.com'], ['a.example.com', 'a.example.com']]) {
			expect(() => checkInstallationBalancer({ ...balancer, installationHosts })).toThrow("installation's own hosts")
		}
	})

	test("the balancer's own subnets, which the proxy trusts forwarding headers from, lie inside the VPC and leave room for the tasks", () => {
		for (
			const balancerSubnetCidrs of [
				[],
				// The VPC's whole range would trust every task in it.
				['10.0.0.0/16'],
				// Outside the VPC, wider than a subnet, with host bits, or of another form.
				['10.1.0.0/24'],
				['0.0.0.0/0'],
				['10.0.240.7/24'],
				['10.0.240.0/24 '],
				// Two that overlap, or one twice.
				['10.0.240.0/24', '10.0.240.128/25'],
				['10.0.240.0/24', '10.0.240.0/24'],
				// More than one per availability zone of any region.
				Array.from({ length: 9 }, (_, i) => `10.0.${240 + i}.0/24`),
			]
		) {
			expect(() => checkInstallationBalancer({ ...balancer, balancerSubnetCidrs })).toThrow("balancer's subnet ranges")
		}
		const eight = Array.from({ length: 8 }, (_, i) => `10.0.${240 + i}.0/24`)
		expect(checkInstallationBalancer({ ...balancer, balancerSubnetCidrs: eight }).balancerSubnetCidrs).toEqual(eight)
	})

	test('the trusted ranges are the subnets sorted, so the same subnets in another order rebuild no proxy', () => {
		expect(awsTrustedProxies({ balancerSubnetCidrs: ['10.0.241.0/24', '10.0.240.0/24'] })).toBe('10.0.240.0/24,10.0.241.0/24')
		expect(awsTrustedProxies({ balancerSubnetCidrs: ['10.0.240.0/24', '10.0.241.0/24'] })).toBe('10.0.240.0/24,10.0.241.0/24')
	})

	test("holds the proxy's build: its repository, log group, a role under the boundary reaching only its own, and an x86 project", () => {
		expect(at(resources, 'ProxyRepository', 'Type')).toBe('AWS::ECR::Repository')
		expect(at(resources, 'ProxyRepository', 'Properties')).toMatchObject({
			RepositoryName: 'fabrika/namespaces/shared/prod/proxy',
			ImageTagMutability: 'IMMUTABLE',
			EncryptionConfiguration: { EncryptionType: 'AES256' },
			// Its images are rebuilt from the pinned source, so the operator's delete of the stack empties it rather than failing.
			EmptyOnDelete: true,
		})
		expect(at(resources, 'ProxyBuildLogGroup', 'Properties', 'LogGroupName')).toBe('/fabrika/namespaces/shared/prod/proxy/build')

		const role = at(resources, 'ProxyBuildRole', 'Properties')
		expect(at(role, 'RoleName')).toBe('shared_prod_proxy_build')
		expect(at(role, 'Path')).toBe('/fabrika/namespaces/')
		expect(at(role, 'PermissionsBoundary')).toBe(awsAppsPermissionsBoundary('123456789012'))
		expect(at(role, 'AssumeRolePolicyDocument')).toEqual({
			Version: '2012-10-17',
			Statement: [{
				Effect: 'Allow',
				Principal: { Service: 'codebuild.amazonaws.com' },
				Action: 'sts:AssumeRole',
				Condition: {
					StringEquals: { 'aws:SourceAccount': '123456789012' },
					ArnEquals: { 'aws:SourceArn': 'arn:aws:codebuild:eu-central-1:123456789012:project/fabrika_ns_shared_prod' },
				},
			}],
		})
		expect(at(role, 'Policies')).toEqual([{
			PolicyName: 'build',
			PolicyDocument: {
				Version: '2012-10-17',
				Statement: [
					{ Effect: 'Allow', Action: ['ecr:GetAuthorizationToken'], Resource: ['*'] },
					{
						Effect: 'Allow',
						Action: ['ecr:BatchCheckLayerAvailability', 'ecr:InitiateLayerUpload', 'ecr:UploadLayerPart', 'ecr:CompleteLayerUpload', 'ecr:PutImage'],
						Resource: ['arn:aws:ecr:eu-central-1:123456789012:repository/fabrika/namespaces/shared/prod/proxy'],
					},
					{
						Effect: 'Allow',
						Action: ['logs:CreateLogStream', 'logs:PutLogEvents'],
						Resource: ['arn:aws:logs:eu-central-1:123456789012:log-group:/fabrika/namespaces/shared/prod/proxy/build:*'],
					},
					{
						Effect: 'Allow',
						Action: ['ssm:GetParameters'],
						Resource: ['arn:aws:ssm:eu-central-1:123456789012:parameter/fabrika/namespaces/shared/prod/builds/*'],
					},
				],
			},
		}])

		const project = at(resources, 'ProxyBuildProject', 'Properties')
		expect(at(project, 'Name')).toBe('fabrika_ns_shared_prod')
		expect(at(project, 'ServiceRole')).toEqual({ 'Fn::GetAtt': ['ProxyBuildRole', 'Arn'] })
		expect(at(project, 'Source')).toEqual({ Type: 'NO_SOURCE', BuildSpec: AWS_PROXY_BUILDSPEC })
		expect(at(project, 'Environment')).toEqual({
			Type: 'LINUX_CONTAINER',
			ComputeType: 'BUILD_GENERAL1_SMALL',
			Image: AWS_PROXY_BUILD_IMAGE,
			PrivilegedMode: true,
		})
		expect(at(project, 'LogsConfig')).toEqual({ CloudWatchLogs: { Status: 'ENABLED', GroupName: '/fabrika/namespaces/shared/prod/proxy/build' } })
	})

	test("holds the proxy's log group and two roles: a task role with no permission, an execution role reaching only its own", () => {
		expect(at(resources, 'ProxyLogGroup', 'Properties', 'LogGroupName')).toBe('/fabrika/namespaces/shared/prod/proxy')
		const ecsTrust = {
			Version: '2012-10-17',
			Statement: [{
				Effect: 'Allow',
				Principal: { Service: 'ecs-tasks.amazonaws.com' },
				Action: 'sts:AssumeRole',
				Condition: { StringEquals: { 'aws:SourceAccount': '123456789012' }, ArnLike: { 'aws:SourceArn': 'arn:aws:ecs:eu-central-1:123456789012:*' } },
			}],
		}
		const task = at(resources, 'ProxyTaskRole', 'Properties')
		expect(at(task, 'RoleName')).toBe('shared_prod_proxy_task')
		expect(at(task, 'Path')).toBe('/fabrika/namespaces/')
		expect(at(task, 'AssumeRolePolicyDocument')).toEqual(ecsTrust)
		// The proxy calls no AWS API: its own code holds nothing.
		expect(at(task, 'Policies')).toBeUndefined()
		const execution = at(resources, 'ProxyExecutionRole', 'Properties')
		expect(at(execution, 'RoleName')).toBe('shared_prod_proxy_execution')
		expect(at(execution, 'AssumeRolePolicyDocument')).toEqual(ecsTrust)
		expect(at(execution, 'Policies')).toEqual([{
			PolicyName: 'execution',
			PolicyDocument: {
				Version: '2012-10-17',
				Statement: [
					{ Effect: 'Allow', Action: ['ecr:GetAuthorizationToken'], Resource: ['*'] },
					{
						Effect: 'Allow',
						Action: ['ecr:BatchCheckLayerAvailability', 'ecr:GetDownloadUrlForLayer', 'ecr:BatchGetImage'],
						Resource: ['arn:aws:ecr:eu-central-1:123456789012:repository/fabrika/namespaces/shared/prod/proxy'],
					},
					{
						Effect: 'Allow',
						Action: ['logs:CreateLogStream', 'logs:PutLogEvents'],
						Resource: ['arn:aws:logs:eu-central-1:123456789012:log-group:/fabrika/namespaces/shared/prod/proxy:*'],
					},
					{
						Effect: 'Allow',
						Action: ['ssm:GetParameters'],
						Resource: ['arn:aws:ssm:eu-central-1:123456789012:parameter/fabrika/namespaces/shared/prod/env/*'],
					},
				],
			},
		}])
	})

	test('every role the stack holds carries the boundary', () => {
		const roles = Object.values(typeof resources === 'object' && resources !== null && !Array.isArray(resources) ? resources : {})
			.filter((resource) => at(resource, 'Type') === 'AWS::IAM::Role')
		expect(roles.length).toBeGreaterThan(0)
		for (const role of roles) expect(at(role, 'Properties', 'PermissionsBoundary')).toBe(awsAppsPermissionsBoundary('123456789012'))
	})

	test("holds the proxy's group in the installation's VPC and the Service Connect namespace", () => {
		expect(stack.stackName).toBe('fabrika-ns-6-shared-prod')
		const group = at(resources, 'ProxySecurityGroup', 'Properties')
		expect(at(resources, 'ProxySecurityGroup', 'Type')).toBe('AWS::EC2::SecurityGroup')
		expect(at(group, 'VpcId')).toBe('vpc-0123456789abcdef0')
		expect(at(resources, 'ServiceConnect', 'Type')).toBe('AWS::ServiceDiscovery::HttpNamespace')
		expect(at(resources, 'ServiceConnect', 'Properties', 'Name')).toBe('fabrika-ns-6-shared-prod')
		expect(stack.tags).toEqual({ 'fabrika:namespace': 'shared', 'fabrika:env': 'prod' })
		expect(at(stack.template, 'Outputs', 'ProxySecurityGroupId', 'Value')).toEqual({ 'Fn::GetAtt': ['ProxySecurityGroup', 'GroupId'] })
		expect(at(stack.template, 'Outputs', 'ServiceConnectNamespaceArn', 'Value')).toEqual({ 'Fn::GetAtt': ['ServiceConnect', 'Arn'] })
	})

	test('its outputs are read only of their form', () => {
		expect(namespaceOutputsOf('s', OUTPUTS)).toEqual({
			proxySecurityGroupId: OUTPUTS.ProxySecurityGroupId,
			serviceConnectNamespaceArn: OUTPUTS.ServiceConnectNamespaceArn,
			proxyTargetGroupArn: OUTPUTS.ProxyTargetGroupArn,
		})
		expect(() => namespaceOutputsOf('s', { ...OUTPUTS, ProxySecurityGroupId: 'vpc-0123456789abcdef0' })).toThrow('names no proxy security group')
		expect(() => namespaceOutputsOf('s', { ProxySecurityGroupId: OUTPUTS.ProxySecurityGroupId })).toThrow('names no proxy security group')
		expect(() => namespaceOutputsOf('s', { ...OUTPUTS, ProxyTargetGroupArn: 'arn:aws:s3:::bucket' })).toThrow('or target group')
	})
})

describe('awsNamespaceCapabilities', () => {
	test("a namespace's target is the installation's: normalize replaces it, and refuses one of another account, stack or size", () => {
		const { capabilities } = new Fake()
		expect(capabilities.normalize(NAMESPACE)).toEqual(NAMESPACE)
		const changes: readonly Record<string, string>[] = [
			{ accountId: '999999999999' },
			{ region: 'us-east-1' },
			{ stackName: 'fabrika-ns-5-other-prod' },
			{ sizing: 'full' },
		]
		for (const change of changes) expect(() => capabilities.normalize({ ...NAMESPACE, target: target(change) })).toThrow('aws:')
		expect(() => capabilities.normalize({ ...NAMESPACE, target: { ...NAMESPACE.target, provider: 'zerops' } })).toThrow()
	})

	test("the proxy pin: a plan takes the installation's default, a reconcile keeps an older one, and another repository is refused", async () => {
		const fake = new Fake()
		const planned = fake.capabilities.operator?.plan({ id: 'shared', env: 'prod', preset: 'cheap' })
		expect(planned?.namespace.target).toEqual(target())
		// What Control normalizes (a namespace created, adopted or planned) takes the default and goes through as it is.
		const created = planned?.namespace ?? NAMESPACE
		expect(fake.capabilities.normalize(created)).toEqual(created)
		// A stored pin outlives an upgrade: the lifecycle keeps an older commit as it is, never moving it (ADR-0045).
		const older = { ...NAMESPACE, target: target({ proxyCommitSha: OLDER_COMMIT }) }
		expect(await fake.capabilities.reconcile(mutation(older))).toEqual(older)
		expect(await fake.capabilities.provision(mutation(older))).toEqual(older)
		// The proxy is the enforcement point: it is built from the installation's platform repository alone.
		const foreign = { ...NAMESPACE, target: target({ proxyRepository: 'someone/fabrika-platform' }) }
		expect(() => fake.capabilities.normalize(foreign)).toThrow("pinned to another repository than this installation's platform repository")
		await expect(fake.capabilities.provision(mutation(foreign))).rejects.toMatchObject({ code: 'awsTarget', retryable: false })
		expect(planned?.presentation.facts).toContainEqual({ label: 'Proxy source', value: `contember/fabrika-platform@${PROXY_SOURCE.commitSha}` })
	})

	test('a caller submitting a namespace chooses neither its proxy commit nor a proxy build: normalize refuses both', () => {
		const { capabilities } = new Fake()
		// Any commit of the platform repository but the installation's: an older one with a known bug, or one only a fork holds.
		expect(() => capabilities.normalize({ ...NAMESPACE, target: target({ proxyCommitSha: OLDER_COMMIT }) })).toThrow(
			"pinned to the installation's proxy commit",
		)
		// A build the provider never recorded, which would make the start answer "started" without building.
		const token = '0f1e2d3c-4b5a-4968-8776-655443322110'
		const forged = target({ proxyBuildToken: token, proxyBuildManifestSha256: 'f'.repeat(64), proxyBuildId: `fabrika_ns_shared_prod:${token}` })
		expect(() => capabilities.normalize({ ...NAMESPACE, target: forged })).toThrow('recorded by its provider, never submitted')
		// Nor an image the provider never read from ECR, which the proxy's service would run.
		const image = target({ proxyImageDigest: `sha256:${'a'.repeat(64)}`, proxyImageManifestSha256: 'f'.repeat(64) })
		expect(() => capabilities.normalize({ ...NAMESPACE, target: image })).toThrow('never submitted')
		// Nor the proxy service's revision, which a later call would set the service to.
		const revision = target({
			proxyServiceTaskDefinitionArn: 'arn:aws:ecs:eu-central-1:123456789012:task-definition/ns_shared_prod_proxy:3',
			proxyServiceFingerprint: 'a'.repeat(64),
		})
		expect(() => capabilities.normalize({ ...NAMESPACE, target: revision })).toThrow('never submitted')
		expect(() => capabilities.normalize({ ...NAMESPACE, target: target({ proxyBuildToken: token, proxyBuildManifestSha256: 'f'.repeat(64) }) }))
			.toThrow(
				'never submitted',
			)
	})

	test('a proxy build in flight is carried through the lifecycle calls, never dropped', async () => {
		const token = '0f1e2d3c-4b5a-4968-8776-655443322110'
		const building = {
			...NAMESPACE,
			target: target({
				proxyBuildToken: token,
				proxyBuildManifestSha256: 'f'.repeat(64),
				proxyBuildId: `fabrika_ns_shared_prod:${token}`,
				proxyBuildTrustedProxies: '10.0.0.0/16',
			}),
		}
		const fake = new Fake()
		expect(await fake.capabilities.provision(mutation(building))).toEqual(building)
		expect(await fake.capabilities.reconcile(mutation(building))).toEqual(building)
		// The image's trusted range too.
		const built = {
			...NAMESPACE,
			target: target({
				proxyImageDigest: `sha256:${'a'.repeat(64)}`,
				proxyImageManifestSha256: 'f'.repeat(64),
				proxyImageTrustedProxies: '10.0.0.0/16',
			}),
		}
		expect(await fake.capabilities.reconcile(mutation(built))).toEqual(built)
		expect(() => fake.capabilities.normalize(built)).toThrow('never submitted')
	})

	test('provision creates the stack when absent; reconcile of a current stack changes nothing', async () => {
		const fake = new Fake()
		expect(await fake.capabilities.provision(mutation())).toEqual(NAMESPACE)
		expect(fake.calls).toEqual([
			'findStack fabrika-ns-6-shared-prod',
			'createStack fabrika-ns-6-shared-prod {"fabrika:namespace":"shared","fabrika:env":"prod"}',
			'describeStack',
		])
		fake.calls.length = 0
		expect(await fake.capabilities.reconcile(mutation())).toEqual(NAMESPACE)
		expect(fake.calls).toEqual(['findStack fabrika-ns-6-shared-prod', 'describeStack'])
	})

	test("the namespace's own stack holds no host rule, even with an issued certificate: those are the hosts stack's", async () => {
		const fake = new Fake()
		const contract = { ...notesArtifact, tables: {}, jobs: {}, files: {}, fileKinds: {} }
		const member: ProviderNamespaceMember = {
			appId: 'notes',
			env: 'prod',
			domain: 'notes.example.com',
			artifact: {
				provider: 'aws',
				version: 1,
				payload: awsAppArtifactCodec.encode({ contractDigest: contractDigest(contract), healthPath: '/healthz' }),
			},
			access: { contract, contractDigest: contractDigest(contract), schema: schemaFromContract(contract), checker: '0.9.1' },
			proxySecret: 'notes-proxy-secret',
		}
		const certificate = 'arn:aws:acm:eu-central-1:123456789012:certificate/00000000-0000-4000-8000-000000000001'
		const certified = {
			...NAMESPACE,
			target: awsNamespaceTargetEnvelope({
				...awsNamespaceTargetCodec.decode(NAMESPACE.target.payload),
				proxyCertificates: [{ host: 'notes.example.com', arn: certificate, status: 'ISSUED' }],
			}),
		}
		expect(await fake.capabilities.provision({ ...mutation(certified), members: [member] })).toEqual(certified)
		const template: JsonValue = JSON.parse(fake.template)
		expect(Object.keys(at(template, 'Resources') ?? {}).some((key) => key.startsWith('Host'))).toBe(false)
		// The namespace claims both stacks, so removing it names the hosts stack too.
		expect(fake.capabilities.namespaceResourceClaims?.(NAMESPACE)).toEqual(['stack:fabrika-ns-6-shared-prod', 'stack:fabrika-nh-6-shared-prod'])
	})

	test('a failed stack call is a namespace error with a stable code, never the error object', async () => {
		const fake = new Fake()
		fake.clients.cloudFormation.findStack = async () => {
			throw new AwsError('ListStacks', 'AccessDenied', 403, null, false)
		}
		const failure = await fake.capabilities.provision(mutation()).catch((error: unknown) => error)
		expect(failure).toBeInstanceOf(ProviderNamespaceError)
		expect(failure).toMatchObject({ code: 'awsCall', retryable: false, message: 'aws: ListStacks failed (AccessDenied)' })
		// A target of another account or size keeps its class too.
		const refused = await fake.capabilities.provision(mutation({ ...NAMESPACE, target: target({ sizing: 'full' }) })).catch((error: unknown) => error)
		expect(refused).toBeInstanceOf(ProviderNamespaceError)
		expect(refused).toMatchObject({ code: 'awsTarget', retryable: false, message: 'aws: only a cheap namespace is provisioned on AWS yet' })
	})

	test('a stack CloudFormation is still working on when the wait ends is retryable: a later reconcile settles it', async () => {
		const fake = new Fake()
		fake.stack = 'serving'
		fake.clients.cloudFormation.describeStack = async (stackId) => ({ stackId, status: 'CREATE_IN_PROGRESS', outputs: {} })
		fake.clients.cloudFormation.findStack = async () => ({ stackId: STACK_ID, status: 'CREATE_IN_PROGRESS' })
		let clock = 0
		const capabilities = awsNamespaceCapabilities({
			installation,
			network,
			balancer,
			logRetentionDays: 30,
			proxySource: PROXY_SOURCE,
			clients: fake.clients,
			sleep: async () => {
				clock += AWS_STACK_TIMEOUT_MS
			},
			now: () => clock,
		})
		const failure = await capabilities.provision(mutation()).catch((error: unknown) => error)
		expect(failure).toBeInstanceOf(ProviderNamespaceError)
		expect(failure).toMatchObject({ code: 'awsStackPending', retryable: true })
		// A stack an operator must repair stays a failure no reconcile settles.
		fake.clients.cloudFormation.findStack = async () => ({ stackId: STACK_ID, status: 'ROLLBACK_COMPLETE' })
		expect(await capabilities.provision(mutation()).catch((error: unknown) => error)).toMatchObject({ code: 'awsStack', retryable: false })
	})

	test('a namespace claims its stack; an environment placed in one, its stack, service and parameter path', () => {
		const { capabilities } = new Fake()
		expect(capabilities.namespaceResourceClaims(NAMESPACE)).toEqual(['stack:fabrika-ns-6-shared-prod', 'stack:fabrika-nh-6-shared-prod'])
		const registration = {
			app: { id: 'notes', source: { repoUrl: 'https://github.com/example/notes', ref: 'main' } },
			environment: {
				appId: 'notes',
				env: 'prod',
				target: { provider: 'aws', version: 1, payload: {} },
				artifact: { provider: 'aws', version: 1, payload: {} },
			},
		}
		expect(capabilities.registrationResourceClaims(registration)).toEqual([
			'stack:fabrika-app-5-notes-prod',
			'service:fabrika-apps/notes_prod',
			'parameters:/fabrika/apps/notes/prod',
		])
	})

	test('a claim is gone only when its resource is: no stack, no active service, no secret parameter', async () => {
		const fake = new Fake()
		const keys = ['stack:fabrika-app-5-notes-prod', 'service:fabrika-apps/notes_prod', 'parameters:/fabrika/apps/notes/prod']
		const read = () => fake.capabilities.claimedResources?.({ namespace: NAMESPACE, resourceKeys: keys, signal: new AbortController().signal })
		expect(await read()).toEqual(keys.map((resourceKey) => ({ resourceKey, exists: false })))
		expect(fake.calls).toContain('listNames /fabrika/apps/notes/prod/env')
		fake.stack = 'serving'
		fake.service = 'active'
		fake.parameters = ['/fabrika/apps/notes/prod/env/01900000-0000-7000-8000-000000000001.API_TOKEN']
		expect(await read()).toEqual(keys.map((resourceKey) => ({ resourceKey, exists: true })))
		// A service ECS is still deleting holds its name: it exists.
		fake.service = 'draining'
		expect((await read())?.[1]).toEqual({ resourceKey: 'service:fabrika-apps/notes_prod', exists: true })
		// A service ECS keeps as deleted is gone.
		fake.service = 'inactive'
		expect((await read())?.[1]).toEqual({ resourceKey: 'service:fabrika-apps/notes_prod', exists: false })
		// A key of a kind this provider never made is no answer.
		await expect(
			fake.capabilities.claimedResources?.({ namespace: NAMESPACE, resourceKeys: ['bucket:x'], signal: new AbortController().signal }),
		).rejects.toThrow('a claim of a kind')
	})

	test("memberHosts is the proxy manifest's rule: an approved member's domain, none for one without approved access", () => {
		const { capabilities } = new Fake()
		const routing = {
			appId: 'notes',
			env: 'prod',
			domain: 'Notes.Example.com',
			artifact: {
				provider: 'aws',
				version: 1,
				payload: awsAppArtifactCodec.encode({ contractDigest: `sha256:${'a'.repeat(64)}`, healthPath: '/healthz' }),
			},
		}
		expect(capabilities.memberHosts).toBe(awsNamespaceMemberHosts)
		expect(capabilities.memberHosts?.(routing)).toEqual([])
	})

	test('the operator plans a cheap namespace of the installation and refuses any other preset or options', () => {
		const operator = new Fake().capabilities.operator
		const planned = operator?.plan({ id: 'shared', env: 'prod', preset: 'cheap' })
		expect(planned?.namespace).toEqual(NAMESPACE)
		expect(planned?.presentation.facts).toContainEqual({ label: 'Stack', value: 'fabrika-ns-6-shared-prod', resource: true })
		// The resources an operator meets when the stack goes: the proxy's repository and build project.
		expect(planned?.presentation.facts).toContainEqual({
			label: 'Proxy image repository',
			value: 'fabrika/namespaces/shared/prod/proxy',
			resource: true,
		})
		expect(planned?.presentation.facts).toContainEqual({ label: 'Proxy build project', value: 'fabrika_ns_shared_prod', resource: true })
		expect(planned?.presentation.instructions.join(' ')).toContain("deletes the proxy's images with their repository")
		// The hosts stack forwards to the namespace stack's target group, and the proxy's service lives outside the stack
		// and holds its group, roles and log group: both go first.
		expect(planned?.presentation.instructions).toContain(
			'When no environment uses the namespace, delete in this order: the stack fabrika-nh-6-shared-prod; the ECS service ns_shared_prod_proxy in the cluster fabrika-apps; then the parameters under /fabrika/namespaces/shared/prod/env and the task definition family ns_shared_prod_proxy; then the stack fabrika-ns-6-shared-prod.',
		)
		expect(planned?.presentation.facts).toContainEqual({ label: 'Hosts stack', value: 'fabrika-nh-6-shared-prod', resource: true })
		expect(planned?.presentation.facts).toContainEqual({ label: 'Proxy service', value: 'fabrika-apps/ns_shared_prod_proxy', resource: true })
		expect(() => operator?.plan({ id: 'shared', env: 'prod', preset: 'full' })).toThrow('only the cheap preset')
		expect(() => operator?.plan({ id: 'shared', env: 'prod', preset: 'cheap', options: { size: 1 } })).toThrow('takes no options')
	})
})

describe('readNamespaceOutputs', () => {
	test("reads a serving namespace's outputs, and names the remedy for one without a stack", async () => {
		const fake = new Fake()
		const signal = new AbortController().signal
		await expect(readNamespaceOutputs(fake.clients.cloudFormation, NAMESPACE, installation, PROXY_SOURCE, signal)).rejects.toThrow(
			'the namespace shared has no stack yet; reconcile the namespace',
		)
		fake.stack = 'serving'
		expect(await readNamespaceOutputs(fake.clients.cloudFormation, NAMESPACE, installation, PROXY_SOURCE, signal)).toEqual({
			proxySecurityGroupId: OUTPUTS.ProxySecurityGroupId,
			serviceConnectNamespaceArn: OUTPUTS.ServiceConnectNamespaceArn,
			proxyTargetGroupArn: OUTPUTS.ProxyTargetGroupArn,
		})
		// A stack a reconcile is still at work on does not serve yet, and the deploy is told to run again.
		fake.clients.cloudFormation.describeStack = async (stackId) => ({ stackId, status: 'UPDATE_IN_PROGRESS', outputs: {} })
		await expect(readNamespaceOutputs(fake.clients.cloudFormation, NAMESPACE, installation, PROXY_SOURCE, signal)).rejects.toThrow(
			"the namespace shared's stack is being created or updated (a reconcile is at work); deploy again once it serves",
		)
		// One an operator must repair says so.
		fake.clients.cloudFormation.describeStack = async (stackId) => ({ stackId, status: 'UPDATE_ROLLBACK_FAILED', outputs: {} })
		await expect(readNamespaceOutputs(fake.clients.cloudFormation, NAMESPACE, installation, PROXY_SOURCE, signal)).rejects.toThrow(
			'is UPDATE_ROLLBACK_FAILED; an operator must repair or delete it',
		)
	})
})
