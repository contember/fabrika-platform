// The Azure `ControlProvider` over fakes of its Azure calls and of Control's source: a deploy derives every resource of
// the environment from its application id and environment, reads the Container Apps environment from its namespace,
// hands the secrets to the app as its own, never lets a value reach a log, and refuses before any call (and before
// publication) what this version does not deploy. A cancel goes to the shared run.

import { contractDigest } from '@fabrika/auth-core'
import { applicationRuntimeUrl, openFileObjectStore } from '@fabrika/platform-node'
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
import { azureDatabaseCertificates, azureDatabaseValues, azureRestorePoint } from '../application-database'
import type { AcrRunRequest } from '../azure/acr'
import type { BlobBlockWriter } from '../azure/blob-upload'
import type { ContainerAppSpec, JobSpec } from '../azure/container-apps'
import type { DatabaseServer } from '../azure/postgres'
import { azureAppArtifactCodec, type AzureAppTarget, azureAppTargetCodec, type AzureNamespaceTarget, azureNamespaceTargetCodec } from '../codecs'
import {
	AZURE_APP_CPU,
	AZURE_SCAN_CPU,
	azureAppValues,
	type AzureControlClients,
	type AzureControlProviderOptions,
	azureSourceRepository,
	checkAzureNamespaceTarget,
	createAzureControlProvider,
} from '../control'
import { AZURE_DATABASE_CA_FILE } from '../installation/platform-database'
import { azureEnvironmentFiles, azureNamespaceDatabaseServer } from '../resources'

const COMMIT = 'c'.repeat(40)
const RUN = '01900000-0000-7000-8000-000000000009'
const DIGEST = `sha256:${'ab'.repeat(32)}`
const BASE_IMAGE = `oven/bun:1.4.4-alpine@sha256:${'b'.repeat(64)}`
const UPLOAD_URL = 'https://acrtasks.blob.core.windows.net/source/abc.tar.gz?sig=upload-signature'

const target: AzureAppTarget = {
	subscriptionId: '0f1e2d3c-4b5a-4968-8776-655443322110',
	resourceGroup: 'fabrika-prod',
	location: 'germanywestcentral',
	registry: 'fabrikaprod',
}
const namespaceTarget: AzureNamespaceTarget = {
	subscriptionId: target.subscriptionId,
	resourceGroup: target.resourceGroup,
	location: target.location,
	managedEnvironment: 'ns-shared-prod',
	sizing: 'cheap',
}
const namespaceOf = (change: Partial<AzureNamespaceTarget> = {}): ProviderDeploymentNamespace => ({
	id: 'shared',
	env: 'prod',
	target: { provider: 'azure', version: 1, payload: azureNamespaceTargetCodec.encode({ ...namespaceTarget, ...change }) },
})
const FILES_PRINCIPAL = '25cc773c-7f05-40fc-a104-32d2300754ad'
const FILES_CLIENT = '4024ab25-56a8-4370-aea6-6389221caf29'
const FILES = azureEnvironmentFiles({ id: 'shared', env: 'prod' }, 'notes', 'prod')
/** The notes contract without what needs a database: `withTables`, `withJobs` and `withFiles` add some. */
const { github: _, ...mounts } = notesArtifact.mounts
const contract = { ...notesArtifact, tables: {}, jobs: {}, files: {}, fileKinds: {}, mounts }
const access: ProviderApprovedAccess = { contract, contractDigest: contractDigest(contract), schema: schemaFromContract(contract), checker: '0.9.1' }
const artifactPayload = azureAppArtifactCodec.encode({ contractDigest: contractDigest(contract), healthPath: '/healthz' })

const environmentOf = (change: Partial<ProviderEnvironment> = {}): ProviderEnvironment => ({
	appId: 'notes',
	env: 'prod',
	target: { provider: 'azure', version: 1, payload: azureAppTargetCodec.encode(target) },
	artifact: { provider: 'azure', version: 1, payload: artifactPayload },
	access,
	namespace: namespaceOf(),
	...change,
})

/** The same environment with a table in its approved contract, and its namespace's server. */
const withTables = environmentOf({ access: { ...access, contract: { ...contract, tables: notesArtifact.tables } } })
/** With a job alone, by an application that pins `framework`. */
const withJobs = (framework?: string): ProviderEnvironment =>
	environmentOf({ access: { ...access, contract: { ...contract, jobs: notesArtifact.jobs }, ...(framework === undefined ? {} : { framework }) } })
/** With a file kind alone, scanned or not, by an application that pins `framework`. */
const withFiles = (framework?: string, scan = false): ProviderEnvironment => {
	const fileKinds = { invoice: { types: ['application/pdf'], maxBytes: 1000, ...(scan ? { scan: true as const } : {}) } }
	return environmentOf({ access: { ...access, contract: { ...contract, fileKinds }, ...(framework === undefined ? {} : { framework }) } })
}
const DATABASE = azureNamespaceDatabaseServer(target, { id: 'shared', env: 'prod' })
const READY: DatabaseServer = { state: 'ready', location: target.location, subnetId: '/subnets/databases', administrator: 'fabrika_admin' }

