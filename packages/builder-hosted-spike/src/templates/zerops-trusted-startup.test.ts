import { parseInspectDataAuthorityEnrollmentInput } from '@fabrika/auth-core'
import { PostgresDatabase } from '@fabrika/platform-node'
import { expect, test } from 'bun:test'
import { z } from 'zod'
import { hasPostgres, postgresUrl } from '../../../platform-node/src/__tests__/helpers/postgres'
import { parseZeropsCompiledCandidateProbe, ZEROPS_TRUSTED_STARTUP_MANIFEST_PATH } from '../../../provider-zerops/src/trusted-startup'
import { materializeEmittedZeropsListener } from '../testing/emitted-zerops-listener'
import { emittedZeropsStartupFixtureSource } from '../testing/emitted-zerops-startup'
import { TrustedCompiler } from '../trusted-compiler'
import { trustedCompilerFixture } from '../trusted-compiler.test'

async function readCompilation() {
	const h = await trustedCompilerFixture('zerops')
	try {
		const authority = h.zeropsAuthority, action = h.definition.actions[0], access = action?.access[0]
		if (!authority || !action || !access) throw new Error('Read compiler fixture unavailable')
		const query = {
			entityId: access.entityId,
			fields: access.readFields,
			where: { all: [] },
			orderBy: [],
			relations: [],
			count: false,
			page: { limit: 25, cursor: null },
		}
		const revision = await h.store.applyChanges(
			h.project.id,
			h.revision.id,
			[{
				path: 'src/server.ts',
				content: `import type { GeneratedDataClient } from '@fabrika/data-core'
export default { async fetch(_request: Request, data: GeneratedDataClient) { return Response.json(await data.query(${JSON.stringify(query)})) } }
`,
			}],
			h.revision.plan,
			'employee',
			h.definition,
		)
		await authority.allocateRevision(revision)
		const compiler = new TrustedCompiler({
			store: h.store,
			organizationId: h.registration.binding.organizationId,
			registrations: [{
				...h.registration,
				deployment: { ...h.registration.deployment, mode: 'full', routes: [{ path: '/health', method: 'GET', actionId: action.id }] },
			}],
			resolveZeropsAllocation: authority.resolveZeropsAllocation,
			proxyArtifactBindings: authority.proxyArtifactBindings,
		})
		const compiled = await compiler.compile({ ...h.input, revisionId: revision.id, revisionDigest: revision.digest, modelFiles: revision.files })
		return { h, revision, compiled, query, action }
	} catch (error) {
		await h.close()
		throw error
	}
}

test('Zerops sealed candidate metadata pins original read coordinates and deploys only the trusted manifest', async () => {
	const f = await readCompilation()
	try {
		const placementFile = f.compiled.compiledFiles.find(file => file.path === '.fabrika/placement.json')
		const runtime = f.compiled.compiledFiles.find(file => file.path === '.fabrika/runtime/config.ts')
		const descriptor = f.compiled.compiledFiles.find(file => file.path === 'zerops.yaml')
		if (!placementFile || !runtime || !descriptor) throw new Error('Sealed compiler output unavailable')
		const metadata = z.object({ authorityInspection: z.unknown(), candidateProbe: z.unknown() }).parse(JSON.parse(placementFile.content))
		const probe = parseZeropsCompiledCandidateProbe(metadata.candidateProbe)
		const originalInspection = parseInspectDataAuthorityEnrollmentInput(metadata.authorityInspection)
		if (!originalInspection) throw new Error('Original inspection metadata unavailable')
		expect(probe.inspectionInput).toEqual(originalInspection)
		expect(probe.inspectionInput.target.revisionId).toBe(f.revision.id)
		expect(probe.health).toEqual({ path: '/health', actionId: f.action.id, input: {}, query: f.query })
		expect(runtime.content).toContain(JSON.stringify(probe))
		expect(descriptor.content.split(ZEROPS_TRUSTED_STARTUP_MANIFEST_PATH)).toHaveLength(2)
		expect(f.compiled.compiledFiles.some(file => file.path === ZEROPS_TRUSTED_STARTUP_MANIFEST_PATH)).toBe(false)
	} finally {
		await f.h.close()
	}
})

