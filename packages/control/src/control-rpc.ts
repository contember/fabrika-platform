import { HttpError, initRpc, isStructuralError, type RpcRouterFor } from '@fabrika/app'
import type { AuthContext } from '@fabrika/auth'
import { type OpsContentView, type OpsView, parseAppEnvironmentId } from '@fabrika/auth-core'
import {
	ALL_ENVIRONMENTS,
	APP_ENV_KINDS,
	approvalPolicySchema,
	approvalSettingsSchema,
	BUILDER_APPROVAL_VERIFIER,
	BUILDER_CONNECTION_ATTEMPT_ID,
	BUILDER_CONNECTION_IDENTIFIER,
	CONTROL_ACTIONS,
	type ControlRpcContract,
	type CursorList,
	DATA_OPERATION_MAX_PAGE_SIZE,
	type DataBackupDto,
	type DataBackupScheduleDto,
	dataDumpInputSchema,
	type DataOperationDto,
	type DataOperationListInput,
	dataOperationListInputSchema,
	type DataRecoveryDto,
	ENVIRONMENT_MCP_MODES,
	githubSourceConnectionListInputSchema,
	type MailContentDto,
	type MailMessageDetailDto,
	type MailMessageDto,
	type MailRuleDto,
	recoverDataOperationInputSchema,
	startDataOperationInputSchema,
} from '@fabrika/control-contract'
import { parsePlatformMailRequest } from '@fabrika/email/platform'
import { uuidv7 } from '@fabrika/platform'
import type { ControlProvider, JsonValue } from '@fabrika/provider-contract'
import { isProxyHost } from '@fabrika/proxy-core/manifest'
import { z } from 'zod'
import { listDataEnvironmentsUseCase, requireDataEnvironment, setBackupScheduleUseCase } from './api/backup-schedule'
import { createBuilderConnectionReceipt, getBuilderConnectionReceipt } from './api/builder-connections'
import {
	approveBuilderPairing,
	type BuilderPairingContext,
	denyBuilderPairing,
	inspectBuilderPairing,
	listOwnBuilderPairings,
	revokeBuilderPairing,
} from './api/builder-pairing'
import { dataDumpUseCase } from './api/data-dump'
import { dataImportUploadUseCase } from './api/data-import'
import { applicationExceptionsUseCase, dataJurisdictionSettingUseCase, readDataJurisdictionUseCase } from './api/data-jurisdiction'
import { failUnavailable, refuseOperatorDatabase } from './api/data-operation-result'
import { type DataUseCaseContext, recoverDataOperationUseCase, startDataOperationUseCase } from './api/data-operations'
import { fail } from './api/domain'
import { listFleetUseCase } from './api/fleet'
import {
	adoptNamespaceUseCase,
	createNamespaceUseCase,
	getNamespaceUseCase,
	listNamespacesUseCase,
	type NamespaceUseCaseContext,
	planNamespaceUseCase,
	reconcileNamespaceUseCase,
	releaseNamespaceClaimsUseCase,
	removeNamespaceUseCase,
	republishAllNamespacesUseCase,
	updateNamespaceUseCase,
} from './api/namespaces'
import { listProviderBackupsUseCase } from './api/provider-backups'
import { providerEnvelopeSchema } from './api/provider-envelope'
import { createAppUseCase, deleteAppUseCase, getAppUseCase, listAppsUseCase, updateAppUseCase } from './api/registry/apps'
import { deleteAppVarUseCase, listAppSecretsUseCase, listAppVarsUseCase, putAppVarUseCase } from './api/registry/configuration'
import { type RegistryUseCaseContext } from './api/registry/context'
import { reservedInstallationHosts } from './api/registry/domain-ownership'
import { deleteAppEnvUseCase, listAppEnvsUseCase, putAppEnvUseCase, rotateTokenKeyUseCase } from './api/registry/environments'
import { setAppEnvMcpUseCase } from './api/registry/mcp'
import { registerAppUseCase } from './api/registry/registration'
import { inspectOnboardingRepositoryUseCase, listOnboardingRepositoriesUseCase } from './api/registry/repositories'
import { resumeAppEnvUseCase, suspendAppEnvUseCase, type SuspensionUseCaseContext } from './api/registry/suspension'
import { APP_VAR_VALUE_MAX_LENGTH, assertAppVarValue } from './api/registry/validation'
import {
	canAtCoordinates,
	cancelRunUseCase,
	getRunLogUseCase,
	getRunUseCase,
	listLatestFailedRunsUseCase,
	listRunsUseCase,
	runActor,
	type RunsUseCaseContext,
	tailRunLogUseCase,
	triggerDeployUseCase,
} from './api/runs'
import {
	deleteAppSecretUseCase,
	putAppSecretUseCase,
	rotateAppSecretValueUseCase,
	setAppSecretValueUseCase,
	type VaultUseCaseContext,
} from './api/vault'
import {
	type ApprovalUseCaseContext,
	challengeApprovalUseCase,
	challengeProtectionUseCase,
	completeApprovalUseCase,
	getApprovalUseCase,
	listApprovalsUseCase,
	setEnvironmentProtectionUseCase,
} from './approval/api'
import { isConsolePerson } from './approval/human'
import {
	type ApprovalPlanContext,
	challengeApprovalPlanUseCase,
	createApprovalPlanUseCase,
	decideApprovalPlanUseCase,
	getApprovalPlanUseCase,
	listApprovalPlansUseCase,
	revokeApprovalPlanUseCase,
} from './approval/plans/api'
import { type PlanCommitReader, planCommitReader } from './approval/plans/read'
import { getPullRequestAccessUseCase } from './approval/pull-request-access'
import {
	type ApprovalRequestContext,
	challengeApprovalRequestUseCase,
	createApprovalRequestUseCase,
	decideApprovalRequestUseCase,
	fetchApprovalRequestKeyUseCase,
	getApprovalRequestRawUseCase,
	getApprovalRequestUseCase,
	listApprovalRequestsUseCase,
} from './approval/requests/api'
import { consoleIamApprover, type IamApprover } from './approval/requests/iam'
import { layerCoordinates } from './approval/requests/kinds/shared'
import { type OperationsApprover, operationsApprover } from './approval/requests/operations'
import { type DirectWrite, gateDirectWrite } from './approval/requests/route'
import { iamPasskeyStepUp, type PasskeyStepUpPort, stepUpAssertionSchema } from './approval/step-up'
import { listBackups, toBackupScheduleDto } from './backups'
import { describeConnector } from './connectors'
import { consoleAccess } from './console-access'
import { listDataOperations, type OpsInspection, recordedObjects, recoveryTarget, toDataOperationDto } from './data-operations'
import type { ControlRepositories, MailMessageRepository, MailMessageRow, MailRuleRow } from './db'
import type { Env } from './env'
import {
	completeGitHubAccountLinkUseCase,
	getGitHubAccountUseCase,
	type GitHubAccountContext,
	setGitHubUserAuthorizationUseCase,
	startGitHubAccountLinkUseCase,
	unlinkGitHubAccountUseCase,
} from './github/accounts'
import { reconcileSourceConnection, repairSourceConnection, verifySourceInstallation } from './github/connections/installation'
import {
	cancelSourceConnection,
	HANDOFF_MAX_TTL_SECONDS,
	HANDOFF_MIN_TTL_SECONDS,
	mintSourceConnectionHandoff,
	startSourceConnection,
} from './github/connections/manifest'
import type { SourceConnectionPort } from './github/connections/port'
import { removeSourceConnection } from './github/connections/remove'
import { sourceConnectionList } from './github/connections/status'
import { appScope, controlPublicOrigin } from './iam'
import { jsonValueSchema } from './json-value'
import { isInstallationSender, type MailRelay, mayRequeueMail, releaseMailMessage, requeueMailMessage } from './mail-relay/queue'
import { changingMailRules } from './mail-relay/rules'
import { operationDeploys } from './run-lifecycle'
import { secretValuesKeptBy } from './secret-resolver'
import {
	buildControlRpcDeps,
	type ControlRpcDeps,
	githubAccountLinksDeps,
	iamGrantsDeps,
	iamSchemaDeps,
	operationsReaderDeps,
	vault,
} from './services'

export interface ControlRpcContext {
	readonly env: Env
	readonly provider: ControlProvider
	readonly sourceConnection: SourceConnectionPort
	readonly request: Request
	readonly auth: AuthContext
}

const rpc = initRpc<ControlRpcContext>()
const receiptAttemptId = z.object({ attemptId: z.string().regex(BUILDER_CONNECTION_ATTEMPT_ID) }).strict()
const pairingProof = receiptAttemptId.extend({ approvalVerifier: z.string().regex(BUILDER_APPROVAL_VERIFIER) })
const pairingList = z.object({
	before: z.string().regex(BUILDER_CONNECTION_ATTEMPT_ID).optional(),
	limit: z.number().int().min(1).max(100).optional(),
}).strict()
const pairingRevoke = z.object({ credentialId: z.string().regex(BUILDER_CONNECTION_ATTEMPT_ID) }).strict()
const receiptIdentifier = z.string().regex(BUILDER_CONNECTION_IDENTIFIER)
const createReceiptInput = pairingProof.extend({
	appId: receiptIdentifier,
	environment: z.object({
		env: receiptIdentifier,
		namespaceId: receiptIdentifier.nullable(),
		domain: z.string().min(1).max(253).nullable(),
		publicOrigin: z.string().min(1).max(2048).nullable(),
		triggerRef: z.string().min(1).max(1024).nullable(),
	}).strict(),
})
const nonEmpty = z.string().min(1)
const setUserAuthorizationInput = z.object({ connectionId: z.string().min(1).max(128), clientSecret: z.string().min(1).max(255) }).strict()
const completeGitHubAccountLinkInput = z.object({
	code: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/),
	state: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/),
})
	.strict()
