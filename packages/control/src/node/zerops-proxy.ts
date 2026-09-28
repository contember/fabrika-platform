import type { ProviderCodec, ProviderEnvelope } from '@fabrika/provider-contract'
import {
	ensureNamespaceProxyIam,
	type FabrikaManifest,
	parseFabrikaManifest,
	ZEROPS_ACTIVE,
	ZEROPS_TERMINAL,
	type ZeropsApi,
	zeropsArtifactCodec,
	zeropsNamespaceTargetCodec,
} from '@fabrika/provider-zerops'
import { encodeProxyManifestJson, FABRIKA_PROXY_MANIFEST_JSON, type ProxyManifest } from '@fabrika/proxy-contract'
import { type ControlRegistryRepository, isNamespaceUsable } from '../db'
import { parseProviderEnvelope } from '../run-lifecycle'

const POLL_INTERVAL_MS = 3000
const POLL_TIMEOUT_MS = 70 * 60 * 1000

type ProxyApi = Pick<ZeropsApi, 'listServiceEnv' | 'putServiceEnv' | 'triggerPipeline' | 'latestAppVersion' | 'getAppVersion'>

const decodeEnvelope = <T>(kind: string, envelope: ProviderEnvelope, codec: ProviderCodec<T>): T => {
	if (envelope.provider !== 'zerops' || envelope.version !== codec.version) {
		throw new Error(`Zerops ${kind} envelope is not supported`)
	}
	return codec.decode(envelope.payload)
}

/** Compile every public app assigned to one deployment namespace into its strict proxy manifest. */
export async function compileNamespaceProxyManifest(
	db: Pick<ControlRegistryRepository, 'listAppEnvsByNamespace'>,
	namespaceId: string,
): Promise<ProxyManifest> {
	const rows = await db.listAppEnvsByNamespace(namespaceId)
	const apps: ProxyManifest['apps'] = []
	const ids = new Set<string>()
	const hosts = new Set<string>()
	for (const row of rows) {
		if (row.provider !== 'zerops') {
			throw new Error(`deployment namespace ${namespaceId} contains an app owned by provider ${row.provider}`)
		}
		const artifact = decodeEnvelope(
			'artifact',
			parseProviderEnvelope(row.provider_artifact_json, `artifact for ${row.app_id}/${row.env}`),
			zeropsArtifactCodec,
		)
		const manifest: FabrikaManifest = parseFabrikaManifest(artifact, { appId: row.app_id, env: row.env })
		const proxy = manifest.target.proxy
		if (proxy === undefined) {
			continue
		}
		if (row.domain === null || row.domain === '') {
			throw new Error(`Zerops proxy target ${row.app_id}/${row.env} requires a public domain`)
		}
		const host = row.domain.toLowerCase()
		if (ids.has(row.app_id)) {
			throw new Error(`duplicate proxy app id \`${row.app_id}\` in deployment namespace ${namespaceId}`)
		}
		if (hosts.has(host)) {
			throw new Error(`duplicate proxy host \`${host}\` in deployment namespace ${namespaceId}`)
		}
		ids.add(row.app_id)
		hosts.add(host)
		// A Zerops public domain is always served over the project's TLS-terminating L7 balancer, so the
		// browser speaks https even though the proxy itself is reached over plain HTTP (ADR-0021).
		apps.push({ id: row.app_id, hosts: [host], upstream: proxy.upstream, gates: proxy.gates, scheme: 'https' })
	}
	return { apps }
}

export interface SyncZeropsProxyInput {
	db: Pick<ControlRegistryRepository, 'listAppEnvsByNamespace'>
	api: ProxyApi
	namespaceId: string
	proxyServiceId: string
	/** The namespace proxy has no Git integration, so its pipeline must be told what to build. */
	proxyBuildFromGit: string
	/** The public IAM origin this installation's proxies verify against. */
	iamUrl: string
	iamKey: string
	/**
	 * How far to follow the roll. `active` (the default) waits for the build to finish, which is what a
	 * deploy needs before it hands the app its traffic. `started` returns once the manifest is published and
	 * a pipeline holds an app-version — a build takes minutes and an HTTP request must not hold one open.
	 */
	wait?: 'active' | 'started'
	signal?: AbortSignal
	sleep?: (ms: number) => Promise<void>
}

/**
 * Converge every variable the namespace proxy reads, then roll the proxy so its build materializes
 * them. No project-level variable method exists on the API surface.
 *
 * The ORDER is the point. This rebuilds the proxy from git, so it is the step that can hand a
 * namespace proxy code newer than its configuration — which is exactly how the
 * `FABRIKA_IAM_URL` → `FABRIKA_IAM_ISSUER` rename took a live proxy down. Writing the identity
 * first makes the new code find what it expects; writing only the manifest, as this once did, does not.
 */
