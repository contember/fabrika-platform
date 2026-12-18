// ─── Cloudflare Workers adapter ──────────────────────────────────────

import {
	type ApplicationObjects,
	FABRIKA_APPLICATION_LOCATION_HINT,
	FABRIKA_APPLICATION_OBJECT,
	FABRIKA_APPLICATION_OBJECTS,
	FABRIKA_PROXY_SECRET,
	OPS_PREFIX,
	opsRefusal,
	parseApplicationLocationHint,
	parseApplicationObjects,
	parseOpsOperation,
	PROXY_SECRET_HEADER,
	recordRequestId,
} from '@fabrika/auth-core'
import {
	applicationEnvironment,
	type ContractWorkerOptions,
	type ImplementationLoader,
	registerApplication,
	TICK_HEADER,
} from './cloudflare/application.js'
import { bindingAssets, bindingKeySource, method } from './cloudflare/bindings.js'
import { CLOUDFLARE_APPLICATION_BINDING, CLOUDFLARE_ASSETS_BINDING } from './cloudflare/names.js'
import { jsonBody, objectNamed, opsAccess, opsAuthenticated } from './cloudflare/ops.js'
import type { FetchService, RequestExecutionContext } from './fetch.js'
import { bootStatics } from './implement/boot.js'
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

/** The environment's proxy secret, which every request the Worker forwards to its object carries. */
function proxySecretOf(env: Readonly<Record<string, unknown>>): string {
	const secret = env[FABRIKA_PROXY_SECRET]
	if (typeof secret !== 'string' || secret === '') {
		throw new Error(`${FABRIKA_PROXY_SECRET} is not set; the application's Worker forwards nothing to its object without it`)
	}
	return secret
}

/**
 * The object of ordinary traffic and the objects an ops request may name, all in the environment's own namespace.
 * Without either variable (an older deploy) the one object is `application`.
 */
function applicationObjects(env: Readonly<Record<string, unknown>>): ApplicationObjects {
	const object = env[FABRIKA_APPLICATION_OBJECT]
	const objects = env[FABRIKA_APPLICATION_OBJECTS]
	const parsed = parseApplicationObjects(typeof object === 'string' ? object : undefined, typeof objects === 'string' ? objects : undefined)
	if (parsed === null) {
		throw new Error(`${FABRIKA_APPLICATION_OBJECT} and ${FABRIKA_APPLICATION_OBJECTS} name no valid set of objects; a deploy writes both`)
	}
	return parsed
}

/** The object `name` of the environment's namespace (`FABRIKA_APPLICATION`), as a fetch. */
function applicationObject(env: Readonly<Record<string, unknown>>, name: string): (request: Request) => Promise<Response> {
	const namespace = env[CLOUDFLARE_APPLICATION_BINDING]
	const idFromName = method(namespace, 'idFromName')
	const get = method(namespace, 'get')
	if (idFromName === null || get === null) {
		throw new Error(`the ${CLOUDFLARE_APPLICATION_BINDING} binding is missing; the provider binds the application's Durable Object to its Worker`)
	}
	// Cloudflare places an object near its first caller unless told; the hint counts only when the object is created.
	const locationHint = parseApplicationLocationHint(env[FABRIKA_APPLICATION_LOCATION_HINT])
	const id = idFromName(name)
	const stub: unknown = locationHint === null ? get(id) : get(id, { locationHint })
	// Read, not tested with `in`: a stub answers `fetch` without owning the property.
	const fetchObject: unknown = typeof stub === 'object' && stub !== null ? Reflect.get(stub, 'fetch') : undefined
	if (typeof fetchObject !== 'function') {
		throw new Error(`the ${CLOUDFLARE_APPLICATION_BINDING} binding answered no object`)
	}
	return async (request) => {
		const response: unknown = await Reflect.apply(fetchObject, stub, [request])
		if (!(response instanceof Response)) {
			throw new Error("the application's object answered something that is not a Response")
		}
		return response
	}
}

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
	if (object === null || !access.objects.objects.includes(object)) {
		return opsRefusal()
	}
	return await applicationObject(env, object)(request)
}

/**
 * The Worker's static answers for `env`, built once per environment object from the bundled artifact; `null` without an
 * artifact or with any problem in it, so every request goes to the object, whose boot reports the problem.
 */
function staticsOf(
	built: WeakMap<object, StaticRuntime | null>,
	env: Readonly<Record<string, unknown>>,
	approvedContract: string | undefined,
): StaticRuntime | null {
	const cached = built.get(env)
	if (cached !== undefined) {
		return cached
	}
	let statics: StaticRuntime | null = null
	if (approvedContract !== undefined) {
		try {
			statics = bootStatics({
				approvedContract,
				environment: applicationEnvironment(env),
				iam: bindingKeySource(env['IAM']),
				assets: bindingAssets(env[CLOUDFLARE_ASSETS_BINDING]),
			})
		} catch {
			statics = null
		}
	}
	built.set(env, statics)
	return statics
}

/**
 * The isolate's one log line for each way its static answers fall back to the object: answers stay correct, but the
 * speed-up is gone. Fixed texts, so no value of the environment or the request reaches the log.
 */
function staticWarnings(): { readonly unbuilt: () => void; readonly unserved: () => void } {
	let unbuilt = false
	let unserved = false
	return {
		unbuilt: () => {
			if (!unbuilt) {
				unbuilt = true
				console.warn("fabrika: the Worker's static answers did not build; the object answers every request: statics_unbuilt")
			}
		},
		unserved: () => {
			if (!unserved) {
				unserved = true
				console.warn('fabrika: the Worker could not serve a static request and handed it to the object: static_unserved')
			}
		},
	}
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
 * `scheduled` forwards the repair tick: the object's alarm runs the jobs, and the tick repairs its wakes and arms an
 * alarm nothing armed yet. An ops request goes to the object its body names instead (ADR-0069). The object captures
 * the environment, imports the application and boots it.
 */
export function createContractWorker(load: ImplementationLoader, options: ContractWorkerOptions = {}): ContractWorker {
	registerApplication(load, options)
	const statics = new WeakMap<object, StaticRuntime | null>()
	const warnings = staticWarnings()
	return {
		async fetch(request, env, exec) {
			// The object's invocation shares this trace id through the stub; the proxy's trace is joined by the id alone.
			recordRequestId(exec, request.headers.get(REQUEST_ID_HEADER))
			const ops = new URL(request.url).pathname.startsWith(OPS_PREFIX)
			// Built on an environment's first GET or HEAD, whatever it asks for; a POST never waits for the artifact's parse.
			const candidate = !ops && maybeStatic(request)
			const runtime = candidate ? staticsOf(statics, env, options.approvedContract) : null
			if (candidate && runtime === null) {
				warnings.unbuilt()
			}
			const served = runtime === null ? null : await answerStatic(runtime, request, warnings.unserved)
			if (served !== null) {
				return served
			}
			const headers = new Headers(request.headers)
			headers.delete(TICK_HEADER)
			headers.set(PROXY_SECRET_HEADER, proxySecretOf(env))
			const forwarded = new Request(request, { headers })
			if (ops) {
				return await forwardOps(forwarded, env)
			}
			return await applicationObject(env, applicationObjects(env).object)(forwarded)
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
