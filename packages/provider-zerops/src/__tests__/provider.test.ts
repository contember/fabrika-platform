import { type AppSchema, contractDigest, parseManagedEnvironment, workloadKeyVariable } from '@fabrika/auth-core'
import type { JsonValue, ProviderApprovedAccess } from '@fabrika/provider-contract'
import { ProviderInvocationAbort } from '@fabrika/provider-contract'
import { contractProxyTable } from '@fabrika/proxy-core/manifest'
import { beforeEach, describe, expect, setSystemTime, test } from 'bun:test'
import { schemaFromContract } from '../../../app/src/contract/platform'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import {
	createZeropsApi,
	type FetchLike,
	type ZeropsApi,
	ZeropsApiError,
	type ZeropsAppVersion,
	type ZeropsBackupFile,
	type ZeropsBackupStart,
	type ZeropsImportedService,
	type ZeropsLogAccess,
	type ZeropsProcess,
	type ZeropsService,
	type ZeropsServiceAutoscaling,
	type ZeropsServiceEnv,
} from '../api'
import { withoutSensitiveContent } from '../api/service-env-response'
import { useSharedPostgres } from '../authoring'
import type { ZeropsClock, ZeropsCollaborators } from '../collaborators'
import { assertZeropsInvariants, compileImportYaml, compileProvisioningYaml } from '../compile'
import { parseZeropsCheckpoint } from '../control'
import { FABRIKA_CHECK_VERSION, PLATFORM_TYPESCRIPT_VERSION, ZEROPS_SCAN_MIN_RAM_GB, ZEROPS_START_MIN_RAM_GB } from '../execution'
import type { ExposureAlert } from '../exposure'
import { compileFabrikaManifest, createZeropsArtifactSourceDescriptor } from '../manifest'
import { ownedBootstrapFingerprint, renderOwnedBootImportYaml } from '../owned-bootstrap'
import {
	createZeropsDeployer,
	storeTaggedBackup,
	ZEROPS_BACKUP_LIST_TIMEOUT_MS,
	ZEROPS_BACKUP_REQUEST_TIMEOUT_MS,
	ZEROPS_BACKUP_WAIT_MS,
	zeropsBackupTag,
	type ZeropsDeployResult,
	type ZeropsDeployRun,
} from '../provider'
import { ZEROPS_VERSION_DEADLINE_MS } from '../run-attempt'
import type { ZeropsServiceType } from '../schema.generated'
import type { ZeropsSourceArchive } from '../source/port'
import type { ZeropsAppConfig, ZeropsOwnedRuntime, ZeropsRuntimeTarget, ZeropsServiceSpec } from '../types'
import { approvedContract } from './fixtures/access'
import { SOURCE_DESCRIPTOR } from './fixtures/descriptor'
import { OWNED_CONTRACT, OWNED_RUNTIME } from './fixtures/owned'

/** A clock that moves only when the fake sleeps or a fake request takes time; a timeout aborts once it is passed. */
class FakeClock implements ZeropsClock {
	nowMs = Date.parse('2026-11-17T10:00:00.000Z')
	private readonly timers: Array<{ readonly at: number; readonly controller: AbortController }> = []
	now(): number {
		return this.nowMs
	}
	timeout(ms: number): AbortSignal {
		const controller = new AbortController()
		this.timers.push({ at: this.nowMs + ms, controller })
		this.advance(0)
		return controller.signal
	}
	advance(ms: number): void {
		this.nowMs += ms
		for (const timer of this.timers) {
			if (timer.at <= this.nowMs && !timer.controller.signal.aborted) timer.controller.abort(new DOMException('timed out', 'TimeoutError'))
		}
	}
}

interface Recorded {
	clock: FakeClock
	calls: string[]
	imports: Array<{ projectId: string; yaml: string }>
	triggers: Array<{ serviceId: string; buildFromGit?: string; zeropsSetup?: string }>
	externalIds: string[]
	logs: string[]
	sleeps: number[]
	externalStates: Array<JsonValue | undefined>
	checkpoints: JsonValue[]
	creates: Array<{ serviceId: string; name?: string }>
	builds: Array<{ appVersionId: string; zeropsYaml: string; zeropsYamlSetup?: string }>
	uploads: Array<{ uploadUrl: string; commitSha: string; descriptorSha256: string; archive: ZeropsSourceArchive }>
	timeline: string[]
	envWrites: Array<{ key: string; value: string; sensitive: boolean }>
	envDeletes: string[]
	alerts: ExposureAlert[]
	/** Each custom autoscaling the deploy sent to the deploy service. */
	autoscaling: ZeropsServiceAutoscaling[]
	/** Each custom autoscaling the deploy sent to the database `db`. */
	databaseAutoscaling: ZeropsServiceAutoscaling[]
	/** Each backup the deploy requested. */
	backups: Array<{ serviceId: string; tags: string[] }>
	/** Each read of a build log, by its coordinates. */
	logReads: Array<{ serviceId: string; appVersionId?: string; since?: string }>
}

const fresh = (): Recorded => ({
	clock: new FakeClock(),
	calls: [],
	imports: [],
	triggers: [],
	externalIds: [],
	logs: [],
	sleeps: [],
	externalStates: [],
	checkpoints: [],
	creates: [],
	builds: [],
	uploads: [],
	timeline: [],
	envWrites: [],
	envDeletes: [],
	alerts: [],
	autoscaling: [],
	databaseAutoscaling: [],
	backups: [],
	logReads: [],
})

const UPLOAD_URL = 'https://proxy.app-prg1.zerops.io/api/rest/object-storage/upload?signature=test'

/** A variable as the platform stores it: the value of a sensitive one is kept, and `/env` withholds it. */
interface StoredServiceEnv {
	id: string
	key: string
	content: string
	type?: string
	sensitive: boolean
}

interface Overrides {
	uploadUrl?: string
	statuses?: Array<ZeropsAppVersion['status']>
	processStatuses?: Array<ZeropsProcess['status']>
	triggerVersionId?: string
	latestVersion?: ZeropsAppVersion | null
	buildError?: Error
	deleteError?: Error
	uploadError?: Error
	versionErrors?: number
	importProcesses?: { id: string; status: ZeropsProcess['status'] }[]
	pipelineStart?: string
	/** The deploy service's variables; writes and deletes land in this array, so a second run can share it. */
	serviceEnv?: StoredServiceEnv[]
	/** A write of this key fails, the way issue #3's oversized value answered 500. */
	envWriteFailure?: string
	/** The deletion of this record id fails. */
	envDeleteFailure?: string
	/** Awaited by every variable write before it lands, so a test can hold writes in flight. */
	envWriteGate?: (key: string) => Promise<void>
	/** What `findService` answers per hostname; every service reads `subdomainAccess: false` by default. */
	services?: Record<string, Partial<ZeropsService> | null>
	/** The services the import reports, replacing the default one for `api`. */
	importedServices?: ZeropsImportedService[]
	alertError?: Error
	/** Wire the REAL log reader to a canned window, so the relay's version scoping is exercised end to end. */
	logFetch?: FetchLike
	/** The build log lines the fake log reader answers. */
	buildLog?: readonly string[]
	/** The deploy service's custom minimum RAM in GB, null for the platform's 0.125 GB; by default what its start needs. */
	minRam?: number | null
	/** Its custom maximum RAM in GB; by default the platform's 48 GB. */
	maxRam?: number
	/** The autoscaling change fails with this error. */
	autoscalingError?: Error
	/** The deploy service reports no autoscaling. */
	noAutoscaling?: true
	/** The change is accepted and does not apply. */
	autoscalingIgnored?: true
	/** The deploy service's maximum container count; 4 by default, null when it reads none. */
	maxContainers?: number | null
	/** The minimum RAM in GB of the database `db`; by default 1 GB, enough for 4 containers. */
	databaseMinRam?: number
	/** Its maximum RAM in GB; by default the platform's 48 GB. */
	databaseMaxRam?: number
	/** Its autoscaling profile; `oltp-hobby` by default. */
	databaseProfile?: string
	/** What a backup request answers, or the error it throws; a finished backup by default, as verified live. */
	backupStart?: ZeropsBackupStart | Error
	/** The list of backups that first shows the requested one, counting from 1; 1 by default, null for never. */
	backupListedAt?: number | null
	/** How many lists of backups fail before one answers. */
	backupListErrors?: number
	/** A service under the boot hostname an earlier deploy left, as `BOOT_LEFTOVER_ID`; none by default. */
	bootLeftover?: Partial<ZeropsService>
	/** Called on each sleep of the deploy, so a test can move the time the step reads. */
	onSleep?: (ms: number) => void
	/** The variables of the leftover; none by default. */
	bootLeftoverEnv?: ZeropsServiceEnv[]
	/** The import of the boot service fails with this error, after the platform created the service anyway. */
	bootImportError?: Error
	/** What the bootstrap's version reads, poll after poll; `ACTIVE` by default. */
	bootStatuses?: Array<ZeropsAppVersion['status']>
	/** Called on each read of the bootstrap's version, so a test can cancel or lose the lease while it runs. */
	onBootVersionRead?: () => void
	/** The deletion of the boot service fails with this error. */
	bootDeleteError?: Error
}

/** The id of the database `db` in the fake platform; the deploy service is `service-1`. */
const DATABASE_SERVICE_ID = 'service-db'

/** The bootstrap's throwaway service, and the version built on it. */
const BOOT_SERVICE_ID = 'service-boot'
const BOOT_LEFTOVER_ID = 'service-boot-leftover'
const BOOT_VERSION_ID = 'boot-version-1'
const BOOT_PROCESSES: ReadonlySet<string> = new Set(['process-boot-import', 'process-boot-build', 'process-boot-delete'])

const AUTOSCALING_PROCESS = 'process-autoscaling'

/** A service's autoscaling with only its RAM bounds and its container range set; every other field inherits. */
const autoscalingWith = (minRam: number | null, maxRam: number | null, maxContainers: number | null = 4): ZeropsServiceAutoscaling => ({
	vertical: {
		cpuMode: null,
		minResource: { cpuCoreCount: null, memoryGBytes: minRam, diskGBytes: null },
		maxResource: { cpuCoreCount: null, memoryGBytes: maxRam, diskGBytes: null },
		minFreeResource: { cpuCoreCount: null, cpuCorePercent: null, memoryGBytes: null, memoryPercent: null },
		startCpuCoreCount: null,
		swapEnabled: null,
	},
	horizontal: { minContainerCount: 1, maxContainerCount: maxContainers },
})

const LOG_ACCESS: ZeropsLogAccess = {
	url: 'https://logs.test/all',
	urlPlain: 'https://logs.test/plain',
	urlInfo: 'https://logs.test/info',
	urlUi: 'https://logs.test/ui',
	accessToken: 'log-token',
	expiration: '2099-01-01T00:00:00Z',
}

const makeApi = (recorded: Recorded, overrides: Overrides = {}): ZeropsApi => {
	let poll = 0
	let processPoll = 0
	let versionErrors = overrides.versionErrors ?? 0
	const deleted = new Set<string>()
	const records = overrides.serviceEnv ?? []
	let customMinRam = overrides.minRam === undefined ? ZEROPS_START_MIN_RAM_GB : overrides.minRam
	let databaseMinRam = overrides.databaseMinRam ?? 1
	let maxContainers = overrides.maxContainers === undefined ? 4 : overrides.maxContainers
	let backupLists = 0
	let backupListErrors = overrides.backupListErrors ?? 0
	let bootService: Partial<ZeropsService> & { id: string } | null = overrides.bootLeftover === undefined
		? null
		: { ...overrides.bootLeftover, id: BOOT_LEFTOVER_ID }
	let bootPoll = 0
	const database = (): ZeropsService => ({
		id: DATABASE_SERVICE_ID,
		name: 'db',
		subdomainAccess: false,
		autoscalingProfileId: overrides.databaseProfile ?? 'oltp-hobby',
		customAutoscaling: autoscalingWith(databaseMinRam, overrides.databaseMaxRam ?? null, null),
		currentAutoscaling: autoscalingWith(databaseMinRam, overrides.databaseMaxRam ?? 48, null),
	})
	return {
		importServices: async ({ projectId, yaml }) => {
			recorded.calls.push('importServices')
			recorded.imports.push({ projectId, yaml })
			const boot = /hostname: ([a-z0-9]+boot)\n/.exec(yaml)?.[1]
			if (boot !== undefined) {
				recorded.timeline.push('boot-import')
				bootService = { id: BOOT_SERVICE_ID, base: 'alpine/bun@1.3' }
				if (overrides.bootImportError !== undefined) throw overrides.bootImportError
				return { projectId, services: [{ id: BOOT_SERVICE_ID, name: boot, processes: [{ id: 'process-boot-import', status: 'PENDING' }] }] }
			}
			return { projectId, services: overrides.importedServices ?? [{ id: 'service-1', name: 'api', processes: overrides.importProcesses ?? [] }] }
		},
		importProject: async ({ clientId }) => ({ projectId: clientId, services: [] }),
		triggerPipeline: async ({ serviceId, buildFromGit, zeropsSetup }) => {
			recorded.calls.push('triggerPipeline')
			recorded.triggers.push({ serviceId, buildFromGit, zeropsSetup })
			return overrides.triggerVersionId === undefined ? null : { id: 'process-1', appVersionId: overrides.triggerVersionId }
		},
		createAppVersion: async ({ serviceId, name }) => {
			recorded.calls.push(`createAppVersion:${serviceId}`)
			recorded.timeline.push(serviceId === BOOT_SERVICE_ID ? 'boot-create' : 'create')
			recorded.creates.push({ serviceId, ...(name === undefined ? {} : { name }) })
			if (serviceId === BOOT_SERVICE_ID) return { id: BOOT_VERSION_ID, uploadUrl: overrides.uploadUrl ?? UPLOAD_URL }
			return { id: overrides.triggerVersionId ?? 'version-1', uploadUrl: overrides.uploadUrl ?? UPLOAD_URL }
		},
		buildAndDeployAppVersion: async ({ appVersionId, zeropsYaml, zeropsYamlSetup }) => {
			recorded.calls.push(`buildAndDeployAppVersion:${appVersionId}`)
			recorded.timeline.push(appVersionId === BOOT_VERSION_ID ? 'boot-build-call' : 'build-call')
			recorded.builds.push({ appVersionId, zeropsYaml, ...(zeropsYamlSetup === undefined ? {} : { zeropsYamlSetup }) })
			if (overrides.buildError !== undefined) throw overrides.buildError
			return { id: appVersionId === BOOT_VERSION_ID ? 'process-boot-build' : 'process-1', appVersionId }
		},
		deleteAppVersion: async ({ appVersionId }) => {
			recorded.calls.push(`deleteAppVersion:${appVersionId}`)
			if (overrides.deleteError !== undefined) throw overrides.deleteError
			deleted.add(appVersionId)
		},
		getAppVersion: async ({ appVersionId }) => {
			if (appVersionId === BOOT_VERSION_ID) {
				recorded.calls.push(`getAppVersion:${appVersionId}`)
				overrides.onBootVersionRead?.()
				const statuses = overrides.bootStatuses ?? ['ACTIVE']
				const status = statuses[Math.min(bootPoll, statuses.length - 1)]
				bootPoll++
				return { id: appVersionId, serviceStackId: BOOT_SERVICE_ID, status }
			}
			recorded.calls.push('getAppVersion')
			if (deleted.has(appVersionId)) throw new ZeropsApiError('absent', 400, 'appVersionNotFound')
			if (versionErrors > 0) {
				versionErrors--
				throw new Error('status observation unavailable')
			}
			const statuses = overrides.statuses ?? ['ACTIVE']
			const status = statuses[Math.min(poll, statuses.length - 1)]
			poll++
			return { id: appVersionId, status, ...(overrides.pipelineStart === undefined ? {} : { build: { pipelineStart: overrides.pipelineStart } }) }
		},
		latestAppVersion: async () => overrides.latestVersion ?? { id: 'version-1', sequence: 1 },
		cancelBuild: async ({ appVersionId }) => {
			recorded.calls.push(appVersionId === BOOT_VERSION_ID ? `cancelBuild:${appVersionId}` : 'cancelBuild')
		},
		getProcess: async ({ processId }) => {
			if (processId === AUTOSCALING_PROCESS) return { id: processId, status: 'FINISHED' }
			if (BOOT_PROCESSES.has(processId)) {
				recorded.calls.push(`getProcess:${processId}`)
				return { id: processId, status: 'FINISHED' }
			}
			recorded.calls.push('getProcess')
			const statuses = overrides.processStatuses ?? ['FINISHED']
			const status = statuses[Math.min(processPoll, statuses.length - 1)]
			processPoll++
			return { id: processId, status }
		},
		getUserInfo: async () => {
			throw new Error('the deploy driver must not read the token identity')
		},
		createIntegrationToken: async () => {
			throw new Error('the deploy driver must not mint a Zerops token')
		},
		enableSubdomainAccess: async () => {
			recorded.calls.push('enableSubdomainAccess')
		},
		configureAutoscaling: () => Promise.reject(new Error('the deploy driver must not change a profile')),
		getBackupConfig: () => Promise.reject(new Error('the deploy driver must not read a backup schedule')),
		configureBackup: () => Promise.reject(new Error('the deploy driver must not change a backup schedule')),
		createBackup: async ({ serviceId, tags }) => {
			recorded.calls.push(`createBackup:${serviceId}`)
			recorded.timeline.push('backup')
			recorded.backups.push({ serviceId, tags })
			if (overrides.backupStart instanceof Error) throw overrides.backupStart
			return overrides.backupStart ?? { success: true, async: false }
		},
		listBackups: async () => {
			recorded.calls.push('listBackups')
			if (backupListErrors > 0) {
				backupListErrors--
				throw new Error('backup list unavailable')
			}
			backupLists++
			const listedAt = overrides.backupListedAt === undefined ? 1 : overrides.backupListedAt
			const daily = { name: '2026-11-17 00:00:06', tags: ['daily'] }
			const requested = recorded.backups.at(-1)
			if (listedAt === null || backupLists < listedAt || requested === undefined) return [daily]
			recorded.timeline.push('backup-listed')
			return [daily, { name: '2026-11-17 10:17:07', tags: requested.tags }]
		},
		createBackupDownloadUrl: () => Promise.reject(new Error('a deploy downloads no backup')),
		startService: () => Promise.reject(new Error('the deploy driver never starts a service')),
		stopService: () => Promise.reject(new Error('the deploy driver never stops a service')),
		configureCustomAutoscaling: async ({ serviceId, autoscaling }) => {
			if (serviceId === DATABASE_SERVICE_ID) {
				recorded.calls.push('configureCustomAutoscaling:db')
				recorded.databaseAutoscaling.push(autoscaling)
				databaseMinRam = autoscaling.vertical.minResource.memoryGBytes ?? databaseMinRam
				return { id: AUTOSCALING_PROCESS }
			}
			recorded.calls.push('configureCustomAutoscaling')
			if (overrides.autoscalingError !== undefined) throw overrides.autoscalingError
			recorded.autoscaling.push(autoscaling)
			if (overrides.autoscalingIgnored !== true) {
				customMinRam = autoscaling.vertical.minResource.memoryGBytes
				maxContainers = autoscaling.horizontal.maxContainerCount
			}
			return { id: AUTOSCALING_PROCESS }
		},
		getService: async ({ serviceId }) =>
			serviceId === DATABASE_SERVICE_ID ? database() : {
				id: serviceId,
				name: 'api',
				...(overrides.noAutoscaling === true ? {} : {
					customAutoscaling: autoscalingWith(customMinRam, overrides.maxRam ?? null, maxContainers),
					currentAutoscaling: autoscalingWith(customMinRam ?? 0.125, overrides.maxRam ?? 48, maxContainers),
				}),
			},
		findService: async ({ hostname }) => {
			recorded.calls.push(`findService:${hostname}`)
			if (hostname.endsWith('boot')) return bootService === null ? null : { name: hostname, ...bootService }
			const answer = overrides.services?.[hostname]
			if (answer === null) return null
			return hostname === 'db' || hostname === 'postgres'
				? { ...database(), name: hostname, ...answer }
				: { id: 'service-1', name: hostname, subdomainAccess: false, ...answer }
		},
		deleteService: async ({ serviceId }) => {
			recorded.calls.push(`deleteService:${serviceId}`)
			if (serviceId !== BOOT_SERVICE_ID && serviceId !== BOOT_LEFTOVER_ID) throw new Error('the deploy driver deletes no service but the bootstrap one')
			if (overrides.bootDeleteError !== undefined) throw overrides.bootDeleteError
			recorded.timeline.push('boot-delete')
			if (bootService?.id !== serviceId) return null
			bootService = null
			return { id: 'process-boot-delete', status: 'PENDING' }
		},
		getProject: async ({ projectId }) => ({ id: projectId, name: 'project' }),
		listProjects: async () => [],
		findProjects: async () => [],
		listProjectServices: async () => [],
		listServiceEnv: async ({ serviceId }) => {
			if (serviceId === BOOT_LEFTOVER_ID) {
				recorded.calls.push(`listServiceEnv:${serviceId}`)
				return overrides.bootLeftoverEnv ?? []
			}
			recorded.calls.push('listServiceEnv')
			return records.map(withoutSensitiveContent)
		},
		// Create-only, as the platform answers a duplicate; only an owned database's login passwords are written this way.
		createServiceEnv: async ({ key, value, sensitive }) => {
			if (!key.startsWith('FABRIKA_DATABASE_')) throw new Error('the deploy driver writes service variables only through putServiceEnv')
			recorded.calls.push(`createServiceEnv:${key}`)
			if (records.some((record) => record.key === key)) throw new ZeropsApiError('zerops: create-only service env failed (400)', 400, '')
			recorded.envWrites.push({ key, value, sensitive })
			records.push({ id: `env-${key}`, key, content: value, sensitive })
		},
		putServiceEnv: async ({ key, value, sensitive }) => {
			recorded.calls.push(`putServiceEnv:${key}`)
			recorded.timeline.push(`put:${key}`)
			await overrides.envWriteGate?.(key)
			if (key === overrides.envWriteFailure) throw new ZeropsApiError('zerops: create service env failed (500)', 500, '')
			recorded.envWrites.push({ key, value, sensitive })
			const index = records.findIndex((record) => record.key === key)
			records.splice(index === -1 ? records.length : index, index === -1 ? 0 : 1, { id: `env-${key}`, key, content: value, sensitive })
		},
		deleteServiceEnv: async ({ envId }) => {
			recorded.calls.push(`deleteServiceEnv:${envId}`)
			recorded.timeline.push(`delete:${envId}`)
			if (envId === overrides.envDeleteFailure) throw new ZeropsApiError('zerops: delete service env failed (500)', 500, '')
			recorded.envDeletes.push(envId)
			const index = records.findIndex((record) => record.id === envId)
			if (index !== -1) records.splice(index, 1)
		},
		getProjectEnv: async ({ projectEnvId }) => ({ id: projectEnvId, key: 'KEY', sensitive: false, content: 'value' }),
		getLogAccess: async () => LOG_ACCESS,
		readBuildLog: overrides.logFetch === undefined
			? async ({ serviceId, appVersionId, since }) => {
				recorded.logReads.push({ serviceId, ...(appVersionId === undefined ? {} : { appVersionId }), ...(since === undefined ? {} : { since }) })
				return (overrides.buildLog ?? ['building']).map((message) => ({ message }))
			}
			: createZeropsApi({ token: 'unused', baseUrl: 'https://zerops.test', fetchImpl: overrides.logFetch }).readBuildLog,
	}
}

