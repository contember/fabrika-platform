import type { AppSchema } from '@fabrika/auth-core'
import { describe, expect, test } from 'bun:test'
import { appSchemaSchema } from '../app-schema'

// The membership and link declarations IAM acts on (A12). Every name must resolve inside the same body,
// so a typo is refused at the deploy that carries it instead of becoming a dead grant at IAM.

function notes(overrides: Partial<AppSchema> = {}): AppSchema {
	return {
		contract: true,
		scopes: [
			{ type: 'workspace', creator: 'owner', members: { manage: 'notes.admin', list: 'notes.read' } },
			{ type: 'note', in: 'workspace' },
		],
		actions: [
			{ action: 'notes.read' },
			{ action: 'notes.write' },
			{ action: 'notes.share' },
			{ action: 'notes.admin' },
			{ action: 'workspaces.create' },
		],
		roles: {
			editor: { name: 'Editor', permissions: ['notes.read', 'notes.write'], member: { scope: 'workspace', assignableBy: ['owner'] } },
			owner: {
				name: 'Owner',
				permissions: ['notes.read', 'notes.write', 'notes.share', 'notes.admin'],
				member: { scope: 'workspace', assignableBy: ['owner'] },
			},
			starter: { name: 'Starter', permissions: ['workspaces.create'] },
		},
		links: { shared: { dimension: 'note', grants: ['notes.read'], issuedBy: 'notes.share', maxDays: 30 } },
		delegations: {
			'api.workspaces.invite': { action: 'notes.admin', dimension: 'workspace', purpose: 'members' },
			'api.workspaces.create': { action: 'workspaces.create', dimension: 'workspace', purpose: 'creates' },
		},
		...overrides,
	}
}

function messages(schema: unknown): string[] {
	const parsed = appSchemaSchema.safeParse(schema)
	return parsed.success ? [] : parsed.error.issues.map((issue) => issue.message)
}

