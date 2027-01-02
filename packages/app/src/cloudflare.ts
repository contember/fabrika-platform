// ─── Cloudflare Workers adapter ──────────────────────────────────────

import { OPS_PREFIX, opsRefusal, parseOpsOperation, PROXY_SECRET_HEADER, recordRequestId, RELAY_STEP_HEADER } from '@fabrika/auth-core'
import { type ContractWorkerOptions, type ImplementationLoader, registerApplication, TICK_HEADER } from './cloudflare/application.js'
import { proxySecretOf } from './cloudflare/bindings.js'
import { objectLeftOutside } from './cloudflare/bound-object.js'
import { withLiveSocket } from './cloudflare/live.js'
import { CLOUDFLARE_APPLICATION_BINDING } from './cloudflare/names.js'
import { jsonBody, objectNamed, opsAccess, opsAuthenticated } from './cloudflare/ops.js'
import { relayWorker } from './cloudflare/relay.js'
import { applicationObject, applicationObjects, selectionOf, staticsOf, staticWarnings } from './cloudflare/worker.js'
import type { FetchService, RequestExecutionContext } from './fetch.js'
import { mayDeclareRelay, type WorkerSelection } from './implement/boot.js'
import { REQUEST_ID_HEADER } from './implement/dispatch.js'
import { answerStatic, maybeStatic, type StaticRuntime } from './implement/statics.js'

export { markProductionProcess } from '@fabrika/db/production'
export {
	type ApplicationMigration,
	type ApplicationState,
	type ApplicationStorage,
	type ContractWorkerOptions,
	FabrikaApplication,
	type ImplementationLoader,
} from './cloudflare/application.js'
export { FabrikaLiveObject, type LiveObjectSocket, type LiveObjectState } from './cloudflare/live.js'
export { serviceClasses, type ServiceContainer, type ServiceState } from './cloudflare/service.js'

/** Minimal structural view of a Workers `ExecutionContext`. */
export interface CloudflareExecutionContext extends RequestExecutionContext {
	passThroughOnException(): void
}

/** Minimal structural view of a Workers cron `ScheduledController`. */
export interface CloudflareScheduledController {
	readonly scheduledTime: number
	readonly cron: string
	noRetry(): void
}

/** Minimal structural view of a Workers queue `MessageBatch`. */
export interface CloudflareMessageBatch {
	readonly queue: string
	readonly messages: ReadonlyArray<unknown>
}

export interface CloudflareWorkerOptions<Env> {
	scheduled?: (controller: CloudflareScheduledController, env: Env, exec: CloudflareExecutionContext) => Promise<void>
	queue?: (batch: CloudflareMessageBatch, env: Env, exec: CloudflareExecutionContext) => Promise<void>
}

export interface CloudflareWorker<Env> {
	fetch(request: Request, env: Env, exec: CloudflareExecutionContext): Promise<Response>
	scheduled?(controller: CloudflareScheduledController, env: Env, exec: CloudflareExecutionContext): Promise<void>
	queue?(batch: CloudflareMessageBatch, env: Env, exec: CloudflareExecutionContext): Promise<void>
}

/** Adapt a runtime-neutral `{ fetch }` service to a Workers module export. */
export function createCloudflareWorker<Env>(
	app: FetchService<Env>,
	options: CloudflareWorkerOptions<Env> = {},
): CloudflareWorker<Env> {
	const scheduled = options.scheduled
	const queue = options.queue
	return {
		fetch: (request, env, exec) => app.fetch(request, env, exec),
		...(scheduled ? { scheduled } : {}),
		...(queue ? { queue } : {}),
	}
}

// ─── Contract applications ───────────────────────────────────────────

/**
 * An ops request reaches the object its body names, when the environment lists it (ADR-0069 §1). Every refusal here
 * is the same answer the object gives, and the object checks everything again.
 */
async function forwardOps(request: Request, env: Readonly<Record<string, unknown>>): Promise<Response> {
	const access = opsAccess(env)
	// Receiver authentication of Control's key, as the object runs it; no enforcement decision. It runs before the body is
	// read or any object looked up, so an unauthenticated caller wakes no object and learns nothing of the names.
	if (access === null || !opsAuthenticated(request, access)) {
		return opsRefusal()
	}
	const operation = parseOpsOperation(new URL(request.url).pathname)
	const object = operation === null ? null : objectNamed(operation, await jsonBody(request.clone()))
	if (operation === 'erase' && object !== null) {
		// The list names today's objects; one a move left outside may have had another name (ADR-0113 §5).
		const left = objectLeftOutside(env, CLOUDFLARE_APPLICATION_BINDING, object)
		return left === null ? opsRefusal() : await left(request)
	}
	if (object === null || !access.objects.objects.includes(object)) {
		return opsRefusal()
	}
	return await applicationObject(env, object)(request)
}

