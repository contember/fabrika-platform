import { readAppAgentSkill } from '@fabrika/app/agent-skill'
import { CONTROL_ACTIONS, CONTROL_APP_ID, CONTROL_SCOPES } from '@fabrika/control-contract'
import { OPERATIONS_ACTIONS } from '@fabrika/operations-contract/access'
import {
	type CloudflareAppConfig,
	createCloudflareDeployer,
	D1Database,
	defaultCloudflareCollaborators,
	EmailService,
	generateWranglerConfigs,
	NO_IMPORTABLE_ENV_FLAG,
	NO_PROCESS_ENV_FLAG,
	proxyManifestJson,
	Queue,
	R2Bucket,
	type ResourceContext,
	ServiceReference,
	Worker,
} from '@fabrika/provider-cloudflare'
import { parseProxyManifestJson } from '@fabrika/proxy-core/manifest'
import { beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
	buildControlWorker as BuildControlWorker,
	controlEmailSecrets as ControlEmailSecrets,
	controlEmailVars as ControlEmailVars,
	controlPipelineSecrets as ControlPipelineSecrets,
} from '../../fabrika.config'
import { CONTROL_MCP_SCOPE, controlServiceContract, controlServiceDigest } from '../../fabrika.service'
import { APP_AGENT_SKILL_DEFINE, parseAppAgentSkill } from '../mcp/app-rules'

// fabrika's OWN deploy surface (packages/control/fabrika.config.ts). These
// tests prove: defineApp accepts fabrika's config, the resource graph materializes with fabrika's full
// binding set, the Access carve-out is PUBLIC for ONLY the webhook route, and the authz schema's
// actions/scopes match `@fabrika/control-contract` exactly (no drift between declaration and enforcement).

// fabrika.config materializes its resource graph from FABRIKA_CONTROL_DOMAIN. Set a real
// unset — it must NOT throw, since the local-dev oblaka shim imports it without a domain). Set a real
// domain here so the destination assertions below are deterministic, then load the module.
let config: CloudflareAppConfig
let buildControlWorker: typeof BuildControlWorker
let controlEmailVars: typeof ControlEmailVars
let controlEmailSecrets: typeof ControlEmailSecrets
let controlPipelineSecrets: typeof ControlPipelineSecrets

beforeAll(async () => {
	process.env['FABRIKA_CONTROL_DOMAIN'] = 'control.test.example.com'
	const mod = await import('../../fabrika.config')
	config = mod.default
	buildControlWorker = mod.buildControlWorker
	controlEmailVars = mod.controlEmailVars
	controlEmailSecrets = mod.controlEmailSecrets
	controlPipelineSecrets = mod.controlPipelineSecrets
})

/** Run `body` with `values` in process.env, then put back what was there before, set or not. */
function withEnvironment<T>(values: Readonly<Record<string, string>>, body: () => T): T {
	const before = Object.keys(values).map((name): [string, string | undefined] => [name, process.env[name]])
	Object.assign(process.env, values)
	try {
		return body()
	} finally {
		for (const [name, value] of before) {
			if (value === undefined) delete process.env[name]
			else process.env[name] = value
		}
	}
}

const ISSUER = 'https://iam.test.example.com'

/** A deployed stage's resource graph: its workflow always names IAM's issuer, the console's authorization server. */
function deployed(ctx: ResourceContext): Worker {
	return withEnvironment({ FABRIKA_IAM_ISSUER: ISSUER }, () => config.resources(ctx))
}

/** Resolve a Worker binding by name (oblaka exposes the materialized graph on `worker.options`). */
function binding(worker: Worker, name: string): unknown {
	return worker.options.bindings?.[name]
}

function application(worker: Worker): Worker {
	const value = binding(worker, 'APP')
	if (!(value instanceof Worker)) throw new Error('expected proxy APP Worker binding')
	return value
}

