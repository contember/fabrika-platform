// The platform's stacks in the order each needs the one before (the AWS idea's checklist, step 11, the commands'
// step): what `platform install` and `platform upgrade` both run, with the operator's own credentials. Every step is
// idempotent, so an install that stopped part way (a stack still settling, a refused call) is resumed by running it
// again, and an upgrade is the same run over a newer release.
//
// 0. The installation's ceilings (`ceilings.ts`): the boundary every platform role names, and the applications'. The
//    sidecar workflow's role may only read that stack, so a release that changes a ceiling stops there, naming the
//    operator's own run that applies it.
// 1. The two networks, then the balancers over them (the platform's certificates already issued).
// 2. The database's passwords, each written once: the master's is what the instance was created with, which the setup
//    logs in with, so a later run never replaces it; a service's the setup sets, but nothing needs it to change.
// 3. The database, the services' foundation (`runtime.ts`) and access (`access.ts`, Control's role). With AWS Backup
//    chosen, between the database and the foundation: the copy region's vault, then the backup stack (`backup.ts`),
//    both like the ceilings the operator's alone.
// 4. The images: their repositories and build project, then the release's two images, by digest (`images`).
// 5. The database setup's stack, then its task, run in the platform's network and awaited: it exits 0 or the run stops.
//    A setup an earlier run started and left running is awaited first, so two never race on one role. On an upgrade
//    the setup runs before any service moves to the new release, so its users and databases exist before the new
//    release's migrations. What has moved by then: the stacks before it (access among them, so Control's role and
//    boundary are the new release's while the old Control still runs) and the images, which nothing runs yet.
// 6. Each task's parameters (`parameters`), then the services' stack. The parameters are written before the services
//    update, so a services update CloudFormation rolls back restarts the old release's tasks with the new values. A
//    parameter withdrawn is deleted only after the services' stack stopped naming it.
// 7. The services' Service Connect names and parameters. A task resolves only the endpoints that existed when its
//    service deployed, and the three services dial each other, so on a fresh install the ones created before the last
//    cannot reach it. A task also reads its parameters only when it starts, so one whose parameters changed after it
//    started (an upgrade that changes a choice and no image, an earlier run stopped after its writes, a value set by
//    hand) holds the old values. Every platform service whose current deployment started before the three all existed
//    (and a minute's margin), or before its parameters were last written (Parameter Store's clock against ECS's, both
//    AWS's), is redeployed once and awaited. An upgrade's services were created long before, so it redeploys only
//    those whose parameters changed under them.
//
// What the images are built from and what each task's parameters hold are this module's callers' (the release's
// commit, `installation-init`'s environment): the order is this module's alone. A read refused for rate or with a
// lost answer is read again at the next poll; a refused write stops the run, which a later run resumes.
//
// UNVERIFIED: that a database's stack settles within the hour this waits, that `RunTask` from the operator's
// credentials places the setup in the platform's cluster as named, and that a task resolves only the endpoints its
// service's deployment saw (ECS's Service Connect guide says so); none was checked against an account.

