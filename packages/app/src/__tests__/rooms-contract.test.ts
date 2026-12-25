// The rooms of the live connection and who sees who is online (ADR-0112) as a contract declares them: what they add to
// the artifact, what is refused, and that a contract without them is the one it was.

import { compileContract, defineApp, type SurfaceSections } from '@fabrika/app/contract'
import type { HandlersOf } from '@fabrika/app/implement'
import { contractDigest } from '@fabrika/auth-core'
import { describe, expect, test } from 'bun:test'
import { z } from 'zod/v4'
import { parseContractArtifact } from '../contract/artifact-schema'
import { liveContract, liveTables, liveVocabulary } from './fixtures/live-app'

const Typing = z.strictObject({ typing: z.boolean(), at: z.enum(['title', 'body']).optional() })
const note = { on: 'note', action: 'notes.read', state: Typing, expires: { typing: 5 } } as const

const contractOf = (sections: Pick<SurfaceSections, 'rooms' | 'online'>) =>
	defineApp(liveVocabulary, liveTables).contract((c) => ({
		web: c.spa('/', { dir: 'dist/web', access: { member: true } }),
		health: c.health('/healthz'),
		...sections,
	}))
const compiled = (sections: Pick<SurfaceSections, 'rooms' | 'online'>) => compileContract(contractOf(sections), liveTables)
const json = (value: unknown): unknown => JSON.parse(JSON.stringify(value))

