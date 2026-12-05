import {
	type ProviderBackupDownload,
	ProviderBackupDownloadError,
	type ProviderDeploymentNamespace,
	type ProviderEnvironment,
} from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import { ZeropsApiError, type ZeropsBackupConfig, type ZeropsBackupFile, type ZeropsBackupStart, type ZeropsService } from '../api'
import {
	backupFileTime,
	createZeropsBackups,
	readBackupPeriod,
	summarizeBackups,
	ZEROPS_POSTGRES_BACKUP_FORMAT,
	type ZeropsBackupsOptions,
	zeropsDumpTag,
} from '../backups'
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
		expect(summarizeBackups(config('0 */6 * * *'), [], NOW)).toMatchObject({ scheduleJudged: false, expectedSince: null })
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
			scheduleJudged: true,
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
		expect(young).toMatchObject({ schedule: 'every day at 00:31 UTC', scheduleJudged: true, expectedSince: null, newest: null })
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
		findService: () => Promise.reject(new Error('the read finds no single service')),
		createBackup: () => Promise.reject(new Error('the read takes no backup')),
		createBackupDownloadUrl: () => Promise.reject(new Error('the read makes no link')),
	}
	const readOnly = (installationProjectId?: string): ZeropsBackupsOptions => ({
		api,
		...(installationProjectId === undefined ? {} : { installationProjectId }),
		environmentDatabase: () => {
			throw new Error('the read resolves no environment')
		},
		sleep: async () => {},
	})

	test("reads every database and bucket of the installation's and each namespace's project", async () => {
		const read = await createZeropsBackups(readOnly('installation')).read({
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

	test('a project it cannot read is one unreadable entry of its placement; a namespace without one yet holds none', async () => {
		const read = await createZeropsBackups(readOnly()).read({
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
		])
	})
})

describe('download', () => {
	const LINK = 'https://proxy.app-prg1.zerops.io/api/rest/public/backup/download?token=secret-token'
	const services: Record<string, ZeropsService> = {
		'installation/db': service('db-1', 'db', 'postgresql:single@18', 'installation'),
		'installation/control': service('control-1', 'control', 'alpine/bun@1.3', 'installation'),
		'apps/postgres': service('pg-1', 'postgres', 'postgresql:single@18', 'apps'),
	}
	const environment = (appId: string): ProviderEnvironment => ({
		appId,
		env: 'prod',
		// The harness resolves the database itself, so neither envelope is decoded.
		target: namespace('apps', 'apps').target,
		artifact: namespace('apps', 'apps').target,
	})

	const harness = (
		input: {
			files?: ZeropsBackupFile[]
			start?: ZeropsBackupStart | 'refused' | 'cutOff'
			listedAfter?: number
			installationProjectId?: string | null
		} = {},
	) => {
		const calls: string[] = []
		let lists = 0
		let now = 1_000_000
		const tagged: ZeropsBackupFile[] = []
		const options: ZeropsBackupsOptions = {
			api: {
				listProjectServices: () => Promise.reject(new Error('a download lists no project')),
				getBackupConfig: () => Promise.reject(new Error('a download reads no schedule')),
				findService: async ({ projectId, hostname }) => {
					calls.push(`find:${projectId}/${hostname}`)
					return services[`${projectId}/${hostname}`] ?? null
				},
				listBackups: async ({ serviceId }) => {
					calls.push(`list:${serviceId}`)
					lists++
					return [...(input.files ?? []), ...(lists > (input.listedAfter ?? 0) ? tagged : [])]
				},
				createBackup: async ({ serviceId, tags }) => {
					calls.push(`backup:${serviceId}:${tags.join(',')}`)
					if (input.start === 'refused') throw new ZeropsApiError('zerops: create a backup failed (400)', 400, 'serviceStackIsNotReady')
					if (input.start === 'cutOff') {
						// The request outlives the whole wait, and its timeout aborts it.
						now += 60_000
						throw new DOMException('timed out', 'TimeoutError')
					}
					tagged.push({ name: '2026-12-05 10:00:01', tags, size: 2048 })
					return input.start ?? { success: true, async: false }
				},
				createBackupDownloadUrl: async ({ serviceId, name }) => {
					calls.push(`link:${serviceId}:${name}`)
					return LINK
				},
			},
			...(input.installationProjectId === null ? {} : { installationProjectId: input.installationProjectId ?? 'installation' }),
			environmentDatabase: (env) => {
				if (env.appId === 'nodb') throw new ProviderBackupDownloadError('zerops: nodb/prod declares no database', 'noDatabase')
				return { projectId: 'apps', hostname: env.appId === 'notes' ? 'postgres' : `${env.appId}db`, shared: env.appId === 'notes' }
			},
			sleep: async (ms) => {
				now += ms
			},
			clock: { now: () => now, timeout: () => new AbortController().signal },
		}
		return { calls, backups: createZeropsBackups(options), at: () => now }
	}
	const refusal = (promise: Promise<ProviderBackupDownload>) =>
		promise.then(
			() => null,
			(error: unknown) => error instanceof ProviderBackupDownloadError ? { code: error.code, message: error.message } : error,
		)

	test("an installation database's newest backup, by the time its name gives", async () => {
		const { calls, backups } = harness({
			files: [
				{ name: '2026-12-04 23:00:06', tags: ['daily'], size: 94347 },
				{ name: '2026-12-05 09:00:06', tags: ['daily'], size: 95000 },
				{ name: 'manual', tags: [] },
				{ name: '2026-12-01 00:00:04', tags: ['daily', 'monthly'], size: 85700 },
			],
		})
		const link = await backups.download?.({ subject: { kind: 'installation', store: 'db' }, fresh: null, signal })
		expect(link).toEqual({
			url: LINK,
			store: 'db',
			shared: false,
			backup: '2026-12-05 09:00:06',
			takenAt: '2026-12-05T09:00:06.000Z',
			bytes: 95000,
			fresh: false,
			format: ZEROPS_POSTGRES_BACKUP_FORMAT,
		})
		expect(calls).toEqual(['find:installation/db', 'list:db-1', 'link:db-1:2026-12-05 09:00:06'])
	})

	test("an application's database, and the namespace's shared one says so", async () => {
		const { calls, backups } = harness({ files: [{ name: '2026-12-05 00:01:00', tags: ['daily'] }] })
		const link = await backups.download?.({ subject: { kind: 'environment', environment: environment('notes') }, fresh: null, signal })
		expect(link).toMatchObject({ store: 'postgres', shared: true, bytes: null })
		expect(calls[0]).toBe('find:apps/postgres')
	})

	test('fresh: takes a tagged backup, waits until it is listed, and links that one, not the newest scheduled', async () => {
		const { calls, backups } = harness({
			files: [{ name: '2026-12-05 11:00:00', tags: ['daily'] }],
			start: { success: true, async: true },
			listedAfter: 2,
		})
		const id = '019aeb1c-7d2e-7a10-9c3b-5f6e7d8c9b0a'
		const link = await backups.download?.({ subject: { kind: 'installation', store: 'db' }, fresh: { id, waitUntilMs: 1_000_000 + 180_000 }, signal })
		expect(zeropsDumpTag(id)).toBe('dump-019aeb1c7d2e7a109c3')
		expect(zeropsDumpTag(id).length).toBeLessThanOrEqual(24)
		expect(link).toMatchObject({ backup: '2026-12-05 10:00:01', fresh: true, bytes: 2048 })
		expect(calls).toEqual([
			'find:installation/db',
			'backup:db-1:dump-019aeb1c7d2e7a109c3',
			'list:db-1',
			'list:db-1',
			'list:db-1',
			'link:db-1:2026-12-05 10:00:01',
		])
	})

	test('fresh: a backup not listed by the wait is pending, and no link is made', async () => {
		const { calls, backups, at } = harness({ start: { success: true, async: true }, listedAfter: 1_000 })
		const result = await refusal(
			backups.download!({ subject: { kind: 'installation', store: 'db' }, fresh: { id: 'a'.repeat(32), waitUntilMs: 1_000_000 + 180_000 }, signal }),
		)
		expect(result).toMatchObject({ code: 'backupPending', message: expect.stringContaining('so no link was made') })
		expect(at()).toBeLessThanOrEqual(1_000_000 + 180_000)
		expect(calls.some((call) => call.startsWith('link:'))).toBe(false)
	})

	test('fresh: a backup answered finished is confirmed by one list read and linked', async () => {
		const { calls, backups } = harness({ files: [{ name: '2026-12-05 09:00:06', tags: ['daily'] }] })
		const link = await backups.download?.({
			subject: { kind: 'installation', store: 'db' },
			fresh: { id: 'b'.repeat(32), waitUntilMs: 1_050_000 },
			signal,
		})
		expect(link).toMatchObject({ backup: '2026-12-05 10:00:01', fresh: true })
		expect(calls).toEqual(['find:installation/db', `backup:db-1:dump-${'b'.repeat(19)}`, 'list:db-1', 'link:db-1:2026-12-05 10:00:01'])
	})

	test('fresh: a refused backup has failed, and one the wait cut off is pending', async () => {
		const fresh = { id: 'c'.repeat(32), waitUntilMs: 1_050_000 }
		const refused = harness({ start: 'refused' })
		expect(await refusal(refused.backups.download!({ subject: { kind: 'installation', store: 'db' }, fresh, signal }))).toEqual({
			code: 'backupFailed',
			message: 'zerops: the backup of db was refused (serviceStackIsNotReady); no link was made',
		})
		const cutOff = harness({ start: 'cutOff' })
		expect(await refusal(cutOff.backups.download!({ subject: { kind: 'installation', store: 'db' }, fresh, signal }))).toMatchObject({
			code: 'backupPending',
		})
		expect([...refused.calls, ...cutOff.calls].some((call) => call.startsWith('link:'))).toBe(false)
	})

	test('refuses, naming no link: an unknown or non-PostgreSQL store, no database, no backup, an unknown project', async () => {
		const { backups } = harness()
		expect(await refusal(backups.download!({ subject: { kind: 'installation', store: 'missing' }, fresh: null, signal }))).toEqual({
			code: 'unknownStore',
			message: 'zerops: the installation has no PostgreSQL service named missing',
		})
		expect(await refusal(backups.download!({ subject: { kind: 'installation', store: 'control' }, fresh: null, signal }))).toMatchObject({
			code: 'unknownStore',
		})
		expect(await refusal(backups.download!({ subject: { kind: 'environment', environment: environment('nodb') }, fresh: null, signal })))
			.toMatchObject({ code: 'noDatabase' })
		expect(await refusal(backups.download!({ subject: { kind: 'environment', environment: environment('crm') }, fresh: null, signal })))
			.toEqual({ code: 'noDatabase', message: 'zerops: the database crmdb does not exist yet; deploy the environment first' })
		expect(await refusal(backups.download!({ subject: { kind: 'installation', store: 'db' }, fresh: null, signal }))).toEqual({
			code: 'noBackup',
			message: 'zerops: db has no stored backup yet',
		})
		const unknownProject = harness({ installationProjectId: null })
		expect(await refusal(unknownProject.backups.download!({ subject: { kind: 'installation', store: 'db' }, fresh: null, signal }))).toEqual({
			code: 'noDatabase',
			message: 'zerops: Control does not know the installation project until the next platform deploy',
		})
		expect(unknownProject.calls).toEqual([])
	})

	test("a refused link call names the platform's status only", async () => {
		const failing = createZeropsBackups({
			api: {
				listProjectServices: () => Promise.reject(new Error('unused')),
				getBackupConfig: () => Promise.reject(new Error('unused')),
				findService: async () => services['installation/db'] ?? null,
				listBackups: async () => [{ name: '2026-12-05 09:00:06', tags: ['daily'] }],
				createBackup: () => Promise.reject(new Error('unused')),
				createBackupDownloadUrl: () => Promise.reject(new ZeropsApiError('zerops: create a backup link failed (403)', 403, '')),
			},
			installationProjectId: 'installation',
			environmentDatabase: () => {
				throw new Error('unused')
			},
			sleep: async () => {},
		})
		expect(await refusal(failing.download!({ subject: { kind: 'installation', store: 'db' }, fresh: null, signal }))).toEqual({
			code: 'unavailable',
			message: 'zerops: making a link to the backup 2026-12-05 09:00:06 of db failed (403)',
		})
	})
})