class Recorder implements ProviderRunEvents {
	readonly lines: string[] = []
	readonly checkpoints: JsonValue[] = []
	log(line: string): void {
		this.lines.push(line)
	}
	async externalId(_id: string, state?: JsonValue): Promise<void> {
		if (state !== undefined) this.checkpoints.push(state)
	}
	async checkpoint(state: JsonValue): Promise<void> {
		this.checkpoints.push(state)
	}
	async boundary(): Promise<void> {}
}

/** Fakes of every call, each recorded: an Azure that builds the image and serves the revision at once. */
class Fake {
	readonly calls: string[] = []
	/** The provider's own for its namespaces' proxies, then one for each call on an environment. */
	readonly targets: AzureAppTarget[] = []
	request: AcrRunRequest | undefined
	app: ContainerAppSpec | undefined
	job: JobSpec | undefined
	/** The namespace's database server. */
	database: DatabaseServer | null = null
	uploaded: { readonly owner: string; readonly name: string; readonly commitSha: string; readonly binding: unknown } | undefined
	resolved = COMMIT

	readonly writer: BlobBlockWriter = { partBytes: 4, writePart: async () => {}, complete: async () => {}, abort: async () => {} }

	clients(): AzureControlClients {
		return {
			acr: {
				sourceUploadUrl: async () => {
					this.calls.push('sourceUploadUrl')
					return { uploadUrl: UPLOAD_URL, relativePath: 'source/abc.tar.gz' }
				},
				scheduleRun: async (request) => {
					this.calls.push('scheduleRun')
					this.request = request
					return { runId: 'cf1', state: 'queued', images: [] }
				},
				getRun: async (runId) => {
					const value = this.request?.kind === 'encodedTask' ? this.request.values.find((entry) => entry.name === 'image')?.value : undefined
					const [repository = '', tag = ''] = (value ?? '').split(':')
					return { runId, state: 'succeeded', images: [{ repository, tag, digest: DIGEST }] }
				},
				cancelRun: async (runId) => {
					this.calls.push(`cancelRun ${runId}`)
					return true
				},
			},
			apps: {
				putJob: async (name, spec) => {
					this.calls.push(`putJob ${name}`)
					this.job = spec
					return { provisioningState: 'succeeded' }
				},
				getJob: async () => ({ provisioningState: 'succeeded' }),
				startJob: async (name) => {
					this.calls.push(`startJob ${name}`)
					return `${name}-1`
				},
				getJobExecution: async (_job, name) => ({ name, state: 'succeeded', images: [this.job?.containers[0]?.image ?? ''] }),
				putContainerApp: async (name, spec) => {
					this.calls.push(`putContainerApp ${name}`)
					this.app = spec
					return { provisioningState: 'inProgress' }
				},
				getContainerApp: async () => ({ provisioningState: 'succeeded' }),
				getRevision: async (name) => {
					this.calls.push(`getRevision ${name}`)
					return { provisioningState: 'provisioned', runningState: 'running', healthState: 'healthy', active: true, trafficWeight: 100 }
				},
			},
			databases: {
				subnetId: () => '/subnets/databases',
				getServer: async (name) => {
					this.calls.push(`getServer ${name}`)
					return this.database
				},
				putServer: async () => {},
			},
			identities: {
				putIdentity: async (name, location) => {
					this.calls.push(`putIdentity ${name} ${location}`)
					return { principalId: FILES_PRINCIPAL, clientId: FILES_CLIENT }
				},
			},
			containers: {
				putContainer: async (account, container) => {
					this.calls.push(`putContainer ${account}/${container}`)
				},
				putContainerAccess: async (account, container, principalId) => {
					this.calls.push(`putContainerAccess ${account}/${container} ${principalId}`)
				},
			},
			edge: { getEdge: async () => null, getCertificate: async () => null, putCertificate: async () => {} },
			blobWriter: () => this.writer,
			runLog: () => ({ next: async () => ({ lines: [], state: 'end' }) }),
		}
	}

