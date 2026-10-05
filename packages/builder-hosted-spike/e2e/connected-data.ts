import { uuidv7 } from '@fabrika/auth-core'
import type { DataDefinition } from '@fabrika/data-contract'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { boundStarterFiles } from '../src/bindings'
import { testDefinition, testPlan } from '../src/consumer/test-harness'
import { connectedProjectSchema } from './connected-builder'

export function connectedBookingModel() {
	const original = testDefinition('WorkshopBooking')
	const entity = original.entities[0]
	const field = entity?.fields[0]
	const readAction = original.actions[0]
	const access = readAction?.access[0]
	if (!entity || !field || !readAction || !access) throw new Error('Arbitrary model missing')
	const healthActionId = uuidv7()
	const input: DataDefinition['actions'][number]['input'] = [
		{ name: 'title', scalar: { type: 'text', maxLength: 200 }, nullable: true },
		{ name: 'rowId', scalar: { type: 'text', maxLength: 100 }, nullable: true },
		{ name: 'version', scalar: { type: 'integer', min: 1, max: 1000000 }, nullable: true },
	]
	const definition: DataDefinition = {
		...original,
		actions: [{
			...readAction,
			name: 'ManageBooking',
			permission: 'booking.manage',
			mode: 'write',
			input,
			access: [{ ...access, operations: ['read', 'create', 'update', 'delete'], writeFields: [field.id] }],
		}, { ...readAction, id: healthActionId, name: 'ReadBookingHealth', permission: 'booking.manage', input: [] }],
	}
	const files = boundStarterFiles('Workshop bookings', 'An arbitrary owner-isolated business model.', definition).map(file => {
		if (file.path !== 'src/server.ts') return file
		return {
			path: file.path,
			content: `import type { GeneratedDataClient, GeneratedRuntimeInput } from '@fabrika/data-core'
function parseInput(value: unknown) {
	if (typeof value !== 'object' || value === null || !('title' in value) || !('rowId' in value) || !('version' in value)
		|| (value.title !== null && typeof value.title !== 'string') || (value.rowId !== null && typeof value.rowId !== 'string')
		|| (value.version !== null && typeof value.version !== 'number') || Object.keys(value).length !== 3) throw new Error('Invalid application input')
	return value
}
export default { async fetch(request: Request, data: GeneratedDataClient, action: GeneratedRuntimeInput['action']): Promise<Response> {
	if (request.headers.has('x-fabrika-token') || request.headers.has('authorization') || request.headers.has('cookie')) throw new Error('Identity leaked to generated handler')
	const path = new URL(request.url).pathname
	const input = path === '/health' ? { title: null, rowId: null, version: null } : parseInput(action.input)
	if (path === '/list' || path === '/health') return Response.json(await data.query({ entityId: ${JSON.stringify(entity.id)}, fields: [${
				JSON.stringify(field.id)
			}], where: { all: [] }, orderBy: [], page: { limit: path === '/health' ? 25 : 20, cursor: null }, count: path !== '/health', relations: [] }))
	if (path === '/create' && input.title !== null) return Response.json(await data.mutate({ idempotencyKey: crypto.randomUUID(), steps: [{ type: 'create', key: 'booking', entityId: ${
				JSON.stringify(entity.id)
			}, values: [{ fieldId: ${JSON.stringify(field.id)}, value: input.title }], links: [] }] }))
	if (input.rowId === null || input.version === null) return new Response('Invalid input', { status: 400 })
	if (path === '/update' && input.title !== null) return Response.json(await data.mutate({ idempotencyKey: crypto.randomUUID(), steps: [{ type: 'update', entityId: ${
				JSON.stringify(entity.id)
			}, rowId: input.rowId, expectedVersion: input.version, values: [{ fieldId: ${JSON.stringify(field.id)}, value: input.title }], links: [] }] }))
	if (path === '/delete') return Response.json(await data.mutate({ idempotencyKey: crypto.randomUUID(), steps: [{ type: 'delete', entityId: ${
				JSON.stringify(entity.id)
			}, rowId: input.rowId, expectedVersion: input.version }] }))
	return new Response('Not found', { status: 404 })
} }
`,
		}
	})
	const entityAccess = definition.actions[0]?.access
	if (!entityAccess) throw new Error('Booking operator policy missing')
	return { definition, files, entityAccess, actionId: readAction.id, healthActionId, entityId: entity.id, fieldId: field.id }
}