import { PLATFORM_SERVICES } from '@fabrika/installation-init'
import type { CloudFormationClient } from '../aws/cloudformation'
import { type EcsPlatformService, type EcsPlatformTasks, type EcsTaskRun, TASK_DEFINITION_ARN } from '../aws/ecs'
import type { SsmPlatformSecrets } from '../aws/ssm'
import { AwsError } from '../aws/transport'
import { type AwsStack, ensureStack, readAgainLater, UNREAD } from '../stack'
import { AWS_PLATFORM_CLUSTER, type AwsAccessInput, awsAccessStack } from './access'
import { AWS_BACKUP_COPY_STACK, AWS_BACKUP_STACK, awsBackupCopyStack, type AwsBackupSettings, awsBackupStack } from './backup'
import { AWS_ALERT_TOPIC } from './balancer-guard'
import {
	AWS_BALANCERS_STACK,
	AWS_PLATFORM_SERVICES,
	type AwsBalancersInput,
	type AwsBalancersOutputs,
	awsBalancersOutputs,
	awsBalancersStack,
	type AwsPlatformBalancer,
	awsPlatformHostsTarget,
	type AwsPlatformRecord,
} from './balancers'
import { AWS_CEILINGS_STACK, awsCeilingsStack } from './ceilings'
import {
	AWS_DATABASE_ADMIN_PASSWORD_PARAMETER,
	AWS_DATABASE_SERVICES,
	type AwsDatabaseOutputs,
	awsDatabaseOutputs,
	awsDatabasePasswordParameter,
	type AwsDatabaseSettings,
	awsDatabaseStack,
} from './database'
import { awsImagesStack } from './images'
import { type AwsNetworkLayout, awsNetworkLayout, type AwsNetworkOutputs, awsNetworkOutputs, awsNetworkStack, checkAwsNetworksApart } from './network'
import type { AwsParametersWritten } from './parameters'
import { AWS_PLATFORM_SERVICE_TASKS, type AwsBucketVersioning, type AwsRuntimeOutputs, awsRuntimeOutputs, awsRuntimeStack } from './runtime'
import { awsDatabaseSetupRun, awsPlatformServiceName, type AwsServicesInput, awsServicesStack, awsSetupStack } from './services'

/** How long a stack that creates or modifies the database instance is waited for. */
export const AWS_DATABASE_STACK_TIMEOUT_MS = 60 * 60 * 1000
/** How often the setup's task is read, and how long it is waited for. */
export const AWS_SETUP_POLL_MS = 10_000
export const AWS_SETUP_TIMEOUT_MS = 20 * 60 * 1000
/** Who the setup's task is started by: what an earlier run's setup still running is found by (`ListTasks`). */
export const AWS_SETUP_STARTED_BY = 'fabrika-platform-setup'
/** The setup's container, whose exit code decides the run. */
const SETUP_CONTAINER = 'setup'
/** How often a redeployed service is read, and how long its rollout is waited for. */
export const AWS_ROLLOUT_POLL_MS = 15_000
export const AWS_ROLLOUT_TIMEOUT_MS = 30 * 60 * 1000
/** How long after the last service's creation a deployment still counts as one that may not have seen it. */
const ENDPOINT_MARGIN_MS = 60_000
/** A generated password's length and alphabet: letters and digits alone (`database.ts`). */
const PASSWORD_LENGTH = 40
const PASSWORD_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'

/** What the operator chose: where the installation is, its two address ranges, and its hosts and certificates. */
export interface AwsPlatformPlan {
	readonly accountId: string
	readonly region: string
	/** Each network's /16 (`network.ts`), apart. */
	readonly vpcCidrs: { readonly apps: string; readonly platform: string }
	readonly hosts: AwsPlatformRecord<string>
	readonly certificates: AwsPlatformRecord<string>
	readonly appsDefault: AwsBalancersInput['appsDefault']
	/** The SES identity IAM's and Control's task roles may send as (`mail.ts`); absent: no SES grant. */
	readonly sesIdentity?: string
	/** How long every log group of the installation keeps its events, in days: one of CloudWatch Logs' retentions. */
	readonly logRetentionDays: number
	/** The database's availability and backups (`database.ts`). */
	readonly database: AwsDatabaseSettings
	/** How many tasks each platform service and the platform proxy run (`services.ts`). */
	readonly platformTasks: number
	/** The platform's buckets' versioning (`runtime.ts`). */
	readonly bucketVersioning: AwsBucketVersioning
	/** The database's AWS Backup with its locked vaults (`backup.ts`); `null`: none. */
	readonly backup: AwsBackupSettings | null
	/** The audit bucket's Object Lock retention in days, which IAM then exports to (`ceilings.ts`); null: none. */
	readonly auditBucketDays: number | null
	/**
	 * Whether the installation keeps a CloudTrail trail of its own (`ceilings.ts`); off, the account's own trail, or
	 * CloudTrail's 90 days of event history, is the record (ADR-0095).
	 */
	readonly cloudTrail: boolean
	/** Where the platform's hosts are served (`balancers.ts`, ADR-0095). */
	readonly platformBalancer: AwsPlatformBalancer
}

