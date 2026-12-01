// `fabrika platform restore --provider=aws`: the installation's database as it was at a past time, with IAM, Control
// and Operations serving from it. The procedure, its costs and its estimated times: `docs/reference/restoring-on-aws.md`.
//
// - **Restore, then rename to replace** (RDS's own pattern for a point-in-time restore). RDS restores into a new
//   instance; the database stack's instance keeps its identifier, so the restored copy takes it: the stack's instance
//   is renamed aside, the copy renamed into its place. The endpoint's host is the identifier's, so it, the stack's
//   outputs and every service's database URL stay what they were, and the stack goes on managing the instance under
//   that identifier: a later upgrade changes nothing of it unless its template does. No parameter is rewritten.
// - **The copy is made like the instance it replaces**: its class, subnet group, security groups, parameter group,
//   storage type and ceiling, Multi-AZ, deletion protection and backup retention.
// - **The replaced instance is kept**, deletion-protected, under `fabrika-replaced-<time>`: it holds everything written
//   after the restore time, and is the way back. Deleting it is the operator's, once the restore is checked.
// - **IAM, Control and Operations are redeployed** once the copy holds the identifier: RDS reboots a renamed instance,
//   so no connection to the replaced one survives, but a task may still resolve the endpoint from a stale DNS answer,
//   and each new task runs its migrations as it starts (`services.ts`), which brings a copy from before an upgrade to
//   the running release's schema. The proxy holds no database connection and stays.
// - **Never beside a change of the database stack**: a stack update between the two renames would find no instance
//   under the identifier, so a stack in progress is refused.
// - **Resumable**: the names of the copy and of the replaced instance derive from the restore time alone, so the same
//   command run again (with the same `--to`) reads which step it reached from which instances exist and goes on there;
//   a rename an earlier run started and RDS still runs is waited for, never sent again.
// - **One confirmation**, before anything is written.
//
// UNVERIFIED: that a renamed instance's endpoint is its new identifier's under the same account and region suffix;
// that RDS lists an instance under its old identifier while it is `renaming` (a resume relies on it, and otherwise only
// waits out the rename's timeout); that a restored instance takes the identifier its source gave up once the source's
// rename completes; that the stack keeps managing the instance under its identifier afterwards; and every time in the
// runbook. None was checked against an account; `docs/reference/restoring-on-aws.md` names the rehearsal that does.

import { describeArgument, requiredSetting, setting, UNATTENDED_FLAG } from '@fabrika/installation-init'
import type { Confirmations } from '@fabrika/installation-init'
import type { CloudFormationClient } from '../aws/cloudformation'
import { DB_INSTANCE_ID, type DbInstance, type RdsInstances, rdsTime } from '../aws/rds'
import type { StsClient } from '../aws/sts'
import { readAgainLater, UNREAD } from '../stack'
import { type AwsPlatformRedeployInput, redeployPlatformServices } from './apply'
import { AWS_DATABASE_STACK } from './database'
import { AWS_ACCOUNT_ID_FORM, AWS_PLATFORM_SERVICE_TASKS, AWS_REGION_FORM } from './runtime'
import { AWS_SERVICES_STACK, awsPlatformServiceName } from './services'

/** The database stack's instance, by its logical id. */
const DATABASE_RESOURCE = 'Database'
/** How often an instance is read while it settles, and how long a restore and a rename are waited for. */
export const AWS_RESTORE_POLL_MS = 30_000
export const AWS_RESTORE_TIMEOUT_MS = 3 * 60 * 60 * 1000
export const AWS_RENAME_TIMEOUT_MS = 30 * 60 * 1000

export interface AwsRestoreOptions {
	readonly accountId: string
	readonly region: string
	/** The time to restore to, or the latest RDS can reach, read when the run starts. */
	readonly to: Date | 'latest'
	readonly unattended: boolean
}

const RESTORE_FLAGS: readonly (readonly [string, string])[] = [
	['--account-id', 'FABRIKA_AWS_ACCOUNT_ID'],
	['--region', 'FABRIKA_AWS_REGION'],
	['--to', 'FABRIKA_AWS_RESTORE_TO'],
]

/** An ISO 8601 time with its offset: `2026-12-01T10:15:00Z`, `2026-12-01T11:15:00+01:00`. */
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/

