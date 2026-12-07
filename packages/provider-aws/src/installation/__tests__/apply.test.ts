// The platform's stacks in order over an in-memory CloudFormation: each stack's input from the outputs before it, the
// database's passwords written once before the database, the images between their stack and the setup's, the setup run
// and awaited before the parameters and the services, a second run changing nothing, a run whose parameters changed
// redeploying the services it did not start again and deleting a withdrawn parameter after the services' stack, and a
// failed setup stopping the run before any service moves.

import { describe, expect, test } from 'bun:test'
import type { CloudFormationClient, StackStatus } from '../../aws/cloudformation'
import type { EcsPlatformService, EcsPlatformTasks, EcsPlatformTaskStart, EcsTaskRun } from '../../aws/ecs'
import { AwsError } from '../../aws/transport'
import { AWS_ACCESS_STACK } from '../access'
import { applyAwsPlatform, AWS_SETUP_STARTED_BY, awsDatabasePassword, type AwsPlatformApplyInput } from '../apply'
import { AWS_BACKUP_COPY_STACK, AWS_BACKUP_STACK, type AwsBackupSettings } from '../backup'
import { AWS_BALANCERS_STACK } from '../balancers'
import { AWS_CEILINGS_STACK } from '../ceilings'
import { AWS_DATABASE_STACK } from '../database'
import { AWS_IMAGES_STACK } from '../images'
import { AWS_NETWORK_STACKS } from '../network'
import type { AwsParametersWritten } from '../parameters'
import { AWS_RUNTIME_STACK } from '../runtime'
import { AWS_SERVICES_STACK, AWS_SETUP_STACK } from '../services'
import { OUTPUTS, PLAN as plan, SETUP_DEFINITION } from './platform-fixture'

const GOVERNANCE: AwsBackupSettings = { lock: 'governance', days: 35, copyRegion: 'eu-west-1' }
const TASK = `arn:aws:ecs:eu-central-1:123456789012:task/fabrika-platform/${'c'.repeat(32)}`
const ORDER = [
	AWS_CEILINGS_STACK,
	AWS_NETWORK_STACKS.apps,
	AWS_NETWORK_STACKS.platform,
	AWS_BALANCERS_STACK,
	AWS_DATABASE_STACK,
	AWS_RUNTIME_STACK,
	AWS_ACCESS_STACK,
	AWS_IMAGES_STACK,
	AWS_SETUP_STACK,
	AWS_SERVICES_STACK,
]

/** Where a fake records what it was asked: the events of the run now using it, which `run` swaps in. */
interface Sink {
	events: string[]
}

const SHARED_OUTPUTS: Readonly<Record<string, string>> = {
	SharedProxyTargetGroupArn: 'arn:aws:elasticloadbalancing:eu-central-1:123456789012:targetgroup/fabri-Share-1A2B3C4D/0123456789abcdef',
	SharedRuleArns: [1, 2, 3].map((n) =>
		`arn:aws:elasticloadbalancing:eu-central-1:123456789012:listener-rule/app/fabrika-apps/0123456789abcdef/fedcba9876543210/00000000000000${n}0`
	).join(','),
}

/** A stack's outputs as `OUTPUTS` names them; the balancers' only those its template declares, the shared ones too. */
function outputsOf(name: string, body: string): Readonly<Record<string, string>> {
	const outputs = OUTPUTS[name] ?? {}
	if (name !== AWS_BALANCERS_STACK) return outputs
	const declared = Object.keys(JSON.parse(body).Outputs ?? {})
	return Object.fromEntries(Object.entries({ ...outputs, ...SHARED_OUTPUTS }).filter(([key]) => declared.includes(key)))
}