const nullableString = z.string().nullable().optional()
const jsonValue = jsonValueSchema
const appOptionalFields = {
	defaultBranch: z.string().optional(),
	workerDir: nullableString,
	buildCmd: nullableString,
	configPath: nullableString,
	githubInstallationId: z.number().int().nonnegative().nullable().optional(),
	resolveInstallationId: z.boolean().optional(),
}
const appId = z.object({ appId: nonEmpty })
const appEnvironment = z.object({ appId: nonEmpty, env: nonEmpty })
const appNamedValue = z.object({ appId: nonEmpty, name: nonEmpty, env: nullableString })
const updateAppInput = z.object({
	appId: nonEmpty,
	app: z.object({ repoUrl: z.string().optional(), ...appOptionalFields, ownerId: z.string().min(1).max(128).nullable().optional() }),
})
const createAppInput = z.object({ id: nonEmpty, repoUrl: nonEmpty, ...appOptionalFields })
// Shape only: `assertCrossOrigins` judges each origin against the environment's domain and answers which one is wrong.
const crossOrigins = z.array(z.string()).optional()
const appEnvironmentBody = z.object({
	domain: nullableString,
	publicOrigin: nullableString,
	crossOrigins,
	triggerRef: nullableString,
	authoring: z.boolean().optional(),
	kind: z.enum(APP_ENV_KINDS).optional(),
	namespaceId: nullableString,
	target: providerEnvelopeSchema,
	artifact: providerEnvelopeSchema,
})
const putEnvironmentInput = z.object({ appId: nonEmpty, env: nonEmpty, environment: appEnvironmentBody })
const protectionChallengeInput = z.object({
	appId: nonEmpty,
	env: nonEmpty,
	protected: z.boolean(),
	policy: approvalPolicySchema.strict().optional(),
	settings: approvalSettingsSchema.extend({
		approvers: approvalSettingsSchema.shape.approvers.strict(),
		requesterMayApprove: approvalSettingsSchema.shape.requesterMayApprove.strict(),
		stepUp: approvalSettingsSchema.shape.stepUp.strict(),
	}).strict().optional(),
}).strict()
const protectEnvironmentInput = protectionChallengeInput.extend({ stepUp: stepUpAssertionSchema.optional() }).strict()
const environmentMcpInput = z.object({ appId: nonEmpty, env: nonEmpty, mcp: z.enum(ENVIRONMENT_MCP_MODES) }).strict()
const accessDigest = z.string().regex(/^sha256:[0-9a-f]{64}$/)
const approvalDecision = z.enum(['approve', 'reject'])
const approvalChallengeInput = z.object({
	runId: nonEmpty,
	decision: approvalDecision,
	candidateDigest: accessDigest,
	baselineDigest: accessDigest,
}).strict()
const completeApprovalInput = approvalChallengeInput.extend({ stepUp: stepUpAssertionSchema.optional() }).strict()
const createApprovalRequestInput = z.object({ kind: nonEmpty, input: jsonValueSchema }).strict()
const approvalRequestId = z.object({ id: nonEmpty }).strict()
const approvalRequestChallengeInput = z.object({ id: nonEmpty, decision: approvalDecision, inputDigest: accessDigest }).strict()
const decideApprovalRequestInput = approvalRequestChallengeInput.extend({ stepUp: stepUpAssertionSchema.optional() }).strict()
const createApprovalPlanInput = z.object({ appId: nonEmpty, env: nonEmpty, commitSha: z.string().regex(/^[0-9a-f]{40}$/) }).strict()
const pullRequestAccessInput = z.object({ appId: nonEmpty, env: nonEmpty, headSha: z.string().regex(/^[0-9a-f]{40}$/) }).strict()
const approvalPlanId = z.object({ id: nonEmpty }).strict()
const approvalPlanChallengeInput = z.object({
	id: nonEmpty,
	decision: approvalDecision,
	candidateDigest: accessDigest,
	baselineDigest: accessDigest,
}).strict()
const decideApprovalPlanInput = approvalPlanChallengeInput.extend({ stepUp: stepUpAssertionSchema.optional() }).strict()
const secretBody = z.object({
	name: nonEmpty,
	value: z.string(),
	env: nullableString,
})
const putSecretInput = z.object({ appId: nonEmpty, secret: secretBody })
const variableBody = z.object({
	name: nonEmpty,
	value: nonEmpty.refine(refuses(assertAppVarValue), `value must be a single line of at most ${APP_VAR_VALUE_MAX_LENGTH} characters`),
	env: nullableString,
	notSecret: z.boolean().optional(),
})
const putVariableInput = z.object({ appId: nonEmpty, variable: variableBody })
const secretValueInput = z.object({ appId: nonEmpty, name: nonEmpty, env: nullableString, value: z.string() })
const namespaceId = z.object({ namespaceId: nonEmpty })
const releaseClaimsInput = z.object({ namespaceId: nonEmpty, appId: nonEmpty, env: nonEmpty })
const namespaceBody = z.object({ id: nonEmpty, env: nonEmpty, exclusiveAppId: nullableString, target: providerEnvelopeSchema })
const adoptNamespaceInput = z.object({ namespaceId: nonEmpty, namespace: namespaceBody.omit({ id: true }) })
const updateNamespaceInput = z.object({ namespaceId: nonEmpty, namespace: z.object({ target: providerEnvelopeSchema }) })
const planNamespaceInput = z.object({
	id: nonEmpty,
	env: nonEmpty,
	preset: nonEmpty,
	exclusiveAppId: z.string().optional(),
	options: jsonValue.optional(),
})
const runListInput = z.object({
	appId: z.string().optional(),
	env: z.string().optional(),
	statuses: z.array(z.enum(['pending', 'running', 'awaiting_approval', 'succeeded', 'failed'])).min(1).max(5).optional(),
	before: z.string().optional(),
	limit: z.number().int().min(1).max(200).optional(),
})
const runId = z.object({ runId: nonEmpty })
const tailRunInput = z.object({ runId: nonEmpty, after: z.number().int().nonnegative().optional() })
const deployInput = z.object({ appId: nonEmpty, env: nonEmpty, ref: z.string().optional() })
const registerInput = z.object({
	id: nonEmpty,
	repoUrl: nonEmpty,
	env: nonEmpty,
	domain: nullableString,
	publicOrigin: nullableString,
	crossOrigins,
	triggerRef: nullableString,
	namespaceId: nullableString,
	target: providerEnvelopeSchema,
	artifact: providerEnvelopeSchema,
	...appOptionalFields,
})
const describeConnectorInput = z.object({
	consumer: nonEmpty,
	env: nonEmpty,
	app: nonEmpty,
	export: nonEmpty,
	version: z.number().int().positive(),
}).strict()
const githubOwner = z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/)
const githubRepositoryName = z.string().regex(/^[A-Za-z0-9._-]{1,100}$/)
const onboardingRepositoryInput = z.object({ owner: githubOwner, name: githubRepositoryName }).strict()
const sourceConnectionId = z.object({ connectionId: z.string().min(1).max(128) }).strict()
const sourceConnectionHandoffInput = z.object({
	connectionId: z.string().min(1).max(128),
	expiresInSeconds: z.number().int().min(HANDOFF_MIN_TTL_SECONDS).max(HANDOFF_MAX_TTL_SECONDS).optional(),
}).strict()
const sourceConnectionListInput = githubSourceConnectionListInputSchema
const startSourceConnectionInput = z.object({
	organization: githubOwner,
	ownerType: z.enum(['Organization', 'User']).optional(),
	appName: z.string().min(1).max(100),
	visibility: z.enum(['private', 'public']),
	repositories: z.array(z.object({ owner: githubOwner, name: githubRepositoryName }).strict()).max(100),
}).strict()

const MAIL_RULE_ANY = '*'
/** A view is read live, within one request. */
const DATA_VIEW_TIMEOUT_MS = 30_000
const MAIL_PAGE_SIZE = 50

const mailMessageState = z.enum(['held', 'queued', 'sending', 'sent', 'failed', 'unknown', 'dropped'])
const mailMessageListInput = z.object({ state: mailMessageState.optional(), scope: nonEmpty.optional(), cursor: nonEmpty.optional() }).strict()
const mailId = z.object({ id: nonEmpty }).strict()
const setMailRuleInput = z.object({
	scope: z.string().refine((scope) => scope === MAIL_RULE_ANY || parseAppEnvironmentId(scope) !== null, 'scope must be * or <app>@<env>'),
	domain: z.string().refine((domain) => domain === MAIL_RULE_ANY || isProxyHost(domain), 'domain must be * or a lowercase domain'),
	action: z.enum(['pass', 'hold', 'drop']),
}).strict()