export async function connectedDataFiles(provider: 'cloudflare' | 'zerops') {
	const { connectedProduct } = await import('./connected-product')
	const h = await connectedProduct(provider, 'delivery', 'services-only')
	try {
		const b = h.builder, binding = b.binding
		const created = connectedProjectSchema.parse(
			(await b.call('create_project', {
				bindingId: b.binding.id,
				name: 'Workshop bookings',
				brief: 'Owner-isolated bookings.',
				plan: testPlan,
				definition: h.model.definition,
				idempotencyKey: 'workshop',
			})).structuredContent,
		)
		const changed = connectedProjectSchema.parse(
			(await b.call('apply_changes', {
				projectId: created.project.id,
				baseRevision: created.revision.id,
				definition: h.model.definition,
				plan: testPlan,
				changes: h.model.files,
			})).structuredContent,
		)
		const revision = await b.store.revision(changed.revision.id)
		if (h.runtimeAllocations) await h.runtimeAllocations.allocate(revision.projectId, revision.id, revision.digest, new AbortController().signal)
		const configured = await h.compiler.registration(revision.projectId, revision.id)
		const evidence = await h.compiler.compileEvidence({
			sourceBindingId: binding.sourceBindingId,
			source: configured.source,
			registration: h.registration,
			revisionId: revision.id,
			revisionDigest: revision.digest,
			modelFiles: revision.files,
			signal: new AbortController().signal,
		})
		return { ...evidence, definition: h.model.definition, provider }
	} finally {
		await h.close()
	}
}

export async function connectedDataWitness(provider: 'cloudflare' | 'zerops') {
	const evidence = await connectedDataFiles(provider)
	const workspace = await mkdtemp('/tmp/opencode/fabrika-connected-data-')
	try {
		await symlink(join(import.meta.dir, '../node_modules'), join(workspace, 'node_modules'))
		for (const file of [...evidence.compiledFiles, ...evidence.revision.files]) {
			const path = join(workspace, file.path)
			await mkdir(dirname(path), { recursive: true })
			await writeFile(path, file.content)
		}
		await writeFile(join(workspace, 'acceptance.ts'), dataWitnessSource(provider))
		const process = Bun.spawn([Bun.which('bun') ?? 'bun', 'acceptance.ts'], { cwd: workspace, env: {}, stdout: 'pipe', stderr: 'pipe' })
		const [exit, stdout, stderr] = await Promise.all([process.exited, new Response(process.stdout).text(), new Response(process.stderr).text()])
		if (exit !== 0) throw new Error(`${provider} connected data witness failed:\n${stdout}${stderr}`)
		return stdout.trim()
	} finally {
		await rm(workspace, { recursive: true, force: true })
	}
}