/** What the platform's stacks answered, as far as the run got: what the images and the parameters are made from. */
export interface AwsPlatformState {
	readonly plan: AwsPlatformPlan
	readonly apps: AwsNetworkOutputs
	readonly platform: AwsNetworkOutputs
	readonly balancers: AwsBalancersOutputs
	readonly database: AwsDatabaseOutputs
	readonly runtime: AwsRuntimeOutputs
}

/** The digests the release's two images were pushed under. */
export type AwsPlatformImages = AwsServicesInput['images']

type StackWrites = Pick<CloudFormationClient, 'findStack' | 'describeStack' | 'getTemplate' | 'createStack' | 'updateStack'>

export interface AwsPlatformApplyInput {
	readonly plan: AwsPlatformPlan
	readonly cloudFormation: StackWrites
	/** CloudFormation in another region: AWS Backup's copy region. */
	readonly cloudFormationIn: (region: string) => StackWrites
	readonly tasks: EcsPlatformTasks
	readonly secrets: Pick<SsmPlatformSecrets, 'putSecretOnce' | 'deleteSecret'>
	/** Builds the release's two images, or finds them built, and answers their digests (`images.ts`). */
	readonly images: (state: AwsPlatformState) => Promise<AwsPlatformImages>
	/** Writes each task's parameters and answers the names it wrote (`services.ts`'s `variables`) and what it changed. */
	readonly parameters: (state: AwsPlatformState) => Promise<AwsParametersWritten>
	readonly signal: AbortSignal
	readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>
	readonly log: (line: string) => void
	readonly now?: () => number
	/** An idempotency token, one per call sent. */
	readonly newToken?: () => string
	/** A database password, `PASSWORD_LENGTH` letters and digits. */
	readonly newPassword?: () => string
}

/** What the run leaves behind for the operator: where to point the hosts. */
export interface AwsPlatformApplied extends AwsPlatformState {
	readonly images: AwsPlatformImages
}

/** The access stack's input from what the stacks before it answered: also what Control's coordinates are read from. */
export function awsPlatformAccessInput(state: Pick<AwsPlatformState, 'plan' | 'apps' | 'balancers' | 'runtime'>): AwsAccessInput {
	const { plan } = state
	return {
		accountId: plan.accountId,
		region: plan.region,
		appsListenerArn: state.balancers.appsListenerArn,
		vpcId: state.apps.vpcId,
		taskSubnetIds: state.apps.taskSubnetIds,
		installationHosts: [...AWS_PLATFORM_SERVICES.map((service) => plan.hosts[service]), plan.appsDefault.host],
		platformNamespaceArn: state.runtime.namespaceArn,
		...(plan.sesIdentity === undefined ? {} : { sesIdentity: plan.sesIdentity }),
		...sharedOf(state.balancers),
	}
}

/** The shared balancer's platform rules and target group, when the balancers' stack holds them. */
function sharedOf(
	balancers: AwsBalancersOutputs,
): { readonly shared: { readonly ruleArns: readonly string[]; readonly targetGroupArn: string } } | null {
	const { sharedRuleArns: ruleArns, sharedProxyTargetGroupArn: targetGroupArn } = balancers
	return ruleArns === undefined || targetGroupArn === undefined ? null : { shared: { ruleArns, targetGroupArn } }
}

