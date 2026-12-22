// A deploy against the fake API server and a fake Cloud Build: what is called in which order behind which marker, what a
// failure at each step leaves, and that no credential reaches a log line or a checkpoint.

import {
	denyIngressPolicy,
	deploymentAddress,
	jobAddress,
	kubernetesClient,
	kubernetesPath,
	networkPolicyAddress,
	secretAddress,
} from '@fabrika/kubernetes'
import { FAKE_KUBERNETES_TOKEN, fakeKubernetes, finishJob, rollOut } from '@fabrika/kubernetes/testing'
import type { JsonValue, ProviderRunEvents } from '@fabrika/provider-contract'
import { afterEach, describe, expect, setSystemTime, test } from 'bun:test'
import { GCP_CALL_ATTEMPTS, GCP_DEPLOY_STEPS, gcpDeploy, type GcpDeployInput } from '../deploy'
import type { CloudBuild } from '../google/cloud-build'
import { gcpSourceObject, type StoragePartWriter } from '../google/storage'
import { JOB_SCHEDULE_GENERATION } from '../job-schedule'
import { gcpPrivateService } from '../private-service'
import { gcpEnvironmentResources, gcpRunResources } from '../resources'
import type { RecordedCheckpoint } from '../run-attempt'
import { asControl, grantControl } from './helpers/control-rights'

const NAMESPACE = 'ns-acme-prod'
const DENY = 'deny-ingress'
const TOKENS = [
	'019b0d2e-7c4a-7f3e-9a61-5d2c8e4b1f07',
	'019b0d2e-7c4a-7f3e-9a61-5d2c8e4b1f08',
	'019b0d2e-7c4a-7f3e-9a61-5d2c8e4b1f09',
] as const
const BUILD = '0accec26-d6de-4757-8e74-d080f38eaaab'
const DIGEST = `sha256:${'ab'.repeat(32)}`
const OWNER_URL = 'postgres://owner:owner-password@db.internal/notes'
const RUNTIME_URL = 'postgres://runtime:runtime-password@db.internal/notes'
const resources = gcpEnvironmentResources('notes', 'prod')
const DEPLOYMENT = kubernetesPath(deploymentAddress(NAMESPACE, resources.deployment))
const PRIVATE_SERVICE = kubernetesPath(deploymentAddress(NAMESPACE, resources.privateService))
const secretPath = (name: string): string => kubernetesPath(secretAddress(NAMESPACE, name))
const jobPath = (name: string): string => kubernetesPath(jobAddress(NAMESPACE, name))

const image = `docker.io/acme/solver@${DIGEST}`
const services = { solver: { image, port: 8080, vcpu: null, memoryMib: null, maxInstances: 1, egress: [] } }
const solver = gcpPrivateService({ services }, NAMESPACE, resources)

/** What a deploy changes of a cloud that answers every call well. */
interface Scenario {
	readonly token?: string
	readonly buildEnds?: CloudBuild['state']
	/** `null` leaves the Job running. */
	readonly job?: 'succeeded' | 'failed' | null
	readonly rollout?: 'ready' | 'stuck' | 'slow'
	/** The application's private service, and how its own rollout ends. */
	readonly service?: 'ready' | 'stuck'
	/** Called with each request to Kubernetes before it is sent. */
	readonly onKubernetes?: (method: string | undefined, path: string) => void
	readonly init?: readonly (readonly string[])[]
	readonly environment?: Readonly<Record<string, string>>
	readonly dryRun?: boolean
	readonly signal?: AbortSignal
	/** Called before each read of the build. */
	readonly onPoll?: () => void
}

afterEach(() => {
	setSystemTime()
})

