// `ctx.services` (ADR-0097): a site that declares `services: ['<name>']` calls the private service the platform runs for
// the contract. The runtime adapter supplies the transport; the call is bound to its request, as a connector's is.

import type { ServiceClient, ServiceResult } from '../contract/context'
import { isActiveRequest, type RequestFrame } from './capability'

/**
 * How a call reaches a private service: on Cloudflare the object's `FABRIKA_SERVICE` binding. It rejects when the
 * service could not answer (a full pool, an instance that did not start); the service's own answer, any status, resolves.
 */
export type ServiceTransport = (service: string, request: Request, signal: AbortSignal) => Promise<Response>

/**
 * What a runtime adapter supplies (`BootOptions.services`): a call to one of the service's `instances` instances. `boot`
 * binds it to the approved contract's cap, so a site never chooses how many run.
 */
export type ServiceBinding = (service: string, instances: number, request: Request, signal: AbortSignal) => Promise<Response>

const ENDED: ServiceResult = Object.freeze({ outcome: 'unavailable', message: 'the request that held ctx.services has ended' })

/** `ctx.services` of one request or attempt: a client for each declared service, refused once its frame ended. */
export function servicesContext(
	names: readonly string[],
	transport: ServiceTransport,
	frame: RequestFrame,
	signal: AbortSignal,
): Readonly<Record<string, ServiceClient>> {
	const call = async (name: string, request: Request): Promise<ServiceResult> => {
		if (!isActiveRequest(frame) || frame.ended) {
			return ENDED
		}
		if (!(request instanceof Request)) {
			return { outcome: 'unavailable', message: `ctx.services.${name}.fetch takes a Request` }
		}
		try {
			return { outcome: 'ok', response: await transport(name, request, signal) }
		} catch {
			// Never the error itself: it may quote the request.
			return signal.aborted
				? { outcome: 'timeout', message: `the site's time ran out before '${name}' answered` }
				: { outcome: 'unavailable', message: `the service '${name}' could not answer` }
		}
	}
	return Object.freeze(Object.fromEntries(names.map((name) => [name, Object.freeze({ fetch: (request: Request) => call(name, request) })])))
}
