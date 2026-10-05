import type { IamDelegationRefreshRpc } from '@fabrika/auth-core'
import type { HttpService } from '@fabrika/platform'
import { fail } from './api/domain'
import { CLOUDFLARE_DELIVERY_MODEL_PATHS, type CloudflareSourceBindings, createCloudflareDeliverySource } from './cloudflare-delivery-source'
import { RefreshingDeliveryActorAuthorizer } from './delivery-actor-authorizer'
import { type DeliveryCompilationManifest, READ_ONLY_DELIVERY_COMPILATION } from './delivery-compilation'
import type { Env } from './env'
import { HttpDeliverySourceCompiler } from './node/delivery-compiler'
import type { DeliverySourceCompilerPort, SourceConnectionPort } from './source-connection-port'

export interface CloudflareDeliveryBindings extends CloudflareSourceBindings {
	DELIVERY_COMPILER?: HttpService
	FABRIKA_DELIVERY_COMPILER_KEY?: string
	FABRIKA_DELIVERY_COMPILER_SEMANTICS?: string
	IAM_DELEGATION_REFRESH?: IamDelegationRefreshRpc
	FABRIKA_CONTROL_DELEGATION_REGISTRATION_ID?: string
	FABRIKA_CONTROL_DELEGATION_REFRESH_SECRET?: string
}

export function cloudflareDeliveryPorts(
	bindings: CloudflareDeliveryBindings,
	env: Env,
): Pick<Env, 'DELIVERY_SOURCE_COMPILER' | 'DELIVERY_ACTOR_AUTHORIZER' | 'DELIVERY_PUBLISHED_ARTIFACT_SOURCE'> & {
	DELIVERY_SOURCE: SourceConnectionPort
} {
	const source = createCloudflareDeliverySource(bindings)
	const { DELIVERY_COMPILER: compiler, FABRIKA_DELIVERY_COMPILER_KEY: key, FABRIKA_DELIVERY_COMPILER_SEMANTICS: semantics } = bindings
	if (semantics !== undefined && semantics !== READ_ONLY_DELIVERY_COMPILATION) throw new Error('invalid trusted compiler semantics')
	if ((compiler === undefined) !== (key === undefined)) throw new Error('private compiler binding and key must be configured together')
	let sourceCompiler: (DeliverySourceCompilerPort & DeliveryCompilationManifest) | undefined
	if (compiler !== undefined && key !== undefined) {
		const client = new HttpDeliverySourceCompiler({
			endpoint: 'https://trusted-compiler.internal/private/compile-publication',
			key,
			fetch: (input, init) => compiler.fetch(new Request(input, init)),
		})
		sourceCompiler = {
			...(semantics === undefined ? {} : { compilationSemantics: semantics }),
			compile: async input => {
				const result = await client.compile(input)
				if (
					result.modelPaths.length !== CLOUDFLARE_DELIVERY_MODEL_PATHS.length
					|| result.modelPaths.some(path => !CLOUDFLARE_DELIVERY_MODEL_PATHS.includes(path))
				) fail(409, 'trusted compiler model path contract changed')
				return result
			},
		}
	}
	const {
		FABRIKA_CONTROL_DELEGATION_REGISTRATION_ID: registrationId,
		FABRIKA_CONTROL_DELEGATION_REFRESH_SECRET: secret,
		IAM_DELEGATION_REFRESH: rpc,
	} = bindings
	if (registrationId !== undefined || secret !== undefined) {
		if (!registrationId?.trim() || secret === undefined || secret.length < 32 || rpc === undefined) {
			throw new Error('private Control delegation registration, refresh secret and named IAM binding are required together')
		}
	}
	return {
		DELIVERY_SOURCE: source,
		...(source.publishedArtifacts === undefined ? {} : { DELIVERY_PUBLISHED_ARTIFACT_SOURCE: source.publishedArtifacts }),
		...(sourceCompiler === undefined ? {} : { DELIVERY_SOURCE_COMPILER: sourceCompiler }),
		...(registrationId === undefined || secret === undefined || rpc === undefined ? {} : {
			DELIVERY_ACTOR_AUTHORIZER: new RefreshingDeliveryActorAuthorizer({ env, rpc, caller: { registrationId, secret } }),
		}),
	}
}
