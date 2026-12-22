// A namespace proxy's republish against the fake API server and a fake Cloud Build: the image is built and its objects
// written for the current members, a second pass changes nothing, a changed key rolls the pods and leaves no earlier
// Secret, a failed rollout is reported and not taken back, and a reconcile carries on what a wait left.

import { contractDigest } from '@fabrika/auth-core'
import { deploymentAddress, kubernetesClient, kubernetesPath, networkPolicyAddress, serviceAddress } from '@fabrika/kubernetes'
import { fakeKubernetes, rollOut } from '@fabrika/kubernetes/testing'
import { type ProviderDeploymentNamespace, ProviderNamespaceError, type ProviderNamespaceMember } from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import { schemaFromContract } from '../../../app/src/contract/platform'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import { gcpAppArtifactCodec, type GcpAppTarget, gcpNamespaceTargetCodec } from '../codecs'
import type { CloudBuildRequest } from '../google/cloud-build'
import { gcpNamespaceCapabilities, type GcpProxySource } from '../namespace'
import { type GcpProxyRepublishContext, republishGcpProxy, withGcpProxyRepublish } from '../proxy-republish'

const installation: GcpAppTarget = { projectId: 'fabrika-prod', region: 'europe-west3', cluster: 'fabrika', repository: 'fabrika' }
const proxySource: GcpProxySource = { repository: { owner: 'example', name: 'platform' }, commitSha: 'd'.repeat(40) }
const WITHIN = 'n6-shared-prod'
const DEPLOYMENT = kubernetesPath(deploymentAddress(WITHIN, 'proxy'))
const SECRETS = `/api/v1/namespaces/${WITHIN}/secrets/`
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

