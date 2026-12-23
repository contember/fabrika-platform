// The namespace capability against the fake API server: a pass makes the Kubernetes namespace and its default-deny
// policy, a second one changes nothing, one somebody else made is never taken over, a policy that admits traffic is
// refused, and an environment's claims are answered from the cluster without a write.

import {
	deploymentAddress,
	jobAddress,
	kubernetesClient,
	kubernetesPath,
	namespaceAddress,
	networkPolicyAddress,
	roleBindingAddress,
	secretAddress,
} from '@fabrika/kubernetes'
import { FAKE_KUBERNETES_TOKEN, fakeKubernetes, finishJob } from '@fabrika/kubernetes/testing'
import {
	type ProviderDeploymentNamespace,
	ProviderNamespaceError,
	type ProviderNamespaceEvents,
	type ProviderNamespacePlanInput,
	type ProviderRegistration,
} from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import { GCP_APP_ID_MAX } from '../authoring'
import { type GcpAppTarget, type GcpNamespaceTarget, gcpNamespaceTargetCodec } from '../codecs'
import type { DatabaseInstance } from '../google/cloud-sql'
import { GCP_RIGHT_ATTEMPTS, gcpNamespaceCapabilities, type GcpProxySource } from '../namespace'
import {
	GCP_CONTROL_NAMESPACE_ROLE,
	GCP_DENY_POLICY,
	GCP_EGRESS_POLICY,
	gcpDatabaseInstance,
	gcpEnvironmentOf,
	gcpEnvironmentResources,
	gcpNamespaceLabels,
} from '../resources'
import { asControl, CONTROL_ACCOUNT, grantControl } from './helpers/control-rights'

const installation: GcpAppTarget = { projectId: 'fabrika-prod', region: 'europe-west3', cluster: 'fabrika', repository: 'fabrika' }
const proxySource: GcpProxySource = { repository: { owner: 'example', name: 'platform' }, commitSha: 'd'.repeat(40) }
const NAME = 'n6-shared-prod'
const NAMESPACE = kubernetesPath(namespaceAddress(NAME))
const POLICY = kubernetesPath(networkPolicyAddress(NAME, GCP_DENY_POLICY))
const EGRESS = kubernetesPath(networkPolicyAddress(NAME, GCP_EGRESS_POLICY))
const BINDING = kubernetesPath(roleBindingAddress(NAME, GCP_CONTROL_NAMESPACE_ROLE))
const signal = new AbortController().signal
/** What a delete somebody else sends carries, as the fake checks it. */
const DELETE_HEADERS = { authorization: `Bearer ${FAKE_KUBERNETES_TOKEN}`, accept: 'application/json' }

/** The database instances of the project, by name: none but in the test that adds one. */
const instances = new Map<string, DatabaseInstance>()
const shared = {
	databases: { getInstance: async (name: string) => instances.get(name) ?? null },
	databaseRange: '10.64.16.0/24',
	controlAccount: CONTROL_ACCOUNT,
	sleep: async () => {},
}

function setup() {
	const cluster = fakeKubernetes()
	const capabilities = gcpNamespaceCapabilities({
		installation,
		proxySource,
		...shared,
		kubernetes: kubernetesClient({ credentials: cluster.credentials, fetch: asControl(cluster) }),
	})
	const writes = () => cluster.calls.filter(({ method }) => method !== 'GET').map(({ method, path }) => `${method} ${path}`)
	return { cluster, capabilities, writes }
}

