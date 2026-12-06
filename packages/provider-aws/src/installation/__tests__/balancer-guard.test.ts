// The shared balancer's guard (ADR-0095), its own source run as Lambda would load it (CommonJS) against fake calls: it
// registers the platform proxy's running tasks, removes every other target and reports one from outside the platform's
// tasks' subnets, reports a platform rule changed, moved or gone and any other rule forwarding to the proxy's group, and
// refuses to run unconfigured. And its resources: the role's grants, the schedule and the event rules, the alert topic.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { awsPlatformBoundaryArn } from '../access'
import { AWS_ALERT_TOPIC, AWS_BALANCER_GUARD, AWS_BALANCER_GUARD_SOURCE, awsBalancerGuardResources } from '../balancer-guard'
import { AWS_MAX_INLINE_SOURCE } from '../certificate-broker'

const GROUP = 'arn:aws:elasticloadbalancing:eu-central-1:123456789012:targetgroup/fabri-Share-1A2B3C4D/0123456789abcdef'
const LISTENER = 'arn:aws:elasticloadbalancing:eu-central-1:123456789012:listener/app/fabrika-apps/0123456789abcdef/fedcba9876543210'
const RULE = (n: number) => `${LISTENER.replace(':listener/', ':listener-rule/')}/00000000000000${n}0`
const HOSTS = ['iam.example.com', 'control.example.com', 'operations.example.com']
const TOPIC = 'arn:aws:sns:eu-central-1:123456789012:fabrika-platform-alerts'
const ENV: Readonly<Record<string, string>> = {
	CLUSTER: 'fabrika-platform',
	SERVICE: 'fabrika-platform-proxy',
	TARGET_GROUP: GROUP,
	LISTENER,
	RULES: [RULE(1), RULE(2), RULE(3)].join(','),
	HOSTS: HOSTS.join(','),
	CIDRS: '10.81.0.0/20,10.81.16.0/20',
	PORT: '8080',
	TOPIC,
}

type Call = (service: string, command: string, input: Readonly<Record<string, unknown>>) => Promise<unknown>
type Handler = (event: unknown) => Promise<unknown>
let directory = ''
let make: (call: Call) => Handler = () => async () => undefined

beforeAll(async () => {
	directory = mkdtempSync(join(tmpdir(), 'fabrika-guard-'))
	const file = join(directory, 'index.cjs')
	writeFileSync(file, AWS_BALANCER_GUARD_SOURCE)
	const loaded: unknown = await import(file)
	const exported: unknown = Reflect.get(Object(loaded), 'make') ?? Reflect.get(Object(Reflect.get(Object(loaded), 'default')), 'make')
	if (typeof exported !== 'function') throw new Error('the guard exports no make')
	make = (call) => {
		const handler: unknown = Reflect.apply(exported, undefined, [call])
		if (typeof handler !== 'function') throw new Error('make answers no handler')
		return (event) => Promise.resolve(Reflect.apply(handler, undefined, [event]))
	}
})

afterAll(() => {
	rmSync(directory, { recursive: true, force: true })
	for (const key of Object.keys(ENV)) delete process.env[key]
})

// DescribeRules' shape for a forward to one group: the group twice, as `TargetGroupArn` and in `ForwardConfig`.
const forward = (group: string) => ({
	Type: 'forward',
	TargetGroupArn: group,
	ForwardConfig: { TargetGroups: [{ TargetGroupArn: group, Weight: 1 }], TargetGroupStickinessConfig: { Enabled: false } },
})
const rule = (n: number, host: string, group = GROUP, priority = String(n)) => ({
	RuleArn: RULE(n),
	Priority: priority,
	Conditions: [{ Field: 'host-header', HostHeaderConfig: { Values: [host] } }],
	Actions: [forward(group)],
})
const task = (ip: string, lastStatus = 'RUNNING') => ({ lastStatus, attachments: [{ details: [{ name: 'privateIPv4Address', value: ip }] }] })

/** A fake account: the proxy's tasks, the group's targets and the listener's rules; every call recorded. */
function account(state: { tasks: unknown[]; targets: string[]; rules: unknown[] }) {
	const calls: { command: string; input: Readonly<Record<string, unknown>> }[] = []
	const call: Call = async (_service, command, input) => {
		calls.push({ command, input })
		if (command === 'ListTasks') return { taskArns: state.tasks.map((_, n) => `task-${n}`) }
		if (command === 'DescribeTasks') return { tasks: state.tasks }
		if (command === 'DescribeTargetHealth') {
			return { TargetHealthDescriptions: state.targets.map((Id) => ({ Target: { Id, Port: 8080, AvailabilityZone: 'all' } })) }
		}
		if (command === 'DescribeRules') return { Rules: state.rules }
		return {}
	}
	return { calls, call, of: (command: string) => calls.filter((c) => c.command === command).map((c) => c.input) }
}
const PLATFORM_RULES = [rule(1, HOSTS[0] ?? ''), rule(2, HOSTS[1] ?? ''), rule(3, HOSTS[2] ?? '')]

