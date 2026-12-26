import type { IngestMessage } from '@fabrika/operations-contract'
import { MemoryBlobs, MemoryQueue } from '@fabrika/platform/testing'
import { describe, expect, test } from 'bun:test'
import { archiveDeadEvent, persistIngest } from '../pipeline.js'
import { createSqliteOperationsRepositories } from '../repositories.js'
import { createHarness } from './helpers/sqlite.js'

function message(input: { sourceId: string; eventId: string; fingerprint?: string; receivedAt?: number; release?: string }): IngestMessage {
	return {
		projectId: input.sourceId,
		eventId: input.eventId,
		fingerprint: input.fingerprint ?? 'fp-shared',
		title: 'TypeError: broken',
		culprit: 'handler',
		level: 'error',
		release: input.release ?? 'release-1',
		receivedAt: input.receivedAt ?? 1_000,
		payload: { event_id: input.eventId, message: 'private payload' },
	}
}

async function source(harness: ReturnType<typeof createHarness>, id: string): Promise<void> {
	await harness.repositories.sources.upsert({
		id,
		appId: id,
		environment: 'production',
		displayName: id,
		enabled: true,
	})
}

describe('Operations portable repositories', () => {
	test('replaces one complete repository capability at the composition root', () => {
		const harness = createHarness()
		const sources = harness.repositories.sources
		const repositories = createSqliteOperationsRepositories(harness.db, { replacements: { sources } })
		expect(repositories.sources).toBe(sources)
		expect(repositories.ingest).toBeDefined()
		expect(repositories.alerts).toBeDefined()
	})

	test('reserves a numeric ingest id once and consumes the portable rate window atomically', async () => {
		const harness = createHarness(() => 1_000)
		await source(harness, 'source-a')
		expect(await harness.repositories.sources.ensureIngestProjectId('source-a', '123456')).toBe('123456')
		expect(await harness.repositories.sources.ensureIngestProjectId('source-a', '999999')).toBe('123456')
		const decisions = await Promise.all(
			Array.from({ length: 305 }, () =>
				harness.repositories.ingestRateLimits.consume({
					sourceId: 'source-a',
					windowStart: 0,
					limit: 300,
				})),
		)
		expect(decisions.filter(Boolean)).toHaveLength(300)
		expect(await harness.repositories.ingestRateLimits.prune(60_000)).toBe(1)
	})

	test('records the first source disable time and clears it on re-enable', async () => {
		let now = 1_000
		const harness = createHarness(() => now)
		await source(harness, 'source-a')
		now = 2_000
		expect(
			await harness.repositories.sources.upsert({
				id: 'ignored-on-conflict',
				appId: 'source-a',
				environment: 'production',
				displayName: 'source-a',
				enabled: false,
			}),
		).toMatchObject({ enabled: 0, disabled_at: 2_000 })
		now = 3_000
		expect(
			await harness.repositories.sources.upsert({
				id: 'ignored-on-conflict',
				appId: 'source-a',
				environment: 'production',
				displayName: 'source-a',
				enabled: false,
			}),
		).toMatchObject({ enabled: 0, disabled_at: 2_000 })
		now = 4_000
		expect(
			await harness.repositories.sources.upsert({
				id: 'ignored-on-conflict',
				appId: 'source-a',
				environment: 'production',
				displayName: 'source-a',
				enabled: true,
			}),
		).toMatchObject({ enabled: 1, disabled_at: null })
	})

	test('makes duplicate queue delivery an exact no-op and isolates equal fingerprints by source', async () => {
		const harness = createHarness(() => 3_000)
		const blobs = new MemoryBlobs()
		const queue = new MemoryQueue<IngestMessage>()
		const env = { repositories: harness.repositories, payloads: blobs, ingestQueue: queue }
		await source(harness, 'source-a')
		await source(harness, 'source-b')

		const first = message({ sourceId: 'source-a', eventId: 'event-a', receivedAt: 1_000 })
		expect((await persistIngest(env, first)).duplicate).toBe(false)
		expect((await persistIngest(env, first)).duplicate).toBe(true)
		expect(
			(await persistIngest(
				env,
				message({
					sourceId: 'source-a',
					eventId: 'event-a',
					fingerprint: 'attacker-changed-fingerprint',
					receivedAt: 9_000,
				}),
			)).issue.fingerprint,
		).toBe('fp-shared')
		await persistIngest(env, message({ sourceId: 'source-a', eventId: 'event-b', receivedAt: 2_000 }))
		await persistIngest(env, message({ sourceId: 'source-b', eventId: 'event-c', receivedAt: 4_000 }))

		expect((await harness.repositories.ingest.counts({ sourceId: 'source-a' }))[0]?.count).toBe(2)
		expect((await harness.repositories.ingest.counts({ sourceId: 'source-b' }))[0]?.count).toBe(1)
		expect((await harness.repositories.ingest.getIssue('source-a', 'fp-shared'))?.last_seen).toBe(2_000)
		expect((await harness.repositories.ingest.getIssue('source-b', 'fp-shared'))?.last_seen).toBe(4_000)
		expect(harness.sqlite.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM occurrences').get()?.n).toBe(3)
	})

	test('buckets exact occurrences without object-store listing', async () => {
		const harness = createHarness(() => 10_000)
		const blobs = new MemoryBlobs()
		const env = { repositories: harness.repositories, payloads: blobs, ingestQueue: new MemoryQueue<IngestMessage>() }
		await source(harness, 'source-a')
		await persistIngest(env, message({ sourceId: 'source-a', eventId: 'one', receivedAt: 1_000 }))
		await persistIngest(env, message({ sourceId: 'source-a', eventId: 'two', receivedAt: 2_000 }))
		await persistIngest(env, message({ sourceId: 'source-a', eventId: 'three', receivedAt: 9_000 }))

		expect(
			await harness.repositories.ingest.series({
				sourceId: 'source-a',
				since: 0,
				until: 10_000,
				buckets: 2,
			}),
		).toEqual([
			{ fingerprint: 'fp-shared', bucket: 0, count: 2 },
			{ fingerprint: 'fp-shared', bucket: 1, count: 1 },
		])
	})

	test('applies regressions and unsnoozes once across duplicate delivery', async () => {
		const harness = createHarness(() => 10_000)
		const env = {
			repositories: harness.repositories,
			payloads: new MemoryBlobs(),
			ingestQueue: new MemoryQueue<IngestMessage>(),
		}
		await source(harness, 'source-a')
		await persistIngest(env, message({ sourceId: 'source-a', eventId: 'before', receivedAt: 1_000 }))
		harness.sqlite.run(
			`UPDATE issues SET status = 'resolved', resolved_in_release = NULL
			 WHERE source_id = 'source-a' AND fingerprint = 'fp-shared'`,
		)
		const regression = message({ sourceId: 'source-a', eventId: 'regression', receivedAt: 2_000 })
		expect((await persistIngest(env, regression)).issue.status).toBe('open')
		expect((await persistIngest(env, regression)).duplicate).toBe(true)
		await persistIngest(env, message({ sourceId: 'source-a', eventId: 'after-regression', receivedAt: 3_000 }))
		harness.sqlite.run(
			`UPDATE issues SET status = 'ignored', snooze_until_count = 4
			 WHERE source_id = 'source-a' AND fingerprint = 'fp-shared'`,
		)
		const unsnooze = message({ sourceId: 'source-a', eventId: 'unsnooze', receivedAt: 4_000 })
		expect((await persistIngest(env, unsnooze)).issue.status).toBe('open')
		expect((await persistIngest(env, unsnooze)).duplicate).toBe(true)
		const issue = await harness.repositories.issues.get('source-a', 'fp-shared')
		expect(issue?.regressed_at).toBe(2_000)
		expect(await harness.repositories.issues.activity('source-a', 'fp-shared')).toMatchObject([
			{ kind: 'regressed', at: 2_000 },
			{ kind: 'unsnoozed', at: 4_000 },
		])
	})

	test('an issue resolved in a release reopens only from a release first deployed after it', async () => {
		let now = 0
		const harness = createHarness(() => now)
		const env = {
			repositories: harness.repositories,
			payloads: new MemoryBlobs(),
			ingestQueue: new MemoryQueue<IngestMessage>(),
		}
		await source(harness, 'source-a')
		const deploy = async (name: string, at: number, reportedAt = at): Promise<void> => {
			now = reportedAt
			await harness.repositories.artifacts.upsertRelease({
				id: `id-${name}`,
				sourceId: 'source-a',
				runId: `run-${name}-${at}`,
				commitSha: name,
				releaseName: name,
				state: 'succeeded',
				artifactState: 'complete',
				observedAt: at,
			})
		}
		const statusAfter = async (eventId: string, release?: string): Promise<string> =>
			(await persistIngest(env, message({ sourceId: 'source-a', eventId, receivedAt: now, ...(release === undefined ? {} : { release }) }))).issue.status

		await deploy('v1', 1_000)
		expect(await statusAfter('first', 'v1')).toBe('open')
		await deploy('v2', 2_000)
		await harness.repositories.issues.mutate({
			sourceId: 'source-a',
			fingerprint: 'fp-shared',
			mutation: { kind: 'resolve_in_release', release: 'v2' },
			actorId: null,
			actorLabel: null,
		})

		// The older version still runs beside the new one, and is even deployed again.
		expect(await statusAfter('old-still-running', 'v1')).toBe('resolved')
		await deploy('v1', 3_000)
		expect(await statusAfter('old-deployed-again', 'v1')).toBe('resolved')
		expect(await statusAfter('same-release', 'v2')).toBe('resolved')
		expect(await statusAfter('unknown-release', 'v9')).toBe('resolved')

		// Observed before v2, and reported only now: it is no newer for arriving late.
		await deploy('v0', 1_500, 3_500)
		expect(await statusAfter('old-reported-late', 'v0')).toBe('resolved')

		await deploy('v3', 4_000)
		expect(await statusAfter('old-after-newer-deploy', 'v1')).toBe('resolved')
		expect(await statusAfter('newer', 'v3')).toBe('open')
		expect((await harness.repositories.ingest.counts({ sourceId: 'source-a' }))[0]?.count).toBe(8)
		expect((await harness.repositories.issues.activity('source-a', 'fp-shared')).map((item) => item.kind)).toEqual(['snoozed', 'regressed'])
	})

	test('a plain ignore stays muted, and a time snooze reopens at its time without a regression', async () => {
		const harness = createHarness(() => 10_000)
		const env = {
			repositories: harness.repositories,
			payloads: new MemoryBlobs(),
			ingestQueue: new MemoryQueue<IngestMessage>(),
		}
		await source(harness, 'source-a')
		await persistIngest(env, message({ sourceId: 'source-a', eventId: 'before', receivedAt: 1_000 }))
		const issue = { sourceId: 'source-a', fingerprint: 'fp-shared', actorId: null, actorLabel: null }
		await harness.repositories.issues.mutate({ ...issue, mutation: { kind: 'status', status: 'ignored' } })
		expect((await persistIngest(env, message({ sourceId: 'source-a', eventId: 'muted', receivedAt: 2_000 }))).issue.status).toBe('ignored')
		await harness.repositories.issues.mutate({ ...issue, mutation: { kind: 'snooze_until', until: 5_000 } })
		expect((await persistIngest(env, message({ sourceId: 'source-a', eventId: 'early', receivedAt: 4_999 }))).issue.status).toBe('ignored')
		const { issue: reopened } = await persistIngest(env, message({ sourceId: 'source-a', eventId: 'due', receivedAt: 5_000 }))
		expect(reopened).toMatchObject({ status: 'open', regressed_at: null })
	})

	test('persists triage activity and keeps merge targets inside a source', async () => {
		const harness = createHarness(() => 10_000)
		const blobs = new MemoryBlobs()
		const env = {
			repositories: harness.repositories,
			payloads: blobs,
			ingestQueue: new MemoryQueue<IngestMessage>(),
		}
		await source(harness, 'source-a')
		await source(harness, 'source-b')
		await persistIngest(env, message({ sourceId: 'source-a', eventId: 'issue', fingerprint: 'issue' }))
		await persistIngest(env, message({ sourceId: 'source-a', eventId: 'target', fingerprint: 'target' }))
		await persistIngest(env, message({ sourceId: 'source-b', eventId: 'foreign', fingerprint: 'issue' }))
		await harness.repositories.issues.mutate({
			sourceId: 'source-a',
			fingerprint: 'issue',
			mutation: { kind: 'comment', text: 'Investigating' },
			actorId: 'user-a',
			actorLabel: 'Operator',
		})
		await harness.repositories.issues.mutate({
			sourceId: 'source-a',
			fingerprint: 'issue',
			mutation: { kind: 'assign', principalId: 'user-b', principalLabel: 'Owner' },
			actorId: 'user-a',
			actorLabel: 'Operator',
		})
		const merged = await harness.repositories.issues.mutate({
			sourceId: 'source-a',
			fingerprint: 'issue',
			mutation: { kind: 'merge', target: 'target' },
			actorId: 'user-a',
			actorLabel: 'Operator',
		})
		expect(merged?.assigned_to).toBe('user-b')
		expect(merged?.merged_into).toBe('target')
		expect((await harness.repositories.issues.activity('source-a', 'issue')).map((item) => item.kind)).toEqual([
			'comment',
			'assigned',
			'merged',
		])
		expect((await harness.repositories.operator.listIssues({ sourceIds: ['source-a'], sort: 'recent', limit: 10 })).map((issue) => issue.fingerprint))
			.toEqual([
				'target',
			])
		expect(await harness.repositories.operator.issueStatusCounts({ sourceIds: ['source-a'] })).toEqual([{ status: 'open', count: 1 }])
		expect(await harness.repositories.operator.getIssueByCoordinate('source-a', 'issue')).not.toBeNull()
		await persistIngest(env, message({ sourceId: 'source-a', eventId: 'post-merge', fingerprint: 'issue', receivedAt: 2_000 }))
		await persistIngest(env, message({ sourceId: 'source-b', eventId: 'same-fingerprint', fingerprint: 'issue', receivedAt: 3_000 }))
		expect(await harness.repositories.ingest.counts({ sourceId: 'source-a', fingerprint: 'issue' })).toEqual([
			{ fingerprint: 'issue', count: 1, first: 1_000, last: 1_000 },
		])
		expect(await harness.repositories.ingest.counts({ sourceId: 'source-a', fingerprint: 'target' })).toEqual([
			{ fingerprint: 'target', count: 2, first: 1_000, last: 2_000 },
		])
		expect(await harness.repositories.ingest.counts({ sourceId: 'source-b', fingerprint: 'issue' })).toEqual([
			{ fingerprint: 'issue', count: 2, first: 1_000, last: 3_000 },
		])
		expect(blobs.values.has('events/source-a/target/9999999997999_post-merge.json')).toBe(true)
		await expect(
			harness.repositories.issues.mutate({
				sourceId: 'source-a',
				fingerprint: 'issue',
				mutation: { kind: 'merge', target: 'foreign' },
				actorId: null,
				actorLabel: null,
			}),
		).rejects.toThrow('Merge target does not exist in this source.')

		await persistIngest(env, message({ sourceId: 'source-a', eventId: 'final', fingerprint: 'final' }))
		await harness.repositories.issues.mutate({
			sourceId: 'source-a',
			fingerprint: 'target',
			mutation: { kind: 'merge', target: 'final' },
			actorId: null,
			actorLabel: null,
		})
		await expect(
			harness.repositories.issues.mutate({
				sourceId: 'source-a',
				fingerprint: 'issue',
				mutation: { kind: 'merge', target: 'target' },
				actorId: null,
				actorLabel: null,
			}),
		).rejects.toThrow('Merge target must be a canonical issue.')
	})

	test('claims alert windows atomically and deduplicates the notification outbox', async () => {
		let now = 1_000
		const harness = createHarness(() => now)
		await source(harness, 'source-a')
		await source(harness, 'source-b')
		await harness.repositories.alerts.setConfig('source-a', { threshold: 12, enabled: true })
		await harness.repositories.alerts.setRule('source-a', 'regression', true)
		expect(await harness.repositories.alerts.getConfig('source-a')).toEqual({
			source_id: 'source-a',
			threshold: 12,
			enabled: 1,
		})
		expect(await harness.repositories.alerts.listRules('source-a')).toEqual([
			{ source_id: 'source-a', type: 'regression', enabled: 1 },
		])
		harness.sqlite.run(
			`INSERT INTO notification_channels (id, source_id, scope, type, target, enabled)
			 VALUES ('channel-a', 'source-a', 'spike', 'webhook', 'https://example.test/hook', 1)`,
		)

		expect(await harness.repositories.alerts.tryClaim('spike:source-a:fp', 500)).toBe(true)
		expect(await harness.repositories.alerts.tryClaim('spike:source-a:fp', 500)).toBe(false)
		now = 1_500
		expect(await harness.repositories.alerts.tryClaim('spike:source-a:fp', 500)).toBe(true)
		expect(
			await harness.repositories.alerts.enqueueNotification({
				dedupKey: 'spike:source-a:fp:channel-a:1000',
				sourceId: 'source-a',
				channelId: 'channel-a',
				kind: 'spike',
				payload: { count: 10 },
			}),
		).toBe(true)
		expect(
			await harness.repositories.alerts.enqueueNotification({
				dedupKey: 'spike:source-a:fp:channel-a:1000',
				sourceId: 'source-a',
				channelId: 'channel-a',
				kind: 'spike',
				payload: { count: 10 },
			}),
		).toBe(false)
		expect(
			await harness.repositories.alerts.enqueueNotification({
				dedupKey: 'cross-source',
				sourceId: 'source-b',
				channelId: 'channel-a',
				kind: 'spike',
				payload: {},
			}),
		).toBe(false)
		expect(await harness.repositories.alerts.deleteRule('source-a', 'regression')).toBe(true)
		expect(await harness.repositories.alerts.deleteConfig('source-a')).toBe(true)
	})

	test('indexes dead payloads durably', async () => {
		const harness = createHarness(() => 5_000)
		const blobs = new MemoryBlobs()
		const env = { repositories: harness.repositories, payloads: blobs, ingestQueue: new MemoryQueue<IngestMessage>() }
		await source(harness, 'source-a')
		await source(harness, 'source-b')
		const dead = message({ sourceId: 'source-a', eventId: 'dead-a' })
		await archiveDeadEvent(env, dead, { attempts: 6, reason: 'retry_exhausted', deadAt: 4_000 })
		await archiveDeadEvent(env, dead, { attempts: 7, reason: 'retry_exhausted', deadAt: 5_000 })
		expect(harness.sqlite.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM dead_events').get()?.n).toBe(1)
		expect(harness.sqlite.query<{ attempts: number }, []>('SELECT attempts FROM dead_events').get()?.attempts).toBe(7)
	})
})