const makeCollaborators = (recorded: Recorded, overrides: Overrides = {}): ZeropsCollaborators => ({
	api: makeApi(recorded, overrides),
	source: {
		resolve: async (input) => ({
			commitSha: input.expectedCommitSha ?? input.requestedRef,
			descriptorSha256: input.descriptorSha256,
		}),
		upload: async (input) => {
			recorded.calls.push('sourceUpload')
			recorded.timeline.push('upload')
			if (overrides.uploadError !== undefined) throw overrides.uploadError
			recorded.uploads.push({
				uploadUrl: input.uploadUrl,
				commitSha: input.commitSha,
				descriptorSha256: input.descriptorSha256,
				archive: input.archive,
			})
			return { commitSha: input.commitSha, descriptorSha256: input.descriptorSha256, entryCount: 1, expandedBytes: 1 }
		},
	},
	alertExposure: async ({ alert }) => {
		recorded.calls.push('alertExposure')
		recorded.alerts.push(alert)
		if (overrides.alertError !== undefined) throw overrides.alertError
	},
	sleep: async (ms) => {
		recorded.sleeps.push(ms)
		recorded.clock.advance(ms)
		overrides.onSleep?.(ms)
	},
	clock: recorded.clock,
})

const SCHEMA: AppSchema = { scopes: [], actions: [], roles: {} }
const API: ZeropsServiceSpec = { hostname: 'api', type: 'alpine/bun@1.3' }
const DB: ZeropsServiceSpec = { hostname: 'db', type: 'postgresql:single@18', priority: 10 }

const app = (services: ZeropsServiceSpec[] = [API]): ZeropsAppConfig => ({
	id: 'demo',
	schema: SCHEMA,
	pipeline: { secrets: ['TOKEN'], vars: ['IMAGE'] },
	target: {
		platform: 'zerops',
		services: () => services.map((service) => service.hostname === 'api' ? { ...service, nginxConfig: process.env['IMAGE'] } : service),
		deployService: 'api',
		zeropsSetup: 'api',
	},
})

const target = (overrides: Partial<ZeropsRuntimeTarget> = {}): ZeropsRuntimeTarget => ({
	projectId: 'project-1',
	serviceId: 'service-1',
	accessToken: 'zt-secret',
	source: {
		runId: 'run-1',
		repository: { owner: 'acme', name: 'demo' },
		commitSha: '0123456789abcdef0123456789abcdef01234567',
	},
	...overrides,
})

type ZeropsDeployer = ReturnType<typeof createZeropsDeployer>

/** Every managed value removed, but the proxy secret a contract application is never deployed without. */
const MANAGED_DEFAULTS: Readonly<Record<string, string | null>> = {
	FABRIKA_RELEASE: null,
	FABRIKA_OPERATIONS_DSN: null,
	FABRIKA_IAM_ISSUER: null,
	FABRIKA_IAM_APP_ID: null,
	FABRIKA_APP_ID: null,
	FABRIKA_ENVIRONMENT: null,
	FABRIKA_SERVICE_KEY: null,
	FABRIKA_PROXY_SECRET: 'private-proxy-secret',
	FABRIKA_IAM_RPC_URL: null,
	FABRIKA_IAM_RPC_KEY: null,
	FABRIKA_APP_ORIGIN: null,
	FABRIKA_TOKEN_KEYS: null,
}

const checkpointLabel = (state: JsonValue): string => {
	const parsed = parseZeropsCheckpoint(state)
	return parsed === null ? 'invalid' : `triggered=${String(parsed.triggered)}`
}

const deployRun = (
	recorded: Recorded,
	targetValue: ZeropsRuntimeTarget = target(),
	dryRun = false,
	signal: AbortSignal = new AbortController().signal,
): ZeropsDeployRun => ({
	appId: 'demo',
	env: 'prod',
	access: approvedContract(),
	secrets: {},
	vars: { IMAGE: 'registry.test/demo:v2' },
	managedEnvironment: parseManagedEnvironment(MANAGED_DEFAULTS),
	dryRun,
	signal,
	events: {
		log: (line) => {
			recorded.logs.push(line)
		},
		externalId: async (id, state) => {
			recorded.externalIds.push(id)
			recorded.externalStates.push(state)
			recorded.timeline.push('external-id')
		},
		checkpoint: async (state) => {
			recorded.checkpoints.push(state)
			recorded.timeline.push(`checkpoint:${checkpointLabel(state)}`)
		},
		boundary: async () => {},
	},
	target: targetValue,
	artifact: compileFabrikaManifest(app([DB, API]), 'prod', SOURCE_DESCRIPTOR),
})

/** Run the whole deploy and surface the first failed step as a rejection. */
const execute = async (run: ZeropsDeployRun, deployer: ZeropsDeployer): Promise<void> => {
	const result = await deployer(run)
	const failed = result.steps.find((step) => step.status === 'failed')
	if (failed !== undefined) throw new Error(failed.error)
}

/** Run the whole deploy, cancelling it as `stepId` starts, so the steps before it are observed alone. */
const deployUntil = (deployer: ZeropsDeployer, run: ZeropsDeployRun, stepId: string): Promise<ZeropsDeployResult> => {
	const controller = new AbortController()
	return deployer({
		...run,
		signal: controller.signal,
		events: {
			...run.events,
			log: (line) => {
				if (line === `→ ${stepId}`) controller.abort()
				run.events.log(line)
			},
		},
	})
}

const stepError = (result: ZeropsDeployResult, id: string): string | undefined => result.steps.find((step) => step.id === id)?.error

/** A step abandoned on cancellation keeps running until it notices; let it finish before asserting its effects. */
const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

const RELEASE = 'fabrika/demo/prod/default/0123456789abcdef0123456789abcdef01234567'

let recorded: Recorded
beforeEach(() => {
	recorded = fresh()
})

