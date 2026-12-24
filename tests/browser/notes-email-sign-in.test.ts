import {
	actionLinkOf,
	createPasswordPerson,
	issuePasswordLink,
	LOCAL_NOTES_IAM_APP_ID,
	readNotesPrincipal,
	setEmailSignIn,
	waitForMail,
} from '@fabrika/local-stack/browser-support'
import { browserTest, byRole, expect, getContext, getPage, invariant, step } from '@opice/harness'
import { randomUUID } from 'node:crypto'
import {
	choosePassword,
	CONTROL_URL,
	expectOnIam,
	expectSignedInToNotes,
	IAM_URL,
	inviteGuest,
	newMailbox,
	newPassword,
	NOTES_URL,
	signInFromNotes,
} from './support/notes'

/** Where the proxy's own pages sign a browser out of the application and of IAM, and lead to the sign-in page. */
const SWITCH_ACCOUNT_PATH = '/__fabrika/auth/switch-account?redirect=%2F'

async function signOutOfNotes(): Promise<void> {
	await getPage().evaluate((path) => location.assign(path), SWITCH_ACCOUNT_PATH)
	await expectOnIam('/auth/logout')
	// The confirmation names no application, so it speaks the browser's language.
	await getPage().locator('form[action*="/auth/logout"]').getByRole('button').click()
	await expectOnIam('/auth/login')
	await expect(byRole('heading', 'Přihlášení', { exact: true, level: 1 })).toBeVisible()
}

/** Ask for a sign-in mail to the address the browser signed in with, and answer the mail's link and code. Neither is ever printed. */
async function askForMail(email: string): Promise<{ link: string; code: string }> {
	const since = Date.now()
	const form = getPage().locator('form[action*="/auth/email/start"]')
	// The browser knows whose it is, so there is nothing to fill in.
	await expect(form.getByLabel('E-mail', { exact: true })).toHaveCount(0)
	await form.getByRole('button', { name: 'Poslat přihlašovací odkaz', exact: true }).click()
	await expect(byRole('heading', 'Podívejte se do e-mailu', { exact: true, level: 1 })).toBeVisible()
	const mail = await waitForMail({ to: email, since })
	const code = /(?<![\w-])\d{4} ?\d{4}(?![\w-])/.exec(mail.text.replaceAll(/https?:\/\/\S+/g, ''))?.[0]
	if (code === undefined) throw new Error('the e-mail carries no code')
	return { link: actionLinkOf(mail), code: code.replaceAll(' ', '') }
}