describe('appSchemaSchema — membership metadata', () => {
	test('a complete multi-tenant vocabulary parses and keeps every field', () => {
		const parsed = appSchemaSchema.parse(notes())
		expect(parsed).toEqual(notes())
	})

	test('a creator must be a membership role of its own scope', () => {
		const schema = notes()
		const [workspace, note] = schema.scopes
		if (workspace === undefined || note === undefined) throw new Error('fixture')
		expect(messages({ ...schema, scopes: [{ ...workspace, creator: 'starter' }, note] })).toEqual([
			'the creator of scope `workspace` must be a membership role of that scope: `starter`',
		])
	})

	test('the members actions must be exact catalog actions', () => {
		const schema = notes()
		const [workspace, note] = schema.scopes
		if (workspace === undefined || note === undefined) throw new Error('fixture')
		expect(messages({ ...schema, delegations: {}, scopes: [{ ...workspace, members: { manage: 'notes.*', list: 'notes.raed' } }, note] })).toEqual([
			'`notes.*` is not an exact action of the catalog',
			'`notes.raed` is not an exact action of the catalog',
		])
	})

	test("a value source names an exact catalog action that is not the scope's members.manage", () => {
		const schema = notes()
		const [workspace, note] = schema.scopes
		if (workspace === undefined || note === undefined) throw new Error('fixture')
		const sourced = (action: string) => ({
			...schema,
			scopes: [{ ...workspace, valueSource: { endpoint: 'api.workspaces.values', path: '/api/workspaces.values', action } }, note],
		})
		expect(messages(sourced('notes.read'))).toEqual([])
		expect(messages(sourced('notes.*'))).toEqual(['scope `workspace` names a value source of `notes.*`, which is not an exact action of the catalog'])
		expect(messages(sourced('notes.admin'))).toEqual(['scope `workspace` names a value source of `notes.admin`, which manages its members'])
	})

	test('containment names a declared scope and never loops', () => {
		expect(messages(notes({ scopes: [{ type: 'workspace', creator: 'owner' }, { type: 'note', in: 'folder' }] }))).toContain(
			'scope `note` is in an undeclared scope: `folder`',
		)
		expect(messages(notes({ scopes: [{ type: 'workspace', in: 'note' }, { type: 'note', in: 'workspace' }] }))).toContain(
			'scope `workspace` contains itself',
		)
	})

	test('assignableBy names a membership role of the same scope or an application-wide role', () => {
		const schema = notes({ scopes: [...notes().scopes, { type: 'team' }] })
		const lead = { name: 'Lead', permissions: ['notes.read'], member: { scope: 'team' } }
		const assignable = (assignableBy: string[]) => ({
			...schema,
			roles: { ...schema.roles, lead, editor: { name: 'Editor', permissions: ['notes.read'], member: { scope: 'workspace', assignableBy } } },
		})
		expect(messages(assignable(['owner', 'starter']))).toEqual([])
		expect(messages(assignable(['lead', 'admin', 'nobody']))).toEqual([
			'role `editor` is assignable only by a membership role of its scope or an application-wide role, not `lead`',
			'role `editor` is assignable only by a membership role of its scope or an application-wide role, not `admin`',
			'role `editor` is assignable only by a membership role of its scope or an application-wide role, not `nobody`',
		])
	})

	test('a link mount names a declared scope, exact grants and an exact issuing action, for at most a year', () => {
		expect(messages(notes({ links: { shared: { dimension: 'page', grants: ['notes.*'], issuedBy: 'notes.shre', maxDays: 30 } } }))).toEqual([
			'link mount `shared` names an undeclared scope: `page`',
			'`notes.*` is not an exact action of the catalog',
			'`notes.shre` is not an exact action of the catalog',
		])
		expect(
			appSchemaSchema.safeParse(notes({ links: { shared: { dimension: 'note', grants: ['notes.read'], issuedBy: 'notes.share', maxDays: 366 } } }))
				.success,
		)
			.toBe(false)
		expect(appSchemaSchema.safeParse(notes({ links: { shared: { dimension: 'note', grants: [], issuedBy: 'notes.share', maxDays: 3 } } })).success)
			.toBe(
				false,
			)
	})

	test('a members endpoint spends only the dimension members.manage action', () => {
		expect(messages(notes({ delegations: { 'api.notes.write': { action: 'notes.write', dimension: 'workspace', purpose: 'members' } } }))).toEqual([
			'endpoint `api.notes.write` manages members only with the members.manage action of `workspace`',
		])
	})

	test('a creating endpoint names a dimension with a creator role and no container', () => {
		expect(messages(notes({ delegations: { 'api.notes.create': { action: 'notes.write', dimension: 'note', purpose: 'creates' } } }))).toEqual([
			'endpoint `api.notes.create` creates `note`, which needs a creator role and no containing scope',
		])
	})

	test('a link mount or an endpoint named __proto__ is refused', () => {
		expect(
			appSchemaSchema.safeParse({
				...notes(),
				links: JSON.parse('{"__proto__":{"dimension":"note","grants":["notes.read"],"issuedBy":"notes.share","maxDays":1}}'),
			}).success,
		)
			.toBe(false)
	})

	test('a membership role, or any role of a contract application, cannot take a built-in key', () => {
		const schema = notes()
		const roles = { ...schema.roles, admin: { name: 'Admin', permissions: ['notes.read'], member: { scope: 'workspace' } } }
		expect(messages({ ...schema, roles })).toContain(
			'role `admin` is a built-in IAM role; a membership role or a contract application role needs another key',
		)
		const plain = { ...schema.roles, admin: { name: 'Admin', permissions: ['notes.read'] } }
		expect(messages({ ...schema, roles: plain })).toHaveLength(1)
		expect(appSchemaSchema.safeParse({ ...schema, contract: false, roles: plain }).success).toBe(true)
	})
})

describe('a role that holds actions through a relation', () => {
	const starter = (via: Record<string, string[]>, extra: Partial<AppSchema['roles'][string]> = {}) =>
		notes({ roles: { ...notes().roles, starter: { name: 'Starter', permissions: ['workspaces.create'], via, ...extra } } })

	test('is accepted on an application-wide internal role with catalog actions', () => {
		expect(appSchemaSchema.safeParse(starter({ assignee: ['notes.read', 'notes.write'] })).success).toBe(true)
	})

	test('is accepted on an internal membership role, whose grant at a value holds it inside that value', () => {
		expect(appSchemaSchema.safeParse(starter({ assignee: ['notes.read'] }, { member: { scope: 'workspace' } })).success).toBe(true)
	})

	test('is refused with an action outside the catalog, on an external role, and for a relation name with a colon', () => {
		expect(messages(starter({ assignee: ['notes.delete'] })).join('\n')).toContain('notes.delete')
		expect(appSchemaSchema.safeParse(starter({ assignee: ['notes.read'] }, { member: { scope: 'workspace' }, external: true })).success).toBe(false)
		expect(messages(starter({ 'a:b': ['notes.read'] })).join('\n')).toContain("a relation name with ':'")
	})
})

