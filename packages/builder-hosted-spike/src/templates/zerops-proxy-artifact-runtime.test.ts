import { PostgresDatabase } from '@fabrika/platform-node'
import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { hasPostgres, postgresUrl } from '../../../platform-node/src/__tests__/helpers/postgres'
import { materializeEmittedZeropsListener } from '../testing/emitted-zerops-listener'
import { emittedZeropsStartupFixtureSource } from '../testing/emitted-zerops-startup'
import { TrustedCompiler } from '../trusted-compiler'
import { trustedCompilerFixture } from '../trusted-compiler.test'

test.skipIf(!hasPostgres)('emitted Zerops private listener serves loaded baked proxy custody and refuses retargeting', async () => {
	if (!postgresUrl) throw new Error('Postgres configuration unavailable')
	const h = await trustedCompilerFixture('zerops')
	const root = join(import.meta.dir, '../../../..')
	let listener: Awaited<ReturnType<typeof materializeEmittedZeropsListener>> | undefined
	const schema = `proxy_listener_${crypto.randomUUID().replaceAll('-', '')}`
	const admin = PostgresDatabase.connect(postgresUrl)
	let database: PostgresDatabase | undefined
	let created = false
	try {
		const authority = h.zeropsAuthority
		const action = h.definition.actions[0]
		if (!authority || !action) throw new Error('Zerops compiler authority unavailable')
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
		const { compiledFiles } = await compiler.compile(h.input)
		const migration = compiledFiles.find(file => file.path === 'migrations/0001_fresh_preview.sql')
		if (!migration) throw new Error('Compiled PostgreSQL migration unavailable')
		await admin.prepare(`CREATE SCHEMA ${schema}`).run()
		created = true
		const url = new URL(postgresUrl)
		url.searchParams.set('options', `-c search_path=${schema}`)
		database = PostgresDatabase.connect(url.href)
		await database.prepare(migration.content).run()
		listener = await materializeEmittedZeropsListener({ compiledFiles, modelFiles: h.revision.files })
		const result = await listener.run({
			environment: {
				contract: listener.contract,
				credentials: {
					FABRIKA_DATABASE_URL: url.href,
					FABRIKA_CURSOR_KEY: 'private-cursor-key-'.repeat(3),
					FABRIKA_IAM_RPC_KEY: 'private-iam-rpc-key-'.repeat(3),
					FABRIKA_DATA_IAM_KEY: 'private-data-iam-key-'.repeat(3),
					FABRIKA_CANDIDATE_PROBE_KEY: 'private-proxy-rollout-key-'.repeat(3),
					FABRIKA_DATA_INSPECTION_KEY: 'private-inspection-key-'.repeat(3),
					FABRIKA_PROBE_SOURCE_KEY: 'child-overwritten-by-real-operator-issue-key',
				},
			},
			source: `import assert from 'node:assert/strict'
import { spyOn } from 'bun:test'
import { writeFile } from 'node:fs/promises'
import { buildHostedDefaultCaddyConfigJson, createHostedProxyService } from ${JSON.stringify(join(root, 'packages/proxy/src/hosted-artifact'))}
import { proxyArtifactBinding } from './.fabrika/runtime/config'
${emittedZeropsStartupFixtureSource({ compiledFiles, modelFiles: h.revision.files })}
assert.ok(proxyArtifactBinding && privateCandidateHost)
const manifestJson = '{"apps":[]}'
const caddyConfigJson = buildHostedDefaultCaddyConfigJson(manifestJson)
const artifact = { format: 'fabrika-proxy-artifact-v1', state: 'verified', manifestJson,
	proxyBuildCommitSha: 'a'.repeat(40), caddyConfigJson, authPort: 9000 } satisfies Parameters<typeof createHostedProxyService>[0]
const autosave = './loaded-caddy.json'
await writeFile(autosave, caddyConfigJson)
const proxy = createHostedProxyService(artifact, () => { throw new Error('Proxy authorization must not run') }, autosave)
let upstreamRequests = 0
const nativeFetch = globalThis.fetch
const externalHttp = spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
	const request = input instanceof Request ? input : new Request(input, init)
	const url = new URL(request.url)
	if (url.origin === issuer) {
		if (url.pathname === '/data-authority-inspection/inspectEnrollment') return handleDataAuthorityInspectionHttp(request, fixture.env)
		if (url.pathname.startsWith('/rpc/')) return handleRpcHttp(request, iam, process.env.FABRIKA_IAM_RPC_KEY ?? '')
		throw new Error('Unexpected IAM request')
	}
	assert.equal(request.url, 'http://' + proxyArtifactBinding.proxyHostname + ':8081/__fabrika/private/proxy-artifact')
	assert.equal(request.method, 'GET')
	assert.equal(request.redirect, 'error')
	upstreamRequests++
	return proxy(request)
})
await writeFile(ZEROPS_TRUSTED_STARTUP_MANIFEST_PATH, JSON.stringify(installed))
const { stop } = await import('./.fabrika/runtime/trusted-entry')
try {
	const key = process.env.FABRIKA_CANDIDATE_PROBE_KEY
	assert.ok(key)
	const coordinates = { namespaceId: proxyArtifactBinding.namespaceId, projectId: proxyArtifactBinding.projectId,
		proxyServiceId: proxyArtifactBinding.proxyServiceId, proxyVersionId: 'recorded-proxy-version' }
	const path = '/__fabrika/private/proxy-artifact-inspect'
	async function call(body: unknown = coordinates, origin = 'http://' + privateCandidateHost, presented = key) {
		return nativeFetch('http://127.0.0.1:8080' + path, { method: 'POST',
			headers: { host: new URL(origin).host, 'content-type': 'application/json', 'x-fabrika-rollout-key': presented }, body: JSON.stringify(body) })
	}
	const response = await call()
	assert.equal(response.status, 200)
	assert.equal(response.headers.get('cache-control'), 'no-store')
	const proof: unknown = await response.json()
	assert.deepEqual(proof, { format: artifact.format, state: artifact.state, manifestJson, proxyBuildCommitSha: artifact.proxyBuildCommitSha, caddyConfigJson })
	assert.equal((await call(coordinates, 'http://' + privateCandidateHost, 'wrong-private-key')).status, 401)
	assert.equal((await call(coordinates, 'https://public.example.com')).status, 404)
	assert.equal((await call(coordinates, 'http://foreigntrusted:8080')).status, 404)
	for (const body of [{ ...coordinates, namespaceId: 'foreign-namespace' }, { ...coordinates, projectId: 'foreign-project' },
		{ ...coordinates, proxyServiceId: 'foreign-proxy' }, { ...coordinates, proxyHostname: 'caller-selected' },
		{ ...coordinates, padding: 'a'.repeat(4096) }]) assert.equal((await call(body)).status, 503)
	assert.equal(upstreamRequests, 1)
	await writeFile(autosave, '{}')
	assert.equal((await call()).status, 503)
	assert.equal(upstreamRequests, 2)
} finally { await stop(); externalHttp.mockRestore(); await Promise.all(audits); iamHarness.sqlite.close() }
`,
		})
		if (result.exitCode !== 0) throw new Error(`Emitted proxy listener witness failed: ${result.stdout}${result.stderr}`)
		expect(result.exitCode).toBe(0)
	} finally {
		await database?.close()
		if (created) await admin.prepare(`DROP SCHEMA ${schema} CASCADE`).run()
		await admin.close()
		await h.close()
		await listener?.close()
	}
}, 30_000)
