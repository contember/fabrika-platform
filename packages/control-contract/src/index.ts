import type { JsonValue, ProviderEnvelope } from '@fabrika/provider-contract'
import { deliveryObject, deliveryOrganization, deliveryString } from './delivery-policy.js'

export * from './builder-bootstrap.js'
export * from './builder-connections.js'
export * from './builder-pairing.js'
export type {
	AssertDeliveryDecisionInput,
	DecideDeliveryAutomationRequest,
	DeliveryApprovalDto,
	DeliveryAutomationSubjectDto,
	DeliveryCheckEvidenceDto,
	DeliveryCloudflareSourceBindingDto,
	DeliveryDecisionDto,
	DeliveryDecisionReason,
	DeliveryDelegatedActorDto,
	DeliveryDeploySubjectDto,
	DeliveryMergeSubjectDto,
	DeliveryPublicationIdentityDto,
	DeliveryPublicationSubjectDto,
	DeliveryPullRequestEvidenceDto,
	DeliveryPullRequestSubjectDto,
	DeliveryRegistrationIdentityDto,
	DeliveryRequiredCheckDto,
	DeliveryRevisionDto,
	DeliverySourceBindingDto,
	DeliveryZeropsSourceBindingDto,
	EvaluateDeliveryAutomationInput,
	GetDeliveryDecisionRequest,
	RecordDeliveryApprovalRequest,
} from './delivery-evidence.js'
export {
	assertDeliveryDecision,
	evaluateDeliveryAutomation,
	parseDecideDeliveryAutomationRequest,
	parseDeliveryApproval,
	parseDeliveryAutomationSubject,
	parseDeliveryCheckEvidence,
	parseDeliveryChecks,
	parseDeliveryDecision,
	parseDeliveryDelegatedActor,
	parseDeliveryPublicationIdentity,
	parseDeliveryPullRequestEvidence,
	parseDeliveryRegistrationIdentity,
	parseDeliveryRequiredCheck,
	parseDeliveryRequiredChecks,
	parseDeliveryRevision,
	parseDeliverySourceBinding,
	parseGetDeliveryDecisionRequest,
	parseRecordDeliveryApprovalRequest,
	sameDeliverySubject,
} from './delivery-evidence.js'
export type {
	DeliveryAutomationRuleDto,
	DeliveryAutomationRulesDto,
	DeliveryPolicyRevisionDto,
	DeliveryPolicySnapshotDto,
	EffectiveDeliveryPolicyDto,
	GetDeliveryPolicyRequest,
	PlatformDeliveryPolicyDto,
	ProjectDeliveryPolicyDto,
	SetPlatformDeliveryPolicyRequest,
	SetProjectDeliveryPolicyRequest,
} from './delivery-policy.js'
export {
	assertProjectDeliveryRestrictions,
	defaultDeliveryAutomationRules,
	parseDeliveryAutomationRules,
	parseDeliveryPolicyRevision,
	parseGetDeliveryPolicyRequest,
	parsePlatformDeliveryPolicy,
	parseProjectDeliveryPolicy,
	parseSetPlatformDeliveryPolicyRequest,
	parseSetProjectDeliveryPolicyRequest,
	resolveDeliveryPolicy,
} from './delivery-policy.js'
export * from './delivery-publication.js'
export * from './delivery-source.js'
export * from './delivery-trigger.js'
export * from './git-workspace.js'

export type { JsonValue }

/** A plain list response. */
export interface ListResponse<T> {
	items: T[]
}

/** A keyset-paginated list. */
export interface CursorList<T> {
	items: T[]
	nextCursor: string | null
}

export type ProviderEnvelopeDto = ProviderEnvelope

export interface GitHubSourceRepositoryDto {
	readonly owner: string
	readonly name: string
}

export interface GitHubSourceConnectionAppDto {
	readonly id: number
	readonly slug: string
	readonly htmlUrl: string
	readonly public: boolean
	readonly owner: {
		readonly login: string
		readonly type: 'Organization'
	}
	readonly permissions: {
		readonly contents: 'read' | 'write'
		readonly pull_requests?: 'read' | 'write'
	}
	readonly events: readonly ['push']
}

