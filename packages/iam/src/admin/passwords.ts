import {
	type IssuePasswordActionInput,
	type OkResponse,
	PASSWORD_ACTION_APP_REFUSALS,
	type PasswordActionDelivery,
	type PrincipalIdInput,
	type SendLinkInput,
} from '@fabrika/iam-contract'

import { type AppPresentation, INSTALLATION_PRESENTATION, presentationFor } from '../app-presentation'
import { type PrincipalRow } from '../db'
import { normalizeEmailIdentity } from '../email-identity'
import { deliverPasswordAction, issuePasswordAction } from '../password-service'
import { reachesCrossAppAuthority } from '../resolve'
import { type AdminContext, adminEvent, fail } from './context'
import { approvalRequestOf } from './grant-support'
import { requireActableTarget, requireManagedApp } from './user-admin'

async function passwordUser(c: AdminContext, id: string, requireActive: boolean = true): Promise<PrincipalRow> {
	if (!c.services.config.authentication.password.enabled) {
		return fail(409, 'password authentication is not available')
	}
	const principal = await c.services.repositories.principals.getPrincipalById(id)
	if (!principal) return fail(404, 'principal not found')
	if (principal.type !== 'user') return fail(400, 'password authentication is available only for users')
	if (principal.email === null) return fail(409, 'user has no email address')
	if (requireActive && principal.disabled_at !== null) return fail(409, 'principal is disabled')
	await requireActableTarget(c, principal)
	return principal
}

/** Refuse a mail to a person whose address is no longer the one the caller read. */
export function requireAddress({ email }: Pick<PrincipalRow, 'email'>, { email: expected }: Pick<SendLinkInput, 'email'>): void {
	// The stored address is normalized already, and twice is not the same as once (`isNormalizedMailbox`).
	if (expected === undefined || email === normalizeEmailIdentity(expected)) return
	return fail(409, 'the person has another address by now')
}

/**
 * The application an administrator's action is for. Without one it belongs to the installation: its page and mail
 * speak the person's language, else IAM's default, and it lands on the installation's landing. With one it is that
 * application's, as an action its own forgot-password link issues, and lands on its first registered return origin.
 * `app` picks words and a registered landing, never authority, but the administrator names it for a person who is to
 * end up inside, so both halves are checked here and refused rather than quietly replaced by the installation's:
 * a person without an active grant at the application would land on a page that refuses them, and an application with
 * no registered origin would land on the console after all.
 */
export async function actionPresentation(c: AdminContext, principal: PrincipalRow, app: string | undefined): Promise<AppPresentation> {
	if (app === undefined) return INSTALLATION_PRESENTATION
	// A user administrator names only an application it administers (ADR-0058), and learns nothing of any other: the
	// scope and the grant are asked before the registry, so an application it does not reach answers the same either way.
	requireManagedApp(c, app)
	// The grants a token for the application would read: a cross-app grant reaches only a platform audience (ADR-0022 rule 6).
	const grants = await c.services.repositories.grants.getActiveGrantsForApp(principal.id, app, {
		includeCrossApp: reachesCrossAppAuthority(c.services.config, app),
	})
	if (grants.length === 0) return fail(409, PASSWORD_ACTION_APP_REFUSALS.noGrant)
	// An e-mail shows no brand (`INSTALLATION_PRESENTATION`), and the action keeps only the application and the language.
	const presentation = await presentationFor(c.services, app, { brand: null })
	if (presentation.app !== app || presentation.landing === null) return fail(409, PASSWORD_ACTION_APP_REFUSALS.noOrigin)
	return presentation
}

async function passwordDelivery(
	c: AdminContext,
	principal: PrincipalRow,
	purpose: 'enrollment' | 'reset',
	input: SendLinkInput,
): Promise<PasswordActionDelivery> {
	const delivery = c.services.email === null ? 'manual' : 'email'
	// The answer goes to Control, and the link is nobody's but the person's.
	if (delivery === 'manual' && input.approvalRequest !== undefined) {
		return fail(409, 'no email sender is configured, so the link cannot be mailed')
	}
	// A manual URL lets its holder set the person's password, which outlives a later OIDC claim of that row (ADR-0058).
	if (delivery === 'manual' && c.administration.kind === 'users') {
		return fail(403, `without an email sender, only an installation administrator receives a password ${purpose} link`)
	}
	const presentation = await actionPresentation(c, principal, input.app)
	const metadata = { delivery, ...(presentation.app === null ? {} : { app: presentation.app }), ...approvalRequestOf(input) }
	// The token, the enrollment opt-in and the record commit together; the email is an effect after that.
	const action = await issuePasswordAction(c.services, { principal, purpose, issuedBy: c.admin.id, presentation }, {
		audit: adminEvent(c, { action: `iam.password.${purpose}.issue`, resourceType: 'principal', resourceId: principal.id, metadata }),
		enableEnrollment: purpose === 'enrollment',
	})
	if (c.services.email === null) {
		return { delivery: 'manual', url: action.url, expiresAt: action.expiresAt }
	}
	if (action.message === null || principal.email === null) {
		return fail(409, 'user has no email address')
	}
	try {
		await deliverPasswordAction(c.services, action)
	} catch {
		console.error('Password action email delivery failed')
		// The outcome of an effect, not a change of IAM's: the token was recorded when it was issued.
		await c.services.repositories.audit.writeAuditEvent(
			adminEvent(c, { action: `iam.password.${purpose}.delivery_failed`, resourceType: 'principal', resourceId: principal.id }),
		)
		return fail(502, 'password action email delivery failed')
	}
	return { delivery: 'email', email: principal.email, expiresAt: action.expiresAt }
}

export async function issuePasswordEnrollmentUseCase(c: AdminContext, input: SendLinkInput): Promise<PasswordActionDelivery> {
	const principal = await passwordUser(c, input.principalId)
	requireAddress(principal, input)
	const account = await c.services.repositories.passwords.getAccount(principal.id)
	if (account?.state === 'enabled') return fail(409, 'password authentication is already enabled')
	return passwordDelivery(c, principal, 'enrollment', input)
}

export async function issuePasswordResetUseCase(c: AdminContext, input: IssuePasswordActionInput): Promise<PasswordActionDelivery> {
	const principal = await passwordUser(c, input.principalId)
	const account = await c.services.repositories.passwords.getAccount(principal.id)
	if (account?.state !== 'enabled') return fail(409, 'password authentication is not enabled')
	return passwordDelivery(c, principal, 'reset', input)
}

export async function disablePasswordUseCase(c: AdminContext, input: PrincipalIdInput): Promise<OkResponse> {
	const principal = await passwordUser(c, input.principalId, false)
	await c.services.repositories.passwords.disableCredential(
		principal.id,
		adminEvent(c, { action: 'iam.password.disable', resourceType: 'principal', resourceId: principal.id }),
	)
	return { ok: true }
}
