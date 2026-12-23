// A namespace proxy's build against a fake Cloud Build and a fake of Control's upload: the token and what the build is
// made of are recorded before anything is sent, the same inputs never build twice, changed ones do, a lost create is
// looked for, and the image is taken from the build's results alone.

import { contractDigest } from '@fabrika/auth-core'
import { type ProviderDeploymentNamespace, ProviderNamespaceError, type ProviderNamespaceMember } from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import { schemaFromContract } from '../../../app/src/contract/platform'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import { gcpAppArtifactCodec, type GcpAppTarget, type GcpNamespaceTarget, gcpNamespaceTargetCodec } from '../codecs'
import type { CloudBuild, CloudBuildRequest } from '../google/cloud-build'
import { GoogleError } from '../google/rest'
import { gcpNamespaceTargetEnvelope, type GcpProxySource } from '../namespace'
import { followGcpProxyBuild, type GcpProxyBuildContext, gcpProxyManifestFile, startGcpProxyBuild } from '../proxy-attempt'
import { GCP_PROXY_BUILD_SCRIPT, gcpTrustedProxies } from '../proxy-build'

const installation: GcpAppTarget = { projectId: 'fabrika-prod', region: 'europe-west3', cluster: 'fabrika', repository: 'fabrika' }
const proxySource: GcpProxySource = { repository: { owner: 'example', name: 'platform' }, commitSha: 'd'.repeat(40) }
const TOKENS = [1, 2, 3, 4].map((n) => `11111111-2222-4333-8444-55555555555${n}`)
const BUILDS = [1, 2, 3, 4].map((n) => `0accec26-d6de-4757-8e74-d080f38eaaa${n}`)
const REPOSITORY = 'europe-west3-docker.pkg.dev/fabrika-prod/fabrika/namespaces/shared/prod'
const DIGEST = `sha256:${'ab'.repeat(32)}`
const RANGES = '130.211.0.0/22,35.191.0.0/16,203.0.113.7/32'
const signal = new AbortController().signal

const contract = { ...notesArtifact, tables: {}, jobs: {}, files: {}, fileKinds: {} }
const digest = contractDigest(contract)
const member = (domain = 'notes.example.com'): ProviderNamespaceMember => ({
	appId: 'notes',
	env: 'prod',
	domain,
	artifact: { provider: 'gcp', version: 1, payload: gcpAppArtifactCodec.encode({ contractDigest: digest, healthPath: '/healthz' }) },
	access: { contract, contractDigest: digest, schema: schemaFromContract(contract), checker: '0.9.1' },
	proxySecret: 'proxy-secret-value',
})

const namespaceWith = (change: Partial<GcpNamespaceTarget> = {}): ProviderDeploymentNamespace => ({
	id: 'shared',
	env: 'prod',
	target: gcpNamespaceTargetEnvelope({
		projectId: installation.projectId,
		region: installation.region,
		cluster: installation.cluster,
		kubernetesNamespace: 'n6-shared-prod',
		sizing: 'cheap',
		proxyRepository: 'example/platform',
		proxyCommitSha: proxySource.commitSha,
		...change,
	}),
})
const targetOf = (namespace: ProviderDeploymentNamespace) => gcpNamespaceTargetCodec.decode(namespace.target.payload)

