// Who may sign in with an e-mailed link or code (ADR-0102): a permission of each person that an administrator gives and takes,
// one that an installation administrator gives to every external person at once, and a link an administrator sends. The
// switches of the method are the installation's configuration and no procedure changes them.

import type {
	EmailSignInPolicyDto,
	EmailSignInState,
	EnabledExternalsResponse,
	EnableExternalsRequest,
	OkResponse,
	PrincipalIdInput,
	SendLinkInput,
	SignInLinkDelivery,
} from '@fabrika/iam-contract'
import { maySignInByEmail } from '../auth'
import type { PrincipalRow } from '../db'
import { sendSignInLink } from '../email-sign-in-link'
import type { Services } from '../services'
import { type AdminContext, adminEvent, fail } from './context'
import { approvalRequestOf } from './grant-support'
import { actionPresentation, requireAddress } from './passwords'
import { requireActableTarget } from './user-admin'

const DAY_SECONDS = 24 * 60 * 60

export async function getEmailSignInUseCase(c: AdminContext): Promise<EmailSignInPolicyDto> {
	const { enabled, audience, sessionSeconds } = c.services.config.authentication.email
	const policy = { enabled, audience, sessionDays: sessionSeconds / DAY_SECONDS }
	if (c.administration.kind !== 'installation') return { ...policy, people: null }
	const { permitted, permittedExternals, externalsWithout } = await c.services.repositories.principals.countEmailSignIn()
	return { ...policy, people: { permitted: audience === 'everyone' ? permitted : permittedExternals, externalsWithout } }
}

export async function enableEmailSignInUseCase(c: AdminContext, input: PrincipalIdInput): Promise<OkResponse> {
	const person = await servedPerson(c, input.principalId)
	if (person.email_sign_in_at !== null) return { ok: true }
	const enabled = await c.services.repositories.principals.enableEmailSignIn(
		person.id,
		person.email,
		adminEvent(c, { action: 'iam.email_sign_in.enable', resourceType: 'principal', resourceId: person.id }),
	)
	return enabled ? { ok: true } : fail(409, 'the account changed meanwhile; look at it again')
}

/**
 * Take the permission away with what it opened: the person's sign-ins of the method, their application sessions with them,
 * and the mails still open. It narrows, so it needs neither the method switched on nor an enabled account.
 */
export async function disableEmailSignInUseCase(c: AdminContext, input: PrincipalIdInput): Promise<OkResponse> {
	const person = await actablePerson(c, input.principalId)
	await c.services.repositories.principals.disableEmailSignIn(
		person,
		adminEvent(c, { action: 'iam.email_sign_in.disable', resourceType: 'principal', resourceId: person.id }),
	)
	return { ok: true }
}

export async function enableExternalsEmailSignInUseCase(c: AdminContext, input: EnableExternalsRequest): Promise<EnabledExternalsResponse> {
	// `.require(iam.admin)` gates the procedure already; a direct caller of the use case meets the same rule.
	if (c.administration.kind !== 'installation') {
		return fail(403, 'only an installation administrator lets every external person sign in by e-mail')
	}
	requireMethod(c)
	const enabled = await c.services.repositories.principals.enableEmailSignInForExternals(
		input.expected,
		adminEvent(c, {
			action: 'iam.email_sign_in.enable_externals',
			resourceType: 'principal',
			metadata: { people: input.expected },
		}),
	)
	return enabled > 0 ? { enabled } : fail(409, 'the number of external people without it has changed', 'count_changed')
}

/** Mail the person a link to sign in with. It goes to their address and to nobody else, whoever sends it. */
export async function sendSignInLinkUseCase(c: AdminContext, input: SendLinkInput): Promise<SignInLinkDelivery> {
	const person = await servedPerson(c, input.principalId)
	requireAddress(person, input)
	if (!maySignInByEmail(person, c.services.config)) return fail(409, 'the person may not sign in by e-mail yet')
	const presentation = await actionPresentation(c, person, input.app)
	const link = await sendSignInLink(c.services, person, presentation)
	if (!link.sent && link.reason === 'throttled') return fail(429, 'too many sign-in links were sent; try again in 15 minutes')
	// The outcome of an effect, not a change of IAM's, so it is recorded on its own.
	await c.services.repositories.audit.writeAuditEvent(adminEvent(c, {
		action: link.sent ? 'iam.email_sign_in.send' : 'iam.email_sign_in.delivery_failed',
		resourceType: 'principal',
		resourceId: person.id,
		...(presentation.app === null && input.approvalRequest === undefined
			? {}
			: { metadata: { ...(presentation.app === null ? {} : { app: presentation.app }), ...approvalRequestOf(input) } }),
	}))
	return link.sent ? { email: person.email, expiresAt: link.expiresAt } : fail(502, 'the sign-in link could not be sent')
}

/** The method for one person, as the console shows it. */
export function emailSignInState(services: Pick<Services, 'config'>, row: PrincipalRow): EmailSignInState {
	const { enabled, audience } = services.config.authentication.email
	if (!enabled || row.type !== 'user') return 'unavailable'
	if (audience === 'external' && row.affiliation === 'internal') return 'external_only'
	return row.email_sign_in_at === null ? 'disabled' : 'enabled'
}

/** Refuse where the method does not serve people of `affiliation`, whom it would be given to for nothing. */
export function requireEmailSignInFor(c: AdminContext, affiliation: PrincipalRow['affiliation']): void {
	requireMethod(c)
	if (affiliation === 'internal' && c.services.config.authentication.email.audience === 'external') {
		return fail(409, 'this installation lets only external people sign in by e-mail')
	}
}

type Person = PrincipalRow & { readonly email: string }

async function actablePerson(c: AdminContext, id: string): Promise<PrincipalRow> {
	const principal = await c.services.repositories.principals.getPrincipalById(id)
	if (principal === null) return fail(404, 'principal not found')
	if (principal.type !== 'user') return fail(400, 'signing in by e-mail is available only for users')
	await requireActableTarget(c, principal)
	return principal
}

/** A person the method may serve: enabled, with an address, of the installation's audience. */
async function servedPerson(c: AdminContext, id: string): Promise<Person> {
	requireMethod(c)
	const principal = await actablePerson(c, id)
	const { email } = principal
	if (principal.disabled_at !== null) return fail(409, 'principal is disabled')
	if (email === null) return fail(409, 'user has no email address')
	requireEmailSignInFor(c, principal.affiliation)
	return { ...principal, email }
}

function requireMethod(c: AdminContext): void {
	if (!c.services.config.authentication.email.enabled) return fail(409, 'signing in by e-mail is not available')
}
