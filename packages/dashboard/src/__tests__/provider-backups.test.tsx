import { buildRouteTree, createMemoryNavigationAdapter, Router } from '@buzola/router'
import { BuzolaProvider } from '@buzola/router/react'
import { describe, expect, test } from 'bun:test'
import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ProviderBackupsResponse, ProviderBackupStoreDto } from '../lib/api'
import { type ConsoleCaller, mayOpen } from '../lib/console-access'
import { backupPlacements, backupSummary } from '../lib/provider-backups'
import { ProviderBackupsView } from '../routes/settings/backups'

const store = (fields: Partial<ProviderBackupStoreDto> & Pick<ProviderBackupStoreDto, 'name'>): ProviderBackupStoreDto => ({
	namespaceId: null,
	kind: 'database',
	status: 'ok',
	reason: null,
	schedule: 'every hour at :00 UTC',
	retention: 'at most 50 backups and 5 GiB; at least 7 daily, 4 weekly and 3 monthly',
	expectedSince: '2026-12-03T08:00:00.000Z',
	count: 50,
	newestAt: '2026-12-03T09:00:06.000Z',
	newestBytes: 86175,
	oldestAt: '2026-11-24T14:00:00.000Z',
	...fields,
})

const answer = (stores: ProviderBackupStoreDto[] | null): ProviderBackupsResponse => ({
	provider: 'zerops',
	readAt: '2026-12-03T09:30:00.000Z',
	stores,
})

const installation = [
	store({ name: 'db' }),
	store({ name: 'operationsdb', status: 'overdue', newestAt: '2026-12-01T00:01:02.000Z', expectedSince: '2026-12-03T00:01:00.000Z' }),
	store({ name: 'storage', kind: 'objectStorage', status: 'notBackedUp', schedule: null, retention: null, count: 0, newestAt: null }),
]
const namespaced = [
	store({ name: 'postgres', namespaceId: 'apps-prod', status: 'unreadable', reason: 'the Zerops API answered 403 forbidden' }),
	store({ name: 'notesfiles', namespaceId: 'apps-prod', kind: 'objectStorage', status: 'notBackedUp' }),
]

function render(node: ReactNode): string {
	const router = new Router({
		routes: buildRouteTree([{ path: '/', component: () => null, isIndex: true }]),
		adapter: createMemoryNavigationAdapter(),
		pageRegistry: { 'namespaces/detail': '/namespaces/:id' },
	})
	return renderToStaticMarkup(<BuzolaProvider router={router}>{node}</BuzolaProvider>)
}

describe('the backup view', () => {
	test('groups the stores by placement, the installation first', () => {
		expect(backupPlacements([...namespaced, ...installation]).map((placement) => [placement.namespaceId, placement.stores.map((s) => s.name)])).toEqual(
			[
				[null, ['db', 'operationsdb', 'storage']],
				['apps-prod', ['postgres', 'notesfiles']],
			],
		)
		expect(backupPlacements(namespaced).map((placement) => placement.namespaceId)).toEqual(['apps-prod'])
	})

	test('the tile counts the databases that need attention, and no bucket among them', () => {
		expect(backupSummary(answer([...installation, ...namespaced]))).toEqual({ lamp: 'stop', text: '2 of 3 need attention' })
		expect(backupSummary(answer([store({ name: 'db' }), installation[2] ?? store({ name: 'x' })]))).toEqual({
			lamp: 'ok',
			text: '1 database up to date',
		})
		expect(backupSummary(answer([store({ name: 'db' }), store({ name: 'custom', status: 'unscheduled' })]))).toEqual({
			lamp: 'idle',
			text: '1 of 2 up to date',
		})
		expect(backupSummary(answer(null))).toEqual({ lamp: 'idle', text: 'Not reported by the provider' })
	})

	test('names what needs attention and what is not backed up, store by store', () => {
		const html = render(<ProviderBackupsView backups={answer([...installation, ...namespaced])} />)
		expect(html).toContain('2 databases need attention: operationsdb, postgres (apps-prod).')
		expect(html).toContain('The provider backs up no object storage: 2 buckets have no backup at all.')
		expect(html).toContain('Overdue')
		expect(html).toContain('the Zerops API answered 403 forbidden')
		expect(html).toContain('50 backups')
		expect(html).toContain('84.2 KiB')
		expect(html).toContain('Taken every hour at :00 UTC')
		expect(html).toContain('Not covered by the provider&#x27;s backups.')
	})

	test('says so when the provider reports no backups of its own', () => {
		expect(render(<ProviderBackupsView backups={{ ...answer(null), provider: 'cloudflare' }} />)).toContain(
			'provider (cloudflare) reports no backups of its own here',
		)
	})

	test('opens under the namespace list rule', () => {
		const caller = (global: string[]): ConsoleCaller => ({ access: { principal: null, global, scopes: [] }, iam: false, administersPeople: false })
		expect(mayOpen(caller(['namespace.manage']), 'settings/backups')).toBe(true)
		expect(mayOpen(caller(['deploy.read']), 'settings/backups')).toBe(false)
	})
})
