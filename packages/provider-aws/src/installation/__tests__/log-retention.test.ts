// The installation's log retention on every log group it has: each stack the run applies and each stack Control
// renders keeps its groups' events as long as the installation chose, a value CloudWatch Logs does not take is refused
// before a template is rendered, and the groups Control's stacks made are the ones the run converges.

import type { JsonValue } from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import type { AwsAppTarget } from '../../codecs'
import { awsEnvironmentStack } from '../../environment-stack'
import { awsNamespaceResources, awsNamespaceStack } from '../../namespace'
import { awsEnvironmentResources } from '../../resources'
import { awsAccessStack } from '../access'
import { awsPlatformAccessInput } from '../apply'
import { awsImagesStack } from '../images'
import { AWS_CONTROL_LOG_GROUP_PREFIXES, convergeAwsLogRetention } from '../log-retention'
import { AWS_IAM_AUDIT_LOG_GROUP, awsRuntimeStack } from '../runtime'
import { platformState } from './platform-fixture'

const installation: AwsAppTarget = {
	accountId: '123456789012',
	region: 'eu-central-1',
	cluster: 'fabrika-apps',
	sourcesBucket: 'fabrika-sources-123456789012',
}
const balancer = {
	securityGroupId: 'sg-0123456789abcdef1',
	vpcCidr: '10.80.0.0/16',
	listenerArn: 'arn:aws:elasticloadbalancing:eu-central-1:123456789012:listener/app/fabrika-apps/0123456789abcdef/fedcba9876543210',
	installationHosts: ['iam.example.com'],
	balancerSubnetCidrs: ['10.80.240.0/24', '10.80.241.0/24'],
}
const vpc = { vpcId: 'vpc-0123456789abcdef0' }

/** Every stack with a log group, rendered with `days`. */
function stacks(days: number): Readonly<Record<string, JsonValue>> {
	const state = platformState()
	return {
		environment: awsEnvironmentStack('notes', 'prod', installation, vpc, { securityGroupId: 'sg-0123456789abcdef7' }, days).template,
		namespace: awsNamespaceStack({ id: 'shared', env: 'prod' }, installation, vpc, balancer, days).template,
		runtime: awsRuntimeStack({
			accountId: installation.accountId,
			region: installation.region,
			platform: state.platform,
			balancers: { platformBalancerGroupId: state.balancers.platformBalancerGroupId },
			logRetentionDays: days,
			bucketVersioning: 'off',
			noncurrentVersionDays: 7,
			auditBucket: false,
		}).template,
		images: awsImagesStack(installation, days).template,
		access: awsAccessStack(awsPlatformAccessInput(state), days).template,
	}
}

/** Each log group of a template: its name and its retention. */
function logGroups(template: JsonValue): readonly { readonly name: unknown; readonly days: unknown }[] {
	const resources: Record<string, { Type: string; Properties: Record<string, unknown> }> = JSON.parse(JSON.stringify(template)).Resources
	return Object.values(resources)
		.filter((resource) => resource.Type === 'AWS::Logs::LogGroup')
		.map((resource) => ({ name: resource.Properties['LogGroupName'], days: resource.Properties['RetentionInDays'] }))
}

describe("the installation's log retention", () => {
	test('every log group of every stack keeps its events as long as the installation chose, but the audit export, which expires never', () => {
		const counts: Record<string, number> = {}
		for (const [name, template] of Object.entries(stacks(400))) {
			const groups = logGroups(template)
			counts[name] = groups.length
			for (const group of groups) {
				const days = group.name === AWS_IAM_AUDIT_LOG_GROUP ? undefined : 400
				expect({ stack: name, ...group }).toEqual({ stack: name, name: group.name, days })
			}
		}
		// The environment's server and build, the namespace proxy's two, the five tasks' and the audit export, the images'
		// build, the two Lambdas'.
		expect(counts).toEqual({ environment: 2, namespace: 2, runtime: 6, images: 1, access: 2 })
		expect(AWS_CONTROL_LOG_GROUP_PREFIXES.some((prefix) => AWS_IAM_AUDIT_LOG_GROUP.startsWith(prefix))).toBe(false)
	})

	test('a retention CloudWatch Logs does not take is refused before a template is rendered', () => {
		for (const days of [0, 31, 400.5, 4000]) expect(() => stacks(days)).toThrow('aws: the log retention is not one CloudWatch Logs takes')
	})

	test("the groups the run converges are those Control's stacks make, and only those", async () => {
		const environment = awsEnvironmentResources('notes', 'prod', installation.accountId)
		const namespace = awsNamespaceResources('shared', 'prod')
		for (const group of [environment.logGroup, environment.buildLogGroup, namespace.logGroup, namespace.buildLogGroup]) {
			expect(AWS_CONTROL_LOG_GROUP_PREFIXES.some((prefix) => group.startsWith(prefix))).toBe(true)
		}
		const held = new Map<string, number | null>([
			[environment.logGroup, 30],
			[environment.buildLogGroup, 400],
			[namespace.logGroup, null],
		])
		const set: string[] = []
		const lines: string[] = []
		const count = await convergeAwsLogRetention({
			logs: {
				listLogGroups: async (prefix) => [...held].filter(([name]) => name.startsWith(prefix)).map(([name, retentionDays]) => ({ name, retentionDays })),
				setRetention: async (name, days) => {
					set.push(`${name} ${days}`)
				},
			},
			retentionDays: 400,
			signal: new AbortController().signal,
			log: (line) => lines.push(line),
		})
		// A group already at the retention is left alone; one that keeps its events forever is set too.
		expect(set).toEqual([`${environment.logGroup} 400`, `${namespace.logGroup} 400`])
		expect(count).toBe(2)
		expect(lines).toEqual(['aws: set 2 application and namespace log groups to keep their events 400 days'])
	})
})
