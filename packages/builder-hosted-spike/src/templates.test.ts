import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { posix, resolve } from 'node:path'
import { z } from 'zod'
import { parseFabrikaManifest } from '../../provider-zerops/src/manifest'
import { fileSchema } from './model'
import { compileTrustedSource, createSourceSnapshot, type ProviderBinding, type RepositoryFile, starterFiles, trustedStarterFiles } from './template'

const common = {
	organizationId: 'team',
	projectId: '01900000-0000-7000-8000-000000000001',
	appId: 'requests',
	env: 'production',
	publicHost: 'requests.example.com',
	repoUrl: 'https://github.com/example/requests',
}
const cloudflare: ProviderBinding = { ...common, provider: 'cloudflare', stateNamespace: 'requests-state' }
const zerops: ProviderBinding = { ...common, provider: 'zerops', namespaceId: 'apps-production', serviceId: 'owned-service' }

async function buildVirtual(files: readonly RepositoryFile[], entry: string, target: 'bun' | 'browser' = 'bun', externalDependencies = false) {
	const sources = new Map(files.map((file) => [file.path, file.content]))
	sources.set('.entry.ts', `export { default } from './${entry}'`)
	return Bun.build({
		entrypoints: ['virtual:.entry.ts'],
		target,
		minify: true,
		plugins: [{
			name: 'trusted-template-test',
			setup(build) {
				build.onResolve({ filter: /^virtual:/ }, (args) => ({ path: args.path.slice('virtual:'.length), namespace: 'template' }))
				build.onResolve({ filter: /.*/ }, (args) => {
					if (!sources.has(args.importer)) return undefined
					if (args.path.startsWith('.')) {
						const path = posix.normalize(posix.join(posix.dirname(args.importer), args.path))
						return { path: sources.has(path) ? path : `${path}.ts`, namespace: 'template' }
					}
					if (args.path.startsWith('@fabrika/provider-')) {
						return { path: args.path, external: true }
					}
					if (args.path === 'bun' || args.path.startsWith('bun:')) return { path: args.path, external: true }
					if (externalDependencies) return { path: args.path, external: true }
					return { path: Bun.resolveSync(args.path, args.path === 'jose' ? resolve(import.meta.dir, '../../auth') : import.meta.dir) }
				})
				build.onLoad({ filter: /.*/, namespace: 'template' }, (args) => {
					const contents = sources.get(args.path)
					if (contents === undefined) throw new Error(`Missing generated file: ${args.path}`)
					return { contents, loader: 'ts' }
				})
			},
		}],
	})
}

async function evaluateTrusted(files: readonly RepositoryFile[], check: string): Promise<unknown> {
	const result = await buildVirtual([...files, { path: '.checks.ts', content: check }], '.checks.ts', 'bun', true)
	if (!result.success) throw new Error(result.logs.map((entry) => entry.message).join('\n'))
	const output = result.outputs[0]
	if (output === undefined) throw new Error('No template compiler output')
	let contents = await output.text()
	for (
		const dependency of [
			{ specifier: '@fabrika/provider-cloudflare', path: resolve(import.meta.dir, '../../provider-cloudflare/src/index.ts') },
			{ specifier: '@fabrika/provider-cloudflare/plan', path: resolve(import.meta.dir, '../../provider-cloudflare/src/plan.ts') },
			{ specifier: '@fabrika/provider-zerops', path: resolve(import.meta.dir, '../../provider-zerops/src/index.ts') },
			{ specifier: '@fabrika/auth-core', path: Bun.resolveSync('@fabrika/auth-core', import.meta.dir) },
			{ specifier: 'jose', path: Bun.resolveSync('jose', resolve(import.meta.dir, '../../auth')) },
		]
	) contents = contents.replaceAll(JSON.stringify(dependency.specifier), JSON.stringify(dependency.path))
	const imported: unknown = await import(`data:text/javascript;base64,${Buffer.from(contents).toString('base64')}`)
	return typeof imported === 'object' && imported !== null ? Reflect.get(imported, 'default') : undefined
}

