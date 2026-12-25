import { describe, expect, test } from 'bun:test'
import {
	AGENT_CALLER,
	AGENT_CLIENT_ID,
	agentGrantScopeTokens,
	agentScopeAdmits,
	agentScopeToken,
	liesWithinValue,
	MAX_AGENT_GRANT_ACTION_LENGTH,
	MAX_AGENT_GRANT_ACTIONS,
	MAX_AGENT_GRANT_SCOPE_LENGTH,
	narrowToAgentGrant,
	narrowToValue,
	parseAgentGrantScope,
	parseAgentScope,
} from '../agent'
import { permits } from '../permissions'
import { callerOf } from '../requirement'
import {
	type AccessTokenClaims,
	accessTokenPayload,
	type AgentActClaims,
	buildAccessClaims,
	buildResourceAccessClaims,
	parseAccessClaims,
} from '../token'
import { type PermissionEntry, relationInsideScope } from '../types'

const projectA = { type: 'project', value: 'a' }

describe('the scope token of an agent grant (ADR-0090 §2)', () => {
	test('reads read and write, plain or narrowed to one value, and writes them back', () => {
		for (const token of ['read', 'write', 'read:project=a', 'write:project=0198cafe-0000-7000-8000-000000000001', 'read:org=acme.eu']) {
			const scope = parseAgentScope(token)
			expect(scope).not.toBeNull()
			if (scope !== null) expect(agentScopeToken(scope)).toBe(token)
		}
		expect(parseAgentScope('read:project=a')).toEqual({ mode: 'read', within: projectA })
	})

	test('refuses another mode, a missing or reserved dimension, an empty or overlong value and non-token characters', () => {
		for (
			const token of [
				'',
				'admin',
				'read:',
				'read:project',
				'read:project=',
				'read:=a',
				'read:~rel=owner',
				'read:Project=a',
				'read:project=a b',
				'read:org=x=y',
				'read:project=a:b',
				'read:project=-a',
				'read:project="a"',
				'readwrite',
				`read:project=${'a'.repeat(101)}`,
			]
		) {
			expect(parseAgentScope(token)).toBeNull()
		}
	})

	test('read admits queries and downloads; write adds mutations and uploads; neither admits an SPA', () => {
		expect(['query', 'download', 'mutation', 'upload', 'spa'].filter((kind) => agentScopeAdmits('read', kind))).toEqual(['query', 'download'])
		expect(['query', 'download', 'mutation', 'upload', 'spa'].filter((kind) => agentScopeAdmits('write', kind))).toEqual([
			'query',
			'download',
			'mutation',
			'upload',
		])
	})
})

describe('the scope tokens of an agent grant (ADR-0090 §2)', () => {
	test('reads one scope, alone or cut to actions, and writes the actions back in order', () => {
		expect(parseAgentGrantScope(['read'])).toEqual({ scope: { mode: 'read', within: null }, actions: null })
		const cut = parseAgentGrantScope(['write:project=a', 'action:task.write', 'action:task.read'])
		expect(cut).toEqual({ scope: { mode: 'write', within: projectA }, actions: ['task.read', 'task.write'] })
		expect(cut === null ? null : agentGrantScopeTokens(cut)).toEqual(['write:project=a', 'action:task.read', 'action:task.write'])
	})

	test('refuses everything it does not know, wherever it stands', () => {
		for (
			const tokens of [
				[],
				['action:task.read'],
				['action:task.read', 'read'],
				['read', 'write'],
				['read', 'action:'],
				['read', 'action:task'],
				['read', 'action:task.*'],
				['read', 'action:*'],
				['read', 'action:task.read@project=a'],
				['read', 'actions:task.read'],
				['read', 'task.read'],
				['read', 'action:task.read', 'until:friday'],
				['read', 'action:task.read', 'action:task.read'],
				['read', ' action:task.read'],
			]
		) {
			expect(parseAgentGrantScope(tokens)).toBeNull()
		}
	})

	test('holds a bounded number of actions and a bounded length', () => {
		const actions = (count: number, length: number) => Array.from({ length: count }, (_, index) => `action:a${index}.`.padEnd(length, 'x'))
		expect(parseAgentGrantScope(['read', ...actions(MAX_AGENT_GRANT_ACTIONS, 20)])?.actions).toHaveLength(MAX_AGENT_GRANT_ACTIONS)
		expect(parseAgentGrantScope(['read', ...actions(MAX_AGENT_GRANT_ACTIONS + 1, 20)])).toBeNull()
		const named = (length: number) => parseAgentGrantScope(['read', 'action:a.'.padEnd('action:'.length + length, 'x')])
		expect(named(MAX_AGENT_GRANT_ACTION_LENGTH)).not.toBeNull()
		expect(named(MAX_AGENT_GRANT_ACTION_LENGTH + 1)).toBeNull()
		// `read`, then twelve actions, each with the space before it.
		const token = Math.floor((MAX_AGENT_GRANT_SCOPE_LENGTH - 4) / 12) - 1
		const rest = MAX_AGENT_GRANT_SCOPE_LENGTH - 4 - 11 * (token + 1)
		const longest = ['read', ...actions(11, token), 'action:z.'.padEnd(rest - 1, 'x')]
		expect(longest.join(' ')).toHaveLength(MAX_AGENT_GRANT_SCOPE_LENGTH)
		expect(parseAgentGrantScope(longest)).not.toBeNull()
		expect(parseAgentGrantScope(['write', ...longest.slice(1)])).toBeNull()
	})
})

