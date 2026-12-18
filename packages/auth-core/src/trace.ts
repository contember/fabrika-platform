// The proxy's request id on the trace of each Worker a request passes. A service binding's `fetch` carries no trace
// context, so the proxy's trace and the application's are two traces; this attribute is what joins them.

/** The span attribute under which the proxy and the application Worker record the proxy's request id. */
export const REQUEST_ID_SPAN_ATTRIBUTE = 'fabrika.request_id'

/** A bounded token, as the proxy's UUID is; anything else is not recorded rather than echoed into a trace. */
const REQUEST_ID = /^[0-9A-Za-z-]{1,64}$/

/**
 * Record `requestId` on the invocation's active span (Workers' `ctx.tracing.getActiveSpan()`, the root span outside a
 * custom one). A context without tracing, a runtime older than the call, and an id that is not a bounded token record
 * nothing. Tracing never fails the request it describes, so nothing here throws.
 */
export function recordRequestId(context: unknown, requestId: string | null): void {
	if (requestId === null || !REQUEST_ID.test(requestId)) return
	try {
		const tracing = property(context, 'tracing')
		const getActiveSpan = property(tracing, 'getActiveSpan')
		if (typeof getActiveSpan !== 'function') return
		const span: unknown = Reflect.apply(getActiveSpan, tracing, [])
		const setAttribute = property(span, 'setAttribute')
		if (typeof setAttribute === 'function') Reflect.apply(setAttribute, span, [REQUEST_ID_SPAN_ATTRIBUTE, requestId])
	} catch {
		// A tracing API that throws loses the attribute, never the request.
	}
}

function property(target: unknown, name: string): unknown {
	return typeof target === 'object' && target !== null ? Reflect.get(target, name) : undefined
}
