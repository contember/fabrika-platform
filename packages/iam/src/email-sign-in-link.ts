// The link of a sign-in mail (ADR-0102): how it is built, what the installation may send, and the one link nobody asked for,
// which an administrator sends to a person.

import { uuidv7 } from '@fabrika/platform'
import { type AppPresentation, appQuery, withPersonLocale } from './app-presentation'
import { attemptBlocked, type AttemptLimit, isSpent } from './auth/throttle'
import { catalogFor } from './catalog'
import type { EmailSignInAttemptRow, PrincipalRow } from './db'
import { emailAddressHash } from './email-identity'
import { EMAIL_OPEN_PATH } from './email-sign-in-pages'
import { EMAIL_SEND_DEADLINE_MS } from './messages'
import { randomToken } from './oidc'
import { parseLocale } from './person-locale'
import { unixNow } from './repositories/sql'
import { hashToken } from './secret'
import type { Services } from './services'

/** How long a link and its code work. */
export const EMAIL_SIGN_IN_TTL_SECONDS = 15 * 60

/** Mails of the installation: a thousand in 15 minutes. */
const INSTALLATION_MAILS: AttemptLimit = { maxAttempts: 1_001, windowSeconds: 15 * 60 }
const INSTALLATION_KEY = 'email-sign-in:installation'
/** Links an administrator sends to one address: five in 15 minutes, apart from the ones its owner asks for. */
const SENT_LINKS: AttemptLimit = { maxAttempts: 6, windowSeconds: 15 * 60 }

/** Whether the installation is over its mails now, spending nothing. */
export async function installationMailsBlocked(services: Services): Promise<boolean> {
	return isSpent(services, await hashToken(INSTALLATION_KEY), INSTALLATION_MAILS)
}

/** Count a mail that is about to go out; true when it may not. */
export async function installationMailRefused(services: Services): Promise<boolean> {
	return attemptBlocked(services, await hashToken(INSTALLATION_KEY), INSTALLATION_MAILS)
}

/** The token rides behind the `#`, so no request, log or referrer holds it; the page's script posts it. */
export function signInLinkUrl(services: Services, presentation: AppPresentation, token: string): string {
	const url = new URL(`${EMAIL_OPEN_PATH}${appQuery(presentation)}`, services.config.issuer)
	url.hash = new URLSearchParams({ token }).toString()
	return url.toString()
}

/** Stands for the browser on an attempt an administrator opened. No hash of a cookie equals it, so its code signs nobody in. */
const ADMINISTRATOR = 'administrator:'

/** Whether an administrator opened the attempt, so there is no browser that asked and no place to type a code. */
export function isSentAttempt(attempt: Pick<EmailSignInAttemptRow, 'browser_hash'>): boolean {
	return attempt.browser_hash.startsWith(ADMINISTRATOR)
}

/**
 * Mail `person` a link to sign in with. A newer one ends the one before it and none of the person's own requests. The
 * attempt names the person from the start; who they are and what they may is asked again when the link is used.
 */
export async function sendSignInLink(
	services: Services,
	person: PrincipalRow & { readonly email: string },
	application: AppPresentation,
): Promise<{ readonly sent: true; readonly expiresAt: number } | { readonly sent: false; readonly reason: 'throttled' | 'undelivered' }> {
	const emailHash = await emailAddressHash(person.email)
	if (await attemptBlocked(services, `${emailHash}:sent-links`, SENT_LINKS) || await installationMailRefused(services)) {
		return { sent: false, reason: 'throttled' }
	}
	const presentation = withPersonLocale(application, parseLocale(person.locale))
	const id = uuidv7()
	const token = randomToken(32)
	const expiresAt = unixNow() + EMAIL_SIGN_IN_TTL_SECONDS
	await services.repositories.emailSignIn.open({
		id,
		emailHash,
		tokenHash: await hashToken(token),
		browserHash: `${ADMINISTRATOR}${person.id}`,
		app: presentation.app,
		returnUrl: null,
		locale: presentation.personLocale,
		clientLabel: null,
		ephemeral: false,
		expiresAt,
	})
	if (!await services.repositories.emailSignIn.bindPrincipal(id, person.id)) return { sent: false, reason: 'undelivered' }
	try {
		if (services.email === null) throw new Error('no transport')
		await services.email.send({
			to: person.email,
			idempotencyKey: `iam-email-sign-in-${id}`,
			...catalogFor(presentation.locale).sentSignIn({
				appName: presentation.displayName,
				actionUrl: signInLinkUrl(services, presentation, token),
			}),
		}, AbortSignal.timeout(EMAIL_SEND_DEADLINE_MS))
	} catch {
		// A provider's error may carry the address or the message.
		console.error('A sign-in link could not be sent')
		return { sent: false, reason: 'undelivered' }
	}
	return { sent: true, expiresAt }
}