describe('narrowToAgentGrant (ADR-0090 §3)', () => {
	const held: PermissionEntry[] = [
		{ action: 'task.*', scope: null, source: 'grant' },
		{ action: 'note.read', scope: projectA, source: 'grant' },
		{ action: 'task.read', scope: { type: '~rel', value: 'owner' }, source: 'grant' },
	]
	const catalog = ['note.read', 'task.finance.read', 'task.read', 'task.write']
	const narrowAsking = (explicit: readonly string[], ...tokens: string[]) => {
		const granted = parseAgentGrantScope(tokens)
		if (granted === null) throw new Error('no grant')
		return narrowToAgentGrant(held, granted, { catalog, explicit })
	}
	const narrow = (...tokens: string[]) => narrowAsking([], ...tokens)

	test('a held pattern becomes the granted actions it covers, each where it is held', () => {
		expect(narrow('write', 'action:task.read')).toEqual([
			{ action: 'task.read', scope: null, source: 'grant' },
			{ action: 'task.read', scope: { type: '~rel', value: 'owner' }, source: 'grant' },
		])
	})

	test('the value and the actions both narrow, and an action the person does not hold adds nothing', () => {
		expect(narrow('write:project=a', 'action:task.write', 'action:deal.read')).toEqual([{
			action: 'task.write',
			scope: projectA,
			source: 'grant',
		}])
		expect(narrow('write', 'action:deal.read')).toEqual([])
	})

	test('a grant that is not cut carries what the person holds', () => {
		expect(narrow('write')).toEqual(held)
	})

	test('a grant that names no action holds none that asks to be named, held by a pattern or through a relation', () => {
		expect(narrowAsking(['task.read'], 'write')).toEqual([
			{ action: 'task.finance.read', scope: null, source: 'grant' },
			{ action: 'task.write', scope: null, source: 'grant' },
			{ action: 'note.read', scope: projectA, source: 'grant' },
		])
		expect(narrowAsking(['note.read'], 'write:project=a').map(({ action }) => action)).toEqual(['task.*'])
		expect(narrowAsking(catalog, 'write')).toEqual([])
	})

	test('a grant that names such an action holds it as any other, and only it', () => {
		expect(narrowAsking(['task.read'], 'write', 'action:task.read')).toEqual(narrow('write', 'action:task.read'))
		expect(narrowAsking(['task.read'], 'write', 'action:task.write')).toEqual([{ action: 'task.write', scope: null, source: 'grant' }])
	})
})