describe('Zerops provider', () => {
	test('owns a distinct plan and runs it in order, recording the version before upload and the trigger before the build', async () => {
		const controller = new AbortController()
		const provider = createZeropsDeployer(() =>
			makeCollaborators(recorded, { statuses: ['BUILDING', 'ACTIVE'], processStatuses: ['RUNNING', 'FINISHED'], triggerVersionId: 'version-1' })
		)
		const result = await provider(deployRun(recorded, target(), false, controller.signal))
		expect(result.status).toBe('succeeded')
		expect(result.steps.map((step) => step.id)).toEqual([
			'apply-import',
			'verify-exposure',
			'write-service-env',
			'raise-start-memory',
			'size-database',
			'reserve-version',
			'upload-source',
			'trigger-build',
			'await-version',
		])
		expect(recorded.calls).toEqual([
			'importServices',
			'findService:db',
			'findService:api',
			'listServiceEnv',
			'putServiceEnv:FABRIKA_PROXY_SECRET',
			'findService:db',
			'createAppVersion:service-1',
			'sourceUpload',
			'buildAndDeployAppVersion:version-1',
			'getProcess',
			'getAppVersion',
			'getProcess',
			'getAppVersion',
		])
		expect(recorded.externalIds).toEqual(['version-1'])
		expect(recorded.externalStates).toEqual([{ appVersionId: 'version-1', triggered: false }])
		expect(recorded.checkpoints).toEqual([{ appVersionId: 'version-1', triggered: true }])
		expect(recorded.timeline).toEqual(['put:FABRIKA_PROXY_SECRET', 'create', 'external-id', 'upload', 'checkpoint:triggered=true', 'build-call'])
		expect(recorded.creates).toEqual([{ serviceId: 'service-1', name: 'run-1' }])
		expect(recorded.uploads).toEqual([{
			uploadUrl: UPLOAD_URL,
			commitSha: '0123456789abcdef0123456789abcdef01234567',
			descriptorSha256: SOURCE_DESCRIPTOR.sha256,
			archive: { kind: 'application' },
		}])
		// The approved contract locks the descriptor down: the platform generates the run section.
		expect(recorded.builds.map(({ appVersionId, zeropsYamlSetup }) => ({ appVersionId, zeropsYamlSetup }))).toEqual([
			{ appVersionId: 'version-1', zeropsYamlSetup: 'api' },
		])
		expect(recorded.builds[0]?.zeropsYaml).toContain(`FABRIKA_CONTRACT_DIGEST: "${approvedContract().contractDigest}"`)
		expect(recorded.sleeps).toEqual([3000])
		expect(recorded.imports[0]?.yaml).toContain('registry.test/demo:v2')
		expect(recorded.triggers).toEqual([])
		const log = recorded.logs.join('\n')
		expect(log).toContain('reserved app-version version-1')
		expect(log).toContain('uploaded 0123456789abcdef0123456789abcdef01234567 to version-1')
		expect(log).toContain('triggered app-version version-1')
		expect(log).not.toContain('zt-secret')
		expect(log).not.toContain('px-secret')
		expect(log).not.toContain('signature=test')
	})

	test('writes FABRIKA_RELEASE only as a literal in the selected setup and the other keys only as service variables', async () => {
		const provider = createZeropsDeployer(() =>
			makeCollaborators(recorded, {
				serviceEnv: [
					{ id: 'env-dsn', key: 'FABRIKA_OPERATIONS_DSN', content: 'private-old-dsn', type: 'USER', sensitive: true },
					{ id: 'env-app', key: 'FABRIKA_APP_ID', content: 'demo', type: 'USER', sensitive: false },
					// An older release wrote every variable sensitive; the same value is unreadable, so it is rewritten readable.
					{ id: 'env-environment', key: 'FABRIKA_ENVIRONMENT', content: 'prod', type: 'USER', sensitive: true },
					// A credential is never compared: the same value is written again.
					{ id: 'env-service-key', key: 'FABRIKA_SERVICE_KEY', content: 'private-service-key', type: 'USER', sensitive: true },
					{ id: 'env-issuer', key: 'FABRIKA_IAM_ISSUER', content: 'https://old-issuer.test', type: 'USER', sensitive: true },
					// What `/env` reports for the previous version's descriptor variable; Zerops refuses to delete it.
					{ id: 'env-release', key: 'FABRIKA_RELEASE', content: 'release-previous', type: 'USER', sensitive: false },
					{ id: 'env-own', key: 'TOKEN', content: 'blurred', type: 'USER', sensitive: true },
				],
			})
		)
		await execute({
			...deployRun(recorded),
			managedEnvironment: parseManagedEnvironment({
				FABRIKA_RELEASE: RELEASE,
				FABRIKA_OPERATIONS_DSN: 'private-new-dsn',
				FABRIKA_IAM_ISSUER: null,
				FABRIKA_IAM_APP_ID: 'demo@prod',
				FABRIKA_APP_ID: 'demo',
				FABRIKA_ENVIRONMENT: 'prod',
				FABRIKA_SERVICE_KEY: 'private-service-key',
				FABRIKA_PROXY_SECRET: 'private-proxy-secret',
				FABRIKA_IAM_RPC_URL: 'https://iam.test',
				FABRIKA_IAM_RPC_KEY: 'px_private-membership-key',
				FABRIKA_APP_ORIGIN: 'https://demo.example',
				FABRIKA_TOKEN_KEYS: 'private-token-keys',
			}),
		}, provider)

		expect(recorded.envWrites).toEqual([
			{ key: 'FABRIKA_OPERATIONS_DSN', value: 'private-new-dsn', sensitive: true },
			{ key: 'FABRIKA_IAM_APP_ID', value: 'demo@prod', sensitive: false },
			{ key: 'FABRIKA_ENVIRONMENT', value: 'prod', sensitive: false },
			{ key: 'FABRIKA_SERVICE_KEY', value: 'private-service-key', sensitive: true },
			{ key: 'FABRIKA_PROXY_SECRET', value: 'private-proxy-secret', sensitive: true },
			{ key: 'FABRIKA_IAM_RPC_URL', value: 'https://iam.test', sensitive: false },
			{ key: 'FABRIKA_IAM_RPC_KEY', value: 'px_private-membership-key', sensitive: true },
			// The canonical origin is read back and compared; the token keys are a credential, written every deploy.
			{ key: 'FABRIKA_APP_ORIGIN', value: 'https://demo.example', sensitive: false },
			{ key: 'FABRIKA_TOKEN_KEYS', value: 'private-token-keys', sensitive: true },
		])
		expect(recorded.envDeletes).toEqual(['env-issuer'])
		// Every service-variable write settles before the build request (`userDataSyncRunning`).
		expect(recorded.timeline.indexOf('delete:env-issuer')).toBeLessThan(recorded.timeline.indexOf('build-call'))
		expect(recorded.builds[0]?.zeropsYaml).toContain(`FABRIKA_RELEASE: ${RELEASE}\n`)
		const yaml = recorded.builds[0]?.zeropsYaml ?? ''
		for (
			const key of [
				'FABRIKA_OPERATIONS_DSN',
				'FABRIKA_IAM_ISSUER',
				'FABRIKA_IAM_APP_ID',
				'FABRIKA_APP_ID',
				'FABRIKA_ENVIRONMENT',
				'FABRIKA_SERVICE_KEY',
				'FABRIKA_PROXY_SECRET',
				'FABRIKA_IAM_RPC_URL',
				'FABRIKA_IAM_RPC_KEY',
				'FABRIKA_APP_ORIGIN',
				'FABRIKA_TOKEN_KEYS',
			]
		) {
			// A service variable, never a literal of the descriptor (the generated scripts name the app id themselves).
			expect(yaml).not.toContain(`${key}:`)
		}
		expect(yaml).not.toContain('private-')
		const log = recorded.logs.join('\n')
		expect(log).toContain('FABRIKA_OPERATIONS_DSN: updated')
		expect(log).toContain('FABRIKA_APP_ID: unchanged')
		expect(log).toContain('FABRIKA_ENVIRONMENT: updated')
		expect(log).toContain('FABRIKA_SERVICE_KEY: updated')
		expect(log).toContain('FABRIKA_IAM_ISSUER: removed')
		expect(log).not.toContain('FABRIKA_RELEASE')
		expect(log).not.toContain('private-')
		expect(JSON.stringify([recorded.externalStates, recorded.checkpoints])).not.toContain('private-')
	})

	test('writes service variables a few at a time and lets every started write finish before the step ends', async () => {
		const jobs = Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`FABRIKA_JOB_J${index}_KEY`, `px_private-${index}`]))
		let inFlight = 0
		let most = 0
		const gate = async (): Promise<void> => {
			inFlight++
			most = Math.max(most, inFlight)
			await Bun.sleep(5)
			inFlight--
			recorded.timeline.push('written')
		}
		await execute(
			{ ...deployRun(recorded), managedEnvironment: parseManagedEnvironment({ ...MANAGED_DEFAULTS, FABRIKA_RELEASE: RELEASE, ...jobs }) },
			createZeropsDeployer(() => makeCollaborators(recorded, { envWriteGate: gate })),
		)
		expect(recorded.envWrites.map((write) => write.key)).toEqual(expect.arrayContaining(Object.keys(jobs)))
		expect(most).toBeGreaterThan(1)
		expect(most).toBeLessThanOrEqual(6)
		const created = recorded.timeline.indexOf('create')
		expect(recorded.timeline.lastIndexOf('written')).toBeLessThan(created)
		const lines = recorded.logs.filter((line) => line.includes('_KEY: updated'))
		expect(lines).toEqual(Object.keys(jobs).map((key) => `  ${key}: updated`))
	})

	test('a failed variable write starts no further write, waits for the ones in flight, and fails the step', async () => {
		const jobs = Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`FABRIKA_JOB_J${index}_KEY`, `px_private-${index}`]))
		let inFlight = 0
		const gate = async (): Promise<void> => {
			inFlight++
			await Bun.sleep(5)
			inFlight--
		}
		const result = await createZeropsDeployer(() => makeCollaborators(recorded, { envWriteGate: gate, envWriteFailure: 'FABRIKA_JOB_J0_KEY' }))({
			...deployRun(recorded),
			managedEnvironment: parseManagedEnvironment({ ...MANAGED_DEFAULTS, FABRIKA_RELEASE: RELEASE, ...jobs }),
		})
		expect(stepError(result, 'write-service-env')).toContain('500')
		expect(inFlight).toBe(0)
		expect(recorded.calls.filter((call) => call.startsWith('putServiceEnv:FABRIKA_JOB_')).length).toBeLessThan(Object.keys(jobs).length)
		expect(recorded.calls).not.toContain('createAppVersion:service-1')
	})

	test('writes each workload key as a service variable and removes the key of a workload that is gone', async () => {
		const provider = createZeropsDeployer(() =>
			makeCollaborators(recorded, {
				serviceEnv: [
					{ id: 'env-nightly', key: 'FABRIKA_JOB_NIGHTLY_KEY', content: 'px_private-old-nightly', type: 'USER', sensitive: true },
					{ id: 'env-github', key: 'FABRIKA_WEBHOOK_GITHUB_KEY', content: 'px_private-github', type: 'USER', sensitive: true },
					{ id: 'env-weekly', key: 'FABRIKA_JOB_WEEKLY_KEY', content: 'px_private-weekly', type: 'USER', sensitive: true },
				],
			})
		)
		await execute({
			...deployRun(recorded),
			managedEnvironment: parseManagedEnvironment({
				...MANAGED_DEFAULTS,
				FABRIKA_RELEASE: RELEASE,
				FABRIKA_JOB_NIGHTLY_KEY: 'px_private-new-nightly',
				FABRIKA_WEBHOOK_GITHUB_KEY: 'px_private-github',
			}),
		}, provider)
		expect(recorded.envWrites).toContainEqual({ key: 'FABRIKA_JOB_NIGHTLY_KEY', value: 'px_private-new-nightly', sensitive: true })
		// A workload key is a credential, so it is never compared and an unchanged one is written again.
		expect(recorded.envWrites).toContainEqual({ key: 'FABRIKA_WEBHOOK_GITHUB_KEY', value: 'px_private-github', sensitive: true })
		expect(recorded.envDeletes).toEqual(['env-weekly'])
		const log = recorded.logs.join('\n')
		expect(log).toContain('FABRIKA_JOB_WEEKLY_KEY: removed')
		expect(log).not.toContain('private-')
		expect(recorded.builds[0]?.zeropsYaml ?? '').not.toContain('FABRIKA_JOB_')
	})

	test("writes a public procedure's key under its own family, and removes it once the procedure is gone", async () => {
		const cta = workloadKeyVariable('public', 'api.stats.cta')
		const gone = workloadKeyVariable('public', 'api.stats.gone')
		const provider = createZeropsDeployer(() =>
			makeCollaborators(recorded, {
				serviceEnv: [{ id: 'env-gone', key: gone, content: 'px_private-gone', type: 'USER', sensitive: true }],
			})
		)
		await execute({
			...deployRun(recorded),
			managedEnvironment: parseManagedEnvironment({ ...MANAGED_DEFAULTS, FABRIKA_RELEASE: RELEASE, [cta]: 'px_private-cta' }),
		}, provider)
		expect(recorded.envWrites).toContainEqual({ key: cta, value: 'px_private-cta', sensitive: true })
		expect(recorded.envDeletes).toEqual(['env-gone'])
		expect(recorded.logs.join('\n')).not.toContain('private-')
	})

	test("writes the installation's mail transport sensitive, and removes a mail variable no longer handed", async () => {
		const provider = createZeropsDeployer(() =>
			makeCollaborators(recorded, {
				serviceEnv: [
					{ id: 'env-resend', key: 'FABRIKA_EMAIL_RESEND_API_KEY', content: 'private-old-resend', type: 'USER', sensitive: true },
				],
			})
		)
		await execute({
			...deployRun(recorded),
			managedEnvironment: parseManagedEnvironment({
				...MANAGED_DEFAULTS,
				FABRIKA_RELEASE: RELEASE,
				FABRIKA_EMAIL_PROVIDER: 'smartemailing',
				FABRIKA_EMAIL_FROM: 'mail@example.com',
				FABRIKA_EMAIL_SMARTEMAILING_USERNAME: 'private-se-user',
				FABRIKA_EMAIL_SMARTEMAILING_API_KEY: 'private-se-key',
			}),
		}, provider)
		// Every mail variable is written sensitive, the provider and the sender too: the family has no readable member.
		for (
			const write of [
				{ key: 'FABRIKA_EMAIL_PROVIDER', value: 'smartemailing', sensitive: true },
				{ key: 'FABRIKA_EMAIL_FROM', value: 'mail@example.com', sensitive: true },
				{ key: 'FABRIKA_EMAIL_SMARTEMAILING_USERNAME', value: 'private-se-user', sensitive: true },
				{ key: 'FABRIKA_EMAIL_SMARTEMAILING_API_KEY', value: 'private-se-key', sensitive: true },
			]
		) {
			expect(recorded.envWrites).toContainEqual(write)
		}
		expect(recorded.envDeletes).toEqual(['env-resend'])
		const log = recorded.logs.join('\n')
		expect(log).toContain('FABRIKA_EMAIL_RESEND_API_KEY: removed')
		expect(log).not.toContain('private-')
		expect(log).not.toContain('mail@example.com')
		expect(recorded.builds[0]?.zeropsYaml ?? '').not.toContain('FABRIKA_EMAIL_')
	})

	test("writes each connector import's key and owner origin, and removes the variables of an import that is gone", async () => {
		const provider = createZeropsDeployer(() =>
			makeCollaborators(recorded, {
				serviceEnv: [
					{ id: 'env-crm-key', key: 'FABRIKA_CONNECT_CRM_KEY', content: 'px_private-crm', type: 'USER', sensitive: true },
					{ id: 'env-crm-url', key: 'FABRIKA_CONNECT_CRM_URL', content: 'https://crm.example.com', type: 'USER', sensitive: true },
				],
			})
		)
		await execute({
			...deployRun(recorded),
			managedEnvironment: parseManagedEnvironment({
				...MANAGED_DEFAULTS,
				FABRIKA_RELEASE: RELEASE,
				FABRIKA_CONNECT_CATALOG_KEY: 'px_private-catalog',
				FABRIKA_CONNECT_CATALOG_URL: 'https://catalog.example.com',
			}),
		}, provider)
		expect(recorded.envWrites).toContainEqual({ key: 'FABRIKA_CONNECT_CATALOG_KEY', value: 'px_private-catalog', sensitive: true })
		expect(recorded.envWrites).toContainEqual({ key: 'FABRIKA_CONNECT_CATALOG_URL', value: 'https://catalog.example.com', sensitive: false })
		expect(recorded.envDeletes.sort()).toEqual(['env-crm-key', 'env-crm-url'])
		expect(recorded.logs.join('\n')).not.toContain('private-')
	})

	test('omits FABRIKA_RELEASE from the execution descriptor when there is no release', async () => {
		const provider = createZeropsDeployer(() => makeCollaborators(recorded))
		await execute(deployRun(recorded), provider)
		expect(recorded.builds[0]?.zeropsYaml).not.toContain('FABRIKA_RELEASE')
		expect(recorded.envWrites).toEqual([{ key: 'FABRIKA_PROXY_SECRET', value: 'private-proxy-secret', sensitive: true }])
		expect(recorded.envDeletes).toEqual([])
	})

	test('deletes the reserved version when the source upload fails, without exposing its destination', async () => {
		const provider = createZeropsDeployer(() => makeCollaborators(recorded, { uploadError: new Error('source upload failed') }))
		const result = await provider(deployRun(recorded))

		expect(result.status).toBe('failed')
		expect(stepError(result, 'upload-source')).toBe('source upload failed')
		expect(recorded.calls).toEqual([
			'importServices',
			'findService:db',
			'findService:api',
			'listServiceEnv',
			'putServiceEnv:FABRIKA_PROXY_SECRET',
			'findService:db',
			'createAppVersion:service-1',
			'sourceUpload',
			'deleteAppVersion:version-1',
		])
		expect(recorded.checkpoints).toEqual([])
		expect(recorded.builds).toEqual([])
		expect(recorded.logs.join('\n')).toContain('deleted app-version version-1')
		expect(recorded.logs.join('\n')).not.toContain('signature=test')
	})

	test('keeps the upload failure as the reason when the deletion itself fails', async () => {
		const provider = createZeropsDeployer(() =>
			makeCollaborators(recorded, {
				uploadError: new Error('source upload failed'),
				deleteError: new ZeropsApiError('zerops: delete app-version failed (500)', 500, ''),
			})
		)
		const result = await provider(deployRun(recorded))

		expect(result.status).toBe('failed')
		expect(stepError(result, 'upload-source')).toBe('source upload failed')
		expect(recorded.logs.join('\n')).toContain('[warn] app-version version-1 could not be deleted')
	})

	test('a lost lease during upload deletes nothing and submits nothing', async () => {
		const controller = new AbortController()
		const collaborators = makeCollaborators(recorded)
		const source = collaborators.source
		if (source === undefined) throw new Error('missing source')
		const provider = createZeropsDeployer(() => ({
			...collaborators,
			source: {
				...source,
				upload: async () => {
					controller.abort(new ProviderInvocationAbort('lease_lost'))
					throw new ProviderInvocationAbort('lease_lost')
				},
			},
		}))
		const result = await provider(deployRun(recorded, target(), false, controller.signal))
		await settled()

		expect(result.status).toBe('failed')
		expect(recorded.calls).not.toContain('deleteAppVersion:version-1')
		expect(recorded.builds).toEqual([])
		expect(recorded.checkpoints).toEqual([])
	})

	test('does not send the build request when the triggered checkpoint cannot be written', async () => {
		const provider = createZeropsDeployer(() => makeCollaborators(recorded))
		const run = deployRun(recorded)
		const result = await provider({
			...run,
			events: {
				...run.events,
				checkpoint: async () => {
					throw new Error('checkpoint unavailable')
				},
			},
		})

		expect(stepError(result, 'trigger-build')).toBe('checkpoint unavailable')
		expect(recorded.builds).toEqual([])
		expect(recorded.calls.at(-1)).toBe('deleteAppVersion:version-1')
	})

	test('a refused build request fails the run without polling or deleting the version', async () => {
		const provider = createZeropsDeployer(() =>
			makeCollaborators(recorded, { buildError: new ZeropsApiError('zerops: build rejected', 400, 'invalidBuild') })
		)
		const result = await provider(deployRun(recorded))

		expect(result.status).toBe('failed')
		expect(stepError(result, 'trigger-build')).toBe('zerops: build refused (invalidBuild)')
		expect(recorded.calls).not.toContain('getAppVersion')
		expect(recorded.calls).not.toContain('deleteAppVersion:version-1')
	})

	test('a request timeout (408) on the build request is an unknown outcome, so the version is polled', async () => {
		const provider = createZeropsDeployer(() =>
			makeCollaborators(recorded, { buildError: new ZeropsApiError('zerops: build and deploy app-version failed (408)', 408, ''), statuses: ['ACTIVE'] })
		)
		const result = await provider(deployRun(recorded))

		expect(result.status).toBe('succeeded')
		expect(recorded.logs.join('\n')).toContain('build request outcome unknown')
		expect(recorded.calls).not.toContain('deleteAppVersion:version-1')
	})

	test('a cancel arriving after the triggered checkpoint still sends the build, which cancel() can then stop', async () => {
		const controller = new AbortController()
		const provider = createZeropsDeployer(() => makeCollaborators(recorded, { statuses: ['BUILDING'] }))
		const run = deployRun(recorded, target(), false, controller.signal)
		const result = await provider({
			...run,
			events: {
				...run.events,
				checkpoint: async (state) => {
					await run.events.checkpoint(state)
					controller.abort(new ProviderInvocationAbort('cancel_requested'))
				},
			},
		})
		await settled()

		expect(result.status).toBe('failed')
		expect(recorded.checkpoints).toEqual([{ appVersionId: 'version-1', triggered: true }])
		expect(recorded.builds.map((build) => build.appVersionId)).toEqual(['version-1'])
		expect(recorded.calls).not.toContain('deleteAppVersion:version-1')
	})

	test('a lost lease after the triggered checkpoint sends no build request', async () => {
		const controller = new AbortController()
		const provider = createZeropsDeployer(() => makeCollaborators(recorded))
		const run = deployRun(recorded, target(), false, controller.signal)
		const result = await provider({
			...run,
			events: {
				...run.events,
				checkpoint: async (state) => {
					await run.events.checkpoint(state)
					controller.abort(new ProviderInvocationAbort('lease_lost'))
				},
			},
		})
		await settled()

		expect(result.status).toBe('failed')
		expect(recorded.builds).toEqual([])
		expect(recorded.calls).not.toContain('deleteAppVersion:version-1')
		expect(recorded.calls).not.toContain('cancelBuild')
	})

	test('an ambiguous build request keeps polling the version and never deletes it', async () => {
		const provider = createZeropsDeployer(() =>
			makeCollaborators(recorded, { buildError: new Error('build response lost'), versionErrors: 1, statuses: ['BUILDING', 'ACTIVE'] })
		)
		const result = await provider(deployRun(recorded))

		expect(result.status).toBe('succeeded')
		expect(recorded.logs.join('\n')).toContain('build request outcome unknown')
		expect(recorded.calls.filter((call) => call === 'getAppVersion')).toHaveLength(3)
		expect(recorded.calls).not.toContain('deleteAppVersion:version-1')
		expect(recorded.calls).not.toContain('getProcess')
	})

	test('a cancel during the wait cancels the build and leaves the version to cancel()', async () => {
		const controller = new AbortController()
		const provider = createZeropsDeployer(() => ({
			...makeCollaborators(recorded, { statuses: ['BUILDING'], processStatuses: ['RUNNING'], triggerVersionId: 'version-1' }),
			sleep: async (ms) => {
				recorded.sleeps.push(ms)
				controller.abort(new ProviderInvocationAbort('cancel_requested'))
			},
		}))
		const result = await provider(deployRun(recorded, target(), false, controller.signal))
		await settled()

		expect(result.status).toBe('failed')
		expect(recorded.calls).toEqual([
			'importServices',
			'findService:db',
			'findService:api',
			'listServiceEnv',
			'putServiceEnv:FABRIKA_PROXY_SECRET',
			'findService:db',
			'createAppVersion:service-1',
			'sourceUpload',
			'buildAndDeployAppVersion:version-1',
			'getProcess',
			'getAppVersion',
			'cancelBuild',
		])
		expect(recorded.sleeps).toEqual([3000])
	})

	test('a lost lease during the wait stops without cancelling the build', async () => {
		const controller = new AbortController()
		const provider = createZeropsDeployer(() => ({
			...makeCollaborators(recorded, { statuses: ['BUILDING'], processStatuses: ['RUNNING'], triggerVersionId: 'version-1' }),
			sleep: async () => {
				controller.abort(new ProviderInvocationAbort('lease_lost'))
			},
		}))
		const result = await provider(deployRun(recorded, target(), false, controller.signal))
		await settled()

		expect(result.status).toBe('failed')
		expect(recorded.calls).not.toContain('cancelBuild')
		expect(recorded.calls).not.toContain('deleteAppVersion:version-1')
	})

	test('a cancel before the build request leaves the reserved version to cancel()', async () => {
		const provider = createZeropsDeployer(() => makeCollaborators(recorded))
		const result = await deployUntil(provider, deployRun(recorded), 'trigger-build')
		await settled()

		expect(result.status).toBe('failed')
		expect(recorded.calls).not.toContain('deleteAppVersion:version-1')
		expect(recorded.builds).toEqual([])
	})

	test('names the runtime binding in an application archive, and none for a public repository', async () => {
		const provider = createZeropsDeployer(() => makeCollaborators(recorded))
		const privateTarget = target({
			source: {
				runId: 'run-1',
				repository: { owner: 'acme', name: 'demo' },
				commitSha: '0123456789abcdef0123456789abcdef01234567',
				privateBinding: { connectionId: 'keyed-connection', installationId: 42 },
			},
		})

		await execute(deployRun(recorded, target()), provider)
		await execute(deployRun(recorded, privateTarget), provider)
		expect(recorded.uploads.map((upload) => upload.archive)).toEqual([
			{ kind: 'application' },
			{ kind: 'application', privateBinding: { connectionId: 'keyed-connection', installationId: 42 } },
		])
	})

	test('refuses an upload destination outside the Zerops object-storage endpoint without naming it', async () => {
		const provider = createZeropsDeployer(() => makeCollaborators(recorded, { uploadUrl: 'https://attacker.test/upload?signature=test' }))
		const result = await provider(deployRun(recorded))

		expect(result.status).toBe('failed')
		expect(stepError(result, 'upload-source')).toBe('zerops: the reserved app version has an unexpected upload destination')
		expect(recorded.uploads).toEqual([])
		expect(recorded.calls).toContain('deleteAppVersion:version-1')
		expect(recorded.logs.join('\n')).not.toContain('signature=test')
	})

	test('waits for the import processes before anything else, because an import answers before its services exist', async () => {
		const provider = createZeropsDeployer(() =>
			makeCollaborators(recorded, {
				importProcesses: [{ id: 'import-1', status: 'RUNNING' }],
				processStatuses: ['RUNNING', 'FINISHED', 'FINISHED'],
				triggerVersionId: 'version-1',
			})
		)
		await deployUntil(provider, deployRun(recorded, target()), 'verify-exposure')

		// Triggering a pipeline on a service Zerops is still creating answers 400
		// `projectImportInvalidParameter`; the first deploy into a fresh namespace hit exactly that.
		expect(recorded.calls).toEqual(['importServices', 'getProcess', 'getProcess'])
	})

	test('fails on the trigger process after one poll when the app version remains waiting', async () => {
		const provider = createZeropsDeployer(() =>
			makeCollaborators(recorded, { statuses: ['WAITING_TO_BUILD'], processStatuses: ['FAILED'], triggerVersionId: 'version-waiting' })
		)
		const result = await provider(deployRun(recorded))

		expect(stepError(result, 'await-version')).toBe(
			'zerops: pipeline process process-1 is FAILED while app-version version-waiting is WAITING_TO_BUILD',
		)
		expect(result.steps.map((step) => step.status)).toEqual([
			'succeeded',
			'succeeded',
			'succeeded',
			'succeeded',
			'succeeded',
			'succeeded',
			'succeeded',
			'succeeded',
			'failed',
		])
		expect(recorded.calls.slice(-3)).toEqual(['buildAndDeployAppVersion:version-waiting', 'getProcess', 'getAppVersion'])
		expect(recorded.sleeps).toEqual([])
	})

	test('a version that built but did not activate names the init commands and the readiness check', async () => {
		const provider = createZeropsDeployer(() =>
			makeCollaborators(recorded, { statuses: ['DEPLOY_FAILED'], processStatuses: ['FINISHED'], triggerVersionId: 'version-inactive' })
		)
		const failed = stepError(await provider(deployRun(recorded)), 'await-version')
		expect(failed).toStartWith('Zerops pipeline failed: app-version version-inactive is DEPLOY_FAILED: an init command failed or the readiness check')
		expect(failed).toContain('The init commands run the migrations and the schema check')

		const withoutDatabase = createZeropsDeployer(() =>
			makeCollaborators(recorded, { statuses: ['DEPLOY_FAILED'], processStatuses: ['FINISHED'], triggerVersionId: 'version-inactive' })
		)
		const run = { ...deployRun(recorded), artifact: compileFabrikaManifest(app([API]), 'prod', SOURCE_DESCRIPTOR) }
		expect(stepError(await withoutDatabase(run), 'await-version')).toEndWith(': an init command failed or the readiness check never answered')

		const process = createZeropsDeployer(() =>
			makeCollaborators(recorded, { statuses: ['DEPLOY_FAILED'], processStatuses: ['FAILED'], triggerVersionId: 'version-inactive' })
		)
		expect(stepError(await process(deployRun(recorded)), 'await-version')).toStartWith(
			'zerops: pipeline process process-1 is FAILED while app-version version-inactive is DEPLOY_FAILED: an init command failed',
		)
	})

	test('does not accept an active app version when its trigger process failed', async () => {
		const provider = createZeropsDeployer(() =>
			makeCollaborators(recorded, { statuses: ['ACTIVE'], processStatuses: ['FAILED'], triggerVersionId: 'version-active' })
		)
		const result = await provider(deployRun(recorded))

		expect(stepError(result, 'await-version')).toBe('zerops: pipeline process process-1 is FAILED while app-version version-active is ACTIVE')
		expect(recorded.calls).not.toContain('deleteAppVersion:version-active')
		expect(recorded.sleeps).toEqual([])
	})

	test('rejects a changed registered descriptor before reserving an app version', async () => {
		const provider = createZeropsDeployer(() => makeCollaborators(recorded))
		const run = deployRun(recorded)
		const driftedArtifact = compileFabrikaManifest(app([DB, API]), 'prod', {
			...SOURCE_DESCRIPTOR,
			contents: `${SOURCE_DESCRIPTOR.contents}# changed after registration\n`,
		})
		const result = await provider({ ...run, artifact: driftedArtifact })

		expect(stepError(result, 'reserve-version')).toContain('source descriptor digest')
		expect(recorded.calls).toEqual([
			'importServices',
			'findService:db',
			'findService:api',
			'listServiceEnv',
			'putServiceEnv:FABRIKA_PROXY_SECRET',
			'findService:db',
		])
	})

	test('dry-run skips every platform and IAM mutation and names only the keys it would write', async () => {
		const provider = createZeropsDeployer(() => makeCollaborators(recorded))
		await execute({
			...deployRun(recorded, target(), true),
			managedEnvironment: parseManagedEnvironment({ ...MANAGED_DEFAULTS, FABRIKA_RELEASE: RELEASE, FABRIKA_SERVICE_KEY: 'private-service-key' }),
		}, provider)
		expect(recorded.calls).toEqual([])
		expect(recorded.externalIds).toEqual([])
		const log = recorded.logs.join('\n')
		expect(log).toContain('[dry-run] would write service variables on service-1: FABRIKA_SERVICE_KEY')
		expect(log).toContain('[dry-run] would reserve an app version')
		expect(log).not.toContain('private-service-key')
	})

	test('refuses a deploy to a service that already holds a secret the runtime reads, before any variable write or version', async () => {
		const provider = createZeropsDeployer(() =>
			makeCollaborators(recorded, {
				serviceEnv: [{ id: 'env-bun', key: 'BUN_OPTIONS', content: '--eval=1', type: 'USER', sensitive: true }],
			})
		)
		await expect(execute(deployRun(recorded), provider)).rejects.toThrow('`BUN_OPTIONS` is read by the runtime')
		expect(recorded.envWrites).toEqual([])
		expect(recorded.envDeletes).toEqual([])
		expect(recorded.calls.filter((call) => call.startsWith('createAppVersion'))).toEqual([])
	})

	test("deploys a service whose descriptor authors a runtime name, which '/env' lists as a readable variable", async () => {
		const provider = createZeropsDeployer(() =>
			makeCollaborators(recorded, {
				serviceEnv: [{ id: 'env-path', key: 'PATH', content: '/app/bin:/usr/bin', type: 'USER', sensitive: false }],
			})
		)
		await execute(deployRun(recorded), provider)
		expect(recorded.envDeletes).toEqual([])
	})

	test('refuses a secret the runtime reads when it is handed to the run', async () => {
		const provider = createZeropsDeployer(() => makeCollaborators(recorded))
		await expect(provider({ ...deployRun(recorded), secrets: { LD_PRELOAD: '/tmp/x.so' } })).rejects.toThrow('`LD_PRELOAD` is read by the runtime')
		expect(recorded.calls).toEqual([])
	})

	test('rejects artifact identity drift', async () => {
		const provider = createZeropsDeployer(() => makeCollaborators(recorded))
		const run = deployRun(recorded)
		await expect(provider({ ...run, appId: 'other' })).rejects.toThrow('artifact app drift')
	})

	test('relays only the deployed version, never a line an earlier release left in the runtime window', async () => {
		const PIPELINE_START = '2026-08-21T10:00:00.000000000Z'
		const windows: string[] = []
		const limits = new Set<string | null>()
		const logFetch: FetchLike = async (url) => {
			limits.add(new URL(url).searchParams.get('limit'))
			windows.push(new URL(url).searchParams.get('tags') ?? `serviceStackId=${new URL(url).searchParams.get('serviceStackId')}`)
			if (url.includes('zbuilder%40version-1')) return new Response('2026-08-21T09:20:00.000000000Z zbuilder@version-1 stale build line\n')
			if (url.includes('zbuilder%40version-2')) return new Response('2026-08-21T10:00:02.000000000Z zbuilder@version-2 bun install\n')
			return new Response(
				[
					'2026-08-21T09:21:00.000000000Z zerops@zerops stale boot line',
					'2026-08-21T09:59:59.000000000Z init stale supervisor line',
					'2026-08-21T10:00:12.000000000Z zerops@zerops notes-api listening',
					'',
				].join('\n'),
			)
		}
		const provider = createZeropsDeployer(() => makeCollaborators(recorded, { triggerVersionId: 'version-2', pipelineStart: PIPELINE_START, logFetch }))

		await execute(deployRun(recorded), provider)

		expect(windows).toEqual(['zbuilder@version-2', 'serviceStackId=service-1'])
		// A failed schema check prints up to 1,500 lines at once; each read's window must hold them all.
		expect([...limits]).toEqual(['2000'])
		expect(recorded.logs.filter((line) => line.startsWith('  │ '))).toEqual([
			'  │ 2026-08-21T10:00:02.000000000Z zbuilder@version-2 bun install',
			'  │ 2026-08-21T10:00:12.000000000Z zerops@zerops notes-api listening',
		])
		expect(recorded.logs.some((line) => line.includes('stale'))).toBe(false)
	})
})

