import { describe, expect, test } from 'bun:test'
import { type EndpointRequirement, mayRequireLiveSession } from '../contract'
import { callerAdmittedAt, callerOf, liveSession, satisfies } from '../requirement'
import type { AccessTokenClaims } from '../token'
import type { PermissionEntry, Scope } from '../types'

const grant = (action: string, scope: Scope | null = null): PermissionEntry => ({ action, scope, source: 'grant' })
const workspace = (value: string): Scope => ({ type: 'workspace', value })

const member: EndpointRequirement = { kind: 'member' }
const deleteNote: EndpointRequirement = { kind: 'action', action: 'notes.delete', access: { form: 'on', dimension: 'note', from: 'id' } }
const manageLists: EndpointRequirement = { kind: 'action', action: 'codelists.manage', access: { form: 'app' } }
const cashDesk: EndpointRequirement = { kind: 'anyOf', actions: ['cash.audit', 'cash.read'], access: { form: 'app' } }
const handover: EndpointRequirement = {
	kind: 'capabilities',
	capabilities: {
		request: { action: 'requests.handover', access: { form: 'on', dimension: 'request', from: 'requestId' } },
		records: { action: 'records.read', access: { form: 'over', dimension: 'record' } },
	},
}

describe('satisfies refuses', () => {
	test.each<[string, EndpointRequirement, PermissionEntry[]]>([
		['membership without any permission: authenticated is not authorized', member, []],
		['an action without any permission', deleteNote, []],
		['an action the caller holds only a different one of', deleteNote, [grant('notes.read'), grant('notes.read', workspace('w1'))]],
		['an action outside a wildcard namespace', deleteNote, [grant('note.*'), grant('notesx.*', workspace('w1'))]],
		['the app form, with the action held in one scope only', manageLists, [grant('codelists.manage', workspace('w1'))]],
		['the app form, with a wildcard held in one scope only', manageLists, [grant('*', workspace('w1')), grant('codelists.manage', workspace('w2'))]],
		['the app form, with another action held globally', manageLists, [grant('codelists.read')]],
		['several capabilities, with one action held and the other not', handover, [grant('requests.handover', workspace('w1'))]],
		['anyOf, with no listed action held', cashDesk, [grant('cash.manage')]],
		['anyOf, with every listed action held in a scope only', cashDesk, [grant('cash.read', workspace('w1')), grant('cash.audit', workspace('w2'))]],
		['anyOf, with a wildcard held in a scope only', cashDesk, [grant('cash.*', workspace('w1'))]],
		['an action that only shares a string prefix', { kind: 'action', action: 'notes.read', access: { form: 'over', dimension: 'workspace' } }, [
			grant('notes.readall'),
		]],
	])('%s', (_name, requirement, perms) => {
		expect(satisfies(requirement, perms)).toBe(false)
	})
})

describe('satisfies admits', () => {
	test.each<[string, EndpointRequirement, PermissionEntry[]]>([
		['membership with a global permission', member, [grant('notes.read')]],
		['membership with a scoped permission only', member, [grant('notes.read', workspace('w1'))]],
		['the action granted globally', deleteNote, [grant('notes.delete')]],
		['the action granted in one scope', deleteNote, [grant('notes.read'), grant('notes.delete', workspace('w1'))]],
		['the action in a scope of another dimension than the form names', deleteNote, [grant('notes.delete', { type: 'project', value: 'p1' })]],
		['a wildcard that covers the action globally', deleteNote, [grant('notes.*')]],
		['a wildcard that covers the action in one scope', deleteNote, [grant('notes.*', workspace('w1'))]],
		['the universal wildcard', deleteNote, [grant('*')]],
		['the app form, with the action held globally', manageLists, [grant('codelists.read', workspace('w1')), grant('codelists.manage')]],
		['the app form, with a wildcard held globally', manageLists, [grant('codelists.*')]],
		['several capabilities, each action held in some scope', handover, [grant('requests.handover', workspace('w1')), grant('records.read')]],
		['anyOf, with the first listed action held globally', cashDesk, [grant('cash.audit')]],
		['anyOf, with the second held globally and the first only in a scope', cashDesk, [grant('cash.audit', workspace('w1')), grant('cash.read')]],
		['anyOf, with a wildcard that covers a listed action globally', cashDesk, [grant('cash.*')]],
	])('%s', (_name, requirement, perms) => {
		expect(satisfies(requirement, perms)).toBe(true)
	})
})