/** A Cloud Build whose builds end as a test says; every call and every record is in `steps`, in order. */
function setup() {
	const steps: string[] = []
	const requests: CloudBuildRequest[] = []
	const uploads: { readonly commitSha: string; readonly path: string; readonly contents: string }[] = []
	const state: {
		build: Partial<CloudBuild> | null
		createFails?: GoogleError
		listed: boolean
		corrupt: boolean
		stored?: ProviderDeploymentNamespace
	} = {
		build: { state: 'running' },
		listed: true,
		corrupt: false,
	}
	const buildOf = (index: number): CloudBuild => ({ id: BUILDS[index] ?? '', state: 'queued', failure: null, images: [] })
	const tokens = [...TOKENS]
	const context: GcpProxyBuildContext = {
		installation,
		proxySource,
		build: { serviceAccount: 'fabrika-build@fabrika-prod.iam.gserviceaccount.com', logsBucket: 'fabrika-build-logs' },
		trustedProxies: RANGES,
		builds: {
			createBuild: async (request) => {
				steps.push('create')
				requests.push(request)
				if (state.createFails !== undefined) throw state.createFails
				return buildOf(requests.length - 1)
			},
			findBuilds: async (tag) => {
				const index = requests.findIndex((request) => request.tag === tag)
				steps.push('find')
				return state.listed && index >= 0 ? [buildOf(index)] : []
			},
			getBuild: async (id) => (state.build === null ? null : { id, state: 'succeeded', failure: null, images: [], ...state.build }),
			cancelBuild: async (id) => {
				steps.push(`cancel ${id}`)
				return null
			},
		},
		sourceWriter: (name) => ({
			partBytes: 4,
			writePart: async () => {},
			complete: async () => {},
			abort: async () => {},
			stored: () => ({ bucket: 'fabrika-sources', name, generation: '7' }),
		}),
		source: {
			upload: async ({ commitSha, dataFile }) => {
				steps.push('upload')
				uploads.push({ commitSha, ...dataFile })
				const sent = state.corrupt ? 'another manifest' : dataFile.contents
				return { commitSha, dataFileSha256: new Bun.CryptoHasher('sha256').update(sent).digest('hex') }
			},
		},
		sleep: async () => {},
		newToken: () => tokens.shift() ?? '',
	}
	const events = {
		checkpoint: async (namespace: ProviderDeploymentNamespace) => {
			state.stored = namespace
			const { proxyBuildToken, proxyBuildId, proxyImageDigest } = targetOf(namespace)
			steps.push(
				`record ${proxyBuildId !== undefined ? 'id' : proxyBuildToken !== undefined ? 'token' : proxyImageDigest !== undefined ? 'image' : 'none'}`,
			)
		},
		boundary: async () => {},
	}
	const start = (namespace: ProviderDeploymentNamespace, members = [member()], change: Partial<GcpProxyBuildContext> = {}) =>
		startGcpProxyBuild({ ...context, ...change }, { namespace, members, events, signal })
	const follow = (namespace: ProviderDeploymentNamespace) => followGcpProxyBuild(context, { namespace, events, signal })
	/** The steps since the last call of this. */
	const taken = () => steps.splice(0)
	return { state, requests, uploads, start, follow, taken }
}

async function failure(call: Promise<unknown>): Promise<ProviderNamespaceError> {
	try {
		await call
	} catch (error) {
		if (error instanceof ProviderNamespaceError) return error
		throw error
	}
	throw new Error('the call did not fail')
}

const pushed = (token: string, name = `${REPOSITORY}:run-${token}`) => ({ state: 'succeeded' as const, images: [{ name, digest: DIGEST }] })

