// `ctx.services` where a container cloud runs the private service beside the application (ADR-0097): the platform hands
// the server `FABRIKA_SERVICE_ORIGINS`, and a call is one HTTP request to that origin. Who may reach the service, and that
// it reaches nothing, is the provider's network policy; nothing here is a credential.

import { FABRIKA_HOP_HEADERS } from '@fabrika/auth-core'
import { BootError } from './boot.js'
import { readBoundedBytes } from './bounded.js'
import type { ServiceBinding } from './services.js'

const VARIABLE = 'FABRIKA_SERVICE_ORIGINS'
/** The largest request body a call carries: the same as on Cloudflare (`SERVICE_MAX_REQUEST_BYTES`). */
const MAX_REQUEST_BYTES = 32 * 1024 * 1024

/** The binding to the services the platform named, or nothing without any; `boot` then refuses a contract that has one. */
export function originServices(framework: Readonly<Record<string, string>>): { readonly services?: ServiceBinding } {
	const text = framework[VARIABLE]?.trim() ?? ''
	if (text === '') return {}
	const origins = readOrigins(text)
	return {
		// How many instances run is the provider's to keep to the approved cap; the cluster's own address spreads the calls.
		services: async (service, _instances, request, signal) => {
			const origin = Object.hasOwn(origins, service) ? origins[service] : undefined
			if (origin === undefined) throw new Error('the platform runs no such service')
			const headers = new Headers(request.headers)
			for (const name of FABRIKA_HOP_HEADERS) headers.delete(name)
			const target = new URL(request.url)
			const body = request.method === 'GET' || request.method === 'HEAD' ? null : await boundedBody(request)
			return await fetch(`${origin}${target.pathname}${target.search}`, { method: request.method, headers, body, redirect: 'manual', signal })
		},
	}
}

function isOrigin(value: unknown): value is string {
	return typeof value === 'string' && value.startsWith('http://') && URL.parse(value)?.origin === value
}

function readOrigins(text: string): Readonly<Record<string, string>> {
	const refused = new BootError([`${VARIABLE} is not a JSON object of http origins by service name`])
	let parsed: unknown
	try {
		parsed = JSON.parse(text)
	} catch {
		throw refused
	}
	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw refused
	const origins: Record<string, string> = {}
	for (const [name, origin] of Object.entries(parsed)) {
		if (!isOrigin(origin)) throw refused
		origins[name] = origin
	}
	return origins
}

async function boundedBody(request: Request): Promise<Uint8Array<ArrayBuffer>> {
	const body = await readBoundedBytes(request.body, { maxBytes: MAX_REQUEST_BYTES, declaredLength: request.headers.get('content-length') })
	if (body === null) throw new Error('the request body is larger than a service call carries')
	return body
}
