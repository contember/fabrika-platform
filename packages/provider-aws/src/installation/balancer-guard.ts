// The shared balancer's guard (ADR-0095): a Lambda function of the platform's, in the services' stack, that keeps the
// platform proxy's targets on the shared balancer and tells the operator when the shared listener or that target group
// is not as the platform left it.
//
// - **Targets.** A target group is its balancer's VPC's, so the shared balancer's group for the platform proxy sits in the
//   applications' VPC while the proxy's tasks run in the platform's, reached over the peering (`balancers.ts`). ECS joins
//   a service's tasks only to a group of their own VPC (UNVERIFIED), so the guard registers them: each running task of
//   the platform proxy's service, by its address, in every zone (`AvailabilityZone: all`, as a target outside the VPC
//   must be). Any other target it removes, and one outside the platform's tasks' subnets it reports: that is an
//   application's task that ECS joined because a service named the group, which no grant of Control's role can prevent
//   (no ECS condition key names a target group), or an address something else registered.
// - **Rules.** The platform's three rules must hold priorities 1 to 3, each its one host, forwarding to that group alone,
//   and no other rule may forward to it. Control's role may not change, move or delete the three (`access.ts`); the guard
//   reports what any other principal did.
// - **When.** Every minute, on every task state change of the platform proxy's service, and on every write call that
//   touches the shared listener's rules, the group's targets or an ECS service's balancers (`AWS API Call via CloudTrail`).
//   It reads the state each time, so a lost event costs at most a minute. The calls that open either way in (a change of
//   the platform's rules, a join to its target group) also go to the alert topic directly from EventBridge, so their
//   report does not depend on the function. EventBridge's documentation says it receives those calls only while a trail
//   logs the region, the installation's own (`--cloudtrail=on`) or the account's: without one, the schedule alone
//   detects, within a minute.
// - **Its own failure.** A run that fails, or five minutes without a run, raises an alarm on the same topic: the
//   accepted risk rests on the guard running.
//
// It reports; it does not prevent. An application's task that ECS joins is sent the platform's requests from when it
// passes the group's health check (10 seconds) until the guard removes it, which is ADR-0095's accepted risk.
//
// The source is plain CommonJS, inline (at most 4,096 characters), over the SDK the runtime carries; `make` takes its
// calls as a parameter, so the tests run it against a fake.
//
// UNVERIFIED: that the Lambda runtime carries the ECS, Elastic Load Balancing and SNS clients, the event patterns'
// matching of fields inside arrays, that CloudWatch publishes to a topic whose policy names it as here, and that a target
// outside the VPC takes `AvailabilityZone: all`, follow AWS's documentation; none was checked against an account.

import type { JsonValue } from '@fabrika/provider-contract'
import { AWS_PLATFORM_PATH, awsPlatformBoundaryArn } from './access'
import { AWS_CERTIFICATE_BROKER_RUNTIME, AWS_MAX_INLINE_SOURCE } from './certificate-broker'

/** The guard's function and role, under the platform's names. */
export const AWS_BALANCER_GUARD = 'fabrika-balancer-guard'
/** The topic the guard and the event rules report to; the operator subscribes to it. */
export const AWS_ALERT_TOPIC = 'fabrika-platform-alerts'

/**
 * The guard's source: `index.handler` over the SDK, `make` over any call. It reads the targets before the tasks, so runs
 * may overlap: a target another run registers in between is already among the tasks read, and is never removed.
 * `forwards` counts each group once: DescribeRules names a forward's group twice, as `TargetGroupArn` and in
 * `ForwardConfig`, and a platform rule must forward to exactly one.
 */