test('legacy starter remains compatible with the SQLite store contract', async () => {
	const files = starterFiles('legacy')
	const result = await evaluateTrusted(
		files,
		`import { createApplication } from './src/app'
const app = createApplication(':memory:')
export default (await app.fetch(new Request('https://app/healthz'))).status
app.close()
`,
	)
	expect(result).toBe(200)
})

test('snapshots contain exactly four editable paths, reject privileged files, and detect byte changes', async () => {
	const files = trustedStarterFiles('brief')
	const snapshot = createSourceSnapshot(files)
	expect(snapshot.digest).toBe(createSourceSnapshot([...files].reverse()).digest)
	expect(Object.isFrozen(snapshot.files)).toBe(true)
	for (const path of ['package.json', 'bun.lock', 'fabrika.config.ts', '.github/workflows/deploy.yml', '.fabrika/runtime/entry.ts', '../src/app.ts']) {
		expect(fileSchema.safeParse({ path, content: '' }).success).toBe(false)
		expect(() => createSourceSnapshot([...files.slice(1), { path, content: '' }])).toThrow()
	}
	expect(() => createSourceSnapshot([files[0], files[0], files[1], files[2]])).toThrow()
	await expect(compileTrustedSource({ files: snapshot.files, digest: '0'.repeat(64) }, cloudflare)).rejects.toThrow('digest mismatch')
	const changed = files.map((file) => ({ ...file, content: `${file.content}\n` }))
	await expect(compileTrustedSource({ files: changed, digest: snapshot.digest }, cloudflare)).rejects.toThrow('digest mismatch')
})

test('compiler treats model code as bytes and derives identity exclusively from the administrator binding', async () => {
	const files = trustedStarterFiles('appId: forged')
	const snapshot = createSourceSnapshot(
		files.map((file) => file.path === 'src/app.ts' ? { ...file, content: 'throw new Error("must never execute on the control plane")' } : file),
	)
	const compiled = await compileTrustedSource(snapshot, cloudflare)
	expect(compiled.registration?.id).toBe(common.appId)
	expect(compiled.artifact).toEqual({ provider: 'cloudflare', version: 1, payload: { configPath: 'fabrika.config.ts' } })
	expect(compiled.registration?.target).toEqual({ provider: 'cloudflare', version: 1, payload: { stateNamespace: 'requests-state' } })
	expect(compiled.files.find((file) => file.path === '.fabrika/runtime/identity.ts')?.content).toContain('"team"')
	expect(compiled.files.find((file) => file.path === 'src/app.ts')?.content).toContain('must never execute')
	const other = await compileTrustedSource(snapshot, { ...cloudflare, organizationId: 'another-team' })
	expect(other.repositoryDigest).not.toBe(compiled.repositoryDigest)
	await expect(compileTrustedSource(snapshot, { ...cloudflare, apiToken: 'secret' })).rejects.toThrow()
	await expect(compileTrustedSource(snapshot, { ...cloudflare, publicHost: 'app.example.com\nmalicious' })).rejects.toThrow()
	await expect(compileTrustedSource(snapshot, { ...cloudflare, repoUrl: 'https://token@github.com/example/app' })).rejects.toThrow()
})

