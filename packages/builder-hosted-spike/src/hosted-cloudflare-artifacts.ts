import type { InspectDataAuthorityEnrollmentInput, VerifiedDataAuthorityEnrollment } from '@fabrika/auth-core'
import type {
	DeliveryDeploySubjectDto,
	DeliveryPublishedRevisionDto,
	DeliverySourceBindingDto,
	DeliverySourceObservationDto,
} from '../../control-contract/src/index'
import type { ConnectedRevisionReceipt } from '../../control/src/db/revision-source-enrollments'
import type { NativeRuntimeRolloutApproval } from '../../provider-cloudflare/src/runtime-rollout-native-session'
import type { HostedPreviewInput } from './hosted-lifecycle-contracts'
import type { RepositoryFile } from './templates/contracts'

export type HostedProbeEnrollmentResolver = (
	input: InspectDataAuthorityEnrollmentInput,
	signal: AbortSignal,
) => Promise<VerifiedDataAuthorityEnrollment>

export interface HostedPublishedArtifactInput {
	readonly runId: string
	readonly signal: AbortSignal
}

/** Returned only by Control's private admitted-run resolver using authenticated Source observations and file reads. */
export interface HostedPublishedDeploymentEvidence {
	readonly runId: string
	readonly connected: ConnectedRevisionReceipt
	readonly publication: DeliveryPublishedRevisionDto
	readonly subject: DeliveryDeploySubjectDto
	readonly observation: DeliverySourceObservationDto
	readonly mergedFiles: readonly RepositoryFile[]
}
export type HostedPublishedDeploymentResolver = (runId: string, signal: AbortSignal) => Promise<HostedPublishedDeploymentEvidence>

export interface HostedPublishedArtifactReceipt {
	readonly kind: 'published'
	readonly approval: NativeRuntimeRolloutApproval
	readonly source: {
		readonly runId: string
		readonly publicationId: string
		readonly revisionId: string
		readonly revisionDigest: string
		readonly commitSha: string
		readonly binding: DeliverySourceBindingDto
		readonly modelDigest: string
		readonly trustedSourceBundleSha256: string
	}
}

export type HostedCloudflareArtifactInspection =
	| { readonly state: 'ready'; readonly approval: NativeRuntimeRolloutApproval }
	| { readonly state: 'not-found' | 'pending' | 'unknown' | 'withdrawn'; readonly approval: null }

export interface HostedCloudflareArtifactCompiler {
	/** Uses the durably admitted preview operation ID as the immutable approval reference. */
	prepareApproval(input: HostedPreviewInput, connected: ConnectedRevisionReceipt): Promise<NativeRuntimeRolloutApproval>
	/** Resolves the admitted Control run privately; input carries no caller-selected commit or Source evidence. */
	preparePublishedApproval(input: HostedPublishedArtifactInput): Promise<HostedPublishedArtifactReceipt>
	/** Rejects preview custody. Control still owns live deployment authorization before consumption. */
	loadPublished(reference: string, signal: AbortSignal): Promise<HostedPublishedArtifactReceipt>
	/** Reads completed, nonwithdrawn private compiler custody; never prepares or bundles. */
	load(reference: string, signal: AbortSignal): Promise<NativeRuntimeRolloutApproval>
	/** Absence or incomplete preparation supplies no deployment approval. */
	inspect(reference: string, signal: AbortSignal): Promise<HostedCloudflareArtifactInspection>
	/** Revokes future approval reads. Runtime termination still requires the provider's stop proof. */
	withdraw(reference: string, signal: AbortSignal): Promise<void>
}
