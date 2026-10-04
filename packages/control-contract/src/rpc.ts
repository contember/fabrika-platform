import type { RpcProcedureContract } from '@fabrika/app'
import type { BuilderConnectionReceiptDto, CreateBuilderConnectionReceiptRequest, GetBuilderConnectionReceiptRequest } from './builder-connections.js'
import type {
	ApproveDeviceAuthorizationResult,
	BuilderPairingProofRequest,
	DenyDeviceAuthorizationResult,
	InspectDeviceAuthorizationResult,
	ListOwnBuilderPairingsRequest,
	ListOwnDeviceAuthorizationsResult,
	RevokeBuilderPairingRequest,
	RevokeKeyResult,
} from './builder-pairing.js'
import type {
	DecideDeliveryAutomationRequest,
	DeliveryApprovalDto,
	DeliveryDecisionDto,
	GetDeliveryDecisionRequest,
	RecordDeliveryApprovalRequest,
} from './delivery-evidence.js'
import type {
	DeliveryPolicySnapshotDto,
	GetDeliveryPolicyRequest,
	PlatformDeliveryPolicyDto,
	ProjectDeliveryPolicyDto,
	SetPlatformDeliveryPolicyRequest,
	SetProjectDeliveryPolicyRequest,
} from './delivery-policy.js'
import type {
	CreateDeliveryPublicationRequest,
	DeliveryPublicationDto,
	DeliveryPublishedRevisionDto,
	PublishDeliveryRevisionRequest,
} from './delivery-publication.js'
import type {
	CreateDeliveryPullRequestRequest,
	DeliverySourceMutationResultDto,
	DeliverySourceOperationStatusDto,
	GetDeliverySourceOperationRequest,
	MergeDeliveryPullRequestRequest,
} from './delivery-source.js'
import type {
	AdoptDeploymentNamespaceRequest,
	AppDto,
	AppEnvDto,
	AppSecretDto,
	AppVarDto,
	CreateDeploymentNamespaceRequest,
	CursorList,
	DeploymentNamespaceDetailDto,
	DeploymentNamespaceListResponse,
	GitHubSourceConnectionListInput,
	GitHubSourceConnectionListResponse,
	GitHubSourceConnectionStatusDto,
	ListResponse,
	PlanDeploymentNamespaceRequest,
	PlanDeploymentNamespaceResponse,
	PutAppEnvRequest,
	PutAppSecretRequest,
	PutAppVarRequest,
	RegisterAppRequest,
	RegisterAppResponse,
	RemoveDeploymentNamespaceResponse,
	RunDto,
	RunLogResponse,
	RunTailResponse,
	SetSecretValueRequest,
	StartGitHubSourceConnectionRequest,
	StartGitHubSourceConnectionResponse,
	TriggerDeployRequest,
	UpdateAppRequest,
} from './index.js'

type RpcProcedure<TInput, TOutput> = RpcProcedureContract<TInput, TOutput>

export interface AppIdInput {
	readonly appId: string
}

export interface AppEnvironmentInput extends AppIdInput {
	readonly env: string
}

export interface AppNamedValueInput extends AppIdInput {
	readonly name: string
	readonly env?: string | null
}

export interface CreateAppRequest extends UpdateAppRequest {
	readonly id: string
	readonly repoUrl: string
}

export interface PutAppEnvironmentInput extends AppEnvironmentInput {
	readonly environment: PutAppEnvRequest
}

export interface PutAppSecretInput extends AppIdInput {
	readonly secret: PutAppSecretRequest
}

export interface PutAppVarInput extends AppIdInput {
	readonly variable: PutAppVarRequest
}

export interface SecretValueInput extends AppNamedValueInput {
	readonly value: string
}

export interface SecretValueResponse {
	readonly ok: boolean
	readonly valueRef?: string
}

export interface OkResponse {
	readonly ok: boolean
}

export interface NamespaceIdInput {
	readonly namespaceId: string
}

export interface AdoptNamespaceInput extends NamespaceIdInput {
	readonly namespace: AdoptDeploymentNamespaceRequest
}

export interface RunListInput {
	readonly appId?: string
	readonly env?: string
	readonly before?: string
	readonly limit?: number
}

export interface RunIdInput {
	readonly runId: string
}

export interface TailRunInput extends RunIdInput {
	readonly after?: number
}

export interface GitHubSourceConnectionInput {
	readonly connectionId: string
}

/** Provider-neutral admin seam. A statically composed provider implements these GitHub operations. */
export interface GitHubSourceConnectionRpcContract {
	status: RpcProcedure<void, GitHubSourceConnectionStatusDto>
	list: RpcProcedure<GitHubSourceConnectionListInput, GitHubSourceConnectionListResponse>
	start: RpcProcedure<StartGitHubSourceConnectionRequest, StartGitHubSourceConnectionResponse>
	verifyInstallation: RpcProcedure<GitHubSourceConnectionInput, GitHubSourceConnectionStatusDto>
	repair: RpcProcedure<GitHubSourceConnectionInput, GitHubSourceConnectionStatusDto>
	reconcile: RpcProcedure<GitHubSourceConnectionInput, GitHubSourceConnectionStatusDto>
}