test('Cloudflare declaration builds the actual private Worker + D1 graph behind the provider proxy', async () => {
	const compiled = await compileTrustedSource(createSourceSnapshot(trustedStarterFiles('brief')), cloudflare)
	const observation = await evaluateTrusted(
		compiled.files,
		`import config from './fabrika.config'
import { assertAuthoredGraph, findMigratableDatabases } from '@fabrika/provider-cloudflare/plan'
const worker = config.resources({ env: 'production', domain: 'requests.example.com' })
assertAuthoredGraph(worker, { env: 'production', domain: 'requests.example.com', stateNamespace: 'requests-state', platformResources: 'refuse' })
const app = worker.options.bindings.APP
export default {
	id: config.id, workersDev: app.options.workers_dev, routes: app.options.routes,
	main: app.options.main, database: findMigratableDatabases(worker).map(item => item.binding),
	proxyRoutes: worker.options.routes, proxy: JSON.parse(worker.options.vars.FABRIKA_PROXY_MANIFEST_JSON),
}
`,
	)
	const parsed = z.object({
		id: z.string(),
		workersDev: z.boolean(),
		routes: z.array(z.unknown()),
		main: z.string(),
		database: z.array(z.string()),
		proxyRoutes: z.array(z.object({ pattern: z.string(), custom_domain: z.boolean() })),
		proxy: z.object({
			apps: z.array(
				z.object({ id: z.string(), upstream: z.string(), gates: z.object({ rules: z.array(z.object({ path: z.string(), kind: z.string() })) }) }),
			),
		}),
	}).parse(observation)
	expect(parsed).toMatchObject({
		id: 'requests',
		workersDev: false,
		routes: [],
		main: './dist/server.js',
		database: ['APP.DB'],
		proxyRoutes: [{ pattern: 'requests.example.com', custom_domain: true }],
	})
	expect(parsed.proxy.apps[0]).toMatchObject({
		id: 'requests',
		upstream: 'APP',
		gates: { rules: [{ path: '/healthz', kind: 'public' }, { path: '/*', kind: 'human' }] },
	})
	const build = await buildVirtual(compiled.files, '.fabrika/runtime/entry.ts', 'browser')
	expect(build.success, build.logs.map((entry) => entry.message).join('\n')).toBe(true)
})

test('Zerops declaration compiles against current provider APIs and binds the exact source descriptor', async () => {
	const compiled = await compileTrustedSource(createSourceSnapshot(trustedStarterFiles('brief')), zerops)
	const manifest = parseFabrikaManifest(compiled.artifact.payload, { appId: common.appId, env: common.env })
	const descriptor = compiled.files.find((file) => file.path === 'zerops.yaml')
	expect(descriptor).toBeDefined()
	if (!descriptor) throw new Error('Missing compiled Zerops descriptor')
	expect(manifest.target.sourceDescriptor.contents).toBe(descriptor.content)
	expect(manifest.target.sourceDescriptor.sha256).toBe(createHash('sha256').update(descriptor.content).digest('hex'))
	expect(manifest.target.importDocument.services).toEqual([
		expect.objectContaining({ hostname: 'requestsdb', type: 'postgresql:single@18', envIsolation: 'service', override: true, profile: 'oltp-hobby' }),
		expect.objectContaining({ hostname: 'requestsapi', type: 'alpine/bun@1.3', enableSubdomainAccess: false, envIsolation: 'service', override: true }),
	])
	expect(manifest.target.proxy?.upstream).toBe('requestsapi:3000')
	expect(compiled.registration?.target).toEqual({ provider: 'zerops', version: 2, payload: { serviceId: 'owned-service' } })
	const observation = await evaluateTrusted(
		compiled.files,
		`import config from './fabrika.config'
export default { id: config.id, services: config.target.services({ env: 'production' }), proxy: config.target.proxy }
`,
	)
	expect(z.object({ id: z.string(), proxy: z.object({ upstream: z.string() }) }).parse(observation)).toEqual({
		id: 'requests',
		proxy: { upstream: 'requestsapi:3000' },
	})
	const build = await buildVirtual(compiled.files, '.fabrika/runtime/entry.ts')
	expect(build.success, build.logs.map((entry) => entry.message).join('\n')).toBe(true)
	const unbound = await compileTrustedSource(compiled.snapshot, { ...common, provider: 'zerops', namespaceId: 'apps-production' })
	expect(unbound.registration).toBeNull()
	expect(unbound.blockedReason).toContain('serviceId')
})

