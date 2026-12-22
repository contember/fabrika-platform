// A deploy's reading of Kubernetes against the fake API server and the controllers a test plays: an apply that
// converges, a create that tells its own earlier create, a rollout read as kubectl reads one, a revert to a recorded
// revision that a write in between cannot be lost to, and a Job's verdict.

import { describe, expect, test } from 'bun:test'
import {
	applyObject,
	type ContainerInput,
	createObject,
	deleteObject,
	deniesAllIngress,
	denyIngressPolicy,
	deploymentAddress,
	deploymentObject,
	deploymentRevision,
	isConflict,
	jobAddress,
	jobObject,
	jobState,
	kubernetesClient,
	KubernetesError,
	kubernetesPath,
	listIdentities,
	networkPolicyAddress,
	readDeployment,
	readIdentity,
	readJob,
	revertDeployment,
	rolloutState,
	secretAddress,
	secretObject,
	servingRevision,
	templateAnnotation,
	unmentionedNames,
} from '..'
import { fakeKubernetes, finishJob, rollOut } from '../testing'

const NAMESPACE = 'ns-acme-prod'
const NAME = 'e5-notes-prod'
const RUN = 'fabrika/run'
const digest = (character: string): string => `europe-west3-docker.pkg.dev/fabrika-prod/fabrika-apps/notes/prod@sha256:${character.repeat(64)}`
const container = (image: string): ContainerInput & { readonly port: number } => ({
	name: 'server',
	image,
	command: ['bun', 'run', 'start'],
	env: [],
	cpu: '250m',
	memory: '512Mi',
	runAs: { uid: 1000, gid: 1000 },
	port: 3000,
})
const deployment = (image: string, run: string, env: ContainerInput['env'] = []) =>
	deploymentObject({
		namespace: NAMESPACE,
		name: NAME,
		selector: { 'app.kubernetes.io/name': 'notes', 'app.kubernetes.io/instance': 'prod' },
		labels: {},
		podAnnotations: { [RUN]: run },
		replicas: 1,
		progressDeadlineSeconds: 600,
		container: { ...container(image), env },
	})
const path = kubernetesPath(deploymentAddress(NAMESPACE, NAME))

function setup() {
	const fake = fakeKubernetes([NAMESPACE])
	return { fake, client: kubernetesClient({ credentials: fake.credentials, fetch: fake.fetch }) }
}

/** The Deployment as the deploy reads it; fails the test when there is none. */
async function read(client: ReturnType<typeof setup>['client']) {
	const found = await readDeployment(client, NAMESPACE, NAME)
	if (found === null) throw new Error('no Deployment')
	return found
}

describe('a rollout', () => {
	test('is progressing until the controller observed it, then complete, or failed past its deadline', async () => {
		const { fake, client } = setup()
		const applied = await applyObject(client, 'Deployments.Apply', deploymentAddress(NAMESPACE, NAME), deployment(digest('a'), 'run-1'))
		expect(applied.generation).toBe(1)
		expect(rolloutState(await read(client))).toBe('progressing')
		rollOut(fake, path, 'ready')
		const first = await read(client)
		expect([rolloutState(first), deploymentRevision(first), templateAnnotation(first, RUN)]).toEqual(['complete', '1', 'run-1'])
		const second = await applyObject(client, 'Deployments.Apply', deploymentAddress(NAMESPACE, NAME), deployment(digest('b'), 'run-2'))
		expect(second.generation).toBe(2)
		// The status still speaks of generation 1: not observed yet, whatever it says.
		expect(rolloutState(await read(client))).toBe('progressing')
		rollOut(fake, path, 'stuck')
		const stuck = await read(client)
		expect([rolloutState(stuck), deploymentRevision(stuck)]).toEqual(['failed', '2'])
	})

	test('an apply of the same object is no new generation, so a repeated write after a lost answer rolls nothing', async () => {
		const { client } = setup()
		const address = deploymentAddress(NAMESPACE, NAME)
		await applyObject(client, 'Deployments.Apply', address, deployment(digest('a'), 'run-1'))
		expect((await applyObject(client, 'Deployments.Apply', address, deployment(digest('a'), 'run-1'))).generation).toBe(1)
	})
})

