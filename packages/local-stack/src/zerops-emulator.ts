import { randomBytes } from 'node:crypto'
import { rename } from 'node:fs/promises'
import {
	LOCAL_SOURCE_EMULATOR_ORIGIN,
	LOCAL_SOURCE_UPLOAD_PATH,
	LOCAL_SOURCE_UPLOAD_URL,
	type LocalSourceUploadCapability,
	localSourceUploadSearch,
	parseLocalSourceUploadSearch,
} from './local-source-contract'
import {
	type AppVersionRecord,
	asReported,
	emptySnapshot,
	type EmulatorSnapshot,
	type ImportDocument,
	type ImportOutcome,
	type ImportService,
	type IntegrationTokenRecord,
	type ProcessRecord,
	type ProjectRecord,
	type ServiceEnvRecord,
	type ServiceRecord,
} from './zerops-emulator/model'
import { asRoleCode, parseImportDocument, readGrant, readSnapshot } from './zerops-emulator/parsing'
import {
	bareInternalServerError,
	error,
	fakeIntegrationTokenValue,
	id,
	json,
	parseJsonBody,
	PlatformRefusal,
	RESERVED_KEY_PREFIX,
	serviceStackNotFound,
	userDataContentTooLarge,
} from './zerops-emulator/protocol'
import {
	autoscalingRequestSchema,
	BACKUP_TAG,
	backupRequestSchema,
	buildRequestSchema,
	integrationTokenRequestSchema,
	parseImportRequest,
	readDescriptorRuntime,
	reservationRequestSchema,
	triggerRequestSchema,
	userDataRequestSchema,
} from './zerops-emulator/requests'
import { activateRunEnvironment } from './zerops-emulator/runtime-environment'
import { capabilityDigest, matchesCapability, readUploadedSource } from './zerops-emulator/upload'

/** The period a fresh single PostgreSQL 18 read on 2026-11-17: every day at 00:31 UTC. */
const DEFAULT_BACKUP_PERIOD = '31 0 * * *'
const DAY_MS = 24 * 60 * 60_000
const DEFAULT_BACKUP_OFFSET_MS = 31 * 60_000

/** A moment as the platform writes one: ISO 8601 in UTC, without milliseconds (`created`, verified live 2026-12-03). */
const platformTime = (ms: number): string => `${new Date(ms).toISOString().slice(0, 19)}Z`

/**
 * The platform's own daily backups of a PostgreSQL service since it was created, each named by its UTC start. The double
 * lists only the newest seven (`minDaily`), a simplification: the platform keeps more, up to `maxTotalFiles`. Derived from the clock, never stored, so a run of the double
 * shows the schedule without a timer. A service from an older state file, with no `created`, has none.
 */
const automaticBackupNames = (service: ServiceRecord, now: number): string[] => {
	if (service.created === undefined || service.base?.startsWith('postgresql') !== true) return []
	const created = Date.parse(service.created)
	const names: string[] = []
	for (let day = Math.floor(now / DAY_MS) * DAY_MS; names.length < DEFAULT_BACKUP_RETENTION.minDaily; day -= DAY_MS) {
		const due = day + DEFAULT_BACKUP_OFFSET_MS
		if (due < created) break
		if (due <= now) names.push(new Date(due + 4_000).toISOString().slice(0, 19).replace('T', ' '))
	}
	return names
}

/** The retention a fresh single PostgreSQL 18 read on 2026-11-17 (`docs/reference/zerops-platform.md`). */
const DEFAULT_BACKUP_RETENTION = {
	maxTotalFiles: 50,
	maxTotalGiB: 5,
	protectedTags: [],
	minDaily: 7,
	maxDaily: 0,
	minWeekly: 4,
	maxWeekly: 0,
	minMonthly: 3,
	maxMonthly: 0,
}

/** A runtime service's RAM bounds in GB when nothing custom is set (`docs/reference/zerops-platform.md`). */
const PLATFORM_MIN_RAM_GB = 0.125
const PLATFORM_MAX_RAM_GB = 48

export interface ZeropsEmulatorOptions {
	token: string
	stateFile?: string
	activationDelayMs?: number
	now?: () => number
}

class ZeropsEmulator {
	private readonly uploading = new Set<string>()
	private persistence: Promise<void> = Promise.resolve()
	private constructor(
		private readonly options: ZeropsEmulatorOptions,
		private state: EmulatorSnapshot,
	) {}

