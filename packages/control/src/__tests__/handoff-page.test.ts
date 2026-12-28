import { describe, expect, test } from 'bun:test'
import { handoffRefusalHtml, handoffResultHtml } from '../github/connections/handoff-page'

/** The leaf is drawn only on a door that is all but shut (`pageBody`). */
const SHUT = 'class="door-leaf"'

describe('the door on the GitHub handoff pages', () => {
	test('is all but shut on every refusal', () => {
		for (const status of [400, 404, 409, 422, 500]) expect(handoffRefusalHtml(status, 'nonce')).toContain(SHUT)
	})

	test('is all but shut on an outcome that failed, and open on one that went through', () => {
		expect(handoffResultHtml('unverified', 'nonce')).toContain(SHUT)
		expect(handoffResultHtml('setup-incomplete', 'nonce')).toContain(SHUT)
		expect(handoffResultHtml('connected', 'nonce')).not.toContain(SHUT)
		expect(handoffResultHtml('approval-requested', 'nonce')).not.toContain(SHUT)
	})
})