describe('a revert', () => {
	/** The writes the fake received for the Deployment: every apply, the revert's included. */
	const writes = (fake: ReturnType<typeof setup>['fake']) => fake.calls.filter((call) => call.path === path && call.method !== 'GET')

	test("applies the recorded revision's template back under Fabrika's field manager, without the hash label", async () => {
		const { fake, client } = setup()
		const address = deploymentAddress(NAMESPACE, NAME)
		await applyObject(client, 'Deployments.Apply', address, deployment(digest('a'), 'run-1'))
		rollOut(fake, path, 'ready')
		await applyObject(client, 'Deployments.Apply', address, deployment(digest('b'), 'run-2'))
		rollOut(fake, path, 'stuck')
		const before = await read(client)
		expect(await revertDeployment(client, NAMESPACE, NAME, '1')).toBe('reverted')
		const reverted = await read(client)
		expect(templateAnnotation(reverted, RUN)).toBe('run-1')
		expect(JSON.stringify(reverted.spec.template)).toContain(digest('a'))
		expect(JSON.stringify(reverted.spec.template)).not.toContain('pod-template-hash')
		// One owner for the restored template: an apply like every other write, conditional on the version it read, and
		// the whole spec, so the apply removes nothing of it.
		const revert = writes(fake).at(-1)
		expect(revert).toMatchObject({
			method: 'PATCH',
			query: { fieldManager: 'fabrika' },
			body: { metadata: { resourceVersion: before.metadata.resourceVersion } },
		})
		expect(reverted.spec).toMatchObject({ replicas: 1, revisionHistoryLimit: 10, strategy: { rollingUpdate: { maxUnavailable: 0 } } })
		expect(reverted.metadata.labels).toEqual(before.metadata.labels)
		// The controller takes the old template's ReplicaSet back as the next revision, as Kubernetes does.
		rollOut(fake, path, 'ready')
		const after = await read(client)
		expect([rolloutState(after), deploymentRevision(after)]).toEqual(['complete', '3'])
	})

	test('a successor whose predecessor reverted finds it done, before and after the controller renumbered', async () => {
		const { fake, client } = setup()
		const address = deploymentAddress(NAMESPACE, NAME)
		await applyObject(client, 'Deployments.Apply', address, deployment(digest('a'), 'run-1'))
		rollOut(fake, path, 'ready')
		await applyObject(client, 'Deployments.Apply', address, deployment(digest('b'), 'run-2'))
		rollOut(fake, path, 'stuck')
		expect(await revertDeployment(client, NAMESPACE, NAME, '1')).toBe('reverted')
		const written = writes(fake).length
		// The answer was lost: the checkpoint still says revision 1.
		expect(await revertDeployment(client, NAMESPACE, NAME, '1')).toBe('reverted')
		rollOut(fake, path, 'ready')
		expect(deploymentRevision(await read(client))).toBe('3')
		expect(await revertDeployment(client, NAMESPACE, NAME, '1')).toBe('reverted')
		expect(writes(fake)).toHaveLength(written)
	})

	test('a revision no ReplicaSet carries, and a Deployment that is gone, are said so', async () => {
		const { fake, client } = setup()
		expect(await revertDeployment(client, NAMESPACE, NAME, '1')).toBe('absent')
		await applyObject(client, 'Deployments.Apply', deploymentAddress(NAMESPACE, NAME), deployment(digest('a'), 'run-1'))
		rollOut(fake, path, 'ready')
		expect(await revertDeployment(client, NAMESPACE, NAME, '7')).toBe('revision_gone')
		expect(() => revertDeployment(client, NAMESPACE, NAME, '07')).toThrow('revision number')
	})

	test('a write since the Deployment was read refuses the revert, never overwritten', async () => {
		const { fake, client } = setup()
		const address = deploymentAddress(NAMESPACE, NAME)
		await applyObject(client, 'Deployments.Apply', address, deployment(digest('a'), 'run-1'))
		rollOut(fake, path, 'ready')
		await applyObject(client, 'Deployments.Apply', address, deployment(digest('b'), 'run-2'))
		rollOut(fake, path, 'stuck')
		fake.failNext('PATCH', path, 409, 'Conflict')
		let error: unknown
		try {
			await revertDeployment(client, NAMESPACE, NAME, '1')
		} catch (thrown) {
			error = thrown
		}
		expect(error instanceof KubernetesError && isConflict(error)).toBe(true)
		expect(templateAnnotation(await read(client), RUN)).toBe('run-2')
	})

	test('a template another writer put there since is not taken back', async () => {
		const { fake, client } = setup()
		const address = deploymentAddress(NAMESPACE, NAME)
		for (const [image, run] of [['a', 'run-1'], ['b', 'run-2'], ['c', 'run-3']] as const) {
			await applyObject(client, 'Deployments.Apply', address, deployment(digest(image), run))
			rollOut(fake, path, 'ready')
		}
		expect(await revertDeployment(client, NAMESPACE, NAME, '1', undefined, { annotation: RUN, value: 'run-2' })).toBe('superseded')
		expect(templateAnnotation(await read(client), RUN)).toBe('run-3')
		expect(await revertDeployment(client, NAMESPACE, NAME, '1', undefined, { annotation: RUN, value: 'run-3' })).toBe('reverted')
	})

	test("an apply that names a version is refused once the object moved past it, as the revert's is", async () => {
		const { fake, client } = setup()
		const address = deploymentAddress(NAMESPACE, NAME)
		const first = await applyObject(client, 'Deployments.Apply', address, deployment(digest('a'), 'run-1'))
		rollOut(fake, path, 'ready')
		const stale = { ...deployment(digest('b'), 'run-2'), metadata: { name: NAME, namespace: NAMESPACE, resourceVersion: first.resourceVersion } }
		let error: unknown
		try {
			await applyObject(client, 'Deployments.Apply', address, stale)
		} catch (thrown) {
			error = thrown
		}
		expect(error instanceof KubernetesError && isConflict(error)).toBe(true)
		expect(templateAnnotation(await read(client), RUN)).toBe('run-1')
	})

	test('raises a ranked variable above every kept version, once, and only where the restored one has it below', async () => {
		const ranked = { variable: 'RANK', next: (highest: string) => `${highest}+` }
		const address = deploymentAddress(NAMESPACE, NAME)
		const versions = async (ranks: readonly (string | null)[]) => {
			const { fake, client } = setup()
			for (const [index, rank] of ranks.entries()) {
				const env = rank === null ? [] : [{ name: 'OTHER', value: 'kept' }, { name: 'RANK', value: rank }]
				await applyObject(client, 'Deployments.Apply', address, deployment(digest('a'), `run-${index + 1}`, env))
				rollOut(fake, path, 'ready')
			}
			const revert = () => revertDeployment(client, NAMESPACE, NAME, '1', undefined, undefined, ranked)
			const envOf = async () => (await read(client)).spec.template.spec?.containers?.[0]?.env ?? []
			return { fake, revert, envOf }
		}
		// The highest is a version in between, not the one that is replaced.
		const raised = await versions(['1', '3', '2'])
		expect(await raised.revert()).toBe('reverted')
		expect(await raised.envOf()).toEqual([{ name: 'OTHER', value: 'kept' }, { name: 'RANK', value: '3+' }])
		const written = writes(raised.fake).length
		expect(await raised.revert()).toBe('reverted')
		expect(writes(raised.fake)).toHaveLength(written)
		// Nothing outranks it, or it has no such variable.
		for (const [ranks, env] of [[['1', null], '1'], [[null, '2'], undefined]] as const) {
			const { revert, envOf } = await versions(ranks)
			expect(await revert()).toBe('reverted')
			expect((await envOf()).find(({ name }) => name === 'RANK')?.value).toBe(env)
		}
	})

	test('a ReplicaSet another Deployment owns is never taken', async () => {
		const { fake, client } = setup()
		await applyObject(client, 'Deployments.Apply', deploymentAddress(NAMESPACE, NAME), deployment(digest('a'), 'run-1'))
		rollOut(fake, path, 'ready')
		// A ReplicaSet with the same labels and revision, owned by another object.
		fake.seed(`/apis/apps/v1/namespaces/${NAMESPACE}/replicasets/${NAME}-foreign`, {
			metadata: {
				name: `${NAME}-foreign`,
				labels: { 'app.kubernetes.io/name': 'notes', 'app.kubernetes.io/instance': 'prod' },
				annotations: { 'deployment.kubernetes.io/revision': '9' },
				ownerReferences: [{ uid: 'someone-else', controller: true }],
			},
			spec: { template: { metadata: { labels: {} }, spec: { containers: [] } } },
		})
		expect(await revertDeployment(client, NAMESPACE, NAME, '9')).toBe('revision_gone')
	})
})

