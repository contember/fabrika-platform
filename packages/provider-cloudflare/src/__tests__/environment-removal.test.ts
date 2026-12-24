import { contractDigest } from '@fabrika/auth-core'
import { environmentDatabaseRoles } from '@fabrika/platform-node'
import type { ProviderEnvironment, ProviderEnvironmentRemoval } from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import { schemaFromContract } from '../../../app/src/contract/platform'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import { cloudflareArtifact, cloudflareArtifactCodec, cloudflareStoredTargetCodec, createCloudflareControlProvider } from '..'
import { type FakeCloudflareAccount, fakeCloudflareApi } from './helpers/cloudflare-api'

const ISSUER = 'https://iam.example.com'
const CONFIG = 'a'.repeat(32)
const ACCESS = {
	contract: notesArtifact,
	contractDigest: contractDigest(notesArtifact),
	schema: schemaFromContract(notesArtifact),
	checker: '0.9.0',
	framework: '0.9.0',
}

const environment = (storage: 'sqlite' | 'postgres' | null): ProviderEnvironment => ({
	appId: 'crm',
	env: 'prod',
	domain: 'crm.example.com',
	target: { provider: 'cloudflare', version: 1, payload: cloudflareStoredTargetCodec.encode({}) },
	artifact: { provider: 'cloudflare', version: 1, payload: cloudflareArtifactCodec.encode(cloudflareArtifact()) },
	...(storage === null
		? {}
		: { access: { ...ACCESS, ...(storage === 'postgres' ? { storage: 'postgres', provisioningSecret: 'CRM_DATABASE_URL' } : {}) } }),
})

/** What the control provider removes of `crm` in `prod` (the prefix `fab-` unless asked otherwise). */
async function removal(
	account: FakeCloudflareAccount,
	storage: 'sqlite' | 'postgres' | null = 'postgres',
	check = false,
): Promise<ProviderEnvironmentRemoval> {
	const provider = cloudflare(account)
	if (provider.removeEnvironment === undefined) throw new Error('the Cloudflare provider removes what it deletes of an environment')
	return provider.removeEnvironment({ environment: environment(storage), signal: new AbortController().signal, ...(check ? { check } : {}) })
}

const cloudflare = (account: FakeCloudflareAccount, cloudflareFetch = fakeCloudflareApi(account)) =>
	createCloudflareControlProvider({
		accountId: 'account',
		apiToken: 'token',
		runnerKey: 'key',
		namePrefix: 'fab-',
		installationApps: () => Promise.resolve([{ app: 'crm', env: 'prod' }]),
		resolveSource: () => Promise.reject(new Error('not asked')),
		prepareClone: () => Promise.reject(new Error('not asked')),
		startRun: () => Promise.reject(new Error('not asked')),
		cancelRun: () => Promise.resolve(),
		cloudflareFetch,
	})

const roles = environmentDatabaseRoles('crm', 'fab-prod')
const databaseLine = (kept: readonly string[]): string | undefined => kept.find((line) => line.includes(roles.schema))