// A started container holds more than the platform's 0.125 GB floor, so a deploy raises it first (ADR-0043).
describe("the deploy service's minimum RAM", () => {
	const deploy = (overrides: Overrides, run: ZeropsDeployRun = deployRun(recorded)) =>
		createZeropsDeployer(() => makeCollaborators(recorded, overrides))(run)

	test('a service at the platform floor is raised before the version is reserved, every other field sent back as read', async () => {
		const result = await deploy({ minRam: null })
		expect(result.status).toBe('succeeded')
		expect(recorded.autoscaling).toEqual([autoscalingWith(ZEROPS_START_MIN_RAM_GB, null)])
		const calls = recorded.calls
		expect(calls.indexOf('configureCustomAutoscaling')).toBeLessThan(calls.indexOf('createAppVersion:service-1'))
		expect(recorded.logs).toContain(`  minimum RAM of api: 0.125 → ${ZEROPS_START_MIN_RAM_GB} GB`)
	})

	test('a service at or above what its start needs is left alone, whatever an earlier release set', async () => {
		for (const minRam of [ZEROPS_START_MIN_RAM_GB, ZEROPS_SCAN_MIN_RAM_GB]) {
			expect((await deploy({ minRam })).status).toBe('succeeded')
		}
		expect(recorded.calls).not.toContain('configureCustomAutoscaling')
	})

	test('an application without a database needs no more than the platform floor', async () => {
		const run = { ...deployRun(recorded), artifact: compileFabrikaManifest(app([API]), 'prod', SOURCE_DESCRIPTOR) }
		expect((await deploy({ minRam: null }, run)).status).toBe('succeeded')
		expect(recorded.calls).not.toContain('configureCustomAutoscaling')
		expect(recorded.logs).toContain("  api needs no more than the platform's minimum RAM")
	})

	test('a dry run reads and changes nothing', async () => {
		expect((await deploy({ minRam: null }, deployRun(recorded, target(), true))).status).toBe('succeeded')
		expect(recorded.calls).not.toContain('configureCustomAutoscaling')
		expect(recorded.logs).toContain(`  [dry-run] would raise the minimum RAM of api to ${ZEROPS_START_MIN_RAM_GB} GB where it is lower`)
	})

	test('the deploy stops before reserving a version when the RAM cannot be raised', async () => {
		const cases: Array<[Overrides, string]> = [
			[
				{ minRam: null, autoscalingError: new ZeropsApiError('zerops: configure custom autoscaling failed (400)', 400, 'invalidUserInput') },
				`zerops: raising the minimum RAM of api to ${ZEROPS_START_MIN_RAM_GB} GB was refused (invalidUserInput)`,
			],
			[
				{ minRam: null, autoscalingIgnored: true },
				`zerops: api reads back a minimum RAM of 0.125 GB after it was raised to ${ZEROPS_START_MIN_RAM_GB} GB`,
			],
			[
				{ minRam: null, maxRam: 0.125 },
				`zerops: api may use at most 0.125 GB of RAM and its start needs ${ZEROPS_START_MIN_RAM_GB} GB; raise verticalAutoscaling.maxRam`,
			],
			[
				{ noAutoscaling: true },
				`zerops: api did not report its autoscaling whole, so its minimum RAM cannot be raised to ${ZEROPS_START_MIN_RAM_GB} GB`,
			],
		]
		for (const [overrides, error] of cases) {
			recorded = fresh()
			const result = await deploy(overrides)
			expect(stepError(result, 'raise-start-memory')).toBe(error)
			expect(recorded.creates).toEqual([])
		}
	})
})

