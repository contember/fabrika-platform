import { describe, expect, test } from 'bun:test'
import { groupedCode, iamMailCatalog, iamMessageTemplate, mailLocale, type MessageValues } from '../iam-mail'
import { LOCALES } from '../locale'

const INVITATION: MessageValues['invitation'] = {
	appName: 'Portal',
	role: 'editor',
	scope: 'workspace',
	recipient: 'person@example.test',
	inviterLabel: 'Inviter',
	companyLabel: '',
	message: '',
	actionUrl: 'https://iam.test/auth/invitations/accept?app=portal#token=t',
	expiresAt: 1_900_000_000,
	acceptance: 'sign_in',
}

const rendering = { displayName: 'Portal', appUrl: null, maxSubjectLength: 998 }

describe('mailLocale', () => {
	test("the person's language beats the application's, which beats the default", () => {
		expect(mailLocale({ person: 'uk', app: 'cs' })).toBe('uk')
		expect(mailLocale({ person: null, app: 'cs' })).toBe('cs')
		expect(mailLocale({})).toBe('en')
	})
})

describe('iamMailCatalog', () => {
	test('words each language differently and places the link in both bodies', () => {
		const subjects = LOCALES.map((locale) => iamMailCatalog(locale).messages.invitation(INVITATION).subject)
		expect(new Set(subjects).size).toBe(LOCALES.length)
		for (const locale of LOCALES) {
			const message = iamMailCatalog(locale).messages.invitation(INVITATION)
			expect(message.text).toContain(INVITATION.actionUrl)
			expect(message.html).toContain('https://iam.test/auth/invitations/accept?app=portal#token=t')
		}
		expect(iamMailCatalog('uk').messages.invitation(INVITATION).subject).toBe('Запрошення до застосунку Portal')
	})

	test('escapes every value it puts into HTML', () => {
		const html = iamMailCatalog('en').messages.invitation({ ...INVITATION, role: '<b>', message: 'a & b' }).html
		expect(html).toContain('&lt;b&gt;')
		expect(html).toContain('a &amp; b')
		expect(html).not.toContain('<b>')
	})
})

describe('iamMessageTemplate', () => {
	test("without the application's template it is the catalog's of the e-mail's language", () => {
		const message = iamMessageTemplate('invitation', { ...rendering, locale: 'cs', template: null })(INVITATION)
		expect(message).toEqual(iamMailCatalog('cs').messages.invitation(INVITATION))
	})

	test("fills the application's template, with IAM's button of that language", () => {
		const template = { subject: 'Vítejte v {{displayName}}', text: 'Odkaz: {{actionUrl}}' }
		const message = iamMessageTemplate('invitation', { ...rendering, locale: 'cs', template })(INVITATION)
		expect(message.subject).toBe('Vítejte v Portal')
		expect(message.text).toBe(`Odkaz: ${INVITATION.actionUrl}`)
		expect(message.html).toContain('Přijmout pozvánku')
	})

	test('a refused template, or one naming {{appUrl}} without an address, is the catalog’s', () => {
		const refused = { subject: 'Hello', text: 'no link here' }
		expect(iamMessageTemplate('invitation', { ...rendering, locale: 'en', template: refused })(INVITATION).subject).toBe('You are invited to Portal')
		const appUrl = { subject: 'Hello', text: '{{appUrl}} {{actionUrl}}' }
		expect(iamMessageTemplate('invitation', { ...rendering, locale: 'en', template: appUrl })(INVITATION).subject).toBe('You are invited to Portal')
	})

	test('a template that joins the action link to something, or names an address of its own, is the catalog’s for every message', () => {
		const refused = [
			{ subject: 'Hello', text: 'Open ({{actionUrl}})' },
			{ subject: 'Hello', text: 'See other.example\n{{actionUrl}}' },
			{ subject: 'Hello', text: '{{actionUrl}}', html: '<p><a href="{{actionUrl}}">Open</a> ({{actionUrl}})</p>' },
			{ subject: 'Hello', text: '{{actionUrl}}', html: '<p><a href="{{actionUrl}}">Open</a> other.example</p>' },
		]
		const password = { appName: 'Portal', recipient: INVITATION.recipient, actionUrl: INVITATION.actionUrl, expiresAt: INVITATION.expiresAt }
		const { messages } = iamMailCatalog('en')
		for (const template of refused) {
			const own = { ...rendering, locale: 'en', template } as const
			expect(iamMessageTemplate('invitation', own)(INVITATION)).toEqual(messages.invitation(INVITATION))
			expect(iamMessageTemplate('enrollment', own)(password)).toEqual(messages.enrollment(password))
			expect(iamMessageTemplate('reset', own)(password)).toEqual(messages.reset(password))
		}
	})

	test('a filled subject gives way at its end to the sender’s limit', () => {
		const template = { subject: '{{displayName}} invites you', text: '{{actionUrl}}' }
		const message = iamMessageTemplate('invitation', { ...rendering, maxSubjectLength: 10, locale: 'en', template })(INVITATION)
		expect(message.subject).toBe('Portal in…')
	})
})

