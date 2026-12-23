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
import { GoogleError } from '../google/rest'
import { gcpNamespaceCapabilities, type GcpProxySource } from '../namespace'
import { type GcpProxyRepublishContext, republishGcpProxy, withGcpProxyRepublish } from '../proxy-republish'
import { gcpHostResource, gcpNamespaceLabels } from '../resources'
import { asControl, CONTROL_ACCOUNT, grantControl } from './helpers/control-rights'
import { fakeCertificates } from './helpers/fake-certificates'
import { fakeDatabases } from './helpers/fake-databases'

const installation: GcpAppTarget = { projectId: 'fabrika-prod', region: 'europe-west3', cluster: 'fabrika', repository: 'fabrika' }
const proxySource: GcpProxySource = { repository: { owner: 'example', name: 'platform' }, commitSha: 'd'.repeat(40) }
const WITHIN = 'n6-shared-prod'
const NAMESPACE = `/api/v1/namespaces/${WITHIN}`
const DEPLOYMENT = kubernetesPath(deploymentAddress(WITHIN, 'proxy'))
const SECRETS = `/api/v1/namespaces/${WITHIN}/secrets/`
const ROUTES = `/apis/gateway.networking.k8s.io/v1/namespaces/${WITHIN}/httproutes/`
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
	cluster.update(NAMESPACE, (object) => {
		object['metadata'] = { name: WITHIN, uid: 'c0f1b0de-0000-4000-8000-000000000001', labels: gcpNamespaceLabels('shared', 'prod') }
	})
	grantControl(cluster, WITHIN)
	const certificates = fakeCertificates()
	const databases = fakeDatabases()
	const requests: CloudBuildRequest[] = []
	const state: {
		outcome: 'ready' | 'stuck' | 'slow'
		build: 'succeeded' | 'running'
		clock: number
		held: boolean
		/** How many reads of the Deployment and of a build answer 503 or fail the same way. */
		unavailable: number
		/** What happens while a wait sleeps. */
		meanwhile: () => void
	} = { outcome: 'ready', build: 'succeeded', clock: 0, held: true, unavailable: 0, meanwhile: () => {} }
	const isUnavailable = (): boolean => {
		if (state.unavailable === 0) return false
		state.unavailable -= 1
		return true
	}
	const buildId = (index: number) => `0accec26-d6de-4757-8e74-d080f38eaaa${index}`
	const kubernetes = kubernetesClient({
		credentials: cluster.credentials,
		fetch: async (url, init) => {
			const before = JSON.stringify(cluster.get(DEPLOYMENT))
			if (init.method === 'GET' && new URL(url).pathname === DEPLOYMENT && isUnavailable()) return new Response('{}', { status: 503 })
			const answer = await asControl(cluster)(url, init)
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
		gateway: { namespace: 'fabrika', name: 'public' },
		certificates: certificates.client,
		databases: databases.client,
		databaseKey: '5'.repeat(64),
		installationHosts: ['iam.example.com'],
		iam: { issuer: 'https://iam.example.com', key: 'iam-key-value' },
		builds: {
			createBuild: async (request) => {
				requests.push(request)
				return { id: buildId(requests.length), state: 'queued', failure: null, images: [] }
			},
			findBuilds: async () => [],
			getBuild: async (id) => {
				if (isUnavailable()) throw new GoogleError('CloudBuild.GetBuild', 'UNAVAILABLE', 503, true)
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
			state.meanwhile()
		},
		now: () => state.clock,
	}
	const own = gcpNamespaceCapabilities({
		installation,
		proxySource,
		kubernetes,
		controlAccount: CONTROL_ACCOUNT,
		databases: databases.client,
		databaseRange: '10.64.16.0/24',
	})
	const capabilities = withGcpProxyRepublish(own, context)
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
	const deleteNamespace = async () =>
		cluster.fetch(`https://10.0.0.1:443${NAMESPACE}`, {
			method: 'DELETE',
			redirect: 'manual',
			headers: { authorization: `Bearer ${await cluster.credentials.token()}`, accept: 'application/json' },
			tls: { ca: await cluster.credentials.ca() },
		})
	return { deleteNamespace, cluster, certificates, databases, state, requests, capabilities, planned, republish, reconcile, secrets, writes }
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
		// The Deployment comes once everything its pods need is there, and the balancer's side only after its rollout.
		const kinds = context.writes().map((write) => write.split('/').at(-2))
		expect(kinds).toEqual([
			'secrets',
			'networkpolicies',
			'services',
			'deployments',
			'healthcheckpolicies',
			'gcpbackendpolicies',
			'httproutes',
		])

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

	test('that goes back to the earlier version is not failed by the failure before it', async () => {
		const context = setup()
		const { namespace } = await context.republish(context.planned)
		context.state.outcome = 'stuck'
		await failure(context.republish(namespace, { key: 'another-key' }))
		// The controller still says so of the restored version, until the failed one's pod is gone.
		context.state.meanwhile = () => rollOut(context.cluster, DEPLOYMENT, 'ready')
		expect((await context.republish(namespace)).settled).toBe(true)
	})

	test('asks again when a poll fails for a moment, and gives up with the wait', async () => {
		const context = setup()
		// The first read is the build's; once there is an image, every one is the Deployment's.
		context.state.unavailable = 1
		const { namespace, settled } = await context.republish(context.planned)
		expect(settled).toBe(true)
		context.state.unavailable = 2
		expect((await context.republish(namespace)).settled).toBe(true)
		context.state.unavailable = 1000
		expect(await failure(context.republish(namespace))).toMatchObject({ code: 'kubernetesCall', retryable: true })
	})

	test('writes no secret into a Kubernetes namespace that is gone or that somebody else made', async () => {
		const context = setup()
		context.cluster.update(NAMESPACE, (object) => {
			object['metadata'] = { name: WITHIN, uid: 'c0f1b0de-0000-4000-8000-000000000002', labels: { team: 'another' } }
		})
		expect(await failure(context.republish(context.planned))).toMatchObject({ code: 'gcpNamespace', retryable: false })
		await context.deleteNamespace()
		expect(await failure(context.republish(context.planned))).toMatchObject({ code: 'gcpNamespaceDeleting', retryable: true })
		expect(context.writes().filter((write) => !write.startsWith('DELETE'))).toEqual([])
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

	test('is published also when Certificate Manager fails, which is reported after it', async () => {
		const context = setup()
		context.certificates.state.failure = new GoogleError('CertificateManager.GetDnsAuthorization', 'UNAVAILABLE', 503, true)
		expect(await failure(context.republish(context.planned))).toMatchObject({ code: 'googleCall', retryable: true })
		expect(context.cluster.get(DEPLOYMENT)).toBeDefined()
	})

	test('is published for every member also when one host gets no certificate', async () => {
		const context = setup()
		const { namespace, settled } = await context.republish(context.planned, { members: [{ ...member('localhost'), env: 'stage' }, member()] })
		expect(settled).toBe(true)
		expect(context.cluster.get(DEPLOYMENT)).toBeDefined()
		const facts = context.capabilities.operator?.present(namespace).facts
		expect(facts).toContainEqual({ label: 'Certificate for localhost', value: 'refused' })
		expect(facts?.map(({ label }) => label)).toContain('DNS record for notes.example.com')
		// Only the host the namespace holds is routed.
		expect(context.cluster.paths().filter((path) => path.startsWith(ROUTES))).toEqual([`${ROUTES}${gcpHostResource('notes.example.com')}`])
	})

	test("routes each host the namespace holds from the installation's Gateway, and none it lost or never held", async () => {
		const context = setup()
		const routes = () => context.cluster.paths().filter((path) => path.startsWith(ROUTES))
		const route = `${ROUTES}${gcpHostResource('notes.example.com')}`
		const { namespace } = await context.republish(context.planned)
		expect(routes()).toEqual([route])
		expect(context.cluster.get(route)).toMatchObject({
			spec: {
				parentRefs: [{ namespace: 'fabrika', name: 'public', sectionName: 'https' }],
				hostnames: ['notes.example.com'],
				rules: [{ backendRefs: [{ kind: 'Service', name: 'proxy', port: 8080 }] }],
			},
		})
		expect(context.cluster.get(`/apis/networking.gke.io/v1/namespaces/${WITHIN}/healthcheckpolicies/proxy`)).toMatchObject({
			spec: { default: { config: { httpHealthCheck: { port: 8081, requestPath: '/healthz' } } }, targetRef: { kind: 'Service', name: 'proxy' } },
		})

		// Certificate Manager down: what the last pass read still decides.
		context.certificates.state.failure = new GoogleError('CertificateManager.GetDnsAuthorization', 'UNAVAILABLE', 503, true)
		await failure(context.republish(namespace))
		expect(routes()).toEqual([route])
		context.certificates.state.failure = null

		// The installation's own host is never routed to a namespace, and the host that left loses its route.
		const moved = await context.republish(namespace, { members: [member('iam.example.com')] })
		expect(routes()).toEqual([])
		// Nor is one whose authorization now names another namespace.
		const name = gcpHostResource('notes.example.com')
		const authorization = context.certificates.authorizations.get(name)
		if (authorization === undefined) throw new Error('no authorization')
		context.certificates.authorizations.set(name, { ...authorization, labels: { ...authorization.labels, 'fabrika-namespace': 'other' } })
		await context.republish(moved.namespace)
		expect(routes()).toEqual([])
	})

	test('waits for the database a member needs once, and is published before that', async () => {
		const stateful = (): ProviderNamespaceMember => {
			const withTables = { ...contract, tables: notesArtifact.tables }
			const contractDigestOf = contractDigest(withTables)
			return {
				...member(),
				artifact: { provider: 'gcp', version: 1, payload: gcpAppArtifactCodec.encode({ contractDigest: contractDigestOf, healthPath: '/healthz' }) },
				access: { contract: withTables, contractDigest: contractDigestOf, schema: schemaFromContract(withTables), checker: '0.9.1' },
			}
		}
		const shown = ({ capabilities }: ReturnType<typeof setup>, namespace: ProviderDeploymentNamespace) =>
			capabilities.operator?.present(namespace).instructions.join('\n')
		const served = setup()
		// It comes up while the pass waits for it, long after the proxy is done; nothing is written meanwhile.
		const writesAt: number[] = []
		served.state.meanwhile = () => {
			if (served.databases.creates.length === 0 || served.cluster.get(DEPLOYMENT) === undefined) return
			writesAt.push(served.writes().length)
			if (writesAt.length === 20) served.databases.settle(WITHIN)
		}
		const made = await served.republish(served.planned, { members: [stateful()] })
		expect([made.settled, writesAt.length, new Set(writesAt.slice(2)).size]).toEqual([true, 20, 1])
		expect(shown(served, made.namespace)).not.toContain('No application with a database')

		// One that takes longer than the pass is recorded, and the next pass does not wait for it.
		const late = setup()
		const first = await late.republish(late.planned, { members: [stateful()] })
		expect(first.settled).toBe(true)
		expect(shown(late, first.namespace)).toContain('did not come up')
		const before = late.state.clock
		expect((await late.republish(first.namespace, { members: [stateful()] })).settled).toBe(true)
		expect(late.state.clock).toBe(before)
		expect(late.databases.creates).toHaveLength(1)

		const refused = setup()
		refused.databases.state.createFailure = new GoogleError('CloudSql.CreateInstance', 'quotaExceeded', 403, false)
		const { namespace, settled } = await refused.republish(refused.planned, { members: [stateful()] })
		expect(settled).toBe(true)
		expect(shown(refused, namespace)).toContain('quotaExceeded')
	})

	test('shows the operator the DNS records of its hosts', async () => {
		const context = setup()
		const { namespace } = await context.republish(context.planned)
		const labels = context.capabilities.operator?.present(namespace).facts.map(({ label }) => label)
		expect(labels).toContain('DNS record for notes.example.com')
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
