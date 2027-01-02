import { type AuthContext, ForbiddenError, initRpc, type RpcRouterFor, toErrorResponse, UnauthorizedError } from '@fabrika/app'
import { permits, scopedValues, WORKLOAD_KINDS } from '@fabrika/auth-core'
import { recipientPublicKeySchema } from '@fabrika/control-contract'
import {
	AGENT_WRITE_GATES,
	CREDENTIALS_MODES,
	type IamAdminRpcContract,
	MAX_ACCOUNTS,
	MAX_SIGN_IN_APPS,
	OAUTH_CLIENT_PROVIDERS,
	PASSWORD_MAX_LENGTH,
	PASSWORD_MIN_LENGTH_FLOOR,
} from '@fabrika/iam-contract'
import { installationBrandSchema } from '@fabrika/proxy-core/brand'
import { z } from 'zod'
import type { IamAppContext } from '../app'
import { logError } from '../log'
import { stepUpBindingSchema } from '../passkeys'
import { recordAdminAccess, rpcProcedureOf } from './access'
import { changeAppRole, grantAppRole, listAdministeredApps, listAppPeople, listRoleHolders, revokeAppRole } from './app-people'
import { listConnections, revokeConnection } from './connections'
import {
	deleteExternalAppUseCase,
	deleteOAuthClientUseCase,
	getExternalAppUseCase,
	listExternalAppsUseCase,
	listOAuthClientsUseCase,
	putExternalAppUseCase,
	putOAuthClientUseCase,
} from './external-apps'
import { gitHubAccountOfUseCase, gitHubReviewersUseCase, linkGitHubAccountUseCase, unlinkGitHubAccountUseCase } from './github-accounts'
import {
	decideGrantRequestUseCase,
	type GrantRequester,
	listGrantRequestsUseCase,
	listOwnGrantRequestsUseCase,
	setGrantApprovalUseCase,
	withdrawOwnGrantRequestUseCase,
} from './grant-requests'
import type { AdminContext } from './handlers'
import { adminUseCases } from './handlers'
import { issuePasskeyChallenge, listPasskeysOf, resetPasskeys, verifyPasskeyChallenge } from './passkeys'
import { ADMIN_ACTION, extractCredentials, IAM_APP, resolveAdmin } from './router'
import { listScopeValuesUseCase } from './scope-values'
import { administrationOf } from './user-admin'

const t = initRpc<IamAppContext>()
const nonEmpty = z.string().min(1)
const optionalNullableString = z.string().nullable().optional()

const appInput = z.object({ app: nonEmpty })
const pageInput = { before: z.string().optional(), limit: z.number().finite().optional() }
const principalIdInput = z.object({ principalId: nonEmpty })
const issuePasswordActionInput = z.object({ principalId: nonEmpty, app: nonEmpty.optional() })
const shareLinkIdInput = z.object({ id: nonEmpty })
const authorization = {
	roleKey: nonEmpty.optional(),
	permissions: z.array(nonEmpty).optional(),
	scopeType: optionalNullableString,
	scopeValue: optionalNullableString,
	scopeValues: z.array(z.string()).optional(),
	app: optionalNullableString,
	expiresAt: z.number().finite().optional().nullable(),
}
const policy = {
	name: nonEmpty,
	description: z.string().optional(),
	permissions: z.array(nonEmpty),
}
// The caller's statement, recorded in the audit row: bounded so a caller cannot fill the row with it.
const approvalRequestSchema = z.object({
	id: nonEmpty.max(200),
	requester: z.object({ id: nonEmpty.max(200), label: z.string().max(500), clientId: nonEmpty.max(2048).optional() }),
})
const requestedPolicyChange = { expected: z.object(policy), approvalRequest: approvalRequestSchema }
const sendLinkInput = issuePasswordActionInput.extend({ email: nonEmpty.optional(), approvalRequest: approvalRequestSchema.optional() })
const grantSchema = z.object({ principalId: nonEmpty, ...authorization, approvalRequest: approvalRequestSchema.optional() })
const redirectUris = z.array(z.string())
const metadataUrl = z.string().nullable().optional()
// GitHub's numeric user id, and a login as GitHub allows one: 1–39 letters, digits and hyphens.
const githubUserId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
const githubLogin = z.string().min(1).max(39).regex(/^[A-Za-z0-9-]+$/)
const shareGrantSchema = z.object({
	action: nonEmpty,
	scope: z.object({ type: nonEmpty, value: nonEmpty }).nullable().optional(),
})

