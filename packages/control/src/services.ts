import { RpcError } from '@fabrika/app'
import type { AuthContext } from '@fabrika/auth'
import { CONTROL_APP_ID } from '@fabrika/control-contract'
import { AGENT_WRITE_GATES, CREDENTIALS_MODES } from '@fabrika/iam-contract'
import { type DeployLocks, SqlDeployLocks } from '@fabrika/platform'
import type { ControlProvider } from '@fabrika/provider-contract'
import { z } from 'zod'
import type { BuilderPairingIam } from './api/builder-pairing'
import { type NamespaceProxyChanged, republishNamespace } from './api/namespaces'
import type { DeployQueue, LogReader } from './api/runs'
import type { GrantApprovalPort } from './approval/api'
import { gitHubReviewImporter, type ImportGitHubReviews } from './approval/plans/github'
import { planCommitReader } from './approval/plans/read'
import { type IamGrantsReader, iamGrantsReader, type IamRequestedKeys, iamRequestedKeys } from './approval/requests/iam'
import { type OperationsReader, operationsReader } from './approval/requests/operations'
import { httpOpsTransport, type OpsTransport } from './data-operations'
import type { ControlRepositories, RunRow } from './db'
import type { Env } from './env'
import type { GitHubAccountLinks } from './github/accounts'
import { vaultPullRequestReviews } from './github/connections/reviews'
import { GitHubConnectionWebhookSecretProvider } from './github/connections/webhook-secret'
import type { CommitSource } from './github/source/commit-files'
import { ConnectionWebhookVerifier, type PushWebhookVerifier } from './github/triggers/push-event'
import { controlPublicOrigin } from './iam'
import { iamFeatures, type IamFeaturesPort } from './iam-features'
import { iamProvisioningClient } from './iam-provisioning'
import { iamAdminSchema, type IamSchemaPort } from './iam-schema'
import { iamBrandSource, type InstallationBrandSource } from './installation-brand'
import { type LiveKeysPort, VaultLiveKeys } from './live-keys'
import type { MailRelay } from './mail-relay/queue'
import { iamMembershipKeyIssuer, type MembershipTransportPort, VaultMembershipTransport } from './membership-transport'
import {
	type OperationsCatalogSyncDeps,
	type OperationsCatalogSyncSummary,
	projectOperationsCatalogChange,
	replayOperationsCatalog,
} from './operations-catalog'
import type { OperationsReleaseProjectionDeps } from './operations-releases'
import { type OpsKeysPort, VaultOpsKeys } from './ops-key'
import { type PlatformTransportPort, VaultPlatformTransport } from './platform-transport'
import { type ProxySecrets, VaultProxySecrets } from './proxy-secret'
import { type PushKeysPort, VaultPushKeys } from './push-keys'
import { cancelDeploy, type RunDeps } from './run-lifecycle'
import { VaultSecretResolver } from './secret-resolver'
import { type TokenKeysPort, VaultTokenKeys } from './token-keys'
import { Vault } from './vault'
import { iamWorkloadKeyIssuer, VaultWorkloadCredentials, type WorkloadCredentialsPort } from './workload-credentials'

export const DEPLOY_LOCK_REQUEUE_DELAY_S = 30
export const STALE_RUN_MAX_AGE_S = 30 * 60

export function repositories(env: Env): ControlRepositories {
	return env.REPOSITORIES
}

export function locks(env: Env): DeployLocks {
	return new SqlDeployLocks(env.DB)
}

export function operationsCatalogDeps(env: Env): OperationsCatalogSyncDeps {
	const operationsOrigin = env.OPERATIONS_ARTIFACT_ORIGIN?.trim()
	return {
		catalog: repositories(env).operationsCatalog,
		locks: locks(env),
		...(env.OPERATIONS === undefined ? {} : { service: env.OPERATIONS }),
		...(env.OPERATIONS_SYNC_KEY === undefined ? {} : { syncKey: env.OPERATIONS_SYNC_KEY }),
		...(operationsOrigin === undefined || operationsOrigin === '' ? {} : { operationsOrigin }),
	}
}

