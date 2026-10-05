import { uuidv7 } from '@fabrika/auth-core'
import type { SqlDatabase } from '@fabrika/platform'
import { createZeropsSourceAllocationPort } from '@fabrika/source-zerops/runtime-allocation'
import { z } from 'zod'
import { fetchImplementation } from '../../iam/src/__tests__/helpers/oauth'
import { createZeropsApi } from '../../provider-zerops/src/api'
import type { ZeropsService, ZeropsServiceEnv } from '../../provider-zerops/src/api'
import { compileImport } from '../../provider-zerops/src/compile'
import { parseImportDocument } from '../../provider-zerops/src/manifest'
import {
	parseZeropsRuntimeAllocationRequest,
	type ZeropsRuntimeAllocationReceipt,
	type ZeropsRuntimeAllocationRequest,
} from '../../provider-zerops/src/runtime-placement'
import { zeropsSharedServiceHostname } from '../../provider-zerops/src/service-names'
import { SqlSourceMutationStore } from '../../source-zerops/src/mutation-store'
import type { BuilderBinding } from '../src/bindings'
import type { HostedZeropsAllocationPort } from '../src/hosted-lifecycle-contracts'
import { sha256 } from '../src/persistence/contracts'
import type { ConnectedNativeDatabaseNetwork } from './connected-native-database'
const importSchema = z.object({
	services: z.array(z.object({ hostname: z.string(), type: z.string(), startWithoutCode: z.literal(true), envIsolation: z.literal('service') })),
})