/** A password of letters and digits from the platform's random source, without the bias of a modulo. */
export function awsDatabasePassword(): string {
	const limit = 256 - (256 % PASSWORD_ALPHABET.length)
	let password = ''
	while (password.length < PASSWORD_LENGTH) {
		for (const byte of crypto.getRandomValues(new Uint8Array(PASSWORD_LENGTH * 2))) {
			if (byte < limit && password.length < PASSWORD_LENGTH) password += PASSWORD_ALPHABET[byte % PASSWORD_ALPHABET.length] ?? ''
		}
	}
	return password
}

/** Applies every stack of the platform in order and runs the database setup between the images and the services. */
export async function applyAwsPlatform(input: AwsPlatformApplyInput): Promise<AwsPlatformApplied> {
	const { plan, signal, log } = input
	const newToken = input.newToken ?? (() => crypto.randomUUID())
	const newPassword = input.newPassword ?? awsDatabasePassword
	const layouts: { readonly apps: AwsNetworkLayout; readonly platform: AwsNetworkLayout } = {
		apps: awsNetworkLayout(plan.vpcCidrs.apps),
		platform: awsNetworkLayout(plan.vpcCidrs.platform),
	}
	checkAwsNetworksApart(layouts.apps, layouts.platform)
	const apply = (stack: AwsStack, timeoutMs?: number, cloudFormation: StackWrites = input.cloudFormation) =>
		ensureStack({
			cloudFormation,
			stack,
			signal,
			sleep: input.sleep,
			log,
			newToken,
			...(input.now === undefined ? {} : { now: input.now }),
			...(timeoutMs === undefined ? {} : { timeoutMs }),
		})

	// The ceilings first: every platform role names the platform's. Under the sidecar workflow's role an unchanged stack
	// is only read; a release that changes a ceiling is refused there, and the operator applies it.
	await operatorOnly(
		AWS_CEILINGS_STACK,
		() =>
			apply(
				awsCeilingsStack({ accountId: plan.accountId, region: plan.region, auditBucketDays: plan.auditBucketDays, cloudTrail: plan.cloudTrail }),
			),
	)
	const apps = awsNetworkOutputs(await apply(awsNetworkStack(layouts.apps, 'apps')))
	const platform = awsNetworkOutputs(await apply(awsNetworkStack(layouts.platform, 'platform')))
	// `shared` named over a stack that still holds the platform's balancer (the migration's last step) keeps it, as
	// `both`, until the platform proxy's service and group no longer name it; it is retired last, below.
	const held = await input.cloudFormation.findStack(AWS_BALANCERS_STACK, signal)
	const retiring = plan.platformBalancer === 'shared' && held !== null
		&& (await input.cloudFormation.describeStack(held.stackId, signal)).outputs['PlatformBalancerDnsName'] !== undefined
	const balancersStack = (platformBalancer: AwsPlatformBalancer): AwsStack =>
		awsBalancersStack({ apps, platform, hosts: plan.hosts, certificates: plan.certificates, appsDefault: plan.appsDefault, platformBalancer })
	const balancers = awsBalancersOutputs(await apply(balancersStack(retiring ? 'both' : plan.platformBalancer)))
	const keepsOwn = plan.platformBalancer !== 'shared'
	const shared = plan.platformBalancer !== 'own'

	for (const name of [AWS_DATABASE_ADMIN_PASSWORD_PARAMETER, ...AWS_DATABASE_SERVICES.map(awsDatabasePasswordParameter)]) {
		if (await input.secrets.putSecretOnce(name, newPassword(), signal)) log(`aws: wrote the database password ${name}`)
	}
	const database = awsDatabaseOutputs(await apply(awsDatabaseStack(platform, plan, plan.database), AWS_DATABASE_STACK_TIMEOUT_MS))
	if (plan.backup !== null) {
		// The copy's vault first, which the plan copies into. Both stacks are the operator's alone (`backup.ts`).
		const { backup } = plan
		await operatorOnly(AWS_BACKUP_COPY_STACK, () => apply(awsBackupCopyStack(plan, backup), undefined, input.cloudFormationIn(backup.copyRegion)))
		await operatorOnly(AWS_BACKUP_STACK, () => apply(awsBackupStack(plan, database, backup)))
	}
	// While retiring, the platform proxy keeps admitting the old balancer until the services leave its target group:
	// dropped earlier, its health checks would fail for the minutes in between and ECS would replace the proxy's tasks.
	const runtimeStack = (admitsOwn: boolean): AwsStack =>
		awsRuntimeStack({
			accountId: plan.accountId,
			region: plan.region,
			platform,
			balancers: {
				...(admitsOwn ? { platformBalancerGroupId: balancers.platformBalancerGroupId } : {}),
				...(shared ? { sharedBalancerSubnetCidrs: apps.balancerSubnetCidrs } : {}),
			},
			logRetentionDays: plan.logRetentionDays,
			bucketVersioning: plan.bucketVersioning,
			noncurrentVersionDays: plan.database.backupDays,
			auditBucket: plan.auditBucketDays !== null,
			...(plan.sesIdentity === undefined ? {} : { sesIdentity: plan.sesIdentity }),
		})
	const runtime = awsRuntimeOutputs(await apply(runtimeStack(keepsOwn || retiring)))
	await apply(awsAccessStack(awsPlatformAccessInput({ plan, apps, balancers, runtime }), plan.logRetentionDays))
	await apply(awsImagesStack({ accountId: plan.accountId, region: plan.region }, plan.logRetentionDays))
	const state: AwsPlatformState = { plan, apps, platform, balancers, database, runtime }
	const images = await input.images(state)

	const setup = await apply(awsSetupStack({ accountId: plan.accountId, region: plan.region, database, images: { services: images.services } }))
	const definition = setup['SetupTaskDefinitionArn'] ?? ''
	if (!TASK_DEFINITION_ARN.test(definition)) throw new Error("aws: the setup's stack's SetupTaskDefinitionArn output is of another form")
	await runDatabaseSetup(input, definition, awsDatabaseSetupRun({ platform, runtime, database }).network, newToken())

	const parameters = await input.parameters(state)
	const { variables } = parameters
	await apply(
		awsServicesStack({
			accountId: plan.accountId,
			region: plan.region,
			platform,
			runtime,
			database,
			balancers: keepsOwn ? { platformProxyTargetGroupArn: balancers.platformProxyTargetGroupArn } : {},
			...(shared ? { guard: awsGuardInput(plan, balancers) } : {}),
			images,
			variables,
			tasks: plan.platformTasks,
		}),
	)
	// The migration's last steps, once the proxy's service names only the shared balancer: the proxy's group stops
	// naming the old balancer's (its deletion would otherwise fail on the reference), then the old balancer goes.
	if (retiring) {
		await apply(runtimeStack(false))
		awsBalancersOutputs(await apply(balancersStack('shared')))
	}
	for (const name of parameters.withdrawn) {
		if (await input.secrets.deleteSecret(name, signal)) log(`aws: deleted ${name}, which no task names any more`)
	}
	await connectServices(input, parameters.modifiedAt)
	const target = awsPlatformHostsTarget(balancers, plan.platformBalancer)
	log(`aws: the platform serves; point ${AWS_PLATFORM_SERVICES.map((service) => plan.hosts[service]).join(', ')} at ${target}`)
	if (plan.platformBalancer === 'both') {
		log("aws: once the platform's hosts answer from the shared balancer, upgrade with --platform-balancer=shared to retire the platform's own")
	}
	if (shared) log(`aws: the shared balancer's guard reports to the SNS topic ${AWS_ALERT_TOPIC}; subscribe the operator's address to it`)
	return { ...state, images }
}