export function operationsReleaseDeps(env: Env): OperationsReleaseProjectionDeps {
	const artifactOrigin = env.OPERATIONS_ARTIFACT_ORIGIN?.trim()
	return {
		repository: repositories(env).operationsReleases,
		terminalRepair: { runs: repositories(env).runs },
		...(env.OPERATIONS === undefined ? {} : { service: env.OPERATIONS }),
		...(env.OPERATIONS_SYNC_KEY === undefined ? {} : { syncKey: env.OPERATIONS_SYNC_KEY }),
		...(artifactOrigin === undefined || artifactOrigin === '' ? {} : { artifactOrigin }),
	}
}

/** Registry writes stay successful even when Operations is unavailable. */
export function scheduleOperationsCatalogChange(env: Env): void {
	env.WAIT_UNTIL(projectOperationsCatalogChange(operationsCatalogDeps(env)))
}

/** Scheduled repair path; the sync function converts transport failures into a durable failed summary. */
export function replayOperationsCatalogProjection(env: Env): Promise<OperationsCatalogSyncSummary> {
	return replayOperationsCatalog(operationsCatalogDeps(env))
}

/** A route selects one exact connection's vault secret before its request body is read (ADR-0029). */
export function connectionWebhookVerifier(env: Env, connectionId: string): PushWebhookVerifier {
	return new ConnectionWebhookVerifier(new GitHubConnectionWebhookSecretProvider(env.REPOSITORIES.githubConnections, () => vault(env), connectionId))
}

export function vault(env: Env): Promise<Vault> {
	if (env.FABRIKA_CONTROL_VAULT_KEY === undefined) {
		return Promise.reject(new Error('FABRIKA_CONTROL_VAULT_KEY is not set'))
	}
	return Vault.create(env.DB, env.FABRIKA_CONTROL_VAULT_KEY)
}

/** Assemble provider-neutral run dependencies around one statically selected provider. */
export async function buildRunDeps(env: Env, provider: ControlProvider): Promise<RunDeps> {
	const { opsTransport } = opsTransportDeps(env)
	return {
		repositories: repositories(env),
		provider,
		secrets: new VaultSecretResolver({
			...(env.FABRIKA_CONTROL_VAULT_KEY !== undefined ? { vault: await vault(env) } : {}),
		}),
		lock: locks(env),
		queue: env.DEPLOY_QUEUE,
		logs: env.RUN_LOGS,
		runLogs: env.RUN_LOGS,
		...(env.COMMITS === undefined ? {} : { commits: env.COMMITS }),
		...(env.MAIL_TRANSPORT === undefined ? {} : { mailTransport: env.MAIL_TRANSPORT }),
		...(env.MAIL_RELAY === undefined ? {} : { mailRelay: true }),
		operations: operationsReleaseDeps(env),
		// The installation's own IAM issuer, which every application it deploys verifies against (ADR-0035).
		...(env.FABRIKA_IAM_ISSUER === undefined ? {} : { iamIssuer: env.FABRIKA_IAM_ISSUER }),
		...iamSchemaDeps(env),
		...githubReviewDeps(env, provider),
		...controlOriginDeps(env),
		...proxySecretDeps(env),
		...installationBrandDeps(env),
		...workloadCredentialDeps(env),
		...membershipTransportDeps(env),
		...platformTransportDeps(env),
		...tokenKeyDeps(env),
		...pushKeyDeps(env),
		...liveKeyDeps(env),
		...opsKeyDeps(env),
		// A deploy that brings a migration asks the object first (ADR-0069 §3); without the channel it never deploys.
		...(opsTransport === undefined ? {} : { ops: opsTransport }),
	}
}

/**
 * A succeeded run's schema goes to IAM at the installation's issuer; an installation that names none writes no schema.
 * With the provisioning key a deploy also asks that IAM what it does, before it publishes a version that needs it.
 */