// A procedure without `.require(ADMIN_ACTION)` is open to a user administrator too (ADR-0058): `context` admits only a
// caller with an administration, and the use case applies the user-admin rules (`user-admin.ts`).
export const adminRpcRouter: RpcRouterFor<IamAppContext, IamAdminRpcContract> = t.router({
	me: t.procedure.query(({ ctx }) => adminUseCases.me(context(ctx))),
	principals: t.router({
		list: t.procedure
			.input(
				z.object({
					type: z.enum(['user', 'service']).optional(),
					status: z.enum(['invited', 'active', 'disabled']).optional(),
					q: z.string().optional(),
					email: z.string().optional(),
					...pageInput,
				}).default({}),
			)
			.query(({ ctx, input }) => adminUseCases.listPrincipals(context(ctx), input)),
		get: t.procedure.input(principalIdInput).query(({ ctx, input }) => adminUseCases.getPrincipal(context(ctx), input)),
		invite: t.procedure
			.input(z.object({
				email: nonEmpty,
				affiliation: z.enum(['internal', 'external']).optional(),
				emailSignIn: z.boolean().optional(),
				approvalRequest: approvalRequestSchema.optional(),
			}))
			.mutation(({ ctx, input }) => adminUseCases.invitePrincipal(context(ctx), input)),
		update: t.procedure
			.input(z.object({ principalId: nonEmpty, disabled: z.boolean(), approvalRequest: approvalRequestSchema.optional() }))
			.mutation(({ ctx, input }) => adminUseCases.updatePrincipal(context(ctx), input)),
		promote: t.procedure
			.input(principalIdInput.extend({ approvalRequest: approvalRequestSchema.optional() }))
			.require(ADMIN_ACTION)
			.mutation(({ ctx, input }) => adminUseCases.promotePrincipal(context(ctx), input)),
		accounts: t.procedure
			.input(z.object({ emails: z.array(nonEmpty).max(MAX_ACCOUNTS), principalId: nonEmpty.optional(), mailsFor: nonEmpty.optional() }))
			.require(ADMIN_ACTION)
			.query(({ ctx, input }) => adminUseCases.accounts(context(ctx), input)),
		// Permanent, so an installation administrator's alone, as promotion is.
		erase: t.procedure
			.input(principalIdInput)
			.require(ADMIN_ACTION)
			.mutation(({ ctx, input }) => adminUseCases.erasePrincipal(context(ctx), input)),
	}),
	// Revoking a PARENT already cascades to every app session derived from it, so `revoke` is one
	// call and never a sweep — see `SessionRepository.revokeSessionById`.
	sessions: t.router({
		list: t.procedure
			.input(z.object({ principalId: nonEmpty, signInsOnly: z.boolean().optional(), ...pageInput }))
			.query(({ ctx, input }) => adminUseCases.listSessions(context(ctx), input)),
		revoke: t.procedure
			.input(z.object({ id: nonEmpty }))
			.mutation(({ ctx, input }) => adminUseCases.revokeSession(context(ctx), input)),
		revokeAll: t.procedure
			.input(principalIdInput)
			.mutation(({ ctx, input }) => adminUseCases.revokeSessionsForPrincipal(context(ctx), input)),
	}),
	passwords: t.router({
		issueEnrollment: t.procedure
			.input(sendLinkInput)
			.mutation(({ ctx, input }) => adminUseCases.issuePasswordEnrollment(context(ctx), input)),
		issueReset: t.procedure
			.input(issuePasswordActionInput)
			.mutation(({ ctx, input }) => adminUseCases.issuePasswordReset(context(ctx), input)),
		disable: t.procedure
			.input(principalIdInput)
			.mutation(({ ctx, input }) => adminUseCases.disablePassword(context(ctx), input)),
	}),
	emailSignIn: t.router({
		get: t.procedure.query(({ ctx }) => adminUseCases.getEmailSignIn(context(ctx))),
		enable: t.procedure
			.input(principalIdInput)
			.mutation(({ ctx, input }) => adminUseCases.enableEmailSignIn(context(ctx), input)),
		disable: t.procedure
			.input(principalIdInput)
			.mutation(({ ctx, input }) => adminUseCases.disableEmailSignIn(context(ctx), input)),
		enableExternals: t.procedure
			.input(z.object({ expected: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }).strict())
			.require(ADMIN_ACTION)
			.mutation(({ ctx, input }) => adminUseCases.enableExternalsEmailSignIn(context(ctx), input)),
		send: t.procedure
			.input(sendLinkInput)
			.mutation(({ ctx, input }) => adminUseCases.sendSignInLink(context(ctx), input)),
	}),
	grants: t.router({
		create: t.procedure.input(grantSchema).mutation(({ ctx, input }) => adminUseCases.createGrant(context(ctx), input)),
		update: t.procedure.input(z.object({ id: nonEmpty, ...authorization, approvalRequest: approvalRequestSchema.optional() }).omit({ app: true }))
			.mutation(({ ctx, input }) => adminUseCases.updateGrant(context(ctx), input)),
		delete: t.procedure.input(z.object({ id: nonEmpty, approvalRequest: approvalRequestSchema.optional() }))
			.mutation(({ ctx, input }) => adminUseCases.deleteGrant(context(ctx), input)),
		atApp: t.procedure.input(appInput).query(({ ctx, input }) => adminUseCases.listGrantsAtApp(context(ctx), input)),
	}),
	// No `iam.admin` here: an administrator of each request's application decides it (ADR-0083), a person in a session.
	grantRequests: t.router({
		list: t.procedure.input(z.object({ app: nonEmpty.optional() }).default({})).query(({ ctx, input }) => {
			const requester = ownRequester(ctx)
			return requester === null ? listGrantRequestsUseCase(context(ctx), input) : listOwnGrantRequestsUseCase(requester, input)
		}),
		decide: t.procedure
			.input(z.object({ id: nonEmpty, decision: z.enum(['approve', 'reject']) }))
			.mutation(({ ctx, input }) => {
				const requester = ownRequester(ctx)
				return requester === null
					? decideGrantRequestUseCase(context(ctx), ctx.admin?.type === 'user' && ctx.admin.session, input)
					: withdrawOwnGrantRequestUseCase(requester, input)
			}),
	}),
	// Control's, with the provisioning key: an application environment's grant gate, `credentials` mode and `agentWrite` gate.
	grantApproval: t.router({
		set: t.procedure
			.input(
				z.object({
					app: nonEmpty,
					required: z.boolean(),
					revision: z.number().int().nonnegative(),
					credentials: z.enum(CREDENTIALS_MODES).optional(),
					agentWrite: z.enum(AGENT_WRITE_GATES).optional(),
				}).strict(),
			)
			.require(ADMIN_ACTION)
			.mutation(({ ctx, input }) => setGrantApprovalUseCase(context(ctx), input)),
	}),
	// Control's, with the provisioning key: a person's GitHub account, which Control proves before it links it (ADR-0083).
	githubAccounts: t.router({
		link: t.procedure
			.input(z.object({ principalId: nonEmpty, githubUserId, login: githubLogin }).strict())
			.require(ADMIN_ACTION)
			.mutation(({ ctx, input }) => linkGitHubAccountUseCase(context(ctx), input)),
		unlink: t.procedure
			.input(principalIdInput.strict())
			.require(ADMIN_ACTION)
			.mutation(({ ctx, input }) => unlinkGitHubAccountUseCase(context(ctx), input)),
		of: t.procedure.input(principalIdInput.strict()).require(ADMIN_ACTION).query(({ ctx, input }) => gitHubAccountOfUseCase(context(ctx), input)),
		reviewers: t.procedure
			.input(z.object({ githubUserIds: z.array(githubUserId).min(1).max(100), app: nonEmpty }).strict())
			.require(ADMIN_ACTION)
			.query(({ ctx, input }) => gitHubReviewersUseCase(context(ctx), input)),
	}),
	// A person who grants at the application asks it for a dimension's values (ADR-0085 §4); a mutation, because it
	// issues a short-lived key and records it.
	scopeValues: t.router({
		list: t.procedure
			.input(z.object({ app: nonEmpty, scopeType: nonEmpty }))
			.mutation(({ ctx, input }) => listScopeValuesUseCase(context(ctx), input)),
	}),
	apps: t.router({
		list: t.procedure.query(({ ctx }) => adminUseCases.listApps(context(ctx))),
		getSchema: t.procedure.input(appInput).query(({ ctx, input }) => adminUseCases.getAppSchema(context(ctx), input)),
		setReturnOrigins: t.procedure
			.input(z.object({ app: nonEmpty, origins: z.array(nonEmpty) }))
			.require(ADMIN_ACTION)
			.mutation(({ ctx, input }) => adminUseCases.setReturnOrigins(context(ctx), input)),
		signIns: t.procedure
			.input(z.object({ apps: z.array(nonEmpty).max(MAX_SIGN_IN_APPS) }))
			.query(({ ctx, input }) => adminUseCases.listAppSignIns(context(ctx), input)),
	}),
	connections: t.router({
		list: t.procedure.input(z.object({ principalId: nonEmpty, ...pageInput })).require(ADMIN_ACTION)
			.query(({ ctx, input }) => listConnections(context(ctx), input)),
		revoke: t.procedure.input(z.object({ id: nonEmpty })).require(ADMIN_ACTION)
			.mutation(({ ctx, input }) => revokeConnection(context(ctx), input)),
	}),
	roles: t.router({
		list: t.procedure
			.input(z.object({ app: optionalNullableString }))
			.query(({ ctx, input }) => adminUseCases.listRoles(context(ctx), input)),
	}),
	// Where IAM sends people's identity: an installation administrator's decision (ADR-0089), never a user administrator's.
	externalApps: t.router({
		list: t.procedure.require(ADMIN_ACTION).query(({ ctx }) => listExternalAppsUseCase(context(ctx))),
		get: t.procedure.input(appInput).require(ADMIN_ACTION).query(({ ctx, input }) => getExternalAppUseCase(context(ctx), input)),
		put: t.procedure
			.input(
				z.object({
					app: nonEmpty,
					name: z.string(),
					resource: nonEmpty,
					roles: z.array(z.object({ key: z.string(), name: z.string() }).strict()).nullable().optional(),
					clients: z.array(z.object({ clientId: nonEmpty, redirectUris, metadataUrl }).strict()),
				}).strict(),
			)
			.require(ADMIN_ACTION)
			.mutation(({ ctx, input }) => putExternalAppUseCase(context(ctx), input)),
		delete: t.procedure.input(appInput).require(ADMIN_ACTION).mutation(({ ctx, input }) => deleteExternalAppUseCase(context(ctx), input)),
	}),
	// The writes are the provisioning key's alone: an authoring client's tokens reach `/mcp` (ADR-0089 §3).
	oauthClients: t.router({
		list: t.procedure.require(ADMIN_ACTION).query(({ ctx }) => listOAuthClientsUseCase(context(ctx))),
		put: t.procedure
			.input(z.object({ clientId: nonEmpty, label: z.enum(OAUTH_CLIENT_PROVIDERS), redirectUris, metadataUrl }).strict())
			.require(ADMIN_ACTION)
			.mutation(({ ctx, input }) => putOAuthClientUseCase(context(ctx), input)),
		delete: t.procedure
			.input(z.object({ clientId: nonEmpty }).strict())
			.require(ADMIN_ACTION)
			.mutation(({ ctx, input }) => deleteOAuthClientUseCase(context(ctx), input)),
	}),
	policies: t.router({
		list: t.procedure.input(appInput).query(({ ctx, input }) => adminUseCases.listPolicies(context(ctx), input)),
		create: t.procedure
			.input(z.object({ app: nonEmpty, policy: z.object({ key: nonEmpty, ...policy }), approvalRequest: approvalRequestSchema.optional() }))
			.require(ADMIN_ACTION)
			.mutation(({ ctx, input }) => adminUseCases.createPolicy(context(ctx), input)),
		update: t.procedure
			.input(z.object({ app: nonEmpty, key: nonEmpty, policy: z.object(policy), ...z.object(requestedPolicyChange).partial().shape }))
			.require(ADMIN_ACTION)
			.mutation(({ ctx, input }) => adminUseCases.updatePolicy(context(ctx), input)),
		delete: t.procedure
			.input(z.object({ app: nonEmpty, key: nonEmpty }))
			.require(ADMIN_ACTION)
			.mutation(({ ctx, input }) => adminUseCases.deletePolicy(context(ctx), input)),
		updateRequested: t.procedure
			.input(z.object({ app: nonEmpty, key: nonEmpty, policy: z.object(policy), ...requestedPolicyChange }))
			.require(ADMIN_ACTION)
			.mutation(({ ctx, input }) => adminUseCases.updatePolicy(context(ctx), input)),
		deleteRequested: t.procedure
			.input(z.object({ app: nonEmpty, key: nonEmpty, ...requestedPolicyChange }))
			.require(ADMIN_ACTION)
			.mutation(({ ctx, input }) => adminUseCases.deletePolicy(context(ctx), input)),
	}),
	apiKeys: t.router({
		list: t.procedure.input(z.object(pageInput).default({})).require(ADMIN_ACTION).query(({ ctx, input }) =>
			adminUseCases.listApiKeys(context(ctx), input)
		),
		get: t.procedure.input(principalIdInput).require(ADMIN_ACTION).query(({ ctx, input }) => adminUseCases.getApiKey(context(ctx), input)),
		provision: t.procedure
			.input(z.object({ label: nonEmpty, type: z.literal('service'), ...authorization }))
			.require(ADMIN_ACTION)
			.mutation(({ ctx, input }) => adminUseCases.provisionApiKey(context(ctx), input)),
		provisionRequested: t.procedure
			.input(z.object({
				label: nonEmpty.max(200),
				app: nonEmpty,
				permissions: z.array(nonEmpty).min(1).max(50),
				scopeType: z.string().min(1).nullable(),
				scopeValue: z.string().min(1).nullable(),
				expiresAt: z.number().int(),
				recipient: recipientPublicKeySchema,
				approvalRequest: approvalRequestSchema,
			}))
			.require(ADMIN_ACTION)
			.mutation(({ ctx, input }) => adminUseCases.provisionRequestedApiKey(context(ctx), input)),
		requested: t.procedure
			.input(z.object({ approvalRequestId: nonEmpty.max(200) }))
			.require(ADMIN_ACTION)
			.query(({ ctx, input }) => adminUseCases.requestedApiKey(context(ctx), input)),
		requestedFetched: t.procedure
			.input(z.object({ approvalRequestId: nonEmpty.max(200) }))
			.require(ADMIN_ACTION)
			.mutation(({ ctx, input }) => adminUseCases.requestedApiKeyFetched(context(ctx), input)),
		rotate: t.procedure
			.input(z.object({ principalId: nonEmpty, expiresAt: z.number().finite().nullable().optional() }))
			.require(ADMIN_ACTION)
			.mutation(({ ctx, input }) => adminUseCases.rotateApiKey(context(ctx), input)),
		revoke: t.procedure.input(principalIdInput).require(ADMIN_ACTION).mutation(({ ctx, input }) => adminUseCases.revokeApiKey(context(ctx), input)),
	}),
	workloads: t.router({
		issueKey: t.procedure
			.input(
				z.object({ app: nonEmpty, kind: z.enum(WORKLOAD_KINDS), name: nonEmpty, expiresAt: z.number().int(), keep: nonEmpty.nullable() }),
			)
			.require(ADMIN_ACTION)
			.mutation(({ ctx, input }) => adminUseCases.issueWorkloadKey(context(ctx), input)),
		revokeKeys: t.procedure
			.input(z.object({ app: nonEmpty, kind: z.enum(WORKLOAD_KINDS), name: nonEmpty, through: nonEmpty.nullable().optional() }))
			.require(ADMIN_ACTION)
			.mutation(({ ctx, input }) => adminUseCases.revokeWorkloadKeys(context(ctx), input)),
	}),
	membershipKeys: t.router({
		issue: t.procedure
			.input(z.object({ app: nonEmpty, expiresAt: z.number().int(), keep: nonEmpty.nullable() }))
			.require(ADMIN_ACTION)
			.mutation(({ ctx, input }) => adminUseCases.issueMembershipKey(context(ctx), input)),
	}),
	shareLinks: t.router({
		list: t.procedure
			.input(z.object({ app: nonEmpty.optional(), includeRevoked: z.boolean().optional(), ...pageInput }).default({}))
			.require(ADMIN_ACTION)
			.query(({ ctx, input }) => adminUseCases.listShareLinks(context(ctx), input)),
		issue: t.procedure
			.input(z.object({
				app: nonEmpty,
				grants: z.array(shareGrantSchema),
				label: z.string().optional(),
				expiresAt: z.number().finite(),
			}))
			.require(ADMIN_ACTION)
			.mutation(({ ctx, input }) => adminUseCases.createShareLink(context(ctx), input)),
		revoke: t.procedure.input(shareLinkIdInput).require(ADMIN_ACTION).mutation(({ ctx, input }) => adminUseCases.revokeShareLink(context(ctx), input)),
	}),
	audit: t.router({
		list: t.procedure
			.input(z.object({
				resourceType: z.string().optional(),
				resourceId: z.string().optional(),
				principalId: z.string().optional(),
				subjectPrincipalId: z.string().optional(),
				action: z.string().optional(),
				changesOnly: z.boolean().optional(),
				requestId: z.string().optional(),
				before: z.string().optional(),
				limit: z.number().finite().optional(),
			}))
			.require(ADMIN_ACTION)
			.query(({ ctx, input }) => adminUseCases.listAudit(context(ctx), input)),
		listAuthLog: t.procedure
			.input(z.object({
				principalId: z.string().optional(),
				requestId: z.string().optional(),
				decision: z.enum(['allow', 'deny']).optional(),
				before: z.string().optional(),
				limit: z.number().finite().optional(),
			}))
			.require(ADMIN_ACTION)
			.query(({ ctx, input }) => adminUseCases.listAuthLog(context(ctx), input)),
	}),
	terminals: t.router({
		list: t.procedure
			.input(z.object(pageInput).default({}))
			.require(ADMIN_ACTION)
			.query(({ ctx, input }) => adminUseCases.listTerminals(context(ctx), input)),
		setProfile: t.procedure
			.input(z.object({
				terminalId: nonEmpty,
				label: z.string(),
				sessionTtl: z.number().int(),
				asserters: z.array(z.object({ app: nonEmpty, ceiling: z.array(nonEmpty) })),
			}))
			.require(ADMIN_ACTION)
			.mutation(({ ctx, input }) => adminUseCases.setTerminalProfile(context(ctx), input)),
		revoke: t.procedure
			.input(z.object({ terminalId: nonEmpty }))
			.require(ADMIN_ACTION)
			.mutation(({ ctx, input }) => adminUseCases.revokeTerminal(context(ctx), input)),
	}),
	// No `iam.admin` here: each use case authorizes the application's own `members.manage`, held globally there.
	appPeople: t.router({
		apps: t.procedure.query(({ ctx }) => listAdministeredApps(ctx)),
		list: t.procedure.input(z.object({ app: nonEmpty, after: nonEmpty.optional() })).query(({ ctx, input }) => listAppPeople(ctx, input)),
		holders: t.procedure.input(appInput).query(({ ctx, input }) => listRoleHolders(ctx, input)),
		grant: t.procedure
			.input(z.object({ app: nonEmpty, role: nonEmpty, email: nonEmpty }))
			.mutation(({ ctx, input }) => grantAppRole(ctx, input)),
		revoke: t.procedure
			.input(z.object({ app: nonEmpty, role: nonEmpty, principalId: nonEmpty }))
			.mutation(({ ctx, input }) => revokeAppRole(ctx, input)),
		change: t.procedure
			.input(z.object({ app: nonEmpty, principalId: nonEmpty, from: nonEmpty, to: nonEmpty }))
			.mutation(({ ctx, input }) => changeAppRole(ctx, input)),
	}),
	// The installation's own setting: `iam.admin` only, also to read it. Control reads it with the provisioning key.
	brand: t.router({
		get: t.procedure.require(ADMIN_ACTION).query(({ ctx }) => adminUseCases.getInstallationBrand(context(ctx))),
		set: t.procedure
			.input(z.object({ brand: installationBrandSchema }))
			.require(ADMIN_ACTION)
			.mutation(({ ctx, input }) => adminUseCases.setInstallationBrand(context(ctx), input)),
		clear: t.procedure.require(ADMIN_ACTION).mutation(({ ctx }) => adminUseCases.clearInstallationBrand(context(ctx))),
	}),
	// The installation's own setting too: `iam.admin` only, also to read it. The use case holds it to the runtime's floor.
	passwordPolicy: t.router({
		get: t.procedure.require(ADMIN_ACTION).query(({ ctx }) => adminUseCases.getPasswordPolicy(context(ctx))),
		set: t.procedure
			.input(z.object({ minLength: z.number().int().min(PASSWORD_MIN_LENGTH_FLOOR).max(PASSWORD_MAX_LENGTH) }).strict())
			.require(ADMIN_ACTION)
			.mutation(({ ctx, input }) => adminUseCases.setPasswordPolicy(context(ctx), input)),
	}),
	// The installation's SCIM token: `iam.admin` in a signed-in session only, also to read it (ADR-0091).
	scim: t.router({
		get: t.procedure.require(ADMIN_ACTION).query(({ ctx }) => adminUseCases.getScimSettings(context(ctx))),
		rotateToken: t.procedure.require(ADMIN_ACTION).mutation(({ ctx }) => adminUseCases.rotateScimToken(context(ctx))),
		revokeToken: t.procedure.require(ADMIN_ACTION).mutation(({ ctx }) => adminUseCases.revokeScimToken(context(ctx))),
	}),
	// A person's authenticator: `iam.admin` only, to read and to reset. The reset is the operator's path for a lost phone.
	secondFactor: t.router({
		get: t.procedure.input(principalIdInput).require(ADMIN_ACTION).query(({ ctx, input }) => adminUseCases.getSecondFactor(context(ctx), input)),
		reset: t.procedure
			.input(principalIdInput)
			.require(ADMIN_ACTION)
			.mutation(({ ctx, input }) => adminUseCases.resetSecondFactor(context(ctx), input)),
	}),
	// The step-up seam: no `iam.admin`, a person in a signed-in session only (`admin/passkeys.ts`), which Control's gateway
	// reaches with the approver's console token. A person manages their own passkeys on IAM's account page. `listOf` and
	// `reset` are an installation administrator's, the reset being the path for a person who lost every passkey.
	passkeys: t.router({
		challenge: t.procedure.input(z.object({ binding: stepUpBindingSchema })).mutation(({ ctx, input }) => issuePasskeyChallenge(ctx, input)),
		verify: t.procedure
			.input(z.object({ binding: stepUpBindingSchema, challengeId: z.string().min(1).max(64) }))
			.mutation(({ ctx, input }) => verifyPasskeyChallenge(ctx, input)),
		listOf: t.procedure.input(principalIdInput).require(ADMIN_ACTION).query(({ ctx, input }) => listPasskeysOf(context(ctx), input)),
		reset: t.procedure
			.input(principalIdInput)
			.require(ADMIN_ACTION)
			.mutation(({ ctx, input }) => resetPasskeys(context(ctx), input)),
	}),
})

