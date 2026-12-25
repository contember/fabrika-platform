import { describe, expect, test } from 'bun:test'
import {
	directRelationActions,
	isActionAllowed,
	matchAction,
	narrowPermissions,
	narrowToClientGrant,
	permits,
	scopedValues,
	uniquePermissions,
	withoutDirectRelationActions,
} from '../permissions'
import { type PermissionEntry, RELATION_SCOPE_TYPE, relationInsideScope, type Scope } from '../types'

describe('matchAction', () => {
	test('exact match', () => {
		expect(matchAction('project.read', 'project.read')).toBe(true)
	})

	test('exact non-match', () => {
		expect(matchAction('project.read', 'project.write')).toBe(false)
	})

	test("'*' matches everything", () => {
		expect(matchAction('*', 'x.y')).toBe(true)
		expect(matchAction('*', 'anything.at.all')).toBe(true)
		expect(matchAction('*', '')).toBe(true)
	})

	test("'prefix.*' matches a single nested segment", () => {
		expect(matchAction('project.*', 'project.read')).toBe(true)
	})

	test("'prefix.*' matches multiple nested segments", () => {
		expect(matchAction('project.*', 'project.settings.update')).toBe(true)
	})

	test("'prefix.*' does NOT match a different prefix sharing a string prefix", () => {
		// The dot boundary matters: 'projects' is not 'project'.
		expect(matchAction('project.*', 'projects.read')).toBe(false)
	})

	test("'prefix.*' does not match an unrelated namespace", () => {
		expect(matchAction('project.*', 'report.read')).toBe(false)
	})
})

const scope = (type: string, value: string): Scope => ({ type, value })

const entry = (action: string, s: Scope | null): PermissionEntry => ({
	action,
	scope: s,
	source: 'grant',
})

describe('permits', () => {
	test('scope-less check is satisfied only by a global entry', () => {
		expect(permits([entry('project.read', null)], 'project.read')).toBe(true)
	})

	test('scope-less check is NOT satisfied by a scoped entry', () => {
		expect(permits([entry('project.read', scope('project', 'p1'))], 'project.read')).toBe(false)
	})

	test('scoped check is satisfied by a global entry', () => {
		expect(permits([entry('project.read', null)], 'project.read', scope('project', 'p1'))).toBe(true)
	})

	test('scoped check is satisfied by a same-(type,value) entry', () => {
		expect(permits([entry('project.read', scope('project', 'p1'))], 'project.read', scope('project', 'p1'))).toBe(true)
	})

	test('scoped check is NOT satisfied by a different-value entry', () => {
		expect(permits([entry('project.read', scope('project', 'p2'))], 'project.read', scope('project', 'p1'))).toBe(false)
	})

	test('scoped check is NOT satisfied by a same-value entry in a different dimension', () => {
		// Dimensions are independent: ('team','p1') says nothing about ('project','p1').
		expect(permits([entry('project.read', scope('team', 'p1'))], 'project.read', scope('project', 'p1'))).toBe(false)
	})

	test('wildcard action entry grants a concrete action (scope-less)', () => {
		expect(permits([entry('project.*', null)], 'project.read')).toBe(true)
		expect(permits([entry('*', null)], 'anything.goes')).toBe(true)
	})

	test('wildcard action entry grants a concrete action (scoped)', () => {
		expect(
			permits([entry('project.*', scope('project', 'p1'))], 'project.settings.update', scope('project', 'p1')),
		).toBe(true)
	})

	test('no entries → false', () => {
		expect(permits([], 'project.read')).toBe(false)
		expect(permits([], 'project.read', scope('project', 'p1'))).toBe(false)
	})

	test('first matching entry wins across a mixed list', () => {
		const entries: PermissionEntry[] = [
			entry('report.read', scope('project', 'p2')),
			entry('project.*', scope('project', 'p1')),
			entry('other.thing', null),
		]
		expect(permits(entries, 'project.read', scope('project', 'p1'))).toBe(true)
		expect(permits(entries, 'project.read')).toBe(false)
	})
})

