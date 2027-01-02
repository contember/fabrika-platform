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
	givenIn: new Set(['workspace']),
	adminActions: null,
	links: new Map(),
	relationOnly: ['notes.own'],
	creates: [{ action: 'workspaces.create', role: 'owner' }],
}
const everywhere = (permissions: readonly string[], roleKey: string | null = 'ops', until: number | null = null): CountedGrant => ({
	roleKey,
	permissions,
	place: null,
	until,
})
const at = (value: string, permissions: readonly string[], roleKey = 'ops', until: number | null = null): CountedGrant => ({
	roleKey,
	permissions,
	place: { type: 'workspace', value },
	until,
})
const given = (before: readonly CountedGrant[], after: readonly CountedGrant[]) =>
	newlyGivable(access, before, after).map(({ role, where, until, longer }) =>
		`${role} ${where}${until === null ? '' : ` until ${until}`}${longer === true ? ' longer' : ''}`
	)

describe('what an action gained lets its holder give', () => {
	test('an invitation is told apart: beside a role given in a place, alone without an endpoint, and never for a place to be created', () => {
		const staff = everywhere(['notes.admin'], 'staff')
		const gained = [staff, everywhere(['notes.read', 'notes.write', 'workspaces.create'])]
		const told = (givenIn: ReadonlySet<string>) =>
			newlyGivable({ ...access, givenIn }, [staff], gained).map(({ role, where, invitation }) => [role, where, invitation])
		const creator = ['owner', 'to themselves in a workspace they create', undefined]
		expect(told(new Set(['workspace']))).toEqual(expect.arrayContaining([creator, ['editor', 'in any workspace', 'too']]))
		expect(told(new Set())).toEqual(expect.arrayContaining([creator, ['editor', 'in any workspace', 'only']]))
		expect(told(new Set())).toHaveLength(2)
		// Nor does whoever gets a role give one that nothing gives.
		const further = (givenIn: ReadonlySet<string>) =>
			newlyGivable({ ...access, givenIn }, [staff], gained).find(({ where }) => where.startsWith('to themselves'))?.further
		expect(further(new Set(['workspace']))).toEqual(['editor', 'owner'])
		expect(further(new Set())).toEqual([])
	})

	test('a membership role counts once an assigning role, the place and every action come together, those of a relation too', () => {
		const staff = everywhere(['notes.admin'], 'staff')
		expect(given([staff], [staff, everywhere(['notes.read'])])).toEqual([])
		expect(given([staff], [staff, everywhere(['notes.read', 'notes.write'])])).toEqual(['editor in any workspace'])
		expect(given([staff], [staff, at('w1', ['notes.read', 'notes.write', 'notes.admin'])])).toEqual(['editor in workspace w1'])
		// Without a role that assigns it, the actions alone give nothing.
		expect(given([], [everywhere(['notes.read', 'notes.write', 'notes.admin'])])).toEqual([])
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
		expect(staff).toEqual({ role: 'staff', where: 'application-wide', until: null, may: ['notes.admin'], further: ['editor'] })
	})

	test('what is given ends with what it rests on, and one that ends later than before is named', () => {
		const people = everywhere(['people.manage'], 'people')
		const short = everywhere(['notes.admin'], null, 100)
		expect(given([people], [people, short])).toEqual(['staff application-wide until 100'])
		expect(given([people, short], [people, short, everywhere(['notes.admin'])])).toEqual(['staff application-wide longer'])
		expect(given([people, short], [people, short, everywhere(['notes.admin'], 'ops', 200)])).toEqual(['staff application-wide until 200 longer'])
		expect(given([people, short], [people, short, everywhere(['notes.admin'], 'ops', 50)])).toEqual([])
		// The assigning role's own end counts as well.
		const staff = everywhere(['notes.admin'], 'staff', 100)
		expect(given([staff], [staff, everywhere(['notes.read', 'notes.write'])])).toEqual(['editor in any workspace until 100'])
	})

	test('of two ways to create a place the one that lasts longer counts, in either order', () => {
		const create = { action: 'workspaces.create', role: 'owner' }
		const clone = { action: 'workspaces.clone', role: 'owner' }
		const short = everywhere(['workspaces.create'], null, 100)
		for (const creates of [[create, clone], [clone, create]]) {
			const both = { ...access, creates }
			const named = newlyGivable(both, [short], [short, everywhere(['workspaces.clone'])]).map(({ role, until, longer }) => [role, until, longer])
			expect(named).toEqual([['owner', null, true], ['owner', null, true]])
		}
	})

	test('a membership role counts in a place of its own dimension only', () => {
		const owner = everywhere(['notes.read', 'notes.admin'], 'owner')
		expect(given([owner], [owner, everywhere(['notes.write'])])).toEqual([])
	})
})