/** Resolve the admin behind an `/admin/rpc` request, then run `next` with it on `ctx`; anyone else is refused. */
export const adminRpcAuth = async (request: Request, ctx: IamAppContext, next: () => Promise<Response>): Promise<Response> => {
	try {
		const credentials = extractCredentials(request, ctx.requestId)
		const resolution = await resolveAdmin(ctx.services, ctx.env, credentials)
		if (!resolution.ok) {
			if (resolution.status === 401) {
				const loginUrl = credentials.bearer === null ? createLoginUrl(ctx.services.config.issuer) : undefined
				return toErrorResponse(new UnauthorizedError(resolution.reason, loginUrl === undefined ? undefined : { loginUrl }))
			}
			return toErrorResponse(new ForbiddenError(resolution.reason))
		}

		ctx.admin = resolution.admin
		ctx.auth = authContext(resolution.admin)
		// Every request of an administrator is recorded before it runs, reads included. A caller without an administration
		// reaches no procedure but `appPeople.*`, its own grant requests and its own passkeys, so it used no privileged access.
		if (administrationOf(resolution.admin) !== null) {
			const access = { method: request.method, route: '/admin/rpc', procedure: await rpcProcedureOf(request) }
			try {
				await recordAdminAccess(ctx.services, resolution.admin, ctx, access)
			} catch (err) {
				logError('admin access could not be recorded', err)
				return Response.json({ error: { type: 'unavailable', message: 'admin access could not be recorded' } }, { status: 503 })
			}
		}
		return await scrubInternalErrors(await next())
	} catch (err) {
		logError('admin RPC request failed', err)
		return internalError()
	}
}

