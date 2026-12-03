import type { ProviderDeploymentNamespace } from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import { ZeropsApiError, type ZeropsBackupConfig, type ZeropsBackupFile, type ZeropsService } from '../api'
import { backupFileTime, createZeropsBackups, readBackupPeriod, summarizeBackups } from '../backups'
import { createZeropsArtifactSourceDescriptor } from '../manifest'
import { envelope } from '../namespace/codec'

const NOW = new Date('2026-12-03T09:30:00Z')
const signal = new AbortController().signal

const retention = {
	maxTotalFiles: 50,
	maxTotalGiB: 5,
	protectedTags: [],
	minDaily: 7,
	maxDaily: 0,
	minWeekly: 4,
	maxWeekly: 0,
	minMonthly: 3,
	maxMonthly: 0,
}

const config = (backupPeriod: string): ZeropsBackupConfig => ({ backupPeriod, defaultRetentionPolicy: retention })

describe('readBackupPeriod', () => {
	test('an hourly period expects the run of the last settled hour', () => {
		expect(readBackupPeriod('0 * * * *', NOW)).toEqual({ text: 'every hour at :00 UTC', expectedSince: new Date('2026-12-03T08:00:00Z') })
		// At 09:05 the 09:00 run may still be dumping, so the 08:00 one is the newest expected.
		expect(readBackupPeriod('0 * * * *', new Date('2026-12-03T09:05:00Z')).expectedSince).toEqual(new Date('2026-12-03T08:00:00Z'))
		expect(readBackupPeriod('0 * * * *', new Date('2026-12-03T10:00:00Z')).expectedSince).toEqual(new Date('2026-12-03T09:00:00Z'))
	})

	test('a daily period expects the run of the last settled day', () => {
		expect(readBackupPeriod('1 0 * * *', NOW)).toEqual({ text: 'every day at 00:01 UTC', expectedSince: new Date('2026-12-03T00:01:00Z') })
		expect(readBackupPeriod('31 0 * * *', new Date('2026-12-03T01:00:00Z')).expectedSince).toEqual(new Date('2026-12-02T00:31:00Z'))
		expect(readBackupPeriod('31 0 * * *', new Date('2026-12-03T01:31:00Z')).expectedSince).toEqual(new Date('2026-12-03T00:31:00Z'))
	})

	test('any other period is shown as it is and judged against nothing', () => {
		expect(readBackupPeriod('0 */6 * * *', NOW)).toEqual({ text: 'cron "0 */6 * * *" (UTC)', expectedSince: null })
		expect(readBackupPeriod('61 * * * *', NOW)).toEqual({ text: 'cron "61 * * * *" (UTC)', expectedSince: null })
		expect(readBackupPeriod('', NOW)).toEqual({ text: null, expectedSince: null })
	})
})

describe('summarizeBackups', () => {
	// The shape read live on 2026-12-03: newest first, named by their UTC start.
	const files: ZeropsBackupFile[] = [
		{ name: '2026-12-03 09:00:06', tags: ['daily'], size: 86175 },
		{ name: '2026-12-03 08:00:06', tags: ['daily'], size: 86171 },
		{ name: '2026-11-24 14:00:00', tags: ['daily', 'weekly', 'monthly'], size: 48100 },
	]

	test('names the newest and the oldest restore point, the count, the schedule and the retention', () => {
		expect(summarizeBackups(config('0 * * * *'), files, NOW)).toEqual({
			state: 'read',
			schedule: 'every hour at :00 UTC',
			retention: 'at most 50 backups and 5 GiB; at least 7 daily, 4 weekly and 3 monthly',
			expectedSince: '2026-12-03T08:00:00.000Z',
			count: 3,
			newest: { at: '2026-12-03T09:00:06.000Z', bytes: 86175 },
			oldestAt: '2026-11-24T14:00:00.000Z',
		})
	})

	test("the service's own retention wins over the default", () => {
		const own = { ...retention, maxTotalFiles: 20 }
		const summary = summarizeBackups({ backupPeriod: '0 * * * *', defaultRetentionPolicy: retention, retentionPolicy: own }, files, NOW)
		expect(summary.state === 'read' ? summary.retention : null).toStartWith('at most 20 backups')
	})

	test('a store created after the due run is not due a backup from it', () => {
		const young = summarizeBackups(config('31 0 * * *'), [], NOW, new Date('2026-12-03T05:00:00Z'))
		expect(young).toMatchObject({ schedule: 'every day at 00:31 UTC', expectedSince: null, newest: null })
		const old = summarizeBackups(config('31 0 * * *'), [], NOW, new Date('2026-12-02T05:00:00Z'))
		expect(old).toMatchObject({ expectedSince: '2026-12-03T00:31:00.000Z' })
	})

	test('no backup reads as none, and a file named in another form counts but dates nothing', () => {
		expect(summarizeBackups(config('31 0 * * *'), [], NOW)).toMatchObject({ count: 0, newest: null, oldestAt: null })
		expect(summarizeBackups(config('31 0 * * *'), [{ name: 'manual', tags: [] }], NOW)).toMatchObject({ count: 1, newest: null })
		expect(backupFileTime('2026-13-01 00:00:00')).toBeNull()
		expect(backupFileTime('2026-02-30 00:00:00')).toBeNull()
		expect(backupFileTime('2026-12-03T09:00:06Z')).toBeNull()
	})
})

