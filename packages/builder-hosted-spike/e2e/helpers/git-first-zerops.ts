import { expect } from 'bun:test'
import { z } from 'zod'
import { fetchImplementation } from '../../../iam/src/__tests__/helpers/oauth'
import { createZeropsApi } from '../../../provider-zerops/src/api'

/** Records native API effects and archive bytes; ACTIVE is simulated, never application execution. */
export function gitFirstZerops() {
	const requests: { method: string; path: string; body: unknown }[] = []
	const uploads: { versionId: string; files: Map<string, string> }[] = []
	const versions = new Set<string>()
	const environment = new Map<string, string>()
	let activeVersion: string | undefined
	const service = () => ({
		id: 'service-1',
		name: 'app',
		projectId: 'project-1',
		status: 'ACTIVE',
		serviceStackTypeInfo: { serviceStackTypeVersionName: 'alpine/bun@1.3' },
		activeAppVersion: activeVersion ? { id: activeVersion } : null,
		subdomainAccess: false,
	})
	const transport = fetchImplementation(async (input, init) => {
		const request = new Request(input, init), url = new URL(request.url), method = request.method
		expect(['api.app-prg1.zerops.io', 'proxy.app-prg1.zerops.io']).toContain(url.hostname)
		const path = url.pathname.replace('/api/rest/public', '')
		if (path === '/api/rest/object-storage/upload') {
			expect(method).toBe('PUT')
			expect(request.headers.has('authorization')).toBe(false)
			const versionId = url.searchParams.get('signature') ?? ''
			expect(versions.has(versionId)).toBe(true)
			const bytes = Bun.gunzipSync(new Uint8Array(await request.arrayBuffer())), files = new Map<string, string>()
			for (let offset = 0; bytes[offset] !== 0;) {
				const text = (start: number, length: number) =>
					new TextDecoder().decode(bytes.subarray(offset + start, offset + start + length)).replace(/\0.*$/s, '')
				const name = text(0, 100), size = Number.parseInt(text(124, 12), 8)
				if (!Number.isFinite(size) || offset + 512 + size > bytes.length) throw new Error('Invalid uploaded tar')
				files.set(name, new TextDecoder().decode(bytes.subarray(offset + 512, offset + 512 + size)))
				offset += 512 + Math.ceil(size / 512) * 512
			}
			uploads.push({ versionId, files })
			return new Response(null, { status: 200 })
		}
		expect(request.headers.get('authorization')).toBe('Bearer external-zerops-test-token')
		const raw = method === 'GET' ? '' : await request.text(), body: unknown = raw ? JSON.parse(raw) : null
		requests.push({ method, path, body })
		if (method === 'GET' && path === '/project/project-1/log') return Response.json({ urlPlain: '' })
		if (method === 'GET' && path === '/project/project-1') return Response.json({ id: 'project-1', name: 'private-preview', status: 'ACTIVE' })
		if (method === 'GET' && path === '/project/project-1/service-stack') return Response.json({ list: [service()], totalCount: 1 })
		if (method === 'GET' && (path === '/service-stack/service-1' || path === '/service-stack-by-name/project-1/app')) return Response.json(service())
		if (method === 'GET' && path === '/service-stack/service-1/env') {
			return Response.json({ items: [...environment].map(([key, content]) => ({ id: key, key, content, type: 'USER' })) })
		}
		if (method === 'POST' && path === '/service-stack/service-1/user-data') {
			const value = z.object({ key: z.string(), content: z.string() }).parse(body)
			environment.set(value.key, value.content)
			return Response.json({ id: `env-${value.key}`, actionName: 'stack.updateUserData', serviceStackId: 'service-1' })
		}
		if (method === 'PUT' && path.startsWith('/service-stack/service-1/user-data/')) {
			const value = z.object({ content: z.string() }).parse(body)
			environment.set(path.split('/').at(-1) ?? '', value.content)
			return Response.json({ id: 'env-update', actionName: 'stack.updateUserData', serviceStackId: 'service-1' })
		}
		if (method === 'POST' && path === '/service-stack/service-1/app-version') {
			const id = `version-${versions.size + 1}`
			versions.add(id)
			return Response.json({
				id,
				serviceStackId: 'service-1',
				uploadUrl: `https://proxy.app-prg1.zerops.io/api/rest/object-storage/upload?signature=${id}`,
			})
		}
		const build = /^\/app-version\/([^/]+)\/build-and-deploy$/.exec(path)
		if (method === 'PUT' && build?.[1]) {
			expect(uploads.some(upload => upload.versionId === build[1])).toBe(true)
			activeVersion = build[1]
			return Response.json({ id: `build-${activeVersion}`, appVersion: { id: activeVersion }, serviceStackId: 'service-1', status: 'PENDING' })
		}
		if (method === 'GET' && path.startsWith('/process/')) {
			return Response.json({ id: path.slice('/process/'.length), status: 'FINISHED', serviceStackId: 'service-1', appVersion: { id: activeVersion } })
		}
		if (method === 'GET' && path.startsWith('/app-version/')) {
			return Response.json({ id: path.slice('/app-version/'.length), status: 'ACTIVE', serviceStackId: 'service-1', projectId: 'project-1' })
		}
		throw new Error(`Unexpected Zerops transport ${method} ${path}`)
	})
	return {
		transport,
		requests,
		uploads,
		setActiveVersion: (id: string | undefined) => {
			activeVersion = id
		},
		api: createZeropsApi({ token: 'external-zerops-test-token', fetchImpl: transport, sleep: async () => {} }),
	}
}
