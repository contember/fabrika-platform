import { expect, test } from 'bun:test'
import { createHarness } from '../../control/src/__tests__/helpers/harness'
import { allocationRequest } from '../../provider-zerops/src/__tests__/runtime-placement-fixture'
import { applySourceMigrations } from '../../source-zerops/src/migrate'
import { SOURCE_MUTATION_MIGRATIONS } from '../../source-zerops/src/mutation-store'
import { ConnectedZeropsCloud } from './connected-zerops-cloud'

test('Zerops allocation companion uses the actual private provisioning coordinator, SQL custody and loopback native API transport', async () => {
	const sql = createHarness()
	for (const migration of SOURCE_MUTATION_MIGRATIONS) for (const statement of migration.statements) await sql.d1.prepare(statement).run()
	const cloud = new ConnectedZeropsCloud(sql.d1)
	try {
		const signal = new AbortController().signal
		expect(await cloud.inspectAllocationRequest(allocationRequest, signal)).toEqual({ state: 'not-found' })
		expect(cloud.calls).toHaveLength(0)
		const receipt = await cloud.allocateRequest(allocationRequest, signal)
		expect(receipt.request).toEqual(allocationRequest)
		expect(receipt.generatedOrigin).toMatch(/^https:\/\/service\d{15}-8080\.prg1\.zerops\.app$/)
		expect(receipt.dataOrigin).toBe(`https://${allocationRequest.proxyServiceId}-8080.prg1.zerops.app`)
		expect(receipt.processIds).toHaveLength(4)
		expect(cloud.calls.filter(call => call.method !== 'GET').every(call => call.custodyState === 'unknown')).toBe(true)
		expect(cloud.uploads).toHaveLength(1)
		expect(cloud.uploads[0]?.files.map(file => file.path).sort()).toEqual(['health.js', 'zerops.yaml'])
		const calls = cloud.calls.length, uploads = cloud.uploads.length
		expect(await cloud.inspectAllocationRequest(allocationRequest, signal)).toEqual({ state: 'completed', receipt })
		await expect(cloud.inspectAllocationRequest({ ...allocationRequest, repository: { ...allocationRequest.repository, name: 'foreign' } }, signal))
			.rejects.toThrow('allocation inspection authority mismatch')
		expect(await cloud.allocateRequest(allocationRequest, signal)).toEqual(receipt)
		expect(cloud.calls).toHaveLength(calls)
		expect(cloud.uploads).toHaveLength(uploads)
		const snapshot = JSON.stringify(sql.sqlite.query('SELECT * FROM source_mutation_intents').all())
		expect(snapshot).toContain('"state":"complete"')
		expect(snapshot).not.toContain('connected-private-zerops-cloud-pat')
		expect(snapshot).not.toContain('signature=')
	} finally {
		await cloud.close()
		sql.sqlite.close()
	}
})

test('Source allocation startup requires explicit SQL migrations and does not install tables during inspection', async () => {
	const sql = createHarness()
	const cloud = new ConnectedZeropsCloud(sql.d1)
	try {
		const tables = () => sql.sqlite.query("SELECT name FROM sqlite_master WHERE name LIKE 'source_mutation_%' ORDER BY name").all()
		expect(tables()).toEqual([])
		await expect(cloud.inspectAllocationRequest(allocationRequest, new AbortController().signal)).rejects.toThrow()
		expect(tables()).toEqual([])
		expect(cloud.calls).toHaveLength(0)
		expect(cloud.uploads).toHaveLength(0)
	} finally {
		await cloud.close()
		sql.sqlite.close()
	}
})

test('native bootstrap upload response loss keeps actual SQL allocation unknown without adopting a receipt or repeating upload', async () => {
	const sql = createHarness()
	await applySourceMigrations(sql.d1)
	const cloud = new ConnectedZeropsCloud(sql.d1)
	try {
		const signal = new AbortController().signal
		cloud.loseNextUploadResponse = true
		await expect(cloud.allocateRequest(allocationRequest, signal)).rejects.toThrow()
		expect(cloud.uploads).toHaveLength(1)
		expect(cloud.receipts).toEqual([])
		const effects = cloud.calls.length
		expect(await cloud.inspectAllocationRequest(allocationRequest, signal)).toEqual({ state: 'unknown' })
		await expect(cloud.allocateRequest(allocationRequest, signal)).rejects.toThrow()
		expect(cloud.uploads).toHaveLength(1)
		expect(cloud.calls).toHaveLength(effects)
	} finally {
		await cloud.close()
		sql.sqlite.close()
	}
})