describe('narrowToValue (ADR-0090 §3)', () => {
	const held: PermissionEntry[] = [
		{ action: 'task.read', scope: null, source: 'grant' },
		{ action: 'task.write', scope: projectA, source: 'grant' },
		{ action: 'task.write', scope: { type: 'project', value: 'b' }, source: 'grant' },
		{ action: 'task.read', scope: { type: 'org', value: 'x' }, source: 'grant' },
		{ action: 'task.read', scope: { type: 'task', value: 't1' }, source: 'grant' },
		{ action: 'task.read', scope: { type: '~rel', value: 'owner' }, source: 'grant' },
		{ action: 'task.write', scope: relationInsideScope({ relation: 'owner', dimension: 'project', node: 'a' }), source: 'grant' },
		{ action: 'task.write', scope: relationInsideScope({ relation: 'owner', dimension: 'project', node: 'b' }), source: 'grant' },
		{ action: 'task.write', scope: relationInsideScope({ relation: 'owner', dimension: 'org', node: 'x' }), source: 'grant' },
	]

	test('a global entry moves to the value, an entry or a relation held at it stays, and the rest is dropped', () => {
		expect(narrowToValue(held, projectA)).toEqual([
			{ action: 'task.read', scope: projectA, source: 'grant' },
			{ action: 'task.write', scope: projectA, source: 'grant' },
			{ action: 'task.write', scope: relationInsideScope({ relation: 'owner', dimension: 'project', node: 'a' }), source: 'grant' },
		])
	})

	test('a relation held anywhere is dropped, never moved inside the value', () => {
		// A view bound to its member gives a hold anywhere nothing and a hold inside a node that node's rows (ADR-0076).
		const anywhere: PermissionEntry[] = [{ action: 'task.read', scope: { type: '~rel', value: 'owner' }, source: 'grant' }]
		expect(narrowToValue(anywhere, projectA)).toEqual([])
	})

	test('the narrowed set holds nothing in another project and no global grant', () => {
		const narrowed = narrowToValue(held, projectA)
		expect(permits(narrowed, 'task.read', projectA)).toBe(true)
		expect(permits(narrowed, 'task.read', { type: 'project', value: 'b' })).toBe(false)
		expect(permits(narrowed, 'task.write', { type: 'project', value: 'b' })).toBe(false)
		expect(permits(narrowed, 'task.read')).toBe(false)
		expect(liesWithinValue(narrowed, projectA)).toBe(true)
		expect(liesWithinValue(held, projectA)).toBe(false)
	})

	test('never adds an action and keeps each source', () => {
		const narrowed = narrowToValue([{ action: 'a.read', scope: null, source: 'terminal' }], projectA)
		expect(narrowed).toEqual([{ action: 'a.read', scope: projectA, source: 'terminal' }])
		expect(narrowToValue([], projectA)).toEqual([])
	})

	test('refuses to narrow to a reserved scope type', () => {
		expect(() => narrowToValue(held, { type: '~rel', value: 'owner' })).toThrow()
	})
})

