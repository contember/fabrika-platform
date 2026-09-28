/**
 * The smoke's calls to the control API, through the proxy and control's typed RPC — the only admin
 * transport control has (the REST routes were removed). Kept apart from `smoke.ts` so a test can drive
 * every call against a fake RPC handler without the stack.
 */
import { createRpcClient, RpcError, type RpcFetch } from '@fabrika/app'
import type { ControlRpcContract, ProviderEnvelopeDto, RunDto } from '@fabrika/control-contract'
import cheapNotesConfig from '@fabrika/example-zerops-app/cheap'
import { compileFabrikaManifest, createZeropsArtifactSourceDescriptor, zeropsArtifactCodec } from '@fabrika/provider-zerops'
import { LOCAL_NOTES_REPOSITORY, notesRepositoryDescriptor } from './github-double/fixture'
import { LOCAL_SOURCE_CONNECTIONS } from './source-connection-fixture'

export const CONTROL_ORIGIN = 'http://control.fabrika.localhost:18080'
const NAMESPACE_ID = 'apps-prod'
const NOTES_APP_ID = 'notes'
const NOTES_ENVIRONMENT = 'prod'
const NOTES_DOMAIN = 'notes.fabrika.localhost'
const NOTES_PUBLIC_ORIGIN = 'http://notes.fabrika.localhost:18081'
const NOTES_TRIGGER_REF = 'refs/heads/main'
const POLL_INTERVAL_MS = 200
const POLL_TIMEOUT_MS = 30_000

// The keyed connection the notes app is bound to; its scoped route is the only one that can trigger it.
const firstConnection = LOCAL_SOURCE_CONNECTIONS[0]
if (firstConnection === undefined) throw new Error('the local source connection fixture is empty')
export const NOTES_SOURCE_CONNECTION = firstConnection
// A private repository of that connection's installation owner, served by the GitHub double.
export const NOTES_REPO_URL = `https://github.com/${LOCAL_NOTES_REPOSITORY.owner}/${LOCAL_NOTES_REPOSITORY.name}.git`

export const property = (value: unknown, key: string): unknown =>
	typeof value === 'object' && value !== null && key in value ? Reflect.get(value, key) : undefined

export const requiredString = (value: unknown, key: string): string => {
	const found = property(value, key)
	if (typeof found !== 'string' || found === '') {
		throw new Error(`response is missing ${key}`)
	}
	return found
}

export const requiredArray = (value: unknown, key: string): unknown[] => {
	const found = property(value, key)
	if (!Array.isArray(found)) {
		throw new Error(`response is missing ${key}`)
	}
	return found
}

export const poll = async <T>(description: string, read: () => Promise<T>, done: (value: T) => boolean): Promise<T> => {
	const deadline = Date.now() + POLL_TIMEOUT_MS
	while (Date.now() < deadline) {
		const value = await read()
		if (done(value)) {
			return value
		}
		await Bun.sleep(POLL_INTERVAL_MS)
	}
	throw new Error(`timed out waiting for ${description}`)
}

/** Name the procedure and status in a refusal, as the REST calls named the method and path. */
const call = async <T>(method: string, invoke: () => Promise<T>): Promise<T> => {
	try {
		return await invoke()
	} catch (error) {
		if (error instanceof RpcError) throw new Error(`${method} failed (${error.httpStatus ?? 'no status'}): ${error.message}`)
		throw error
	}
}

export interface SmokeControl {
	ensureNamespace(): Promise<void>
	ensureNotesApp(): Promise<void>
	run(runId: string): Promise<RunDto>
}

/**
 * The bearer is an IAM-issued `px_` service key because that is the only machine credential the
 * `service` gate can exchange — the provisioning key has no `credentials` row and the proxy refuses it
 * before control sees it. Redirects are not followed: a login redirect is a refusal, not a page.
 */
