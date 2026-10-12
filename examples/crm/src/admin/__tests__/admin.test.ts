// The operator's cross-org view: the trigger records each stage change, an auditor reads every org's, a manager none.

import { createClient, RpcError } from '@fabrika/app/client'
import { testKit } from '@fabrika/app/testing'
import { testDatabase } from '@fabrika/db/testing'
import { MemoryFileObjects } from '@fabrika/platform/testing'
import { afterAll, expect, test } from 'bun:test'
import { contract } from '../../../fabrika.contract'
import app from '../../app'

const postgres = await testDatabase({ migrations: new URL('../../../db/migrations/', import.meta.url), label: 'admin.test.ts' })

if (postgres !== null) {
	afterAll(() => postgres.close())
	const kit = testKit(app, { database: postgres.database, files: new MemoryFileObjects() })
	const manager = (org: string) =>
		createClient(contract, 'api', { fetch: kit.browser(kit.testCaller([{ role: 'manager', scope: { type: 'org', value: org } }])) })
	const auditor = createClient(contract, 'api', { fetch: kit.browser(kit.testCaller([{ role: 'auditor' }])) })

	test('every stage change of every org is recorded and read by an auditor, and by no manager', async () => {
		for (const org of ['acme', 'globex']) {
			const api = manager(org)
			const { id: companyId } = await api.companies.create({ orgId: org, name: `${org} Inc`, website: null })
			const { id } = await api.deals.create({ companyId, title: 'Deal', value: 100, stage: 'lead', source: null })
			await api.deals.move({ id, stage: 'won', expectVersion: 1 })
		}
		const changes = (await auditor.admin.stageChanges({})).items
		expect(changes.map((change) => [change.orgId, change.fromStage, change.toStage]).sort()).toEqual([['acme', 'lead', 'won'], [
			'globex',
			'lead',
			'won',
		]])
		expect((await auditor.admin.pipelines()).rows.filter((row) => row.stage === 'won').map((row) => row.orgId)).toEqual(['acme', 'globex'])
		const refused = await manager('acme').admin.stageChanges({}).then(() => 200, (error) => (error instanceof RpcError ? error.httpStatus : 0))
		expect(refused).toBe(403)
	})
}