browserTest(
	{
		name: 'An invited guest enters Notes without a password, signs in again by e-mail, and signs another device out',
		url: `${NOTES_URL}/`,
		feature: 'iam-email-sign-in',
		seeds: ['local-stack'],
		roles: ['anonymous'],
		tier: 'standard',
	},
	async () => {
		const staffEmail = newMailbox('notes-staff')
		const staffPassword = newPassword()
		const guestEmail = newMailbox('notes-guest')
		const workspace = `browser-${randomUUID()}`
		const browser = getContext().browser()
		if (browser === null) throw new Error('the scenario needs a second browser context')
		const phone = await browser.newContext()

		await setEmailSignIn(true)
		try {
			await step('a staff member of Notes invites a new mailbox', {
				intent: 'staff keep their password beside the new method, and their invitation is what lets the guest sign in by e-mail',
				manual: 'Start the stack with FABRIKA_LOCAL_EMAIL_SIGN_IN=true. Sign in to Notes as staff and invite a new address into a workspace.',
			}, async () => {
				const staff = await createPasswordPerson(staffEmail, 'staff')
				await getPage().goto(await issuePasswordLink(staff, 'enrollment'))
				await choosePassword({ title: 'Set your password', label: 'New password', button: 'Set your password' }, staffPassword)
				await expect.poll(() => new URL(getPage().url()).origin).toBe(CONTROL_URL)
				await signInFromNotes(staffEmail, staffPassword)
				await expectSignedInToNotes()
			})

			await step('the guest opens the invitation and enters with one button', {
				intent: 'the account and the role exist after one press, and nobody chose a password',
				manual: 'In a private browser, open the invitation link and choose "Vstoupit". Verify that Notes opens.',
			}, async () => {
				const since = Date.now()
				expect(await inviteGuest({ workspaceId: workspace, email: guestEmail, label: 'Acme' })).toBe(200)
				const link = actionLinkOf(await waitForMail({ to: guestEmail, since }))
				await getContext().clearCookies()
				await getPage().goto(link)
				await expect(getPage().locator('input[type="password"]')).toHaveCount(0)
				expect(await readNotesPrincipal(guestEmail)).toBeNull()
				await byRole('button', 'Vstoupit', { exact: true }).click()
				await expectSignedInToNotes()
				expect(await readNotesPrincipal(guestEmail)).toEqual({ affiliation: 'external', roles: [{ role: 'guest', workspace }] })
			})

			await step('signed out, the guest asks for an e-mail and types its code; the link opened on the phone shows the same code', {
				intent: 'a link opened in another browser signs nobody in by itself and helps the browser that asked',
				manual: 'Sign out, open Notes and ask for a sign-in e-mail. Open its link on a phone, read the code there and type it on the computer.',
			}, async () => {
				await signOutOfNotes()
				const { link, code } = await askForMail(guestEmail)
				const onPhone = await phone.newPage()
				await onPhone.goto(link)
				await expect(onPhone.getByRole('button', { name: 'Přihlásit se na tomto zařízení', exact: true })).toBeVisible()
				// A boolean, so a failure never prints the page and its code.
				expect((await onPhone.locator('main').innerText()).replaceAll(' ', '').includes(code)).toBe(true)
				await onPhone.close()
				await getPage().getByLabel('Osmimístný kód', { exact: true }).fill(code)
				await byRole('button', 'Přihlásit se', { exact: true }).click()
				await expectSignedInToNotes()
			})

			await step('the used e-mail signs nobody in any more, and a new link signs the phone in', {
				intent: 'one use spends the link and the code together; a link signs in the browser that opened it',
				manual: 'On the phone, open Notes, ask for a sign-in e-mail, open its link there and choose "Přihlásit se na tomto zařízení".',
			}, async () => {
				const onPhone = await phone.newPage()
				await onPhone.goto(`${NOTES_URL}/`)
				const since = Date.now()
				const form = onPhone.locator('form[action*="/auth/email/start"]')
				await form.getByLabel('E-mail', { exact: true }).fill(guestEmail)
				await form.getByRole('button', { name: 'Poslat přihlašovací odkaz', exact: true }).click()
				const link = actionLinkOf(await waitForMail({ to: guestEmail, since }))
				await onPhone.goto(link)
				await onPhone.getByRole('button', { name: 'Přihlásit se na tomto zařízení', exact: true }).click()
				await expect.poll(() => new URL(onPhone.url()).origin).toBe(NOTES_URL)
				await expect(onPhone.locator('#limits')).toContainText('attachments')

				const again = await browser.newContext()
				try {
					const page = await again.newPage()
					await page.goto(link)
					await expect(page.getByRole('heading', { name: 'Odkaz už neplatí', exact: true, level: 1 })).toBeVisible()
				} finally {
					await again.close()
				}
			})

			await step('the guest sees where they are signed in and signs every other device out', {
				intent: 'ending a sign-in ends its sessions in the applications too',
				manual: 'Open the account page on the computer, verify that the phone is listed, choose "Odhlásit všude jinde", and reload Notes on the phone.',
			}, async () => {
				await getPage().goto(`${IAM_URL}/auth/account?app=${encodeURIComponent(LOCAL_NOTES_IAM_APP_ID)}`)
				const devices = getPage().locator('#sign-ins tbody tr')
				// The code and the phone; the invitation's sign-in ended with the sign-out.
				await expect(devices).toHaveCount(2)
				await expect(devices.filter({ hasText: 'tohle zařízení' })).toHaveCount(1)
				await byRole('button', 'Odhlásit všude jinde', { exact: true }).click()
				await expect(devices).toHaveCount(1)
			})

			await invariant('the phone is signed out of Notes, and the computer is not', async () => {
				const [onPhone] = phone.pages()
				if (onPhone === undefined) throw new Error('the phone has no page')
				// The application's proxy reads IAM's revocations every 30 seconds.
				await expect.poll(async () => {
					await onPhone.goto(`${NOTES_URL}/`)
					return new URL(onPhone.url()).origin
				}, { timeout: 45_000, intervals: [2_000] }).toBe(IAM_URL)
				await getPage().goto(`${NOTES_URL}/`)
				await expectSignedInToNotes()
			})
		} finally {
			await phone.close()
			await setEmailSignIn(false)
		}
	},
)