/** One account's CloudFormation in memory: every write settles at once, with the outputs `OUTPUTS` names. */
function fakeCloudFormation(events: string[], region = 'eu-central-1') {
	const sink: Sink = { events }
	const where = region === 'eu-central-1' ? '' : ` in ${region}`
	const stacks = new Map<string, { id: string; body: string; status: StackStatus }>()
	const nameOf = (id: string) => [...stacks.entries()].find(([, stack]) => stack.id === id)?.[0] ?? ''
	const client: Pick<CloudFormationClient, 'findStack' | 'describeStack' | 'getTemplate' | 'createStack' | 'updateStack'> = {
		findStack: async (name) => {
			const stack = stacks.get(name)
			return stack === undefined ? null : { stackId: stack.id, status: stack.status }
		},
		describeStack: async (id) => {
			const name = nameOf(id)
			const stack = stacks.get(name)
			if (stack === undefined) throw new Error(`no stack ${id}`)
			return { stackId: id, status: stack.status, outputs: outputsOf(name, stack.body) }
		},
		getTemplate: async (name) => stacks.get(name)?.body ?? '',
		createStack: async ({ name, templateBody }) => {
			const id = `arn:aws:cloudformation:${region}:123456789012:stack/${name}/${stacks.size}`
			stacks.set(name, { id, body: templateBody, status: 'CREATE_COMPLETE' })
			sink.events.push(`create ${name}${where}`)
			return id
		},
		updateStack: async ({ name, templateBody }) => {
			const stack = stacks.get(name)
			if (stack === undefined) throw new Error(`no stack ${name}`)
			stacks.set(name, { ...stack, body: templateBody, status: 'UPDATE_COMPLETE' })
			sink.events.push(`update ${name}${where}`)
			return stack.id
		},
	}
	return { client, stacks, sink }
}

const SERVICES = ['fabrika-platform-iam', 'fabrika-platform-control', 'fabrika-platform-operations', 'fabrika-platform-proxy']

/**
 * ECS for the platform: the setup is started, read while it runs, and stops with `exitCode`; the four services exist
 * as the services' stack created them, each still on the deployment it was created with, until it is redeployed.
 */
interface FakeEcsState {
	exitCode: number | null
	/** Setup tasks an earlier run left running. */
	readonly running: Set<string>
	/** How many task reads to refuse for rate before answering. */
	throttled: number
	readonly started: EcsPlatformTaskStart[]
	readonly services: Map<string, EcsPlatformService>
}

function fakeEcs(events: string[]) {
	const sink: Sink = { events }
	const state: FakeEcsState = { exitCode: 0, running: new Set(), throttled: 0, started: [], services: new Map() }
	const created = new Date(Date.now() - 10 * 60_000)
	for (const name of SERVICES) {
		state.services.set(name, {
			createdAt: created,
			deployments: [{ id: `${name}-first`, status: 'primary', createdAt: created, rolloutState: 'completed' }],
		})
	}
	let deployments = 0
	const tasks: EcsPlatformTasks = {
		runTask: async (start) => {
			state.started.push(start)
			sink.events.push('run setup')
			return { arn: TASK, status: 'pending', exitCode: null, stopCode: null, reason: null }
		},
		describeTask: async (_cluster, arn): Promise<EcsTaskRun> => {
			if (state.throttled > 0) {
				state.throttled -= 1
				throw new AwsError('DescribeTasks', 'ThrottlingException', 400, null, true)
			}
			if (state.running.delete(arn)) {
				sink.events.push(`earlier setup ${arn} stopped`)
				return { arn, status: 'stopped', exitCode: 0, stopCode: 'EssentialContainerExited', reason: null }
			}
			const { exitCode } = state
			return {
				arn,
				status: 'stopped',
				exitCode,
				stopCode: 'EssentialContainerExited',
				reason: exitCode === 0 ? null : 'Essential container in task exited',
			}
		},
		listRunningTasks: async () => [...state.running],
		describeService: async (_cluster, name) => state.services.get(name) ?? null,
		redeployService: async (_cluster, name) => {
			const service = state.services.get(name)
			if (service === undefined) throw new Error(`no service ${name}`)
			deployments += 1
			sink.events.push(`redeploy ${name}`)
			state.services.set(name, {
				createdAt: service.createdAt,
				deployments: [{ id: `${name}-${deployments}`, status: 'primary', createdAt: new Date(), rolloutState: 'completed' }],
			})
		},
	}
	return { tasks, state, sink }
}