test('provider starters persist form requests, escape HTML, and reject invalid input using SQLite', async () => {
	const compiled = await compileTrustedSource(createSourceSnapshot(trustedStarterFiles('brief')), cloudflare)
	const observation = await evaluateTrusted(
		compiled.files,
		`import { Database } from 'bun:sqlite'
import { createApplication } from './src/app'
const db = new Database(':memory:')
db.run('CREATE TABLE requests (title TEXT NOT NULL)')
const store = {
	async add(title: string) { db.run('INSERT INTO requests (title) VALUES (?)', [title]) },
	async list() { return db.query<{ title: string }, []>('SELECT title FROM requests').all() },
}
const app = createApplication(store)
const statuses = []
for (const value of ['<img src=x onerror=alert(1)>', '', '   ', 'x'.repeat(201)]) {
	const form = new FormData()
	form.set('title', value)
	statuses.push((await app.fetch(new Request('https://app/requests', { method: 'POST', body: form }))).status)
}
const html = await (await createApplication(store).fetch(new Request('https://app/'))).text()
const count = db.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM requests').get()?.count
const malformed = await app.fetch(new Request('https://app/requests', { method: 'POST', body: 'not a form' }))
db.close()
export default { statuses, html, count, malformed: malformed.status }
`,
	)
	const parsed = z.object({ statuses: z.array(z.number()), html: z.string(), count: z.number(), malformed: z.number() }).parse(observation)
	expect(parsed.statuses).toEqual([303, 400, 400, 400])
	expect(parsed.html).toContain('&lt;img src=x onerror=alert(1)&gt;')
	expect(parsed.html).not.toContain('<img')
	expect(parsed.count).toBe(1)
	expect(parsed.malformed).toBe(400)
})

test('trusted runtime refuses missing and forged tokens and enforces organization-scoped object permissions', async () => {
	const sources = trustedStarterFiles('brief').map((file) =>
		file.path === 'src/app.ts'
			? { ...file, content: `export function createApplication() { return { async fetch() { return new Response('ok') } } }` }
			: file
	)
	const compiled = await compileTrustedSource(createSourceSnapshot(sources), cloudflare)
	const observation = await evaluateTrusted(
		compiled.files,
		`import { serve, requireAction } from './.fabrika/runtime/authorize'
import { buildAccessClaims } from '@fabrika/auth-core'
import { RuntimeError } from './.fabrika/runtime/verify'
const env = { FABRIKA_IAM_ISSUER: 'https://identity.example.com' }
const store = () => { throw new Error('Must not reach storage') }
const health = (await serve(new Request('https://app/healthz'), env, store)).status
const missing = (await serve(new Request('https://app/'), env, store)).status
const forged = (await serve(new Request('https://app/', { headers: { 'X-Fabrika-Token': 'forged' } }), env, store)).status
const claims = buildAccessClaims({ iss: env.FABRIKA_IAM_ISSUER, app: 'requests', subject: 'user-1', type: 'user', label: 'Member', permissions: [{ action: 'requests.list', scope: { type: 'organization', value: 'team' }, source: 'grant' }], issuedAt: 1, expiresAt: 9999999999 })
const identity = { claims, organizationId: 'team', mutationAllowed: false }
const allowed = requireAction(identity, 'requests.list')
const denied = []
for (const attempt of [() => requireAction({ ...identity, organizationId: 'other-team' }, 'requests.list'), () => requireAction(identity, 'requests.create')]) {
	try { attempt(); denied.push(0) } catch (error) { denied.push(error instanceof RuntimeError ? error.status : 0) }
}
export default { health, missing, forged, allowed, denied }
`,
	)
	expect(observation).toEqual({ health: 200, missing: 401, forged: 401, allowed: 'user-1', denied: [403, 403] })
})