/** A cluster whose controller answers each write of the Deployment with `outcome`, and builds that end as `build` says. */
function setup() {
	const cluster = fakeKubernetes([WITHIN])
	const requests: CloudBuildRequest[] = []
	const state: { outcome: 'ready' | 'stuck' | 'slow'; build: 'succeeded' | 'running'; clock: number; held: boolean } = {
		outcome: 'ready',
		build: 'succeeded',
		clock: 0,
		held: true,
	}
	const buildId = (index: number) => `0accec26-d6de-4757-8e74-d080f38eaaa${index}`
	const kubernetes = kubernetesClient({
		credentials: cluster.credentials,
		fetch: async (url, init) => {
			const before = JSON.stringify(cluster.get(DEPLOYMENT))
			const answer = await cluster.fetch(url, init)
			const wrote = answer.ok && init.method === 'PATCH' && new URL(url).pathname === DEPLOYMENT
			// The controller acts on a change only.
			if (wrote && JSON.stringify(cluster.get(DEPLOYMENT)) !== before) rollOut(cluster, DEPLOYMENT, state.outcome)
			return answer
		},
	})
	const context: GcpProxyRepublishContext = {
		installation,
		proxySource,
		build: { serviceAccount: 'fabrika-build@fabrika-prod.iam.gserviceaccount.com', logsBucket: 'fabrika-build-logs' },
		trustedProxies: '130.211.0.0/22,35.191.0.0/16,203.0.113.7/32',
		kubernetes,
		iam: { issuer: 'https://iam.example.com', key: 'iam-key-value' },
		builds: {
			createBuild: async (request) => {
				requests.push(request)
				return { id: buildId(requests.length), state: 'queued', failure: null, images: [] }
			},
			findBuilds: async () => [],
			getBuild: async (id) => {
				const request = requests[Number(id.slice(-1)) - 1]
				const images = request === undefined || state.build === 'running' ? [] : [{ name: request.image, digest: `sha256:${id.slice(-1).repeat(64)}` }]
				return { id, state: state.build, failure: null, images }
			},
			cancelBuild: async () => null,
		},
		sourceWriter: (name) => ({
			partBytes: 4,
			writePart: async () => {},
			complete: async () => {},
			abort: async () => {},
			stored: () => ({ bucket: 'fabrika-sources', name, generation: '7' }),
		}),
		source: {
			upload: async ({ commitSha, dataFile }) => ({
				commitSha,
				dataFileSha256: new Bun.CryptoHasher('sha256').update(dataFile.contents).digest('hex'),
			}),
		},
		sleep: async (ms) => {
			state.clock += ms
		},
		now: () => state.clock,
	}
	const capabilities = withGcpProxyRepublish(gcpNamespaceCapabilities({ installation, proxySource, kubernetes }), context)
	const planned = capabilities.operator?.plan({ id: 'shared', env: 'prod', preset: 'cheap' }).namespace
	if (planned === undefined) throw new Error('the provider offers no plan')
	const events = {
		checkpoint: async () => {},
		boundary: async () => {
			if (!state.held) throw new Error('the lease is lost')
		},
	}
	const republish = (
		namespace: ProviderDeploymentNamespace,
		change: { readonly members?: readonly ProviderNamespaceMember[]; readonly wait?: 'started' | 'active'; readonly key?: string } = {},
	) =>
		republishGcpProxy(
			change.key === undefined ? context : { ...context, iam: { ...context.iam, key: change.key } },
			{ namespace, members: change.members ?? [member()], events, signal, wait: change.wait ?? 'active' },
		)
	const reconcile = (namespace: ProviderDeploymentNamespace, members: readonly ProviderNamespaceMember[]) =>
		capabilities.reconcile({ namespace, members, events, signal })
	const secrets = () => cluster.paths().filter((path) => path.startsWith(SECRETS))
	const writes = () => cluster.calls.filter(({ method }) => method !== 'GET').map(({ method, path }) => `${method} ${path}`)
	return { cluster, state, requests, capabilities, planned, republish, reconcile, secrets, writes }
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

const targetOf = (namespace: ProviderDeploymentNamespace) => gcpNamespaceTargetCodec.decode(namespace.target.payload)

describe("a proxy's republish", () => {
	test('builds the image and runs it by digest behind its policy, and a second pass changes nothing', async () => {
		const context = setup()
		const { namespace, settled } = await context.republish(context.planned)
		expect(settled).toBe(true)
		expect(context.requests).toHaveLength(1)
		const image = `europe-west3-docker.pkg.dev/fabrika-prod/fabrika/namespaces/shared/prod@sha256:${'1'.repeat(64)}`
		expect(context.cluster.get(DEPLOYMENT)).toMatchObject({ spec: { template: { spec: { containers: [{ image }] } } } })
		expect(context.cluster.get(kubernetesPath(networkPolicyAddress(WITHIN, 'proxy')))).toBeDefined()
		expect(context.cluster.get(kubernetesPath(serviceAddress(WITHIN, 'proxy')))).toBeDefined()
		expect(context.secrets()).toHaveLength(1)
		// The Deployment comes last, once everything its pods need is there.
		expect(context.writes().at(-1)).toBe(`PATCH ${DEPLOYMENT}`)

		const before = JSON.stringify(context.cluster.get(DEPLOYMENT))
		expect(await context.republish(namespace)).toEqual({ namespace, settled: true })
		expect(JSON.stringify(context.cluster.get(DEPLOYMENT))).toBe(before)
		expect(context.requests).toHaveLength(1)
	})

	test('of changed members builds a new image; of a changed key only rolls the pods, and the earlier Secret goes', async () => {
		const context = setup()
		const { namespace } = await context.republish(context.planned)
		const [first] = context.secrets()
		await context.republish(namespace, { key: 'another-key' })
		expect(context.requests).toHaveLength(1)
		expect(context.secrets()).toHaveLength(1)
		expect(context.secrets()).not.toContain(first)
		const moved = await context.republish(namespace, { members: [member('other.example.com')] })
		expect(context.requests).toHaveLength(2)
		expect(targetOf(moved.namespace).proxyImageDigest).toBe(`sha256:${'2'.repeat(64)}`)
	})

	test("whose new version does not become ready fails for good, with the earlier version's Secret kept", async () => {
		const context = setup()
		const { namespace } = await context.republish(context.planned)
		context.state.outcome = 'stuck'
		for (let pass = 0; pass < 2; pass += 1) {
			expect(await failure(context.republish(namespace, { key: 'another-key' }))).toMatchObject({ code: 'gcpProxyRollout', retryable: false })
			expect(context.secrets()).toHaveLength(2)
		}
		// A pod that becomes ready after all completes it.
		rollOut(context.cluster, DEPLOYMENT, 'ready')
		expect((await context.republish(namespace, { key: 'another-key' })).settled).toBe(true)
		expect(context.secrets()).toHaveLength(1)
	})

	test('answers once the build is submitted, or when its wait runs out, and a later pass goes on from there', async () => {
		const context = setup()
		context.state.build = 'running'
		const started = await context.republish(context.planned, { wait: 'started' })
		expect(started.settled).toBe(false)
		expect(context.state.clock).toBe(0)
		expect((await context.republish(started.namespace)).settled).toBe(false)
		expect(context.writes()).toEqual([])
		context.state.build = 'succeeded'
		expect((await context.republish(started.namespace)).settled).toBe(true)
		expect(context.requests).toHaveLength(1)
	})

	test('writes nothing to the cluster once the lease is lost', async () => {
		const context = setup()
		const { namespace } = await context.republish(context.planned)
		const before = context.writes().length
		context.state.held = false
		await failure(context.republish(namespace, { key: 'another-key' }))
		expect(context.writes()).toHaveLength(before)
	})
})

describe("a namespace's reconcile", () => {
	test('publishes its members, and one that never had any builds no proxy', async () => {
		const context = setup()
		// The Kubernetes namespace of the fake was not made by the provider.
		await context.cluster.fetch(`https://10.0.0.1:443/api/v1/namespaces/${WITHIN}`, {
			method: 'DELETE',
			redirect: 'manual',
			headers: { authorization: `Bearer ${await context.cluster.credentials.token()}`, accept: 'application/json' },
			tls: { ca: await context.cluster.credentials.ca() },
		})
		expect(await context.reconcile(context.planned, [])).toEqual(context.planned)
		expect(context.requests).toEqual([])

		const published = await context.reconcile(context.planned, [member()])
		expect(context.cluster.get(DEPLOYMENT)).toBeDefined()
		// The last member's removal is published too.
		await context.reconcile(published, [])
		expect(context.requests).toHaveLength(2)

		context.state.build = 'running'
		expect(await failure(context.reconcile(published, [member('other.example.com')]))).toMatchObject({ code: 'gcpProxyPending', retryable: true })
	})

	test("and the hosts its proxy routes a member on are answered by the manifest's rule", () => {
		expect(setup().capabilities.memberHosts?.(member('Notes.Example.com'))).toEqual(['notes.example.com'])
	})
})
