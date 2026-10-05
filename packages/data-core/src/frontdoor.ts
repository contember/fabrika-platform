import { type AccessTokenClaims, parseAccessClaims, PROXY_TOKEN_HEADER, uuidv7 } from '@fabrika/auth-core'
import {
	type Action,
	DATA_FAULT_HTTP_STATUS,
	DATA_LIMITS,
	type DataDefinition,
	type JsonObject,
	jsonObjectSchema,
	stableIdSchema,
} from '@fabrika/data-contract'
import { z } from 'zod'
import { normalizeDataError } from './authority-port.js'
import { readBoundedBody } from './data-http.js'
import { boundedGeneratedResponse, generatedRequest, type GeneratedRuntime, InvocationDeadline } from './generated-runtime.js'
import { boundedJson } from './invocation-schema.js'
import type { InvocationSource, OpenInvocationResult } from './invocation.js'
import { validateDataDefinition } from './model.js'
import { encodeScalarValue } from './scalar.js'
import { fail } from './sql-seam.js'

export interface SourceVerifier {
	/** Verify signature, issuer, expiry and exact configured app/audience before returning claims. */
	verify(token: string): Promise<AccessTokenClaims | null>
}
export interface VerifiedSource {
	claims: AccessTokenClaims
	token: string
}
export interface FrontdoorDataService {
	open(source: InvocationSource, actionId: string, input: JsonObject): Promise<OpenInvocationResult>
	close(invocationId: string, reason: 'completed' | 'cancelled'): Promise<void>
}
const routeSchema = z.strictObject({
	path: z.string().min(1).max(2048),
	method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']),
	actionId: stableIdSchema,
})
export type FrontdoorRoute = z.infer<typeof routeSchema>
export interface FrontdoorOptions {
	definition: DataDefinition
	routes: readonly FrontdoorRoute[]
	sourceApp: string
	sourceAudience: string
	verifier: SourceVerifier
	dataService: FrontdoorDataService
	runtime: GeneratedRuntime
	/** Literal public origins supplied by the operator, required for session-authenticated mutating actions. */
	allowedOrigins: readonly string[]
	timeoutMs?: number
}

function actionInput(action: Action, value: unknown): JsonObject {
	const parsed = jsonObjectSchema.safeParse(value)
	if (!parsed.success || Object.keys(parsed.data).length !== action.input.length) return fail('invalid_input')
	for (const field of action.input) {
		const input = parsed.data[field.name]
		if (!Object.hasOwn(parsed.data, field.name) || input === undefined) return fail('invalid_input')
		try {
			encodeScalarValue(field.scalar, field.nullable, input)
		} catch {
			return fail('invalid_input')
		}
	}
	boundedJson(parsed.data, DATA_LIMITS.maxRequestBytes)
	return parsed.data
}

function faultResponse(error: unknown): Response {
	const fault = normalizeDataError(error)
	return new Response(JSON.stringify({ code: fault.code }), {
		status: DATA_FAULT_HTTP_STATUS[fault.code],
		headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
	})
}

export function createTrustedFrontdoor(options: FrontdoorOptions): { fetch(request: Request): Promise<Response> } {
	return createFrontdoor(options, 'user')
}

export function createTrustedCandidateHealthFrontdoor(options: FrontdoorOptions): { fetch(request: Request): Promise<Response> } {
	return createFrontdoor(options, 'candidate-health')
}