/** One cluster, on which deploys follow each other. */
function cluster() {
	const fake = fakeKubernetes([NAMESPACE])
	fake.seed(kubernetesPath(networkPolicyAddress(NAMESPACE, DENY)), denyIngressPolicy({ namespace: NAMESPACE, name: DENY }))
	grantControl(fake, NAMESPACE)

	const deploy = async (scenario: Scenario = {}) => {
		const token = scenario.token ?? TOKENS[0]
		const calls: string[] = []
		const lines: string[] = []
		const checkpoints: JsonValue[] = []
		const seen = fake.calls.length
		const events: ProviderRunEvents = {
			log: (line) => {
				lines.push(line)
			},
			externalId: async (id, state) => {
				calls.push(`externalId ${id}`)
				if (state !== undefined) checkpoints.push(state)
			},
			checkpoint: async (state) => {
				calls.push('checkpoint')
				checkpoints.push(state)
			},
			boundary: async () => {},
		}
		// The controllers act as soon as their object is written.
		const kubernetes = kubernetesClient({
			credentials: fake.credentials,
			fetch: async (url, init) => {
				const path = new URL(url).pathname
				calls.push(`${init.method} ${path.slice(path.lastIndexOf(`/${NAMESPACE}/`) + NAMESPACE.length + 2)}`)
				scenario.onKubernetes?.(init.method, path)
				const answer = await asControl(fake)(url, init)
				if (!answer.ok) return answer
				const { migrationJob } = gcpRunResources('notes', 'prod', token)
				if (init.method === 'POST' && path.endsWith('/jobs') && scenario.job !== null) finishJob(fake, jobPath(migrationJob), scenario.job ?? 'succeeded')
				if (init.method === 'PATCH' && path === PRIVATE_SERVICE) rollOut(fake, path, scenario.service ?? 'ready')
				if (init.method === 'PATCH' && path === DEPLOYMENT) {
					// A revert's write is ready: the version it brings back served before.
					const own = JSON.stringify(fake.get(DEPLOYMENT)).includes(token)
					rollOut(fake, DEPLOYMENT, own ? scenario.rollout ?? 'ready' : 'ready')
				}
				return answer
			},
		})
		let sent: Parameters<GcpDeployInput['clients']['builds']['createBuild']>[0] | undefined
		const writer: StoragePartWriter = {
			partBytes: 4,
			writePart: async () => {},
			complete: async () => {},
			abort: async () => {},
			stored: () => ({ bucket: 'fabrika-sources', name: gcpSourceObject('notes', 'prod', token), generation: '7' }),
		}
		const input: GcpDeployInput = {
			appId: 'notes',
			env: 'prod',
			image: {
				dockerfile: 'FROM scratch\n',
				init: scenario.init ?? [['sh', '/app/fabrika/migrate.generated.sh']],
				start: ['bun', 'server.js'],
			},
			build: {
				target: { projectId: 'fabrika-prod', region: 'europe-west3', repository: 'fabrika' },
				serviceAccount: 'fabrika-build@fabrika-prod.iam.gserviceaccount.com',
				logsBucket: 'fabrika-build-logs',
				sourceMapKeyVersion: null,
			},
			workload: {
				namespace: NAMESPACE,
				healthPath: '/__fabrika/health',
				environment: { FABRIKA_APP_ID: 'notes', ...scenario.environment },
				secrets: { FABRIKA_APP_RUNTIME_DATABASE_URL: RUNTIME_URL },
				migrationSecrets: scenario.init?.length === 0 ? {} : { FABRIKA_APP_DATABASE_URL: OWNER_URL },
				cpu: '250m',
				memory: '512Mi',
				replicas: 1,
				ownAccount: false,
			},
			denyPolicy: DENY,
			...(scenario.service === undefined || solver === null ? {} : { privateService: solver }),
			clients: {
				kubernetes,
				sourceWriter: (name) => {
					calls.push(`sourceWriter ${name}`)
					return writer
				},
				builds: {
					createBuild: async (request) => {
						calls.push('createBuild')
						sent = request
						return { id: BUILD, state: 'queued', failure: null, images: [] }
					},
					findBuilds: async () => {
						calls.push('findBuilds')
						return []
					},
					getBuild: async (id) => {
						calls.push(`getBuild ${id}`)
						scenario.onPoll?.()
						const state = scenario.buildEnds ?? 'succeeded'
						const images = state === 'succeeded' && sent !== undefined ? [{ name: sent.image, digest: DIGEST }] : []
						return { id, state, failure: state === 'failed' ? 'USER_BUILD_STEP' : null, images }
					},
					cancelBuild: async (id) => {
						calls.push(`cancelBuild ${id}`)
						return null
					},
					readLog: async (_bucket, _id, cursor, ended) => ({
						lines: ended ? ['last line'] : cursor === 0 ? ['first line', ''] : [],
						cursor: 12,
						atEnd: true,
					}),
				},
			},
			source: {
				upload: async (parts) => {
					calls.push(parts === writer ? 'upload' : 'upload to another writer')
				},
			},
			events,
			signal: scenario.signal ?? new AbortController().signal,
			dryRun: scenario.dryRun ?? false,
			startedAtMs: Date.now(),
			// Waiting moves the clock and takes no time, so a run reaches its deadline.
			sleep: async (ms) => {
				setSystemTime(new Date(Date.now() + ms))
			},
			newToken: () => token,
		}
		const result = await gcpDeploy(input)
		const error = result.steps.find((step) => step.error !== undefined)?.error
		return { result, error, calls, lines, checkpoints, request: sent, kubernetesCalls: fake.calls.slice(seen) }
	}
	return { fake, deploy }
}

