import type { SqlDatabase } from '@fabrika/platform'
import { createZeropsApi } from '@fabrika/provider-zerops'
import type { ZeropsRuntimeAllocationRequest, ZeropsService, ZeropsServiceEnv } from '@fabrika/provider-zerops'
import { expect } from 'bun:test'
import { z } from 'zod'
import { validateYaml } from '../../../installation-zerops/zerops/validate'
import { prop } from '../../../provider-zerops/src/api/readers'
import { SqlSourceMutationStore } from '../mutation-store'
import type { SourceUploadFetch } from '../service'

export type RuntimeAllocationNativeFault =
	| 'none'
	| 'import-lost'
	| 'process-lost'
	| 'foreign-process'
	| 'port-lag'
	| 'port-forever'
	| 'port-lost'
	| 'port-500'
	| 'origin-missing'
	| 'origin-ambiguous'
	| 'origin-external'
	| 'bootstrap-env'
	| 'bootstrap-upload-lost'

export function createRuntimeAllocationNativeFixture(options: {
	readonly request: ZeropsRuntimeAllocationRequest
	readonly sourceDatabase: SqlDatabase
	readonly fault?: RuntimeAllocationNativeFault
	readonly signalPolicy?: 'exact' | 'independent'
}) {
	const request = options.request, fault = options.fault ?? 'none', store = new SqlSourceMutationStore(options.sourceDatabase)
	const controller = new AbortController(), calls: { method: string; path: string; body: unknown }[] = []
	const assignedDataOrigin = 'https://proxy-native-d39-8080.prg1.zerops.app'
	const assignedGeneratedOrigin = 'https://generated-native-e74-8080.prg1.zerops.app'
	const services = new Map<string, ZeropsService>([
		[request.proxyServiceId, {
			id: request.proxyServiceId,
			name: 'proxy',
			projectId: request.trustedProjectId,
			status: 'ACTIVE',
			subdomainAccess: true,
		}],
		[request.iamServiceId, { id: request.iamServiceId, name: 'iam', projectId: request.trustedProjectId, status: 'ACTIVE', subdomainAccess: false }],
	])
	const environments = new Map<string, ZeropsServiceEnv[]>(), versions = new Map<string, { serviceStackId: string; projectId: string }>()
	const processes = new Map<string, { serviceStackId: string; actionName: string; appVersion?: { id: string } }>()
	let publications = 0, originReads = 0, elapsed = 0, bootstrapPolls = 0, allocationFinished = false
	const uploadedArchives: { name: string; content: string }[][] = []
	const requiredService = (id: string) => {
		const service = services.get(id)
		if (service === undefined) throw new Error('unknown mock service')
		return service
	}
	const wireService = (service: ZeropsService) => ({
		...service,
		activeAppVersion: service.activeAppVersionId === undefined ? null : { id: service.activeAppVersionId },
	})
	const assertFenced = async () => {
		const record = await store.read(request.allocationId)
		if (!allocationFinished) {
			expect(record?.state).toBe('unknown')
			expect(record?.workerId).not.toBeNull()
			expect(record?.receipt).toContain('unknown:')
		}
	}
	const assertSignal = (signal: AbortSignal | null | undefined) => {
		if (options.signalPolicy === 'independent') {
			expect(signal).toBeInstanceOf(AbortSignal)
			signal?.throwIfAborted()
		} else expect(signal).toBe(controller.signal)
	}
	const api = createZeropsApi({
		token: 'private-test-pat',
		sleep: async () => {},
		fetchImpl: async (url, init) => {
			const parsed = new URL(String(url)), path = parsed.pathname.replace('/api/rest/public', ''), method = init?.method ?? 'GET'
			const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : null
			calls.push({ method, path, body })
			expect(new Headers(init?.headers).get('authorization')).toBe('Bearer private-test-pat')
			assertSignal(init?.signal)
			if (method !== 'GET') await assertFenced()
			const project = /^\/project\/([^/]+)$/.exec(path)
			if (method === 'GET' && project !== null) return Response.json({ id: project[1], name: 'configured-project', status: 'ACTIVE' })
			const list = /^\/project\/([^/]+)\/service-stack$/.exec(path)
			if (list !== null) {
				const selected = [...services.values()].filter(service => service.projectId === list[1]).map(wireService)
				return Response.json({ list: selected, totalCount: selected.length })
			}
			const find = /^\/service-stack-by-name\/([^/]+)\/([^/]+)$/.exec(path)
			if (find !== null) {
				const found = [...services.values()].find(service => service.projectId === find[1] && service.name === find[2])
				return found === undefined ? Response.json({ code: 'serviceStackNotFound' }, { status: 400 }) : Response.json(wireService(found))
			}
			const importing = /^\/project\/([^/]+)\/service-stack\/import$/.exec(path)
			if (importing !== null && method === 'POST') {
				const projectId = importing[1], { yaml } = z.object({ yaml: z.string() }).parse(body)
				if (projectId === undefined || yaml === undefined) throw new Error('missing mock import')
				expect(validateYaml('import', yaml)).toEqual([])
				const native: unknown = Bun.YAML.parse(yaml), entries = prop(native, 'services')
				if (!Array.isArray(entries)) throw new Error('missing native services')
				const serviceStacks = entries.map((entry: unknown) => {
					const { hostname: name, type: base } = z.object({ hostname: z.string(), type: z.string() }).parse(entry)
					if (name === undefined || base === undefined) throw new Error('invalid native service')
					expect(prop(entry, 'envIsolation')).toBe('service')
					expect(prop(entry, 'startWithoutCode')).toBe(true)
					expect(prop(entry, 'envVariables')).toBeUndefined()
					const id = `assigned-${services.size}`, processId = `import-${id}`
					services.set(id, { id, name, base, projectId, status: 'ACTIVE', subdomainAccess: false, activeAppVersionId: `empty-${id}` })
					processes.set(processId, { serviceStackId: id, actionName: 'stack.create' })
					return { id, name, processes: [{ id: processId, actionName: 'stack.create', serviceStackId: id, status: 'PENDING' }] }
				})
				if (fault === 'import-lost') throw new Error('private-test-pat lost import response')
				return Response.json({ projectId, serviceStacks })
			}
			const serviceRead = /^\/service-stack\/([^/]+)$/.exec(path)
			if (serviceRead?.[1] !== undefined) return Response.json(wireService(requiredService(serviceRead[1])))
			const envRead = /^\/service-stack\/([^/]+)\/env$/.exec(path)
			if (envRead?.[1] !== undefined) {
				const service = requiredService(envRead[1]), items = [...environments.get(service.id) ?? []]
				if (fault === 'bootstrap-env' && service.name === request.roles.generated) {
					items.push({ id: 'bad', key: 'FABRIKA_IAM_KEY', content: 'private', type: 'USER' })
				}
				if (service.subdomainAccess) {
					let content = service.id === request.proxyServiceId ? assignedDataOrigin : assignedGeneratedOrigin
					if (service.name === request.roles.generated && !allocationFinished) {
						originReads++
						if (fault === 'origin-missing' || (originReads < 3 && fault !== 'origin-ambiguous' && fault !== 'origin-external')) content = ''
						if (fault === 'origin-ambiguous') content += '\nhttps://second-native.prg1.zerops.app'
						if (fault === 'origin-external') content = 'https://external.example.test'
					}
					items.push({ id: 'origin', key: 'zeropsSubdomain', content, type: 'SYSTEM' })
				}
				return Response.json({ items })
			}
			const createVersion = /^\/service-stack\/([^/]+)\/app-version$/.exec(path)
			if (createVersion?.[1] !== undefined && method === 'POST') {
				const service = requiredService(createVersion[1]), id = `version-${versions.size}`
				if (service.projectId === undefined) throw new Error('missing project')
				versions.set(id, { serviceStackId: service.id, projectId: service.projectId })
				return Response.json({
					id,
					serviceStackId: service.id,
					uploadUrl: `https://proxy.app-prg1.zerops.io/api/rest/object-storage/upload?signature=${id}`,
				})
			}
			const build = /^\/app-version\/([^/]+)\/build-and-deploy$/.exec(path)
			if (build?.[1] !== undefined && method === 'PUT') {
				const id = build[1], version = versions.get(id), { zeropsYaml: yaml } = z.object({ zeropsYaml: z.string() }).parse(body)
				if (version === undefined || yaml === undefined) throw new Error('unknown mock version')
				expect(validateYaml('zerops-yaml', yaml)).toEqual([])
				const service = requiredService(version.serviceStackId), processId = `build-${id}`
				services.set(service.id, { ...service, activeAppVersionId: id })
				processes.set(processId, { serviceStackId: service.id, actionName: 'pipeline.build', appVersion: { id } })
				return Response.json({ id: processId, appVersion: { id }, serviceStackId: service.id, status: 'PENDING' })
			}
			const processRead = /^\/process\/([^/]+)$/.exec(path)
			if (processRead?.[1] !== undefined) {
				const id = processRead[1], process = processes.get(id)
				if (process === undefined) throw new Error('unknown mock process')
				if (!allocationFinished) {
					const durable = await store.read(request.allocationId)
					expect(durable?.receipt).toContain(id)
					if (fault === 'process-lost') throw new Error('process read lost')
					if (fault === 'foreign-process') return Response.json({ id: 'foreign-id', ...process, status: 'FINISHED' })
				}
				if (id === 'build-version-0') bootstrapPolls++
				return Response.json({ id, ...process, status: id === 'build-version-0' && elapsed < 360_000 ? 'RUNNING' : 'FINISHED' })
			}
			const versionRead = /^\/app-version\/([^/]+)$/.exec(path)
			if (versionRead?.[1] !== undefined) return Response.json({ id: versionRead[1], ...versions.get(versionRead[1]), status: 'ACTIVE' })
			const publishing = /^\/service-stack\/([^/]+)\/enable-subdomain-access$/.exec(path)
			if (publishing?.[1] !== undefined && method === 'PUT') {
				publications++
				if (fault === 'port-lost') throw new Error('lost publication')
				if (fault === 'port-forever' || (fault === 'port-lag' && publications < 3) || fault === 'port-500') {
					return Response.json({ code: 'serviceStackIsNotHttp' }, { status: fault === 'port-500' ? 500 : 400 })
				}
				const service = requiredService(publishing[1])
				services.set(service.id, { ...service, subdomainAccess: true })
				return Response.json({ success: true })
			}
			const writeEnv = /^\/service-stack\/([^/]+)\/user-data$/.exec(path)
			if (writeEnv?.[1] !== undefined && method === 'POST') {
				const service = requiredService(writeEnv[1]), { key, content } = z.object({ key: z.string(), content: z.string() }).parse(body)
				if (key === undefined || content === undefined) throw new Error('invalid mock env')
				expect(service.name).toBe(request.roles.trusted)
				const id = `env-${key}`, process = { serviceStackId: service.id, actionName: 'stack.updateUserData' }
				processes.set(id, process)
				environments.set(service.id, [...environments.get(service.id) ?? [], { id, key, content, type: 'USER' }])
				return Response.json({ id, ...process, status: 'PENDING' })
			}
			throw new Error(`Unexpected mock native request ${method} ${path}`)
		},
	})
	const uploadFetch: SourceUploadFetch = async (_url, init) => {
		await assertFenced()
		expect(init.method).toBe('PUT')
		expect(init.redirect).toBe('error')
		expect(new Headers(init.headers).has('authorization')).toBe(false)
		const bytes = Bun.gunzipSync(new Uint8Array(await new Response(init.body).arrayBuffer())), files: { name: string; content: string }[] = []
		for (let offset = 0; bytes[offset] !== 0;) {
			const text = (start: number, length: number) =>
				new TextDecoder().decode(bytes.subarray(offset + start, offset + start + length)).replace(/\0.*$/s, '')
			const name = text(0, 100), size = Number.parseInt(text(124, 12), 8)
			files.push({ name, content: new TextDecoder().decode(bytes.subarray(offset + 512, offset + 512 + size)) })
			offset += 512 + Math.ceil(size / 512) * 512
		}
		uploadedArchives.push(files)
		if (fault === 'bootstrap-upload-lost') throw new Error('private upload lost')
		return new Response(null, { status: 200 })
	}
	return {
		api,
		uploadFetch,
		signal: controller.signal,
		controller,
		services,
		calls,
		uploadedArchives,
		assignedDataOrigin,
		assignedGeneratedOrigin,
		sleep: async (ms: number, signal: AbortSignal) => {
			assertSignal(signal)
			elapsed += ms
		},
		markAllocationFinished: () => {
			allocationFinished = true
		},
		publications: () => publications,
		elapsed: () => elapsed,
		bootstrapPolls: () => bootstrapPolls,
		close: () => {
			controller.abort()
		},
	}
}