/** `restore`'s arguments: the account, the region, the time (`latest` or an ISO 8601 time with its offset), `--yes`. */
export function parseAwsRestoreArgs(argv: readonly string[], env: Readonly<Record<string, string | undefined>>): AwsRestoreOptions {
	for (const arg of argv) {
		if (arg === UNATTENDED_FLAG) continue
		const name = arg.split('=')[0] ?? arg
		if (name === UNATTENDED_FLAG) throw new Error(`${UNATTENDED_FLAG} takes no value`)
		if (!RESTORE_FLAGS.some(([flag]) => flag === name)) throw new Error(`${describeArgument(arg)} is not an argument of this command`)
		if (!arg.includes('=')) throw new Error(`${name} takes its value as ${name}=<value>`)
	}
	const [account, region, to] = RESTORE_FLAGS.map(([flag, variable]) => requiredSetting(setting(argv, env, flag, variable), flag, variable))
	if (account === undefined || region === undefined || to === undefined) throw new Error('aws: the account, the region and the time are required')
	if (!AWS_ACCOUNT_ID_FORM.test(account)) throw new Error('--account-id is not an account id (12 digits)')
	if (!AWS_REGION_FORM.test(region)) throw new Error('--region is not a region name (eu-central-1)')
	const unattended = argv.includes(UNATTENDED_FLAG)
	if (to === 'latest') return { accountId: account, region, to, unattended }
	const time = ISO_TIME.test(to) ? new Date(to) : null
	if (time === null || Number.isNaN(time.getTime())) {
		throw new Error('--to is not `latest` or an ISO 8601 time with its offset (2026-12-01T10:15:00Z)')
	}
	return { accountId: account, region, to: wholeSecond(time), unattended }
}

/** RDS restores to a whole second. */
function wholeSecond(time: Date): Date {
	return new Date(Math.floor(time.getTime() / 1000) * 1000)
}

/** The copy's and the replaced instance's identifiers: from the restore time alone, so a second run finds them. */
export function awsRestoreNames(to: Date): { readonly restored: string; readonly replaced: string } {
	const stamp = rdsTime(to).replace(/[-:]/g, '').replace('T', '-').replace('Z', '')
	return { restored: `fabrika-restore-${stamp}`, replaced: `fabrika-replaced-${stamp}` }
}

/** The platform services that hold a database connection, which the restore redeploys. */
export const AWS_RESTORE_REDEPLOYED: readonly string[] = AWS_PLATFORM_SERVICE_TASKS.map(awsPlatformServiceName)

/** Where a restore is, from which instances exist. */
export type AwsRestoreStep = 'restore' | 'swap-out' | 'swap-in' | 'redeploy'

/**
 * The first step left, from the stack's instance (`live`), the copy and the replaced instance as RDS holds them; `null`
 * for a state no step of this restore makes.
 */
export function awsRestoreStep(live: DbInstance | null, restored: DbInstance | null, replaced: DbInstance | null): AwsRestoreStep | null {
	if (live !== null && restored === null && replaced === null) return 'restore'
	if (live !== null && restored !== null && replaced === null) return 'swap-out'
	if (live === null && restored !== null && replaced !== null) return 'swap-in'
	if (live !== null && restored === null && replaced !== null) return 'redeploy'
	return null
}

const STEPS: readonly AwsRestoreStep[] = ['restore', 'swap-out', 'swap-in', 'redeploy']

export interface AwsRestoreRun {
	readonly options: AwsRestoreOptions
	readonly sts: Pick<StsClient, 'callerAccount'>
	readonly cloudFormation: Pick<CloudFormationClient, 'findStack' | 'describeStackResource'>
	readonly rds: RdsInstances
	readonly tasks: AwsPlatformRedeployInput['tasks']
	readonly confirmations: Confirmations
	readonly signal: AbortSignal
	readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>
	readonly log: (line: string) => void
	readonly now?: () => number
}

/** What a run did, and how long each of its steps took: the restore's measured times. */
export interface AwsRestoreResult {
	readonly to: Date
	readonly instance: string
	readonly replaced: string
	/** Milliseconds per step this run took (a step an earlier run finished is absent), and the run's whole. */
	readonly durations: Readonly<Partial<Record<AwsRestoreStep, number>>> & { readonly total: number }
}

