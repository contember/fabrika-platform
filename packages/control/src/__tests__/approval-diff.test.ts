// The conservative access diff (ADR-0050 §3): each kind of change, its outcome and its plain-language line.

import type { LiveStreamArtifact, TablePolicyArtifact } from '@fabrika/auth-core'
import { ContractError, readContractSource } from '@fabrika/check/contract'
import { describe, expect, test } from 'bun:test'
import { probePaths } from '../approval/diff'
import { type AccessSnapshot, EMPTY_SNAPSHOT, type MigrationEntry } from '../approval/snapshot'
import { classifyAccess } from './helpers/access'
import { BASE, edited } from './helpers/contracts'

const NOTES_TABLE: TablePolicyArtifact = {
	scope: { mode: 'dimension', dimension: 'note', key: 'id', container: { dimension: 'workspace', column: 'workspace_id' } },
	actions: { read: 'notes.read', insert: 'notes.write', update: 'notes.write', delete: 'notes.delete' },
	insert: ['title'],
	update: ['title'],
	version: null,
	createdBy: null,
	columns: { secret: { read: 'notes.delete' } },
}

const WORKSPACES_TABLE: TablePolicyArtifact = {
	scope: { mode: 'dimension', dimension: 'workspace', key: 'id', container: null },
	actions: { read: 'notes.read', insert: null, update: null, delete: null },
	insert: [],
	update: [],
	version: null,
	createdBy: null,
	columns: {},
}

function snapshot(
	contract = BASE,
	tables: Readonly<Record<string, TablePolicyArtifact>> = { notes: NOTES_TABLE },
	migrations: MigrationEntry[] = [],
): AccessSnapshot {
	return {
		version: 1,
		contract: readContractSource(new Map([['fabrika.contract.ts', contract]]), tables),
		migrations,
		checker: '0.0.0',
	}
}

const lines = (baseline: AccessSnapshot, candidate: AccessSnapshot) => classifyAccess(baseline, candidate).changes.map((change) => change.line)

