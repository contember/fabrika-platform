import { describe, expect, test } from 'bun:test'
import {
	CLOUDFLARE_BINDING_EMAIL_PROVIDER,
	cloudflareBindingEmailProviders,
	CloudflareBindingEmailSender,
	declaredCloudflareBindingEmailProviders,
	type SendEmailBinding,
	type SendEmailBuilder,
} from '../cloudflare-binding.js'
import { emailSenderFromEnv, readEmailTransportConfig } from '../config.js'
import { EmailDeliveryError, type EmailDeliveryErrorCode, type EmailMessage } from '../email.js'
import { builtinEmailProviders } from '../providers.js'

const MESSAGE: EmailMessage = {
	to: 'recipient@example.test',
	subject: 'Sign in',
	text: 'Your link',
	idempotencyKey: 'binding/1',
}

function recording(answer: () => Promise<unknown> = async () => ({ messageId: 'cf-message-1' })): {
	binding: SendEmailBinding
	sent: SendEmailBuilder[]
} {
	const sent: SendEmailBuilder[] = []
	return {
		sent,
		binding: {
			send(message) {
				sent.push(message)
				return answer()
			},
		},
	}
}

function coded(code: string): Error {
	return Object.assign(new Error(`private detail for recipient@example.test (${code})`), { code })
}

async function rejection(run: () => Promise<unknown>): Promise<EmailDeliveryError> {
	const reason = await run().then(() => undefined, (error: unknown) => error)
	if (!(reason instanceof EmailDeliveryError)) throw new Error('expected an EmailDeliveryError')
	return reason
}