export const AWS_BALANCER_GUARD_SOURCE = String.raw`'use strict'
const list = (key) => (process.env[key] || '').split(',').filter(Boolean)
const number = (ip) => ip.split('.').reduce((n, part) => n * 256 + Number(part), 0)
const inside = (ip, cidr) => {
	const [base, bits] = cidr.split('/')
	const size = 2 ** (32 - Number(bits))
	return Math.floor(number(ip) / size) === Math.floor(number(base) / size)
}
const forwards = (rule) => [...new Set((rule.Actions || []).flatMap((a) => [a.TargetGroupArn, ...((a.ForwardConfig || {}).TargetGroups || []).map((g) => g.TargetGroupArn)]))].filter(Boolean)
const hostsOf = (rule) =>
	(rule.Conditions || []).filter((c) => c.Field === 'host-header').flatMap((c) => (c.HostHeaderConfig || {}).Values || c.Values || [])
exports.make = (call) => async () => {
	const [cluster] = list('CLUSTER'), [service] = list('SERVICE'), [group] = list('TARGET_GROUP')
	const [listener] = list('LISTENER'), [topic] = list('TOPIC'), [port] = list('PORT')
	const rules = list('RULES'), hosts = list('HOSTS'), cidrs = list('CIDRS')
	if (!cluster || !service || !group || !listener || !topic || !port || rules.length === 0 || rules.length !== hosts.length || cidrs.length === 0) {
		throw new Error('the guard is not configured')
	}
	const alerts = []
	const targets = ((await call('elb', 'DescribeTargetHealth', { TargetGroupArn: group })).TargetHealthDescriptions || []).map((d) => d.Target)
	const arns = (await call('ecs', 'ListTasks', { cluster, serviceName: service, desiredStatus: 'RUNNING' })).taskArns || []
	const tasks = arns.length === 0 ? [] : (await call('ecs', 'DescribeTasks', { cluster, tasks: arns })).tasks || []
	const own = new Set()
	for (const task of tasks) {
		if (task.lastStatus !== 'RUNNING') continue
		for (const attachment of task.attachments || []) {
			for (const detail of attachment.details || []) {
				if (detail.name === 'privateIPv4Address' && cidrs.some((cidr) => inside(detail.value, cidr))) own.add(detail.value)
			}
		}
	}
	const extra = targets.filter((target) => !own.has(target.Id))
	for (const target of extra) if (!cidrs.some((cidr) => inside(target.Id, cidr))) alerts.push('a foreign target ' + target.Id + ' was in the platform proxy target group; removed')
	const missing = [...own].filter((ip) => !targets.some((target) => target.Id === ip))
	if (extra.length > 0) await call('elb', 'DeregisterTargets', { TargetGroupArn: group, Targets: extra })
	if (missing.length > 0) {
		await call('elb', 'RegisterTargets', { TargetGroupArn: group, Targets: missing.map((Id) => ({ Id, Port: Number(port), AvailabilityZone: 'all' })) })
	}
	const listed = []
	let marker
	do {
		const page = await call('elb', 'DescribeRules', { ListenerArn: listener, PageSize: 400, ...(marker ? { Marker: marker } : {}) })
		listed.push(...(page.Rules || []))
		marker = page.NextMarker
	} while (marker)
	rules.forEach((arn, index) => {
		const rule = listed.find((r) => r.RuleArn === arn)
		const sends = rule ? forwards(rule) : []
		const named = rule ? hostsOf(rule) : []
		if (!rule || rule.Priority !== String(index + 1) || named.length !== 1 || named[0] !== hosts[index] || sends.length !== 1 || sends[0] !== group) {
			alerts.push('the platform rule for ' + hosts[index] + ' is changed, moved or gone')
		}
	})
	for (const rule of listed) {
		if (!rules.includes(rule.RuleArn) && forwards(rule).includes(group)) alerts.push('the rule ' + rule.RuleArn + ' forwards to the platform proxy')
	}
	if (alerts.length > 0) await call('sns', 'Publish', { TopicArn: topic, Subject: 'fabrika: the shared balancer', Message: alerts.join('\n') })
	return { registered: missing, removed: extra.map((target) => target.Id), alerts }
}
exports.handler = (event) => {
	const sdk = { ecs: require('@aws-sdk/client-ecs'), elb: require('@aws-sdk/client-elastic-load-balancing-v2'), sns: require('@aws-sdk/client-sns') }
	const clients = { ecs: new sdk.ecs.ECSClient({}), elb: new sdk.elb.ElasticLoadBalancingV2Client({}), sns: new sdk.sns.SNSClient({}) }
	return exports.make((service, command, input) => clients[service].send(new sdk[service][command + 'Command'](input)))(event)
}
`

export interface AwsBalancerGuardInput {
	readonly accountId: string
	readonly region: string
	/** The platform's cluster and its proxy's service, whose running tasks are the only targets. */
	readonly cluster: string
	readonly service: string
	/** The shared balancer's target group for the platform proxy, its listener and the platform's three rules on it. */
	readonly targetGroupArn: string
	readonly listenerArn: string
	readonly ruleArns: readonly string[]
	/** The platform's hosts, in the rules' order. */
	readonly hosts: readonly string[]
	/** The platform's tasks' subnets: a target outside them is reported. */
	readonly proxyCidrs: readonly string[]
	/** The platform proxy's port, which each target is registered on. */
	readonly port: number
	readonly logRetentionDays: number
}

