// The platform's run over the fake cluster and fake Google clients: the order of its steps, what it waits for, what stops
// it before anything is changed, and that a second run and another release converge.

import { kubernetesClient } from '@fabrika/kubernetes'
import { type FakeAdmission, fakeKubernetes, finishJob, rollOut } from '@fabrika/kubernetes/testing'
import { describe, expect, test } from 'bun:test'
import { cloudSqlAdminClient, type DatabaseOperation } from '../google/cloud-sql-admin'
import { GoogleError } from '../google/rest'
import type { SecretManagerClient } from '../google/secret-manager'
import { applyGcpPlatform, GCP_APPLY_POLL_MS, type GcpPlatformApplyInput } from '../installation/apply'
import type { GcpInstallationChoices } from '../installation/platform-credentials'
import { gcpHostLabels, gcpHostResource } from '../resources'
import { COORDINATES } from './helpers/coordinates'
import { fakeCertificates } from './helpers/fake-certificates'
import { fakeDatabases } from './helpers/fake-databases'
import { fakeGoogle, FakeGoogleAnswer, legacyGoogleError } from './helpers/fake-google'

const digest = (letter: string): string => `sha256:${letter.repeat(64)}`
const hosts = { iam: 'id.example.com', control: 'fabrika.example.com', operations: 'ops.example.com' }
const choices: GcpInstallationChoices = {
	environment: 'prod',
	hosts,
	mcp: false,
	authentication: { passwordEnabled: true },
	email: { kind: 'none' },
}
const NAMESPACE = '/api/v1/namespaces/fabrika'
const JOBS = '/apis/batch/v1/namespaces/fabrika/jobs/'
const DEPLOYMENTS = '/apis/apps/v1/namespaces/fabrika/deployments/'

type More = Partial<GcpPlatformApplyInput> & { readonly choices?: GcpInstallationChoices }

/** An installation's project and cluster, whose controllers act whenever the run waits. */
function platform() {
	const databases = fakeDatabases()
	databases.instances.set(COORDINATES.databaseInstance, { state: 'working', region: COORDINATES.region, labels: {}, address: null, host: null })
	databases.settle(COORDINATES.databaseInstance)
	const certificates = fakeCertificates()
	const versions: string[] = []
	const secrets: SecretManagerClient = {
		readVersion: async (_, version) => {
			const text = versions[(version === 'latest' ? versions.length : version) - 1]
			return text === undefined ? null : { number: version === 'latest' ? versions.length : version, text }
		},
		addVersion: async (_, text) => versions.push(text),
	}
	/** How the controllers end what they are given, and what the cluster answers Control: each may be changed by a test. */
	const play: { job: 'succeeded' | 'failed'; rollout: 'ready' | 'stuck'; admission: FakeAdmission; operations: DatabaseOperation[]; busy: number } = {
		job: 'succeeded',
		rollout: 'ready',
		admission: () => ({ code: 422, reason: 'Invalid' }),
		operations: [],
		busy: 0,
	}
	const cluster = fakeKubernetes([], (user, object) => play.admission(user, object))
	/** Every change, in order: the cluster's and the password's. */
	const changes: string[] = []
	const passwords: string[] = []
	const lines: string[] = []
	const clock = { now: 0 }
	const sleep = async (ms: number): Promise<void> => {
		clock.now += ms
		for (const path of cluster.paths()) {
			if (path.startsWith(JOBS) && cluster.get(path)?.['status'] === undefined) finishJob(cluster, path, play.job)
			if (path.startsWith(DEPLOYMENTS)) {
				const { status, metadata } = { status: {}, metadata: {}, ...cluster.get(path) }
				if (Reflect.get(status, 'observedGeneration') !== Reflect.get(metadata, 'generation')) rollOut(cluster, path, play.rollout)
			}
		}
	}
	let runs = 0
	/** A run of `letter`'s release: an install with `choices`, an upgrade without. */
	const release = (letter: string, { choices: installs, ...more }: More = {}): GcpPlatformApplyInput => ({
		coordinates: COORDINATES,
		operation: installs === undefined ? { kind: 'upgrade' } : { kind: 'install', choices: installs },
		approve: async () => true,
		baseImage: `docker.io/oven/bun@${digest('b')}`,
		commitSha: letter.repeat(40),
		kubernetes: kubernetesClient({
			credentials: cluster.credentials,
			fetch: (url, init) => {
				if (init.method !== 'GET') changes.push(`${init.method} ${new URL(url).pathname.split('/').slice(-2).join('/')}`)
				return cluster.fetch(url, init)
			},
		}),
		secrets,
		databases: databases.client,
		databaseAdmin: {
			setAdminPassword: async (_, password) => {
				if (play.busy > 0) {
					play.busy -= 1
					throw new GoogleError('CloudSql.SetAdminPassword', 'operationInProgress', 409, false)
				}
				changes.push('password')
				passwords.push(password)
				return 'operation-1'
			},
			readOperation: async () => play.operations.shift() ?? { state: 'done' },
		},
		certificates: certificates.client,
		images: async () => ({ servicesDigest: digest(letter), proxyDigest: digest(letter), deployed: { controlTableDigest: 'd'.repeat(64) } }),
		log: (line) => lines.push(line),
		sleep,
		now: () => clock.now,
		newRunId: () => `run-${++runs}`,
		...more,
	})
	return { cluster, certificates, databases, versions, play, changes, passwords, lines, clock, release }
}