export function iamSchemaDeps(
	env: Pick<Env, 'FABRIKA_IAM_ISSUER' | 'FABRIKA_IAM_PROVISIONING_KEY'>,
): { iamSchema?: IamSchemaPort; iamFeatures?: IamFeaturesPort } {
	const origin = env.FABRIKA_IAM_ISSUER?.trim() ?? ''
	if (origin === '') return {}
	const provisioningKey = env.FABRIKA_IAM_PROVISIONING_KEY?.trim() ?? ''
	if (provisioningKey !== '') return { iamSchema: iamAdminSchema({ origin, provisioningKey }), iamFeatures: iamFeatures({ origin, provisioningKey }) }
	const read = () => Promise.reject(new Error('this Control holds no FABRIKA_IAM_PROVISIONING_KEY'))
	return { iamSchema: iamAdminSchema({ origin }), iamFeatures: { read } }
}

/** The token keys live in the vault, so an installation without one keeps none, and a contract with a purpose does not deploy. */
export function tokenKeyDeps(env: Env): { tokenKeys?: TokenKeysPort } {
	return env.FABRIKA_CONTROL_VAULT_KEY === undefined ? {} : { tokenKeys: new VaultTokenKeys(repositories(env).tokenKeys, () => vault(env)) }
}

/** The push keys live in the vault too, so a contract that notifies does not deploy on an installation without one. */
export function pushKeyDeps(env: Env): { pushKeys?: PushKeysPort } {
	return env.FABRIKA_CONTROL_VAULT_KEY === undefined ? {} : { pushKeys: new VaultPushKeys(repositories(env).pushKeys, () => vault(env)) }
}

/** The keys of live connections live in the vault too, so a contract that has them does not deploy on an installation without one. */
export function liveKeyDeps(env: Env): { liveKeys?: LiveKeysPort } {
	return env.FABRIKA_CONTROL_VAULT_KEY === undefined ? {} : { liveKeys: new VaultLiveKeys(repositories(env).liveKeys, () => vault(env)) }
}

/** The ops keys live in the vault, so an installation without one keeps none, and a deploy at a gated release fails. */
export function opsKeyDeps(env: Env): { opsKeys?: OpsKeysPort } {
	return env.FABRIKA_CONTROL_VAULT_KEY === undefined ? {} : { opsKeys: new VaultOpsKeys(repositories(env).opsKeys, () => vault(env)) }
}

export function opsTransportDeps(env: Env): { opsTransport?: OpsTransport } {
	const { opsKeys } = opsKeyDeps(env)
	if (opsKeys === undefined) return {}
	return { opsTransport: httpOpsTransport({ opsKeysFor: (appId, name) => opsKeys.opsKeysFor(appId, name) }) }
}

/**
 * The membership transport keys are issued by IAM with the provisioning key and sealed in the vault, like the workload
 * keys; an installation without all three issues none, and a contract that needs one does not deploy behind a
 * namespace proxy there.
 */
export function membershipTransportDeps(env: Env): { membershipTransport?: MembershipTransportPort } {
	const origin = env.FABRIKA_IAM_ISSUER?.trim() ?? ''
	const provisioningKey = env.FABRIKA_IAM_PROVISIONING_KEY?.trim() ?? ''
	if (env.FABRIKA_CONTROL_VAULT_KEY === undefined || origin === '' || provisioningKey === '') {
		return {}
	}
	const issuer = iamMembershipKeyIssuer({ origin, provisioningKey })
	return { membershipTransport: new VaultMembershipTransport(repositories(env).membershipKeys, () => vault(env), issuer) }
}

function controlOriginDeps(env: Env): { controlOrigin?: string } {
	const origin = controlPublicOrigin(env)
	return origin === undefined ? {} : { controlOrigin: origin }
}

/** Control issues the platform transport keys itself and seals them in the vault; without a vault it issues none. */
export function platformTransportDeps(env: Env): { platformTransport?: PlatformTransportPort; mailRelay?: boolean } {
	// Whoever retires relay keys must know whether the relay runs, or it would revoke the keys of relayed environments.
	const relay = env.MAIL_RELAY === undefined ? {} : { mailRelay: true }
	if (env.FABRIKA_CONTROL_VAULT_KEY === undefined) {
		return relay
	}
	return { platformTransport: new VaultPlatformTransport(repositories(env).platformTransportKeys, () => vault(env)), ...relay }
}