describe('classifyAccess', () => {
	test('the same access is unchanged, whatever the checker version', () => {
		expect(classifyAccess(snapshot(), { ...snapshot(), checker: '9.9.9' })).toEqual({ outcome: 'none', changes: [] })
	})

	test('a role that gains an action widens; one that loses it only removes', () => {
		const wider = snapshot(edited(`editor: { grants: ['notes.read', 'notes.write']`, `editor: { grants: ['notes.read', 'notes.write', 'notes.delete']`))
		expect(classifyAccess(snapshot(), wider)).toEqual({
			outcome: 'widening',
			changes: [{ effect: 'widens', line: 'Role `editor` gains `notes.delete`' }],
		})
		expect(classifyAccess(wider, snapshot()).outcome).toBe('no-widening')
	})

	test('a new endpoint widens and names its callers and requirement', () => {
		const candidate = snapshot(edited(
			'\t}),\n\thealth',
			`\t\texport: c.query({ input: z.strictObject({ id: z.uuid() }), output: Note, access: { action: 'notes.read', on: 'note', from: 'id' } }),\n\t}),\n\thealth`,
		))
		expect(lines(snapshot(), candidate)).toEqual(['New endpoint `api.export` (POST /api/export) for human callers with `notes.read` (on `note`)'])
	})

	test('a removed procedure passes when its path is denied: the SPA does not compete under the reserved /api prefix', () => {
		const candidate = snapshot(edited(
			`\t\tremove: c.mutation({ input: z.strictObject({ id: z.uuid() }), output: z.strictObject({ id: z.uuid() }), access: { action: 'notes.delete', on: 'note', from: 'id' } }),\n`,
			'',
		))
		expect(classifyAccess(snapshot(), candidate)).toEqual({
			outcome: 'no-widening',
			changes: [{ effect: 'narrows', line: 'Endpoint `api.remove` (POST /api/remove) is removed; its paths are denied' }],
		})
	})

	test('a removed endpoint that shadowed a broader one names who answers its path now: an anonymous check falling to the member SPA narrows', () => {
		const candidate = snapshot(edited("\thealth: c.health('/healthz'),\n", ''))
		expect(classifyAccess(snapshot(), candidate)).toEqual({
			outcome: 'no-widening',
			changes: [{
				effect: 'narrows',
				line: 'Mount `health` is removed: GET /healthz now reaches `app` for human callers who are members, where it was for anonymous health requests',
			}],
		})
	})

	test('an anonymous check falling to a public SPA admits the same callers, but a removed health mount still narrows', () => {
		const publicBase = edited('access: { member: true } }),', 'access: { public: true } }),')
		const candidate = snapshot(edited("\thealth: c.health('/healthz'),\n", '', publicBase))
		expect(classifyAccess(snapshot(publicBase), candidate)).toEqual({
			outcome: 'no-widening',
			changes: [{
				effect: 'narrows',
				line: 'Mount `health` is removed: GET /healthz now reaches `app` for anyone, without signing in, where it was for anonymous health requests',
			}],
		})
	})

	test('a caller added to an endpoint widens', () => {
		const candidate = snapshot(edited(`c.rpc('/api', { callers: ['human'] }`, `c.rpc('/api', { callers: ['human', 'machine'] }`))
		expect(lines(snapshot(), candidate)).toContain('Endpoint `api.get` gains caller `machine`')
		expect(classifyAccess(snapshot(), candidate).outcome).toBe('widening')
	})

	test('an output field added widens; one removed only removes', () => {
		const wider = snapshot(edited('title: z.string() })', 'title: z.string(), body: z.string() })'))
		expect(lines(snapshot(), wider)).toEqual(['Endpoint `api.get` output gains field `body`'])
		expect(classifyAccess(wider, snapshot()).outcome).toBe('no-widening')
	})

	test('a column that loses its read policy widens; a removed table only removes', () => {
		const { secret: _secret, ...columns } = NOTES_TABLE.columns
		const fallback = snapshot(BASE, { notes: { ...NOTES_TABLE, columns } })
		expect(classifyAccess(snapshot(), fallback)).toEqual({
			outcome: 'widening',
			changes: [{ effect: 'widens', line: 'Column `notes.secret` loses its read policy `notes.delete` and is read with `notes.read`' }],
		})
		expect(classifyAccess(snapshot(), snapshot(BASE, {}))).toEqual({
			outcome: 'no-widening',
			changes: [{ effect: 'narrows', line: 'Table policy `notes` is removed' }],
		})
	})

	test("each action a column's read list gains widens, and each it loses narrows", () => {
		const reading = (read: TablePolicyArtifact['actions']['read']) => snapshot(BASE, { notes: { ...NOTES_TABLE, columns: { secret: { read } } } })
		const listed = reading(['notes.delete', 'notes.write'])
		expect(classifyAccess(snapshot(), listed)).toEqual({
			outcome: 'widening',
			changes: [{ effect: 'widens', line: 'Column `notes.secret` is read with `notes.write`' }],
		})
		expect(classifyAccess(listed, snapshot())).toEqual({
			outcome: 'no-widening',
			changes: [{ effect: 'narrows', line: 'Column `notes.secret` is no longer read with `notes.write`' }],
		})
		expect(classifyAccess(snapshot(), reading('notes.delete'))).toEqual({ outcome: 'none', changes: [] })
		const { secret: _secret, ...columns } = NOTES_TABLE.columns
		expect(classifyAccess(snapshot(BASE, { notes: { ...NOTES_TABLE, columns } }), listed)).toEqual({
			outcome: 'no-widening',
			changes: [{ effect: 'narrows', line: 'Column `notes.secret` is read with `notes.delete` or `notes.write` instead of `notes.read`' }],
		})
	})

	test('a new column write action widens, and so does a column that moves under one; dropping one only removes', () => {
		const assigned = snapshot(BASE, { notes: { ...NOTES_TABLE, columns: { ...NOTES_TABLE.columns, owner: { write: 'notes.delete' } } } })
		expect(classifyAccess(snapshot(), assigned)).toEqual({
			outcome: 'widening',
			changes: [{ effect: 'widens', line: 'Column `notes.owner` is updated with its own write action `notes.delete`' }],
		})
		expect(classifyAccess(assigned, snapshot())).toEqual({
			outcome: 'no-widening',
			changes: [{ effect: 'narrows', line: 'Column `notes.owner` is no longer updated with its own write action `notes.delete`' }],
		})

		// `title` leaves the update action's list for an action of its own: one line narrows, the other widens.
		const moved = snapshot(BASE, { notes: { ...NOTES_TABLE, update: [], columns: { ...NOTES_TABLE.columns, title: { write: 'notes.delete' } } } })
		expect(classifyAccess(snapshot(), moved)).toEqual({
			outcome: 'widening',
			changes: [
				{ effect: 'narrows', line: 'Table `notes` no longer accepts updates of `title`' },
				{ effect: 'widens', line: 'Column `notes.title` is updated with its own write action `notes.delete`' },
			],
		})
		const rewritten = snapshot(BASE, { notes: { ...NOTES_TABLE, update: [], columns: { ...NOTES_TABLE.columns, title: { write: 'notes.write' } } } })
		expect(classifyAccess(moved, rewritten).outcome).toBe('widening')
		expect(lines(moved, rewritten)).toEqual(['Column `notes.title` write action changes from `"notes.delete"` to `"notes.write"`'])
		expect(classifyAccess(moved, snapshot()).outcome).toBe('widening')
	})

	test('a column written by a list: each action it gains widens, each it loses narrows', () => {
		const withWrite = (write: string | readonly string[]) =>
			snapshot(BASE, { notes: { ...NOTES_TABLE, columns: { ...NOTES_TABLE.columns, owner: { write } } } })
		expect(classifyAccess(snapshot(), withWrite(['notes.delete', 'notes.write']))).toEqual({
			outcome: 'widening',
			changes: [{ effect: 'widens', line: 'Column `notes.owner` is updated with its own write action `notes.delete` or `notes.write`' }],
		})
		expect(classifyAccess(withWrite('notes.delete'), withWrite(['notes.delete', 'notes.write']))).toEqual({
			outcome: 'widening',
			changes: [{ effect: 'widens', line: 'Column `notes.owner` is updated with its own write action `notes.write`' }],
		})
		expect(classifyAccess(withWrite(['notes.delete', 'notes.write']), withWrite('notes.delete'))).toEqual({
			outcome: 'no-widening',
			changes: [{ effect: 'narrows', line: 'Column `notes.owner` is no longer updated with its own write action `notes.write`' }],
		})
		expect(lines(withWrite(['notes.delete', 'notes.write']), withWrite(['notes.write', 'notes.delete']))).toEqual([])
	})

	test('a new or changed migration widens; a removed one only removes', () => {
		const one = { name: '20260101000000_init.sql', checksum: 'a'.repeat(64) }
		const two = { name: '20260102000000_more.sql', checksum: 'b'.repeat(64) }
		expect(lines(snapshot(BASE, undefined, [one]), snapshot(BASE, undefined, [one, two]))).toEqual(['New migration `20260102000000_more.sql`'])
		expect(lines(snapshot(BASE, undefined, [one]), snapshot(BASE, undefined, [{ ...one, checksum: 'c'.repeat(64) }]))).toEqual([
			'Migration `20260101000000_init.sql` changes',
		])
		expect(classifyAccess(snapshot(BASE, undefined, [one, two]), snapshot(BASE, undefined, [one])).outcome).toBe('no-widening')
	})

	test('the first contract is all additions against the empty snapshot', () => {
		const classification = classifyAccess(EMPTY_SNAPSHOT, snapshot())
		expect(classification.outcome).toBe('widening')
		expect(classification.changes.filter((change) => change.effect !== 'widens')).toEqual([{
			effect: 'narrows',
			line: 'Reserved prefix `/api` is added',
		}])
		expect(classification.changes.map((change) => change.line)).toContain('The application becomes the contract application `notes`')
		expect(classification.changes.map((change) => change.line)).toContain('New role `editor` with `notes.read`, `notes.write`')
	})

	test('a root dimension no table owns is an opaque root, shown when it is introduced and when it ends', () => {
		const opaque = 'Dimension `workspace` is an opaque root: an application-wide grant admits any value, unchecked'
		expect(classifyAccess(EMPTY_SNAPSHOT, snapshot()).changes).toContainEqual({ effect: 'widens', line: opaque })
		const owned = snapshot(BASE, { notes: NOTES_TABLE, workspaces: WORKSPACES_TABLE })
		expect(lines(EMPTY_SNAPSHOT, owned).filter((line) => line.includes('opaque root'))).toEqual([])
		expect(classifyAccess(snapshot(), owned).changes).toEqual([
			{ effect: 'narrows', line: 'Dimension `workspace` is no longer an opaque root: a value is read from its table' },
			{ effect: 'widens', line: 'New table policy `workspaces` read with `notes.read`' },
		])
		expect(lines(owned, snapshot())).toContain(opaque)
		expect(classifyAccess(snapshot(), snapshot()).outcome).toBe('none')
	})

	test('a view policy says it is a view, by its parent and column; a table that becomes a view is shown', () => {
		const summaries: TablePolicyArtifact = {
			scope: { mode: 'child', parent: 'notes', key: 'note_id', column: 'note_id', inherit: ['workspace_id'] },
			actions: { read: 'notes.read', insert: null, update: null, delete: null },
			insert: [],
			update: [],
			version: null,
			createdBy: null,
			columns: {},
			view: true,
		}
		const names: TablePolicyArtifact = { ...summaries, scope: { mode: 'reference', reason: 'lookup' } }
		const withViews = snapshot(BASE, { notes: NOTES_TABLE, note_summaries: summaries, workspace_names: names })
		expect(classifyAccess(snapshot(), withViews).changes).toEqual([
			{ effect: 'widens', line: 'New view policy `note_summaries`, read under `notes` by `note_id` with `notes.read`' },
			{ effect: 'widens', line: 'New view policy `workspace_names`, read by every site with `notes.read`' },
		])
		const { view: _view, ...table } = summaries
		expect(lines(snapshot(BASE, { notes: NOTES_TABLE, note_summaries: table }), withViews)).toContain('Table `note_summaries` becomes a view')
		expect(lines(withViews, snapshot(BASE, { notes: NOTES_TABLE, note_summaries: table, workspace_names: names }))).toEqual([
			'Table `note_summaries` is no longer a view',
		])
	})

	test('dropping the contract widens: the proxy would stop applying an endpoint table', () => {
		expect(classifyAccess(snapshot(), EMPTY_SNAPSHOT)).toEqual({
			outcome: 'widening',
			changes: [{ effect: 'widens', line: 'The contract is removed: the proxy no longer applies an endpoint table to this application' }],
		})
		expect(classifyAccess(EMPTY_SNAPSHOT, EMPTY_SNAPSHOT).outcome).toBe('none')
	})

	test('a display name or a locale, declared, changed or dropped, is a line the approver reads', () => {
		const named = snapshot(edited("app: 'notes',", "app: 'notes',\n\tlocale: 'cs',\n\tdisplayName: 'Poznámky',"))
		const renamed = snapshot(edited("app: 'notes',", "app: 'notes',\n\tlocale: 'cs',\n\tdisplayName: 'Notes',"))
		const pages = 'sign-in, password and invitation pages and e-mails'
		expect(classifyAccess(snapshot(), named)).toEqual({
			outcome: 'widening',
			changes: [
				{ effect: 'widens', line: `IAM names the application \`"Poznámky"\` on its ${pages}` },
				{ effect: 'widens', line: `IAM speaks \`cs\` on the application's ${pages}` },
			],
		})
		expect(lines(named, renamed)).toEqual([`IAM names the application \`"Notes"\` on its ${pages}`])
		expect(lines(named, snapshot())).toEqual([
			`IAM no longer names the application on its ${pages}`,
			`IAM speaks \`its default language\` on the application's ${pages}`,
		])
		expect(lines(EMPTY_SNAPSHOT, snapshot()).some((line) => line.startsWith('IAM '))).toBe(false)
	})

	test("a dimension's directory: 'labels' widens for closer review; removing it narrows", () => {
		const members = "workspace: { creator: 'owner', members: { manage: 'notes.delete', list: 'notes.read' } }"
		const listed = snapshot(edited("workspace: { creator: 'owner' }", members))
		const labelled = snapshot(edited("workspace: { creator: 'owner' }", members.replace(' } }', " }, directory: 'labels' }")))
		const line =
			"Holders of the members.list action of `workspace` see each member's label, and every endpoint on, in or below `workspace` reads the label of a member it looks up; a label spells a user's email address"
		expect(classifyAccess(listed, labelled)).toEqual({ outcome: 'widening', changes: [{ effect: 'widens', line, review: 'closer' }] })
		expect(classifyAccess(labelled, listed)).toEqual({
			outcome: 'no-widening',
			changes: [{
				effect: 'narrows',
				line: 'Holders of the members.list action of `workspace` and the endpoints below `workspace` no longer see member labels',
			}],
		})
		expect(classifyAccess(EMPTY_SNAPSHOT, labelled).changes).toContainEqual({ effect: 'widens', line, review: 'closer' })
	})

	test("a dimension's listed values change no access: one neutral line naming them, and one when the list goes", () => {
		const plain = snapshot()
		const listed = snapshot(
			edited("workspace: { creator: 'owner' }", "workspace: { creator: 'owner', values: [{ value: 'acme', label: 'Acme' }, { value: 'globex' }] }"),
		)
		const offered = 'The console offers these values of `workspace` when an administrator grants there: `acme`, `globex`'
		expect(classifyAccess(plain, listed)).toEqual({ outcome: 'no-widening', changes: [{ effect: 'neutral', line: offered }] })
		expect(classifyAccess(listed, plain)).toEqual({
			outcome: 'no-widening',
			changes: [{ effect: 'neutral', line: 'The console takes any value of `workspace` as free text again' }],
		})
		expect(classifyAccess(listed, listed).changes).toEqual([])
	})

	test("the application's own people widen for closer review, and so do their labels; removing them narrows", () => {
		const people = snapshot(edited("app: 'notes',", "app: 'notes',\n\tmembers: { manage: 'notes.delete', list: 'notes.read' },"))
		const labelled = snapshot(
			edited("app: 'notes',", "app: 'notes',\n\tmembers: { manage: 'notes.delete', list: 'notes.read' },\n\tdirectory: 'labels',"),
		)
		const declared =
			"Holders of `notes.delete` grant and revoke the application's global roles in IAM's console, and holders of `notes.read` list everyone holding one of its roles"
		expect(classifyAccess(snapshot(), people)).toEqual({ outcome: 'widening', changes: [{ effect: 'widens', line: declared, review: 'closer' }] })
		expect(classifyAccess(people, labelled)).toEqual({
			outcome: 'widening',
			changes: [{
				effect: 'widens',
				line: "Holders of the application's members.list action see each person's label, which spells a user's email address",
				review: 'closer',
			}],
		})
		expect(classifyAccess(people, snapshot()).outcome).toBe('no-widening')
	})

	test('a terminal identification page widens for closer review; removing it narrows (ADR-0067)', () => {
		const withPage = edited(
			"app: c.spa('/', { dir: 'dist/app', access: { member: true } }),",
			"app: c.spa('/', { dir: 'dist/app', access: { member: true } }),\n\tidentify: c.spa('/identify', { dir: 'dist/identify', access: { public: true } }),",
		)
		const kiosk = snapshot(withPage)
		const terminal = snapshot(edited("app: 'notes',", "app: 'notes',\n\tterminal: { identify: '/identify' },", withPage))
		expect(terminal.contract?.terminal).toEqual({ identify: '/identify' })
		expect(classifyAccess(kiosk, terminal)).toEqual({
			outcome: 'widening',
			changes: [{
				effect: 'widens',
				line: "The application identifies people at enrolled terminals on `/identify` and asserts who signs in there, within each terminal's ceiling",
				review: 'closer',
			}],
		})
		expect(lines(terminal, kiosk)).toEqual(['The application no longer identifies people at enrolled terminals'])
		expect(classifyAccess(terminal, kiosk).outcome).toBe('no-widening')
	})

	const realtime = edited("app: 'notes',", "app: 'notes',\n\trealtime: true,")
	const told = (person: string | null = null, more: readonly LiveStreamArtifact[] = []): Readonly<Record<string, TablePolicyArtifact>> => ({
		notes: {
			...NOTES_TABLE,
			live: {
				key: 'id',
				nodes: [],
				person,
				version: null,
				streams: [{ name: 'notes', when: null, columns: ['id'], kind: 'rows', readers: null }, ...more],
			},
		},
	})

	test('a live connection widens with its own line beside its two rows, and dropping it narrows (ADR-0105)', () => {
		const live = snapshot(realtime, told())
		expect(live.contract?.realtime).toBe(true)
		expect(classifyAccess(snapshot(), live)).toEqual({
			outcome: 'widening',
			changes: [
				{
					effect: 'widens',
					line: "A signed-in person's open page holds a live connection (`/__fabrika/live`) and hears when something it shows changed, never what",
				},
				{
					effect: 'neutral',
					line:
						'The deploy puts triggers in the database that write down which tables changed. A Postgres application goes back to framework release 0.9.0-dev.114 or older only after a deploy without `realtime`, which takes them away',
				},
				{ effect: 'widens', line: 'New endpoint `__fabrika.live.renew` (POST /__fabrika/live/renew) for human callers who are members' },
				{ effect: 'widens', line: 'New endpoint `__fabrika.live.socket` (GET /__fabrika/live/socket) for human callers who are members' },
				{ effect: 'narrows', line: 'Reserved prefix `/__fabrika/live` is added' },
			],
		})
		expect(classifyAccess(live, snapshot()).changes).toContainEqual({
			effect: 'narrows',
			line: "People's open pages no longer hold a live connection",
		})
	})

	test('a room and who sees who is online are said with what they take, beside the row a page joins at (ADR-0112)', () => {
		const live = snapshot(realtime, told())
		if (live.contract === null) throw new Error('the live contract is read')
		const { contract } = live
		const present = (present: Pick<typeof contract, 'rooms' | 'online'>): AccessSnapshot => ({ ...live, contract: { ...contract, ...present } })
		const state = { type: 'object', fields: { typing: { type: 'boolean' } } } as const
		const note = { on: 'note', action: 'notes.read', state, expires: { typing: 5 } } as const
		const said = (from: AccessSnapshot, to: AccessSnapshot) => classifyAccess(from, to).changes.map(({ effect, line }) => [effect, line])
		const active = ['widens', 'Room `note` shows a person from outside whoever is active there right now, by their id']

		expect(said(live, present({ rooms: { note } }))).toEqual([
			['widens', 'Whoever holds `notes.read` on a `note` sees who else has it open (room `note`), and of each `typing`'],
		])
		expect(said(live, present({ rooms: { note: { ...note, showToExternal: 'active' } } }))).toContainEqual(active)
		expect(said(present({ rooms: { note } }), present({ rooms: { note: { ...note, showToExternal: 'active' } } }))).toEqual([active])
		expect(said(present({ rooms: { note: { ...note, showToExternal: 'active' } } }), present({ rooms: { note } }))).toEqual([
			['narrows', 'Room `note` no longer shows anybody to a person from outside'],
		])
		const wider = { type: 'object', fields: { typing: { type: 'boolean' }, line: { type: 'optional', inner: { type: 'boolean' } } } } as const
		expect(said(present({ rooms: { note } }), present({ rooms: { note: { ...note, state: wider } } }))).toEqual([
			['widens', 'In room `note` people say `line`, `typing` of themselves'],
		])
		expect(said(present({ rooms: { note } }), present({ rooms: { note: { ...note, action: 'notes.write' } } }))).toEqual([
			['widens', 'Whoever holds `notes.write` on a `note` sees who else has it open (room `note`), and of each `typing`'],
		])
		expect(said(present({ rooms: { note } }), present({ rooms: { note: { ...note, expires: { typing: 9 } } } }))).toEqual([
			['neutral', 'In room `note` `typing` turns off after 9 s'],
		])
		expect(said(present({ rooms: { note } }), live)).toEqual([['narrows', 'Room `note` is removed: nobody sees who else is there']])
		expect(said(live, present({ online: { action: 'notes.read' } }))).toEqual([
			['widens', "Whoever of the organisation's own people holds `notes.read` in the whole application sees who of them has it open"],
		])
		expect(said(present({ online: { action: 'notes.read' } }), live)).toEqual([['narrows', 'Nobody sees any more who has the application open']])
		// The row of a contract as it is built.
		const built = edited("health: c.health('/healthz'),", "health: c.health('/healthz'),\n\tonline: { action: 'notes.read' },", realtime)
		expect(said(live, snapshot(built, told()))).toContainEqual([
			'widens',
			'New endpoint `__fabrika.live.join` (POST /__fabrika/live/join) for human callers who are members',
		])
	})

	test('who hears of a table is said where it is not everybody who reads it, and a step to more people widens (ADR-0106)', () => {
		const said = (from: AccessSnapshot, to: AccessSnapshot) => classifyAccess(from, to).changes.filter((change) => change.line.includes('`notes`'))
		const [silent, everybody, author, editor] = [{ notes: NOTES_TABLE }, told(), told('author'), told('editor')].map((tables) =>
			snapshot(realtime, tables)
		)
		if (silent === undefined || everybody === undefined || author === undefined || editor === undefined) throw new Error('four snapshots')
		const alone = (column: string) => `A change of a row of \`notes\` with \`${column}\` filled is told to that person alone`

		expect(said(snapshot(), silent)).toEqual([{ effect: 'neutral', line: 'No open page hears that `notes` changed' }])
		expect(said(snapshot(), author)).toEqual([{ effect: 'neutral', line: alone('author') }])
		expect(said(everybody, silent)).toEqual([{ effect: 'narrows', line: 'No open page hears that `notes` changed' }])
		expect(said(everybody, author)).toEqual([{ effect: 'narrows', line: alone('author') }])
		expect(said(author, editor)).toEqual([{ effect: 'widens', line: alone('editor') }])
		expect(said(author, everybody)).toEqual([
			{
				effect: 'widens',
				line: 'A change of a row of `notes` with `author` filled is told to everybody who may read the row, not to that person alone',
			},
		])
		expect(said(silent, everybody)).toEqual([{ effect: 'widens', line: 'An open page hears that a row of `notes` it may read changed' }])
		expect([said(silent, silent), said(author, author), said(author, snapshot())]).toEqual([[], [], []])
	})

	test('a table that only says who lost access is one nobody hears of, and no longer saying it widens (ADR-0106)', () => {
		const access = [{ person: 'who', through: null, when: null, columns: ['workspace_id'], expires: null }]
		const { notes } = told()
		if (notes?.live === undefined) throw new Error('notes is told')
		const giving = (streams: readonly LiveStreamArtifact[], gives = access) =>
			snapshot(realtime, {
				notes: { ...notes, live: { key: 'id', nodes: [], person: null, version: null, streams, ...(gives.length === 0 ? {} : { access: gives }) } },
			})
		const said = (from: AccessSnapshot, to: AccessSnapshot) => classifyAccess(from, to).changes.filter((change) => change.line.includes('`notes`'))
		const [quiet, loud, silent] = [giving([]), giving(notes.live.streams), snapshot(realtime, { notes: NOTES_TABLE })]
		const kept = {
			effect: 'widens' as const,
			line: 'Whoever loses access by a row of `notes` hears of changes on an open page until what it read expires',
		}

		expect(said(snapshot(), quiet)).toEqual([{ effect: 'neutral', line: 'No open page hears that `notes` changed' }])
		expect([said(silent, quiet), said(quiet, silent)]).toEqual([[], [kept]])
		expect(said(loud, quiet)).toEqual([{ effect: 'narrows', line: 'No open page hears that `notes` changed' }])
		expect(said(quiet, loud)).toEqual([{ effect: 'widens', line: 'An open page hears that a row of `notes` it may read changed' }])
		expect([said(snapshot(realtime, told()), loud), said(loud, giving(notes.live.streams, []))]).toEqual([[], [kept]])
	})

	test('a loss of access that a row still tells in part widens by the part it no longer tells (ADR-0106)', () => {
		const { notes } = told()
		if (notes?.live === undefined) throw new Error('notes is told')
		const { live } = notes
		interface Rule {
			readonly columns?: readonly string[]
			readonly state?: string
			readonly person?: string
		}
		const related = edited("app: 'notes',", "app: 'notes',\n\trealtime: true,\n\trelations: { works: { dimension: 'workspace' } },")
		const giving = (rules: readonly Rule[], confers?: TablePolicyArtifact['confers']) =>
			snapshot(confers === undefined ? realtime : related, {
				notes: {
					...notes,
					...(confers === undefined ? {} : { confers }),
					live: rules.length === 0 ? live : {
						...live,
						access: rules.map(({ columns = [], state, person = 'who' }) => ({
							person,
							through: null,
							when: state === undefined ? null : { state: { eq: state } },
							columns,
							expires: null,
						})),
					},
				},
			})
		const lost = (from: AccessSnapshot, to: AccessSnapshot) =>
			classifyAccess(from, to).changes.filter(({ line }) => line.startsWith('Whoever loses')).map(({ effect, line }) => [effect, line])
		const line = (by: string) => ['widens', `Whoever loses access by ${by} hears of changes on an open page until what it read expires`]
		const both = giving([{ columns: ['role', 'scope'], state: 'active' }])

		expect(lost(both, giving([{ columns: ['role'], state: 'active' }]))).toEqual([line('a change of `scope` in a row of `notes`')])
		expect(lost(both, giving([{ columns: ['role', 'scope'], state: 'here' }]))).toEqual([
			line('a row of `notes` that stops to have `{"state":{"eq":"active"}}`'),
		])
		expect(lost(both, giving([{ columns: ['role', 'scope'], state: 'active', person: 'other' }]))).toHaveLength(1)
		expect(lost(giving([{}, { person: 'other' }]), giving([{ person: 'other' }]))).toEqual([line('a row of `notes`')])
		// More of it is no loss, however many rules say it.
		expect(lost(both, giving([{ columns: ['role', 'scope', 'until'], state: 'active' }]))).toEqual([])
		expect(lost(both, giving([{ columns: ['role'], state: 'active' }, { columns: ['scope'], state: 'active' }]))).toEqual([])
		// What a relation says of its row changes with the relation, which has its own line.
		const works = { works: { principal: 'who', node: 'workspace_id', expires: null, assign: null } }
		expect(lost(giving([{ columns: ['workspace_id'] }], works), giving([]))).toEqual([])
		expect(lost(giving([{ columns: ['workspace_id'] }, { columns: ['role'] }], works), giving([{ columns: ['workspace_id'] }], works))).toEqual([
			line('a change of `role` in a row of `notes`'),
		])
	})

	test('what is told to people who may not read the table widens as it grows, and a view each write asks is said (ADR-0106)', () => {
		const shows = (columns: readonly string[], state = 'out') =>
			snapshot(realtime, told(null, [{ name: 'notes.published', when: { state: { eq: state } }, columns, kind: 'published', readers: null }]))
		const said = (from: AccessSnapshot, to: AccessSnapshot) => classifyAccess(from, to).changes.filter((change) => change.line.includes('`notes`'))
		const line = (columns: string, state = 'out') =>
			`An open page hears that ${columns} of a row with \`{"state":{"eq":"${state}"}}\` of \`notes\` changed, also where its reader may not read the table`
		const none = snapshot(realtime, told())

		expect(said(none, shows(['title']))).toEqual([{ effect: 'widens', line: line('`title`') }])
		expect(said(shows(['title']), shows(['body', 'title']))).toEqual([{ effect: 'widens', line: line('`body`, `title`') }])
		expect(said(shows(['body', 'title']), shows(['title']))).toEqual([{ effect: 'narrows', line: line('`title`') }])
		expect(said(shows(['title']), shows(['title'], 'draft'))).toEqual([{ effect: 'widens', line: line('`title`', 'draft') }])
		expect(said(shows(['title']), none)).toEqual([
			{ effect: 'narrows', line: 'An open page whose reader may not read `notes` no longer hears that what the application shows of it changed' },
		])
		expect(said(shows(['title']), shows(['title']))).toEqual([])

		const readers = { view: 'note_readers', row: 'note', principal: 'who' }
		const asks = (...views: readonly (typeof readers & { readonly of?: string })[]) =>
			snapshot(
				realtime,
				told(
					null,
					views.map(({ of, ...readers }, index) => ({
						name: `notes%reads${index}`,
						when: of === undefined ? null : { state: { eq: of } },
						columns: ['id'],
						kind: 'rows',
						readers,
					})),
				),
			)
		const asking = asks(readers)
		expect(said(none, asking)).toEqual([
			{
				effect: 'widens',
				line:
					'An open page of whoever view `note_readers` lists in `who` for `note` hears at once that a row of `notes` changed; the view is asked after each write',
			},
		])
		// The people of another column of the same view are others.
		expect(said(asking, asks(readers, { ...readers, principal: 'editor' }))).toEqual([
			{
				effect: 'widens',
				line:
					'An open page of whoever view `note_readers` lists in `editor` for `note` hears at once that a row of `notes` changed; the view is asked after each write',
			},
		])
		// So is the news of rows that another relation over the same view does not show.
		const some = asks({ ...readers, of: 'out' })
		const rows = 'a row with `{"state":{"eq":"out"}}` of `notes`'
		expect(said(some, asks({ ...readers, of: 'out' }, readers))).toEqual(said(none, asking))
		expect(said(some, asking).map(({ effect }) => effect).sort()).toEqual(['narrows', 'widens'])
		expect(said(none, some)).toEqual([{
			effect: 'widens',
			line:
				`An open page of whoever view \`note_readers\` lists in \`who\` for \`note\` hears at once that ${rows} changed; the view is asked after each write`,
		}])
		expect(said(asking, none)).toEqual([{
			effect: 'narrows',
			line: 'An open page of whoever view `note_readers` lists in `who` for `note` asks by the clock whether a row of `notes` changed',
		}])
	})

	test('the member directory an endpoint reads is recorded: an approval before it was recorded widens, labels for closer review', () => {
		const members = "workspace: { creator: 'owner', members: { manage: 'notes.delete', list: 'notes.read' } }"
		const listed = snapshot(edited("workspace: { creator: 'owner' }", members))
		const labelled = snapshot(edited("workspace: { creator: 'owner' }", members.replace(' } }', " }, directory: 'labels' }")))
		/** The same contract as a framework compiled it before it recorded any directory reach. */
		const unrecorded = (current: AccessSnapshot): AccessSnapshot => {
			if (current.contract === null) throw new Error('the snapshot has a contract')
			const { directories, ...contract } = current.contract
			expect(directories).toEqual({ 'api.get': { dimension: 'workspace', lists: true }, 'api.remove': { dimension: 'workspace', lists: false } })
			return { ...current, contract }
		}
		expect(classifyAccess(unrecorded(listed), listed)).toEqual({
			outcome: 'widening',
			changes: [{ effect: 'widens', line: 'Endpoint `api.get` can list the members of `workspace`' }, {
				effect: 'widens',
				line: 'Endpoint `api.remove` can look up one member of `workspace`',
			}],
		})
		expect(classifyAccess(unrecorded(labelled), labelled).changes).toEqual([
			{
				effect: 'widens',
				line: "Endpoint `api.get` can list the members of `workspace`, with their labels, which spell users' email addresses",
				review: 'closer',
			},
			{
				effect: 'widens',
				line: "Endpoint `api.remove` can look up one member of `workspace`, with their labels, which spell users' email addresses",
				review: 'closer',
			},
		])
		expect(classifyAccess(listed, listed).outcome).toBe('none')
		expect(lines(listed, snapshot())).toContain('Endpoint `api.remove` no longer reads the members of `workspace`')
	})

	test('a role that admits external principals widens; losing it removes; a new external role names it', () => {
		const role = `editor: { grants: ['notes.read', 'notes.write'], member: { scope: 'workspace', assignableBy: ['owner'] } }`
		const external = snapshot(edited(role, role.replace(' } }', ' }, external: true }')))
		const line = 'Role `editor` may be held by external principals, people from outside the organization'
		expect(classifyAccess(snapshot(), external)).toEqual({ outcome: 'widening', changes: [{ effect: 'widens', line }] })
		expect(classifyAccess(external, snapshot())).toEqual({
			outcome: 'no-widening',
			changes: [{ effect: 'narrows', line: 'Role `editor` may no longer be held by external principals' }],
		})
		expect(classifyAccess(EMPTY_SNAPSHOT, external).changes).toContainEqual({ effect: 'widens', line })
	})

	test('a membership role that loses its scope widens: it could then be granted globally', () => {
		const candidate = snapshot(
			edited(
				`editor: { grants: ['notes.read', 'notes.write'], member: { scope: 'workspace', assignableBy: ['owner'] } }`,
				`editor: { grants: ['notes.read', 'notes.write'] }`,
			),
		)
		expect(classifyAccess(snapshot(), candidate).outcome).toBe('widening')
	})
})