const named = (paths: readonly string[], prefix: string): readonly string[] =>
	paths.filter((path) => path.startsWith(prefix)).map((path) => path.slice(prefix.length))

describe("the platform's run", () => {
	test('installs in the order each step needs the one before', async () => {
		const { cluster, changes, passwords, lines, versions, release } = platform()
		const states = await applyGcpPlatform(release('a', { choices }))
		expect(states?.map(({ host, state }) => [host, state])).toEqual(Object.values(hosts).map((host) => [host, 'provisioning']))
		const at = (change: string): number => {
			const index = changes.indexOf(change)
			if (index === -1) throw new Error(`no ${change} in ${changes.join(', ')}`)
			return index
		}
		const order = [
			'PATCH validatingadmissionpolicybindings/fabrika-control',
			'PATCH clusterrolebindings/fabrika-control',
			// The probe, as Control.
			'POST v1/namespaces',
			'password',
			'POST fabrika/jobs',
			'PATCH secrets/database-setup-run-1',
			'DELETE secrets/database-setup-run-1',
			'PATCH deployments/iam',
			'PATCH deployments/control',
			'PATCH deployments/operations',
			'PATCH deployments/proxy',
			`PATCH httproutes/${gcpHostResource(hosts.iam)}`,
		]
		expect([...order].sort((one, other) => at(one) - at(other))).toEqual(order)
		const probe = { user: 'system:serviceaccount:fabrika:control', query: { dryRun: 'All' }, path: '/api/v1/namespaces' }
		expect(cluster.calls.filter(({ user }) => user !== undefined)).toEqual(Array.from({ length: 3 }, () => expect.objectContaining(probe)))
		expect(cluster.paths()).not.toContain('/api/v1/namespaces/fabrika-probe')
		const said = lines.join('\n')
		expect(said).toContain('id.example.com. A 203.0.113.7')
		expect(said).toContain('_acme-challenge_abc.id.example.com. CNAME 1234.1.authorize.certificatemanager.goog.')
		expect(versions).toHaveLength(1)
		for (const password of passwords) {
			expect(versions[0]).toContain(password)
			expect(said).not.toContain(password)
		}
	})

	test('a second run changes nothing that serves, and another release rolls the services and keeps their Secrets', async () => {
		const { cluster, versions, passwords, release } = platform()
		await applyGcpPlatform(release('a', { choices }))
		const serving = () => cluster.paths().filter((path) => !path.startsWith(JOBS)).map((path) => [path, cluster.get(path)])
		const before = JSON.stringify(serving())
		await applyGcpPlatform(release('a'))
		expect(JSON.stringify(serving())).toBe(before)
		const secretsOf = () => named(cluster.paths(), `${NAMESPACE}/secrets/`)
		const held = secretsOf()
		expect(held).toHaveLength(4)
		await applyGcpPlatform(release('c'))
		expect(secretsOf()).toEqual(held)
		expect(JSON.stringify(cluster.get(`${DEPLOYMENTS}control`))).toContain(digest('c'))
		expect(versions).toHaveLength(1)
		expect(new Set(passwords).size).toBe(1)
	})

	test('asks once what the run is for, and a no changes nothing', async () => {
		const { changes, certificates, versions, release } = platform()
		const asked: unknown[] = []
		const ask = (answer: boolean): Partial<GcpPlatformApplyInput> => ({
			approve: async (plan) => {
				asked.push(plan)
				return answer
			},
		})
		expect(await applyGcpPlatform(release('a', { choices, ...ask(false) }))).toBeNull()
		expect([changes.length, versions.length]).toEqual([0, 0])
		expect(await certificates.client.getAuthorization(gcpHostResource(hosts.iam))).toBeNull()
		await applyGcpPlatform(release('a', { choices, ...ask(true) }))

		// An upgrade shows the document's choices, and changes MCP authoring alone.
		const before = changes.length
		expect(await applyGcpPlatform(release('c', { operation: { kind: 'upgrade', mcp: true }, ...ask(false) }))).toBeNull()
		expect([changes.length, versions.length]).toEqual([before, 1])
		await applyGcpPlatform(release('c', { operation: { kind: 'upgrade', mcp: true }, ...ask(true) }))
		expect(versions).toHaveLength(2)
		await applyGcpPlatform(release('c', ask(true)))
		expect(versions).toHaveLength(2)
		const changed = { choices: { ...choices, mcp: true }, installed: true }
		expect(asked).toEqual([{ choices, installed: false }, { choices, installed: false }, changed, changed, changed])
	})

	test("deletes the route of a host given up and a Secret no version names, and nothing of anybody else's", async () => {
		const { cluster, release } = platform()
		await applyGcpPlatform(release('a', { choices }))
		const labels = { 'app.kubernetes.io/managed-by': 'fabrika', 'fabrika/service': 'iam' }
		cluster.seed(`${NAMESPACE}/secrets/iam-old`, { kind: 'Secret', metadata: { name: 'iam-old', uid: 'u1', resourceVersion: '1', labels } })
		cluster.seed(`${NAMESPACE}/secrets/other`, { kind: 'Secret', metadata: { name: 'other', uid: 'u2', resourceVersion: '1' } })
		await applyGcpPlatform(release('a', { choices: { ...choices, hosts: { ...hosts, operations: 'errors.example.com' } } }))
		const routes = named(cluster.paths(), '/apis/gateway.networking.k8s.io/v1/namespaces/fabrika/httproutes/')
		expect(new Set(routes)).toEqual(new Set(['https-redirect', ...[hosts.iam, hosts.control, 'errors.example.com'].map(gcpHostResource)]))
		const secrets = named(cluster.paths(), `${NAMESPACE}/secrets/`)
		expect(secrets).not.toContain('iam-old')
		expect(secrets).toContain('other')
	})

	test("starts no Control until the cluster refuses it a namespace that is no application's", async () => {
		const { cluster, play, changes, release } = platform()
		// One replica of the API server refuses already while another does not: only refusals in a row count.
		const answers = [{ code: 403, reason: 'Forbidden' }, null, { code: 422, reason: 'Invalid' }, null]
		const asked: unknown[] = []
		play.admission = (_, object) => {
			asked.push(object)
			return answers.length > 0 ? answers.shift() ?? null : { code: 422, reason: 'Invalid' }
		}
		await applyGcpPlatform(release('a', { choices }))
		expect(asked).toHaveLength(7)
		// Refused for its name alone: it has the label the policy asks for too.
		expect(asked[0]).toMatchObject({ metadata: { name: 'fabrika-probe', labels: { 'pod-security.kubernetes.io/enforce': 'restricted' } } })
		expect(changes.lastIndexOf('POST v1/namespaces')).toBeLessThan(changes.indexOf('password'))

		for (const [refusal, says] of [[null, 'lets Control make any namespace'], [{ code: 403, reason: 'Forbidden' }, 'impersonate']] as const) {
			const other = platform()
			other.play.admission = () => refusal
			await expect(applyGcpPlatform(other.release('a', { choices }))).rejects.toThrow(says)
			expect(named(other.cluster.paths(), DEPLOYMENTS)).toEqual([])
			expect(other.passwords).toEqual([])
		}
		expect(named(cluster.paths(), DEPLOYMENTS)).toHaveLength(4)
	})

	test("waits for the instance's other operation and for the password's own, and stops when Google refuses it", async () => {
		const { play, clock, passwords, release } = platform()
		play.busy = 2
		play.operations.push({ state: 'running' })
		await applyGcpPlatform(release('a', { choices }))
		expect(passwords).toHaveLength(1)
		expect(clock.now).toBeGreaterThanOrEqual(3 * GCP_APPLY_POLL_MS)

		const refused = platform()
		refused.play.operations.push({ state: 'failed', code: 'INVALID_PASSWORD' })
		await expect(applyGcpPlatform(refused.release('a', { choices }))).rejects.toThrow('INVALID_PASSWORD')
		expect(named(refused.cluster.paths(), JOBS)).toEqual([])
	})

	test('a setup that failed starts no service and leaves no password, and one still running is waited for', async () => {
		const { cluster, play, changes, lines, release } = platform()
		play.job = 'failed'
		await expect(applyGcpPlatform(release('a', { choices }))).rejects.toThrow('database-setup-run-1 failed')
		expect(named(cluster.paths(), DEPLOYMENTS)).toEqual([])
		expect(named(cluster.paths(), `${NAMESPACE}/secrets/`)).toEqual([])

		play.job = 'succeeded'
		const next = release('a')
		await applyGcpPlatform({
			...next,
			databaseAdmin: {
				...next.databaseAdmin,
				setAdminPassword: (instance, password, signal) => {
					// What a run cut off during its setup leaves behind, still running when this one gets to its own.
					cluster.update(`${JOBS}database-setup-run-1`, (job) => {
						delete job['status']
					})
					return next.databaseAdmin.setAdminPassword(instance, password, signal)
				},
			},
		})
		expect(lines).toContain('gcp: waiting for database-setup-run-1, which an earlier run started')
		expect(changes.filter((change) => change === 'POST fabrika/jobs')).toHaveLength(2)
	})

	test('a service that does not start ends the run before the proxy', async () => {
		const { cluster, play, release } = platform()
		play.rollout = 'stuck'
		await expect(applyGcpPlatform(release('a', { choices }))).rejects.toThrow('gcp: iam did not start')
		expect(named(cluster.paths(), DEPLOYMENTS)).not.toContain('proxy')
	})

	test('a call the API server could not answer is sent again, and one it refused is not', async () => {
		const { cluster, release } = platform()
		cluster.failNext('PATCH', `${DEPLOYMENTS}iam`, 503, 'ServiceUnavailable')
		cluster.failNext('POST', '/apis/batch/v1/namespaces/fabrika/jobs', 500, 'InternalError')
		await applyGcpPlatform(release('a', { choices }))
		const refused = platform()
		refused.cluster.failNext('PATCH', NAMESPACE, 403, 'Forbidden')
		await expect(applyGcpPlatform(refused.release('a', { choices }))).rejects.toMatchObject({ reason: 'Forbidden' })
	})

	test('a passing failure of the last look at the certificates does not fail a run that is done', async () => {
		const { certificates, lines, release } = platform()
		const input = release('a', { choices })
		let failed = 0
		await applyGcpPlatform({
			...input,
			log: (line) => {
				input.log(line)
				if (line === 'gcp: proxy is running') certificates.state.failure = new GoogleError('CertificateManager.Get', 'UNAVAILABLE', 503, true)
			},
			sleep: async (ms, signal) => {
				if (certificates.state.failure !== null) failed += 1
				certificates.state.failure = null
				await input.sleep?.(ms, signal)
			},
		})
		expect(failed).toBe(1)
		expect(lines.at(-1)).toContain('the platform runs')
	})
})