const service = (id: string, name: string, base: string, projectId: string): ZeropsService => ({ id, name, base, projectId, status: 'ACTIVE' })

const proxySource = {
	repository: { owner: 'example', name: 'platform' },
	commitSha: 'a'.repeat(40),
	descriptor: await createZeropsArtifactSourceDescriptor('zerops:\n  - setup: proxy\n'),
}

const namespace = (id: string, projectId: string | undefined): ProviderDeploymentNamespace => ({
	id,
	env: 'prod',
	target: envelope({ proxySource, ...(projectId === undefined ? {} : { projectId }) }),
})

describe('createZeropsBackups', () => {
	const projects: Record<string, ZeropsService[]> = {
		installation: [
			service('db-1', 'db', 'postgresql:single@18', 'installation'),
			service('ops-db', 'operationsdb', 'postgresql:single@18', 'installation'),
			service('storage-1', 'storage', 'object-storage', 'installation'),
			service('control-1', 'control', 'alpine/bun@1.3', 'installation'),
			service('build-1', 'buildcontrolv1', 'alpine/bun@1.3', 'installation'),
		],
		apps: [service('pg-1', 'postgres', 'postgresql:ha@18', 'apps'), service('files-1', 'notesfiles', 'object-storage', 'apps')],
	}
	const backups: Record<string, { config: ZeropsBackupConfig; files: ZeropsBackupFile[] }> = {
		'db-1': { config: config('0 * * * *'), files: [{ name: '2026-12-03 09:00:06', tags: ['daily'], size: 10 }] },
		'pg-1': { config: config('31 0 * * *'), files: [] },
	}
	const api = {
		listProjectServices: async ({ projectId }: { projectId: string }) => {
			const listed = projects[projectId]
			if (listed === undefined) throw new ZeropsApiError('zerops: list project services failed (404)', 404, 'projectNotFound')
			return listed
		},
		getBackupConfig: async ({ serviceId }: { serviceId: string }) => {
			const found = backups[serviceId]
			if (found === undefined) throw new ZeropsApiError('zerops: list backups failed (403) — forbidden', 403, 'forbidden')
			return found.config
		},
		listBackups: async ({ serviceId }: { serviceId: string }) => backups[serviceId]?.files ?? [],
	}

	test("reads every database and bucket of the installation's and each namespace's project", async () => {
		const read = await createZeropsBackups({ api, installationProjectId: 'installation' }).read({
			namespaces: [namespace('apps', 'apps')],
			now: NOW,
			signal,
		})
		expect(read.map(({ placement, name, kind, backups: state }) => [placement, name, kind, state.state])).toEqual([
			[{ kind: 'installation' }, 'db', 'database', 'read'],
			[{ kind: 'installation' }, 'operationsdb', 'database', 'unreadable'],
			[{ kind: 'installation' }, 'storage', 'objectStorage', 'notBackedUp'],
			[{ kind: 'namespace', namespaceId: 'apps' }, 'notesfiles', 'objectStorage', 'notBackedUp'],
			[{ kind: 'namespace', namespaceId: 'apps' }, 'postgres', 'database', 'read'],
		])
		expect(read[1]?.backups).toEqual({ state: 'unreadable', reason: 'the Zerops API answered 403 forbidden' })
		expect(read[4]?.backups).toMatchObject({ count: 0, newest: null, schedule: 'every day at 00:31 UTC' })
	})

	test('a project it cannot read, or none to read, is one unreadable entry of its placement', async () => {
		const read = await createZeropsBackups({ api }).read({
			namespaces: [namespace('gone', 'missing-project'), namespace('pending', undefined)],
			now: NOW,
			signal,
		})
		expect(read).toEqual([
			{
				placement: { kind: 'installation' },
				name: 'project',
				kind: 'database',
				backups: { state: 'unreadable', reason: 'Control does not know the installation project until the next platform deploy' },
			},
			{
				placement: { kind: 'namespace', namespaceId: 'gone' },
				name: 'project',
				kind: 'database',
				backups: { state: 'unreadable', reason: 'the Zerops API answered 404 projectNotFound' },
			},
			{
				placement: { kind: 'namespace', namespaceId: 'pending' },
				name: 'project',
				kind: 'database',
				backups: { state: 'unreadable', reason: 'the namespace has no Zerops project yet' },
			},
		])
	})
})