/** The guard's function, role, log group, its three event rules, the two reporting ones, and the alert topic. */
export function awsBalancerGuardResources(input: AwsBalancerGuardInput): Record<string, JsonValue> {
	if (AWS_BALANCER_GUARD_SOURCE.length > AWS_MAX_INLINE_SOURCE) {
		throw new Error("aws: the balancer guard's source is past CloudFormation's inline bound")
	}
	if (input.ruleArns.length === 0 || input.ruleArns.length !== input.hosts.length) {
		throw new Error("aws: the balancer guard's rules and hosts do not pair")
	}
	const { accountId: a, region: r } = input
	const topic: JsonValue = { Ref: 'AlertTopic' }
	const guard: JsonValue = { 'Fn::GetAtt': ['BalancerGuard', 'Arn'] }
	const clusterArn = `arn:aws:ecs:${r}:${a}:cluster/${input.cluster}`
	const resources: Record<string, JsonValue> = {
		AlertTopic: { Type: 'AWS::SNS::Topic', Properties: { TopicName: AWS_ALERT_TOPIC } },
		BalancerGuardLogGroup: {
			Type: 'AWS::Logs::LogGroup',
			Properties: { LogGroupName: `/aws/lambda/${AWS_BALANCER_GUARD}`, RetentionInDays: input.logRetentionDays },
		},
		BalancerGuardRole: {
			Type: 'AWS::IAM::Role',
			Properties: {
				RoleName: AWS_BALANCER_GUARD,
				Path: AWS_PLATFORM_PATH,
				PermissionsBoundary: awsPlatformBoundaryArn(a),
				AssumeRolePolicyDocument: {
					Version: '2012-10-17',
					Statement: [{ Effect: 'Allow', Principal: { Service: 'lambda.amazonaws.com' }, Action: 'sts:AssumeRole' }],
				},
				Policies: [{
					PolicyName: 'guard',
					PolicyDocument: {
						Version: '2012-10-17',
						Statement: [
							{ Effect: 'Allow', Action: ['ecs:ListTasks'], Resource: '*', Condition: { ArnEquals: { 'ecs:cluster': clusterArn } } },
							{ Effect: 'Allow', Action: ['ecs:DescribeTasks'], Resource: `arn:aws:ecs:${r}:${a}:task/${input.cluster}/*` },
							{ Effect: 'Allow', Action: ['elasticloadbalancing:DescribeTargetHealth', 'elasticloadbalancing:DescribeRules'], Resource: '*' },
							{
								Effect: 'Allow',
								Action: ['elasticloadbalancing:RegisterTargets', 'elasticloadbalancing:DeregisterTargets'],
								Resource: input.targetGroupArn,
							},
							{ Effect: 'Allow', Action: ['sns:Publish'], Resource: topic },
							{
								Effect: 'Allow',
								Action: ['logs:CreateLogStream', 'logs:PutLogEvents'],
								Resource: `arn:aws:logs:${r}:${a}:log-group:/aws/lambda/${AWS_BALANCER_GUARD}:*`,
							},
						],
					},
				}],
			},
		},
		BalancerGuard: {
			Type: 'AWS::Lambda::Function',
			DependsOn: ['BalancerGuardLogGroup'],
			Properties: {
				FunctionName: AWS_BALANCER_GUARD,
				Runtime: AWS_CERTIFICATE_BROKER_RUNTIME,
				Handler: 'index.handler',
				Role: { 'Fn::GetAtt': ['BalancerGuardRole', 'Arn'] },
				Timeout: 30,
				MemorySize: 128,
				// No reserved concurrency, which a new account's quota may not leave room for: runs that overlap are safe,
				// since each reads the targets before the tasks.
				Code: { ZipFile: AWS_BALANCER_GUARD_SOURCE },
				Environment: {
					Variables: {
						CLUSTER: input.cluster,
						SERVICE: input.service,
						TARGET_GROUP: input.targetGroupArn,
						LISTENER: input.listenerArn,
						RULES: input.ruleArns.join(','),
						HOSTS: input.hosts.join(','),
						CIDRS: input.proxyCidrs.join(','),
						PORT: String(input.port),
						TOPIC: topic,
					},
				},
			},
		},
	}
	const api = (source: string, names: readonly string[], detail: Readonly<Record<string, JsonValue>> = {}): JsonValue => ({
		source: [source],
		'detail-type': ['AWS API Call via CloudTrail'],
		detail: { eventSource: [`${source.slice(4)}.amazonaws.com`], eventName: [...names], ...detail },
	})
	const rule = (logical: string, description: string, pattern: JsonValue | null, target: 'guard' | 'topic'): void => {
		resources[logical] = {
			Type: 'AWS::Events::Rule',
			Properties: {
				Description: `fabrika: ${description}`,
				State: 'ENABLED',
				...(pattern === null ? { ScheduleExpression: 'rate(1 minute)' } : { EventPattern: pattern }),
				Targets: [{ Id: target, Arn: target === 'guard' ? guard : topic }],
			},
		}
		if (target === 'guard') {
			resources[`${logical}Invoke`] = {
				Type: 'AWS::Lambda::Permission',
				Properties: {
					FunctionName: { Ref: 'BalancerGuard' },
					Action: 'lambda:InvokeFunction',
					Principal: 'events.amazonaws.com',
					SourceArn: { 'Fn::GetAtt': [logical, 'Arn'] },
				},
			}
		}
	}
	const writes = ['CreateRule', 'ModifyRule', 'SetRulePriorities', 'DeleteRule', 'RegisterTargets', 'DeregisterTargets']
	rule('GuardSchedule', 'the balancer guard, every minute', null, 'guard')
	rule('GuardProxyTasks', "the balancer guard, on the platform proxy's tasks", {
		source: ['aws.ecs'],
		'detail-type': ['ECS Task State Change'],
		detail: { clusterArn: [clusterArn], group: [`service:${input.service}`] },
	}, 'guard')
	rule('GuardWrites', "the balancer guard, on the balancers' and services' writes", {
		$or: [api('aws.elasticloadbalancing', writes), api('aws.ecs', ['CreateService', 'UpdateService'])],
	}, 'guard')
	// Reported as they happen, whatever the guard then finds.
	rule('AlertPlatformRules', "a change of the platform's rules on the shared listener", {
		$or: [
			api('aws.elasticloadbalancing', ['ModifyRule', 'DeleteRule'], { requestParameters: { ruleArn: [...input.ruleArns] } }),
			api('aws.elasticloadbalancing', ['SetRulePriorities'], { requestParameters: { rulePriorities: { ruleArn: [...input.ruleArns] } } }),
			api('aws.elasticloadbalancing', ['CreateRule'], {
				requestParameters: { listenerArn: [input.listenerArn], conditions: { hostHeaderConfig: { values: [...input.hosts] } } },
			}),
			api('aws.elasticloadbalancing', ['CreateRule'], {
				requestParameters: { listenerArn: [input.listenerArn], conditions: { values: [...input.hosts] } },
			}),
		],
	}, 'topic')
	rule('AlertProxyTargets', "a join to the platform proxy's target group", {
		$or: [
			api('aws.ecs', ['CreateService', 'UpdateService'], { requestParameters: { loadBalancers: { targetGroupArn: [input.targetGroupArn] } } }),
			api('aws.elasticloadbalancing', ['RegisterTargets'], {
				requestParameters: { targetGroupArn: [input.targetGroupArn] },
				userIdentity: { sessionContext: { sessionIssuer: { userName: [{ 'anything-but': AWS_BALANCER_GUARD }] } } },
			}),
		],
	}, 'topic')
	// The detection rests on the guard running: a run that fails, or five minutes without one, is reported too.
	const alarm = (logical: string, description: string, metric: string, comparison: string, threshold: number): void => {
		resources[logical] = {
			Type: 'AWS::CloudWatch::Alarm',
			Properties: {
				AlarmDescription: `fabrika: ${description}`,
				Namespace: 'AWS/Lambda',
				MetricName: metric,
				Dimensions: [{ Name: 'FunctionName', Value: { Ref: 'BalancerGuard' } }],
				Statistic: 'Sum',
				Period: 300,
				EvaluationPeriods: 1,
				Threshold: threshold,
				ComparisonOperator: comparison,
				TreatMissingData: metric === 'Invocations' ? 'breaching' : 'notBreaching',
				AlarmActions: [topic],
			},
		}
	}
	alarm('GuardFailing', 'the balancer guard fails', 'Errors', 'GreaterThanOrEqualToThreshold', 1)
	alarm('GuardSilent', 'the balancer guard has not run for five minutes', 'Invocations', 'LessThanThreshold', 1)
	const from = (service: string, logicals: readonly string[]): JsonValue => ({
		Effect: 'Allow',
		Principal: { Service: service },
		Action: 'sns:Publish',
		Resource: topic,
		Condition: { ArnEquals: { 'aws:SourceArn': logicals.map((logical) => ({ 'Fn::GetAtt': [logical, 'Arn'] })) } },
	})
	// EventBridge publishes the two reporting rules' events and CloudWatch the two alarms; besides them only the guard's
	// role, through its own policy.
	resources['AlertTopicPolicy'] = {
		Type: 'AWS::SNS::TopicPolicy',
		Properties: {
			Topics: [topic],
			PolicyDocument: {
				Version: '2012-10-17',
				Statement: [
					from('events.amazonaws.com', ['AlertPlatformRules', 'AlertProxyTargets']),
					from('cloudwatch.amazonaws.com', ['GuardFailing', 'GuardSilent']),
				],
			},
		},
	}
	return resources
}