/** The token of the run whose template the Deployment carries now. */
function serving(fake: ReturnType<typeof cluster>['fake']): string | undefined {
	const template = JSON.stringify(fake.get(DEPLOYMENT))
	return TOKENS.find((token) => template.includes(token))
}

describe('a deploy', () => {
	test('uploads, builds, migrates once, writes the Deployment and waits for its own rollout', async () => {
		const { fake, deploy } = cluster()
		const run = gcpRunResources('notes', 'prod', TOKENS[0])
		const { result, calls, checkpoints, lines, request, kubernetesCalls } = await deploy()
		expect(result.steps.map((step) => `${step.id} ${step.status}`)).toEqual(GCP_DEPLOY_STEPS.map((step) => `${step.id} succeeded`))
		expect(calls).toEqual([
			`GET networkpolicies/${DENY}`,
			`externalId ${TOKENS[0]}`,
			`sourceWriter ${gcpSourceObject('notes', 'prod', TOKENS[0])}`,
			'upload',
			'createBuild',
			'checkpoint',
			`getBuild ${BUILD}`,
			'checkpoint',
			'POST jobs',
			`GET jobs/${run.migrationJob}`,
			'POST secrets',
			`GET secrets/${run.migrationSecret}`,
			`GET jobs/${run.migrationJob}`,
			`DELETE secrets/${run.migrationSecret}`,
			`PATCH networkpolicies/${resources.ingressPolicy}`,
			`PATCH services/${resources.service}`,
			'POST secrets',
			`GET secrets/${run.serverSecret}`,
			`GET deployments/${resources.deployment}`,
			'checkpoint',
			`PATCH deployments/${resources.deployment}`,
			'checkpoint',
			`GET deployments/${resources.deployment}`,
			'GET secrets',
			// Whether an earlier version left a private service.
			`GET deployments/${resources.privateService}`,
		])
		const built = { buildToken: TOKENS[0], buildId: BUILD }
		expect(checkpoints).toEqual([
			{ buildToken: TOKENS[0] },
			built,
			{ ...built, migrationRequested: true },
			// An environment's first rollout has nothing to go back to.
			{ ...built, migrationRequested: true, rolloutRequested: true },
			{ ...built, migrationRequested: true, rolloutRequested: true, generation: 1 },
		])
		expect(request?.source.generation).toBe('7')
		// The image by the digest the build answered, never by its tag.
		const image = `europe-west3-docker.pkg.dev/fabrika-prod/fabrika/apps/notes/prod@${DIGEST}`
		expect(fake.get(DEPLOYMENT)).toMatchObject({ spec: { template: { spec: { containers: [{ image }] } } } })
		expect(fake.get(jobPath(run.migrationJob))).toMatchObject({ spec: { template: { spec: { containers: [{ image }] } } } })
		// The credential that creates roles is gone with the migration; it belonged to the Job while it was there.
		expect(fake.get(secretPath(run.migrationSecret))).toBeUndefined()
		expect(kubernetesCalls.find((call) => JSON.stringify(call.body)?.includes(run.migrationSecret) && call.path.endsWith('/secrets'))?.body)
			.toMatchObject({
				metadata: { ownerReferences: [{ kind: 'Job', name: run.migrationJob }] },
			})
		expect(lines).toContain('  │ first line')
		expect(lines).toContain('  │ last line')
		const written = JSON.stringify([lines, checkpoints, result])
		for (const secret of ['owner-password', 'runtime-password', FAKE_KUBERNETES_TOKEN]) expect(written).not.toContain(secret)
	})

	test('as a dry run calls nothing', async () => {
		const { deploy } = cluster()
		const { result, calls } = await deploy({ dryRun: true })
		expect([result.status, calls]).toEqual(['succeeded', []])
	})

	test('is refused before anything is recorded or built: a bad input, or a namespace open to anyone', async () => {
		const { fake, deploy } = cluster()
		const wrong = await deploy({ environment: { PORT: '80' } })
		expect(wrong.error).toContain('the variable PORT')
		expect(wrong.calls).toEqual([])
		fake.failNext('GET', kubernetesPath(networkPolicyAddress(NAMESPACE, DENY)), 404, 'NotFound')
		const open = await deploy()
		expect(open.error).toContain(`no policy ${DENY} that denies all ingress`)
		expect([open.calls, open.checkpoints]).toEqual([[`GET networkpolicies/${DENY}`], []])
	})

	test('without an init command makes no Job', async () => {
		const { deploy } = cluster()
		const { result, calls } = await deploy({ init: [] })
		expect(result.status).toBe('succeeded')
		expect(calls.some((call) => call.includes('jobs'))).toBe(false)
	})
})

