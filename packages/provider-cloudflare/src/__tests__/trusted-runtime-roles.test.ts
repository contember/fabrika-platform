import { describe, expect, test } from 'bun:test'
import { D1Database, ServiceReference, Worker } from 'oblaka-iac'
import { CloudflareClient } from '../../node_modules/oblaka-iac/src/client'
import { ResourceProcessor } from '../../node_modules/oblaka-iac/src/commands/resource-processor'
import { defineApp, isCloudflareAppConfig } from '../authoring'
import { cloudflareArtifact } from '../codec'
import type { CloudflareCollaborators, CommandSpec, ProvisionInput } from '../collaborators'
import {
	assertAuthoredGraph,
	type AuthoredGraphLimits,
	buildPlan,
	findMigratableDatabases,
	orderRuntimeWorkerConfigs,
	resolveRuntimeGraph,
} from '../plan'
import { createCloudflareProvider, credentialWorker, withManagedEnvironment } from '../provider'

const roles = { trusted: 'demo-trusted-r1', generated: 'demo-generated-r1' }
const limits: AuthoredGraphLimits = {
	env: 'stage',
	domain: 'stage.example.com',
	stateNamespace: 'demo-state',
	platformResources: 'refuse',
	appId: 'demo',
	runtimeRoles: roles,
}

function fixture() {
	const generated = new Worker({
		name: roles.generated,
		dir: 'runtime/generated',
		main: './entry.ts',
		compatibility_flags: [],
		routes: [],
		workers_dev: false,
		preview_urls: false,
		bindings: { DATA: new ServiceReference(roles.trusted, 'Data') },
	})
	const trusted = new Worker({
		name: roles.trusted,
		dir: 'runtime/trusted',
		main: './entry.ts',
		compatibility_flags: [],
		routes: [],
		workers_dev: false,
		preview_urls: false,
		bindings: {
			DB: new D1Database({ name: 'demo-data', migrationsDir: './migrations' }),
			IAM: new ServiceReference('propustka-worker'),
			IAM_DATA_AUTHORITY: new ServiceReference('propustka-worker', 'IamDataAuthority'),
			GENERATED: generated,
		},
	})
	const proxy = new Worker({
		name: 'demo-proxy',
		dir: 'runtime/proxy',
		main: './entry.ts',
		compatibility_flags: [],
		routes: [{ pattern: 'stage.example.com', custom_domain: true }],
		bindings: { APP: trusted, IAM: new ServiceReference('propustka-worker') },
	})
	const config = defineApp({ id: 'demo', runtimeRoles: roles, resources: () => proxy })
	return { proxy, trusted, generated, config }
}

type Fixture = ReturnType<typeof fixture>

const validate = (graph: Fixture): void => assertAuthoredGraph(graph.proxy, limits)

