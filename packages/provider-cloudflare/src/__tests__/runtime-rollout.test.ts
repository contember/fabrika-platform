import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { D1Database, ServiceReference, Worker } from 'oblaka-iac'
import { getPlatformProxy } from 'wrangler'
import { defineApp } from '../authoring'
import { cloudflareArtifact } from '../codec'
import type { CloudflareCollaborators } from '../collaborators'
import { createCloudflareProvider } from '../provider'
import {
	type CandidateProof,
	createD1RuntimeRolloutCustody,
	createNativeRuntimeDeployment,
	type NativeHTTPTransport,
	type NativeRuntimeDeployment,
	type NativeWorkerArtifact,
	openRuntimeRollout,
	type ProxySelectionGuard,
	type RolloutRecord,
	RUNTIME_ROLLOUT_CUSTODY_SQL,
	runtimeDigest,
	type RuntimeRolloutCollaborators,
	type RuntimeRolloutCustody,
	type RuntimeRolloutInput,
	type RuntimeRolloutRecipe,
} from '../runtime-rollout'

const directories: string[] = []
function record(value: unknown): Record<string, unknown> {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('expected protocol object')
	return Object.fromEntries(Object.entries(value))
}
afterEach(async () => {
	await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

async function fixture({ appId = 'demo', revision = 'r1', proxyName = `${appId}-proxy`, expectedProxyVersion = 'prior-version' }: {
	appId?: string
	revision?: string
	proxyName?: string
	expectedProxyVersion?: string
} = {}) {
	const directory = await mkdtemp('/tmp/opencode/cf-rollout-')
	directories.push(directory)
	const source = {
		bootstrap: 'export class Data {}',
		generated: 'export default {fetch(){return new Response("ok")}}',
		trusted: 'export class Data {}; export default {}',
		proxy: 'export default {}',
	}
	const privateOptions = {
		main: './entry.ts',
		compatibility_date: '2026-10-01',
		compatibility_flags: [],
		workers_dev: false,
		preview_urls: false,
		routes: [],
	}
	const generated = new Worker({
		...privateOptions,
		dir: 'generated',
		name: `${appId}-generated-${revision}`,
		bindings: { DATA: new ServiceReference(`${appId}-trusted-${revision}`, 'Data') },
	})
	const database = new D1Database({ name: `${appId}-preview-${revision}`, migrationsDir: './migrations' })
	const trusted = new Worker({
		...privateOptions,
		dir: 'trusted',
		name: `${appId}-trusted-${revision}`,
		bindings: {
			DB: database,
			GENERATED: generated,
			IAM: new ServiceReference('propustka-worker'),
			IAM_DATA_AUTHORITY: new ServiceReference('propustka-worker', 'IamDataAuthority'),
		},
	})
	const proxy = new Worker({
		...privateOptions,
		dir: 'proxy',
		name: proxyName,
		routes: ['preview.example.com/*'],
		bindings: { APP: trusted, IAM: new ServiceReference('propustka-worker') },
	})
	const bootstrap = new Worker({ ...trusted.options, dir: 'bootstrap', vars: {}, bindings: { DB: database } })
	const datasetName = `stage-${appId}-preview-${revision}`
	const sql = 'CREATE TABLE items (id TEXT PRIMARY KEY);'
	for (
		const [role, worker] of [['bootstrap', bootstrap], ['generated', generated], ['trusted', trusted], ['proxy', proxy]] satisfies Array<
			[keyof typeof source, Worker]
		>
	) {
		const { bindings, dir, ...options } = worker.options
		let config = worker.configureSelf({
			config: { ...options, main: './index.js' },
			state: { id: worker.options.name, name: `stage-${worker.options.name}` },
		})
		for (const [binding, resource] of Object.entries(bindings)) {
			if (resource instanceof D1Database) {
				config = resource.configureBinding({ config, binding, env: 'stage', state: { id: datasetName, name: datasetName } })
			} else if (resource instanceof Worker) config = resource.configureBinding({ config, binding, env: 'stage' })
			else if (resource instanceof ServiceReference) config = resource.configureBinding({ config, binding, env: 'stage' })
			else throw new Error('unexpected fixture resource')
		}
		await mkdir(join(directory, dir), { recursive: true })
		await writeFile(join(directory, dir, 'wrangler.jsonc'), JSON.stringify(config))
		await writeFile(join(directory, dir, 'index.js'), source[role])
	}
	await mkdir(join(directory, 'trusted/migrations'))
	await writeFile(join(directory, 'trusted/migrations/001.sql'), sql)
	const recipe: RuntimeRolloutRecipe = {
		operation: revision === 'r1' ? 'operation-1' : `operation-${revision}`,
		revision,
		sourceDigest: runtimeDigest('immutable-source'),
		expectedProxyVersion,
		registration: {
			revision,
			logicalDatasetId: 'logical-dataset',
			datasetName,
			actionModelDigest: runtimeDigest('actions'),
			bootstrapDigest: runtimeDigest(source.bootstrap),
			trustedDigest: runtimeDigest(source.trusted),
			generatedDigest: runtimeDigest(source.generated),
			iamGeneration: 'iam-generation-1',
		},
		bootstrap: { configPath: 'bootstrap/wrangler.jsonc', modulePath: 'bootstrap/index.js' },
		generated: { configPath: 'generated/wrangler.jsonc', modulePath: 'generated/index.js' },
		trusted: { configPath: 'trusted/wrangler.jsonc', modulePath: 'trusted/index.js' },
		proxy: { configPath: 'proxy/wrangler.jsonc', modulePath: 'proxy/index.js' },
		migrations: [{ path: 'trusted/migrations/001.sql', digest: runtimeDigest(sql) }],
	}
	const config = defineApp({ id: appId, runtimeRoles: { trusted: trusted.options.name, generated: generated.options.name }, resources: () => proxy })
	const input: RuntimeRolloutInput = {
		config,
		graph: { proxy, trusted, generated },
		directory,
		run: {
			appId,
			env: 'stage',
			domain: 'preview.example.com',
			cwd: directory,
			target: { accountId: 'account', apiToken: 'private-account-token' },
			artifact: cloudflareArtifact(),
			managedEnvironment: {},
			vars: {},
			secrets: {},
			dryRun: false,
			signal: new AbortController().signal,
			events: { log: () => {}, checkpoint: async () => {}, externalId: async () => {} },
		},
	}
	const effects: string[] = []
	let stored: RolloutRecord | null = null
	const custody: RuntimeRolloutCustody = {
		claim: async (intent) => {
			if (stored !== null) return structuredClone(stored)
			stored = {
				intent,
				completed: 0,
				pending: false,
				datasetId: null,
				bootstrap: null,
				generated: null,
				trusted: null,
				proxy: null,
				proof: null,
				selectedVersion: null,
				retainPredecessor: true,
			}
			return structuredClone(stored)
		},
		compareAndSet: async (previous, next) => {
			if (JSON.stringify(previous) !== JSON.stringify(stored)) return false
			stored = structuredClone(next)
			return true
		},
	}
	const artifacts: NativeWorkerArtifact[] = []
	const deployment: NativeRuntimeDeployment = {
		createDataset: async (name) => {
			effects.push(`dataset:${name}`)
			return 'dataset-id'
		},
		initializeDataset: async (id, migrations) => {
			effects.push(`schema:${id}`)
			expect(migrations).toEqual([sql])
		},
		deployCandidate: async (item, id, secrets) => {
			artifacts.push(item)
			effects.push(item.role)
			expect(id).toBe('dataset-id')
			if (item.role === 'bootstrap') {
				expect(item.services).toEqual([])
				expect(item.variables).toEqual({})
				expect(secrets).toEqual({})
			}
			if (item.role === 'generated') {
				expect(item.services).toEqual([{ binding: 'DATA', service: `stage-${appId}-trusted-${revision}`, entrypoint: 'Data' }])
				expect(secrets).toEqual({})
			}
			if (item.role === 'trusted') {
				expect(item.services).toContainEqual({ binding: 'IAM_DATA_AUTHORITY', service: 'stage-propustka-worker', entrypoint: 'IamDataAuthority' })
			}
			return { name: item.name, version: `${item.role}-version`, digest: item.digest }
		},
		verifyCandidate: async ({ operation, registration, datasetId, trusted, generated }): Promise<CandidateProof> => {
			effects.push('probe')
			return {
				operation,
				revision: registration.revision,
				datasetId,
				actionModelDigest: registration.actionModelDigest,
				iamGeneration: registration.iamGeneration,
				trustedVersion: trusted.version,
				generatedVersion: generated.version,
				kernelHealthy: true,
				generatedHealthy: true,
				registrationEnabled: true,
			}
		},
		selectProxy: async ({ expectedPriorVersion: prior, candidate, proof }) => {
			effects.push('select')
			expect(prior).toBe(expectedProxyVersion)
			expect(proof.trustedVersion).toBe('trusted-version')
			return candidate.version
		},
	}
	const ports: RuntimeRolloutCollaborators = { prepare: async () => recipe, custody, deployment }
	return { input, recipe, ports, effects, artifacts, record: () => stored }
}

async function executeAll(input: RuntimeRolloutInput, ports: RuntimeRolloutCollaborators) {
	const session = await openRuntimeRollout(input, ports)
	for (const step of session.plan.steps) await session.execute(step.id)
	return session
}

describe('candidate-first runtime rollout', () => {
	test('uses native serialized bindings, boots privately and selects only after a positive candidate proof', async () => {
		const f = await fixture()
		await executeAll(f.input, f.ports)
		expect(f.effects).toEqual(['dataset:stage-demo-preview-r1', 'schema:dataset-id', 'bootstrap', 'generated', 'trusted', 'probe', 'proxy', 'select'])
		expect(f.record()?.retainPredecessor).toBe(true)
		expect(f.record()?.selectedVersion).toBe('proxy-version')
		expect(JSON.stringify(f.record())).not.toContain('private-account-token')
	})

	for (const mismatch of ['authority', 'dataset', 'runtime', 'source']) {
		test(`prepared bootstrap ${mismatch} mismatch fails before custody or cloud effects`, async () => {
			const f = await fixture()
			f.ports.prepareBootstrap = async (trusted, registration) => {
				expect(trusted.role).toBe('trusted')
				expect(trusted.digest).toBe(f.recipe.registration.trustedDigest)
				expect(registration).toEqual(f.recipe.registration)
				const source = await readFile(join(f.input.directory, f.recipe.bootstrap.modulePath), 'utf8')
				return {
					...trusted,
					role: 'bootstrap',
					source: mismatch === 'source' ? 'unregistered source' : source,
					digest: registration.bootstrapDigest,
					priorVersion: null,
					variables: {},
					services: mismatch === 'authority' ? trusted.services : [],
					databaseName: mismatch === 'dataset' ? 'other-dataset' : trusted.databaseName,
					compatibilityFlags: mismatch === 'runtime' ? ['nodejs_compat'] : trusted.compatibilityFlags,
				}
			}
			await expect(executeAll(f.input, f.ports)).rejects.toThrow('prepared bootstrap differs')
			expect(f.record()).toBeNull()
			expect(f.effects).toEqual([])
		})
	}

	test('registered full trusted snapshot carries the exact private IAM binding and trusted-only registration key', async () => {
		const f = await fixture()
		f.input.graph.trusted.options.vars = { FABRIKA_DATA_IAM_KEY: 'private-registration-key' }
		const path = join(f.input.directory, 'trusted/wrangler.jsonc')
		const config = record(JSON.parse(await readFile(path, 'utf8')))
		config.vars = f.input.graph.trusted.options.vars
		await writeFile(path, JSON.stringify(config))
		await executeAll(f.input, f.ports)
		const trusted = f.artifacts.find((item) => item.role === 'trusted')
		expect(trusted?.services).toContainEqual({ binding: 'IAM_DATA_AUTHORITY', service: 'stage-propustka-worker', entrypoint: 'IamDataAuthority' })
		expect(trusted?.variables.FABRIKA_DATA_IAM_KEY).toBe('private-registration-key')
		for (const item of f.artifacts.filter((item) => item.role !== 'trusted')) {
			expect(item.variables.FABRIKA_DATA_IAM_KEY).toBeUndefined()
			expect(item.services.some((service) => service.binding === 'IAM_DATA_AUTHORITY')).toBe(false)
		}
		expect(JSON.stringify(f.record())).not.toContain('private-registration-key')
	})

	for (
		const [label, replacement] of [
			['unnamed', { binding: 'IAM_DATA_AUTHORITY', service: 'stage-propustka-worker' }],
			['wrong named', { binding: 'IAM_DATA_AUTHORITY', service: 'stage-propustka-worker', entrypoint: 'Admin' }],
			['foreign service', { binding: 'IAM_DATA_AUTHORITY', service: 'stage-demo-iam', entrypoint: 'IamDataAuthority' }],
			['inherited', { binding: 'IAM_DATA_AUTHORITY', type: 'inherit' }],
		] satisfies Array<[string, Record<string, string>]>
	) {
		test(`on-disk ${label} IAM authority cannot replace the registered native binding`, async () => {
			const f = await fixture()
			const path = join(f.input.directory, 'trusted/wrangler.jsonc')
			const config = record(JSON.parse(await readFile(path, 'utf8')))
			if (!Array.isArray(config.services)) throw new Error('expected services')
			config.services = config.services.map((service) => record(service).binding === 'IAM_DATA_AUTHORITY' ? replacement : service)
			await writeFile(path, JSON.stringify(config))
			await expect(executeAll(f.input, f.ports)).rejects.toThrow('config differs')
			expect(f.record()).toBeNull()
			expect(f.effects).toEqual([])
		})
	}

	for (const role of ['bootstrap', 'generated', 'proxy', 'trusted']) {
		test(`raw extra IAM authority binding in ${role} is rejected before rollout custody`, async () => {
			const f = await fixture()
			const path = join(f.input.directory, role, 'wrangler.jsonc')
			const config = record(JSON.parse(await readFile(path, 'utf8')))
			const services = Array.isArray(config.services) ? config.services : []
			config.services = [...services, {
				binding: role === 'trusted' ? 'OTHER_AUTHORITY' : 'IAM_DATA_AUTHORITY',
				service: 'stage-propustka-worker',
				entrypoint: 'IamDataAuthority',
			}]
			await writeFile(path, JSON.stringify(config))
			await expect(executeAll(f.input, f.ports)).rejects.toThrow('config differs')
			expect(f.record()).toBeNull()
			expect(f.effects).toEqual([])
		})
	}

	test('a forged authored authority binding is revalidated before constructing registered rollout artifacts', async () => {
		const f = await fixture()
		f.input.graph.trusted.options.bindings.IAM_DATA_AUTHORITY = new ServiceReference('demo-iam', 'IamDataAuthority')
		await expect(executeAll(f.input, f.ports)).rejects.toThrow('platform IAM')
		expect(f.record()).toBeNull()
		expect(f.effects).toEqual([])
	})

	test('repeating immutable input reuses receipts without creating resources or uploading again', async () => {
		const f = await fixture()
		await executeAll(f.input, f.ports)
		const count = f.effects.length
		await executeAll(f.input, f.ports)
		expect(f.effects).toHaveLength(count)
	})

	test('changing the immutable operation source cannot reuse an existing revision', async () => {
		const f = await fixture()
		await executeAll(f.input, f.ports)
		const changed = { ...f.ports, prepare: async () => ({ ...f.recipe, sourceDigest: runtimeDigest('changed-source') }) }
		await expect(executeAll(f.input, changed)).rejects.toThrow('different immutable input')
		expect(f.effects).toHaveLength(8)
	})

	test('only full trusted receives pipeline secrets, and changed secret input cannot reuse an operation', async () => {
		const f = await fixture()
		const config = defineApp({ ...f.input.config, pipeline: { secrets: ['FABRIKA_DATA_IAM_KEY'] } })
		const input = { ...f.input, config, run: { ...f.input.run, secrets: { FABRIKA_DATA_IAM_KEY: 'private-preview-authority' } } }
		const received: Array<{ role: string; names: string[] }> = []
		const ports = {
			...f.ports,
			deployment: {
				...f.ports.deployment,
				deployCandidate: async (...args: Parameters<NativeRuntimeDeployment['deployCandidate']>) => {
					received.push({ role: args[0].role, names: Object.keys(args[2]) })
					return f.ports.deployment.deployCandidate(...args)
				},
			},
		}
		await executeAll(input, ports)
		expect(received).toEqual([
			{ role: 'bootstrap', names: [] },
			{ role: 'generated', names: [] },
			{ role: 'trusted', names: ['FABRIKA_DATA_IAM_KEY'] },
			{
				role: 'proxy',
				names: [],
			},
		])
		expect(JSON.stringify(f.record())).not.toContain('private-preview-authority')
		await expect(executeAll({ ...input, run: { ...input.run, secrets: { FABRIKA_DATA_IAM_KEY: 'changed-secret' } } }, ports)).rejects.toThrow(
			'different immutable input',
		)
	})

	for (const role of ['generated', 'trusted', 'proxy']) {
		test(`interrupted ${role} upload cannot select or repeat the upload`, async () => {
			const f = await fixture()
			const ports = {
				...f.ports,
				deployment: {
					...f.ports.deployment,
					deployCandidate: async (...args: Parameters<NativeRuntimeDeployment['deployCandidate']>) => {
						if (args[0].role === role) throw new Error('connection lost after remote upload')
						return f.ports.deployment.deployCandidate(...args)
					},
				},
			}
			await expect(executeAll(f.input, ports)).rejects.toThrow('outcome unknown')
			await expect(executeAll(f.input, f.ports)).rejects.toThrow('reconciliation required')
			expect(f.effects).not.toContain('select')
			expect(f.record()?.retainPredecessor).toBe(true)
		})
	}

	test('two sessions cannot perform the same remote effect concurrently', async () => {
		const f = await fixture()
		const a = await openRuntimeRollout(f.input, f.ports)
		const b = await openRuntimeRollout(f.input, f.ports)
		await a.execute('prepare-candidate')
		await b.execute('prepare-candidate')
		const results = await Promise.allSettled([a.execute('create-dataset'), b.execute('create-dataset')])
		expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
		expect(f.effects).toEqual(['dataset:stage-demo-preview-r1'])
	})

	for (
		const method of ['createDataset', 'initializeDataset', 'deployCandidate', 'verifyCandidate', 'selectProxy'] satisfies Array<
			keyof NativeRuntimeDeployment
		>
	) {
		test(`ambiguous ${method} blocks retries, keeps predecessor retention, and never retries by age`, async () => {
			const f = await fixture()
			const ports = {
				...f.ports,
				deployment: {
					...f.ports.deployment,
					[method]: async () => {
						throw new Error('timeout with unknown remote outcome')
					},
				},
			}
			await expect(executeAll(f.input, ports)).rejects.toThrow('outcome unknown')
			expect(f.record()?.pending).toBe(true)
			expect(f.record()?.retainPredecessor).toBe(true)
			await expect(executeAll(f.input, f.ports)).rejects.toThrow('reconciliation required')
			expect(f.record()?.selectedVersion).toBeNull()
		})
	}

	for (
		const field of ['operation', 'revision', 'datasetId', 'actionModelDigest', 'iamGeneration', 'trustedVersion', 'generatedVersion'] satisfies Array<
			keyof CandidateProof
		>
	) {
		test(`a mismatched ${field} proof cannot upload or select the proxy`, async () => {
			const f = await fixture()
			const ports = {
				...f.ports,
				deployment: {
					...f.ports.deployment,
					verifyCandidate: async (...args: Parameters<NativeRuntimeDeployment['verifyCandidate']>) => ({
						...await f.ports.deployment.verifyCandidate(...args),
						[field]: 'wrong',
					}),
				},
			}
			await expect(executeAll(f.input, ports)).rejects.toThrow('outcome unknown')
			expect(f.effects).not.toContain('proxy')
			expect(f.effects).not.toContain('select')
		})
	}

	test('a cutover without positive read-back proof remains unknown', async () => {
		const f = await fixture()
		await expect(executeAll(f.input, { ...f.ports, deployment: { ...f.ports.deployment, selectProxy: async () => 'wrong-version' } })).rejects.toThrow(
			'outcome unknown',
		)
		expect(f.record()?.selectedVersion).toBeNull()
		expect(f.record()?.pending).toBe(true)
	})

	test('lost effect-receipt persistence cannot produce success or repeat an upload', async () => {
		const f = await fixture()
		const ports = {
			...f.ports,
			custody: {
				...f.ports.custody,
				compareAndSet: async (previous: RolloutRecord, next: RolloutRecord) => next.pending ? f.ports.custody.compareAndSet(previous, next) : false,
			},
		}
		await expect(executeAll(f.input, ports)).rejects.toThrow('persistence unknown')
		await expect(executeAll(f.input, f.ports)).rejects.toThrow('reconciliation required')
		expect(f.effects).toEqual(['dataset:stage-demo-preview-r1'])
	})

	test('dry-run validates artifacts without custody or remote mutation', async () => {
		const f = await fixture()
		await executeAll({ ...f.input, run: { ...f.input.run, dryRun: true } }, f.ports)
		expect(f.record()).toBeNull()
		expect(f.effects).toEqual([])
	})

	test('rejects step reordering before any remote effect', async () => {
		const f = await fixture()
		const session = await openRuntimeRollout(f.input, f.ports)
		await session.execute('prepare-candidate')
		await expect(session.execute('select-proxy')).rejects.toThrow('out of order')
		expect(f.effects).toEqual([])
	})

	test('an incomplete rollout composition preserves the bounded refusal before execution', async () => {
		const f = await fixture()
		Object.assign(f.ports.deployment, { verifyCandidate: undefined })
		await expect(openRuntimeRollout(f.input, f.ports)).rejects.toThrow('trusted runtime rollout unavailable')
		expect(f.effects).toEqual([])
		expect(f.record()).toBeNull()
	})

	for (
		const [label, mutate] of [
			['raw service injection', async (f: Awaited<ReturnType<typeof fixture>>) => {
				const file = join(f.input.directory, 'generated/wrangler.jsonc')
				const config = record(JSON.parse(await readFile(file, 'utf8')))
				if (!Array.isArray(config.services)) throw new Error('expected services')
				config.services.push({ binding: 'IAM', service: 'stage-propustka-worker' })
				await writeFile(file, JSON.stringify(config))
			}],
			['generated variable injection', async (f: Awaited<ReturnType<typeof fixture>>) => {
				const file = join(f.input.directory, 'generated/wrangler.jsonc')
				const config = record(JSON.parse(await readFile(file, 'utf8')))
				config.vars = { TOKEN: 'secret' }
				await writeFile(file, JSON.stringify(config))
			}],
			['compiled source mutation', async (f: Awaited<ReturnType<typeof fixture>>) => {
				await writeFile(join(f.input.directory, 'generated/index.js'), 'changed code')
			}],
			['symlink escape', async (f: Awaited<ReturnType<typeof fixture>>) => {
				await rm(join(f.input.directory, 'generated/index.js'))
				await symlink('/proc/self/environ', join(f.input.directory, 'generated/index.js'))
			}],
			['migration mutation', async (f: Awaited<ReturnType<typeof fixture>>) => {
				await writeFile(join(f.input.directory, 'trusted/migrations/001.sql'), 'DROP TABLE items;')
			}],
		] satisfies Array<[string, (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>]>
	) {
		test(`${label} fails before custody or cloud effects`, async () => {
			const f = await fixture()
			await mutate(f)
			await expect(executeAll(f.input, f.ports)).rejects.toThrow()
			expect(f.record()).toBeNull()
			expect(f.effects).toEqual([])
		})
	}

	test('D1 custody schema reserves operations and resources while retaining the actual revision', () => {
		const db = new Database(':memory:')
		try {
			db.exec(RUNTIME_ROLLOUT_CUSTODY_SQL)
			db.query('INSERT INTO runtime_rollouts VALUES (?, ?, ?, ?)').run('scope', 'op', 'r1', '{}')
			expect(() => db.query('INSERT INTO runtime_rollouts VALUES (?, ?, ?, ?)').run('scope', 'op', 'r2', '{}')).toThrow()
			db.query('INSERT INTO runtime_rollouts VALUES (?, ?, ?, ?)').run('scope', 'new-op', 'r1', '{}')
			db.query('INSERT INTO runtime_rollout_resources VALUES (?, ?, ?, ?)').run('account/worker', 'scope', 'op', 'r1')
			expect(() => db.query('INSERT INTO runtime_rollout_resources VALUES (?, ?, ?, ?)').run('account/worker', 'other-scope', 'new-op', 'r2')).toThrow()
			db.query('INSERT INTO runtime_proxy_owners VALUES (?, ?, ?)').run('account', 'stage-demo-sub-proxy', 'account/demo/stage')
			expect(() => db.query('INSERT INTO runtime_proxy_owners VALUES (?, ?, ?)').run('account', 'stage-demo-sub-proxy', 'account/demo-sub/stage'))
				.toThrow()
			expect(() => db.query('UPDATE runtime_proxy_owners SET scope = ?').run('account/demo-sub/stage')).toThrow()
			expect(() => db.query('DELETE FROM runtime_proxy_owners').run()).toThrow()
		} finally {
			db.close()
		}
	})

	async function localCustody() {
		const directory = await mkdtemp('/tmp/opencode/cf-custody-')
		directories.push(directory)
		const configPath = join(directory, 'wrangler.json')
		await writeFile(
			configPath,
			JSON.stringify({
				name: 'rollout-custody-test',
				compatibility_date: '2026-10-01',
				d1_databases: [{ binding: 'CONTROL_D1', database_name: 'rollout-custody', database_id: '00000000-0000-0000-0000-000000000001' }],
			}),
		)
		const proxy = await getPlatformProxy<{ CONTROL_D1: globalThis.D1Database }>({ configPath, persist: false, remoteBindings: false, envFiles: [] })
		try {
			await proxy.env.CONTROL_D1.exec(RUNTIME_ROLLOUT_CUSTODY_SQL.replaceAll('\n', ' '))
			return { custody: createD1RuntimeRolloutCustody(proxy.env.CONTROL_D1), db: proxy.env.CONTROL_D1, dispose: proxy.dispose }
		} catch (error) {
			await proxy.dispose()
			throw error
		}
	}

	test('demo and demo-sub cannot compete for the same actual remote proxy; the loser has zero cloud effects', async () => {
		const local = await localCustody()
		try {
			const first = await fixture({ appId: 'demo', proxyName: 'demo-sub-proxy' })
			const second = await fixture({ appId: 'demo-sub', proxyName: 'demo-sub-proxy' })
			const results = await Promise.allSettled([
				executeAll(first.input, { ...first.ports, custody: local.custody }),
				executeAll(second.input, { ...second.ports, custody: local.custody }),
			])
			expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
			const refused = results.find((result) => result.status === 'rejected')
			if (refused?.status !== 'rejected') throw new Error('missing collision refusal')
			expect(String(refused.reason)).toContain('stable proxy belongs to another scope')
			const winner = results[0]?.status === 'fulfilled' ? first : second
			const loser = winner === first ? second : first
			expect(loser.effects).toEqual([])
			expect([...first.effects, ...second.effects].filter((effect) => effect === 'select')).toHaveLength(1)
			const owner: unknown = await local.db.prepare('SELECT scope FROM runtime_proxy_owners WHERE account_id = ? AND proxy_name = ?')
				.bind('account', 'stage-demo-sub-proxy').first()
			expect(record(owner).scope).toBe(`account/${winner.input.run.appId}/stage`)
			const effects = [...winner.effects]
			await executeAll(winner.input, { ...winner.ports, custody: local.custody })
			expect(winner.effects).toEqual(effects)
			const next = await fixture({ appId: winner.input.run.appId, proxyName: 'demo-sub-proxy', revision: 'r2', expectedProxyVersion: 'proxy-version' })
			await executeAll(next.input, { ...next.ports, custody: local.custody })
			expect(next.effects.filter((effect) => effect === 'select')).toHaveLength(1)
			await expect(executeAll(loser.input, { ...loser.ports, custody: local.custody })).rejects.toThrow('stable proxy belongs to another scope')
			expect(loser.effects).toEqual([])
		} finally {
			await local.dispose()
		}
	}, 30_000)

	test('provider uses configured rollout after a credential-free build; default remains closed', async () => {
		const f = await fixture()
		const builds: string[][] = []
		const cf: CloudflareCollaborators = {
			loadConfig: async () => ({ config: defineApp({ ...f.input.config, pipeline: { build: 'compile' } }), cwd: f.input.directory }),
			runCommand: async (spec) => {
				builds.push([spec.command, ...spec.args])
				expect(spec.omitEnv).toContain('CLOUDFLARE_API_TOKEN')
				return { exitCode: 0, stdout: '', stderr: '' }
			},
			provision: async () => {
				throw new Error('legacy provision must not run')
			},
			writeOutcome: async () => {
				throw new Error('legacy reconcile must not run')
			},
			runtimeRollout: f.ports,
		}
		const provider = createCloudflareProvider(cf)
		const run = { ...f.input.run, target: provider.encodeTarget(f.input.run.target), artifact: provider.encodeArtifact(f.input.run.artifact) }
		const session = await provider.runtime.open(run)
		for (const step of session.plan.steps) await session.execute(step.id)
		expect(builds).toEqual([['sh', '-c', 'compile']])
		expect(f.record()?.selectedVersion).toBe('proxy-version')
		const { runtimeRollout, ...unconfigured } = cf
		await expect(createCloudflareProvider(unconfigured).runtime.open(run)).rejects.toThrow('trusted runtime rollout unavailable')
	})
})

describe('native Cloudflare transport', () => {
	async function nativeFixture(options: Parameters<typeof fixture>[0] = {}) {
		const f = await fixture(options)
		await executeAll(f.input, f.ports)
		const calls: string[] = []
		const artifacts = new Map(f.artifacts.map((item) => [item.name, item]))
		const versions = new Map<string, { metadata: Record<string, unknown>; source: string }>()
		const active = new Map<string, string>()
		const priorProxy = f.artifacts.find((item) => item.role === 'proxy')
		if (priorProxy === undefined) throw new Error('missing proxy')
		const existing = new Set([priorProxy.name])
		active.set(priorProxy.name, 'prior-version')
		const privateWorkers = new Set<string>()
		const initialUploads: Array<{ name: string; metadata: Record<string, unknown>; source: string }> = []
		let refusePrivacy = false
		let loseCreationReceipt = false
		let extraDenyBinding = false
		let alterVersionBindings = false
		let alterAuthorityEntrypoint = false
		let alterSource = false
		let publicCandidate = false
		const server = Bun.serve({
			port: 0,
			fetch: async (request) => {
				const url = new URL(request.url)
				calls.push(`${request.method} ${url.pathname}`)
				expect(request.headers.get('authorization')).toBe('Bearer private-account-token')
				const ok = (result: unknown) => Response.json({ success: true, result })
				if (url.pathname.endsWith('/zones')) {
					return Response.json({ success: true, result: [{ id: 'operator-zone', account: { id: 'account' } }], result_info: { page: 1, total_pages: 1 } })
				}
				if (url.pathname.endsWith('/d1/database') && request.method === 'GET') return ok([])
				if (url.pathname.endsWith('/d1/database') && request.method === 'POST') return ok({ name: f.recipe.registration.datasetName, uuid: 'dataset-id' })
				if (url.pathname.endsWith('/d1/database/dataset-id')) return ok({ name: f.recipe.registration.datasetName, uuid: 'dataset-id' })
				if (url.pathname.endsWith('/query')) return ok([{ success: true }])
				if (url.pathname.endsWith('/workers/domains') || url.pathname.endsWith('/workers/routes')) return ok([])
				const match = /\/workers\/scripts\/([^/]+)(?:\/(.+))?$/.exec(url.pathname)
				const name = match?.[1]
				const route = match?.[2] ?? ''
				if (name === undefined) return new Response('unexpected route', { status: 500 })
				const item = artifacts.get(name)
				if (item === undefined) return new Response('unknown worker', { status: 500 })
				if (route === 'settings') return existing.has(name) ? ok({}) : Response.json({ success: false, errors: [{ code: 10007 }] }, { status: 404 })
				if (route === '' && request.method === 'PUT') {
					if (existing.has(name)) return new Response('script already exists', { status: 409 })
					const form = await request.formData()
					const metadata = form.get('metadata')
					const source = form.get('index.js')
					if (typeof metadata !== 'string' || !(source instanceof Blob)) throw new Error('invalid initial upload')
					const entry = { metadata: record(JSON.parse(metadata)), source: await source.text() }
					expect(entry.metadata.bindings).toEqual([])
					expect(f.artifacts.some((artifact) => artifact.source === entry.source)).toBe(false)
					initialUploads.push({ name, ...entry })
					const version = `${name}-deny-version`
					versions.set(version, entry)
					existing.add(name)
					active.set(name, version)
					if (loseCreationReceipt) return new Response('creation receipt lost', { status: 502 })
					return ok({ id: name, deployment_id: version })
				}
				if (route === 'versions' && request.method === 'POST') {
					if (!existing.has(name)) return new Response('first upload requires script PUT', { status: 400 })
					if (item.role !== 'proxy') expect(privateWorkers.has(name)).toBe(true)
					const form = await request.formData()
					const metadata = form.get('metadata')
					const source = form.get('index.js')
					if (typeof metadata !== 'string' || !(source instanceof Blob)) throw new Error('invalid upload')
					const parsedMetadata = record(JSON.parse(metadata))
					const uploaded = f.artifacts.find((artifact) => artifact.digest === record(parsedMetadata.annotations)['workers/tag'])
					if (uploaded === undefined) throw new Error('unknown compiled digest')
					const version = `${uploaded.role}-version`
					versions.set(version, { metadata: parsedMetadata, source: await source.text() })
					return ok({ id: version })
				}
				if (route === 'content/v2') {
					const form = new FormData()
					const entry = versions.get(url.searchParams.get('version') ?? '')
					form.set(
						'index.js',
						new Blob([alterSource ? 'wrong-source' : entry?.source ?? item.source], { type: 'application/javascript+module' }),
						'index.js',
					)
					return new Response(form, { headers: { 'cf-entrypoint': 'index.js' } })
				}
				if (route.startsWith('versions/')) {
					const version = route.slice('versions/'.length)
					const entry = versions.get(version)
					const bindings = entry?.metadata.bindings
						?? item.services.map((service) => ({
							name: service.binding,
							type: 'service',
							service: service.binding === 'APP' ? 'stage-demo-trusted-old' : service.service,
						}))
					const checkedBindings = alterAuthorityEntrypoint && Array.isArray(bindings)
						? bindings.map((binding) => record(binding).name === 'IAM_DATA_AUTHORITY' ? { ...record(binding), entrypoint: 'Admin' } : binding)
						: bindings
					return ok({
						id: version,
						annotations: entry?.metadata.annotations ?? { 'workers/tag': item.digest },
						resources: {
							bindings: extraDenyBinding && version.endsWith('-deny-version')
								? [{ type: 'plain_text', name: 'UNEXPECTED', text: 'unexpected' }]
								: alterVersionBindings
								? []
								: checkedBindings,
							script_runtime: { compatibility_date: item.compatibilityDate, compatibility_flags: item.compatibilityFlags },
						},
					})
				}
				if (route === 'subdomain') {
					if (request.method === 'POST') {
						if (refusePrivacy) return new Response('privacy update refused', { status: 403 })
						const settings: unknown = await request.json()
						expect(settings).toEqual({ enabled: false, previews_enabled: false })
						privateWorkers.add(name)
					}
					const enabled = publicCandidate || !privateWorkers.has(name)
					return ok({ enabled, previews_enabled: enabled })
				}
				if (route === 'deployments') {
					if (request.method === 'POST') {
						const body = record(await request.json())
						if (!Array.isArray(body.versions)) throw new Error('expected versions')
						const version = record(body.versions[0]).version_id
						if (typeof version !== 'string') throw new Error('expected version ID')
						active.set(name, version)
					}
					return ok({ deployments: [{ versions: [{ version_id: active.get(name) ?? 'prior-version', percentage: 100 }] }] })
				}
				return new Response('unexpected route', { status: 500 })
			},
		})
		const transport: NativeHTTPTransport = (url, init) => fetch(new URL(new URL(url).pathname + new URL(url).search, server.url), init)
		const deployment = createNativeRuntimeDeployment({
			accountId: 'account',
			apiToken: 'private-account-token',
			transport,
			verifier: {
				verifyCandidate: async (input, signal) => {
					expect(input.maxCalls).toBe(32)
					expect(signal.aborted).toBe(false)
					return f.record()?.proof
				},
			},
			proxyGuard: {
				select: async (resource, scope, _prior, _proof, effect) => {
					expect(resource).toEqual({ accountId: 'account', proxyName: priorProxy.name })
					expect(scope).toBe(`account/${f.input.run.appId}/stage`)
					return effect()
				},
			},
		})
		return {
			...f,
			deployment,
			calls,
			active,
			initialUploads,
			transport,
			refusePrivacy: () => {
				refusePrivacy = true
			},
			loseCreationReceipt: () => {
				loseCreationReceipt = true
			},
			extraDenyBinding: () => {
				extraDenyBinding = true
			},
			stop: () => server.stop(true),
			changeBindings: () => {
				alterVersionBindings = true
			},
			changeAuthorityEntrypoint: () => {
				alterAuthorityEntrypoint = true
			},
			changeSource: () => {
				alterSource = true
			},
			makePublic: () => {
				publicCandidate = true
			},
			priorProxy,
		}
	}

	test('native HTTP creates a fresh D1, uploads named DATA, verifies code and bindings, and does not activate proxy uploads', async () => {
		const f = await nativeFixture()
		try {
			const signal = new AbortController().signal
			const id = await f.deployment.createDataset(f.recipe.registration.datasetName, signal)
			await f.deployment.initializeDataset(id, ['CREATE TABLE items(id TEXT);'], signal)
			for (const artifact of f.artifacts) await f.deployment.deployCandidate(artifact, id, {}, signal)
			expect(f.active.get('stage-demo-generated-r1')).toBe('generated-version')
			expect(f.active.get('stage-demo-proxy')).toBe('prior-version')
			expect(f.calls.some((call) => call.includes('/content/v2'))).toBe(true)
			const record = f.record()
			if (!record?.trusted || !record.generated || !record.proof || !record.proxy) throw new Error('missing receipts')
			await f.deployment.verifyCandidate(
				{ operation: record.intent.operation, registration: f.recipe.registration, datasetId: id, trusted: record.trusted, generated: record.generated },
				signal,
			)
			await f.deployment.selectProxy(
				{
					operation: record.intent.operation,
					scope: record.intent.scope,
					expectedPriorVersion: 'prior-version',
					candidate: record.proxy,
					proof: record.proof,
					trusted: record.trusted,
					generated: record.generated,
				},
				signal,
			)
			expect(f.active.get('stage-demo-proxy')).toBe('proxy-version')
		} finally {
			f.stop()
		}
	})

	test('transport rejects first version upload for an absent Worker', async () => {
		const f = await nativeFixture()
		try {
			const response = await f.transport('https://api.cloudflare.com/client/v4/accounts/account/workers/scripts/stage-demo-generated-r1/versions', {
				method: 'POST',
				headers: { Authorization: 'Bearer private-account-token' },
				body: new FormData(),
			})
			expect(response.status).toBe(400)
			expect(f.active.get('stage-demo-generated-r1')).toBeUndefined()
		} finally {
			f.stop()
		}
	})

	test('initial PUT deploys only binding-free deny code; privacy and deny read-back precede all candidate uploads', async () => {
		const f = await nativeFixture()
		try {
			const signal = new AbortController().signal
			for (const artifact of f.artifacts) await f.deployment.deployCandidate(artifact, 'dataset-id', {}, signal)
			expect(f.initialUploads.map((upload) => upload.name)).toEqual(['stage-demo-trusted-r1', 'stage-demo-generated-r1'])
			for (const upload of f.initialUploads) {
				expect(upload.metadata.bindings).toEqual([])
				expect(upload.source).toContain('status: 503')
				expect(upload.source).not.toContain('Data')
				const path = `/client/v4/accounts/account/workers/scripts/${upload.name}`
				const creation = f.calls.indexOf(`PUT ${path}`)
				const disabled = f.calls.indexOf(`POST ${path}/subdomain`)
				const privateReadBack = f.calls.indexOf(`GET ${path}/subdomain`)
				const denyReadBack = f.calls.indexOf(`GET ${path}/versions/${upload.name}-deny-version`)
				const candidateUpload = f.calls.indexOf(`POST ${path}/versions`)
				expect(creation).toBeGreaterThan(-1)
				expect(disabled).toBeGreaterThan(creation)
				expect(privateReadBack).toBeGreaterThan(disabled)
				expect(denyReadBack).toBeGreaterThan(privateReadBack)
				expect(candidateUpload).toBeGreaterThan(denyReadBack)
			}
			expect(f.calls.filter((call) => call.startsWith('PUT') && call.endsWith('/stage-demo-proxy'))).toEqual([])
			expect(f.active.get(f.priorProxy.name)).toBe('prior-version')
		} finally {
			f.stop()
		}
	})

	for (
		const failure of ['refusePrivacy', 'makePublic', 'changeSource', 'loseCreationReceipt', 'extraDenyBinding'] satisfies Array<
			'refusePrivacy' | 'makePublic' | 'changeSource' | 'loseCreationReceipt' | 'extraDenyBinding'
		>
	) {
		test(`initial ${failure} failure leaves only deny code and an unresolved effect, without predecessor cutover or retry`, async () => {
			const f = await nativeFixture()
			try {
				f[failure]()
				const run = await fixture()
				const ports = { ...run.ports, deployment: f.deployment }
				await expect(executeAll(run.input, ports)).rejects.toThrow('outcome unknown')
				expect(run.record()?.pending).toBe(true)
				expect(f.initialUploads).toHaveLength(1)
				expect(f.active.get('stage-demo-trusted-r1')).toBe('stage-demo-trusted-r1-deny-version')
				expect(f.active.get(f.priorProxy.name)).toBe('prior-version')
				expect(f.calls.filter((call) => call.startsWith('POST') && (call.endsWith('/versions') || call.endsWith('/deployments')))).toEqual([])
				const calls = [...f.calls]
				await expect(executeAll(run.input, ports)).rejects.toThrow('reconciliation required')
				expect(f.calls).toEqual(calls)
			} finally {
				f.stop()
			}
		})
	}

	for (const mutation of ['changeBindings', 'changeSource', 'makePublic'] satisfies Array<'changeBindings' | 'changeSource' | 'makePublic'>) {
		test(`native ${mutation} read-back failure prevents activation`, async () => {
			const f = await nativeFixture()
			try {
				f[mutation]()
				const artifact = f.artifacts.find((item) => item.role === 'generated')
				if (artifact === undefined) throw new Error('missing generated artifact')
				await expect(f.deployment.deployCandidate(artifact, 'dataset-id', {}, new AbortController().signal)).rejects.toThrow()
				expect(f.active.get(artifact.name)).toBe(`${artifact.name}-deny-version`)
				expect(f.active.get(f.priorProxy.name)).toBe('prior-version')
			} finally {
				f.stop()
			}
		})
	}

	test('native IAM authority entrypoint read-back mismatch leaves the trusted bootstrap selected', async () => {
		const f = await nativeFixture()
		try {
			const bootstrap = f.artifacts.find((item) => item.role === 'bootstrap')
			const trusted = f.artifacts.find((item) => item.role === 'trusted')
			if (bootstrap === undefined || trusted === undefined) throw new Error('missing trusted artifacts')
			const signal = new AbortController().signal
			await f.deployment.deployCandidate(bootstrap, 'dataset-id', {}, signal)
			f.changeAuthorityEntrypoint()
			await expect(f.deployment.deployCandidate(trusted, 'dataset-id', {}, signal)).rejects.toThrow('binding target read-back mismatch')
			expect(f.active.get(trusted.name)).toBe('bootstrap-version')
			expect(f.active.get('stage-demo-proxy')).toBe('prior-version')
		} finally {
			f.stop()
		}
	})

	test('expected predecessor mismatch prevents a native selection POST', async () => {
		const f = await nativeFixture()
		try {
			const record = f.record()
			if (!record?.proxy || !record.proof || !record.trusted || !record.generated) throw new Error('missing receipts')
			f.active.set(record.proxy.name, 'someone-else-version')
			f.active.set(record.trusted.name, record.trusted.version)
			f.active.set(record.generated.name, record.generated.version)
			await expect(
				f.deployment.selectProxy(
					{
						operation: record.intent.operation,
						scope: record.intent.scope,
						expectedPriorVersion: 'prior-version',
						candidate: record.proxy,
						proof: record.proof,
						trusted: record.trusted,
						generated: record.generated,
					},
					new AbortController().signal,
				),
			).rejects.toThrow('predecessor changed')
			expect(f.calls.filter((call) => call.startsWith('POST') && call.endsWith('/deployments'))).toEqual([])
		} finally {
			f.stop()
		}
	})

	test('different app scopes select under the same concrete account/proxy guard key, with zero competing activations', async () => {
		const f = await nativeFixture({ proxyName: 'demo-sub-proxy' })
		try {
			const signal = new AbortController().signal
			for (const artifact of f.artifacts) await f.deployment.deployCandidate(artifact, 'dataset-id', {}, signal)
			const r = f.record()
			if (!r?.proxy || !r.proof || !r.trusted || !r.generated) throw new Error('missing candidate proof')
			const tails = new Map<string, Promise<void>>()
			const admissions: Array<{ resource: { accountId: string; proxyName: string }; scope: string }> = []
			const guard: ProxySelectionGuard = {
				select: async (resource, scope, _prior, _proof, effect) => {
					admissions.push({ resource, scope })
					const key = JSON.stringify([resource.accountId, resource.proxyName])
					const selected = (tails.get(key) ?? Promise.resolve()).then(effect)
					tails.set(key, selected.then(() => {}, () => {}))
					return selected
				},
			}
			const deployment = createNativeRuntimeDeployment({
				accountId: 'account',
				apiToken: 'private-account-token',
				transport: f.transport,
				verifier: { verifyCandidate: async () => r.proof },
				proxyGuard: guard,
			})
			const selection = {
				operation: r.intent.operation,
				expectedPriorVersion: 'prior-version',
				candidate: r.proxy,
				proof: r.proof,
				trusted: r.trusted,
				generated: r.generated,
			}
			const results = await Promise.allSettled([
				deployment.selectProxy({ ...selection, scope: 'account/demo/stage' }, signal),
				deployment.selectProxy({ ...selection, scope: 'account/demo-sub/stage' }, signal),
			])
			expect(results[0]?.status).toBe('fulfilled')
			const second = results[1]
			if (second?.status !== 'rejected') throw new Error('competing selection should be refused')
			expect(String(second.reason)).toContain('predecessor changed')
			expect(admissions).toEqual([
				{ resource: { accountId: 'account', proxyName: 'stage-demo-sub-proxy' }, scope: 'account/demo/stage' },
				{ resource: { accountId: 'account', proxyName: 'stage-demo-sub-proxy' }, scope: 'account/demo-sub/stage' },
			])
			expect(f.calls.filter((call) => call === 'POST /client/v4/accounts/account/workers/scripts/stage-demo-sub-proxy/deployments')).toHaveLength(1)
			expect(f.active.get(r.proxy.name)).toBe(r.proxy.version)
		} finally {
			f.stop()
		}
	})

	test('native private verifier rejects disabled registration and kernel health failure', async () => {
		const f = await nativeFixture()
		try {
			const record = f.record()
			if (!record?.trusted || !record.generated || !record.proof) throw new Error('missing candidate proof')
			const trusted = record.trusted
			const generated = record.generated
			f.active.set(record.trusted.name, record.trusted.version)
			f.active.set(record.generated.name, record.generated.version)
			for (const field of ['registrationEnabled', 'kernelHealthy', 'generatedHealthy']) {
				const deployment = createNativeRuntimeDeployment({
					accountId: 'account',
					apiToken: 'private-account-token',
					transport: async (url, init) => {
						expect(init.headers).toEqual({ Authorization: 'Bearer private-account-token' })
						const name = /scripts\/([^/]+)/.exec(url)?.[1]
						return Response.json({
							success: true,
							result: {
								deployments: [{
									versions: [{ percentage: 100, version_id: name === trusted.name ? trusted.version : generated.version }],
								}],
							},
						})
					},
					verifier: { verifyCandidate: async () => ({ ...record.proof, [field]: false }) },
					proxyGuard: { select: async (_resource, _scope, _prior, _proof, effect) => effect() },
				})
				await expect(
					deployment.verifyCandidate({
						operation: record.intent.operation,
						registration: f.recipe.registration,
						datasetId: 'dataset-id',
						trusted: record.trusted,
						generated: record.generated,
					}, new AbortController().signal),
				).rejects.toThrow('health or registration refused')
			}
		} finally {
			f.stop()
		}
	})
})