test('trusted D1 storage persists only the bound organization and verified actor', async () => {
	const compiled = await compileTrustedSource(createSourceSnapshot(trustedStarterFiles('brief')), cloudflare)
	const migration = compiled.files.find((file) => file.path === 'migrations/0001_requests.sql')
	if (migration === undefined) throw new Error('Missing trusted migration')
	const observation = await evaluateTrusted(
		compiled.files,
		`import { Database } from 'bun:sqlite'
import { buildAccessClaims } from '@fabrika/auth-core'
import { createStore } from './.fabrika/runtime/store'
const db = new Database(':memory:')
db.exec(${JSON.stringify(migration.content)})
function statement(query: string, values: string[] = []) {
	return {
		bind(...bound: string[]) { return statement(query, bound) },
		async all<T>() { return { results: db.query<T, string[]>(query).all(...values) } },
		async run() { return db.query(query).run(...values) },
	}
}
const binding = { prepare: statement }
const claims = buildAccessClaims({ iss: 'https://identity.example.com', app: 'requests', subject: 'verified-user', type: 'user', label: 'Member', permissions: [{ action: 'requests.*', scope: null, source: 'grant' }], issuedAt: 1, expiresAt: 9999999999 })
const team = createStore(binding, { claims, organizationId: 'team', mutationAllowed: true })
const other = createStore(binding, { claims, organizationId: 'other', mutationAllowed: true })
await team.add('  Team request  ')
await other.add('Other request')
const listed = await team.list()
const row = db.query('SELECT organization_id, created_by, title FROM requests WHERE organization_id = ?').get('team')
db.close()
export default { listed, row }
`,
	)
	expect(observation).toEqual({
		listed: [{ title: 'Team request' }],
		row: { organization_id: 'team', created_by: 'verified-user', title: 'Team request' },
	})
})

test('runtime verifies real JWT signatures, issuer, audience and expiry', async () => {
	const compiled = await compileTrustedSource(createSourceSnapshot(trustedStarterFiles('brief')), cloudflare)
	const observation = await evaluateTrusted(
		compiled.files,
		`import { spyOn } from 'bun:test'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { buildAccessClaims } from '@fabrika/auth-core'
import { authenticate, RuntimeError } from './.fabrika/runtime/verify'
const issuer = 'https://signed-identity.example.com'
const { publicKey, privateKey } = await generateKeyPair('ES256')
const jwk = { ...await exportJWK(publicKey), kid: 'test-key', alg: 'ES256', use: 'sig' }
const fetch = spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ keys: [jwk] }))
const now = Math.floor(Date.now() / 1000)
const claims = buildAccessClaims({ iss: issuer, app: 'requests', subject: 'verified-user', type: 'user', label: 'Member', permissions: [{ action: 'requests.list', scope: { type: 'organization', value: 'team' }, source: 'grant' }], issuedAt: now - 60, expiresAt: now + 600 })
const mutations = [{}, { aud: 'another-app' }, { iss: 'https://another-issuer.example.com' }, { exp: now - 10 }]
const statuses = []
const actors = []
try {
	for (const changes of mutations) {
		const token = await new SignJWT({ ...claims, ...changes }).setProtectedHeader({ alg: 'ES256', kid: 'test-key' }).sign(privateKey)
		try {
			const identity = await authenticate(new Request('https://requests.example.com/', { headers: { 'X-Fabrika-Token': token } }), issuer, 'requests')
			actors.push(identity.sub)
			statuses.push(200)
		} catch (error) { statuses.push(error instanceof RuntimeError ? error.status : 0) }
	}
} finally { fetch.mockRestore() }
export default { statuses, actors }
`,
	)
	expect(observation).toEqual({ statuses: [200, 401, 401, 401], actors: ['verified-user'] })
})