describe("the shared balancer's guard", () => {
	beforeAll(() => Object.assign(process.env, ENV))

	test('fits inline in a template', () => {
		expect(AWS_BALANCER_GUARD_SOURCE.length).toBeLessThanOrEqual(AWS_MAX_INLINE_SOURCE)
	})

	test("registers each running proxy task in every zone, removes a stopped one's address, and reports nothing", async () => {
		const fake = account({ tasks: [task('10.81.0.10'), task('10.81.16.11', 'PENDING')], targets: ['10.81.0.99'], rules: PLATFORM_RULES })
		expect(await make(fake.call)({})).toEqual({ registered: ['10.81.0.10'], removed: ['10.81.0.99'], alerts: [] })
		expect(fake.of('RegisterTargets')).toEqual([{ TargetGroupArn: GROUP, Targets: [{ Id: '10.81.0.10', Port: 8080, AvailabilityZone: 'all' }] }])
		expect(fake.of('ListTasks')).toEqual([{ cluster: 'fabrika-platform', serviceName: 'fabrika-platform-proxy', desiredStatus: 'RUNNING' }])
		expect(fake.of('Publish')).toEqual([])
	})

	test("an application's task joined to the group is removed and reported", async () => {
		const fake = account({ tasks: [task('10.81.0.10')], targets: ['10.81.0.10', '10.80.0.7'], rules: PLATFORM_RULES })
		const answer = await make(fake.call)({})
		expect(answer).toMatchObject({ registered: [], removed: ['10.80.0.7'] })
		expect(fake.of('DeregisterTargets')).toEqual([{ TargetGroupArn: GROUP, Targets: [{ Id: '10.80.0.7', Port: 8080, AvailabilityZone: 'all' }] }])
		expect(fake.of('Publish')).toEqual([{ TopicArn: TOPIC, Subject: 'fabrika: the shared balancer', Message: expect.stringContaining('10.80.0.7') }])
	})

	test('reads the targets before the tasks, so an overlapping run never removes a target another run just registered', async () => {
		const fake = account({ tasks: [task('10.81.0.10')], targets: [], rules: PLATFORM_RULES })
		await make(fake.call)({})
		const order = fake.calls.map((c) => c.command)
		expect(order.indexOf('DescribeTargetHealth')).toBeLessThan(order.indexOf('ListTasks'))
	})

	test("a task's address outside the platform's subnets is never registered", async () => {
		const fake = account({ tasks: [task('10.80.0.5')], targets: [], rules: PLATFORM_RULES })
		expect(await make(fake.call)({})).toMatchObject({ registered: [] })
	})

	test('a platform rule moved, changed or gone, or another rule forwarding to the group, is reported', async () => {
		const cases = [
			[rule(1, HOSTS[0] ?? '', GROUP, '5'), rule(2, HOSTS[1] ?? ''), rule(3, HOSTS[2] ?? '')],
			[rule(1, 'evil.example.com'), rule(2, HOSTS[1] ?? ''), rule(3, HOSTS[2] ?? '')],
			[rule(1, HOSTS[0] ?? '', GROUP.replace('Share', 'Other')), rule(2, HOSTS[1] ?? ''), rule(3, HOSTS[2] ?? '')],
			[rule(2, HOSTS[1] ?? ''), rule(3, HOSTS[2] ?? '')],
			[...PLATFORM_RULES, { ...rule(9, 'app.example.com'), RuleArn: RULE(9) }],
		]
		for (const rules of cases) {
			const fake = account({ tasks: [], targets: [], rules })
			const answer = await make(fake.call)({})
			expect(answer).toMatchObject({ alerts: [expect.any(String)] })
			expect(fake.of('Publish')).toHaveLength(1)
		}
	})

	test('a healthy listener in the shape DescribeRules returns raises nothing; a forward split with another group does', async () => {
		const quiet = account({ tasks: [task('10.81.0.10')], targets: ['10.81.0.10'], rules: PLATFORM_RULES })
		expect(await make(quiet.call)({})).toEqual({ registered: [], removed: [], alerts: [] })
		expect(quiet.of('Publish')).toEqual([])
		const other = GROUP.replace('Share', 'Other')
		const split = {
			...rule(1, HOSTS[0] ?? ''),
			Actions: [{ Type: 'forward', ForwardConfig: { TargetGroups: [{ TargetGroupArn: GROUP, Weight: 1 }, { TargetGroupArn: other, Weight: 1 }] } }],
		}
		const loud = account({ tasks: [], targets: [], rules: [split, ...PLATFORM_RULES.slice(1)] })
		expect(await make(loud.call)({})).toMatchObject({ alerts: [expect.stringContaining(HOSTS[0] ?? '')] })
	})

	test('reads every page of the rules', async () => {
		const pages = [{ Rules: PLATFORM_RULES.slice(0, 2), NextMarker: 'm' }, { Rules: PLATFORM_RULES.slice(2) }]
		const fake = account({ tasks: [], targets: [], rules: [] })
		const call: Call = async (service, command, input) => (command === 'DescribeRules' ? pages.shift() : fake.call(service, command, input))
		expect(await make(call)({})).toMatchObject({ alerts: [] })
	})

	test('refuses to run unconfigured', async () => {
		delete process.env['RULES']
		await expect(make(account({ tasks: [], targets: [], rules: [] }).call)({})).rejects.toThrow('not configured')
		process.env['RULES'] = ENV['RULES']
	})
})

