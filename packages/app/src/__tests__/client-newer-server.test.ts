// A page stays open across a deploy, so its client may read an answer of a newer contract than it was built with: the
// fields its own contract does not declare are left out, at any depth, and everything else is refused as before. The
// server stays strict both ways.

import { createClient, RpcError, type RpcFetch } from '@fabrika/app/client'
import { compileContract, defineApp, defineVocabulary } from '@fabrika/app/contract'
import { serve } from '@fabrika/app/implement'
import { testKit } from '@fabrika/app/testing'
import { contractDigest } from '@fabrika/auth-core'
import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { z } from 'zod/v4'
import { readAnswer } from '../client/answer'
import { contract as dataContract } from './fixtures/implement/fabrika.data-contract'

const app = defineApp(defineVocabulary({
	app: 'plain',
	dimensions: { project: {} },
	actions: { 'boards.read': 'Read boards' },
	roles: { reader: { grants: ['boards.read'] } },
}))
const ById = z.strictObject({ id: z.string() })

const Person = z.strictObject({ label: z.string() })
const Board = z.strictObject({
	id: z.string(),
	stage: z.enum(['open', 'done']),
	owner: Person,
	members: z.array(Person),
	counts: z.record(z.string(), z.strictObject({ open: z.int() })),
	event: z.discriminatedUnion('kind', [
		z.strictObject({ kind: z.literal('opened'), by: Person }),
		z.strictObject({ kind: z.literal('closed'), reason: z.string() }),
	]),
	about: z.union([z.strictObject({ task: z.string() }), z.strictObject({ note: z.string() })]),
	lead: z.optional(Person),
	archived: z.nullable(z.strictObject({ at: z.string() })),
	span: z.tuple([z.strictObject({ day: z.int() })], z.strictObject({ day: z.int() })),
})

// The next release: one more field in every object outside a plain union.
const added = z.string()
const PersonNext = Person.extend({ added })
const BoardNext = z.strictObject({
	id: z.string(),
	added,
	stage: z.enum(['open', 'done']),
	owner: PersonNext,
	members: z.array(PersonNext),
	counts: z.record(z.string(), z.strictObject({ open: z.int(), added })),
	event: z.discriminatedUnion('kind', [
		z.strictObject({ kind: z.literal('opened'), by: PersonNext, added }),
		z.strictObject({ kind: z.literal('closed'), reason: z.string(), added }),
	]),
	about: z.union([z.strictObject({ task: z.string() }), z.strictObject({ note: z.string() })]),
	lead: z.optional(PersonNext),
	archived: z.nullable(z.strictObject({ at: z.string(), added })),
	span: z.tuple([z.strictObject({ day: z.int(), added })], z.strictObject({ day: z.int(), added })),
})

const LATER = 'later-value'
const person = (label: string) => ({ label, added: LATER })
const NEWER: z.output<typeof BoardNext> = {
	id: 'b1',
	added: LATER,
	stage: 'open',
	owner: person('Ada'),
	members: [person('Ada'), person('Eve')],
	counts: { week: { open: 2, added: LATER } },
	event: { kind: 'opened', by: person('Eve'), added: LATER },
	about: { note: 'n1' },
	lead: person('Ada'),
	archived: { at: 'monday', added: LATER },
	span: [{ day: 1, added: LATER }, { day: 2, added: LATER }],
}
const OLDER: z.output<typeof Board> = {
	id: 'b1',
	stage: 'open',
	owner: { label: 'Ada' },
	members: [{ label: 'Ada' }, { label: 'Eve' }],
	counts: { week: { open: 2 } },
	event: { kind: 'opened', by: { label: 'Eve' } },
	about: { note: 'n1' },
	lead: { label: 'Ada' },
	archived: { at: 'monday' },
	span: [{ day: 1 }, { day: 2 }],
}

// Both builds return the same values; each server answers what its own contract declares.
const before = app.contract((c) => ({
	api: c.rpc('/api', {
		boards: app.group({ callers: ['human'] }, (r) => ({
			get: r.query({ input: ById, output: Board, access: { action: 'boards.read', over: 'project' } }).handle(() => NEWER),
			list: r.query({
				output: z.strictObject({ items: z.array(Person), next: z.nullable(z.string()) }),
				access: { action: 'boards.read', over: 'project' },
			}).handle(() => ({ items: [person('Ada')], next: 'cursor' })),
			nothing: r.query({ output: z.strictObject({}), access: { action: 'boards.read', over: 'project' } }).handle(() => ({})),
			none: r.query({ output: z.null(), access: { action: 'boards.read', over: 'project' } }).handle(() => null),
		})),
	}),
}))
const after = app.contract((c) => ({
	api: c.rpc('/api', {
		boards: app.group({ callers: ['human'] }, (r) => ({
			get: r.query({ input: ById, output: BoardNext, access: { action: 'boards.read', over: 'project' } }).handle(() => NEWER),
			list: r.query({
				output: z.strictObject({ items: z.array(PersonNext), next: z.nullable(z.string()), added }),
				access: { action: 'boards.read', over: 'project' },
			}).handle(() => ({ items: [person('Ada')], next: 'cursor', added: LATER })),
			nothing: r.query({ output: z.strictObject({ added }), access: { action: 'boards.read', over: 'project' } }).handle(() => ({ added: LATER })),
			none: r.query({ output: z.null(), access: { action: 'boards.read', over: 'project' } }).handle(() => null),
		})),
	}),
}))

