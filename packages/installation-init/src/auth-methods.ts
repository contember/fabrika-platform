// IAM's human authentication methods as the installers take them: `--auth-methods`, or the switches beside it, the
// settings of signing in by e-mail, and the OIDC client's coordinates. What a provider writes for them, and what it defaults to when the operator
// names none, is the provider's own.

import { parseOidcPresentation, parseOidcRequiredClaims } from '@fabrika/auth-core'
import type { InstallationEmail } from './email'
import { type CommandEnv, readEnv, readFlag, requiredSetting, setting } from './options'
import type { InstallationAuthentication } from './service-environment'

export const AUTH_METHODS_FLAG = '--auth-methods'
export const OIDC_ISSUER_FLAG = '--oidc-issuer'
export const OIDC_CLIENT_ID_FLAG = '--oidc-client-id'

/** The installer's input names. IAM's own names differ per runtime; the provider maps them. */
export const OIDC_ISSUER_INPUT = 'FABRIKA_IAM_OIDC_ISSUER'
export const OIDC_CLIENT_ID_INPUT = 'FABRIKA_IAM_OIDC_CLIENT_ID'
/** A credential: environment only, and no flag. */
export const OIDC_CLIENT_SECRET_INPUT = 'FABRIKA_IAM_OIDC_CLIENT_SECRET'
/** Optional JSON (`parseOidcRequiredClaims`), so environment only as well: no shell has to quote it on a command line. */
export const OIDC_REQUIRED_CLAIMS_INPUT = 'FABRIKA_IAM_OIDC_REQUIRED_CLAIMS'

/** How the sign-in page offers the provider, under IAM's own names. Optional and without a flag, as the claims are. */
export const OIDC_FIRST_VARIABLE = 'FABRIKA_IAM_OIDC_FIRST'
export const OIDC_DISPLAY_NAME_VARIABLE = 'FABRIKA_IAM_OIDC_DISPLAY_NAME'

/** Bare: this install takes away the claims an earlier run of it required. */
export const REMOVE_OIDC_REQUIRED_CLAIMS_FLAG = '--remove-oidc-required-claims'

const OIDC_ENABLED_VARIABLE = 'FABRIKA_IAM_OIDC_ENABLED'
const PASSWORD_ENABLED_VARIABLE = 'FABRIKA_IAM_PASSWORD_ENABLED'

/** Signing in by e-mail (ADR-0102). The settings beside the switch have no flag: IAM's defaults suit most installations. */
export const EMAIL_SIGN_IN_ENABLED_VARIABLE = 'FABRIKA_IAM_EMAIL_SIGN_IN_ENABLED'
export const EMAIL_SIGN_IN_FOR_VARIABLE = 'FABRIKA_IAM_EMAIL_SIGN_IN_FOR'
export const EMAIL_SESSION_DAYS_VARIABLE = 'FABRIKA_IAM_EMAIL_SESSION_DAYS'

const AUTH_METHODS = ['oidc', 'password', 'email'] as const
/** The methods as the commands' help and their refusals spell them. */
export const AUTH_METHODS_SYNTAX = 'oidc|password|oidc,password[,email]'

/** What the commands' help says of the e-mail method's settings. */
export const EMAIL_SIGN_IN_HELP =
	`Signing in by email takes two more variables, with no flag: ${EMAIL_SIGN_IN_FOR_VARIABLE} (external, the default, or
everyone) and ${EMAIL_SESSION_DAYS_VARIABLE} (1 to 365, 90 by default), the days a sign-in lasts after the last visit.`

/** Signing in by e-mail as the operator asks for it; a setting left out keeps IAM's default. */
export interface EmailSignInSettings {
	readonly audience?: 'external' | 'everyone'
	readonly sessionDays?: number
}

/** IAM's own defaults (its `email-sign-in-config.ts`), for an installer that states every setting. */
export const EMAIL_SIGN_IN_DEFAULTS: Required<EmailSignInSettings> = { audience: 'external', sessionDays: 90 }

