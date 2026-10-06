// ── Why these variables are named `FABRIKA_ZEROPS_*` ───────────────────────────────────────────────
//
// They used to be `ZEROPS_*`, which reads better and is unusable. Zerops RESERVES that prefix for its
// own generated variables and refuses to store any custom one:
//
//   400 userDataZeropsPrefixForbidden
//   Custom env variables with 'ZEROPS_' prefix are forbidden.
//
// So the control plane could not be configured on the one platform whose name those variables carried —
// the env API rejects the write, and there is no other channel for a per-installation secret (ADR-0004
// forbids project-level env, and a committed `zerops.yaml` must not carry values). Verified live.
//
// `FABRIKA_ZEROPS_*` is the only name these carry (ADR-0018, ADR-0024). The Cloudflare composition and
// the local stack read the same code and are not subject to the platform's reservation, so one name
// works everywhere.

import { deploy } from '@fabrika/engine'
import type { JobQueue } from '@fabrika/platform'
import type { ControlProvider, ProviderNamespaceMutationInput } from '@fabrika/provider-contract'
import {
	createZeropsApi,
	createZeropsControlProvider,
	createZeropsSourceConnectionAdmin,
	decodeZeropsNamespaceProxySource,
	type SourceConnectionAdmin,
	SourceConnectionAdminError,
	type SourceConnectionZeropsApi,
	type ZeropsControlProviderOptions,
	type ZeropsNamespaceProxySource,
	zeropsNamespaceTargetCodec,
	type ZeropsSourceClient,
	type ZeropsSourceCredentialManager,
	type ZeropsSourceCredentialManagerV2,
} from '@fabrika/provider-zerops'
import { encodeProxyManifestJson, parseProxyManifestJson } from '@fabrika/proxy-contract'
import type { NamespaceProxyChanged } from '../api/namespaces'
import { NamespaceEffectRepository } from '../db/namespace-effects'
import type { Env } from '../env'
import type { ControlJobMessage } from '../run-lifecycle'
import type { DeployLockGate } from '../run-ownership'
import { deployLock, repositories } from '../services'
import { uuidv7 } from '../uuid'
import { HttpZeropsSourceClient } from './source-client'
import { compileNamespaceProxyManifest, type NamespaceProxyRegistry, syncNamespaceProxy, syncZeropsProxy } from './zerops-proxy'
import { createZeropsProxyHeadCustody, type ZeropsNamespaceProxyWriter } from './zerops-runtime-selection'

const required = (source: Record<string, string | undefined>, name: string): string => {
	const value = source[name]
	if (value === undefined || value.trim() === '') {
		throw new Error(`${name} is required by the Zerops provider`)
	}
	return value
}

export interface ZeropsNamespaceProcessConfig {
	readonly clientId: string
	readonly proxySource: ZeropsNamespaceProxySource
	readonly iamUrl: string
	readonly iamKey: string
}

/** Read the installation-specific namespace inputs without hiding any behind provider defaults. */
export const zeropsNamespaceProcessConfig = (
	source: Record<string, string | undefined>,
): ZeropsNamespaceProcessConfig => ({
	clientId: required(source, 'FABRIKA_ZEROPS_CLIENT_ID'),
	proxySource: readProxySource(required(source, 'FABRIKA_ZEROPS_PROXY_SOURCE_JSON')),
	iamUrl: required(source, 'FABRIKA_ZEROPS_PROXY_IAM_URL'),
	iamKey: required(source, 'FABRIKA_ZEROPS_PROXY_IAM_KEY'),
})

function readProxySource(raw: string): ZeropsNamespaceProxySource {
	try {
		const value: unknown = JSON.parse(raw)
		return decodeZeropsNamespaceProxySource(value)
	} catch {
		throw new Error(
			'FABRIKA_ZEROPS_PROXY_SOURCE_JSON must contain a valid immutable proxy source; upgrade the installation configuration before starting Control',
		)
	}
}

/** Construct and validate the one source transport shared by Zerops provider and onboarding. */
export function zeropsSourceClient(source: Record<string, string | undefined>): HttpZeropsSourceClient {
	return new HttpZeropsSourceClient({
		origin: required(source, 'FABRIKA_ZEROPS_SOURCE_URL'),
		rpcKey: required(source, 'FABRIKA_ZEROPS_SOURCE_RPC_KEY'),
	})
}