test.skipIf(!hasPostgres)(
	'default emitted Zerops startup mounts from its bounded own manifest and performs real IAM/generated/Postgres health',
	async () => {
		if (!postgresUrl) throw new Error('Postgres configuration unavailable')
		const f = await readCompilation()
		const schema = `startup_listener_${crypto.randomUUID().replaceAll('-', '')}`
		const admin = PostgresDatabase.connect(postgresUrl)
		let database: PostgresDatabase | undefined
		let listener: Awaited<ReturnType<typeof materializeEmittedZeropsListener>> | undefined
		let created = false
		try {
			const migration = f.compiled.compiledFiles.find(file => file.path === 'migrations/0001_fresh_preview.sql')
			const descriptor = f.compiled.compiledFiles.find(file => file.path === 'zerops.yaml')
			if (!migration || !descriptor) throw new Error('Compiled native installation unavailable')
			await admin.prepare(`CREATE SCHEMA ${schema}`).run()
			created = true
			const url = new URL(postgresUrl)
			url.searchParams.set('options', `-c search_path=${schema}`)
			database = PostgresDatabase.connect(url.href)
			await database.prepare(migration.content).run()
			listener = await materializeEmittedZeropsListener({ compiledFiles: f.compiled.compiledFiles, modelFiles: f.revision.files })
			const result = await listener.run({
				environment: {
					contract: listener.contract,
					credentials: {
						FABRIKA_DATABASE_URL: url.href,
						FABRIKA_CURSOR_KEY: 'private-cursor-key-'.repeat(3),
						FABRIKA_IAM_RPC_KEY: 'private-iam-rpc-key-'.repeat(3),
						FABRIKA_DATA_IAM_KEY: 'private-data-iam-key-'.repeat(3),
						FABRIKA_CANDIDATE_PROBE_KEY: 'private-rollout-key-'.repeat(3),
						FABRIKA_DATA_INSPECTION_KEY: 'private-inspection-key-'.repeat(3),
						FABRIKA_PROBE_SOURCE_KEY: 'child-overwritten-by-real-operator-issue-key',
					},
				},
				source: `import assert from 'node:assert/strict'
import { spyOn } from 'bun:test'
import { writeFile, rm } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { HttpIamRpc } from '@fabrika/auth'
import { createGeneratedDataHttpTransport } from '@fabrika/data-core'
import { ZEROPS_TRUSTED_STARTUP_MANIFEST_MAX_BYTES } from '@fabrika/provider-zerops/trusted-startup'
import { parseZeropsCandidateReceipt } from '@fabrika/provider-zerops/candidate-verifier'
import { generatedHandler } from './.fabrika/runtime/generated'
import { installedCandidateOptions } from './.fabrika/runtime/trusted-startup'
${emittedZeropsStartupFixtureSource({ compiledFiles: f.compiled.compiledFiles, modelFiles: f.revision.files })}
let inspectionCalls = 0, mintCalls = 0, generatedCalls = 0, dataCalls = 0
const nativeFetch = globalThis.fetch
const generated = generatedHandler(createGeneratedDataHttpTransport({ endpoint: dataEndpoint }))
const generatedServer = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => { generatedCalls++; return generated.fetch(request) } })
const http = spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
 const request = input instanceof Request ? input : new Request(input, init), url = new URL(request.url)
 if (url.origin === issuer) {
  if (url.pathname === '/data-authority-inspection/inspectEnrollment') { inspectionCalls++; return handleDataAuthorityInspectionHttp(request, fixture.env) }
  if (url.pathname.startsWith('/data-authority/')) return handleDataAuthorityHttp(request, fixture.env)
  if (url.pathname.startsWith('/rpc/')) { if (url.pathname === '/rpc/mintFromKey') mintCalls++; return handleRpcHttp(request, iam, process.env.FABRIKA_IAM_RPC_KEY ?? '') }
 }
 if (url.origin === generatedOrigin) return nativeFetch(new Request(new URL(url.pathname + url.search, generatedServer.url), request))
 if (url.href === dataEndpoint) { dataCalls++; return nativeFetch('http://127.0.0.1:8080/data', { method: request.method, headers: request.headers, body: request.body, signal: request.signal }) }
 throw new Error('Unexpected external HTTP')
})
const serve = spyOn(Bun, 'serve')
const entry = pathToFileURL(process.cwd() + '/.fabrika/runtime/trusted-entry.ts').href
const entrySource = await Bun.file('./.fabrika/runtime/trusted-entry.ts').text()
let stop: (() => Promise<void>) | undefined
function entryModule(value: unknown): value is { stop(): Promise<void> } {
 return typeof value === 'object' && value !== null && 'stop' in value && typeof value.stop === 'function'
}
try {
 await rm(ZEROPS_TRUSTED_STARTUP_MANIFEST_PATH, { force: true })
 await writeFile('./.fabrika/runtime/trusted-entry-missing.ts', entrySource)
 await assert.rejects(import(pathToFileURL(process.cwd() + '/.fabrika/runtime/trusted-entry-missing.ts').href), /Installed candidate startup unavailable/)
 assert.equal(serve.mock.calls.length, 0)
 assert.equal(inspectionCalls, 0)
 await writeFile(ZEROPS_TRUSTED_STARTUP_MANIFEST_PATH, ' '.repeat(ZEROPS_TRUSTED_STARTUP_MANIFEST_MAX_BYTES + 1))
 await writeFile('./.fabrika/runtime/trusted-entry-oversize.ts', entrySource)
 await assert.rejects(import(pathToFileURL(process.cwd() + '/.fabrika/runtime/trusted-entry-oversize.ts').href), /Installed candidate startup unavailable/)
 assert.equal(serve.mock.calls.length, 0)
 for (const value of [
  { ...installed, kernel: { ...installed.kernel, definitionDigest: 'f'.repeat(64) }, enrollment: { ...installed.enrollment, actionModelDigest: 'f'.repeat(64) } },
  { ...installed, health: { ...installed.health, path: '/foreign-health' } },
  { ...installed, health: { ...installed.health, query: { ...installed.health.query, page: { limit: 24, cursor: null } } } },
  { ...installed, candidate: { ...installed.candidate, trustedServiceId: 'foreign-service' } },
  { ...installed, candidate: { ...installed.candidate, appId: 'foreign-app' } },
  { ...installed, inspection: { ...installed.inspection, input: { ...installed.inspection.input, source: { app: 'foreign-app', audience: 'foreign-app' } } } },
 ]) {
  await writeFile(ZEROPS_TRUSTED_STARTUP_MANIFEST_PATH, JSON.stringify(value))
  await assert.rejects(installedCandidateOptions(new HttpIamRpc({ origin: issuer, key: process.env.FABRIKA_IAM_RPC_KEY ?? '' })), /Installed candidate startup unavailable/)
 }
 assert.equal(inspectionCalls, 0)
 assert.equal(mintCalls, 0)
 await writeFile(ZEROPS_TRUSTED_STARTUP_MANIFEST_PATH, JSON.stringify(installed))
 const started: unknown = await import(entry).catch(() => { throw new Error('Default entry startup failed after inspection=' + inspectionCalls + ', mint=' + mintCalls) })
 assert.ok(entryModule(started))
 stop = started.stop
 assert.equal(serve.mock.calls.length, 1)
 assert.equal(inspectionCalls, 1)
 assert.equal(mintCalls, 0)
 const body = { candidate: installed.candidate, kernel: installed.kernel, enrollment: installed.enrollment, challenge: uuidv7() }
 async function call(value: unknown = body, host = privateCandidateHost, key = process.env.FABRIKA_CANDIDATE_PROBE_KEY) {
  return nativeFetch('http://127.0.0.1:8080/__fabrika/private/candidate-probe', { method: 'POST',
   headers: { host: host ?? '', 'content-type': 'application/json', 'x-fabrika-rollout-key': key ?? '' }, body: JSON.stringify(value) })
 }
 assert.equal((await call(body, 'foreign:8080')).status, 404)
 assert.equal((await call(body, privateCandidateHost, 'wrong-private-key')).status, 404)
 assert.equal((await call({ ...body, candidate: { ...body.candidate, trustedVersionId: 'foreign-version' } })).status, 404)
 assert.equal((await call({ ...body, candidate: { ...body.candidate, sourceDescriptorSha256: 'f'.repeat(64) } })).status, 404)
 assert.equal((await call({ ...body, candidate: { ...body.candidate, sourceIdentity: { ...body.candidate.sourceIdentity, compilationDigest: 'f'.repeat(64) } } })).status, 404)
 assert.equal(inspectionCalls, 1)
 assert.equal(mintCalls, 0)
 const response = await call()
 assert.equal(response.status, 200)
 assert.equal(response.headers.get('cache-control'), 'no-store')
 const proof = parseZeropsCandidateReceipt(await response.json())
 assert.equal(proof.proof.trustedVersion, installed.candidate.trustedVersionId)
 assert.equal(proof.proof.generatedVersion, installed.candidate.generatedVersionId)
 assert.equal(proof.proof.iamGeneration, installed.enrollment.iamGeneration)
 assert.equal(generatedCalls, 1)
 assert.equal(dataCalls, 1)
 assert.equal(mintCalls, 1)
 assert.equal(inspectionCalls, 3)
 const nativeService = await new HttpIamRpc({ origin: issuer, key: process.env.FABRIKA_IAM_RPC_KEY ?? '' }).mintFromKey({ app: binding.appId, key: issued.token, requestId: uuidv7() })
 assert.ok(nativeService.ok)
 const publicResponse = await nativeFetch('http://127.0.0.1:8080/health', { headers: { 'x-fabrika-token': nativeService.token } })
 assert.equal(publicResponse.status, 403)
 assert.equal(generatedCalls, 1)
 const runtimeDatabase = new Bun.SQL(process.env.FABRIKA_DATABASE_URL ?? '')
 try {
  await runtimeDatabase.unsafe('UPDATE data_dataset_state SET execution_fence = execution_fence + 1 WHERE dataset_id = $1', [binding.datasetId])
  assert.equal((await call()).status, 404)
  assert.equal(generatedCalls, 1)
  await runtimeDatabase.unsafe('UPDATE data_dataset_state SET execution_fence = $1 WHERE dataset_id = $2', [binding.executionFence, binding.datasetId])
 } finally { await runtimeDatabase.close() }
 process.env.FABRIKA_PROBE_SOURCE_KEY = 'forged-distinct-private-source-key-'.repeat(2)
 const invalidSource = await installedCandidateOptions(new HttpIamRpc({ origin: issuer, key: process.env.FABRIKA_IAM_RPC_KEY ?? '' }))
 await assert.rejects(invalidSource.sourceJwt(AbortSignal.timeout(5000)), /Candidate source identity unavailable/)
 process.env.FABRIKA_PROBE_SOURCE_KEY = issued.token
 await fixture.repositories.credentials.revokeCredential(issued.id)
 assert.equal((await call()).status, 404)
 assert.equal(generatedCalls, 1)
 fixture.env.DATA_AUTHORITY_INSPECTION_CONFIG = '[]'
 assert.equal((await call()).status, 404)
 await assert.rejects(installedCandidateOptions(new HttpIamRpc({ origin: issuer, key: process.env.FABRIKA_IAM_RPC_KEY ?? '' })), /Installed candidate startup unavailable/)
 assert.equal(generatedCalls, 1)
} finally {
 await stop?.()
 serve.mockRestore()
 await generatedServer.stop(true)
 http.mockRestore()
 await Promise.all(audits)
 iamHarness.sqlite.close()
}
`,
			})
			if (result.exitCode !== 0) throw new Error(`Emitted candidate startup witness failed: ${result.stdout}${result.stderr}`)
			expect(result.exitCode).toBe(0)
		} finally {
			await listener?.close()
			await database?.close()
			if (created) await admin.prepare(`DROP SCHEMA ${schema} CASCADE`).run()
			await admin.close()
			await f.h.close()
		}
	},
	60_000,
)
