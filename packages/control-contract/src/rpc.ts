import type { RpcProcedureContract } from '@fabrika/app'
import type { ExportDescription, OpsContentView, OpsMigrationFailureReason, OpsView } from '@fabrika/auth-core'
import { z } from 'zod'
import type {
	ApprovalPlanChallengeInput,
	ApprovalPlanDto,
	ApprovalPlanIdInput,
	ApprovalPlanListResponse,
	CreateApprovalPlanInput,
	DecideApprovalPlanInput,
} from './approval-plans.js'
import type {
	ApprovalRequestDto,
	ApprovalRequestIdInput,
	ApprovalRequestKeyResponse,
	ApprovalRequestListResponse,
	ApprovalRequestRawResponse,
	CreateApprovalRequestInput,
	CreateApprovalRequestResponse,
	DecideApprovalRequestInput,
} from './approval-requests.js'
import type { ApprovalChallengeInput, ApprovalRequestChallengeInput, ApprovalStepUpChallenge, ProtectionChallengeInput } from './approval-step-up.js'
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
import type { DataOriginalsDto, DataOriginalsErasureDto, EraseDataOriginalsInput } from './data-originals.js'
import type {
	CompleteGitHubAccountLinkInput,
	GitHubAccountLinkDto,
	SetGitHubUserAuthorizationInput,
	StartGitHubAccountLinkResponse,
} from './github-accounts.js'
import type {
	AdoptDeploymentNamespaceRequest,
	AppDto,
	AppEnvDto,
	ApplicationJurisdictionException,
	ApprovalDto,
	AppSecretDto,
	AppVarDto,
	CompleteApprovalRequest,
	ConsoleAccessDto,
	CreateDeploymentNamespaceRequest,
	CursorList,
	DataDumpDto,
	DataJurisdictionResponse,
	DataJurisdictionSettingResponse,
	DeploymentNamespaceDetailDto,
	DeploymentNamespaceListResponse,
	FleetDto,
	GitHubSourceConnectionCancelDto,
	GitHubSourceConnectionHandoffDto,
	GitHubSourceConnectionHandoffInput,
	GitHubSourceConnectionListInput,
	GitHubSourceConnectionListResponse,
	GitHubSourceConnectionRemoveDto,
	GitHubSourceConnectionStatusDto,
	InspectOnboardingRepositoryRequest,
	InstallationDto,
	ListResponse,
	OnboardingRepositoriesResponse,
	OnboardingRepositoryInspectionDto,
	PlanDeploymentNamespaceRequest,
	PlanDeploymentNamespaceResponse,
	ProviderBackupsResponse,
	PullRequestAccessDto,
	PutAppEnvRequest,
	PutAppSecretRequest,
	PutAppVarRequest,
	RegisterAppRequest,
	RegisterAppResponse,
	ReleaseNamespaceClaimsResponse,
	RemoveDeploymentNamespaceResponse,
	RepublishAllNamespacesResponse,
	RunDto,
	RunLogResponse,
	RunStatus,
	RunTailResponse,
	SetEnvironmentMcpRequest,
	SetEnvironmentMcpResponse,
	SetEnvironmentProtectionRequest,
	StartGitHubSourceConnectionRequest,
	StartGitHubSourceConnectionResponse,
	TriggerDeployRequest,
	UpdateAppRequest,
	UpdateDeploymentNamespaceRequest,
} from './index.js'
import type {
	MailMessageDetailDto,
	MailMessageDto,
	MailMessageIdInput,
	MailMessageListInput,
	MailRuleDto,
	MailRuleIdInput,
	SetMailRuleInput,
} from './mail.js'

type RpcProcedure<TInput, TOutput> = RpcProcedureContract<TInput, TOutput>

export interface AppIdInput {
	readonly appId: string
}

/** Whether a rotation was recorded: `false` while the environment holds no token key. */
export interface RotateTokenKeyResponse {
	readonly requested: boolean
}

export interface AppEnvironmentInput extends AppIdInput {
	readonly env: string
}