function run(
	options: {
		readonly events: string[]
		readonly exitCode?: number | null
		readonly cloudFormation?: ReturnType<typeof fakeCloudFormation>
		/** CloudFormation in AWS Backup's copy region. */
		readonly copyCloudFormation?: ReturnType<typeof fakeCloudFormation>
		readonly plan?: AwsPlatformApplyInput['plan']
		readonly ecs?: ReturnType<typeof fakeEcs>
		readonly parameters?: Partial<AwsParametersWritten>
	},
) {
	const { events } = options
	const cloudFormation = options.cloudFormation ?? fakeCloudFormation(events)
	const copyCloudFormation = options.copyCloudFormation ?? fakeCloudFormation(events, 'eu-west-1')
	const ecs = options.ecs ?? fakeEcs(events)
	// A fake an earlier run used records into this run's events from now on.
	cloudFormation.sink.events = events
	copyCloudFormation.sink.events = events
	ecs.sink.events = events
	ecs.state.exitCode = options.exitCode === undefined ? 0 : options.exitCode
	const { tasks } = ecs
	const started = ecs.state.started
	const written = new Set<string>()
	const lines: string[] = []
	const input: AwsPlatformApplyInput = {
		plan: options.plan ?? plan,
		cloudFormation: cloudFormation.client,
		cloudFormationIn: (region) => {
			if (region !== 'eu-west-1') throw new Error(`no CloudFormation in ${region}`)
			return copyCloudFormation.client
		},
		tasks,
		secrets: {
			putSecretOnce: async (name) => {
				events.push(`password ${name}`)
				if (written.has(name)) return false
				written.add(name)
				return true
			},
			deleteSecret: async (name) => {
				events.push(`delete ${name}`)
				return true
			},
		},
		images: async (state) => {
			events.push(`images ${state.platform.balancerSubnetCidrs.join(',')}`)
			return { services: `sha256:${'a'.repeat(64)}`, proxy: `sha256:${'b'.repeat(64)}` }
		},
		parameters: async (state) => {
			events.push(`parameters ${state.database.host}`)
			return {
				variables: {
					iam: ['FABRIKA_IAM_DATABASE_URL'],
					control: ['FABRIKA_CONTROL_DATABASE_URL'],
					operations: ['FABRIKA_OPERATIONS_DATABASE_URL'],
					proxy: [],
				},
				modifiedAt: {},
				withdrawn: [],
				...options.parameters,
			}
		},
		signal: new AbortController().signal,
		sleep: async () => {},
		log: (line) => lines.push(line),
		newPassword: () => 'A'.repeat(40),
	}
	return { input, cloudFormation, copyCloudFormation, ecs, started, lines, written }
}