/**
 * Mask an internal failure before it leaves the admin surface.
 *
 * TWO rules, because there are two ways an internal message can arrive. A 5xx response is replaced
 * outright, as it always was. AND, INDEPENDENTLY OF STATUS, every `type: 'internal'` envelope in the
 * body gets a fixed message — which is the half that was missing: a BATCHED call always answers 200
 * with the per-call errors inside the body, so it returned verbatim what the single-call path
 * carefully hid (CORR-4). `type: 'internal'` is precisely the branch the framework did NOT choose to
 * expose, so a message that reaches it is by definition not one meant for a caller. Structured
 * failures (`forbidden`, `not_found`, `conflict`, `validation`, …) are untouched.
 */
async function scrubInternalErrors(response: Response): Promise<Response> {
	if (response.status >= 500) {
		return internalError()
	}
	if (response.headers.get('content-type')?.includes('application/json') !== true) {
		return response
	}
	let body: unknown
	try {
		body = await response.clone().json()
	} catch {
		return response
	}
	const scrubbed = scrubEnvelope(body)
	return scrubbed === null ? response : Response.json(scrubbed, { status: response.status, headers: response.headers })
}

/** Rewrite every `internal` error in a single or batched envelope; null when nothing changed. */
function scrubEnvelope(body: unknown): unknown {
	if (!isRecord(body)) {
		return null
	}
	const batch = body['batch']
	if (Array.isArray(batch)) {
		let changed = false
		const results = batch.map((entry: unknown) => {
			const masked = maskInternal(entry)
			changed = changed || masked !== null
			return masked ?? entry
		})
		return changed ? { ...body, batch: results } : null
	}
	return maskInternal(body)
}

