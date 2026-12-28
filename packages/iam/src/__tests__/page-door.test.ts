import { describe, expect, test } from 'bun:test'
import { INSTALLATION_PRESENTATION as presentation } from '../app-presentation'
import { invalidActionPage, loginPage, wrongAccountPage } from '../password-pages'

/** The leaf is drawn only on a door that is all but shut (`pageBody`). */
const SHUT = 'class="door-leaf"'

const login = (invalidCredentials: boolean): Response =>
	loginPage({ presentation, redirect: null, passwordEnabled: true, oidcEnabled: false, forgotEnabled: false, invalidCredentials })

describe("the door on IAM's pages", () => {
	test('is all but shut on a refusal', async () => {
		const refusals = [wrongAccountPage({ presentation, redirect: null }), invalidActionPage(presentation)]
		for (const page of refusals) {
			expect(page.status).toBeGreaterThanOrEqual(400)
			expect(await page.text()).toContain(SHUT)
		}
	})

	test('is open on the sign-in page, and stays open after a mistyped password: the form is still there', async () => {
		expect(await login(false).text()).not.toContain(SHUT)
		const mistyped = login(true)
		expect(mistyped.status).toBe(401)
		expect(await mistyped.text()).not.toContain(SHUT)
	})
})