export async function syncZeropsProxy(input: SyncZeropsProxyInput): Promise<void> {
	const signal = input.signal ?? new AbortController().signal
	const manifest = await compileNamespaceProxyManifest(input.db, input.namespaceId)
	await input.api.putServiceEnv({
		serviceId: input.proxyServiceId,
		key: FABRIKA_PROXY_MANIFEST_JSON,
		value: encodeProxyManifestJson(manifest),
		signal,
	})
	await ensureNamespaceProxyIam({
		api: input.api,
		proxyServiceId: input.proxyServiceId,
		iamUrl: input.iamUrl,
		iamKey: input.iamKey,
		signal,
	})
	// WITHOUT `buildFromGit` the platform builds from the service's configured Git integration, and a
	// namespace proxy has none — the call then answers 400 `projectImportInvalidParameter`.
	const process = await input.api.triggerPipeline({
		serviceId: input.proxyServiceId,
		buildFromGit: input.proxyBuildFromGit,
		zeropsSetup: 'proxy',
		signal,
	})
	const version = process?.appVersionId === undefined
		? await input.api.latestAppVersion({ serviceId: input.proxyServiceId, signal })
		: { id: process.appVersionId }
	if (version === null || version.id === '') {
		throw new Error('Zerops proxy deploy did not expose an app-version')
	}
	if (input.wait === 'started') return
	const deadline = Date.now() + POLL_TIMEOUT_MS
	for (;;) {
		const current = await input.api.getAppVersion({ appVersionId: version.id, signal })
		if (current.status !== undefined && ZEROPS_TERMINAL.has(current.status)) {
			if (current.status === ZEROPS_ACTIVE) return
			throw new Error(`Zerops proxy deploy ${version.id} finished as ${current.status}`)
		}
		if (Date.now() > deadline) {
			throw new Error(`Zerops proxy deploy ${version.id} timed out`)
		}
		await (input.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms))))(POLL_INTERVAL_MS)
	}
}

/** The registry reads one namespace republish needs. */
export type NamespaceProxyRegistry = Pick<ControlRegistryRepository, 'listAppEnvsByNamespace' | 'getDeploymentNamespace'>

export interface SyncNamespaceProxyInput {
	db: NamespaceProxyRegistry
	api: ProxyApi
	namespaceId: string
	/** The public IAM origin this installation's proxies verify against. */
	iamUrl: string
	iamKey: string
	signal?: AbortSignal
	sleep?: (ms: number) => Promise<void>
}

/**
 * Republish one deployment namespace's proxy from the registry, addressed by namespace id alone.
 *
 * The proxy service and its build source come from the namespace's own stored target, exactly as the
 * deploy path reads them; a namespace that has not finished provisioning has neither, so it is refused
 * rather than published half-configured.
 *
 * This runs inside an HTTP request, so it waits only for the manifest to publish and the roll to START.
 * A roll that fails after that is what `namespaces.reconcile` repairs.
 */

export async function syncNamespaceProxy(input: SyncNamespaceProxyInput): Promise<void> {
	const row = await input.db.getDeploymentNamespace(input.namespaceId)
	if (row === null) {
		throw new Error(`deployment namespace \`${input.namespaceId}\` not found`)
	}
	if (row.provider !== 'zerops') {
		throw new Error(`deployment namespace \`${row.id}\` belongs to provider ${row.provider}`)
	}
	if (!isNamespaceUsable(row)) {
		throw new Error(`deployment namespace \`${row.id}\` is ${row.state}`)
	}
	const target = decodeEnvelope(
		'namespace target',
		parseProviderEnvelope(row.provider_target_json, `target for namespace ${row.id}`),
		zeropsNamespaceTargetCodec,
	)
	if (target.ready !== true) {
		throw new Error(`Zerops deployment namespace \`${row.id}\` is not ready`)
	}
	const proxyServiceId = target.proxyServiceId
	if (proxyServiceId === undefined) {
		throw new Error(`Zerops deployment namespace \`${row.id}\` has no proxy service id`)
	}
	const proxyBuildFromGit = target.proxyBuildFromGit
	if (proxyBuildFromGit === undefined) {
		throw new Error(`Zerops deployment namespace \`${row.id}\` has no proxy build source`)
	}
	await syncZeropsProxy({
		db: input.db,
		api: input.api,
		namespaceId: row.id,
		proxyServiceId,
		proxyBuildFromGit,
		iamUrl: input.iamUrl,
		iamKey: input.iamKey,
		wait: 'started',
		...(input.signal === undefined ? {} : { signal: input.signal }),
		...(input.sleep === undefined ? {} : { sleep: input.sleep }),
	})
}