	static async create(options: ZeropsEmulatorOptions): Promise<ZeropsEmulator> {
		if (options.token.trim() === '') {
			throw new Error('Zerops emulator token must not be empty')
		}
		if (options.activationDelayMs !== undefined && (!Number.isFinite(options.activationDelayMs) || options.activationDelayMs < 0)) {
			throw new Error('Zerops emulator activation delay must be a non-negative number')
		}
		return new ZeropsEmulator(options, await readSnapshot(options.stateFile))
	}

	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url)
		if (url.pathname === LOCAL_SOURCE_UPLOAD_PATH) {
			return this.upload(request, url)
		}
		const path = url.pathname.replace(/^\/api\/rest\/public/, '')
		if (path === '/healthz' && request.method === 'GET') {
			return json({ ok: true })
		}
		if (request.headers.get('authorization') !== `Bearer ${this.options.token}`) {
			return error(401, 'UNAUTHORIZED', 'invalid bearer token')
		}
		if (path === '/__local/state' && request.method === 'GET') {
			return json(this.state)
		}
		if (path === '/__local/reset' && request.method === 'POST') {
			this.state = emptySnapshot()
			await this.persist()
			return json({ ok: true })
		}
		try {
			return await this.route(request, path, url)
		} catch (cause) {
			if (cause instanceof PlatformRefusal) {
				return error(cause.status, cause.code, cause.message)
			}
			const message = cause instanceof Error ? cause.message : 'invalid request'
			return error(400, 'BAD_REQUEST', message)
		}
	}

	private async route(request: Request, path: string, url: URL): Promise<Response> {
		const reservation = path.match(/^\/service-stack\/([^/]+)\/app-version$/)
		if (reservation !== null && request.method === 'POST') {
			const serviceId = decodeURIComponent(reservation[1] ?? '')
			if (this.service(serviceId) === undefined) return serviceStackNotFound()
			const body = reservationRequestSchema.parse(await parseJsonBody(request))
			const service = this.service(serviceId)
			if (service === undefined) return serviceStackNotFound()
			const version = this.createVersion(service, 'UPLOADING', false)
			if (body.name !== undefined) version.name = body.name
			const capability = randomBytes(32).toString('hex')
			this.state.uploadGrants.push({ appVersionId: version.id, capabilitySha256: capabilityDigest(capability), deleted: false })
			await this.persist()
			return json({ ...version, uploadUrl: LOCAL_SOURCE_UPLOAD_URL + localSourceUploadSearch({ appVersionId: version.id, capability }) })
		}

		const build = path.match(/^\/app-version\/([^/]+)\/build-and-deploy$/)
		if (build !== null && request.method === 'PUT') {
			const appVersionId = decodeURIComponent(build[1] ?? '')
			if (this.version(appVersionId) === undefined) return this.versionNotFound()
			const body = buildRequestSchema.parse(await parseJsonBody(request))
			const version = this.version(appVersionId)
			if (version === undefined) return this.versionNotFound()
			const runtime = readDescriptorRuntime(body.zeropsYaml, body.zeropsYamlSetup)
			version.runEnvVariables = runtime.runEnvVariables
			if (body.zeropsYamlSetup === undefined) delete version.buildSetup
			else version.buildSetup = body.zeropsYamlSetup
			const grant = this.state.uploadGrants.find((entry) => entry.appVersionId === version.id)
			delete version.activateAt
			if (grant?.receipt === undefined || grant.deleted) {
				// Synthetic terminal outcome: live accepts submission without an uploaded archive too.
				version.status = 'BUILD_FAILED'
				version.syntheticFailure = 'LOCAL_MISSING_UPLOAD'
			} else {
				delete version.syntheticFailure
				version.hasHttpPorts = runtime.hasHttpPorts
				this.startVersion(version)
			}
			const process = this.createProcess('stack.build', { serviceStackId: version.serviceStackId, appVersionId: version.id })
			await this.persist()
			return json(this.processResponse(process))
		}
		const projectImport = path.match(/^\/client\/([^/]+)\/project\/import$/)
		if (projectImport !== null && request.method === 'POST') {
			const clientId = decodeURIComponent(projectImport[1] ?? '')
			const yaml = parseImportRequest(await parseJsonBody(request))
			const document = parseImportDocument(yaml)
			if (document.project === undefined) {
				return error(400, 'PROJECT_REQUIRED', 'project import requires a project section')
			}
			const sameName = this.state.projects.filter((project) => project.clientId === clientId && project.name === document.project?.name)
			const project = sameName[0] ?? this.createProject(clientId, document)
			const services = this.importServices(project.id, document.services)
			await this.persist()
			return json(this.importResponse(project, services))
		}

		const serviceImport = path.match(/^\/project\/([^/]+)\/service-stack\/import$/)
		if (serviceImport !== null && request.method === 'POST') {
			const project = this.project(decodeURIComponent(serviceImport[1] ?? ''))
			if (project === undefined) {
				return error(404, 'PROJECT_NOT_FOUND', 'project not found')
			}
			const yaml = parseImportRequest(await parseJsonBody(request))
			const document = parseImportDocument(yaml)
			const services = this.importServices(project.id, document.services)
			await this.persist()
			return json(this.importResponse(project, services))
		}

		const trigger = path.match(/^\/service-stack\/([^/]+)\/trigger-pipeline$/)
		if (trigger !== null && request.method === 'PUT') {
			const service = this.service(decodeURIComponent(trigger[1] ?? ''))
			if (service === undefined) {
				return serviceStackNotFound()
			}
			const triggerBody = triggerRequestSchema.safeParse(await parseJsonBody(request))
			// A build source is a property of an app VERSION, never of the service, so every trigger must carry
			// one. The platform's refusal for an empty body reads "Service stack not found" — its wording, not a
			// guess — and nothing recorded its code, which is why the row asserts the status alone.
			if (!triggerBody.success) {
				return serviceStackNotFound()
			}
			// Legacy Git triggers model an HTTP deployment without fetching or executing the repository.
			const version = this.createVersion(service, 'BUILDING', true)
			this.startVersion(version)
			// `stack.deploy` is the platform's own name for this one (docs/reference/zerops-platform.md).
			const started = this.createProcess('stack.deploy', { serviceStackId: service.id, appVersionId: version.id })
			await this.persist()
			return json({ process: this.processResponse(started) })
		}

		const processDetail = path.match(/^\/process\/([^/]+)$/)
		if (processDetail !== null && request.method === 'GET') {
			const found = this.process(decodeURIComponent(processDetail[1] ?? ''))
			if (found === undefined) {
				return error(404, 'PROCESS_NOT_FOUND', 'process not found')
			}
			// Render first, then spend the PENDING read: the first poll must SEE `PENDING`, or the wait never runs.
			const body = this.processResponse(found)
			if (found.pendingReads > 0) {
				found.pendingReads -= 1
				await this.persist()
			}
			return json(body)
		}

		const appVersion = path.match(/^\/app-version\/([^/]+)$/)
		if (appVersion !== null && request.method === 'GET') {
			await this.activateDueVersions()
			const version = this.version(decodeURIComponent(appVersion[1] ?? ''))
			return version === undefined ? this.versionNotFound() : json(version)
		}
		if (appVersion !== null && request.method === 'DELETE') {
			const version = this.version(decodeURIComponent(appVersion[1] ?? ''))
			if (version === undefined) return this.versionNotFound()
			this.deleteVersion(version)
			await this.persist()
			return json({ success: true })
		}

		const cancel = path.match(/^\/app-version\/([^/]+)\/cancel-build$/)
		if (cancel !== null && request.method === 'PUT') {
			const version = this.version(decodeURIComponent(cancel[1] ?? ''))
			if (version === undefined) {
				return this.versionNotFound()
			}
			version.status = 'CANCELLED'
			delete version.activateAt
			await this.persist()
			return json({})
		}

		const appVersions = path.match(/^\/service-stack\/([^/]+)\/app-version$/)
		if (appVersions !== null && request.method === 'GET') {
			await this.activateDueVersions()
			const serviceId = decodeURIComponent(appVersions[1] ?? '')
			if (this.service(serviceId) === undefined) {
				return error(404, 'SERVICE_NOT_FOUND', 'service not found')
			}
			const list = this.state.appVersions.filter((item) => item.serviceStackId === serviceId)
			return json({ list: this.page(list, url), total: list.length })
		}

		// The precondition is real: the platform answers 400 `serviceStackIsNotHttp` until the service has
		// deployed an HTTP port, which is why a codeless import cannot establish a subdomain. The double is idempotent where the platform
		// hands back a process that then fails; the client decides on the read-back either way. Note the
		// consequence for the process too: the one this returns always reaches FINISHED, where the
		// platform's FAILS on a service that already has a subdomain.
		const enableSubdomain = path.match(/^\/service-stack\/([^/]+)\/enable-subdomain-access$/)
		if (enableSubdomain !== null && request.method === 'PUT') {
			const found = this.service(decodeURIComponent(enableSubdomain[1] ?? ''))
			if (found === undefined) {
				return error(404, 'SERVICE_NOT_FOUND', 'service not found')
			}
			await this.activateDueVersions()
			const active = found.activeAppVersionId === undefined ? undefined : this.version(found.activeAppVersionId)
			if (active === undefined || active.hasHttpPorts !== true) {
				return error(400, 'serviceStackIsNotHttp', 'Service stack is not http or https')
			}
			found.subdomainAccess = true
			const started = this.createProcess('stack.enableSubdomainAccess', { serviceStackId: found.id })
			await this.persist()
			return json(this.processResponse(started))
		}

		// The one way a live profile moves; a re-import with a changed `profile` changes nothing (see the
		// import route). The action name is ours — no live run has recorded the platform's.
		const autoscaling = path.match(/^\/service-stack\/([^/]+)\/autoscaling$/)
		if (autoscaling !== null && request.method === 'PUT') {
			const found = this.service(decodeURIComponent(autoscaling[1] ?? ''))
			if (found === undefined) {
				return serviceStackNotFound()
			}
			const body = autoscalingRequestSchema.safeParse(await parseJsonBody(request))
			if (!body.success) {
				return error(400, 'invalidUserInput', 'autoscalingProfileId or customAutoscaling is required')
			}
			if ('autoscalingProfileId' in body.data) {
				found.autoscalingProfileId = body.data.autoscalingProfileId
			} else {
				const minRam = body.data.customAutoscaling.verticalAutoscaling?.minResource?.memoryGBytes
				if (minRam === undefined || minRam === null) delete found.minRamGB
				else found.minRamGB = minRam
			}
			const started = this.createProcess('stack.autoscaling', { serviceStackId: found.id })
			await this.persist()
			return json({ process: this.processResponse(started) })
		}

		// Verified live 2026-11-17 on a single PostgreSQL 18 with an empty database: the request answered `async: false`
		// and the list showed the file at once. A backup that takes longer, `async: true`, is not modelled.
		const backup = path.match(/^\/service-stack\/([^/]+)\/backup$/)
		if (backup !== null && request.method === 'POST') {
			const found = this.service(decodeURIComponent(backup[1] ?? ''))
			if (found === undefined) return serviceStackNotFound()
			const tags = backupRequestSchema.parse(await parseJsonBody(request)).tags ?? []
			const refused = tags.find((tag) => !BACKUP_TAG.test(tag))
			if (refused !== undefined) {
				return error(
					400,
					'backupTagNameFormat',
					`Tag ${refused} must be between 1 and 24 characters. Valid characters are lower and upper case letters (a-z, A-Z), numbers (0-9) and following characters : _ -`,
				)
			}
			this.state.backups.push({ serviceStackId: found.id, name: new Date(this.now()).toISOString().slice(0, 19).replace('T', ' '), tags })
			await this.persist()
			return json({ success: true, async: false })
		}
		if (backup !== null && request.method === 'GET') {
			const found = this.service(decodeURIComponent(backup[1] ?? ''))
			if (found === undefined) return serviceStackNotFound()
			const file = (name: string, mode: 'AUTOMATIC' | 'MANUAL', tags: string[]) => ({
				path: `${found.id}/${name}`,
				name,
				size: 2150,
				metadata: { file_name: `backup-${found.name}-${name.replace(' ', '-').replaceAll(':', '')}.zip`, mode, stack_name: found.name, tags },
			})
			const manual = this.state.backups.filter((item) => item.serviceStackId === found.id).map((item) => file(item.name, 'MANUAL', item.tags))
			const automatic = automaticBackupNames(found, this.now()).map((name) => file(name, 'AUTOMATIC', ['daily']))
			const files = [...manual, ...automatic].sort((left, right) => right.name.localeCompare(left.name))
			return json({ files, backupPeriod: DEFAULT_BACKUP_PERIOD, retentionPolicy: null, defaultRetentionPolicy: DEFAULT_BACKUP_RETENTION })
		}

		const serviceByName = path.match(/^\/service-stack-by-name\/([^/]+)\/([^/]+)$/)
		if (serviceByName !== null && request.method === 'GET') {
			const projectId = decodeURIComponent(serviceByName[1] ?? '')
			const name = decodeURIComponent(serviceByName[2] ?? '')
			const service = this.state.services.find((item) => item.projectId === projectId && item.name === name)
			// The real platform answers a missing name with 400 `serviceStackNotFound`, not a 404.
			return service === undefined ? serviceStackNotFound() : json(this.serviceResponse(service))
		}

		// The whole service-stack family says "absent" as 400 `serviceStackNotFound` — id, name, and a service
		// deleted a moment ago alike (docs/reference/zerops-platform.md).
		const service = path.match(/^\/service-stack\/([^/]+)$/)
		if (service !== null && request.method === 'GET') {
			await this.activateDueVersions()
			const found = this.service(decodeURIComponent(service[1] ?? ''))
			return found === undefined ? serviceStackNotFound() : json(this.serviceResponse(found))
		}

		// A delete answers a PENDING `stack.delete` process, not a 204, and the service is gone once it
		// finishes. Whether a read taken BETWEEN the two still answers 200 was never measured, so the record
		// goes at once and nothing here claims to know.
		if (service !== null && request.method === 'DELETE') {
			const found = this.service(decodeURIComponent(service[1] ?? ''))
			if (found === undefined) {
				return serviceStackNotFound()
			}
			this.state.services = this.state.services.filter((item) => item.id !== found.id)
			this.state.serviceEnv = this.state.serviceEnv.filter((item) => item.serviceStackId !== found.id)
			for (const version of this.state.appVersions.filter((item) => item.serviceStackId === found.id)) this.deleteVersion(version)
			const removing = this.createProcess('stack.delete', { serviceStackId: found.id, projectId: found.projectId })
			await this.persist()
			return json(this.processResponse(removing))
		}

		const project = path.match(/^\/project\/([^/]+)$/)
		if (project !== null && request.method === 'GET') {
			const found = this.project(decodeURIComponent(project[1] ?? ''))
			return found === undefined ? error(404, 'PROJECT_NOT_FOUND', 'project not found') : json(found)
		}

		const listProjects = path.match(/^\/client\/([^/]+)\/project$/)
		if (listProjects !== null && request.method === 'GET') {
			const clientId = decodeURIComponent(listProjects[1] ?? '')
			const list = this.state.projects.filter((item) => item.clientId === clientId)
			return json({ list: this.page(list, url), total: list.length })
		}

		// Mints a LABEL, not a credential — see `fakeIntegrationTokenValue`. The grants are recorded and
		// echoed back so a caller can check the scope it asked for, and nothing else happens: this double
		// enforces no scope, so the minted value opens exactly as much here as the configured bearer does.
		// Whether the platform rejects an unknown project, a repeated name, or client `NO_ACCESS` beside a
		// project grant is unverified against a real account, so none of it is refused here either.
		const integrationToken = path.match(/^\/client\/([^/]+)\/integration-token$/)
		if (integrationToken !== null && request.method === 'POST') {
			const body = integrationTokenRequestSchema.parse(await parseJsonBody(request))
			const grants = body.projects
			if (grants === undefined) {
				return error(400, 'invalidUserInput', 'projects is required')
			}
			const roleCode = body.roleCode
			const timestamp = new Date(this.now()).toISOString()
			const tokenId = id('token', this.state.nextIntegrationToken++)
			if (body.name === undefined) throw new Error('invalid state field name')
			const record: IntegrationTokenRecord = {
				id: tokenId,
				clientId: decodeURIComponent(integrationToken[1] ?? ''),
				name: body.name,
				created: timestamp,
				lastUpdate: timestamp,
				projects: grants.map(readGrant),
				...(roleCode === undefined ? {} : { roleCode: asRoleCode(roleCode, 'the integration token request') }),
			}
			this.state.integrationTokens.push(record)
			await this.persist()
			return json({
				id: record.id,
				name: record.name,
				created: record.created,
				lastUpdate: record.lastUpdate,
				projects: record.projects,
				token: fakeIntegrationTokenValue(record.id),
				...(record.roleCode === undefined ? {} : { roleCode: record.roleCode }),
			}, 201)
		}

		const projectsByName = path.match(/^\/client\/([^/]+)\/projects-by-name\/([^/]+)$/)
		if (projectsByName !== null && request.method === 'GET') {
			const clientId = decodeURIComponent(projectsByName[1] ?? '')
			const name = decodeURIComponent(projectsByName[2] ?? '')
			return json({ projects: this.state.projects.filter((item) => item.clientId === clientId && item.name === name) })
		}

		const projectServices = path.match(/^\/project\/([^/]+)\/service-stack$/)
		if (projectServices !== null && request.method === 'GET') {
			const projectId = decodeURIComponent(projectServices[1] ?? '')
			if (this.project(projectId) === undefined) {
				return error(404, 'PROJECT_NOT_FOUND', 'project not found')
			}
			const list = this.state.services.filter((item) => item.projectId === projectId).map((item) => this.serviceResponse(item))
			return json({ list: this.page(list, url), total: list.length })
		}

		// SUPERSEDED 2026-08-21: this endpoint used to answer `400 serviceStackNotFound` on every service,
		// deployed or not; it now answers a list. Only an ABSENT service id still gets the 400. The client
		// still reads `/env` — that is where the record ids it writes with come from.
		const userDataList = path.match(/^\/service-stack\/([^/]+)\/user-data$/)
		if (userDataList !== null && request.method === 'GET') {
			const serviceId = decodeURIComponent(userDataList[1] ?? '')
			if (this.service(serviceId) === undefined) {
				return serviceStackNotFound()
			}
			const list = this.state.serviceEnv.filter((item) => item.serviceStackId === serviceId).map(asReported)
			return json({ list: this.page(list, url), total: list.length })
		}

		const serviceEnvList = path.match(/^\/service-stack\/([^/]+)\/env$/)
		if (serviceEnvList !== null && request.method === 'GET') {
			await this.activateDueVersions()
			const serviceId = decodeURIComponent(serviceEnvList[1] ?? '')
			if (this.service(serviceId) === undefined) {
				return error(404, 'SERVICE_NOT_FOUND', 'service not found')
			}
			return json({ items: this.state.serviceEnv.filter((item) => item.serviceStackId === serviceId).map(asReported) })
		}

		const serviceEnv = path.match(/^\/service-stack\/([^/]+)\/user-data$/)
		if (serviceEnv !== null && request.method === 'POST') {
			const serviceId = decodeURIComponent(serviceEnv[1] ?? '')
			if (this.service(serviceId) === undefined) {
				return serviceStackNotFound()
			}
			const body = userDataRequestSchema.parse(await parseJsonBody(request))
			const key = body.key
			if (key === undefined) throw new Error('invalid state field key')
			if (key.startsWith(RESERVED_KEY_PREFIX)) {
				return error(400, 'userDataZeropsPrefixForbidden', `UserData key '${key}' uses a reserved prefix.`)
			}
			if (this.state.serviceEnv.some((item) => item.serviceStackId === serviceId && item.key === key)) {
				return error(400, 'userDataDuplicateKey', `UserData key '${key}' is not unique in service stack frame of reference.`)
			}
			if (body.content === undefined) throw new Error('invalid state field content')
			if (userDataContentTooLarge(body.content)) {
				return bareInternalServerError()
			}
			const envId = id('env', this.state.nextEnv++)
			const record: ServiceEnvRecord = {
				id: envId,
				serviceStackId: serviceId,
				key,
				content: body.content,
				type: 'USER',
				// A write without `sensitive` is stored readable (measured 2026-10-15; it was refused before).
				sensitive: body.sensitive ?? false,
			}
			this.state.serviceEnv.push(record)
			const created = this.createProcess('stack.updateUserData', { serviceStackId: serviceId })
			await this.persist()
			// Live answers the PROCESS, not the record, with a 200 rather than a 201 — and refuses the next
			// operation on the service until it finishes (`400 userDataSyncRunning`).
			return json(this.processResponse(created))
		}

		const env = path.match(/^\/user-data\/([^/]+)$/)
		if (env !== null) {
			const envId = decodeURIComponent(env[1] ?? '')
			const index = this.state.serviceEnv.findIndex((item) => item.id === envId)
			if (index < 0) {
				return error(404, 'USER_DATA_NOT_FOUND', 'user data not found')
			}
			if (this.state.serviceEnv[index]?.type === 'ENV') {
				return error(400, 'userDataDeleteForbidden', 'Deleting a system environment variable is forbidden.')
			}
			if (request.method === 'PUT') {
				const body = userDataRequestSchema.parse(await parseJsonBody(request))
				const current = this.state.serviceEnv[index]
				if (current === undefined) {
					return error(404, 'USER_DATA_NOT_FOUND', 'user data not found')
				}
				// Both fields are required even when the key is unchanged; `sensitive` is not (measured 2026-10-15).
				const key = body.key
				const content = body.content
				if (key === undefined || content === undefined) {
					return error(400, 'invalidUserInput', 'key and content are both required')
				}
				if (userDataContentTooLarge(content)) {
					return bareInternalServerError()
				}
				current.key = key
				current.content = content
				current.type = 'USER'
				current.sensitive = body.sensitive ?? false
				const replaced = this.createProcess('stack.updateUserData', { serviceStackId: current.serviceStackId })
				await this.persist()
				return json(this.processResponse(replaced))
			}
			if (request.method === 'DELETE') {
				const removed = this.state.serviceEnv.splice(index, 1)[0]
				const dropped = this.createProcess('stack.updateUserData', {
					...(removed === undefined ? {} : { serviceStackId: removed.serviceStackId }),
				})
				await this.persist()
				return json(this.processResponse(dropped))
			}
		}

		const projectLog = path.match(/^\/project\/([^/]+)\/log$/)
		if (projectLog !== null && request.method === 'GET') {
			if (this.project(decodeURIComponent(projectLog[1] ?? '')) === undefined) {
				return error(404, 'PROJECT_NOT_FOUND', 'project not found')
			}
			return json({
				url: '',
				urlPlain: '',
				urlInfo: '',
				urlUi: '',
				accessToken: '',
				expiration: new Date(Date.now() + 60_000).toISOString(),
			})
		}

		return error(404, 'NOT_FOUND', 'endpoint is outside the local Zerops contract')
	}

	private createProject(clientId: string, document: ImportDocument): ProjectRecord {
		const spec = document.project
		if (spec === undefined) {
			throw new Error('project spec is required')
		}
		const project: ProjectRecord = {
			id: id('project', this.state.nextProject++),
			clientId,
			name: spec.name,
			status: 'ACTIVE',
			mode: spec.corePackage === 'SERIOUS' ? 'SERIOUS' : 'LIGHT',
			...(spec.description === undefined ? {} : { description: spec.description }),
			...(spec.tags === undefined ? {} : { tagList: spec.tags }),
		}
		this.state.projects.push(project)
		return project
	}

	private importServices(projectId: string, specs: ImportService[]): ImportOutcome[] {
		// Without `override` a name that already exists fails the ENTIRE import, managed services included —
		// so the refusal is decided before a single service is created.
		const collision = specs.find((spec) =>
			spec.override !== true && this.state.services.some((service) => service.projectId === projectId && service.name === spec.hostname)
		)
		if (collision !== undefined) {
			throw new PlatformRefusal(400, 'serviceStackNameUnavailable', 'Project has already serviceStack with the same name')
		}
		return specs.map((spec) => {
			const existing = this.state.services.find((service) => service.projectId === projectId && service.name === spec.hostname)
			if (existing !== undefined) {
				// Override preserves service configuration, but startWithoutCode activates a new empty version.
				return spec.startWithoutCode === true
					? { service: existing, deployment: this.deployCodeless(existing) }
					: { service: existing }
			}
			// `subdomainAccess` starts false and no import ever moves it — see `ImportService`.
			const service: ServiceRecord = {
				id: id('service', this.state.nextService++),
				projectId,
				name: spec.hostname,
				status: 'ACTIVE',
				subdomainAccess: false,
				created: platformTime(this.now()),
				...(spec.type === undefined ? {} : { base: spec.type }),
				...(spec.profile === undefined ? {} : { autoscalingProfileId: spec.profile }),
			}
			this.state.services.push(service)
			// UNVERIFIED NAME: nothing records what the platform calls an import's own processes. The
			// existence of one per created service is the verified half.
			return {
				service,
				process: this.createProcess('stack.create', { serviceStackId: service.id }),
				...(spec.startWithoutCode === true ? { deployment: this.deployCodeless(service) } : {}),
			}
		})
	}

	private importResponse(project: ProjectRecord, imported: ImportOutcome[]): unknown {
		return {
			projectId: project.id,
			projectName: project.name,
			serviceStacks: imported.map((entry) => ({
				id: entry.service.id,
				name: entry.service.name,
				// A service this import CREATED gets one, and a re-applied `startWithoutCode` one gets its empty
				// deploy; re-applying anything else is a complete no-op live (docs/reference/zerops-platform.md).
				processes: [entry.process, entry.deployment].filter((process) => process !== undefined).map((process) => this.processResponse(process)),
			})),
		}
	}

	private createProcess(actionName: string, fields: { serviceStackId?: string; projectId?: string; appVersionId?: string }): ProcessRecord {
		const record: ProcessRecord = {
			id: id('process', this.state.nextProcess++),
			actionName,
			pendingReads: 1,
			...(fields.serviceStackId === undefined ? {} : { serviceStackId: fields.serviceStackId }),
			...(fields.projectId === undefined ? {} : { projectId: fields.projectId }),
			...(fields.appVersionId === undefined ? {} : { appVersionId: fields.appVersionId }),
		}
		this.state.processes.push(record)
		return record
	}

	private processResponse(record: ProcessRecord): unknown {
		return {
			id: record.id,
			status: record.pendingReads > 0 ? 'PENDING' : 'FINISHED',
			actionName: record.actionName,
			...(record.serviceStackId === undefined ? {} : { serviceStackId: record.serviceStackId }),
			...(record.projectId === undefined ? {} : { projectId: record.projectId }),
			...(record.appVersionId === undefined ? {} : { appVersion: { id: record.appVersionId } }),
		}
	}

	private serviceResponse(service: ServiceRecord): unknown {
		const { minRamGB, ...fields } = service
		return {
			...fields,
			...(service.activeAppVersionId === undefined ? {} : { activeAppVersion: { id: service.activeAppVersionId } }),
			customAutoscaling: {
				verticalAutoscaling: minRamGB === undefined ? null : { minResource: { memoryGBytes: minRamGB } },
				horizontalAutoscaling: null,
			},
			currentAutoscaling: {
				verticalAutoscaling: { minResource: { memoryGBytes: minRamGB ?? PLATFORM_MIN_RAM_GB }, maxResource: { memoryGBytes: PLATFORM_MAX_RAM_GB } },
				horizontalAutoscaling: {},
			},
		}
	}

	private project(projectId: string): ProjectRecord | undefined {
		return this.state.projects.find((project) => project.id === projectId)
	}

	private service(serviceId: string): ServiceRecord | undefined {
		return this.state.services.find((service) => service.id === serviceId)
	}

	private version(appVersionId: string): AppVersionRecord | undefined {
		return this.state.appVersions.find((version) => version.id === appVersionId)
	}

	private process(processId: string): ProcessRecord | undefined {
		return this.state.processes.find((record) => record.id === processId)
	}

	private now(): number {
		return this.options.now?.() ?? Date.now()
	}

	private async activateDueVersions(): Promise<void> {
		let changed = false
		for (const version of this.state.appVersions) {
			if (version.status !== 'BUILDING' || version.activateAt === undefined || version.activateAt > this.now()) {
				continue
			}
			this.activateVersion(version)
			changed = true
		}
		if (changed) {
			await this.persist()
		}
	}

	private page<Item>(items: Item[], url: URL): Item[] {
		const offset = Number.parseInt(url.searchParams.get('offset') ?? '0', 10)
		const limit = Number.parseInt(url.searchParams.get('limit') ?? String(items.length), 10)
		return items.slice(offset, offset + limit)
	}

	private persist(): Promise<void> {
		const path = this.options.stateFile
		if (path === undefined) return Promise.resolve()
		const contents = `${JSON.stringify(this.state, null, 2)}\n`
		const write = this.persistence.then(async () => {
			await Bun.write(`${path}.tmp`, contents)
			await rename(`${path}.tmp`, path)
		})
		this.persistence = write.catch(() => {})
		return write
	}

	/** Live names the absence in `meta` (docs/reference/zerops-platform.md, deleted-version witness). */
	private versionNotFound(): Response {
		return json({ error: { code: 'appVersionNotFound', message: 'app version not found', meta: [{ code: 'appVersionNotFound' }] } }, 400)
	}

	private createVersion(service: ServiceRecord, status: AppVersionRecord['status'], hasHttpPorts: boolean): AppVersionRecord {
		const sequence = this.state.nextVersion++
		const version: AppVersionRecord = {
			id: id('version', sequence),
			serviceStackId: service.id,
			projectId: service.projectId,
			status,
			sequence,
			hasHttpPorts,
		}
		this.state.appVersions.push(version)
		return version
	}

	private startVersion(version: AppVersionRecord): void {
		const delay = this.options.activationDelayMs ?? 0
		version.status = 'BUILDING'
		if (delay === 0) this.activateVersion(version)
		else version.activateAt = this.now() + delay
	}

	private activateVersion(version: AppVersionRecord): void {
		const service = this.service(version.serviceStackId)
		if (service === undefined) return
		for (const previous of this.state.appVersions) {
			if (previous.serviceStackId === service.id && previous.status === 'ACTIVE') previous.status = 'BACKUP'
		}
		version.status = 'ACTIVE'
		delete version.activateAt
		service.activeAppVersionId = version.id
		activateRunEnvironment(this.state, service, version.runEnvVariables ?? {})
	}

	private deployCodeless(service: ServiceRecord): ProcessRecord {
		const version = this.createVersion(service, 'ACTIVE', false)
		this.activateVersion(version)
		return this.createProcess('stack.deploy', { serviceStackId: service.id, appVersionId: version.id })
	}

	private deleteVersion(version: AppVersionRecord): void {
		this.state.appVersions = this.state.appVersions.filter((entry) => entry.id !== version.id)
		const grant = this.state.uploadGrants.find((entry) => entry.appVersionId === version.id)
		if (grant !== undefined) grant.deleted = true
		const service = this.service(version.serviceStackId)
		if (service?.activeAppVersionId === version.id) delete service.activeAppVersionId
	}

	private async upload(request: Request, url: URL): Promise<Response> {
		if (
			url.origin !== LOCAL_SOURCE_EMULATOR_ORIGIN || url.username !== '' || url.password !== '' || url.hash !== '' || request.method !== 'PUT'
			|| request.headers.has('authorization')
		) {
			return error(400, 'LOCAL_INVALID_UPLOAD', 'invalid local upload request')
		}
		let capability: LocalSourceUploadCapability
		try {
			capability = parseLocalSourceUploadSearch(url.search)
		} catch {
			return error(400, 'LOCAL_INVALID_UPLOAD', 'invalid local upload request')
		}
		const grant = this.state.uploadGrants.find((entry) => entry.appVersionId === capability.appVersionId)
		if (grant === undefined || !matchesCapability(grant, capability.capability)) {
			return error(403, 'LOCAL_INVALID_CAPABILITY', 'invalid local upload capability')
		}
		if (this.uploading.has(grant.appVersionId)) return error(409, 'LOCAL_UPLOAD_IN_PROGRESS', 'local upload already in progress')
		this.uploading.add(grant.appVersionId)
		try {
			const { receipt, descriptorSha256, proxyManifest } = await readUploadedSource(request)
			if (
				grant.receipt !== undefined
				&& (grant.receipt.compressedBytes !== receipt.compressedBytes || grant.receipt.compressedSha256 !== receipt.compressedSha256)
			) {
				return error(409, 'LOCAL_UPLOAD_MISMATCH', 'local upload does not match completed receipt')
			}
			// A deleted grant may finish transport but never regains a version or activation capability.
			if (this.state.uploadGrants.includes(grant)) {
				const version = this.version(grant.appVersionId)
				if (grant.receipt === undefined && version !== undefined && descriptorSha256 !== undefined) {
					version.uploadedDescriptorSha256 = descriptorSha256
				}
				if (grant.receipt === undefined && version !== undefined && proxyManifest !== undefined) {
					version.uploadedProxyManifest = proxyManifest
				}
				grant.receipt ??= receipt
				await this.persist()
			}
			return json({ success: true })
		} catch {
			return error(400, 'LOCAL_INCOMPLETE_UPLOAD', 'incomplete local source upload')
		} finally {
			this.uploading.delete(grant.appVersionId)
		}
	}
}

export const createZeropsEmulator = async (options: ZeropsEmulatorOptions): Promise<(request: Request) => Promise<Response>> => {
	const emulator = await ZeropsEmulator.create(options)
	return (request) => emulator.fetch(request)
}