describe('scopedValues', () => {
	test('a matching global entry → null (unrestricted)', () => {
		expect(scopedValues([entry('project.read', null)], 'project.read', 'project')).toBeNull()
	})

	test('a matching global entry short-circuits over scoped entries → null', () => {
		const entries: PermissionEntry[] = [
			entry('project.read', scope('project', 'p1')),
			entry('project.read', null),
			entry('project.read', scope('project', 'p2')),
		]
		expect(scopedValues(entries, 'project.read', 'project')).toBeNull()
	})

	test('scoped entries → the distinct matching values', () => {
		const entries: PermissionEntry[] = [
			entry('project.read', scope('project', 'p1')),
			entry('project.read', scope('project', 'p2')),
		]
		expect(scopedValues(entries, 'project.read', 'project')).toEqual(['p1', 'p2'])
	})

	test('duplicate values are de-duplicated, order preserved', () => {
		const entries: PermissionEntry[] = [
			entry('project.read', scope('project', 'p2')),
			entry('project.*', scope('project', 'p2')),
			entry('project.read', scope('project', 'p1')),
		]
		expect(scopedValues(entries, 'project.read', 'project')).toEqual(['p2', 'p1'])
	})

	test('no matching entry → [] (no access)', () => {
		expect(scopedValues([entry('report.read', scope('project', 'p1'))], 'project.read', 'project')).toEqual([])
		expect(scopedValues([], 'project.read', 'project')).toEqual([])
	})

	test('entries in a different dimension are ignored → []', () => {
		const entries: PermissionEntry[] = [
			entry('project.read', scope('team', 'core')),
			entry('project.read', scope('organization', 'acme')),
		]
		expect(scopedValues(entries, 'project.read', 'project')).toEqual([])
	})

	test('only same-dimension values are collected', () => {
		const entries: PermissionEntry[] = [
			entry('project.read', scope('project', 'p1')),
			entry('project.read', scope('team', 'core')),
			entry('project.read', scope('project', 'p2')),
		]
		expect(scopedValues(entries, 'project.read', 'project')).toEqual(['p1', 'p2'])
	})

	test('wildcard action entry contributes its scope value', () => {
		expect(scopedValues([entry('project.*', scope('project', 'p1'))], 'project.read', 'project')).toEqual(['p1'])
	})
})

describe('isActionAllowed', () => {
	const catalog = ['project.read', 'project.settings.update', 'report.read']

	test("'*' is always allowed", () => {
		expect(isActionAllowed('*', catalog)).toBe(true)
		expect(isActionAllowed('*', [])).toBe(true)
	})

	test('exact action present in the catalog is allowed', () => {
		expect(isActionAllowed('project.read', catalog)).toBe(true)
		expect(isActionAllowed('project.settings.update', catalog)).toBe(true)
	})

	test('exact action absent from the catalog is rejected', () => {
		expect(isActionAllowed('project.delete', catalog)).toBe(false)
	})

	test("'prefix.*' is allowed when the catalog has an action under that namespace", () => {
		expect(isActionAllowed('project.*', catalog)).toBe(true)
		expect(isActionAllowed('report.*', catalog)).toBe(true)
	})

	test("'prefix.*' is rejected when the namespace is empty in the catalog", () => {
		expect(isActionAllowed('audit.*', catalog)).toBe(false)
	})

	test("'prefix.*' respects the dot boundary", () => {
		// 'project.*' must not be satisfied by an action like 'projectx.read'.
		expect(isActionAllowed('project.*', ['projectx.read'])).toBe(false)
	})

	test('unknown non-wildcard pattern is rejected', () => {
		expect(isActionAllowed('nope', catalog)).toBe(false)
	})
})

describe('uniquePermissions', () => {
	test('keeps the first of each identical action, scope and source, in order', () => {
		const read: PermissionEntry = { action: 'notes.read', scope: { type: 'workspace', value: 'w1' }, source: 'grant' }
		const write: PermissionEntry = { action: 'notes.write', scope: null, source: 'grant' }
		const bootstrap: PermissionEntry = { action: 'notes.read', scope: { type: 'workspace', value: 'w1' }, source: 'bootstrap' }
		expect(uniquePermissions([read, write, { ...read }, bootstrap, { ...write }])).toEqual([read, write, bootstrap])
	})

	test('keeps scopes apart whose type and value join to the same text', () => {
		const left: PermissionEntry = { action: 'a', scope: { type: 'x:y', value: 'z' }, source: 'grant' }
		const right: PermissionEntry = { action: 'a', scope: { type: 'x', value: 'y:z' }, source: 'grant' }
		expect(uniquePermissions([left, right])).toEqual([left, right])
	})
})

