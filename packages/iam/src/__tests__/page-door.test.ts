import { describe, expect, test } from 'bun:test'
import { INSTALLATION_PRESENTATION as presentation } from '../app-presentation'
import { invalidActionPage, loginPage, wrongAccountPage } from '../password-pages'

const login = (invalidCredentials: boolean): Response =>
	loginPage({ presentation, redirect: null, passwordEnabled: true, oidcEnabled: false, forgotEnabled: false, invalidCredentials })

describe("the door on IAM's pages", () => {
	test('closes on a refusal', async () => {
		const refusals = [wrongAccountPage({ presentation, redirect: null }), invalidActionPage(presentation)]
		for (const page of refusals) {
			expect(page.status).toBeGreaterThanOrEqual(400)
			expect(await page.text()).toContain('class="door door-closes"')
		}
	})

	test('opens on the sign-in page, and is simply open after a mistyped password: the form is still there', async () => {
		expect(await login(false).text()).toContain('class="door door-opens"')
		const mistyped = login(true)
		expect(mistyped.status).toBe(401)
		expect(await mistyped.text()).toContain('class="door door-open"')
	})
})