function dataWitnessSource(provider: 'cloudflare' | 'zerops'): string {
	const root = join(import.meta.dir, '../..')
	return `import assert from 'node:assert/strict'
import { Database } from 'bun:sqlite'
import { exportJWK, generateKeyPair } from ${JSON.stringify(join(root, 'auth/node_modules/jose'))}
import { HttpIamRpc, HttpIamDataAuthorityRpc } from '@fabrika/auth'
import { PROXY_TOKEN_HEADER } from '@fabrika/auth-core'
import { dataResultSchema } from '@fabrika/data-contract'
import { compileDefinitionInstall, createGeneratedDataEntrypoint, createGeneratedRuntimeService, createGeneratedRuntimeHttp, createGeneratedDataHttpTransport, createDataHttp } from '@fabrika/data-core'
import type { GeneratedDataTransport } from '@fabrika/data-core'
import { createHarness, TestSqlDatabase } from ${JSON.stringify(join(root, 'iam/src/__tests__/helpers/harness'))}
import { oauthFixture } from ${JSON.stringify(join(root, 'iam/src/__tests__/helpers/oauth'))}
import { buildServices } from ${JSON.stringify(join(root, 'iam/src/services'))}
import { mintToken } from ${JSON.stringify(join(root, 'iam/src/tokens'))}
import { createIamRpc } from ${JSON.stringify(join(root, 'iam/src/rpc'))}
import { createIamDataAuthorityRpc } from ${JSON.stringify(join(root, 'iam/src/data-authority'))}
import { handleDataAuthorityHttp } from ${JSON.stringify(join(root, 'iam/src/data-authority-http'))}
import { hashToken } from ${JSON.stringify(join(root, 'iam/src/secret'))}
import { createTrustedRuntime } from './.fabrika/runtime/trusted'
import { generatedHandler } from './.fabrika/runtime/generated'
import { binding, definition, issuer, audience, dataIamRegistrationId } from './.fabrika/runtime/config'
const iamSql = createHarness()
const oauth = await oauthFixture(iamSql.repositories)
const { privateKey } = await generateKeyPair('ES256', { extractable: true })
oauth.env.FABRIKA_IAM_SIGNING_KEYS = JSON.stringify([{ ...await exportJWK(privateKey), kid: 'acceptance', alg: 'ES256' }])
oauth.env.ISSUER = issuer
oauth.env.ENVIRONMENT = 'stage'
const secret = 'acceptance-private-data-authority-key-32-bytes'
oauth.env.DATA_AUTHORITY_CONFIG = JSON.stringify([{
	registrationId: dataIamRegistrationId, secret, appId: binding.appId, environment: binding.environment,
	sources: [{ app: binding.appId, audience }],
	targets: definition.actions.map(action => ({ datasetId: binding.datasetId, revisionId: binding.revisionId, actionId: action.id, constraintsDigest: binding.constraintsDigest, permissions: [{ action: action.permission }] })),
	integrations: [], maxDispatchSeconds: 600, maxDispatchAttempts: 3,
}])
const sessions: { actor: string; token: string; grant: string }[] = []
for (const name of ['alice', 'bob']) {
	const actor = await iamSql.repositories.principals.createUser(crypto.randomUUID(), name + '@example.test')
	const grant = await iamSql.repositories.grants.createGrant({ principalId: actor.id, app: binding.appId, permissions: ['booking.manage'] })
	const token = await iamSql.signSession(actor.id, { authenticationMethod: 'password', idpSub: null, email: name + '@example.test' })
	sessions.push({ actor: actor.id, token, grant: grant.id })
}
const alice = sessions[0], bob = sessions[1]
assert.ok(alice && bob)
const audits: Promise<unknown>[] = []
const iamRpc = createIamRpc(oauth.env, { waitUntil: promise => { audits.push(promise) } })
const authorityRpc = createIamDataAuthorityRpc(oauth.env)
const iamHttp = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => handleDataAuthorityHttp(request, oauth.env) })
const iam = ${
		provider === 'cloudflare'
			? 'iamRpc'
			: "new HttpIamRpc({ origin: issuer, key: 'acceptance-rpc-key', fetch: async () => Response.json(await iamRpc.getJwks()) })"
	}
const authority = ${provider === 'cloudflare' ? 'authorityRpc' : 'new HttpIamDataAuthorityRpc({ origin: iamHttp.url.origin })'}
const sqlite = new Database(':memory:')
sqlite.exec('PRAGMA foreign_keys = ON')
const db = new TestSqlDatabase(sqlite)
const install = await compileDefinitionInstall({ definition, dialect: 'sqlite', datasetId: binding.datasetId, revisionId: binding.revisionId, generation: binding.generation, executionFence: binding.executionFence })
await db.batch(install.statements.map(statement => db.prepare(statement.text).bind(...statement.values)))
const cursorKey = await crypto.subtle.importKey('raw', new Uint8Array(32).fill(7), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
let transport: GeneratedDataTransport = { async execute() { throw new Error('Runtime not initialized') } }
const generated = generatedHandler({ execute: request => transport.execute(request) })
const dataHttp = createDataHttp({ execute: request => transport.execute(request) })
const dataServer = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => dataHttp.fetch(request) })
const generatedHttp = generatedHandler(createGeneratedDataHttpTransport({ endpoint: dataServer.url + 'data' }))
const generatedServer = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => generatedHttp.fetch(request) })
const runtime = ${
		provider === 'cloudflare'
			? 'createGeneratedRuntimeService({ fetch: request => generated.fetch(request) })'
			: 'createGeneratedRuntimeHttp({ origin: generatedServer.url.origin })'
	}
let trusted = await createTrustedRuntime(db, iam, authority, secret, cursorKey, runtime)
transport = createGeneratedDataEntrypoint(trusted.data)
async function signed(session: string): Promise<string> {
	const result = (await mintToken(buildServices(oauth.env), oauth.env, { app: binding.appId, session, requestId: crypto.randomUUID() })).result
	assert.ok(result.ok)
	return result.token
}
const aliceToken = await signed(alice.token), bobToken = await signed(bob.token)
async function request(path: string, token: string, input: { title: string | null; rowId: string | null; version: number | null } = { title: null, rowId: null, version: null }) {
	return trusted.frontdoor.fetch(new Request('https://workshop.example.test' + path, { method: 'POST', headers: { [PROXY_TOKEN_HEADER]: token, authorization: 'Bearer caller-secret', cookie: 'session=caller-secret', origin: 'https://workshop.example.test', 'content-type': 'application/json' }, body: JSON.stringify(input) }))
}
async function result(path: string, token: string, input?: { title: string | null; rowId: string | null; version: number | null }) {
	const response = await request(path, token, input)
	assert.equal(response.status, 200, await response.clone().text())
	return dataResultSchema.parse(await response.json())
}
try {
	const created = await result('/create', aliceToken, { title: 'Workshop A', rowId: null, version: null })
	assert.equal(created.type, 'mutation')
	if (created.type !== 'mutation') throw new Error('Missing mutation')
	const row = created.receipt.changes[0]
	assert.ok(row)
	const bobList = await result('/list', bobToken)
	assert.equal(bobList.type, 'query')
	if (bobList.type !== 'query') throw new Error('Missing query')
	assert.equal(bobList.page.rows.length, 0)
	const stolen = await request('/update', bobToken, { title: 'Stolen', rowId: row.rowId, version: row.version })
	assert.equal(stolen.status, 503)
	assert.deepEqual(await stolen.json(), { code: 'unavailable' })
	const unchanged = await result('/list', aliceToken)
	if (unchanged.type !== 'query') throw new Error('Missing query')
	assert.equal(unchanged.page.rows[0]?.values[0]?.value, 'Workshop A')
	await result('/update', aliceToken, { title: 'Workshop B', rowId: row.rowId, version: row.version })
	trusted = await createTrustedRuntime(db, iam, authority, secret, cursorKey, runtime)
	transport = createGeneratedDataEntrypoint(trusted.data)
	const listed = await result('/list', aliceToken)
	if (listed.type !== 'query') throw new Error('Missing query')
	assert.equal(listed.page.rows.length, 1)
	assert.equal(listed.page.rows[0]?.values[0]?.value, 'Workshop B')
	const updated = listed.page.rows[0]
	assert.ok(updated)
	await result('/delete', aliceToken, { title: null, rowId: updated.rowId, version: updated.version })
	const empty = await result('/list', aliceToken)
	if (empty.type !== 'query') throw new Error('Missing query')
	assert.equal(empty.page.rows.length, 0)
	await iamSql.repositories.grants.deleteGrant(alice.grant)
	assert.equal((await request('/list', aliceToken)).status, 403)
	await iamSql.repositories.sessions.revokeSessionByHash(await hashToken(bob.token))
	assert.equal((await request('/list', bobToken)).status, 403)
	const custody = JSON.stringify(sqlite.query('SELECT * FROM data_invocation_custody').all())
	assert.ok(!custody.includes(aliceToken) && !custody.includes(bobToken) && !custody.includes(secret))
	console.log('CRUD, actor isolation, live grant/session revocation and restart verified')
} finally {
	await Promise.all(audits)
	await generatedServer.stop(true)
	await dataServer.stop(true)
	await iamHttp.stop(true)
	sqlite.close()
	iamSql.sqlite.close()
}
`
}