/** Compose the privileged installation connection seam without exposing it to provider-neutral core. */
export function zeropsSourceConnectionAdmin(
	source: Record<string, string | undefined>,
	sourceClient: ZeropsSourceCredentialManager & ZeropsSourceCredentialManagerV2 = zeropsSourceClient(source),
	api: SourceConnectionZeropsApi = createZeropsApi({
		token: required(source, 'FABRIKA_ZEROPS_ACCESS_TOKEN'),
		...((): { baseUrl?: string } => {
			const baseUrl = source['FABRIKA_ZEROPS_API_BASE_URL']
			return baseUrl === undefined ? {} : { baseUrl }
		})(),
	}),
): SourceConnectionAdmin {
	const projectId = source['FABRIKA_ZEROPS_PROJECT_ID']?.trim()
	if (projectId === undefined || projectId === '') {
		return {
			inspect: () => Promise.resolve({ state: 'unavailable' }),
			activateV2: () => Promise.reject(new SourceConnectionAdminError('invalid_configuration')),
			statusV2: () => Promise.resolve({ state: 'unavailable' }),
			configureWebhook: () => Promise.reject(new SourceConnectionAdminError('invalid_configuration')),
			verifyInstallations: () => Promise.reject(new SourceConnectionAdminError('invalid_configuration')),
		}
	}
	return createZeropsSourceConnectionAdmin({
		api,
		source: sourceClient,
		projectId,
	})
}

/** The one Zerops API client shape both the provider and the namespace proxy sync are built from. */
export const zeropsControlApi = (source: Record<string, string | undefined>) =>
	createZeropsApi({
		token: required(source, 'FABRIKA_ZEROPS_ACCESS_TOKEN'),
		...((): { baseUrl?: string } => {
			const baseUrl = source['FABRIKA_ZEROPS_API_BASE_URL']
			return baseUrl === undefined ? {} : { baseUrl }
		})(),
	})

/**
 * The control-side republish of a namespace's proxy manifest, for the registry changes no deploy
 * follows — a deleted app, a deleted environment, a moved or renamed host (ADR-0022: the manifest is
 * the live authorization state). Built lazily so a misconfigured value still fails at the same boot
 * check `zeropsControlProvider` performs.
 */
export function zeropsNamespaceProxySync(
	source: Record<string, string | undefined>,
	db: NamespaceProxyRegistry,
	lock: DeployLockGate,
	queue: JobQueue<ControlJobMessage>,
	sourceClient: ZeropsSourceClient = zeropsSourceClient(source),
	effects: NamespaceEffectRepository,
	writer?: ZeropsNamespaceProxyWriter,
): NamespaceProxyChanged {
	return async (namespaceId) => {
		const namespaces = zeropsNamespaceProcessConfig(source)
		await syncNamespaceProxy({
			db,
			effects,
			...(writer === undefined ? {} : { writer }),
			iamUrl: namespaces.iamUrl,
			iamKey: namespaces.iamKey,
			lock,
			queue,
			source: sourceClient,
			api: zeropsControlApi(source),
			namespaceId,
		})
	}
}