function createFrontdoor(options: FrontdoorOptions, purpose: 'user' | 'candidate-health'): { fetch(request: Request): Promise<Response> } {
	const definition = structuredClone(validateDataDefinition(options.definition))
	const routes = options.routes.map(route => routeSchema.parse(route))
	const seen = new Set<string>()
	for (const route of routes) {
		const url = new URL(route.path, 'https://generated.invalid')
		const key = `${route.method} ${route.path}`
		if (url.origin !== 'https://generated.invalid' || url.pathname !== route.path || url.search || url.hash || seen.has(key)) fail('invalid_input')
		const action = definition.actions.find(action => action.id === route.actionId) ?? fail('invalid_input')
		if (purpose === 'candidate-health' && (action.mode !== 'read' || route.method !== 'GET' && route.method !== 'HEAD')) fail('invalid_input')
		seen.add(key)
	}
	const sourceApp = z.string().min(1).max(200).parse(options.sourceApp)
	const sourceAudience = z.string().min(1).max(2048).parse(options.sourceAudience)
	const origins = new Set(options.allowedOrigins.map(origin => {
		const parsed = new URL(origin)
		if (!['http:', 'https:'].includes(parsed.protocol) || parsed.origin !== origin || parsed.username || parsed.password) fail('invalid_input')
		return origin
	}))
	const timeoutMs = options.timeoutMs ?? DATA_LIMITS.invocationDurationMs
	if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > DATA_LIMITS.invocationDurationMs) fail('invalid_input')
	const { verifier, dataService, runtime } = options

	return {
		async fetch(request) {
			const deadline = new InvocationDeadline(request.signal, timeoutMs)
			let opened: OpenInvocationResult | undefined
			try {
				const url = new URL(request.url)
				const route = routes.find(value => value.path === url.pathname && value.method === request.method) ?? fail('not_found')
				const action = definition.actions.find(value => value.id === route.actionId) ?? fail('forbidden')
				if (request.headers.has('upgrade')) return fail('unavailable')
				const readOnly = request.method === 'GET' || request.method === 'HEAD'
				if (purpose === 'candidate-health' && (!readOnly || action.mode !== 'read')) return fail('forbidden')
				if (readOnly && action.mode !== 'read') return fail('forbidden')
				const token = request.headers.get(PROXY_TOKEN_HEADER)
				if (!token || token.length > 32768) return fail('forbidden')
				const verified = await deadline.run(() => verifier.verify(token))
				const claims = parseAccessClaims(verified)
				if (
					claims === null || claims.ptype !== (purpose === 'candidate-health' ? 'service' : 'user') || claims.app !== sourceApp
					|| claims.aud !== sourceAudience
					|| claims.authentication === undefined || claims.authentication.kind === 'legacy' || claims.authentication.kind === 'capability'
				) return fail('forbidden')
				if (purpose === 'candidate-health' && claims.authentication.kind !== 'credential') return fail('forbidden')
				const source: VerifiedSource = { claims, token }
				if (
					action.mode === 'write' && claims.authentication.kind === 'session'
					&& (!origins.has(request.headers.get('origin') ?? '') || request.headers.get('sec-fetch-site') === 'cross-site')
				) {
					return fail('forbidden')
				}
				let value: unknown
				try {
					if (readOnly) {
						const encoded = url.searchParams.get('input') ?? '{}'
						if (new TextEncoder().encode(encoded).byteLength > DATA_LIMITS.maxRequestBytes) return fail('too_large')
						value = JSON.parse(encoded)
					} else {
						if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return fail('invalid_input')
						const bytes = await deadline.run(() => readBoundedBody(request.body, DATA_LIMITS.maxRequestBytes, deadline.signal))
						value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
					}
				} catch (error) {
					const fault = normalizeDataError(error)
					if (fault.code === 'too_large' || deadline.signal.aborted) throw fault
					return fail('invalid_input')
				}
				const input = actionInput(action, value)
				// JWT permissions are historical: open establishes live IAM authority and checks the action permission.
				const opening = dataService.open({ requestId: uuidv7(), sourceApp, sourceAudience, sourceJwt: source.token, readOnly }, action.id, input)
				void opening.then(async invocation => {
					if (deadline.signal.aborted && opened === undefined) await dataService.close(invocation.invocationId, 'cancelled')
				}).catch(() => {})
				opened = await deadline.run(() => opening)
				const invocation = { id: opened.invocationId, capability: opened.capability, expiresAt: opened.expiresAt }
				const response = await deadline.run(() =>
					runtime.invoke({
						request: generatedRequest(request, input, deadline.signal),
						invocation,
						action: { id: action.id, input: structuredClone(input) },
						signal: deadline.signal,
					})
				)
				const bounded = await boundedGeneratedResponse(response, deadline, request.method === 'HEAD')
				if (deadline.signal.aborted) return fail('unavailable')
				await dataService.close(opened.invocationId, response.status < 400 ? 'completed' : 'cancelled')
				if (deadline.signal.aborted) return fail('unavailable')
				opened = undefined
				return bounded
			} catch (error) {
				if (opened !== undefined) {
					try {
						await dataService.close(opened.invocationId, 'cancelled')
					} catch {
						return faultResponse(null)
					}
				}
				return faultResponse(error)
			} finally {
				deadline.dispose()
			}
		},
	}
}
