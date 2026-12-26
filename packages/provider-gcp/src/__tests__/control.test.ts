// The Google Cloud `ControlProvider` over the fake API server, a fake Cloud Build and a fake of Control's source: no
// application is deployed before the build's live check, a deploy derives every object of the environment from its ids,
// runs in its namespace's own Kubernetes namespace only, never lets a value reach a log, and refuses before any call
// (and before publication) what this version does not deploy. A cancel and a reconcile go to the shared run.

import { contractDigest } from '@fabrika/auth-core'
import { denyIngressPolicy, deploymentAddress, kubernetesClient, kubernetesPath, networkPolicyAddress } from '@fabrika/kubernetes'
import { fakeKubernetes, finishJob, rollOut } from '@fabrika/kubernetes/testing'
import type {
	JsonValue,
	ProviderApprovedAccess,
	ProviderDeployInput,
	ProviderDeploymentNamespace,
	ProviderEnvironment,
	ProviderRunEvents,
} from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import { schemaFromContract } from '../../../app/src/contract/platform'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import * as published from '..'
import { GCP_DATABASE_CA_FILE } from '../application-database'
import { gcpAppArtifactCodec, type GcpAppTarget, gcpAppTargetCodec, type GcpNamespaceTarget, gcpNamespaceTargetCodec } from '../codecs'
import {
	createGcpControlProvider,
	GCP_BUILD_ISOLATION_CHECKED,
	gcpAppValues,
	type GcpControlProviderOptions,
	gcpControlProviderWith,
	gcpSourceRepository,
} from '../control'
import type { CloudBuildRequest } from '../google/cloud-build'
import type { DatabaseInstance, RecoveryWindow } from '../google/cloud-sql'
import { GoogleError } from '../google/rest'
import type { StoragePartWriter } from '../google/storage'
import { checkGcpNamespaceTarget } from '../namespace'
import { GCP_DATABASE_POLICY, GCP_DENY_POLICY, gcpFilesBucket, gcpHostLabels, gcpKubernetesNamespace } from '../resources'
import { TEST_AUTHORITY } from './helpers/certificates'
import { asControl, CONTROL_ACCOUNT, grantControl } from './helpers/control-rights'
import { FAKE_PROJECT_NUMBER, fakeBuckets } from './helpers/fake-buckets'
import { fakeCertificates } from './helpers/fake-certificates'
import { FAKE_DATABASE_ADDRESS, FAKE_DATABASE_HOST, fakeDatabases } from './helpers/fake-databases'

const COMMIT = 'c'.repeat(40)
const RUN = '01900000-0000-7000-8000-000000000009'
const TOKEN = '019b0d2e-7c4a-7f3e-9a61-5d2c8e4b1f07'
const BUILD = '0accec26-d6de-4757-8e74-d080f38eaaab'
const DIGEST = `sha256:${'ab'.repeat(32)}`
const BASE_IMAGE = `oven/bun:1.4.4-alpine@sha256:${'b'.repeat(64)}`
const NAMESPACE = 'n6-shared-prod'
const DEPLOYMENT = kubernetesPath(deploymentAddress(NAMESPACE, 'e5-notes-prod'))

const target: GcpAppTarget = { projectId: 'fabrika-prod', region: 'europe-west3', cluster: 'fabrika', repository: 'fabrika' }
const namespaceTarget: GcpNamespaceTarget = {
	projectId: target.projectId,
	region: target.region,
	cluster: target.cluster,
	kubernetesNamespace: NAMESPACE,
	sizing: 'cheap',
	proxyRepository: 'example/platform',
	proxyCommitSha: 'd'.repeat(40),
}
const namespaceOf = (change: Partial<GcpNamespaceTarget> = {}): ProviderDeploymentNamespace => ({
	id: 'shared',
	env: 'prod',
	target: { provider: 'gcp', version: 1, payload: gcpNamespaceTargetCodec.encode({ ...namespaceTarget, ...change }) },
})
/** The notes contract without what needs a database: tables, jobs, its webhook and file collections. */
const { github: _, ...mounts } = notesArtifact.mounts
const contract = { ...notesArtifact, tables: {}, jobs: {}, files: {}, fileKinds: {}, mounts }
const access: ProviderApprovedAccess = { contract, contractDigest: contractDigest(contract), schema: schemaFromContract(contract), checker: '0.9.1' }
const artifactPayload = gcpAppArtifactCodec.encode({ contractDigest: contractDigest(contract), healthPath: '/healthz' })

const environmentOf = (change: Partial<ProviderEnvironment> = {}): ProviderEnvironment => ({
	appId: 'notes',
	env: 'prod',
	target: { provider: 'gcp', version: 1, payload: gcpAppTargetCodec.encode(target) },
	artifact: { provider: 'gcp', version: 1, payload: artifactPayload },
	access,
	namespace: namespaceOf(),
	...change,
})

