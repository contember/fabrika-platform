import { describe, expect, test } from 'bun:test'
import {
	checkRequiredClaimsKept,
	emailSignInVariables,
	readAuthMethods,
	readInstallationAuthentication,
	readRequiredClaims,
	readRequiredClaimsRemoval,
} from '../auth-methods'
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

const read = (value: string | undefined) => readRequiredClaims({ FABRIKA_IAM_OIDC_REQUIRED_CLAIMS: value })

describe('the claims an installer takes from the environment', () => {
	test('unset and empty name none', () => {
		expect(read(undefined)).toEqual({})
		expect(read('')).toEqual({})
	})

	test('spaces alone are refused, as IAM would refuse them, not read as unset', () => {
		expect(() => read('   ')).toThrow('FABRIKA_IAM_OIDC_REQUIRED_CLAIMS must be a JSON object')
	})

	test('the value goes on as one line without an apostrophe, naming the same claims', () => {
		expect(read('{"hd":"example.com"}')).toEqual({ requiredClaims: '{"hd":"example.com"}' })
		const { requiredClaims = '' } = read('{\n\t"department": ["O\'Brien", "R&D"]\n}\n')
		expect(requiredClaims).not.toMatch(/['\n]/)
		expect(JSON.parse(requiredClaims)).toEqual({ department: ["O'Brien", 'R&D'] })
	})
})

describe('how the sign-in page offers the provider', () => {
	const read = (methods: string, env: Record<string, string>) =>
		readInstallationAuthentication([`--auth-methods=${methods}`, '--oidc-issuer=https://idp.example.com', '--oidc-client-id=id'], {
			FABRIKA_IAM_OIDC_CLIENT_SECRET: 'secret',
			...env,
		}, MAIL)

	test('is taken from the environment, and left out where nothing names it', () => {
		const client = { issuer: 'https://idp.example.com', clientId: 'id', clientSecret: 'secret' }
		expect(read('oidc,password', {}).oidc).toEqual(client)
		expect(read('oidc,password', { FABRIKA_IAM_OIDC_FIRST: 'false' }).oidc).toEqual(client)
		expect(read('oidc,password', { FABRIKA_IAM_OIDC_FIRST: 'true', FABRIKA_IAM_OIDC_DISPLAY_NAME: 'Microsoft' }).oidc)
			.toEqual({ ...client, first: true, displayName: 'Microsoft' })
	})

	test('is refused with the provider first and OIDC off, before anything is written', () => {
		expect(() => readInstallationAuthentication(['--auth-methods=password'], { FABRIKA_IAM_OIDC_FIRST: 'true' }, MAIL))
			.toThrow('FABRIKA_IAM_OIDC_FIRST needs OIDC enabled')
		expect(() => read('oidc', { FABRIKA_IAM_OIDC_DISPLAY_NAME: '<b>' })).toThrow('FABRIKA_IAM_OIDC_DISPLAY_NAME')
	})
})

describe('an install over an earlier one that required claims', () => {
	const claims = '{"hd":"example.com"}'
	const client = { issuer: 'https://login.example.com', clientId: 'fabrika', clientSecret: 'the-oidc-secret' }

	test('goes on where it names claims, the same or others, and where none were required', () => {
		for (const requiredClaims of [claims, '{"hd":["example.com","example.org"]}']) {
			expect(() => checkRequiredClaimsKept(claims, { passwordEnabled: true, oidc: { ...client, requiredClaims } })).not.toThrow()
		}
		for (const held of [undefined, '']) expect(() => checkRequiredClaimsKept(held, { passwordEnabled: false, oidc: client })).not.toThrow()
	})

	test('is refused where it names none, or leaves OIDC out, until the operator says so', () => {
		for (const authentication of [{ passwordEnabled: false, oidc: client } as const, { passwordEnabled: true } as const]) {
			expect(() => checkRequiredClaimsKept(claims, authentication)).toThrow(
				'name them in FABRIKA_IAM_OIDC_REQUIRED_CLAIMS, with oidc among --auth-methods, or give --remove-oidc-required-claims',
			)
			expect(() => checkRequiredClaimsKept(claims, authentication, true)).not.toThrow()
		}
	})

	test('the flag says it, and is refused beside claims to require', () => {
		expect(readRequiredClaimsRemoval([], {})).toEqual({})
		// `--yes` answers the question of a run, and does not say this.
		expect(readRequiredClaimsRemoval(['--yes'], {})).toEqual({})
		expect(readRequiredClaimsRemoval(['--remove-oidc-required-claims'], { FABRIKA_IAM_OIDC_REQUIRED_CLAIMS: '' })).toEqual({
			removesRequiredClaims: true,
		})
		expect(() => readRequiredClaimsRemoval(['--remove-oidc-required-claims'], { FABRIKA_IAM_OIDC_REQUIRED_CLAIMS: claims })).toThrow(
			'but FABRIKA_IAM_OIDC_REQUIRED_CLAIMS names claims to require',
		)
	})
})
