import { D1Database, ServiceReference, Worker } from '@fabrika/provider-cloudflare'
import { expect, test } from 'bun:test'
import { buildControlApplicationWorker, buildControlWorker } from '../../fabrika.config'
import { type CloudflareDeliveryBindings, cloudflareDeliveryPorts } from '../cloudflare-delivery'
import { READ_ONLY_DELIVERY_COMPILATION, readOnlyDeliveryCompiler } from '../delivery-compilation'
import type { Env } from '../env'
import { createHarness, type Harness } from './helpers/harness'
import { testIamEnv, testResourceToken } from './helpers/tokens'

const resource = 'https://control.test/api/automation/rpc'
function env(h: Harness): Env {
	return {
		...testIamEnv,
		ENVIRONMENT: 'stage',
		FABRIKA_CONTROL_DOMAIN: 'https://control.test',
		FABRIKA_CONTROL_RESOURCE: resource,
		DB: h.d1,
		REPOSITORIES: h.repositories,
		ASSETS: { fetch: async () => new Response('not found', { status: 404 }) },
		RUN_LOGS: { put: async () => {}, get: async () => null, delete: async () => {} },
		DEPLOY_QUEUE: { send: async () => {} },
		WAIT_UNTIL: () => {},
		REPO_EVENTS: { verifyWebhook: async () => null, resolveInstallationId: async () => null },
	}
}

test('native composition binds a private compiler and validates authoritative revision evidence through that binding', async () => {
	const h = createHarness()
	try {
		const modelFiles = [
			{ path: '.fabrika/intent/brief.md', content: 'Application\n' },
			{ path: 'src/app.test.ts', content: 'export const test = 1\n' },
			{ path: 'src/app.ts', content: 'export default 1\n' },
			{ path: 'src/server.ts', content: 'export const server = 1\n' },
		]
		const plan = { summary: 'Application', decisions: ['Use native services'], acceptance: ['Responds to requests'] }
		const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify({ files: modelFiles, plan })))
		const digest = [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('')
		const evidence = {
			revision: { id: 'revision', digest, files: modelFiles, plan },
			modelPaths: modelFiles.map(file => file.path),
			compiledFiles: [{ path: 'fabrika.config.ts', content: 'export default {}' }],
		}
		const requests: Request[] = []
		let corrupt = false
		const ports = cloudflareDeliveryPorts({
			DELIVERY_COMPILER: {
				fetch: async request => {
					requests.push(request)
					return Response.json(corrupt ? { ...evidence, revision: { ...evidence.revision, plan: { ...plan, summary: 'Changed' } } } : evidence)
				},
			},
			FABRIKA_DELIVERY_COMPILER_KEY: 'private-compiler-key-at-least-32-characters',
			FABRIKA_DELIVERY_COMPILER_SEMANTICS: READ_ONLY_DELIVERY_COMPILATION,
		}, env(h))
		const compiler = ports.DELIVERY_SOURCE_COMPILER
		if (!compiler) throw new Error('missing private compiler')
		expect(readOnlyDeliveryCompiler(compiler)).toBe(true)
		const input: Parameters<typeof compiler.compile>[0] = {
			sourceBindingId: 'binding',
			revisionId: 'revision',
			revisionDigest: digest,
			modelFiles,
			signal: new AbortController().signal,
			source: {
				provider: 'cloudflare',
				installationId: 123,
				owner: 'example',
				repository: 'app',
				ref: 'refs/heads/builder',
				baseRef: 'refs/heads/main',
			},
			registration: { appId: 'app', env: 'preview', provider: 'cloudflare', sha256: 'a'.repeat(64) },
		}
		expect(await compiler.compile(input)).toEqual({ modelPaths: evidence.modelPaths, compiledFiles: evidence.compiledFiles })
		expect(requests[0]?.url).toBe('https://trusted-compiler.internal/private/compile-publication')
		expect(requests[0]?.headers.get('authorization')).toBe('Bearer private-compiler-key-at-least-32-characters')
		expect(requests[0]?.method).toBe('POST')
		const value: unknown = await requests[0]?.json()
		expect(value).toEqual({
			sourceBindingId: input.sourceBindingId,
			revisionId: input.revisionId,
			revisionDigest: input.revisionDigest,
			source: input.source,
			registration: input.registration,
			modelFiles,
		})
		corrupt = true
		await expect(compiler.compile(input)).rejects.toMatchObject({ httpStatus: 409 })
	} finally {
		h.sqlite.close()
	}
})