/** `{ error: { type: 'internal', … } }` → the fixed message; null when the entry needs no change. */
function maskInternal(entry: unknown): unknown {
	if (!isRecord(entry)) {
		return null
	}
	const error = entry['error']
	if (!isRecord(error) || error['type'] !== 'internal' || error['message'] === 'internal error') {
		return null
	}
	return { ...entry, error: { type: 'internal', message: 'internal error' } }
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object'
}

function authContext(admin: NonNullable<IamAppContext['admin']>): AuthContext {
	return {
		ok: true,
		principal: { id: admin.id, type: admin.type, label: admin.label ?? admin.id },
		can: (action, scope) => permits(admin.permissions, action, scope),
		scopedTo: (action, dimension) => scopedValues(admin.permissions, action, dimension),
		audit: () => Promise.resolve(),
	}
}

/** The context of a caller with an administration; anyone else is refused before the use case runs. */
/** A caller with no IAM administration reaches only the grant requests it made itself (ADR-0083); null otherwise. */
function ownRequester(ctx: IamAppContext): GrantRequester | null {
	if (ctx.admin === null) throw new UnauthorizedError()
	return administrationOf(ctx.admin) === null ? { services: ctx.services, requestId: ctx.requestId, client: ctx.client, admin: ctx.admin } : null
}

function context(ctx: IamAppContext): AdminContext {
	if (ctx.admin === null) throw new UnauthorizedError()
	const administration = administrationOf(ctx.admin)
	if (administration === null) throw new ForbiddenError('admin permission required')
	return {
		services: ctx.services,
		request: ctx.request,
		url: new URL(ctx.request.url),
		admin: ctx.admin,
		administration,
		app: IAM_APP,
		requestId: ctx.requestId,
		client: ctx.client,
		ctx: ctx.exec,
	}
}

function internalError(): Response {
	return Response.json({ error: { type: 'internal', message: 'internal error' } }, { status: 500 })
}

/** No `redirect`: a sign-in that names no destination lands on the installation's landing, not IAM's bare origin. */
function createLoginUrl(issuer: string): string {
	return new URL('/auth/login', issuer).toString()
}
