import { describe, expect, test } from 'bun:test'
import { handoffRefusalHtml, handoffResultHtml } from '../github/connections/handoff-page'

const CLOSES = 'class="door door-closes"'
const OPENS = 'class="door door-opens"'

describe('the door on the GitHub handoff pages', () => {
	test('closes on every refusal', () => {
		for (const status of [400, 404, 409, 422, 500]) expect(handoffRefusalHtml(status, 'nonce')).toContain(CLOSES)
	})

	test('closes on an outcome that failed, and opens on one that went through', () => {
		expect(handoffResultHtml('unverified', 'nonce')).toContain(CLOSES)
		expect(handoffResultHtml('setup-incomplete', 'nonce')).toContain(CLOSES)
		expect(handoffResultHtml('connected', 'nonce')).toContain(OPENS)
		expect(handoffResultHtml('approval-requested', 'nonce')).toContain(OPENS)
	})
})