// Every process of the application opens at most what the database's limit leaves it (ADR-0043).
describe("the application's database connections", () => {
	const deploy = (overrides: Overrides, run: ZeropsDeployRun = deployRun(recorded)) =>
		createZeropsDeployer(() => makeCollaborators(recorded, overrides))(run)

	/** The pool size the descriptor of the build request hands the application, or undefined without one. */
	const sentConnections = (): string | undefined => /FABRIKA_APP_DATABASE_CONNECTIONS: "(\d+)"/.exec(recorded.builds[0]?.zeropsYaml ?? '')?.[1]

	test('each process gets its share of what the database admits, and the database is left alone when that is enough', async () => {
		// 50 connections at 1 GB, 8 of them unavailable or the init commands', shared by 2 × 4 containers and 2 jobs.
		expect((await deploy({ databaseMinRam: 1, maxContainers: 4 })).status).toBe('succeeded')
		expect(sentConnections()).toBe('4')
		expect(recorded.databaseAutoscaling).toEqual([])
		expect(recorded.logs).toContain(
			'  db: 50 connections at 1 GB; each process opens at most 4, for 4 container(s) of api, twice while a deploy replaces them, and 2 job process(es)',
		)
	})

	test("a database too small for the deploy service's containers is raised to the smallest step that fits, before the version is reserved", async () => {
		const result = await deploy({ databaseMinRam: 0.25, maxContainers: 4 })
		expect(result.status).toBe('succeeded')
		expect(recorded.databaseAutoscaling).toEqual([autoscalingWith(1, null, null)])
		expect(recorded.calls.indexOf('configureCustomAutoscaling:db')).toBeLessThan(recorded.calls.indexOf('createAppVersion:service-1'))
		expect(recorded.logs).toContain('  minimum RAM of db: 0.25 → 1 GB, for its connection limit')
		expect(sentConnections()).toBe('4')
	})

	test('a service that reads no maximum container count is sized for the 10 Zerops may scale it to', async () => {
		expect((await deploy({ databaseMinRam: 1, maxContainers: null })).status).toBe('succeeded')
		expect(recorded.databaseAutoscaling.map((autoscaling) => autoscaling.vertical.minResource.memoryGBytes)).toEqual([2])
		expect(sentConnections()).toBe('4')
	})

	test('one container fits the smallest database with more than the minimum for each process', async () => {
		// 20 − 8 = 12, over 2 × 1 container and 2 jobs.
		expect((await deploy({ databaseMinRam: 0.25, maxContainers: 1 })).status).toBe('succeeded')
		expect(recorded.databaseAutoscaling).toEqual([])
		expect(sentConnections()).toBe('3')
	})

	test("a namespace's shared database is never raised: each process gets the minimum, and the run log says it may not fit", async () => {
		const shared: ZeropsAppConfig = { ...app([API]), target: { ...app([API]).target, namespaceResources: [useSharedPostgres()] } }
		const run = { ...deployRun(recorded), artifact: compileFabrikaManifest(shared, 'prod', SOURCE_DESCRIPTOR) }
		expect((await deploy({ databaseMinRam: 0.25, maxContainers: 4 }, run)).status).toBe('succeeded')
		expect(recorded.databaseAutoscaling).toEqual([])
		expect(recorded.logs).toContain(
			'  [warn] postgres at 0.25 GB has too few connections for 4 container(s) of api, twice while a deploy replaces them, and 2 job process(es); the namespace shares it, so raise its profile',
		)
		expect(sentConnections()).toBe('2')
	})

	test('live connections need two more for each process: an own database is raised for them, a shared one leaves them out', async () => {
		const access = approvedContract({ ...notesArtifact, realtime: true })
		// 20 − 8 = 12 over 2 × 1 container and 2 jobs is 3 each, which is enough without them.
		expect((await deploy({ databaseMinRam: 0.25, maxContainers: 1 }, { ...deployRun(recorded), access })).status).toBe('succeeded')
		expect(recorded.databaseAutoscaling).toEqual([autoscalingWith(0.5, null, null)])
		expect(sentConnections()).toBe('4')

		recorded = fresh()
		const shared: ZeropsAppConfig = { ...app([API]), target: { ...app([API]).target, namespaceResources: [useSharedPostgres()] } }
		const run = { ...deployRun(recorded), access, artifact: compileFabrikaManifest(shared, 'prod', SOURCE_DESCRIPTOR) }
		expect((await deploy({ databaseMinRam: 0.25, maxContainers: 1 }, run)).status).toBe('succeeded')
		expect(recorded.databaseAutoscaling).toEqual([])
		expect(recorded.logs).toContain(
			'  [warn] postgres at 0.25 GB has no connections for live lines, so pages refresh by the clock; the namespace shares it, so raise its profile',
		)
		expect(sentConnections()).toBe('3')
	})

	test('a database whose maximum RAM is below the step it needs stops the deploy before a version is reserved', async () => {
		const result = await deploy({ databaseMinRam: 0.25, databaseMaxRam: 0.5, maxContainers: 4 })
		expect(stepError(result, 'size-database')).toBe(
			'zerops: db may use at most 0.5 GB of RAM and 4 container(s) of api, twice while a deploy replaces them, and 2 job process(es) need 1 GB; raise verticalAutoscaling.maxRam',
		)
		expect(recorded.creates).toEqual([])
	})

	test('an application without a database is not sized, and a dry run reads nothing', async () => {
		const run = { ...deployRun(recorded), artifact: compileFabrikaManifest(app([API]), 'prod', SOURCE_DESCRIPTOR) }
		expect((await deploy({}, run)).status).toBe('succeeded')
		expect(recorded.calls).not.toContain('findService:db')
		expect(sentConnections()).toBeUndefined()

		recorded = fresh()
		expect((await deploy({ databaseMinRam: 0.25 }, deployRun(recorded, target(), true))).status).toBe('succeeded')
		expect(recorded.databaseAutoscaling).toEqual([])
		expect(recorded.logs).toContain('  [dry-run] would size each process of api to the connection limit of db')
	})
})

// A migration that deletes data runs in the init commands at container start, so its backup is stored before (ADR-0050).
describe('the backup before migrations that delete data', () => {
	const RUN_ID = '019a8f3c-1d2e-7f00-8a00-0123456789ab'
	const TAG = 'run-019a8f3c1d2e7f008a00'
	const deleting = (run: ZeropsDeployRun = deployRun(recorded)): ZeropsDeployRun => ({
		...run,
		backupBeforeMigrations: { migrations: ['0002_purge.sql'], runId: RUN_ID },
	})
	const deploy = (overrides: Overrides, run: ZeropsDeployRun = deleting()) => createZeropsDeployer(() => makeCollaborators(recorded, overrides))(run)
	const BACKGROUND: Overrides = { backupStart: { success: true, async: true } }

	test('the tag carries the run id in the 24 characters a Zerops tag may hold', () => {
		expect(zeropsBackupTag(RUN_ID)).toBe(TAG)
		expect(TAG).toHaveLength(24)
	})

	test("backs up the application's database under the run's tag, and deploys once the platform answers it finished", async () => {
		const result = await deploy({})
		expect(result.status).toBe('succeeded')
		expect(result.steps.map((step) => step.id)).toEqual([
			'apply-import',
			'verify-exposure',
			'backup-database',
			'write-service-env',
			'raise-start-memory',
			'size-database',
			'reserve-version',
			'upload-source',
			'trigger-build',
			'await-version',
		])
		expect(recorded.backups).toEqual([{ serviceId: DATABASE_SERVICE_ID, tags: [TAG] }])
		expect(recorded.timeline.slice(0, 3)).toEqual(['backup', 'backup-listed', 'put:FABRIKA_PROXY_SECRET'])
		expect(recorded.timeline.indexOf('backup-listed')).toBeLessThan(recorded.timeline.indexOf('build-call'))
		// `async: false` is a finished backup: one list confirms it, and nothing waits.
		expect(recorded.calls.filter((call) => call === 'listBackups')).toHaveLength(1)
		expect(recorded.sleeps).not.toContain(10_000)
		expect(recorded.logs).toContain(`  \`0002_purge.sql\` may change stored data: backing up db under the tag \`${TAG}\``)
		expect(recorded.logs).toContain('  db: backup `2026-11-17 10:17:07` is stored')
	})

	test('a backup that runs on in the background is waited for until the list shows it', async () => {
		const result = await deploy({ ...BACKGROUND, backupListedAt: 3 })
		expect(result.status).toBe('succeeded')
		expect(recorded.timeline.slice(0, 3)).toEqual(['backup', 'backup-listed', 'put:FABRIKA_PROXY_SECRET'])
		expect(recorded.calls.filter((call) => call === 'listBackups')).toHaveLength(3)
		expect(recorded.sleeps.slice(0, 2)).toEqual([10_000, 10_000])
	})

	test('while a backup runs in the background, a list that fails is read again', async () => {
		expect((await deploy({ ...BACKGROUND, backupListErrors: 2, backupListedAt: 1 })).status).toBe('succeeded')
		expect(recorded.logs.filter((line) => line === '  db: the backup list is unavailable; retrying')).toHaveLength(2)
		expect(recorded.builds).toHaveLength(1)
	})

	test("a namespace's shared database is backed up whole", async () => {
		const shared: ZeropsAppConfig = { ...app([API]), target: { ...app([API]).target, namespaceResources: [useSharedPostgres()] } }
		const run = deleting({ ...deployRun(recorded), artifact: compileFabrikaManifest(shared, 'prod', SOURCE_DESCRIPTOR) })
		expect((await deploy({}, run)).status).toBe('succeeded')
		expect(recorded.calls).toContain('findService:postgres')
		expect(recorded.backups).toEqual([{ serviceId: DATABASE_SERVICE_ID, tags: [TAG] }])
		expect(recorded.logs).toContain(
			`  \`0002_purge.sql\` may change stored data: backing up postgres, the namespace's shared database, under the tag \`${TAG}\``,
		)
	})

	test('a backup that is refused, does not start, or is not listed fails the run, and nothing is deployed', async () => {
		const cases: Array<[Overrides, string]> = [
			[
				{ backupStart: new ZeropsApiError('zerops: back up failed (400)', 400, 'BackupUnsupportedStackType') },
				'zerops: the backup of db was refused (BackupUnsupportedStackType); nothing was deployed',
			],
			[{ backupStart: { success: false, async: false } }, 'zerops: the backup of db did not start; nothing was deployed'],
			[{ backupListedAt: null }, 'zerops: the backup of db finished, and the list does not show it; nothing was deployed'],
			[{ backupListErrors: 1 }, 'zerops: the backup of db finished, and its list could not be read to confirm it; nothing was deployed'],
			[
				{ ...BACKGROUND, backupListedAt: null },
				"zerops: the backup of db was not stored within 30 minutes, so nothing was deployed; a backup larger than the project's backup storage is never stored",
			],
		]
		for (const [overrides, error] of cases) {
			recorded = fresh()
			const result = await deploy(overrides)
			expect(result.status).toBe('failed')
			expect(stepError(result, 'backup-database')).toBe(error)
			expect(result.steps.filter((step) => step.status === 'skipped').map((step) => step.id)).toContain('reserve-version')
			expect(recorded.creates).toEqual([])
			expect(recorded.builds).toEqual([])
			expect(recorded.envWrites).toEqual([])
		}
	})

	test('a background backup never listed is given up after 30 minutes of elapsed time, a list every 10 s', async () => {
		const startedMs = recorded.clock.now()
		const result = await deploy({ ...BACKGROUND, backupListedAt: null })
		expect(result.status).toBe('failed')
		expect(recorded.clock.now() - startedMs).toBe(ZEROPS_BACKUP_WAIT_MS)
		expect(recorded.calls.filter((call) => call === 'listBackups')).toHaveLength(180)
		expect(recorded.sleeps.every((ms) => ms === 10_000)).toBe(true)
	})

	test('without migrations that delete data, nothing is backed up', async () => {
		const result = await deploy({}, deployRun(recorded))
		expect(result.status).toBe('succeeded')
		expect(result.steps.map((step) => step.id)).not.toContain('backup-database')
		expect(recorded.backups).toEqual([])
		expect(recorded.calls).not.toContain('listBackups')
	})

	test('an application without a database fails rather than run such a migration unprotected', async () => {
		const run = deleting({ ...deployRun(recorded), artifact: compileFabrikaManifest(app([API]), 'prod', SOURCE_DESCRIPTOR) })
		const result = await deploy({}, run)
		expect(stepError(result, 'backup-database')).toBe(
			'zerops: `0002_purge.sql` may change stored data, and the application declares no database to back up',
		)
		expect(recorded.creates).toEqual([])
	})

	test('a dry run says what it would back up and calls nothing', async () => {
		expect((await deploy({}, deleting(deployRun(recorded, target(), true)))).status).toBe('succeeded')
		expect(recorded.backups).toEqual([])
		expect(recorded.logs).toContain(`  [dry-run] would back up db under the tag \`${TAG}\` and wait until the backup is stored`)
	})
})

// The wait is elapsed time on the clock, request times included, so a slow platform cannot stretch it (ADR-0050).
describe('the backup wait is bounded in elapsed time', () => {
	const TAG = 'run-019a8f3c1d2e7f008a00'
	const STORED: ZeropsBackupFile = { name: '2026-11-17 10:17:07', tags: [TAG] }
	interface Platform {
		/** How long the backup request takes to answer, and what it answers. */
		requestMs?: number
		start?: ZeropsBackupStart
		/** How long each list takes to answer. */
		listMs?: number
		/** How many of the first lists hang past their own timeout. */
		hangingLists?: number
		/** The first list, counting from 1, that shows the backup; null for never. */
		listedAt?: number | null
		/** A list that answers after its timeout, as a response racing the abort can. */
		ignoresTimeout?: boolean
	}
	const wait = async (platform: Platform, budgetMs: number = 75 * 60 * 1000) => {
		const clock = new FakeClock()
		const startedMs = clock.now()
		let lists = 0
		const outcome = await storeTaggedBackup({
			api: {
				createBackup: async ({ signal }) => {
					clock.advance(platform.requestMs ?? 0)
					signal.throwIfAborted()
					return platform.start ?? { success: true, async: true }
				},
				listBackups: async ({ signal }) => {
					lists++
					clock.advance(lists <= (platform.hangingLists ?? 0) ? ZEROPS_BACKUP_LIST_TIMEOUT_MS + 1 : platform.listMs ?? 0)
					if (platform.ignoresTimeout !== true) signal.throwIfAborted()
					const listedAt = platform.listedAt === undefined ? 1 : platform.listedAt
					return listedAt !== null && lists >= listedAt ? [STORED] : []
				},
			},
			sleep: async (ms) => clock.advance(ms),
			clock,
			budgetEndMs: startedMs + budgetMs,
			signal: new AbortController().signal,
			boundary: async () => {},
			log: () => {},
			serviceId: DATABASE_SERVICE_ID,
			hostname: 'db',
			tag: TAG,
			consequence: 'nothing was deployed',
		}).then((file) => ({ file }), (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }))
		return { outcome, lists, elapsedMs: clock.now() - startedMs }
	}
	const NOT_STORED = (minutes: number) =>
		`zerops: the backup of db was not stored within ${minutes} minutes, so nothing was deployed; a backup larger than the project's backup storage is never stored`

	test('lists that take 20 s each still end the wait at 30 minutes, not after 180 lists', async () => {
		const { outcome, lists, elapsedMs } = await wait({ listMs: 20_000, listedAt: null })
		expect(outcome).toEqual({ error: NOT_STORED(30) })
		expect(elapsedMs).toBe(ZEROPS_BACKUP_WAIT_MS)
		expect(lists).toBe(60)
	})

	test('a deploy budget shorter than 30 minutes bounds the wait', async () => {
		const { outcome, elapsedMs } = await wait({ listedAt: null }, 5 * 60 * 1000)
		expect(outcome).toEqual({ error: NOT_STORED(5) })
		expect(elapsedMs).toBe(5 * 60 * 1000)
	})

	test('a list that hangs is cut at its own timeout and read again', async () => {
		const { outcome, lists, elapsedMs } = await wait({ hangingLists: 1 })
		expect(outcome).toEqual({ file: STORED })
		expect(lists).toBe(2)
		expect(elapsedMs).toBe(ZEROPS_BACKUP_LIST_TIMEOUT_MS + 1 + 10_000)
	})

	test('a tag that a list shows only after the deadline is a failure', async () => {
		// Lists take 25 s, 35 s apart: the 52nd starts at 29:45 and answers at 30:10, past its timeout, showing the backup.
		const { outcome, lists } = await wait({ listMs: 25_000, listedAt: 52, ignoresTimeout: true })
		expect(lists).toBe(52)
		expect(outcome).toEqual({ error: NOT_STORED(30) })
	})

	test('a backup request that does not answer in time fails, and nothing waits on it', async () => {
		const { outcome, lists, elapsedMs } = await wait({ requestMs: ZEROPS_BACKUP_REQUEST_TIMEOUT_MS + 1 })
		expect(outcome).toEqual({ error: 'zerops: the backup request for db got no answer; nothing was deployed' })
		expect(lists).toBe(0)
		expect(elapsedMs).toBe(ZEROPS_BACKUP_REQUEST_TIMEOUT_MS + 1)
	})

	test('a finished backup the list shows only after the deadline is a failure', async () => {
		const { outcome } = await wait({ start: { success: true, async: false }, listMs: 6 * 60 * 1000, ignoresTimeout: true }, 5 * 60 * 1000)
		expect(outcome).toEqual({ error: 'zerops: the backup of db finished, and the list does not show it; nothing was deployed' })
	})
})

describe('Zerops compiler invariants', () => {
	test('writes service isolation and provisioning without secrets', () => {
		const input = { target: app([DB, API]).target, ctx: { env: 'prod' } }
		const steady = compileImportYaml(input)
		const provision = compileProvisioningYaml(input)
		expect(steady.document.services.every((service) => service.envIsolation === 'service' && service.override === true)).toBe(true)
		expect(provision.document.services.every((service) => service.startWithoutCode === true)).toBe(true)
		expect(provision.yaml).not.toContain('TOKEN')
	})

	test('rejects unsafe finished documents', () => {
		expect(() =>
			assertZeropsInvariants({
				project: { name: 'bad', envIsolation: 'none' },
				services: [{ hostname: 'api', type: 'alpine/bun@1.3', envIsolation: 'service' }],
			})
		).toThrow('envIsolation')
	})

	test('rejects a setup name the platform cannot accept without a repository', () => {
		// Verified against a real account: the platform reads `zeropsSetup` as pipeline configuration and
		// rejects the ENTIRE import with `{"iam.buildFromGit": ["parameter is required for use of
		// pipelineConfig"]}` when no repository accompanies it. That failed the first step of the
		// documented bring-up for every runtime service at once, so it fails at compile time now.
		expect(() =>
			assertZeropsInvariants({
				services: [{ hostname: 'api', type: 'alpine/bun@1.3', envIsolation: 'service', override: true, zeropsSetup: 'api' }],
			})
		).toThrow('names `zeropsSetup` without `buildFromGit`')
	})

	test('and accepts the same setup name once a repository is named', () => {
		expect(() =>
			assertZeropsInvariants({
				services: [{
					hostname: 'api',
					type: 'alpine/bun@1.3',
					envIsolation: 'service',
					override: true,
					zeropsSetup: 'api',
					buildFromGit: 'https://github.com/contember/fabrika-platform',
				}],
			})
		).not.toThrow()
	})

	test('refuses a document whose service omits `override`, whatever class of service it is', () => {
		// Verified against a real account, and it contradicts the published documentation twice over.
		// `override: true` does NOT update or replace an existing service — a changed `profile`,
		// `maxContainers` or `objectStorageSize` is accepted by the API and silently ignored. What it does
		// is stop the hostname collision from failing the import: WITHOUT it the platform answers
		// `400 serviceStackNameUnavailable` and rejects the whole document. And it is not
		// runtime-services-only: the rejection happened on a managed `postgresql:single@18`, before any
		// runtime service in the same document was reached.
		const types: ZeropsServiceType[] = ['alpine/bun@1.3', 'postgresql:ha@18', 'object-storage']
		for (const type of types) {
			expect(() => assertZeropsInvariants({ services: [{ hostname: 'data', type, envIsolation: 'service' }] })).toThrow(
				'must carry `override: true`',
			)
			expect(() => assertZeropsInvariants({ services: [{ hostname: 'data', type, envIsolation: 'service', override: true }] })).not.toThrow()
		}
	})

	test('the API surface has no project-level environment writer', () => {
		const api = makeApi(recorded)
		expect(Reflect.has(api, 'putProjectEnv')).toBe(false)
	})
})

