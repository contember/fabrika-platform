import { describe, expect, test } from 'bun:test'
import { mailErrorText } from '../lib/mail-errors'

describe("a relayed message's error", () => {
	test('reads in words, and a code this console does not know yet is shown as it came', () => {
		expect(mailErrorText('rate_limited')).toBe('Too many messages at once')
		expect(mailErrorText('provider_unavailable')).toBe('The provider was unavailable')
		expect(mailErrorText('a_newer_code')).toBe('a_newer_code')
	})
})