describe('Cloudflare trusted runtime roles', () => {
	test('validates and freezes the optional authoring metadata', () => {
		const { config } = fixture()
		expect(isCloudflareAppConfig(config)).toBe(true)
		expect(Object.isFrozen(config.runtimeRoles)).toBe(true)
		for (const runtimeRoles of [null, {}, { trusted: roles.trusted }, { ...roles, secrets: ['TOKEN'] }, { ...roles, generated: roles.trusted }]) {
			expect(isCloudflareAppConfig({ ...config, runtimeRoles })).toBe(false)
		}
		expect(() => defineApp({ ...config, runtimeRoles: { trusted: '', generated: roles.generated } })).toThrow('invalid runtimeRoles')
	})

	test('admits the exact graph and serializes DATA as the named native entrypoint', () => {
		const graph = fixture()
		validate(graph)
		expect(resolveRuntimeGraph(graph.proxy, roles)).toEqual({ proxy: graph.proxy, trusted: graph.trusted, generated: graph.generated })
		const data = graph.generated.options.bindings['DATA']
		if (!(data instanceof ServiceReference)) throw new Error('Expected native DATA reference')
		expect(data.configureBinding({ config: {}, binding: 'DATA', env: 'stage' }).services).toEqual([
			{ binding: 'DATA', service: `stage-${roles.trusted}`, entrypoint: 'Data' },
		])
		expect(findMigratableDatabases(graph.proxy)).toEqual([{ binding: 'APP.DB', name: 'demo-data' }])
	})

	test('admits only the native trusted IAM authority entrypoint and keeps its registration key on trusted', () => {
		const graph = fixture()
		graph.trusted.options.vars = { FABRIKA_DATA_IAM_KEY: 'trusted-registration-key' }
		validate(graph)
		const authority = graph.trusted.options.bindings['IAM_DATA_AUTHORITY']
		if (!(authority instanceof ServiceReference)) throw new Error('Expected native IAM authority reference')
		expect(authority.configureBinding({ config: {}, binding: 'IAM_DATA_AUTHORITY', env: 'stage' }).services).toEqual([
			{ binding: 'IAM_DATA_AUTHORITY', service: 'stage-propustka-worker', entrypoint: 'IamDataAuthority' },
		])
		expect(graph.generated.options.vars).toBeUndefined()
		expect(graph.proxy.options.vars).toBeUndefined()
	})

	test('orders real native dry-run configs without executing a deployment', async () => {
		const graph = fixture()
		validate(graph)
		const context = {
			env: 'stage',
			client: new CloudflareClient({
				accountId: 'unused',
				getToken: async () => {
					throw new Error('Cloud calls are forbidden in this test')
				},
			}),
		}
		const processor = new ResourceProcessor({
			applyResource: (resource) => resource.apply({ dryRun: true, context }),
		}, async () => {})
		const configs = await processor.process({ definition: graph.proxy, env: 'stage' })
		expect(configs.map((item) => item.config.name)).toEqual(['stage-demo-proxy', `stage-${roles.trusted}`, `stage-${roles.generated}`])
		const ordered = orderRuntimeWorkerConfigs(resolveRuntimeGraph(graph.proxy, roles), configs, 'stage')
		expect(ordered.map((item) => item.config.name)).toEqual([`stage-${roles.generated}`, `stage-${roles.trusted}`, 'stage-demo-proxy'])
		expect(ordered[0]?.config.services).toEqual([{ binding: 'DATA', service: `stage-${roles.trusted}`, entrypoint: 'Data' }])
		expect(ordered[1]?.config.services).toContainEqual({
			binding: 'IAM_DATA_AUTHORITY',
			service: 'stage-propustka-worker',
			entrypoint: 'IamDataAuthority',
		})
		expect(() => orderRuntimeWorkerConfigs(resolveRuntimeGraph(graph.proxy, roles), configs.slice(1), 'stage')).toThrow('do not match')
		expect(() => orderRuntimeWorkerConfigs(resolveRuntimeGraph(graph.proxy, roles), configs.map((item) => ({ ...item, path: '../escape' })), 'stage'))
			.toThrow('do not match')
	})

	const rejected: Array<[string, (graph: Fixture) => void, string]> = [
		['unnamed trusted IAM data authority', (graph) => {
			graph.trusted.options.bindings['IAM_DATA_AUTHORITY'] = new ServiceReference('propustka-worker')
		}, 'platform IAM'],
		['wrong named trusted IAM data authority', (graph) => {
			graph.trusted.options.bindings['IAM_DATA_AUTHORITY'] = new ServiceReference('propustka-worker', 'Admin')
		}, 'platform IAM'],
		['foreign trusted IAM data authority', (graph) => {
			graph.trusted.options.bindings['IAM_DATA_AUTHORITY'] = new ServiceReference('demo-iam', 'IamDataAuthority')
		}, 'platform IAM'],
		['named authority substituted for default trusted IAM', (graph) => {
			graph.trusted.options.bindings['IAM'] = new ServiceReference('propustka-worker', 'IamDataAuthority')
		}, 'platform IAM'],
		['generated IAM data authority', (graph) => {
			graph.generated.options.bindings['IAM_DATA_AUTHORITY'] = new ServiceReference('propustka-worker', 'IamDataAuthority')
		}, 'bind only DATA'],
		['IAM authority substituted for generated DATA', (graph) => {
			graph.generated.options.bindings['DATA'] = new ServiceReference('propustka-worker', 'IamDataAuthority')
		}, 'Data entrypoint'],
		['proxy IAM data authority', (graph) => {
			graph.proxy.options.bindings['IAM_DATA_AUTHORITY'] = new ServiceReference('propustka-worker', 'IamDataAuthority')
		}, 'proxy may bind only'],
		['named authority substituted for default proxy IAM', (graph) => {
			graph.proxy.options.bindings['IAM'] = new ServiceReference('propustka-worker', 'IamDataAuthority')
		}, 'platform IAM'],
		['proxy data authority registration key', (graph) => {
			graph.proxy.options.vars = { FABRIKA_DATA_IAM_KEY: 'trusted-only' }
		}, 'belongs only to trusted'],
		['generated data authority registration key', (graph) => {
			graph.generated.options.vars = { FABRIKA_DATA_IAM_KEY: 'trusted-only' }
		}, 'belongs only to trusted'],
		['extra generated DB', (graph) => {
			graph.generated.options.bindings['DB'] = new D1Database({ name: 'demo-data' })
		}, 'bind only DATA'],
		['extra generated IAM', (graph) => {
			graph.generated.options.bindings['IAM'] = new ServiceReference('propustka-worker')
		}, 'bind only DATA'],
		['DATA bound to full trusted Worker', (graph) => {
			graph.generated.options.bindings['DATA'] = graph.trusted
		}, 'cycle'],
		['unnamed DATA entrypoint', (graph) => {
			graph.generated.options.bindings['DATA'] = new ServiceReference(roles.trusted)
		}, 'Data entrypoint'],
		['administration entrypoint', (graph) => {
			graph.generated.options.bindings['DATA'] = new ServiceReference(roles.trusted, 'Admin')
		}, 'Data entrypoint'],
		['foreign DATA service', (graph) => {
			graph.generated.options.bindings['DATA'] = new ServiceReference('other-trusted', 'Data')
		}, 'Data entrypoint'],
		['generated secret variable', (graph) => {
			graph.generated.options.vars = { API_TOKEN: 'secret' }
		}, 'may not declare variables'],
		['generated public assets', (graph) => {
			graph.generated.options.assets = { directory: 'public', binding: 'ASSETS' }
		}, 'may not declare variables'],
		['generated cron', (graph) => {
			graph.generated.options.triggers = { crons: ['* * * * *'] }
		}, 'may not declare variables'],
		['generated public route', (graph) => {
			graph.generated.options.routes = ['stage.example.com/*']
		}, 'must disable'],
		['generated workers.dev', (graph) => {
			graph.generated.options.workers_dev = true
		}, 'must disable'],
		['generated preview URL', (graph) => {
			graph.generated.options.preview_urls = true
		}, 'must disable'],
		['unset generated preview URL', (graph) => {
			delete graph.generated.options.preview_urls
		}, 'must disable'],
		['trusted public route', (graph) => {
			graph.trusted.options.routes = ['stage.example.com/*']
		}, 'must disable'],
		['trusted workers.dev', (graph) => {
			graph.trusted.options.workers_dev = true
		}, 'must disable'],
		['trusted preview URL', (graph) => {
			graph.trusted.options.preview_urls = true
		}, 'must disable'],
		['proxy foreign route', (graph) => {
			graph.proxy.options.routes = ['other.example.com/*']
		}, 'not this environment'],
		['raw services', (graph) => {
			Object.assign(graph.generated.options, { services: [{ binding: 'ADMIN', service: 'stage-admin' }] })
		}, 'may not configure'],
		['custom native binding override', (graph) => {
			Object.assign(graph.generated.options.bindings['DATA'], { configureBinding: () => ({}) })
		}, 'native Oblaka'],
		['nonenumerable native binding override', (graph) => {
			Object.defineProperty(graph.generated.options.bindings['DATA'], 'configureBinding', { value: () => ({}) })
		}, 'native Oblaka'],
		['unknown trusted resource', (graph) => {
			graph.trusted.options.bindings['OTHER'] = { configureBinding: () => ({}) }
		}, 'may bind only'],
		['foreign D1', (graph) => {
			graph.trusted.options.bindings['DB'] = new D1Database({ name: 'other-data' })
		}, 'app prefix'],
		['platform D1 adoption', (graph) => {
			graph.trusted.options.bindings['DB'] = new D1Database({ name: 'demo-vozka' })
		}, 'platform resource'],
		['foreign proxy name', (graph) => {
			graph.proxy.options.name = 'other-proxy'
		}, 'app prefix'],
		['duplicate Worker names', (graph) => {
			graph.proxy.options.name = roles.trusted
		}, 'must be distinct'],
		['normalized duplicate dirs', (graph) => {
			graph.generated.options.dir = 'runtime/trusted/./'
		}, 'directories must be distinct'],
		['escaping main', (graph) => {
			graph.generated.options.main = '../entry.ts'
		}, 'contained relative path'],
		['absolute dir', (graph) => {
			graph.trusted.options.dir = '/repo/trusted'
		}, 'contained relative path'],
		['escaping migrations', (graph) => {
			graph.trusted.options.bindings['DB'] = new D1Database({ name: 'demo-data', migrationsDir: '../migrations' })
		}, 'contained relative path'],
		['deployment credential variable', (graph) => {
			graph.trusted.options.vars = { CLOUDFLARE_API_TOKEN: 'secret' }
		}, 'deployment credentials'],
		['trusted foreign IAM', (graph) => {
			graph.trusted.options.bindings['IAM'] = new ServiceReference('demo-admin')
		}, 'platform IAM'],
		['proxy extra binding', (graph) => {
			graph.proxy.options.bindings['GENERATED'] = graph.generated
		}, 'repeated Worker'],
		['APP self-cycle', (graph) => {
			graph.proxy.options.bindings['APP'] = graph.proxy
		}, 'cycle'],
		['companion cycle', (graph) => {
			graph.generated.options.bindings['LOOP'] = graph.generated
		}, 'cycle'],
	]
	for (const [label, mutate, error] of rejected) {
		test(`rejects ${label}`, () => {
			const graph = fixture()
			mutate(graph)
			expect(() => validate(graph)).toThrow(error)
		})
	}

	test('role metadata cannot select another graph worker or a foreign app scope', () => {
		const graph = fixture()
		expect(() => assertAuthoredGraph(graph.proxy, { ...limits, runtimeRoles: { ...roles, trusted: 'other-trusted' } })).toThrow('topology')
		expect(() => assertAuthoredGraph(graph.proxy, { ...limits, appId: 'other' })).toThrow('app prefix')
		expect(() => assertAuthoredGraph(graph.proxy, { ...limits, stateNamespace: 'other-state' })).toThrow('state namespace')
		expect(() => assertAuthoredGraph(graph.proxy, { ...limits, env: 'stage/other' })).toThrow('valid environment')
	})

	test('platform deployment policy cannot relax runtime role restrictions', () => {
		const graph = fixture()
		Object.assign(graph.generated.options, { services: [{ binding: 'ADMIN', service: 'stage-vozka' }] })
		expect(() => assertAuthoredGraph(graph.proxy, { ...limits, platformResources: 'allow' })).toThrow('may not configure')
	})

	test('managed values and secret recipients are trusted-only without mutating the authored graph', () => {
		const graph = fixture()
		validate(graph)
		const config = defineApp({ ...graph.config, pipeline: { secrets: ['TRUSTED_KEY'] } })
		const configured = withManagedEnvironment(config, graph.proxy, {
			managedEnvironment: { FABRIKA_IAM_ISSUER: 'https://iam.example.com', FABRIKA_RELEASE: 'r1' },
			vars: {},
			secrets: { TRUSTED_KEY: 'trusted-secret' },
		})
		const target = credentialWorker(config, configured)
		expect(target.options.name).toBe(roles.trusted)
		expect(target.options.dir).toBe('runtime/trusted')
		expect(target.options.vars).toEqual({ FABRIKA_IAM_ISSUER: 'https://iam.example.com', FABRIKA_RELEASE: 'r1' })
		expect(graph.trusted.options.vars).toBeUndefined()
		expect(graph.generated.options.vars).toBeUndefined()
		expect(target.options.bindings['GENERATED']).toBe(graph.generated)
		assertAuthoredGraph(configured, limits)
	})

	test('rejects credential, binding, managed-variable and secret collisions', () => {
		const graph = fixture()
		for (
			const name of [
				'DATA',
				'DB',
				'IAM',
				'IAM_DATA_AUTHORITY',
				'GENERATED',
				'APP',
				'CLOUDFLARE_API_TOKEN',
				'CLOUDFLARE_ACCOUNT_ID',
				'FABRIKA_RUNNER_KEY',
			]
		) {
			expect(() => withManagedEnvironment(graph.config, graph.proxy, { managedEnvironment: { [name]: 'value' }, vars: {}, secrets: {} }))
				.toThrow('may not shadow')
			const config = defineApp({ ...graph.config, pipeline: { secrets: [name] } })
			expect(() => withManagedEnvironment(config, graph.proxy, { managedEnvironment: {}, vars: {}, secrets: { [name]: 'secret' } }))
				.toThrow('may not shadow')
		}
		for (const pipeline of [{ vars: ['FABRIKA_RELEASE'] }, { secrets: ['FABRIKA_RELEASE'] }]) {
			const config = defineApp({ ...graph.config, pipeline })
			expect(() => withManagedEnvironment(config, graph.proxy, { managedEnvironment: { FABRIKA_RELEASE: 'r1' }, vars: {}, secrets: {} }))
				.toThrow()
		}
		graph.trusted.options.vars = { FABRIKA_RELEASE: 'authored' }
		expect(() => withManagedEnvironment(graph.config, graph.proxy, { managedEnvironment: { FABRIKA_RELEASE: 'r1' }, vars: {}, secrets: {} }))
			.toThrow('managed by Fabrika')
	})

	test('legacy configuration keeps the deepest APP credential target', () => {
		const app = new Worker({ dir: 'app', name: 'demo', compatibility_flags: [], bindings: {} })
		const proxy = new Worker({ dir: '.', name: 'demo-proxy', compatibility_flags: [], bindings: { APP: app } })
		const config = defineApp({ id: 'demo', resources: () => proxy })
		const configured = withManagedEnvironment(config, proxy, { managedEnvironment: { FABRIKA_RELEASE: 'r1' }, vars: {}, secrets: {} })
		expect(credentialWorker(config, configured).options.dir).toBe('app')
		expect(credentialWorker(config, configured).options.vars).toEqual({ FABRIKA_RELEASE: 'r1' })
	})

	test('cannot construct an unsafe legacy deployment plan for a role graph', () => {
		const graph = fixture()
		expect(() => buildPlan(graph.config, { appId: 'demo', env: 'stage' }, graph.proxy)).toThrow('trusted runtime rollout unavailable')
	})

	test('blocks role-mode execution before build, provisioning, migration or route activation', async () => {
		const graph = fixture()
		const config = defineApp({ ...graph.config, pipeline: { build: 'must-not-run', secrets: ['TRUSTED_KEY'] } })
		const commands: CommandSpec[] = []
		const provisions: ProvisionInput[] = []
		const collaborators: CloudflareCollaborators = {
			loadConfig: async () => ({ config, cwd: '/repo' }),
			runCommand: async (command) => {
				commands.push(command)
				return { exitCode: 0, stdout: '', stderr: '' }
			},
			provision: async (input) => {
				provisions.push(input)
				return { wranglerConfigs: [], wranglerConfig: {} }
			},
			writeOutcome: async () => {
				throw new Error('must-not-reconcile')
			},
		}
		const provider = createCloudflareProvider(collaborators)
		const open = (dryRun: boolean) => {
			return provider.runtime.open({
				appId: 'demo',
				env: 'stage',
				domain: 'stage.example.com',
				cwd: '/repo',
				target: provider.encodeTarget({ accountId: 'unused', apiToken: 'unused', stateNamespace: 'demo-state' }),
				artifact: provider.encodeArtifact(cloudflareArtifact()),
				managedEnvironment: { FABRIKA_RELEASE: 'r1' },
				vars: {},
				secrets: { TRUSTED_KEY: 'secret' },
				dryRun,
				signal: new AbortController().signal,
				events: { log: () => {}, externalId: async () => {}, checkpoint: async () => {} },
			})
		}
		for (const dryRun of [false, true]) await expect(open(dryRun)).rejects.toThrow('trusted runtime rollout unavailable')
		graph.proxy.options.bindings['APP'] = graph.proxy
		await expect(open(false)).rejects.toThrow('cycle')
		expect(commands).toEqual([])
		expect(provisions).toEqual([])
	})
})
