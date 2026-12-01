// `platform restore` over an in-memory RDS and ECS: the copy made like the stack's instance and awaited, its retention
// brought to the source's, the stack's instance renamed aside before the copy takes its identifier, IAM, Control and
// Operations redeployed only once the copy serves, the steps' times measured. A run stopped part way resumes where the
// instances say it stopped; a time RDS cannot reach, the wrong account, a declined question and a state no restore
// makes change nothing.

import type { Confirmations } from '@fabrika/installation-init'
import { describe, expect, test } from 'bun:test'
import type { EcsPlatformService } from '../../aws/ecs'
import type { DbInstance, DbPointInTimeRestore, RdsInstances } from '../../aws/rds'
import { AWS_ROLLOUT_POLL_MS } from '../apply'
import { AWS_DATABASE_STACK } from '../database'
import { AWS_RESTORE_POLL_MS, AWS_RESTORE_REDEPLOYED, awsRestoreNames, type AwsRestoreRun, parseAwsRestoreArgs, runAwsRestore } from '../restore'
import { AWS_SERVICES_STACK } from '../services'

const ACCOUNT = '123456789012'
const LIVE = 'fabrika-platform-database-database-1a2b3c'
const LATEST = new Date('2026-12-01T10:15:00Z')
const TO = new Date('2026-12-01T09:00:00Z')
const NAMES = awsRestoreNames(TO)

const instance = (identifier: string, resourceId: string, fields: Partial<DbInstance> = {}): DbInstance => ({
	identifier,
	resourceId,
	status: 'available',
	state: 'available',
	instanceClass: 'db.t4g.micro',
	subnetGroup: 'fabrika-platform-database-databasesubnets-x',
	securityGroupIds: ['sg-0123456789abcdef0'],
	parameterGroup: 'default.postgres17',
	storageType: 'gp3',
	maxAllocatedStorage: 100,
	multiAz: false,
	publiclyAccessible: false,
	autoMinorVersionUpgrade: true,
	deletionProtection: true,
	backupRetentionDays: 7,
	latestRestorableTime: LATEST,
	host: `${identifier}.c0abcdefghij.eu-central-1.rds.amazonaws.com`,
	...fields,
})

/**
 * RDS in memory: a restore leaves its copy busy for `settleReads` reads of it, a rename moves the instance to its new
 * name at once (busy, `renaming`), and a rename of an instance that is not available is refused, as RDS does.
 */
function fakeRds(initial: readonly DbInstance[], settleReads = 2) {
	const instances = new Map(initial.map((entry) => [entry.identifier, { entry, busyReads: 0 }]))
	const events: string[] = []
	const restores: DbPointInTimeRestore[] = []
	const busy = (identifier: string, entry: DbInstance, status: string) => {
		instances.set(identifier, { entry: { ...entry, identifier, status, state: 'busy' }, busyReads: settleReads })
	}
	const rds: RdsInstances = {
		describeInstance: async (identifier) => {
			const held = instances.get(identifier)
			if (held === undefined) return null
			if (held.busyReads > 0) {
				held.busyReads -= 1
				if (held.busyReads === 0) held.entry = { ...held.entry, status: 'available', state: 'available' }
			}
			return held.entry
		},
		restoreToPointInTime: async (restore) => {
			restores.push(restore)
			events.push(`restore ${restore.source} -> ${restore.target}`)
			const copy = instance(restore.target, 'db-RESTOREDCOPY0000000000', { latestRestorableTime: null })
			busy(restore.target, copy, 'creating')
			return { ...copy, status: 'creating', state: 'busy' }
		},
		renameInstance: async (identifier, to) => {
			const held = instances.get(identifier)
			if (held === undefined) throw new Error(`no instance ${identifier}`)
			if (instances.has(to)) throw new Error(`${to} is taken`)
			if (held.entry.state !== 'available') throw new Error(`${identifier} is ${held.entry.status}`)
			instances.delete(identifier)
			busy(to, held.entry, 'renaming')
			events.push(`rename ${identifier} -> ${to}`)
		},
	}
	return { rds, instances, events, restores }
}