const BUCKET: ZeropsServiceSpec = { hostname: 'files', type: 'object-storage', objectStorageSize: 1 }
const DSN = 'https://0123456789abcdef0123456789abcdef@operations.example.test/7'

const runOf = (services: ZeropsServiceSpec[], managedEnvironment: Readonly<Record<string, string | null>> = MANAGED_DEFAULTS): ZeropsDeployRun => ({
	...deployRun(recorded),
	managedEnvironment: parseManagedEnvironment(managedEnvironment),
	artifact: compileFabrikaManifest(app(services), 'prod', SOURCE_DESCRIPTOR),
})

describe('the exposure read-back before activation', () => {
	test('a service with subdomain access on blocks the run before any version exists and raises an Operations alert', async () => {
		const provider = createZeropsDeployer(() => makeCollaborators(recorded, { services: { api: { subdomainAccess: true } } }))
		const result = await provider(runOf([DB, API], { ...MANAGED_DEFAULTS, FABRIKA_OPERATIONS_DSN: DSN, FABRIKA_RELEASE: RELEASE }))

		expect(result.status).toBe('failed')
		expect(stepError(result, 'verify-exposure')).toBe(
			'zerops: activation refused; service `api` has a `.zerops.app` subdomain, which reaches it past the namespace proxy; disable it in Zerops',
		)
		expect(recorded.calls).toEqual(['importServices', 'findService:db', 'findService:api', 'alertExposure'])
		expect(recorded.alerts).toEqual([{
			appId: 'demo',
			env: 'prod',
			release: RELEASE,
			findings: [{ hostname: 'api', reason: expect.stringContaining('`.zerops.app` subdomain') }],
		}])
	})

	test('a refusal stands when Operations is not configured or its alert cannot be sent', async () => {
		const quiet = createZeropsDeployer(() => makeCollaborators(recorded, { services: { db: { subdomainAccess: true } } }))
		expect(stepError(await quiet(runOf([DB, API])), 'verify-exposure')).toContain('service `db` has a `.zerops.app` subdomain')
		expect(recorded.alerts).toEqual([])

		recorded = fresh()
		const failing = createZeropsDeployer(() =>
			makeCollaborators(recorded, { services: { api: { subdomainAccess: true } }, alertError: new Error('ingest down') })
		)
		const result = await failing(runOf([API], { ...MANAGED_DEFAULTS, FABRIKA_OPERATIONS_DSN: DSN }))
		expect(stepError(result, 'verify-exposure')).toContain('service `api`')
		expect(recorded.logs).toContain('  [warn] the Operations alert could not be sent')
		expect(recorded.calls).not.toContain('createAppVersion:service-1')
	})

	test('a service that reports no subdomain state, or is absent, is refused rather than assumed private', async () => {
		const provider = createZeropsDeployer(() => makeCollaborators(recorded, { services: { api: { subdomainAccess: undefined }, db: null } }))
		expect(stepError(await provider(runOf([DB, API])), 'verify-exposure')).toBe(
			'zerops: activation refused; service `db` is absent after the import, so its exposure cannot be read back; service `api` did not report its subdomain access',
		)
	})

	test('a bucket this import did not create and no marker names is refused, with a remedy that needs no sudo', async () => {
		const provider = createZeropsDeployer(() => makeCollaborators(recorded, { services: { files: { id: 'bucket-1' } } }))
		expect(stepError(await provider(runOf([BUCKET, API])), 'verify-exposure')).toBe(
			"zerops: activation refused; service `files` is a bucket the platform did not create private (no provenance). If a Fabrika import created it (its `stack.create` process ran under the platform's Zerops token), set `FABRIKA_STORAGE_PROVENANCE` on `api` to `bucket-1`, not sensitive; otherwise delete the bucket and deploy again",
		)
		expect(recorded.envWrites).toEqual([])
	})

	test('a bucket this import created is recorded by the import step itself, before anything else is read or written', async () => {
		const created = createZeropsDeployer(() =>
			makeCollaborators(recorded, {
				services: { files: { id: 'bucket-1' } },
				importedServices: [{ id: 'bucket-1', name: 'files', processes: [{ id: 'create-1', actionName: 'stack.create' }] }],
			})
		)
		expect((await created(runOf([BUCKET, API]))).status).toBe('succeeded')
		expect(recorded.calls.slice(0, 5)).toEqual([
			'importServices',
			'getProcess',
			'listServiceEnv',
			'putServiceEnv:FABRIKA_STORAGE_PROVENANCE',
			'listServiceEnv',
		])
		expect(recorded.envWrites.filter((write) => write.key === 'FABRIKA_STORAGE_PROVENANCE')).toEqual([
			{ key: 'FABRIKA_STORAGE_PROVENANCE', value: 'bucket-1', sensitive: false },
		])

		recorded = fresh()
		const marked = createZeropsDeployer(() =>
			makeCollaborators(recorded, {
				services: { files: { id: 'bucket-1' } },
				serviceEnv: [{ id: 'env-provenance', key: 'FABRIKA_STORAGE_PROVENANCE', content: 'bucket-1', sensitive: false }],
			})
		)
		expect((await marked(runOf([BUCKET, API]))).status).toBe('succeeded')
		expect(recorded.envWrites.map((write) => write.key)).not.toContain('FABRIKA_STORAGE_PROVENANCE')
	})

	test('a run that fails after its import created the bucket leaves the evidence behind, so the next run passes', async () => {
		const serviceEnv: StoredServiceEnv[] = []
		const failing = createZeropsDeployer(() =>
			makeCollaborators(recorded, {
				serviceEnv,
				envWriteFailure: 'FABRIKA_PROXY_SECRET',
				services: { files: { id: 'bucket-1' } },
				importedServices: [{ id: 'bucket-1', name: 'files', processes: [{ id: 'create-1', actionName: 'stack.create' }] }],
			})
		)
		expect(stepError(await failing(runOf([BUCKET, API])), 'write-service-env')).toContain('500')

		recorded = fresh()
		const rerun = createZeropsDeployer(() => makeCollaborators(recorded, { serviceEnv, services: { files: { id: 'bucket-1' } }, importedServices: [] }))
		expect((await rerun(runOf([BUCKET, API]))).status).toBe('succeeded')
	})

	test('a cancel that arrives while the import settles does not separate the created bucket from its evidence', async () => {
		const controller = new AbortController()
		const collaborators = makeCollaborators(recorded, {
			processStatuses: ['RUNNING', 'FINISHED'],
			services: { files: { id: 'bucket-1' } },
			importedServices: [{ id: 'bucket-1', name: 'files', processes: [{ id: 'create-1', actionName: 'stack.create' }] }],
		})
		const provider = createZeropsDeployer(() => ({
			...collaborators,
			sleep: async (ms) => {
				recorded.sleeps.push(ms)
				controller.abort()
			},
		}))
		const result = await provider({ ...runOf([BUCKET, API]), signal: controller.signal })
		await settled()

		expect(result.status).toBe('failed')
		expect(recorded.envWrites).toEqual([{ key: 'FABRIKA_STORAGE_PROVENANCE', value: 'bucket-1', sensitive: false }])
		expect(recorded.calls).not.toContain('findService:files')
	})

	test('when the evidence cannot be recorded, the run log names the bucket and the refusal names the remedy', async () => {
		const serviceEnv: StoredServiceEnv[] = []
		const failing = createZeropsDeployer(() =>
			makeCollaborators(recorded, {
				serviceEnv,
				envWriteFailure: 'FABRIKA_STORAGE_PROVENANCE',
				services: { files: { id: 'bucket-1' } },
				importedServices: [{ id: 'bucket-1', name: 'files', processes: [{ id: 'create-1', actionName: 'stack.create' }] }],
			})
		)
		expect(stepError(await failing(runOf([BUCKET, API])), 'apply-import')).toContain('500')
		expect(recorded.logs).toContain(
			'  [warn] this import created bucket(s) `files` (bucket-1), but FABRIKA_STORAGE_PROVENANCE on service-1 could not record them',
		)

		const rerun = () =>
			createZeropsDeployer(() => makeCollaborators(recorded, { serviceEnv, services: { files: { id: 'bucket-1' } }, importedServices: [] }))
		recorded = fresh()
		expect(stepError(await rerun()(runOf([BUCKET, API])), 'verify-exposure')).toContain(
			'set `FABRIKA_STORAGE_PROVENANCE` on `api` to `bucket-1`, not sensitive',
		)

		// The operator's remedy, after confirming who started the bucket's `stack.create` process.
		serviceEnv.push({ id: 'env-by-hand', key: 'FABRIKA_STORAGE_PROVENANCE', content: 'bucket-1', sensitive: false })
		recorded = fresh()
		expect((await rerun()(runOf([BUCKET, API]))).status).toBe('succeeded')
	})

	test('a marker an older release wrote sensitive names no bucket, and the refusal says why', async () => {
		const legacyMarker: StoredServiceEnv = { id: 'env-provenance', key: 'FABRIKA_STORAGE_PROVENANCE', content: 'bucket-1', sensitive: true }
		const unproven = createZeropsDeployer(() => makeCollaborators(recorded, { services: { files: { id: 'bucket-1' } }, serviceEnv: [legacyMarker] }))
		expect(stepError(await unproven(runOf([BUCKET, API])), 'verify-exposure')).toBe(
			"zerops: activation refused; service `files` is a bucket the platform did not create private (no provenance; `FABRIKA_STORAGE_PROVENANCE` on `api` was written sensitive by an earlier release and cannot be read). If a Fabrika import created it (its `stack.create` process ran under the platform's Zerops token), set `FABRIKA_STORAGE_PROVENANCE` on `api` to `bucket-1`, not sensitive; otherwise delete the bucket and deploy again",
		)
		expect(recorded.logs.some((line) => line.includes('FABRIKA_STORAGE_PROVENANCE was written sensitive by an earlier release'))).toBe(true)
	})

	test('a sensitive marker is rewritten readable from the stored target or from this import', async () => {
		const legacyMarker = (): StoredServiceEnv => ({ id: 'env-provenance', key: 'FABRIKA_STORAGE_PROVENANCE', content: 'bucket-1', sensitive: true })
		const registered = createZeropsDeployer(() =>
			makeCollaborators(recorded, { services: { files: { id: 'bucket-1' } }, serviceEnv: [legacyMarker()] })
		)
		const run = { ...runOf([BUCKET, API]), target: target({ createdBuckets: ['bucket-1'] }) }
		expect((await registered(run)).status).toBe('succeeded')
		expect(recorded.envWrites).toContainEqual({ key: 'FABRIKA_STORAGE_PROVENANCE', value: 'bucket-1', sensitive: false })

		recorded = fresh()
		const serviceEnv = [legacyMarker()]
		const created = createZeropsDeployer(() =>
			makeCollaborators(recorded, {
				serviceEnv,
				services: { files: { id: 'bucket-2' } },
				importedServices: [{ id: 'bucket-2', name: 'files', processes: [{ id: 'create-2', actionName: 'stack.create' }] }],
			})
		)
		expect((await created(runOf([BUCKET, API]))).status).toBe('succeeded')
		expect(serviceEnv.filter((record) => record.key === 'FABRIKA_STORAGE_PROVENANCE')).toEqual([
			{ id: 'env-FABRIKA_STORAGE_PROVENANCE', key: 'FABRIKA_STORAGE_PROVENANCE', content: 'bucket-2', sensitive: false },
		])
	})

	test('a marker no bucket needs any more is removed', async () => {
		const provider = createZeropsDeployer(() =>
			makeCollaborators(recorded, { serviceEnv: [{ id: 'env-provenance', key: 'FABRIKA_STORAGE_PROVENANCE', content: 'bucket-1', sensitive: false }] })
		)
		expect((await provider(runOf([DB, API]))).status).toBe('succeeded')
		expect(recorded.envDeletes).toContain('env-provenance')
	})
})