describe('what stops the run', () => {
	/** Refused, with nothing changed anywhere. */
	async function refused(given: ReturnType<typeof platform>, says: string, more: More = { choices }) {
		const { changes, versions } = given
		const before = [changes.length, versions.length]
		await expect(applyGcpPlatform(given.release('a', more))).rejects.toThrow(says)
		expect([changes.length, versions.length]).toEqual(before)
	}

	test('is a database that is not there or does not serve', async () => {
		const none = platform()
		none.databases.instances.clear()
		await refused(none, 'apply the OpenTofu module first')
		const stopped = platform()
		stopped.databases.settle(COORDINATES.databaseInstance, { state: 'down' })
		await refused(stopped, 'does not serve yet')
	})

	test('is an upgrade of nothing, and services whose credentials are gone, which no new ones replace', async () => {
		await refused(platform(), 'is empty', {})
		const lost = platform()
		await applyGcpPlatform(lost.release('a', { choices }))
		lost.versions.length = 0
		await refused(lost, 'restore it')
	})

	test('is an install that would take away the claims a sign-in must carry, before it asks, until the operator says so', async () => {
		const run = platform()
		const oidc = { issuer: 'https://sso.example.com', clientId: 'fabrika', clientSecret: 'oidc-secret' }
		const requiring = (requiredClaims: string): GcpInstallationChoices => ({
			...choices,
			authentication: { passwordEnabled: false, oidc: { ...oidc, requiredClaims } },
		})
		await applyGcpPlatform(run.release('a', { choices: requiring('{"hd":"example.com"}') }))
		const before = run.changes.length
		const unasked = async () => {
			throw new Error('the operator was asked')
		}
		const open: GcpInstallationChoices = { ...choices, authentication: { passwordEnabled: false, oidc } }
		for (const forgotten of [open, { ...choices, authentication: { passwordEnabled: true } } as const]) {
			await expect(applyGcpPlatform(run.release('a', { choices: forgotten, approve: unasked }))).rejects.toThrow('--remove-oidc-required-claims')
		}
		expect([run.changes.length, run.versions.length]).toEqual([before, 1])
		// Other claims are named, so they replace the ones held; an upgrade keeps them.
		await applyGcpPlatform(run.release('a', { choices: requiring('{"hd":"example.org"}') }))
		await applyGcpPlatform(run.release('a'))
		expect(run.versions).toHaveLength(2)
		expect(run.versions.at(-1)).toContain('example.org')
		// Said once, it is done: the same command again, as after a run that stopped, finds nothing to take away.
		const removal = { operation: { kind: 'install', choices: open, removesRequiredClaims: true } } as const
		await applyGcpPlatform(run.release('a', removal))
		expect(run.versions.at(-1)).not.toContain('requiredClaims')
		await applyGcpPlatform(run.release('a', removal))
		await applyGcpPlatform(run.release('a', { choices: open }))
		expect(run.versions).toHaveLength(3)
	})

	test('is a host an application holds, before the choices are written', async () => {
		const taken = platform()
		const request = { name: gcpHostResource(hosts.control), host: hosts.control, labels: gcpHostLabels('shared', 'prod') }
		await taken.certificates.client.createAuthorization(request)
		await refused(taken, `${hosts.control} is held in Certificate Manager`)
	})

	test('is an image without a digest, before the cluster is touched', async () => {
		const given = platform()
		const images = async () => ({ servicesDigest: digest('a'), proxyDigest: 'latest', deployed: { controlTableDigest: 'd'.repeat(64) } })
		await expect(applyGcpPlatform(given.release('a', { choices, images }))).rejects.toThrow('digest')
		expect(given.changes).toEqual([])
	})
})

