import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import ts from 'typescript'
import { revisionDigest } from '../persistence/contracts'
import { TrustedCompiler } from '../trusted-compiler'
import { trustedCompilerFixture, trustedIntegrationFixture } from '../trusted-compiler.test'

function checkFixtureTypes(directory: string, workspace: string, rootNames: string[]): void {
	const root = join(import.meta.dir, '../../../..')
	const config = ts.readConfigFile(join(root, 'tsconfig.base.json'), ts.sys.readFile)
	if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'))
	const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, directory)
	const program = ts.createProgram({
		rootNames,
		options: {
			...parsed.options,
			noEmit: true,
			lib: ['lib.es2023.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'],
			types: ['bun'],
			typeRoots: [join(workspace, 'node_modules/@types'), join(root, 'node_modules/@types')],
		},
	})
	const diagnostics = ts.getPreEmitDiagnostics(program)
	if (diagnostics.length) {
		throw new Error(ts.formatDiagnosticsWithColorAndContext(diagnostics, {
			getCanonicalFileName: file => file,
			getCurrentDirectory: () => directory,
			getNewLine: () => '\n',
		}))
	}
}

test('all generated Worker and Bun wrappers transpile with Bun and preserve distinct credential custody', async () => {
	for (const provider of ['cloudflare', 'zerops'] satisfies ('cloudflare' | 'zerops')[]) {
		const h = await trustedCompilerFixture(provider)
		try {
			const { compiledFiles } = await h.compiler.compile(h.input)
			const transpiler = new Bun.Transpiler({ loader: 'ts', target: provider === 'cloudflare' ? 'browser' : 'bun' })
			for (const file of compiledFiles.filter(file => file.path.endsWith('.ts'))) {
				expect(transpiler.transformSync(file.content).length).toBeGreaterThan(0)
			}
			const generated = compiledFiles.filter(file => file.path.includes('/generated')).map(file => file.content).join('\n')
			for (
				const secret of [
					'FABRIKA_DATABASE_URL',
					'FABRIKA_DATA_IAM_KEY',
					'FABRIKA_IAM_RPC_KEY',
					'FABRIKA_CURSOR_KEY',
					'FABRIKA_DATA_INSPECTION_KEY',
					'FABRIKA_PROBE_SOURCE_KEY',
					'sourceJwt',
					'process.env',
				]
			) {
				expect(generated).not.toContain(secret)
			}
			expect(generated).toContain('handler.fetch(input.request, data, input.action)')
			const trusted = compiledFiles.find(file => file.path === '.fabrika/runtime/trusted.ts')?.content ?? ''
			expect(trusted).toContain('new TokenVerifier(iam, issuer, audience)')
			expect(trusted).toContain("mode === 'full' ? createTrustedFrontdoor")
			expect(trusted).toContain('status: 403')
			expect(trusted).not.toContain('../../src/')
			if (provider === 'cloudflare') {
				const entry = compiledFiles.find(file => file.path === '.fabrika/runtime/trusted-entry.ts')?.content ?? ''
				expect(entry).toContain('extends WorkerEntrypoint<Env>')
				expect(entry).toContain('async execute(request: DataRequest): Promise<DataResult>')
				expect(entry).not.toContain('async open(')
			}
		} finally {
			await h.close()
		}
	}
})

test('trusted compilation never evaluates an arbitrary model handler or its imports', async () => {
	const h = await trustedCompilerFixture()
	try {
		const files = h.revision.files.map(file =>
			file.path === 'src/server.ts'
				? {
					...file,
					content:
						"import 'nonexistent-model-dependency'\nthrow new Error('MODEL WAS EXECUTED')\nexport default { fetch: () => new Response('arbitrary') }\n",
				}
				: file
		)
		const revision = { ...h.revision, files, digest: revisionDigest(files, h.revision.plan, h.definition) }
		h.sqlite.run('UPDATE builder_revisions SET document = ? WHERE id = ?', [JSON.stringify(revision), revision.id])
		const compiled = await h.compiler.compile({ ...h.input, revisionDigest: revision.digest, modelFiles: files })
		expect(compiled.compiledFiles.some(file => file.path === 'fabrika.config.ts')).toBe(true)
	} finally {
		await h.close()
	}
})