describe('a private service', () => {
	test('is closed first and serves before the data and the server change, and goes once no version declares it', async () => {
		const { fake, deploy } = cluster()
		const { calls, result } = await deploy({ service: 'ready' })
		expect(result.status).toBe('succeeded')
		const name = resources.privateService
		const order = [
			`PATCH networkpolicies/${name}`,
			`PATCH services/${name}`,
			`PATCH deployments/${name}`,
			`GET deployments/${name}`,
			'POST jobs',
			`PATCH deployments/${resources.deployment}`,
		]
		expect(calls.filter((call) => order.includes(call))).toEqual(order)
		expect(fake.get(PRIVATE_SERVICE)).toBeDefined()

		const without = await deploy({ token: TOKENS[1] })
		expect(without.result.status).toBe('succeeded')
		expect(without.calls.slice(-2)).toEqual([`DELETE services/${name}`, `DELETE deployments/${name}`])
		expect(fake.get(PRIVATE_SERVICE)).toBeUndefined()
	})

	test('that does not come up fails the run, and the data and the server stay as they were', async () => {
		const { fake, deploy } = cluster()
		const { calls, error, result } = await deploy({ service: 'stuck' })
		expect(calls).not.toContain('POST jobs')
		expect(result.status).toBe('failed')
		expect(error).toContain("the private service 'solver' did not come up")
		expect(fake.get(DEPLOYMENT)).toBeUndefined()
	})
})

describe('a build', () => {
	test('that fails is the end of the run, and nothing of it reaches the cluster', async () => {
		const { deploy } = cluster()
		const { error, calls, lines } = await deploy({ buildEnds: 'failed' })
		expect(error).toBe(`gcp: build ${BUILD} is failed (USER_BUILD_STEP)`)
		expect(calls.at(-1)).toBe(`cancelBuild ${BUILD}`)
		expect(calls.some((call) => /^(POST|PATCH)/.test(call))).toBe(false)
		// Its last lines say why it failed.
		expect(lines).toContain('  │ last line')
	})

	test('is stopped by a cancel, and past the deadline', async () => {
		const controller = new AbortController()
		const cancelled = await cluster().deploy({ buildEnds: 'running', signal: controller.signal, onPoll: () => controller.abort(new Error('cancel')) })
		expect(cancelled.result.status).toBe('failed')
		// The run answers at once; its step stops the build right after.
		await Bun.sleep(0)
		expect(cancelled.calls.filter((call) => call.startsWith('cancelBuild'))).toEqual([`cancelBuild ${BUILD}`])
		const late = await cluster().deploy({ buildEnds: 'running' })
		expect(late.error).toContain('gave up waiting for build')
		expect(late.calls).toContain(`cancelBuild ${BUILD}`)
	})
})

