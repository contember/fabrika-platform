// Invitations where people sign in by mail (ADR-0102): one button enters and nobody chooses a password. Opening the link and
// reading it change nothing, so a mail scanner that runs the page's script spends nothing either. An invitation signs in only
// the person it creates; one with an account is sent a sign-in mail, because a week-old link is too weak a proof for it.

import { actionLandingOrigin, type AppPresentation, installationLanding, landingUrl, presentationFor } from '../app-presentation'
import { maySignInByEmail } from '../auth'
import { type InvitationRow, type PrincipalRow, principalStatus } from '../db'
import type { RequestContext } from '../env'
import { invitationEnterPage, invitationMailPage, invitationOpenPage, invitationOtherAccountPage } from '../invitation-pages'
import { acceptCreatingPrincipal, acceptInvitation, invitationOfLink, isOpenInvitation, openInvitationOffer } from '../membership'
import { authFailurePage } from '../password-pages'
import type { RequestClient } from '../repositories/audit'
import type { Services } from '../services'
import { methodNotAllowed, readForm, redirectHeaders, sameOrigin } from './http'
import { acceptanceRefusedPage, acceptedLanding } from './invitation-acceptance'
import { invitationTokenSchema, noAccountPage, signInFirst } from './invitations'
import type { AuthEnv } from './oidc-flight'
import { currentSession, endLogin, endLoginCookies, issueSession } from './sessions'

interface Context {
	readonly request: Request
	readonly services: Services
	readonly env: AuthEnv
	readonly ctx: RequestContext
	readonly requestId: string
	readonly client: RequestClient
}

/** `GET|POST /auth/invitations/accept`: the link's page, and the button that accepts. */
export async function handleInvitationByMail(context: Context): Promise<Response> {
	const { request, services } = context
	const linked = await linkPresentation(context)
	if (request.method === 'GET') return invitationOpenPage(linked)
	if (request.method !== 'POST') return methodNotAllowed()
	if (!sameOrigin(request, services.config)) return authFailurePage(linked, { kind: 'cross_origin' }, 403)
	const form = await readForm(request)
	const token = form?.get('token') ?? ''
	if (form?.get('sign_out') === '1') {
		if (!await endLogin(request, services, context.requestId, context.client)) {
			return authFailurePage(linked, { kind: 'logout_unavailable' }, 503)
		}
		// The person has not seen yet what they enter, so the invitation's page comes next, and its button.
		const response = await show(context, linked, token)
		endLoginCookies(response.headers)
		return response
	}
	const step = await read(context, linked, token)
	return step.kind === 'answer' ? step.response : enter(context, linked, { token, ephemeral: form?.get('ephemeral') === '1' }, step)
}

/** `POST /auth/invitations/inspect`: what the link offers this browser. Changes nothing. */
export async function handleInvitationInspect(context: Context): Promise<Response> {
	const { request, services } = context
	if (request.method !== 'POST') return methodNotAllowed()
	const linked = await linkPresentation(context)
	if (!sameOrigin(request, services.config)) return authFailurePage(linked, { kind: 'cross_origin' }, 403)
	return show(context, linked, (await readForm(request))?.get('token') ?? '')
}

function linkPresentation({ request, services }: Context): Promise<AppPresentation> {
	return presentationFor(services, new URL(request.url).searchParams.get('app'), { request })
}

/** What a link offers a browser: to enter as `person`, null for one the invitation creates, or an answer that ends here. */
type Step =
	| { readonly kind: 'enter'; readonly invitation: InvitationRow; readonly presentation: AppPresentation; readonly person: PrincipalRow | null }
	| { readonly kind: 'answer'; readonly response: Response }

async function show(context: Context, linked: AppPresentation, token: string): Promise<Response> {
	const step = await read(context, linked, token)
	if (step.kind === 'answer') return step.response
	const { invitation, presentation, person } = step
	const landingOrigin = await actionLandingOrigin(context.services, presentation)
	return invitationEnterPage({ presentation, invitation, token, landingOrigin, signsIn: person === null })
}