export interface GitHubSourceConnectionInstallationDto {
	readonly id: number
	readonly accountLogin: string
	readonly repositorySelection: 'all' | 'selected'
	readonly verifiedRepositories: readonly GitHubSourceRepositoryDto[]
}

interface GitHubSourceConnectionBaseDto {
	readonly provider: string
	readonly kind: 'github-app'
}

export interface GitHubSourceConnectionAnonymousDto extends GitHubSourceConnectionBaseDto {
	readonly state: 'anonymous'
}

export interface GitHubSourceConnectionUnavailableDto extends GitHubSourceConnectionBaseDto {
	readonly state: 'unavailable'
}

export interface GitHubSourceConnectionSetupPendingDto extends GitHubSourceConnectionBaseDto {
	readonly state: 'setup-pending'
	readonly connectionId: string
	readonly phase: 'starting' | 'awaiting-manifest-callback' | 'persisting' | 'activating'
	/** Present only while the same-origin manifest handoff can be resumed. */
	readonly continuePath?: string
}

export interface GitHubSourceConnectionInstallationRequiredDto extends GitHubSourceConnectionBaseDto {
	readonly state: 'installation-required'
	readonly connectionId: string
	readonly app: GitHubSourceConnectionAppDto
	readonly installationUrl: string
}

export interface GitHubSourceConnectionConnectedDto extends GitHubSourceConnectionBaseDto {
	readonly state: 'connected'
	readonly connectionId: string
	readonly app: GitHubSourceConnectionAppDto
	readonly installation: GitHubSourceConnectionInstallationDto
}

export type GitHubSourceConnectionWorkflowDto = Exclude<GitHubSourceConnectionStatusDto, GitHubSourceConnectionConnectedDto>

export * from './source-connection-list.js'

export interface GitHubSourceConnectionListInput {
	readonly cursor?: string
	readonly limit?: number
}

export interface GitHubSourceConnectionListResponse {
	readonly items: readonly GitHubSourceConnectionConnectedDto[]
	readonly nextCursor: string | null
	/** The one global non-connected workflow state, when present. */
	readonly workflow: GitHubSourceConnectionWorkflowDto | null
}

export interface GitHubSourceConnectionRepairRequiredDto extends GitHubSourceConnectionBaseDto {
	readonly state: 'repair-required'
	readonly connectionId: string
	readonly reason: 'interrupted-setup' | 'credential-activation' | 'installation-verification'
	readonly app?: GitHubSourceConnectionAppDto
}

/** Browser-safe setup state. It never carries a private key, webhook secret, token, or source RPC key. */
export type GitHubSourceConnectionStatusDto =
	| GitHubSourceConnectionAnonymousDto
	| GitHubSourceConnectionUnavailableDto
	| GitHubSourceConnectionSetupPendingDto
	| GitHubSourceConnectionInstallationRequiredDto
	| GitHubSourceConnectionConnectedDto
	| GitHubSourceConnectionRepairRequiredDto

export interface StartGitHubSourceConnectionRequest {
	readonly organization: string
	readonly appName: string
	readonly visibility: 'private' | 'public'
	readonly repositories: readonly GitHubSourceRepositoryDto[]
	readonly capability?: 'source-read' | 'builder-write'
}

export function parseStartGitHubSourceConnectionRequest(value: unknown): StartGitHubSourceConnectionRequest {
	const data = deliveryObject(value, ['organization', 'appName', 'visibility', 'repositories', 'capability'])
	const organization = deliveryOrganization(data, 'organization')
	const visibility: unknown = Reflect.get(data, 'visibility')
	if (visibility !== 'private' && visibility !== 'public') throw new Error('invalid source connection visibility')
	const requestedCapability: unknown = Reflect.get(data, 'capability')
	const capability = requestedCapability === undefined ? 'source-read' : requestedCapability
	if (capability !== 'source-read' && capability !== 'builder-write') throw new Error('invalid source connection capability')
	const entries: unknown = Reflect.get(data, 'repositories')
	if (!Array.isArray(entries) || entries.length > 100) throw new Error('invalid source connection repositories')
	const repositories = entries.map((entry: unknown): GitHubSourceRepositoryDto => {
		const repository = deliveryObject(entry, ['owner', 'name'])
		const owner = deliveryOrganization(repository, 'owner')
		const name = deliveryString(repository, 'name', 100).toLowerCase()
		if (owner !== organization || !/^[a-z0-9._-]+$/.test(name) || name === '.' || name === '..') throw new Error('invalid source connection repository')
		return { owner, name }
	}).sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0)
	const uniqueRepositories = new Map(repositories.map((repository) => [repository.name, repository]))
	return { organization, appName: deliveryString(data, 'appName', 100), visibility, repositories: [...uniqueRepositories.values()], capability }
}