test('native Worker and HTTP Bun wrappers typecheck strictly and bundle against public workspace exports', async () => {
	const workspace = await mkdtemp('/tmp/opencode/fabrika-trusted-runtime-')
	await symlink(join(import.meta.dir, '../../node_modules'), join(workspace, 'node_modules'))
	try {
		for (const provider of ['cloudflare', 'zerops'] satisfies ('cloudflare' | 'zerops')[]) {
			const h = await trustedIntegrationFixture(provider)
			const directory = join(workspace, provider)
			try {
				const { compiledFiles } = await h.compiler.compile(h.input)
				for (const file of [...compiledFiles, ...h.revision.files]) {
					const path = join(directory, file.path)
					await mkdir(dirname(path), { recursive: true })
					await writeFile(path, file.content)
				}
				const root = join(import.meta.dir, '../../../..')
				const rootNames = compiledFiles.filter(file =>
					file.path.endsWith('.ts') && file.path !== 'fabrika.config.ts' && file.path !== '.fabrika/execution.config.ts'
				)
					.map(file => join(directory, file.path))
				if (provider === 'cloudflare') {
					const platformContract = join(directory, 'platform-contract.ts')
					await writeFile(
						platformContract,
						`import type { SqlDatabase } from '@fabrika/platform'
declare const nativeDatabase: D1Database
export const database: SqlDatabase = nativeDatabase
`,
					)
					rootNames.push(platformContract, join(root, 'packages/provider-cloudflare/node_modules/@cloudflare/workers-types/index.d.ts'))
				}
				checkFixtureTypes(directory, workspace, rootNames)
				const build = Bun.spawn([process.execPath, '.fabrika/build.ts'], { cwd: directory, env: {}, stdout: 'pipe', stderr: 'pipe' })
				const [exit, output, errors] = await Promise.all([build.exited, new Response(build.stdout).text(), new Response(build.stderr).text()])
				if (exit !== 0) throw new Error(`Trusted ${provider} build failed: ${output}${errors}`)
				for (const role of ['trusted', 'generated']) {
					const outputPath = join(directory, provider === 'cloudflare' ? '.fabrika' : 'dist', role, 'entry.js')
					expect(Bun.file(outputPath).size).toBeGreaterThan(0)
					if (role === 'generated') {
						const generated = await Bun.file(outputPath).text()
						expect(generated).not.toContain('FABRIKA_INTEGRATION_NOTIFY')
						expect(generated).not.toContain(h.integration.url)
						expect(generated).not.toContain('FABRIKA_DATABASE_URL')
						expect(generated).not.toContain('FABRIKA_DATA_INSPECTION_KEY')
						expect(generated).not.toContain('FABRIKA_PROBE_SOURCE_KEY')
						expect(generated).not.toContain('Installed candidate startup unavailable')
						expect(generated).not.toContain('HttpIamDataAuthorityInspectionRpc')
					}
				}
				if (provider === 'cloudflare') {
					const bootstrap = new TrustedCompiler({
						store: h.store,
						organizationId: h.registration.binding.organizationId,
						registrations: [{ ...h.registration, deployment: { ...h.registration.deployment, mode: 'bootstrap' } }],
					})
					const prepared = await bootstrap.compile(h.input)
					const config = prepared.compiledFiles.find(file => file.path === 'fabrika.config.ts')
					if (!config) throw new Error('Prepared config missing')
					await writeFile(join(directory, 'bootstrap.config.ts'), config.content)
					const script = join(directory, 'graph-witness.js')
					await writeFile(
						script,
						`import assert from 'node:assert/strict'
import { assertAuthoredGraph, Worker } from '@fabrika/provider-cloudflare'
import { credentialWorker } from ${JSON.stringify(join(root, 'packages/provider-cloudflare/src/provider'))}
import full from './fabrika.config'
import bootstrap from './bootstrap.config'
for (const config of [full, bootstrap]) {
	const graph = config.resources({ env: 'preview' })
	assertAuthoredGraph(graph, { env: 'preview', domain: 'equipment.example.com', stateNamespace: 'equipment-state', platformResources: 'refuse', appId: 'equipment', runtimeRoles: config.runtimeRoles })
	const trusted = credentialWorker(config, graph)
	assert.ok(trusted instanceof Worker)
	assert.equal(trusted.options.name, config.runtimeRoles.trusted)
	const generated = trusted.options.bindings.GENERATED
	assert.ok(generated instanceof Worker)
	assert.deepEqual(Object.keys(generated.options.bindings), ['DATA'])
	assert.equal(generated.options.triggers, undefined)
	assert.deepEqual(generated.options.vars ?? {}, {})
	assert.ok(config.pipeline.secrets.includes('FABRIKA_INTEGRATION_NOTIFY'))
	assert.deepEqual(trusted.options.triggers, config === full ? { crons: ['* * * * *'] } : undefined)
}
`,
					)
					const graph = Bun.spawn([process.execPath, script], { cwd: directory, env: {}, stdout: 'pipe', stderr: 'pipe' })
					const [exit, output, errors] = await Promise.all([graph.exited, new Response(graph.stdout).text(), new Response(graph.stderr).text()])
					if (exit !== 0) throw new Error(`Trusted graph witness failed: ${output}${errors}`)
					expect(exit).toBe(0)
				}
			} finally {
				await h.close()
			}
		}
	} finally {
		await rm(workspace, { recursive: true, force: true })
	}
}, 30_000)

