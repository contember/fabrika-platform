// The access map of a snapshot: each role with the actions it holds, and once per action the endpoints that require it,
// the tables and files it reaches, the members it manages or lists and the share links it issues.

import type { ContractArtifact, EndpointRow, TablePolicyArtifact } from '@fabrika/auth-core'
import { describe, expect, test } from 'bun:test'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import { accessMap, givingOf, snapshotAccessMap } from '../approval/access-map'
import { givesByGrants } from '../approval/requests/kinds/access'
import { EMPTY_SNAPSHOT } from '../approval/snapshot'

const notes = notesArtifact.tables['notes']
if (notes === undefined) throw new Error('the notes fixture has a notes table')

describe('the access map', () => {
	test('a membership role says where it is granted, who assigns it and which new values grant it; an app-wide role is global', () => {
		const { roles } = accessMap(notesArtifact)
		expect(roles.map((role) => role.role)).toEqual(['editor', 'owner', 'starter', 'support'])
		expect(roles[0]).toEqual({
			role: 'editor',
			scope: 'workspace',
			assignableBy: ['owner'],
			creatorOf: [],
			external: false,
			actions: ['notes.read', 'notes.share', 'notes.write'],
			via: [],
		})
		expect(roles[1]).toMatchObject({ role: 'owner', creatorOf: ['workspace'] })
		expect(roles[2]).toMatchObject({ role: 'starter', scope: null, assignableBy: [], actions: ['workspaces.create'] })
	})

	test('a role says which roles its holder may give others, through those it gives too, and whether it manages the people', () => {
		const contract: ContractArtifact = {
			...notesArtifact,
			members: { manage: 'people.manage', list: 'people.manage' },
			relationActions: ['notes.delete'],
			roles: {
				boss: { grants: ['people.manage', 'notes.read'], member: null },
				reader: { grants: ['notes.read'], member: null, via: { author: ['notes.delete'] } },
				writer: { grants: ['notes.read', 'notes.write'], member: null },
				lead: { grants: ['notes.write'], member: { scope: 'workspace', assignableBy: ['reader', 'lead'] } },
				helper: { grants: ['notes.share'], member: { scope: 'workspace', assignableBy: ['lead'] } },
			},
		}
		const gives = Object.fromEntries(accessMap(contract).roles.map(({ role, mayGive, managesPeople }) => [role, [mayGive, managesPeople]]))
		const [helper, lead] = [{ role: 'helper', scope: 'workspace', may: ['notes.share'] }, { role: 'lead', scope: 'workspace', may: ['notes.write'] }]
		expect(gives).toEqual({
			// Not `writer`, which does more than `boss`; an action held through a relation only does not count.
			boss: [
				[
					{ role: 'boss', scope: null, may: ['notes.read', 'people.manage'] },
					helper,
					lead,
					{ role: 'reader', scope: null, may: ['notes.delete through author', 'notes.read'] },
				],
				true,
			],
			reader: [[helper, lead], undefined],
			writer: [undefined, undefined],
			lead: [[helper, lead], undefined],
			helper: [undefined, undefined],
		})
	})

	test('a role that creates a place says what its creator gets and gives there, and one that gives that role says it too', () => {
		const inCreated = (role: string) => expect.objectContaining({ role, scope: 'workspace', created: true })
		const roleOf = (contract: ContractArtifact, key: string) => accessMap(contract).roles.find(({ role }) => role === key)
		expect(roleOf(notesArtifact, 'starter')).toMatchObject({ mayCreate: [inCreated('owner')], mayGive: [inCreated('editor'), inCreated('owner')] })
		// An owner who assigns no other owner: the creator holds the role without giving it.
		const owner = { grants: ['notes.admin'], member: { scope: 'workspace', assignableBy: [] } }
		const starter = roleOf({ ...notesArtifact, roles: { ...notesArtifact.roles, owner } }, 'starter')
		expect([starter?.mayGive, starter?.mayCreate]).toEqual([[inCreated('editor')], [inCreated('owner')]])
		const boss = { grants: ['people.manage', 'workspaces.create'], member: null }
		const people = { manage: 'people.manage', list: 'people.manage' }
		expect(roleOf({ ...notesArtifact, members: people, roles: { ...notesArtifact.roles, boss } }, 'boss')).toMatchObject({
			mayCreate: [inCreated('owner')],
			mayGive: [{ role: 'boss', scope: null }, inCreated('editor'), inCreated('owner'), { role: 'starter', scope: null }],
		})
		// Held in one place only it creates none, and an owner's own places are not ones they create.
		const inPlace = { ...notesArtifact.roles, editor: { grants: ['workspaces.create'], member: { scope: 'workspace', assignableBy: [] } } }
		expect(accessMap({ ...notesArtifact, roles: inPlace }).roles.find(({ role }) => role === 'editor')?.mayGive).toBeUndefined()
	})

	test('access held through the built-in administrator, a named policy or single actions says what it lets its holder give', () => {
		const giving = givingOf({ ...notesArtifact, members: { manage: 'notes.admin', list: 'notes.read' } })
		const held = (roleKey: string | null, permissions: string[], scopeType: string | null = null) => ({
			roleKey,
			permissions,
			scopeType,
			expiresAt: null,
		})
		const named = givesByGrants(giving, [
			held('admin', ['*'], 'app'),
			held('admin', ['*']),
			held('ops', ['notes.admin']),
			held(null, ['notes.admin', 'notes.read']),
			held(null, ['notes.read']),
			held('quiet', ['notes.admin'], 'workspace'),
		])
		expect(named.map((gives) => [gives.held, gives.managesPeople])).toEqual([
			['Actions notes.admin, notes.read', true],
			['Policy ops', true],
			['Role admin', true],
		])
		expect(named[2]?.mayGive?.map(({ role }) => role)).toEqual(['editor', 'owner', 'starter', 'support'])
		expect(named[2]?.mayCreate?.map(({ role }) => role)).toEqual(['owner'])
	})

	test('an action lists the endpoints that require it, where, and what it does in each table and to stored files', () => {
		const remove = accessMap(notesArtifact).actions.find((action) => action.action === 'notes.delete')
		expect(remove).toEqual({
			action: 'notes.delete',
			description: 'Delete notes',
			endpoints: [{ id: 'api.notes.remove', method: 'POST', path: '/api/notes.remove', access: 'on note', callers: ['human'] }],
			members: [],
			links: [],
			tables: [{ table: 'notes', lies: 'one row per note, inside its workspace', operations: ['delete'], also: [] }],
			files: [],
		})
		const write = accessMap(notesArtifact).actions.find((action) => action.action === 'notes.write')
		expect(write?.files).toEqual(['upload, delete the files of attachments (rows of notes)'])
	})

	test('a role row lists only what a person or a script calls; the endpoints any member reaches are listed once', () => {
		const map = accessMap(notesArtifact)
		const read = map.actions.find((action) => action.action === 'notes.read')
		const paths = read?.endpoints.map((endpoint) => endpoint.path) ?? []
		expect(paths).not.toContain('/s/api/note')
		expect(paths.some((path) => path.startsWith('/__fabrika/connect/'))).toBe(false)
		expect(map.memberEndpoints.map((endpoint) => endpoint.id)).toEqual(['spa', 'api.me'])
	})

	test('an action names the members it manages or lists, the links it issues and the columns it alone reads', () => {
		const { actions } = accessMap(notesArtifact)
		const of = (name: string) => actions.find((action) => action.action === name)
		expect(of('notes.admin')?.members).toEqual(['manage the members of each workspace'])
		expect(of('notes.read')?.members).toEqual(['list the members of each workspace'])
		expect(of('notes.share')?.links).toEqual(['issue share links of shared to a note, which grant notes.read'])
		expect(of('contacts.read')?.tables).toEqual([
			{ table: 'contact_messages', lies: 'the inbox of contact', operations: ['read', 'read email'], also: [] },
		])
		expect(of('workspaces.create')?.endpoints).toEqual([
			{ id: 'api.workspaces.create', method: 'POST', path: '/api/workspaces.create', access: 'creates workspace', callers: ['human'] },
		])
	})

	test('an action held only through a relation names the relation and the rows that confer it; an app-wide reach says so', () => {
		const contract: ContractArtifact = {
			...notesArtifact,
			relations: { author: { dimension: 'note' } },
			roles: { ...notesArtifact.roles, starter: { grants: ['workspaces.create'], member: null, via: { author: ['notes.delete'] } } },
			tables: {
				...notesArtifact.tables,
				notes: {
					...notes,
					confers: { author: { principal: 'author_id', node: 'id', expires: null, assign: { maxDays: 30, self: false } } },
					relationWhen: { author: { 'notes.delete': { archived: { eq: false } } } },
				},
				audit: {
					scope: { mode: 'app', reason: 'every export', key: 'id' },
					actions: { read: 'contacts.read', insert: null, update: null, delete: null, appRead: ['notes.admin'] },
					insert: [],
					update: [],
					version: null,
					createdBy: null,
					columns: { note: { write: 'notes.share' } },
				},
			},
		}
		const map = accessMap(contract)
		expect(map.roles.find((role) => role.role === 'starter')?.via).toEqual([{
			relation: 'author',
			dimension: 'note',
			actions: ['notes.delete'],
			conferredBy: ['a row of notes naming author_id at id; an insert delegates it for at most 30 days'],
		}])
		const of = (name: string) => map.actions.find((action) => action.action === name)
		expect(of('notes.admin')?.tables).toEqual([{ table: 'audit', lies: 'app-wide', operations: ['read every row'], also: [] }])
		expect(of('notes.share')?.tables).toEqual([{ table: 'audit', lies: 'app-wide', operations: ['write note'], also: [] }])
		expect(of('notes.delete')?.tables[0]?.also).toEqual(['through relation author, only a row its condition holds'])
	})

	test('a column read by a list is read by each listed action and by no other', () => {
		const people: TablePolicyArtifact = {
			scope: { mode: 'app', reason: 'every person', key: 'id' },
			actions: { read: ['notes.read', 'notes.admin', 'notes.share'], insert: null, update: null, delete: null },
			insert: [],
			update: [],
			version: null,
			createdBy: null,
			columns: { email: { read: ['notes.admin', 'notes.share'] } },
		}
		const map = accessMap({ ...notesArtifact, tables: { people } })
		const operations = (name: string) => map.actions.find((action) => action.action === name)?.tables[0]?.operations
		expect(operations('notes.admin')).toEqual(['read', 'read email'])
		expect(operations('notes.share')).toEqual(['read', 'read email'])
		expect(operations('notes.read')).toEqual(['read'])
	})

	test('a column written by a list is written by each listed action and by no other', () => {
		const orders: TablePolicyArtifact = {
			scope: { mode: 'app', reason: 'every order', key: 'id' },
			actions: { read: 'notes.read', insert: null, update: 'notes.write', delete: null },
			insert: [],
			update: ['note'],
			version: null,
			createdBy: null,
			columns: { settled: { write: ['notes.admin', 'notes.share', 'notes.write'] } },
		}
		const map = accessMap({ ...notesArtifact, tables: { orders } })
		const operations = (name: string) => map.actions.find((action) => action.action === name)?.tables[0]?.operations
		expect(operations('notes.admin')).toEqual(['write settled'])
		expect(operations('notes.share')).toEqual(['write settled'])
		expect(operations('notes.write')).toEqual(['update', 'write settled'])
		expect(operations('notes.read')).toEqual(['read'])
	})

	test('a path column, a reveal and a member reveal say where else a grant reaches the rows', () => {
		const deals: TablePolicyArtifact = {
			scope: { mode: 'dimension', dimension: 'note', key: 'id', container: { dimension: 'workspace', column: 'workspace_id' } },
			actions: { read: 'notes.read', insert: 'notes.write', update: 'notes.write', delete: null },
			insert: [],
			update: [],
			version: null,
			createdBy: null,
			columns: {},
			readThrough: { project: 'project_id' },
			writeThrough: { project: ['notes.write'] },
			memberReveals: { note: { to: 'workspace', actions: ['notes.share'] } },
		}
		const map = accessMap({ ...notesArtifact, tables: { deals } })
		const of = (name: string) => map.actions.find((action) => action.action === name)?.tables
		expect(of('notes.read')?.[0]?.also).toEqual(['a read over a project also reaches the rows its project_id names'])
		expect(of('notes.write')?.[0]?.also).toEqual([
			'held on a row by a grant at the project its project_id names, writes included; whoever inserts project_id must hold it there',
		])
		expect(of('notes.share')).toEqual([{
			table: 'deals',
			lies: 'one row per note, inside its workspace',
			operations: [],
			also: ['a row reveals its workspace to a holder of it at its note'],
		}])
	})

	test('an endpoint that needs two capabilities names the other one under each', () => {
		const both: EndpointRow = {
			id: 'api.notes.move',
			source: { kind: 'mount', name: 'api' },
			kind: 'mutation',
			method: 'POST',
			path: '/api/notes.move',
			callers: ['human', 'machine'],
			requirement: {
				kind: 'capabilities',
				capabilities: {
					note: { action: 'notes.write', access: { form: 'on', dimension: 'note', from: 'id' } },
					target: { action: 'notes.write', access: { form: 'in', dimension: 'workspace', from: 'to' } },
				},
			},
			admission: { contentTypes: ['application/json'], maxBytes: null },
			input: null,
			output: null,
		}
		const map = accessMap({ ...notesArtifact, endpoints: [both] })
		expect(map.actions.find((action) => action.action === 'notes.write')?.endpoints.map((endpoint) => endpoint.access)).toEqual([
			'on note, with also notes.write in workspace',
			'in workspace, with also notes.write on note',
		])
	})

	test('a snapshot without a contract maps nothing', () => {
		expect(snapshotAccessMap(EMPTY_SNAPSHOT)).toEqual({ roles: [], actions: [], memberEndpoints: [] })
	})
})