/**
 * Workload keys are issued by IAM with the provisioning key and sealed in the vault; an installation without all three
 * issues none, and a contract with a job or a webhook does not deploy there.
 */
export function workloadCredentialDeps(env: Env): { workloadCredentials?: WorkloadCredentialsPort } {
	const origin = env.FABRIKA_IAM_ISSUER?.trim() ?? ''
	const provisioningKey = env.FABRIKA_IAM_PROVISIONING_KEY?.trim() ?? ''
	if (env.FABRIKA_CONTROL_VAULT_KEY === undefined || origin === '' || provisioningKey === '') {
		return {}
	}
	const issuer = iamWorkloadKeyIssuer({ origin, provisioningKey })
	return { workloadCredentials: new VaultWorkloadCredentials(repositories(env).workloadCredentials, () => vault(env), issuer) }
}

/**
 * Whether an application's console grants wait, and its `credentials` mode, are IAM's row, which Control writes with the
 * provisioning key (ADR-0083 §4, §8); an installation without the issuer or the key cannot make grants wait, and its IAM
 * reads every environment's `credentials` as `person`.
 */
export function grantApprovalDeps(env: Env): { grantApproval?: GrantApprovalPort } {
	const origin = env.FABRIKA_IAM_ISSUER?.trim() ?? ''
	const provisioningKey = env.FABRIKA_IAM_PROVISIONING_KEY?.trim() ?? ''
	if (origin === '' || provisioningKey === '') return {}
	return { grantApproval: grantApprovalPort(iamProvisioningClient({ origin, provisioningKey })) }
}

/** What IAM answers a gate write: the revision and the modes it holds; each absent when it holds none. */
const heldGatesSchema = z.object({
	revision: z.number().int().nonnegative(),
	credentials: z.enum(CREDENTIALS_MODES).optional(),
	agentWrite: z.enum(AGENT_WRITE_GATES).optional(),
})

/** The issues of a refused RPC input, as far as telling an unknown field apart needs them. */
const inputIssuesSchema = z.array(z.object({ code: z.string(), keys: z.array(z.string()).optional() }))

/** The optional gate fields of a write, newest last: an older IAM takes a prefix of them. */
const GATE_FIELDS = ['credentials', 'agentWrite'] as const

type GateField = (typeof GATE_FIELDS)[number]

/** The field an IAM released before its mirror refuses as an unknown key of its strict input, or null. */
function refusedGateField(cause: unknown): GateField | null {
	if (!(cause instanceof RpcError) || cause.httpStatus !== 400) return null
	const issues = inputIssuesSchema.safeParse(cause.issues)
	if (!issues.success) return null
	const unknown = issues.data.flatMap((issue) => issue.code === 'unrecognized_keys' ? issue.keys ?? [] : [])
	return GATE_FIELDS.find((field) => unknown.includes(field)) ?? null
}

/**
 * The mirror's writes over IAM's admin RPC, as the provisioning client reaches it. An IAM older than a gate's mirror
 * (rolled back alone, or behind a Control deployed alone) refuses that field: the gates are written again without it and
 * every newer one, and the answer carries none of them, so the maintenance pass leaves the environment unmirrored and
 * writes it again once IAM takes them (ADR-0062). One port finds an older IAM once per field, logs it once and writes
 * every later gate without it; the maintenance pass builds one per pass, a request one per call.
 */
export function grantApprovalPort(client: Pick<ReturnType<typeof iamProvisioningClient>, 'grantApproval'>): GrantApprovalPort {
	let taken: number = GATE_FIELDS.length
	return {
		async set(app, gates, revision) {
			const write = () =>
				client.grantApproval.set({
					app,
					required: gates.grants,
					revision,
					...(taken > GATE_FIELDS.indexOf('credentials') ? { credentials: gates.credentials } : {}),
					...(taken > GATE_FIELDS.indexOf('agentWrite') ? { agentWrite: gates.agentWrite } : {}),
				})
			let answer: unknown
			for (;;) {
				try {
					answer = await write()
					break
				} catch (cause) {
					const refused = refusedGateField(cause)
					if (refused === null || GATE_FIELDS.indexOf(refused) >= taken) throw cause
					taken = GATE_FIELDS.indexOf(refused)
					console.warn(`IAM does not take the ${refused} gate yet; writing grant gates without it`)
				}
			}
			const held = heldGatesSchema.parse(answer)
			return { revision: held.revision, credentials: held.credentials ?? null, agentWrite: held.agentWrite ?? null }
		},
	}
}