/** Restores the installation's database to `options.to` and serves the platform from it. */
export async function runAwsRestore(run: AwsRestoreRun): Promise<AwsRestoreResult | null> {
	const { options, cloudFormation, rds, signal, log } = run
	const now = run.now ?? Date.now
	const started = now()
	const where = `account ${options.accountId}, ${options.region}`
	const caller = await run.sts.callerAccount(signal)
	if (caller !== options.accountId) {
		throw new Error(`aws: the credentials in the environment are account ${caller}'s, not account ${options.accountId}'s; export the named account's`)
	}
	if ((await cloudFormation.findStack(AWS_SERVICES_STACK, signal)) === null) throw new Error(`aws: ${where} holds no installation`)
	const databaseStack = await cloudFormation.findStack(AWS_DATABASE_STACK, signal)
	if (databaseStack === null) throw new Error(`aws: ${where} holds no ${AWS_DATABASE_STACK} stack`)
	if (databaseStack.status.endsWith('_IN_PROGRESS')) {
		throw new Error(`aws: the ${AWS_DATABASE_STACK} stack is ${databaseStack.status}; restore once no upgrade or install runs`)
	}
	const resource = await cloudFormation.describeStackResource(AWS_DATABASE_STACK, DATABASE_RESOURCE, signal)
	const identifier = resource.physicalId.toLowerCase()
	if (resource.type !== 'AWS::RDS::DBInstance' || !DB_INSTANCE_ID.test(identifier)) {
		throw new Error(`aws: the ${AWS_DATABASE_STACK} stack's ${DATABASE_RESOURCE} is not an RDS instance`)
	}
	const live = await rds.describeInstance(identifier, signal)
	let to: Date
	if (options.to === 'latest') {
		const latest = live?.latestRestorableTime ?? null
		if (latest === null) throw new Error(`aws: RDS names no latest restorable time of ${identifier}; name the time with --to`)
		to = wholeSecond(latest)
		log(`aws: the latest restorable time is ${rdsTime(to)}; run again with --to=${rdsTime(to)} to resume this restore`)
	} else {
		to = options.to
	}
	const names = awsRestoreNames(to)
	const replacedBefore = await rds.describeInstance(names.replaced, signal)
	const step = awsRestoreStep(live, await rds.describeInstance(names.restored, signal), replacedBefore)
	if (step === null) {
		throw new Error(
			`aws: the instances ${identifier}, ${names.restored} and ${names.replaced} are in no state a restore to ${
				rdsTime(to)
			} makes; read them with \`aws rds describe-db-instances\` and finish by hand (docs/reference/restoring-on-aws.md)`,
		)
	}
	if (step === 'restore') {
		const latest = live?.latestRestorableTime ?? null
		if (latest === null || to.getTime() > latest.getTime()) {
			throw new Error(`aws: RDS restores ${identifier} up to ${latest === null ? 'no time yet' : rdsTime(latest)}, not to ${rdsTime(to)}`)
		}
		if (live !== null && live.state !== 'available') throw new Error(`aws: ${identifier} is ${live.status}; run again once it is available`)
	}
	// The copy is awaited on a resumed run too: an earlier run may have stopped while RDS still made it.
	const left = STEPS.slice(STEPS.indexOf(step === 'swap-out' ? 'restore' : step))
	log(`aws: restoring the database of the installation in ${where} to ${rdsTime(to)}`)
	log(`aws: the database instance ${identifier}; ${step === 'restore' ? 'nothing done yet' : `resuming at ${step}`}`)
	if (left.includes('restore')) log(`aws: 1. restore a copy as of ${rdsTime(to)} into ${names.restored} (most of the time; the platform still serves)`)
	if (left.includes('swap-out')) log(`aws: 2. rename ${identifier} to ${names.replaced}, kept with everything written after ${rdsTime(to)}`)
	if (left.includes('swap-in')) {
		log(`aws: 3. rename ${names.restored} to ${identifier}; from 2 until 4 ends, IAM, Control and Operations fail requests`)
	}
	log(`aws: 4. redeploy ${AWS_RESTORE_REDEPLOYED.join(', ')}, which run their migrations as they start`)
	const agreed = await run.confirmations.confirm(
		`Replace the installation's database with its state at ${rdsTime(to)}? Everything written after that stays only in ${names.replaced}.`,
	)
	if (!agreed) {
		log('aws: nothing was changed')
		return null
	}
	const durations: Partial<Record<AwsRestoreStep, number>> = {}
	const timed = async (which: AwsRestoreStep, body: () => Promise<void>): Promise<void> => {
		if (!left.includes(which)) return
		const at = now()
		await body()
		durations[which] = now() - at
		log(`aws: ${which} took ${minutes(durations[which])}`)
	}
	const settle = (name: string, timeoutMs: number) => untilAvailable(run, name, timeoutMs)

	// The copy's RDS id, once read: what the instance under the stack's identifier must be before anything redeploys.
	let copyId: string | null = null
	await timed('restore', async () => {
		if (live === null) throw new Error(`aws: ${identifier} is gone`)
		if (step === 'restore') {
			await rds.restoreToPointInTime(
				{
					source: identifier,
					target: names.restored,
					restoreTime: to,
					like: live,
					tags: { Name: 'fabrika', 'fabrika:restored-from': identifier, 'fabrika:restore-time': rdsTime(to) },
				},
				signal,
			)
			log(`aws: restoring ${names.restored} from ${identifier} as of ${rdsTime(to)}`)
		}
		copyId = (await settle(names.restored, AWS_RESTORE_TIMEOUT_MS)).resourceId
	})
	await timed('swap-out', async () => {
		// The instance may have entered a backup or maintenance while RDS made the copy; one being renamed already was
		// renamed by an earlier run.
		const current = await rds.describeInstance(identifier, signal)
		if (current !== null && current.status !== 'renaming') {
			await settle(identifier, AWS_RENAME_TIMEOUT_MS)
			await rds.renameInstance(identifier, names.replaced, signal)
			log(`aws: renaming ${identifier} to ${names.replaced}`)
		}
		await settle(names.replaced, AWS_RENAME_TIMEOUT_MS)
	})
	await timed('swap-in', async () => {
		await untilAbsent(run, identifier)
		const copy = await rds.describeInstance(names.restored, signal)
		if (copy?.status === 'renaming') {
			copyId = copy.resourceId
			return
		}
		copyId = (await settle(names.restored, AWS_RENAME_TIMEOUT_MS)).resourceId
		await rds.renameInstance(names.restored, identifier, signal)
		log(`aws: renaming ${names.restored} to ${identifier}`)
	})
	await timed('redeploy', async () => {
		const serving = await settle(identifier, AWS_RENAME_TIMEOUT_MS)
		const wrong = copyId !== null ? serving.resourceId !== copyId : serving.resourceId === replacedBefore?.resourceId
		if (wrong) throw new Error(`aws: ${identifier} is not the restored copy (${serving.resourceId}); nothing is redeployed`)
		await redeployPlatformServices(run, AWS_RESTORE_REDEPLOYED, `to connect to the restored ${identifier}`)
	})
	const total = now() - started
	log(`aws: the installation serves its database as of ${rdsTime(to)}; the run took ${minutes(total)}`)
	log(`aws: ${names.replaced} is kept, deletion-protected and billed; delete it once the restore is checked (docs/reference/restoring-on-aws.md)`)
	return { to, instance: identifier, replaced: names.replaced, durations: { ...durations, total } }
}