describe('defineApp(control config)', () => {
	test('exports a valid AppConfig with id `vozka` and a resources builder', () => {
		expect(config.id).toBe(CONTROL_APP_ID)
		expect(config.id).toBe('vozka')
		expect(typeof config.resources).toBe('function')
	})

	test('the resource graph puts a public proxy in front of the full control app Worker', () => {
		const worker: Worker = deployed({ env: 'stage', domain: 'control.test.example.com' })
		expect(worker.options.name).toBe('vozka-proxy')
		expect(worker.options.main).toBe('./proxy-worker.ts')
		expect(worker.options.routes).toEqual([{ pattern: 'control.test.example.com', custom_domain: true }])
		expect(binding(worker, 'IAM')).toBeInstanceOf(ServiceReference)
		const app = application(worker)
		expect(app.options.name).toBe('vozka')
		expect(app.options.main).toBe('./src/index.ts')
		expect(app.options.routes).toEqual([])
		expect(app.options.workers_dev).toBe(false)

		// The deploy executor is a SEPARATE Worker (the runner): fabrika binds it as a SERVICE, not a
		// Container — so a deploy of fabrika never resets the container running it. No Container here anymore.
		expect(binding(app, 'RUNNER_SVC')).toBeInstanceOf(ServiceReference)
		expect(binding(app, 'RUNNER')).toBeUndefined()
		expect(binding(app, 'RUN_LOGS')).toBeInstanceOf(R2Bucket)
		expect(binding(app, 'DB')).toBeInstanceOf(D1Database)
		expect(binding(app, 'DEPLOY_QUEUE')).toBeInstanceOf(Queue)
		// The mail relay: its dispatch queue and the bucket its message content lives in, both new resources under `fabrika-`.
		const mailQueue = binding(app, 'MAIL_QUEUE')
		const mailContent = binding(app, 'MAIL_CONTENT')
		if (!(mailQueue instanceof Queue) || !(mailContent instanceof R2Bucket)) throw new Error('the mail relay bindings are missing')
		expect(mailQueue.options.name).toBe('fabrika-mail')
		expect(mailContent.options.name).toBe('fabrika-mail-content')
		// Off-local stages bind the IAM ServiceReference.
		expect(binding(app, 'IAM')).toBeInstanceOf(ServiceReference)
		expect(binding(app, 'OPERATIONS')).toBeInstanceOf(ServiceReference)
	})

	test('DB declares migrations (drives a migrate step) and the assets SPA is the dashboard dist', () => {
		const worker = application(config.resources({ env: 'stage' }))
		const db = binding(worker, 'DB')
		expect(db).toBeInstanceOf(D1Database)
		if (db instanceof D1Database) {
			expect(db.options.migrationsDir).toBe('./migrations')
			expect(db.options.name).toBe('vozka')
		}
		expect(worker.options.assets?.binding).toBe('ASSETS')
		expect(worker.options.assets?.directory).toBe('../dashboard/dist')
		// Workers Assets must not answer a path it has no file for: its SPA fallback would win over the service table
		// (`/builder/connect` did), and give a missing file under `/assets/` the HTML with a year of caching.
		expect(worker.options.assets?.not_found_handling).toBe('none')
		expect(worker.options.assets?.run_worker_first).toEqual(['/'])
		for (const mcp of [false, true]) {
			for (const endpoint of controlServiceContract({ mcp, cli: mcp }).endpoints) expect(endpoint.path.startsWith('/assets/')).toBe(false)
		}
	})

	test('IAM is bound locally too, with a resolvable issuer — the app has no local mode to fall back on', () => {
		const proxy = buildControlWorker({ env: 'local' })
		expect(binding(proxy, 'IAM')).toBeInstanceOf(ServiceReference)
		const worker = application(proxy)
		expect(binding(worker, 'IAM')).toBeInstanceOf(ServiceReference)
		expect(worker.options.vars?.['FABRIKA_IAM_ISSUER']).toBe('http://localhost:18191')
		// Operations and the runner Worker stay off-local (no container deploys in dev).
		expect(binding(worker, 'OPERATIONS')).toBeUndefined()
		expect(binding(worker, 'RUNNER_SVC')).toBeUndefined()
	})

	/** The remote name a service binding resolves to in `env`, as oblaka writes it into the generated config. */
	const remoteService = (value: unknown, env: string): unknown => {
		if (!(value instanceof ServiceReference)) throw new Error('expected a ServiceReference')
		return value.configureBinding({ config: {}, binding: 'X', env }).services?.[0]?.service
	}

	/** The `name` option of a resource binding. */
	const nameOf = (value: unknown): unknown => {
		if (!(value instanceof D1Database || value instanceof R2Bucket || value instanceof Queue)) throw new Error('expected a resource')
		return value.options.name
	}

	test.each([
		['', 'vozka-proxy', 'vozka', 'vozka-run-logs', 'vozka-deploy', 'fabrika-mail', 'propustka-worker', 'operations', 'vozka-runner'],
		['legacy', 'vozka-proxy', 'vozka', 'vozka-run-logs', 'vozka-deploy', 'fabrika-mail', 'propustka-worker', 'operations', 'vozka-runner'],
		[
			'fabrika',
			'fabrika-control-proxy',
			'fabrika-control',
			'fabrika-run-logs',
			'fabrika-deploy',
			'fabrika-control-mail',
			'fabrika-iam',
			'fabrika-operations',
			'fabrika-runner',
		],
	])(
		'FABRIKA_CLOUDFLARE_NAMES=%p names every resource of the installation',
		(scheme, proxyName, controlName, logs, queue, mail, iam, operations, runner) => {
			withEnvironment({ FABRIKA_CLOUDFLARE_NAMES: scheme }, () => {
				const proxy = deployed({ env: 'prod', domain: 'control.test.example.com' })
				expect(proxy.options.name).toBe(proxyName)
				expect(remoteService(binding(proxy, 'IAM'), 'prod')).toBe(`prod-${iam}`)
				const app = application(proxy)
				expect(app.options.name).toBe(controlName)
				expect(nameOf(binding(app, 'DB'))).toBe(controlName)
				expect(nameOf(binding(app, 'RUN_LOGS'))).toBe(logs)
				expect(nameOf(binding(app, 'DEPLOY_QUEUE'))).toBe(queue)
				expect(nameOf(binding(app, 'MAIL_QUEUE'))).toBe(mail)
				expect(nameOf(binding(app, 'MAIL_CONTENT'))).toBe(`${mail}-content`)
				expect(remoteService(binding(app, 'IAM'), 'prod')).toBe(`prod-${iam}`)
				expect(remoteService(binding(app, 'OPERATIONS'), 'prod')).toBe(`prod-${operations}`)
				expect(remoteService(binding(app, 'RUNNER_SVC'), 'prod')).toBe(`prod-${runner}`)
				// What every application deploy binds: IAM's exact remote name, not one the application's env would prefix.
				expect(app.options.vars?.['FABRIKA_IAM_SERVICE']).toBe(`prod-${iam}`)
			})
		},
	)

	test('the Worker keeps `process.env` and the importable `env` empty, in the built config and in the committed wrangler.jsonc', () => {
		const committed = readFileSync(join(import.meta.dir, '..', '..', 'wrangler.jsonc'), 'utf8').match(/"compatibility_flags":\s*\[([^\]]*)\]/)
		for (const flag of [NO_PROCESS_ENV_FLAG, NO_IMPORTABLE_ENV_FLAG]) {
			expect(application(buildControlWorker({ env: 'stage' })).options.compatibility_flags).toContain(flag)
			expect(committed?.[1]).toContain(`"${flag}"`)
		}
	})

	test("hands the installation's trace sampling rate to application deploys, and refuses a malformed one", () => {
		const rate = () => application(buildControlWorker({ env: 'prod' })).options.vars?.['FABRIKA_CLOUDFLARE_TRACE_SAMPLING']
		expect(rate()).toBeUndefined()
		withEnvironment({ FABRIKA_CLOUDFLARE_TRACE_SAMPLING: '0.10' }, () => {
			expect(rate()).toBe('0.1')
			expect(application(buildControlWorker({ env: 'local' })).options.vars?.['FABRIKA_CLOUDFLARE_TRACE_SAMPLING']).toBeUndefined()
		})
		withEnvironment({ FABRIKA_CLOUDFLARE_TRACE_SAMPLING: 'on' }, () => {
			expect(rate).toThrow('FABRIKA_CLOUDFLARE_TRACE_SAMPLING must be a decimal from 0 to 1')
		})
	})

	test('traces its own Worker and its proxy at the installation sampling rate, and neither unset or locally', () => {
		const traces = (env: string) => {
			const proxy = buildControlWorker({ env })
			return [proxy.options.observability?.traces, application(proxy).options.observability?.traces]
		}
		expect(traces('prod')).toEqual([undefined, undefined])
		withEnvironment({ FABRIKA_CLOUDFLARE_TRACE_SAMPLING: '0.2' }, () => {
			const traced = { enabled: true, head_sampling_rate: 0.2 }
			expect(traces('prod')).toEqual([traced, traced])
			expect(traces('local')).toEqual([undefined, undefined])
		})
		withEnvironment({ FABRIKA_CLOUDFLARE_TRACE_SAMPLING: '20%' }, () => {
			expect(() => traces('prod')).toThrow('FABRIKA_CLOUDFLARE_TRACE_SAMPLING must be a decimal from 0 to 1')
		})
	})

	test("hands the installation's location hint to application deploys, and refuses an unknown one", () => {
		const hint = () => application(buildControlWorker({ env: 'prod' })).options.vars?.['FABRIKA_CLOUDFLARE_LOCATION_HINT']
		expect(hint()).toBeUndefined()
		withEnvironment({ FABRIKA_CLOUDFLARE_LOCATION_HINT: ' eeur ' }, () => {
			expect(hint()).toBe('eeur')
			expect(application(buildControlWorker({ env: 'local' })).options.vars?.['FABRIKA_CLOUDFLARE_LOCATION_HINT']).toBeUndefined()
		})
		withEnvironment({ FABRIKA_CLOUDFLARE_LOCATION_HINT: 'europe' }, () => {
			expect(hint).toThrow('FABRIKA_CLOUDFLARE_LOCATION_HINT must be one of')
		})
	})

	test("hands the installation's file retention to application deploys, the 60-day default when unset, and refuses one below 30 days", () => {
		const retention = (env: 'prod' | 'local' = 'prod') =>
			application(buildControlWorker({ env })).options.vars?.['FABRIKA_CLOUDFLARE_FILE_RETENTION_DAYS']
		expect(retention()).toBe('60')
		expect(retention('local')).toBeUndefined()
		withEnvironment({ FABRIKA_CLOUDFLARE_FILE_RETENTION_DAYS: ' 90 ' }, () => {
			expect(retention()).toBe('90')
		})
		withEnvironment({ FABRIKA_CLOUDFLARE_FILE_RETENTION_DAYS: '29' }, () => {
			expect(retention).toThrow('FABRIKA_CLOUDFLARE_FILE_RETENTION_DAYS must be a whole number of days from 30 to 365')
		})
	})

	test('a local Worker names no IAM service for application deploys', () => {
		expect(application(buildControlWorker({ env: 'local' })).options.vars?.['FABRIKA_IAM_SERVICE']).toBeUndefined()
	})

	test('an unknown name scheme refuses the deploy instead of guessing one', () => {
		withEnvironment({ FABRIKA_CLOUDFLARE_NAMES: 'fabirka' }, () => {
			expect(() => config.resources({ env: 'prod' })).toThrow('FABRIKA_CLOUDFLARE_NAMES must be `fabrika` or `legacy`, not `fabirka`')
		})
	})

	test("a deployed console publishes the command-line client's table and resources, and its Worker serves the same table", () => {
		const proxy = deployed({ env: 'prod', domain: 'control.test.example.com' })
		const manifest = parseProxyManifestJson(proxyManifestJson(proxy) ?? '')
		const entry = manifest?.apps[0]
		if (entry === undefined || !('installation' in entry)) throw new Error('expected the console installation entry')
		expect(entry.endpoints.filter((row) => row.oauth !== null).map((row) => row.id)).toEqual(['rpc', 'operations-rpc'])
		expect(entry.oauthResources).toEqual([
			{
				resource: 'https://control.test.example.com/api/rpc',
				resourceMetadata: 'https://control.test.example.com/.well-known/oauth-protected-resource/api/rpc',
				authorizationServers: [ISSUER],
				scopesSupported: ['read', 'deploy', 'operate', 'data', 'request', 'create'],
			},
			{
				resource: 'https://control.test.example.com/operations/api/rpc',
				resourceMetadata: 'https://control.test.example.com/.well-known/oauth-protected-resource/operations/api/rpc',
				authorizationServers: [ISSUER],
				scopesSupported: ['read', 'deploy', 'operate'],
			},
		])
		expect(application(proxy).options.vars?.['FABRIKA_SERVICE_TABLE_DIGEST']).toBe(controlServiceDigest({ mcp: false, cli: true }))

		const local = buildControlWorker({ env: 'local' })
		const localEntry = parseProxyManifestJson(proxyManifestJson(local) ?? '')?.apps[0]
		if (localEntry === undefined || !('installation' in localEntry)) throw new Error('expected the console installation entry')
		expect(localEntry.oauthResources).toBeUndefined()
		expect(localEntry.endpoints.some((row) => row.oauth !== null)).toBe(false)
		expect(application(local).options.vars?.['FABRIKA_SERVICE_TABLE_DIGEST']).toBe(controlServiceDigest({ mcp: false, cli: false }))
	})

	test('with MCP authoring on, the console publishes the MCP table and resource, and its Worker serves that table over the embedded skill', () => {
		const proxy = withEnvironment(
			{ FABRIKA_IAM_ISSUER: ISSUER, FABRIKA_PLATFORM_MCP_AUTHORING: 'on' },
			() => buildControlWorker({ env: 'prod', domain: 'control.test.example.com' }),
		)
		const entry = parseProxyManifestJson(proxyManifestJson(proxy) ?? '')?.apps[0]
		if (entry === undefined || !('installation' in entry)) throw new Error('expected the console installation entry')
		const mcp = entry.endpoints.find((row) => row.id === 'mcp')
		expect(mcp?.oauth).toEqual({ scopes: [CONTROL_MCP_SCOPE] })
		expect(entry.oauthResources?.map((resource) => resource.resource)).toEqual([
			'https://control.test.example.com/api/rpc',
			'https://control.test.example.com/operations/api/rpc',
			'https://control.test.example.com/mcp',
		])
		expect(entry.oauthResources?.at(-1)).toEqual({
			resource: 'https://control.test.example.com/mcp',
			resourceMetadata: 'https://control.test.example.com/.well-known/oauth-protected-resource/mcp',
			authorizationServers: [ISSUER],
			scopesSupported: [CONTROL_MCP_SCOPE],
		})
		const app = application(proxy)
		expect(app.options.vars?.['FABRIKA_SERVICE_TABLE_DIGEST']).toBe(controlServiceDigest({ mcp: true, cli: true }))
		const embedded = app.options.define?.[APP_AGENT_SKILL_DEFINE]
		if (embedded === undefined) throw new Error('expected the embedded skill')
		const skill = parseAppAgentSkill(JSON.parse(embedded))
		expect(skill.version).toBe(readAppAgentSkill().version)
		expect(skill.references.map((reference) => reference.topic)).toEqual(readAppAgentSkill().references.map((reference) => reference.topic))
		expect(readFileSync(join(import.meta.dir, '..', 'index.ts'), 'utf8')).toContain(`declare const ${APP_AGENT_SKILL_DEFINE}: string`)
	})

	test("the installation's data jurisdiction is baked into the bundle, beside the skill, and Control's own graph is held to it", async () => {
		const directory = mkdtempSync(join(tmpdir(), 'fabrika-control-jurisdiction-'))
		const file = join(directory, 'data-jurisdiction.json')
		writeFileSync(file, '{"jurisdiction":"eu"}')
		const named = { FABRIKA_IAM_ISSUER: ISSUER, FABRIKA_DATA_JURISDICTION_FILE: file }
		const build = (env: string, more: Record<string, string> = {}) =>
			application(withEnvironment({ ...named, ...more }, () => buildControlWorker({ env, domain: 'control.test.example.com' })))
		try {
			const baked = build('prod').options.define?.['__FABRIKA_DATA_JURISDICTION__']
			expect(JSON.parse(JSON.parse(baked ?? 'null'))).toEqual({ jurisdiction: 'eu', exceptions: [] })
			expect(readFileSync(join(import.meta.dir, '..', 'platform-cf.ts'), 'utf8')).toContain('declare const __FABRIKA_DATA_JURISDICTION__: string')
			expect(Object.keys(build('prod', { FABRIKA_PLATFORM_MCP_AUTHORING: 'on' }).options.define ?? {}).sort()).toEqual([
				APP_AGENT_SKILL_DEFINE,
				'__FABRIKA_DATA_JURISDICTION__',
			])
			expect(build('local').options.define).toBeUndefined()

			const generated: string[] = []
			const proxy = withEnvironment(named, () => buildControlWorker({ env: 'prod', domain: 'control.test.example.com' }))
			const result = await createCloudflareDeployer({
				accountId: 'acc',
				apiToken: 'token',
				platformResources: 'allow',
				dataJurisdiction: { jurisdiction: 'eu', exceptions: [] },
				collaborators: {
					...defaultCloudflareCollaborators,
					loadConfig: () => Promise.resolve({ config: { ...config, resources: () => proxy }, cwd: directory }),
					provision: async (input) => {
						if (input.definition === undefined) throw new Error('nothing to provision')
						const { configs, resources } = await generateWranglerConfigs(input.definition, input.env)
						generated.push(...resources.flatMap(({ kind, jurisdiction }) => kind === 'worker' ? [] : [`${kind}:${jurisdiction}`]))
						return { wranglerConfigs: [...configs], wranglerConfig: configs[0]?.config ?? {} }
					},
				},
			})({
				appId: config.id,
				env: 'prod',
				domain: 'control.test.example.com',
				cwd: directory,
				configPath: 'fabrika.config.ts',
				secrets: Object.fromEntries((config.pipeline?.secrets ?? []).map((name) => [name, 'dummy'])),
				vars: {},
				managedEnvironment: {},
				dryRun: true,
				signal: new AbortController().signal,
				log: () => {},
			})
			expect(result.steps.filter((step) => step.status === 'failed')).toEqual([])
			expect(generated.sort()).toEqual(['d1_database:eu', 'queue:eu', 'queue:eu', 'r2_bucket:eu', 'r2_bucket:eu'])
		} finally {
			rmSync(directory, { recursive: true, force: true })
		}
	})

	test('MCP authoring is off unset and off, and locally whatever the switch says; on without a console domain refuses', () => {
		for (const authoring of ['', 'off']) {
			const proxy = withEnvironment(
				{ FABRIKA_IAM_ISSUER: ISSUER, FABRIKA_PLATFORM_MCP_AUTHORING: authoring },
				() => buildControlWorker({ env: 'prod', domain: 'control.test.example.com' }),
			)
			expect(application(proxy).options.vars?.['FABRIKA_SERVICE_TABLE_DIGEST']).toBe(controlServiceDigest({ mcp: false, cli: true }))
			expect(application(proxy).options.define).toBeUndefined()
		}
		const local = application(withEnvironment({ FABRIKA_PLATFORM_MCP_AUTHORING: 'on' }, () => buildControlWorker({ env: 'local' })))
		expect(local.options.vars?.['FABRIKA_SERVICE_TABLE_DIGEST']).toBe(controlServiceDigest({ mcp: false, cli: false }))
		expect(local.options.define).toBeUndefined()
		withEnvironment({ FABRIKA_IAM_ISSUER: ISSUER, FABRIKA_PLATFORM_MCP_AUTHORING: 'on' }, () => {
			expect(() => buildControlWorker({ env: 'prod' })).toThrow("FABRIKA_PLATFORM_MCP_AUTHORING=on needs the console's domain")
		})
		withEnvironment({ FABRIKA_IAM_ISSUER: ISSUER, FABRIKA_PLATFORM_MCP_AUTHORING: 'yes' }, () => {
			expect(() => buildControlWorker({ env: 'prod', domain: 'control.test.example.com' })).toThrow('must be on or off')
		})
	})

	test('a deployed console without an https IAM issuer refuses the deploy', () => {
		withEnvironment({ FABRIKA_IAM_ISSUER: 'http://iam.test.example.com' }, () => {
			expect(() => config.resources({ env: 'prod', domain: 'control.test.example.com' })).toThrow('FABRIKA_IAM_ISSUER must be the https origin of IAM')
		})
	})

	test('domain from ctx flows into the FABRIKA_CONTROL_DOMAIN var', () => {
		const worker = application(deployed({ env: 'stage', domain: 'control.test.example.com' }))
		expect(worker.options.vars?.['FABRIKA_CONTROL_DOMAIN']).toBe('control.test.example.com')
		expect(worker.options.vars?.['ENVIRONMENT']).toBe('stage')
	})

	test('the IAM issuer and the bootstrap-admin list ride as canonical vars', () => {
		process.env['FABRIKA_IAM_ISSUER'] = 'https://iam.example.test'
		process.env['FABRIKA_CONTROL_BOOTSTRAP_ADMINS'] = '["canonical@example.test"]'
		try {
			const worker = application(buildControlWorker({ env: 'stage' }))
			expect(worker.options.vars?.['FABRIKA_IAM_ISSUER']).toBe('https://iam.example.test')
			expect(worker.options.vars?.['FABRIKA_CONTROL_BOOTSTRAP_ADMINS']).toBe('["canonical@example.test"]')
		} finally {
			delete process.env['FABRIKA_IAM_ISSUER']
			delete process.env['FABRIKA_CONTROL_BOOTSTRAP_ADMINS']
		}
	})

	test('the public artifact origin is propagated only when configured', () => {
		delete process.env['OPERATIONS_ARTIFACT_ORIGIN']
		expect(application(buildControlWorker({ env: 'stage' })).options.vars?.['OPERATIONS_ARTIFACT_ORIGIN']).toBeUndefined()
		process.env['OPERATIONS_ARTIFACT_ORIGIN'] = 'https://errors.example.test'
		expect(application(buildControlWorker({ env: 'stage' })).options.vars?.['OPERATIONS_ARTIFACT_ORIGIN']).toBe('https://errors.example.test')
		delete process.env['OPERATIONS_ARTIFACT_ORIGIN']
	})
})

