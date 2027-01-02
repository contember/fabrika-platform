// The `IamRpc` implementation — the whole management + minting surface, in ONE runtime-neutral place.
//
// This file used to be the body of the Cloudflare `WorkerEntrypoint` in `index.ts`. It moved out
// unchanged when the service gained a second entrypoint: on Workers apps reach these methods over a
// service binding (`index.ts` delegates each one straight here), and in a long-running process they
// are reached over HTTP (`rpc-http.ts` dispatches onto the SAME object). Neither entrypoint owns a
// copy — that is the point. `IamRpc` (@fabrika/auth-core) is the contract in both directions and is
// not modified by either transport.
//
// The two runtime handles it needs are the `Env` ports and a `RequestContext`; nothing here knows
// what fills them.
//
// SECURITY MODEL (unchanged by the move): the management RPCs (`issueKey`/`revokeKey`/`listPrincipals`)
// resolve the CALLER server-side from a forwarded IAM-native credential (`resolveCaller` — a
// `px_token` verified against our own signing keys, or a `px_` key), never app-asserted. On a valid `px_token` the credential's `aud` identifies the app and supersedes the
// SDK-passed `app` for the audit row. `audit` takes its app from the caller's verified token the same
// way (`verifiedTokenAuthor`). Note what this does NOT cover: `mintToken`, `mintFromKey` and `getJwks`
// authenticate no caller of their own — on Workers the binding's unreachability is what stands in for
// that, so an HTTP transport MUST supply an equivalent (see `rpc-http.ts`).

import type {
	AuditInput,
	ExchangeAuthCodeInput,
	ExchangeAuthCodeResult,
	IamGrantRpc,
	IamHandoffRpc,
	IamMemberChangesRpc,
	IamMembershipRpc,
	IamRevocationRpc,
	IamRpc,
	IamSignInSignalsRpc,
	IamSignOutRpc,
	IamTerminalRpc,
	IssueKeyInput,
	IssueKeyResult,
	Jwks,
	ListPrincipalsInput,
	ListPrincipalsResult,
	MintFromGrantInput,
	MintFromGrantResult,
	MintFromKeyInput,
	MintFromKeyResult,
	MintTokenInput,
	MintTokenResult,
	PrincipalListItem,
	RevocationsInput,
	RevocationsResult,
	RevokeKeyInput,
	RevokeKeyResult,
	SignInSignalsInput,
	SignInSignalsResult,
} from '@fabrika/auth-core'
import { IAM_APP } from './admin/router'
import { mintFromGrant } from './agent-grant'
import { resolveCaller, verifiedTokenAuthor } from './auth'
import { agentActor, auditLabelOf } from './db'
import { approveDeviceAuthorization, denyDeviceAuthorization, inspectDeviceAuthorization, listOwnDeviceAuthorizations } from './device'
import type { Env, RequestContext } from './env'
import { exchangeAuthCode } from './handoff'
import { assertIdentity, cancelIdentification, inspectIdentification } from './identification'
import { issueKey, revokeKey } from './issue'
import { logError } from './log'
import { memberChanges } from './member-changes'
import {
	assignMember,
	createScope,
	findMember,
	issueLink,
	listAppMembers,
	listMembers,
	requestDelegation,
	revokeLink,
	revokeMember,
} from './membership'
import { acceptRequestId } from './request-id'
import { revocations } from './revocation-feed'
import { buildServices, type Services } from './services'
import { signInSignals } from './sign-in-signals'
import { signOut } from './sign-outs'
import { getSigner } from './signing'
import { mintFromKey, mintToken } from './tokens'