/** One environment's access check of one pull request head. */
export interface PullRequestAccessInput extends AppEnvironmentInput {
	readonly headSha: string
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

/**
 * A deleted environment, and the resource names it released first: per namespace, each confirmed gone at the provider.
 * Empty when it held none; absent from an older Control.
 */
export interface DeleteAppEnvResponse extends OkResponse, ProviderRemovalLines {
	readonly released?: readonly { readonly namespaceId: string; readonly resourceKeys: readonly string[] }[]
	/** Present when the delete committed but Control could not record some of its audit entries; it names log references. */
	readonly warning?: string
}

export interface DeleteAppResponse extends OkResponse, ProviderRemovalLines {
	/** Present when the delete committed but Control could not record some of its audit entries; it names log references. */
	readonly warning?: string
}

/**
 * What the provider deleted of a deleted environment before the delete, and what it left as the operator's, each named
 * for a person with how to remove it (Cloudflare: a Postgres environment's Hyperdrive config, and its database's schema
 * and roles). Absent when there is nothing to name, and from an older Control.
 */
export interface ProviderRemovalLines {
	readonly removed?: readonly string[]
	readonly kept?: readonly string[]
}

export interface NamespaceIdInput {
	readonly namespaceId: string
}

export interface AdoptNamespaceInput extends NamespaceIdInput {
	readonly namespace: AdoptDeploymentNamespaceRequest
}

export interface UpdateNamespaceInput extends NamespaceIdInput {
	readonly namespace: UpdateDeploymentNamespaceRequest
}

/** The app environment whose claims in the namespace are released. */
export interface ReleaseNamespaceClaimsInput extends NamespaceIdInput {
	readonly appId: string
	readonly env: string
}

export interface RunListInput {
	readonly appId?: string
	readonly env?: string
	/** Filter before pagination, so an old queued or running deploy is not hidden by newer finished runs. */
	readonly statuses?: RunStatus[]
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
	list: RpcProcedure<GitHubSourceConnectionListInput, GitHubSourceConnectionListResponse>
	start: RpcProcedure<StartGitHubSourceConnectionRequest, StartGitHubSourceConnectionResponse>
	handoff: RpcProcedure<GitHubSourceConnectionHandoffInput, GitHubSourceConnectionHandoffDto>
	cancel: RpcProcedure<GitHubSourceConnectionInput, GitHubSourceConnectionCancelDto>
	verifyInstallation: RpcProcedure<GitHubSourceConnectionInput, GitHubSourceConnectionStatusDto>
	repair: RpcProcedure<GitHubSourceConnectionInput, GitHubSourceConnectionStatusDto>
	reconcile: RpcProcedure<GitHubSourceConnectionInput, GitHubSourceConnectionStatusDto>
	/** Removes a connection no application is bound to (409 otherwise), so its account can be connected again; a person. */
	remove: RpcProcedure<GitHubSourceConnectionInput, GitHubSourceConnectionRemoveDto>
	/** Stores the App's client secret, so its user authorization links people's GitHub accounts; a person in the console. */
	setUserAuthorization: RpcProcedure<SetGitHubUserAuthorizationInput, OkResponse>
}

/** Portable Delivery control API shared by browser and machine callers. */
export interface ControlRpcContract {
	installation: RpcProcedure<void, InstallationDto>
	consoleAccess: RpcProcedure<void, ConsoleAccessDto>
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
	/** The signed-in person's own GitHub account (ADR-0083); every procedure takes a person in the console. */
	githubAccount: {
		get: RpcProcedure<void, GitHubAccountLinkDto>
		start: RpcProcedure<void, StartGitHubAccountLinkResponse>
		complete: RpcProcedure<CompleteGitHubAccountLinkInput, GitHubAccountLinkDto>
		unlink: RpcProcedure<void, GitHubAccountLinkDto>
	}
	apps: {
		/** What onboarding offers and derives: global `app.manage`, the same right `register` takes. */
		repositories: {
			list: RpcProcedure<void, OnboardingRepositoriesResponse>
			inspect: RpcProcedure<InspectOnboardingRepositoryRequest, OnboardingRepositoryInspectionDto>
		}
		list: RpcProcedure<void, ListResponse<AppDto>>
		get: RpcProcedure<AppIdInput, AppDto>
		create: RpcProcedure<CreateAppRequest, AppDto>
		update: RpcProcedure<AppIdInput & { app: UpdateAppRequest }, AppDto>
		delete: RpcProcedure<AppIdInput, DeleteAppResponse>
		environments: {
			list: RpcProcedure<AppIdInput, ListResponse<AppEnvDto>>
			put: RpcProcedure<PutAppEnvironmentInput, AppEnvDto>
			delete: RpcProcedure<AppEnvironmentInput, DeleteAppEnvResponse>
			/** Human user principals with `access.approve` only, from the console (ADR-0050 §4). */
			protect: RpcProcedure<SetEnvironmentProtectionRequest, AppEnvDto>
			/** A passkey challenge bound to one change that weakens a passkey on deciding; the same person and right as `protect`. */
			protectChallenge: RpcProcedure<ProtectionChallengeInput, ApprovalStepUpChallenge>
			/**
			 * Which clients the environment serves its MCP tools to (ADR-0109). A person in the console with `access.approve`
			 * for the whole installation; live once the namespace proxy is, on Cloudflare with the next deploy.
			 */
			setMcp: RpcProcedure<SetEnvironmentMcpRequest, SetEnvironmentMcpResponse>
			/** The environment's next deploy retires the key its signed tokens are signed with and signs with a new one. */
			rotateTokenKey: RpcProcedure<AppEnvironmentInput, RotateTokenKeyResponse>
			/**
			 * Take the environment offline in an incident: on a namespace proxy every request to it answers 503 once the
			 * republished proxy is live; on Cloudflare its object goes into maintenance `closed`. Repeating it is a retry.
			 */
			suspend: RpcProcedure<AppEnvironmentInput, AppEnvDto>
			/** Undo `suspend`: the proxy routes the environment again, or the object returns to the mode it was in. */
			resume: RpcProcedure<AppEnvironmentInput, AppEnvDto>
			pullRequestAccess: {
				/** `deploy.read` at the coordinates; 404 for a head with no check, or a caller without it. */
				get: RpcProcedure<PullRequestAccessInput, PullRequestAccessDto>
			}
		}
		secrets: {
			list: RpcProcedure<AppIdInput, ListResponse<AppSecretDto>>
			put: RpcProcedure<PutAppSecretInput, AppSecretDto>
			/** Removes the value where it is stored (vault or provider), then the row; a failed value delete keeps the row. */
			delete: RpcProcedure<AppNamedValueInput, OkResponse>
		}
		variables: {
			list: RpcProcedure<AppIdInput, ListResponse<AppVarDto>>
			put: RpcProcedure<PutAppVarInput, AppVarDto>
			delete: RpcProcedure<AppNamedValueInput, OkResponse>
		}
	}
	fleet: {
		/** `app.manage`, `deploy.read` and `namespace.manage`, each held globally: the answer names every environment's runs and namespaces. Its `backup` takes a global `data.read` too. */
		list: RpcProcedure<void, FleetDto>
	}
	vault: {
		set: RpcProcedure<SecretValueInput, SecretValueResponse>
		rotate: RpcProcedure<SecretValueInput, OkResponse>
		/** The same operation as `apps.secrets.delete`. */
		delete: RpcProcedure<AppNamedValueInput, OkResponse>
	}
	namespaces: {
		list: RpcProcedure<void, DeploymentNamespaceListResponse>
		get: RpcProcedure<NamespaceIdInput, DeploymentNamespaceDetailDto>
		plan: RpcProcedure<PlanDeploymentNamespaceRequest, PlanDeploymentNamespaceResponse>
		create: RpcProcedure<CreateDeploymentNamespaceRequest, DeploymentNamespaceDetailDto>
		adopt: RpcProcedure<AdoptNamespaceInput, DeploymentNamespaceDetailDto>
		reconcile: RpcProcedure<NamespaceIdInput, DeploymentNamespaceDetailDto>
		/** Change a ready namespace in place, synchronously (backlog 79); also the retry after an unconfirmed update. */
		update: RpcProcedure<UpdateNamespaceInput, DeploymentNamespaceDetailDto>
		/** Free a namespace id. Refused while any app environment is registered in it (backlog 73). */
		remove: RpcProcedure<NamespaceIdInput, RemoveDeploymentNamespaceResponse>
		/**
		 * Republish the proxy of every ready namespace, as after a change of the installation's client logo (ADR-0066).
		 * Returns once each rebuild is submitted; a failure is a 502 naming the namespaces to reconcile.
		 */
		republishAll: RpcProcedure<void, RepublishAllNamespacesResponse>
		/**
		 * Release one app environment's resource claims in the namespace, only when the provider confirms every claimed
		 * resource gone. The operator deletes the resources first; fabrika deletes none (ADR-0034).
		 */
		releaseClaims: RpcProcedure<ReleaseNamespaceClaimsInput, ReleaseNamespaceClaimsResponse>
	}
	/**
	 * The backups the provider takes on its own of the installation's and every namespace's databases, and the stores it
	 * does not back up; `namespace.manage`, read live on every call.
	 */
	providerBackups: RpcProcedure<void, ProviderBackupsResponse>
	/** The installation's data jurisdiction (ADR-0113). */
	dataJurisdiction: {
		/** The setting and its exceptions alone, with no read of the provider; `namespace.manage`. */
		setting: RpcProcedure<void, DataJurisdictionSettingResponse>
		/** The setting, its exceptions, and where the provider says every store lies; `namespace.manage`, read live on every call. */
		read: RpcProcedure<void, DataJurisdictionResponse>
		/** The exceptions the application's environments may rely on; `deploy.read` at the application. */
		exceptions: RpcProcedure<AppIdInput, ListResponse<ApplicationJurisdictionException>>
	}
	runs: {
		list: RpcProcedure<RunListInput, CursorList<RunDto>>
		/** Per app environment, its newest finished run when that run failed: a later finished run supersedes a failure. */
		latestFailures: RpcProcedure<void, ListResponse<RunDto>>
		get: RpcProcedure<RunIdInput, RunDto>
		log: RpcProcedure<RunIdInput, RunLogResponse>
		tail: RpcProcedure<TailRunInput, RunTailResponse>
		cancel: RpcProcedure<RunIdInput, RunDto>
	}
	/** Runs whose access change waits for a human (ADR-0050 §5), behind `access.approve`. */
	approvals: {
		list: RpcProcedure<void, ListResponse<ApprovalDto>>
		get: RpcProcedure<RunIdInput, ApprovalDto>
		/** A human user principal, from the console's own origin; no key, service or OAuth token completes one. */
		complete: RpcProcedure<CompleteApprovalRequest, ApprovalDto>
		/** A passkey challenge bound to one decision of a run that takes a step-up; the same person and right as `complete`. */
		challenge: RpcProcedure<ApprovalChallengeInput, ApprovalStepUpChallenge>
		/** A non-person's action that waits for a person, stored inert and exact (ADR-0083 §8). */
		requests: {
			/** A non-person only, holding the kind's right to ask; a person in the console acts directly. */
			create: RpcProcedure<CreateApprovalRequestInput, CreateApprovalRequestResponse>
			/** The requester's own, or any at coordinates where the caller holds `access.approve`. */
			get: RpcProcedure<ApprovalRequestIdInput, ApprovalRequestDto>
			/** The open requests at coordinates where the caller holds `access.approve`. */
			list: RpcProcedure<void, ApprovalRequestListResponse>
			/** A person in the console with `access.approve` at the request's coordinates. */
			decide: RpcProcedure<DecideApprovalRequestInput, ApprovalRequestDto>
			/** A passkey challenge bound to one decision of a request that takes a step-up; the same person and right as `decide`. */
			challenge: RpcProcedure<ApprovalRequestChallengeInput, ApprovalStepUpChallenge>
			/** The key an executed `credentials` request issued, to its requester's own principal and client, once. */
			fetchKey: RpcProcedure<ApprovalRequestIdInput, ApprovalRequestKeyResponse>
			/** The part of a request's input shown as it was sent, to a person who may decide and carry it out. */
			raw: RpcProcedure<ApprovalRequestIdInput, ApprovalRequestRawResponse>
		}
		/** A commit's access change approved ahead of its deploy, entry by subject (ADR-0050 §5). */
		plans: {
			/** Anyone holding `deploy.trigger` at the coordinates of a protected environment; it reads the commit's snapshot. */
			create: RpcProcedure<CreateApprovalPlanInput, ApprovalPlanDto>
			/** The requester's own, or any at coordinates where the caller holds `access.approve`. */
			get: RpcProcedure<ApprovalPlanIdInput, ApprovalPlanDto>
			/** The pending plans, and the approved ones still covering a deploy, where the caller holds `access.approve`. */
			list: RpcProcedure<void, ApprovalPlanListResponse>
			/** A person in the console with `access.approve` at the plan's coordinates, on the digests the page showed. */
			decide: RpcProcedure<DecideApprovalPlanInput, ApprovalPlanDto>
			/** A passkey challenge bound to one decision of a plan that takes a step-up; the same person and right as `decide`. */
			challenge: RpcProcedure<ApprovalPlanChallengeInput, ApprovalStepUpChallenge>
			/** Ends an approved plan's active entries: a person in the console with `access.approve` at its coordinates. */
			revoke: RpcProcedure<ApprovalPlanIdInput, ApprovalPlanDto>
		}
	}
	deploy: RpcProcedure<TriggerDeployRequest, RunDto>
	register: RpcProcedure<RegisterAppRequest, RegisterAppResponse>
	/** What a consumer vendors (`fabrika connect add`): the export its owner's environment approved for it. */
	connectors: {
		describe: RpcProcedure<DescribeConnectorRequest, ExportDescription>
	}
	/** The mail relay: `mail.read`, `mail.content.read` and `mail.manage`. */
	mail: {
		messages: {
			list: RpcProcedure<MailMessageListInput, CursorList<MailMessageDto>>
			/** The content only with `mail.content.read`. */
			get: RpcProcedure<MailMessageIdInput, MailMessageDetailDto>
			/** A held message only. */
			release: RpcProcedure<MailMessageIdInput, MailMessageDto>
			/** A held message only. */
			drop: RpcProcedure<MailMessageIdInput, MailMessageDto>
			/** A `failed` message, or an `unknown` one over an idempotent transport, whose content is kept. */
			requeue: RpcProcedure<MailMessageIdInput, MailMessageDto>
		}
		rules: {
			list: RpcProcedure<void, ListResponse<MailRuleDto>>
			set: RpcProcedure<SetMailRuleInput, MailRuleDto>
			remove: RpcProcedure<MailRuleIdInput, OkResponse>
		}
	}
	/**
	 * An application environment's data (ADR-0069): `data.read` and `data.manage` at the coordinates,
	 * `data.content.read` as a global grant only; every denial is the 404 of an absent environment.
	 */
	data: {
		/**
		 * The environments whose data the caller may read, by name only: those `data.view` admits them to. A caller
		 * without `data.read` anywhere is answered none.
		 */
		environments: RpcProcedure<void, ListResponse<DataEnvironmentDto>>
		operations: {
			list: RpcProcedure<DataOperationListInput, CursorList<DataOperationDto>>
			get: RpcProcedure<{ operationId: string }, DataOperationDto>
			/** The operation a recovery of the environment acts on and what Control accepts for it, over every record. */
			recovery: RpcProcedure<AppEnvironmentInput, DataRecoveryDto>
		}
		/** The metadata view; never content. */
		view: RpcProcedure<AppEnvironmentInput, OpsView>
		content: RpcProcedure<AppEnvironmentInput, OpsContentView>
		start: RpcProcedure<StartDataOperationInput, DataOperationDto>
		recover: RpcProcedure<RecoverDataOperationInput, DataOperationDto>
		/**
		 * A one-time link to a database backup the provider stored, for a copy outside the installation's account;
		 * `data.dump`, held globally, audited. The link is a credential that works once and dies within minutes.
		 */
		dump: RpcProcedure<DataDumpInput, DataDumpDto>
		/** An import's upload (ADR-0099), under `data.manage` on an environment that is not protected. */
		imports: {
			upload: RpcProcedure<AppEnvironmentInput, DataImportUploadDto>
		}
		/** Consistent backups (ADR-0070): listed and their schedule read under `data.read`, the schedule set under `data.manage`. */
		backups: {
			list: RpcProcedure<DataOperationListInput, CursorList<DataBackupDto>>
			schedule: RpcProcedure<AppEnvironmentInput, DataBackupScheduleDto>
			setSchedule: RpcProcedure<SetDataBackupScheduleInput, DataBackupScheduleDto>
		}
		/**
		 * What a move left outside the data jurisdiction (ADR-0113 §5): the dry run and the newest erasure under `data.read`;
		 * its erasure for good, and a stop before the next step, under `data.manage`.
		 */
		originals: {
			plan: RpcProcedure<AppEnvironmentInput, DataOriginalsDto>
			/** Never applies: every caller gets `approval_requested`, a person in the console too. */
			erase: RpcProcedure<EraseDataOriginalsInput, never>
			stop: RpcProcedure<AppEnvironmentInput, DataOriginalsErasureDto>
		}
	}
}

/**
 * One export version of `app` as the environment `env` approved it, read for its consumer `consumer`. Unknown, not
 * approved, or not exported to that consumer: 404 alike.
 */
export interface DescribeConnectorRequest {
	readonly consumer: string
	readonly env: string
	readonly app: string
	readonly export: string
	readonly version: number
}

// ── Data operations (ADR-0069) ───────────────────────────────────────────────

/** What an application environment's object admits (ADR-0069 §3). */
export type MaintenanceMode = 'open' | 'read-only' | 'closed' | 'inspect'

export type DataOperationKind = 'maintenance' | 'backup' | 'migrate' | 'recovery' | 'restore' | 'relocate' | 'import'

/**
 * Where an operation stands: `reconcile` reads the record and the object's published state (a recovery's first step),
 * `restrict` publishes a generation in a restricting mode, `backup` and `verify` take and check a consistent backup,
 * `deploy` runs the operation's own deploy, `migrate` runs the pending migrations, `resume` continues the interrupted
 * operation from its recorded step, and `open` publishes the generation that opens the object. A side restore (ADR-0070
 * §9) also `list`s its clone with a deploy, `import`s the backup into it, `promote`s it (the clone `open`, the original
 * `inspect`), `point`s ordinary traffic at it with a deploy, waits for it to `serve`, `rewind`s the original to the
 * target time and `check`s the original's schema, then backs the rewound original up; `revert` points traffic back at
 * the original with a deploy. A migration without a read-only window (`recordsBookmark`) runs `deploy` and `migrate`,
 * and on a failure `revert` (the rollback deploy), `check` (its `ok`), `verify` (the failed migration's absence from the
 * ledger, under `inspect`) or `restrict` (`closed`, for an operator). A files
 * bucket relocation (ADR-0070 §12) `create`s the new bucket at the installation's location hint, `scan`s the old one,
 * `restrict`s (`closed`), `copy`s and `verify`s every object, `point`s the deploy at the new bucket, `confirm`s the
 * binding, `seal`s the old bucket and `open`s. An import that copies stored files from another environment (ADR-0099)
 * `copy`s them between `list` and `restrict`.
 */
export type DataOperationStep =
	| 'reconcile'
	| 'restrict'
	| 'backup'
	| 'verify'
	| 'deploy'
	| 'migrate'
	| 'resume'
	| 'open'
	| 'list'
	| 'import'
	| 'promote'
	| 'point'
	| 'serve'
	| 'rewind'
	| 'check'
	| 'revert'
	| 'create'
	| 'scan'
	| 'copy'
	| 'confirm'
	| 'seal'

/** One environment whose data the caller may read: its names, and nothing of its state (`data.environments`). */
export interface DataEnvironmentDto {
	readonly appId: string
	readonly env: string
}

export type DataOperationState = 'running' | 'succeeded' | 'failed'

/**
 * What a recovery does after its fence: resume the interrupted operation, open the object, or roll back and open (a
 * fresh rollback deploy of a failed bookmark migration whose object nothing migrated stays in, the wait after it in
 * `inspect`, then the open).
 */
export const DATA_OPERATION_RESOLUTIONS = ['resume', 'open', 'rollback'] as const

export type DataOperationResolution = (typeof DATA_OPERATION_RESOLUTIONS)[number]

/**
 * One operation as `data.read` shows it: an allowlisted projection of Control's record, with identifiers, states,
 * codes and timestamps only. It carries no free text and no content.
 */
export interface DataOperationDto {
	readonly id: string
	readonly appId: string
	readonly env: string
	readonly kind: DataOperationKind
	readonly step: DataOperationStep
	/** The mode the operation requires of the object at its step; a successor publishes its fresh generation in it. */
	readonly targetMode: MaintenanceMode
	/** The latest generation the operation reserved. */
	readonly generation: number
	readonly state: DataOperationState
	/** A code once it failed, never an error message. */
	readonly errorCode: string | null
	/** An opaque principal id (as `runActor`), never an email or label. */
	readonly actor: string
	readonly createdAt: number
	readonly updatedAt: number
	readonly finishedAt: number | null
	/** A recovery's interrupted operation, of the same environment; `null` for every other kind. */
	readonly recoversOperationId: string | null
	/** A recovery's choice after its fence; `null` for every other kind. */
	readonly resolution: DataOperationResolution | null
	/** A `migrate` operation's deploy run; `null` for every other kind. */
	readonly runId: string | null
	/**
	 * A `migrate` operation whose candidate records the migration bookmark: it restricts nothing and takes no backup, and
	 * recovers a failed migration with a rollback deploy (ADR-0069 §3). `false` for the read-only phase and every other kind.
	 */
	readonly recordsBookmark: boolean
	/** Why the new version of a bookmark migration answered `migration_failed`; `null` otherwise. */
	readonly migrationFailure: OpsMigrationFailureReason | null
	/** A bookmark migration's rollback deploy of the last succeeded commit; `null` until it is named. */
	readonly revertRunId: string | null
	/**
	 * The failed version of a bookmark migration answered `ok` while its rollback deployed, or the object's ledger was found
	 * holding its migration before an open: it landed, so the operation closed and no roll back and open recovers it.
	 */
	readonly candidateRecovered: boolean
	/** A bookmark migration's committed, never-booted migration was rewound in place before the rollback (ADR-0070 §9). */
	readonly rewound: boolean
	/** Why the object refused that rewind, a refusal code; `null` when it was not refused or not asked for. */
	readonly rewindRefusal: string | null
	/**
	 * A files request of a relocation (or of its recovery) that the storage refused for good (ADR-0070 §12): the HTTP
	 * status and the storage's error code (`AccessDenied`, say). `null` while none was.
	 */
	readonly filesRefusal: { readonly status: number; readonly code: string | null } | null
	/**
	 * A failed bookmark migration a recovery may roll back and open: rewound, never migrated, or with an outstanding
	 * in-place `arm` the recovery settles first. `false` for every other operation.
	 */
	readonly rollbackAndOpen: boolean
	/**
	 * An import's dump (ADR-0099): its id under `__fabrika/backups/import/` and the digest a person approved it by. `null`
	 * for every other kind; a console older than the field reads an import as a restore's steps.
	 */
	readonly importDump?: { readonly dump: string; readonly digest: string } | null
	/**
	 * Why a restore's or an import's load into its clone was refused: the code the object refused a step with
	 * (`schema_mismatch`, say) or Control's own (`holds_rows`, naming the first table that holds other rows than its
	 * migrations wrote), and the table named, or `null`. `null` for every other operation and while nothing was refused;
	 * absent from an older Control.
	 */
	readonly importRefusal?: { readonly code: string; readonly table: string | null } | null
	/**
	 * The stored files an import copies from another environment of the application (ADR-0099): that environment, the
	 * SHA-256 and the number of the object keys a person approved, and how many it has copied and found missing in the
	 * source bucket so far. `null` for every other operation; absent from an older Control.
	 */
	readonly filesFrom?: {
		readonly env: string
		readonly digest: string
		readonly count: number
		readonly copied: number
		readonly missing: number
	} | null
	/**
	 * A restore whose clone loads one of the environment's recorded backups (`DataBackupDto.id`) instead of the freeze
	 * backup, and ends once the clone serves (ADR-0070 §9). `null` for every other operation; absent from an older Control.
	 */
	readonly restoreBackup?: string | null
}

/**
 * The operation a recovery of an environment acts on, as Control resolves it over every record rather than a page: the
 * newest operation while it runs or once it failed; under a failed recovery, the operation its chain recovers; under an
 * open refused because of a rewound migration (which names no operation), the environment's newest bookmark migration.
 */
export interface DataRecoveryDto {
	/** `null` while nothing is stuck: there is no operation, or the newest one succeeded. */
	readonly operation: DataOperationDto | null
	/**
	 * The resolutions Control accepts for it: `resume` and `open` while it runs; once it failed `open`, and `rollback`
	 * first when it is the environment's newest bookmark migration and a roll back and open may recover it. Empty with no
	 * operation.
	 */
	readonly resolutions: readonly DataOperationResolution[]
	/** The newest operation, when it is another one than `operation` that stopped on it; `null` otherwise. */
	readonly stoppedBy: DataOperationDto | null
}

export const DATA_OPERATION_MAX_PAGE_SIZE = 100

const nonEmpty = z.string().min(1)
const maintenanceMode = z.enum(['open', 'read-only', 'closed', 'inspect'])

/** One environment's operations, newest first; `before` is the last id of the previous page. */
export const dataOperationListInputSchema = z.object({
	appId: nonEmpty,
	env: nonEmpty,
	before: nonEmpty.optional(),
	limit: z.number().int().min(1).max(DATA_OPERATION_MAX_PAGE_SIZE).optional(),
}).strict()

export type DataOperationListInput = z.infer<typeof dataOperationListInputSchema>

/**
 * An operation a person starts. A migration starts inside a deploy and a recovery has its own request, so neither is
 * started here. A restore names either the time `at` (ISO 8601 with an offset) its environment's data is recovered as
 * of, or `backup`, one of the environment's recorded backups (`DataBackupDto.id`) the environment serves again. A
 * relocation moves the environment's files bucket to the installation's location hint and names nothing else; a `move`
 * takes its database and files bucket into the installation's data jurisdiction (ADR-0113), recorded as a `relocate`.
 */
/** A dump id Control assigned to an import's upload: a UUIDv7 (ADR-0099). */
export const IMPORT_DUMP_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
/** The digest of an import's manifest a person approves: SHA-256 hex (ADR-0099). */
export const IMPORT_DIGEST_PATTERN = /^[0-9a-f]{64}$/
/**
 * The most bytes an import's keys file holds: the object keys of the stored files it copies, one per line. Control reads
 * the whole file, and holds its keys, at each pass of the copy. A framework key (`<kind>/<uuid>`, 38 bytes and more)
 * puts about 100,000 stored files within it.
 */
export const IMPORT_FILES_KEYS_MAX_BYTES = 4 * 1024 * 1024
/**
 * The most keys a keys file within the byte bound can name, the bound on the approved count: a key is at least one byte,
 * and every key but the last ends in a line feed. It adds no bound of its own.
 */
export const IMPORT_FILES_MAX_KEYS = Math.floor((IMPORT_FILES_KEYS_MAX_BYTES + 1) / 2)

export const startDataOperationInputSchema = z.discriminatedUnion('kind', [
	z.object({ appId: nonEmpty, env: nonEmpty, kind: z.literal('maintenance'), mode: maintenanceMode }).strict(),
	z.object({ appId: nonEmpty, env: nonEmpty, kind: z.literal('backup') }).strict(),
	// Exactly one of the two, which the transform below holds it to. An older Control refuses `backup` as an unknown key.
	z.object({
		appId: nonEmpty,
		env: nonEmpty,
		kind: z.literal('restore'),
		at: z.string().datetime({ offset: true }).optional(),
		backup: z.string().uuid().optional(),
	}).strict(),
	z.object({ appId: nonEmpty, env: nonEmpty, kind: z.literal('relocate') }).strict(),
	z.object({ appId: nonEmpty, env: nonEmpty, kind: z.literal('move') }).strict(),
	z.object({
		appId: nonEmpty,
		env: nonEmpty,
		kind: z.literal('import'),
		dump: z.string().regex(IMPORT_DUMP_PATTERN),
		digest: z.string().regex(IMPORT_DIGEST_PATTERN),
		// The stored files the rows name, copied from another environment of the same application: the SHA-256 and the
		// number of the keys file uploaded beside the dump.
		filesFrom: z.object({
			env: nonEmpty,
			digest: z.string().regex(IMPORT_DIGEST_PATTERN),
			count: z.number().int().min(1).max(IMPORT_FILES_MAX_KEYS),
		}).strict().optional(),
	}).strict(),
]).transform((input, ctx) => {
	if (input.kind !== 'restore') return input
	const { at, backup, ...target } = input
	if (at !== undefined && backup === undefined) return { ...target, at }
	if (backup !== undefined && at === undefined) return { ...target, backup }
	ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'a restore names exactly one of at and backup' })
	return z.NEVER
})