describe("the platform's stacks in order", () => {
	test('each stack after the ones it needs; the passwords before the database, the setup before the parameters and the services', async () => {
		const events: string[] = []
		const { input, lines } = run({ events })
		const applied = await applyAwsPlatform(input)
		const passwords = [
			'/fabrika/platform/database/admin-password',
			'/fabrika/platform/database/iam-password',
			'/fabrika/platform/database/control-password',
			'/fabrika/platform/database/operations-password',
		]
		expect(events).toEqual([
			`create ${AWS_CEILINGS_STACK}`,
			`create ${AWS_NETWORK_STACKS.apps}`,
			`create ${AWS_NETWORK_STACKS.platform}`,
			`create ${AWS_BALANCERS_STACK}`,
			...passwords.map((name) => `password ${name}`),
			`create ${AWS_DATABASE_STACK}`,
			`create ${AWS_RUNTIME_STACK}`,
			`create ${AWS_ACCESS_STACK}`,
			`create ${AWS_IMAGES_STACK}`,
			// The images learn the platform balancer's subnets, which the proxy trusts.
			'images 10.81.240.0/24,10.81.241.0/24',
			`create ${AWS_SETUP_STACK}`,
			'run setup',
			`parameters ${OUTPUTS[AWS_DATABASE_STACK]?.['DatabaseHost']}`,
			`create ${AWS_SERVICES_STACK}`,
			// A fresh install: every service started before the last endpoint existed, so each is redeployed once.
			...SERVICES.map((name) => `redeploy ${name}`),
		])
		expect(applied.balancers.platformBalancerDnsName).toBe('fabrika-platform-1234567890.eu-central-1.elb.amazonaws.com')
		expect(lines.at(-1)).toBe(
			'aws: the platform serves; point iam.example.com, control.example.com, operations.example.com at fabrika-platform-1234567890.eu-central-1.elb.amazonaws.com',
		)
		// No password is ever logged, only its parameter's name.
		expect(lines.join('\n')).not.toContain('A'.repeat(40))
	})

	test("the setup runs in the platform's cluster and task subnets, under its group and the database's client group", async () => {
		const { input, started } = run({ events: [] })
		await applyAwsPlatform(input)
		expect(started).toHaveLength(1)
		expect(started[0]).toMatchObject({
			cluster: 'fabrika-platform',
			taskDefinitionArn: SETUP_DEFINITION,
			container: 'setup',
			network: {
				subnets: ['subnet-0123456789abcdef4', 'subnet-0123456789abcdef5'],
				securityGroups: ['sg-0123456789abcdef7', 'sg-0123456789abcdefa'],
				publicIp: true,
			},
			startedBy: AWS_SETUP_STARTED_BY,
		})
	})

	test('a second run creates nothing and writes no password again; the setup runs again, as on every upgrade', async () => {
		const first: string[] = []
		const once = run({ events: first })
		await applyAwsPlatform(once.input)
		const second: string[] = []
		const again = run({ events: second, cloudFormation: once.cloudFormation, ecs: once.ecs })
		// The same account: its parameters exist.
		for (const name of once.written) again.written.add(name)
		await applyAwsPlatform(again.input)
		expect(second.filter((event) => event.startsWith('create ') || event.startsWith('update '))).toEqual([])
		expect(second).toContain('run setup')
		// Every service's deployment now postdates every endpoint: none is redeployed again.
		expect(second.filter((event) => event.startsWith('redeploy '))).toEqual([])
		expect(again.lines.filter((line) => line.startsWith('aws: wrote'))).toEqual([])
		expect([...once.cloudFormation.stacks.keys()]).toEqual(ORDER)
	})

	test('a run whose parameters changed under a service it did not start again redeploys it; a withdrawn one goes after the stack', async () => {
		const first: string[] = []
		const once = run({ events: first })
		await applyAwsPlatform(once.input)
		const AUDIT = '/fabrika/platform/iam/FABRIKA_IAM_AUDIT_RETENTION_DAYS'
		// A minute on: an upgrade that changes a retention and no image (or one rerun after an earlier run stopped past its
		// writes: Parameter Store dates them either way). IAM's audit retention is withdrawn (its name leaves the services'
		// stack) and its sign-in retention rewritten, Control's log retention too; Control's tasks happen to have started since.
		const later = Date.now() + 60_000
		const control = once.ecs.state.services.get('fabrika-platform-control')
		if (control === undefined) throw new Error('no control')
		once.ecs.state.services.set('fabrika-platform-control', {
			createdAt: control.createdAt,
			deployments: [{ id: 'control-later', status: 'primary', createdAt: new Date(later + 1000), rolloutState: 'completed' }],
		})
		const second: string[] = []
		const again = run({
			events: second,
			cloudFormation: once.cloudFormation,
			ecs: once.ecs,
			parameters: {
				variables: { iam: [], control: ['FABRIKA_CONTROL_DATABASE_URL'], operations: ['FABRIKA_OPERATIONS_DATABASE_URL'], proxy: [] },
				modifiedAt: { iam: new Date(later), control: new Date(later), operations: new Date(0), proxy: new Date(0) },
				withdrawn: [AUDIT],
			},
		})
		for (const name of once.written) again.written.add(name)
		await applyAwsPlatform(again.input)
		expect(second.slice(second.indexOf(`parameters ${OUTPUTS[AWS_DATABASE_STACK]?.['DatabaseHost']}`))).toEqual([
			`parameters ${OUTPUTS[AWS_DATABASE_STACK]?.['DatabaseHost']}`,
			`update ${AWS_SERVICES_STACK}`,
			// Deleted only once the services' stack no longer names it.
			`delete ${AUDIT}`,
			// IAM still runs the tasks that read the values before; Control's started after the write.
			'redeploy fabrika-platform-iam',
		])
		expect(again.lines).toContain(`aws: deleted ${AUDIT}, which no task names any more`)
	})

	test('a failed setup stops the run before the parameters and the services, naming its exit and stop code', async () => {
		const events: string[] = []
		const { input } = run({ events, exitCode: 1 })
		await expect(applyAwsPlatform(input)).rejects.toThrow(`aws: the database setup ${TASK} failed (exit code 1; EssentialContainerExited;`)
		expect(events.at(-1)).toBe('run setup')
		const unrun = run({ events: [], exitCode: null })
		await expect(applyAwsPlatform(unrun.input)).rejects.toThrow('no exit code')
	})

	test("an earlier run's setup still running is awaited before this run's starts; a throttled read is read again", async () => {
		const events: string[] = []
		const ecs = fakeEcs(events)
		const EARLIER = `arn:aws:ecs:eu-central-1:123456789012:task/fabrika-platform/${'d'.repeat(32)}`
		ecs.state.running.add(EARLIER)
		ecs.state.throttled = 1
		const { input, lines } = run({ events, ecs })
		await applyAwsPlatform(input)
		expect(events.slice(events.indexOf(`create ${AWS_SETUP_STACK}`), events.indexOf('run setup') + 1)).toEqual([
			`create ${AWS_SETUP_STACK}`,
			`earlier setup ${EARLIER} stopped`,
			'run setup',
		])
		expect(lines).toContain(`aws: waiting for the database setup ${EARLIER} an earlier run started`)
		expect(ecs.state.throttled).toBe(0)
		expect(lines).toContain('aws: the database setup is done')
	})

	test('a service whose deployment came after every endpoint is not redeployed', async () => {
		const events: string[] = []
		const ecs = fakeEcs(events)
		// IAM was redeployed by an earlier run that stopped before the others.
		const iam = ecs.state.services.get('fabrika-platform-iam')
		if (iam === undefined) throw new Error('no iam')
		ecs.state.services.set('fabrika-platform-iam', {
			createdAt: iam.createdAt,
			deployments: [{ id: 'later', status: 'primary', createdAt: new Date(), rolloutState: 'completed' }],
		})
		const { input } = run({ events, ecs })
		await applyAwsPlatform(input)
		expect(events.filter((event) => event.startsWith('redeploy '))).toEqual(SERVICES.slice(1).map((name) => `redeploy ${name}`))
	})

	test('the proxy, created after the three settled, is left alone; the three that dial each other are redeployed', async () => {
		const events: string[] = []
		const ecs = fakeEcs(events)
		const proxy = ecs.state.services.get('fabrika-platform-proxy')
		if (proxy === undefined) throw new Error('no proxy')
		// As the stack creates it: after the three, past the minute's margin from the last of them.
		const after = new Date(proxy.createdAt.getTime() + 5 * 60_000)
		ecs.state.services.set('fabrika-platform-proxy', {
			createdAt: after,
			deployments: [{ id: 'proxy-first', status: 'primary', createdAt: after, rolloutState: 'completed' }],
		})
		const { input } = run({ events, ecs })
		await applyAwsPlatform(input)
		expect(events.filter((event) => event.startsWith('redeploy '))).toEqual(SERVICES.slice(0, 3).map((name) => `redeploy ${name}`))
	})

	test("a release changing a ceiling, applied with the sidecar workflow's role, stops before any other stack and names the operator's run", async () => {
		const events: string[] = []
		const first = run({ events })
		await applyAwsPlatform(first.input)
		// The ceilings stack holds another template than this release renders.
		const held = first.cloudFormation.stacks.get(AWS_CEILINGS_STACK)
		if (held === undefined) throw new Error('no ceilings stack')
		first.cloudFormation.stacks.set(AWS_CEILINGS_STACK, { ...held, body: '{"Resources":{}}' })
		const later: string[] = []
		const second = run({ events: later, cloudFormation: first.cloudFormation, ecs: first.ecs })
		// The platform's ceiling denies the workflow's role every write to that stack.
		const refused = {
			...second.input,
			cloudFormation: {
				...second.input.cloudFormation,
				updateStack: async (): Promise<string> => {
					throw new AwsError('UpdateStack', 'AccessDenied', 403, null, false)
				},
			},
		}
		await expect(applyAwsPlatform(refused)).rejects.toThrow('run this upgrade once with administrator credentials of your own')
		expect(later).toEqual([])
	})

	test("AWS Backup: the copy region's vault, then the backup stack, after the database; a second run only reads them", async () => {
		const backedUp = { ...plan, backup: GOVERNANCE }
		const events: string[] = []
		const once = run({ events, plan: backedUp })
		await applyAwsPlatform(once.input)
		const database = events.indexOf(`create ${AWS_DATABASE_STACK}`)
		expect(events.slice(database, database + 4)).toEqual([
			`create ${AWS_DATABASE_STACK}`,
			`create ${AWS_BACKUP_COPY_STACK} in eu-west-1`,
			`create ${AWS_BACKUP_STACK}`,
			`create ${AWS_RUNTIME_STACK}`,
		])
		expect([...once.copyCloudFormation.stacks.keys()]).toEqual([AWS_BACKUP_COPY_STACK])
		// Its selection names the database instance the database stack answered.
		const body = JSON.parse(once.cloudFormation.stacks.get(AWS_BACKUP_STACK)?.body ?? '{}')
		expect(body.Resources.Selection.Properties.BackupSelection.Resources).toEqual([
			'arn:aws:rds:eu-central-1:123456789012:db:fabrika-database-abcdefgh',
		])
		const second: string[] = []
		const again = run({
			events: second,
			plan: backedUp,
			cloudFormation: once.cloudFormation,
			copyCloudFormation: once.copyCloudFormation,
			ecs: once.ecs,
		})
		for (const name of once.written) again.written.add(name)
		await applyAwsPlatform(again.input)
		expect(second.filter((event) => event.startsWith('create ') || event.startsWith('update '))).toEqual([])
		// Without AWS Backup no stack of it is applied, in either region.
		const none: string[] = []
		const without = run({ events: none })
		await applyAwsPlatform(without.input)
		expect(none.filter((event) => event.includes('backup'))).toEqual([])
	})

	test("a changed backup stack under the sidecar workflow's role is refused, naming the stack and the operator's run", async () => {
		const first = run({ events: [], plan: { ...plan, backup: GOVERNANCE } })
		await applyAwsPlatform(first.input)
		const later: string[] = []
		const second = run({
			events: later,
			plan: { ...plan, backup: { ...GOVERNANCE, lock: 'compliance' } },
			cloudFormation: first.cloudFormation,
			copyCloudFormation: first.copyCloudFormation,
			ecs: first.ecs,
		})
		const copy = first.copyCloudFormation.client
		const refused = {
			...second.input,
			cloudFormationIn: () => ({
				...copy,
				updateStack: async (): Promise<string> => {
					throw new AwsError('UpdateStack', 'AccessDenied', 403, null, false)
				},
			}),
		}
		await expect(applyAwsPlatform(refused)).rejects.toThrow(
			`aws: AWS refused these credentials a write to ${AWS_BACKUP_COPY_STACK}. The sidecar workflow's role is never allowed one`,
		)
		expect(later.filter((event) => event.startsWith('update '))).toEqual([])
	})

	test('overlapping networks are refused before anything is sent', async () => {
		const events: string[] = []
		const { input } = run({ events })
		await expect(applyAwsPlatform({ ...input, plan: { ...plan, vpcCidrs: { apps: '10.80.0.0/16', platform: '10.80.0.0/16' } } })).rejects.toThrow(
			'overlap',
		)
		expect(events).toEqual([])
	})
})

