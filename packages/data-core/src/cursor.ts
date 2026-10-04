import { type JsonValue, jsonValueSchema, stableIdSchema } from '@fabrika/data-contract'
import { fail } from './sql-seam.js'

export interface CursorPayload {
	version: 1
	binding: string
	parents: string[]
	ancestorSelectors: (string | null)[]
	position: JsonValue[]
}

function parsePayload(value: unknown): CursorPayload {
	const parsed = jsonValueSchema.safeParse(value)
	if (!parsed.success || parsed.data === null || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) return fail('invalid_input')
	const object = parsed.data
	const { version, binding, parents, ancestorSelectors, position } = object
	if (
		Object.keys(object).length !== 5 || version !== 1 || typeof binding !== 'string' || !/^[0-9a-f]{64}$/.test(binding)
		|| !Array.isArray(parents) || parents.length > 2 || !Array.isArray(position) || position.length < 1 || position.length > 129
		|| !Array.isArray(ancestorSelectors) || ancestorSelectors.length !== parents.length
	) return fail('invalid_input')
	return {
		version,
		binding,
		parents: parents.map(item => {
			const id = stableIdSchema.safeParse(item)
			return id.success ? id.data : fail('invalid_input')
		}),
		ancestorSelectors: ancestorSelectors.map(item =>
			item === null || (typeof item === 'string' && /^[0-9a-f]{64}$/.test(item)) ? item : fail('invalid_input')
		),
		position,
	}
}

export function cursorBodyLimit(key: CryptoKey): number {
	const algorithm = key.algorithm
	if (algorithm.name !== 'HMAC' || !('hash' in algorithm)) return fail('invalid_input')
	const hash = algorithm.hash
	if (typeof hash !== 'object' || hash === null || !('name' in hash)) return fail('invalid_input')
	const signatureBytes = hash.name === 'SHA-1'
		? 20
		: hash.name === 'SHA-256'
		? 32
		: hash.name === 'SHA-384'
		? 48
		: hash.name === 'SHA-512'
		? 64
		: fail('invalid_input')
	return Math.floor((2048 - 1 - Math.ceil(signatureBytes * 4 / 3)) * 3 / 4)
}

function base64(bytes: Uint8Array): string {
	return btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join('')).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}

function bytes(value: string): Uint8Array<ArrayBuffer> {
	if (!/^[A-Za-z0-9_-]+$/.test(value)) return fail('invalid_input')
	const decoded = atob(value.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - value.length % 4) % 4))
	const result = Uint8Array.from(decoded, character => character.charCodeAt(0))
	if (base64(result) !== value) return fail('invalid_input')
	return result
}

export function canonicalJson(value: JsonValue): string {
	if (value === null || typeof value !== 'object') return JSON.stringify(value)
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
	return `{${
		Object.keys(value).sort().map(key => {
			const item = value[key]
			if (item === undefined) return fail('invalid_input')
			return `${JSON.stringify(key)}:${canonicalJson(item)}`
		}).join(',')
	}}`
}

export async function digest(value: unknown): Promise<string> {
	const parsed = jsonValueSchema.safeParse(value)
	if (!parsed.success) return fail('invalid_input')
	const result = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalJson(parsed.data)))
	return Array.from(new Uint8Array(result), byte => byte.toString(16).padStart(2, '0')).join('')
}

export async function signCursor(payload: CursorPayload, key: CryptoKey): Promise<string> {
	const parsed = parsePayload(payload)
	const body = new TextEncoder().encode(JSON.stringify(parsed))
	const signature = await crypto.subtle.sign('HMAC', key, body)
	const result = `${base64(body)}.${base64(new Uint8Array(signature))}`
	if (result.length > 2048) return fail('too_large')
	return result
}

export async function verifyCursor(token: string, binding: string, key: CryptoKey): Promise<CursorPayload> {
	try {
		if (token.length > 2048) return fail('invalid_input')
		const parts = token.split('.')
		const body = parts[0]
		const signature = parts[1]
		if (parts.length !== 2 || body === undefined || signature === undefined) return fail('invalid_input')
		const encoded = bytes(body)
		if (!await crypto.subtle.verify('HMAC', key, bytes(signature), encoded)) return fail('invalid_input')
		const raw: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(encoded))
		const parsed = parsePayload(raw)
		if (parsed.binding !== binding) return fail('invalid_input')
		return parsed
	} catch {
		return fail('invalid_input')
	}
}