/**
 * IAM's GitHub account links, written and read with the provisioning key (ADR-0083); an installation without the issuer
 * or the key links no account.
 */
export function githubAccountLinksDeps(env: Env): { links?: GitHubAccountLinks } {
	const origin = env.FABRIKA_IAM_ISSUER?.trim() ?? ''
	const provisioningKey = env.FABRIKA_IAM_PROVISIONING_KEY?.trim() ?? ''
	if (origin === '' || provisioningKey === '') return {}
	const client = iamProvisioningClient({ origin, provisioningKey })
	return {
		links: {
			link: (input) => client.githubAccounts.link(input),
			unlink: async (principalId) => {
				await client.githubAccounts.unlink({ principalId })
			},
			of: async (principalId) => (await client.githubAccounts.of({ principalId })).account,
		},
	}
}

/**
 * A deploy reads the approving GitHub reviews of its range with the bound connection's App, and their reviewers' links
 * and permissions from IAM with the provisioning key; without a vault, a commit source, or either IAM setting, none counts.
 */
export function githubReviewDeps(env: Env, provider: ControlProvider): { githubReviews?: ImportGitHubReviews } {
	const origin = env.FABRIKA_IAM_ISSUER?.trim() ?? ''
	const provisioningKey = env.FABRIKA_IAM_PROVISIONING_KEY?.trim() ?? ''
	if (origin === '' || provisioningKey === '' || env.COMMITS === undefined || env.FABRIKA_CONTROL_VAULT_KEY === undefined) return {}
	const client = iamProvisioningClient({ origin, provisioningKey })
	const repos = repositories(env)
	return {
		githubReviews: gitHubReviewImporter({
			repositories: repos,
			openReviews: vaultPullRequestReviews(env),
			reviewers: async (githubUserIds) => (await client.githubAccounts.reviewers({ githubUserIds: [...githubUserIds], app: CONTROL_APP_ID })).items,
			readCommit: planCommitReader({ repositories: repos, provider, commits: env.COMMITS }),
		}),
	}
}

/**
 * An application's grants and grant requests, read from IAM with the provisioning key: what an agent's grant request
 * binds and how its unknown execution is followed (ADR-0083 §8). It judges nothing; an installation without the issuer
 * or the key takes no such request. The keys requests issued are read and revoked the same way.
 */
export function iamGrantsDeps(env: Env): { iamGrants?: IamGrantsReader; iamKeys?: IamRequestedKeys } {
	const origin = env.FABRIKA_IAM_ISSUER?.trim() ?? ''
	const provisioningKey = env.FABRIKA_IAM_PROVISIONING_KEY?.trim() ?? ''
	if (origin === '' || provisioningKey === '') return {}
	const client = iamProvisioningClient({ origin, provisioningKey })
	return { iamGrants: iamGrantsReader(client), iamKeys: iamRequestedKeys(client) }
}

/** Operations' settings as an approval request reads them; nothing without an Operations service and its sync key. */
export function operationsReaderDeps(env: Env): { operations?: OperationsReader } {
	if (env.OPERATIONS === undefined || env.OPERATIONS_SYNC_KEY === undefined) return {}
	const reader = operationsReader(env.OPERATIONS, env.OPERATIONS_SYNC_KEY)
	return reader === null ? {} : { operations: reader }
}

/**
 * The installation's client logo is read from IAM with the provisioning key (ADR-0066); an installation without the
 * issuer or the key publishes its proxies with the fabrika mark.
 */
