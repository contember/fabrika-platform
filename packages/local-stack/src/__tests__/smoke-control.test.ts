import { describe, expect, test } from 'bun:test'
import { NOTES_REPO_URL, NOTES_SOURCE_CONNECTION, smokeControl } from '../smoke-control'

interface RpcCall {
	readonly method: string
	readonly input: unknown
}

type Handler = (input: unknown) => { result: unknown } | { status: number; error: { type: string; message: string } }

const plannedNamespace = { id: 'apps-prod', env: 'prod', target: { provider: 'zerops', version: 2, payload: { preset: 'cheap' } } }
const existingTarget = { provider: 'zerops', version: 2, payload: { projectId: 'existing' } }
const existingArtifact = { provider: 'zerops', version: 1, payload: { existing: true } }

/** A fake control RPC endpoint: answers each call from `handlers` and records what the smoke sent. */
function fakeControl(handlers: Record<string, Handler | Handler[]>) {
	const calls: RpcCall[] = []
	const transport = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		expect(String(input)).toBe('http://control.fabrika.localhost:18080/api/rpc')
		expect(init?.method).toBe('POST')
		expect(init?.redirect).toBe('manual')
		const headers = new Headers(init?.headers)
		expect(headers.get('authorization')).toBe('Bearer px_smoke')
		expect(headers.get('origin')).toBe('http://control.fabrika.localhost:18080')
		const body: unknown = JSON.parse(typeof init?.body === 'string' ? init.body : '')
		const method = typeof body === 'object' && body !== null ? String(Reflect.get(body, 'method')) : ''
		const rpcInput = typeof body === 'object' && body !== null ? Reflect.get(body, 'input') : undefined
		calls.push({ method, input: rpcInput })
		const entry = handlers[method]
		const handler = Array.isArray(entry) ? entry.shift() : entry
		if (handler === undefined) throw new Error(`unexpected RPC ${method}`)
		const answer = handler(rpcInput)
		return 'result' in answer ? Response.json({ result: answer.result }) : Response.json({ error: answer.error }, { status: answer.status })
	}
	return { calls, control: smokeControl('px_smoke', transport) }
}

/** The artifact the smoke compiles today, read off the registration it sends for a fresh stack. */
async function freshArtifact(): Promise<unknown> {
	const { calls, control } = fakeControl({
		'apps.list': () => ({ result: { items: [] } }),
		register: () => ({ result: { app: {}, env: {} } }),
	})
	await control.ensureNotesApp()
	const artifact = calls[1]?.input === undefined ? undefined : Reflect.get(Object(calls[1].input), 'artifact')
	if (artifact === undefined) throw new Error('the registration carried no artifact')
	return artifact
}

const boundApp = { id: 'notes', repoUrl: NOTES_REPO_URL, githubConnectionId: NOTES_SOURCE_CONNECTION.connectionId }

const namespaceRow = (state: string, extra: Record<string, unknown> = {}) => ({ ...plannedNamespace, state, ...extra })

