// The Kubernetes client against the fake API server: a path is built from checked names only, every request carries
// the bearer, the cluster's CA and `redirect: 'manual'`, a server-side apply carries Fabrika's field manager, and an
// error names the Status reason and the HTTP status, never the server's message or the token.

import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import {
	isAlreadyExists,
	isConflict,
	isNotFound,
	kubernetesClient,
	type KubernetesClientOptions,
	KubernetesError,
	kubernetesPath,
	tryCreateAs,
} from '..'
import { FAKE_KUBERNETES_CA, FAKE_KUBERNETES_TOKEN, fakeKubernetes } from '../testing'

const object = z.object({ metadata: z.object({ name: z.string(), generation: z.number(), resourceVersion: z.string() }).passthrough() }).passthrough()
const list = z.object({ items: z.array(object) })

const configMap = (name: string, data: Record<string, string>) => ({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name }, data })
const configMaps = { group: '', version: 'v1', resource: 'configmaps', namespace: 'apps' } as const

/** The error `promise` rejects with. */
async function failure(promise: Promise<unknown>): Promise<KubernetesError> {
	try {
		await promise
	} catch (error) {
		if (error instanceof KubernetesError) return error
		throw error
	}
	throw new Error('the call did not fail')
}

describe('a Kubernetes path', () => {
	test('is built for the core group, a named group, a cluster-scoped resource and a subresource', () => {
		expect(kubernetesPath({ group: '', version: 'v1', resource: 'namespaces', name: 'apps' })).toBe('/api/v1/namespaces/apps')
		expect(kubernetesPath({ group: 'apps', version: 'v1', resource: 'deployments', namespace: 'apps', name: 'e5-notes-prod' })).toBe(
			'/apis/apps/v1/namespaces/apps/deployments/e5-notes-prod',
		)
		expect(kubernetesPath({ group: 'networking.k8s.io', version: 'v1', resource: 'networkpolicies', namespace: 'apps' })).toBe(
			'/apis/networking.k8s.io/v1/namespaces/apps/networkpolicies',
		)
		expect(kubernetesPath({ group: 'apps', version: 'v1', resource: 'deployments', namespace: 'apps', name: 'web', subresource: 'status' })).toBe(
			'/apis/apps/v1/namespaces/apps/deployments/web/status',
		)
	})

	test('refuses a part that would leave its segment, naming the part only', () => {
		const base = { group: 'apps', version: 'v1', resource: 'deployments', namespace: 'apps', name: 'web' }
		const cases: readonly [Record<string, string>, string][] = [
			[{ name: '../secrets/x' }, 'the name'],
			[{ name: 'web?watch=1' }, 'the name'],
			[{ namespace: 'kube-system/secrets' }, 'the namespace'],
			[{ namespace: 'Apps' }, 'the namespace'],
			[{ resource: 'deployments/x' }, 'the resource'],
			[{ group: 'apps/../..' }, 'the API group'],
			[{ version: 'v1/../x' }, 'the API version'],
		]
		for (const [change, part] of cases) {
			expect(() => kubernetesPath({ ...base, ...change })).toThrow(`kubernetesPath: ${part}`)
			for (const value of Object.values(change)) {
				try {
					kubernetesPath({ ...base, ...change })
				} catch (error) {
					expect(error instanceof Error ? error.message : '').not.toContain(value)
				}
			}
		}
		expect(() => kubernetesPath({ group: '', version: 'v1', resource: 'pods', namespace: 'apps', subresource: 'status' })).toThrow('subresource')
	})
})