export function installationBrandDeps(env: Env): { brand?: InstallationBrandSource } {
	const origin = env.FABRIKA_IAM_ISSUER?.trim() ?? ''
	const provisioningKey = env.FABRIKA_IAM_PROVISIONING_KEY?.trim() ?? ''
	return origin === '' || provisioningKey === '' ? {} : { brand: iamBrandSource({ origin, provisioningKey }) }
}

/**
 * The proxy secrets live in the vault, so an installation without one hands the providers none. The vault itself goes
 * along: a dev environment's workspace sandboxes open their own proxy secrets and the namespace's sandbox host key there.
 */
export function proxySecretDeps(env: Env): { proxySecrets?: ProxySecrets; vault?: () => Promise<Vault> } {
	if (env.FABRIKA_CONTROL_VAULT_KEY === undefined) return {}
	return { proxySecrets: new VaultProxySecrets(repositories(env).registry, () => vault(env)), vault: () => vault(env) }
}

export async function cancelRun(env: Env, provider: ControlProvider, run: RunRow): Promise<void> {
	await cancelDeploy(
		{
			repositories: repositories(env),
			provider,
			lock: locks(env),
			runLogs: env.RUN_LOGS,
			...platformTransportDeps(env),
			...iamSchemaDeps(env),
			...workloadCredentialDeps(env),
			...membershipTransportDeps(env),
		},
		run,
	)
}

export interface ControlRpcDeps {
	builderPairingIam?: BuilderPairingIam
	repositories: ControlRepositories
	auth: AuthContext
	queue: DeployQueue
	logs: LogReader
	provider: ControlProvider
	/** The run leases an approval writes under; absent, approvals answer 503. */
	lock?: DeployLocks
	cancelRun: (run: RunRow) => Promise<void>
	vault?: () => Promise<Vault>
	catalogChanged?: () => void
	namespaceProxyChanged?: NamespaceProxyChanged
	/** The installation's client logo, which IAM keeps (ADR-0066). */
	brand?: InstallationBrandSource
	/** IAM's switch for whether an application's console grants wait (ADR-0083). */
	grantApproval?: GrantApprovalPort
	/** GitHub as a deploy reads it; `register` probes an anonymous source with it. */
	commits?: CommitSource
	/**
	 * The relay's dispatcher queue a released or requeued message joins, and its transport; absent on the Worker, which
	 * has no dispatcher.
	 */
	mailRelay?: Pick<MailRelay, 'queue' | 'sender'>
	/** The ops channel to an environment's object; absent without a vault, and the `data.*` calls to an object answer 503. */
	opsTransport?: OpsTransport
	/** The run dependencies a restore's own deploys run with (ADR-0070 §9); absent, a restore does not start. */
	runDeps?: () => Promise<RunDeps>
}

/** Assemble RPC use-case dependencies around the installation's provider. Vault creation stays lazy. */
export function buildControlRpcDeps(env: Env, provider: ControlProvider, auth: AuthContext): ControlRpcDeps {
	return {
		repositories: repositories(env),
		auth,
		queue: env.DEPLOY_QUEUE,
		logs: env.RUN_LOGS,
		provider,
		lock: locks(env),
		cancelRun: (run) => cancelRun(env, provider, run),
		vault: () => vault(env),
		catalogChanged: () => scheduleOperationsCatalogChange(env),
		...(env.COMMITS === undefined ? {} : { commits: env.COMMITS }),
		...(env.MAIL_RELAY === undefined ? {} : { mailRelay: env.MAIL_RELAY }),
		...installationBrandDeps(env),
		...grantApprovalDeps(env),
		...opsTransportDeps(env),
		runDeps: () => buildRunDeps(env, provider),
		...(provider.namespaces?.republish === undefined
			? {}
			: {
				namespaceProxyChanged: (namespaceId, options) =>
					republishNamespace(
						{
							repositories: repositories(env),
							provider,
							lock: locks(env),
							queue: env.DEPLOY_QUEUE,
							...proxySecretDeps(env),
							...installationBrandDeps(env),
						},
						namespaceId,
						{ wait: 'started', ...(options?.brand === undefined ? {} : { brand: options.brand }) },
					),
			}),
	}
}