/** ECS for the three services: a redeploy is a new primary deployment that completes at its second read. */
function fakeTasks(events: string[], rds: () => ReadonlyMap<string, { entry: DbInstance }>) {
	const services = new Map<string, { deployments: { id: string; reads: number }[] }>(
		AWS_RESTORE_REDEPLOYED.map((name) => [name, { deployments: [{ id: `${name}-0`, reads: 9 }] }]),
	)
	const tasks: AwsRestoreRun['tasks'] = {
		describeService: async (_cluster, name) => {
			const service = services.get(name)
			if (service === undefined) return null
			const [primary] = service.deployments
			if (primary === undefined) return null
			primary.reads += 1
			const answer: EcsPlatformService = {
				createdAt: new Date(0),
				deployments: [{ id: primary.id, status: 'primary', createdAt: new Date(0), rolloutState: primary.reads >= 2 ? 'completed' : 'in_progress' }],
			}
			return answer
		},
		redeployService: async (_cluster, name) => {
			const service = services.get(name)
			if (service === undefined) throw new Error(`no service ${name}`)
			// A redeploy before the copy holds the identifier would reconnect to the replaced instance.
			const serving = rds().get(LIVE)?.entry
			events.push(`redeploy ${name} on ${serving?.resourceId ?? 'nothing'}`)
			service.deployments.unshift({ id: `${name}-${service.deployments.length}`, reads: 0 })
		},
	}
	return tasks
}

const yes: Confirmations = { confirm: async () => true }

function restoreRun(rds: ReturnType<typeof fakeRds>, overrides: Partial<AwsRestoreRun> = {}) {
	let clock = Date.parse('2026-12-01T10:20:00Z')
	const log: string[] = []
	const sleeps: number[] = []
	const run: AwsRestoreRun = {
		options: { accountId: ACCOUNT, region: 'eu-central-1', to: TO, unattended: true },
		sts: { callerAccount: async () => ACCOUNT },
		cloudFormation: {
			findStack: async (name) =>
				name === AWS_SERVICES_STACK || name === AWS_DATABASE_STACK
					? { stackId: `arn:aws:cloudformation:eu-central-1:${ACCOUNT}:stack/${name}/1`, status: 'UPDATE_COMPLETE' }
					: null,
			describeStackResource: async (name, logicalId) => {
				if (name !== AWS_DATABASE_STACK || logicalId !== 'Database') throw new Error(`no ${logicalId} in ${name}`)
				return { physicalId: LIVE, type: 'AWS::RDS::DBInstance' }
			},
		},
		rds: rds.rds,
		tasks: fakeTasks(rds.events, () => rds.instances),
		confirmations: yes,
		signal: new AbortController().signal,
		sleep: async (ms) => {
			sleeps.push(ms)
			clock += ms
		},
		log: (line) => log.push(line),
		now: () => clock,
		...overrides,
	}
	return { run, log, sleeps }
}