test('generated build and dependency files are trusted, pinned, and credential-free', async () => {
	for (const binding of [cloudflare, zerops]) {
		const compiled = await compileTrustedSource(createSourceSnapshot(trustedStarterFiles('brief')), binding)
		const byPath = new Map(compiled.files.map((file) => [file.path, file.content]))
		const manifest = z.object({ dependencies: z.record(z.string(), z.string()), scripts: z.object({ build: z.string(), test: z.string() }) }).parse(
			JSON.parse(byPath.get('package.json') ?? 'null'),
		)
		expect(Object.values(manifest.dependencies).every((version) => /^\d+\.\d+\.\d+$/.test(version))).toBe(true)
		const lock = z.object({
			workspaces: z.object({ '': z.object({ dependencies: z.record(z.string(), z.string()) }) }),
			packages: z.record(z.string(), z.array(z.unknown())),
		}).parse(JSON.parse(byPath.get('bun.lock') ?? 'null'))
		expect(lock.workspaces[''].dependencies).toEqual(manifest.dependencies)
		for (const [name, version] of Object.entries(manifest.dependencies)) expect(lock.packages[name]?.[0]).toBe(`${name}@${version}`)
		expect(byPath.get('.fabrika/build.ts')).toContain('Bun.build')
		expect(byPath.get('.fabrika/build.ts')).not.toContain('spawn')
		expect(byPath.get('.fabrika/build.ts')).not.toContain('install')
		const trusted = compiled.files.filter((file) => !compiled.snapshot.files.some((source) => source.path === file.path)).map((file) => file.content)
			.join('\n')
		for (const credential of ['CLOUDFLARE_API_TOKEN', 'FABRIKA_IAM_RPC_KEY', 'FABRIKA_IAM_PROVISIONING_KEY', 'FABRIKA_VAULT_KEY']) {
			expect(trusted).not.toContain(credential)
		}
		if (binding.provider === 'zerops') {
			expect(byPath.get('zerops.yaml')).toContain('bun install --frozen-lockfile')
			expect(byPath.get('zerops.yaml')).toContain('requestsdb_connectionTlsString')
			expect(byPath.get('zerops.yaml')).toContain('sslmode=require')
		}
	}
})

test('trusted runtime keeps proxy tokens and original credentials out of editable application handlers', async () => {
	const sources = trustedStarterFiles('brief').map((file) =>
		file.path === 'src/app.ts'
			? {
				...file,
				content:
					`export function createApplication() { return { async fetch(request: Request) { return Response.json({ authorization: request.headers.get('authorization'), cookie: request.headers.get('cookie'), token: request.headers.get('X-Fabrika-Token') }) } } }`,
			}
			: file
	)
	const compiled = await compileTrustedSource(createSourceSnapshot(sources), cloudflare)
	const observation = await evaluateTrusted(
		compiled.files,
		`import { spyOn } from 'bun:test'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { buildAccessClaims } from '@fabrika/auth-core'
import { serve } from './.fabrika/runtime/authorize'
const issuer = 'https://stripped-identity.example.com'
const { publicKey, privateKey } = await generateKeyPair('ES256')
const jwk = { ...await exportJWK(publicKey), kid: 'strip-key', alg: 'ES256', use: 'sig' }
const fetched = spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ keys: [jwk] }))
const now = Math.floor(Date.now() / 1000)
const claims = buildAccessClaims({ iss: issuer, app: 'requests', subject: 'verified-user', type: 'user', label: 'Member', permissions: [], issuedAt: now - 60, expiresAt: now + 600 })
const token = await new SignJWT({ ...claims }).setProtectedHeader({ alg: 'ES256', kid: 'strip-key' }).sign(privateKey)
let result
try {
	const response = await serve(new Request('https://requests.example.com/', { headers: { 'X-Fabrika-Token': token, authorization: 'Bearer original-credential', cookie: 'session=original-session' } }), { FABRIKA_IAM_ISSUER: issuer }, () => ({ async list() { return [] }, async add() {} }))
	result = { status: response.status, body: await response.json() }
} finally { fetched.mockRestore() }
export default result
`,
	)
	expect(observation).toEqual({ status: 200, body: { authorization: null, cookie: null, token: null } })
})