function minutes(ms: number | undefined): string {
	return `${((ms ?? 0) / 60_000).toFixed(1)} min`
}

/** The instance `name` once it is available; a failed state, or none within `timeoutMs`, stops the run. */
async function untilAvailable(run: AwsRestoreRun, name: string, timeoutMs: number): Promise<DbInstance> {
	const now = run.now ?? Date.now
	const giveUpAt = now() + timeoutMs
	for (;;) {
		const read = await readAgainLater(() => run.rds.describeInstance(name, run.signal))
		if (read !== UNREAD && read !== null) {
			if (read.state === 'available') return read
			if (read.state === 'failed') throw new Error(`aws: ${name} is ${read.status}; an operator must repair it before the restore goes on`)
		}
		if (now() >= giveUpAt) throw new Error(`aws: ${name} was not available within ${timeoutMs / 60_000} minutes; run the same command again to wait on`)
		await run.sleep(AWS_RESTORE_POLL_MS, run.signal)
	}
}

/** Returns once RDS holds no instance `name`: the identifier a rename gave up is free. */
async function untilAbsent(run: AwsRestoreRun, name: string): Promise<void> {
	const now = run.now ?? Date.now
	const giveUpAt = now() + AWS_RENAME_TIMEOUT_MS
	for (;;) {
		const read = await readAgainLater(() => run.rds.describeInstance(name, run.signal))
		if (read === null) return
		if (now() >= giveUpAt) throw new Error(`aws: ${name} was not given up within ${AWS_RENAME_TIMEOUT_MS / 60_000} minutes; run the same command again`)
		await run.sleep(AWS_RESTORE_POLL_MS, run.signal)
	}
}
