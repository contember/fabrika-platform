import { createHash } from 'node:crypto'
import { sourceAbortable } from './kernel-repository'
import { SourceMutationError } from './mutation-store'

export function sourcePrivateKeyDigest(value: string): Buffer {
	if (value.length < 32 || value.length > 4096 || !/^[\x21-\x7e]+$/.test(value)) throw new Error('invalid Source private key')
	return createHash('sha256').update(value).digest()
}

export function sourcePrivateOrigin(value: string): string {
	const url = new URL(value)
	if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
		throw new Error('invalid Source private origin')
	}
	return url.origin
}

export async function readSourcePrivateJson(body: ReadableStream<Uint8Array> | null, signal: AbortSignal, maxBytes: number): Promise<unknown> {
	if (body === null) throw new SourceMutationError('refused')
	const reader = body.getReader(), chunks: Uint8Array[] = []
	let size = 0
	try {
		for (;;) {
			const next = await sourceAbortable(reader.read(), signal)
			if (next.done) break
			size += next.value.byteLength
			if (size > maxBytes) throw new SourceMutationError('refused')
			chunks.push(next.value)
		}
		const bytes = new Uint8Array(size)
		let offset = 0
		for (const chunk of chunks) {
			bytes.set(chunk, offset)
			offset += chunk.byteLength
		}
		return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
	} finally {
		void reader.cancel().catch(() => {})
		reader.releaseLock()
	}
}

export function sourcePrivateResponse(value: unknown, maxBytes: number, status = 200): Response {
	const text = JSON.stringify(value)
	if (Buffer.byteLength(text) > maxBytes) throw new SourceMutationError('refused')
	return new Response(text, { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })
}