export function smokeControl(machineKey: string, transport: RpcFetch = fetch): SmokeControl {
	const control = createRpcClient<ControlRpcContract>({
		baseUrl: `${CONTROL_ORIGIN}/api/rpc`,
		fetch: (input, init) => {
			const headers = new Headers(init?.headers)
			headers.set('authorization', `Bearer ${machineKey}`)
			headers.set('origin', CONTROL_ORIGIN)
			return transport(input, { ...init, headers, redirect: 'manual' })
		},
	})

	/** Provisioning runs behind the control queue now, so the request only enqueues it (backlog 74). */
	const namespaceIsReady = async (): Promise<void> => {
		const namespace = await poll(
			`deployment namespace ${NAMESPACE_ID} to become ready`,
			() => call('namespaces.get', () => control.namespaces.get({ namespaceId: NAMESPACE_ID })),
			(value) => property(value, 'state') === 'ready' || property(value, 'state') === 'failed',
		)
		if (property(namespace, 'state') === 'failed') {
			throw new Error(
				`deployment namespace ${NAMESPACE_ID} failed to provision: ${String(property(namespace, 'lastErrorCode') ?? 'unknown')}: ${
					String(property(namespace, 'lastError') ?? 'no reason recorded')
				}`,
			)
		}
	}

	const ensureNamespace = async (): Promise<void> => {
		const namespaces = await call('namespaces.list', () => control.namespaces.list())
		const existing = requiredArray(namespaces, 'items').find((item) => property(item, 'id') === NAMESPACE_ID)
		if (property(existing, 'state') === 'ready') {
			return
		}
		if (existing !== undefined) {
			await call('namespaces.reconcile', () => control.namespaces.reconcile({ namespaceId: NAMESPACE_ID }))
			await namespaceIsReady()
			return
		}
		const plan = await call('namespaces.plan', () => control.namespaces.plan({ id: NAMESPACE_ID, env: 'prod', preset: 'cheap' }))
		const namespace = property(plan, 'namespace')
		if (namespace === undefined) {
			throw new Error('namespace plan is missing namespace')
		}
		await call('namespaces.create', () => control.namespaces.create(plan.namespace))
		await namespaceIsReady()
	}

	const ensureNotesApp = async (): Promise<void> => {
		const apps = await call('apps.list', () => control.apps.list())
		const sourceDescriptor = await createZeropsArtifactSourceDescriptor(notesRepositoryDescriptor())
		const manifest = compileFabrikaManifest(cheapNotesConfig, 'prod', sourceDescriptor)
		const target: ProviderEnvelopeDto = { provider: 'zerops', version: 2, payload: {} }
		const artifact: ProviderEnvelopeDto = {
			provider: 'zerops',
			version: zeropsArtifactCodec.version,
			payload: zeropsArtifactCodec.encode(manifest),
		}
		const existingApp = requiredArray(apps, 'items').find((item) => property(item, 'id') === NOTES_APP_ID)
		if (existingApp !== undefined) {
			if (
				property(existingApp, 'repoUrl') !== NOTES_REPO_URL
				|| property(existingApp, 'githubConnectionId') !== NOTES_SOURCE_CONNECTION.connectionId
			) {
				throw new Error(
					`notes is registered on another source than ${NOTES_REPO_URL} through ${NOTES_SOURCE_CONNECTION.connectionId}; run \`bun run local:reset\``,
				)
			}
			const environments = await call('apps.environments.list', () => control.apps.environments.list({ appId: NOTES_APP_ID }))
			const existing = environments.items.find((item) => item.env === NOTES_ENVIRONMENT)
			// A stored artifact from an older compile would deploy the old manifest, so it is replaced too.
			if (
				existing?.domain !== NOTES_DOMAIN || existing.publicOrigin !== NOTES_PUBLIC_ORIGIN
				|| !Bun.deepEquals(existing.artifact, artifact)
			) {
				await call('apps.environments.put', () =>
					control.apps.environments.put({
						appId: NOTES_APP_ID,
						env: NOTES_ENVIRONMENT,
						environment: {
							domain: NOTES_DOMAIN,
							publicOrigin: NOTES_PUBLIC_ORIGIN,
							triggerRef: existing?.triggerRef ?? NOTES_TRIGGER_REF,
							namespaceId: existing?.namespaceId ?? NAMESPACE_ID,
							target: existing?.target ?? target,
							artifact,
						},
					}))
			}
			return
		}
		await call('register', () =>
			control.register({
				id: NOTES_APP_ID,
				repoUrl: NOTES_REPO_URL,
				defaultBranch: LOCAL_NOTES_REPOSITORY.defaultBranch,
				// The installation must be the one the repository owner's connection holds; control binds by owner.
				githubInstallationId: NOTES_SOURCE_CONNECTION.installationId,
				env: NOTES_ENVIRONMENT,
				triggerRef: NOTES_TRIGGER_REF,
				domain: NOTES_DOMAIN,
				publicOrigin: NOTES_PUBLIC_ORIGIN,
				namespaceId: NAMESPACE_ID,
				target,
				artifact,
			}))
	}

	return {
		ensureNamespace,
		ensureNotesApp,
		run: (runId) => call('runs.get', () => control.runs.get({ runId })),
	}
}
