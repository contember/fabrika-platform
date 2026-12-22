// A namespace proxy's build over fakes of the registry and Control's upload: the pinned commit archived with the members'
// manifest, the attempt recorded once its run has a name, and the image taken from the run's own output alone.

import { sha256Hex } from '@fabrika/auth-core'
import { type ProviderDeploymentNamespace, ProviderNamespaceError, type ProviderNamespaceMember } from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import type { AcrImage, AcrRun, AcrRunRequest } from '../azure/acr'
import { AzureError } from '../azure/arm'
import type { BlobBlockWriter } from '../azure/blob-upload'
import type { AzureNamespaceTarget } from '../codecs'
import { AZURE_PROXY_BUILD_FAILED, azureProxyManifestFile, followAzureProxyBuild, startAzureProxyBuild } from '../proxy-attempt'
import { INSTALLATION, member, namespaceOf, PLANNED, PROXY_REPOSITORY, PROXY_SOURCE, recorder, targetOf } from './helpers/namespace-proxy'

const TOKEN = '0f8fad5b-d9cb-469f-a165-70867728950e'
const DIGEST = `sha256:${'a'.repeat(64)}`
const MEMBERS = [member()]
const MANIFEST_SHA256 = sha256Hex(azureProxyManifestFile('shared', MEMBERS))
const BUILDING: AzureNamespaceTarget = { ...PLANNED, proxyBuildToken: TOKEN, proxyBuildManifestSha256: MANIFEST_SHA256, proxyRunId: 'cf1' }
const BUILT: AzureNamespaceTarget = { ...PLANNED, proxyImageDigest: DIGEST, proxyImageManifestSha256: MANIFEST_SHA256 }
const writer: BlobBlockWriter = { partBytes: 4, writePart: async () => {}, complete: async () => {}, abort: async () => {} }

function setup(change: { uploadedCommit?: string; uploadedSha256?: string; run?: AcrRun | null; scheduleError?: AzureError } = {}) {
	const calls: string[] = []
	const events = recorder(calls)
	const requests: AcrRunRequest[] = []
	const manifests: string[] = []
	const base = { installation: INSTALLATION, proxySource: PROXY_SOURCE, events, signal: new AbortController().signal }
	const start = (target: AzureNamespaceTarget, members: readonly ProviderNamespaceMember[] = MEMBERS) =>
		startAzureProxyBuild({
			...base,
			namespace: namespaceOf(target),
			members,
			clients: {
				acr: {
					sourceUploadUrl: async () => ({ uploadUrl: 'https://store.blob.core.windows.net/c/b?sig=never-shown', relativePath: 'source/abc.tar.gz' }),
					scheduleRun: async (request) => {
						calls.push('scheduleRun')
						requests.push(request)
						if (change.scheduleError !== undefined) throw change.scheduleError
						return change.run === undefined ? { runId: 'cf2', state: 'queued', images: [] } : change.run
					},
					cancelRun: async (runId) => {
						calls.push(`cancelRun ${runId}`)
						throw new Error('a cancel that fails changes nothing')
					},
				},
				blobWriter: () => writer,
			},
			source: {
				upload: async ({ repository, commitSha, dataFile, parts }) => {
					calls.push(`upload ${repository.owner}/${repository.name}@${commitSha} ${dataFile.path}${parts === writer ? '' : ' elsewhere'}`)
					manifests.push(dataFile.contents)
					return { commitSha: change.uploadedCommit ?? commitSha, dataFileSha256: change.uploadedSha256 ?? sha256Hex(dataFile.contents) }
				},
			},
			newToken: () => TOKEN,
		})
	const follow = (target: AzureNamespaceTarget, run: AcrRun | null) =>
		followAzureProxyBuild({ ...base, namespace: namespaceOf(target), clients: { acr: { getRun: async () => run } } })
	return { calls, events, requests, manifests, start, follow }
}

async function failure(call: Promise<unknown>): Promise<ProviderNamespaceError> {
	const error: unknown = await call.then(() => null, (caught: unknown) => caught)
	if (error instanceof ProviderNamespaceError) return error
	throw new Error('the call did not fail as a namespace does')
}
const recordedOf = (namespace: ProviderDeploymentNamespace) => targetOf(namespace)

