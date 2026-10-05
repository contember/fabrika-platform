import { createIam, type FetchLike, type IamDelegationRpc, type IamEnv, type IamRpc, TokenVerifier } from '@fabrika/auth'
import type { BlobStore } from '@fabrika/platform'
import type { BuilderBinding } from '../bindings'
import { HostedTrustedCompiler } from '../hosted-compiler'
import { HostedControlConnector } from '../hosted-control'
import { HostedBuilderLifecycle } from '../hosted-lifecycle'
import type { HostedPreviewPort, HostedZeropsAllocationPort } from '../hosted-lifecycle-contracts'
import type { HostedZeropsProxyArtifactBindingReader } from '../hosted-zerops-proxy-artifact-contract'
import type { SqlBuilderStore } from '../persistence/repository'
import { BUILDER_APP_ID, RUNTIME_APP_ID } from '../schema'
import type { TrustedCompilerOptions } from '../trusted-compiler'
import { createTrustedCompilerHttp } from '../trusted-compiler-http'
import { assertHostedBindings, type HostedBuilderConfiguration, hostedCompilerKeySchema } from './hosted-config'

export interface HostedBuilderCompositionOptions {
	store: SqlBuilderStore
	blobs: BlobStore
	config: HostedBuilderConfiguration
	bindings: readonly BuilderBinding[]
	iam: IamRpc
	issuer: string
	builderOrigin: string
	delegation: IamDelegationRpc
	compilerKey: string
	preview: HostedPreviewPort
	controlFetch?: FetchLike
	resolveZeropsAllocation?: TrustedCompilerOptions['resolveZeropsAllocation']
	proxyArtifactBindings?: HostedZeropsProxyArtifactBindingReader
	zeropsAllocation?: HostedZeropsAllocationPort
	compiler?: HostedTrustedCompiler
}

export function createHostedBuilderCompiler(
	options: Pick<HostedBuilderCompositionOptions, 'store' | 'blobs' | 'config' | 'resolveZeropsAllocation' | 'proxyArtifactBindings'>,
) {
	if (options.config.registrations.some(registration => registration.deployment.provider === 'zerops') && !options.resolveZeropsAllocation) {
		throw new Error('Zerops hosted compilation requires a read-only allocation receipt resolver')
	}
	return new HostedTrustedCompiler({
		store: options.store,
		blobs: options.blobs,
		organizationId: options.config.organizationId,
		registrations: options.config.registrations,
		resolveZeropsAllocation: options.resolveZeropsAllocation,
		proxyArtifactBindings: options.proxyArtifactBindings,
	})
}

export function createHostedBuilderComposition(options: HostedBuilderCompositionOptions) {
	assertHostedBindings(options.config, options.bindings, options.issuer, options.builderOrigin)
	const compiler = options.compiler ?? createHostedBuilderCompiler(options)
	const delivery = new HostedControlConnector({
		store: options.store,
		bindings: options.bindings,
		sourceApp: BUILDER_APP_ID,
		controlApp: options.config.controlApp,
		controlResource: options.config.controlResource,
		delegation: options.delegation,
		verifier: new TokenVerifier(options.iam, options.issuer, {
			kind: 'resource',
			app: options.config.controlApp,
			resource: options.config.controlResource,
		}),
		fetch: options.controlFetch,
	})
	const lifecycle = new HostedBuilderLifecycle({
		store: options.store,
		compiler,
		preview: options.preview,
		delivery,
		zeropsAllocation: options.zeropsAllocation,
	})
	const privateCompiler = createTrustedCompilerHttp({ compiler, key: hostedCompilerKeySchema.parse(options.compilerKey) })
	return { compiler, privateCompiler, lifecycle, delivery }
}

export function createHostedRuntimeAuthentication(env: IamEnv, config?: HostedBuilderConfiguration) {
	const runtimes = config?.registrations.map(registration => ({
		origin: `https://${registration.deployment.publicHost}`,
		iam: createIam(env, { appId: registration.binding.application.appId }),
	})) ?? []
	const runtimeIam = createIam(env, { appId: RUNTIME_APP_ID })
	return {
		origins: runtimes.map(runtime => runtime.origin),
		authenticate(request: Request) {
			const configured = runtimes.find(runtime => runtime.origin === new URL(request.url).origin)
			return (configured?.iam ?? runtimeIam).authenticate(request)
		},
	}
}
