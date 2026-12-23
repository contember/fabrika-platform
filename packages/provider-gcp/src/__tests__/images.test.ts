// The platform's two images: their recipes, what is archived and uploaded, which build is created for it and whose digest
// is answered. Archives, the bucket and Cloud Build are in memory. What the built image holds is CI's
// `platform-image:check` (`helpers/platform-image-check.ts`), which needs docker.

import { describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import { GCP_DATABASE_CA_FILE } from '../application-database'
import type { CloudBuild, CloudBuildRequest, CloudBuildState } from '../google/cloud-build'
import { GoogleError } from '../google/rest'
import type { StoragePartWriter } from '../google/storage'
import {
	buildGcpPlatformImages,
	GCP_PLATFORM_PROXY_BUILD_SCRIPT,
	GCP_SERVICES_AUTHORITIES_PATH,
	GCP_SERVICES_BUILD_SCRIPT,
	GCP_SERVICES_DOCKERFILE,
	type GcpImagesBuildInput,
	gcpPlatformManifest,
} from '../installation/images'
import { GCP_PROXY_DOCKERFILE, gcpTrustedProxies } from '../proxy-build'
import { TEST_AUTHORITY } from './helpers/certificates'
import { COORDINATES } from './helpers/coordinates'
import { fakeDatabases } from './helpers/fake-databases'

const ROOT = resolve(import.meta.dir, '..', '..', '..', '..')
const COMMIT = '0123456789abcdef0123456789abcdef01234567'
const HOSTS = { iam: 'id.example.com', control: 'fabrika.example.com', operations: 'ops.example.com' }
const MANIFEST = gcpPlatformManifest(HOSTS, { mcp: false })
const IMAGES = 'europe-west3-docker.pkg.dev/fabrika-prod/fabrika/platform'

type Name = 'services' | 'proxy'
type Read = CloudBuildState | Error

const nameOf = (request: CloudBuildRequest): Name => (request.image.startsWith(`${IMAGES}/proxy:`) ? 'proxy' : 'services')
const digestOf = (name: Name): string => `sha256:${(name === 'proxy' ? 'b' : 'a').repeat(64)}`

/** A project in memory. Each image's build reads as `reads` say, the last one again and again. */
function project(reads: Partial<Record<Name, readonly Read[]>> = {}, create: (name: Name) => Error | null = () => null) {
	const objects = new Map<string, string>()
	const aborted: string[] = []
	const requests = new Map<Name, CloudBuildRequest>()
	const read: Record<Name, number> = { services: 0, proxy: 0 }
	const cancelled: string[] = []
	const lines: string[] = []
	let time = 0
	const answer = (name: Name, state: CloudBuildState): CloudBuild => ({
		id: `${name}-1`,
		state,
		failure: state === 'failed' ? 'USER_BUILD_STEP' : null,
		images: state === 'succeeded' ? [{ name: requests.get(name)?.image ?? '', digest: digestOf(name) }] : [],
	})
	const writer = (name: string): StoragePartWriter => {
		const parts: Uint8Array[] = []
		let done = false
		return {
			partBytes: 64,
			writePart: async (index, bytes) => {
				expect([index, bytes.byteLength]).toEqual([parts.length, 64])
				parts.push(bytes)
			},
			complete: async ({ last, parts: count, bytes }) => {
				parts.push(last)
				const whole = Buffer.concat(parts)
				expect([count, bytes]).toEqual([parts.length, whole.byteLength])
				objects.set(name, whole.toString())
				done = true
			},
			abort: async () => void aborted.push(name),
			stored: () => (done ? { bucket: COORDINATES.sourcesBucket, name, generation: '7' } : null),
		}
	}
	const input: GcpImagesBuildInput = {
		coordinates: COORDINATES,
		commitSha: COMMIT,
		choices: { hosts: HOSTS, mcp: false },
		archive: async (commitSha, extra) => new TextEncoder().encode(`${commitSha} ${extra?.name}=${extra?.text}`),
		databases: fakeDatabases().client,
		builds: {
			createBuild: async (request) => {
				const name = nameOf(request)
				requests.set(name, request)
				const failure = create(name)
				if (failure !== null) throw failure
				return answer(name, 'queued')
			},
			findBuilds: async (tag) => [...requests].flatMap(([name, request]) => (request.tag === tag ? [answer(name, 'running')] : [])),
			getBuild: async (id) => {
				const name = id === 'proxy-1' ? 'proxy' : 'services'
				const all = reads[name] ?? ['running', 'succeeded']
				const state = all[Math.min(read[name], all.length - 1)] ?? 'running'
				read[name] += 1
				if (state instanceof Error) throw state
				return answer(name, state)
			},
			cancelBuild: async (id) => {
				cancelled.push(id)
				return null
			},
		},
		writer,
		log: (line) => void lines.push(line),
		now: () => time,
		sleep: async (ms) => {
			time += ms
		},
	}
	return { input, objects, aborted, requests, cancelled, lines }
}

const busy = new GoogleError('CloudBuild.GetBuild', 'UNAVAILABLE', 503, true)

describe("the platform's images", () => {
	test('are each built from the commit with its data file beside it, pinned to what was uploaded', async () => {
		const { input, objects, requests, cancelled } = project()
		expect(await buildGcpPlatformImages(input)).toEqual({
			servicesDigest: digestOf('services'),
			proxyDigest: digestOf('proxy'),
			deployed: MANIFEST.deployed,
		})
		const extras = { services: `database-ca.pem=${TEST_AUTHORITY}\n`, proxy: `proxy.manifest.json=${MANIFEST.json}` }
		for (const name of ['services', 'proxy'] as const) {
			const request = requests.get(name)
			const token = request?.tag.replace(/^run-/, '') ?? ''
			const object = `platform/${name}/${COMMIT}/${token}.tar.gz`
			expect(objects.get(object)).toBe(`${COMMIT} ${extras[name]}`)
			expect(request).toMatchObject({
				source: { bucket: 'fabrika-prod-sources', name: object, generation: '7' },
				image: `${IMAGES}/${name}:run-${token}`,
				secrets: {},
				serviceAccount: COORDINATES.buildServiceAccount,
				logsBucket: 'fabrika-prod-build-logs',
			})
		}
		expect(requests.get('services')?.tag).not.toBe(requests.get('proxy')?.tag)
		expect(requests.get('services')?.script).toBe(GCP_SERVICES_BUILD_SCRIPT)
		expect(requests.get('proxy')?.script).toBe(GCP_PLATFORM_PROXY_BUILD_SCRIPT)
		// IAM's route and the balancer's ranges are baked into the proxy's configuration.
		expect(requests.get('proxy')?.variables).toMatchObject({
			FABRIKA_PROXY_SESSION_OWNER_JSON: '{"issuer":"https://id.example.com","upstream":"iam:3000"}',
			FABRIKA_PROXY_TRUSTED_PROXIES: gcpTrustedProxies('203.0.113.7'),
		})
		expect(cancelled).toEqual([])
	})

	test('one that fails cancels the other, and is the error', async () => {
		const { input, cancelled } = project({ services: ['running'], proxy: ['running', 'failed'] })
		// Even while Google's list does not show it yet.
		const builds = { ...input.builds, findBuilds: async () => [] }
		await expect(buildGcpPlatformImages({ ...input, builds })).rejects.toThrow(
			"the proxy image's build proxy-1 ended as failed (USER_BUILD_STEP). Its log is gs://fabrika-prod-build-logs/log-proxy-1.txt",
		)
		expect(cancelled).toEqual(['services-1'])
	})

	test('a read that failed for a moment is repeated, a refused one ends both', async () => {
		await buildGcpPlatformImages(project({ services: [busy, 'succeeded'] }).input)
		const { input, cancelled } = project({ services: ['running'], proxy: [new GoogleError('CloudBuild.GetBuild', 'PERMISSION_DENIED', 403, false)] })
		await expect(buildGcpPlatformImages(input)).rejects.toThrow('PERMISSION_DENIED')
		expect(cancelled.sort()).toEqual(['proxy-1', 'services-1'])
	})

	test('a build that never ends stops at the deadline', async () => {
		const { input, cancelled } = project({ services: ['running'], proxy: ['succeeded'] })
		await expect(buildGcpPlatformImages(input)).rejects.toThrow("the services image's build services-1 did not end in 80 minutes")
		expect(cancelled).toEqual(['services-1'])
	})

	test('a build whose create got no answer goes on, and one that cannot be found is cancelled should it show later', async () => {
		const lost = new GoogleError('CloudBuild.CreateBuild', 'timeout', 0, true)
		const found = project({}, (name) => (name === 'proxy' ? lost : null))
		expect((await buildGcpPlatformImages(found.input)).proxyDigest).toBe(digestOf('proxy'))
		const late = project({ services: ['running'] }, (name) => (name === 'proxy' ? lost : null))
		let looks = 0
		const builds: GcpImagesBuildInput['builds'] = {
			...late.input.builds,
			findBuilds: async (tag, signal) => {
				const all = await late.input.builds.findBuilds(tag, signal)
				if (tag !== late.requests.get('proxy')?.tag) return all
				looks += 1
				return looks > 5 ? all : []
			},
		}
		await expect(buildGcpPlatformImages({ ...late.input, builds })).rejects.toThrow(lost)
		expect(late.cancelled.sort()).toEqual(['proxy-1', 'services-1'])
	})

	test('an upload that fails is given up, and builds nothing of it', async () => {
		const { input, aborted, requests } = project({ services: ['running'] })
		const broken: GcpImagesBuildInput = {
			...input,
			writer: (name) => ({
				...input.writer(name),
				...(name.startsWith('platform/proxy/') ? { complete: () => Promise.reject(new Error('the bucket refused it')) } : {}),
			}),
		}
		await expect(buildGcpPlatformImages(broken)).rejects.toThrow('the bucket refused it')
		expect(aborted).toEqual([expect.stringMatching(/^platform\/proxy\//)])
		expect(requests.has('proxy')).toBe(false)
	})

	test("the caller's stop ends both while they are waited for, and is the error", async () => {
		const stop = new AbortController()
		const { input, cancelled } = project({ services: ['running'], proxy: ['running'] })
		const { sleep: _, ...waiting } = input
		const stopped = buildGcpPlatformImages({ ...waiting, signal: stop.signal, log: () => stop.abort(new Error('stopped by the operator')) })
		await expect(stopped).rejects.toThrow('stopped by the operator')
		expect(cancelled).toContain('services-1')
	})
})

describe('the recipes', () => {
	const repoFile = async (path: string): Promise<string> => await Bun.file(resolve(ROOT, path)).text()
	const steps = async (path: string): Promise<string[]> => (await repoFile(path)).split('\n').filter((line) => line !== '' && !line.startsWith('#'))

	test("the services' differs from Azure's by where the authorities come from alone, its context not at all", async () => {
		const google = await steps(GCP_SERVICES_DOCKERFILE)
		const copied = (from: string): string => `COPY --chmod=0444 ${from} ${GCP_DATABASE_CA_FILE}`
		expect(google).toContain(copied(GCP_SERVICES_AUTHORITIES_PATH))
		expect(google.map((line) => line.replace(copied(GCP_SERVICES_AUTHORITIES_PATH), copied('packages/provider-azure/database-ca.pem')))).toEqual(
			await steps('packages/provider-azure/platform.Dockerfile'),
		)
		expect(await steps(`${GCP_SERVICES_DOCKERFILE}.dockerignore`)).toEqual(await steps('packages/provider-azure/platform.Dockerfile.dockerignore'))
		// The archive's data file is not one the commit has.
		expect(await Bun.file(resolve(ROOT, GCP_SERVICES_AUTHORITIES_PATH)).exists()).toBe(false)
	})

	test('each script builds its recipe outside the network that serves the build account, with arguments the recipe reads', async () => {
		expect(GCP_SERVICES_BUILD_SCRIPT.split('\n').at(-1)).toBe(
			'docker build --platform linux/amd64 --file /workspace/packages/provider-gcp/platform.Dockerfile --tag "$FABRIKA_IMAGE" /workspace',
		)
		const proxy = GCP_PLATFORM_PROXY_BUILD_SCRIPT.split('\n').at(-1) ?? ''
		const named = [...proxy.matchAll(/--build-arg (\S+)/g)].map((match) => match[1])
		expect(named).toEqual(['FABRIKA_PROXY_TRUSTED_PROXIES', 'FABRIKA_PROXY_SESSION_OWNER_JSON'])
		const recipe = await repoFile(GCP_PROXY_DOCKERFILE)
		for (const name of named) expect(recipe).toContain(`\nARG ${name}=`)
		for (const script of [GCP_SERVICES_BUILD_SCRIPT, GCP_PLATFORM_PROXY_BUILD_SCRIPT]) expect(script).not.toContain('--network')
	})
})

describe("the platform's manifest", () => {
	test("serves the three apps on the installation's hosts, and MCP authoring changes what the services derive", () => {
		for (const host of Object.values(HOSTS)) expect(MANIFEST.json).toContain(`"${host}"`)
		expect(gcpPlatformManifest(HOSTS, { mcp: true }).deployed.controlTableDigest).not.toBe(MANIFEST.deployed.controlTableDigest)
	})
})