class Recorder implements ProviderRunEvents {
	readonly lines: string[] = []
	readonly checkpoints: JsonValue[] = []
	log(line: string): void {
		this.lines.push(line)
	}
	id = ''
	async externalId(id: string, state?: JsonValue): Promise<void> {
		this.id = id
		if (state !== undefined) this.checkpoints.push(state)
	}
	async checkpoint(state: JsonValue): Promise<void> {
		this.checkpoints.push(state)
	}
	async boundary(): Promise<void> {}
}

/** A Google Cloud that builds the image and serves the new version at once; every call is recorded. */
function cloud() {
	const cluster = fakeKubernetes([NAMESPACE])
	cluster.seed(
		kubernetesPath(networkPolicyAddress(NAMESPACE, GCP_DENY_POLICY)),
		denyIngressPolicy({ namespace: NAMESPACE, name: GCP_DENY_POLICY }),
	)
	grantControl(cluster, NAMESPACE)
	const calls: string[] = []
	const databases = fakeDatabases()
	const buckets = fakeBuckets()
	/** Every object as it was sent to the cluster. */
	const bodies: string[] = []
	const state: { request?: CloudBuildRequest; uploaded?: unknown; resolved: string } = { resolved: COMMIT }
	const writer: StoragePartWriter = {
		partBytes: 4,
		writePart: async () => {},
		complete: async () => {},
		abort: async () => {},
		stored: () => ({ bucket: 'fabrika-sources', name: 'sources/notes/prod/archive.tar.gz', generation: '7' }),
	}
	const options: GcpControlProviderOptions = {
		tokens: { token: async () => 'never-read' },
		controlAccount: CONTROL_ACCOUNT,
		baseImage: BASE_IMAGE,
		installation: target,
		buildServiceAccount: 'fabrika-build@fabrika-prod.iam.gserviceaccount.com',
		sourcesBucket: 'fabrika-sources',
		logsBucket: 'fabrika-build-logs',
		proxySource: { repository: { owner: 'example', name: 'platform' }, commitSha: 'd'.repeat(40) },
		proxyIam: { issuer: 'https://iam.example.com', key: 'iam-key-value' },
		balancerAddress: '203.0.113.7',
		gateway: { namespace: 'fabrika', name: 'public' },
		network: 'fabrika',
		databaseKey: '5'.repeat(64),
		databaseRange: '10.64.16.0/24',
		certificateMap: 'fabrika',
		installationHosts: ['iam.example.com'],
		source: {
			resolve: async () => ({ commitSha: state.resolved }),
			upload: async (input) => {
				calls.push(input.parts === writer ? 'upload' : 'upload to another writer')
				state.uploaded = {
					...input.repository,
					commitSha: input.commitSha,
					binding: input.archive.kind === 'application' ? input.archive.privateBinding : undefined,
				}
				return { commitSha: input.commitSha }
			},
		},
		clients: {
			kubernetes: kubernetesClient({
				credentials: cluster.credentials,
				fetch: async (url, init) => {
					const path = new URL(url).pathname
					calls.push(`${init.method} ${path.slice(path.indexOf(`/${NAMESPACE}/`) + NAMESPACE.length + 2)}`)
					const answer = await asControl(cluster)(url, init)
					if (typeof init.body === 'string') bodies.push(init.body)
					// The migration's Job succeeds as soon as it is made.
					if (answer.ok && init.method === 'POST' && path.endsWith('/jobs')) {
						const job = cluster.paths().find((created) => created.startsWith(`${path}/`))
						if (job !== undefined) finishJob(cluster, job, 'succeeded')
					}
					if (answer.ok && init.method === 'PATCH' && path === DEPLOYMENT) rollOut(cluster, DEPLOYMENT, 'ready')
					return answer
				},
			}),
			sourceWriter: () => writer,
			certificates: fakeCertificates().client,
			databases: databases.client,
			buckets: buckets.client,
			builds: {
				createBuild: async (request) => {
					calls.push('createBuild')
					state.request = request
					return { id: BUILD, state: 'queued', failure: null, images: [] }
				},
				findBuilds: async () => [],
				getBuild: async (id) => ({
					id,
					state: 'succeeded',
					failure: null,
					images: state.request === undefined ? [] : [{ name: state.request.image, digest: DIGEST }],
				}),
				cancelBuild: async (id) => {
					calls.push(`cancelBuild ${id}`)
					return null
				},
				readLog: async () => null,
			},
		},
		sleep: async () => {},
	}
	/** The provider as it will be once the live check has passed. */
	const provider = (change: Partial<GcpControlProviderOptions> = {}) => gcpControlProviderWith({ ...options, ...change }, true)
	return { buckets, cluster, calls, bodies, databases, state, options, provider }
}

