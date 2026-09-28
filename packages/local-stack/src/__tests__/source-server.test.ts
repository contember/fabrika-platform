import {
	buildZeropsSourceResolveRequestV2,
	buildZeropsSourceUploadRequestV2,
	createZeropsApi,
	decodeZeropsSourceErrorEnvelope,
	ZEROPS_SOURCE_RESOLVE_PATH_V2,
	ZEROPS_SOURCE_UPLOAD_PATH_V2,
	type ZeropsApi,
} from '@fabrika/provider-zerops'
import type { SourceRuntime, SourceUploadRequestInit } from '@fabrika/source-zerops'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { createGitHubDouble } from '../github-double/double'
import { githubDoubleApps, LOCAL_NOTES_REPOSITORY, notesRepositoryDescriptor, readNotesRepositoryFiles } from '../github-double/fixture'
import { LOCAL_SOURCE_CONNECTIONS, localSourceCredentialFixture } from '../source-connection-fixture'
import { createLocalSourceRuntime, githubDoubleTransport, zeropsUploadTransport } from '../source-server'
import { createZeropsEmulator } from '../zerops-emulator'

const RPC_KEY = 'local-source-rpc-key-that-is-at-least-32-characters'
const ZEROPS_TOKEN = 'local-emulator-token'
const repository = { owner: LOCAL_NOTES_REPOSITORY.owner, name: LOCAL_NOTES_REPOSITORY.name }
const descriptorSha256 = createHash('sha256').update(notesRepositoryDescriptor()).digest('hex')
const [alpha, beta] = LOCAL_SOURCE_CONNECTIONS
if (alpha === undefined || beta === undefined) throw new Error('the local source connection fixture needs two connections')

let githubServer: ReturnType<typeof Bun.serve>
let zeropsServer: ReturnType<typeof Bun.serve>
let runtime: SourceRuntime
let zerops: ZeropsApi

beforeAll(async () => {
	const env = await localSourceCredentialFixture(RPC_KEY)
	const double = await createGitHubDouble({
		apps: githubDoubleApps(env),
		repositories: [{
			...repository,
			defaultBranch: LOCAL_NOTES_REPOSITORY.defaultBranch,
			commitSha: LOCAL_NOTES_REPOSITORY.commitSha,
			files: await readNotesRepositoryFiles(),
		}],
	})
	githubServer = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (request) => double.fetch(request) })
	const emulator = await createZeropsEmulator({ token: ZEROPS_TOKEN })
	zeropsServer = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: emulator })
	const zeropsOrigin = `http://127.0.0.1:${zeropsServer.port}`
	zerops = createZeropsApi({ token: ZEROPS_TOKEN, baseUrl: `${zeropsOrigin}/api/rest/public`, sleep: async () => {} })
	runtime = await createLocalSourceRuntime({ githubDouble: `http://127.0.0.1:${githubServer.port}`, zeropsEmulator: zeropsOrigin }, { env })
})

afterAll(async () => {
	await githubServer.stop(true)
	await zeropsServer.stop(true)
})

function rpc(path: string, body: unknown): Promise<Response> {
	return runtime.service.fetch(
		new Request(`http://source.test${path}`, {
			method: 'POST',
			headers: { authorization: `Bearer ${RPC_KEY}`, 'content-type': 'application/json' },
			body: JSON.stringify(body),
		}),
	)
}

const signal = new AbortController().signal