describe('a call', () => {
	test('creates, reads, applies and lists, the apply under Fabrika’s field manager', async () => {
		const fake = fakeKubernetes(['apps'])
		const client = kubernetesClient({ credentials: fake.credentials, fetch: fake.fetch })
		const created = await client.call('ConfigMaps.Create', { method: 'POST', address: configMaps, body: configMap('one', { a: '1' }) }, object)
		expect(created.status).toBe(201)
		const read = await client.call('ConfigMaps.Get', { method: 'GET', address: { ...configMaps, name: 'one' } }, object)
		expect(read.value.metadata.name).toBe('one')
		const applied = await client.call(
			'ConfigMaps.Apply',
			{ method: 'PATCH', address: { ...configMaps, name: 'two' }, body: configMap('two', {}) },
			object,
		)
		expect(applied.status).toBe(201)
		const listed = await client.call('ConfigMaps.List', { method: 'GET', address: configMaps }, list)
		expect(listed.value.items.map((item) => item.metadata.name).sort()).toEqual(['one', 'two'])
		const apply = fake.calls.find((call) => call.method === 'PATCH')
		expect(apply?.query).toEqual({ fieldManager: 'fabrika', force: 'true' })
		expect(fake.calls.filter((call) => call.method !== 'PATCH').every((call) => Object.keys(call.query).length === 0)).toBe(true)
	})

	test('sends the bearer, the CA and no redirect to the origin the credentials name', async () => {
		const fake = fakeKubernetes(['apps'])
		const seen: BunFetchRequestInit[] = []
		const client = kubernetesClient({
			credentials: fake.credentials,
			fetch: (input, init) => {
				seen.push(init)
				return fake.fetch(input, init)
			},
		})
		await client.call('ConfigMaps.Create', { method: 'POST', address: configMaps, body: configMap('one', {}) }, object)
		expect(seen[0]?.tls?.ca).toBe(FAKE_KUBERNETES_CA)
		expect(seen[0]?.redirect).toBe('manual')
		expect(seen[0]?.headers).toMatchObject({ authorization: `Bearer ${FAKE_KUBERNETES_TOKEN}`, 'content-type': 'application/json' })
	})

	test("names the Status reason and the HTTP status, never the server's message or the token", async () => {
		const fake = fakeKubernetes(['apps'])
		const client = kubernetesClient({ credentials: fake.credentials, fetch: fake.fetch })
		const missing = await failure(client.call('ConfigMaps.Get', { method: 'GET', address: { ...configMaps, name: 'none' } }, object))
		expect(missing.message).toBe('Kubernetes ConfigMaps.Get failed: NotFound (HTTP 404)')
		expect(isNotFound(missing)).toBe(true)
		expect(missing.retryable).toBe(false)
		await client.call('ConfigMaps.Create', { method: 'POST', address: configMaps, body: configMap('one', {}) }, object)
		const twice = await failure(client.call('ConfigMaps.Create', { method: 'POST', address: configMaps, body: configMap('one', {}) }, object))
		expect(isAlreadyExists(twice)).toBe(true)
		expect(isConflict(twice)).toBe(false)
		const stale = await failure(
			client.call('ConfigMaps.Replace', {
				method: 'PUT',
				address: { ...configMaps, name: 'one' },
				body: { ...configMap('one', {}), metadata: { name: 'one', resourceVersion: '1' } },
			}, object),
		)
		expect(isConflict(stale)).toBe(true)
		for (const error of [missing, twice, stale]) expect(error.message).not.toContain(FAKE_KUBERNETES_TOKEN)
	})

	test('a throttled or failing server is retryable, with the wait it asked for', async () => {
		const fake = fakeKubernetes(['apps'])
		const client = kubernetesClient({ credentials: fake.credentials, fetch: fake.fetch })
		const path = '/api/v1/namespaces/apps/configmaps/one'
		fake.failNext('GET', path, 429, 'TooManyRequests', { 'retry-after': '3' })
		const throttled = await failure(client.call('ConfigMaps.Get', { method: 'GET', address: { ...configMaps, name: 'one' } }, object))
		expect([throttled.reason, throttled.retryable, throttled.retryAfterMs]).toEqual(['TooManyRequests', true, 3000])
		fake.failNext('GET', path, 503, 'ServiceUnavailable', { 'retry-after': 'soon' })
		const down = await failure(client.call('ConfigMaps.Get', { method: 'GET', address: { ...configMaps, name: 'one' } }, object))
		expect([down.retryable, down.retryAfterMs]).toEqual([true, undefined])
		fake.failNext('GET', path, 403, 'Forbidden')
		expect((await failure(client.call('ConfigMaps.Get', { method: 'GET', address: { ...configMaps, name: 'one' } }, object))).retryable).toBe(false)
	})

	test('refuses before sending what the API would not take', async () => {
		const fake = fakeKubernetes(['apps'])
		const client = kubernetesClient({ credentials: fake.credentials, fetch: fake.fetch })
		const cases: readonly [Parameters<typeof client.call>[1], string][] = [
			[{ method: 'GET', address: { ...configMaps, name: 'a/b' } }, 'address'],
			[{ method: 'GET', address: configMaps, query: [['watch', 'true']] }, 'query'],
			[{ method: 'GET', address: configMaps, query: [['labelSelector', 'x'.repeat(1025)]] }, 'query'],
			[{ method: 'GET', address: configMaps, body: {} }, 'body'],
			[{ method: 'POST', address: configMaps }, 'body'],
			[{ method: 'PATCH', address: { ...configMaps, name: 'one' } }, 'body'],
			// A `PUT` without a version would overwrite whatever was written since the caller read it.
			[{ method: 'PUT', address: { ...configMaps, name: 'one' }, body: configMap('one', {}) }, 'resourceVersion'],
			[
				{ method: 'PUT', address: { ...configMaps, name: 'one' }, body: { ...configMap('one', {}), metadata: { name: 'one', resourceVersion: '' } } },
				'resourceVersion',
			],
		]
		for (const [request, detail] of cases) {
			const error = await failure(client.call('ConfigMaps.Call', request, object))
			expect([error.reason, error.detail]).toEqual(['invalid_request', detail])
		}
		expect((await failure(client.call('not an operation', { method: 'GET', address: configMaps }, list))).reason).toBe('invalid_operation')
		expect(fake.calls).toHaveLength(0)
	})

	test('a redirect is not followed, and an answer of another form names the field only', async () => {
		const fake = fakeKubernetes(['apps'])
		const redirecting: KubernetesClientOptions = {
			credentials: fake.credentials,
			fetch: () => Promise.resolve(new Response(null, { status: 307, headers: { location: 'https://elsewhere.example/' } })),
		}
		const redirect = await failure(kubernetesClient(redirecting).call('ConfigMaps.Get', { method: 'GET', address: configMaps }, list))
		expect([redirect.reason, redirect.status]).toEqual(['redirect', 307])
		const client = kubernetesClient({ credentials: fake.credentials, fetch: fake.fetch })
		await client.call('ConfigMaps.Create', { method: 'POST', address: configMaps, body: configMap('one', {}) }, object)
		const wrong = await failure(
			client.call('ConfigMaps.Get', { method: 'GET', address: { ...configMaps, name: 'one' } }, z.object({ spec: z.string() })),
		)
		expect([wrong.reason, wrong.detail]).toEqual(['invalid_answer', 'schema: spec'])
		const tooLarge = kubernetesClient({ credentials: fake.credentials, fetch: fake.fetch, maxAnswerBytes: 10 })
		expect((await failure(tooLarge.call('ConfigMaps.Get', { method: 'GET', address: { ...configMaps, name: 'one' } }, object))).reason).toBe(
			'answer_too_large',
		)
	})

	test('a credential that cannot be read fails the call without sending it', async () => {
		const fake = fakeKubernetes(['apps'])
		const client = kubernetesClient({
			credentials: { ...fake.credentials, token: () => Promise.reject(new Error(`token ${FAKE_KUBERNETES_TOKEN}`)) },
			fetch: fake.fetch,
		})
		const error = await failure(client.call('ConfigMaps.List', { method: 'GET', address: configMaps }, list))
		expect([error.reason, error.retryable]).toEqual(['credentials', true])
		expect(error.message).not.toContain(FAKE_KUBERNETES_TOKEN)
		expect(fake.calls).toHaveLength(0)
	})

	test("an unreachable server and the caller's abort are told apart", async () => {
		const fake = fakeKubernetes(['apps'])
		const unreachable = kubernetesClient({ credentials: fake.credentials, fetch: () => Promise.reject(new Error('ECONNREFUSED')) })
		expect((await failure(unreachable.call('ConfigMaps.List', { method: 'GET', address: configMaps }, list))).reason).toBe('unreachable')
		const controller = new AbortController()
		controller.abort()
		const client = kubernetesClient({ credentials: fake.credentials, fetch: fake.fetch })
		expect((await failure(client.call('ConfigMaps.List', { method: 'GET', address: configMaps }, list, controller.signal))).reason).toBe('aborted')
	})
})