/** `BASE` whose `api.remove` mutation accepts `fields` beside its `id`. */
const removeInput = (fields: string) =>
	snapshot(
		edited('remove: c.mutation({ input: z.strictObject({ id: z.uuid() })', `remove: c.mutation({ input: z.strictObject({ id: z.uuid(), ${fields} })`),
	)

/** The classification of `api.remove`'s extra input `before` changing to `after`, in both directions. */
function inputChange(before: string, after: string) {
	return { forward: classifyAccess(removeInput(before), removeInput(after)), backward: classifyAccess(removeInput(after), removeInput(before)) }
}

describe('classifyAccess compares input domains', () => {
	test('a literal widened to an enum widens and names the value; narrowing it back only removes', () => {
		const { forward, backward } = inputChange(`stage: z.literal('lead')`, `stage: z.enum(['lead', 'won'])`)
		expect(forward).toEqual({ outcome: 'widening', changes: [{ effect: 'widens', line: 'Endpoint `api.remove` input `stage` admits `won`' }] })
		expect(backward).toEqual({
			outcome: 'no-widening',
			changes: [{ effect: 'narrows', line: 'Endpoint `api.remove` input `stage` no longer admits `won`' }],
		})
	})

	test('an enum that gains a value widens', () => {
		const { forward, backward } = inputChange(`stage: z.enum(['lead', 'won'])`, `stage: z.enum(['lead', 'won', 'lost'])`)
		expect(forward.changes).toEqual([{ effect: 'widens', line: 'Endpoint `api.remove` input `stage` admits `lost`' }])
		expect(backward.outcome).toBe('no-widening')
	})

	test('an enum that trades one value for another widens', () => {
		expect(inputChange(`stage: z.enum(['lead', 'won'])`, `stage: z.enum(['lead', 'lost'])`).forward).toEqual({
			outcome: 'widening',
			changes: [
				{ effect: 'widens', line: 'Endpoint `api.remove` input `stage` admits `lost`' },
				{ effect: 'narrows', line: 'Endpoint `api.remove` input `stage` no longer admits `won`' },
			],
		})
	})

	test('a removed or raised maximum length widens; a lowered one only removes', () => {
		expect(inputChange('title: z.string().max(200)', 'title: z.string()').forward).toEqual({
			outcome: 'widening',
			changes: [{ effect: 'widens', line: 'Endpoint `api.remove` input `title` maximum length changes from 200 to none' }],
		})
		const { forward, backward } = inputChange('title: z.string().max(200)', 'title: z.string().max(300)')
		expect(forward.outcome).toBe('widening')
		expect(backward).toEqual({
			outcome: 'no-widening',
			changes: [{ effect: 'narrows', line: 'Endpoint `api.remove` input `title` maximum length changes from 300 to 200' }],
		})
	})

	test('a removed or lowered minimum widens; a raised one only removes', () => {
		expect(inputChange('title: z.string().min(3)', 'title: z.string().min(1)').forward.changes).toEqual([
			{ effect: 'widens', line: 'Endpoint `api.remove` input `title` minimum length changes from 3 to 1' },
		])
		const { forward, backward } = inputChange('count: z.number().min(0).max(10)', 'count: z.number().max(10)')
		expect(forward.changes).toEqual([{ effect: 'widens', line: 'Endpoint `api.remove` input `count` minimum changes from 0 to none' }])
		expect(backward.outcome).toBe('no-widening')
		expect(inputChange('count: z.number().min(0)', 'count: z.number().gt(0)').forward.outcome).toBe('no-widening')
		expect(inputChange('count: z.number().int()', 'count: z.number()').forward.outcome).toBe('widening')
	})

	test('a removed pattern widens; an added one only removes', () => {
		const { forward, backward } = inputChange('code: z.string().regex(/^[a-z]+$/)', 'code: z.string()')
		expect(forward.outcome).toBe('widening')
		expect(backward.outcome).toBe('no-widening')
	})

	test('a field that becomes optional or nullable widens; the reverse only removes', () => {
		const optional = inputChange('title: z.string()', 'title: z.string().optional()')
		expect(optional.forward.changes).toEqual([{ effect: 'widens', line: 'Endpoint `api.remove` input `title` becomes optional' }])
		expect(optional.backward.changes).toEqual([{ effect: 'narrows', line: 'Endpoint `api.remove` input `title` becomes required' }])
		const nullable = inputChange('title: z.string()', 'title: z.string().nullable()')
		expect(nullable.forward.changes).toEqual([{ effect: 'widens', line: 'Endpoint `api.remove` input `title` admits null' }])
		expect(nullable.backward.outcome).toBe('no-widening')
	})

	test('a new accepted field widens, optional or not; a removed optional field only removes', () => {
		const { forward, backward } = inputChange('title: z.string()', 'title: z.string(), body: z.string().optional()')
		expect(forward).toEqual({ outcome: 'widening', changes: [{ effect: 'widens', line: 'Endpoint `api.remove` input gains field `body`' }] })
		expect(backward).toEqual({ outcome: 'no-widening', changes: [{ effect: 'narrows', line: 'Endpoint `api.remove` input loses field `body`' }] })
		expect(inputChange('title: z.string()', 'title: z.string(), body: z.string()').forward.outcome).toBe('widening')
	})

	test('a removed required field widens: an input without it is admitted that was refused before', () => {
		expect(inputChange('title: z.string(), body: z.string()', 'title: z.string()').forward).toEqual({
			outcome: 'widening',
			changes: [{ effect: 'widens', line: 'Endpoint `api.remove` input loses required field `body`' }],
		})
	})

	test('a changed type widens', () => {
		expect(inputChange('count: z.number()', 'count: z.string()').forward.outcome).toBe('widening')
		expect(inputChange(`stage: z.enum(['lead', 'won'])`, 'stage: z.string()').forward.outcome).toBe('widening')
	})

	test('a nested field is named through arrays and nullable objects', () => {
		const items = inputChange(
			`items: z.array(z.strictObject({ stage: z.literal('lead') })).max(10)`,
			`items: z.array(z.strictObject({ stage: z.enum(['lead', 'won']) })).max(10)`,
		)
		expect(items.forward.changes).toEqual([{ effect: 'widens', line: 'Endpoint `api.remove` input `items[].stage` admits `won`' }])
		const deal = inputChange(
			`deal: z.strictObject({ stage: z.literal('lead') }).nullable()`,
			`deal: z.strictObject({ stage: z.literal('lead'), note: z.string().optional() }).nullable()`,
		)
		expect(deal.forward.changes).toEqual([{ effect: 'widens', line: 'Endpoint `api.remove` input `deal` gains field `note`' }])
		expect(inputChange('tags: z.array(z.string()).max(5)', 'tags: z.array(z.string())').forward.changes).toEqual([
			{ effect: 'widens', line: 'Endpoint `api.remove` input `tags` maximum items changes from 5 to none' },
		])
	})

	test('a discriminated union whose discriminator hides a default is refused: as a plain union it would admit `{}`', () => {
		const options = `[z.strictObject({ kind: z.literal('a').default('a').nullable() }), z.strictObject({ kind: z.literal('b') })]`
		expect(() => removeInput(`item: z.discriminatedUnion('kind', ${options})`)).toThrow(ContractError)
		expect(removeInput(`item: z.union(${options})`).contract).not.toBeNull()
	})

	test('an unchanged input is unchanged', () => {
		expect(inputChange(`stage: z.enum(['lead', 'won'])`, `stage: z.enum(['won', 'lead'])`).forward).toEqual({ outcome: 'none', changes: [] })
	})
})

