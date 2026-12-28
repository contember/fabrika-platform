// A sign-in that proved its first factor and waits for its second. What it would open rides in a signed `__Host-` cookie
// for five minutes, like the OIDC flight: the signature proves IAM wrote it, the prefix that this browser holds it. The
// code form carries nothing of it, so a posted form names no principal and no destination.

import { oidcClaimRule } from '@fabrika/auth-core'
import { z } from 'zod'
import { type AppPresentation, installationConsole, presentationFor } from '../app-presentation'
import { normalizeOrigin } from '../handoff'
import { logError } from '../log'
import { type ChallengeProblem, secondFactorChallengePage } from '../second-factor-pages'
import { hashToken } from '../secret'
import type { Services } from '../services'
import { getSigner, verifyInternal } from '../signing'
import { clearCookie, readCookie, serializeCookie } from './cookies'
import type { Handoff } from './handoff'
import { endingFlightCookies } from './oidc-flight'
import type { AuthEnv } from './oidc-flight'

/** Host-only on IAM's host, outside the `__Host-px_` prefix the proxy strips upstream, so no application receives it. */
export const SECOND_FACTOR_COOKIE = '__Host-fabrika_second_factor'

/** Long enough to open an authenticator app and type a code; a sign-in that takes longer proves its first factor again. */
export const SECOND_FACTOR_CHALLENGE_TTL_SECONDS = 5 * 60

/** Audience of the challenge token — never an app id, so it passes as no access token, flight or device cookie. */
const SECOND_FACTOR_AUDIENCE = 'fabrika:iam:second-factor'

/** The login a verified code opens: what `issueSession` was given, less the request's own id. */
export interface PendingLogin {
	readonly principalId: string
	/** The principal's `sign_in_revision` its first factor saw: the login opens only while it is the same. */
	readonly signInRevision: number
	readonly idpSub: string | null
	readonly email: string | null
	readonly authenticationMethod: 'oidc' | 'password' | 'email'
	readonly redirect: string | null
	readonly reason: string
	readonly handoff: Handoff | null
	/** A password or an e-mail login earns the known-device cookie once it is recorded. */
	readonly rememberDevice: boolean
	/** An e-mail login on somebody else's computer (`LoginInput.ephemeral`). */
	readonly ephemeral: boolean
	/** The attempt an e-mail login spent (`LoginInput.attemptId`). */
	readonly attemptId: string | null
	/** The application the form speaks for when there is no handoff. */
	readonly app: string | null
	/** The invitation the login accepts once it is open (`LoginInput.invitationId`). */
	readonly invitationId: string | null
}

/** A pending login as its cookie holds it. */
export interface HeldLogin extends PendingLogin {
	/** `claimRule` as the first factor met it; null for none, and for a password. */
	readonly claimRule: string | null
}

const handoffSchema = z.object({ app: z.string(), returnUrl: z.string(), state: z.string(), challenge: z.string() })
const pendingSchema = z.object({
	sub: z.string().min(1),
	sr: z.number().int(),
	idp: z.string().nullable(),
	em: z.string().nullable(),
	am: z.enum(['oidc', 'password', 'email']),
	rd: z.string().nullable(),
	rs: z.string(),
	ho: handoffSchema.nullable(),
	dv: z.boolean(),
	// Absent from a cookie a release before e-mail sign-in signed.
	ep: z.boolean().optional(),
	at: z.string().nullable().optional(),
	ap: z.string().nullable().optional(),
	iv: z.string().nullable().optional(),
	// Absent from a cookie signed before the rule existed, which met none.
	cr: z.string().nullish(),
})

/** The pending login the request's challenge cookie proves, or null when it is absent, forged, expired or malformed. */
export async function readPendingLogin(env: AuthEnv, request: Request): Promise<HeldLogin | null> {
	const raw = readCookie(request.headers.get('cookie'), SECOND_FACTOR_COOKIE)
	if (raw === null || raw === '') return null
	const parsed = pendingSchema.safeParse(await verifyInternal(await getSigner(env), raw, SECOND_FACTOR_AUDIENCE))
	if (!parsed.success) return null
	const { sub, sr, idp, em, am, rd, rs, ho, dv, ep = false, at = null, ap = null, iv = null, cr } = parsed.data
	return {
		principalId: sub,
		signInRevision: sr,
		idpSub: idp,
		email: em,
		authenticationMethod: am,
		redirect: rd,
		reason: rs,
		handoff: ho,
		rememberDevice: dv,
		ephemeral: ep,
		attemptId: at,
		app: ap,
		invitationId: iv,
		claimRule: cr ?? null,
	}
}

