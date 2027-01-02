import type { AppMemberItem, GrantRequestDto } from '@fabrika/iam-contract'
import { describe, expect, test } from 'bun:test'
import { grantRequestChange } from '../components/GrantRequests'
import { findMembers, listed, personName, removableRoles, roleName, rolesToChangeInto } from '../lib/people'

const app = {
	roles: [
		{ key: 'reader', name: 'Reader', permissions: ['books.read'] },
		{ key: 'librarian', name: 'Head of lending', permissions: ['books.lend'] },
	],
	otherRoles: [{ key: 'branch-lead', name: 'Branch lead', scope: 'branch' }],
}

const member = (id: string, label: string | null, roles: AppMemberItem['roles'], email: string | null = `${id}@library.example`): AppMemberItem => ({
	principalId: id,
	label,
	email,
	lastSignInAt: null,
	roles,
	disabled: false,
	affiliation: 'internal',
})
const everywhere = (role: string) => ({ role, scope: null })
const ada = member('ada', 'Ada Birch', [everywhere('librarian')])
const bruno = member('bruno', null, [everywhere('reader'), { role: 'branch-lead', scope: { type: 'branch', value: 'riverside' } }])

describe('the people page', () => {
	test('names a role as its application does, and by its key where IAM names none', () => {
		expect(['librarian', 'branch-lead', 'policy-7'].map((key) => roleName(app, key))).toEqual(['Head of lending', 'Branch lead', 'policy-7'])
		expect(roleName({ roles: [] }, 'branch-lead')).toBe('branch-lead')
		expect([ada, bruno, member('x', null, [], null)].map(personName)).toEqual(['Ada Birch', 'bruno@library.example', 'x'])
	})

	test('finds a person by name, address and the name or key of a role', () => {
		const found = (query: string) => findMembers(app, [ada, bruno], query).map((person) => person.principalId)
		expect(found('  ')).toEqual(['ada', 'bruno'])
		expect(found('BIRCH')).toEqual(['ada'])
		expect(found('bruno@')).toEqual(['bruno'])
		expect(found('head of')).toEqual(['ada'])
		expect(found('librarian')).toEqual(['ada'])
		expect(found('nobody')).toEqual([])
	})

	test('changes only a global role the caller may give, into one the person does not hold', () => {
		const into = (person: AppMemberItem) => rolesToChangeInto(app, person).map((role) => role.key)
		expect([removableRoles(app, ada), into(ada)]).toEqual([['librarian'], ['reader']])
		expect([removableRoles(app, bruno), into(bruno)]).toEqual([['reader'], ['librarian']])
		// The same role held in one value only is not the global one.
		const scoped = member('c', 'C', [{ role: 'reader', scope: { type: 'branch', value: 'riverside' } }])
		expect([removableRoles(app, scoped), into(scoped)]).toEqual([[], []])
		const everything = member('d', 'D', [everywhere('reader'), everywhere('librarian')])
		expect([removableRoles(app, everything), into(everything)]).toEqual([['reader', 'librarian'], []])
		// IAM gives a role by address, so a person without one can only lose theirs.
		const nameless = member('e', 'E', [everywhere('reader')], null)
		expect([removableRoles(app, nameless), into(nameless)]).toEqual([['reader'], []])
	})

	test('lists names as a sentence does', () => {
		expect([listed([]), listed(['A']), listed(['A', 'B']), listed(['A', 'B', 'C'])]).toEqual(['', 'A', 'A and B', 'A, B and C'])
	})
})

test('a request to change one role for another says both, and an older IAM leaves the line as it was', () => {
	const request: GrantRequestDto = {
		id: 'r1',
		app: 'library@prod',
		kind: 'update',
		principalId: 'ada',
		principalLabel: 'Ada Birch',
		grantId: 'g1',
		roleKey: 'librarian',
		permissions: null,
		scopeType: null,
		scopeValue: null,
		scopeValues: null,
		grantExpiresAt: null,
		requestedBy: 'bruno',
		requestedByLabel: 'Bruno',
		requestedAt: 1,
		expiresAt: 2,
		status: 'pending',
		decidedBy: null,
		decidedAt: null,
	}
	expect(grantRequestChange({ ...request, fromRoleKey: 'reader' })).toBe('Change role reader to librarian app-wide, no expiration')
	expect(grantRequestChange({ ...request, fromRoleKey: 'librarian' })).toBe('Change grant to role librarian app-wide, no expiration')
	expect(grantRequestChange(request)).toBe('Change grant to role librarian app-wide, no expiration')
})