describe('the revision that serves', () => {
	const address = deploymentAddress(NAMESPACE, NAME)
	/** Writes the version of `run` and plays its rollout. */
	const roll = async ({ fake, client }: ReturnType<typeof setup>, image: string, run: string, outcome: 'ready' | 'stuck' | 'slow') => {
		await applyObject(client, 'Deployments.Apply', address, deployment(digest(image), run))
		rollOut(fake, path, outcome)
	}
	const serving = async ({ client }: ReturnType<typeof setup>) => servingRevision(client, NAMESPACE, await read(client))
	/** Gives the kept version of `run` this many available pods. */
	const available = (fake: ReturnType<typeof setup>['fake'], run: string, pods: number) => {
		const kept = fake.paths().filter((entry) => entry.includes('/replicasets/') && JSON.stringify(fake.get(entry)).includes(`"${run}"`))
		for (const entry of kept) {
			fake.update(entry, (object) => {
				object['status'] = { availableReplicas: pods }
			})
		}
	}

	test("is the Deployment's own once it completed, even while its only pod is lost", async () => {
		const at = setup()
		await roll(at, 'a', 'run-1', 'ready')
		expect(await serving(at)).toBe('1')
		at.fake.update(path, (object) => {
			object['status'] = {
				observedGeneration: 1,
				replicas: 1,
				updatedReplicas: 1,
				availableReplicas: 0,
				conditions: [{ type: 'Progressing', status: 'True', reason: 'NewReplicaSetAvailable' }],
			}
		})
		available(at.fake, 'run-1', 0)
		expect(rolloutState(await read(at.client))).toBe('progressing')
		expect(await serving(at)).toBe('1')
	})

	test('is the earlier one beside a version that failed, still moves, or was not seen by the controller', async () => {
		for (const outcome of ['stuck', 'slow', null] as const) {
			const at = setup()
			await roll(at, 'a', 'run-1', 'ready')
			await applyObject(at.client, 'Deployments.Apply', address, deployment(digest('b'), 'run-2'))
			if (outcome !== null) rollOut(at.fake, path, outcome)
			expect(await serving(at)).toBe('1')
		}
	})

	test('is never a version that got some pods ready and did not complete, nor lost by a revert that renumbered', async () => {
		const at = setup()
		await roll(at, 'a', 'run-1', 'ready')
		await roll(at, 'b', 'run-2', 'slow')
		available(at.fake, 'run-2', 1)
		await roll(at, 'c', 'run-3', 'stuck')
		expect(await serving(at)).toBe('1')
		// Put back, the first version is revision 4, and still the one that served first.
		expect(await revertDeployment(at.client, NAMESPACE, NAME, '1')).toBe('reverted')
		rollOut(at.fake, path, 'slow')
		available(at.fake, 'run-1', 1)
		expect(await serving(at)).toBe('4')
	})

	test('is none when no version has an available pod', async () => {
		const at = setup()
		await roll(at, 'a', 'run-1', 'stuck')
		expect(await serving(at)).toBeUndefined()
	})
})