function fetchOf(served: Parameters<typeof testKit>[0]): RpcFetch {
	const kit = testKit(served)
	return kit.browser(kit.testCaller([{ action: 'boards.read', scope: { type: 'project', value: 'p1' } }]))
}

async function wire(fetch: RpcFetch, input: unknown): Promise<{ readonly status: number; readonly body: unknown }> {
	const response = await fetch('/api/boards.get', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) })
	return { status: response.status, body: await response.json() }
}

const answering = (result: unknown): RpcFetch => () => Promise.resolve(Response.json({ result }))

describe('a page built before the release that answers it', () => {
	const older = serve(before, { database: null })
	const newer = serve(after, { database: null })
	const page = createClient(before, 'api', { fetch: fetchOf(newer) })

	test('reads the answer without the fields its contract does not declare, in every place an object stands', async () => {
		expect(await wire(fetchOf(newer), { id: 'b1' })).toEqual({ status: 200, body: { result: NEWER } })
		expect(await page.boards.get({ id: 'b1' })).toStrictEqual(OLDER)
		expect(await createClient(after, 'api', { fetch: fetchOf(newer) }).boards.get({ id: 'b1' })).toStrictEqual(NEWER)
	})

	test('reads a cursor page, an answer that had no field and a null one', async () => {
		expect(await page.boards.list()).toStrictEqual({ items: [{ label: 'Ada' }], next: 'cursor' })
		expect(await page.boards.nothing()).toStrictEqual({})
		expect(await page.boards.none()).toBeNull()
	})

	test('reads it through a contract whose schemas are held as data', async () => {
		const api = createClient(dataContract, 'api', { fetch: answering({ id: 'u1', label: 'Ada', added: LATER }) })
		expect(await api.me()).toStrictEqual({ id: 'u1', label: 'Ada' })
	})

	const refusals: readonly (readonly [string, Record<string, unknown>])[] = [
		['a missing field', { owner: { added: LATER } }],
		['another type', { owner: { label: 7, added: LATER } }],
		['an object where a text was', { id: { value: 'b1', added: LATER } }],
		['an unknown enum value', { stage: 'paused' }],
		['an unknown discriminator', { event: { kind: 'moved', by: person('Eve'), added: LATER } }],
		['an undeclared field in a plain union', { about: { note: 'n1', added: LATER } }],
	]
	test.each(refusals)('refuses %s, and shows nothing of the answer to the caller or to an error map', async (_name, change) => {
		const shown: unknown[] = []
		z.config({
			customError: (issue) => {
				shown.push(issue.input)
				return undefined
			},
		})
		const call = createClient(before, 'api', { fetch: answering({ ...NEWER, ...change }) }).boards.get({ id: 'b1' })
		const error = await call.then(() => null, (thrown: unknown) => thrown)
		z.config({ customError: () => undefined })
		expect(shown).toEqual([])
		expect(error).toBeInstanceOf(RpcError)
		expect(error).toMatchObject({ type: 'invalid-response', httpStatus: 200, message: "'api.boards.get' answered a value its output schema refuses" })
		expect(JSON.stringify(error)).not.toContain(LATER)
	})

	test('leaves the server strict: it answers only what its contract declares and refuses an input field it does not know', async () => {
		const digest = contractDigest(compileContract(before, {}))
		expect(await createClient(before, 'api', { fetch: answering(NEWER) }).boards.get({ id: 'b1' })).toStrictEqual(OLDER)
		expect(contractDigest(compileContract(before, {}))).toBe(digest)
		expect(await wire(fetchOf(older), { id: 'b1' })).toEqual({ status: 200, body: { result: OLDER } })
		expect(await wire(fetchOf(older), { id: 'b1', added: LATER })).toMatchObject({ status: 400, body: { error: { type: 'validation' } } })
	})
})