describe('a migration', () => {
	const run = gcpRunResources('notes', 'prod', TOKENS[0])

	test('that fails ends the run before the Deployment changes, its credential deleted', async () => {
		const { fake, deploy } = cluster()
		const { error, calls } = await deploy({ job: 'failed' })
		expect(error).toBe(`gcp: the migration ${run.migrationJob} failed`)
		expect(fake.get(secretPath(run.migrationSecret))).toBeUndefined()
		expect(calls.some((call) => call.startsWith('PATCH'))).toBe(false)
	})

	test('that ended has its credential deleted though the run is cancelled at that moment', async () => {
		const { fake, deploy } = cluster()
		const controller = new AbortController()
		const { result } = await deploy({
			signal: controller.signal,
			onKubernetes: (method) => {
				if (method === 'DELETE') controller.abort(new Error('cancel'))
			},
		})
		expect(result.status).toBe('failed')
		// The run answers at once; its step finishes the delete right after.
		await Bun.sleep(0)
		expect(fake.get(secretPath(run.migrationSecret))).toBeUndefined()
	})

	test('that outlasts the run is left to end, with the credential its pod may still need', async () => {
		const { fake, deploy } = cluster()
		const { error, calls } = await deploy({ job: null })
		expect(error).toContain(`gave up waiting for the migration ${run.migrationJob}`)
		expect(calls.some((call) => call.startsWith('DELETE'))).toBe(false)
		expect(fake.get(secretPath(run.migrationSecret))).toMatchObject({ metadata: { ownerReferences: [{ name: run.migrationJob }] } })
	})

	test('whose create was not answered is found by its name, and never made twice', async () => {
		const { fake, deploy } = cluster()
		fake.failNext('POST', kubernetesPath(jobAddress(NAMESPACE)), 503, 'ServiceUnavailable')
		const { result, calls } = await deploy()
		expect(result.status).toBe('succeeded')
		expect(calls.filter((call) => call === 'POST jobs')).toHaveLength(2)
	})

	test("under a name another run's object has is refused, and that object left alone", async () => {
		const { fake, deploy } = cluster()
		const other = { metadata: { name: run.migrationJob, uid: 'uid-other', labels: { 'fabrika/run': TOKENS[1] } } }
		fake.seed(jobPath(run.migrationJob), other)
		const { error, calls } = await deploy()
		expect(error).toContain("is another run's")
		expect(fake.get(jobPath(run.migrationJob))).toEqual(other)
		expect(calls).not.toContain('POST secrets')
	})
})