export interface StartGitHubSourceConnectionResponse {
	readonly connectionId: string
	/** Same-origin path that starts the GitHub manifest handoff. */
	readonly continuePath: string
}

/** One redacted line of deploy output exposed by the control API. */
export interface RunLogLine {
	readonly ts: number
	readonly stream: 'stdout' | 'stderr' | 'meta'
	readonly text: string
}

/** Backward-compatible short name for browser consumers. */
export type LogLine = RunLogLine

export interface SetSecretValueRequest {
	value: string
	env?: string | null
}

export interface AppDto {
	id: string
	repoUrl: string
	defaultBranch: string
	workerDir: string | null
	buildCmd: string | null
	configPath: string | null
	githubConnectionId?: string | null
	githubInstallationId: number | null
	createdAt: number
}

export interface AppOptionalFields {
	defaultBranch?: string
	workerDir?: string | null
	buildCmd?: string | null
	configPath?: string | null
	githubInstallationId?: number | null
	resolveInstallationId?: boolean
}

export interface UpdateAppRequest extends AppOptionalFields {
	repoUrl?: string
}

export interface AppEnvDto {
	appId: string
	env: string
	domain: string | null
	publicOrigin: string | null
	triggerRef: string | null
	namespaceId: string | null
	provider: string
	target: ProviderEnvelopeDto
	artifact: ProviderEnvelopeDto
	createdAt: number
}

export interface PutAppEnvRequest {
	domain?: string | null
	publicOrigin?: string | null
	triggerRef?: string | null
	namespaceId?: string | null
	target: ProviderEnvelopeDto
	artifact: ProviderEnvelopeDto
}

export interface CloudflareTargetEnvelope extends ProviderEnvelopeDto {
	provider: 'cloudflare'
	version: 1
	payload: {
		stateNamespace?: string
	}
}

export interface CloudflareArtifactEnvelope extends ProviderEnvelopeDto {
	provider: 'cloudflare'
	version: 1
	payload: {
		configPath: string
	}
}

export type DeploymentNamespaceState = 'pending' | 'provisioning' | 'ready' | 'failed'

export interface DeploymentNamespaceDto {
	id: string
	env: string
	provider: string
	exclusiveAppId: string | null
	target: ProviderEnvelopeDto
	state: DeploymentNamespaceState
	/**
	 * The last lifecycle failure, redacted and bounded, with its class in `lastErrorCode`: a stable
	 * identifier — a provider error code such as `insufficientPermissions`, or `internal` when the cause
	 * was not a typed provider failure — so a console can tell two failures apart without matching prose.
	 * A row written before the codes existed carries a message and no code.
	 */
	lastError: string | null
	lastErrorCode: string | null
	createdAt: number
}

export interface DeploymentNamespaceDetailDto extends DeploymentNamespaceDto {
	presentation: DeploymentNamespacePresentationDto | null
	/**
	 * The public hosts this namespace serves, with the environment that already claimed each one. Absent
	 * where the provider names none — a placement whose domains are bound out of band, or one whose entry
	 * point is not published yet.
	 */
	readonly hosts?: readonly DeploymentNamespaceHostDto[]
}

/** One host a namespace serves, and the application environment whose domain already takes it. */
export interface DeploymentNamespaceHostDto {
	readonly host: string
	readonly port: number
	readonly takenBy?: {
		readonly appId: string
		readonly environment: string
	}
}

export interface CreateDeploymentNamespaceRequest {
	id: string
	env: string
	exclusiveAppId?: string | null
	target: ProviderEnvelopeDto
}

export interface AdoptDeploymentNamespaceRequest {
	env: string
	exclusiveAppId?: string | null
	target: ProviderEnvelopeDto
}