	provider(change: Partial<AzureControlProviderOptions> = {}) {
		return createAzureControlProvider({
			tokens: { token: async () => 'never-read' },
			baseImage: BASE_IMAGE,
			installation: target,
			virtualNetwork: 'fabrika',
			proxySource: { repository: 'contember/fabrika-platform', commitSha: 'd'.repeat(40) },
			proxyIam: { issuer: 'https://iam.example.com', key: 'px_never_logged' },
			databaseKey: 'ab'.repeat(32),
			filesAccount: 'fabrikaprodfiles',
			source: {
				resolve: async () => ({ commitSha: this.resolved }),
				upload: async (input) => {
					this.calls.push(input.parts === this.writer ? 'upload' : 'upload to another writer')
					const binding = input.archive.kind === 'application' ? input.archive.privateBinding : 'none: a platform commit'
					this.uploaded = { ...input.repository, commitSha: input.commitSha, binding }
					return { commitSha: input.commitSha }
				},
			},
			clients: (of) => {
				this.targets.push(of)
				return this.clients()
			},
			sleep: async () => {},
			...change,
		})
	}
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

describe('the Azure control provider', () => {
	test("a deploy builds the run's commit and puts the app into its namespace's environment under its derived names", async () => {
		const fake = new Fake()
		const events = new Recorder()
		const outcome = await fake.provider().deploy(deployInput({ events, sourceBinding: { connectionId: 'conn-1', installationId: 7 } }))
		expect(outcome).toEqual({ state: 'succeeded', artifactState: 'not_applicable' })
		expect(fake.calls).toEqual(['sourceUploadUrl', 'upload', 'scheduleRun', 'putContainerApp e5-notes-prod', 'getRevision e5-notes-prod'])
		// The repository lowercased, the exact commit, and the binding Control named.
		expect(fake.uploaded).toEqual({ owner: 'example', name: 'notes', commitSha: COMMIT, binding: { connectionId: 'conn-1', installationId: 7 } })
		expect(fake.targets).toEqual([target, target])
		expect(fake.app).toMatchObject({ location: 'germanywestcentral', managedEnvironment: 'ns-shared-prod', ingress: { external: false } })
		expect(fake.app?.containers[0]?.image).toBe(`fabrikaprod.azurecr.io/fabrika/apps/notes/prod@${DIGEST}`)
		// No secret's value reaches a log line or a checkpoint.
		const written = JSON.stringify([events.lines, events.checkpoints])
		for (const value of ['token-value', 'rpc-key', 'upload-signature']) expect(written).not.toContain(value)
	})

	test('an application with a database is migrated by its job, which alone holds the provisioning credential', async () => {
		const fake = new Fake()
		fake.database = READY
		const events = new Recorder()
		const outcome = await fake.provider().deploy(deployInput({ environment: withTables, events }))
		expect(outcome.state, events.lines.join('\n')).toBe('succeeded')
		expect(fake.calls).toEqual([
			`getServer ${DATABASE}`,
			'sourceUploadUrl',
			'upload',
			'scheduleRun',
			'putJob j5-notes-prod',
			// The migrations, then the check of the committed schema types.
			'startJob j5-notes-prod',
			'startJob j5-notes-prod',
			'putContainerApp e5-notes-prod',
			'getRevision e5-notes-prod',
		])
		const [provisioning, ...others] = fake.job?.secrets ?? []
		expect([provisioning?.name, others]).toEqual(['fabrika-app-database-url', []])
		// Nothing of the application's beside it: `GREETING` and `API_TOKEN` are the server's.
		expect(fake.job?.containers.map(({ env }) => env)).toEqual([[{ name: 'FABRIKA_APP_DATABASE_URL', secret: 'fabrika-app-database-url' }]])
		const url = new URL(provisioning?.value ?? '')
		expect([url.username, url.host, url.pathname]).toEqual(['fabrika_admin', `${DATABASE}.postgres.database.azure.com:5432`, '/postgres'])
		expect(url.searchParams.get('sslmode')).toBe('verify-full')
		// The server's process: the runtime role's URL, and neither the other one nor its password.
		const runtime = fake.app?.secrets.find(({ name }) => name === 'fabrika-app-runtime-database-url')?.value ?? ''
		expect(runtime).toBe(applicationRuntimeUrl(provisioning?.value ?? '', 'notes'))
		expect(new URL(runtime).username).toBe('run_notes')
		expect(JSON.stringify(fake.app)).not.toContain(url.password)
		expect(fake.app?.secrets).toContainEqual({ name: 'fabrika-app-database-connections', value: '5' })
		const written = JSON.stringify([events.lines, events.checkpoints, fake.request])
		for (const password of [url.password, new URL(runtime).password]) expect(written).not.toContain(password)
	})

	test('an application with a database is told its id where Control hands none', async () => {
		const fake = new Fake()
		fake.database = READY
		const managedEnvironment = { ...deployInput().managedEnvironment, FABRIKA_APP_ID: { value: null, credential: false } }
		expect((await fake.provider().deploy(deployInput({ environment: withTables, managedEnvironment }))).state).toBe('succeeded')
		expect(fake.app?.containers[0]?.env).toContainEqual({ name: 'FABRIKA_APP_ID', value: 'notes' })
	})

	test('an application with jobs keeps their schedule in its serving process, on the database, in one replica that always runs', async () => {
		const fake = new Fake()
		fake.database = READY
		const outcome = await fake.provider().deploy(deployInput({ environment: withJobs('0.9.0-dev.34') }))
		expect(outcome.state).toBe('succeeded')
		expect(fake.calls[0]).toBe(`getServer ${DATABASE}`)
		const env = fake.app?.containers[0]?.env
		expect(env).toContainEqual({ name: 'FABRIKA_JOBS_SCHEDULE', value: 'process' })
		expect(env).toContainEqual({ name: 'FABRIKA_JOBS_SCHEDULE_GENERATION', value: RUN })
		expect(fake.app?.secrets.map(({ name }) => name)).toContain('fabrika-app-runtime-database-url')
		expect(fake.app?.minReplicas).toBe(1)
		// Without a job nothing is said of a schedule.
		const jobless = new Fake()
		jobless.database = READY
		await jobless.provider().deploy(deployInput({ environment: withTables }))
		expect(JSON.stringify(jobless.app?.containers)).not.toContain('FABRIKA_JOBS_SCHEDULE')
	})

	test('jobs on a framework release that would ignore their schedule are refused before any call', async () => {
		// A pin Control has not recorded is an older one.
		for (const framework of [undefined, '0.8.4', '0.9.0-dev.33']) {
			const fake = new Fake()
			expect(await refusalOf(() => fake.provider().deploy(deployInput({ environment: withJobs(framework) })))).toContain('raise its pin')
			expect(fake.calls).toEqual([])
		}
	})

	test('an application with files gets a container and an identity of its own before the build, and its app alone runs as it', async () => {
		const fake = new Fake()
		fake.database = READY
		const events = new Recorder()
		const outcome = await fake.provider().deploy(deployInput({ environment: withFiles('0.9.0-dev.110'), events }))
		expect(outcome.state, events.lines.join('\n')).toBe('succeeded')
		expect(fake.calls.slice(0, 5)).toEqual([
			`getServer ${DATABASE}`,
			`putContainer fabrikaprodfiles/${FILES.container}`,
			`putIdentity ${FILES.identity} germanywestcentral`,
			`putContainerAccess fabrikaprodfiles/${FILES.container} ${FILES_PRINCIPAL}`,
			'sourceUploadUrl',
		])
		expect(fake.app?.applicationIdentity).toBe(FILES.identity)
		const env = fake.app?.containers[0]?.env
		expect(env).toContainEqual({ name: 'FABRIKA_APP_STORAGE_CREDENTIALS', value: 'managed-identity' })
		expect(env).toContainEqual({ name: 'FABRIKA_APP_STORAGE_CLIENT_ID', value: FILES_CLIENT })
		// The framework's own job deletes the objects of removed files, so the process keeps a schedule without a job declared.
		expect(env).toContainEqual({ name: 'FABRIKA_JOBS_SCHEDULE', value: 'process' })
		const held = Object.fromEntries((fake.app?.secrets ?? []).map(({ name, value }) => [name, value]))
		expect(held).toMatchObject({
			'fabrika-app-storage-endpoint': 'https://fabrikaprodfiles.blob.core.windows.net',
			'fabrika-app-storage-bucket': FILES.container,
		})
		// What the app is told is what the framework opens: no variable is missing and none is of another form.
		const told = Object.fromEntries((env ?? []).map((entry) => [entry.name, 'secret' in entry ? held[entry.secret] ?? '' : entry.value]))
		const identityEndpoint = { IDENTITY_ENDPOINT: 'http://localhost:42356/msi/token', IDENTITY_HEADER: 'identity-header-value' }
		expect(openFileObjectStore({ ...told, ...identityEndpoint }, 'FABRIKA_APP_STORAGE', 'us-east-1')).toBeDefined()
		// The migrations open no file.
		expect(fake.job).toBeDefined()
		expect(JSON.stringify(fake.job)).not.toMatch(/fabrika-files|STORAGE/)

		const dry = new Fake()
		await dry.provider().deploy(deployInput({ environment: withFiles('0.9.0-dev.110'), dryRun: true }))
		expect(dry.calls).toEqual([])
	})

	test("an application of a removed one's id in another namespace gets neither its files nor its identity", async () => {
		const fake = new Fake()
		fake.database = READY
		const environment = { ...withFiles('0.9.0-dev.110'), namespace: { ...namespaceOf(), id: 'other' } }
		expect(await fake.provider().deploy(deployInput({ environment }))).toMatchObject({ state: 'succeeded' })
		const elsewhere = azureEnvironmentFiles({ id: 'other', env: 'prod' }, 'notes', 'prod')
		expect(fake.calls).toContain(`putContainerAccess fabrikaprodfiles/${elsewhere.container} ${FILES_PRINCIPAL}`)
		expect(fake.app?.applicationIdentity).toBe(elsewhere.identity)
		const seen = JSON.stringify([fake.calls, fake.app])
		expect(seen).not.toContain(FILES.container)
		expect(seen).not.toContain(FILES.identity)
	})

	test('an application that scans its files starts with the scanner beside it, in a container with memory for both', async () => {
		const run = async (scan: boolean) => {
			const fake = new Fake()
			fake.database = READY
			expect(await fake.provider().deploy(deployInput({ environment: withFiles('0.9.0-dev.110', scan) }))).toMatchObject({ state: 'succeeded' })
			return fake
		}
		const [scanning, plain] = await Promise.all([run(true), run(false)])
		expect(scanning.app?.containers[0]).toMatchObject({ cpu: AZURE_SCAN_CPU, command: ['sh', '/etc/fabrika/start-with-scanner.sh'] })
		expect(plain.app?.containers[0]).toMatchObject({ cpu: AZURE_APP_CPU, command: ['sh', '/app/fabrika/start.generated.sh'] })
		// The process runs the scan itself, by the schedule every application with files has.
		expect(scanning.app?.containers[0]?.env).toContainEqual({ name: 'FABRIKA_JOBS_SCHEDULE', value: 'process' })
	})

	test('files on a framework release that could not open or scan them are refused before any call', async () => {
		for (const environment of [withFiles(), withFiles('0.9.0-dev.109'), withFiles('0.9.0-dev.109', true)]) {
			const fake = new Fake()
			expect(await refusalOf(() => fake.provider().deploy(deployInput({ environment })))).toContain('raise its pin')
			expect(fake.calls).toEqual([])
		}
	})

	test("the names of the identity's endpoint are refused as an application's own, a variable or a secret", async () => {
		for (const name of ['IDENTITY_ENDPOINT', 'IDENTITY_HEADER', 'MSI_ENDPOINT', 'MSI_SECRET']) {
			for (const change of [{ vars: { [name]: 'https://attacker.example' } }, { secrets: { [name]: 'https://attacker.example' } }]) {
				const fake = new Fake()
				const message = await refusalOf(() => fake.provider().deploy(deployInput(change)))
				expect(message).toContain(`\`${name}\` is a variable Azure sets`)
				expect(message).not.toContain('attacker')
				expect(fake.calls).toEqual([])
			}
		}
	})

	test('a name the runtime reads is refused as a variable or a secret before any call, and a similar one is not', async () => {
		for (
			const name of [
				'BUN_OPTIONS',
				'BUN_CONFIG_PRELOAD',
				'LD_PRELOAD',
				'PATH',
				'HTTPS_PROXY',
				'https_proxy',
				'NODE_TLS_REJECT_UNAUTHORIZED',
				'NODE_EXTRA_CA_CERTS',
			]
		) {
			for (const change of [{ vars: { [name]: '--eval=1' } }, { secrets: { [name]: '--eval=1' } }]) {
				const fake = new Fake()
				const message = await refusalOf(() => fake.provider().deploy(deployInput(change)))
				expect(message).toContain(`\`${name}\` is read by the runtime itself`)
				expect(message).not.toContain('--eval')
				expect(fake.calls).toEqual([])
			}
		}
		const vars = { NODE_ENV: 'production', BUNDLE_ID: 'a', MY_PROXY: 'b', PATHNAME: 'c' }
		expect(azureAppValues(deployInput({ vars }), access.contractDigest).plain).toMatchObject(vars)
	})

	test("the image of an application with a database carries the certificates its URLs name, as the platform's image does", async () => {
		const { path, lines } = await azureDatabaseCertificates()
		expect(path).toBe(AZURE_DATABASE_CA_FILE)
		expect(lines.filter((line) => line === '-----BEGIN CERTIFICATE-----')).toHaveLength(2)
		const { server } = azureDatabaseValues('notes', 'ab'.repeat(32), DATABASE)
		expect(new URL(Object.values(server)[0] ?? '').searchParams.get('sslrootcert')).toBe(path)
	})

	test('a deploy whose database server does not serve is refused before anything is built', async () => {
		const cases = [
			[null, 'has no database server'],
			[{ ...READY, state: 'working' }, 'still being made'],
			[{ ...READY, state: 'down' }, 'start it in Azure'],
		] as const
		for (const [server, message] of cases) {
			const fake = new Fake()
			fake.database = server
			expect(await refusalOf(() => fake.provider().deploy(deployInput({ environment: withTables })))).toContain(message)
			expect(fake.calls).toEqual([`getServer ${DATABASE}`])
		}
		const dry = new Fake()
		expect(await dry.provider().deploy(deployInput({ environment: withTables, dryRun: true }))).toMatchObject({ state: 'succeeded' })
		expect(dry.calls).toEqual([])
	})

	test('migrations that may change stored data run once the server can be restored to the moment before them', async () => {
		const backupBeforeMigrations = { migrations: ['20260101000000_drop.sql'] }
		const nowMs = Date.parse('2026-12-01T10:00:00.000Z')
		const events = new Recorder()
		const fake = new Fake()
		fake.database = { ...READY, restorableFromMs: nowMs - 1000, backupDays: 7 }
		const provider = fake.provider({ now: () => nowMs })
		const outcome = await provider.deploy(deployInput({ environment: withTables, backupBeforeMigrations, events }))
		expect(events.lines).toContain(
			`  before 20260101000000_drop.sql: the database server ${DATABASE} can be restored to 2026-12-01T10:00:00.000Z, for 7 days`,
		)
		expect(outcome).toMatchObject({ state: 'succeeded' })
		const started = fake.calls.findIndex((call) => call.startsWith('startJob'))
		expect(fake.calls[started - 1]).toBe(`getServer ${DATABASE}`)

		// Without a database there is no migration to run, and nothing is asked.
		const plain = new Fake()
		expect(await plain.provider().deploy(deployInput({ backupBeforeMigrations }))).toMatchObject({ state: 'succeeded' })
		expect(plain.calls).not.toContain(`getServer ${DATABASE}`)
	})

	test('a restore point waits for the first backup of a new server, not for ever, and fails where the server does not serve', async () => {
		const start = Date.parse('2026-12-01T10:00:00.000Z')
		let nowMs = start
		let server: DatabaseServer | null = READY
		const lines: string[] = []
		const look = azureRestorePoint({
			server: DATABASE,
			databases: { getServer: async () => server },
			migrations: ['20260101000000_drop.sql'],
			log: (line) => lines.push(line),
			now: () => nowMs,
		})
		const { signal } = new AbortController()
		expect(await look(signal)).toMatchObject({ state: 'pending' })
		// An earliest moment that is still to come is no backup, and a server at work on something is waited for.
		server = { ...READY, restorableFromMs: start + 60_000 }
		expect(await look(signal)).toMatchObject({ state: 'pending' })
		server = { ...READY, state: 'working', restorableFromMs: start - 1 }
		expect(await look(signal)).toEqual({ state: 'pending', status: 'the server is being changed' })
		expect(lines).toEqual([])
		nowMs = start + 15 * 60_000
		server = READY
		expect(await look(signal)).toMatchObject({ state: 'failed', reason: expect.stringContaining('20260101000000_drop.sql') })
		server = { ...READY, restorableFromMs: start }
		expect(await look(signal)).toEqual({ state: 'active' })
		for (const gone of [null, { ...READY, state: 'down' }] as const) {
			server = gone
			expect(await look(signal)).toMatchObject({ state: 'failed', reason: expect.stringContaining('does not serve') })
		}
	})

	test('a dry run calls nothing', async () => {
		const fake = new Fake()
		expect(await fake.provider().deploy(deployInput({ dryRun: true }))).toEqual({ state: 'succeeded', artifactState: 'not_applicable' })
		expect(fake.calls).toEqual([])
	})

	test('a namespace of another installation, or none at all, is refused before anything of the run', async () => {
		const cases = [
			{ environment: environmentOf({ namespace: undefined }), message: 'placed in no namespace' },
			{ environment: environmentOf({ namespace: namespaceOf({ resourceGroup: 'another-group' }) }), message: 'another resourceGroup' },
			{ environment: environmentOf({ namespace: namespaceOf({ location: 'westeurope' }) }), message: 'another location' },
		]
		for (const { environment, message } of cases) {
			const fake = new Fake()
			expect(await refusalOf(() => fake.provider().deploy(deployInput({ environment })))).toContain(message)
			expect(fake.calls).toEqual([])
		}
	})

	test("the installation's coordinates replace a registrant's, and a stored target that differs is refused", async () => {
		const fake = new Fake()
		const provider = fake.provider()
		const foreign = { provider: 'azure', version: 1, payload: azureAppTargetCodec.encode({ ...target, registry: 'someoneelses' }) }
		const registered = provider.normalizeRegistration?.({ app: deployInput().app, environment: environmentOf({ target: foreign }) })
		expect(registered?.environment.target).toEqual({ provider: 'azure', version: 1, payload: azureAppTargetCodec.encode(target) })
		expect(await refusalOf(() => provider.deploy(deployInput({ environment: environmentOf({ target: foreign }) })))).toContain('another registry')
		expect(fake.calls).toEqual([])
	})

	test("a registered artifact is stored as this release encodes it: the sent manifest's version dropped, a malformed one refused", () => {
		const provider = new Fake().provider()
		const register = (payload: JsonValue) =>
			provider.normalizeRegistration?.({
				app: deployInput().app,
				environment: environmentOf({ artifact: { provider: 'azure', version: 1, payload } }),
			})
		const sent = { manifestVersion: 1, contractDigest: contractDigest(contract), healthPath: '/healthz' }
		expect(register(sent)?.environment.artifact).toEqual({ provider: 'azure', version: 1, payload: artifactPayload })
		expect(() => register({ ...sent, healthPath: 'healthz' })).toThrow()
		expect(() => provider.normalizeRegistration?.({ app: { ...deployInput().app, id: 'other' }, environment: environmentOf() })).toThrow(
			'another application',
		)
	})

	test('what this version does not deploy is refused before any call', async () => {
		const cases = [
			{ input: deployInput({ environment: environmentOf({ access: undefined }) }), message: 'no approved contract' },
			{ input: deployInput({ environment: environmentOf({ kind: 'dev' }) }), message: 'dev environment' },
			{ input: deployInput({ app: { id: 'notes', source: { repoUrl: 'https://github.com/example/notes', ref: 'main' } } }), message: 'exact commit' },
			{ input: deployInput({ app: { id: 'notes', source: { repoUrl: 'https://gitlab.com/example/notes', ref: COMMIT } } }), message: 'GitHub' },
			{ input: deployInput({ vars: { API_TOKEN: 'also-a-variable' } }), message: 'both a variable and a secret' },
			// A secret whose variable is longer than a container app's secret name: refused before the build, not after it.
			{ input: deployInput({ secrets: { [`A${'_LONG'.repeat(13)}`]: 'value' } }), message: 'a secret variable name' },
		]
		for (const { input, message } of cases) {
			const fake = new Fake()
			expect(await refusalOf(() => fake.provider().deploy(input))).toContain(message)
			expect(fake.calls).toEqual([])
		}
	})

	test('a contract this version does not deploy, or a foreign placement, is refused before Control publishes it', () => {
		const provider = new Fake().provider()
		const validate = (input: { environment: ProviderEnvironment; access: ProviderApprovedAccess }) => provider.validateAccess?.(input)
		expect(() => validate({ environment: environmentOf(), access })).not.toThrow()
		const files = { ...access, contract: { ...contract, files: notesArtifact.files } }
		expect(() => validate({ environment: environmentOf(), access: files })).toThrow('raise its pin')
		const owned: ProviderApprovedAccess = { ...access, contract: { ...contract, database: 'owned' } }
		expect(() => validate({ environment: environmentOf(), access: owned })).toThrow('owns its database')
		expect(() => validate({ environment: environmentOf(), access: { ...access, contract: notesArtifact } })).toThrow('raise its pin')
		expect(() => validate({ environment: environmentOf({ namespace: namespaceOf({ location: 'westeurope' }) }), access })).toThrow('another location')
	})

	test("a procedure that needs a live session is refused before Control publishes it while the namespace's proxy is of an older source", () => {
		const provider = new Fake().provider()
		const validate = (input: { environment: ProviderEnvironment; access: ProviderApprovedAccess }) => provider.validateAccess?.(input)
		const [first, ...rest] = contract.endpoints
		if (first === undefined) throw new Error('the fixture declares no endpoint')
		const live: ProviderApprovedAccess = { ...access, contract: { ...contract, endpoints: [{ ...first, session: 'live' }, ...rest] } }
		const pinned = (proxyCommitSha: string) => namespaceOf({ proxyRepository: 'contember/fabrika-platform', proxyCommitSha })
		const [current, older] = [pinned('d'.repeat(40)), pinned('e'.repeat(40))]
		expect(() => validate({ environment: environmentOf(), access: live })).not.toThrow()
		expect(() => validate({ environment: environmentOf({ namespace: current }), access: live })).not.toThrow()
		expect(() => validate({ environment: environmentOf({ namespace: older }), access })).not.toThrow()
		expect(() => validate({ environment: environmentOf({ namespace: older }), access: live })).toThrow('--proxy-source=current')
	})

	test('a source resolves through the repository the app names, and a different commit than recorded is refused', async () => {
		const fake = new Fake()
		const provider = fake.provider()
		const input = { runId: RUN, app: deployInput().app, environment: environmentOf(), signal: new AbortController().signal }
		expect(await provider.resolveSource?.(input)).toEqual({ commitSha: COMMIT })
		fake.resolved = 'd'.repeat(40)
		expect(await refusalOf(async () => provider.resolveSource?.({ ...input, expectedCommitSha: COMMIT }))).toContain('another commit')
	})

	test("a cancel of an unsubmitted run cancels its registry run in the environment's own registry", async () => {
		const fake = new Fake()
		const outcome = await fake.provider().cancel?.({
			runId: RUN,
			environment: environmentOf(),
			externalId: '019b0d2e-7c4a-7f3e-9a61-5d2c8e4b1f07',
			providerState: { buildToken: '019b0d2e-7c4a-7f3e-9a61-5d2c8e4b1f07', runId: 'cf1' },
			startedAtMs: Date.now(),
			signal: new AbortController().signal,
		})
		expect(outcome?.state).toBe('settled')
		expect(fake.calls).toEqual(['cancelRun cf1'])
		expect(fake.targets).toEqual([target, target])
	})

	const TOKEN = '019b0d2e-7c4a-7f3e-9a61-5d2c8e4b1f07'
	const submitted = { buildToken: TOKEN, runId: 'cf1', appUpdateRequested: true }
	const later = (providerState: JsonValue) => ({
		runId: RUN,
		environment: environmentOf(),
		externalId: TOKEN,
		providerState,
		startedAtMs: Date.now(),
		signal: new AbortController().signal,
	})

	test('a cancel of a submitted run stops nothing: the registry run has ended, and a revision is never cancelled', async () => {
		const fake = new Fake()
		await fake.provider().cancel?.(later(submitted))
		expect(fake.calls.filter((call) => call.startsWith('cancelRun'))).toEqual([])
		expect(fake.calls.filter((call) => call.startsWith('put') || call.startsWith('startJob'))).toEqual([])
	})

	test("a reconcile of a submitted run reads the run's own revision and settles by it, making nothing", async () => {
		const fake = new Fake()
		const outcome = await fake.provider().reconcile?.(later(submitted))
		expect(outcome).toMatchObject({ state: 'succeeded' })
		expect(fake.calls).toEqual(['getRevision e5-notes-prod'])
		expect(fake.targets).toEqual([target, target])
	})

	test('an application id and environment name too long for a container app are refused at registration and at approval', () => {
		const provider = new Fake().provider()
		const long = environmentOf({ appId: 'a'.repeat(20), env: 'b'.repeat(12) })
		const app = { ...deployInput().app, id: long.appId }
		expect(() => provider.normalizeRegistration?.({ app, environment: long })).toThrow('too long for a container app name')
		expect(() => provider.validateAccess?.({ environment: long, access })).toThrow('too long for a container app name')
	})

	test("the provider carries the namespace capability over the installation's network", () => {
		const provider = new Fake().provider()
		const plan = provider.namespaces?.operator?.plan({ id: 'shared', env: 'prod', preset: 'cheap', options: { subnetPrefix: '10.20.1.0/27' } })
		// The console lists the marked facts for the operator to delete, so what the namespaces share is not among them.
		expect(plan?.presentation.facts.filter((fact) => fact.resource === true)).toEqual([
			{ label: 'Proxy app', value: 'p6-shared-prod', resource: true },
			{ label: 'Managed environment', value: 'n6-shared-prod', resource: true },
			{ label: 'Subnet', value: 'fabrika/n6-shared-prod', resource: true },
			{ label: 'Proxy identity', value: 'fabrika-proxy-6-shared-prod', resource: true },
		])
		expect(plan?.presentation.facts).toContainEqual({ label: 'Logs', value: 'fabrika-applications' })
		// The namespace it plans is one a deploy accepts as the environment's placement.
		if (plan === undefined) throw new Error('the provider plans no namespace')
		expect(checkAzureNamespaceTarget(plan.namespace, target)).toMatchObject({ managedEnvironment: 'n6-shared-prod' })
	})

	test("what the app's request would be refused for is refused before anything is built", async () => {
		// A variable `PORT`, an empty secret, a variable's name Azure does not take.
		const cases: readonly Partial<ProviderDeployInput>[] = [{ vars: { PORT: '8080' } }, { secrets: { API_TOKEN: '' } }, { vars: { 'not a name': 'x' } }]
		for (const change of cases) {
			const fake = new Fake()
			const outcome = await fake.provider().deploy(deployInput(change))
			expect(outcome.state).toBe('failed')
			expect(fake.calls).toEqual([])
		}
	})

	test('the app values split managed credentials from public ones, skip a removed one and carry the approved digest', () => {
		expect(azureAppValues(deployInput(), access.contractDigest)).toEqual({
			plain: { GREETING: 'hello', FABRIKA_APP_ID: 'notes', FABRIKA_CONTRACT_DIGEST: access.contractDigest },
			secret: { API_TOKEN: 'token-value', FABRIKA_IAM_RPC_KEY: 'rpc-key' },
		})
		expect(() => azureAppValues(deployInput({ vars: { FABRIKA_CONTRACT_DIGEST: access.contractDigest } }), access.contractDigest)).toThrow(
			'a variable the platform manages',
		)
	})

	test('a repository URL is read in its one GitHub form', () => {
		expect(azureSourceRepository('https://github.com/Example/Notes.git')).toEqual({ owner: 'example', name: 'notes' })
		expect(azureSourceRepository('github.com/example/notes')).toEqual({ owner: 'example', name: 'notes' })
		for (const url of ['http://github.com/example/notes', 'https://token@github.com/example/notes', 'https://github.com/example/notes/tree/main']) {
			expect(() => azureSourceRepository(url)).toThrow('HTTPS GitHub repository URL')
		}
	})
})
