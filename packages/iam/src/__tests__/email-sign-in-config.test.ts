import { expect, test } from 'bun:test'
import { emailSessionSlideSeconds, emailSignInConfig, type EmailSignInVariables } from '../email-sign-in-config'

const DAY = 24 * 60 * 60
const ready = { otherMethod: true, transport: true }
const unset: EmailSignInVariables = { enabled: undefined, audience: undefined, sessionDays: undefined }

test('the method is off by default, for external people and for ninety days after the last visit', () => {
	const off = { enabled: false, audience: 'external', sessionSeconds: 90 * DAY } as const
	expect(emailSignInConfig(unset, ready)).toEqual(off)
	expect(emailSignInConfig({ enabled: ' ', audience: '', sessionDays: '' }, ready)).toEqual(off)
	// Off, it asks nothing of the installation.
	expect(emailSignInConfig(unset, { otherMethod: false, transport: false })).toEqual(off)
	expect(emailSignInConfig({ enabled: 'true', audience: 'everyone', sessionDays: '365' }, ready)).toEqual({
		enabled: true,
		audience: 'everyone',
		sessionSeconds: 365 * DAY,
	})
})

test('a value that is none is refused, switched on or off', () => {
	const refused: [Partial<EmailSignInVariables>, string][] = [
		[{ enabled: 'yes' }, "FABRIKA_IAM_EMAIL_SIGN_IN_ENABLED must be 'true' or 'false'"],
		[{ audience: 'internal' }, "FABRIKA_IAM_EMAIL_SIGN_IN_FOR must be 'external' or 'everyone'"],
		...['0', '366', '-1', '1.5', '90d', '0x5a', '1e2'].map((sessionDays): [Partial<EmailSignInVariables>, string] => [
			{ sessionDays },
			'FABRIKA_IAM_EMAIL_SESSION_DAYS must be a whole number of days from 1 to 365',
		]),
	]
	for (const [value, problem] of refused) expect(() => emailSignInConfig({ ...unset, ...value }, ready, 'FABRIKA_IAM_')).toThrow(problem)
})

test('the method needs a transport, and another method beside it for the administrators', () => {
	const on = { ...unset, enabled: 'true' }
	expect(() => emailSignInConfig(on, { otherMethod: true, transport: false })).toThrow('EMAIL_SIGN_IN_ENABLED needs an e-mail transport')
	expect(() => emailSignInConfig(on, { otherMethod: false, transport: true })).toThrow('EMAIL_SIGN_IN_ENABLED needs OIDC or passwords beside it')
})

test('a visit moves the end once a day, and in time for a session shorter than two', () => {
	const slide = (days: number) => emailSessionSlideSeconds({ enabled: true, audience: 'external', sessionSeconds: days * DAY })
	expect(slide(90)).toBe(DAY)
	expect(slide(2)).toBe(DAY)
	expect(slide(1)).toBe(DAY / 2)
})