const dataOperationId = z.object({ operationId: nonEmpty }).strict()
const dataEnvironment = appEnvironment.strict()
const setBackupScheduleInput = appEnvironment.extend({ daily: z.boolean() }).strict()

export const controlRpcRouter = createControlRpcRouter(buildControlRpcDeps)

export function createControlRpcRouter(
	buildDeps: (...args: Parameters<typeof buildControlRpcDeps>) => ControlRpcDeps,
): RpcRouterFor<ControlRpcContext, ControlRpcContract> {
	return rpc.router({
		installation: rpc.procedure.query(({ ctx }) => ({ provider: ctx.provider.id, secretValuesKeptBy: secretValuesKeptBy(ctx.provider) })),
		consoleAccess: rpc.procedure.query(({ ctx }) => consoleAccess(ctx.auth)),
		builderPairing: rpc.router({
			inspect: rpc.procedure.input(pairingProof).query(({ ctx, input }) => controlCall(() => inspectBuilderPairing(pairingContext(ctx), input))),
			approve: rpc.procedure.input(pairingProof).mutation(({ ctx, input }) => controlCall(() => approveBuilderPairing(pairingContext(ctx), input))),
			deny: rpc.procedure.input(pairingProof).mutation(({ ctx, input }) => controlCall(() => denyBuilderPairing(pairingContext(ctx), input))),
			listOwn: rpc.procedure.input(pairingList).query(({ ctx, input }) => controlCall(() => listOwnBuilderPairings(pairingContext(ctx), input))),
			revoke: rpc.procedure.input(pairingRevoke).mutation(({ ctx, input }) => controlCall(() => revokeBuilderPairing(pairingContext(ctx), input))),
		}),
		builderConnections: rpc.router({
			createReceipt: rpc.procedure.input(createReceiptInput).mutation(({ ctx, input }) =>
				controlCall(() => createBuilderConnectionReceipt(registryContext(ctx), pairingContext(ctx), input))
			),
			getReceipt: rpc.procedure.input(receiptAttemptId).query(({ ctx, input }) =>
				controlCall(() => getBuilderConnectionReceipt(registryContext(ctx), input.attemptId))
			),
		}),
		sourceConnection: rpc.router({
			list: rpc.procedure.input(sourceConnectionListInput).require(CONTROL_ACTIONS.SOURCE_CONNECTION_MANAGE).query(({ ctx, input }) =>
				controlCall(() => sourceConnectionList(sourceConnectionContext(ctx), input))
			),
			start: rpc.procedure.input(startSourceConnectionInput).require(CONTROL_ACTIONS.SOURCE_CONNECTION_MANAGE).mutation(({ ctx, input }) =>
				controlCall(() => startSourceConnection(sourceConnectionContext(ctx), input))
			),
			handoff: rpc.procedure.input(sourceConnectionHandoffInput).require(CONTROL_ACTIONS.SOURCE_CONNECTION_MANAGE).mutation((
				{ ctx, input },
			) => controlCall(() => mintSourceConnectionHandoff(sourceConnectionContext(ctx), input))),
			cancel: rpc.procedure.input(sourceConnectionId).require(CONTROL_ACTIONS.SOURCE_CONNECTION_MANAGE).mutation(({ ctx, input }) =>
				controlCall(() => cancelSourceConnection(sourceConnectionContext(ctx), input.connectionId))
			),
			verifyInstallation: rpc.procedure.input(sourceConnectionId).require(CONTROL_ACTIONS.SOURCE_CONNECTION_MANAGE).mutation(({ ctx, input }) =>
				controlCall(() => verifySourceInstallation(sourceConnectionContext(ctx), input.connectionId))
			),
			repair: rpc.procedure.input(sourceConnectionId).require(CONTROL_ACTIONS.SOURCE_CONNECTION_MANAGE).mutation(({ ctx, input }) =>
				controlCall(() => repairSourceConnection(sourceConnectionContext(ctx), input.connectionId))
			),
			reconcile: rpc.procedure.input(sourceConnectionId).require(CONTROL_ACTIONS.SOURCE_CONNECTION_MANAGE).mutation(({ ctx, input }) =>
				controlCall(() => reconcileSourceConnection(sourceConnectionContext(ctx), input.connectionId))
			),
			remove: rpc.procedure.input(sourceConnectionId).require(CONTROL_ACTIONS.SOURCE_CONNECTION_MANAGE).mutation(({ ctx, input }) =>
				controlCall(() => removeSourceConnection(sourceConnectionContext(ctx), input.connectionId))
			),
			setUserAuthorization: rpc.procedure.input(setUserAuthorizationInput).require(CONTROL_ACTIONS.SOURCE_CONNECTION_MANAGE).mutation((
				{ ctx, input },
			) =>
				controlCall(() =>
					setGitHubUserAuthorizationUseCase({
						repositories: buildDeps(ctx.env, ctx.provider, ctx.auth).repositories,
						auth: ctx.auth,
						admission: { request: ctx.request },
						source: ctx.sourceConnection,
						vault: () => vault(ctx.env),
					}, input)
				)
			),
		}),
		githubAccount: rpc.router({
			get: rpc.procedure.query(({ ctx }) => controlCall(() => getGitHubAccountUseCase(githubAccountContext(ctx)))),
			start: rpc.procedure.mutation(({ ctx }) => controlCall(() => startGitHubAccountLinkUseCase(githubAccountContext(ctx)))),
			complete: rpc.procedure.input(completeGitHubAccountLinkInput).mutation(({ ctx, input }) =>
				controlCall(() => completeGitHubAccountLinkUseCase(githubAccountContext(ctx), input))
			),
			unlink: rpc.procedure.mutation(({ ctx }) => controlCall(() => unlinkGitHubAccountUseCase(githubAccountContext(ctx)))),
		}),
		apps: rpc.router({
			repositories: rpc.router({
				list: rpc.procedure.require(CONTROL_ACTIONS.APP_MANAGE).query(({ ctx }) =>
					controlCall(() => listOnboardingRepositoriesUseCase({ ...registryContext(ctx), source: ctx.sourceConnection }))
				),
				inspect: rpc.procedure.input(onboardingRepositoryInput).require(CONTROL_ACTIONS.APP_MANAGE).query(({ ctx, input }) =>
					controlCall(() => inspectOnboardingRepositoryUseCase(registryContext(ctx), input))
				),
			}),
			list: rpc.procedure.require(CONTROL_ACTIONS.APP_MANAGE).query(({ ctx }) => controlCall(() => listAppsUseCase(registryContext(ctx)))),
			get: rpc.procedure.input(appId).require(CONTROL_ACTIONS.APP_MANAGE, ({ appId }) => appScope(appId)).query(({ ctx, input }) =>
				controlCall(() => getAppUseCase(registryContext(ctx), input.appId))
			),
			create: rpc.procedure.input(createAppInput).require(CONTROL_ACTIONS.APP_MANAGE).mutation(({ ctx, input }) =>
				controlCall(() => createAppUseCase(registryContext(ctx), input))
			),
			update: rpc.procedure.input(updateAppInput).require(CONTROL_ACTIONS.APP_MANAGE, ({ appId }) => appScope(appId)).mutation(({ ctx, input }) =>
				controlCall(() =>
					gated(
						ctx,
						{ kind: 'apps.update', category: 'registry', coordinates: { appId: input.appId, env: ALL_ENVIRONMENTS }, input: askedAppUpdate(input) },
						() => updateAppUseCase(registryContext(ctx), input.appId, input.app),
					)
				)
			),
			delete: rpc.procedure.input(appId).require(CONTROL_ACTIONS.APP_MANAGE, ({ appId }) => appScope(appId)).mutation(({ ctx, input }) =>
				controlCall(() => deleteAppUseCase(registryContext(ctx), input.appId))
			),
			environments: rpc.router({
				list: rpc.procedure.input(appId).require(CONTROL_ACTIONS.APP_MANAGE, ({ appId }) => appScope(appId)).query(({ ctx, input }) =>
					controlCall(() => listAppEnvsUseCase(registryContext(ctx), input.appId))
				),
				put: rpc.procedure.input(putEnvironmentInput).require(CONTROL_ACTIONS.APP_MANAGE, ({ appId }) => appScope(appId)).mutation(({ ctx, input }) =>
					controlCall(() =>
						gated(
							ctx,
							{ kind: 'apps.environments.put', category: 'registry', coordinates: { appId: input.appId, env: input.env }, input },
							() => putAppEnvUseCase(registryContext(ctx), input.appId, input.env, input.environment),
						)
					)
				),
				delete: rpc.procedure.input(appEnvironment).require(CONTROL_ACTIONS.APP_MANAGE, ({ appId }) => appScope(appId)).mutation(({ ctx, input }) =>
					controlCall(() => deleteAppEnvUseCase(registryContext(ctx), input.appId, input.env))
				),
				// `access.approve` is checked at the coordinates inside, with the human and origin rules (ADR-0050 §4).
				protect: rpc.procedure.input(protectEnvironmentInput).mutation(({ ctx, input }) =>
					controlCall(() => setEnvironmentProtectionUseCase(approvalContext(ctx), input))
				),
				protectChallenge: rpc.procedure.input(protectionChallengeInput).mutation(({ ctx, input }) =>
					controlCall(() => challengeProtectionUseCase(approvalContext(ctx), input))
				),
				// `access.approve` for the whole installation is checked inside, with the human rule (ADR-0109).
				setMcp: rpc.procedure.input(environmentMcpInput).mutation(({ ctx, input }) =>
					controlCall(() => setAppEnvMcpUseCase(registryContext(ctx), input))
				),
				rotateTokenKey: rpc.procedure.input(appEnvironment).require(CONTROL_ACTIONS.SECRET_MANAGE, ({ appId }) => appScope(appId)).mutation((
					{ ctx, input },
				) =>
					controlCall(() =>
						gated(
							ctx,
							{ kind: 'apps.environments.rotateTokenKey', category: 'secrets', coordinates: input, input },
							() => rotateTokenKeyUseCase(registryContext(ctx), input.appId, input.env, nowSeconds()),
						)
					)
				),
				suspend: rpc.procedure.input(appEnvironment).require(CONTROL_ACTIONS.APP_MANAGE, ({ appId }) => appScope(appId)).mutation(({ ctx, input }) =>
					controlCall(() =>
						gated(
							ctx,
							{ kind: 'apps.environments.suspend', category: 'data', coordinates: input, input },
							() => suspendAppEnvUseCase(suspensionContext(ctx), input.appId, input.env, nowSeconds()),
						)
					)
				),
				resume: rpc.procedure.input(appEnvironment).require(CONTROL_ACTIONS.APP_MANAGE, ({ appId }) => appScope(appId)).mutation(({ ctx, input }) =>
					controlCall(() =>
						gated(
							ctx,
							{ kind: 'apps.environments.resume', category: 'data', coordinates: input, input },
							() => resumeAppEnvUseCase(suspensionContext(ctx), input.appId, input.env, nowSeconds()),
						)
					)
				),
				// `deploy.read` at the coordinates, checked in the use case, so a denial is the 404 of an absent check.
				pullRequestAccess: rpc.router({
					get: rpc.procedure.input(pullRequestAccessInput).query(({ ctx, input }) =>
						controlCall(() => getPullRequestAccessUseCase({ repositories: buildDeps(ctx.env, ctx.provider, ctx.auth).repositories, auth: ctx.auth }, input))
					),
				}),
			}),
			secrets: rpc.router({
				list: rpc.procedure.input(appId).require(CONTROL_ACTIONS.SECRET_MANAGE, ({ appId }) => appScope(appId)).query(({ ctx, input }) =>
					controlCall(() => listAppSecretsUseCase(registryContext(ctx), input.appId))
				),
				put: rpc.procedure.input(putSecretInput).require(CONTROL_ACTIONS.SECRET_MANAGE, ({ appId }) => appScope(appId)).mutation(({ ctx, input }) =>
					controlCall(() =>
						gated(
							ctx,
							{ kind: 'apps.secrets.put', category: 'secrets', coordinates: layerCoordinates(input.appId, input.secret.env), input },
							() => putAppSecretUseCase(vaultContext(ctx), input.appId, input.secret),
						)
					)
				),
				delete: rpc.procedure.input(appNamedValue).require(CONTROL_ACTIONS.SECRET_MANAGE, ({ appId }) => appScope(appId)).mutation(({ ctx, input }) =>
					controlCall(() =>
						gated(
							ctx,
							{ kind: 'apps.secrets.delete', category: 'secrets', coordinates: layerCoordinates(input.appId, input.env), input },
							() => deleteAppSecretUseCase(vaultContext(ctx), input.appId, input.name, input.env ?? null),
						)
					)
				),
			}),
			variables: rpc.router({
				list: rpc.procedure.input(appId).require(CONTROL_ACTIONS.APP_MANAGE, ({ appId }) => appScope(appId)).query(({ ctx, input }) =>
					controlCall(() => listAppVarsUseCase(registryContext(ctx), input.appId))
				),
				put: rpc.procedure.input(putVariableInput).require(CONTROL_ACTIONS.APP_MANAGE, ({ appId }) => appScope(appId)).mutation(({ ctx, input }) =>
					controlCall(() =>
						gated(
							ctx,
							{ kind: 'apps.variables.put', category: 'variables', coordinates: layerCoordinates(input.appId, input.variable.env), input },
							() => putAppVarUseCase(registryContext(ctx), input.appId, input.variable),
						)
					)
				),
				delete: rpc.procedure.input(appNamedValue).require(CONTROL_ACTIONS.APP_MANAGE, ({ appId }) => appScope(appId)).mutation(({ ctx, input }) =>
					controlCall(() =>
						gated(
							ctx,
							{ kind: 'apps.variables.delete', category: 'variables', coordinates: layerCoordinates(input.appId, input.env), input },
							() => deleteAppVarUseCase(registryContext(ctx), input.appId, input.name, input.env ?? null),
						)
					)
				),
			}),
		}),
		fleet: rpc.router({
			list: rpc.procedure
				.require(CONTROL_ACTIONS.APP_MANAGE)
				.require(CONTROL_ACTIONS.DEPLOY_READ)
				.require(CONTROL_ACTIONS.NAMESPACE_MANAGE)
				.query(({ ctx }) => controlCall(() => listFleetUseCase(buildDeps(ctx.env, ctx.provider, ctx.auth)))),
		}),
		vault: rpc.router({
			set: rpc.procedure.input(secretValueInput).require(CONTROL_ACTIONS.SECRET_MANAGE, ({ appId }) => appScope(appId)).mutation(({ ctx, input }) =>
				controlCall(() =>
					gated(
						ctx,
						{ kind: 'vault.set', category: 'secrets', coordinates: layerCoordinates(input.appId, input.env), input },
						() => setAppSecretValueUseCase(vaultContext(ctx), input.appId, input.name, { value: input.value, env: input.env ?? null }),
					)
				)
			),
			rotate: rpc.procedure.input(secretValueInput).require(CONTROL_ACTIONS.SECRET_MANAGE, ({ appId }) => appScope(appId)).mutation(({ ctx, input }) =>
				controlCall(() =>
					gated(
						ctx,
						{ kind: 'vault.rotate', category: 'secrets', coordinates: layerCoordinates(input.appId, input.env), input },
						() => rotateAppSecretValueUseCase(vaultContext(ctx), input.appId, input.name, { value: input.value, env: input.env ?? null }),
					)
				)
			),
			delete: rpc.procedure.input(appNamedValue).require(CONTROL_ACTIONS.SECRET_MANAGE, ({ appId }) => appScope(appId)).mutation(({ ctx, input }) =>
				controlCall(() =>
					gated(
						ctx,
						{ kind: 'vault.delete', category: 'secrets', coordinates: layerCoordinates(input.appId, input.env), input },
						() => deleteAppSecretUseCase(vaultContext(ctx), input.appId, input.name, input.env ?? null),
					)
				)
			),
		}),
		providerBackups: rpc.procedure.require(CONTROL_ACTIONS.NAMESPACE_MANAGE).query(({ ctx }) =>
			controlCall(() => listProviderBackupsUseCase(namespaceContext(ctx)))
		),
		dataJurisdiction: rpc.router({
			setting: rpc.procedure.require(CONTROL_ACTIONS.NAMESPACE_MANAGE).query(({ ctx }) =>
				controlCall(() => dataJurisdictionSettingUseCase(namespaceContext(ctx)))
			),
			read: rpc.procedure.require(CONTROL_ACTIONS.NAMESPACE_MANAGE).query(({ ctx }) =>
				controlCall(() => readDataJurisdictionUseCase(namespaceContext(ctx)))
			),
			exceptions: rpc.procedure.input(appId).require(CONTROL_ACTIONS.DEPLOY_READ, ({ appId }) => appScope(appId)).query(({ ctx, input }) =>
				controlCall(() => applicationExceptionsUseCase(namespaceContext(ctx), input.appId))
			),
		}),
		namespaces: rpc.router({
			list: rpc.procedure.require(CONTROL_ACTIONS.NAMESPACE_MANAGE).query(({ ctx }) => controlCall(() => listNamespacesUseCase(namespaceContext(ctx)))),
			get: rpc.procedure.input(namespaceId).require(CONTROL_ACTIONS.NAMESPACE_MANAGE).query(({ ctx, input }) =>
				controlCall(() => getNamespaceUseCase(namespaceContext(ctx), input.namespaceId))
			),
			plan: rpc.procedure.input(planNamespaceInput).require(CONTROL_ACTIONS.NAMESPACE_MANAGE).query(({ ctx, input }) =>
				controlCall(() => planNamespaceUseCase(namespaceContext(ctx), input))
			),
			create: rpc.procedure.input(namespaceBody).require(CONTROL_ACTIONS.NAMESPACE_MANAGE).mutation(({ ctx, input }) =>
				controlCall(() => createNamespaceUseCase(namespaceContext(ctx), input))
			),
			adopt: rpc.procedure.input(adoptNamespaceInput).require(CONTROL_ACTIONS.NAMESPACE_MANAGE).mutation(({ ctx, input }) =>
				controlCall(() => adoptNamespaceUseCase(namespaceContext(ctx), input.namespaceId, input.namespace))
			),
			reconcile: rpc.procedure.input(namespaceId).require(CONTROL_ACTIONS.NAMESPACE_MANAGE).mutation(({ ctx, input }) =>
				controlCall(() => reconcileNamespaceUseCase(namespaceContext(ctx), input.namespaceId))
			),
			update: rpc.procedure.input(updateNamespaceInput).require(CONTROL_ACTIONS.NAMESPACE_MANAGE).mutation(({ ctx, input }) =>
				controlCall(() => updateNamespaceUseCase(namespaceContext(ctx), input.namespaceId, input.namespace))
			),
			remove: rpc.procedure.input(namespaceId).require(CONTROL_ACTIONS.NAMESPACE_MANAGE).mutation(({ ctx, input }) =>
				controlCall(() => removeNamespaceUseCase(namespaceContext(ctx), input.namespaceId))
			),
			republishAll: rpc.procedure.require(CONTROL_ACTIONS.NAMESPACE_MANAGE).mutation(({ ctx }) =>
				controlCall(() => republishAllNamespacesUseCase(namespaceContext(ctx)))
			),
			releaseClaims: rpc.procedure.input(releaseClaimsInput).require(CONTROL_ACTIONS.NAMESPACE_MANAGE).mutation(({ ctx, input }) =>
				controlCall(() => releaseNamespaceClaimsUseCase(namespaceContext(ctx), input))
			),
		}),
		runs: rpc.router({
			list: rpc.procedure.input(runListInput).query(({ ctx, input }) => controlCall(() => listRunsUseCase(runsContext(ctx), input))),
			latestFailures: rpc.procedure.query(({ ctx }) => controlCall(() => listLatestFailedRunsUseCase(runsContext(ctx)))),
			get: rpc.procedure.input(runId).query(({ ctx, input }) => controlCall(() => getRunUseCase(runsContext(ctx), input.runId))),
			log: rpc.procedure.input(runId).query(({ ctx, input }) => controlCall(() => getRunLogUseCase(runsContext(ctx), input.runId))),
			tail: rpc.procedure.input(tailRunInput).query(({ ctx, input }) =>
				controlCall(() => tailRunLogUseCase(runsContext(ctx), input.runId, input.after ?? 0))
			),
			cancel: rpc.procedure.input(runId).mutation(({ ctx, input }) => controlCall(() => cancelRunUseCase(runsContext(ctx), input.runId))),
		}),
		approvals: rpc.router({
			list: rpc.procedure.query(({ ctx }) => controlCall(() => listApprovalsUseCase(approvalContext(ctx)))),
			get: rpc.procedure.input(runId).query(({ ctx, input }) => controlCall(() => getApprovalUseCase(approvalContext(ctx), input.runId))),
			complete: rpc.procedure.input(completeApprovalInput).mutation(({ ctx, input }) =>
				controlCall(() => completeApprovalUseCase(approvalContext(ctx), input))
			),
			challenge: rpc.procedure.input(approvalChallengeInput).mutation(({ ctx, input }) =>
				controlCall(() => challengeApprovalUseCase(approvalContext(ctx), input))
			),
			// The right to ask, to read and to decide is checked inside, per request kind and at its coordinates (ADR-0083 §8).
			requests: rpc.router({
				create: rpc.procedure.input(createApprovalRequestInput).mutation(({ ctx, input }) =>
					controlCall(() => createApprovalRequestUseCase(approvalRequestContext(ctx), input))
				),
				get: rpc.procedure.input(approvalRequestId).query(({ ctx, input }) =>
					controlCall(() => getApprovalRequestUseCase(approvalRequestContext(ctx), input.id))
				),
				list: rpc.procedure.query(({ ctx }) => controlCall(() => listApprovalRequestsUseCase(approvalRequestContext(ctx)))),
				decide: rpc.procedure.input(decideApprovalRequestInput).mutation(({ ctx, input }) =>
					controlCall(() => decideApprovalRequestUseCase(approvalRequestContext(ctx), input))
				),
				challenge: rpc.procedure.input(approvalRequestChallengeInput).mutation(({ ctx, input }) =>
					controlCall(() => challengeApprovalRequestUseCase(approvalRequestContext(ctx), input))
				),
				fetchKey: rpc.procedure.input(approvalRequestId).mutation(({ ctx, input }) =>
					controlCall(() => fetchApprovalRequestKeyUseCase({ ...approvalRequestContext(ctx), background: ctx.env.WAIT_UNTIL }, input.id))
				),
				raw: rpc.procedure.input(approvalRequestId).query(({ ctx, input }) =>
					controlCall(() => getApprovalRequestRawUseCase(approvalRequestContext(ctx), input.id))
				),
			}),
			// The right to plan, to read and to decide is checked inside, at the plan's coordinates (ADR-0050 §5).
			plans: rpc.router({
				create: rpc.procedure.input(createApprovalPlanInput).mutation(({ ctx, input }) =>
					controlCall(() => createApprovalPlanUseCase(approvalPlanContext(ctx), input))
				),
				get: rpc.procedure.input(approvalPlanId).query(({ ctx, input }) => controlCall(() => getApprovalPlanUseCase(approvalPlanContext(ctx), input.id))),
				list: rpc.procedure.query(({ ctx }) => controlCall(() => listApprovalPlansUseCase(approvalPlanContext(ctx)))),
				decide: rpc.procedure.input(decideApprovalPlanInput).mutation(({ ctx, input }) =>
					controlCall(() => decideApprovalPlanUseCase(approvalPlanContext(ctx), input))
				),
				challenge: rpc.procedure.input(approvalPlanChallengeInput).mutation(({ ctx, input }) =>
					controlCall(() => challengeApprovalPlanUseCase(approvalPlanContext(ctx), input))
				),
				revoke: rpc.procedure.input(approvalPlanId).mutation(({ ctx, input }) =>
					controlCall(() => revokeApprovalPlanUseCase(approvalPlanContext(ctx), input.id))
				),
			}),
		}),
		deploy: rpc.procedure.input(deployInput).mutation(({ ctx, input }) => controlCall(() => triggerDeployUseCase(runsContext(ctx), input))),
		// A caller who may only ask for it (`access.request` at the id) has every registration stored as a request.
		register: rpc.procedure.input(registerInput).mutation(({ ctx, input }) =>
			controlCall(() => {
				const registers = ctx.auth.can(CONTROL_ACTIONS.APP_MANAGE)
				const asks = !isConsolePerson(ctx.auth, { request: ctx.request }) && ctx.auth.can(CONTROL_ACTIONS.ACCESS_REQUEST, appScope(input.id))
				if (!registers && !asks) fail(403, `not authorized: registering an application needs global \`${CONTROL_ACTIONS.APP_MANAGE}\``)
				return gated(
					ctx,
					{
						kind: 'register',
						category: 'registry',
						coordinates: { appId: input.id, env: input.env },
						input,
						...(registers ? {} : { alwaysWaits: true }),
					},
					() => registerAppUseCase(registryContext(ctx), input),
				)
			})
		),
		connectors: rpc.router({
			describe: rpc.procedure.input(describeConnectorInput).require(CONTROL_ACTIONS.DEPLOY_READ, ({ consumer }) => appScope(consumer)).query((
				{ ctx, input },
			) =>
				controlCall(async () => {
					const description = await describeConnector(buildDeps(ctx.env, ctx.provider, ctx.auth).repositories.registry, input)
					return description ?? fail(404, `${input.app}@${input.env} has approved no export ${input.export}@${input.version} for ${input.consumer}`)
				})
			),
		}),
		mail: rpc.router({
			messages: rpc.router({
				list: rpc.procedure.input(mailMessageListInput).query(({ ctx, input }) => controlCall(() => listMailMessages(mailContext(ctx), input))),
				get: rpc.procedure.input(mailId).query(({ ctx, input }) => controlCall(() => getMailMessage(mailContext(ctx), input.id))),
				release: rpc.procedure.input(mailId).require(CONTROL_ACTIONS.MAIL_MANAGE).mutation(({ ctx, input }) =>
					controlCall(() => releaseHeldMailMessage(mailContext(ctx), input.id))
				),
				drop: rpc.procedure.input(mailId).require(CONTROL_ACTIONS.MAIL_MANAGE).mutation(({ ctx, input }) =>
					controlCall(() => dropHeldMailMessage(mailContext(ctx), input.id))
				),
				requeue: rpc.procedure.input(mailId).require(CONTROL_ACTIONS.MAIL_MANAGE).mutation(({ ctx, input }) =>
					controlCall(() => requeueFinalMailMessage(mailContext(ctx), input.id))
				),
			}),
			rules: rpc.router({
				list: rpc.procedure.require(CONTROL_ACTIONS.MAIL_MANAGE).query(({ ctx }) =>
					controlCall(async () => ({ items: (await mailContext(ctx).repositories.mailRules.list()).map(toMailRuleDto) }))
				),
				set: rpc.procedure.input(setMailRuleInput).require(CONTROL_ACTIONS.MAIL_MANAGE).mutation(({ ctx, input }) =>
					controlCall(() => setMailRule(mailContext(ctx), input))
				),
				remove: rpc.procedure.input(mailId).require(CONTROL_ACTIONS.MAIL_MANAGE).mutation(({ ctx, input }) =>
					controlCall(async () => {
						const { mailRules, registry } = mailContext(ctx).repositories
						const removed = await changingMailRules(registry.namespaceLocks(), new AbortController().signal, (held) => mailRules.remove(input.id, held()))
						if (!removed) {
							const there = (await mailRules.list()).some((rule) => rule.id === input.id)
							fail(there ? 409 : 404, there ? 'another mail rule is being changed; try again' : 'mail rule not found')
						}
						return { ok: true }
					})
				),
			}),
		}),
		// An application environment's data (ADR-0069 §2): `data.read` and `data.manage` at the coordinates, hidden as 404
		// like runs; `data.content.read` as a global grant only.
		data: rpc.router({
			environments: rpc.procedure.query(({ ctx }) => controlCall(() => listDataEnvironmentsUseCase(dataContext(ctx)))),
			operations: rpc.router({
				list: rpc.procedure.input(dataOperationListInputSchema).query(({ ctx, input }) =>
					controlCall(() => listDataOperationsUseCase(dataContext(ctx), input))
				),
				get: rpc.procedure.input(dataOperationId).query(({ ctx, input }) =>
					controlCall(() => getDataOperationUseCase(dataContext(ctx), input.operationId))
				),
				recovery: rpc.procedure.input(dataEnvironment).query(({ ctx, input }) => controlCall(() => readDataRecoveryUseCase(dataContext(ctx), input))),
			}),
			view: rpc.procedure.input(dataEnvironment).query(({ ctx, input }) => controlCall(() => readDataViewUseCase(dataContext(ctx), input))),
			content: rpc.procedure.input(dataEnvironment).query(({ ctx, input }) => controlCall(() => readDataContentUseCase(dataContext(ctx), input))),
			start: rpc.procedure.input(startDataOperationInputSchema).mutation(({ ctx, input }) =>
				controlCall(async () => {
					await requireDataEnvironment(dataContext(ctx), CONTROL_ACTIONS.DATA_MANAGE, input.appId, input.env)
					return gated(
						ctx,
						{
							kind: 'data.start',
							category: 'data',
							coordinates: { appId: input.appId, env: input.env },
							input,
							...(input.kind === 'import' ? { alwaysWaits: true as const } : {}),
						},
						() => startDataOperationUseCase(dataContext(ctx), input),
					)
				})
			),
			recover: rpc.procedure.input(recoverDataOperationInputSchema).mutation(({ ctx, input }) =>
				controlCall(async () => {
					await requireDataEnvironment(dataContext(ctx), CONTROL_ACTIONS.DATA_MANAGE, input.appId, input.env)
					return gated(
						ctx,
						{ kind: 'data.recover', category: 'data', coordinates: { appId: input.appId, env: input.env }, input },
						() => recoverDataOperationUseCase(dataContext(ctx), input),
					)
				})
			),
			// An import's upload (ADR-0099): two presigned PUTs into the environment's files bucket, under `data.manage`.
			imports: rpc.router({
				upload: rpc.procedure.input(dataEnvironment).mutation(({ ctx, input }) =>
					controlCall(() => dataImportUploadUseCase({ ...dataContext(ctx), signal: ctx.request.signal }, input))
				),
			}),
			// The installation's and every application's databases, and an environment's consistent backups by id, for a copy
			// outside the account: a global grant, never a preset's, and no approval gate, so a scheduled copy under a key
			// holding only `data.dump` runs unattended.
			dump: rpc.procedure.input(dataDumpInputSchema).require(CONTROL_ACTIONS.DATA_DUMP).mutation(({ ctx, input }) =>
				controlCall(() => {
					const deps = buildDeps(ctx.env, ctx.provider, ctx.auth)
					return dataDumpUseCase({
						repositories: deps.repositories,
						provider: deps.provider,
						auth: ctx.auth,
						signal: ctx.request.signal,
						...(ctx.provider.filesRelocation === undefined ? {} : { files: ctx.provider.filesRelocation }),
						...(ctx.provider.dumpUploads === undefined ? {} : { dumpUploads: ctx.provider.dumpUploads }),
					}, input)
				})
			),
			backups: rpc.router({
				list: rpc.procedure.input(dataOperationListInputSchema).query(({ ctx, input }) => controlCall(() => listBackupsUseCase(dataContext(ctx), input))),
				schedule: rpc.procedure.input(dataEnvironment).query(({ ctx, input }) => controlCall(() => readBackupScheduleUseCase(dataContext(ctx), input))),
				setSchedule: rpc.procedure.input(setBackupScheduleInput).mutation(({ ctx, input }) =>
					controlCall(async () => {
						await requireDataEnvironment(dataContext(ctx), CONTROL_ACTIONS.DATA_MANAGE, input.appId, input.env)
						return gated(
							ctx,
							{ kind: 'data.backups.setSchedule', category: 'data', coordinates: { appId: input.appId, env: input.env }, input },
							() => setBackupScheduleUseCase(dataContext(ctx), input),
						)
					})
				),
			}),
		}),
	})

	/** A non-person's write of a category a protected environment judges meets the gate first (ADR-0083 §3, D8). */
	function gated<T>(ctx: ControlRpcContext, write: DirectWrite, apply: () => Promise<T>): Promise<T> {
		return gateDirectWrite(approvalRequestContext(ctx), write, apply)
	}

	function dataContext(ctx: ControlRpcContext): DataUseCaseContext {
		const deps = buildDeps(ctx.env, ctx.provider, ctx.auth)
		const runDeps = deps.runDeps
		return {
			repositories: deps.repositories,
			auth: ctx.auth,
			...(deps.lock === undefined ? {} : { lock: deps.lock }),
			...(deps.opsTransport === undefined ? {} : { ops: deps.opsTransport }),
			...(runDeps === undefined ? {} : { deploys: async () => operationDeploys(await runDeps()) }),
			...(ctx.provider.filesRelocation === undefined ? {} : { files: ctx.provider.filesRelocation }),
			...(ctx.provider.dumpUploads === undefined ? {} : { dumpUploads: ctx.provider.dumpUploads }),
			...(ctx.provider.databaseExports === undefined ? {} : { databaseExports: ctx.provider.databaseExports }),
			admission: { request: ctx.request },
		}
	}

	function pairingContext(ctx: ControlRpcContext): BuilderPairingContext {
		const deps = buildDeps(ctx.env, ctx.provider, ctx.auth)
		const iam = deps.builderPairingIam ?? ctx.env.IAM
		if (iam === undefined) fail(503, 'builder pairing unavailable')
		return { iam, auth: ctx.auth, request: ctx.request, repositories: deps.repositories }
	}

	function registryContext(ctx: ControlRpcContext): RegistryUseCaseContext {
		const deps = buildDeps(ctx.env, ctx.provider, ctx.auth)
		return {
			repositories: deps.repositories,
			provider: deps.provider,
			auth: ctx.auth,
			signal: ctx.request.signal,
			reservedHosts: reservedInstallationHosts(ctx.env),
			...(deps.catalogChanged === undefined ? {} : { catalogChanged: deps.catalogChanged }),
			...(deps.namespaceProxyChanged === undefined ? {} : { namespaceProxyChanged: deps.namespaceProxyChanged }),
			...(deps.commits === undefined ? {} : { commits: deps.commits }),
			...(deps.grantApproval === undefined ? {} : { grantApproval: deps.grantApproval }),
			admission: { request: ctx.request },
		}
	}

	function suspensionContext(ctx: ControlRpcContext): SuspensionUseCaseContext {
		const deps = buildDeps(ctx.env, ctx.provider, ctx.auth)
		return {
			...registryContext(ctx),
			...(deps.lock === undefined || deps.opsTransport === undefined ? {} : { maintenance: { lock: deps.lock, ops: deps.opsTransport } }),
		}
	}

	function namespaceContext(ctx: ControlRpcContext): NamespaceUseCaseContext {
		const deps = buildDeps(ctx.env, ctx.provider, ctx.auth)
		return {
			repositories: deps.repositories,
			provider: deps.provider,
			auth: ctx.auth,
			signal: ctx.request.signal,
			queue: deps.queue,
			...(deps.namespaceProxyChanged === undefined ? {} : { namespaceProxyChanged: deps.namespaceProxyChanged }),
			...(deps.brand === undefined ? {} : { brand: deps.brand }),
		}
	}

	function runsContext(ctx: ControlRpcContext): RunsUseCaseContext {
		const deps = buildDeps(ctx.env, ctx.provider, ctx.auth)
		const consoleOrigin = controlPublicOrigin(ctx.env)
		return {
			repositories: deps.repositories,
			queue: deps.queue,
			logs: deps.logs,
			cancel: deps.cancelRun,
			auth: ctx.auth,
			admission: { request: ctx.request },
			signal: ctx.request.signal,
			...(deps.commits === undefined ? {} : { commits: deps.commits }),
			...(consoleOrigin === undefined ? {} : { consoleOrigin }),
		}
	}

	function approvalContext(ctx: ControlRpcContext): ApprovalUseCaseContext {
		const deps = buildDeps(ctx.env, ctx.provider, ctx.auth)
		if (deps.lock === undefined) fail(503, 'approvals unavailable')
		return {
			repositories: deps.repositories,
			auth: ctx.auth,
			queue: deps.queue,
			lock: deps.lock,
			runLogs: ctx.env.RUN_LOGS,
			request: ctx.request,
			...(deps.grantApproval === undefined ? {} : { grantApproval: deps.grantApproval }),
			...passkeyStepUp(ctx),
		}
	}

	function githubAccountContext(ctx: ControlRpcContext): GitHubAccountContext {
		const consoleOrigin = controlPublicOrigin(ctx.env)
		return {
			repositories: buildDeps(ctx.env, ctx.provider, ctx.auth).repositories,
			auth: ctx.auth,
			admission: { request: ctx.request },
			vault: () => vault(ctx.env),
			...githubAccountLinksDeps(ctx.env),
			...(consoleOrigin === undefined ? {} : { consoleOrigin }),
		}
	}

	function approvalPlanContext(ctx: ControlRpcContext): ApprovalPlanContext {
		const deps = buildDeps(ctx.env, ctx.provider, ctx.auth)
		const consoleOrigin = controlPublicOrigin(ctx.env)
		const runDeps = deps.runDeps
		// Only a new plan reads a commit, so the deploy dependencies are built for that call alone.
		const readCommit: PlanCommitReader | undefined = runDeps === undefined ? undefined : async (app, appEnv, commitSha) => {
			const commits = (await runDeps()).commits
			if (commits === undefined) fail(503, 'Control has no commit source to read the commit from, so no plan can be made')
			return planCommitReader({ repositories: deps.repositories, provider: deps.provider, commits })(app, appEnv, commitSha)
		}
		return {
			repositories: deps.repositories,
			auth: ctx.auth,
			admission: { request: ctx.request },
			...(readCommit === undefined ? {} : { readCommit }),
			...(consoleOrigin === undefined ? {} : { consoleOrigin }),
			...passkeyStepUp(ctx),
		}
	}

	function approvalRequestContext(ctx: ControlRpcContext): ApprovalRequestContext {
		return controlApprovalRequestContext(buildDeps(ctx.env, ctx.provider, ctx.auth), ctx)
	}

	function mailContext(ctx: ControlRpcContext): MailUseCaseContext {
		const deps = buildDeps(ctx.env, ctx.provider, ctx.auth)
		return { repositories: deps.repositories, auth: ctx.auth, ...(deps.mailRelay === undefined ? {} : { mailRelay: deps.mailRelay }) }
	}

	function vaultContext(ctx: ControlRpcContext): VaultUseCaseContext {
		const deps = buildDeps(ctx.env, ctx.provider, ctx.auth)
		return {
			repositories: deps.repositories,
			provider: deps.provider,
			auth: ctx.auth,
			...(deps.vault === undefined ? {} : { vault: deps.vault }),
		}
	}
}