export type StartDataOperationInput = z.infer<typeof startDataOperationInputSchema>

/**
 * Where an import's dump is uploaded (ADR-0099): the dump id Control assigned, a write URL for its data, one for its
 * manifest and one for the keys file of the stored files it copies, all credentials valid until `expiresAt` (ms), and
 * the digest of the contract the environment runs, which a dump made from a file records. The manifest names the object
 * `import` and this dump; an import of it starts once `expiresAt` passed, so nothing replaces what was approved.
 */
export interface DataImportUploadDto {
	readonly dump: string
	readonly dataUrl: string
	readonly manifestUrl: string
	/** Absent from a Control that copies no stored files. */
	readonly filesUrl?: string
	readonly expiresAt: number
	readonly contractDigest: string
}

/**
 * Recover an environment whose operation `operationId` is stuck: fence it with a fresh generation, then resume that
 * operation from its recorded step, open the object at a new generation, or roll the failed bookmark migration back and
 * open it.
 */
export const recoverDataOperationInputSchema = z.object({
	appId: nonEmpty,
	env: nonEmpty,
	operationId: nonEmpty,
	resolution: z.enum(DATA_OPERATION_RESOLUTIONS),
}).strict()

export type RecoverDataOperationInput = z.infer<typeof recoverDataOperationInputSchema>

