// A fake Kubernetes API server for tests (`@fabrika/kubernetes/testing`), at the HTTP level: what the client sends is
// what it would send to a real one, and the fake answers as the API reference says the server does. It checks every
// request's origin, bearer, CA, redirect mode and content type, keeps objects in memory, and answers what Fabrika
// relies on: `404 NotFound`, `409 AlreadyExists` on a create, `409 Conflict` on a stale `resourceVersion`, a
// `generation` that moves only when an object's `spec` does, a write that changes nothing left without a new
// `resourceVersion`, server-side apply that creates, sets and removes what Fabrika's previous apply set and this one
// leaves out (and is refused as a `Conflict` when its body names a `resourceVersion` that is not the stored one),
// `PUT` as a replace, a list filtered by a label selector of equalities, and an object in a namespace that
// does not exist refused. A create judged as a service account in a dry run is answered by the test's own `admission`.
// What it does not model (any other dry run, a subresource write, a deletion other than background) it refuses as
// `FakeRequestRefused`, so no test passes on semantics a cluster lacks. A test plays the controllers (a
// Deployment's rollout, a Job's completion) through `update`, and makes the next answer fail through `failNext`. No
// request leaves the process.

import { canonicalJson as canonical } from './json'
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
	/** The user a dry run was judged as. */
	readonly user?: string
}

/** What the test's cluster answers a create judged as `user`: `null` takes it. */
export type FakeAdmission = (user: string, object: unknown) => { readonly code: number; readonly reason: string } | null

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

/** `full` with nothing but its metadata, and each item's, as the API server answers a metadata-only read. */
function partial(full: unknown, kind: string): FakeObject {
	const object = isRecord(full) ? full : {}
	const items = object['items']
	return {
		apiVersion: 'meta.k8s.io/v1',
		kind,
		metadata: metadataOf(object),
		...(Array.isArray(items) ? { items: items.map((item: unknown) => partial(item, 'PartialObjectMetadata')) } : {}),
	}
}