const deployInput = (change: Partial<ProviderDeployInput> = {}): ProviderDeployInput => ({
	runId: RUN,
	app: { id: 'notes', source: { repoUrl: 'https://github.com/Example/Notes.git', ref: COMMIT } },
	environment: environmentOf(),
	secrets: { API_TOKEN: 'token-value' },
	vars: { GREETING: 'hello' },
	managedEnvironment: {
		FABRIKA_APP_ID: { value: 'notes', credential: false },
		FABRIKA_IAM_RPC_KEY: { value: 'rpc-key', credential: true },
		FABRIKA_RELEASE: { value: null, credential: false },
	},
	dryRun: false,
	signal: new AbortController().signal,
	events: new Recorder(),
	...change,
})

const refusalOf = async (run: () => Promise<unknown>): Promise<string> => {
	try {
		await run()
	} catch (error) {
		return error instanceof Error ? error.message : 'not an error'
	}
	return 'no refusal'
}

describe('before the live check of the build', () => {
	test('the exported provider deploys no application, and nothing the package exports takes the switch', async () => {
		expect(GCP_BUILD_ISOLATION_CHECKED).toBe(false)
		const { options, calls } = cloud()
		// A complete composition and an input that deploys once the check has passed (the tests below).
		expect(await refusalOf(() => createGcpControlProvider(options).deploy(deployInput()))).toContain('no application is deployed on Google Cloud yet')
		expect(calls).toEqual([])
		expect(Object.keys(published)).toContain('createGcpControlProvider')
		expect(Object.keys(published)).not.toContain('gcpControlProviderWith')
	})

	test('a dry run passes, which calls nothing', async () => {
		const { options, calls } = cloud()
		const outcome = await createGcpControlProvider(options).deploy(deployInput({ dryRun: true }))
		expect(outcome).toEqual({ state: 'succeeded', artifactState: 'not_applicable' })
		expect(calls).toEqual([])
	})
})