/** The guard's part of the services' stack, from the balancers' stack's shared outputs. */
function awsGuardInput(plan: AwsPlatformPlan, balancers: AwsBalancersOutputs): NonNullable<AwsServicesInput['guard']> {
	const { sharedProxyTargetGroupArn: targetGroupArn, sharedRuleArns: ruleArns } = balancers
	if (targetGroupArn === undefined || ruleArns === undefined) throw new Error("aws: the balancers' stack holds no shared balancer")
	return {
		targetGroupArn,
		listenerArn: balancers.appsListenerArn,
		ruleArns,
		hosts: AWS_PLATFORM_SERVICES.map((service) => plan.hosts[service]),
		logRetentionDays: plan.logRetentionDays,
	}
}

/**
 * Applies a stack the platform's ceiling lets the sidecar workflow's role only read (`ceilings.ts`): unchanged, it is
 * read; changed under that role, AWS refuses the write, and the refusal names the operator's own run.
 */
async function operatorOnly<T>(stack: string, write: () => Promise<T>): Promise<T> {
	try {
		return await write()
	} catch (error) {
		if (!(error instanceof AwsError && error.code === 'AccessDenied')) throw error
		throw new Error(
			`aws: AWS refused these credentials a write to ${stack}. The sidecar workflow's role is never allowed one, so a release or a choice `
				+ 'that changes it stops here: run this upgrade once with administrator credentials of your own, and the workflow runs the next ones. '
				+ 'If these already are your own, they lack administrator access in this account',
		)
	}
}