test('emitted trusted runtime resolves private headers and durably dispatches completed domain and effect-only commits', async () => {
	const h = await trustedIntegrationFixture()
	const zerops = await trustedIntegrationFixture('zerops')
	const workspace = await mkdtemp('/tmp/opencode/fabrika-trusted-outbox-')
	const root = join(import.meta.dir, '../../../..')
	try {
		await symlink(join(import.meta.dir, '../../node_modules'), join(workspace, 'node_modules'))
		const { compiledFiles } = await h.compiler.compile(h.input)
		const bunFiles = (await zerops.compiler.compile(zerops.input)).compiledFiles
		const loop = bunFiles.find(file => file.path === '.fabrika/runtime/dispatch-loop.ts')
		if (!loop) throw new Error('Dispatch loop missing')
		const directory = join(workspace, 'runtime')
		for (const file of [...compiledFiles, ...h.revision.files, loop]) {
			const path = join(directory, file.path)
			await mkdir(dirname(path), { recursive: true })
			await writeFile(path, file.content)
		}
		const migration = compiledFiles.find(file => file.path.endsWith('.sql'))
		if (!migration) throw new Error('Fixture migration missing')
		const witness = join(directory, 'outbox-witness.ts')
		await writeFile(
			witness,
			`import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Database } from 'bun:sqlite'
import { SignJWT } from ${JSON.stringify(join(root, 'packages/auth/node_modules/jose'))}
import { PUBLIC_JWKS, privateKey } from ${JSON.stringify(join(root, 'packages/jwks/src/__tests__/helpers'))}
import { HttpIamRpc, HttpIamDataAuthorityRpc } from '@fabrika/auth'
import { buildAccessClaims, parseEstablishDataAuthorityInput, parseRefreshDataAuthorityInput, parsePrepareDispatchAuthorityInput, PROXY_TOKEN_HEADER, type DataAuthoritySnapshot } from '@fabrika/auth-core'
import { createGeneratedDataEntrypoint, createGeneratedRuntimeService, type GeneratedDataTransport, type IntegrationHttpTransport } from '@fabrika/data-core'
import { SqliteTestDatabase } from ${JSON.stringify(join(root, 'packages/builder-hosted-spike/src/persistence/test-harness'))}
import { createIntegrationSecretReader, createTrustedRuntime } from './.fabrika/runtime/trusted'
import { generatedHandler } from './.fabrika/runtime/generated'
import { startOutboxDispatchLoop } from './.fabrika/runtime/dispatch-loop'
import { binding, definition, issuer, audience, integrationPlans, dataIamRegistrationId } from './.fabrika/runtime/config'
const sqlite = new Database(':memory:')
sqlite.exec('PRAGMA foreign_keys = ON')
sqlite.exec(readFileSync(${JSON.stringify(join(directory, migration.path))}, 'utf8'))
const action = definition.actions[0]
const integration = integrationPlans[0]
assert.ok(action && integration)
const headerSecret = 'Bearer runtime-private-integration-value'
const now = Math.floor(Date.now() / 1000)
const initial: DataAuthoritySnapshot = { authorityRef: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', ''), actorId: 'employee', principalType: 'user', provenance: { kind: 'session', sessionId: 'test-session' }, grantIds: ['registered-grant'], permissions: [{ action: action.permission }], authorityGeneration: 'b'.repeat(64), expiresAt: now + 60 }
const snapshots = new Map<string, DataAuthoritySnapshot>([[initial.authorityRef, initial]])
let prepared = 0
let refreshedChildren = 0
const iam = new HttpIamRpc({ origin: issuer, key: 'private-iam-key', fetch: async () => Response.json(PUBLIC_JWKS) })
const authority = new HttpIamDataAuthorityRpc({ origin: issuer, fetch: async (url, options) => {
	assert.equal(new Headers(options.headers).get('authorization'), 'Bearer private-data-iam-key')
	assert.equal(new Headers(options.headers).get('X-Fabrika-Data-Registration'), dataIamRegistrationId)
	assert.equal(typeof options.body, 'string')
	if (typeof options.body !== 'string') throw new Error('Missing authority request')
	const body: unknown = JSON.parse(options.body)
	let snapshot: DataAuthoritySnapshot | undefined
	if (url === issuer + '/data-authority/establish') {
		const proof = parseEstablishDataAuthorityInput(body)
		assert.ok(proof)
		assert.equal(proof.sourceApp, binding.appId)
		assert.equal(proof.target.datasetId, binding.datasetId)
		snapshot = initial
	} else if (url === issuer + '/data-authority/prepareDispatch') {
		const proof = parsePrepareDispatchAuthorityInput(body)
		assert.ok(proof)
		assert.equal(proof.integrationId, integration.id)
		assert.equal(proof.targetId, integration.targetId)
		assert.equal(proof.maxAttempts, integration.maxAttempts)
		assert.equal(proof.authorityRef, initial.authorityRef)
		prepared++
		const ref = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
		snapshot = { ...initial, authorityRef: ref, authorityGeneration: 'd'.repeat(64), expiresAt: proof.expiresAt }
		snapshots.set(ref, snapshot)
	} else {
		assert.equal(url, issuer + '/data-authority/refresh')
		const proof = parseRefreshDataAuthorityInput(body)
		assert.ok(proof)
		snapshot = snapshots.get(proof.authorityRef)
		if (proof.authorityRef !== initial.authorityRef) refreshedChildren++
	}
	assert.ok(snapshot)
	return Response.json({ ok: true, authority: snapshot })
} })
const calls: string[] = []
const httpTransport: IntegrationHttpTransport = async (url, options) => {
	assert.equal(url, integration.url)
	assert.equal(options.method, 'POST')
	assert.equal(options.redirect, 'manual')
	assert.equal(options.credentials, 'omit')
	const headers = new Headers(options.headers)
	assert.equal(headers.get('authorization'), headerSecret)
	assert.equal(headers.get(PROXY_TOKEN_HEADER), null)
	assert.equal(headers.get('content-type'), 'application/json')
	assert.equal(options.body, '{"message":"Ready"}')
	assert.notEqual(headers.get('authorization'), token)
	assert.ok(!JSON.stringify(options).includes(token))
	const id = headers.get('idempotency-key')
	assert.ok(id)
	assert.ok(!calls.includes(id))
	calls.push(id)
	return new Response(null, { status: 204 })
}
const cursorKey = await crypto.subtle.importKey('raw', new Uint8Array(32).fill(7), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
let transport: GeneratedDataTransport = { async execute() { throw new Error('Runtime not ready') } }
const runtime = createGeneratedRuntimeService({ fetch: request => generatedHandler(transport).fetch(request) })
class InheritedSecrets { get FABRIKA_INTEGRATION_NOTIFY(): string { return headerSecret } }
for (const environment of [{}, new InheritedSecrets(), { FABRIKA_INTEGRATION_NOTIFY: 'secret-invalid-\\r\\n-value' }]) {
	await assert.rejects(createTrustedRuntime(new SqliteTestDatabase(sqlite), iam, authority, 'private-data-iam-key', cursorKey, runtime, createIntegrationSecretReader(environment), httpTransport), (error: unknown) => error instanceof Error && error.message === 'Integration configuration unavailable' && error.cause === undefined)
}
assert.equal(sqlite.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM data_invocations').get()?.count, 0)
const reader = createIntegrationSecretReader({ FABRIKA_INTEGRATION_NOTIFY: headerSecret })
assert.equal(reader('__proto__'), undefined)
assert.equal(reader('constructor'), undefined)
const trusted = await createTrustedRuntime(new SqliteTestDatabase(sqlite), iam, authority, 'private-data-iam-key', cursorKey, runtime, reader, httpTransport)
transport = createGeneratedDataEntrypoint(trusted.service)
const claims = buildAccessClaims({ iss: issuer, app: binding.appId, subject: 'employee', type: 'user', label: 'Employee', permissions: [{ action: action.permission, scope: null, source: 'grant' }], issuedAt: now, expiresAt: now + 60, authentication: initial.provenance })
const token = await new SignJWT({ ...claims }).setProtectedHeader({ alg: 'ES256', kid: 'k1' }).sign(privateKey)
async function commit(path: string): Promise<void> {
	const response = await trusted.frontdoor.fetch(new Request('https://equipment.example.com' + path, { method: 'POST', headers: { [PROXY_TOKEN_HEADER]: token, origin: 'https://equipment.example.com', 'content-type': 'application/json' }, body: '{}' }))
	assert.equal(response.status, 200, await response.text())
}
await commit('/')
await commit('/effect-only')
assert.equal(prepared, 2)
assert.equal(sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM data_invocations WHERE state = 'completed'").get()?.count, 2)
assert.equal(sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM data_outbox_events WHERE status = 'pending'").get()?.count, 2)
const entity = definition.entities[0]
assert.ok(entity)
assert.equal(sqlite.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM e_' + entity.id.replaceAll('-', '')).get()?.count, 1)
const custody = JSON.stringify(sqlite.query('SELECT * FROM data_invocation_custody').all())
const events = JSON.stringify(sqlite.query('SELECT * FROM data_outbox_events').all())
assert.ok(!custody.includes(token) && !custody.includes(headerSecret))
assert.ok(!events.includes(token) && !events.includes(headerSecret))
const restarted = await createTrustedRuntime(new SqliteTestDatabase(sqlite), iam, authority, 'private-data-iam-key', cursorKey, runtime, reader, httpTransport)
const first = restarted.dispatchPending()
assert.equal(restarted.dispatchPending(), first)
await first
assert.equal(calls.length, 2)
assert.equal(refreshedChildren, 4)
assert.equal(sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM data_outbox_events WHERE status = 'sent'").get()?.count, 2)
await restarted.dispatchPending()
assert.equal(calls.length, 2)
for (let index = 0; index < 37; index++) await commit('/effect-only')
sqlite.run("UPDATE data_outbox_events SET status = 'unknown' WHERE id IN (SELECT id FROM data_outbox_events WHERE status = 'pending' ORDER BY id LIMIT 1)")
sqlite.run("UPDATE data_outbox_events SET status = 'sending' WHERE id IN (SELECT id FROM data_outbox_events WHERE status = 'pending' ORDER BY id LIMIT 1)")
sqlite.run("UPDATE data_outbox_events SET expires_at = ? WHERE id IN (SELECT id FROM data_outbox_events WHERE status = 'pending' ORDER BY id LIMIT 1)", [now - 1])
sqlite.run("UPDATE data_outbox_events SET revision_id = ? WHERE id IN (SELECT id FROM data_outbox_events WHERE status = 'pending' AND expires_at > ? ORDER BY id LIMIT 1)", [crypto.randomUUID(), now])
const blocked = JSON.stringify(sqlite.query("SELECT id, status, attempts, fence FROM data_outbox_events WHERE status IN ('unknown', 'sending') OR expires_at < ? OR revision_id <> ? ORDER BY id").all(now, binding.revisionId))
await restarted.dispatchPending()
assert.equal(calls.length, 34)
await restarted.dispatchPending()
assert.equal(calls.length, 35)
assert.equal(JSON.stringify(sqlite.query("SELECT id, status, attempts, fence FROM data_outbox_events WHERE status IN ('unknown', 'sending') OR expires_at < ? OR revision_id <> ? ORDER BY id").all(now, binding.revisionId)), blocked)
let unblock: () => void = () => {}
const barrier = new Promise<void>(resolve => { unblock = resolve })
let started: () => void = () => {}
const startedPromise = new Promise<void>(resolve => { started = resolve })
let ticks = 0
const stop = startOutboxDispatchLoop(async () => { ticks++; started(); await barrier })
await startedPromise
let stopped = false
const stopping = stop().then(() => { stopped = true })
await Promise.resolve()
assert.equal(stopped, false)
unblock()
await stopping
assert.equal(ticks, 1)
await stop()
sqlite.close()
`,
		)
		checkFixtureTypes(directory, workspace, [witness])
		const child = Bun.spawn([process.execPath, witness], { cwd: directory, env: {}, stdout: 'pipe', stderr: 'pipe' })
		const [exit, output, errors] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
		if (exit !== 0) throw new Error(`Trusted outbox witness failed: ${output}${errors}`)
		expect(exit).toBe(0)
		for (const file of [...compiledFiles, ...bunFiles]) expect(file.content).not.toContain('Bearer runtime-private-integration-value')
	} finally {
		await h.close()
		await zerops.close()
		await rm(workspace, { recursive: true, force: true })
	}
}, 30_000)