test('named Control-only delegation refresh verifies the exact signed app, resource and actor', async () => {
	const h = createHarness()
	try {
		const actor = { principalId: 'user-automation', actorId: 'https://builder.test/oauth/client', delegationId: 'grant' }
		const calls: unknown[] = []
		let wrong = false
		const bindings: CloudflareDeliveryBindings = {
			FABRIKA_CONTROL_DELEGATION_REGISTRATION_ID: 'control-registration',
			FABRIKA_CONTROL_DELEGATION_REFRESH_SECRET: 'private-control-refresh-secret-at-least-32',
			IAM_DELEGATION_REFRESH: {
				refreshDelegation: async (caller, input) => {
					calls.push({ caller, input })
					return {
						ok: true,
						delegationId: 'grant',
						expiresAt: Math.floor(Date.now() / 1000) + 300,
						token: await testResourceToken({ resource, app: wrong ? 'other-app' : 'vozka' }),
					}
				},
			},
		}
		const ports = cloudflareDeliveryPorts(bindings, env(h))
		const authorizer = ports.DELIVERY_ACTOR_AUTHORIZER
		if (!authorizer) throw new Error('missing private refresh')
		const auth = await authorizer.authenticateActor(actor, new AbortController().signal)
		expect(auth.principal?.id).toBe(actor.principalId)
		expect(calls).toEqual([{
			caller: { registrationId: 'control-registration', secret: bindings.FABRIKA_CONTROL_DELEGATION_REFRESH_SECRET },
			input: { delegationId: 'grant' },
		}])
		wrong = true
		await expect(authorizer.authenticateActor(actor, new AbortController().signal)).rejects.toThrow('identity changed')
		expect(() => cloudflareDeliveryPorts(bindings, { ...env(h), FABRIKA_CONTROL_RESOURCE: `${resource}/other` })).toThrow('canonical Control resource')
		expect('IAM_DELEGATION_REFRESH' in ports.DELIVERY_SOURCE).toBe(false)
	} finally {
		h.sqlite.close()
	}
})

test('incomplete privileged composition fails closed while the default source has no write or refresh authority', () => {
	const h = createHarness()
	try {
		const ports = cloudflareDeliveryPorts({}, env(h))
		expect(ports.DELIVERY_SOURCE.provider).toBe('cloudflare')
		expect(ports.DELIVERY_SOURCE.mutations).toBeUndefined()
		expect(ports.DELIVERY_ACTOR_AUTHORIZER).toBeUndefined()
		expect(ports.DELIVERY_SOURCE_COMPILER).toBeUndefined()
		for (
			const binding of [
				{ FABRIKA_DELIVERY_COMPILER_KEY: 'k'.repeat(32) },
				{ DELIVERY_COMPILER: { fetch: async () => new Response() } },
				{ FABRIKA_DELIVERY_COMPILER_SEMANTICS: 'arbitrary' },
				{ FABRIKA_CONTROL_DELEGATION_REGISTRATION_ID: 'control' },
				{ FABRIKA_CONTROL_DELEGATION_REFRESH_SECRET: 's'.repeat(32) },
			]
		) expect(() => cloudflareDeliveryPorts(binding, env(h))).toThrow()
	} finally {
		h.sqlite.close()
	}
})

test('native authored Control graph keeps source D1, compiler and named refresh private and preserves proxy-only IAM', () => {
	const old = process.env.FABRIKA_DELIVERY_COMPILER_SERVICE
	process.env.FABRIKA_DELIVERY_COMPILER_SERVICE = 'trusted-builder-compiler'
	try {
		const root = buildControlWorker({ env: 'stage', domain: 'control.test' })
		const app = root.options.bindings.APP
		if (!(app instanceof Worker)) throw new Error('missing private Control')
		expect(app.options.workers_dev).toBe(false)
		expect(app.options.preview_urls).toBe(false)
		expect(app.options.routes).toEqual([])
		expect(Object.keys(root.options.bindings).sort()).toEqual(['APP', 'IAM'])
		expect(app.options.bindings.SOURCE_MUTATION_DB).toBeInstanceOf(D1Database)
		expect(app.options.bindings.SOURCE_MUTATION_DB).not.toBe(app.options.bindings.DB)
		const refresh = app.options.bindings.IAM_DELEGATION_REFRESH, compiler = app.options.bindings.DELIVERY_COMPILER
		if (!(refresh instanceof ServiceReference) || !(compiler instanceof ServiceReference)) throw new Error('missing private services')
		expect(refresh.configureBinding({ config: {}, binding: 'IAM_DELEGATION_REFRESH', env: 'stage' }).services).toEqual([{
			binding: 'IAM_DELEGATION_REFRESH',
			service: 'stage-propustka-worker',
			entrypoint: 'IamDelegationRefresh',
		}])
		expect(compiler.configureBinding({ config: {}, binding: 'DELIVERY_COMPILER', env: 'stage' }).services).toEqual([{
			binding: 'DELIVERY_COMPILER',
			service: 'stage-trusted-builder-compiler',
			entrypoint: undefined,
		}])
		expect(JSON.stringify(app.options.vars)).not.toContain('FABRIKA_CONTROL_DELEGATION_REFRESH_SECRET')
		expect(JSON.stringify(app.options.vars)).not.toContain('FABRIKA_DELIVERY_COMPILER_KEY')
		process.env.FABRIKA_DELIVERY_COMPILER_SERVICE = 'foreign/service'
		expect(() => buildControlApplicationWorker({ env: 'stage' })).toThrow('invalid private compiler service name')
	} finally {
		if (old === undefined) delete process.env.FABRIKA_DELIVERY_COMPILER_SERVICE
		else process.env.FABRIKA_DELIVERY_COMPILER_SERVICE = old
	}
})

