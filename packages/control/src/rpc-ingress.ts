import type { Middleware } from '@fabrika/auth'

export const CONTROL_RPC_METHOD_METADATA: Readonly<Record<string, { readonly maxRequestBytes: number }>> = {
	'deliveryPublications.create': { maxRequestBytes: 65536 },
}

const MAX_CONTROL_RPC_BYTES = 1024 * 1024

export function controlRpcIngress<Ctx>(): Middleware<Ctx> {
	return async (request, _ctx, next) => {
		const path = `/${new URL(request.url).pathname.split('/').filter(Boolean).join('/')}`
		if (request.method !== 'POST' || (path !== '/api/rpc' && path !== '/api/automation/rpc')) return next()
		const reader = request.clone().body?.getReader()
		if (reader === undefined) return next()
		const chunks: Uint8Array[] = []
		let size = 0
		try {
			while (true) {
				const chunk = await reader.read()
				if (chunk.done) break
				size += chunk.value.byteLength
				if (size > MAX_CONTROL_RPC_BYTES) {
					void reader.cancel().catch(() => {})
					void request.body?.cancel().catch(() => {})
					return Response.json({ error: { type: 'validation', message: 'RPC request exceeds 1 MiB' } }, { status: 413 })
				}
				chunks.push(chunk.value)
			}
		} finally {
			reader.releaseLock()
		}
		const bytes = new Uint8Array(size)
		let offset = 0
		for (const chunk of chunks) {
			bytes.set(chunk, offset)
			offset += chunk.byteLength
		}
		let value: unknown
		try {
			value = JSON.parse(new TextDecoder().decode(bytes))
		} catch {
			return next()
		}
		const methods = rpcMethods(value)
		for (const method of methods) {
			const metadata = CONTROL_RPC_METHOD_METADATA[method]
			if (metadata !== undefined && bytes.byteLength > metadata.maxRequestBytes) {
				return Response.json({ error: { type: 'validation', message: 'RPC request exceeds 64 KiB' } }, { status: 413 })
			}
		}
		return next()
	}
}

function rpcMethods(value: unknown): string[] {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return []
	const batch: unknown = Reflect.get(value, 'batch')
	if (Array.isArray(batch)) return batch.flatMap(rpcMethods)
	const method: unknown = Reflect.get(value, 'method')
	return typeof method === 'string' ? [method] : []
}