describe("the start of a namespace proxy's build", () => {
	test("archives the pinned commit with the members' manifest and records the run it got", async () => {
		const { calls, events, requests, manifests, start } = setup()
		const recorded = recordedOf(await start({ ...PLANNED, proxyCommitSha: 'e'.repeat(40) }))
		expect(calls).toEqual([
			'boundary',
			// The namespace's own pin, which is older than the installation's.
			`upload contember/fabrika-platform@${'e'.repeat(40)} proxy.manifest.json`,
			'boundary',
			'scheduleRun',
			'checkpoint',
		])
		expect(manifests).toEqual([azureProxyManifestFile('shared', MEMBERS)])
		expect(requests[0]).toMatchObject({
			sourcePath: 'source/abc.tar.gz',
			values: [{ name: 'image', value: `${PROXY_REPOSITORY}:run-${TOKEN}`, secret: false }],
		})
		expect(recorded).toMatchObject({ proxyBuildToken: TOKEN, proxyBuildManifestSha256: MANIFEST_SHA256, proxyRunId: 'cf2' })
		expect(events.targets).toEqual([recorded])
	})

	test('starts nothing where the image or the build is of this manifest already', async () => {
		for (const target of [BUILT, BUILDING]) {
			const { calls, start } = setup()
			expect(recordedOf(await start(target))).toEqual(target)
			expect(calls).toEqual([])
		}
	})

	test('another manifest is another build, and the one it replaces is cancelled once the new one is recorded', async () => {
		const { calls, start } = setup()
		const recorded = recordedOf(await start({ ...BUILT, ...BUILDING }, [member({ domain: 'other.example.com' })]))
		expect(calls.slice(-2)).toEqual(['checkpoint', 'cancelRun cf1'])
		expect(recorded.proxyRunId).toBe('cf2')
		expect(recorded.proxyBuildManifestSha256).not.toBe(MANIFEST_SHA256)
		// The image that serves stays recorded until the new one is built.
		expect(recorded.proxyImageDigest).toBe(DIGEST)
	})

	test('an archive of another commit or manifest is never built', async () => {
		for (const change of [{ uploadedCommit: 'f'.repeat(40) }, { uploadedSha256: 'f'.repeat(64) }]) {
			const { calls, start } = setup(change)
			expect((await failure(start(PLANNED))).message).toContain("not the namespace's pinned commit with this manifest")
			expect(calls).not.toContain('scheduleRun')
		}
	})

	test('a run whose name was lost is recorded nowhere, and the next pass may build again', async () => {
		const lost = [setup({ run: null }), setup({ scheduleError: new AzureError('Registries.ScheduleRun', 'timeout', 0, null, true) })]
		for (const { events, start } of lost) {
			const error = await failure(start(PLANNED))
			expect(error.retryable).toBe(true)
			expect(error.message).not.toContain('never-shown')
			expect(events.targets).toEqual([])
		}
	})
})

describe("a namespace proxy's build in flight", () => {
	const image: AcrImage = { repository: PROXY_REPOSITORY, tag: `run-${TOKEN}`, digest: DIGEST }
	const run = (state: AcrRun['state'], images: readonly AcrImage[] = []): AcrRun => ({ runId: 'cf1', state, images })

	test('is waited for, and its image is the digest its own run answered for its own tag', async () => {
		const { calls, follow } = setup()
		for (const state of ['queued', 'running'] as const) expect((await follow(BUILDING, run(state))).state).toBe('pending')
		expect(calls).toEqual([])
		// An application's build may push into the proxy's repository too: only this run's image under this tag is taken.
		const others: readonly AcrImage[] = [
			{ ...image, tag: 'run-of-another', digest: `sha256:${'1'.repeat(64)}` },
			{ ...image, repository: 'fabrika/apps/notes/prod', digest: `sha256:${'2'.repeat(64)}` },
		]
		const { state, namespace } = await follow(BUILDING, run('succeeded', [...others, image]))
		expect(state).toBe('built')
		expect(recordedOf(namespace)).toEqual(BUILT)
		expect((await failure(setup().follow(BUILDING, run('succeeded', others)))).message).toContain('names no image')
	})

	test('ended without an image or unknown to the registry, it is cleared, so the next start builds again', async () => {
		for (const ended of [run('failed'), run('canceled'), run('timedOut'), run('succeeded'), null]) {
			const { events, follow } = setup()
			const error = await failure(follow({ ...BUILT, ...BUILDING }, ended))
			expect(error).toMatchObject({ code: AZURE_PROXY_BUILD_FAILED, retryable: false })
			expect(events.targets).toEqual([BUILT])
		}
	})
})