/**
 * OIDC, passwords or both: IAM refuses to boot with neither, so neither is not a value. Signing in by e-mail stands beside
 * them, never alone: a person's permission for it is given by somebody signed in, so it admits no first administrator.
 */
export type AuthMethods =
	& (
		| { readonly oidcEnabled: true; readonly passwordEnabled: boolean }
		| { readonly oidcEnabled: false; readonly passwordEnabled: true }
	)
	& { readonly emailSignIn?: EmailSignInSettings }

/** The OIDC client IAM signs people in with. */
export interface OidcClient {
	readonly issuer: string
	readonly clientId: string
	/** Never logged, never printed. */
	readonly clientSecret: string
	/** The claims every sign-in's id_token must carry, as IAM reads them (`OIDC_REQUIRED_CLAIMS`); absent for none. */
	readonly requiredClaims?: string
	/** The provider comes first on the sign-in page; absent keeps it under the password form. */
	readonly first?: true
	/** The provider's name on its button; absent keeps the generic words. */
	readonly displayName?: string
}

const authMethods = (oidcEnabled: boolean, passwordEnabled: boolean): AuthMethods => {
	if (oidcEnabled) return { oidcEnabled: true, passwordEnabled }
	if (passwordEnabled) return { oidcEnabled: false, passwordEnabled: true }
	throw new Error('At least one IAM authentication method must be enabled, OIDC or passwords: signing in by e-mail does not stand alone')
}

const parseBoolean = (value: string, name: string): boolean => {
	if (value === 'true') return true
	if (value === 'false') return false
	throw new Error(`${name} must be true or false`)
}

/** IAM refuses to boot on a value it does not know, so the installer refuses it first. */
const readEmailSignInSettings = (env: CommandEnv): EmailSignInSettings => {
	const audience = readEnv(env, EMAIL_SIGN_IN_FOR_VARIABLE)
	if (audience !== undefined && audience !== 'external' && audience !== 'everyone') {
		throw new Error(`${EMAIL_SIGN_IN_FOR_VARIABLE} must be external or everyone`)
	}
	const days = readEnv(env, EMAIL_SESSION_DAYS_VARIABLE)
	if (days !== undefined && (!/^[1-9][0-9]{0,2}$/.test(days) || Number(days) > 365)) {
		throw new Error(`${EMAIL_SESSION_DAYS_VARIABLE} must be a whole number of days from 1 to 365`)
	}
	return { ...(audience === undefined ? {} : { audience }), ...(days === undefined ? {} : { sessionDays: Number(days) }) }
}

/** The variables that say `settings`; none for a setting left to IAM. */
export const emailSignInVariables = (settings: EmailSignInSettings | undefined): Record<string, string> =>
	settings === undefined ? {} : {
		[EMAIL_SIGN_IN_ENABLED_VARIABLE]: 'true',
		...(settings.audience === undefined ? {} : { [EMAIL_SIGN_IN_FOR_VARIABLE]: settings.audience }),
		...(settings.sessionDays === undefined ? {} : { [EMAIL_SESSION_DAYS_VARIABLE]: String(settings.sessionDays) }),
	}

/** Signing in by e-mail needs a transport; IAM would refuse to boot without one. */
export const requireMailForEmailSignIn = (settings: EmailSignInSettings | undefined, email: InstallationEmail): void => {
	if (settings !== undefined && email.kind === 'none') {
		throw new Error('Signing in by e-mail needs an email provider: name one with --email-provider, or leave `email` out of the methods')
	}
}

/**
 * `--auth-methods`, or the switches the environment carries: OIDC and passwords together, signing in by e-mail optional.
 *
 * With neither, `fallback` when the provider has one, and an error naming both ways in when it has none.
 */
