import { describe, expect, test } from 'bun:test'
import { handoffRefusalHtml, handoffResultHtml } from '../github/connections/handoff-page'

/** A door that is all but shut starts with its leaf and does not open (`pageBody`). */
const SHUT = '<svg class="door" viewBox="0 0 600 800" aria-hidden="true" focusable="false"><path class="door-leaf"'
const OPENS = 'class="door door-opens"'

describe('the door on the GitHub handoff pages', () => {
	test('is all but shut on every refusal', () => {
		for (const status of [400, 404, 409, 422, 500]) expect(handoffRefusalHtml(status, 'nonce')).toContain(SHUT)
	})

	test('is all but shut on an outcome that failed, and opens on one that went through', () => {
		expect(handoffResultHtml('unverified', 'nonce')).toContain(SHUT)
		expect(handoffResultHtml('setup-incomplete', 'nonce')).toContain(SHUT)
		expect(handoffResultHtml('connected', 'nonce')).toContain(OPENS)
		expect(handoffResultHtml('approval-requested', 'nonce')).toContain(OPENS)
	})
})
