import { SwarmError } from './errors'

export function decodeBase64(value: string): Uint8Array<ArrayBuffer> {
	if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) throw new SwarmError('protocol')
	const bytes = Uint8Array.from(atob(value), (character) => character.charCodeAt(0))
	if (encodeBase64(bytes) !== value) throw new SwarmError('protocol')
	return bytes
}

export function encodeBase64(bytes: Uint8Array): string {
	let text = ''
	for (const byte of bytes) text += String.fromCharCode(byte)
	return btoa(text)
}

export function joinBytes(chunks: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
	const result = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.byteLength, 0))
	let offset = 0
	for (const chunk of chunks) {
		result.set(chunk, offset)
		offset += chunk.byteLength
	}
	return result
}