describe("the guard's resources", () => {
	const resources = JSON.parse(JSON.stringify(awsBalancerGuardResources({
		accountId: '123456789012',
		region: 'eu-central-1',
		cluster: 'fabrika-platform',
		service: 'fabrika-platform-proxy',
		targetGroupArn: GROUP,
		listenerArn: LISTENER,
		ruleArns: [RULE(1), RULE(2), RULE(3)],
		hosts: HOSTS,
		proxyCidrs: ['10.81.0.0/20', '10.81.16.0/20'],
		port: 8080,
		logRetentionDays: 30,
	})))

	test("its role registers on the shared group alone, under the platform's boundary", () => {
		const role = resources.BalancerGuardRole.Properties
		expect(role.RoleName).toBe(AWS_BALANCER_GUARD)
		expect(role.PermissionsBoundary).toBe(awsPlatformBoundaryArn('123456789012'))
		const statements: { Effect: string; Action: string[]; Resource: unknown }[] = role.Policies[0].PolicyDocument.Statement
		const writes = statements.filter((s) => s.Action.some((action) => /Register|Deregister/.test(action)))
		expect(writes).toEqual([{
			Effect: 'Allow',
			Action: ['elasticloadbalancing:RegisterTargets', 'elasticloadbalancing:DeregisterTargets'],
			Resource: GROUP,
		}])
	})

	test('it runs every minute, on the proxy tasks, and on writes; two rules report straight to the topic', () => {
		expect(resources.GuardSchedule.Properties.ScheduleExpression).toBe('rate(1 minute)')
		expect(resources.GuardProxyTasks.Properties.EventPattern.detail).toEqual({
			clusterArn: ['arn:aws:ecs:eu-central-1:123456789012:cluster/fabrika-platform'],
			group: ['service:fabrika-platform-proxy'],
		})
		for (const logical of ['GuardSchedule', 'GuardProxyTasks', 'GuardWrites']) {
			expect(resources[`${logical}Invoke`].Properties.SourceArn).toEqual({ 'Fn::GetAtt': [logical, 'Arn'] })
		}
		const joins = JSON.stringify(resources.AlertProxyTargets.Properties.EventPattern)
		expect(joins).toContain(GROUP)
		expect(joins).toContain('CreateService')
		expect(JSON.stringify(resources.AlertPlatformRules.Properties.EventPattern)).toContain(RULE(1))
		expect(resources.AlertPlatformRules.Properties.Targets).toEqual([{ Id: 'topic', Arn: { Ref: 'AlertTopic' } }])
		expect(resources.AlertTopic.Properties.TopicName).toBe(AWS_ALERT_TOPIC)
	})

	test('a failing or silent guard raises an alarm on the topic; no reserved concurrency to outgrow a new account', () => {
		expect(resources.GuardFailing.Properties).toMatchObject({ MetricName: 'Errors', Threshold: 1, AlarmActions: [{ Ref: 'AlertTopic' }] })
		expect(resources.GuardSilent.Properties).toMatchObject({
			MetricName: 'Invocations',
			ComparisonOperator: 'LessThanThreshold',
			TreatMissingData: 'breaching',
			AlarmActions: [{ Ref: 'AlertTopic' }],
		})
		const principals = resources.AlertTopicPolicy.Properties.PolicyDocument.Statement.map((s: { Principal: { Service: string } }) =>
			s.Principal.Service
		)
		expect(principals).toEqual(['events.amazonaws.com', 'cloudwatch.amazonaws.com'])
		expect(resources.BalancerGuard.Properties.ReservedConcurrentExecutions).toBeUndefined()
	})
})