describe("the installation's mail transport", () => {
	const resend = {
		FABRIKA_EMAIL_PROVIDER: 'resend',
		FABRIKA_EMAIL_FROM: 'Fabrika <mail@example.test>',
		FABRIKA_EMAIL_RESEND_API_KEY: 're_private-key',
	}
	const ahasend = {
		FABRIKA_EMAIL_PROVIDER: 'ahasend',
		FABRIKA_EMAIL_FROM: 'mail@example.test',
		FABRIKA_EMAIL_FROM_NAME: 'Fabrika',
		FABRIKA_EMAIL_AHASEND_API_KEY: 'aha_private-key',
		FABRIKA_EMAIL_AHASEND_ACCOUNT_ID: 'account-1',
		// Another provider's leftover: never read, never written.
		FABRIKA_EMAIL_RESEND_API_KEY: 're_stale-key',
	}

	test('the sender and the non-secret variables ride as vars; the credentials are Worker secrets only', () => {
		expect(controlEmailVars(false, resend)).toEqual({ FABRIKA_EMAIL_PROVIDER: 'resend', FABRIKA_EMAIL_FROM: 'Fabrika <mail@example.test>' })
		expect(controlEmailSecrets(resend)).toEqual(['FABRIKA_EMAIL_RESEND_API_KEY'])
		expect(controlEmailVars(false, ahasend)).toEqual({
			FABRIKA_EMAIL_PROVIDER: 'ahasend',
			FABRIKA_EMAIL_FROM: 'mail@example.test',
			FABRIKA_EMAIL_FROM_NAME: 'Fabrika',
			FABRIKA_EMAIL_AHASEND_ACCOUNT_ID: 'account-1',
		})
		expect(controlEmailSecrets(ahasend)).toEqual(['FABRIKA_EMAIL_AHASEND_API_KEY'])
	})

	test('no provider, or one passed empty by the workflow, is an explicit none with no secret', () => {
		for (const source of [{}, { FABRIKA_EMAIL_PROVIDER: 'none' }, { FABRIKA_EMAIL_PROVIDER: '', FABRIKA_EMAIL_RESEND_API_KEY: '' }]) {
			expect(controlEmailVars(false, source)).toEqual({ FABRIKA_EMAIL_PROVIDER: 'none' })
			expect(controlEmailSecrets(source)).toEqual([])
		}
	})

	test('a local Worker gets no transport, whatever the shell holds', () => {
		expect(controlEmailVars(true, resend)).toEqual({})
		// The local stack's capture provider is no built-in one; locally it is never checked.
		expect(controlEmailVars(true, { FABRIKA_EMAIL_PROVIDER: 'directory' })).toEqual({})
	})

	test('the pipeline secrets are read at import and never throw: an invalid set names no secret', () => {
		expect(controlEmailSecrets({ FABRIKA_EMAIL_PROVIDER: 'directory' })).toEqual([])
		expect(controlEmailSecrets({ FABRIKA_EMAIL_PROVIDER: 'resend' })).toEqual([])
		expect(controlEmailSecrets({ ...resend, FABRIKA_EMAIL_PROVIDER: 'smtp' })).toEqual([])
	})

	test("the deploy writes a valid provider's credential as a Worker secret, and no other", () => {
		const base = ['FABRIKA_CONTROL_VAULT_KEY', 'CLOUDFLARE_API_TOKEN', 'FABRIKA_IAM_PROVISIONING_KEY', 'FABRIKA_RUNNER_KEY', 'OPERATIONS_SYNC_KEY']
		expect(controlPipelineSecrets(resend)).toEqual([...base, 'FABRIKA_EMAIL_RESEND_API_KEY'])
		expect(controlPipelineSecrets(ahasend)).toEqual([...base, 'FABRIKA_EMAIL_AHASEND_API_KEY'])
		expect(controlPipelineSecrets({ FABRIKA_EMAIL_PROVIDER: 'none' })).toEqual(base)
		expect(controlPipelineSecrets({})).toEqual(base)
		// The exported config declares the list its import-time environment gives.
		expect(config.pipeline?.secrets).toEqual(controlPipelineSecrets(process.env))
	})

	test('an invalid set refuses the deploy when the resource graph is built, naming variables and never a value', () => {
		const { FABRIKA_EMAIL_RESEND_API_KEY: _key, ...noKey } = resend
		expect(() => controlEmailVars(false, noKey)).toThrow('FABRIKA_EMAIL_RESEND_API_KEY is missing')
		expect(() => controlEmailVars(false, { ...resend, FABRIKA_EMAIL_PROVIDER: 'smtp' })).toThrow('FABRIKA_EMAIL_PROVIDER must be none or one of')
		expect(() => controlEmailVars(false, { ...resend, FABRIKA_EMAIL_FROM: 'not an address' })).toThrow(/FABRIKA_EMAIL_FROM is invalid/)
		try {
			controlEmailVars(false, { ...resend, FABRIKA_EMAIL_FROM: 'not an address' })
		} catch (error) {
			expect(String(error)).not.toContain('re_private-key')
		}
	})

	test("the Worker's vars carry the transport the deploy environment holds", () => {
		withEnvironment(resend, () => {
			const vars = application(buildControlWorker({ env: 'stage' })).options.vars ?? {}
			expect(vars['FABRIKA_EMAIL_PROVIDER']).toBe('resend')
			expect(vars['FABRIKA_EMAIL_FROM']).toBe('Fabrika <mail@example.test>')
			expect(vars['FABRIKA_EMAIL_RESEND_API_KEY']).toBeUndefined()
			expect(application(buildControlWorker({ env: 'local' })).options.vars?.['FABRIKA_EMAIL_PROVIDER']).toBeUndefined()
		})
		withEnvironment({ FABRIKA_EMAIL_PROVIDER: 'none' }, () => {
			expect(application(buildControlWorker({ env: 'stage' })).options.vars?.['FABRIKA_EMAIL_PROVIDER']).toBe('none')
		})
	})

	test('cloudflare-binding declares the send_email binding for the sender alone, and hands no secret', () => {
		const viaBinding = { FABRIKA_EMAIL_PROVIDER: 'cloudflare-binding', FABRIKA_EMAIL_FROM: 'Fabrika <mail@example.test>' }
		withEnvironment(viaBinding, () => {
			const worker = application(buildControlWorker({ env: 'stage' }))
			expect(worker.options.vars).toMatchObject(viaBinding)
			const declared = binding(worker, 'FABRIKA_EMAIL')
			if (!(declared instanceof EmailService)) throw new Error('expected a send_email binding')
			expect(declared.configureBinding({ config: {}, binding: 'FABRIKA_EMAIL', env: 'stage' }).send_email).toEqual([
				{
					name: 'FABRIKA_EMAIL',
					destination_address: undefined,
					allowed_destination_addresses: undefined,
					allowed_sender_addresses: ['mail@example.test'],
					remote: undefined,
				},
			])
			expect(binding(application(buildControlWorker({ env: 'local' })), 'FABRIKA_EMAIL')).toBeUndefined()
		})
		expect(controlEmailSecrets(viaBinding)).toEqual([])
		withEnvironment(resend, () => {
			expect(binding(application(buildControlWorker({ env: 'stage' })), 'FABRIKA_EMAIL')).toBeUndefined()
		})
	})
})