describe('an action held through a relation only', () => {
	const held = (overrides: Partial<AppSchema> = {}) =>
		notes({
			relationActions: [{ action: 'mail.read', description: 'Read the own mailbox' }],
			roles: { ...notes().roles, starter: { name: 'Starter', permissions: ['workspaces.create'], via: { owner: ['mail.read'] } } },
			...overrides,
		})

	test('is declared apart from the catalog, held under via and by a job, and kept as written', () => {
		const schema = held({ workloads: [{ kind: 'job', name: 'sync', actions: ['mail.read', 'notes.read'] }] })
		expect(appSchemaSchema.parse(schema)).toEqual(schema)
	})

	test('is refused everywhere else a schema names an action', () => {
		const direct = '`mail.read` is held through a relation only, and this names it directly'
		const [workspace, note] = notes().scopes
		if (workspace === undefined || note === undefined) throw new Error('fixture')
		const { links, delegations } = notes()
		expect(messages(held({ roles: { ...held().roles, clerk: { name: 'Clerk', permissions: ['mail.read'] } } }))).toEqual([
			'role `clerk` grants `mail.read`, which is held through a relation only; name it under via',
		])
		expect(messages(held({ links: { shared: { dimension: 'note', grants: ['mail.read'], issuedBy: 'notes.share', maxDays: 30 } } }))).toContain(direct)
		expect(messages(held({ links: { shared: { dimension: 'note', grants: ['notes.read'], issuedBy: 'mail.read', maxDays: 30 } } }))).toContain(direct)
		expect(messages(held({ delegations: { ...delegations, 'api.x': { action: 'mail.read', dimension: 'workspace', purpose: 'members' } }, links })))
			.toContain(direct)
		expect(messages(held({ members: { manage: 'mail.read', list: 'notes.read' } }))).toContain(direct)
		expect(messages(held({ scopes: [{ ...workspace, members: { manage: 'notes.admin', list: 'mail.read' } }, note] }))).toContain(direct)
		expect(messages(held({ scopes: [{ ...workspace, lookups: ['mail.read'] }, note] }))).toContain(direct)
		for (const kind of ['webhook', 'public', 'app'] as const) {
			expect(messages(held({ workloads: [{ kind, name: 'x', actions: ['mail.read'] }] }))).toContain(direct)
		}
	})

	test('is exact, declared once, and declared by a contract application only', () => {
		const once = (action: string) => messages(held({ relationActions: [{ action: 'mail.read' }, { action }] }))
		expect(once('mail.read')).toContain('action `mail.read` is declared twice')
		expect(once('notes.read')).toContain('action `notes.read` is declared twice')
		expect(once('mail.*')).toContain('an action held through a relation only is exact, not `mail.*`')
		expect(messages({ ...held(), contract: false })).toContain('only a contract application declares actions held through a relation only')
	})
})

describe("the sign-out of an application's people", () => {
	const finisher: NonNullable<AppSchema['workloads']>[number] = { kind: 'job', name: 'finisher', actions: [], finishesSignOuts: true }
	const members = { manage: 'notes.admin', list: 'notes.read', signOut: 'notes.admin' }

	test('names an exact action and a job that finishes it, and is kept as written', () => {
		const schema = notes({ members, workloads: [finisher] })
		expect(appSchemaSchema.parse(schema)).toEqual(schema)
		// People may sign themselves out without an application's own directory.
		expect(messages(notes({ workloads: [finisher] }))).toEqual([])
		expect(messages(notes({ members: { ...members, signOut: 'notes.*' }, workloads: [finisher] }))).toEqual([
			'`notes.*` is not an exact action of the catalog',
		])
		expect(messages(notes({ members, workloads: [{ kind: 'job', name: 'nightly', actions: [] }] }))).toEqual([
			'the application signs its members out and declares no job that finishes a sign-out',
		])
	})

	test('is held by no action given through a relation only', () => {
		const schema = notes({
			relationActions: [{ action: 'mail.read' }],
			roles: { ...notes().roles, starter: { name: 'Starter', permissions: ['workspaces.create'], via: { owner: ['mail.read'] } } },
			members: { ...members, signOut: 'mail.read' },
			workloads: [finisher],
		})
		expect(messages(schema)).toEqual(['`mail.read` is held through a relation only, and this names it directly'])
	})
})

describe('a reserved scope type', () => {
	test('no dimension starts with ~', () => {
		expect(appSchemaSchema.safeParse(notes({ scopes: [...notes().scopes, { type: '~rel' }] })).success).toBe(false)
	})
})