describe('the Google Cloud control provider', () => {
	test("a deploy builds the run's commit and writes the Deployment into its namespace under its derived names", async () => {
		const { cluster, calls, state, provider } = cloud()
		const events = new Recorder()
		const outcome = await provider().deploy(deployInput({ events, sourceBinding: { connectionId: 'conn-1', installationId: 7 } }))
		expect(outcome).toEqual({ state: 'succeeded', artifactState: 'not_applicable' })
		expect(calls.slice(0, 3)).toEqual([`GET networkpolicies/${GCP_DENY_POLICY}`, 'upload', 'createBuild'])
		expect(calls).toContain('PATCH deployments/e5-notes-prod')
		expect(calls.some((call) => call.includes('jobs'))).toBe(false)
		// The repository lowercased, the exact commit, and the binding Control named.
		expect(state.uploaded).toEqual({ owner: 'example', name: 'notes', commitSha: COMMIT, binding: { connectionId: 'conn-1', installationId: 7 } })
		expect(state.request).toMatchObject({
			serviceAccount: 'fabrika-build@fabrika-prod.iam.gserviceaccount.com',
			logsBucket: 'fabrika-build-logs',
			secrets: {},
		})
		const image = `europe-west3-docker.pkg.dev/fabrika-prod/fabrika/apps/notes/prod@${DIGEST}`
		expect(cluster.get(DEPLOYMENT)).toMatchObject({ spec: { replicas: 1, template: { spec: { containers: [{ image }] } } } })
		// No secret's value reaches the Deployment, a log line or a checkpoint.
		const written = JSON.stringify([cluster.get(DEPLOYMENT), events.lines, events.checkpoints])
		for (const value of ['token-value', 'rpc-key']) expect(written).not.toContain(value)
	})

	const withTables = environmentOf({ access: { ...access, contract: { ...contract, tables: notesArtifact.tables } } })
	const instance = (databases: ReturnType<typeof fakeDatabases>, change: Partial<DatabaseInstance> = {}) => {
		databases.instances.set(NAMESPACE, {
			state: 'working',
			region: target.region,
			labels: gcpHostLabels('shared', 'prod'),
			address: null,
			host: null,
		})
		databases.settle(NAMESPACE, change)
	}

	test('an application with a database is migrated by its Job, which alone holds the provisioning credential', async () => {
		const { cluster, calls, bodies, databases, state, provider } = cloud()
		instance(databases)
		const events = new Recorder()
		// Control hands no application id when its error reporting is off.
		const outcome = await provider().deploy(deployInput({ environment: withTables, events, managedEnvironment: {} }))
		expect(outcome.state, events.lines.join('\n')).toBe('succeeded')
		expect(databases.reads).toEqual([NAMESPACE])
		// Its pods are let through to their namespace's database alone, before the first one connects.
		expect(cluster.get(kubernetesPath(networkPolicyAddress(NAMESPACE, GCP_DATABASE_POLICY)))).toMatchObject({
			spec: {
				podSelector: {},
				policyTypes: ['Egress'],
				egress: [{ to: [{ ipBlock: { cidr: `${FAKE_DATABASE_ADDRESS}/32` } }], ports: [{ protocol: 'TCP', port: 5432 }] }],
			},
		})
		expect(calls.indexOf('POST jobs')).toBeGreaterThan(calls.indexOf(`PATCH networkpolicies/${GCP_DATABASE_POLICY}`))
		expect(calls.indexOf('POST jobs')).toBeGreaterThan(calls.indexOf('createBuild'))
		expect(calls.indexOf('PATCH deployments/e5-notes-prod')).toBeGreaterThan(calls.indexOf('POST jobs'))
		// Every connection URL sent to the cluster, with the kind of the object that owns its Secret.
		const urls = bodies.flatMap((body) =>
			[...body.matchAll(/"([A-Za-z0-9+/=]{40,})"/g)].map(([, value]) => atob(value ?? '')).filter((value) => value.startsWith('postgres://'))
				.map((value) => ({ ofJob: body.includes('"kind":"Job"'), url: new URL(value) }))
		)
		expect(urls.map(({ ofJob, url }) => [ofJob, url.username, url.host, url.pathname])).toEqual([
			[true, 'postgres', `${FAKE_DATABASE_HOST}:5432`, '/postgres'],
			[false, 'run_notes', `${FAKE_DATABASE_HOST}:5432`, '/postgres'],
		])
		for (const { url } of urls) {
			expect([url.searchParams.get('sslmode'), url.searchParams.get('sslrootcert')]).toEqual(['verify-full', GCP_DATABASE_CA_FILE])
		}
		// The image carries the authorities both URLs name.
		const dockerfile = atob(state.request?.variables['FABRIKA_DOCKERFILE'] ?? '')
		for (const line of [GCP_DATABASE_CA_FILE, ...TEST_AUTHORITY.split('\n')]) expect(dockerfile).toContain(line)
		expect(JSON.stringify(cluster.get(DEPLOYMENT))).toContain('{"name":"FABRIKA_APP_ID","value":"notes"}')
		const written = JSON.stringify([cluster.get(DEPLOYMENT), events.lines, events.checkpoints, state.request])
		for (const { url } of urls) expect(written).not.toContain(url.password)
	})

	/** With a job alone, by an application that pins `framework`. */
	const withJobs = (framework?: string): ProviderEnvironment =>
		environmentOf({ access: { ...access, contract: { ...contract, jobs: notesArtifact.jobs }, ...(framework === undefined ? {} : { framework }) } })

	test('an application with jobs keeps their schedule in its serving process, on the database, in one pod that always runs', async () => {
		const { cluster, databases, provider } = cloud()
		instance(databases)
		const events = new Recorder()
		const outcome = await provider().deploy(deployInput({ environment: withJobs('0.9.0-dev.34'), events }))
		expect(outcome.state, events.lines.join('\n')).toBe('succeeded')
		expect(databases.reads).toEqual([NAMESPACE])
		const deployed = JSON.stringify(cluster.get(DEPLOYMENT))
		expect(deployed).toContain('{"name":"FABRIKA_JOBS_SCHEDULE","value":"process"}')
		expect(deployed).toContain(`{"name":"FABRIKA_JOBS_SCHEDULE_GENERATION","value":"${RUN}"}`)
		expect(deployed).toContain('"name":"FABRIKA_APP_RUNTIME_DATABASE_URL"')
		expect(cluster.get(DEPLOYMENT)).toMatchObject({ spec: { replicas: 1 } })
		// Without a job nothing is said of a schedule.
		const jobless = cloud()
		await jobless.provider().deploy(deployInput())
		expect(JSON.stringify(jobless.cluster.get(DEPLOYMENT))).not.toContain('FABRIKA_JOBS_SCHEDULE')
	})

	test('jobs on a framework release that would ignore their schedule are refused before any call', async () => {
		// A pin Control has not recorded is an older one.
		for (const framework of [undefined, '0.8.4', '0.9.0-dev.33']) {
			const { calls, databases, provider } = cloud()
			expect(await refusalOf(() => provider().deploy(deployInput({ environment: withJobs(framework) })))).toContain('raise its pin')
			expect([calls, databases.reads]).toEqual([[], []])
		}
	})

	describe('migrations that may change stored data', () => {
		const migrations = ['20260101000000_drop.sql']
		/** A deploy of them, on a clock that goes a minute on with every wait. */
		const run = async (window: (fake: ReturnType<typeof cloud>, now: number) => RecoveryWindow | null) => {
			const fake = cloud()
			instance(fake.databases)
			let clock = Date.now()
			fake.databases.recovery.window = () => window(fake, clock)
			const events = new Recorder()
			const provider = fake.provider({
				now: () => clock,
				sleep: async () => {
					clock += 60_000
				},
			})
			const outcome = await provider.deploy(deployInput({ environment: withJobs('0.9.0-dev.34'), backupBeforeMigrations: { migrations }, events }))
			return { ...fake, state: outcome.state, log: events.lines.join('\n') }
		}

		test('wait until the database can be restored to the moment before them', async () => {
			let first: number | null = null
			const before: string[][] = []
			const { calls, databases, log, state } = await run((fake, now) => {
				first ??= now
				before.push([...fake.calls])
				// The log is stored a while after it is written.
				return { fromMs: 0, toMs: first + (fake.databases.recovery.looks < 3 ? -1 : 0) }
			})
			expect(state, log).toBe('succeeded')
			expect(databases.recovery.looks).toBe(3)
			expect(before.at(-1)).toContain('createBuild')
			expect(before.at(-1)).not.toContain('POST jobs')
			expect(calls).toContain('POST jobs')
			expect(log).toContain(`before ${migrations[0]}: the Cloud SQL instance ${NAMESPACE} can be restored to ${new Date(first ?? 0).toISOString()}`)
		})

		test('take a later moment on an instance whose first backup ends while they wait', async () => {
			let backup: number | null = null
			const { calls, databases, log, state } = await run((fake, now) => {
				if (fake.databases.recovery.looks < 3) return null
				// It ended between the second look and the third; the log is stored a minute late.
				backup ??= now - 30_000
				return { fromMs: backup, toMs: now - 60_000 < backup ? backup : now - 60_000 }
			})
			expect(state, log).toBe('succeeded')
			expect(databases.recovery.looks).toBe(4)
			expect(calls).toContain('POST jobs')
			expect(log).toContain(`can be restored to ${new Date((backup ?? 0) + 30_000).toISOString()}`)
		})

		test('do not run, and change nothing, when it cannot be, or Google does not say', async () => {
			const cases = [
				[() => {
					throw new GoogleError('CloudSql.GetLatestRecoveryTime', 'unavailable', 503, true)
				}, 'did not say what it can be restored to in time'],
				[() => null, 'cannot be restored to the moment before them yet'],
				[(_: unknown, now: number) => ({ fromMs: now + 60_000, toMs: now + 120_000 }), 'cannot be restored to the moment before them yet'],
				[() => {
					throw new GoogleError('CloudSql.GetLatestRecoveryTime', 'forbidden', 403, false)
				}, 'does not say what it can be restored to (forbidden)'],
			] as const
			for (const [window, message] of cases) {
				const { calls, cluster, log, state } = await run(window)
				expect(state).toBe('failed')
				expect(log).toContain(message)
				expect(calls).not.toContain('POST jobs')
				expect(cluster.get(DEPLOYMENT)).toBeUndefined()
			}
		})

		test('of any other kind are not held up', async () => {
			const { databases, provider } = cloud()
			instance(databases)
			await provider().deploy(deployInput({ environment: withJobs('0.9.0-dev.34') }))
			expect(databases.recovery.looks).toBe(0)
		})
	})

	/** With one file collection alone, scanned or not, by an application that pins `framework`. */
	const withFiles = (scan: boolean, framework = '0.9.0-dev.110'): ProviderEnvironment => {
		const [[name, collection] = []] = Object.entries(notesArtifact.files)
		if (name === undefined || collection === undefined) throw new Error('the notes contract has no file collection')
		return environmentOf({
			access: { ...access, contract: { ...contract, files: { [name]: { ...collection, ...(scan ? { scan } : {}) } } }, framework },
		})
	}
	const accountPath = `/api/v1/namespaces/${NAMESPACE}/serviceaccounts/e5-notes-prod`

	test('an application with files gets a bucket of its own, open to the account its server alone runs as', async () => {
		const { buckets, cluster, calls, databases, provider } = cloud()
		instance(databases)
		const events = new Recorder()
		const outcome = await provider().deploy(deployInput({ environment: withFiles(false), events }))
		expect(outcome.state, events.lines.join('\n')).toBe('succeeded')
		const [name = ''] = buckets.buckets.keys()
		expect(name).toMatch(/^fabrika-prod-files-[0-9a-f]{24}$/)
		expect(buckets.buckets.get(name)).toMatchObject({
			location: 'europe-west3',
			labels: { 'fabrika-namespace': 'shared', 'fabrika-environment': 'prod', 'fabrika-app': 'notes', 'fabrika-app-environment': 'prod' },
		})
		const pool = `projects/${FAKE_PROJECT_NUMBER}/locations/global/workloadIdentityPools/fabrika-prod.svc.id.goog`
		expect(buckets.access.get(name)).toEqual([{
			role: 'projects/fabrika-prod/roles/fabrikaObjects',
			members: [`principal://iam.googleapis.com/${pool}/subject/ns/${NAMESPACE}/sa/e5-notes-prod`],
		}])
		expect(cluster.get(accountPath)).toMatchObject({ automountServiceAccountToken: false })
		expect(calls.indexOf('PATCH serviceaccounts/e5-notes-prod')).toBeLessThan(calls.indexOf('PATCH deployments/e5-notes-prod'))
		const deployed = JSON.stringify(cluster.get(DEPLOYMENT))
		expect(deployed).toContain('"serviceAccountName":"e5-notes-prod","automountServiceAccountToken":false')
		expect(deployed).toContain('{"name":"FABRIKA_APP_STORAGE_CREDENTIALS","value":"workload-identity"}')
		expect(deployed).toContain('"name":"FABRIKA_APP_STORAGE_BUCKET"')
		// The framework's own job deletes the objects of removed files.
		expect(deployed).toContain('{"name":"FABRIKA_JOBS_SCHEDULE","value":"process"}')
		expect(deployed).toContain('"memory":"512Mi"')
		const jobs = cluster.paths().filter((path) => path.includes('/jobs/')).map((path) => JSON.stringify(cluster.get(path)))
		expect(jobs).toHaveLength(1)
		expect(jobs.join()).not.toContain('serviceAccountName')
	})

	test('scanned files get the scanner and its memory; without files there is no bucket and no account', async () => {
		const scanned = cloud()
		instance(scanned.databases)
		const events = new Recorder()
		const outcome = await scanned.provider().deploy(deployInput({ environment: withFiles(true), events }))
		expect(outcome.state, events.lines.join('\n')).toBe('succeeded')
		expect(JSON.stringify(scanned.cluster.get(DEPLOYMENT))).toContain('"memory":"2048Mi"')
		const plain = cloud()
		await plain.provider().deploy(deployInput())
		expect(plain.buckets.buckets.size).toBe(0)
		expect(plain.cluster.get(accountPath)).toBeUndefined()
		expect(JSON.stringify(plain.cluster.get(DEPLOYMENT))).not.toContain('serviceAccountName')
	})

	test('files on a framework release that cannot open them are refused, and a dry run makes no bucket', async () => {
		const old = cloud()
		const refused = await refusalOf(() => old.provider().deploy(deployInput({ environment: withFiles(false, '0.9.0-dev.109') })))
		expect(refused).toContain('raise its pin')
		const dry = cloud()
		expect((await dry.provider().deploy(deployInput({ environment: withFiles(false), dryRun: true }))).state).toBe('succeeded')
		for (const { buckets, calls } of [old, dry]) expect([calls, buckets.buckets.size]).toEqual([[], 0])
	})

	test("a files' bucket is named after the namespace too, and a hyphen moves no name to another", () => {
		const names = [
			gcpFilesBucket('fabrika-prod', { id: 'shared', env: 'prod' }, 'notes', 'prod'),
			gcpFilesBucket('fabrika-prod', { id: 'other', env: 'prod' }, 'notes', 'prod'),
			gcpFilesBucket('fabrika-prod', { id: 'shared', env: 'stage' }, 'notes', 'prod'),
			gcpFilesBucket('fabrika-prod', { id: 'shared', env: 'prod' }, 'notes-eu', 'prod'),
			gcpFilesBucket('fabrika-prod', { id: 'shared', env: 'prod' }, 'notes', 'eu-prod'),
		]
		expect(new Set(names).size).toBe(names.length)
		expect(gcpFilesBucket('p'.repeat(30), { id: 'shared', env: 'prod' }, 'notes', 'prod').length).toBeLessThanOrEqual(63)
	})

	test('a deploy whose database instance does not serve is refused before anything is built', async () => {
		const cases = [
			[null, 'has no Cloud SQL instance'],
			[{ state: 'working' }, 'still being made'],
			[{ state: 'down' }, 'is stopped'],
			[{ host: null }, 'has no endpoint'],
			[{ labels: {} }, 'was not made for this namespace'],
		] as const
		for (const [change, message] of cases) {
			const { calls, databases, provider } = cloud()
			if (change !== null) instance(databases, change)
			expect(await refusalOf(() => provider().deploy(deployInput({ environment: withTables })))).toContain(message)
			expect([calls, databases.creates]).toEqual([[], []])
		}
		const dry = cloud()
		expect(await dry.provider().deploy(deployInput({ environment: withTables, dryRun: true }))).toMatchObject({ state: 'succeeded' })
		expect([dry.calls, dry.databases.reads]).toEqual([[], []])
	})

	test("a placement that is not its namespace's own in this installation, or none, is refused before anything of the run", async () => {
		const cases = [
			{ namespace: undefined, message: 'placed in no namespace' },
			{ namespace: namespaceOf({ projectId: 'another-project' }), message: 'another projectId' },
			{ namespace: namespaceOf({ cluster: 'another' }), message: 'another cluster' },
			{ namespace: namespaceOf({ kubernetesNamespace: 'kube-system' }), message: 'not its own' },
			{ namespace: namespaceOf({ kubernetesNamespace: gcpKubernetesNamespace('other', 'prod') }), message: 'not its own' },
		]
		for (const { namespace, message } of cases) {
			const { provider, calls } = cloud()
			const environment = environmentOf({ namespace })
			expect(await refusalOf(() => provider().deploy(deployInput({ environment })))).toContain(message)
			expect(calls).toEqual([])
		}
	})

	test("the installation's coordinates replace a registrant's, and a stored target that differs is refused", async () => {
		const { provider, calls } = cloud()
		const foreign = { provider: 'gcp', version: 1, payload: gcpAppTargetCodec.encode({ ...target, repository: 'someone-elses' }) }
		const registered = provider().normalizeRegistration?.({ app: deployInput().app, environment: environmentOf({ target: foreign }) })
		expect(registered?.environment.target).toEqual({ provider: 'gcp', version: 1, payload: gcpAppTargetCodec.encode(target) })
		expect(await refusalOf(() => provider().deploy(deployInput({ environment: environmentOf({ target: foreign }) })))).toContain('another repository')
		expect(calls).toEqual([])
	})

	test("a registered artifact is stored as this release encodes it: the sent manifest's version dropped, a malformed one refused", () => {
		const provider = cloud().provider()
		const register = (payload: JsonValue) =>
			provider.normalizeRegistration?.({
				app: deployInput().app,
				environment: environmentOf({ artifact: { provider: 'gcp', version: 1, payload } }),
			})
		const sent = { manifestVersion: 1, contractDigest: contractDigest(contract), healthPath: '/healthz' }
		expect(register(sent)?.environment.artifact).toEqual({ provider: 'gcp', version: 1, payload: artifactPayload })
		expect(() => register({ ...sent, healthPath: 'healthz' })).toThrow()
		expect(() => provider.normalizeRegistration?.({ app: { ...deployInput().app, id: 'other' }, environment: environmentOf() })).toThrow(
			'another application',
		)
		const long = environmentOf({ env: 'b'.repeat(14) })
		expect(() => provider.normalizeRegistration?.({ app: deployInput().app, environment: long })).toThrow('at most 13')
	})

	test('what this version does not deploy is refused before any call', async () => {
		const cases = [
			{ input: deployInput({ environment: environmentOf({ access: undefined }) }), message: 'no approved contract' },
			{ input: deployInput({ environment: environmentOf({ access: { ...access, contract: notesArtifact } }) }), message: 'an application with files' },
			{
				input: deployInput({ environment: environmentOf({ access: { ...access, contract: { ...contract, database: 'owned' } } }) }),
				message: 'owns its database',
			},
			{ input: deployInput({ vars: { BUN_OPTIONS: '--smol' } }), message: 'read by the runtime itself' },
			{ input: deployInput({ secrets: { NODE_TLS_REJECT_UNAUTHORIZED: '0' } }), message: 'read by the runtime itself' },
			{ input: deployInput({ environment: environmentOf({ kind: 'dev' }) }), message: 'dev environment' },
			{ input: deployInput({ app: { id: 'notes', source: { repoUrl: 'https://github.com/example/notes', ref: 'main' } } }), message: 'exact commit' },
			{ input: deployInput({ app: { id: 'notes', source: { repoUrl: 'https://gitlab.com/example/notes', ref: COMMIT } } }), message: 'GitHub' },
			{ input: deployInput({ vars: { API_TOKEN: 'also-a-variable' } }), message: 'both a variable and a secret' },
		]
		for (const { input, message } of cases) {
			const { provider, calls } = cloud()
			expect(await refusalOf(() => provider().deploy(input))).toContain(message)
			expect(calls).toEqual([])
		}
	})

	test("what the application's objects would be refused for is refused before anything is built", async () => {
		const cases: readonly Partial<ProviderDeployInput>[] = [{ vars: { PORT: '8080' } }, { vars: { 'not a name': 'x' } }]
		for (const change of cases) {
			const { provider, calls } = cloud()
			expect((await provider().deploy(deployInput(change))).state).toBe('failed')
			expect(calls).toEqual([])
		}
	})

	test('a contract this version does not deploy, or a foreign placement, is refused before Control publishes it', () => {
		const provider = cloud().provider()
		const validate = (input: { environment: ProviderEnvironment; access: ProviderApprovedAccess }) => provider.validateAccess?.(input)
		expect(() => validate({ environment: environmentOf(), access })).not.toThrow()
		expect(() => validate({ environment: environmentOf(), access: { ...access, contract: notesArtifact } })).toThrow('raise its pin')
		expect(() => validate({ environment: environmentOf({ namespace: namespaceOf({ region: 'us-central1' }) }), access })).toThrow('another region')
	})

	test("a procedure that needs a live session is refused before Control publishes it while the namespace's proxy is of an older source", () => {
		const provider = cloud().provider()
		const validate = (input: { environment: ProviderEnvironment; access: ProviderApprovedAccess }) => provider.validateAccess?.(input)
		const [first, ...rest] = contract.endpoints
		if (first === undefined) throw new Error('the fixture declares no endpoint')
		const live: ProviderApprovedAccess = { ...access, contract: { ...contract, endpoints: [{ ...first, session: 'live' }, ...rest] } }
		const [current, older] = [namespaceOf(), namespaceOf({ proxyCommitSha: 'e'.repeat(40) })]
		expect(() => validate({ environment: environmentOf({ namespace: current }), access: live })).not.toThrow()
		expect(() => validate({ environment: environmentOf({ namespace: older }), access })).not.toThrow()
		expect(() => validate({ environment: environmentOf({ namespace: older }), access: live })).toThrow('re-pins no namespace yet')
	})

	test('a source resolves through the repository the app names, and a different commit than recorded is refused', async () => {
		const { provider, state } = cloud()
		const input = { runId: RUN, app: deployInput().app, environment: environmentOf(), signal: new AbortController().signal }
		expect(await provider().resolveSource?.(input)).toEqual({ commitSha: COMMIT })
		state.resolved = 'd'.repeat(40)
		expect(await refusalOf(async () => provider().resolveSource?.({ ...input, expectedCommitSha: COMMIT }))).toContain('another commit')
	})

	const later = (providerState: JsonValue, externalId: string = TOKEN) => ({
		runId: RUN,
		environment: environmentOf(),
		externalId,
		providerState,
		startedAtMs: Date.now(),
		signal: new AbortController().signal,
	})

	test('a cancel of an unsubmitted run cancels its build; one of a submitted run stops nothing', async () => {
		const open = cloud()
		expect((await open.provider().cancel?.(later({ buildToken: TOKEN, buildId: BUILD })))?.state).toBe('settled')
		expect(open.calls).toEqual([`cancelBuild ${BUILD}`])
		const submitted = cloud()
		await submitted.provider().cancel?.(later({ buildToken: TOKEN, buildId: BUILD, rolloutRequested: true }))
		expect(submitted.calls).toEqual(['GET deployments/e5-notes-prod'])
	})

	test("a reconcile reads the run's own rollout in its namespace, and settles by it", async () => {
		const { provider, calls } = cloud()
		const events = new Recorder()
		await provider().deploy(deployInput({ events }))
		const last = events.checkpoints.at(-1)
		if (last === undefined) throw new Error('the deploy recorded nothing')
		const seen = calls.length
		expect(await provider().reconcile?.(later(last, events.id))).toMatchObject({ state: 'succeeded' })
		expect(calls.slice(seen)).toEqual(['GET deployments/e5-notes-prod'])
	})

	test('a composition with a malformed value, or one bucket for both, fails at start', () => {
		const { provider } = cloud()
		expect(() => provider({ installation: { ...target, region: 'nowhere' } })).toThrow()
		expect(() => provider({ buildServiceAccount: 'someone@example.com' })).toThrow('build account')
		expect(() => provider({ baseImage: 'oven/bun:1.4.4-alpine' })).toThrow('pinned by its digest')
		expect(() => provider({ sourcesBucket: 'Not_A_Bucket' })).toThrow('bucket')
		expect(() => provider({ logsBucket: 'fabrika-sources' })).toThrow('a bucket each')
	})
})