describe('the fake API server', () => {
	test('refuses an object in a namespace that does not exist, and moves a generation only with the spec', async () => {
		const fake = fakeKubernetes(['apps'])
		const client = kubernetesClient({ credentials: fake.credentials, fetch: fake.fetch })
		const elsewhere = { ...configMaps, namespace: 'other' }
		expect(isNotFound(await failure(client.call('ConfigMaps.Create', { method: 'POST', address: elsewhere, body: configMap('one', {}) }, object))))
			.toBe(
				true,
			)
		const deployments = { group: 'apps', version: 'v1', resource: 'deployments', namespace: 'apps', name: 'web' } as const
		const deployment = (replicas: number, label: string) => ({
			apiVersion: 'apps/v1',
			kind: 'Deployment',
			metadata: { name: 'web', labels: { label } },
			spec: { replicas },
		})
		const first = await client.call('Deployments.Apply', { method: 'PATCH', address: deployments, body: deployment(1, 'a') }, object)
		const same = await client.call('Deployments.Apply', { method: 'PATCH', address: deployments, body: deployment(1, 'b') }, object)
		const changed = await client.call('Deployments.Apply', { method: 'PATCH', address: deployments, body: deployment(2, 'b') }, object)
		expect([first.value.metadata.generation, same.value.metadata.generation, changed.value.metadata.generation]).toEqual([1, 1, 2])
		expect(same.value.metadata.resourceVersion).not.toBe(first.value.metadata.resourceVersion)
		// An apply that changes nothing leaves the object as it was, its version included.
		const again = await client.call('Deployments.Apply', { method: 'PATCH', address: deployments, body: deployment(2, 'b') }, object)
		expect(again.value.metadata.resourceVersion).toBe(changed.value.metadata.resourceVersion)
	})

	test("an apply removes what Fabrika's previous apply set and this one leaves out, and keeps another writer's", async () => {
		const fake = fakeKubernetes(['apps'])
		const client = kubernetesClient({ credentials: fake.credentials, fetch: fake.fetch })
		const address = { ...configMaps, name: 'one' }
		const path = '/api/v1/namespaces/apps/configmaps/one'
		const applied = (labels: Record<string, string>, data?: Record<string, string>) => ({
			apiVersion: 'v1',
			kind: 'ConfigMap',
			metadata: { name: 'one', labels },
			...(data === undefined ? {} : { data }),
		})
		await client.call('ConfigMaps.Apply', { method: 'PATCH', address, body: applied({ a: '1', b: '2' }, { key: 'value' }) }, object)
		fake.update(path, (stored) => {
			stored['metadata'] = { ...(typeof stored['metadata'] === 'object' ? stored['metadata'] : {}), annotations: { controller: 'yes' } }
		})
		await client.call('ConfigMaps.Apply', { method: 'PATCH', address, body: applied({ a: '1' }) }, object)
		expect(fake.get(path)).toMatchObject({ metadata: { labels: { a: '1' }, annotations: { controller: 'yes' } } })
		expect(fake.get(path)?.['data']).toBeUndefined()
	})

	test('a PUT replaces the object under its version, keeping the server metadata and the status', async () => {
		const fake = fakeKubernetes(['apps'])
		const client = kubernetesClient({ credentials: fake.credentials, fetch: fake.fetch })
		const address = { ...configMaps, name: 'one' }
		const path = '/api/v1/namespaces/apps/configmaps/one'
		const created = await client.call('ConfigMaps.Create', {
			method: 'POST',
			address: configMaps,
			body: { ...configMap('one', { a: '1' }), metadata: { name: 'one', labels: { keep: 'no' } } },
		}, object)
		fake.update(path, (stored) => {
			stored['status'] = { ready: true }
		})
		const read = await client.call('ConfigMaps.Get', { method: 'GET', address }, object)
		const put = await client.call('ConfigMaps.Replace', {
			method: 'PUT',
			address,
			body: { ...configMap('one', { b: '2' }), metadata: { name: 'one', resourceVersion: read.value.metadata.resourceVersion } },
		}, object)
		expect(fake.get(path)).toMatchObject({ data: { b: '2' }, status: { ready: true }, metadata: { uid: created.value.metadata['uid'] } })
		expect(fake.get(path)?.['metadata']).not.toHaveProperty('labels')
		expect(put.value.metadata.resourceVersion).not.toBe(read.value.metadata.resourceVersion)
	})

	test('refuses what it does not model, so no test passes on semantics a cluster lacks', async () => {
		const fake = fakeKubernetes(['apps'])
		const client = kubernetesClient({ credentials: fake.credentials, fetch: fake.fetch })
		await client.call('ConfigMaps.Create', { method: 'POST', address: configMaps, body: configMap('one', {}) }, object)
		const address = { ...configMaps, name: 'one' }
		const deployments = { group: 'apps', version: 'v1', resource: 'deployments', namespace: 'apps', name: 'web' } as const
		const refusals = [
			client.call('ConfigMaps.Delete', { method: 'DELETE', address, query: [['propagationPolicy', 'Foreground']] }, z.unknown()),
			client.call('ConfigMaps.Create', { method: 'POST', address: configMaps, query: [['dryRun', 'All']], body: configMap('two', {}) }, object),
			client.call('Deployments.Scale', { method: 'PATCH', address: { ...deployments, subresource: 'scale' }, body: { spec: { replicas: 2 } } }, object),
			client.call('Deployments.Status', { method: 'PATCH', address: { ...deployments, subresource: 'status' }, body: { status: {} } }, object),
		]
		for (const refusal of refusals) expect((await failure(refusal)).reason).toBe('FakeRequestRefused')
		const deleted = await client.call('ConfigMaps.Delete', { method: 'DELETE', address, query: [['propagationPolicy', 'Background']] }, z.unknown())
		expect(deleted.status).toBe(200)
		expect(fake.get('/api/v1/namespaces/apps/configmaps/one')).toBeUndefined()
	})

	test('asks as a service account in a dry run alone, and stores nothing', async () => {
		const account = { namespace: 'apps', name: 'deployer' }
		const answers = new Map([['one', null], ['two', { code: 422, reason: 'Invalid' }], ['three', { code: 403, reason: 'Forbidden' }]])
		const fake = fakeKubernetes(
			['apps'],
			(_, body) => answers.get(z.object({ metadata: z.object({ name: z.string() }) }).parse(body).metadata.name) ?? null,
		)
		const client = kubernetesClient({ credentials: fake.credentials, fetch: fake.fetch })
		const ask = (name: string) => tryCreateAs(client, 'ConfigMaps.Probe', account, configMaps, configMap(name, {}))
		expect([await ask('one'), await ask('two'), await ask('three')]).toEqual(['taken', 'refused', 'forbidden'])
		expect(fake.calls.map(({ user, query }) => [user, query])).toEqual(
			Array.from({ length: 3 }, () => ['system:serviceaccount:apps:deployer', { dryRun: 'All' }]),
		)
		expect(fake.paths()).toEqual(['/api/v1/namespaces/apps'])
		fake.failNext('POST', '/api/v1/namespaces/apps/configmaps', 500, 'InternalError')
		expect((await failure(ask('one'))).retryable).toBe(true)

		const asked = fake.calls.length
		const refused = [
			client.call('ConfigMaps.List', { method: 'GET', address: configMaps, dryRunAs: account }, list),
			client.call('ConfigMaps.Delete', { method: 'DELETE', address: { ...configMaps, name: 'one' }, dryRunAs: account }, z.unknown()),
			client.call('ConfigMaps.Create', { method: 'POST', address: configMaps, body: {}, dryRunAs: { ...account, name: 'a:b' } }, z.unknown()),
		]
		for (const refusal of refused) expect(await failure(refusal)).toMatchObject({ reason: 'invalid_request', detail: 'dryRunAs' })
		expect(fake.calls).toHaveLength(asked)
	})

	test('lists by a label selector of equalities, and a controller changes an object through update', async () => {
		const fake = fakeKubernetes(['apps'])
		const client = kubernetesClient({ credentials: fake.credentials, fetch: fake.fetch })
		for (const [name, app] of [['one', 'notes'], ['two', 'crm']] as const) {
			await client.call('ConfigMaps.Create', {
				method: 'POST',
				address: configMaps,
				body: { ...configMap(name, {}), metadata: { name, labels: { app } } },
			}, object)
		}
		const notes = await client.call('ConfigMaps.List', { method: 'GET', address: configMaps, query: [['labelSelector', 'app=notes']] }, list)
		expect(notes.value.items.map((item) => item.metadata.name)).toEqual(['one'])
		fake.update('/api/v1/namespaces/apps/configmaps/two', (stored) => {
			stored['status'] = { ready: true }
		})
		expect(fake.get('/api/v1/namespaces/apps/configmaps/two')?.['status']).toEqual({ ready: true })
		expect(fake.paths()).toEqual(['/api/v1/namespaces/apps', '/api/v1/namespaces/apps/configmaps/one', '/api/v1/namespaces/apps/configmaps/two'])
	})
})
