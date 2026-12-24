import { describe, expect, test } from 'bun:test'
import { emailSignInVariables, readAuthMethods, readInstallationAuthentication } from '../auth-methods'
import type { InstallationEmail } from '../email'

const MAIL: InstallationEmail = { kind: 'provider', variables: new Map([['FABRIKA_EMAIL_PROVIDER', 'smtp']]), secretNames: new Set() }
const PAIR = { FABRIKA_IAM_OIDC_ENABLED: 'false', FABRIKA_IAM_PASSWORD_ENABLED: 'true' }

describe('signing in by e-mail as an installation chooses it', () => {
	test('is off until the operator names it, by the flag or by its variable', () => {
		const password = { oidcEnabled: false, passwordEnabled: true } as const
		expect(readAuthMethods(['--auth-methods=password'], {})).toEqual(password)
		expect(readAuthMethods([], PAIR)).toEqual(password)
		expect(readAuthMethods([], { ...PAIR, FABRIKA_IAM_EMAIL_SIGN_IN_ENABLED: 'false' })).toEqual(password)
		expect(readAuthMethods([], {}, password)).toEqual(password)
		// The settings alone turn nothing on, and the flag lists every method, so it beats the variable.
		expect(readAuthMethods([], { ...PAIR, FABRIKA_IAM_EMAIL_SIGN_IN_FOR: 'everyone' })).toEqual(password)
		expect(readAuthMethods(['--auth-methods=password'], { FABRIKA_IAM_EMAIL_SIGN_IN_ENABLED: 'true' })).toEqual(password)

		const both = { ...password, emailSignIn: {} }
		expect(readAuthMethods(['--auth-methods=password,email'], {})).toEqual(both)
		expect(readAuthMethods([], { ...PAIR, FABRIKA_IAM_EMAIL_SIGN_IN_ENABLED: 'true' })).toEqual(both)
		expect(readAuthMethods([], { FABRIKA_IAM_EMAIL_SIGN_IN_ENABLED: 'true' }, password)).toEqual(both)
	})

	test('never stands alone, and needs a mail provider', () => {
		expect(() => readAuthMethods(['--auth-methods=email'], {})).toThrow('signing in by e-mail does not stand alone')
		expect(() =>
			readAuthMethods([], { FABRIKA_IAM_OIDC_ENABLED: 'false', FABRIKA_IAM_PASSWORD_ENABLED: 'false', FABRIKA_IAM_EMAIL_SIGN_IN_ENABLED: 'true' })
		)
			.toThrow('signing in by e-mail does not stand alone')
		expect(() => readInstallationAuthentication(['--auth-methods=password,email'], {}, { kind: 'none' })).toThrow('needs an email provider')
		expect(readInstallationAuthentication(['--auth-methods=password,email'], {}, MAIL)).toEqual({ passwordEnabled: true, emailSignIn: {} })
		expect(
			readInstallationAuthentication(['--auth-methods=oidc,email', '--oidc-issuer=https://idp.example.com', '--oidc-client-id=id'], {
				FABRIKA_IAM_OIDC_CLIENT_SECRET: 'secret',
			}, MAIL),
		).toEqual({ passwordEnabled: false, oidc: { issuer: 'https://idp.example.com', clientId: 'id', clientSecret: 'secret' }, emailSignIn: {} })
	})

	test('takes whom it is for and how long it lasts from the environment, and refuses what IAM would not start on', () => {
		const settings = (env: Record<string, string>) => readAuthMethods(['--auth-methods=password,email'], env).emailSignIn
		const chosen = settings({ FABRIKA_IAM_EMAIL_SIGN_IN_FOR: 'everyone', FABRIKA_IAM_EMAIL_SESSION_DAYS: '30' })
		expect(chosen).toEqual({ audience: 'everyone', sessionDays: 30 })
		expect(emailSignInVariables(chosen)).toEqual({
			FABRIKA_IAM_EMAIL_SIGN_IN_ENABLED: 'true',
			FABRIKA_IAM_EMAIL_SIGN_IN_FOR: 'everyone',
			FABRIKA_IAM_EMAIL_SESSION_DAYS: '30',
		})
		expect(emailSignInVariables({})).toEqual({ FABRIKA_IAM_EMAIL_SIGN_IN_ENABLED: 'true' })
		expect(emailSignInVariables(undefined)).toEqual({})
		expect(() => settings({ FABRIKA_IAM_EMAIL_SIGN_IN_FOR: 'internal' })).toThrow('FABRIKA_IAM_EMAIL_SIGN_IN_FOR must be external or everyone')
		for (const days of ['0', '366', '1.5', '-3', 'ninety']) {
			expect(() => settings({ FABRIKA_IAM_EMAIL_SESSION_DAYS: days })).toThrow('must be a whole number of days from 1 to 365')
		}
		expect(() => readAuthMethods([], { ...PAIR, FABRIKA_IAM_EMAIL_SIGN_IN_ENABLED: 'yes' })).toThrow('must be true or false')
	})
})
