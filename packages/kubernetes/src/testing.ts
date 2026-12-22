// A fake Kubernetes API server for tests (`@fabrika/kubernetes/testing`), at the HTTP level: what the client sends is
// what it would send to a real one, and the fake answers as the API reference says the server does. It checks every
// request's origin, bearer, CA, redirect mode and content type, keeps objects in memory, and answers what Fabrika
// relies on: `404 NotFound`, `409 AlreadyExists` on a create, `409 Conflict` on a stale `resourceVersion`, a
// `generation` that moves only when an object's `spec` does, server-side apply that creates or merges, a list filtered by
// a label selector of equalities, and an object in a namespace that does not exist refused. A test plays the
// controllers (a Deployment's rollout, a Job's completion) through `update`, and makes the next answer fail through
// `failNext`. No request leaves the process.

import type { KubernetesCredentials } from './service-account'

/** What the fake's credentials hand out; a test asserts the token never shows in an error or a log. */
export const FAKE_KUBERNETES_ORIGIN = 'https://10.0.0.1:443'
export const FAKE_KUBERNETES_TOKEN = 'fake.kubernetes-bearer.0123456789abcdef'
export const FAKE_KUBERNETES_CA = '-----BEGIN CERTIFICATE-----\nZmFrZQ==\n-----END CERTIFICATE-----\n'

/** The reason the fake answers a request the API server would not get from a correct client. */
export const FAKE_KUBERNETES_REFUSAL = 'FakeRequestRefused'

/** One request the fake received. */
export interface FakeKubernetesCall {
	readonly method: string
	readonly path: string
	readonly query: Readonly<Record<string, string>>
	readonly body: unknown
}

/** A stored object: JSON, with `metadata` the fake keeps. */
export type FakeObject = Record<string, unknown>

interface Parsed {
	/** The object's path, without a subresource; for a collection, the collection's. */
	readonly path: string
	readonly collection: string
	readonly namespace: string | undefined
	readonly name: string | undefined
	readonly subresource: string | undefined
	readonly resource: string
}

/** Splits an API path into its parts, or `null` for a path of another form. */
function parsePath(pathname: string): Parsed | null {
	const root = /^(\/api\/v1|\/apis\/[a-z0-9.-]+\/v[0-9a-z]+)\/(.+)$/.exec(pathname)
	if (root === null) return null
	const [, prefix = '', rest = ''] = root
	let segments = rest.split('/')
	let namespace: string | undefined
	if (segments[0] === 'namespaces' && segments.length >= 3) {
		namespace = segments[1]
		segments = segments.slice(2)
	}
	const [resource = '', name, subresource, extra] = segments
	if (resource === '' || extra !== undefined) return null
	const scope = namespace === undefined ? '' : `/namespaces/${namespace}`
	const collection = `${prefix}${scope}/${resource}`
	return { path: name === undefined ? collection : `${collection}/${name}`, collection, namespace, name, subresource, resource }
}