describe('classifyAccess compares output shapes', () => {
	const notes = (note: string) =>
		snapshot(
			edited(
				'const Note = z.strictObject({ id: z.uuid(), title: z.string() })',
				`const Note = ${note}`,
				edited('output: Note', 'output: z.strictObject({ notes: z.array(Note), pinned: z.nullable(Note) })'),
			),
		)

	test('an output field gained inside an array or a nullable object widens and is named', () => {
		const wider = notes('z.strictObject({ id: z.uuid(), title: z.string(), body: z.string() })')
		const before = notes('z.strictObject({ id: z.uuid(), title: z.string() })')
		expect(lines(before, wider)).toEqual([
			'Endpoint `api.get` output `notes[]` gains field `body`',
			'Endpoint `api.get` output `pinned` gains field `body`',
		])
		expect(classifyAccess(wider, before).outcome).toBe('no-widening')
	})

	test('any change of an output union widens: projection takes the first branch that accepts the result', () => {
		const output = (branches: string) => snapshot(edited('output: Note', `output: z.union([${branches}])`))
		const plain = 'z.strictObject({ title: z.string() })'
		const secret = 'z.strictObject({ title: z.string(), secret: z.string() })'
		const reordered = classifyAccess(output(`${plain}, ${secret}`), output(`${secret}, ${plain}`))
		expect(reordered.outcome).toBe('widening')
		expect(reordered.changes).toEqual([{ effect: 'widens', line: 'Endpoint `api.get` output tries its options in another order' }])
		expect(classifyAccess(output(`${plain}, ${secret}`), output(secret)).outcome).toBe('widening')
		expect(classifyAccess(output(`${plain}, ${secret}`), output(plain)).outcome).toBe('widening')
	})

	test('a change inside a union names each differing path: the option by its literals, else by its position', () => {
		const output = (branches: string) => snapshot(edited('output: Note', `output: z.union([${branches}])`))
		const done = `z.strictObject({ kind: z.literal('done'), note: z.strictObject({ id: z.uuid() }) })`
		const wider = `z.strictObject({ kind: z.literal('done'), note: z.strictObject({ id: z.string(), body: z.string() }) })`
		const failed = `z.strictObject({ kind: z.literal('failed'), reason: z.string() })`
		expect(lines(output(`${done}, ${failed}`), output(`${wider}, z.string()`))).toEqual([
			'Endpoint `api.get` output `(kind: "done").note` gains field `body`',
			'Endpoint `api.get` output `(kind: "done").note.id` format changes from `uuid` to `null`',
			'Endpoint `api.get` output loses option `(kind: "failed")` `{ kind: "failed", reason: string }` (any change inside a union counts as widening)',
			'Endpoint `api.get` output gains option `(option 2)` `string`',
		])
		expect(lines(output(done), output(`${failed}, ${done}`))).toEqual([
			'Endpoint `api.get` output gains option `(kind: "failed")` `{ kind: "failed", reason: string }`',
		])
	})

	test('an option whose literals change is still compared field by field, and options that share literals keep their position', () => {
		const output = (branches: string) => snapshot(edited('output: Note', `output: z.union([${branches}])`))
		const before = `z.strictObject({ kind: z.literal('a'), note: z.strictObject({ id: z.uuid() }) })`
		const after = `z.strictObject({ kind: z.enum(['a', 'b']), v: z.literal(2), note: z.strictObject({ id: z.uuid(), secret: z.string() }) })`
		expect(lines(output(`${before}, z.string()`), output(`${after}, z.string()`))).toEqual([
			'Endpoint `api.get` output `(kind: "a").kind` admits `b`',
			'Endpoint `api.get` output `(kind: "a").note` gains field `secret`',
			'Endpoint `api.get` output `(kind: "a")` gains field `v`',
		])
		const twin = (field: string) => `z.strictObject({ ok: z.literal(true), ${field} })`
		expect(
			lines(output(`${twin('a: z.string()')}, ${twin('b: z.string()')}`), output(`${twin('a: z.string()')}, ${twin('b: z.string(), c: z.string()')}`)),
		)
			.toEqual(['Endpoint `api.get` output `(option 2, ok: true)` gains field `c`'])
	})

	test('every change of a record or a tuple widens and names its path; a value of another kind shows both types whole', () => {
		const output = (schema: string) => snapshot(edited('output: Note', `output: z.strictObject({ value: ${schema} })`))
		const record = (value: string) => output(`z.record(z.string(), z.strictObject({ ${value} }))`)
		expect(classifyAccess(record('a: z.string(), b: z.string()'), record('a: z.string()')).changes).toEqual([
			{ effect: 'widens', line: 'Endpoint `api.get` output `value[value]` loses field `b` (any change inside a record counts as widening)' },
		])
		expect(lines(output('z.tuple([z.string(), z.int()])'), output('z.tuple([z.string(), z.number()])'))).toEqual([
			'Endpoint `api.get` output `value[1]` admits non-integers',
		])
		expect(lines(output('z.tuple([z.boolean()])'), output('z.tuple([z.string(), z.int()], z.strictObject({ secret: z.string() }))'))).toEqual([
			'Endpoint `api.get` output `value[0]` changes from `boolean` to `string`',
			'Endpoint `api.get` output `value` gains item `[1]` `integer`',
			'Endpoint `api.get` output `value` admits any number of further items `{ secret: string }`',
		])
		const item = (field: string) => `z.strictObject({ a: z.strictObject({ id: z.uuid()${field} }) })`
		expect(lines(output(`z.array(${item('')})`), output(`z.record(z.string(), ${item(', secret: z.string().optional()')})`))).toEqual([
			'Endpoint `api.get` output `value` changes from `{ a: { id: uuid } }[]` to `{ [string]: { a: { id: uuid, secret?: string } } }`',
		])
	})

	test('an output default its own schema refuses is refused, since the endpoint would emit a value the shape does not admit', () => {
		const status = (schema: string) => snapshot(edited('output: Note', `output: z.strictObject({ status: ${schema} })`))
		expect(status('z.string().max(4).optional()').contract).not.toBeNull()
		expect(() => status(`z.string().max(4).default('unapproved')`)).toThrow(ContractError)
	})

	test('an output field removed only removes, required or not', () => {
		const before = notes('z.strictObject({ id: z.uuid(), title: z.string() })')
		const fewer = notes('z.strictObject({ id: z.uuid() })')
		expect(classifyAccess(before, fewer).outcome).toBe('no-widening')
	})
})

describe('probePaths', () => {
	// Every path a pattern matches behaves, for each endpoint of both tables, like one of its probes.
	test.each([
		['/*', ['/site', '/site/*'], ['/', '/site', '/site/x', '/site/', '/x']],
		['/api/:name', ['/api/get', '/*'], ['/', '/api', '/api/get', '/api/x']],
		['/a/*', ['/a/', '/a/:x', '/a/:x/*'], ['/', '/a', '/a/', '/a/x', '/a/x/x', '/a/x/']],
		['/', ['/*'], ['/']],
	])('%s among %p', (pattern, patterns, probes) => {
		expect(probePaths(pattern, patterns)).toEqual(probes)
	})

	test('the fresh segment is no literal of any pattern', () => {
		expect(probePaths('/:page', ['/x', '/xx'])).toEqual(['/', '/x', '/xx', '/xxx'])
	})
})