/**
 * What an approval request is created, read and decided through: the RPC's `approvals.requests.*` and its gated writes,
 * and MCP's `request_change`, so a kind finds the same data operations, deploys and IAM in both.
 */
export function controlApprovalRequestContext(
	deps: ControlRpcDeps,
	ctx: Pick<ControlRpcContext, 'env' | 'auth' | 'request'>,
): ApprovalRequestContext {
	const runDeps = deps.runDeps
	const consoleOrigin = controlPublicOrigin(ctx.env)
	const { iamSchema } = iamSchemaDeps(ctx.env)
	return {
		repositories: deps.repositories,
		provider: deps.provider,
		auth: ctx.auth,
		admission: { request: ctx.request },
		reservedHosts: reservedInstallationHosts(ctx.env),
		...(deps.vault === undefined ? {} : { vault: deps.vault }),
		...(deps.catalogChanged === undefined ? {} : { catalogChanged: deps.catalogChanged }),
		...(deps.namespaceProxyChanged === undefined ? {} : { namespaceProxyChanged: deps.namespaceProxyChanged }),
		...(deps.lock === undefined ? {} : { lock: deps.lock }),
		...(deps.lock === undefined || deps.opsTransport === undefined ? {} : { maintenance: { lock: deps.lock, ops: deps.opsTransport } }),
		...(runDeps === undefined ? {} : { deploys: async () => operationDeploys(await runDeps()) }),
		...(deps.grantApproval === undefined ? {} : { grantApproval: deps.grantApproval }),
		...(deps.commits === undefined ? {} : { commits: deps.commits }),
		queue: deps.queue,
		...(deps.mailRelay === undefined ? {} : { mailRelay: deps.mailRelay }),
		...(consoleOrigin === undefined ? {} : { consoleOrigin }),
		...passkeyStepUp(ctx),
		...iamGrantsDeps(ctx.env),
		...(iamSchema === undefined ? {} : { iamSchema }),
		...approverIam(ctx),
		...operationsReaderDeps(ctx.env),
		...approverOperations(ctx),
	}
}