/**
 * A database dump: one of the installation's own databases by its provider name (`db`, `operationsdb` on Zerops), or an
 * application environment's. `fresh` takes a backup first; without it the newest stored one is handed out. `backup`
 * names one of the environment's consistent backups (`DataBackupDto.id`, ADR-0070 §5) instead, the rewound one a
 * restore took included; it takes no `fresh`.
 */
export const dataDumpInputSchema = z.discriminatedUnion('kind', [
	z.object({ kind: z.literal('installation'), store: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/), fresh: z.boolean().optional() }).strict(),
	z.object({ kind: z.literal('environment'), appId: nonEmpty, env: nonEmpty, fresh: z.boolean().optional(), backup: z.string().uuid().optional() })
		.strict(),
])

export type DataDumpInput = z.infer<typeof dataDumpInputSchema>

/** `succeeded` only once its rehearsal passed, or was skipped for an earlier passed one. */
export type DataBackupState = 'running' | 'succeeded' | 'failed'

/** A backup that relies on an earlier passed rehearsal (`DataBackupDto.rehearsalBasis`) stays `pending`. */
export type DataRehearsalOutcome = 'pending' | 'passed' | 'failed'

/**
 * One consistent backup as `data.read` shows it: identifiers, states, codes, sizes and timestamps. It carries no free
 * text and no content; downloading its dump is `data.dump` with `backup`.
 */