describe('runAwsRestore', () => {
	test('restores a copy like the instance, swaps it into the identifier, then redeploys the three services on it', async () => {
		const rds = fakeRds([instance(LIVE, 'db-ORIGINAL00000000000000')])
		const { run, log } = restoreRun(rds)
		const result = await runAwsRestore(run)
		expect(rds.events).toEqual([
			`restore ${LIVE} -> ${NAMES.restored}`,
			`rename ${LIVE} -> ${NAMES.replaced}`,
			`rename ${NAMES.restored} -> ${LIVE}`,
			...AWS_RESTORE_REDEPLOYED.map((name) => `redeploy ${name} on db-RESTOREDCOPY0000000000`),
		])
		const [restore] = rds.restores
		expect(restore?.restoreTime).toEqual(TO)
		expect(restore?.like.securityGroupIds).toEqual(['sg-0123456789abcdef0'])
		expect(restore?.tags).toMatchObject({ 'fabrika:restored-from': LIVE })
		// The stack's identifier is the copy's; the replaced instance is kept with its own RDS id.
		expect(rds.instances.get(LIVE)?.entry.resourceId).toBe('db-RESTOREDCOPY0000000000')
		expect(rds.instances.get(NAMES.replaced)?.entry.resourceId).toBe('db-ORIGINAL00000000000000')
		expect(rds.instances.has(NAMES.restored)).toBe(false)
		expect(result?.durations.restore).toBeGreaterThan(0)
		expect(result?.durations.redeploy).toBeGreaterThan(0)
		expect(result?.durations.total).toBe(
			(result?.durations.restore ?? 0) + (result?.durations['swap-out'] ?? 0) + (result?.durations['swap-in'] ?? 0) + (result?.durations.redeploy ?? 0),
		)
		expect(log.some((line) => line.includes(`${NAMES.replaced} is kept`))).toBe(true)
	})

	test('a run stopped between the two renames resumes with the copy taking the identifier', async () => {
		const rds = fakeRds([
			instance(NAMES.replaced, 'db-ORIGINAL00000000000000'),
			instance(NAMES.restored, 'db-RESTOREDCOPY0000000000'),
		])
		const result = await runAwsRestore(restoreRun(rds).run)
		expect(rds.events).toEqual([
			`rename ${NAMES.restored} -> ${LIVE}`,
			...AWS_RESTORE_REDEPLOYED.map((name) => `redeploy ${name} on db-RESTOREDCOPY0000000000`),
		])
		expect(result?.durations.restore).toBeUndefined()
	})

	test('a run stopped while RDS made the copy waits for it, then swaps', async () => {
		const rds = fakeRds([instance(LIVE, 'db-ORIGINAL00000000000000')], 3)
		rds.instances.set(NAMES.restored, {
			entry: instance(NAMES.restored, 'db-RESTOREDCOPY0000000000', { status: 'creating', state: 'busy' }),
			busyReads: 3,
		})
		const { run, sleeps } = restoreRun(rds)
		await runAwsRestore(run)
		expect(rds.events.slice(0, 2)).toEqual([`rename ${LIVE} -> ${NAMES.replaced}`, `rename ${NAMES.restored} -> ${LIVE}`])
		expect(sleeps.filter((ms) => ms === AWS_RESTORE_POLL_MS).length).toBeGreaterThan(0)
		expect(sleeps.filter((ms) => ms === AWS_ROLLOUT_POLL_MS).length).toBeGreaterThan(0)
	})

	test('a finished swap only redeploys, and refuses when the identifier still holds the replaced instance', async () => {
		const done = fakeRds([instance(LIVE, 'db-RESTOREDCOPY0000000000'), instance(NAMES.replaced, 'db-ORIGINAL00000000000000')])
		await runAwsRestore(restoreRun(done).run)
		expect(done.events).toEqual(AWS_RESTORE_REDEPLOYED.map((name) => `redeploy ${name} on db-RESTOREDCOPY0000000000`))
		const same = fakeRds([instance(LIVE, 'db-ORIGINAL00000000000000'), instance(NAMES.replaced, 'db-ORIGINAL00000000000000')])
		await expect(runAwsRestore(restoreRun(same).run)).rejects.toThrow('is not the restored copy')
		expect(same.events).toEqual([])
	})

	test('latest restores to the time RDS names, at a whole second', async () => {
		const rds = fakeRds([instance(LIVE, 'db-ORIGINAL00000000000000', { latestRestorableTime: new Date('2026-12-01T10:15:00.750Z') })])
		const { run, log } = restoreRun(rds)
		const result = await runAwsRestore({ ...run, options: { ...run.options, to: 'latest' } })
		expect(result?.to).toEqual(LATEST)
		expect(rds.events[0]).toBe(`restore ${LIVE} -> ${awsRestoreNames(LATEST).restored}`)
		expect(log.some((line) => line.includes('--to=2026-12-01T10:15:00Z'))).toBe(true)
	})

	test('changes nothing for a time RDS cannot reach, the wrong account, a declined question or an unknown state', async () => {
		const late = fakeRds([instance(LIVE, 'db-ORIGINAL00000000000000')])
		const lateRun = restoreRun(late).run
		await expect(runAwsRestore({ ...lateRun, options: { ...lateRun.options, to: new Date('2026-12-01T10:16:00Z') } })).rejects.toThrow(
			'up to 2026-12-01T10:15:00Z',
		)
		const other = fakeRds([instance(LIVE, 'db-ORIGINAL00000000000000')])
		await expect(runAwsRestore(restoreRun(other, { sts: { callerAccount: async () => '210987654321' } }).run)).rejects.toThrow('not account')
		const declined = fakeRds([instance(LIVE, 'db-ORIGINAL00000000000000')])
		expect(await runAwsRestore(restoreRun(declined, { confirmations: { confirm: async () => false } }).run)).toBeNull()
		const lost = fakeRds([instance(NAMES.restored, 'db-RESTOREDCOPY0000000000')])
		await expect(runAwsRestore(restoreRun(lost).run)).rejects.toThrow('in no state a restore')
		for (const fake of [late, other, declined, lost]) expect(fake.events).toEqual([])
	})

	test('a rename an earlier run started is waited for, never sent again', async () => {
		const outgoing = fakeRds([instance(NAMES.restored, 'db-RESTOREDCOPY0000000000')])
		outgoing.instances.set(LIVE, { entry: instance(LIVE, 'db-ORIGINAL00000000000000', { status: 'renaming', state: 'busy' }), busyReads: 0 })
		// RDS lists the instance under its old name while it renames; the new name appears once the rename completes, a few
		// reads later.
		const describe = outgoing.rds.describeInstance
		let reads = 0
		let moved = false
		outgoing.rds.describeInstance = async (identifier) => {
			if (!moved && outgoing.instances.get(LIVE)?.entry.status === 'renaming' && ++reads > 2) {
				moved = true
				const held = outgoing.instances.get(LIVE)
				outgoing.instances.delete(LIVE)
				if (held !== undefined) {
					outgoing.instances.set(NAMES.replaced, {
						entry: { ...held.entry, identifier: NAMES.replaced, status: 'available', state: 'available' },
						busyReads: 0,
					})
				}
			}
			return describe(identifier)
		}
		await runAwsRestore(restoreRun(outgoing).run)
		expect(outgoing.events.filter((event) => event.startsWith('rename'))).toEqual([`rename ${NAMES.restored} -> ${LIVE}`])
		expect(outgoing.instances.get(LIVE)?.entry.resourceId).toBe('db-RESTOREDCOPY0000000000')
	})

	test('the stack instance is awaited before it is renamed aside: a backup started meanwhile is not refused', async () => {
		const rds = fakeRds([instance(LIVE, 'db-ORIGINAL00000000000000')])
		const restore = rds.rds.restoreToPointInTime
		rds.rds.restoreToPointInTime = async (input) => {
			const created = await restore(input)
			const held = rds.instances.get(LIVE)
			if (held !== undefined) rds.instances.set(LIVE, { entry: { ...held.entry, status: 'backing-up', state: 'busy' }, busyReads: 3 })
			return created
		}
		await runAwsRestore(restoreRun(rds).run)
		expect(rds.instances.get(LIVE)?.entry.resourceId).toBe('db-RESTOREDCOPY0000000000')
	})

	test('refuses while the database stack is being updated', async () => {
		const rds = fakeRds([instance(LIVE, 'db-ORIGINAL00000000000000')])
		const { run } = restoreRun(rds)
		const findStack = run.cloudFormation.findStack
		await expect(
			runAwsRestore({
				...run,
				cloudFormation: {
					...run.cloudFormation,
					findStack: async (name) =>
						name === AWS_DATABASE_STACK
							? { stackId: `arn:aws:cloudformation:eu-central-1:${ACCOUNT}:stack/${name}/1`, status: 'UPDATE_IN_PROGRESS' }
							: findStack(name),
				},
			}),
		).rejects.toThrow('UPDATE_IN_PROGRESS')
		expect(rds.events).toEqual([])
	})

	test('a copy RDS could not finish stops the run before the stack instance is renamed', async () => {
		const rds = fakeRds([instance(LIVE, 'db-ORIGINAL00000000000000')])
		const restore = rds.rds.restoreToPointInTime
		rds.rds.restoreToPointInTime = async (input) => {
			const created = await restore(input)
			rds.instances.set(input.target, { entry: { ...created, status: 'incompatible-restore', state: 'failed' }, busyReads: 0 })
			return created
		}
		await expect(runAwsRestore(restoreRun(rds).run)).rejects.toThrow('incompatible-restore')
		expect(rds.events).toEqual([`restore ${LIVE} -> ${NAMES.restored}`])
	})
})

