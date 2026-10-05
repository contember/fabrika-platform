import type { GitWorkspaceSourcePort } from '@fabrika/control-contract'
import {
	buildZeropsSourceCredentialBundleV2,
	serializeZeropsSourceCredentialBundleV2,
	sha256ZeropsSourceCredentialBundleV2,
	type SourceConnectionAdmin,
} from '@fabrika/provider-zerops'
import { ZeropsSourceMutationClient } from '@fabrika/source-zerops/mutation-client'
import { HttpGitWorkspaceSourceClient } from '@fabrika/source-zerops/workspace-client'
import { gitWorkspaceNamespaces } from '../git-workspace-config'
import type { SourceConnectionPort, SourceCredentialInput, SourceMutationPort, SourceObservationPort } from '../source-connection-port'

export function zeropsDeliverySourceClient(source: Record<string, string | undefined>): ZeropsSourceMutationClient {
	const { FABRIKA_ZEROPS_SOURCE_URL: baseUrl, FABRIKA_ZEROPS_SOURCE_RPC_KEY: rpcKey } = source
	if (baseUrl === undefined || baseUrl.trim() === '') throw new Error('FABRIKA_ZEROPS_SOURCE_URL is required by the Delivery source client')
	if (rpcKey === undefined || rpcKey.trim() === '') throw new Error('FABRIKA_ZEROPS_SOURCE_RPC_KEY is required by the Delivery source client')
	return new ZeropsSourceMutationClient({ baseUrl, rpcKey })
}

export function zeropsGitWorkspaceSourceClient(source: Record<string, string | undefined>): GitWorkspaceSourcePort | undefined {
	if (gitWorkspaceNamespaces(source.FABRIKA_CONTROL_GIT_WORKSPACE_NAMESPACES) === undefined) return undefined
	const { FABRIKA_ZEROPS_SOURCE_URL: baseUrl, FABRIKA_ZEROPS_SOURCE_RPC_KEY: rpcKey } = source
	if (!baseUrl || !rpcKey) {
		throw new Error('Git workspace Source configuration is incomplete')
	}
	return new HttpGitWorkspaceSourceClient({ baseUrl, rpcKey })
}

/** Keep provider protocol types at the process composition edge. */
export function zeropsSourceConnectionPort(
	admin: SourceConnectionAdmin,
	delivery?: SourceMutationPort & SourceObservationPort,
	gitWorkspaces?: GitWorkspaceSourcePort,
): SourceConnectionPort {
	return {
		provider: 'zerops',
		...(gitWorkspaces === undefined ? {} : { gitWorkspaces }),
		...(delivery === undefined ? {} : { mutations: delivery, observations: delivery }),
		inspect: (signal) => admin.inspect(signal),
		prepareCredential: async (input: SourceCredentialInput & { readonly capability?: 'builder-write' }) => {
			const bundle = serializeZeropsSourceCredentialBundleV2(buildZeropsSourceCredentialBundleV2({
				connectionId: input.connectionId,
				githubAppId: input.appId,
				privateKeyPem: input.privateKeyPem,
				...(input.capability === 'builder-write' ? { capability: input.capability } : {}),
			}))
			return { bundle, sha256: await sha256ZeropsSourceCredentialBundleV2(bundle) }
		},
		activate: (input) =>
			admin.activateV2({
				connectionId: input.connectionId,
				credentialBundle: input.credentialBundle,
				credentialSha256: input.credentialSha256,
				signal: input.signal,
			}),
		status: (input) => admin.statusV2({ connectionId: input.connectionId, signal: input.signal }),
		configureWebhook: (input) =>
			admin.configureWebhook({
				connectionId: input.connectionId,
				credentialSha256: input.credentialSha256,
				url: input.url,
				secret: input.secret,
				signal: input.signal,
			}),
		verifyInstallations: async (input) => {
			const response = await admin.verifyInstallations({
				connectionId: input.connectionId,
				credentialSha256: input.credentialSha256,
				scope: input.scope,
				signal: input.signal,
			})
			return response.installation
		},
	}
}
