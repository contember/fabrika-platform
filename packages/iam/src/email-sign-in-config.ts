// The settings of signing in by mail (ADR-0102): off by default, for external people unless the installation says everyone,
// and how long a session lasts after the person's last visit. Both runtimes read them here, so both refuse the same values.

const DAY_SECONDS = 24 * 60 * 60

export const DEFAULT_EMAIL_SESSION_DAYS = 90

/** The longest `EMAIL_SESSION_DAYS`, and how long a session of the method lives after its sign-in whatever the visits. */
export const MAX_EMAIL_SESSION_DAYS = 365
export const EMAIL_SESSION_CAP_SECONDS = MAX_EMAIL_SESSION_DAYS * DAY_SECONDS

/** A sign-in on somebody else's computer: it does not move, and its cookies end with the browser. */
export const EPHEMERAL_SESSION_SECONDS = 8 * 60 * 60

/** Whom the installation lets sign in by mail, beside each person's own permission. */
export type EmailSignInAudience = 'external' | 'everyone'

export interface EmailSignInConfig {
	readonly enabled: boolean
	readonly audience: EmailSignInAudience
	/** How long a session lasts after the person's last visit. */
	readonly sessionSeconds: number
}

const DAYS = /^[1-9][0-9]{0,2}$/

/** The three variables as a source holds them. */
export interface EmailSignInVariables {
	readonly enabled: string | undefined
	readonly audience: string | undefined
	readonly sessionDays: string | undefined
}

/**
 * The method's settings, or the reason they cannot stand: a value that is none, no transport to send the mail with, or no
 * other method beside it. Each person's mail sign-in is a permission that somebody signed in gives, so it is no way in
 * for an installation's first administrator. `prefix` names the variables as the caller's source spells them.
 */
export function emailSignInConfig(
	raw: EmailSignInVariables,
	installation: { readonly otherMethod: boolean; readonly transport: boolean },
	prefix: '' | 'FABRIKA_IAM_' = '',
): EmailSignInConfig {
	const name = `${prefix}EMAIL_SIGN_IN_ENABLED`
	const config: EmailSignInConfig = {
		enabled: parseEnabled(raw.enabled, name),
		audience: parseAudience(raw.audience, `${prefix}EMAIL_SIGN_IN_FOR`),
		sessionSeconds: parseSessionSeconds(raw.sessionDays, `${prefix}EMAIL_SESSION_DAYS`),
	}
	if (config.enabled && !installation.otherMethod) throw new Error(`${name} needs OIDC or passwords beside it, for the administrators`)
	if (config.enabled && !installation.transport) {
		throw new Error(`${name} needs an e-mail transport: set FABRIKA_EMAIL_PROVIDER, or switch the method off`)
	}
	return config
}

function parseEnabled(raw: string | undefined, name: string): boolean {
	const value = (raw ?? '').trim()
	if (value === '' || value === 'false') return false
	if (value === 'true') return true
	throw new Error(`${name} must be 'true' or 'false'`)
}

/** Unset or empty is the default, and anything but 1 to 365 whole days is refused. */
function parseSessionSeconds(raw: string | undefined, name: string): number {
	const value = (raw ?? '').trim()
	if (value === '') return DEFAULT_EMAIL_SESSION_DAYS * DAY_SECONDS
	if (!DAYS.test(value) || Number.parseInt(value, 10) > MAX_EMAIL_SESSION_DAYS) {
		throw new Error(`${name} must be a whole number of days from 1 to ${MAX_EMAIL_SESSION_DAYS}`)
	}
	return Number.parseInt(value, 10) * DAY_SECONDS
}

function parseAudience(raw: string | undefined, name: string): EmailSignInAudience {
	const value = (raw ?? '').trim()
	if (value === '' || value === 'external') return 'external'
	if (value === 'everyone') return 'everyone'
	throw new Error(`${name} must be 'external' or 'everyone'`)
}

/**
 * How stale a session's last recorded visit is before the next one is written: a day, so a person working all day writes
 * once. A visit also moves the end of a mail sign-in, which lasts `slidingSeconds` from it: there it is half of that where
 * that is shorter, so a one-day session of a daily visitor still moves in time. Null for a session whose end stays.
 */
export function visitStaleSeconds(slidingSeconds: number | null): number {
	return slidingSeconds === null ? DAY_SECONDS : Math.min(DAY_SECONDS, Math.floor(slidingSeconds / 2))
}
