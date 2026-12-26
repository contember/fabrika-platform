// AWS renders the installation model (ADR-0092): a job's schedule as a loop's interval, the services' and the proxy's
// ports and health as the model states them, the security groups' service rules as exactly the model's `calls`, and
// the generated variables and the upgrade rule as the model's with Control's copy of the proxy key.

import { INSTALLATION_SECRET_VARIABLES, PLATFORM_SERVICES, type PlatformService } from '@fabrika/installation-init'
import { describe, expect, test } from 'bun:test'
import type { SsmPlatformSecrets } from '../../aws/ssm'
import {
	AWS_CONTROL_VARIABLES,
	AWS_GENERATED,
	AWS_PROVIDER_VARIABLES,
	AWS_UPGRADE_MAY_ADD,
	awsInstallationModel,
	awsJobInterval,
	isAwsDataVariable,
} from '../model'
import { awsNetworkOutputs } from '../network'
import { type AwsParametersInput, desiredAwsParameters } from '../parameters'
import {
	AWS_IAM_AUDIT_LOG_GROUP,
	AWS_IAM_AUDIT_LOG_STREAM,
	AWS_PLATFORM_PROXY_HEALTH_PORT,
	AWS_PLATFORM_PROXY_PORT,
	AWS_PLATFORM_SERVICE_PORT,
	awsRuntimeStack,
} from '../runtime'
import { platformState } from './platform-fixture'

const model = awsInstallationModel