describe('parseAwsRestoreArgs', () => {
	const env = {}
	test('takes the account, the region, latest or a time with its offset, and --yes', () => {
		expect(parseAwsRestoreArgs(['--account-id=123456789012', '--region=eu-central-1', '--to=latest'], env)).toEqual({
			accountId: ACCOUNT,
			region: 'eu-central-1',
			to: 'latest',
			unattended: false,
		})
		expect(parseAwsRestoreArgs(['--account-id=123456789012', '--region=eu-central-1', '--to=2026-12-01T10:15:30.900+01:00', '--yes'], env)).toEqual({
			accountId: ACCOUNT,
			region: 'eu-central-1',
			to: new Date('2026-12-01T09:15:30Z'),
			unattended: true,
		})
	})

	test('refuses a time without an offset, an unknown flag and a missing time', () => {
		const base = ['--account-id=123456789012', '--region=eu-central-1']
		expect(() => parseAwsRestoreArgs([...base, '--to=2026-12-01T10:15:00'], env)).toThrow('with its offset')
		expect(() => parseAwsRestoreArgs([...base, '--to=yesterday'], env)).toThrow('with its offset')
		expect(() => parseAwsRestoreArgs([...base, '--to=latest', '--commit=abc'], env)).toThrow('is not an argument')
		expect(() => parseAwsRestoreArgs(base, env)).toThrow()
	})

	test('names the copy and the replaced instance from the time alone, as RDS identifiers', () => {
		expect(awsRestoreNames(new Date('2026-12-01T09:00:05Z'))).toEqual({
			restored: 'fabrika-restore-20261201-090005',
			replaced: 'fabrika-replaced-20261201-090005',
		})
	})
})