/** Read the link for this browser. Both the page and the button ask, so the button does what its page said or answers anew. */
async function read({ request, services }: Context, linked: AppPresentation, token: string): Promise<Step> {
	const answer = (response: Response): Step => ({ kind: 'answer', response })
	const invitation = invitationTokenSchema.safeParse(token).success ? await invitationOfLink(services, token) : null
	if (invitation === null) return answer(invitationMailPage({ presentation: linked, reason: 'ended', invitation: null, token }))
	const presentation = await presentationFor(services, invitation.app, { request, brand: linked.brand, locale: invitation.locale })
	const session = await currentSession(request, services)
	const person = session === null ? null : await services.repositories.principals.getPrincipalById(session.principal_id)
	if (!isOpenInvitation(invitation)) {
		// An old mail in the browser of the person who used it is a way in like any other.
		return person !== null && person.id === invitation.accepted_by
			? { kind: 'enter', invitation, presentation, person }
			: answer(invitationMailPage({ presentation, reason: invitation.accepted_at === null ? 'ended' : 'used', invitation, token }))
	}
	const offer = await openInvitationOffer(services, invitation)
	if (offer.kind === 'not_allowed') return answer(acceptanceRefusedPage(presentation, 'not_allowed'))
	if (session !== null) {
		const owns = person !== null && person.type === 'user' && principalStatus(person) !== 'disabled' && person.email === invitation.email
		return owns ? { kind: 'enter', invitation, presentation, person } : answer(invitationOtherAccountPage({ presentation, invitation, token }))
	}
	if (offer.kind === 'create') return { kind: 'enter', invitation, presentation, person: null }
	if (offer.kind === 'no_account') return answer(noAccountPage(presentation, invitation))
	const owner = await services.repositories.principals.getUserByEmail(invitation.email)
	return answer(
		owner !== null && owner.disabled_at === null && maySignInByEmail(owner, services.config)
			? invitationMailPage({ presentation, reason: 'have_account', invitation, token })
			: signInFirst(services, presentation),
	)
}

async function enter(
	context: Context,
	linked: AppPresentation,
	{ token, ephemeral }: { readonly token: string; readonly ephemeral: boolean },
	step: Extract<Step, { kind: 'enter' }>,
): Promise<Response> {
	const { request, services, env, ctx, requestId, client } = context
	const { invitation, presentation, person } = step
	if (person === null) {
		// Before the person exists, so nothing is left to read between their session and the answer that carries its cookie.
		const redirect = landingUrl(presentation) ?? await installationLanding(services)
		const outcome = await acceptCreatingPrincipal(services, invitation, null, requestId)
		if (outcome.ok) {
			return issueSession(request, services, env, ctx, {
				principalId: outcome.principal.id,
				signInRevision: outcome.principal.sign_in_revision,
				email: outcome.principal.email,
				authenticationMethod: 'email',
				redirect,
				reason: 'invitation_email_login',
				requestId,
				client,
				rememberDevice: !ephemeral,
				ephemeral,
				app: invitation.app,
			})
		}
		// Something was first: another click, a sign-in, a newer link. The page says what the link offers now.
		return outcome.reason === 'invalid' || outcome.reason === 'sign_in'
			? show(context, linked, token)
			: acceptanceRefusedPage(presentation, outcome.reason)
	}
	const accepted = person.id === invitation.accepted_by ? null : await acceptInvitation(services, person, token, requestId)
	if (accepted !== null && !accepted.ok) return acceptanceRefusedPage(presentation, accepted.reason)
	const landing = await acceptedLanding(services, request, invitation, { locale: person.locale, brand: presentation.brand })
	return 'page' in landing ? landing.page : new Response(null, { status: 302, headers: redirectHeaders(landing.location) })
}