/** The approver's passkey step-up, through IAM's admin transport with the console token this call carries. */
function passkeyStepUp(ctx: Pick<ControlRpcContext, 'env' | 'request'>): { stepUp?: PasskeyStepUpPort } {
	const port = ctx.env.IAM_ADMIN === undefined ? null : iamPasskeyStepUp(ctx.env.IAM_ADMIN, ctx.request)
	return port === null ? {} : { stepUp: port }
}

/** IAM as the person in the console: what they administer there, and the grant an approved agent's request makes as them. */
function approverIam(ctx: Pick<ControlRpcContext, 'env' | 'request'>): { iamApprover?: IamApprover } {
	const approver = ctx.env.IAM_ADMIN === undefined ? null : consoleIamApprover(ctx.env.IAM_ADMIN, ctx.request)
	return approver === null ? {} : { iamApprover: approver }
}

/** Operations as the person in the console, over the transport of the console's Operations gateway. */
function approverOperations(ctx: Pick<ControlRpcContext, 'env' | 'request'>): { operationsApprover?: OperationsApprover } {
	const approver = ctx.env.OPERATIONS === undefined ? null : operationsApprover(ctx.env.OPERATIONS, ctx.request)
	return approver === null ? {} : { operationsApprover: approver }
}

function sourceConnectionContext(ctx: ControlRpcContext) {
	return { env: ctx.env, source: ctx.sourceConnection, auth: ctx.auth, request: ctx.request }
}