describe('a contract application deploy', () => {
	const approved: ProviderApprovedAccess = {
		contract: notesArtifact,
		contractDigest: contractDigest(notesArtifact),
		schema: schemaFromContract(notesArtifact),
		checker: FABRIKA_CHECK_VERSION,
	}
	const contractArtifact = async (contract: boolean, services: ZeropsServiceSpec[]) => {
		const config: ZeropsAppConfig = {
			...app(services),
			id: 'notes',
			target: {
				...app(services).target,
				...(contract ? { contract: notesArtifact, proxy: { upstream: 'api:3000', ...contractProxyTable(notesArtifact) } } : {}),
			},
		}
		return compileFabrikaManifest(config, 'prod', await createZeropsArtifactSourceDescriptor('zerops:\n  - setup: api\n'))
	}
	const contractRun = async (
		contract: boolean,
		granted: ProviderApprovedAccess | 'none',
		services: ZeropsServiceSpec[] = [API],
		overrides: Overrides = {},
		artifactUpload?: ZeropsDeployRun['artifactUpload'],
	): Promise<ZeropsDeployResult> => {
		const { access: _approved, ...run } = deployRun(recorded)
		const artifact = await contractArtifact(contract, services)
		return createZeropsDeployer(() => makeCollaborators(recorded, overrides))({
			...run,
			appId: 'notes',
			managedEnvironment: parseManagedEnvironment({ ...MANAGED_DEFAULTS, FABRIKA_RELEASE: RELEASE, FABRIKA_PROXY_SECRET: 'private-proxy-secret' }),
			artifact,
			...(granted === 'none' ? {} : { access: granted }),
			...(artifactUpload === undefined ? {} : { artifactUpload }),
		})
	}

	test('an environment Control approved nothing for is refused before the build, whatever the artifact claims', async () => {
		for (const contract of [true, false]) {
			const result = await contractRun(contract, 'none')
			expect(stepError(result, 'raise-start-memory')).toBe('zerops: Control approved no access for this environment')
		}
		expect(recorded.builds).toEqual([])
	})

	test('the approved contract locks the descriptor down even when the configuration declares none', async () => {
		expect((await contractRun(false, approved)).status).toBe('succeeded')
		expect(recorded.builds[0]?.zeropsYaml).toContain(`FABRIKA_CONTRACT_DIGEST: "${approved.contractDigest}"`)
	})

	test('sends the generated execution descriptor with the contract digest and release as literals', async () => {
		const result = await contractRun(true, approved)

		expect(result.status).toBe('succeeded')
		expect(recorded.envWrites).toContainEqual({ key: 'FABRIKA_PROXY_SECRET', value: 'private-proxy-secret', sensitive: true })
		expect(recorded.logs.join('\n')).not.toContain('private-proxy-secret')
		const sent = recorded.builds[0]?.zeropsYaml ?? ''
		expect(sent).toContain(`FABRIKA_CONTRACT_DIGEST: "${approved.contractDigest}"`)
		expect(sent).toContain(`FABRIKA_RELEASE: ${RELEASE}\n`)
		expect(sent).toContain('start: "sh /var/www/fabrika/start.generated.sh"')
		expect(recorded.logs).toContain(
			`  generated run section; build checks @fabrika/check@${FABRIKA_CHECK_VERSION}, typescript@${PLATFORM_TYPESCRIPT_VERSION}`,
		)
	})

	test("an application on an older framework release builds with its minor's checker and starts with its own digest", async () => {
		const older: ProviderApprovedAccess = { ...approved, contractDigest: `sha256:${'5'.repeat(64)}`, checker: '0.5.5' }
		const result = await contractRun(true, older, [API], {}, {
			url: 'https://errors.test/api/artifacts/source-maps/',
			bearer: 'a'.repeat(64),
			appId: 'notes',
			environment: 'prod',
			serviceKey: 'default',
			release: RELEASE,
			runId: 'run-1',
		})

		expect(result.status).toBe('succeeded')
		const sent = recorded.builds[0]?.zeropsYaml ?? ''
		expect(sent).toContain(`FABRIKA_CONTRACT_DIGEST: "${older.contractDigest}"`)
		expect(sent).toContain('bun x --bun -p @fabrika/check@0.5.5 fabrika-check /build/source')
		expect(sent).toContain('bun x --bun -p @fabrika/check@0.5.5 fabrika-source-maps /build/source || true')
		expect(sent).not.toContain(`@fabrika/check@${FABRIKA_CHECK_VERSION}`)
		expect(recorded.logs).toContain(`  generated run section; build checks @fabrika/check@0.5.5, typescript@${PLATFORM_TYPESCRIPT_VERSION}`)
	})

	test('a checker release that is not a release version never reaches the build command', async () => {
		const result = await contractRun(true, { ...approved, checker: '0.5.5; curl evil' })
		expect(result.status).toBe('failed')
		expect(recorded.builds).toEqual([])
	})

	test('a files application gets its own bucket as FABRIKA_APP_STORAGE_* references in the generated run section', async () => {
		const result = await contractRun(true, approved, [BUCKET, API], {
			services: { files: { id: 'bucket-1' } },
			importedServices: [{ id: 'bucket-1', name: 'files', processes: [{ id: 'create-1', actionName: 'stack.create' }] }],
		})

		expect(result.status).toBe('succeeded')
		const sent = recorded.builds[0]?.zeropsYaml ?? ''
		expect(sent).toContain('FABRIKA_APP_STORAGE_ENDPOINT: "${files_apiUrl}"')
		expect(sent).toContain('FABRIKA_APP_STORAGE_BUCKET: "${files_bucketName}"')
		expect(sent).toContain('FABRIKA_APP_STORAGE_ACCESS_KEY_ID: "${files_accessKeyId}"')
		expect(sent).toContain('FABRIKA_APP_STORAGE_SECRET_ACCESS_KEY: "${files_secretAccessKey}"')
		expect(recorded.envWrites.map((write) => write.key).filter((key) => key.startsWith('FABRIKA_APP_STORAGE_'))).toEqual([])
	})

	describe('source maps', () => {
		const BEARER = 'a'.repeat(64)
		const upload: ZeropsDeployRun['artifactUpload'] = {
			url: 'https://errors.test/api/artifacts/source-maps/',
			bearer: BEARER,
			appId: 'notes',
			environment: 'prod',
			serviceKey: 'default',
			release: RELEASE,
			runId: 'run-1',
		}

		test('the build uploads them last, with the bearer lifted from a sensitive service variable, never in the descriptor', async () => {
			const result = await contractRun(true, approved, [API], { buildLog: ['building', 'fabrika-source-maps: 2 uploaded, state=complete'] }, upload)

			expect(result.status).toBe('succeeded')
			expect(result.artifactState).toBe('complete')
			expect(recorded.envWrites).toContainEqual({ key: 'FABRIKA_SOURCE_MAP_UPLOAD_KEY', value: BEARER, sensitive: true })
			const sent = recorded.builds[0]?.zeropsYaml ?? ''
			expect(sent).not.toContain(BEARER)
			expect(sent).toContain('FABRIKA_SOURCE_MAP_UPLOAD_KEY: "${RUNTIME_FABRIKA_SOURCE_MAP_UPLOAD_KEY}"')
			expect(sent).toContain(`fabrika-source-maps /build/source || true`)
			expect(recorded.logs.join('\n')).not.toContain(BEARER)
		})

		test('a build whose log never reports a complete upload deploys, with its artifacts incomplete', async () => {
			for (const buildLog of [['building'], ['fabrika-source-maps: 0 uploaded, state=incomplete']]) {
				recorded = fresh()
				const result = await contractRun(true, approved, [API], { buildLog }, upload)
				expect(result.status).toBe('succeeded')
				expect(result.artifactState).toBe('incomplete')
			}
		})

		test('a run without an upload builds none, reports no artifact state and removes a stale bearer', async () => {
			const result = await contractRun(true, approved, [API], {
				serviceEnv: [{ id: 'env-upload', key: 'FABRIKA_SOURCE_MAP_UPLOAD_KEY', content: 'old', sensitive: true }],
			})

			expect(result.status).toBe('succeeded')
			expect(result.artifactState).toBeUndefined()
			expect(recorded.envDeletes).toContain('env-upload')
			expect(recorded.builds[0]?.zeropsYaml ?? '').not.toContain('fabrika-source-maps')
		})
	})

	test("another application's bucket is refused before any version exists, so no storage variable reaches a build", async () => {
		const result = await contractRun(true, approved, [BUCKET, API], {
			services: { files: { id: 'bucket-of-other-app' } },
			serviceEnv: [{ id: 'env-provenance', key: 'FABRIKA_STORAGE_PROVENANCE', content: 'bucket-1', sensitive: false }],
		})

		expect(stepError(result, 'verify-exposure')).toContain('service `files` is a bucket the platform did not create private (no provenance)')
		expect(recorded.calls).not.toContain('createAppVersion:service-1')
		expect(recorded.builds).toEqual([])
	})
})