export interface DataBackupDto {
	/** The backup's record. */
	readonly id: string
	readonly appId: string
	readonly env: string
	/** The `backup` operation that took it. */
	readonly operationId: string
	/** The object it was taken from. */
	readonly object: string
	/** The dump's key in the bucket; a resumed backup whose dump started again carries the new one. */
	readonly dumpId: string
	/** Taken by a deploy's migration phase, not by the daily schedule, a person or a restore. */
	readonly preMigration: boolean
	/**
	 * Taken by a side restore of its original once rewound (ADR-0070 §9 step 7): the rows as they were at the restore's
	 * target time.
	 */
	readonly rewound: boolean
	readonly state: DataBackupState
	/** A code once it failed, never an error message. */
	readonly errorCode: string | null
	readonly createdAt: number
	readonly finishedAt: number | null
	/** The object's bookmark when the dump began. */
	readonly bookmark: string | null
	/** Set once the upload completed. */
	readonly sizeBytes: number | null
	readonly parts: number | null
	/** How many tables the manifest lists. */
	readonly tables: number | null
	/**
	 * Each table's exact row count, in the manifest's load order, once the upload completed; `null` before that and for a
	 * backup Control recorded before it kept them.
	 */
	readonly tableRows: readonly DataBackupTableRows[] | null
	readonly rehearsal: DataRehearsalOutcome
	/** The code the rehearsal failed with. */
	readonly rehearsalCode: string | null
	/**
	 * The backup whose passed rehearsal this one relies on instead of its own: a daily one, or one a person started,
	 * within 30 days of that rehearsal. Its own `rehearsal` stays `pending`, which an older
	 * client reads; a newer one shows it as skipped. Absent from a Control before it.
	 */
	readonly rehearsalBasis: string | null
	/** When the rehearsal this backup's dump was proven by passed: its own, or its basis's. */
	readonly rehearsalPassedAt: number | null
	/** That rehearsal passed more than 30 days ago. */
	readonly rehearsalStale: boolean
	/** Past its 30-day retention: never offered for a restore. */
	readonly expired: boolean
}

/** A table of a backup: its name and its exact row count. */
export interface DataBackupTableRows {
	readonly name: string
	readonly rows: number
}

/**
 * Whether the environment takes daily backups: on unless it opted out. Opting out leaves a migration's restore point. A
 * Control of `0.9.0-dev.112` started none: it answers false everywhere and refuses true.
 */
export interface DataBackupScheduleDto {
	readonly appId: string
	readonly env: string
	readonly daily: boolean
	/** When it was last set; `null` while it keeps the default. */
	readonly updatedAt: number | null
}

export interface SetDataBackupScheduleInput extends AppEnvironmentInput {
	readonly daily: boolean
}