describe('a union in an answer of a newer server', () => {
	const read = (schema: z.ZodType, value: unknown): unknown => {
		const parsed = readAnswer(schema, structuredClone(value))
		return parsed.success ? parsed.data : 'refused'
	}
	const Opened = z.strictObject({ kind: z.literal('opened'), by: z.string() })
	const Closed = z.strictObject({ kind: z.literal('closed'), reason: z.string() })
	const Brief = z.strictObject({ id: z.string() })
	const Full = z.strictObject({ id: z.string(), stage: z.enum(['open', 'done']) })

	test('a discriminated union is read as the branch its discriminator names', () => {
		const event = z.discriminatedUnion('kind', [Opened, Closed])
		expect(read(event, { kind: 'opened', by: 'Ada', added: 1 })).toStrictEqual({ kind: 'opened', by: 'Ada' })
		// A field the branch gained, under the name of another branch's field.
		expect(read(event, { kind: 'opened', by: 'Ada', reason: 'late' })).toStrictEqual({ kind: 'opened', by: 'Ada' })
		expect(read(event, { kind: 'opened', reason: 'late' })).toBe('refused')
		expect(read(event, { kind: 'moved', by: 'Ada', added: 1 })).toBe('refused')
		expect(read(event, { by: 'Ada', added: 1 })).toBe('refused')
	})

	test('an absent discriminator names the branch that takes it as optional, as it does for zod', () => {
		const event = z.discriminatedUnion('kind', [Opened.extend({ kind: z.literal('opened').optional() }), Closed])
		expect(read(event, { by: 'Ada', added: 1 })).toStrictEqual({ by: 'Ada' })
		expect(read(event, { kind: 'closed', reason: 'late', added: 1 })).toStrictEqual({ kind: 'closed', reason: 'late' })
	})

	const refusedInPlain: readonly (readonly [string, z.ZodType, unknown, unknown])[] = [
		['one branch within another', z.union([Brief, Full]), { id: 'a', stage: 'open' }, { id: 'a', stage: 'open', added: 1 }],
		['a new branch around the only object', z.union([Brief, z.string()]), { id: 'a' }, { id: 'a', failed: true }],
		['a new enum value of the larger branch', z.union([Full, Brief]), { id: 'a', stage: 'done' }, { id: 'a', stage: 'paused' }],
		[
			'a new enum value that another branch has',
			z.union([z.strictObject({ stage: z.enum(['paid']), price: z.int() }), z.strictObject({ stage: z.enum(['open']) })]),
			{ stage: 'paid', price: 90 },
			{ stage: 'open', price: 90 },
		],
		['a literal in every branch', z.union([Opened, Closed]), { kind: 'opened', by: 'Ada' }, { kind: 'opened', by: 'Ada', added: 1 }],
		['a list', z.union([z.array(Brief), z.null()]), [{ id: 'a' }], [{ id: 'a', added: 1 }]],
		[
			'a discriminated union in a plain one',
			z.union([z.discriminatedUnion('kind', [Opened, Closed]), z.strictObject({ note: z.string().optional() })]),
			{
				kind: 'closed',
				reason: 'late',
			},
			{ kind: 'moved' },
		],
	]
	test.each(refusedInPlain)('a plain union leaves nothing out: %s', (_name, union, whole, newer) => {
		expect(read(union, whole)).toStrictEqual(whole)
		expect(read(z.strictObject({ union }), { union: whole, added: 1 })).toStrictEqual({ union: whole })
		expect(read(union, newer)).toBe('refused')
		expect(read(z.strictObject({ union }), { union: newer, added: 1 })).toBe('refused')
	})

	test('a list where an object was is refused, though the object needs no field', () => {
		expect(read(z.strictObject({ note: z.string().optional() }), ['text'])).toBe('refused')
	})

	test('a key of a record is data, not a field: a new value of its enum is refused', () => {
		const counts = z.record(z.enum(['open', 'done']), z.strictObject({ total: z.int() }))
		const whole = { open: { total: 1 }, done: { total: 2 } }
		expect(read(counts, { ...whole, open: { total: 1, added: 1 } })).toStrictEqual(whole)
		expect(read(counts, { ...whole, paused: { total: 3 } })).toBe('refused')
	})

	test('a tuple longer than its items is refused', () => {
		expect(read(z.tuple([Brief]), [{ id: 'a', added: 1 }])).toStrictEqual([{ id: 'a' }])
		expect(read(z.tuple([Brief]), [{ id: 'a' }, { id: 'b' }])).toBe('refused')
	})

	test('a field named as a member of every object is read or left out like another', () => {
		const answer: unknown = JSON.parse('{"id":"a","__proto__":{"id":"b"},"constructor":1,"toString":null}')
		expect(read(Brief, answer)).toStrictEqual({ id: 'a' })
		const named = z.strictObject({ toString: z.enum(['x', 'y']) })
		expect(read(named, { toString: 'x', added: 1 })).toStrictEqual({ toString: 'x' })
	})
})

test('reading an answer brings none of the languages of zod to the page', async () => {
	const built = await Bun.build({ entrypoints: [join(import.meta.dir, '..', 'client', 'index.ts')], target: 'browser', metafile: true })
	const shipped = Object.values(built.metafile?.outputs ?? {}).flatMap(({ inputs }) => Object.entries(inputs)).filter(([, { bytesInOutput }]) =>
		bytesInOutput > 0
	)
	const modules = shipped.map(([path]) => path)
	expect(modules.some((path) => path.endsWith('client/answer.ts'))).toBe(true)
	expect(modules.filter((path) => /zod\/v4\/locales\/(?!en\.)/.test(path))).toEqual([])
})