test('emitted bootstrap creates no authority and full mode verifies real signed JWTs before live IAM inspection', async () => {
	const root = join(import.meta.dir, '../../../..')
	const workspace = await mkdtemp('/tmp/opencode/fabrika-trusted-frontdoor-')
	await symlink(join(import.meta.dir, '../../node_modules'), join(workspace, 'node_modules'))
	try {
		for (const mode of ['bootstrap', 'full'] satisfies ('bootstrap' | 'full')[]) {
			const h = await trustedCompilerFixture()
			try {
				const action = h.definition.actions[0]
				if (!action) throw new Error('Fixture action missing')
				const compiler = new TrustedCompiler({
					store: h.store,
					organizationId: h.registration.binding.organizationId,
					registrations: [{
						...h.registration,
						deployment: {
							...h.registration.deployment,
							mode,
							routes: [{ path: '/', method: 'GET', actionId: action.id }],
						},
					}],
				})
				const directory = join(workspace, mode)
				const { compiledFiles } = await compiler.compile(h.input)
				for (const file of compiledFiles) {
					const path = join(directory, file.path)
					await mkdir(dirname(path), { recursive: true })
					await writeFile(path, file.content)
				}
				const witness = join(directory, 'runtime-witness.ts')
				const migration = compiledFiles.find(file => file.path.endsWith('.sql'))
				if (!migration) throw new Error('Fixture migration missing')
				await writeFile(
					witness,
					`import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Database } from 'bun:sqlite'
import { SignJWT } from ${JSON.stringify(join(root, 'packages/auth/node_modules/jose'))}
import { PUBLIC_JWKS, privateKey, rotatedPrivateKey } from ${JSON.stringify(join(root, 'packages/jwks/src/__tests__/helpers'))}
import { HttpIamRpc, HttpIamDataAuthorityRpc } from '@fabrika/auth'
import { buildAccessClaims, parseEstablishDataAuthorityInput, PROXY_TOKEN_HEADER, uuidv7 } from '@fabrika/auth-core'
import { createGeneratedDataEntrypoint, DataKernelError, type GeneratedRuntime } from '@fabrika/data-core'
import { SqliteTestDatabase } from ${JSON.stringify(join(root, 'packages/builder-hosted-spike/src/persistence/test-harness'))}
import { createTrustedRuntime } from './.fabrika/runtime/trusted'
import { binding, definition, issuer, audience, mode } from './.fabrika/runtime/config'
const sqlite = new Database(':memory:')
sqlite.exec('PRAGMA foreign_keys = ON')
sqlite.exec(readFileSync(${JSON.stringify(join(directory, migration.path))}, 'utf8'))
let jwksCalls = 0
let authorityCalls = 0
let runtimeCalls = 0
const iam = new HttpIamRpc({ origin: issuer, key: 'test-transport-key', fetch: async (url, options) => {
	assert.equal(url, issuer + '/rpc/getJwks')
	assert.equal(new Headers(options.headers).get('authorization'), 'Bearer test-transport-key')
	jwksCalls++
	return Response.json(PUBLIC_JWKS)
} })
const authority = new HttpIamDataAuthorityRpc({ origin: issuer, fetch: async (url, options) => {
	assert.equal(url, issuer + '/data-authority/establish')
	assert.equal(new Headers(options.headers).get('authorization'), 'Bearer test-data-authority-secret')
	if (typeof options.body !== 'string') throw new Error('Expected JSON proof')
	const value: unknown = JSON.parse(options.body)
	const proof = parseEstablishDataAuthorityInput(value)
	assert.ok(proof)
	assert.equal(proof.sourceApp, binding.appId)
	assert.equal(proof.sourceAudience, audience)
	assert.equal(proof.target.datasetId, binding.datasetId)
	assert.equal(proof.target.revisionId, binding.revisionId)
	authorityCalls++
	return Response.json({ ok: false, code: 'forbidden' }, { status: 403 })
} })
const runtime: GeneratedRuntime = { async invoke() { runtimeCalls++; throw new Error('Generated runtime must not run') } }
const cursorKey = await crypto.subtle.importKey('raw', new Uint8Array(32).fill(7), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
const trusted = await createTrustedRuntime(new SqliteTestDatabase(sqlite), iam, authority, 'test-data-authority-secret', cursorKey, runtime)
const now = Math.floor(Date.now() / 1000)
const claims = buildAccessClaims({ iss: issuer, app: binding.appId, subject: 'test-user', type: 'user', label: 'Employee', permissions: [], issuedAt: now, expiresAt: now + 60, authentication: { kind: 'session', sessionId: 'test-session' } })
async function signed(payload: typeof claims, key = privateKey): Promise<string> {
	return new SignJWT({ ...payload }).setProtectedHeader({ alg: 'ES256', kid: 'k1' }).sign(key)
}
const token = await signed(claims)
async function call(source: string, path = '/'): Promise<Response> {
	return trusted.frontdoor.fetch(new Request('https://equipment.example.com' + path, { headers: { [PROXY_TOKEN_HEADER]: source } }))
}
for (const source of [await signed({ ...claims, iss: 'https://wrong.example.com' }), await signed({ ...claims, aud: 'wrong-audience' }), await signed({ ...claims, app: 'wrong-app' }), await signed(claims, rotatedPrivateKey), 'forged']) {
	assert.equal((await call(source)).status, 403)
}
assert.equal(authorityCalls, 0)
assert.equal((await call(token)).status, 403)
if (mode === 'bootstrap') {
	for (const path of ['/data', '/healthz', '/open', '/unknown']) assert.equal((await call(token, path)).status, 403)
	assert.equal(jwksCalls, 0)
	assert.equal(authorityCalls, 0)
} else {
	assert.equal(jwksCalls, 1)
	assert.equal(authorityCalls, 1)
}
const entity = definition.entities[0]
const field = entity?.fields[0]
assert.ok(entity && field)
await assert.rejects(createGeneratedDataEntrypoint(trusted.service).execute({ version: 1, requestId: uuidv7(), capability: 'A'.repeat(43), command: { type: 'query', query: { entityId: entity.id, fields: [field.id], where: { all: [] }, orderBy: [], relations: [], count: false, page: { limit: 25, cursor: null } } } }), (error: unknown) => error instanceof DataKernelError && error.code === 'forbidden')
assert.equal(runtimeCalls, 0)
assert.equal(sqlite.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM data_invocations').get()?.count, 0)
assert.equal(sqlite.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM data_invocation_custody').get()?.count, 0)
sqlite.close()
`,
				)
				checkFixtureTypes(directory, workspace, [witness])
				const child = Bun.spawn([process.execPath, witness], { cwd: directory, env: {}, stdout: 'pipe', stderr: 'pipe' })
				const [exit, output, errors] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
				if (exit !== 0) throw new Error(`Trusted ${mode} witness failed: ${output}${errors}`)
				expect(exit).toBe(0)
			} finally {
				await h.close()
			}
		}
	} finally {
		await rm(workspace, { recursive: true, force: true })
	}
}, 30_000)
