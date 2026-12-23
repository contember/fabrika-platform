// A fake Azure Resource Manager for the service clients' tests. It checks that each request is what Resource Manager
// asks for: `https://management.azure.com`, the fake's bearer, an `api-version`, a JSON body only with its content type,
// and no redirect followed. It records every call and answers what the test's handler for `<METHOD> <path>` returns. A
// request without a handler answers `FakeRouteMissing`, so a test sees every call it did not expect. No request leaves
// the process.

import { ARM_ORIGIN, type ArmClientOptions, type ArmScope } from '../../azure/arm'

/** The bearer the fake's token source hands out; a test asserts it never shows in an error or a log. */
export const FAKE_ARM_TOKEN = 'fake.arm-bearer.0123456789abcdef'

/** The installation every fake request addresses. */
export const FAKE_SCOPE: ArmScope = { subscriptionId: '0f1e2d3c-4b5a-4968-8776-655443322110', resourceGroup: 'fabrika-prod' }

/** One request the fake received. */
export interface FakeArmCall {
	readonly method: string
	readonly path: string
	readonly apiVersion: string
	readonly query: Readonly<Record<string, string>>
	readonly body: unknown
}

/** An error answer, as Resource Manager writes one. */
export class FakeArmError {
	constructor(
		readonly code: string,
		readonly status: number,
		readonly headers: Readonly<Record<string, string>> = {},
	) {}
}

/** A success answer with a status of its own (`201`, `202`, `204`) or headers; a plain object answers `200`. */
export class FakeArmAnswer {
	constructor(
		readonly status: number,
		readonly body: Readonly<Record<string, unknown>> | undefined,
		readonly headers: Readonly<Record<string, string>> = {},
	) {}
}

export type FakeArmResult = FakeArmError | FakeArmAnswer | Readonly<Record<string, unknown>>

export function armError(code: string, status = 400, headers: Readonly<Record<string, string>> = {}): FakeArmError {
	return new FakeArmError(code, status, headers)
}

export function armAnswer(
	status: number,
	body?: Readonly<Record<string, unknown>>,
	headers: Readonly<Record<string, string>> = {},
): FakeArmAnswer {
	return new FakeArmAnswer(status, body, headers)
}

/** The error the fake answers a request Resource Manager would not take: no handler ever sees it. */
export const FAKE_ARM_REFUSAL = 'FakeRequestRefused'
export const FAKE_ARM_ROUTE_MISSING = 'FakeRouteMissing'

function headerOf(init: RequestInit, name: string): string | undefined {
	const headers = init.headers
	if (headers === undefined || headers instanceof Headers || Array.isArray(headers)) return undefined
	return headers[name]
}

export type FakeArmHandler = (call: FakeArmCall, calls: readonly FakeArmCall[]) => FakeArmResult

/**
 * Client options against handlers keyed by `<METHOD> <path>`, the path as `armResourcePath` builds it. `apiVersion` is
 * the one version every request must name, or the few a client sends (the registry's run request is at a version of its
 * own): a service client wired to another provider's version fails here. Which call names which is each test's to pin.
 */
export function fakeArm(
	apiVersion: string | readonly string[],
	handlers: Readonly<Record<string, FakeArmHandler>>,
	/** The one origin every request must go to: a key vault's, for its client. */
	origin: string = ARM_ORIGIN,
): { readonly options: ArmClientOptions; readonly calls: FakeArmCall[] } {
	const versions: readonly string[] = typeof apiVersion === 'string' ? [apiVersion] : apiVersion
	const calls: FakeArmCall[] = []
	const options: ArmClientOptions = {
		tokens: { token: () => Promise.resolve(FAKE_ARM_TOKEN) },
		fetch: (input, init) => {
			const url = new URL(input)
			const query: Record<string, string> = {}
			for (const [name, value] of url.searchParams) if (name !== 'api-version') query[name] = value
			const method = init.method ?? 'GET'
			const hasBody = typeof init.body === 'string'
			const body: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
			const call: FakeArmCall = { method, path: url.pathname, apiVersion: url.searchParams.get('api-version') ?? '', query, body }
			calls.push(call)
			const checks = [
				url.origin === origin,
				headerOf(init, 'authorization') === `Bearer ${FAKE_ARM_TOKEN}`,
				versions.includes(call.apiVersion),
				init.redirect === 'manual',
				(headerOf(init, 'content-type') === 'application/json') === hasBody,
				init.body === undefined || hasBody,
			]
			const handler = handlers[`${method} ${url.pathname}`]
			const answered = (): FakeArmResult => {
				if (checks.includes(false)) return armError(FAKE_ARM_REFUSAL)
				return handler === undefined ? armError(FAKE_ARM_ROUTE_MISSING, 404) : handler(call, calls)
			}
			const result = answered()
			const headers = { 'content-type': 'application/json', 'x-ms-request-id': 'fake-request-0001' }
			if (result instanceof FakeArmError) {
				const error = { error: { code: result.code, message: `the fake's message, which quotes ${FAKE_ARM_TOKEN}` } }
				return Promise.resolve(new Response(JSON.stringify(error), { status: result.status, headers: { ...headers, ...result.headers } }))
			}
			if (result instanceof FakeArmAnswer) {
				const text = result.body === undefined ? null : JSON.stringify(result.body)
				return Promise.resolve(new Response(text, { status: result.status, headers: { ...headers, ...result.headers } }))
			}
			return Promise.resolve(new Response(JSON.stringify(result), { status: 200, headers }))
		},
	}
	return { options, calls }
}