describe("a proxy's build", () => {
	test('is recorded before it is sent, and runs the pinned commit with the manifest under the trusted ranges', async () => {
		const context = setup()
		const started = await context.start(namespaceWith())
		expect(context.taken()).toEqual(['record token', 'upload', 'create', 'record id'])
		expect(targetOf(started)).toMatchObject({ proxyBuildToken: TOKENS[0], proxyBuildId: BUILDS[0] })
		expect(context.uploads).toEqual([{
			commitSha: proxySource.commitSha,
			path: 'proxy.manifest.json',
			contents: gcpProxyManifestFile({ id: 'shared', env: 'prod' }, [member()]),
		}])
		expect(context.requests[0]).toMatchObject({
			tag: `run-${TOKENS[0]}`,
			source: { bucket: 'fabrika-sources', name: `proxies/shared/prod/${TOKENS[0]}.tar.gz`, generation: '7' },
			script: GCP_PROXY_BUILD_SCRIPT,
			variables: { DOCKER_BUILDKIT: '1', FABRIKA_IMAGE: `${REPOSITORY}:run-${TOKENS[0]}`, FABRIKA_PROXY_TRUSTED_PROXIES: RANGES },
			secrets: {},
			image: `${REPOSITORY}:run-${TOKENS[0]}`,
		})
		// No credential of the proxy is in what the build is given.
		expect(JSON.stringify([context.requests, context.uploads])).not.toContain('proxy-secret-value')
	})

	test('of the same inputs is made once, while it runs and after its image is recorded', async () => {
		const context = setup()
		const started = await context.start(namespaceWith())
		context.taken()
		expect(await context.start(started)).toEqual(started)
		expect(await context.follow(started)).toEqual({ namespace: started, state: 'pending' })
		context.state.build = pushed(TOKENS[0] ?? '')
		const built = await context.follow(started)
		expect(built.state).toBe('built')
		expect(targetOf(built.namespace)).toMatchObject({ proxyImageDigest: DIGEST, proxyImageInputs: targetOf(started).proxyBuildInputs })
		expect(targetOf(built.namespace)).not.toHaveProperty('proxyBuildToken')
		expect(await context.start(built.namespace)).toEqual(built.namespace)
		// With nothing to build, whoever follows the start is told the image is there.
		expect(await context.follow(built.namespace)).toEqual(built)
		expect(context.taken()).toEqual(['record image'])
	})

	test('of a changed manifest, pin or trusted range is a new one, and the build it replaces is cancelled', async () => {
		const context = setup()
		const started = await context.start(namespaceWith())
		const moved = { ...started, target: gcpNamespaceTargetEnvelope({ ...targetOf(started), proxyCommitSha: 'e'.repeat(40) }) }
		const changes: readonly (() => Promise<ProviderDeploymentNamespace>)[] = [
			() => context.start(started, [member('other.example.com')]),
			() => context.start(moved),
		]
		for (const change of changes) {
			context.taken()
			const next = await change()
			expect(context.taken()).toEqual(['record token', `cancel ${BUILDS[0]}`, 'upload', 'create', 'record id'])
			expect(targetOf(next).proxyBuildToken).not.toBe(TOKENS[0])
		}
		expect(context.uploads.at(-1)?.commitSha).toBe('e'.repeat(40))
		await context.start(started, [member()], { trustedProxies: gcpTrustedProxies('203.0.113.8') })
		expect(context.taken()).toContain('create')
	})

	test('back at the inputs of the recorded image, the attempt is given up and nothing is built', async () => {
		const context = setup()
		const first = await context.start(namespaceWith())
		context.state.build = pushed(TOKENS[0] ?? '')
		const { namespace: built } = await context.follow(first)
		const second = await context.start(built, [member('other.example.com')])
		context.taken()
		expect(await context.start(second)).toEqual(built)
		expect(context.taken()).toEqual(['record image', `cancel ${BUILDS[1]}`])
	})

	test('whose create was lost is found by its tag, and one that does not show is made anew under another token', async () => {
		const context = setup()
		context.state.createFails = new GoogleError('CloudBuild.CreateBuild', 'timeout', 0, true)
		context.state.listed = false
		expect(await failure(context.start(namespaceWith()))).toMatchObject({ code: 'gcpProxyBuildUnknown', retryable: true })
		const recorded = context.state.stored
		if (recorded === undefined) throw new Error('nothing was recorded')
		context.state.createFails = undefined
		context.taken()

		context.state.listed = true
		expect(targetOf(await context.start(recorded))).toMatchObject({ proxyBuildToken: TOKENS[0], proxyBuildId: BUILDS[0] })
		expect(context.taken()).toEqual(['find', 'record id'])

		context.state.listed = false
		expect(targetOf(await context.start(recorded))).toMatchObject({ proxyBuildToken: TOKENS[1], proxyBuildId: BUILDS[1] })
		expect(context.taken()).toEqual(['find', 'record token', 'upload', 'create', 'record id'])
	})

	test('is not created from an archive other than the one asked for, or when Google refuses it', async () => {
		const context = setup()
		context.state.corrupt = true
		expect((await failure(context.start(namespaceWith()))).message).toContain('is not the namespace')
		expect(context.requests).toEqual([])
		context.state.corrupt = false
		context.state.createFails = new GoogleError('CloudBuild.CreateBuild', 'PERMISSION_DENIED', 403, false)
		const refused = await failure(context.start(namespaceWith()))
		expect(refused).toMatchObject({ code: 'googleCall', retryable: false, message: 'gcp: CloudBuild.CreateBuild failed (PERMISSION_DENIED)' })
	})

	test('that ended without an image of its own is cleared, so the next start builds again', async () => {
		const cases: readonly (readonly [Partial<CloudBuild> | null, string])[] = [
			[{ state: 'failed', failure: 'USER_BUILD_STEP' }, 'ended as failed (USER_BUILD_STEP)'],
			[{ state: 'timedOut' }, 'ended as timedOut'],
			[pushed(TOKENS[0] ?? '', `${REPOSITORY}:another`), 'pushed no image'],
			[null, 'knows any more'],
		]
		for (const [build, message] of cases) {
			const context = setup()
			const started = await context.start(namespaceWith())
			context.state.build = build
			const error = await failure(context.follow(started))
			expect(error).toMatchObject({ code: 'gcpProxyBuild', retryable: false })
			expect(error.message).toContain(message)
			const cleared = context.state.stored
			if (cleared === undefined) throw new Error('nothing was recorded')
			expect(cleared).toEqual(namespaceWith())
			expect(targetOf(await context.start(cleared)).proxyBuildToken).toBe(TOKENS[1])
		}
	})

	test('there is none to follow before one is started', async () => {
		expect((await failure(setup().follow(namespaceWith()))).message).toContain('no build to follow')
	})
})

describe('the ranges the proxy trusts', () => {
	test("are the balancer's own and its forwarding rule's address, one address only", () => {
		expect(gcpTrustedProxies('203.0.113.7')).toBe(RANGES)
		for (const address of ['', '203.0.113.0/24', '2001:db8::1', '203.0.113.7,0.0.0.0/0']) {
			expect(() => gcpTrustedProxies(address)).toThrow('not an IPv4 address')
		}
	})
})

describe("the build's script", () => {
	test("builds by the commit's recipe, never on the network that serves the build account's tokens", () => {
		expect(GCP_PROXY_BUILD_SCRIPT).toContain('--file /workspace/packages/proxy/Dockerfile')
		expect(GCP_PROXY_BUILD_SCRIPT).not.toContain('--network')
	})
})