describe('rooms in a contract', () => {
	const without = compileContract(liveContract, liveTables)

	test('a contract without them keeps the digest it had before there were any', () => {
		expect(contractDigest(without)).toBe('sha256:41f49e7c438a828b8d3b40c95c3a952892aaaeb1330c279699745452c4d4e45c')
		expect(contractDigest(compiled({ rooms: {} }))).toBe(contractDigest(without))
	})

	test('they add themselves and the one row a page joins at, and are read back with it only', () => {
		const artifact = compiled({ rooms: { note: { ...note, showToExternal: 'active' } }, online: { action: 'notes.write' } })
		const { rooms, online, endpoints, ...rest } = artifact
		const { endpoints: before, ...unchanged } = without
		expect(rest).toEqual(unchanged)
		expect(online).toEqual({ action: 'notes.write' })
		expect(rooms).toEqual({
			note: {
				on: 'note',
				action: 'notes.read',
				state: {
					type: 'object',
					fields: { typing: { type: 'boolean' }, at: { type: 'optional', inner: { type: 'enum', values: ['body', 'title'] } } },
				},
				expires: { typing: 5 },
				showToExternal: 'active',
			},
		})
		const added = endpoints.filter((row) => !before.some(({ id }) => id === row.id))
		expect(added.map((row) => [row.id, row.method, row.path, row.kind, row.callers, row.requirement])).toEqual([
			['__fabrika.live.join', 'POST', '/__fabrika/live/join', 'mutation', ['human'], { kind: 'member' }],
		])
		expect(parseContractArtifact(json(artifact))).toEqual(artifact)
		expect(() => parseContractArtifact(json({ ...artifact, endpoints: before }))).toThrow("exactly the live connection's rows")
		expect(() => parseContractArtifact(json({ ...without, endpoints }))).toThrow("exactly the live connection's rows")
		expect(() => parseContractArtifact(json({ ...artifact, rooms: { note: { ...rooms?.['note'], action: 'notes.none' } } }))).toThrow(
			"'notes.none' is not an action of the contract",
		)
	})

	test('what a reviewer approves changes the digest: a target, an action, a state, a time, and who sees whom', () => {
		const digests = [
			compiled({ rooms: { note } }),
			compiled({ rooms: { note: { ...note, on: 'workspace' } } }),
			compiled({ rooms: { note: { ...note, action: 'notes.write' } } }),
			compiled({ rooms: { note: { ...note, state: Typing.extend({ line: z.int().optional() }) } } }),
			compiled({ rooms: { note: { ...note, expires: { typing: 6 } } } }),
			compiled({ rooms: { note: { ...note, showToExternal: 'active' } } }),
			compiled({ rooms: { note }, online: { action: 'notes.read' } }),
		].map(contractDigest)
		expect(new Set(digests).size).toBe(digests.length)
		// What nobody has to write says the same written.
		expect(contractDigest(compiled({ rooms: { note: { ...note, showToExternal: 'never' } } }))).toBe(digests[0] ?? '')
	})

	test.each<[string, Pick<SurfaceSections, 'rooms' | 'online'>, string]>([
		['a dimension there is not', { rooms: { note: { ...note, on: 'page' } } }, "room 'note': 'page' is not a dimension of the contract"],
		['an action there is not', { rooms: { note: { ...note, action: 'notes.none' } } }, "room 'note': 'notes.none' is not an action of the contract"],
		['a state that is no object', { rooms: { note: { ...note, state: z.string() } } }, 'state is not an object'],
		[
			'a field nobody has a value for',
			{ rooms: { note: { ...note, state: z.strictObject({ typing: z.boolean(), at: z.string() }) } } },
			'state.at has no value when a person joins',
		],
		[
			'a field the hub cannot check',
			{ rooms: { note: { ...note, state: z.strictObject({ typing: z.boolean(), at: z.uuid().optional() }) } } },
			'state.at is none that the hub checks',
		],
		['a time for no field', { rooms: { note: { ...note, expires: { writing: 5 } } } }, 'expires.writing is no field of the state'],
		['a time too long', { rooms: { note: { ...note, expires: { typing: 61 } } } }, 'expires.typing is not a whole number of seconds from 1 to 60'],
		[
			'an external person shown who is active where nobody can be',
			{ rooms: { note: { on: 'note', action: 'notes.read', state: Typing, showToExternal: 'active' } } },
			"showToExternal: 'active' shows whoever has a field of expires on",
		],
		['online for an action there is not', { online: { action: 'notes.none' } }, "online: 'notes.none' is not an action of the contract"],
	])('refuses %s', (_what, sections, problem) => {
		expect(() => compiled(sections)).toThrow(problem)
	})

	test('refuses them without a live connection', () => {
		const { realtime: _realtime, ...silent } = liveVocabulary
		const quiet = defineApp(silent, liveTables).contract((c) => ({ web: c.spa('/', { dir: 'dist/web', access: { member: true } }), rooms: { note } }))
		expect(() => compileContract(quiet, liveTables)).toThrow('rooms and online live on the live connection')
	})

	test('a mount that was called so before stays a mount', () => {
		const app = defineApp(liveVocabulary, liveTables)
		const artifact = compileContract(
			app.contract((c) => ({ rooms: c.spa('/', { dir: 'dist/web', access: { member: true } }), online: c.health('/up') })),
			liveTables,
		)
		expect(Object.keys(artifact.mounts)).toEqual(['rooms', 'online'])
		expect([artifact.rooms, artifact.online]).toEqual([undefined, undefined])
	})

	test('an RPC mount that was called so before keeps its handlers', () => {
		const app = defineApp(liveVocabulary, liveTables)
		const list = app.group({ callers: ['human'] }, (r) => ({
			all: r.query({ output: z.strictObject({}), access: { member: true } }).handle(() => ({})),
		}))
		const contract = app.contract((c) => ({ web: c.spa('/', { dir: 'dist/web', access: { member: true } }), rooms: c.rpc('/api', { list }) }))
		const mounts: readonly (keyof HandlersOf<typeof contract>)[] = ['rooms']
		// @ts-expect-error a section has none
		const sections: readonly (keyof HandlersOf<{ readonly surface: { readonly rooms: { readonly note: typeof note } } }>)[] = ['rooms']
		expect(mounts).toEqual(sections)
		expect(compileContract(contract, liveTables).endpoints.map(({ id }) => id)).toContain('rooms.list.all')
	})
})