/**
 * An `apps.update` as its request asks for it: a `null` build field keeps the stored value, as an absent one does, so it
 * is left out rather than stored as a value the request kind does not take; a `null` binding or owner removes it.
 */
function askedAppUpdate(input: z.infer<typeof updateAppInput>): JsonValue {
	const app: Record<string, JsonValue> = {}
	for (const [field, value] of Object.entries(input.app)) {
		if (value === undefined || (value === null && field !== 'githubInstallationId' && field !== 'ownerId')) continue
		app[field] = value
	}
	return { appId: input.appId, app }
}

/** Apply domain value constraints at the RPC input boundary. */
function refuses(assert: (value: string) => void): (value: string) => boolean {
	return (value) => {
		try {
			assert(value)
			return true
		} catch {
			return false
		}
	}
}

async function controlCall<T>(run: () => Promise<T>): Promise<T> {
	try {
		return await run()
	} catch (cause) {
		if (isStructuralError(cause)) throw cause
		console.error('control RPC request failed')
		throw new HttpError(500, 'internal', 'internal error')
	}
}

interface MailUseCaseContext {
	readonly repositories: ControlRepositories
	readonly auth: AuthContext
	/** Absent where no dispatcher runs (the Worker): a release or a requeue answers 503 there. */
	readonly mailRelay?: Pick<MailRelay, 'queue' | 'sender'>
}

