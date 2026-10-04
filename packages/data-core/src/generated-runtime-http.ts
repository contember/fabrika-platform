import { DATA_LIMITS, dataFaultCodeSchema } from '@fabrika/data-contract'
import { z } from 'zod'
import { normalizeDataError } from './authority-port.js'
import { readBoundedBody } from './data-http.js'
import { createGeneratedRuntimeService, type GeneratedDataTransport, type GeneratedRuntime, InvocationDeadline } from './generated-runtime.js'
import { boundedJson, parseDataRequest, parseDataResult } from './invocation-schema.js'
import { fail } from './sql-seam.js'

export interface GeneratedHttpFetcher {
	fetch(request: Request): Promise<Response>
}
const defaultFetcher: GeneratedHttpFetcher = { fetch: request => fetch(request) }
const httpFaultSchema = z.strictObject({ code: dataFaultCodeSchema })

function trustedUrl(value: string): URL {
	try {
		const url = new URL(value)
		const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
		if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) || url.username || url.password || url.search || url.hash) {
			return fail('invalid_input')
		}
		return url
	} catch {
		return fail('invalid_input')
	}
}

export function createGeneratedRuntimeHttp(options: { origin: string; fetcher?: GeneratedHttpFetcher }): GeneratedRuntime {
	const origin = trustedUrl(options.origin)
	if (origin.pathname !== '/') fail('invalid_input')
	const fetcher = options.fetcher ?? defaultFetcher
	return createGeneratedRuntimeService({
		async fetch(request) {
			const target = new URL(request.url)
			target.protocol = origin.protocol
			target.host = origin.host
			const response = await fetcher.fetch(new Request(target, request))
			if (response.status >= 300 && response.status < 400) {
				void response.body?.cancel().catch(() => {})
				return fail('unavailable')
			}
			return response
		},
	})
}

/** The endpoint is operator configuration. DNS/network custody is enforced by the provider. */
export function createGeneratedDataHttpTransport(options: {
	endpoint: string
	fetcher?: GeneratedHttpFetcher
	signal?: AbortSignal
}): GeneratedDataTransport {
	const endpoint = trustedUrl(options.endpoint).href
	const fetcher = options.fetcher ?? defaultFetcher
	const signal = options.signal ?? new AbortController().signal
	return {
		async execute(value) {
			const deadline = new InvocationDeadline(signal)
			try {
				const request = parseDataRequest(value)
				const response = await deadline.run(() =>
					fetcher.fetch(
						new Request(endpoint, {
							method: 'POST',
							headers: { 'content-type': 'application/json' },
							body: boundedJson(request, DATA_LIMITS.maxRequestBytes),
							redirect: 'manual',
							signal: deadline.signal,
						}),
					)
				)
				if (response.status >= 300 && response.status < 400) {
					void response.body?.cancel().catch(() => {})
					return fail('unavailable')
				}
				const bytes = await deadline.run(() => readBoundedBody(response.body, DATA_LIMITS.maxResponseBytes, deadline.signal))
				const decoded: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
				if (!response.ok) {
					const fault = httpFaultSchema.safeParse(decoded)
					return fail(fault.success ? fault.data.code : 'unavailable')
				}
				return parseDataResult(decoded)
			} catch (error) {
				throw normalizeDataError(error)
			} finally {
				deadline.dispose()
			}
		},
	}
}

export function createGeneratedRuntimeEnvironment(options: { dataEndpoint?: string }): { FABRIKA_DATA_ENDPOINT?: string } {
	return options.dataEndpoint === undefined ? {} : { FABRIKA_DATA_ENDPOINT: trustedUrl(options.dataEndpoint).href }
}