describe("removing an environment's Hyperdrive config", () => {
	test('a check deletes nothing: it answers whether a Worker still holds the config', async () => {
		const deletes: string[] = []
		const hyperdrive = [{ id: CONFIG, name: 'fab-prod-crm-database' }]
		expect(await removal({ hyperdrive, hyperdriveDeletes: deletes }, 'postgres', true)).toEqual({ state: 'removed', removed: [], kept: [] })
		expect(deletes).toEqual([])
		expect(hyperdrive).toHaveLength(1)
		expect(await removal({ hyperdrive, hyperdriveDeletes: deletes, workers: { 'fab-prod-crm': ISSUER } }, 'postgres', true)).toMatchObject({
			state: 'running',
		})
		expect(deletes).toEqual([])
	})

	test('deletes the config of the removed Postgres environment once its Workers are gone, and names what stays', async () => {
		const deletes: string[] = []
		const hyperdrive = [{ id: CONFIG, name: 'fab-prod-crm-database' }, { id: 'b'.repeat(32), name: 'fab-stage-crm-database' }]
		const answer = await removal({ hyperdrive, hyperdriveDeletes: deletes, workers: { 'fab-stage-crm': ISSUER } })

		expect(deletes).toEqual([CONFIG])
		expect(hyperdrive.map(({ name }) => name)).toEqual(['fab-stage-crm-database'])
		if (answer.state !== 'removed') throw new Error('removed')
		expect(answer.removed).toEqual(['the Hyperdrive config `fab-prod-crm-database`'])
		// The operator's database stays theirs: the schema and the three roles, named, with the statements that drop them.
		const line = databaseLine(answer.kept) ?? ''
		for (const name of [roles.schema, roles.migration, roles.runtime, roles.standby]) expect(line).toContain(name)
		expect(line).toContain('the platform drops none of them')
		expect(line).toContain(`DROP SCHEMA ${roles.schema} CASCADE`)
		expect(line).toContain(`DROP ROLE ${roles.standby}, ${roles.runtime}, ${roles.migration}`)
		expect(answer.kept).toHaveLength(1)
		// What a later registration of the same name asks: the account holds nothing of the environment any more.
		expect(
			await cloudflare({ hyperdrive, workers: { 'fab-stage-crm': ISSUER } }).environmentRemains?.({
				environment: environment('postgres'),
				signal: new AbortController().signal,
			}),
		).toBeNull()
	})

	test('a second removal finds nothing to delete and still names what stays', async () => {
		const deletes: string[] = []
		const account: FakeCloudflareAccount = { hyperdrive: [{ id: CONFIG, name: 'fab-prod-crm-database' }], hyperdriveDeletes: deletes }
		await removal(account)
		const again = await removal(account)
		expect(deletes).toEqual([CONFIG])
		expect(again).toMatchObject({ state: 'removed', removed: [] })
		if (again.state === 'removed') expect(databaseLine(again.kept)).toBeDefined()
	})

	test('while the application Worker or its proxy exists, nothing is deleted and the removal waits', async () => {
		for (const script of ['fab-prod-crm', 'fab-prod-crm-proxy']) {
			const deletes: string[] = []
			const answer = await removal({
				hyperdrive: [{ id: CONFIG, name: 'fab-prod-crm-database' }],
				hyperdriveDeletes: deletes,
				workers: { [script]: ISSUER },
			})
			expect(answer.state).toBe('running')
			if (answer.state === 'running') {
				expect(answer.running).toContain(`the Worker \`${script}\` of the environment still exists`)
				expect(answer.running).toContain('Hyperdrive config `fab-prod-crm-database`')
				expect(answer.running).toContain(
					`Delete that Worker in Cloudflare first (\`wrangler delete --name ${script}\`, or the dashboard), then delete the environment again`,
				)
			}
			expect(deletes).toEqual([])
		}
		const both = await removal({
			hyperdrive: [{ id: CONFIG, name: 'fab-prod-crm-database' }],
			workers: { 'fab-prod-crm': ISSUER, 'fab-prod-crm-proxy': ISSUER },
		})
		expect(both).toMatchObject({ state: 'running' })
		if (both.state === 'running') {
			expect(both.running).toContain('the Workers `fab-prod-crm` and `fab-prod-crm-proxy` of the environment still exist')
			expect(both.running).toContain('`wrangler delete --name fab-prod-crm`, `wrangler delete --name fab-prod-crm-proxy`')
		}
	})

	test('a Worker the config named itself holds the config back as long as it binds it, wherever its name falls in the env', async () => {
		const binds = (id: string) => [{ type: 'hyperdrive', name: 'FABRIKA_DATABASE', id }]
		const namespace = (script: string) => ({ id: `ns-${script}`, script, class: 'FabrikaApplication' })
		for (const script of ['fab-prod-crm-api', 'fab-prod-api']) {
			const deletes: string[] = []
			const hyperdrive = [{ id: CONFIG, name: 'fab-prod-crm-database' }]
			const account: FakeCloudflareAccount = {
				hyperdrive,
				hyperdriveDeletes: deletes,
				workers: { [script]: ISSUER },
				workerBindings: { [script]: binds(CONFIG) },
				namespaces: [namespace(script)],
			}
			for (const check of [true, false]) {
				const answer = await removal(account, 'postgres', check)
				expect(answer.state).toBe('running')
				if (answer.state === 'running') {
					expect(answer.running).toContain(`the Worker \`${script}\` of the environment still exists`)
					expect(answer.running).toContain(`\`wrangler delete --name ${script}\``)
				}
			}
			expect(deletes).toEqual([])
			// Beside the proxy the platform deployed, both are named at once.
			const both = await removal({ ...account, workers: { [script]: ISSUER, 'fab-prod-crm-proxy': ISSUER } })
			if (both.state !== 'running') throw new Error('running')
			expect(both.running).toContain(`the Workers \`fab-prod-crm-proxy\` and \`${script}\` of the environment still exist`)
			// The Worker is gone and Cloudflare still lists its namespace: nothing holds the config any more.
			expect(await removal({ ...account, workers: {} })).toMatchObject({ state: 'removed', removed: ['the Hyperdrive config `fab-prod-crm-database`'] })
			expect(deletes).toEqual([CONFIG])
		}
	})

	test('a Worker that does not bind the config, one a removed application left behind, holds nothing back', async () => {
		const answer = await removal({
			hyperdrive: [{ id: CONFIG, name: 'fab-prod-crm-database' }],
			workers: { 'fab-prod-old': ISSUER, 'fab-prod-crm-old': ISSUER },
			workerBindings: { 'fab-prod-crm-old': [{ type: 'hyperdrive', name: 'FABRIKA_DATABASE', id: 'c'.repeat(32) }] },
			namespaces: [
				{ id: 'ns-1', script: 'fab-prod-old', class: 'FabrikaApplication' },
				{ id: 'ns-2', script: 'fab-prod-crm-old', class: 'FabrikaApplication' },
			],
		})
		expect(answer).toMatchObject({ state: 'removed', removed: ['the Hyperdrive config `fab-prod-crm-database`'] })
	})

	test('a token without Hyperdrive permission deletes nothing, blocks nothing, and names the config among what stays', async () => {
		const refused = await removal({ hyperdriveRefused: true })
		const deleteRefused = await removal({ hyperdrive: [{ id: CONFIG, name: 'fab-prod-crm-database' }], hyperdriveDeleteRefused: true })
		for (const answer of [refused, deleteRefused]) {
			if (answer.state !== 'removed') throw new Error('removed')
			expect(answer.removed).toEqual([])
			expect(answer.kept[0]).toContain(
				"the account token may not read or delete Hyperdrive configs (Hyperdrive Edit), so delete it with Cloudflare's own tools",
			)
			expect(answer.kept[0]).toContain('`fab-prod-crm-database`')
			expect(databaseLine(answer.kept)).toBeDefined()
		}
	})

	test('an environment on SQLite, or one approved before storage was recorded, makes no Cloudflare call and holds nothing', async () => {
		for (const storage of ['sqlite', null] as const) {
			const seen: string[] = []
			// `none`: Control neither asks it again nor holds the delete back for a run still marked running.
			expect(await removal({ seen, hyperdriveRefused: true, workers: { 'fab-prod-crm': ISSUER } }, storage)).toEqual({ state: 'none' })
			expect(seen).toEqual([])
		}
	})

	test('a failure other than a refusal throws with the status and codes only', async () => {
		const failing = fakeCloudflareApi({ hyperdrive: [{ id: CONFIG, name: 'fab-prod-crm-database' }] })
		const provider = createCloudflareControlProvider({
			accountId: 'account',
			apiToken: 'token',
			runnerKey: 'key',
			namePrefix: 'fab-',
			installationApps: () => Promise.resolve([{ app: 'crm', env: 'prod' }]),
			resolveSource: () => Promise.reject(new Error('not asked')),
			prepareClone: () => Promise.reject(new Error('not asked')),
			startRun: () => Promise.reject(new Error('not asked')),
			cancelRun: () => Promise.resolve(),
			cloudflareFetch: (url, init) =>
				init.method === 'DELETE'
					? Promise.resolve(Response.json({ success: false, errors: [{ code: 2001, message: 'the origin password is hunter2' }] }, { status: 500 }))
					: failing(url, init),
		})
		const failed = provider.removeEnvironment?.({ environment: environment('postgres'), signal: new AbortController().signal })
		await expect(failed).rejects.toThrow('deleting the Hyperdrive config `fab-prod-crm-database` failed (HTTP 500, Cloudflare error 2001)')
		await expect(failed).rejects.not.toThrow('hunter2')
	})

	test('a read that fails before it answers with the status and codes only too, whichever read it is', async () => {
		const seen: string[] = []
		const account: FakeCloudflareAccount = {
			hyperdrive: [{ id: CONFIG, name: 'fab-prod-crm-database' }],
			workers: { 'fab-prod-crm-api': ISSUER },
			namespaces: [{ id: 'ns-1', script: 'fab-prod-crm-api', class: 'FabrikaApplication' }],
		}
		expect(await removal({ ...account, seen })).toMatchObject({ state: 'removed' })
		// The two named Workers, the permission and the config list, the namespaces and the Worker that holds one.
		const reads = seen.length - 1
		expect(reads).toBe(6)
		for (let failing = 0; failing < reads; failing++) {
			const api = fakeCloudflareApi({ ...account, hyperdrive: [{ id: CONFIG, name: 'fab-prod-crm-database' }] })
			let asked = 0
			const provider = cloudflare(account, (url, init) =>
				asked++ === failing
					? Promise.resolve(Response.json({ success: false, errors: [{ code: 10013, message: 'echoed hunter2' }], result: null }, { status: 500 }))
					: api(url, init))
			const failed = await provider.removeEnvironment?.({ environment: environment('postgres'), signal: new AbortController().signal })
				.then(() => '', (error: unknown) => error instanceof Error ? error.message : String(error))
			expect(failed).toMatch(/^cloudflare: .* failed \(HTTP 500, Cloudflare error 10013\)$/)
		}
	})
})