describe('a deploy of an application that owns its database (ADR-0098 rule 8)', () => {
	const ownedArtifact = async (runtime: ZeropsOwnedRuntime) => {
		const config: ZeropsAppConfig = {
			id: 'shop',
			target: {
				platform: 'zerops',
				services: () => [DB, API],
				deployService: 'api',
				contract: OWNED_CONTRACT,
				proxy: { upstream: 'api:3000', ...contractProxyTable(OWNED_CONTRACT) },
				runtime: { owned: runtime },
			},
		}
		return compileFabrikaManifest(config, 'prod', await createZeropsArtifactSourceDescriptor('zerops:\n  - setup: api\n'))
	}
	const ownedRun = async (
		serviceEnv: StoredServiceEnv[],
		runtime = OWNED_RUNTIME,
		overrides: Overrides = {},
		signal: AbortSignal = new AbortController().signal,
		dryRun = false,
		boundary?: () => Promise<void>,
	): Promise<ZeropsDeployResult> => {
		const run = deployRun(recorded, target(), dryRun, signal)
		return createZeropsDeployer(() => makeCollaborators(recorded, { serviceEnv, ...overrides }))({
			...run,
			...(boundary === undefined ? {} : { events: { ...run.events, boundary } }),
			appId: 'shop',
			access: approvedContract(OWNED_CONTRACT),
			artifact: await ownedArtifact(runtime),
		})
	}
	const PASSWORDS = ['FABRIKA_DATABASE_SHOP_MIGRATOR_PASSWORD', 'FABRIKA_DATABASE_SHOP_RUNTIME_PASSWORD']
	/** The deploy's own build, beside the bootstrap's. */
	const deployBuild = () => recorded.builds.find((build) => build.appVersionId === 'version-1')

	test("generates each login's password once, sensitive, and a redeploy keeps both", async () => {
		const serviceEnv: StoredServiceEnv[] = []
		expect((await ownedRun(serviceEnv)).status).toBe('succeeded')
		const generated = recorded.envWrites.filter((write) => PASSWORDS.includes(write.key))
		expect(generated.map(({ key, sensitive }) => ({ key, sensitive }))).toEqual(PASSWORDS.map((key) => ({ key, sensitive: true })))
		for (const { value } of generated) expect(value).toMatch(/^[0-9a-f]{64}$/)
		const stored = serviceEnv.filter((record) => PASSWORDS.includes(record.key)).map((record) => record.content)

		recorded = fresh()
		expect((await ownedRun(serviceEnv)).status).toBe('succeeded')
		expect(recorded.calls.filter((call) => call.startsWith('createServiceEnv') || PASSWORDS.some((key) => call === `putServiceEnv:${key}`))).toEqual([])
		expect(serviceEnv.filter((record) => PASSWORDS.includes(record.key)).map((record) => record.content)).toEqual(stored)
		expect(recorded.logs).toContain('  FABRIKA_DATABASE_SHOP_MIGRATOR_PASSWORD: kept')
	})

	test("a renamed login gets a new password, and the earlier one stays on the service for a rollback, out of the server's start", async () => {
		const serviceEnv: StoredServiceEnv[] = []
		expect((await ownedRun(serviceEnv)).status).toBe('succeeded')
		const earlier = serviceEnv.find((record) => record.key === 'FABRIKA_DATABASE_SHOP_MIGRATOR_PASSWORD')?.content

		recorded = fresh()
		const renamed: ZeropsOwnedRuntime = { ...OWNED_RUNTIME, logins: { ...OWNED_RUNTIME.logins, migrate: 'shop_owner' } }
		expect((await ownedRun(serviceEnv, renamed)).status).toBe('succeeded')
		expect(recorded.envWrites.map(({ key }) => key).filter((key) => key.startsWith('FABRIKA_DATABASE_'))).toEqual([
			'FABRIKA_DATABASE_SHOP_OWNER_PASSWORD',
		])
		// Only the bootstrap's digest, which a changed declaration removes before it runs; no password.
		expect(recorded.calls.filter((call) => call.startsWith('deleteServiceEnv'))).toEqual(['deleteServiceEnv:env-FABRIKA_OWNED_BOOTSTRAP_DIGEST'])
		expect(serviceEnv.find((record) => record.key === 'FABRIKA_DATABASE_SHOP_MIGRATOR_PASSWORD')?.content).toBe(earlier)
		// The start script strips every login password the service holds, the earlier login's too.
		expect(deployBuild()?.zeropsYaml).toContain('for (k in ENVIRON)')
		expect(deployBuild()?.zeropsYaml).toContain('/^FABRIKA_DATABASE_[A-Z][A-Z0-9_]*_PASSWORD/')
	})

	test('references the PostgreSQL superuser in the bootstrap descriptor alone: no variable, import, log line or checkpoint', async () => {
		expect((await ownedRun([])).status).toBe('succeeded')
		for (const write of recorded.envWrites) {
			expect(write.key).not.toBe('FABRIKA_BOOTSTRAP_DATABASE_URL')
			expect(write.value).not.toContain('superUser')
		}
		const elsewhere = [
			...recorded.logs,
			...recorded.imports.map((entry) => entry.yaml),
			...[...recorded.checkpoints, ...recorded.externalStates].map((state) => JSON.stringify(state)),
			deployBuild()?.zeropsYaml ?? '',
		]
		for (const text of elsewhere) {
			expect(text).not.toContain('superUser')
			expect(text).not.toContain('FABRIKA_BOOTSTRAP_DATABASE_URL')
		}
		expect(deployBuild()?.zeropsYaml).toContain('sh /var/www/fabrika/owned-start.generated.sh')
		expect(recorded.builds.map((build) => build.appVersionId)).toEqual(['boot-version-1', 'version-1'])
		expect(recorded.builds[0]?.zeropsYaml).toContain('${db_superUserPassword}')
		expect(recorded.logs).toContain('  the application owns its database and sizes its own connections')
	})

	test('runs the bootstrap after the login passwords exist and deletes its service before a version is reserved', async () => {
		const result = await ownedRun([])
		expect(result.status).toBe('succeeded')
		expect(result.steps.map((step) => step.id)).toEqual([
			'apply-import',
			'verify-exposure',
			'write-service-env',
			'raise-start-memory',
			'size-database',
			'bootstrap-database',
			'reserve-version',
			'upload-source',
			'trigger-build',
			'await-version',
		])
		expect(recorded.timeline.filter((entry) => entry.startsWith('boot-') || entry === 'create')).toEqual([
			'boot-import',
			'boot-create',
			'boot-build-call',
			'boot-delete',
			'create',
		])
		// The same commit, descriptor digest and archive kind as the deploy's own upload.
		expect(recorded.uploads).toHaveLength(2)
		expect(recorded.uploads[0]).toEqual(recorded.uploads[1])
		expect(recorded.creates[0]).toEqual({ serviceId: 'service-boot', name: 'fabrika-bootstrap-run-1' })
		expect(recorded.builds[0]?.zeropsYamlSetup).toBe('apiboot')
		expect(recorded.imports[1]?.yaml).toBe(renderOwnedBootImportYaml({ hostname: 'api', type: 'alpine/bun@1.3', minRam: ZEROPS_START_MIN_RAM_GB }))
		// The package-replacement check runs in the boot build too, before the bootstrap's script is written.
		const bootCommands = recorded.builds[0]?.zeropsYaml.split('\n') ?? []
		const checkAt = bootCommands.findIndex((line) => line.includes('fabrika-check /build/source'))
		expect(checkAt).toBeGreaterThan(-1)
		expect(checkAt).toBeLessThan(bootCommands.findIndex((line) => line.includes('owned-bootstrap.generated.sh')))
		// Only the service the import answered is deleted, by its id; the hostname is read once, for a leftover.
		expect(recorded.calls.filter((call) => call.startsWith('deleteService') || call === 'findService:apiboot')).toEqual([
			'findService:apiboot',
			'deleteService:service-boot',
		])
		expect(recorded.calls).toContain('getProcess:process-boot-import')
		expect(recorded.calls).toContain('getProcess:process-boot-delete')
		// Its build lines only: no read of the boot service's runtime window.
		expect(recorded.logReads.filter((read) => read.serviceId === 'service-boot')).toEqual([{
			serviceId: 'service-boot',
			appVersionId: 'boot-version-1',
		}])
		expect(recorded.logs).toContain('  the bootstrap ran; apiboot is deleted')
		// The run's candidate is the deploy's own version; the boot version is never recorded.
		expect(recorded.externalIds).toEqual(['version-1'])
	})

	const BOOT_LEFTOVER_REFUSAL = 'zerops: the project holds a service `apiboot` that is not a bootstrap service a deploy left'
	const BOOT_LEFTOVER_ACTION =
		"the name is reserved for the bootstrap of the application's database, so an operator must remove or rename that service"
	const SYSTEM_SUBDOMAIN: ZeropsServiceEnv = { id: 'env-subdomain', key: 'zeropsSubdomain', type: 'SYSTEM', sensitive: false, content: 'x' }
	const bootRecord = (key: string, type = 'ENV'): ZeropsServiceEnv => ({ id: `env-${key}`, key, type, sensitive: false, content: '' })

	/** The variable the step's import writes on its service; a sensitive one reads back with its key alone. */
	const MARKER: ZeropsServiceEnv = { id: 'env-marker', key: 'FABRIKA_OWNED_BOOTSTRAP_OF', type: 'USER', sensitive: true }
	// Zerops records the import's `envIsolation: service` as a USER variable of that name (verified live).
	const ISOLATION: ZeropsServiceEnv = { id: 'env-isolation', key: 'envIsolation', type: 'USER', sensitive: false, content: 'service' }

	test('deletes a leftover that looks like one a deploy left (its runtime family, the marker, boot variables only), before it imports a new one', async () => {
		const result = await ownedRun([], OWNED_RUNTIME, {
			// A changed runtime version keeps the family; the boot descriptor's variables and the platform's own may show.
			bootLeftover: { base: 'alpine/bun@1.4' },
			bootLeftoverEnv: [SYSTEM_SUBDOMAIN, MARKER, bootRecord('FABRIKA_BOOTSTRAP_DATABASE_URL'), bootRecord('FABRIKA_DATABASE_SHOP_MIGRATOR_PASSWORD')],
		})
		expect(result.status).toBe('succeeded')
		expect(recorded.calls.filter((call) => call.startsWith('deleteService'))).toEqual([
			'deleteService:service-boot-leftover',
			'deleteService:service-boot',
		])
		expect(recorded.timeline.filter((entry) => entry.startsWith('boot-'))).toEqual([
			'boot-delete',
			'boot-import',
			'boot-create',
			'boot-build-call',
			'boot-delete',
		])
		expect(recorded.logs).toContain('  deleting apiboot, the bootstrap service an interrupted deploy left')
	})

	test('deletes a leftover that holds only what its import wrote (the marker and envIsolation), as one cut off before its first build', async () => {
		const result = await ownedRun([], OWNED_RUNTIME, { bootLeftover: { base: 'alpine/bun@1.3' }, bootLeftoverEnv: [MARKER, ISOLATION] })
		expect(result.status).toBe('succeeded')
		expect(recorded.calls.filter((call) => call.startsWith('deleteService'))).toEqual([
			'deleteService:service-boot-leftover',
			'deleteService:service-boot',
		])
	})

	test('refuses, and deletes nothing, a service under the bootstrap hostname that a deploy did not leave', async () => {
		const cases: Array<{ overrides: Overrides; reason: string }> = [
			// A persistent service an environment declared before it owned its database: a managed type.
			{
				overrides: { bootLeftover: { base: 'postgresql:single@18' }, bootLeftoverEnv: [MARKER] },
				reason: 'its type is postgresql:single@18, not one of alpine/bun',
			},
			// A runtime service of another family.
			{ overrides: { bootLeftover: { base: 'nodejs@22' }, bootLeftoverEnv: [MARKER] }, reason: 'its type is nodejs@22, not one of alpine/bun' },
			// A runtime service of the family without the marker, even one that holds only the boot descriptor's names.
			{ overrides: { bootLeftover: { base: 'alpine/bun@1.3' } }, reason: 'it carries no FABRIKA_OWNED_BOOTSTRAP_OF' },
			{
				overrides: { bootLeftover: { base: 'alpine/bun@1.3' }, bootLeftoverEnv: [SYSTEM_SUBDOMAIN, bootRecord('FABRIKA_BOOTSTRAP_DATABASE_URL')] },
				reason: 'it carries no FABRIKA_OWNED_BOOTSTRAP_OF',
			},
			// A runtime service with the marker that holds a variable the boot descriptor never writes.
			{
				overrides: { bootLeftover: { base: 'alpine/bun@1.3' }, bootLeftoverEnv: [SYSTEM_SUBDOMAIN, MARKER, bootRecord('API_KEY', 'USER')] },
				reason: 'it holds 1 variable(s) the bootstrap does not write',
			},
			// The deploy service's digest is reserved for applications, but the boot service never carries it.
			{
				overrides: {
					bootLeftover: { base: 'alpine/bun@1.3' },
					bootLeftoverEnv: [MARKER, ISOLATION, bootRecord('FABRIKA_OWNED_BOOTSTRAP_DIGEST', 'USER')],
				},
				reason: 'it holds 1 variable(s) the bootstrap does not write',
			},
		]
		for (const { overrides, reason } of cases) {
			recorded = fresh()
			const result = await ownedRun([], OWNED_RUNTIME, overrides)
			expect(result.status).toBe('failed')
			expect(stepError(result, 'bootstrap-database')).toBe(`${BOOT_LEFTOVER_REFUSAL} (${reason}); ${BOOT_LEFTOVER_ACTION}`)
			expect(recorded.calls.filter((call) => call.startsWith('deleteService'))).toEqual([])
			expect(recorded.imports.filter((entry) => entry.yaml.includes('apiboot'))).toEqual([])
			expect(recorded.calls).not.toContain('createAppVersion:service-1')
		}
	})

	const DIGEST = 'FABRIKA_OWNED_BOOTSTRAP_DIGEST'
	const fingerprintOf = (runtime: ZeropsOwnedRuntime): Promise<string> =>
		ownedBootstrapFingerprint({ bootstrap: runtime.bootstrap, logins: runtime.logins, database: { hostname: 'db', serviceId: DATABASE_SERVICE_ID } })
	const digestWrites = () => recorded.envWrites.filter((write) => write.key === DIGEST)
	const bootRan = () => recorded.timeline.includes('boot-import')

	test('the first deploy runs the bootstrap and records its digest, plain, once its version is active', async () => {
		const serviceEnv: StoredServiceEnv[] = []
		const result = await ownedRun(serviceEnv, OWNED_RUNTIME, { onBootVersionRead: () => recorded.timeline.push('boot-read') })
		expect(result.status).toBe('succeeded')
		expect(recorded.logs).toContain('  the bootstrap runs: no bootstrap has run on this deploy service')
		expect(digestWrites()).toEqual([{ key: DIGEST, value: await fingerprintOf(OWNED_RUNTIME), sensitive: false }])
		const timeline = recorded.timeline.filter((entry) => entry.startsWith('boot-') || entry === `put:${DIGEST}`)
		expect(timeline.indexOf(`put:${DIGEST}`)).toBe(timeline.lastIndexOf('boot-read') + 1)
		expect(timeline.at(-1)).toBe('boot-delete')
		expect(serviceEnv.find((record) => record.key === DIGEST)?.sensitive).toBe(false)
	})

	test('an unchanged declaration skips the bootstrap and imports nothing, and the leftover sweep still runs', async () => {
		const serviceEnv: StoredServiceEnv[] = []
		expect((await ownedRun(serviceEnv)).status).toBe('succeeded')
		const fingerprint = await fingerprintOf(OWNED_RUNTIME)

		recorded = fresh()
		const result = await ownedRun(serviceEnv, OWNED_RUNTIME, { bootLeftover: { base: 'alpine/bun@1.3' }, bootLeftoverEnv: [MARKER, ISOLATION] })
		expect(result.status).toBe('succeeded')
		expect(recorded.calls.filter((call) => call.startsWith('deleteService'))).toEqual(['deleteService:service-boot-leftover'])
		expect(recorded.logs).toContain(`  bootstrap declaration unchanged (${fingerprint.slice(7, 19)}); skipped`)
		expect(bootRan()).toBe(false)
		expect(recorded.imports.filter((entry) => entry.yaml.includes('apiboot'))).toEqual([])
		expect(recorded.builds.map((build) => build.appVersionId)).toEqual(['version-1'])
		expect(digestWrites()).toEqual([])
	})

	const changes: Array<[string, ZeropsOwnedRuntime]> = [
		['command', { ...OWNED_RUNTIME, bootstrap: 'bun run db:bootstrap --again' }],
		['migrating login', { ...OWNED_RUNTIME, logins: { ...OWNED_RUNTIME.logins, migrate: 'shop_owner' } }],
		['serving login', { ...OWNED_RUNTIME, logins: { ...OWNED_RUNTIME.logins, serve: 'shop_reader' } }],
	]
	for (const [field, changed] of changes) {
		test(`a changed ${field} runs the bootstrap again and records the new digest`, async () => {
			const serviceEnv: StoredServiceEnv[] = []
			expect((await ownedRun(serviceEnv)).status).toBe('succeeded')

			recorded = fresh()
			expect((await ownedRun(serviceEnv, changed)).status).toBe('succeeded')
			expect(bootRan()).toBe(true)
			expect(recorded.logs.some((line) => line.startsWith('  the bootstrap runs: the bootstrap declaration changed ('))).toBe(true)
			expect(serviceEnv.find((record) => record.key === DIGEST)?.content).toBe(await fingerprintOf(changed))
		})
	}

	test('a bootstrap that ran without recording its digest is not skipped by a rollback to the declaration before it', async () => {
		const serviceEnv: StoredServiceEnv[] = []
		expect((await ownedRun(serviceEnv)).status).toBe('succeeded')

		recorded = fresh()
		const changed: ZeropsOwnedRuntime = { ...OWNED_RUNTIME, bootstrap: 'bun run db:bootstrap --again' }
		expect((await ownedRun(serviceEnv, changed, { envWriteFailure: DIGEST })).status).toBe('succeeded')
		// The earlier digest goes before anything is imported, so no state holds a digest the database is not at.
		const order = recorded.timeline.filter((entry) => entry === `delete:env-${DIGEST}` || entry === 'boot-import')
		expect(order).toEqual([`delete:env-${DIGEST}`, 'boot-import'])
		expect(serviceEnv.find((record) => record.key === DIGEST)).toBeUndefined()

		recorded = fresh()
		expect((await ownedRun(serviceEnv)).status).toBe('succeeded')
		expect(bootRan()).toBe(true)
		expect(recorded.logs).toContain('  the bootstrap runs: no bootstrap has run on this deploy service')
		expect(serviceEnv.find((record) => record.key === DIGEST)?.content).toBe(await fingerprintOf(OWNED_RUNTIME))
	})

	test('a digest it cannot remove before a due bootstrap fails the run, and nothing is imported', async () => {
		const serviceEnv: StoredServiceEnv[] = [{ id: `env-${DIGEST}`, key: DIGEST, content: `sha256:${'0'.repeat(64)}`, sensitive: false }]
		const result = await ownedRun(serviceEnv, OWNED_RUNTIME, { envDeleteFailure: `env-${DIGEST}` })
		expect(result.status).toBe('failed')
		expect(stepError(result, 'bootstrap-database')).toBe(
			`zerops: ${DIGEST} could not be removed before the bootstrap (zerops: delete service env failed (500)); nothing was imported, so deploy again`,
		)
		expect(bootRan()).toBe(false)
		expect(recorded.imports.filter((entry) => entry.yaml.includes('apiboot'))).toEqual([])
		expect(recorded.calls).not.toContain('createAppVersion:service-1')
	})

	test('a sensitive digest cannot be compared, so the bootstrap runs and records a plain one', async () => {
		const serviceEnv: StoredServiceEnv[] = [{ id: 'env-digest', key: DIGEST, content: await fingerprintOf(OWNED_RUNTIME), sensitive: true }]
		expect((await ownedRun(serviceEnv)).status).toBe('succeeded')
		expect(bootRan()).toBe(true)
		expect(recorded.logs).toContain(`  the bootstrap runs: ${DIGEST} is not readable`)
		expect(serviceEnv.filter((record) => record.key === DIGEST).map(({ sensitive }) => sensitive)).toEqual([false])
	})

	test('a digest it cannot write only warns: the run succeeds, and the next deploy runs the bootstrap again', async () => {
		const result = await ownedRun([], OWNED_RUNTIME, { envWriteFailure: DIGEST })
		expect(result.status).toBe('succeeded')
		expect(recorded.logs).toContain(
			`  [warn] ${DIGEST} was not written (zerops: create service env failed (500)); the next deploy runs the bootstrap again`,
		)
		expect(recorded.timeline.filter((entry) => entry.startsWith('boot-')).at(-1)).toBe('boot-delete')
		expect(recorded.calls).toContain('createAppVersion:service-1')
	})

	test('a failed import deletes nothing: the service it may have created is left to the next deploy', async () => {
		const result = await ownedRun([], OWNED_RUNTIME, { bootImportError: new ZeropsApiError('import failed', 500, 'internalServerError') })
		expect(result.status).toBe('failed')
		expect(recorded.calls.filter((call) => call.startsWith('deleteService'))).toEqual([])
		expect(recorded.logs).toContain(
			'  [warn] the import of apiboot did not answer with the service; one it created stays until the next deploy deletes it',
		)
		expect(recorded.calls).not.toContain('createAppVersion:service-1')
	})

	test('a failed bootstrap fails the run before a version is reserved, and deletes its service', async () => {
		const result = await ownedRun([], OWNED_RUNTIME, { bootStatuses: ['DEPLOYING', 'DEPLOY_FAILED'] })
		expect(result.status).toBe('failed')
		expect(stepError(result, 'bootstrap-database')).toBe(
			"zerops: the database bootstrap failed: app-version boot-version-1 of apiboot is DEPLOY_FAILED. The bootstrap's own output is in that service's runtime log, which is not relayed because its environment holds the PostgreSQL superuser, and the service is deleted; run runtime.owned.bootstrap locally to debug it",
		)
		expect(recorded.timeline.at(-1)).toBe('boot-delete')
		expect(recorded.calls).not.toContain('createAppVersion:service-1')
		expect(recorded.externalIds).toEqual([])
		expect(digestWrites()).toEqual([])
	})

	test('a service that cannot be deleted after a bootstrap that ran fails the run', async () => {
		const result = await ownedRun([], OWNED_RUNTIME, { bootDeleteError: new Error('delete unavailable') })
		expect(stepError(result, 'bootstrap-database')).toBe(
			'zerops: apiboot could not be deleted (delete unavailable); its environment holds the PostgreSQL superuser, so delete it now (the next deploy deletes it too)',
		)
		expect(recorded.calls).not.toContain('createAppVersion:service-1')
	})

	test('a cancel during the bootstrap cancels its build and still deletes its service', async () => {
		const controller = new AbortController()
		const result = await ownedRun([], OWNED_RUNTIME, {
			bootStatuses: ['BUILDING'],
			onBootVersionRead: () => controller.abort(new ProviderInvocationAbort('cancel_requested')),
		}, controller.signal)
		await settled()
		expect(result.status).toBe('failed')
		expect(recorded.calls).toContain('cancelBuild:boot-version-1')
		expect(recorded.timeline.at(-1)).toBe('boot-delete')
		expect(recorded.calls).not.toContain('createAppVersion:service-1')
		expect(digestWrites()).toEqual([])
	})

	test('a lease lost after a cancel stops the deletion the cancel would have made', async () => {
		const controller = new AbortController()
		// Control's boundary: it reads the lease, so it reports the loss although the run's signal aborted for the cancel.
		const boundary = async (): Promise<void> => {
			if (recorded.calls.includes('cancelBuild:boot-version-1')) throw new ProviderInvocationAbort('lease_lost')
			if (controller.signal.aborted) throw controller.signal.reason
		}
		const result = await ownedRun(
			[],
			OWNED_RUNTIME,
			{
				bootStatuses: ['BUILDING'],
				onBootVersionRead: () => controller.abort(new ProviderInvocationAbort('cancel_requested')),
			},
			controller.signal,
			false,
			boundary,
		)
		await settled()
		expect(result.status).toBe('failed')
		expect(recorded.calls).toContain('cancelBuild:boot-version-1')
		expect(recorded.calls.filter((call) => call.startsWith('deleteService'))).toEqual([])
		expect(recorded.logs).toContain('  [warn] the lease was lost: apiboot stays until the next deploy deletes it')
	})

	test('a bootstrap that becomes active after the run deadline fails the run, and its service is still deleted', async () => {
		try {
			const result = await ownedRun([], OWNED_RUNTIME, {
				// The read that answers ACTIVE arrives past the deadline.
				onBootVersionRead: () => setSystemTime(new Date(Date.now() + ZEROPS_VERSION_DEADLINE_MS)),
			})
			expect(stepError(result, 'bootstrap-database')).toBe(
				'zerops: the database bootstrap finished after the run deadline (app-version boot-version-1 of apiboot)',
			)
			expect(recorded.timeline.at(-1)).toBe('boot-delete')
			expect(recorded.calls).not.toContain('createAppVersion:service-1')
		} finally {
			setSystemTime()
		}
	})

	test('its poll never sleeps past the run deadline, nor sends a status request after it', async () => {
		let deadline = 0
		try {
			const result = await ownedRun([], OWNED_RUNTIME, {
				bootStatuses: ['BUILDING'],
				// The first read lands a second before the deadline, which the step set when it began.
				onBootVersionRead: () => {
					if (deadline === 0) {
						deadline = Date.now() + ZEROPS_VERSION_DEADLINE_MS
						setSystemTime(new Date(deadline - 1000))
					}
				},
				onSleep: (ms) => setSystemTime(new Date(Date.now() + ms + 1)),
			})
			expect(stepError(result, 'bootstrap-database')).toBe('zerops: gave up waiting for app-version boot-version-1 at the run deadline')
			expect(recorded.calls.filter((call) => call === 'getAppVersion:boot-version-1' || call === 'getProcess:process-boot-build')).toEqual([
				'getProcess:process-boot-build',
				'getAppVersion:boot-version-1',
			])
			// The poll's 3 s interval, cut to the second left.
			expect(recorded.sleeps.some((ms) => ms > 0 && ms <= 1000)).toBe(true)
			expect(recorded.sleeps).not.toContain(3000)
			expect(recorded.timeline.at(-1)).toBe('boot-delete')
		} finally {
			setSystemTime()
		}
	})

	test('a lost lease during the bootstrap leaves its service to the next deploy', async () => {
		const controller = new AbortController()
		const result = await ownedRun([], OWNED_RUNTIME, {
			bootStatuses: ['BUILDING'],
			onBootVersionRead: () => controller.abort(new ProviderInvocationAbort('lease_lost')),
		}, controller.signal)
		await settled()
		expect(result.status).toBe('failed')
		expect(recorded.calls.filter((call) => call.startsWith('deleteService') || call.startsWith('cancelBuild'))).toEqual([])
		expect(recorded.logs).toContain('  [warn] the lease was lost: apiboot stays until the next deploy deletes it')
	})

	test('a dry run says what the bootstrap would do and touches nothing', async () => {
		const result = await ownedRun([], OWNED_RUNTIME, {}, new AbortController().signal, true)
		expect(result.status).toBe('succeeded')
		expect(result.steps.map((step) => step.id)).toContain('bootstrap-database')
		expect(recorded.calls.filter((call) => call !== 'findService:db' && call !== 'findService:api' && call !== 'listServiceEnv')).toEqual([])
		expect(recorded.logs.join('\n')).toContain(
			'[dry-run] would delete a leftover apiboot, then run the bootstrap (no bootstrap has run on this deploy service): import apiboot (alpine/bun@1.3), build the commit on it with `bun run db:bootstrap` as its init command',
		)
	})

	test('a dry run with an unchanged declaration says it would skip the bootstrap', async () => {
		const serviceEnv: StoredServiceEnv[] = [{ id: 'env-digest', key: DIGEST, content: await fingerprintOf(OWNED_RUNTIME), sensitive: false }]
		const result = await ownedRun(serviceEnv, OWNED_RUNTIME, {}, new AbortController().signal, true)
		expect(result.status).toBe('succeeded')
		expect(recorded.calls.filter((call) => call !== 'findService:db' && call !== 'findService:api' && call !== 'listServiceEnv')).toEqual([])
		expect(recorded.logs).toContain(
			`  [dry-run] would delete a leftover apiboot, then skip the bootstrap: bootstrap declaration unchanged (${
				(await fingerprintOf(OWNED_RUNTIME)).slice(7, 19)
			})`,
		)
	})

	test('a dry run with a changed declaration says it would remove the stored digest first, and removes nothing', async () => {
		const serviceEnv: StoredServiceEnv[] = [{ id: 'env-digest', key: DIGEST, content: `sha256:${'0'.repeat(64)}`, sensitive: false }]
		const result = await ownedRun(serviceEnv, OWNED_RUNTIME, {}, new AbortController().signal, true)
		expect(result.status).toBe('succeeded')
		expect(recorded.calls.filter((call) => call !== 'findService:db' && call !== 'findService:api' && call !== 'listServiceEnv')).toEqual([])
		expect(recorded.logs.join('\n')).toContain(`: remove the stored ${DIGEST}, import apiboot (alpine/bun@1.3)`)
		expect(serviceEnv).toHaveLength(1)
	})

	test('an application that does not own its database runs no bootstrap', async () => {
		const result = await createZeropsDeployer(() => makeCollaborators(recorded))(deployRun(recorded))
		expect(result.steps.map((step) => step.id)).not.toContain('bootstrap-database')
		expect(recorded.calls.filter((call) => call.startsWith('deleteService') || call.endsWith('boot'))).toEqual([])
	})

	test('refuses a deploy service that holds the bootstrap credential, before any write or build', async () => {
		const result = await ownedRun([{
			id: 'env-bootstrap',
			key: 'FABRIKA_BOOTSTRAP_DATABASE_URL',
			content: 'postgresql://postgres:x@db:5432/db',
			sensitive: true,
		}])
		expect(stepError(result, 'write-service-env')).toBe(
			'zerops: the deploy service holds FABRIKA_BOOTSTRAP_DATABASE_URL, the PostgreSQL superuser, which no runtime service may hold; delete the variable, then deploy again',
		)
		expect(recorded.envWrites).toEqual([])
		expect(recorded.builds).toEqual([])
	})
})
