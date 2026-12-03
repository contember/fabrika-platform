// The console's view of the backups a provider takes on its own: Control hands the provider every namespace
// of its own, judges each store's newest backup against the run its schedule expects, and says when there is no view.

import type { ControlProvider, ProviderDataStoreBackups, ProviderDeploymentNamespace } from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import { ControlApiError } from '../api/domain'
import { listProviderBackupsUseCase } from '../api/provider-backups'
import { createHarness } from './helpers/harness'
import { zeropsProvider } from './helpers/workspaces'

const NOW = new Date('2026-12-03T09:30:00Z')
const signal = new AbortController().signal

const database = (
	name: string,
	newestAt: string | null,
	expectedSince: string | null,
	scheduleJudged = true,
): ProviderDataStoreBackups => ({
	placement: { kind: 'installation' },
	name,
	kind: 'database',
	backups: {
		state: 'read',
		schedule: scheduleJudged ? 'every hour at :00 UTC' : 'cron "0 */6 * * *" (UTC)',
		scheduleJudged,
		retention: 'at most 50 backups',
		expectedSince,
		count: newestAt === null ? 0 : 2,
		newest: newestAt === null ? null : { at: newestAt, bytes: 10 },
		oldestAt: newestAt === null ? null : '2026-11-24T14:00:00.000Z',
	},
})

async function seededRepositories() {
	const { repositories } = createHarness()
	const namespace = (id: string, provider: string, targetJson: string) =>
		repositories.registry.createDeploymentNamespaceWithResourceClaims({
			id,
			env: 'prod',
			provider,
			exclusiveAppId: null,
			providerTargetJson: targetJson,
			state: 'ready',
		}, [])
	await namespace('apps-prod', 'zerops', JSON.stringify({ provider: 'zerops', version: 1, payload: { projectId: 'p-1' } }))
	await namespace('elsewhere', 'cloudflare', JSON.stringify({ provider: 'cloudflare', version: 1, payload: {} }))
	await namespace('broken', 'zerops', '{not json')
	return repositories
}

describe('providerBackups', () => {
	test('judges each store against its schedule and hands the provider only its own readable namespaces', async () => {
		const handed: ProviderDeploymentNamespace[][] = []
		const provider: ControlProvider = {
			...zeropsProvider,
			backups: {
				read: async ({ namespaces, now }) => {
					handed.push([...namespaces])
					expect(now).toEqual(NOW)
					return [
						database('db', '2026-12-03T09:00:06.000Z', '2026-12-03T08:00:00.000Z'),
						database('late', '2026-12-03T06:00:06.000Z', '2026-12-03T08:00:00.000Z'),
						database('empty', null, '2026-12-03T08:00:00.000Z'),
						database('custom', '2026-12-03T06:00:06.000Z', null, false),
						database('custom-empty', null, null, false),
						database('young', null, null),
						database('young-backed-up', '2026-12-03T09:00:06.000Z', null),
						{ placement: { kind: 'namespace', namespaceId: 'apps-prod' }, name: 'files', kind: 'objectStorage', backups: { state: 'notBackedUp' } },
						{
							placement: { kind: 'namespace', namespaceId: 'apps-prod' },
							name: 'postgres',
							kind: 'database',
							backups: { state: 'unreadable', reason: 'the Zerops API answered 403 forbidden' },
						},
					]
				},
			},
		}
		const answer = await listProviderBackupsUseCase({ repositories: await seededRepositories(), provider, signal, now: () => NOW })

		expect(handed.map((namespaces) => namespaces.map((namespace) => namespace.id))).toEqual([['apps-prod']])
		expect(answer.provider).toBe('zerops')
		expect(answer.readAt).toBe(NOW.toISOString())
		expect(answer.stores?.map((store) => [store.namespaceId, store.name, store.status, store.reason])).toEqual([
			[null, 'db', 'ok', null],
			[null, 'late', 'overdue', null],
			[null, 'empty', 'none', null],
			[null, 'custom', 'unscheduled', null],
			[null, 'custom-empty', 'none', null],
			[null, 'young', 'pending', null],
			[null, 'young-backed-up', 'ok', null],
			['apps-prod', 'files', 'notBackedUp', null],
			['apps-prod', 'postgres', 'unreadable', 'the Zerops API answered 403 forbidden'],
			['broken', 'project', 'unreadable', 'the stored namespace target could not be read'],
		])
		expect(answer.stores?.[0]).toEqual({
			namespaceId: null,
			name: 'db',
			kind: 'database',
			status: 'ok',
			reason: null,
			schedule: 'every hour at :00 UTC',
			retention: 'at most 50 backups',
			expectedSince: '2026-12-03T08:00:00.000Z',
			count: 2,
			newestAt: '2026-12-03T09:00:06.000Z',
			newestBytes: 10,
			oldestAt: '2026-11-24T14:00:00.000Z',
		})
	})

	test('a provider without the capability answers no stores, so the console says it reports none', async () => {
		const answer = await listProviderBackupsUseCase({ repositories: await seededRepositories(), provider: zeropsProvider, signal, now: () => NOW })
		expect(answer).toEqual({ provider: 'zerops', readAt: NOW.toISOString(), stores: null })
	})

	test('a provider read that throws is a 502 that names no cause', async () => {
		const provider: ControlProvider = {
			...zeropsProvider,
			backups: { read: () => Promise.reject(new Error('token abc leaked')) },
		}
		const read = listProviderBackupsUseCase({ repositories: await seededRepositories(), provider, signal, now: () => NOW })
		await expect(read).rejects.toBeInstanceOf(ControlApiError)
		await expect(read).rejects.toThrow('the zerops provider did not answer the backup read')
	})
})