/** Runs the setup's task and waits for it to stop: exit code 0, or an error naming ECS's stop code and reason. */
async function runDatabaseSetup(
	input: AwsPlatformApplyInput,
	taskDefinitionArn: string,
	network: ReturnType<typeof awsDatabaseSetupRun>['network'],
	clientToken: string,
): Promise<void> {
	const { tasks, signal, log } = input
	// An earlier run's setup still running is awaited, whatever it ends with: this run's own decides.
	for (const arn of await tasks.listRunningTasks(AWS_PLATFORM_CLUSTER, AWS_SETUP_STARTED_BY, signal)) {
		log(`aws: waiting for the database setup ${arn} an earlier run started`)
		await untilStopped(input, { arn, status: 'running', exitCode: null, stopCode: null, reason: null })
	}
	const started = await tasks.runTask(
		{ cluster: AWS_PLATFORM_CLUSTER, taskDefinitionArn, container: SETUP_CONTAINER, network, clientToken, startedBy: AWS_SETUP_STARTED_BY },
		signal,
	)
	log(`aws: running the database setup (${started.arn})`)
	const run = await untilStopped(input, started)
	if (run.exitCode !== 0) {
		const why = [run.exitCode === null ? 'no exit code' : `exit code ${run.exitCode}`, run.stopCode, run.reason].filter((part) => part !== null)
		throw new Error(`aws: the database setup ${run.arn} failed (${why.join('; ')}); its log group names the step`)
	}
	log('aws: the database setup is done')
}

/** The setup's task `run` once it stopped, read every `AWS_SETUP_POLL_MS`; a read refused for rate is read again. */
async function untilStopped(input: AwsPlatformApplyInput, run: EcsTaskRun): Promise<EcsTaskRun> {
	const { tasks, signal } = input
	const now = input.now ?? Date.now
	const giveUpAt = now() + AWS_SETUP_TIMEOUT_MS
	let current = run
	while (current.status !== 'stopped') {
		if (now() >= giveUpAt) {
			throw new Error(`aws: the database setup ${run.arn} did not stop within ${AWS_SETUP_TIMEOUT_MS / 60_000} minutes; its log group says where it is`)
		}
		await input.sleep(AWS_SETUP_POLL_MS, signal)
		const read = await readAgainLater(() => tasks.describeTask(AWS_PLATFORM_CLUSTER, run.arn, SETUP_CONTAINER, signal))
		if (read === null) throw new Error(`aws: the database setup ${run.arn} is gone before it stopped`)
		if (read !== UNREAD) current = read
	}
	return current
}