/** The fields one manager's last apply set: top-level fields, label keys and annotation keys. */
interface Owned {
	readonly top: readonly string[]
	readonly labels: readonly string[]
	readonly annotations: readonly string[]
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

/** A fake API server with no objects but the namespaces named, which judges a dry run by `admission` and has none without. */
export function fakeKubernetes(namespaces: readonly string[] = [], admission?: FakeAdmission): FakeKubernetes {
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

	/** What Fabrika's last apply of each object set: the fields a later apply that leaves them out removes. */
	const owned = new Map<string, Owned>()
	const ownedOf = (body: FakeObject): Owned => {
		const sent = metadataOf(body)
		const keys = (value: unknown): readonly string[] => (isRecord(value) ? Object.keys(value) : [])
		return {
			top: Object.keys(body).filter((key) => key !== 'metadata' && key !== 'status'),
			labels: keys(sent['labels']),
			annotations: keys(sent['annotations']),
		}
	}

	/**
	 * `next` stored in place of `current`, as the server stores a write: nothing changes when nothing differs (no new
	 * `resourceVersion`), and the `generation` moves only with the `spec`.
	 */
	const written = (current: FakeObject, next: FakeObject): FakeObject => {
		const was = metadataOf(current)
		const proposed = { ...next, metadata: { ...metadataOf(next), resourceVersion: was['resourceVersion'], generation: was['generation'] } }
		if (canonical(proposed) === canonical(current)) return current
		const storedGeneration = was['generation']
		const generation = typeof storedGeneration === 'number' ? storedGeneration : 1
		const specChanged = canonical(current['spec']) !== canonical(next['spec'])
		return {
			...next,
			metadata: { ...metadataOf(next), resourceVersion: nextVersion(), generation: specChanged ? generation + 1 : generation },
		}
	}

	/**
	 * `body` applied over `current` as server-side apply under one manager with `force`: the body's top-level fields
	 * replace the stored ones, its labels and annotations are set, and what Fabrika's previous apply set and this one
	 * leaves out is removed. A field another writer set (a controller's annotation, the `status`) stays.
	 */
	const applied = (path: string, current: FakeObject, body: FakeObject): FakeObject => {
		const before = owned.get(path) ?? { top: [], labels: [], annotations: [] }
		const was = metadataOf(current)
		const sent = metadataOf(body)
		const merge = (key: string, previous: readonly string[]): Record<string, unknown> | undefined => {
			const stored = was[key]
			const after = isRecord(sent[key]) ? sent[key] : {}
			const kept = Object.entries(isRecord(stored) ? stored : {}).filter(([name]) => !previous.includes(name) || name in after)
			const merged = { ...Object.fromEntries(kept), ...after }
			return Object.keys(merged).length === 0 && !isRecord(stored) ? undefined : merged
		}
		const next: FakeObject = Object.fromEntries(Object.entries(current).filter(([key]) => !before.top.includes(key) || key in body))
		for (const [key, value] of Object.entries(body)) if (key !== 'metadata' && key !== 'status') next[key] = value
		const labels = merge('labels', before.labels)
		const annotations = merge('annotations', before.annotations)
		const metadata = Object.fromEntries(Object.entries(was).filter(([key]) => key !== 'labels' && key !== 'annotations'))
		next['metadata'] = {
			...metadata,
			...(labels === undefined ? {} : { labels }),
			...(annotations === undefined ? {} : { annotations }),
		}
		owned.set(path, ownedOf(body))
		return written(current, next)
	}

	/**
	 * `body` in place of `current`, as `PUT` replaces an object: the body's fields and metadata, the server's own metadata
	 * (`uid`, `name`, `namespace`, `creationTimestamp`) kept, and the `status` the controller's, as `PUT` on the object
	 * leaves it.
	 */
	const replaced = (current: FakeObject, body: FakeObject): FakeObject => {
		const was = metadataOf(current)
		const next: FakeObject = Object.fromEntries(Object.entries(body).filter(([key]) => key !== 'metadata' && key !== 'status'))
		if ('status' in current) next['status'] = current['status']
		const kept = Object.fromEntries(Object.entries(was).filter(([key]) => ['name', 'namespace', 'uid', 'creationTimestamp'].includes(key)))
		next['metadata'] = { ...metadataOf(body), ...kept }
		return written(current, next)
	}

	const answer = (method: string, parsed: Parsed, query: URLSearchParams, body: unknown): Response => {
		const stored = objects.get(parsed.path)
		// What the fake does not model is refused, so a test that would rely on it fails here instead of passing on
		// semantics a cluster does not have: a dry run, a subresource other than reading `status`, and a deletion that
		// waits for its dependents or leaves them.
		const propagation = query.get('propagationPolicy')
		if (query.has('dryRun')) return status(400, FAKE_KUBERNETES_REFUSAL)
		if (parsed.subresource !== undefined && !(method === 'GET' && parsed.subresource === 'status')) return status(400, FAKE_KUBERNETES_REFUSAL)
		if (method === 'DELETE' && propagation !== null && propagation !== 'Background') return status(400, FAKE_KUBERNETES_REFUSAL)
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
			// With background propagation and no finalizer the object goes at once and the answer is a `Status`; its
			// dependents (a Job's pods) are the garbage collector's, which the fake does not hold.
			if (stored === undefined) return status(404, 'NotFound')
			objects.delete(parsed.path)
			owned.delete(parsed.path)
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
			// A `resourceVersion` in an apply's body is a precondition, as on `PUT`. Against an absent object the fake does
			// not model what the server answers.
			const precondition = metadata['resourceVersion']
			if (precondition !== undefined) {
				if (typeof precondition !== 'string' || stored === undefined) return status(400, FAKE_KUBERNETES_REFUSAL)
				if (precondition !== metadataOf(stored)['resourceVersion']) return status(409, 'Conflict')
			}
			// A `uid` in the body names one object: an absent one is not created under it (the API server's `patch.go`), and
			// one with another `uid` is refused (UNVERIFIED: with this answer).
			const uidSent = metadata['uid']
			if (uidSent !== undefined && (stored === undefined || uidSent !== metadataOf(stored)['uid'])) return status(409, 'Conflict')
			if (stored === undefined) {
				const object = created(parsed, body, parsed.name)
				objects.set(parsed.path, object)
				owned.set(parsed.path, ownedOf(body))
				return json(201, object)
			}
			const object = applied(parsed.path, stored, body)
			objects.set(parsed.path, object)
			return json(200, object)
		}
		if (method === 'PUT') {
			// The client refuses a `PUT` without a version, which the server would take as an unconditional overwrite.
			const sentVersion = metadata['resourceVersion']
			if (typeof sentVersion !== 'string') return status(400, FAKE_KUBERNETES_REFUSAL)
			if (stored === undefined) return status(404, 'NotFound')
			if (sentVersion !== metadataOf(stored)['resourceVersion']) return status(409, 'Conflict')
			const object = replaced(stored, body)
			objects.set(parsed.path, object)
			return json(200, object)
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
			const user = headerOf(init, 'impersonate-user')
			calls.push({ method, path: url.pathname, query, body, ...(user === undefined ? {} : { user }) })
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
			if (user !== undefined) {
				// Judged and never stored. Any other request under another's name is one the client does not send.
				if (admission === undefined || method !== 'POST' || query['dryRun'] !== 'All') return Promise.resolve(status(400, FAKE_KUBERNETES_REFUSAL))
				const refusal = admission(user, body)
				return Promise.resolve(refusal === null ? json(201, body) : status(refusal.code, refusal.reason))
			}
			const answered = answer(method, parsed, url.searchParams, body)
			const accept = headerOf(init, 'accept')
			if (accept === 'application/json' || !answered.ok) return Promise.resolve(answered)
			// A metadata-only answer has its own form for one object and for a collection.
			const form = parsed.name === undefined ? 'PartialObjectMetadataList' : 'PartialObjectMetadata'
			if (accept !== `application/json;as=${form};g=meta.k8s.io;v=v1`) return Promise.resolve(status(406, 'NotAcceptable'))
			return answered.json().then((full: unknown) => json(200, partial(full, form)))
		},
		get: (path) => objects.get(path),
		seed: (path, object) => {
			objects.set(path, object)
			owned.delete(path)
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

const REVISION_KEY = 'deployment.kubernetes.io/revision'
const REVISION_HISTORY_KEY = 'deployment.kubernetes.io/revision-history'

function recordOf(value: unknown): Record<string, unknown> {
	return isRecord(value) ? value : {}
}

/** A short hash of `value`'s JSON in lowercase hexadecimal, as the controller names a ReplicaSet by its template. */
function templateHash(value: unknown): string {
	return Bun.hash(JSON.stringify(value)).toString(16).slice(0, 10)
}

/**
 * Plays the Deployment controller once for the Deployment at `path`: its template gets a ReplicaSet (a new one with the
 * next revision, or the existing one of an identical template, which takes the next revision as a rollback's does),
 * the Deployment gets that revision, and its status says the rollout `ready` (every replica updated and available),
 * `stuck` (the progress deadline passed) or `slow` (still within it). Only a `ready` one has available pods of its own,
 * and it leaves the other versions none; beside another they keep theirs.
 */
export function rollOut(fake: FakeKubernetes, path: string, outcome: 'ready' | 'stuck' | 'slow'): void {
	const deployment = fake.get(path)
	if (deployment === undefined) throw new Error(`rollOut: no Deployment at ${path}`)
	const metadata = metadataOf(deployment)
	const spec = recordOf(deployment['spec'])
	const template = recordOf(spec['template'])
	const name = String(metadata['name'])
	const prefix = `${path.slice(0, path.lastIndexOf('/deployments/'))}/replicasets/${name}-`
	const revisionOf = (replicaSetPath: string): number => Number(recordOf(metadataOf(fake.get(replicaSetPath) ?? {})['annotations'])[REVISION_KEY] ?? 0)
	const owned = fake.paths().filter((candidate) => candidate.startsWith(prefix))
	const latest = Math.max(0, ...owned.map(revisionOf))
	const hash = templateHash(template)
	const replicaSetPath = `${prefix}${hash}`
	const existing = fake.get(replicaSetPath)
	const revision = existing !== undefined && revisionOf(replicaSetPath) === latest ? latest : latest + 1
	// A ReplicaSet taken back for a later revision keeps its earlier numbers in its history, as the controller records them.
	const earlier = existing === undefined ? '' : String(recordOf(metadataOf(existing)['annotations'])[REVISION_HISTORY_KEY] ?? '')
	const previous = existing === undefined ? 0 : revisionOf(replicaSetPath)
	const history = previous !== 0 && previous !== revision
		? [...earlier.split(',').filter((entry) => entry !== ''), String(previous)].join(',')
		: earlier
	const templateMetadata = recordOf(template['metadata'])
	const labels = { ...recordOf(templateMetadata['labels']), 'pod-template-hash': hash }
	const replicas = typeof spec['replicas'] === 'number' ? spec['replicas'] : 1
	if (outcome === 'ready') {
		for (const other of owned) {
			fake.update(other, (object) => {
				object['status'] = { replicas: 0, availableReplicas: 0 }
			})
		}
	}
	fake.seed(replicaSetPath, {
		apiVersion: 'apps/v1',
		kind: 'ReplicaSet',
		metadata: {
			name: `${name}-${hash}`,
			namespace: metadata['namespace'],
			labels,
			annotations: { [REVISION_KEY]: String(revision), ...(history === '' ? {} : { [REVISION_HISTORY_KEY]: history }) },
			ownerReferences: [{ apiVersion: 'apps/v1', kind: 'Deployment', name, uid: metadata['uid'], controller: true }],
		},
		spec: { template: { ...template, metadata: { ...templateMetadata, labels } } },
		status: { replicas, availableReplicas: outcome === 'ready' ? replicas : 0 },
	})
	fake.update(path, (object) => {
		const current = metadataOf(object)
		object['metadata'] = { ...current, annotations: { ...recordOf(current['annotations']), [REVISION_KEY]: String(revision) } }
		object['status'] = outcome === 'ready'
			? {
				observedGeneration: current['generation'],
				replicas,
				updatedReplicas: replicas,
				readyReplicas: replicas,
				availableReplicas: replicas,
				conditions: [{ type: 'Available', status: 'True' }, { type: 'Progressing', status: 'True', reason: 'NewReplicaSetAvailable' }],
			}
			: {
				observedGeneration: current['generation'],
				replicas: replicas + 1,
				updatedReplicas: 1,
				availableReplicas: replicas,
				conditions: [
					{ type: 'Available', status: 'True' },
					outcome === 'stuck'
						? { type: 'Progressing', status: 'False', reason: 'ProgressDeadlineExceeded' }
						: { type: 'Progressing', status: 'True', reason: 'ReplicaSetUpdated' },
				],
			}
	})
}

/** Plays the Job controller: the Job at `path` finished with `outcome`. */
export function finishJob(fake: FakeKubernetes, path: string, outcome: 'succeeded' | 'failed'): void {
	fake.update(path, (job) => {
		job['status'] = outcome === 'succeeded'
			? { succeeded: 1, conditions: [{ type: 'SuccessCriteriaMet', status: 'True' }, { type: 'Complete', status: 'True' }] }
			: { failed: 1, conditions: [{ type: 'FailureTarget', status: 'True' }, { type: 'Failed', status: 'True', reason: 'BackoffLimitExceeded' }] }
	})
}