/** Compose the only provider available in the process installation. */
export function zeropsControlProvider(
	env: Env,
	source: Record<string, string | undefined>,
	sourceClient: ZeropsSourceClient = zeropsSourceClient(source),
	proxyWriter?: ZeropsNamespaceProxyWriter,
	runtimePlacement?: ZeropsControlProviderOptions['runtimePlacement'],
): ControlProvider {
	const namespaces = zeropsNamespaceProcessConfig(source)
	const provider = createZeropsControlProvider({
		accessToken: required(source, 'FABRIKA_ZEROPS_ACCESS_TOKEN'),
		source: sourceClient,
		...((): { apiBaseUrl?: string } => {
			const apiBaseUrl = source['FABRIKA_ZEROPS_API_BASE_URL']
			return apiBaseUrl === undefined ? {} : { apiBaseUrl }
		})(),
		...(env.FABRIKA_IAM_ISSUER === undefined ? {} : { propustkaUrl: env.FABRIKA_IAM_ISSUER }),
		...(env.FABRIKA_IAM_PROVISIONING_KEY === undefined
			? {}
			: { adminKey: env.FABRIKA_IAM_PROVISIONING_KEY }),
		...(runtimePlacement === undefined ? {} : { runtimePlacement }),
		namespaces: {
			...namespaces,
			proxyManifest: async namespaceId => encodeProxyManifestJson(await compileNamespaceProxyManifest(repositories(env).registry, namespaceId)),
		},
		execute: async (provider, run) => {
			const result = await deploy(provider, run)
			return { state: result.status === 'succeeded' ? 'succeeded' : 'failed' }
		},
		beforeDeploy: async (input) => {
			await syncZeropsProxy({
				db: repositories(env).registry,
				effects: new NamespaceEffectRepository(env.DB),
				...(proxyWriter === undefined ? {} : { writer: proxyWriter }),
				lock: deployLock(env),
				source: sourceClient,
				api: input.api,
				namespaceId: input.namespaceId,
				proxySource: input.target.proxySource,
				iamUrl: namespaces.iamUrl,
				iamKey: namespaces.iamKey,
				signal: input.signal,
			})
		},
	})
	const capabilities = provider.namespaces
	if (capabilities === undefined) return provider
	const custody = createZeropsProxyHeadCustody(env.DB)
	const effects = new NamespaceEffectRepository(env.DB)
	const assertUnmanaged = async (input: ProviderNamespaceMutationInput): Promise<void> => {
		const namespace = capabilities.normalize(input.namespace)
		const target = zeropsNamespaceTargetCodec.decode(namespace.target.payload)
		await custody.assertUnmanagedNamespace({
			namespaceId: namespace.id,
			...(target.projectId === undefined ? {} : { projectId: target.projectId }),
			...(target.proxyServiceId === undefined ? {} : { proxyServiceId: target.proxyServiceId }),
		}, input.signal)
	}
	const mutate = async (input: ProviderNamespaceMutationInput, mutation: 'provision' | 'reconcile') => {
		const invocation = input.invocation
		if (invocation === undefined || invocation.namespaceId !== input.namespace.id) throw new Error('Namespace mutation has no invocation fence')
		const ownership = await effects.read(input.namespace.id)
		if (ownership?.writer === 'runtime') {
			if (mutation !== 'reconcile' || proxyWriter === undefined) throw new Error('Retained runtime custody requires its configured recovery writer')
			const observed = await proxyWriter.inspectNamespace(input.namespace.id, input.signal, invocation)
			if (observed !== null && observed.state !== 'selected') throw new Error('Runtime proxy operation remains unresolved')
			const target = zeropsNamespaceTargetCodec.decode(input.namespace.target.payload)
			if (target.proxyServiceId === undefined) throw new Error('Runtime namespace has no proxy service')
			const head = await custody.approvedHead(input.namespace.id, target.proxyServiceId, input.signal)
			const live = head === null ? null : parseProxyManifestJson(head.manifestJson)
			if (head === null || live === null) throw new Error('Runtime namespace has no approved manifest')
			const desired = await compileNamespaceProxyManifest(repositories(env).registry, input.namespace.id, live)
			if (encodeProxyManifestJson(desired) === head.manifestJson) return input.namespace
			const receipt = await proxyWriter.syncNamespace(
				{ namespaceId: input.namespace.id, wait: 'active' },
				live => compileNamespaceProxyManifest(repositories(env).registry, input.namespace.id, live),
				input.signal,
				invocation,
			)
			if (receipt.state !== 'selected') throw new Error('Runtime proxy operation remains unresolved')
			return input.namespace
		}
		await assertUnmanaged(input)
		const resources = (namespace: typeof input.namespace) => {
			const target = zeropsNamespaceTargetCodec.decode(namespace.target.payload)
			return [
				{ provider: 'zerops', kind: 'namespace-marker', id: namespace.id },
				...(target.projectId === undefined ? [] : [{ provider: 'zerops', kind: 'project', id: target.projectId }]),
				...(target.proxyServiceId === undefined ? [] : [{ provider: 'zerops', kind: 'proxy', id: target.proxyServiceId }]),
			]
		}
		const operationId = await effects.begin({
			invocation,
			writer: 'ordinary',
			operationId: uuidv7(),
			resume: true,
			resources: resources(input.namespace),
		})
		const result = await capabilities[mutation]({
			...input,
			events: {
				checkpoint: async namespace => {
					await effects.begin({ invocation, writer: 'ordinary', operationId, resources: resources(namespace) })
					await input.events.checkpoint(namespace)
				},
			},
		})
		await effects.begin({ invocation, writer: 'ordinary', operationId, resources: resources(result) })
		await input.events.checkpoint(result)
		const target = zeropsNamespaceTargetCodec.decode(result.target.payload)
		if (!target.ready || target.proxyBuild !== undefined || target.pendingImportServices !== undefined) {
			throw new Error('Namespace effects remain unresolved')
		}
		await effects.finish(invocation, operationId)
		return result
	}
	return {
		...provider,
		namespaces: {
			...capabilities,
			async provision(input) {
				return mutate(input, 'provision')
			},
			async reconcile(input) {
				return mutate(input, 'reconcile')
			},
		},
	}
}
