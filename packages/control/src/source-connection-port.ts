import type {
	CreateDeliveryPullRequestRequest,
	DeliveryDecisionDto,
	DeliveryDelegatedActorDto,
	DeliveryModelFileChangeDto,
	DeliveryPublicationIntentDto,
	DeliveryPublishedRevisionDto,
	DeliveryRegistrationIdentityDto,
	DeliverySourceBindingDto,
	DeliverySourceFileDto,
	DeliverySourceMutationResultDto,
	DeliverySourceObservationDto,
	DeliverySourceOperationIdentityDto,
	DeliverySourceOperationStatusDto,
	DeliveryTrustedSourceBundleDto,
	GitWorkspaceSourcePort,
	MergeDeliveryPullRequestRequest,
	PublishDeliveryRevisionRequest,
} from '@fabrika/control-contract'

/** Provider-neutral privileged source administration used by authenticated setup and recovery. */
export interface SourceConnectionPort {
	readonly provider: string
	inspect(signal: AbortSignal): Promise<SourceConnectionInspection>
	prepareCredential(input: SourceCredentialInput): Promise<PreparedSourceCredential>
	activate(input: SourceCredentialActivationInput): Promise<SourceCredentialActivation>
	status(input: SourceConnectionBindingInput): Promise<SourceConnectionRuntimeStatus>
	configureWebhook(input: SourceWebhookConfigurationInput): Promise<SourceWebhookConfiguration>
	verifyInstallations(input: SourceInstallationVerificationInput): Promise<SourceInstallationVerification>
	/** Optional private effects. Existing deploy/archive token issuance remains contents:read only. */
	readonly mutations?: SourceMutationPort
	readonly observations?: SourceObservationPort
	readonly gitWorkspaces?: GitWorkspaceSourcePort
}

export interface SourceObservationPort {
	observe(input: {
		readonly sourceBinding: DeliverySourceBindingDto
		readonly registration: DeliveryRegistrationIdentityDto
		readonly pullRequestNumber?: number
		readonly signal: AbortSignal
	}): Promise<DeliverySourceObservationDto>
}

/** The trusted resolver verifies the full immutable plan/files revision identity before authorization. */
export interface DeliverySourceCompilerPort {
	compile(input: {
		readonly sourceBindingId: string
		readonly source: DeliverySourceBindingDto
		readonly registration: DeliveryRegistrationIdentityDto
		readonly revisionId: string
		readonly revisionDigest: string
		readonly modelFiles: readonly DeliveryModelFileChangeDto[]
		readonly signal: AbortSignal
	}): Promise<{
		readonly modelPaths: readonly string[]
		readonly compiledFiles: readonly DeliverySourceFileDto[]
	}>
}

/** Installation credentials stay with the source service/provider; no write token crosses this port. */
export interface SourceMutationPort {
	publishRevision(input: SourcePublishRevisionInput): Promise<DeliveryPublishedRevisionDto>
	createPullRequest(input: SourcePullRequestMutationInput): Promise<DeliverySourceMutationResultDto>
	mergePullRequest(input: SourceMergeMutationInput): Promise<DeliverySourceMutationResultDto>
	/** Reconcile the original durable operation after response loss; never blindly repeat an indeterminate effect. */
	status(input: SourceOperationStatusInput): Promise<DeliverySourceOperationStatusDto>
}

export interface SourceMutationAuthorizationInput {
	/** Control loads provider-specific coordinates from the authorized registered source. */
	readonly sourceBinding: DeliverySourceBindingDto
	/** Trusted Control evidence, revalidated against observed commits and current policy before the effect. */
	readonly decision: DeliveryDecisionDto
	readonly signal: AbortSignal
}

/** operationId is durably bound to request + decision actor; retries never duplicate or retarget the effect. */
export interface SourcePullRequestMutationInput extends SourceMutationAuthorizationInput, CreateDeliveryPullRequestRequest {}

export interface SourceMergeMutationInput extends SourceMutationAuthorizationInput, MergeDeliveryPullRequestRequest {}

export interface SourcePublishRevisionInput extends SourceMutationAuthorizationInput, PublishDeliveryRevisionRequest {
	readonly intent: DeliveryPublicationIntentDto
	/** Control-owned compiler output; custody verifies its binding, digest and model allowlist. */
	readonly trustedSourceBundle: DeliveryTrustedSourceBundleDto
}

export interface SourceOperationStatusInput {
	readonly operation: DeliverySourceOperationIdentityDto
	/** Verified IAM actor; must match the original operation attribution. */
	readonly actor: DeliveryDelegatedActorDto
	readonly signal: AbortSignal
}

export type SourceConnectionInspection =
	| { readonly state: 'unavailable' }
	| { readonly state: 'anonymous' }

export interface SourceCredentialInput {
	readonly connectionId: string
	readonly appId: string
	readonly privateKeyPem: string
}

export interface PreparedSourceCredential {
	readonly bundle: string
	readonly sha256: string
}

export interface SourceConnectionBindingInput {
	readonly connectionId: string
	readonly signal: AbortSignal
}

export interface SourceCredentialActivationInput extends SourceConnectionBindingInput {
	readonly credentialBundle: string
	readonly credentialSha256: string
}

export interface SourceGitHubAppIdentity {
	readonly id: number
	readonly slug: string
	readonly htmlUrl: string
	readonly public: boolean
	readonly owner: { readonly login: string; readonly type: 'Organization' }
	readonly permissions: { readonly contents: 'read' | 'write'; readonly pull_requests?: 'read' | 'write' }
	readonly events: readonly string[]
}

export interface SourceCredentialActivation {
	readonly connectionId: string
	readonly credentialSha256: string
	readonly githubApp: SourceGitHubAppIdentity
}

export type SourceConnectionRuntimeStatus =
	| SourceConnectionInspection
	| { readonly state: 'activation-required'; readonly credentialSha256: string }
	| { readonly state: 'active'; readonly credentialSha256: string; readonly githubApp: SourceGitHubAppIdentity }

export interface SourceWebhookConfigurationInput extends SourceConnectionBindingInput {
	readonly credentialSha256: string
	readonly url: string
	readonly secret: string
}

export interface SourceWebhookConfiguration {
	readonly connectionId: string
	readonly credentialSha256: string
	readonly webhook: { readonly url: string; readonly contentType: 'json'; readonly insecureSsl: '0' }
}

export type SourceInstallationScope =
	| { readonly kind: 'organization'; readonly organization: string }
	| { readonly kind: 'repositories'; readonly repositories: readonly { readonly owner: string; readonly name: string }[] }

export interface SourceInstallationVerificationInput extends SourceConnectionBindingInput {
	readonly credentialSha256: string
	readonly scope: SourceInstallationScope
}

export type SourceInstallationVerification =
	| { readonly status: 'missing' }
	| {
		readonly status: 'installed'
		readonly installationId: number
		readonly accountLogin: string
		readonly repositorySelection: 'all' | 'selected'
	}

export function unavailableSourceConnection(provider: string): SourceConnectionPort {
	return {
		provider,
		inspect: () => Promise.resolve({ state: 'unavailable' }),
		prepareCredential: () => Promise.reject(new Error('source connection is unavailable')),
		activate: () => Promise.reject(new Error('source connection is unavailable')),
		status: () => Promise.resolve({ state: 'unavailable' }),
		configureWebhook: () => Promise.reject(new Error('source connection is unavailable')),
		verifyInstallations: () => Promise.reject(new Error('source connection is unavailable')),
	}
}