export const readAuthMethods = (argv: readonly string[], env: CommandEnv, fallback?: AuthMethods): AuthMethods => {
	const flag = readFlag(argv, AUTH_METHODS_FLAG)
	if (flag !== undefined) {
		const methods = flag.split(',').map((item) => item.trim())
		const unknown = methods.find((method) => !AUTH_METHODS.some((known) => known === method))
		if (unknown !== undefined || methods.length > AUTH_METHODS.length) {
			throw new Error(`${AUTH_METHODS_FLAG} takes oidc, password, or oidc,password, and email beside them, not \`${flag}\``)
		}
		const chosen = authMethods(methods.includes('oidc'), methods.includes('password'))
		return methods.includes('email') ? { ...chosen, emailSignIn: readEmailSignInSettings(env) } : chosen
	}
	const email = readEnv(env, EMAIL_SIGN_IN_ENABLED_VARIABLE)
	const beside = email !== undefined && parseBoolean(email, EMAIL_SIGN_IN_ENABLED_VARIABLE) ? { emailSignIn: readEmailSignInSettings(env) } : {}
	const oidc = readEnv(env, OIDC_ENABLED_VARIABLE)
	const password = readEnv(env, PASSWORD_ENABLED_VARIABLE)
	if (oidc === undefined && password === undefined) {
		if (fallback !== undefined) return { ...fallback, ...beside }
		throw new Error(
			`${AUTH_METHODS_FLAG}=<${AUTH_METHODS_SYNTAX}> or ${OIDC_ENABLED_VARIABLE} + ${PASSWORD_ENABLED_VARIABLE} is required`,
		)
	}
	if (oidc === undefined || password === undefined) {
		throw new Error(`${OIDC_ENABLED_VARIABLE} and ${PASSWORD_ENABLED_VARIABLE} must be configured together`)
	}
	return { ...authMethods(parseBoolean(oidc, OIDC_ENABLED_VARIABLE), parseBoolean(password, PASSWORD_ENABLED_VARIABLE)), ...beside }
}

/** An issuer IAM can discover `/.well-known/openid-configuration` under. The value is a public URL, so it is quoted. */
export const checkedOidcIssuer = (issuer: string): string => {
	if (!URL.canParse(issuer)) {
		throw new Error(`${OIDC_ISSUER_FLAG} / ${OIDC_ISSUER_INPUT} is not a URL: \`${issuer}\``)
	}
	return issuer
}

/**
 * The claims a sign-in must carry, when the environment names any. IAM refuses to start with a value it cannot read, so
 * this does too, one of spaces alone included: read as unset, it would leave the check off. The value goes on as JSON of
 * one line without an apostrophe, which every installer's file and command line carries unchanged.
 */
export const readRequiredClaims = (env: CommandEnv): { readonly requiredClaims?: string } => {
	const given = env[OIDC_REQUIRED_CLAIMS_INPUT]
	parseOidcRequiredClaims(given, OIDC_REQUIRED_CLAIMS_INPUT)
	if (given === undefined || given === '') return {}
	return { requiredClaims: JSON.stringify(JSON.parse(given)).replaceAll("'", '\\u0027') }
}

/** How the sign-in page offers the provider. Refused where IAM would refuse to boot: the provider first with OIDC off. */
const readOidcPresentation = (env: CommandEnv, oidcEnabled: boolean): Pick<OidcClient, 'first' | 'displayName'> => {
	const raw = { first: env[OIDC_FIRST_VARIABLE], displayName: env[OIDC_DISPLAY_NAME_VARIABLE] }
	const { first, displayName } = parseOidcPresentation(raw, oidcEnabled, 'FABRIKA_IAM_')
	return { ...(first ? { first } : {}), ...(displayName === null ? {} : { displayName }) }
}