/** What a redeploy of platform services reads and writes with. */
export interface AwsPlatformRedeployInput {
	readonly tasks: Pick<EcsPlatformTasks, 'describeService' | 'redeployService'>
	readonly signal: AbortSignal
	readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>
	readonly log: (line: string) => void
	readonly now?: () => number
}

/** The platform service `name` as ECS answers it; one no longer active is an error. */
async function readPlatformService(input: AwsPlatformRedeployInput, name: string): Promise<EcsPlatformService> {
	const service = await input.tasks.describeService(AWS_PLATFORM_CLUSTER, name, input.signal)
	if (service === null) throw new Error(`aws: the platform service ${name} is not active`)
	return service
}

function primaryOf(name: string, service: EcsPlatformService): EcsPlatformService['deployments'][number] {
	const primary = service.deployments.find((deployment) => deployment.status === 'primary')
	if (primary === undefined) throw new Error(`aws: the platform service ${name} has no primary deployment`)
	return primary
}

/**
 * Redeploys, once, each platform service whose current deployment may predate an endpoint it dials, or its task's
 * parameters as `modifiedAt` dates them (step 7 above), and waits until each rollout completes.
 */
async function connectServices(input: AwsPlatformApplyInput, modifiedAt: AwsParametersWritten['modifiedAt']): Promise<void> {
	const published = AWS_PLATFORM_SERVICE_TASKS.map(awsPlatformServiceName)
	const names = [...published, awsPlatformServiceName('proxy')]
	const services = new Map<string, EcsPlatformService>()
	for (const name of names) services.set(name, await readPlatformService(input, name))
	const lastCreated = Math.max(...published.map((name) => services.get(name)?.createdAt.getTime() ?? 0))
	const written = new Map(PLATFORM_SERVICES.map((task) => [awsPlatformServiceName(task), modifiedAt[task]?.getTime() ?? 0]))
	const stale = names.filter((name) => {
		const service = services.get(name)
		if (service === undefined) return false
		const started = primaryOf(name, service).createdAt.getTime()
		return started < lastCreated + ENDPOINT_MARGIN_MS || started < (written.get(name) ?? 0)
	})
	await redeployPlatformServices(input, stale, 'whose tasks started before every platform service existed or before its parameters changed')
}

/**
 * Starts a new deployment of each platform service in `names` (its tasks start again on the revision they run) and
 * waits until every rollout completes; a failed one stops the run. `why` ends each service's log line.
 */
export async function redeployPlatformServices(input: AwsPlatformRedeployInput, names: readonly string[], why: string): Promise<void> {
	const { tasks, signal, log } = input
	const now = input.now ?? Date.now
	const before = new Map<string, string>()
	for (const name of names) {
		before.set(name, primaryOf(name, await readPlatformService(input, name)).id)
		await tasks.redeployService(AWS_PLATFORM_CLUSTER, name, signal)
		log(`aws: redeploying ${name}, ${why}`)
	}
	const giveUpAt = now() + AWS_ROLLOUT_TIMEOUT_MS
	const waiting = new Set(names)
	while (waiting.size > 0) {
		if (now() >= giveUpAt) throw new Error(`aws: ${[...waiting].join(', ')} did not roll out within ${AWS_ROLLOUT_TIMEOUT_MS / 60_000} minutes`)
		await input.sleep(AWS_ROLLOUT_POLL_MS, signal)
		for (const name of [...waiting]) {
			const service = await readAgainLater(() => readPlatformService(input, name))
			if (service === UNREAD) continue
			const primary = primaryOf(name, service)
			// The redeploy's own deployment, once ECS made it the primary one.
			if (primary.id === before.get(name)) continue
			if (primary.rolloutState === 'failed') throw new Error(`aws: redeploying ${name} failed; its events say why`)
			if (primary.rolloutState === 'completed') {
				waiting.delete(name)
				log(`aws: ${name} is redeployed`)
			}
		}
	}
}