describe('a default-deny policy', () => {
	test('denies every pod all ingress; one that is gone or was edited does not', async () => {
		const { fake, client } = setup()
		const policy = denyIngressPolicy({ namespace: NAMESPACE, name: 'deny' })
		const denies = () => deniesAllIngress(client, NAMESPACE, 'deny')
		const at = kubernetesPath(networkPolicyAddress(NAMESPACE, 'deny'))
		expect(await denies()).toBe(false)
		fake.seed(at, policy)
		expect(await denies()).toBe(true)
		const edited = [
			{ podSelector: {}, policyTypes: ['Ingress'], ingress: [{}] },
			{ podSelector: { matchLabels: { app: 'notes' } }, policyTypes: ['Ingress'] },
			{ podSelector: { matchExpressions: [{ key: 'app', operator: 'Exists' }] }, policyTypes: ['Ingress'] },
			{ podSelector: {}, policyTypes: ['Egress'] },
		]
		for (const spec of edited) {
			fake.seed(at, { ...policy, spec })
			expect(await denies()).toBe(false)
		}
	})
})

describe('what the kept versions name', () => {
	test('is in use: the current template and every kept ReplicaSet count, a longer name does not', async () => {
		const { fake, client } = setup()
		const reading = (secret: string) =>
			deploymentObject({
				namespace: NAMESPACE,
				name: NAME,
				selector: { app: 'notes' },
				labels: {},
				podAnnotations: { [RUN]: secret },
				replicas: 1,
				progressDeadlineSeconds: 600,
				container: { ...container(digest('a')), env: [{ name: 'KEY', secret: { name: secret, key: 'KEY' } }] },
			})
		const names = ['s-old', 's-current', 's-next', 's-curr']
		expect(await unmentionedNames(client, NAMESPACE, NAME, names)).toEqual(names)
		await applyObject(client, 'Deployments.Apply', deploymentAddress(NAMESPACE, NAME), reading('s-old'))
		rollOut(fake, path, 'ready')
		await applyObject(client, 'Deployments.Apply', deploymentAddress(NAMESPACE, NAME), reading('s-current'))
		// The controller has made no ReplicaSet of the current template yet.
		expect(await unmentionedNames(client, NAMESPACE, NAME, names)).toEqual(['s-next', 's-curr'])
	})
})