/** Portable Delivery control API shared by browser and machine callers. */
export interface ControlRpcContract {
	builderPairing: {
		inspect: RpcProcedure<BuilderPairingProofRequest, InspectDeviceAuthorizationResult>
		approve: RpcProcedure<BuilderPairingProofRequest, ApproveDeviceAuthorizationResult>
		deny: RpcProcedure<BuilderPairingProofRequest, DenyDeviceAuthorizationResult>
		listOwn: RpcProcedure<ListOwnBuilderPairingsRequest, ListOwnDeviceAuthorizationsResult>
		revoke: RpcProcedure<RevokeBuilderPairingRequest, RevokeKeyResult>
	}
	builderConnections: {
		createReceipt: RpcProcedure<CreateBuilderConnectionReceiptRequest, BuilderConnectionReceiptDto>
		getReceipt: RpcProcedure<GetBuilderConnectionReceiptRequest, BuilderConnectionReceiptDto>
	}
	sourceConnection: GitHubSourceConnectionRpcContract
	apps: {
		list: RpcProcedure<void, ListResponse<AppDto>>
		get: RpcProcedure<AppIdInput, AppDto>
		create: RpcProcedure<CreateAppRequest, AppDto>
		update: RpcProcedure<AppIdInput & { app: UpdateAppRequest }, AppDto>
		delete: RpcProcedure<AppIdInput, OkResponse>
		environments: {
			list: RpcProcedure<AppIdInput, ListResponse<AppEnvDto>>
			put: RpcProcedure<PutAppEnvironmentInput, AppEnvDto>
			delete: RpcProcedure<AppEnvironmentInput, OkResponse>
		}
		secrets: {
			list: RpcProcedure<AppIdInput, ListResponse<AppSecretDto>>
			put: RpcProcedure<PutAppSecretInput, AppSecretDto>
			delete: RpcProcedure<AppNamedValueInput, OkResponse>
		}
		variables: {
			list: RpcProcedure<AppIdInput, ListResponse<AppVarDto>>
			put: RpcProcedure<PutAppVarInput, AppVarDto>
			delete: RpcProcedure<AppNamedValueInput, OkResponse>
		}
	}
	vault: {
		set: RpcProcedure<SecretValueInput, SecretValueResponse>
		rotate: RpcProcedure<SecretValueInput, OkResponse>
		delete: RpcProcedure<AppNamedValueInput, OkResponse>
	}
	namespaces: {
		list: RpcProcedure<void, DeploymentNamespaceListResponse>
		get: RpcProcedure<NamespaceIdInput, DeploymentNamespaceDetailDto>
		plan: RpcProcedure<PlanDeploymentNamespaceRequest, PlanDeploymentNamespaceResponse>
		create: RpcProcedure<CreateDeploymentNamespaceRequest, DeploymentNamespaceDetailDto>
		adopt: RpcProcedure<AdoptNamespaceInput, DeploymentNamespaceDetailDto>
		reconcile: RpcProcedure<NamespaceIdInput, DeploymentNamespaceDetailDto>
		/** Free a namespace id. Refused while any app environment is registered in it (backlog 73). */
		remove: RpcProcedure<NamespaceIdInput, RemoveDeploymentNamespaceResponse>
	}
	runs: {
		list: RpcProcedure<RunListInput, CursorList<RunDto>>
		get: RpcProcedure<RunIdInput, RunDto>
		log: RpcProcedure<RunIdInput, RunLogResponse>
		tail: RpcProcedure<TailRunInput, RunTailResponse>
		cancel: RpcProcedure<RunIdInput, RunDto>
	}
	deploy: RpcProcedure<TriggerDeployRequest, RunDto>
	register: RpcProcedure<RegisterAppRequest, RegisterAppResponse>
}

/** Composition roots opt in when they implement the policy store and credential-custody effects. */
export interface DeliveryControlRpcContract extends ControlRpcContract {
	deliveryPublications: {
		create: RpcProcedure<CreateDeliveryPublicationRequest, DeliveryPublicationDto>
	}
	deliveryPolicy: {
		getPlatform: RpcProcedure<void, PlatformDeliveryPolicyDto>
		/** Platform administrators only; neither project grants nor delegation can raise the ceiling. */
		setPlatform: RpcProcedure<SetPlatformDeliveryPolicyRequest, PlatformDeliveryPolicyDto>
		getProject: RpcProcedure<GetDeliveryPolicyRequest, DeliveryPolicySnapshotDto>
		setProject: RpcProcedure<SetProjectDeliveryPolicyRequest, ProjectDeliveryPolicyDto>
	}
	deliveryAutomation: {
		decide: RpcProcedure<DecideDeliveryAutomationRequest, DeliveryDecisionDto>
		getDecision: RpcProcedure<GetDeliveryDecisionRequest, DeliveryDecisionDto>
		/** Authenticated reviewers record a decision; reviewer identity comes from IAM. */
		recordApproval: RpcProcedure<RecordDeliveryApprovalRequest, DeliveryApprovalDto>
	}
	source: {
		publishRevision: RpcProcedure<PublishDeliveryRevisionRequest, DeliveryPublishedRevisionDto>
		status: RpcProcedure<GetDeliverySourceOperationRequest, DeliverySourceOperationStatusDto>
		createPullRequest: RpcProcedure<CreateDeliveryPullRequestRequest, DeliverySourceMutationResultDto>
		mergePullRequest: RpcProcedure<MergeDeliveryPullRequestRequest, DeliverySourceMutationResultDto>
	}
}
