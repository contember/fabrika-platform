// What a change of one policy newly lets its holder give others, judged with everything else they hold.

import { describe, expect, test } from 'bun:test'
import type { IamAppAccess } from '../approval/requests/iam'
import { type CountedGrant, newlyGivable } from '../approval/requests/kinds/unlocked'

const access: IamAppAccess = {
	roles: new Map([
		['staff', { key: 'staff', permissions: ['notes.admin'] }],
		['owner', { key: 'owner', permissions: ['notes.read', 'notes.admin'], member: { scope: 'workspace', assignableBy: ['owner'] } }],
		['editor', {
			key: 'editor',
			permissions: ['notes.read'],
			via: { author: ['notes.write'] },
			member: { scope: 'workspace', assignableBy: ['owner', 'staff'] },
		}],
		['viewer', { key: 'viewer', permissions: ['notes.own'] }],
	]),
	manage: 'people.manage',
	placeManage: new Map([['workspace', 'notes.admin']]),
	relationOnly: ['notes.own'],
	creates: [{ action: 'workspaces.create', role: 'owner' }],
}
const everywhere = (permissions: readonly string[], roleKey = 'ops'): CountedGrant => ({ roleKey, permissions, scopeType: null, scopeValues: [] })
const at = (value: string, permissions: readonly string[], roleKey = 'ops'): CountedGrant => ({
	roleKey,
	permissions,
	scopeType: 'workspace',
	scopeValues: [value],
})
const given = (before: readonly CountedGrant[], after: readonly CountedGrant[]) =>
	newlyGivable(access, before, after).map(({ role, where }) => `${role} ${where}`)

describe('what an action gained lets its holder give', () => {
	test('a membership role counts once an assigning role, the place and every action come together, those of a relation too', () => {
		const staff = everywhere(['notes.admin'], 'staff')
		expect(given([staff], [staff, everywhere(['notes.read'])])).toEqual([])
		expect(given([staff], [staff, everywhere(['notes.read', 'notes.write'])])).toEqual(['editor in any workspace'])
		expect(given([staff], [staff, at('w1', ['notes.*'])])).toEqual(['editor in workspace w1'])
		// Without a role that assigns it, the actions alone give nothing.
		expect(given([], [everywhere(['notes.*'])])).toEqual([])
	})

	test('a role held in one place assigns there only, and what was so before is not new', () => {
		const owner = at('w1', ['notes.read', 'notes.admin'], 'owner')
		expect(given([owner], [owner, everywhere(['notes.write'])])).toEqual(['editor in workspace w1'])
		expect(given([owner, at('w1', ['notes.write'])], [owner, everywhere(['notes.write'])])).toEqual([])
		expect(given([owner], [owner, at('w2', ['notes.write'])])).toEqual([])
	})

	test('creating a place gives its role there, and what that role assigns', () => {
		expect(given([], [everywhere(['workspaces.create', 'notes.write'])])).toEqual([
			'owner to themselves in a workspace they create',
			'editor in a workspace they create',
			'owner in a workspace they create',
		])
		expect(given([], [at('w1', ['workspaces.create'])])).toEqual([])
	})

	test('an application-wide role needs the right to manage people, application-wide', () => {
		expect(given([], [everywhere(['people.manage'])])).toEqual(['viewer application-wide'])
		expect(given([], [at('w1', ['people.manage'])])).toEqual([])
		const [staff] = newlyGivable(access, [everywhere(['people.manage'])], [everywhere(['people.manage', 'notes.admin'])])
		expect(staff).toEqual({ role: 'staff', where: 'application-wide', may: ['notes.admin'], further: ['editor'] })
	})
})