/** Whether the operator said that this install takes the required claims away. */
export const readRequiredClaimsRemoval = (argv: readonly string[], env: CommandEnv): { readonly removesRequiredClaims?: true } => {
	if (!argv.includes(REMOVE_OIDC_REQUIRED_CLAIMS_FLAG)) return {}
	if (readRequiredClaims(env).requiredClaims !== undefined) {
		throw new Error(`${REMOVE_OIDC_REQUIRED_CLAIMS_FLAG} was given, but ${OIDC_REQUIRED_CLAIMS_INPUT} names claims to require`)
	}
	return { removesRequiredClaims: true }
}

/**
 * Refuses an install whose choices would replace an earlier run's and take away the claims that run required (`held`)
 * without the operator saying so: a variable forgotten and one left out on purpose look the same, and IAM would admit
 * accounts of every organization. An install that leaves OIDC out is refused too, because the next one that turns it on
 * would find no claims to miss.
 */
export const checkRequiredClaimsKept = (
	held: string | undefined,
	authentication: InstallationAuthentication,
	removesRequiredClaims = false,
): void => {
	if (held === undefined || held === '' || removesRequiredClaims || authentication.oidc?.requiredClaims !== undefined) return
	throw new Error(
		'the installation requires claims of every OIDC sign-in, and this run would take them away: '
			+ `name them in ${OIDC_REQUIRED_CLAIMS_INPUT}, with oidc among ${AUTH_METHODS_FLAG}, or give ${REMOVE_OIDC_REQUIRED_CLAIMS_FLAG}`,
	)
}

/**
 * An install's sign-in methods, password alone where it names none, and with OIDC its client: the issuer and the client
 * id from a flag or the variable beside it, the client's secret and the claims a sign-in must carry, if any, from the
 * environment only. There are no placeholders: IAM refuses to boot with OIDC on and any of the three missing, so a run that
 * turns OIDC on names a real client. For the same reason signing in by e-mail is refused without `email`, the
 * installation's transport.
 */
export const readInstallationAuthentication = (argv: readonly string[], env: CommandEnv, email: InstallationEmail): InstallationAuthentication => {
	const methods = readAuthMethods(argv, env, { oidcEnabled: false, passwordEnabled: true })
	requireMailForEmailSignIn(methods.emailSignIn, email)
	const beside = methods.emailSignIn === undefined ? {} : { emailSignIn: methods.emailSignIn }
	const presentation = readOidcPresentation(env, methods.oidcEnabled)
	if (!methods.oidcEnabled) {
		refuseFlags(argv, [OIDC_ISSUER_FLAG, OIDC_CLIENT_ID_FLAG], 'OIDC is not among the IAM authentication methods')
		return { passwordEnabled: methods.passwordEnabled, ...beside }
	}
	const clientSecret = readEnv(env, OIDC_CLIENT_SECRET_INPUT)
	if (clientSecret === undefined) throw new Error(`${OIDC_CLIENT_SECRET_INPUT} is required in the environment (it has no flag)`)
	const oidc = {
		issuer: checkedOidcIssuer(requiredSetting(setting(argv, env, OIDC_ISSUER_FLAG, OIDC_ISSUER_INPUT), OIDC_ISSUER_FLAG, OIDC_ISSUER_INPUT)),
		clientId: requiredSetting(setting(argv, env, OIDC_CLIENT_ID_FLAG, OIDC_CLIENT_ID_INPUT), OIDC_CLIENT_ID_FLAG, OIDC_CLIENT_ID_INPUT),
		clientSecret,
		...readRequiredClaims(env),
		...presentation,
	}
	return methods.passwordEnabled ? { passwordEnabled: true, oidc, ...beside } : { passwordEnabled: false, oidc, ...beside }
}

/** A flag that only means something under a selection the run did not make is refused, not ignored. */
export const refuseFlags = (argv: readonly string[], flags: readonly string[], why: string): void => {
	const given = flags.find((flag) => readFlag(argv, flag) !== undefined)
	if (given !== undefined) {
		throw new Error(`${given} was given, but ${why}`)
	}
}