describe('smoke control calls over RPC', () => {
	test('plans and creates a missing namespace, then waits for it to be ready', async () => {
		const { calls, control } = fakeControl({
			'namespaces.list': () => ({ result: { items: [], operator: null } }),
			'namespaces.plan': () => ({ result: { namespace: plannedNamespace, presentation: {} } }),
			'namespaces.create': () => ({ result: namespaceRow('provisioning') }),
			'namespaces.get': [() => ({ result: namespaceRow('provisioning') }), () => ({ result: namespaceRow('ready') })],
		})
		await control.ensureNamespace()
		expect(calls).toEqual([
			{ method: 'namespaces.list', input: null },
			{ method: 'namespaces.plan', input: { id: 'apps-prod', env: 'prod', preset: 'cheap' } },
			{ method: 'namespaces.create', input: plannedNamespace },
			{ method: 'namespaces.get', input: { namespaceId: 'apps-prod' } },
			{ method: 'namespaces.get', input: { namespaceId: 'apps-prod' } },
		])
	})

	test('leaves a ready namespace alone and reconciles one that is not ready', async () => {
		const ready = fakeControl({ 'namespaces.list': () => ({ result: { items: [namespaceRow('ready')], operator: null } }) })
		await ready.control.ensureNamespace()
		expect(ready.calls.map((call) => call.method)).toEqual(['namespaces.list'])

		const stale = fakeControl({
			'namespaces.list': () => ({ result: { items: [namespaceRow('provisioning')], operator: null } }),
			'namespaces.reconcile': () => ({ result: namespaceRow('provisioning') }),
			'namespaces.get': () => ({ result: namespaceRow('ready') }),
		})
		await stale.control.ensureNamespace()
		expect(stale.calls).toEqual([
			{ method: 'namespaces.list', input: null },
			{ method: 'namespaces.reconcile', input: { namespaceId: 'apps-prod' } },
			{ method: 'namespaces.get', input: { namespaceId: 'apps-prod' } },
		])
	})

	test('names the recorded failure of a namespace that failed to provision', async () => {
		const { control } = fakeControl({
			'namespaces.list': () => ({ result: { items: [namespaceRow('failed')], operator: null } }),
			'namespaces.reconcile': () => ({ result: namespaceRow('failed') }),
			'namespaces.get': () => ({ result: namespaceRow('failed', { lastErrorCode: 'insufficientPermissions', lastError: 'denied' }) }),
		})
		await expect(control.ensureNamespace()).rejects.toThrow('deployment namespace apps-prod failed to provision: insufficientPermissions: denied')
	})

	test('registers notes as the keyed private repository of the first fixture connection', async () => {
		const { calls, control } = fakeControl({
			'apps.list': () => ({ result: { items: [] } }),
			register: () => ({ result: { app: {}, env: {} } }),
		})
		await control.ensureNotesApp()
		const registration = calls[1]
		expect(registration?.method).toBe('register')
		expect(registration?.input).toMatchObject({
			id: 'notes',
			repoUrl: NOTES_REPO_URL,
			defaultBranch: 'main',
			githubInstallationId: NOTES_SOURCE_CONNECTION.installationId,
			env: 'prod',
			triggerRef: 'refs/heads/main',
			domain: 'notes.fabrika.localhost',
			publicOrigin: 'http://notes.fabrika.localhost:18081',
			namespaceId: 'apps-prod',
			target: { provider: 'zerops', version: 2, payload: {} },
			artifact: { provider: 'zerops' },
		})
		expect(registration?.input).not.toHaveProperty('workerDir')
	})

	test('refuses an existing notes app registered on another source', async () => {
		const { control } = fakeControl({
			'apps.list': () => ({
				result: { items: [{ id: 'notes', repoUrl: 'https://github.com/contember/fabrika-platform.git', githubConnectionId: null }] },
			}),
		})
		await expect(control.ensureNotesApp()).rejects.toThrow('run `bun run local:reset`')
	})

	test('rewrites a drifted notes environment with the fresh artifact and keeps its other coordinates', async () => {
		const artifact = await freshArtifact()
		const { calls, control } = fakeControl({
			'apps.list': () => ({
				result: { items: [{ id: 'notes', repoUrl: NOTES_REPO_URL, githubConnectionId: NOTES_SOURCE_CONNECTION.connectionId }] },
			}),
			'apps.environments.list': () => ({
				result: {
					items: [{
						appId: 'notes',
						env: 'prod',
						domain: 'old.localhost',
						publicOrigin: null,
						triggerRef: 'refs/heads/release',
						namespaceId: 'apps-other',
						target: existingTarget,
						artifact: existingArtifact,
					}],
				},
			}),
			'apps.environments.put': () => ({ result: {} }),
		})
		await control.ensureNotesApp()
		expect(calls.slice(1)).toEqual([
			{ method: 'apps.environments.list', input: { appId: 'notes' } },
			{
				method: 'apps.environments.put',
				input: {
					appId: 'notes',
					env: 'prod',
					environment: {
						domain: 'notes.fabrika.localhost',
						publicOrigin: 'http://notes.fabrika.localhost:18081',
						triggerRef: 'refs/heads/release',
						namespaceId: 'apps-other',
						target: existingTarget,
						artifact,
					},
				},
			},
		])
	})

	test('replaces a stale artifact even when the domain and origin already match', async () => {
		const artifact = await freshArtifact()
		const { calls, control } = fakeControl({
			'apps.list': () => ({ result: { items: [boundApp] } }),
			'apps.environments.list': () => ({
				result: {
					items: [{
						env: 'prod',
						domain: 'notes.fabrika.localhost',
						publicOrigin: 'http://notes.fabrika.localhost:18081',
						triggerRef: 'refs/heads/main',
						namespaceId: 'apps-prod',
						target: existingTarget,
						artifact: existingArtifact,
					}],
				},
			}),
			'apps.environments.put': () => ({ result: {} }),
		})
		await control.ensureNotesApp()
		expect(calls[2]).toEqual({
			method: 'apps.environments.put',
			input: {
				appId: 'notes',
				env: 'prod',
				environment: {
					domain: 'notes.fabrika.localhost',
					publicOrigin: 'http://notes.fabrika.localhost:18081',
					triggerRef: 'refs/heads/main',
					namespaceId: 'apps-prod',
					target: existingTarget,
					artifact,
				},
			},
		})
		expect(artifact).not.toEqual(existingArtifact)
	})

	test('leaves a matching notes environment untouched', async () => {
		const artifact = await freshArtifact()
		const { calls, control } = fakeControl({
			'apps.list': () => ({ result: { items: [boundApp] } }),
			'apps.environments.list': () => ({
				result: { items: [{ env: 'prod', domain: 'notes.fabrika.localhost', publicOrigin: 'http://notes.fabrika.localhost:18081', artifact }] },
			}),
		})
		await control.ensureNotesApp()
		expect(calls.map((call) => call.method)).toEqual(['apps.list', 'apps.environments.list'])
	})

	test('reads a run by id and names the procedure and status of a refusal', async () => {
		const { calls, control } = fakeControl({
			'runs.get': [
				() => ({ result: { id: 'run-1', status: 'running' } }),
				() => ({ status: 404, error: { type: 'not_found', message: 'run not found' } }),
			],
		})
		expect(await control.run('run-1')).toMatchObject({ id: 'run-1', status: 'running' })
		expect(calls).toEqual([{ method: 'runs.get', input: { runId: 'run-1' } }])
		await expect(control.run('run-2')).rejects.toThrow('runs.get failed (404): run not found')
	})
})