/** Build the RPC surface bound to one env + request context. */
export function createIamRpc(
	env: Env,
	ctx: RequestContext,
):
	& IamRpc
	& IamHandoffRpc
	& IamGrantRpc
	& IamRevocationRpc
	& IamMembershipRpc
	& IamMemberChangesRpc
	& IamSignOutRpc
	& IamTerminalRpc
	& IamSignInSignalsRpc
{
	// Built ONCE per RPC surface, not once per call (ARCH-1). It was constructed inside every method
	// and, in `audit`, OUTSIDE the fail-closed try — so a configuration error there threw to the
	// caller instead of failing closed. It also allocated an `OidcClient` and an email sender on the
	// mint path, which the proxy hits on every cold request and which needs neither.
	const services = buildServices(env)
	/** A membership operation never throws to its caller; an unexpected failure is a logged refusal. */
	const membership = <I extends { requestId: string }, R>(
		name: string,
		operation: (services: Services, env: Env, ctx: RequestContext, input: I) => Promise<R | { ok: false; reason: 'not_allowed' }>,
	) =>
	async (raw: I): Promise<R | { ok: false; reason: 'not_allowed' }> => {
		const input = withAcceptedRequestId(raw)
		try {
			return await operation(services, env, ctx, input)
		} catch (err) {
			logError(`${name} failed for request '${input.requestId}'`, err)
			return { ok: false, reason: 'not_allowed' }
		}
	}
	return {
		requestDelegation: membership('requestDelegation', requestDelegation),
		createScope: membership('createScope', createScope),
		assignMember: membership('assignMember', assignMember),
		revokeMember: membership('revokeMember', revokeMember),
		listMembers: membership('listMembers', listMembers),
		listAppMembers: membership('listAppMembers', listAppMembers),
		findMember: membership('findMember', findMember),
		issueLink: membership('issueLink', issueLink),
		revokeLink: membership('revokeLink', revokeLink),
		memberChanges: membership('memberChanges', memberChanges),
		/** An unexpected failure decides nothing about the request, so its application asks again; a refusal would end it. */
		async signOut(raw) {
			const input = withAcceptedRequestId(raw)
			try {
				return await signOut(services, env, input)
			} catch (err) {
				logError(`signOut failed for request '${input.requestId}'`, err)
				return { ok: true, state: 'pending' }
			}
		},
		/** The identification operations (ADR-0067 §3) never throw to the application; an unexpected failure is a logged refusal. */
		async inspectIdentification(raw) {
			const input = withAcceptedRequestId(raw)
			try {
				return await inspectIdentification(services, env, input)
			} catch (err) {
				logError(`inspectIdentification failed for request '${input.requestId}'`, err)
				return { ok: false, reason: 'not_allowed' }
			}
		},
		/** An assertion logged its `allow` row in the login's own batch; a refusal opened nothing and is logged after it. */
		async assertIdentity(raw) {
			const input = withAcceptedRequestId(raw)
			try {
				const { result, principalId, terminal } = await assertIdentity(services, env, input)
				if (!result.ok) {
					ctx.waitUntil(
						services.repositories.audit.writeAuthLog({
							requestId: input.requestId,
							app: IAM_APP,
							kind: 'authenticate',
							principalId,
							decision: 'deny',
							reason: `terminal_assertion_${result.reason}`,
							terminal,
						}),
					)
				}
				return result
			} catch (err) {
				logError(`assertIdentity failed for request '${input.requestId}'`, err)
				return { ok: false, reason: 'not_allowed' }
			}
		},
		async cancelIdentification(raw) {
			const input = withAcceptedRequestId(raw)
			try {
				return await cancelIdentification(services, env, input)
			} catch (err) {
				logError(`cancelIdentification failed for request '${input.requestId}'`, err)
				return { ok: false, reason: 'not_allowed' }
			}
		},
		inspectDeviceAuthorization: (input) => inspectDeviceAuthorization(services, env, input),
		approveDeviceAuthorization: (input) => approveDeviceAuthorization(services, env, input),
		denyDeviceAuthorization: (input) => denyDeviceAuthorization(services, env, input),
		listOwnDeviceAuthorizations: (input) => listOwnDeviceAuthorizations(services, env, input),
		/**
		 * Redeem a cross-host handoff code for an app-bound session (ADR-0022). Reached only over the
		 * proxy's own surface — see `IamHandoffRpc` for why it is not part of `IamRpc`. Fails closed
		 * like every mint front: an unusable code is a decided `{ ok: false }`, never a throw.
		 */
		async exchangeAuthCode(raw: ExchangeAuthCodeInput): Promise<ExchangeAuthCodeResult> {
			const input = withAcceptedRequestId(raw)
			try {
				const { result, principalId, terminal } = await exchangeAuthCode(services, input)
				// A redemption logged its `allow` row in the child session's own batch; a refusal opened nothing.
				if (!result.ok) {
					ctx.waitUntil(
						services.repositories.audit.writeAuthLog({
							requestId: input.requestId,
							app: input.app,
							kind: 'authenticate',
							principalId,
							decision: 'deny',
							reason: result.reason,
							terminal,
						}),
					)
				}
				return result
			} catch (err) {
				logError(`exchangeAuthCode failed for request '${input.requestId}'`, err)
				ctx.waitUntil(
					services.repositories.audit.writeAuthLog({
						requestId: input.requestId,
						app: input.app,
						kind: 'authenticate',
						principalId: null,
						decision: 'deny',
						reason: 'internal_error',
					}),
				)
				return { ok: false, reason: 'invalid_code' }
			}
		},
		/**
		 * Mint a per-app permission token from the browser's SSO session (IAM-native auth). The
		 * session is validated, the principal's permissions for the calling app resolved, and a
		 * short-lived token signed; the SDK then authorizes locally off it until it expires. Never
		 * throws — fails closed to `invalid_session` (the SDK then bounces the user to /auth/login).
		 */
		async mintToken(raw: MintTokenInput): Promise<MintTokenResult> {
			const input = withAcceptedRequestId(raw)
			try {
				const { result, principalId, terminal, visit } = await mintToken(services, env, input)
				if (visit !== undefined) ctx.waitUntil(visit())
				ctx.waitUntil(
					services.repositories.audit.writeAuthLog({
						requestId: input.requestId,
						app: input.app,
						kind: 'authenticate',
						principalId,
						decision: result.ok ? 'allow' : 'deny',
						reason: result.ok ? 'mint' : result.reason,
						terminal,
					}),
				)
				return result
			} catch (err) {
				// Same fail-closed posture as authenticate(): never surface a 500.
				logError(`mintToken failed for request '${input.requestId}'`, err)
				ctx.waitUntil(
					services.repositories.audit.writeAuthLog({
						requestId: input.requestId,
						app: input.app,
						kind: 'authenticate',
						principalId: null,
						decision: 'deny',
						reason: 'internal_error',
					}),
				)
				return { ok: false, reason: 'invalid_session' }
			}
		},

		/**
		 * Mint a per-app access token from an opaque `px_` credential (API key / share link) — the other
		 * front over the same resolve→sign core as `mintToken`. Validates the credential, resolves its
		 * effective permissions, signs a short-lived token. Never throws — fails closed to `invalid_key`.
		 */
		async mintFromKey(raw: MintFromKeyInput): Promise<MintFromKeyResult> {
			const input = withAcceptedRequestId(raw)
			try {
				const { result, principalId, credentialId } = await mintFromKey(services, env, input)
				ctx.waitUntil(
					services.repositories.audit.writeAuthLog({
						requestId: input.requestId,
						app: input.app,
						kind: 'authenticate',
						principalId,
						credentialId,
						decision: result.ok ? 'allow' : 'deny',
						reason: result.ok ? 'mint_key' : result.reason,
					}),
				)
				return result
			} catch (err) {
				// Same fail-closed posture as mintToken(): never surface a 500.
				logError(`mintFromKey failed for request '${input.requestId}'`, err)
				ctx.waitUntil(
					services.repositories.audit.writeAuthLog({
						requestId: input.requestId,
						app: input.app,
						kind: 'authenticate',
						principalId: null,
						decision: 'deny',
						reason: 'internal_error',
					}),
				)
				return { ok: false, reason: 'invalid_key' }
			}
		},

		/**
		 * Exchange an agent's device grant for the approving person's application token (ADR-0090 §3). Reached only over
		 * the proxy's own surface, like `exchangeAuthCode`. Never throws — fails closed to `invalid_grant`.
		 */
		async mintFromGrant(raw: MintFromGrantInput): Promise<MintFromGrantResult> {
			const input = withAcceptedRequestId(raw)
			try {
				const { result, principalId } = await mintFromGrant(services, env, input)
				ctx.waitUntil(
					services.repositories.audit.writeAuthLog({
						requestId: input.requestId,
						app: input.app,
						kind: 'authenticate',
						principalId,
						decision: result.ok ? 'allow' : 'deny',
						reason: result.ok ? 'mint_grant' : result.reason,
					}),
				)
				return result
			} catch (err) {
				logError(`mintFromGrant failed for request '${input.requestId}'`, err)
				ctx.waitUntil(
					services.repositories.audit.writeAuthLog({
						requestId: input.requestId,
						app: input.app,
						kind: 'authenticate',
						principalId: null,
						decision: 'deny',
						reason: 'internal_error',
					}),
				)
				return { ok: false, reason: 'invalid_grant' }
			}
		},

		/**
		 * Operations' read of refused and privileged sign-ins (`sign-in-signals.ts`). The transport is the authentication:
		 * only IAM's full entrypoint and the management `/rpc/*` serve it. A failed read throws, so the caller retries.
		 */
		async signInSignals(input: SignInSignalsInput): Promise<SignInSignalsResult> {
			try {
				return await signInSignals(services, input)
			} catch (err) {
				logError('signInSignals failed', err)
				throw new Error('sign-in signals could not be read')
			}
		},

		/**
		 * The proxy's revocation feed (`revocation-feed.ts`), reached only over the proxy's own surface. A failed read throws:
		 * the proxy then holds its cache unusable and mints every request (fail closed).
		 */
		async revocations(input: RevocationsInput): Promise<RevocationsResult> {
			try {
				return await revocations(services, input)
			} catch (err) {
				logError('revocations failed', err)
				throw new Error('revocations could not be read')
			}
		},

		/** The public signing key set — fetched once per isolate by the SDK to verify tokens locally. */
		async getJwks(): Promise<Jwks> {
			const signer = await getSigner(env)
			return signer.jwks()
		},

		/**
		 * Fire-and-forget domain audit write. Returns void and NEVER throws to the caller — a failed
		 * audit write must not fail or delay the user-facing op. The app is the one the caller's token
		 * was minted for; an event whose token does not verify is dropped with a warning, never written
		 * under an app nobody proved. The agent a person's token acts for (`act`, ADR-0090) is read from
		 * that same token, never from the event.
		 */
		audit(raw: AuditInput): Promise<void> {
			const { credential, ...event } = withAcceptedRequestId(raw)
			ctx.waitUntil(
				verifiedTokenAuthor(services, env, credential)
					.then((author) => {
						if (author === null) {
							console.warn(`audit event refused for request '${event.requestId}': the credential does not verify`)
							return
						}
						return services.repositories.audit.writeAuditEvent({
							requestId: event.requestId,
							principalId: event.principalId,
							principalLabel: event.principalLabel,
							credentialId: event.credentialId ?? null,
							app: author.app,
							action: event.action,
							resourceType: event.resourceType,
							resourceId: event.resourceId ?? null,
							diff: event.diff,
							metadata: event.metadata,
							...agentActor(author.act ?? null),
						})
					})
					.catch((err: unknown) => {
						logError('audit write failed', err)
					}),
			)
			return Promise.resolve()
		},

		async listPrincipals(raw: ListPrincipalsInput): Promise<ListPrincipalsResult> {
			const input = withAcceptedRequestId(raw)
			try {
				// Resolve the CALLER from the forwarded native credential — never a self-asserted principal.
				// The app we list is the credential's verified app, so an operator only ever enumerates the
				// roster of an app it holds a token for.
				const res = await resolveCaller(services, env, { app: input.app, credential: input.credential, requestId: input.requestId })
				if (!res.ok) {
					return { ok: false, reason: res.reason }
				}
				// Authorize: a real principal-bound MEMBER holding ≥1 permission on the app. An anonymous
				// credential (a share link) and a zero-grant user cannot enumerate the roster. An application
				// lists the members of a value with `listMembers`, which checks the dimension's list action.
				if (res.caller.type === undefined || res.caller.permissions.length === 0 || isApplicationCaller(services, res.verifiedApp)) {
					return { ok: false, reason: 'not_allowed' }
				}
				const rows = await services.repositories.principals.getPrincipalsForApp(res.verifiedApp, { includeCrossApp: true })
				const principals: PrincipalListItem[] = rows.map((p) => ({
					id: p.id,
					type: p.type,
					label: p.label,
					email: p.email,
					disabled: p.disabled_at !== null,
				}))
				return { ok: true, principals }
			} catch (err) {
				// Fail closed — never surface a 500. A read needs no auth_log row.
				logError(`listPrincipals failed for request '${input.requestId}'`, err)
				return { ok: false, reason: 'unknown_principal' }
			}
		},

		async revokeKey(raw: RevokeKeyInput): Promise<RevokeKeyResult> {
			const input = withAcceptedRequestId(raw)
			try {
				// Resolve + authorize the REVOKER from the forwarded native credential — like the issue path.
				const res = await resolveCaller(services, env, { app: input.app, credential: input.credential, requestId: input.requestId })
				if (!res.ok) {
					return { ok: false, reason: res.reason }
				}
				if (res.caller.type === undefined || isApplicationCaller(services, res.verifiedApp)) {
					// An anonymous credential has no accountable principal; an application issues no credentials.
					return { ok: false, reason: 'not_allowed' }
				}
				const revoker = res.caller

				// Recorded in the revocation's own transaction and only for an actual state change: a no-op idempotent
				// revoke or a denied/not-found attempt writes no domain event.
				return await revokeKey(services, input, { id: revoker.id, permissions: revoker.permissions }, res.verifiedApp, {
					requestId: input.requestId,
					principalId: revoker.id,
					principalLabel: auditLabelOf({ id: revoker.id, type: revoker.type, label: revoker.label }),
					app: res.verifiedApp,
					action: 'iam.credential.revoke',
					resourceType: 'credential',
					resourceId: input.id,
				})
			} catch (err) {
				logError(`revokeKey failed for request '${input.requestId}'`, err)
				ctx.waitUntil(
					services.repositories.audit.writeAuthLog({
						requestId: input.requestId,
						app: input.app,
						kind: 'authenticate',
						principalId: null,
						decision: 'deny',
						reason: 'internal_error',
					}),
				)
				return { ok: false, reason: 'unknown_principal' }
			}
		},

		async issueKey(raw: IssueKeyInput): Promise<IssueKeyResult> {
			const input = withAcceptedRequestId(raw)
			try {
				// Resolve the ISSUER from the forwarded native credential.
				const res = await resolveCaller(services, env, { app: input.app, credential: input.credential, requestId: input.requestId })
				if (!res.ok) {
					return { ok: false, reason: res.reason }
				}
				if (res.caller.type === undefined || isApplicationCaller(services, res.verifiedApp)) {
					// Delegation + audit require an accountable principal; an application issues no credentials.
					return { ok: false, reason: 'not_allowed' }
				}
				const issuer = res.caller
				const app = res.verifiedApp
				// iam.credential.create, in the key's own transaction — issuer, label, binding + grants; NEVER the
				// plaintext token. `principalId` is the freshly-created service principal (service mode) or the
				// self-bound principal; null for an anonymous key.
				const { result } = await issueKey(services, input, issuer, app, (issued) => ({
					requestId: input.requestId,
					principalId: issuer.id,
					principalLabel: auditLabelOf({ id: issuer.id, type: issuer.type, label: issuer.label }),
					app,
					action: 'iam.credential.create',
					resourceType: 'credential',
					resourceId: issued.credentialId,
					metadata: {
						label: input.service?.label ?? input.label ?? null,
						principalId: issued.principalId ?? null,
						service: input.service !== undefined,
						grants: input.service?.permissions ?? input.permissions ?? [],
					},
				}))
				return result
			} catch (err) {
				logError(`issueKey failed for request '${input.requestId}'`, err)
				ctx.waitUntil(
					services.repositories.audit.writeAuthLog({
						requestId: input.requestId,
						app: input.app,
						kind: 'authenticate',
						principalId: null,
						decision: 'deny',
						reason: 'internal_error',
					}),
				)
				return { ok: false, reason: 'unknown_principal' }
			}
		},
	}
}

/**
 * True when the verified app is an application rather than a platform audience. An application issues
 * no credentials (ADR-0022 rule 5), so its token may not reach `issueKey` or `revokeKey` on any transport.
 */
function isApplicationCaller(services: Services, verifiedApp: string): boolean {
	return !services.config.platformAudiences.has(verifiedApp)
}

/**
 * The caller's `requestId` held to the same rule as a header one (`src/request-id.ts`). A value that
 * fails is replaced, not refused: `audit` is fire-and-forget, and refusing would drop the event.
 */
function withAcceptedRequestId<T extends { requestId: string }>(input: T): T {
	return { ...input, requestId: acceptRequestId(input.requestId) }
}