describe('callerOf', () => {
	const base = { iss: 'https://iam.test', aud: 'notes@prod', sub: 's', iat: 0, exp: 1, perms: [], label: null }

	test('maps a principal type to its caller kind and an unbound token to a link', () => {
		expect(callerOf({ ...base, ptype: 'user' })).toBe('human')
		expect(callerOf({ ...base, ptype: 'service' })).toBe('machine')
		expect(callerOf(base)).toBe('link')
	})

	test('a connector key of application <id> is the caller app:<id>; a job, webhook or public procedure key is no caller', () => {
		expect(callerOf({ ...base, ptype: 'app', workload: 'shop' })).toBe('app:shop')
		expect(callerOf({ ...base, ptype: 'job', workload: 'nightly' })).toBeNull()
		expect(callerOf({ ...base, ptype: 'webhook', workload: 'github' })).toBeNull()
		expect(callerOf({ ...base, ptype: 'public', workload: 'api.stats.cta' })).toBeNull()
		expect(callerOf({ ...base, ptype: 'app' })).toBeNull()
	})

	test('an OAuth resource token is the caller oauth, which no application endpoint lists', () => {
		expect(callerOf({ ...base, ptype: 'user', oauth: { app: 'control', clientId: 'c', scopes: [], grantId: 'g', tokenId: 't' } })).toBe('oauth')
	})
})

describe('the authenticated requirement of an installation row', () => {
	test('needs no permission: the caller kind check is the whole requirement', () => {
		expect(satisfies({ kind: 'authenticated' }, [])).toBe(true)
		expect(satisfies({ kind: 'authenticated' }, [grant('notes.read')])).toBe(true)
	})
})

describe('callerAdmittedAt', () => {
	test('an app:<id> caller reaches only an export path', () => {
		expect(callerAdmittedAt('app:shop', '/__fabrika/connect/products.v1.get')).toBe(true)
		expect(callerAdmittedAt('app:shop', '/__fabrika/connect/products.v1')).toBe(true)
		for (const path of ['/api/notes.list', '/__fabrika/connect', '/__fabrika/connectx/a', '/', '/api/__fabrika/connect/a']) {
			expect(callerAdmittedAt('app:shop', path)).toBe(false)
		}
	})

	test('every other caller is not limited by the path', () => {
		for (const caller of ['human', 'machine', 'link'] as const) {
			expect(callerAdmittedAt(caller, '/api/notes.list')).toBe(true)
		}
	})
})

describe('liveSession', () => {
	const signedIn: AccessTokenClaims = {
		iss: 'https://iam.test',
		aud: 'notes',
		sub: 'user-1',
		iat: 1,
		exp: 2,
		perms: [],
		label: null,
		ptype: 'user',
		session: true,
		sid: 'session-1',
	}
	const { session: _session, sid: _sid, ...person } = signedIn
	const act = { sub: 'agent-cli', grant: 'grant-1', scope: { mode: 'write', within: null } } as const

	test('names the session of a person signed in to a browser', () => {
		expect(liveSession(signedIn)).toBe('session-1')
	})

	test.each<[string, AccessTokenClaims]>([
		["the person's own key", person],
		['a session token of an IAM that does not name the session', { ...person, session: true }],
		['an id without the session mark', { ...person, sid: 'session-1' }],
		['a session asserted at a terminal', { ...signedIn, amr: 'terminal_assertion', terminal: { id: 'terminal-1', label: 'Entrance' } }],
		["the person's agent", { ...person, act }],
		['a token that claims both an agent and a session', { ...signedIn, act }],
		['a service', { ...signedIn, ptype: 'service' }],
		['a job', { ...signedIn, ptype: 'job', workload: 'nightly' }],
		['a share link', { ...signedIn, ptype: undefined }],
		['an OAuth client', { ...signedIn, oauth: { app: 'notes', clientId: 'https://client.test', scopes: [], grantId: 'g', tokenId: 't' } }],
	])('is null for %s', (_name, claims) => {
		expect(liveSession(claims)).toBeNull()
	})
})

describe('mayRequireLiveSession', () => {
	const row = { kind: 'mutation', callers: ['human'] }

	test("only on a query or a mutation whose one caller is 'human', from its own origin", () => {
		expect(mayRequireLiveSession(row)).toBe(true)
		expect(mayRequireLiveSession({ ...row, kind: 'query' })).toBe(true)
		for (const kind of ['spa', 'upload', 'download', 'public', 'relay', 'webhook']) expect(mayRequireLiveSession({ ...row, kind })).toBe(false)
		for (const callers of [[], ['machine'], ['agent'], ['link'], ['app:shop'], ['human', 'machine'], ['human', 'agent']]) {
			expect(mayRequireLiveSession({ ...row, callers })).toBe(false)
		}
		expect(mayRequireLiveSession({ ...row, crossOrigin: 'environment' })).toBe(false)
	})
})