describe('local source runtime against the GitHub double', () => {
	test("resolves the notes repository through the alpha connection's keyed binding", async () => {
		const response = await rpc(
			ZEROPS_SOURCE_RESOLVE_PATH_V2,
			buildZeropsSourceResolveRequestV2({
				runId: 'run-keyed',
				repository,
				requestedRef: 'refs/heads/main',
				expectedCommitSha: LOCAL_NOTES_REPOSITORY.commitSha,
				privateBinding: { connectionId: alpha.connectionId, installationId: alpha.installationId },
				descriptorSha256,
				signal,
			}),
		)
		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({
			protocolVersion: 2,
			runId: 'run-keyed',
			commitSha: LOCAL_NOTES_REPOSITORY.commitSha,
			descriptorSha256,
		})
	})

	test('uploads the notes tree through the codeload redirect to the emulator, which then builds it', async () => {
		const imported = await zerops.importProject({
			clientId: 'local-client',
			yaml: ['project:', '  name: source-upload', 'services:', '  - hostname: notesapi', '    type: alpine/bun@1.3'].join('\n'),
			signal,
		})
		const serviceId = imported.services[0]?.id ?? ''
		const version = await zerops.createAppVersion({ serviceId, name: 'run-keyed-upload', signal })
		const response = await rpc(
			ZEROPS_SOURCE_UPLOAD_PATH_V2,
			buildZeropsSourceUploadRequestV2({
				runId: 'run-keyed-upload',
				appVersionId: version.id,
				repository,
				commitSha: LOCAL_NOTES_REPOSITORY.commitSha,
				privateBinding: { connectionId: alpha.connectionId, installationId: alpha.installationId },
				uploadUrl: version.uploadUrl,
				descriptor: { path: 'zerops.yaml', sha256: descriptorSha256 },
				signal,
			}),
		)
		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({
			protocolVersion: 2,
			runId: 'run-keyed-upload',
			appVersionId: version.id,
			commitSha: LOCAL_NOTES_REPOSITORY.commitSha,
			descriptorSha256,
		})
		expect((await zerops.getAppVersion({ appVersionId: version.id, signal })).status).toBe('UPLOADING')
		await zerops.buildAndDeployAppVersion({ appVersionId: version.id, zeropsYaml: notesRepositoryDescriptor(), zeropsYamlSetup: 'notesapi', signal })
		expect((await zerops.getAppVersion({ appVersionId: version.id, signal })).status).toBe('ACTIVE')
	})

	test('refuses a pushed commit the repository does not have, with the commit-mismatch failure', async () => {
		const response = await rpc(
			ZEROPS_SOURCE_RESOLVE_PATH_V2,
			buildZeropsSourceResolveRequestV2({
				runId: 'run-unknown-commit',
				repository,
				requestedRef: 'refs/heads/main',
				expectedCommitSha: 'f'.repeat(40),
				privateBinding: { connectionId: alpha.connectionId, installationId: alpha.installationId },
				descriptorSha256,
				signal,
			}),
		)
		expect(response.status).toBe(409)
		expect(decodeZeropsSourceErrorEnvelope(await response.json()).error).toMatchObject({ code: 'commit_mismatch', stage: 'resolve' })
	})

	test('refuses a binding whose installation does not hold the repository', async () => {
		const response = await rpc(
			ZEROPS_SOURCE_RESOLVE_PATH_V2,
			buildZeropsSourceResolveRequestV2({
				runId: 'run-wrong-connection',
				repository,
				requestedRef: 'refs/heads/main',
				privateBinding: { connectionId: beta.connectionId, installationId: beta.installationId },
				descriptorSha256,
				signal,
			}),
		)
		expect(response.status).toBe(502)
		expect(decodeZeropsSourceErrorEnvelope(await response.json()).error.stage).toBe('resolve')
	})

	test('finds no public repository without a binding, because every double repository is private', async () => {
		const response = await rpc(
			ZEROPS_SOURCE_RESOLVE_PATH_V2,
			buildZeropsSourceResolveRequestV2({ runId: 'run-anonymous', repository, requestedRef: 'main', descriptorSha256, signal }),
		)
		expect(response.status).toBe(404)
		expect(decodeZeropsSourceErrorEnvelope(await response.json()).error.code).toBe('ref_not_found')
	})
})

describe('GitHub double transport', () => {
	test('maps the two GitHub origins onto the double and refuses every other destination', async () => {
		const seen: string[] = []
		const transport = githubDoubleTransport('http://github-double:3000', (input) => {
			seen.push(input instanceof Request ? input.url : input.toString())
			return Promise.resolve(new Response(null, { status: 204 }))
		})
		await transport('https://api.github.com/repos/a/b/commits/main?x=1')
		await transport(new Request('https://codeload.github.com/a/b/legacy.tar.gz/abc?token=t'))
		expect(seen).toEqual([
			'http://github-double:3000/repos/a/b/commits/main?x=1',
			'http://github-double:3000/codeload/a/b/legacy.tar.gz/abc?token=t',
		])
		await expect(transport('https://proxy.app-prg1.zerops.io/api/rest/object-storage/upload')).rejects.toThrow()
		await expect(transport('http://api.github.com/repos/a/b')).rejects.toThrow()
	})

	test('maps only the Zerops upload endpoint onto the emulator', async () => {
		const seen: string[] = []
		const transport = zeropsUploadTransport('http://zerops-emulator:3000', (input) => {
			seen.push(input instanceof Request ? input.url : input.toString())
			return Promise.resolve(new Response(null, { status: 200 }))
		})
		const init: SourceUploadRequestInit = { method: 'PUT', body: 'x', duplex: 'half' }
		await transport('https://proxy.app-prg1.zerops.io/api/rest/object-storage/upload?appVersionId=v&signature=s', init)
		await transport(new Request('https://proxy.app-prg1.zerops.io/api/rest/object-storage/upload?appVersionId=r&signature=s', { method: 'PUT' }), init)
		expect(seen).toEqual([
			'http://zerops-emulator:3000/api/rest/object-storage/upload?appVersionId=v&signature=s',
			'http://zerops-emulator:3000/api/rest/object-storage/upload?appVersionId=r&signature=s',
		])
		await expect(transport('https://proxy.app-prg1.zerops.io/api/rest/public/project', init)).rejects.toThrow()
		await expect(transport('https://example.test/api/rest/object-storage/upload?x=1', init)).rejects.toThrow()
	})
})