export class ConnectedZeropsCloud {
	readonly calls: { method: string; path: string; body: unknown; custodyState: string | null }[] = []
	readonly receipts: ZeropsRuntimeAllocationReceipt[] = []
	readonly uploads: { path: string; files: { path: string; content: string }[] }[] = []
	private readonly services = new Map<string, ZeropsService>()
	private readonly environments = new Map<string, ZeropsServiceEnv[]>()
	private readonly versions = new Map<string, { serviceStackId: string; projectId: string }>()
	private readonly processes = new Map<string, { serviceStackId: string; actionName: string; appVersion?: { id: string } }>()
	private readonly store: SqlSourceMutationStore
	private allocationId: string | null = null
	private readonly server: Bun.Server<undefined>
	readonly api
	readonly token = 'connected-private-zerops-cloud-pat'
	readonly transport: typeof fetch
	loseNextUploadResponse = false
	constructor(
		private readonly database: SqlDatabase,
		private readonly nativeDatabases?: ConnectedNativeDatabaseNetwork,
		private readonly controlDatabase?: SqlDatabase,
	) {
		this.store = new SqlSourceMutationStore(database)
		this.server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => this.handle(request) })
		this.transport = fetchImplementation(async (input, init) => {
			const request = new Request(input, init), url = new URL(request.url)
			if (!['api.app-prg1.zerops.io', 'proxy.app-prg1.zerops.io'].includes(url.hostname)) throw new Error('Unexpected external Zerops endpoint')
			const response = await fetch(new Request(`${this.server.url.origin}${url.pathname}${url.search}`, request))
			if (url.pathname === '/api/rest/object-storage/upload' && this.loseNextUploadResponse) {
				this.loseNextUploadResponse = false
				await response.body?.cancel()
				throw new Error('External native upload response lost after dispatch')
			}
			return response
		})
		this.api = createZeropsApi({ token: this.token, fetchImpl: this.transport, sleep: async () => {} })
	}
	get apiOrigin() {
		return this.server.url.origin
	}
	seedOperatorServices(input: { trustedProjectId: string; proxyServiceId: string; iamServiceId: string; proxyVersionId: string }) {
		if (this.services.size !== 0) throw new Error('External operator services already exist')
		this.services.set(input.proxyServiceId, {
			id: input.proxyServiceId,
			name: 'proxy',
			projectId: input.trustedProjectId,
			status: 'ACTIVE',
			subdomainAccess: true,
			activeAppVersionId: input.proxyVersionId,
		})
		this.versions.set(input.proxyVersionId, { serviceStackId: input.proxyServiceId, projectId: input.trustedProjectId })
		this.services.set(input.iamServiceId, {
			id: input.iamServiceId,
			name: 'iam',
			projectId: input.trustedProjectId,
			status: 'ACTIVE',
			subdomainAccess: false,
		})
	}
	seedSourceService(input: { serviceId: string; projectId: string; versionId: string }) {
		if (this.services.has(input.serviceId)) throw new Error('External Source service already exists')
		this.services.set(input.serviceId, {
			id: input.serviceId,
			name: 'source',
			base: 'alpine/bun@1.3',
			projectId: input.projectId,
			status: 'ACTIVE',
			subdomainAccess: false,
			activeAppVersionId: input.versionId,
		})
		this.versions.set(input.versionId, { serviceStackId: input.serviceId, projectId: input.projectId })
	}
	async allocateRevision(
		binding: BuilderBinding,
		revisionId: string,
		projects: { trustedProjectId: string; executionProjectId: string },
		signal: AbortSignal,
		allocationId?: string,
	): Promise<ZeropsRuntimeAllocationReceipt> {
		const existing = this.receipts.find(receipt => receipt.request.roles.revisionId === revisionId)
		allocationId ??= existing?.request.allocationId ?? uuidv7()
		if (existing) {
			if (existing.request.allocationId !== allocationId) throw new Error('Private allocation operation identity changed')
			if (
				existing.request.appId !== binding.application.appId || existing.request.env !== binding.application.environment
				|| existing.request.repository.owner !== binding.repository.owner || existing.request.repository.name !== binding.repository.name
				|| existing.request.trustedProjectId !== projects.trustedProjectId || existing.request.executionProjectId !== projects.executionProjectId
			) {
				throw new Error('Private allocation binding changed')
			}
			return this.allocateRequest(existing.request, signal)
		}
		const suffix = sha256(revisionId).slice(0, 10)
		const roles = {
			trusted: zeropsSharedServiceHostname(binding.application.appId, `t${suffix}`),
			generated: zeropsSharedServiceHostname(binding.application.appId, `g${suffix}`),
			postgres: zeropsSharedServiceHostname(binding.application.appId, `d${suffix}`),
			revisionId,
			trustedProjectReference: projects.trustedProjectId,
			executionProjectReference: projects.executionProjectId,
		}
		const document = parseImportDocument(compileImport({
			target: {
				platform: 'zerops',
				services: () => [
					{ hostname: roles.trusted, type: 'alpine/bun@1.3', enableSubdomainAccess: false },
					{ hostname: roles.generated, type: 'alpine/bun@1.3', enableSubdomainAccess: false },
					{ hostname: roles.postgres, type: 'postgresql:single@18', profile: 'oltp-hobby', enableSubdomainAccess: false },
				],
			},
			ctx: { env: binding.application.environment },
		}))
		const request: ZeropsRuntimeAllocationRequest = {
			allocationId,
			appId: binding.application.appId,
			env: binding.application.environment,
			repository: { owner: binding.repository.owner, name: binding.repository.name },
			roles,
			trustedProjectId: projects.trustedProjectId,
			executionProjectId: projects.executionProjectId,
			proxyServiceId: 'connected-proxy',
			iamServiceId: 'connected-iam',
			maxTrustedServices: 20,
			maxExecutionServices: 8,
			executionServices: this.receipts.map(receipt => ({
				serviceId: receipt.generatedServiceId,
				hostname: receipt.request.roles.generated,
				dataOrigin: receipt.dataOrigin,
			})),
			document,
		}
		return this.allocateRequest(request, signal)
	}
	allocationPort(projects: { trustedProjectId: string; executionProjectId: string }): HostedZeropsAllocationPort {
		return {
			allocate: input => this.allocateRevision(input.binding, input.identity.revisionId, projects, input.signal, input.identity.operationId),
			inspect: async input => {
				input.signal.throwIfAborted()
				const record = await this.store.read(input.identity.operationId)
				if (!record) return { state: 'not-found' }
				const request = parseZeropsRuntimeAllocationRequest(
					z.object({ kind: z.literal('zerops-runtime-allocation'), request: z.unknown() }).parse(
						JSON.parse(record.intent),
					).request,
				)
				if (
					request.allocationId !== input.identity.operationId || request.roles.revisionId !== input.identity.revisionId
					|| request.appId !== input.binding.application.appId || request.env !== input.binding.application.environment
					|| request.repository.owner !== input.binding.repository.owner || request.repository.name !== input.binding.repository.name
					|| request.trustedProjectId !== projects.trustedProjectId || request.executionProjectId !== projects.executionProjectId
				) {
					throw new Error('Durable native allocation identity changed')
				}
				return this.inspectAllocationRequest(request, input.signal)
			},
		}
	}
	allocationFor(revisionId: string): ZeropsRuntimeAllocationReceipt {
		const receipt = this.receipts.find(receipt => receipt.request.roles.revisionId === revisionId)
		if (!receipt) throw new Error('Private Zerops pre-pin allocation has not completed')
		return receipt
	}
	async allocateRequest(request: ZeropsRuntimeAllocationRequest, signal: AbortSignal): Promise<ZeropsRuntimeAllocationReceipt> {
		this.allocationId = request.allocationId
		if (this.services.size === 0) {
			this.services.set(request.proxyServiceId, {
				id: request.proxyServiceId,
				name: 'proxy',
				projectId: request.trustedProjectId,
				status: 'ACTIVE',
				subdomainAccess: true,
			})
			this.services.set(request.iamServiceId, {
				id: request.iamServiceId,
				name: 'iam',
				projectId: request.trustedProjectId,
				status: 'ACTIVE',
				subdomainAccess: false,
			})
		}
		const port = await this.sourceAllocationPort(request)
		const session = await port.open({
			allocationId: request.allocationId,
			appId: request.appId,
			env: request.env,
			revisionId: request.roles.revisionId,
			signal,
			events: { log: () => {}, externalId: async () => {}, checkpoint: async () => {} },
		})
		for (const step of session.plan.steps) await session.execute(step.id)
		const receipt = await session.receipt()
		if (!this.receipts.some(previous => previous.request.allocationId === receipt.request.allocationId)) this.receipts.push(receipt)
		return receipt
	}
	async inspectAllocationRequest(request: ZeropsRuntimeAllocationRequest, signal: AbortSignal) {
		const port = await this.sourceAllocationPort(request)
		return port.inspect({ allocationId: request.allocationId, appId: request.appId, env: request.env, revisionId: request.roles.revisionId, signal })
	}
	private sourceAllocationPort(request: ZeropsRuntimeAllocationRequest) {
		return createZeropsSourceAllocationPort({
			database: this.database,
			api: this.api,
			resolveAllocation: async () => request,
			uploadFetch: this.transport,
			sleep: async () => {},
		})
	}
	private service(id: string): ZeropsService {
		const service = this.services.get(id)
		if (!service) throw new Error('Cloud mock resource missing')
		return service
	}
	private wire(service: ZeropsService) {
		return { ...service, activeAppVersion: service.activeAppVersionId ? { id: service.activeAppVersionId } : null }
	}
	private async handle(request: Request): Promise<Response> {
		const url = new URL(request.url), path = url.pathname.replace('/api/rest/public', ''), method = request.method
		const active = z.object({ results: z.array(z.object({ operation_id: z.string() })) }).parse(
			await this.database.prepare("SELECT operation_id FROM source_mutation_intents WHERE state = 'unknown' AND worker_id IS NOT NULL").all(),
		).results
		if (active.length > 1) throw new Error('External cloud mutation has ambiguous custody')
		const operationId = active[0]?.operation_id ?? this.allocationId
		const custody = operationId ? await this.store.read(operationId) : null
		const placements = this.controlDatabase
			? z.object({ results: z.array(z.object({ operation_id: z.string() })) }).parse(
				await this.controlDatabase.prepare(`SELECT DISTINCT a.operation_id FROM runtime_placement_admissions a
					JOIN runtime_placement_effects e ON e.operation_id = a.operation_id
					JOIN runtime_placement_exclusions x ON x.operation_id = a.operation_id WHERE a.state = 'claimed'`).all(),
			).results
			: []
		if (placements.length > 1) throw new Error('External native placement has ambiguous custody')
		const fenced = (custody?.state === 'unknown' && !!custody.workerId) || placements.length === 1
		if (path === '/api/rest/object-storage/upload') {
			if (method !== 'PUT' || request.headers.has('authorization')) throw new Error('Cloud upload credentials crossed boundary')
			if (custody?.state !== 'unknown' || !custody.workerId) throw new Error('Bootstrap upload was not fenced before dispatch')
			const bytes = Bun.gunzipSync(new Uint8Array(await request.arrayBuffer())), files: { path: string; content: string }[] = []
			for (let offset = 0; bytes[offset] !== 0;) {
				const text = (start: number, length: number) =>
					new TextDecoder().decode(bytes.subarray(offset + start, offset + start + length)).replace(/\0.*$/s, '')
				const name = text(0, 100), size = Number.parseInt(text(124, 12), 8)
				if (!Number.isFinite(size) || size < 0 || offset + 512 + size > bytes.length) throw new Error('Invalid mock upload archive')
				files.push({ path: name, content: new TextDecoder().decode(bytes.subarray(offset + 512, offset + 512 + size)) })
				offset += 512 + Math.ceil(size / 512) * 512
			}
			this.uploads.push({ path, files })
			return new Response(null, { status: 200 })
		}
		if (request.headers.get('authorization') !== `Bearer ${this.token}`) return new Response(null, { status: 401 })
		const text = method === 'GET' ? '' : await request.text()
		const body: unknown = text ? JSON.parse(text) : null
		this.calls.push({ method, path, body, custodyState: placements.length === 1 ? 'claimed' : custody?.state ?? null })
		if (method !== 'GET' && !fenced) throw new Error('Cloud mutation was not fenced before dispatch')
		const project = /^\/project\/([^/]+)$/.exec(path)
		if (project) return Response.json({ id: project[1], name: 'configured-project', status: 'ACTIVE' })
		const list = /^\/project\/([^/]+)\/service-stack$/.exec(path)
		if (list) {
			const selected = [...this.services.values()].filter(service => service.projectId === list[1]).map(service => this.wire(service))
			return Response.json({ list: selected, totalCount: selected.length })
		}
		const find = /^\/service-stack-by-name\/([^/]+)\/([^/]+)$/.exec(path)
		if (find) {
			const service = [...this.services.values()].find(service => service.projectId === find[1] && service.name === find[2])
			return service ? Response.json(this.wire(service)) : Response.json({ code: 'serviceStackNotFound' }, { status: 400 })
		}
		const importing = /^\/project\/([^/]+)\/service-stack\/import$/.exec(path)
		if (importing?.[1] && method === 'POST') {
			const projectId = importing[1], yaml = z.object({ yaml: z.string() }).parse(body).yaml
			const entries = importSchema.parse(Bun.YAML.parse(yaml)).services
			const serviceStacks = await Promise.all(entries.map(async entry => {
				const id = `service${this.services.size.toString().padStart(15, '0')}`, processId = `import-${id}`
				this.services.set(id, {
					id,
					name: entry.hostname,
					base: entry.type,
					projectId,
					status: 'ACTIVE',
					subdomainAccess: false,
					activeAppVersionId: `empty-${id}`,
				})
				if (entry.type === 'postgresql:single@18' && this.nativeDatabases) {
					const postgres = await this.nativeDatabases.provisionPostgres(entry.hostname)
					this.environments.set(id, [{ id: `system-${id}`, key: 'connectionString', content: postgres.connectionString, type: 'SYSTEM' }])
				}
				this.processes.set(processId, { serviceStackId: id, actionName: 'stack.create' })
				return { id, name: entry.hostname, processes: [{ id: processId, actionName: 'stack.create', serviceStackId: id, status: 'PENDING' }] }
			}))
			return Response.json({ projectId, serviceStacks })
		}
		const read = /^\/service-stack\/([^/]+)$/.exec(path)
		if (read?.[1]) return Response.json(this.wire(this.service(read[1])))
		const env = /^\/service-stack\/([^/]+)\/env$/.exec(path)
		if (env?.[1]) {
			const service = this.service(env[1]), items: ZeropsServiceEnv[] = [...this.environments.get(service.id) ?? []]
			if (service.subdomainAccess) {
				items.push({ id: 'origin', key: 'zeropsSubdomain', content: `https://${service.id}-8080.prg1.zerops.app`, type: 'SYSTEM' })
			}
			return Response.json({ items })
		}
		const userData = /^\/service-stack\/([^/]+)\/user-data$/.exec(path)
		if (userData?.[1] && method === 'POST') {
			const service = this.service(userData[1])
			const input = z.object({ key: z.string(), content: z.string(), sensitive: z.boolean() }).parse(body)
			const items = this.environments.get(service.id) ?? []
			if (items.some(item => item.key === input.key)) return Response.json({ code: 'userDataAlreadyExists' }, { status: 409 })
			const id = `env-${service.id}-${items.length}`, processId = `user-data-${id}`
			this.environments.set(service.id, [...items, { id, key: input.key, content: input.content, type: 'USER' }])
			this.processes.set(processId, { serviceStackId: service.id, actionName: 'stack.updateUserData' })
			return Response.json({ id: processId, actionName: 'stack.updateUserData', serviceStackId: service.id })
		}
		const create = /^\/service-stack\/([^/]+)\/app-version$/.exec(path)
		if (create?.[1] && method === 'POST') {
			const service = this.service(create[1]), id = `version${this.versions.size.toString().padStart(15, '0')}`
			if (!service.projectId) throw new Error('Cloud project missing')
			this.versions.set(id, { serviceStackId: service.id, projectId: service.projectId })
			return Response.json({
				id,
				serviceStackId: service.id,
				uploadUrl: `https://proxy.app-prg1.zerops.io/api/rest/object-storage/upload?signature=${id}`,
			})
		}
		const build = /^\/app-version\/([^/]+)\/build-and-deploy$/.exec(path)
		if (build?.[1] && method === 'PUT') {
			const id = build[1], version = this.versions.get(id)
			if (!version) throw new Error('Cloud version missing')
			const service = this.service(version.serviceStackId), processId = `build-${id}`
			this.services.set(service.id, { ...service, activeAppVersionId: id })
			this.processes.set(processId, { serviceStackId: service.id, actionName: 'pipeline.build', appVersion: { id } })
			return Response.json({ id: processId, appVersion: { id }, serviceStackId: service.id, status: 'PENDING' })
		}
		const process = /^\/process\/([^/]+)$/.exec(path)
		if (process?.[1]) {
			const state = this.processes.get(process[1])
			if (!state) throw new Error('Cloud process missing')
			return Response.json({ id: process[1], ...state, status: 'FINISHED' })
		}
		const version = /^\/app-version\/([^/]+)$/.exec(path)
		if (version?.[1]) return Response.json({ id: version[1], ...this.versions.get(version[1]), status: 'ACTIVE' })
		const publish = /^\/service-stack\/([^/]+)\/enable-subdomain-access$/.exec(path)
		if (publish?.[1] && method === 'PUT') {
			const service = this.service(publish[1])
			this.services.set(service.id, { ...service, subdomainAccess: true })
			return Response.json({ success: true })
		}
		throw new Error(`Unexpected mock Zerops request ${method} ${path}`)
	}
	async close() {
		await this.server.stop(true)
	}
}