describe('a rollout', () => {
	const [first, second, third] = TOKENS

	test('that fails is reverted to the version that served, with its Secret still there', async () => {
		const { fake, deploy } = cluster()
		await deploy({ token: first })
		const { error, result } = await deploy({ token: second, rollout: 'stuck' })
		expect(error).toBe(`gcp: the rollout of ${resources.deployment} made no progress within its deadline; revision 1 is put back`)
		expect(result.checkpoint).toMatchObject({ rolloutRequested: true, previousRevision: '1' } satisfies Partial<RecordedCheckpoint>)
		expect(serving(fake)).toBe(first)
		expect(fake.get(secretPath(gcpRunResources('notes', 'prod', first).serverSecret))).toBeDefined()
	})

	test("that fails on an environment's first deploy has nothing to go back to", async () => {
		const { fake, deploy } = cluster()
		expect((await deploy({ token: first, rollout: 'stuck' })).error).toContain('no earlier version')
		// Nor has the next one: a version whose own rollout failed is none to go back to.
		expect((await deploy({ token: second, rollout: 'stuck' })).error).toContain('no earlier version')
		expect(serving(fake)).toBe(second)
	})

	test('after one that was given up still goes back to the version that serves', async () => {
		// The one given up is still moving when the next deploy reads it, or has failed since.
		for (const since of ['slow', 'stuck'] as const) {
			const { fake, deploy } = cluster()
			await deploy({ token: first })
			const given = await deploy({ token: second, rollout: 'slow' })
			expect(given.error).toContain('gave up waiting for the rollout')
			expect(serving(fake)).toBe(second)
			rollOut(fake, DEPLOYMENT, since)
			const { error, result } = await deploy({ token: third, rollout: 'stuck' })
			expect(result.checkpoint).toMatchObject({ previousRevision: '1' })
			expect(error).toContain('revision 1 is put back')
			expect(serving(fake)).toBe(first)
		}
	})

	test('of a run made before one that failed still takes the schedule of the jobs, once for all its writes', async () => {
		const { fake, deploy } = cluster()
		const [older, newer] = ['0198c000-0000-7000-8000-000000000001', '0198c000-0000-7000-8000-000000000005']
		const generation = () => /"FABRIKA_JOBS_SCHEDULE_GENERATION","value":"([^"]+)"/.exec(JSON.stringify(fake.get(DEPLOYMENT)))?.[1]
		await deploy({ token: first, environment: { [JOB_SCHEDULE_GENERATION]: '0198c000-0000-7000-8000-000000000000' } })
		await deploy({ token: second, rollout: 'stuck', environment: { [JOB_SCHEDULE_GENERATION]: newer } })
		expect(generation()).toBe('0198c000-0000-7000-8000-000000000006')
		let sent = 0
		await deploy({
			token: third,
			environment: { [JOB_SCHEDULE_GENERATION]: older },
			onKubernetes: (method, path) => {
				if (method !== 'PATCH' || path !== DEPLOYMENT) return
				sent += 1
				if (sent === 1) fake.failNext('PATCH', DEPLOYMENT, 504, 'Timeout')
			},
		})
		expect(sent).toBe(2)
		expect(generation()).toBe('0198c000-0000-7000-8000-000000000007')
	})

	test('whose write is refused after an attempt nobody answered is still settled by what the Deployment says', async () => {
		const { fake, deploy } = cluster()
		let sent = 0
		const { result, lines } = await deploy({
			onKubernetes: (method, path) => {
				if (method !== 'PATCH' || path !== DEPLOYMENT) return
				sent += 1
				if (sent === 1) fake.failNext('PATCH', DEPLOYMENT, 504, 'Timeout')
				if (sent === 2) fake.failNext('PATCH', DEPLOYMENT, 403, 'Forbidden')
			},
		})
		expect(sent).toBe(2)
		expect(lines.some((line) => line.includes("answer to the Deployment's write is unknown (Timeout)"))).toBe(true)
		// It never landed here, so the run waits for it until the deadline instead of ending at the refusal.
		expect(result.steps.find((step) => step.error !== undefined)?.id).toBe('rollout')
	})

	test('whose write was never answered is waited for until the deadline', async () => {
		const { fake, deploy } = cluster()
		for (let attempt = 0; attempt < GCP_CALL_ATTEMPTS; attempt += 1) fake.failNext('PATCH', DEPLOYMENT, 503, 'ServiceUnavailable')
		const { error, lines, checkpoints } = await deploy()
		expect(lines.some((line) => line.includes("answer to the Deployment's write is unknown (ServiceUnavailable)"))).toBe(true)
		expect(error).toContain('gave up waiting for the rollout')
		expect(checkpoints.at(-1)).not.toHaveProperty('generation')
	})

	test('that Kubernetes refuses fails the run at once', async () => {
		const { fake, deploy } = cluster()
		fake.failNext('PATCH', DEPLOYMENT, 422, 'Invalid')
		const { error, calls } = await deploy()
		expect(error).toContain('Kubernetes Deployments.Apply failed: Invalid (HTTP 422)')
		expect(calls.some((call) => call.startsWith('cancelBuild'))).toBe(false)
	})

	test("deletes the Secrets no kept version names, and no other environment's", async () => {
		const { fake, deploy } = cluster()
		await deploy({ token: first })
		await deploy({ token: second })
		const names = TOKENS.map((token) => gcpRunResources('notes', 'prod', token).serverSecret)
		const orphan = names[2] ?? ''
		// A run that ended before it wrote its Deployment left its Secret; another environment's carries other labels.
		const seeded = (labels: Readonly<Record<string, string>>, name: string) =>
			fake.seed(secretPath(name), { metadata: { name, uid: `uid-${name}`, labels: { ...labels, 'fabrika/run': third } } })
		seeded(resources.labels, orphan)
		const foreign = gcpRunResources('notes', 'dev', third).serverSecret
		seeded(gcpEnvironmentResources('notes', 'dev').labels, foreign)
		// One whose run label is no token stops nothing, and stays.
		const odd = { metadata: { name: 's-odd', uid: 'uid-odd', labels: { ...resources.labels, 'fabrika/run': 'by-hand' } } }
		fake.seed(secretPath('s-odd'), odd)
		await deploy({ token: '019b0d2e-7c4a-7f3e-9a61-5d2c8e4b1f0a' })
		expect(fake.get(secretPath(orphan))).toBeUndefined()
		expect(fake.get(secretPath(foreign))).toBeDefined()
		expect(fake.get(secretPath('s-odd'))).toEqual(odd)
		for (const name of names.slice(0, 2)) expect(fake.get(secretPath(name))).toBeDefined()
	})
})