// The proxy owns the public route and decides the endpoint table. The app keeps the IAM middleware as
// defence in depth for the shared Worker runtime.

describe('Schema actions/scopes match the contract (no drift)', () => {
	test('the schema action catalog is exactly the action constants', () => {
		const declared = (config.schema?.actions ?? []).map((a) => a.action).sort()
		const fromActions = [...Object.values(CONTROL_ACTIONS), ...Object.values(OPERATIONS_ACTIONS)].sort()
		expect(declared).toEqual(fromActions)
	})

	test('the scope dimensions are exactly the CONTROL_SCOPES constants', () => {
		const declared = (config.schema?.scopes ?? []).map((s) => s.type).sort()
		expect(declared).toEqual([CONTROL_SCOPES.APP, CONTROL_SCOPES.ENVIRONMENT].sort())
	})

	test('roles: operator → deploy.* + operations.*, admin → *', () => {
		expect(config.schema?.roles['operator']?.permissions).toEqual(['deploy.*', 'operations.*'])
		expect(config.schema?.roles['admin']?.permissions).toEqual(['*'])
	})

	test('only admin holds the approval actions: no role names access.* or either action', () => {
		for (const [name, role] of Object.entries(config.schema?.roles ?? {})) {
			if (name === 'admin') continue
			expect(role.permissions.filter((permission) => permission.startsWith('access.') || permission === '*')).toEqual([])
		}
	})

	test('every role permission is `*` or matches an action prefix in the catalog', () => {
		const actions = (config.schema?.actions ?? []).map((a) => a.action)
		for (const role of Object.values(config.schema?.roles ?? {})) {
			for (const permission of role.permissions) {
				if (permission === '*') {
					continue
				}
				if (permission.endsWith('.*')) {
					const prefix = permission.slice(0, -1) // keep the trailing dot, e.g. `deploy.`
					expect(actions.some((a) => a.startsWith(prefix))).toBe(true)
					continue
				}
				expect(actions).toContain(permission)
			}
		}
	})
})

describe('Pipeline', () => {
	test('workerDir is the worker package, build builds the dashboard, secrets are the runtime worker secrets', () => {
		expect(config.pipeline?.workerDir).toBe('.')
		expect(config.pipeline?.build).toContain('@fabrika/dashboard')
		expect(config.pipeline?.secrets?.slice(0, 5)).toEqual([
			'FABRIKA_CONTROL_VAULT_KEY',
			'CLOUDFLARE_API_TOKEN',
			'FABRIKA_IAM_PROVISIONING_KEY',
			'FABRIKA_RUNNER_KEY',
			'OPERATIONS_SYNC_KEY',
		])
	})
})
