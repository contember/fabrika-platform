import type { Fetcher, R2Bucket } from '@cloudflare/workers-types/experimental'
import type { BlobStore } from '@fabrika/platform'
import { z } from 'zod'

export interface NativeBuilderBody {
	getReader(): {
		read(): Promise<{ done: boolean; value?: unknown }>
		cancel(reason?: unknown): Promise<void>
		releaseLock(): void
	}
}

export interface NativeBuilderR2Bucket {
	put(key: string, value: string | ArrayBuffer): Promise<unknown>
	get(key: string): Promise<{ body: NativeBuilderBody; text(): Promise<string> } | null>
	delete(key: string): Promise<void>
}

export interface NativeBuilderAssetBinding {
	fetch(url: string, init: { method: 'GET' }): Promise<{
		body: NativeBuilderBody | null
		status: number
		statusText: string
		headers: { forEach(callback: (value: string, name: string) => void): void }
	}>
}

export function portableNativeBody(body: NativeBuilderBody): ReadableStream<Uint8Array> {
	const reader = body.getReader()
	return new ReadableStream({
		async pull(controller) {
			try {
				const chunk = await reader.read()
				if (chunk.done) {
					reader.releaseLock()
					controller.close()
				} else controller.enqueue(z.instanceof(Uint8Array).parse(chunk.value))
			} catch (error) {
				await reader.cancel().catch(() => {})
				reader.releaseLock()
				controller.error(error)
			}
		},
		async cancel(reason) {
			try {
				await reader.cancel(reason)
			} finally {
				reader.releaseLock()
			}
		},
	})
}

export function cloudflareBuilderBlobStore(bucket: Pick<R2Bucket, 'put' | 'get' | 'delete'>): BlobStore
export function cloudflareBuilderBlobStore(bucket: NativeBuilderR2Bucket): BlobStore
export function cloudflareBuilderBlobStore(bucket: NativeBuilderR2Bucket): BlobStore {
	return {
		async put(key, value) {
			if (typeof value === 'string' || value instanceof ArrayBuffer) {
				await bucket.put(key, value)
				return
			}
			const reader = value.getReader()
			const chunks: Uint8Array[] = []
			let size = 0
			try {
				for (;;) {
					const chunk = await reader.read()
					if (chunk.done) break
					const bytes = z.instanceof(Uint8Array).parse(chunk.value)
					size += bytes.byteLength
					if (size > 1_000_000) throw new Error('Builder artifact exceeds its byte budget')
					chunks.push(bytes)
				}
			} catch (error) {
				await reader.cancel().catch(() => {})
				throw error
			} finally {
				reader.releaseLock()
			}
			const bytes = new Uint8Array(size)
			let offset = 0
			for (const chunk of chunks) {
				bytes.set(chunk, offset)
				offset += chunk.byteLength
			}
			await bucket.put(key, bytes.buffer)
		},
		async get(key) {
			const object = await bucket.get(key)
			if (!object) return null
			const body = portableNativeBody(object.body)
			return { body, text: () => new Response(body).text() }
		},
		delete: (key) => bucket.delete(key),
	}
}

export function fetchCloudflareBuilderAsset(assets: Pick<Fetcher, 'fetch'>, url: string): Promise<Response>
export function fetchCloudflareBuilderAsset(assets: NativeBuilderAssetBinding, url: string): Promise<Response>
export async function fetchCloudflareBuilderAsset(assets: NativeBuilderAssetBinding, url: string): Promise<Response> {
	const asset = await assets.fetch(url, { method: 'GET' })
	const headers = new Headers()
	asset.headers.forEach((value, name) => headers.append(name, value))
	return new Response(asset.body ? portableNativeBody(asset.body) : null, { status: asset.status, statusText: asset.statusText, headers })
}
