// User detail → Sign-in: the application a password link lands in. The console offers what IAM accepts, and says in a
// person's words why IAM refused one.

import { PASSWORD_ACTION_APP_REFUSALS } from '@fabrika/iam-contract'
import { describe, expect, test } from 'bun:test'
import { passwordLinkApps, passwordLinkFailure } from '../access/lib/password-link'
import { ApiError } from '../lib/api'

const NOW = 1_800_000_000
const APPS = [
	{ id: 'vozka', installation: true, externalApplication: false },
	{ id: 'notes@prod', installation: false, externalApplication: false },
	{ id: 'notes@test', installation: false, externalApplication: false },
	{ id: 'crm@prod', installation: false, externalApplication: false },
	{ id: 'wiki', installation: false, externalApplication: true },
]

function grant(app: string | null, options: { expiresAt?: number | null; canManage?: boolean } = {}) {
	return { app, expiresAt: options.expiresAt ?? null, canManage: options.canManage ?? true }
}

describe('the applications a password link may land in', () => {
	test('each application the person holds an active grant at, once, in id order', () => {
		const grants = [grant('notes@test'), grant('crm@prod'), grant('notes@test'), grant('notes@prod', { expiresAt: NOW + 60 })]
		expect(passwordLinkApps(grants, APPS, NOW)).toEqual(['crm@prod', 'notes@prod', 'notes@test'])
	})

	test('never a lapsed grant, a grant across applications, or one of the installation’s own apps', () => {
		const grants = [grant('notes@prod', { expiresAt: NOW }), grant(null), grant('vozka')]
		expect(passwordLinkApps(grants, APPS, NOW)).toEqual([])
	})

	test('never an external application, which has no registered return origin', () => {
		expect(passwordLinkApps([grant('wiki'), grant('notes@prod')], APPS, NOW)).toEqual(['notes@prod'])
	})

	test('never an application the caller does not administer', () => {
		expect(passwordLinkApps([grant('notes@prod', { canManage: false }), grant('crm@prod')], APPS, NOW)).toEqual(['crm@prod'])
	})

	test('without the application list, the grants alone decide', () => {
		expect(passwordLinkApps([grant('vozka'), grant('notes@prod')], null, NOW)).toEqual(['notes@prod', 'vozka'])
	})
})

describe('a refused password link', () => {
	const refused = (message: string, httpStatus = 409) => new ApiError({ type: 'error', message, httpStatus })

	test('an application without a registered origin says the link cannot end there', () => {
		const message = passwordLinkFailure(refused(PASSWORD_ACTION_APP_REFUSALS.noOrigin), 'Notes')
		expect(message).toStartWith('Notes has no registered address to return people to, so the link cannot end there.')
		expect(message).toContain('Installation console')
	})

	test('a person without access at the application is told to get access first', () => {
		expect(passwordLinkFailure(refused(PASSWORD_ACTION_APP_REFUSALS.noGrant), 'Notes')).toBe(
			'This person no longer holds access to Notes. Add access there first, or choose Installation console.',
		)
	})

	test('any other refusal keeps IAM’s words, and anything else is a generic failure', () => {
		expect(passwordLinkFailure(refused('password authentication is already enabled'), null)).toBe('password authentication is already enabled')
		expect(passwordLinkFailure(refused("'crm@prod' is outside the applications you administer", 403), 'CRM')).toBe(
			"'crm@prod' is outside the applications you administer",
		)
		expect(passwordLinkFailure(new Error('boom'), null)).toBe('Could not issue the password link.')
	})
})
