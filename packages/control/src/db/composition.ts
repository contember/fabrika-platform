import type { BlobStore, SqlDatabase } from '@fabrika/platform'
import { GitHubConnectionStore } from '../github/connections/store'
import { ApprovalPlanRepository } from './approval-plans'
import { ApprovalRequestDeliveryRepository } from './approval-request-deliveries'
import { ApprovalRequestRepository } from './approval-requests'
import { BackupRepository } from './backups'
import { BuilderConnectionRepository } from './builder-connections'
import { DataOperationRepository } from './data-operations'
import { DevSandboxRepository } from './dev-sandboxes'
import { FleetRepository } from './fleet'
import { GitHubAccountRepository } from './github-accounts'
import { LiveKeyRepository } from './live-keys'
import { MailMessageRepository } from './mail-messages'
import { MailRuleRepository } from './mail-rules'
import { MembershipKeyRepository } from './membership-keys'
import { OpenPullRequestRepository } from './open-pull-requests'
import { OperationsCatalogRepository } from './operations-catalog'
import { OperationsReleaseRepository } from './operations-releases'
import { OpsKeyRepository } from './ops-keys'
import { OriginalErasureRepository } from './original-erasures'
import { PlatformTransportKeyRepository } from './platform-transport-keys'
import { RepoPollingRepository } from './polling'
import { PullRequestAccessCheckRepository } from './pull-request-checks'
import { PushKeyRepository } from './push-keys'
import { ControlRegistryRepository } from './registry'
import { RelocationRepository } from './relocations'
import { ApplicationObjectsRepository, RestoreRepository } from './restores'
import { type RunDocumentCache, RunDocuments } from './run-documents'
import { RunRepository } from './runs'
import { TokenKeyRepository } from './token-keys'
import { WorkloadCredentialRepository } from './workload-credentials'
import { WorkspaceRepository } from './workspaces'

/** Control-plane persistence capabilities selected together by a runtime composition root. */
export interface ControlRepositories {
	approvalPlans: ApprovalPlanRepository
	approvalRequests: ApprovalRequestRepository
	approvalRequestDeliveries: ApprovalRequestDeliveryRepository
	builderConnections: BuilderConnectionRepository
	registry: ControlRegistryRepository
	runs: RunRepository
	polling: RepoPollingRepository
	operationsCatalog: OperationsCatalogRepository
	operationsReleases: OperationsReleaseRepository
	githubConnections: GitHubConnectionStore
	githubAccounts: GitHubAccountRepository
	workspaces: WorkspaceRepository
	devSandboxes: DevSandboxRepository
	fleet: FleetRepository
	workloadCredentials: WorkloadCredentialRepository
	membershipKeys: MembershipKeyRepository
	tokenKeys: TokenKeyRepository
	pushKeys: PushKeyRepository
	liveKeys: LiveKeyRepository
	pullRequestAccessChecks: PullRequestAccessCheckRepository
	openPullRequests: OpenPullRequestRepository
	opsKeys: OpsKeyRepository
	platformTransportKeys: PlatformTransportKeyRepository
	mailMessages: MailMessageRepository
	mailRules: MailRuleRepository
	dataOperations: DataOperationRepository
	backups: BackupRepository
	applicationObjects: ApplicationObjectsRepository
	restores: RestoreRepository
	relocations: RelocationRepository
	originalErasures: OriginalErasureRepository
}

export interface ControlRepositoryOptions {
	now?: () => number
	/** Where the relay keeps message content its rows cannot hold (D1); without it, the rows hold it (Postgres). */
	mailContent?: BlobStore
	/** Where a run keeps its snapshot and classification, which its row cannot hold (D1); without it, the row holds them (Postgres). */
	runDocuments?: BlobStore
	/** Copies of those objects that are quicker to read, asked before `runDocuments`. */
	runDocumentCache?: RunDocumentCache
}

/** The portable repository bundle. */
export function createControlRepositories(db: SqlDatabase, options: ControlRepositoryOptions = {}): ControlRepositories {
	const now = options.now ?? (() => Math.floor(Date.now() / 1000))
	const runDocuments = options.runDocuments === undefined ? null : new RunDocuments(options.runDocuments, options.runDocumentCache ?? null)
	return {
		approvalPlans: new ApprovalPlanRepository(db, now),
		approvalRequests: new ApprovalRequestRepository(db, now),
		approvalRequestDeliveries: new ApprovalRequestDeliveryRepository(db, now),
		builderConnections: new BuilderConnectionRepository(db, now),
		registry: new ControlRegistryRepository(db, now),
		runs: new RunRepository(db, now, runDocuments),
		polling: new RepoPollingRepository(db),
		operationsCatalog: new OperationsCatalogRepository(db, now),
		operationsReleases: new OperationsReleaseRepository(db, now),
		githubConnections: new GitHubConnectionStore(db, now),
		githubAccounts: new GitHubAccountRepository(db, now),
		workspaces: new WorkspaceRepository(db, now),
		devSandboxes: new DevSandboxRepository(db, now),
		fleet: new FleetRepository(db),
		workloadCredentials: new WorkloadCredentialRepository(db),
		membershipKeys: new MembershipKeyRepository(db),
		tokenKeys: new TokenKeyRepository(db),
		pushKeys: new PushKeyRepository(db),
		liveKeys: new LiveKeyRepository(db),
		pullRequestAccessChecks: new PullRequestAccessCheckRepository(db, now, runDocuments),
		openPullRequests: new OpenPullRequestRepository(db, now),
		opsKeys: new OpsKeyRepository(db),
		platformTransportKeys: new PlatformTransportKeyRepository(db),
		mailMessages: new MailMessageRepository(db, options.mailContent ?? null),
		mailRules: new MailRuleRepository(db),
		dataOperations: new DataOperationRepository(db, now),
		backups: new BackupRepository(db, now),
		applicationObjects: new ApplicationObjectsRepository(db, now),
		restores: new RestoreRepository(db, now),
		relocations: new RelocationRepository(db),
		originalErasures: new OriginalErasureRepository(db, now),
	}
}