export interface DeploymentNamespaceFactDto {
	readonly label: string
	readonly value: string
	/** Set when the value names a LIVE provider resource that outlives the namespace row (see removal). */
	readonly resource?: boolean
}

export interface DeploymentNamespacePresentationDto {
	readonly preset: string
	readonly title: string
	readonly facts: readonly DeploymentNamespaceFactDto[]
	readonly instructions: readonly string[]
}

export interface DeploymentNamespacePresetDto {
	readonly id: string
	readonly label: string
	readonly description: string
	readonly requiresExclusiveApp: boolean
}

export interface DeploymentNamespaceOperatorDto {
	readonly presets: readonly DeploymentNamespacePresetDto[]
}

export interface DeploymentNamespaceListResponse {
	items: DeploymentNamespaceDto[]
	operator: DeploymentNamespaceOperatorDto | null
}

/**
 * What removal leaves behind. Fabrika deletes no provider resource: it holds OWNER on the projects it
 * creates ([ADR-0034](../../../docs/decisions/0034-the-control-plane-creates-the-projects-it-owns.md)),
 * so deleting one is a destructive act on live state that stays with the operator. The removed row is
 * returned whole — its provider target and presentation name what is now unowned.
 */
export interface RemoveDeploymentNamespaceResponse {
	readonly removed: DeploymentNamespaceDetailDto
}

export interface PlanDeploymentNamespaceRequest {
	id: string
	env: string
	preset: string
	exclusiveAppId?: string
	options?: JsonValue
}

export interface PlannedDeploymentNamespaceDto {
	readonly id: string
	readonly env: string
	readonly exclusiveAppId?: string
	readonly target: ProviderEnvelopeDto
}

export interface PlanDeploymentNamespaceResponse {
	readonly namespace: PlannedDeploymentNamespaceDto
	readonly presentation: DeploymentNamespacePresentationDto
}

export interface AppSecretDto {
	appId: string
	env: string | null
	name: string
	valueRef: string
	createdAt: number
}

export interface PutAppSecretRequest {
	name: string
	valueRef: string
	env?: string | null
}

export interface AppVarDto {
	appId: string
	env: string | null
	name: string
	value: string
	createdAt: number
}

export interface PutAppVarRequest {
	name: string
	value: string
	env?: string | null
}

export interface RegisterAppRequest extends AppOptionalFields {
	id: string
	repoUrl: string
	env: string
	domain?: string | null
	publicOrigin?: string | null
	triggerRef?: string | null
	namespaceId?: string | null
	target: ProviderEnvelopeDto
	artifact: ProviderEnvelopeDto
}

export interface RegisterAppResponse {
	app: AppDto
	env: AppEnvDto
}

export type RunTrigger = 'webhook' | 'manual' | 'poll'
export type RunStatus = 'pending' | 'running' | 'succeeded' | 'failed'

export interface RunDto {
	id: string
	appId: string
	env: string
	ref: string
	commitSha: string | null
	trigger: RunTrigger
	status: RunStatus
	exitCode: number | null
	externalRunId: string | null
	logKey: string | null
	createdAt: number
	startedAt: number | null
	finishedAt: number | null
}

export interface TriggerDeployRequest {
	appId: string
	env: string
	ref?: string
	/** Resolution must verify this immutable commit before any deploy effect. */
	expectedCommitSha?: string
	/** Reference to trusted Control evidence; never a caller-supplied authorization decision. */
	decisionId?: string
}

export interface RunTailResponse {
	lines: RunLogLine[]
	cursor: number
	done: boolean
	status: RunStatus
}

export interface RunLogResponse {
	lines: RunLogLine[]
	status?: RunStatus
}

export type {
	AdoptNamespaceInput,
	AppEnvironmentInput,
	AppIdInput,
	AppNamedValueInput,
	ControlRpcContract,
	CreateAppRequest,
	DeliveryControlRpcContract,
	GitHubSourceConnectionInput,
	GitHubSourceConnectionRpcContract,
	NamespaceIdInput,
	OkResponse,
	PutAppEnvironmentInput,
	PutAppSecretInput,
	PutAppVarInput,
	RunIdInput,
	RunListInput,
	SecretValueInput,
	SecretValueResponse,
	TailRunInput,
} from './rpc.js'