describe('CloudflareBindingEmailSender', () => {
	test('maps every field of the message onto the binding builder', async () => {
		const { binding, sent } = recording()
		const sender = new CloudflareBindingEmailSender({ binding, from: { address: 'auth@example.test', name: 'Fabrika' } })
		await sender.send({
			...MESSAGE,
			html: '<p>Your link</p>',
			replyTo: 'support@example.test',
			unsubscribeUrl: 'https://app.example.test/u?t=1',
			attachments: [{ filename: 'a.txt', contentType: 'text/plain', content: new TextEncoder().encode('hi') }],
		}, new AbortController().signal)
		expect(sent).toEqual([{
			from: { email: 'auth@example.test', name: 'Fabrika' },
			to: 'recipient@example.test',
			subject: 'Sign in',
			text: 'Your link',
			html: '<p>Your link</p>',
			replyTo: 'support@example.test',
			headers: { 'List-Unsubscribe': '<https://app.example.test/u?t=1>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
			attachments: [{ content: 'aGk=', filename: 'a.txt', type: 'text/plain', disposition: 'attachment' }],
		}])
	})

	test('sends a sender without a display name as a plain address, and the message name over the transport one', async () => {
		const { binding, sent } = recording()
		await new CloudflareBindingEmailSender({ binding, from: { address: 'auth@example.test' } }).send(MESSAGE, new AbortController().signal)
		await new CloudflareBindingEmailSender({ binding, from: { address: 'auth@example.test', name: 'Fabrika' } })
			.send({ ...MESSAGE, fromName: 'Notes' }, new AbortController().signal)
		expect(sent.map((message) => message.from)).toEqual(['auth@example.test', { email: 'auth@example.test', name: 'Notes' }])
	})

	test("answers the binding's messageId", async () => {
		const { binding } = recording(async () => ({ messageId: '<abc@example.test>' }))
		const result = await new CloudflareBindingEmailSender({ binding, from: { address: 'auth@example.test' } }).send(
			MESSAGE,
			new AbortController().signal,
		)
		expect(result).toEqual({ status: 'accepted', provider: CLOUDFLARE_BINDING_EMAIL_PROVIDER, messageId: '<abc@example.test>' })
	})

	test('an answer without a messageId is malformed_response', async () => {
		const { binding } = recording(async () => ({}))
		const sender = new CloudflareBindingEmailSender({ binding, from: { address: 'auth@example.test' } })
		expect((await rejection(() => sender.send(MESSAGE, new AbortController().signal))).code).toBe('malformed_response')
	})

	const table: [string, EmailDeliveryErrorCode][] = [
		['E_VALIDATION_ERROR', 'invalid_message'],
		['E_FIELD_MISSING', 'invalid_message'],
		['E_TOO_MANY_RECIPIENTS', 'invalid_message'],
		['E_TOO_MANY_ATTACHMENTS', 'invalid_message'],
		['E_CONTENT_TOO_LARGE', 'invalid_message'],
		['E_HEADER_NOT_ALLOWED', 'invalid_message'],
		['E_HEADER_VALUE_TOO_LONG', 'invalid_message'],
		['E_SENDER_NOT_VERIFIED', 'invalid_configuration'],
		['E_SENDER_DOMAIN_NOT_AVAILABLE', 'invalid_configuration'],
		['E_EMAIL_SENDING_NOT_READY', 'invalid_configuration'],
		['E_RECIPIENT_NOT_ALLOWED', 'provider_rejected'],
		['E_RECIPIENT_SUPPRESSED', 'provider_rejected'],
		['E_ACCOUNT_SUSPENDED', 'provider_unauthorized'],
		['E_RATE_LIMIT_EXCEEDED', 'rate_limited'],
		['E_DAILY_LIMIT_EXCEEDED', 'quota_exceeded'],
		['E_DELIVERY_FAILED', 'provider_unavailable'],
		['E_INTERNAL_SERVER_ERROR', 'provider_unavailable'],
		['E_SOMETHING_NEW', 'provider_unavailable'],
	]

	test.each(table)('%s is %s, naming the code and never the provider message', async (code, expected) => {
		const { binding } = recording(() => Promise.reject(coded(code)))
		const sender = new CloudflareBindingEmailSender({ binding, from: { address: 'auth@example.test' } })
		const error = await rejection(() => sender.send(MESSAGE, new AbortController().signal))
		expect(error.code).toBe(expected)
		expect(error.message).toContain(code)
		expect(error.message).not.toContain('recipient@example.test')
		expect(error.httpStatus).toBeUndefined()
	})

	test('provider_unavailable leaves the outcome unknown, so a non-idempotent sender is not retried blindly', async () => {
		const { binding } = recording(() => Promise.reject(coded('E_DELIVERY_FAILED')))
		const sender = new CloudflareBindingEmailSender({ binding, from: { address: 'auth@example.test' } })
		expect((await rejection(() => sender.send(MESSAGE, new AbortController().signal))).outcome).toBe('unknown')
	})

	test('a TypeError without a code is invalid_message', async () => {
		const { binding } = recording(() => Promise.reject(new TypeError('bad builder for recipient@example.test')))
		const sender = new CloudflareBindingEmailSender({ binding, from: { address: 'auth@example.test' } })
		const error = await rejection(() => sender.send(MESSAGE, new AbortController().signal))
		expect(error.code).toBe('invalid_message')
		expect(error.message).not.toContain('recipient@example.test')
	})

	test('a binding that throws before it returns a promise is classified like a rejection', async () => {
		const throwing = (error: Error): SendEmailBinding => ({
			send() {
				throw error
			},
		})
		const cases: [Error, EmailDeliveryErrorCode][] = [
			[new TypeError('bad builder for recipient@example.test'), 'invalid_message'],
			[coded('E_SENDER_NOT_VERIFIED'), 'invalid_configuration'],
		]
		for (const [thrown, code] of cases) {
			const sender = new CloudflareBindingEmailSender({ binding: throwing(thrown), from: { address: 'auth@example.test' } })
			const error = await rejection(() => sender.send(MESSAGE, new AbortController().signal))
			expect(error.code).toBe(code)
			expect(error.message).not.toContain('recipient@example.test')
		}
	})

	test('an error without a code is provider_unavailable, and a code outside the vocabulary is not quoted', async () => {
		const plain = recording(() => Promise.reject(new Error('socket closed')))
		const odd = recording(() => Promise.reject(coded('recipient@example.test')))
		for (const { binding } of [plain, odd]) {
			const sender = new CloudflareBindingEmailSender({ binding, from: { address: 'auth@example.test' } })
			const error = await rejection(() => sender.send(MESSAGE, new AbortController().signal))
			expect(error.code).toBe('provider_unavailable')
			expect(error.message).not.toContain('recipient@example.test')
		}
	})

	test('an abort while the binding sends answers aborted with an unknown outcome', async () => {
		const controller = new AbortController()
		const { binding } = recording(() => {
			controller.abort()
			return new Promise(() => {})
		})
		const sender = new CloudflareBindingEmailSender({ binding, from: { address: 'auth@example.test' } })
		const error = await rejection(() => sender.send(MESSAGE, controller.signal))
		expect(error.code).toBe('aborted')
		expect(error.outcome).toBe('unknown')
	})

	test('refuses an unsubscribe URL over the header bound without calling the binding', async () => {
		const { binding, sent } = recording()
		const sender = new CloudflareBindingEmailSender({ binding, from: { address: 'auth@example.test' } })
		const url = `https://app.example.test/u?t=${'x'.repeat(2048)}`
		expect((await rejection(() => sender.send({ ...MESSAGE, unsubscribeUrl: url }, new AbortController().signal))).code).toBe('invalid_message')
		expect(sent).toHaveLength(0)
	})

	test('takes attachments up to 18 MiB', () => {
		const { binding } = recording()
		expect(new CloudflareBindingEmailSender({ binding, from: { address: 'auth@example.test' } }).capabilities).toMatchObject({
			idempotent: false,
			confirmation: 'sync',
			listUnsubscribe: true,
			maxAttachmentBytes: 18 * 1024 * 1024,
		})
	})
})

describe('the cloudflare-binding provider', () => {
	const env = { FABRIKA_EMAIL_PROVIDER: CLOUDFLARE_BINDING_EMAIL_PROVIDER, FABRIKA_EMAIL_FROM: 'Fabrika <auth@example.test>' }

	test('a registry without the binding refuses it as an unknown provider, naming the variable only', () => {
		const refused = (() => {
			try {
				readEmailTransportConfig(env, builtinEmailProviders)
			} catch (error) {
				return error
			}
			return undefined
		})()
		expect(refused).toBeInstanceOf(EmailDeliveryError)
		if (!(refused instanceof EmailDeliveryError)) return
		expect(refused.code).toBe('invalid_configuration')
		expect(refused.message).toStartWith('FABRIKA_EMAIL_PROVIDER must be none or one of:')
		expect(refused.message).not.toContain('auth@example.test')
		expect(cloudflareBindingEmailProviders(undefined)).toEqual({})
	})

	test('a Worker holding the binding builds the sender from the sender variables alone', async () => {
		const { binding, sent } = recording()
		const registry = { ...builtinEmailProviders, ...cloudflareBindingEmailProviders(binding) }
		expect(readEmailTransportConfig(env, registry)).toEqual({
			kind: 'provider',
			provider: CLOUDFLARE_BINDING_EMAIL_PROVIDER,
			from: { address: 'auth@example.test', name: 'Fabrika' },
			variables: [],
		})
		await emailSenderFromEnv(env, registry)?.send(MESSAGE, new AbortController().signal)
		expect(sent).toHaveLength(1)
	})

	test('the declared provider checks the sender and never sends', async () => {
		const registry = { ...builtinEmailProviders, ...declaredCloudflareBindingEmailProviders }
		expect(() => readEmailTransportConfig({ ...env, FABRIKA_EMAIL_FROM: 'not an address' }, registry)).toThrow('FABRIKA_EMAIL_FROM is invalid')
		const sender = emailSenderFromEnv(env, registry)
		if (sender === null) throw new Error('expected a sender')
		expect((await rejection(() => sender.send(MESSAGE, new AbortController().signal))).code).toBe('invalid_configuration')
	})
})