describe('the act claim of an agent token', () => {
	const base = {
		iss: 'https://iam.example.com',
		app: 'tasks@prod',
		subject: 'user-1',
		type: 'user' as const,
		label: 'Ann',
		email: 'ann@example.com',
		issuedAt: 1000,
		expiresAt: 1300,
	}
	const narrowed = narrowToValue([{ action: 'task.read', scope: null, source: 'grant' }], projectA)
	const act: AgentActClaims = { sub: AGENT_CLIENT_ID, grant: 'grant-1', scope: { mode: 'read', within: projectA }, label: 'my agent' }
	const wire = (claims: AccessTokenClaims) => parseAccessClaims(JSON.parse(JSON.stringify(accessTokenPayload(claims, 'entries'))))
	const good = () => JSON.parse(JSON.stringify(accessTokenPayload(buildAccessClaims({ ...base, permissions: narrowed, act }), 'entries')))

	test('a person token with act round-trips it and presents the caller agent', () => {
		const built = buildAccessClaims({ ...base, permissions: narrowed, act })
		const payload = JSON.parse(JSON.stringify(accessTokenPayload(built, 'entries')))
		expect(payload.act).toEqual({ sub: AGENT_CLIENT_ID, grant: 'grant-1', scope: 'read:project=a', label: 'my agent' })
		const parsed = parseAccessClaims(payload)
		expect(parsed?.act).toEqual(act)
		expect(parsed === null ? null : callerOf(parsed)).toBe(AGENT_CALLER)
		const plain = parseAccessClaims(JSON.parse(JSON.stringify(buildAccessClaims({ ...base, permissions: narrowed }))))
		expect(plain === null ? null : callerOf(plain)).toBe('human')
	})

	test('an unnarrowed scope carries the person set as it is, and the label is optional', () => {
		const built = buildAccessClaims({
			...base,
			permissions: [{ action: 'task.read', scope: null, source: 'grant' }],
			act: { sub: AGENT_CLIENT_ID, grant: 'grant-1', scope: { mode: 'write', within: null } },
		})
		expect(wire(built)?.act).toEqual({ sub: AGENT_CLIENT_ID, grant: 'grant-1', scope: { mode: 'write', within: null } })
		const compact = parseAccessClaims(JSON.parse(JSON.stringify(accessTokenPayload(built, 'compact'))))
		expect(compact?.act?.scope).toEqual({ mode: 'write', within: null })
	})

	test('a narrowed token carrying an entry outside its value is refused, built or parsed', () => {
		const wide: PermissionEntry[] = [...narrowed, { action: 'task.read', scope: null, source: 'grant' }]
		expect(() => buildAccessClaims({ ...base, permissions: wide, act })).toThrow()
		const payload = { ...good(), perms: wide }
		expect(parseAccessClaims(payload)).toBeNull()
		expect(parseAccessClaims({ ...good(), gperms: ['task.read'] })).toBeNull()
		const other = { ...payload, perms: [{ action: 'task.read', scope: { type: 'project', value: 'b' }, source: 'grant' }] }
		expect(parseAccessClaims(other)).toBeNull()
	})

	test('act is refused beside a session, a terminal, a service, a share link, OAuth claims or a malformed field', () => {
		expect(() => buildAccessClaims({ ...base, permissions: narrowed, act, session: true })).toThrow()
		expect(() => buildAccessClaims({ ...base, type: 'service', email: undefined, permissions: narrowed, act })).toThrow()
		const { type: _type, email: _email, ...anonymous } = base
		expect(() => buildAccessClaims({ ...anonymous, permissions: narrowed, act, link: { mount: 'shared', chain: [projectA] } })).toThrow()
		expect(() => buildAccessClaims({ ...base, permissions: narrowed, act: { ...act, scope: { mode: 'read', within: { type: '~rel', value: 'a' } } } }))
			.toThrow()
		const { ptype: _ptype, email: _mailbox, ...linkless } = good()
		const oauth = buildResourceAccessClaims({
			iss: base.iss,
			app: base.app,
			resource: 'https://tasks.example.com',
			subject: base.subject,
			label: base.label,
			permissions: narrowed,
			issuedAt: base.issuedAt,
			expiresAt: base.expiresAt,
			clientId: 'https://client.example.com/metadata.json',
			scopes: ['read'],
			grantId: 'grant-1',
			tokenId: 'token-1',
		})
		expect(parseAccessClaims(oauth)).not.toBeNull()
		const wireAct = good().act
		const refused: unknown[] = [
			{ ...good(), session: true },
			{ ...good(), amr: 'terminal_assertion', terminal: { id: 't', label: 'T' }, session: true },
			{ ...good(), ptype: 'service', email: undefined },
			{ ...linkless, link: { mount: 'shared', chain: [projectA] } },
			{ ...oauth, act: wireAct },
			{ ...good(), act: { ...wireAct, sub: 'fabrika-cli' } },
			{ ...good(), act: { ...wireAct, grant: '' } },
			{ ...good(), act: { ...wireAct, grant: ' grant-1 ' } },
			{ ...good(), act: { ...wireAct, scope: 'admin' } },
			{ ...good(), act: { ...wireAct, scope: { mode: 'read', within: null } } },
			{ ...good(), act: { ...wireAct, label: 'x'.repeat(65) } },
			{ ...good(), act: { ...wireAct, label: 7 } },
			{ ...good(), act: 'agent-cli' },
		]
		for (const payload of refused) {
			expect(parseAccessClaims(payload)).toBeNull()
		}
	})
})