describe('narrowPermissions', () => {
	test('takes the narrower action and scope of each pair, and never adds what is not held', () => {
		const live = [
			{ action: 'source.*', scope: null, source: 'grant' as const },
			{ action: 'deploy.run', scope: { type: 'app', value: 'alpha' }, source: 'grant' as const },
		]
		expect(narrowPermissions(live, [{ action: 'source.workspace.read', scope: { type: 'app', value: 'alpha' } }])).toEqual([
			{ action: 'source.workspace.read', scope: { type: 'app', value: 'alpha' }, source: 'grant' },
		])
		expect(narrowPermissions(live, [{ action: 'deploy.*' }])).toEqual([{
			action: 'deploy.run',
			scope: { type: 'app', value: 'alpha' },
			source: 'grant',
		}])
		expect(narrowPermissions(live, [{ action: 'deploy.run', scope: { type: 'app', value: 'beta' } }])).toEqual([])
		expect(narrowPermissions(live, [{ action: 'admin.*' }])).toEqual([])
	})
})

describe('narrowToClientGrant', () => {
	const live: PermissionEntry[] = [
		{ action: 'finance.read', scope: null, source: 'grant' },
		{ action: 'finance.export', scope: null, source: 'grant' },
		{ action: 'work.*', scope: null, source: 'grant' },
	]
	const catalog = ['finance.export', 'finance.read', 'work.read', 'work.write']
	const held = (explicit: readonly string[], ...ceiling: string[]) =>
		narrowToClientGrant(live, ceiling.map((action) => ({ action })), { catalog, explicit }).map(({ action }) => action)

	test('holds an action that asks to be named only under a limit that names it', () => {
		expect(held(['finance.read'], '*')).toEqual(['finance.export', 'work.*'])
		expect(held(['finance.read'], 'finance.*')).toEqual(['finance.export'])
		expect(held(['finance.read'], 'finance.*', 'finance.read')).toEqual(['finance.export', 'finance.read'])
		expect(held(['work.write'], 'work.*')).toEqual(['work.read'])
		expect(held(['work.write'], 'work.write')).toEqual(['work.write'])
	})

	test('is `narrowPermissions` where no action asks to be named', () => {
		expect(held([], '*', 'finance.read')).toEqual(['finance.read', 'finance.export', 'work.*'])
	})
})

describe('actions held through a relation only', () => {
	const HELD = ['mail.read', 'mail.write']
	const CATALOG = ['mail.read', 'mail.write', 'mail.send', 'work.read']
	const entry = (action: string, scope: Scope | null = null): PermissionEntry => ({ action, scope, source: 'grant' })
	const anywhere = entry('mail.read', { type: RELATION_SCOPE_TYPE, value: 'owner' })
	const inside = entry('mail.read', relationInsideScope({ relation: 'owner', dimension: 'project', node: 'p1' }))

	test('a relation entry holds none directly; a global, a scoped and a pattern entry do', () => {
		expect(directRelationActions([anywhere, inside, entry('work.read')], HELD)).toEqual([])
		expect(directRelationActions([entry('mail.read')], HELD)).toEqual(['mail.read'])
		expect(directRelationActions([entry('mail.write', { type: 'mailbox', value: 'm1' })], HELD)).toEqual(['mail.write'])
		expect(directRelationActions([entry('mail.*')], HELD)).toEqual(HELD)
		expect(directRelationActions([entry('*')], HELD)).toEqual(HELD)
	})

	test('leaves entries as they are when none holds one directly', () => {
		const entries = [anywhere, inside, entry('work.read'), entry('work.*')]
		expect(withoutDirectRelationActions(entries, HELD, CATALOG)).toBe(entries)
		const all = [entry('*'), entry('mail.read')]
		expect(withoutDirectRelationActions(all, [], CATALOG)).toBe(all)
	})

	test('drops an exact entry and turns a pattern into the other actions it covers, in its scope', () => {
		const p1 = { type: 'project', value: 'p1' }
		expect(withoutDirectRelationActions([entry('mail.read'), entry('mail.*', p1), anywhere], HELD, CATALOG)).toEqual([entry('mail.send', p1), anywhere])
		expect(withoutDirectRelationActions([entry('*')], HELD, CATALOG)).toEqual([entry('mail.send'), entry('work.read')])
	})
})
