import { readEmailTransportConfig } from '@fabrika/email'
import { builtinEmailProviders } from '@fabrika/email/providers'
import { describe, expect, test } from 'bun:test'
import { cloudflareEmailProviders, EmailService, sendEmailBindings } from '../index'

describe("a Cloudflare installation's mail transport", () => {
	test('offers every built-in provider and cloudflare-binding, sorted by name', () => {
		expect(Object.keys(cloudflareEmailProviders)).toEqual([...Object.keys(builtinEmailProviders), 'cloudflare-binding'].sort())
	})

	test('declares the send_email binding, restricted to the sender, only for cloudflare-binding', () => {
		const viaBinding = readEmailTransportConfig(
			{ FABRIKA_EMAIL_PROVIDER: 'cloudflare-binding', FABRIKA_EMAIL_FROM: 'Fabrika <auth@example.test>' },
			cloudflareEmailProviders,
		)
		const declared = sendEmailBindings(viaBinding)['FABRIKA_EMAIL']
		if (!(declared instanceof EmailService)) throw new Error('expected a send_email binding')
		expect(declared.configureBinding({ config: {}, binding: 'FABRIKA_EMAIL', env: 'prod' }).send_email?.[0]).toMatchObject({
			name: 'FABRIKA_EMAIL',
			allowed_sender_addresses: ['auth@example.test'],
		})
		const resend = readEmailTransportConfig(
			{ FABRIKA_EMAIL_PROVIDER: 'resend', FABRIKA_EMAIL_FROM: 'auth@example.test', FABRIKA_EMAIL_RESEND_API_KEY: 're_key' },
			cloudflareEmailProviders,
		)
		expect(sendEmailBindings(resend)).toEqual({})
		expect(sendEmailBindings({ kind: 'none' })).toEqual({})
	})
})
