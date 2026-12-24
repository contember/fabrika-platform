import type { InstallationBrand } from '@fabrika/proxy-core/brand'
import { type AppPresentation, INSTALLATION_PRESENTATION, landingUrl, presentationFor } from '../app-presentation'
import type { InvitationRow } from '../db'
import { invitationNotAcceptedPage } from '../invitation-pages'
import { logError } from '../log'
import { acceptInvitationById, type AcceptInvitationOutcome } from '../membership'
import { invitationOutcomePage } from '../password-pages'
import { readerLocale } from '../person-locale'
import type { Services } from '../services'

export type AcceptanceRefusal = Exclude<AcceptInvitationOutcome, { ok: true }>['reason']

/** Where an accepted invitation or a signed-in person goes: the application, or a page of IAM's that says what happened. */
export type InvitationLanding = { readonly location: string } | { readonly page: Response }

/** Why the signed-in person does not get the invitation's role. `goOn` is where they were going, when they came to sign in. */
export function acceptanceRefusedPage(presentation: AppPresentation, reason: AcceptanceRefusal, goOn?: string): Response {
	const onwards = goOn === undefined ? {} : { goOn }
	switch (reason) {
		case 'invalid':
			return invitationOutcomePage({ presentation, title: (t) => t.invalidTitle, text: (t) => t.invalidText, status: 400, ...onwards })
		case 'wrong_principal':
			return invitationOutcomePage({ presentation, title: (t) => t.wrongAddressTitle, text: (t) => t.wrongAddressText, status: 403, ...onwards })
		case 'not_eligible':
			return invitationOutcomePage({ presentation, title: (t) => t.unavailableTitle, text: (t) => t.roleNotEligible, status: 403, ...onwards })
		case 'not_allowed':
			return invitationOutcomePage({ presentation, title: (t) => t.unavailableTitle, text: (t) => t.inviterCannotGrant, status: 403, ...onwards })
	}
}

/** The application of an accepted invitation, whose proxy signs the browser in through the normal handoff, or a page saying it is accepted. */
export async function acceptedLanding(
	services: Services,
	request: Request,
	invitation: InvitationRow,
	reader: { readonly locale: string | null; readonly brand?: InstallationBrand | null },
): Promise<InvitationLanding> {
	const presentation = await presentationFor(services, invitation.app, { request, brand: reader.brand, locale: invitation.locale ?? reader.locale })
	const landing = landingUrl(presentation)
	if (landing !== null) return { location: landing }
	const role = await services.repositories.appSchema.getRole(invitation.app, invitation.role_key)
	return {
		page: invitationOutcomePage({
			presentation,
			title: (t) => t.acceptedTitle,
			text: (t) =>
				t.acceptedText({ role: role?.name ?? invitation.role_key, scope: invitation.scope_type, appName: presentation.displayName ?? invitation.app }),
			status: 200,
		}),
	}
}

/**
 * Accept the invitation a sign-in by mail was asked for from, once its session exists (ADR-0102), and say where the login
 * goes. The person is signed in whatever comes of it, so a refusal is a page with the way on, and a fault is logged and
 * answered as one: the invitation is still there to be opened again. Null when the login goes where it was going, because
 * the person had accepted meanwhile.
 */
export async function acceptAfterSignIn(
	services: Services,
	request: Request,
	input: { readonly principalId: string; readonly invitationId: string; readonly goOn: string; readonly requestId: string },
): Promise<InvitationLanding | null> {
	let presentation: AppPresentation | null = null
	try {
		const { membership, principals } = services.repositories
		const [principal, invitation] = await Promise.all([
			principals.getPrincipalById(input.principalId),
			membership.getInvitationById(input.invitationId),
		])
		if (principal === null || invitation === null) return null
		if (invitation.accepted_by === principal.id) return null
		presentation = await presentationFor(services, invitation.app, { request, locale: invitation.locale ?? principal.locale })
		const outcome = await acceptInvitationById(services, principal, input.invitationId, input.requestId)
		return outcome.ok
			? await acceptedLanding(services, request, outcome.invitation, { locale: principal.locale, brand: presentation.brand })
			: { page: acceptanceRefusedPage(presentation, outcome.reason, input.goOn) }
	} catch (err) {
		logError(`the invitation of login for request '${input.requestId}' could not be accepted`, err)
		return { page: invitationNotAcceptedPage(presentation ?? { ...INSTALLATION_PRESENTATION, locale: readerLocale(request) }) }
	}
}