describe("the postgres user's password", () => {
	const ROOT = 'https://sqladmin.googleapis.com/v1/projects/fabrika-prod'
	const PASSWORD = `Fd1${'a'.repeat(64)}`

	test('is sent for that user alone, and its operation is read to its end', async () => {
		const answers = [{ status: 'PENDING' }, { status: 'DONE' }, { status: 'DONE', error: { errors: [{ code: 'INTERNAL', message: PASSWORD }] } }]
		const { options, calls } = fakeGoogle({
			[`PUT ${ROOT}/instances/fabrika-platform/users`]: () => ({ name: 'c0ffee-1', status: 'PENDING' }),
			[`GET ${ROOT}/operations/c0ffee-1`]: () => answers.shift() ?? new FakeGoogleAnswer(500, undefined),
		})
		const client = cloudSqlAdminClient(options, 'fabrika-prod')
		const operation = await client.setAdminPassword('fabrika-platform', PASSWORD)
		expect(calls).toEqual([expect.objectContaining({ query: { name: 'postgres' }, body: { name: 'postgres', password: PASSWORD } })])
		expect(await client.readOperation(operation)).toEqual({ state: 'running' })
		expect(await client.readOperation(operation)).toEqual({ state: 'done' })
		expect(await client.readOperation(operation)).toEqual({ state: 'failed', code: 'INTERNAL' })
	})

	test('is in no error, and one of another form is not sent', async () => {
		const { options, calls } = fakeGoogle({ [`PUT ${ROOT}/instances/fabrika-platform/users`]: () => legacyGoogleError(403, 'notAuthorized') })
		const client = cloudSqlAdminClient(options, 'fabrika-prod')
		const error: unknown = await client.setAdminPassword('fabrika-platform', PASSWORD).catch((thrown: unknown) => thrown)
		expect(error).toMatchObject({ code: 'notAuthorized' })
		expect(String(error)).not.toContain(PASSWORD)
		await expect(client.setAdminPassword('fabrika-platform', "it's short")).rejects.toThrow('the password is not one')
		expect(calls).toHaveLength(1)
	})
})