describe('one balancer for the platform and the applications (ADR-0095)', () => {
	const template = (cloudFormation: ReturnType<typeof fakeCloudFormation>, name: string) => JSON.parse(cloudFormation.stacks.get(name)?.body ?? '{}')
	const proxyService = (cloudFormation: ReturnType<typeof fakeCloudFormation>) => template(cloudFormation, AWS_SERVICES_STACK).Resources.ProxyService

	test("a shared install: no platform balancer, the guard beside the services, the hosts pointed at the applications' balancer", async () => {
		const { input, cloudFormation, lines } = run({ events: [], plan: { ...plan, platformBalancer: 'shared' } })
		await applyAwsPlatform(input)
		expect(template(cloudFormation, AWS_BALANCERS_STACK).Resources.PlatformBalancer).toBeUndefined()
		expect(proxyService(cloudFormation).Properties.LoadBalancers).toEqual([])
		expect(template(cloudFormation, AWS_SERVICES_STACK).Resources.BalancerGuard).toBeDefined()
		// The proxy admits the shared balancer's subnets alone, and Control may not touch the platform's rules.
		const runtime = JSON.stringify(template(cloudFormation, AWS_RUNTIME_STACK).Resources)
		expect(runtime).toContain('SharedBalancerIngress0Requests')
		expect(runtime).not.toContain('the platform balancer')
		expect(template(cloudFormation, AWS_ACCESS_STACK).Resources.ControlPolicy4.Properties.PolicyDocument.Statement).toContainEqual({
			Effect: 'Deny',
			Action: ['elasticloadbalancing:ModifyRule', 'elasticloadbalancing:DeleteRule', 'elasticloadbalancing:SetRulePriorities'],
			Resource: (SHARED_OUTPUTS['SharedRuleArns'] ?? '').split(','),
		})
		expect(lines).toContain(
			'aws: the platform serves; point iam.example.com, control.example.com, operations.example.com at fabrika-apps-1234567890.eu-central-1.elb.amazonaws.com',
		)
		expect(lines.at(-1)).toContain('fabrika-platform-alerts')
	})

	test('the migration: both keeps the two balancers; shared then retires the platform one after nothing names it', async () => {
		const cloudFormation = fakeCloudFormation([])
		const ecs = fakeEcs([])
		await applyAwsPlatform(run({ events: [], cloudFormation, ecs }).input)
		const both = run({ events: [], cloudFormation, ecs, plan: { ...plan, platformBalancer: 'both' } })
		await applyAwsPlatform(both.input)
		expect(template(cloudFormation, AWS_BALANCERS_STACK).Resources.PlatformBalancer).toBeDefined()
		expect(template(cloudFormation, AWS_BALANCERS_STACK).Resources.SharedIamRule).toBeDefined()
		expect(proxyService(cloudFormation).Properties.LoadBalancers).toHaveLength(1)
		expect(template(cloudFormation, AWS_SERVICES_STACK).Resources.BalancerGuard).toBeDefined()
		expect(both.lines.join('\n')).toContain('--platform-balancer=shared')

		const events: string[] = []
		await applyAwsPlatform(run({ events, cloudFormation, ecs, plan: { ...plan, platformBalancer: 'shared' } }).input)
		const stacks = events.filter((event) => event.startsWith('update '))
		// The services leave the old target group first; only then does the proxy's group stop admitting the old balancer,
		// and the old balancer goes last. Before that, the runtime is unchanged: the proxy keeps passing its health checks.
		expect(stacks.slice(-3)).toEqual([`update ${AWS_SERVICES_STACK}`, `update ${AWS_RUNTIME_STACK}`, `update ${AWS_BALANCERS_STACK}`])
		expect(stacks.filter((event) => event === `update ${AWS_RUNTIME_STACK}`)).toHaveLength(1)
		// An empty list, which CloudFormation applies as a change, where an absent property may be left as it was.
		expect(proxyService(cloudFormation).Properties.LoadBalancers).toEqual([])
		expect(template(cloudFormation, AWS_BALANCERS_STACK).Resources.PlatformBalancer).toBeUndefined()
		expect(template(cloudFormation, AWS_BALANCERS_STACK).Resources.SharedIamRule).toBeDefined()
	})
})

describe('awsDatabasePassword', () => {
	test('forty letters and digits, a new one each time', () => {
		const passwords = Array.from({ length: 20 }, () => awsDatabasePassword())
		for (const password of passwords) expect(password).toMatch(/^[A-Za-z0-9]{40}$/)
		expect(new Set(passwords).size).toBe(passwords.length)
	})
})