const events: ProviderNamespaceEvents = { checkpoint: async () => {}, boundary: async () => {} }
const mutation = (namespace: ProviderDeploymentNamespace) => ({ namespace, members: [], signal, events })
const planned = ({ capabilities }: Pick<ReturnType<typeof setup>, 'capabilities'>): ProviderDeploymentNamespace => {
	const plan = capabilities.operator?.plan({ id: 'shared', env: 'prod', preset: 'cheap' })
	if (plan === undefined) throw new Error('the provider offers no plan')
	return plan.namespace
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

describe('a Google Cloud namespace', () => {
	test("is planned with the installation's coordinates and its derived name, and takes no options", () => {
		const { capabilities } = setup()
		const namespace = planned({ capabilities })
		expect(gcpNamespaceTargetCodec.decode(namespace.target.payload)).toEqual({
			projectId: installation.projectId,
			region: installation.region,
			cluster: installation.cluster,
			kubernetesNamespace: NAME,
			sizing: 'cheap',
			proxyRepository: 'example/platform',
			proxyCommitSha: proxySource.commitSha,
		})
		expect(capabilities.normalize(namespace)).toEqual(namespace)
		expect(capabilities.namespaceResourceClaims(namespace)).toEqual([`namespace:${NAME}`, `database:${NAME}`])
		const input: ProviderNamespacePlanInput = { id: 'shared', env: 'prod', preset: 'cheap' }
		const plan = (change: Partial<ProviderNamespacePlanInput>) => () => capabilities.operator?.plan({ ...input, ...change })
		expect(plan({ options: {} })).not.toThrow()
		expect(plan({ options: { cluster: 'another' } })).toThrow('no options')
		expect(plan({ options: 'cluster' })).toThrow('no options')
		expect(plan({ preset: 'full' })).toThrow('cheap')
		expect(plan({ id: 'a'.repeat(60) })).toThrow('too long')
	})

	test('a target of another installation, another Kubernetes namespace or another size is refused before any call', async () => {
		const context = setup()
		const namespace = planned(context)
		const target = gcpNamespaceTargetCodec.decode(namespace.target.payload)
		const cases: readonly (readonly [Partial<GcpNamespaceTarget>, string])[] = [
			[{ projectId: 'another-project' }, 'another projectId'],
			[{ cluster: 'another' }, 'another cluster'],
			[{ kubernetesNamespace: 'kube-system' }, 'not its own'],
			[{ sizing: 'full' }, 'only a cheap namespace'],
			[{ proxyRepository: 'another/platform' }, 'another repository'],
		]
		for (const [change, message] of cases) {
			const payload = gcpNamespaceTargetCodec.encode({ ...target, ...change })
			const changed = { ...namespace, target: { ...namespace.target, payload } }
			expect(() => context.capabilities.normalize(changed)).toThrow(message)
			expect(await failure(context.capabilities.provision(mutation(changed)))).toMatchObject({ code: 'gcpTarget', retryable: false })
		}
		expect(context.cluster.calls).toEqual([])
	})

	test('a caller chooses no pin and no proxy build, and a pass keeps the ones that are stored', async () => {
		const context = setup()
		const namespace = planned(context)
		const target = gcpNamespaceTargetCodec.decode(namespace.target.payload)
		const stored = (change: Partial<GcpNamespaceTarget>) => ({
			...namespace,
			target: { ...namespace.target, payload: gcpNamespaceTargetCodec.encode({ ...target, ...change }) },
		})
		const older = stored({ proxyCommitSha: 'e'.repeat(40) })
		const built = stored({ proxyImageDigest: `sha256:${'a'.repeat(64)}`, proxyImageInputs: 'b'.repeat(64) })
		expect(() => context.capabilities.normalize(older)).toThrow('not one a caller chooses')
		expect(() => context.capabilities.normalize(built)).toThrow('never submitted')
		for (const kept of [older, built]) expect(await context.capabilities.reconcile(mutation(kept))).toEqual(kept)
	})

	test('is made with its labels and closed by its policy, and a second pass changes nothing', async () => {
		const context = setup()
		const { capabilities, cluster } = context
		const namespace = planned(context)
		expect(await capabilities.provision(mutation(namespace))).toEqual(namespace)
		expect(cluster.paths()).toEqual([NAMESPACE, BINDING, POLICY, EGRESS].sort())
		// No pod of it reaches a database's endpoint, the platform's own among them.
		expect(cluster.get(EGRESS)).toMatchObject({
			spec: {
				podSelector: {},
				policyTypes: ['Egress'],
				egress: [{ to: [{ ipBlock: { cidr: '0.0.0.0/0', except: ['10.64.16.0/24'] } }, { namespaceSelector: {} }] }],
			},
		})
		// Control's rights here, and nobody else's.
		expect(cluster.get(BINDING)).toMatchObject({
			roleRef: { kind: 'ClusterRole', name: GCP_CONTROL_NAMESPACE_ROLE },
			subjects: [{ kind: 'ServiceAccount', ...CONTROL_ACCOUNT }],
		})
		expect(cluster.get(NAMESPACE)).toMatchObject({
			metadata: { labels: { ...gcpNamespaceLabels('shared', 'prod'), 'pod-security.kubernetes.io/enforce': 'restricted' } },
		})
		expect(cluster.get(POLICY)).toMatchObject({ spec: { podSelector: {}, policyTypes: ['Ingress'] } })
		expect(context.writes()[0]).toBe('POST /api/v1/namespaces')

		const before = JSON.stringify([cluster.get(NAMESPACE), cluster.get(POLICY)])
		await capabilities.reconcile(mutation(namespace))
		expect(JSON.stringify([cluster.get(NAMESPACE), cluster.get(POLICY)])).toBe(before)
		expect(context.writes().filter((write) => write.startsWith('POST'))).toHaveLength(1)
	})

	test('holds its name for as long as its database is there, and says what it costs and what stops it', async () => {
		const { capabilities } = setup()
		const namespace = planned({ capabilities })
		const claimed = () => capabilities.claimedResources?.({ namespace, resourceKeys: [`database:${NAME}`], signal })
		expect(await claimed()).toEqual([{ resourceKey: `database:${NAME}`, exists: false }])
		instances.set(NAME, { state: 'ready', region: 'europe-west3', labels: {}, address: '10.64.16.5', host: null })
		expect(await claimed()).toEqual([{ resourceKey: `database:${NAME}`, exists: true }])
		instances.clear()

		const target = gcpNamespaceTargetCodec.decode(namespace.target.payload)
		const payload = gcpNamespaceTargetCodec.encode({ ...target, databaseState: 'ready', databaseRefusal: 'InstanceGone' })
		const gone = { ...namespace, target: { ...namespace.target, payload } }
		expect(() => capabilities.normalize(gone)).toThrow('never submitted')
		const text = (shown: ProviderDeploymentNamespace) => capabilities.operator?.present(shown).instructions.join('\n')
		expect(text(namespace)).toContain('billed from then on')
		expect(text(gone)).toContain('restore it from a backup')
	})

	test('a policy that is gone is written again', async () => {
		const context = setup()
		const namespace = planned(context)
		const labels = gcpNamespaceLabels('shared', 'prod')
		context.cluster.seed(NAMESPACE, { apiVersion: 'v1', kind: 'Namespace', metadata: { name: NAME, uid: 'uid-made', resourceVersion: '1', labels } })
		await context.capabilities.reconcile(mutation(namespace))
		expect(context.cluster.get(POLICY)).toBeDefined()
	})

	test('a Kubernetes namespace somebody else made is refused and left as it is, also when it appears during the pass', async () => {
		const foreign: readonly Readonly<Record<string, string>>[] = [
			{},
			{ team: 'another' },
			// Fabrika's, but of another namespace.
			gcpNamespaceLabels('shared', 'staging'),
		]
		for (const labels of foreign) {
			const context = setup()
			const namespace = planned(context)
			context.cluster.seed(NAMESPACE, { apiVersion: 'v1', kind: 'Namespace', metadata: { name: NAME, uid: 'uid-other', resourceVersion: '1', labels } })
			const error = await failure(context.capabilities.provision(mutation(namespace)))
			expect(error).toMatchObject({ code: 'gcpNamespace', retryable: false })
			expect(error.message).toContain('was not made for this namespace')
			expect(context.writes()).toEqual([])
		}

		const { cluster } = setup()
		const raced = gcpNamespaceCapabilities({
			installation,
			proxySource,
			...shared,
			kubernetes: kubernetesClient({
				credentials: cluster.credentials,
				fetch: (url, init) => {
					if (init.method === 'POST') {
						cluster.seed(NAMESPACE, { apiVersion: 'v1', kind: 'Namespace', metadata: { name: NAME, uid: 'uid-other', resourceVersion: '1' } })
					}
					return cluster.fetch(url, init)
				},
			}),
		})
		const error = await failure(raced.provision(mutation(planned({ capabilities: raced }))))
		expect(error.message).toContain('was not made for this namespace')
		expect(cluster.get(POLICY)).toBeUndefined()
	})

	test('one deleted, or replaced by somebody else, after its labels were read is not written to', async () => {
		for (const replaced of [true, false]) {
			const { cluster } = setup()
			const metadata = { name: NAME, uid: 'uid-made', resourceVersion: '1', labels: gcpNamespaceLabels('shared', 'prod') }
			cluster.seed(NAMESPACE, { apiVersion: 'v1', kind: 'Namespace', metadata })
			const other = { apiVersion: 'v1', kind: 'Namespace', metadata: { name: NAME, uid: 'uid-other', resourceVersion: '2' } }
			const raced = gcpNamespaceCapabilities({
				installation,
				proxySource,
				...shared,
				kubernetes: kubernetesClient({
					credentials: cluster.credentials,
					fetch: async (url, init) => {
						if (init.method === 'PATCH' && new URL(url).pathname === NAMESPACE) {
							await cluster.fetch(url, { ...init, method: 'DELETE', body: undefined, headers: DELETE_HEADERS })
							if (replaced) cluster.seed(NAMESPACE, other)
						}
						return cluster.fetch(url, init)
					},
				}),
			})
			const error = await failure(raced.reconcile(mutation(planned({ capabilities: raced }))))
			expect(error).toMatchObject({ code: 'gcpNamespaceReplaced', retryable: true })
			expect(cluster.get(NAMESPACE)).toEqual(replaced ? other : undefined)
			expect(cluster.get(POLICY)).toBeUndefined()
		}
	})

	test('a policy edited to admit traffic is refused, not reported as closed', async () => {
		const context = setup()
		const namespace = planned(context)
		await context.capabilities.provision(mutation(namespace))
		// Another writer's rule: an apply of what Fabrika renders leaves it. The fake owns `spec` whole, so the edit is
		// made as the policy is read back.
		const edited = gcpNamespaceCapabilities({
			installation,
			proxySource,
			...shared,
			kubernetes: kubernetesClient({
				credentials: context.cluster.credentials,
				fetch: (url, init) => {
					if (init.method === 'GET' && new URL(url).pathname === POLICY) {
						context.cluster.update(POLICY, (policy) => {
							policy['spec'] = { podSelector: {}, policyTypes: ['Ingress'], ingress: [{}] }
						})
					}
					return context.cluster.fetch(url, init)
				},
			}),
		})
		const error = await failure(edited.reconcile(mutation(namespace)))
		expect(error).toMatchObject({ code: 'gcpNamespace', retryable: false })
		expect(error.message).toContain('changed to admit traffic')
	})

	test('one being deleted is left to a later reconcile, and nothing is written into it', async () => {
		const context = setup()
		const namespace = planned(context)
		const metadata = {
			name: NAME,
			uid: 'uid-made',
			resourceVersion: '1',
			labels: gcpNamespaceLabels('shared', 'prod'),
			deletionTimestamp: '2026-12-22T10:00:00Z',
		}
		context.cluster.seed(NAMESPACE, { apiVersion: 'v1', kind: 'Namespace', metadata })
		const error = await failure(context.capabilities.reconcile(mutation(namespace)))
		expect(error).toMatchObject({ code: 'gcpNamespaceDeleting', retryable: true })
		expect(context.writes()).toEqual([])
	})

	test("a refused call is named by its operation and reason, retryable as the server's answer says", async () => {
		const outcome = async (code: number, reason: string) => {
			const context = setup()
			for (let sent = 0; sent < GCP_RIGHT_ATTEMPTS; sent += 1) context.cluster.failNext('PATCH', POLICY, code, reason)
			return failure(context.capabilities.provision(mutation(planned(context))))
		}
		expect(await outcome(503, 'ServiceUnavailable')).toMatchObject({ code: 'kubernetesCall', retryable: true })
		const refused = await outcome(403, 'Forbidden')
		expect(refused).toMatchObject({ code: 'kubernetesCall', retryable: false })
		expect(refused.message).toBe('gcp: NetworkPolicies.Apply failed (Forbidden)')
	})

	test("waits for the API server to know Control's new right", async () => {
		const context = setup()
		const namespace = planned(context)
		for (let sent = 1; sent < GCP_RIGHT_ATTEMPTS; sent += 1) context.cluster.failNext('PATCH', POLICY, 403, 'Forbidden')
		// The read right after it may meet another replica, which does not know the right yet.
		context.cluster.failNext('GET', POLICY, 403, 'Forbidden')
		expect(await context.capabilities.provision(mutation(namespace))).toEqual(namespace)
		expect(context.cluster.get(POLICY)).toBeDefined()
	})
})

describe("an environment's claims", () => {
	const registration: ProviderRegistration = {
		app: { id: 'notes', source: { repoUrl: 'https://github.com/example/notes', ref: 'main' } },
		environment: {
			appId: 'notes',
			env: 'prod',
			target: { provider: 'gcp', version: 1, payload: {} },
			artifact: { provider: 'gcp', version: 1, payload: {} },
		},
	}
	const claims = ['deployment', 'service', 'networkpolicy', 'secrets', 'jobs'].map((kind) => `${kind}:e5-notes-prod`)

	test('are each answered from the cluster, without a write', async () => {
		const context = setup()
		const { capabilities, cluster } = context
		const namespace = planned(context)
		expect(capabilities.registrationResourceClaims(registration)).toEqual(claims)
		const answered = async () => (await capabilities.claimedResources?.({ namespace, resourceKeys: claims, signal }))?.map(({ exists }) => exists)
		// Without its Kubernetes namespace nothing of the environment is there.
		expect(await answered()).toEqual([false, false, false, false, false])
		await capabilities.provision(mutation(namespace))
		expect(await answered()).toEqual([false, false, false, false, false])
		const before = context.writes()

		const { labels } = gcpEnvironmentResources('notes', 'prod')
		const object = (name: string, of: Readonly<Record<string, string>>) => ({
			metadata: { name, uid: `uid-${name}`, resourceVersion: '1', labels: of },
		})
		cluster.seed(kubernetesPath(deploymentAddress(NAME, 'e5-notes-prod')), object('e5-notes-prod', labels))
		// Another environment's Secret is not this one's.
		cluster.seed(kubernetesPath(secretAddress(NAME, 's4-crm-prod')), object('s4-crm-prod', gcpEnvironmentResources('crm', 'prod').labels))
		expect(await answered()).toEqual([true, false, false, false, false])
		cluster.seed(kubernetesPath(secretAddress(NAME, 's5-notes-prod-8e4b1f07')), object('s5-notes-prod-8e4b1f07', labels))
		expect(await answered()).toEqual([true, false, false, true, false])
		expect(context.writes()).toEqual(before)

		// The same application registered in another namespace finds nothing of this one's, its database neither.
		const other = capabilities.operator?.plan({ id: 'another', env: 'prod', preset: 'cheap' }).namespace
		if (other === undefined) throw new Error('the provider offers no plan')
		await capabilities.provision(mutation(other))
		const elsewhere = await capabilities.claimedResources?.({ namespace: other, resourceKeys: claims, signal })
		expect(elsewhere?.map(({ exists }) => exists)).toEqual([false, false, false, false, false])
		expect(gcpDatabaseInstance('another', 'prod')).not.toBe(gcpDatabaseInstance('shared', 'prod'))
	})

	test('hold its names while a migration of a cancelled run still runs, and no longer once it ended', async () => {
		const context = setup()
		const namespace = planned(context)
		context.cluster.seed(NAMESPACE, { metadata: { name: NAME, uid: 'uid-made', resourceVersion: '1' } })
		grantControl(context.cluster, NAME)
		const job = kubernetesPath(jobAddress(NAME, 'm5-notes-prod-8e4b1f07'))
		const { labels } = gcpEnvironmentResources('notes', 'prod')
		context.cluster.seed(job, { metadata: { name: 'm5-notes-prod-8e4b1f07', uid: 'uid-job', resourceVersion: '1', labels } })
		const exists = async () => (await context.capabilities.claimedResources?.({ namespace, resourceKeys: claims, signal }))?.map((one) => one.exists)
		expect(await exists()).toEqual([false, false, false, false, true])
		finishJob(context.cluster, job, 'failed')
		expect(await exists()).toEqual([false, false, false, false, false])
	})

	test('of a kind or name this provider does not make have no answer', async () => {
		const context = setup()
		const namespace = planned(context)
		for (const key of ['bucket:e5-notes-prod', 'deployment:kube-dns', 'secrets:', 'e5-notes-prod', 'namespace:kube-system']) {
			const answer = context.capabilities.claimedResources?.({ namespace, resourceKeys: [key], signal })
			expect(await answer?.then(() => 'answered', () => 'refused')).toBe('refused')
		}
		expect(context.cluster.calls).toEqual([])
	})

	test("an environment is read back from its objects' name, hyphens in its application id included", () => {
		for (const [appId, env] of [['notes', 'prod'], ['a-b', 'c'], ['a', 'b-c'], ['a'.repeat(GCP_APP_ID_MAX), 'production-eu']] as const) {
			expect(gcpEnvironmentOf(gcpEnvironmentResources(appId, env).deployment)).toEqual({ appId, env })
		}
		for (const name of ['e5-notes', 'e4-notes-prod', 'e05-notes-prod', 's5-notes-prod', 'e5-notes-']) expect(gcpEnvironmentOf(name)).toBeNull()
	})
})
