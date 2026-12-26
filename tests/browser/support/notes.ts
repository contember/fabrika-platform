// The browser steps the Notes onboarding scenarios share: a person signs in to Notes from IAM's Czech sign-in page, sets
// a password from a one-time link, and is checked to be back in Notes. Every link comes from the captured mail.

import { SESSION_COOKIE } from '@fabrika/auth-core'
import { CONTROL_ORIGIN, IAM_ORIGIN, NOTES_ORIGIN } from '@fabrika/local-stack/ports'
import { byRole, expect, getContext, getPage } from '@opice/harness'
import { randomUUID } from 'node:crypto'

export const IAM_URL = process.env['FABRIKA_BROWSER_IAM_ORIGIN'] ?? IAM_ORIGIN
/** The console, where a completed action that names no application lands. */
export const CONTROL_URL = process.env['FABRIKA_BROWSER_BASE_URL'] ?? CONTROL_ORIGIN
export const NOTES_URL = process.env['FABRIKA_BROWSER_APP_URL'] ?? NOTES_ORIGIN

export function newPassword(): string {
	return `notes browser ${randomUUID()}`
}

/** A mailbox no principal holds yet, marked with the scenario that uses it. */
export function newMailbox(prefix: string): string {
	return `${prefix}-${randomUUID()}@local.test`
}

export async function expectOnIam(path: string): Promise<void> {
	await expect.poll(() => {
		const url = new URL(getPage().url())
		return `${url.origin}${url.pathname}`
	}).toBe(`${IAM_URL}${path}`)
}

/** Open Notes in a browser with no session anywhere, and wait for IAM's Czech sign-in page. */
export async function openNotesSignedOut(): Promise<void> {
	await getContext().clearCookies()
	await getPage().goto(`${NOTES_URL}/`)
	await expectOnIam('/auth/login')
	await expect(getPage().locator('html')).toHaveAttribute('lang', 'cs')
	await expect(byRole('heading', 'Přihlášení', { exact: true, level: 1 })).toBeVisible()
}

/** Fill IAM's Czech password form and submit it. The page has an address of its own for a sign-in by e-mail, when that is on. */
export async function submitSignIn(email: string, password: string): Promise<void> {
	const form = getPage().locator('form:has(input[type="password"])')
	await form.getByLabel('E-mail', { exact: true }).fill(email)
	await form.getByLabel('Heslo').fill(password)
	await form.getByRole('button', { name: 'Přihlásit se', exact: true }).click()
}

/** Start from a browser with no session anywhere, open Notes, and sign in on IAM's Czech sign-in page. */
export async function signInFromNotes(email: string, password: string): Promise<void> {
	await openNotesSignedOut()
	await submitSignIn(email, password)
}

export async function expectSignedInToNotes(): Promise<void> {
	await expect.poll(() => new URL(getPage().url()).origin).toBe(NOTES_URL)
	await expect(byRole('heading', 'Notes', { exact: true, level: 1 })).toBeVisible()
	// The SPA writes the limits only after `notes.list` answered, which the proxy admits only for a signed-in member.
	await expect(getPage().locator('#limits')).toContainText('attachments')
	const cookies = await getContext().cookies(NOTES_URL)
	expect(cookies.some((cookie) => cookie.name === SESSION_COOKIE)).toBe(true)
}

/** The words of one of IAM's set-password pages, in the language it speaks. */
export interface PasswordPage {
	readonly title: string
	readonly label: string
	readonly button: string
}

/** Choose the password on the page a one-time link opened, and submit it. */
export async function choosePassword(page: PasswordPage, password: string): Promise<void> {
	await expect(byRole('heading', page.title, { exact: true, level: 1 })).toBeVisible()
	await getPage().getByLabel(page.label).fill(password)
	await byRole('button', page.button, { exact: true }).click()
}

export interface GuestInvitation {
	readonly workspaceId: string
	readonly email: string
	readonly label?: string
	readonly message?: string
	readonly resend?: boolean
}

/** Call `people.guests.invite` from the Notes page, as the signed-in person's browser does, and answer the status. */
export async function inviteGuest(invitation: GuestInvitation): Promise<number> {
	return getPage().evaluate(async (body) => {
		const response = await fetch('/people/guests.invite', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body),
		})
		return response.status
	}, invitation)
}
