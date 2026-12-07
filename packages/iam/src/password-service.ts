import type { EmailMessage } from '@fabrika/email'
import { type AppPresentation, appQuery, withPersonLocale } from './app-presentation'
import type { PrincipalRow } from './db'
import { INVITATION_TTL_SECONDS } from './membership'
import { EMAIL_SEND_DEADLINE_MS, renderEmail } from './messages'
import { randomToken } from './oidc'
import type { ActionIssuance, PasswordActionPurpose } from './password-db'
import { parseLocale } from './person-locale'
import { hashToken } from './secret'
import type { Services } from './services'

/** A reset, a link a recovery request mails, and an enrollment for a person who has signed in before. */
const ACTION_TTL_SECONDS = 60 * 60

/**
 * An administrator's enrollment for a person who has never signed in lives as long as an invitation, which carries the
 * same first enrollment (ADR-0020): the person may read mail once a day, and nothing can be taken over that the person
 * has already made their own. The store keeps the rest of the bargain: the link is refused once the person has a
 * password or signs in some other way (`PasswordRepository.completeAction`).
 */
export const FIRST_ENROLLMENT_TTL_SECONDS = INVITATION_TTL_SECONDS

/** How long an action's link works; `issuedBy` names the administrator, and a recovery request has none. */
export function passwordActionLifetime(input: {
	readonly principal: Pick<PrincipalRow, 'activated_at'>
	readonly purpose: PasswordActionPurpose
	readonly issuedBy?: string | null
}): number {
	const first = input.purpose === 'enrollment' && input.issuedBy != null && input.principal.activated_at === null
	return first ? FIRST_ENROLLMENT_TTL_SECONDS : ACTION_TTL_SECONDS
}

export interface IssuedPasswordAction {
	readonly id: string
	readonly url: string
	readonly expiresAt: number
	readonly message: EmailMessage | null
}

/**
 * Issue an opaque one-time action. The plaintext token exists only in the returned URL. The action keeps the
 * presentation's application: the link names it (`?app=`) for the page's language, and the stored row decides where the
 * completed action lands. The mail speaks the principal's own language where IAM keeps one, else the presentation's;
 * the action keeps the person's language (the principal's, or the one the request named), so its page speaks it too.
 */
export async function issuePasswordAction(
	services: Services,
	input: {
		readonly principal: PrincipalRow
		readonly purpose: PasswordActionPurpose
		readonly issuedBy?: string | null
		readonly presentation: AppPresentation
	},
	issuance: ActionIssuance,
): Promise<IssuedPasswordAction> {
	const presentation = withPersonLocale(input.presentation, parseLocale(input.principal.locale))
	const token = randomToken(32)
	const expiresAt = Math.floor(Date.now() / 1000) + passwordActionLifetime(input)
	const id = await services.repositories.passwords.issueActionToken({
		principalId: input.principal.id,
		purpose: input.purpose,
		tokenHash: await hashToken(token),
		issuedBy: input.issuedBy,
		expiresAt,
		app: presentation.app,
		locale: presentation.personLocale,
	}, issuance)
	const path = input.purpose === 'enrollment' ? '/auth/password/enroll' : '/auth/password/reset'
	const url = new URL(`${path}${appQuery(presentation)}`, services.config.issuer)
	// Fragments never reach HTTP access logs; the action page copies it into the POST form in-browser.
	url.hash = new URLSearchParams({ token }).toString()
	const message = input.principal.email === null
		? null
		: await renderEmail(services, {
			to: input.principal.email,
			presentation,
			kind: input.purpose,
			values: { appName: presentation.displayName, recipient: input.principal.email, actionUrl: url.toString(), expiresAt },
			idempotencyKey: `iam-password-${id}`,
		})
	return { id, url: url.toString(), expiresAt, message }
}

export async function deliverPasswordAction(services: Services, action: IssuedPasswordAction): Promise<void> {
	if (services.email === null || action.message === null) return
	await services.email.send(action.message, AbortSignal.timeout(EMAIL_SEND_DEADLINE_MS))
}