/**
 * Whether the caller reads the messages of `sender`: an application's at its app or environment, an installation
 * service's only globally. A sender that is neither is no one's to read.
 */
function readsMailOf(auth: AuthContext, sender: string): boolean {
	if (isInstallationSender(sender)) return auth.can(CONTROL_ACTIONS.MAIL_READ)
	const coordinates = parseAppEnvironmentId(sender)
	return coordinates !== null && canAtCoordinates(auth, CONTROL_ACTIONS.MAIL_READ, coordinates.app, coordinates.env)
}

/** As `runs.list`: the whole list needs a global `mail.read`; one sender's, the grant that reads that sender. */
async function listMailMessages(c: MailUseCaseContext, input: z.infer<typeof mailMessageListInput>): Promise<CursorList<MailMessageDto>> {
	const allowed = input.scope === undefined ? c.auth.can(CONTROL_ACTIONS.MAIL_READ) : readsMailOf(c.auth, input.scope)
	if (!allowed) fail(403, `not authorized: ${CONTROL_ACTIONS.MAIL_READ}`)
	const rows = await c.repositories.mailMessages.list({
		...(input.state === undefined ? {} : { state: input.state }),
		...(input.scope === undefined ? {} : { sender: input.scope }),
		...(input.cursor === undefined ? {} : { before: input.cursor }),
		limit: MAIL_PAGE_SIZE,
	})
	const last = rows.at(-1)
	return { items: rows.map(toMailMessageDto), nextCursor: rows.length === MAIL_PAGE_SIZE && last !== undefined ? last.id : null }
}

