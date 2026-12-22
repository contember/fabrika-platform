// The Access pages show people and places as a reader names them: disabled accounts out of the way, an application with
// its environment, and the permissions of an application rather than an almost empty built-in list.

import type { PrincipalListItem } from '@fabrika/iam-contract'
import { describe, expect, test } from 'bun:test'
import { appText } from '../access/lib/app-names'
import { BUILT_IN_ONLY, permissionsApp } from '../routes/access/permissions'
import { visibleUsers } from '../routes/access/users'

const user = (id: string, status: PrincipalListItem['status'], label = `${id}@example.test`): PrincipalListItem => ({
	id,
	type: 'user',
	label,
	email: label,
	externalId: null,
	status,
	affiliation: 'internal',
	createdAt: 1_760_000_000,
})

const USERS = [
	user('ada', 'active'),
	{ ...user('bo', 'invited', 'Bo Lind'), externalId: 'idp-00031' },
	user('cy', 'disabled'),
]
const ids = (users: readonly PrincipalListItem[]) => users.map((one) => one.id)

describe('Users', () => {
	test('the unfiltered list hides a disabled account until the reader asks for it', () => {
		expect(ids(visibleUsers(USERS, { status: '', query: '', showDisabled: false }))).toEqual(['ada', 'bo'])
		expect(ids(visibleUsers(USERS, { status: '', query: '', showDisabled: true }))).toEqual(['ada', 'bo', 'cy'])
		// Filtering to disabled shows them whatever the toggle says.
		expect(ids(visibleUsers(USERS, { status: 'disabled', query: '', showDisabled: false }))).toEqual(['cy'])
		expect(ids(visibleUsers(USERS, { status: 'active', query: '', showDisabled: true }))).toEqual(['ada'])
	})

	test('a search finds a disabled person too, rather than answering that nobody matches', () => {
		expect(ids(visibleUsers(USERS, { status: '', query: 'cy', showDisabled: false }))).toEqual(['cy'])
	})

	test('words match the name, the address and the external id', () => {
		expect(ids(visibleUsers(USERS, { status: '', query: 'bo lind', showDisabled: false }))).toEqual(['bo'])
		expect(ids(visibleUsers(USERS, { status: '', query: 'ADA@EXAMPLE', showDisabled: false }))).toEqual(['ada'])
		expect(ids(visibleUsers(USERS, { status: '', query: 'idp-00031', showDisabled: false }))).toEqual(['bo'])
	})
})

describe('applications in Access', () => {
	test("a named application's environment is said beside its name", () => {
		const names = new Map([['field-service@prod', 'Field Service'], ['field-service@test', 'Field Service'], ['console', 'Console']])
		expect(appText(names, 'field-service@prod')).toBe('Field Service · prod')
		expect(appText(names, 'field-service@test')).toBe('Field Service · test')
		expect(appText(names, 'console')).toBe('Console')
		expect(appText(names, 'notes@prod')).toBe('notes@prod')
	})

	test('Permissions opens on the first application, and the built-in roles alone only when asked', () => {
		const apps = [{ id: 'console', installation: true }, { id: 'notes@prod', installation: false }]
		expect(permissionsApp(apps, undefined)).toBe('notes@prod')
		expect(permissionsApp(apps, BUILT_IN_ONLY)).toBeNull()
		expect(permissionsApp(apps, 'console')).toBe('console')
		expect(permissionsApp(apps, 'unknown')).toBeNull()
		expect(permissionsApp([], undefined)).toBeNull()
	})
})
