// The builds of the platform's two images as the operator's command runs them: what is archived and uploaded, which run
// is scheduled for it, and whose digest is answered. The registry and the blobs are in memory; the archive is git's own.

import { describe, expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import type { AcrRun, AcrRunState } from '../azure/acr'
import { AzureError, AzureSignInError } from '../azure/arm'
import { type AzureImagesBuildInput, azureReleaseArchive, buildAzurePlatformImages } from '../installation/images-build'
import { azurePlatformManifest } from '../installation/platform-proxy'

const COMMIT = '0123456789abcdef0123456789abcdef01234567'
const HOSTS = { iam: 'id.apps.example.com', control: 'console.apps.example.com', operations: 'ops.apps.example.com' }
const MANIFEST = azurePlatformManifest(HOSTS, { mcp: false })
const digestOf = (repository: string) => `sha256:${(repository.endsWith('proxy') ? 'b' : 'a').repeat(64)}`

type Read = AcrRunState | Error

/** A registry in memory. Each repository's run reads as `reads` say, the last one again and again. */
function registry(reads: { readonly services?: readonly Read[]; readonly proxy?: readonly Read[] } = {}) {
	const uploads: { readonly url: string; readonly parts: Uint8Array[]; bytes: number }[] = []
	const runs = new Map<
		string,
		{ readonly image: string; readonly values: Readonly<Record<string, string>>; readonly sourcePath: string; read: number }
	>()
	const canceled: string[] = []
	const lines: string[] = []
	let time = 0
	let archives = 0
	const answer = (runId: string, state: AcrRunState): AcrRun => {
		const [repository = '', tag = ''] = runs.get(runId)?.image.split(':') ?? []
		return { runId, state, images: state === 'succeeded' ? [{ repository, tag, digest: digestOf(repository) }] : [] }
	}
	const input: AzureImagesBuildInput = {
		coordinates: { registry: 'fabrikaprod' },
		release: { commitSha: COMMIT },
		hosts: HOSTS,
		manifest: MANIFEST,
		archive: (commitSha, extra) => Promise.resolve(new TextEncoder().encode(`${commitSha} ${extra === null ? '' : `${extra.name}=${extra.text}`}`)),
		registry: {
			sourceUploadUrl: () => {
				archives += 1
				return Promise.resolve({ uploadUrl: `https://a-secret.example/${archives}`, relativePath: `source/${archives}.tar.gz` })
			},
			scheduleRun: (request) => {
				if (request.kind !== 'encodedTask') throw new Error('not a task')
				const values = Object.fromEntries(request.values.map(({ name, value }) => [name, value]))
				const runId = values['image']?.startsWith('fabrika/platform/proxy') === true ? 'proxy1' : 'services1'
				runs.set(runId, { image: values['image'] ?? '', values, sourcePath: request.sourcePath, read: 0 })
				return Promise.resolve(answer(runId, 'queued'))
			},
			getRun: (runId) => {
				const run = runs.get(runId)
				if (run === undefined) return Promise.resolve(null)
				const all = (runId === 'proxy1' ? reads.proxy : reads.services) ?? ['running', 'succeeded']
				const state = all[Math.min(run.read, all.length - 1)] ?? 'running'
				run.read += 1
				return state instanceof Error ? Promise.reject(state) : Promise.resolve(answer(runId, state))
			},
			cancelRun: (runId) => {
				canceled.push(runId)
				return Promise.resolve(true)
			},
		},
		writer: (url) => {
			const blob = { url, parts: new Array<Uint8Array>(), bytes: 0 }
			uploads.push(blob)
			return {
				partBytes: 64,
				writePart: (index, bytes) => {
					expect([index, bytes.byteLength]).toEqual([blob.parts.length, 64])
					blob.parts.push(bytes)
					return Promise.resolve()
				},
				complete: ({ last, parts, bytes }) => {
					blob.parts.push(last)
					expect(parts).toBe(blob.parts.length)
					blob.bytes = bytes
					return Promise.resolve()
				},
			}
		},
		log: (line) => void lines.push(line),
		now: () => time,
		sleep: (ms) => {
			time += ms
			return Promise.resolve()
		},
	}
	return { input, uploads, runs, canceled, lines }
}

async function failure(call: Promise<unknown>): Promise<Error> {
	try {
		await call
	} catch (error) {
		if (error instanceof Error) return error
		throw error
	}
	throw new Error('the call did not fail')
}

describe("the platform's images", () => {
	test("are each built from the commit under a tag of the run's own, the proxy's with its manifest beside it", async () => {
		const { input, uploads, runs, canceled, lines } = registry()
		expect(await buildAzurePlatformImages(input)).toEqual({
			servicesDigest: digestOf('fabrika/platform/services'),
			proxyDigest: digestOf('fabrika/platform/proxy'),
		})
		const sourceOf = (runId: string) => {
			const number = /(\d+)\.tar\.gz$/.exec(runs.get(runId)?.sourcePath ?? '')?.[1]
			const blob = uploads.find(({ url }) => url.endsWith(`/${number}`))
			const text = Buffer.concat(blob?.parts ?? []).toString()
			expect(blob?.bytes).toBe(text.length)
			return text
		}
		expect(sourceOf('services1')).toBe(`${COMMIT} `)
		expect(sourceOf('proxy1')).toBe(`${COMMIT} proxy.manifest.json=${MANIFEST.json}`)
		expect(runs.get('proxy1')?.values['issuerHost']).toBe(HOSTS.iam)
		const tags = [...runs.values()].map(({ image }) => image.split(':')[1])
		expect(new Set(tags).size).toBe(2)
		for (const tag of tags) expect(tag).toStartWith(`${COMMIT}-`)
		expect(canceled).toEqual([])
		expect(lines.join('\n')).not.toContain('a-secret')
	})

	test('one that fails cancels the other, and is the error', async () => {
		const { input, canceled } = registry({ services: ['running'], proxy: ['running', 'failed'] })
		const { message } = await failure(buildAzurePlatformImages(input))
		expect(message).toContain("the proxy image's registry run proxy1 ended as failed")
		expect(message).toContain('az acr task logs --registry fabrikaprod --run-id proxy1')
		expect(canceled).toEqual(['services1'])
	})

	test('a read that failed for a moment is repeated; a lost sign-in ends both at once', async () => {
		const busy = new AzureError('Runs.Get', 'ServiceUnavailable', 503, null, true)
		await buildAzurePlatformImages(registry({ services: [busy, 'succeeded'] }).input)
		const { input, canceled } = registry({ services: ['running'], proxy: [new AzureSignInError('sign in')] })
		expect(await failure(buildAzurePlatformImages(input))).toBeInstanceOf(AzureSignInError)
		expect(canceled.sort()).toEqual(['proxy1', 'services1'])
	})

	test('a run that never ends stops at the deadline, and one that names no digest is no image', async () => {
		const endless = registry({ services: ['running'], proxy: ['succeeded'] })
		expect((await failure(buildAzurePlatformImages(endless.input))).message).toContain('did not end in 45 minutes')
		expect(endless.canceled).toEqual(['services1'])
		const { input } = registry()
		const nameless: AzureImagesBuildInput = {
			...input,
			registry: { ...input.registry, getRun: async (runId) => ({ runId, state: 'succeeded', images: [] }) },
		}
		expect((await failure(buildAzurePlatformImages(nameless))).message).toContain('names no digest')
	})

	test('a stop is noticed while a build is waited for, not at the next read', async () => {
		const stop = new AbortController()
		const { input, canceled } = registry({ services: ['running'], proxy: ['running'] })
		const sleep = () => {
			queueMicrotask(() => stop.abort(new Error('stopped by the operator')))
			return new Promise<void>(() => {})
		}
		expect((await failure(buildAzurePlatformImages({ ...input, sleep, signal: stop.signal }))).message).toBe('stopped by the operator')
		expect(canceled.sort()).toEqual(['proxy1', 'services1'])
	})

	test("the caller's own stop ends both and is the error", async () => {
		const stop = new AbortController()
		const { input, canceled } = registry({ services: ['running'], proxy: ['running'] })
		const sleep = () => {
			stop.abort(new Error('stopped by the operator'))
			return Promise.resolve()
		}
		expect((await failure(buildAzurePlatformImages({ ...input, sleep, signal: stop.signal }))).message).toBe('stopped by the operator')
		expect(canceled.sort()).toEqual(['proxy1', 'services1'])
	})
})

describe('the archive', () => {
	const ROOT = fileURLToPath(new URL('../../../..', import.meta.url))
	const signal = new AbortController().signal

	test('is the commit at its root, with the one file beside it', async () => {
		const git = Bun.spawnSync(['git', '-C', ROOT, 'rev-parse', 'HEAD'])
		const archive = await azureReleaseArchive(ROOT)(git.stdout.toString().trim(), { name: 'proxy.manifest.json', text: MANIFEST.json }, signal)
		const files = await new Bun.Archive(archive).files()
		// With the commit's line endings, where the machine's git has `core.autocrlf` too.
		expect(await files.get('packages/proxy/Dockerfile')?.text()).toMatch(/^[^\r]+$/)
		expect(await files.get('proxy.manifest.json')?.text()).toBe(MANIFEST.json)
	})

	test('of a commit the checkout lacks is an error that says so', async () => {
		expect((await failure(azureReleaseArchive(ROOT)('f'.repeat(40), null, signal))).message).toContain('the checkout needs that commit')
	})
})