describe('the sign-in message', () => {
	const values: MessageValues['signIn'] = { appName: 'Portal', actionUrl: 'https://iam.test/auth/email/open?app=portal#token=t', code: '12345678' }
	const template = { subject: 'Welcome to {{displayName}}', text: 'Hello from <b>{{displayName}}</b>.\r\n\r\nSee you\nsoon.' }

	test("has IAM's link, code, time and advice in every language, whatever the application says before them", () => {
		for (const locale of LOCALES) {
			const ours = iamMailCatalog(locale).messages.signIn(values)
			expect(ours.text).toContain(`\n\n${values.actionUrl}\n\n`)
			expect(ours.text).toContain('\n\n1234 5678\n\n')
			expect(ours.html).toContain('<strong>1234 5678</strong>')
			const message = iamMessageTemplate('signIn', { ...rendering, locale, template })(values)
			expect(message).toEqual({
				subject: 'Welcome to Portal',
				text: `Hello from <b>Portal</b>.\n\nSee you\nsoon.\n\n${ours.text}`,
				html: `<p>Hello from &lt;b&gt;Portal&lt;/b&gt;.</p><p>See you<br>soon.</p>${ours.html}`,
			})
		}
	})

	test("is IAM's alone where the application's words have an address, by themselves or with its name", () => {
		const ours = iamMailCatalog('en').messages.signIn(values)
		for (
			const [words, displayName] of [
				[{ subject: 'Hello', text: 'Open {{actionUrl}}' }, 'Portal'],
				[{ subject: 'Hello', text: 'Open example.test' }, 'Portal'],
				[{ subject: 'Hello', text: 'Hello', html: '<p>Hello</p>' }, 'Portal'],
				[template, 'https://pages.example.test/'],
				[template, 'example.test'],
				[{ subject: 'Hello', text: 'Hello from {{displayName}}.' }, 'example.test'],
				[{ subject: 'Hello from {{displayName}}', text: 'Hello' }, 'example.test'],
				[{ subject: 'Hello', text: 'At 10.0.0.{{displayName}}' }, '12'],
				[{ subject: 'At 10.0.0.{{displayName}}', text: 'Hello' }, '12'],
			] as const
		) {
			expect(iamMessageTemplate('signIn', { ...rendering, displayName, locale: 'en', template: words })(values)).toEqual(ours)
		}
	})

	test("leaves out a name that reads as an address, in IAM's own subject too", () => {
		for (const locale of LOCALES) {
			const { messages, otherSignIn, sentSignIn } = iamMailCatalog(locale)
			const { actionUrl } = values
			for (const appName of ['example.test', 'www.example', 'https://pages']) {
				expect(messages.signIn({ ...values, appName }).subject).toBe(messages.signIn({ ...values, appName: null }).subject)
				const other = { singleSignOn: true, password: false }
				expect(otherSignIn({ ...other, appName }).subject).toBe(otherSignIn({ ...other, appName: null }).subject)
				expect(sentSignIn({ actionUrl, appName }).subject).toBe(sentSignIn({ actionUrl, appName: null }).subject)
			}
			expect(messages.signIn(values).subject).toContain('Portal')
		}
	})
})

test('a code is read by four', () => {
	expect(groupedCode('12345678')).toBe('1234 5678')
	expect(groupedCode('00000000')).toBe('0000 0000')
})