describe('AWS renders the installation model', () => {
	test("a job's schedule is the interval of its loop, and a schedule no loop keeps is refused", () => {
		expect(awsJobInterval('* * * * *')).toBe(60)
		expect(awsJobInterval('*/5 * * * *')).toBe(300)
		expect(awsJobInterval('0 3 * * *')).toBe(86_400)
		expect(awsJobInterval('*/15 * * * *')).toBe(900)
		for (const schedule of ['0 */2 * * *', '0 3 * * 1', '@daily', '*/0 * * * *', '*/90 * * * *', '*/45 * * * *', '0 24 * * *', '60 3 * * *']) {
			expect(() => awsJobInterval(schedule)).toThrow('none a loop runs')
		}
		for (const service of PLATFORM_SERVICES) {
			for (const job of model.services[service].jobs) expect(() => awsJobInterval(job.schedule)).not.toThrow()
		}
	})

	test("the runtime's ports are the model's", () => {
		const services: readonly PlatformService[] = ['iam', 'control', 'operations']
		for (const service of services) {
			expect(model.services[service].ports.map((port) => port.port)).toEqual([AWS_PLATFORM_SERVICE_PORT])
			// The task's health check takes the model's port; the port mapping is the runtime's.
			expect(model.services[service].health.port).toBe(AWS_PLATFORM_SERVICE_PORT)
		}
		expect(model.services.proxy.ports.map((port) => port.port)).toEqual([AWS_PLATFORM_PROXY_PORT, AWS_PLATFORM_PROXY_HEALTH_PORT])
		expect(model.services.proxy.health.port).toBe(AWS_PLATFORM_PROXY_HEALTH_PORT)
	})

	test("each service-port rule of the security groups is one of the model's calls, and each call has its rule", () => {
		const platform = awsNetworkOutputs({
			VpcId: 'vpc-0123456789abcdef9',
			VpcCidr: '10.81.0.0/16',
			TaskSubnetIds: 'subnet-0123456789abcdef4,subnet-0123456789abcdef5',
			TaskSubnetCidrs: '10.81.0.0/20,10.81.16.0/20',
			BalancerSubnetIds: 'subnet-0123456789abcdef6,subnet-0123456789abcdef7',
			BalancerSubnetCidrs: '10.81.240.0/24,10.81.241.0/24',
		})
		const stack = awsRuntimeStack({
			accountId: '123456789012',
			region: 'eu-central-1',
			platform,
			balancers: { platformBalancerGroupId: 'sg-0123456789abcdef9' },
			logRetentionDays: 30,
			bucketVersioning: 'off',
			noncurrentVersionDays: 7,
			auditBucket: false,
		})
		const groupOf = (reference: unknown): string => {
			const parsed: { 'Fn::GetAtt'?: [string, string] } = typeof reference === 'object' && reference !== null
				? JSON.parse(JSON.stringify(reference))
				: {}
			return parsed['Fn::GetAtt']?.[0]?.replace(/Group$/, '').toLowerCase() ?? ''
		}
		const resources: Record<string, { Type: string; Properties: Record<string, unknown> }> = JSON.parse(JSON.stringify(stack.template)).Resources
		const pairs = (type: string, direction: 'egress' | 'ingress'): string[] =>
			Object.values(resources)
				.filter((resource) => resource.Type === type && resource.Properties['FromPort'] === AWS_PLATFORM_SERVICE_PORT)
				.map(({ Properties: rule }) =>
					direction === 'egress'
						? `${groupOf(rule['GroupId'])}>${groupOf(rule['DestinationSecurityGroupId'])}`
						: `${groupOf(rule['SourceSecurityGroupId'])}>${groupOf(rule['GroupId'])}`
				)
				.sort()
		const calls = PLATFORM_SERVICES.flatMap((service) => model.services[service].calls.map((callee) => `${service}>${callee}`)).sort()
		expect(pairs('AWS::EC2::SecurityGroupEgress', 'egress')).toEqual(calls)
		expect(pairs('AWS::EC2::SecurityGroupIngress', 'ingress')).toEqual(calls)
	})

	test("the generated variables are installation-init's and Control's copy of the proxy key; an upgrade adds IAM's data key alone", () => {
		for (const service of PLATFORM_SERVICES) {
			const expected = [...INSTALLATION_SECRET_VARIABLES[service], ...(service === 'control' ? ['FABRIKA_AWS_PROXY_IAM_KEY'] : [])]
			expect({ service, names: [...AWS_GENERATED[service].keys()].sort() }).toEqual({ service, names: expected.sort() })
		}
		expect(AWS_GENERATED.control.get('FABRIKA_AWS_PROXY_IAM_KEY')).toBe(AWS_GENERATED.iam.get('FABRIKA_IAM_PROXY_KEY'))
		expect([...AWS_UPGRADE_MAY_ADD]).toEqual(['dataKey'])
	})

	test("every name a run writes is the model's, a store's coordinate, the operator's mail, or one of AWS's own declared with its kind", async () => {
		const secrets: SsmPlatformSecrets = {
			putSecretOnce: async () => true,
			putSecret: async () => {},
			readSecret: async (name) => (name.startsWith('/fabrika/platform/database/') ? 'P'.repeat(40) : null),
			listNames: async () => [],
			deleteSecret: async () => false,
			listParameters: async () => [],
		}
		const mail = new Map([['FABRIKA_EMAIL_PROVIDER', 'smtp']])
		const input: AwsParametersInput = {
			state: platformState(),
			environment: 'production',
			bringUp: {
				authentication: {
					passwordEnabled: true,
					oidc: { issuer: 'https://idp.example.com', clientId: 'c', clientSecret: 's', requiredClaims: '{"hd":"example.com"}' },
				},
				email: { kind: 'provider', variables: mail, secretNames: new Set() },
			},
			manifest: { controlTableDigest: 'd'.repeat(64), oauthConfig: { resources: [], hosts: [] }, operationsOAuthResource: 'https://o.example.com/rpc' },
			release: { repository: 'contember/fabrika-platform', commitSha: 'c'.repeat(40) },
			baseImage: `docker.io/oven/bun@sha256:${'e'.repeat(64)}`,
			secrets,
			signal: new AbortController().signal,
			log: () => {},
			// An audit retention chosen, so the option's variable is among the names written.
			iamRetention: { authLogDays: 30, auditDays: 365 },
		}
		const desired = await desiredAwsParameters(input)
		for (const service of PLATFORM_SERVICES) {
			const written = [...(desired.once.get(service)?.keys() ?? []), ...(desired.derived.get(service)?.keys() ?? [])]
			const named = new Set(
				[...model.services[service].environment, ...AWS_PROVIDER_VARIABLES[service]].map((variable) => ('name' in variable ? variable.name : '')),
			)
			const stray = written.filter((name) => !named.has(name) && !isAwsDataVariable(service, name) && !mail.has(name))
			expect({ service, stray }).toEqual({ service, stray: [] })
		}
		const control = [...(desired.once.get('control')?.keys() ?? []), ...(desired.derived.get('control')?.keys() ?? [])]
		expect(control.filter((name) => name.startsWith('FABRIKA_AWS_')).sort()).toEqual(
			AWS_CONTROL_VARIABLES.map((variable) => ('name' in variable ? variable.name : '')).sort(),
		)
		// IAM's AWS variables are its two retentions and its audit export, each derived, and the fixed client-address header.
		expect(desired.derived.get('iam')?.get('FABRIKA_IAM_AUTH_LOG_RETENTION_DAYS')).toBe('30')
		expect(desired.derived.get('iam')?.get('FABRIKA_IAM_AUDIT_RETENTION_DAYS')).toBe('365')
		expect(JSON.parse(desired.derived.get('iam')?.get('FABRIKA_IAM_AUDIT_EXPORT') ?? '')).toEqual({
			kind: 'cloudwatch',
			region: platformState().plan.region,
			logGroup: AWS_IAM_AUDIT_LOG_GROUP,
			logStream: AWS_IAM_AUDIT_LOG_STREAM,
		})
		// With an audit bucket, IAM exports to it instead.
		const state = platformState()
		const locked = await desiredAwsParameters({ ...input, state: { ...state, plan: { ...state.plan, auditBucketDays: 2555 } } })
		expect(JSON.parse(locked.derived.get('iam')?.get('FABRIKA_IAM_AUDIT_EXPORT') ?? '')).toEqual({
			kind: 's3',
			region: state.plan.region,
			bucket: `fabrika-audit-${state.plan.accountId}`,
			prefix: 'iam/',
		})
		expect(AWS_PROVIDER_VARIABLES.iam.map((variable) => ('name' in variable ? variable.name : '')).sort()).toEqual([
			'FABRIKA_IAM_AUDIT_EXPORT',
			'FABRIKA_IAM_AUDIT_RETENTION_DAYS',
			'FABRIKA_IAM_AUTH_LOG_RETENTION_DAYS',
			'FABRIKA_IAM_CLIENT_ADDRESS_HEADER',
		])
		// A derived one is replaced when it differs; the generated proxy key is written once.
		expect(desired.derived.get('control')?.has('FABRIKA_AWS_SUBNETS')).toBe(true)
		expect(desired.once.get('control')?.has('FABRIKA_AWS_PROXY_IAM_KEY')).toBe(true)
	})

	test("a store's coordinates are the model's data: a database's DSN and a bucket's prefix", () => {
		expect(isAwsDataVariable('iam', 'FABRIKA_IAM_DATABASE_URL')).toBe(true)
		expect(isAwsDataVariable('control', 'FABRIKA_CONTROL_RUN_LOGS_BUCKET')).toBe(true)
		expect(isAwsDataVariable('operations', 'FABRIKA_OPERATIONS_BLOB_BUCKET')).toBe(true)
		expect(isAwsDataVariable('control', 'FABRIKA_IAM_DATABASE_URL')).toBe(false)
		expect(isAwsDataVariable('iam', 'ISSUER')).toBe(false)
	})
})