/**
 * A digest of the claims an OIDC sign-in must carry now (`OIDC_REQUIRED_CLAIMS`), or null when none are required. A
 * held login keeps no claim of its token, only the rule the token met, so a rule set or changed since is noticed.
 */
export async function claimRule(services: Services): Promise<string | null> {
	const required = services.oidc?.requiredClaims
	return required === undefined || required.size === 0 ? null : await hashToken(oidcClaimRule(required))
}

/**
 * Answer a first factor with the code form and the cookie that holds the pending login. An OIDC flight is spent here,
 * as on every other end of its callback.
 */
export async function challengeSecondFactor(
	services: Services,
	env: AuthEnv,
	request: Request,
	pending: PendingLogin,
	brand?: AppPresentation['brand'],
): Promise<Response> {
	const token = await (await getSigner(env)).signInternal(
		{
			sub: pending.principalId,
			sr: pending.signInRevision,
			idp: pending.idpSub,
			em: pending.email,
			am: pending.authenticationMethod,
			rd: pending.redirect,
			rs: pending.reason,
			ho: pending.handoff,
			dv: pending.rememberDevice,
			ep: pending.ephemeral,
			at: pending.attemptId,
			ap: pending.app,
			iv: pending.invitationId,
			cr: pending.authenticationMethod === 'oidc' ? await claimRule(services) : null,
		},
		SECOND_FACTOR_AUDIENCE,
		SECOND_FACTOR_CHALLENGE_TTL_SECONDS,
	)
	const response = await challengePage(services, request, pending, { brand })
	response.headers.append(
		'Set-Cookie',
		serializeCookie(SECOND_FACTOR_COOKIE, token, {
			httpOnly: true,
			secure: true,
			sameSite: 'Lax',
			maxAge: SECOND_FACTOR_CHALLENGE_TTL_SECONDS,
			path: '/',
		}),
	)
	if (pending.authenticationMethod === 'oidc') {
		for (const cookie of endingFlightCookies()) response.headers.append('Set-Cookie', cookie)
	}
	return response
}

/**
 * The code form for `pending`, again with `problem`. Its `form-action` admits the one origin the verified login lands
 * on: the handoff's registered origin, the IAM-chosen landing, or the console for a login with no destination. A mail
 * sign-in has spoken the person's own language by now, and goes on in it; a language that cannot be read ends no login.
 */
export async function challengePage(
	services: Services,
	request: Request,
	pending: PendingLogin,
	{ problem, brand }: { readonly problem?: ChallengeProblem; readonly brand?: AppPresentation['brand'] | undefined } = {},
): Promise<Response> {
	const locale = pending.authenticationMethod === 'email' ? await personLocale(services, pending.principalId) : null
	const presentation = await presentationFor(services, pending.handoff?.app ?? pending.app, {
		request,
		locale,
		...(brand === undefined ? {} : { brand }),
	})
	const destination = pending.handoff?.returnUrl ?? pending.redirect ?? await installationConsole(services)
	const origin = destination === null ? null : normalizeOrigin(destination)
	return secondFactorChallengePage({
		presentation,
		...(origin === null ? {} : { redirectOrigin: origin }),
		...(problem === undefined ? {} : { problem }),
	})
}

async function personLocale(services: Services, principalId: string): Promise<string | null> {
	try {
		return (await services.repositories.principals.getPrincipalById(principalId))?.locale ?? null
	} catch (err) {
		logError("the language of a second factor's page could not be read", err)
		return null
	}
}

/** The `Set-Cookie` that spends the challenge. */
export function endingChallengeCookie(): string {
	return clearCookie(SECOND_FACTOR_COOKIE, { path: '/' })
}