describe("an object's identity", () => {
	test("is its name, uid and labels, listed by labels, and a Secret's data never leaves the server", async () => {
		const { fake } = setup()
		const answers: string[] = []
		const client = kubernetesClient({
			credentials: fake.credentials,
			fetch: async (url, init) => {
				const answer = await fake.fetch(url, init)
				if (init.method === 'GET') answers.push(await answer.clone().text())
				return answer
			},
		})
		const secret = (name: string, run: string) => secretObject({ namespace: NAMESPACE, name, labels: { app: 'notes', run }, data: { KEY: 'a value' } })
		await createObject(client, 'Secrets.Create', secretAddress(NAMESPACE), secret('s-one', '1'))
		await createObject(client, 'Secrets.Create', secretAddress(NAMESPACE), secret('s-two', '2'))
		const one = await readIdentity(client, 'Secrets.Get', secretAddress(NAMESPACE, 's-one'))
		expect(one).toEqual({ name: 's-one', uid: 'uid-1', labels: { app: 'notes', run: '1' } })
		expect(await readIdentity(client, 'Secrets.Get', secretAddress(NAMESPACE, 's-none'))).toBeNull()
		expect(await listIdentities(client, 'Secrets.List', secretAddress(NAMESPACE), { app: 'notes', run: '2' })).toEqual([
			{ name: 's-two', uid: 'uid-2', labels: { app: 'notes', run: '2' } },
		])
		expect(answers).toHaveLength(3)
		expect(answers.join()).not.toContain('"data"')
		expect(answers.join()).not.toContain('stringData')
	})
})

describe('a Job', () => {
	const job = (name: string) =>
		jobObject({
			namespace: NAMESPACE,
			name,
			labels: { 'app.kubernetes.io/name': 'notes' },
			activeDeadlineSeconds: 1800,
			container: { ...container(digest('a')), port: undefined, command: ['bun', 'run', 'migrate'] },
		})

	test("is created once: a second create is the first's", async () => {
		const { client } = setup()
		expect(await createObject(client, 'Jobs.Create', jobAddress(NAMESPACE), job('m5-notes-prod-11111111'))).toBe('created')
		expect(await createObject(client, 'Jobs.Create', jobAddress(NAMESPACE), job('m5-notes-prod-11111111'))).toBe('exists')
	})

	test('runs until its Complete or Failed condition, never on an interim one', async () => {
		const { fake, client } = setup()
		for (const [name, outcome] of [['m5-notes-prod-aaaaaaaa', 'succeeded'], ['m5-notes-prod-bbbbbbbb', 'failed']] as const) {
			await createObject(client, 'Jobs.Create', jobAddress(NAMESPACE), job(name))
			const created = await readJob(client, NAMESPACE, name)
			expect(created === null ? null : jobState(created)).toBe('running')
			fake.update(kubernetesPath(jobAddress(NAMESPACE, name)), (stored) => {
				stored['status'] = { conditions: [{ type: outcome === 'succeeded' ? 'SuccessCriteriaMet' : 'FailureTarget', status: 'True' }] }
			})
			const interim = await readJob(client, NAMESPACE, name)
			expect(interim === null ? null : jobState(interim)).toBe('running')
			finishJob(fake, kubernetesPath(jobAddress(NAMESPACE, name)), outcome)
			const done = await readJob(client, NAMESPACE, name)
			expect(done === null ? null : jobState(done)).toBe(outcome)
		}
	})

	test('a Job that is gone reads as none, and its deletion says whether there was one', async () => {
		const { fake, client } = setup()
		expect(await readJob(client, NAMESPACE, 'm5-notes-prod-cccccccc')).toBeNull()
		await createObject(client, 'Jobs.Create', jobAddress(NAMESPACE), job('m5-notes-prod-cccccccc'))
		expect(await deleteObject(client, 'Jobs.Delete', jobAddress(NAMESPACE, 'm5-notes-prod-cccccccc'))).toBe(true)
		expect(await deleteObject(client, 'Jobs.Delete', jobAddress(NAMESPACE, 'm5-notes-prod-cccccccc'))).toBe(false)
		expect(fake.calls.filter((call) => call.method === 'DELETE').every((call) => call.query['propagationPolicy'] === 'Background')).toBe(true)
	})
})