async function getMailMessage(c: MailUseCaseContext, id: string): Promise<MailMessageDetailDto> {
	const row = await c.repositories.mailMessages.get(id)
	if (row === null || !readsMailOf(c.auth, row.sender)) fail(404, 'mail message not found')
	return {
		...toMailMessageDto(row),
		content: await mailContentOf(c.auth, c.repositories.mailMessages, row),
		requeueable: c.mailRelay !== undefined && mayRequeueMail(row, c.mailRelay.sender),
	}
}

/** An installation service's mail carries one-time links (enrollment, password reset), so no caller reads it (ADR-0019 §8). */
async function mailContentOf(auth: AuthContext, messages: MailMessageRepository, row: MailMessageRow): Promise<MailContentDto> {
	if (isInstallationSender(row.sender) || !auth.can(CONTROL_ACTIONS.MAIL_CONTENT_READ)) return { kind: 'withheld' }
	const content = await messages.content(row)
	if (content === null) return { kind: 'purged' }
	const parsed = parsePlatformMailRequest(JSON.parse(content))
	if (!parsed.ok) throw new Error('stored mail content does not parse')
	const { to, subject, text, html, replyTo, fromName, unsubscribeUrl, broadcast, attachments } = parsed.message
	return {
		kind: 'present',
		message: {
			to,
			subject,
			text,
			...(html === undefined ? {} : { html }),
			...(replyTo === undefined ? {} : { replyTo }),
			...(fromName === undefined ? {} : { fromName }),
			...(unsubscribeUrl === undefined ? {} : { unsubscribeUrl }),
			...(broadcast === true ? { broadcast: true } : {}),
			attachments: (attachments ?? []).map((attachment) => ({
				filename: attachment.filename,
				contentType: attachment.contentType,
				bytes: attachment.content.byteLength,
			})),
		},
	}
}

async function releaseHeldMailMessage(c: MailUseCaseContext, id: string): Promise<MailMessageDto> {
	if (c.mailRelay === undefined) fail(503, 'the mail relay is unavailable')
	const released = await releaseMailMessage({ messages: c.repositories.mailMessages, queue: c.mailRelay.queue }, id, runActor(c.auth), nowSeconds())
	return await decidedMailMessage(c, id, released)
}

async function dropHeldMailMessage(c: MailUseCaseContext, id: string): Promise<MailMessageDto> {
	const dropped = await c.repositories.mailMessages.drop(id, runActor(c.auth), nowSeconds())
	return await decidedMailMessage(c, id, dropped)
}

async function requeueFinalMailMessage(c: MailUseCaseContext, id: string): Promise<MailMessageDto> {
	if (c.mailRelay === undefined) fail(503, 'the mail relay is unavailable')
	const deps = { messages: c.repositories.mailMessages, queue: c.mailRelay.queue, sender: c.mailRelay.sender }
	const requeued = await requeueMailMessage(deps, id, runActor(c.auth), nowSeconds())
	return await decidedMailMessage(c, id, requeued, 'the message is not failed, or unknown over an idempotent transport, with its content kept')
}

/** The message after a decision; `decided` false means it was not in a state the decision takes, or does not exist. */
async function decidedMailMessage(
	c: MailUseCaseContext,
	id: string,
	decided: boolean,
	conflict = 'the message is not held',
): Promise<MailMessageDto> {
	const row = await c.repositories.mailMessages.get(id)
	if (row === null) fail(404, 'mail message not found')
	if (!decided) fail(409, conflict)
	return toMailMessageDto(row)
}

/** A rule's scope names an application environment that exists, so a typo cannot leave a rule that never matches. */
async function setMailRule(c: MailUseCaseContext, input: z.infer<typeof setMailRuleInput>): Promise<MailRuleDto> {
	const coordinates = parseAppEnvironmentId(input.scope)
	if (coordinates !== null && (await c.repositories.registry.getAppEnv(coordinates.app, coordinates.env)) === null) {
		fail(400, `no application environment ${input.scope}`)
	}
	const { mailRules, registry } = c.repositories
	const rule = { id: uuidv7(), ...input }
	const row = await changingMailRules(registry.namespaceLocks(), new AbortController().signal, (held) => mailRules.upsert(rule, nowSeconds(), held()))
	return toMailRuleDto(row ?? fail(409, 'another mail rule is being changed; try again'))
}

async function listDataOperationsUseCase(c: DataUseCaseContext, input: DataOperationListInput): Promise<CursorList<DataOperationDto>> {
	await requireDataEnvironment(c, CONTROL_ACTIONS.DATA_READ, input.appId, input.env)
	const limit = input.limit ?? DATA_OPERATION_MAX_PAGE_SIZE
	const items = await listDataOperations(c, input, { ...(input.before === undefined ? {} : { before: input.before }), limit })
	const last = items.at(-1)
	return { items, nextCursor: items.length === limit && last !== undefined ? last.id : null }
}

/** Newest first; a dump past its retention is listed as expired. */
async function listBackupsUseCase(c: DataUseCaseContext, input: DataOperationListInput): Promise<CursorList<DataBackupDto>> {
	await requireDataEnvironment(c, CONTROL_ACTIONS.DATA_READ, input.appId, input.env)
	const limit = input.limit ?? DATA_OPERATION_MAX_PAGE_SIZE
	const items = await listBackups(c, input, { ...(input.before === undefined ? {} : { before: input.before }), limit }, nowSeconds())
	const last = items.at(-1)
	return { items, nextCursor: items.length === limit && last !== undefined ? last.id : null }
}

async function readBackupScheduleUseCase(c: DataUseCaseContext, input: { appId: string; env: string }): Promise<DataBackupScheduleDto> {
	await requireDataEnvironment(c, CONTROL_ACTIONS.DATA_READ, input.appId, input.env)
	await refuseOperatorDatabase(c.repositories, input.appId, input.env)
	return toBackupScheduleDto(input, await c.repositories.backups.getSchedule(input.appId, input.env))
}

/** The recovery target Control resolves over every record, so a console never searches its own page of operations for it. */
async function readDataRecoveryUseCase(c: DataUseCaseContext, input: { appId: string; env: string }): Promise<DataRecoveryDto> {
	await requireDataEnvironment(c, CONTROL_ACTIONS.DATA_READ, input.appId, input.env)
	const found = await recoveryTarget(c, input)
	if (found === null) return { operation: null, resolutions: [], stoppedBy: null }
	return {
		operation: toDataOperationDto(found.operation),
		resolutions: found.resolutions,
		stoppedBy: found.stoppedBy === null ? null : toDataOperationDto(found.stoppedBy),
	}
}

async function getDataOperationUseCase(c: DataUseCaseContext, id: string): Promise<DataOperationDto> {
	const row = await c.repositories.dataOperations.get(id)
	if (row === null || !canAtCoordinates(c.auth, CONTROL_ACTIONS.DATA_READ, row.app_id, row.env)) fail(404, 'data operation not found')
	return toDataOperationDto(row)
}

/** The allowlisted projection: an answer that carries content is refused, never passed on. */
async function readDataViewUseCase(c: DataUseCaseContext, input: { appId: string; env: string }): Promise<OpsView> {
	await requireDataEnvironment(c, CONTROL_ACTIONS.DATA_READ, input.appId, input.env)
	const inspection = await inspectData(c, input, false)
	if (inspection.content) fail(502, 'the environment answered a metadata request with content')
	return inspection.view
}

/** A global `data.content.read` only: any narrower grant gets the same 404 as an environment that does not exist. */
async function readDataContentUseCase(c: DataUseCaseContext, input: { appId: string; env: string }): Promise<OpsContentView> {
	if (!c.auth.can(CONTROL_ACTIONS.DATA_CONTENT_READ) || (await c.repositories.registry.getAppEnv(input.appId, input.env)) === null) {
		fail(404, 'app env not found')
	}
	const inspection = await inspectData(c, input, true)
	if (!inspection.content) fail(502, 'the environment answered a content request without content')
	return inspection.view
}

async function inspectData(c: DataUseCaseContext, target: { appId: string; env: string }, content: boolean): Promise<OpsInspection> {
	if (c.ops === undefined) fail(503, 'data operations unavailable')
	await refuseOperatorDatabase(c.repositories, target.appId, target.env)
	const { object } = await recordedObjects(c, target)
	const answer = await c.ops.inspect(target, { object, content }, AbortSignal.timeout(DATA_VIEW_TIMEOUT_MS))
	if (answer.kind === 'unavailable') failUnavailable(answer.reason)
	return answer.value
}

function toMailMessageDto(row: MailMessageRow): MailMessageDto {
	return {
		id: row.id,
		sender: row.sender,
		recipientDomain: row.recipient_domain,
		state: row.state,
		ruleId: row.rule_id,
		decidedBy: row.decided_by,
		attempts: row.attempts,
		nextAttemptAt: row.next_attempt_at,
		providerMessageId: row.provider_message_id,
		errorCode: row.error_code,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	}
}

function toMailRuleDto(row: MailRuleRow): MailRuleDto {
	return { id: row.id, scope: row.scope, domain: row.domain, action: row.action, createdAt: row.created_at, updatedAt: row.updated_at }
}

function nowSeconds(): number {
	return Math.floor(Date.now() / 1000)
}
