import { describe, expect, test } from 'bun:test'
import { INSTALLATION_PRESENTATION as presentation } from '../app-presentation'
import { invalidActionPage, loginPage, wrongAccountPage } from '../password-pages'

/** A door that opens on arrival; one that stands still draws its leaf only when it is all but shut (`pageBody`). */
const OPENS = 'class="door door-opens"'
const LEAF = 'class="door-leaf"'

const login = (invalidCredentials: boolean): Response =>
	loginPage({ presentation, redirect: null, passwordEnabled: true, oidcEnabled: false, forgotEnabled: false, invalidCredentials })

describe("the door on IAM's pages", () => {
	test('is all but shut on a refusal', async () => {
		const refusals = [wrongAccountPage({ presentation, redirect: null }), invalidActionPage(presentation)]
		for (const page of refusals) {
			expect(page.status).toBeGreaterThanOrEqual(400)
			const html = await page.text()
			expect(html).toContain(LEAF)
			expect(html).not.toContain(OPENS)
		}
	})

	test('opens on the sign-in page, and is simply open after a mistyped password: the form is still there', async () => {
		expect(await login(false).text()).toContain(OPENS)
		const mistyped = login(true)
		expect(mistyped.status).toBe(401)
		const html = await mistyped.text()
		expect(html).not.toContain(OPENS)
		expect(html).not.toContain(LEAF)
	})
})