export interface ContractWorker {
	fetch(request: Request, env: Readonly<Record<string, unknown>>, exec: CloudflareExecutionContext): Promise<Response>
	scheduled(controller: CloudflareScheduledController, env: Readonly<Record<string, unknown>>, exec: CloudflareExecutionContext): Promise<void>
}

/**
 * The Worker module of a contract application, called only by the generated entrypoint, which also exports
 * `FabrikaApplication`. The application runs in the environment's Durable Object (ADR-0065): `fetch` serves the SPA
 * and link mounts' files itself, with the object's checks and code (ADR-0065 §9), and forwards every other request,
 * and every static one a check refuses, to the object with the proxy secret, the proxy's own headers unchanged.
 * A request that selects a relay row it answers itself (ADR-0100, `cloudflare/relay.ts`), each step a call to the object.
 * `scheduled` forwards the repair tick: the object's alarm runs the jobs, and the tick repairs its wakes and arms an
 * alarm nothing armed yet. An ops request goes to the object its body names instead (ADR-0069). The object captures
 * the environment, imports the application and boots it.
 */
export function createContractWorker(load: ImplementationLoader, options: ContractWorkerOptions = {}): ContractWorker {
	registerApplication(load, options)
	const selections = new WeakMap<object, WorkerSelection | null>()
	const statics = new WeakMap<object, StaticRuntime | null>()
	const warnings = staticWarnings('the object')
	const relays = relayWorker(load, options)
	// Read once, without decoding the artifact: a Worker without a relay parses it only for a request a static endpoint may answer.
	const relayCandidates = options.approvedContract !== undefined && mayDeclareRelay(options.approvedContract)
	return {
		async fetch(request, env, exec) {
			// The object's invocation shares this trace id through the stub; the proxy's trace is joined by the id alone.
			recordRequestId(exec, request.headers.get(REQUEST_ID_HEADER))
			const ops = new URL(request.url).pathname.startsWith(OPS_PREFIX)
			// Built on an environment's first GET or HEAD, or its first request when the artifact may declare a relay.
			const candidate = !ops && maybeStatic(request)
			const selection = candidate || (!ops && relayCandidates) ? selectionOf(selections, env, options.approvedContract) : null
			const runtime = candidate && selection !== null ? staticsOf(statics, env, selection) : null
			if (candidate && runtime === null) {
				warnings.unbuilt()
			}
			const served = runtime === null ? null : await answerStatic(runtime, request, warnings.unserved)
			if (served !== null) {
				return served
			}
			const relayed = selection === null ? null : await relays.answer(request, selection, env, exec, () => ({
				send: applicationObject(env, applicationObjects(env).object),
				secret: proxySecretOf(env),
			}))
			if (relayed !== null) {
				return relayed
			}
			const headers = new Headers(request.headers)
			headers.delete(TICK_HEADER)
			// Only the Worker's own step call carries it, which the object honours after the proxy secret this request gains.
			headers.delete(RELAY_STEP_HEADER)
			headers.set(PROXY_SECRET_HEADER, proxySecretOf(env))
			// From its parts: a runtime that merges `new Request(request, { headers })` (Lopata) would keep a deleted header.
			const forwarded = new Request(request.url, {
				method: request.method,
				headers,
				body: request.body,
				signal: request.signal,
				redirect: 'manual',
			})
			if (ops) {
				return await forwardOps(forwarded, env)
			}
			return await withLiveSocket(request, await applicationObject(env, applicationObjects(env).object)(forwarded), env)
		},
		async scheduled(controller, env) {
			const tick = new Request('https://application.invalid/', {
				method: 'POST',
				headers: { [PROXY_SECRET_HEADER]: proxySecretOf(env), [TICK_HEADER]: String(controller.scheduledTime) },
				redirect: 'manual',
			})
			const response = await applicationObject(env, applicationObjects(env).object)(tick)
			if (!response.ok) {
				throw new Error(`the application's object answered the repair tick with ${response.status}`)
			}
		},
	}
}