function headerOf(init: BunFetchRequestInit, name: string): string | undefined {
	const headers = init.headers
	if (headers === undefined || headers instanceof Headers || Array.isArray(headers)) return undefined
	return headers[name]
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function metadataOf(object: FakeObject): Record<string, unknown> {
	const metadata = object['metadata']
	return isRecord(metadata) ? metadata : {}
}

function status(code: number, reason: string, headers: Readonly<Record<string, string>> = {}): Response {
	// The message quotes the request, as the API server's do: the client must never repeat it.
	const body = {
		kind: 'Status',
		apiVersion: 'v1',
		status: 'Failure',
		reason,
		code,
		message: `the fake's message, which quotes ${FAKE_KUBERNETES_TOKEN}`,
	}
	return new Response(JSON.stringify(body), { status: code, headers: { 'content-type': 'application/json', ...headers } })
}

function json(code: number, body: unknown): Response {
	return new Response(JSON.stringify(body), { status: code, headers: { 'content-type': 'application/json' } })
}

/** Whether every `key=value` of `selector` is a label of `object`. */
function matchesSelector(object: FakeObject, selector: string | undefined): boolean {
	if (selector === undefined || selector === '') return true
	const labels = metadataOf(object)['labels']
	return selector.split(',').every((term) => {
		const [key = '', value = ''] = term.split('=')
		return isRecord(labels) && labels[key] === value
	})
}

/** A fake API server: the client's options, every call it received, and the objects it holds. */
export interface FakeKubernetes {
	readonly credentials: KubernetesCredentials
	readonly fetch: (input: string, init: BunFetchRequestInit) => Promise<Response>
	readonly calls: FakeKubernetesCall[]
	/** The object at `path` (as `kubernetesPath` builds it), or `undefined`. */
	get(path: string): FakeObject | undefined
	/** Stores `object` at `path` as is, metadata included: a test's starting state. */
	seed(path: string, object: FakeObject): void
	/** Changes the object at `path` as a controller would (its `status`, say); throws when there is none. */
	update(path: string, change: (object: FakeObject) => void): void
	/** Makes the next request of `method` to `path` answer `code` with `reason`, before it takes effect. */
	failNext(method: string, path: string, code: number, reason: string, headers?: Readonly<Record<string, string>>): void
	/** Every stored path, sorted. */
	paths(): readonly string[]
}

/** A fake API server with no objects but the namespaces named. */
export function fakeKubernetes(namespaces: readonly string[] = []): FakeKubernetes {
	const objects = new Map<string, FakeObject>()
	const calls: FakeKubernetesCall[] = []
	const failures: { method: string; path: string; code: number; reason: string; headers: Readonly<Record<string, string>> }[] = []
	let version = 100
	let uid = 0
	const nextVersion = (): string => String(++version)
	for (const name of namespaces) {
		objects.set(`/api/v1/namespaces/${name}`, { apiVersion: 'v1', kind: 'Namespace', metadata: { name, resourceVersion: nextVersion() } })
	}
	const namespaceExists = (namespace: string | undefined): boolean => namespace === undefined || objects.has(`/api/v1/namespaces/${namespace}`)

	/** A new object's metadata, as the API server completes it. */
	const created = (parsed: Parsed, body: FakeObject, name: string): FakeObject => {
		const metadata = { ...metadataOf(body), name, uid: `uid-${++uid}`, resourceVersion: nextVersion(), generation: 1 }
		return { ...body, metadata: parsed.namespace === undefined ? metadata : { ...metadata, namespace: parsed.namespace } }
	}

	/** `body` applied over `current`: its top-level fields replace the stored ones, its labels and annotations merge. */
	const applied = (current: FakeObject, body: FakeObject): FakeObject => {
		const was = metadataOf(current)
		const sent = metadataOf(body)
		const merge = (key: string): Record<string, unknown> | undefined => {
			const before = was[key]
			const after = sent[key]
			if (!isRecord(before) && !isRecord(after)) return undefined
			return { ...(isRecord(before) ? before : {}), ...(isRecord(after) ? after : {}) }
		}
		const next: FakeObject = { ...current }
		for (const [key, value] of Object.entries(body)) if (key !== 'metadata' && key !== 'status') next[key] = value
		const labels = merge('labels')
		const annotations = merge('annotations')
		const specChanged = JSON.stringify(current['spec']) !== JSON.stringify(next['spec'])
		const storedGeneration = was['generation']
		const generation = typeof storedGeneration === 'number' ? storedGeneration : 1
		next['metadata'] = {
			...was,
			...(labels === undefined ? {} : { labels }),
			...(annotations === undefined ? {} : { annotations }),
			resourceVersion: nextVersion(),
			generation: specChanged ? generation + 1 : generation,
		}
		return next
	}

	const answer = (method: string, parsed: Parsed, query: URLSearchParams, body: unknown): Response => {
		const stored = objects.get(parsed.path)
		if (method === 'GET') {
			if (parsed.name !== undefined) return stored === undefined ? status(404, 'NotFound') : json(200, stored)
			const selector = query.get('labelSelector') ?? undefined
			const items = [...objects.entries()]
				.filter(([path]) => path.startsWith(`${parsed.collection}/`) && !path.slice(parsed.collection.length + 1).includes('/'))
				.map(([, object]) => object)
				.filter((object) => matchesSelector(object, selector))
			return json(200, { apiVersion: 'v1', kind: 'List', metadata: { resourceVersion: String(version) }, items })
		}
		if (method === 'DELETE') {
			if (stored === undefined) return status(404, 'NotFound')
			objects.delete(parsed.path)
			return json(200, { kind: 'Status', apiVersion: 'v1', status: 'Success', code: 200 })
		}
		if (!isRecord(body)) return status(400, 'BadRequest')
		const metadata = metadataOf(body)
		if (parsed.resource !== 'namespaces' && !namespaceExists(parsed.namespace)) return status(404, 'NotFound')
		if (method === 'POST') {
			const name = metadata['name']
			if (parsed.name !== undefined || typeof name !== 'string') return status(400, 'BadRequest')
			const path = `${parsed.collection}/${name}`
			if (objects.has(path)) return status(409, 'AlreadyExists')
			const object = created(parsed, body, name)
			objects.set(path, object)
			return json(201, object)
		}
		const named = metadata['name']
		if (parsed.name === undefined || (named !== undefined && named !== parsed.name)) return status(400, 'BadRequest')
		if (method === 'PATCH') {
			const object = stored === undefined ? created(parsed, body, parsed.name) : applied(stored, body)
			objects.set(parsed.path, object)
			return json(stored === undefined ? 201 : 200, object)
		}
		if (method === 'PUT') {
			if (stored === undefined) return status(404, 'NotFound')
			if (metadata['resourceVersion'] !== metadataOf(stored)['resourceVersion']) return status(409, 'Conflict')
			// The body's fields replace the stored ones; the status stays the controller's, as `PUT` on the object leaves it.
			const replaced = applied(stored, body)
			objects.set(parsed.path, replaced)
			return json(200, replaced)
		}
		return status(405, 'MethodNotAllowed')
	}

	return {
		credentials: {
			origin: () => FAKE_KUBERNETES_ORIGIN,
			token: () => Promise.resolve(FAKE_KUBERNETES_TOKEN),
			ca: () => Promise.resolve(FAKE_KUBERNETES_CA),
		},
		calls,
		fetch: (input, init) => {
			const url = new URL(input)
			const method = init.method ?? 'GET'
			const query: Record<string, string> = {}
			for (const [name, value] of url.searchParams) query[name] = value
			const hasBody = typeof init.body === 'string'
			const body: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
			calls.push({ method, path: url.pathname, query, body })
			const contentType = headerOf(init, 'content-type')
			const expectedType = method === 'PATCH' ? 'application/apply-patch+yaml' : 'application/json'
			const checks = [
				// `URL` drops the default port the credentials name, so the two are compared as origins.
				url.origin === new URL(FAKE_KUBERNETES_ORIGIN).origin,
				headerOf(init, 'authorization') === `Bearer ${FAKE_KUBERNETES_TOKEN}`,
				init.tls?.ca === FAKE_KUBERNETES_CA,
				init.redirect === 'manual',
				hasBody ? contentType === expectedType : contentType === undefined,
				method !== 'PATCH' || (query['fieldManager'] !== undefined && query['force'] === 'true'),
				init.body === undefined || hasBody,
			]
			if (checks.includes(false)) return Promise.resolve(status(400, FAKE_KUBERNETES_REFUSAL))
			const parsed = parsePath(url.pathname)
			if (parsed === null) return Promise.resolve(status(404, 'NotFound'))
			const failure = failures.findIndex((entry) => entry.method === method && entry.path === url.pathname)
			if (failure !== -1) {
				const [entry] = failures.splice(failure, 1)
				if (entry !== undefined) return Promise.resolve(status(entry.code, entry.reason, entry.headers))
			}
			return Promise.resolve(answer(method, parsed, url.searchParams, body))
		},
		get: (path) => objects.get(path),
		seed: (path, object) => {
			objects.set(path, object)
		},
		update: (path, change) => {
			const object = objects.get(path)
			if (object === undefined) throw new Error(`fakeKubernetes: no object at ${path}`)
			change(object)
			object['metadata'] = { ...metadataOf(object), resourceVersion: nextVersion() }
		},
		failNext: (method, path, code, reason, headers = {}) => {
			failures.push({ method, path, code, reason, headers })
		},
		paths: () => [...objects.keys()].sort(),
	}
}
