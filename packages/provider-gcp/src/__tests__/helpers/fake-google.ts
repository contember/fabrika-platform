// Fake Google APIs for the service clients' tests. The fake checks that each request is what Google asks for: a service
// this provider calls, the fake's bearer, a JSON body only with its content type, and no redirect followed. It records
// every call and answers what the test's handler for `<METHOD> <url without its query>` returns. A request without a
// handler answers `FAKE_ROUTE_MISSING`, so a test sees every call it did not expect. No request leaves the process.

import { GOOGLE_SERVICES, type GoogleClientOptions } from '../../google/rest'

/** The bearer the fake's token source hands out; a test asserts it never shows in an error or a log. */
export const FAKE_GOOGLE_TOKEN = 'ya29.fake-google-bearer.0123456789abcdef'

/** One request the fake received. */
export interface FakeGoogleCall {
	readonly method: string
	/** The URL without its query. */
	readonly url: string
	readonly query: Readonly<Record<string, string>>
	readonly body: unknown
}

/** An answer with a status or headers of its own; a plain object answers `200`. */
export class FakeGoogleAnswer {
	constructor(
		readonly status: number,
		readonly body: Readonly<Record<string, unknown>> | undefined,
		readonly headers: Readonly<Record<string, string>> = {},
	) {}
}

export type FakeGoogleResult = FakeGoogleAnswer | Readonly<Record<string, unknown>>
export type FakeGoogleHandler = (call: FakeGoogleCall, calls: readonly FakeGoogleCall[]) => FakeGoogleResult

const MESSAGE = `the fake's message, which quotes ${FAKE_GOOGLE_TOKEN}`

/** An error as Cloud Build and Artifact Registry write one, with an `ErrorInfo` when `reason` is given. */
export function googleError(status: number, code: string, reason?: string, headers: Readonly<Record<string, string>> = {}): FakeGoogleAnswer {
	const details = reason === undefined ? [] : [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason, domain: 'googleapis.com' }]
	return new FakeGoogleAnswer(status, { error: { code: status, message: MESSAGE, status: code, details } }, headers)
}

/** An error as Cloud Storage and Cloud SQL write one: no status, a reason in `errors`. */
export function legacyGoogleError(status: number, reason: string): FakeGoogleAnswer {
	return new FakeGoogleAnswer(status, { error: { code: status, message: MESSAGE, errors: [{ message: MESSAGE, domain: 'global', reason }] } })
}

/** The status the fake answers a request Google would not take: no handler ever sees it. */
export const FAKE_REFUSAL = 'FAKE_REQUEST_REFUSED'
export const FAKE_ROUTE_MISSING = 'FAKE_ROUTE_MISSING'

/** Client options against `handlers`, and the calls they received. */
export function fakeGoogle(
	handlers: Readonly<Record<string, FakeGoogleHandler>>,
): { readonly options: GoogleClientOptions; readonly calls: FakeGoogleCall[] } {
	const calls: FakeGoogleCall[] = []
	const options: GoogleClientOptions = {
		tokens: { token: () => Promise.resolve(FAKE_GOOGLE_TOKEN) },
		fetch: (input, init) => {
			const parsed = new URL(input)
			const url = `${parsed.origin}${parsed.pathname}`
			const method = init.method ?? 'GET'
			const headers = new Headers(init.headers)
			const hasBody = typeof init.body === 'string'
			const body: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
			const call: FakeGoogleCall = { method, url, query: Object.fromEntries(parsed.searchParams), body }
			calls.push(call)
			const taken = Object.values(GOOGLE_SERVICES).some((root) => url.startsWith(`${root}/`))
				&& headers.get('authorization') === `Bearer ${FAKE_GOOGLE_TOKEN}`
				&& init.redirect === 'manual'
				&& (headers.get('content-type') === 'application/json') === hasBody
				&& (init.body === undefined || hasBody)
			const handler = handlers[`${method} ${url}`]
			const answered = (): FakeGoogleResult => {
				if (!taken) return googleError(400, FAKE_REFUSAL)
				return handler === undefined ? googleError(404, FAKE_ROUTE_MISSING) : handler(call, calls)
			}
			const result = answered()
			const answer = result instanceof FakeGoogleAnswer ? result : new FakeGoogleAnswer(200, result)
			const text = answer.body === undefined ? null : JSON.stringify(answer.body)
			return Promise.resolve(new Response(text, { status: answer.status, headers: { 'content-type': 'application/json', ...answer.headers } }))
		},
	}
	return { options, calls }
}