test('opted-in native revision provisioning is a dedicated private service sharing only the owned databases and exact private ports', () => {
	const configured = {
		FABRIKA_DELIVERY_COMPILER_SERVICE: 'trusted-builder-compiler',
		FABRIKA_DELIVERY_COMPILER_SEMANTICS: 'readonly-deterministic',
		FABRIKA_CONTROL_REVISION_BINDINGS: '[]',
		FABRIKA_CONTROL_HOSTED_BINDINGS: '[]',
		FABRIKA_SOURCE_BUILDER_BINDINGS: '[]',
		FABRIKA_SOURCE_REVISION_BINDINGS: '[]',
		FABRIKA_IAM_DATA_PROVISIONING_REGISTRATION: 'private-control',
		FABRIKA_CONTROL_REVISION_PROVISIONING_KEY: 'private-preview-caller-secret',
		FABRIKA_IAM_DATA_PROVISIONING_KEY: 'private-iam-provisioning-secret',
	}
	const previous = Object.fromEntries(Object.keys(configured).map(name => [name, process.env[name]]))
	Object.assign(process.env, configured)
	try {
		const root = buildControlWorker({ env: 'stage', domain: 'control.test' })
		const app = root.options.bindings.APP
		if (!(app instanceof Worker)) throw new Error('Missing private Control')
		const provisioning = app.options.bindings.CONTROL_REVISION_PROVISIONING
		if (!(provisioning instanceof Worker)) throw new Error('Missing dedicated private provisioning service')
		expect(provisioning.options.name).toBe('vozka-revision-provisioning')
		expect(provisioning.options.main).toBe('./src/revision-provisioning-worker.ts')
		expect(provisioning.options.workers_dev).toBe(false)
		expect(provisioning.options.preview_urls).toBe(false)
		expect(provisioning.options.routes).toEqual([])
		expect(provisioning.options.assets).toBeUndefined()
		expect(provisioning.options.triggers).toBeUndefined()
		expect(provisioning.options.bindings.DB).toBe(app.options.bindings.DB)
		expect(provisioning.options.bindings.SOURCE_MUTATION_DB).toBe(app.options.bindings.SOURCE_MUTATION_DB)
		expect(Object.keys(provisioning.options.bindings).sort()).toEqual(['DB', 'DELIVERY_COMPILER', 'IAM_DATA_PROVISIONING', 'SOURCE_MUTATION_DB'])
		expect(Object.keys(root.options.bindings).sort()).toEqual(['APP', 'IAM'])
		const iam = provisioning.options.bindings.IAM_DATA_PROVISIONING
		if (!(iam instanceof ServiceReference)) throw new Error('Missing named IAM provisioning port')
		expect(iam.configureBinding({ config: {}, binding: 'IAM_DATA_PROVISIONING', env: 'stage' }).services).toEqual([{
			binding: 'IAM_DATA_PROVISIONING',
			service: 'stage-propustka-worker',
			entrypoint: 'IamDataAuthorityProvisioning',
		}])
		expect(provisioning.options.vars?.FABRIKA_CONTROL_REVISION_BINDINGS).toBe('[]')
		expect(provisioning.options.vars?.FABRIKA_SOURCE_REVISION_BINDINGS).toBe('[]')
		expect(app.options.vars?.FABRIKA_SOURCE_REVISION_BINDINGS).toBe('[]')
		for (const secret of [configured.FABRIKA_CONTROL_REVISION_PROVISIONING_KEY, configured.FABRIKA_IAM_DATA_PROVISIONING_KEY]) {
			expect(JSON.stringify(provisioning.options)).not.toContain(secret)
		}
		for (
			const name of [
				'FABRIKA_CONTROL_REVISION_PROVISIONING_KEY',
				'FABRIKA_IAM_DATA_PROVISIONING_KEY',
				'GITHUB_APP_PRIVATE_KEY',
				'FABRIKA_DELIVERY_COMPILER_KEY',
			]
		) {
			expect(provisioning.options.vars?.[name]).toBeUndefined()
		}
		delete process.env.FABRIKA_DELIVERY_COMPILER_SERVICE
		expect(() => buildControlWorker({ env: 'stage' })).toThrow('requires its trusted compiler service')
		delete process.env.FABRIKA_CONTROL_REVISION_BINDINGS
		expect(buildControlApplicationWorker({ env: 'stage' }).options.bindings.CONTROL_REVISION_PROVISIONING).toBeUndefined()
	} finally {
		for (const [name, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[name]
			else process.env[name] = value
		}
	}
})