describe('the helpers', () => {
	test('the values split managed credentials from public ones, skip a removed one and carry the approved digest', () => {
		expect(gcpAppValues(deployInput(), access.contractDigest)).toEqual({
			plain: { GREETING: 'hello', FABRIKA_APP_ID: 'notes', FABRIKA_CONTRACT_DIGEST: access.contractDigest },
			secret: { API_TOKEN: 'token-value', FABRIKA_IAM_RPC_KEY: 'rpc-key' },
		})
		expect(() => gcpAppValues(deployInput({ vars: { FABRIKA_CONTRACT_DIGEST: access.contractDigest } }), access.contractDigest)).toThrow(
			'a variable the platform manages',
		)
	})

	test('a repository URL is read in its one GitHub form', () => {
		expect(gcpSourceRepository('https://github.com/Example/Notes.git')).toEqual({ owner: 'example', name: 'notes' })
		expect(gcpSourceRepository('github.com/example/notes')).toEqual({ owner: 'example', name: 'notes' })
		for (const url of ['http://github.com/example/notes', 'https://token@github.com/example/notes', 'https://github.com/example/notes/tree/main']) {
			expect(() => gcpSourceRepository(url)).toThrow('HTTPS GitHub repository URL')
		}
	})

	test("a Fabrika namespace has one Kubernetes namespace, told apart from the cluster's own and from every other", () => {
		expect(checkGcpNamespaceTarget(namespaceOf(), target).kubernetesNamespace).toBe('n6-shared-prod')
		// The id's length keeps a hyphen in it apart from the one before the environment.
		expect(gcpKubernetesNamespace('a-b', 'c')).not.toBe(gcpKubernetesNamespace('a', 'b-c'))
		expect(() => gcpKubernetesNamespace('Shared', 'prod')).toThrow('namespace id')
		expect(() => gcpKubernetesNamespace('a'.repeat(60), 'prod')).toThrow('too long')
	})
})
