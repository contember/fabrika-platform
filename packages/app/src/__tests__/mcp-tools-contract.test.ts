// MCP tools in the contract (ADR-0109): how a procedure becomes one, every declaration the build refuses by the
// procedure's name, where an outsider's text is marked, and what stays as it was for an application without a tool.

import { canonicalArtifactJson, type ContractArtifact, contractDigest, labelUntrusted, MCP_LIMITS, mcpToolDefinitions } from '@fabrika/auth-core'
import { describe, expect, test } from 'bun:test'
import { z } from 'zod/v4'
import { compileContract, ContractError, defineApp, defineVocabulary, exportDescription, file, parseContractArtifact, redirect } from '../contract'
import { type AnySchema, SchemaRefusal, untrusted, z as data } from '../schema'
import { contract } from './fixtures/agent-tools/fabrika.contract'
import { tables } from './fixtures/agent-tools/src/db/tables'

const artifact = compileContract(contract, tables)

function problemsOf(compile: () => unknown): readonly string[] {
	try {
		compile()
	} catch (error) {
		if (error instanceof ContractError) return error.problems
		throw error
	}
	return []
}

const vocabulary = defineVocabulary({
	app: 'desk',
	dimensions: { project: {} },
	actions: { 'work.read': 'Read', 'work.write': 'Write' },
	roles: { member: { grants: ['work.read', 'work.write'] } },
})
const app = defineApp(vocabulary)
const Id = z.strictObject({ id: z.string() })
const read = { action: 'work.read', app: true } as const
const write = { action: 'work.write', app: true } as const
const tool = { name: 'read_desk', description: 'Reads the desk.' }

/** `value` as another declaration holds it: what the types refuse, and a source nobody type-checked may still say. */
const untyped = <T>(value: unknown): T => JSON.parse(JSON.stringify(value))

type Group = ReturnType<typeof app.group>

/** The artifact of a contract whose one group is `group`, at `/api`. */
const compiled = (group: Group): ContractArtifact => compileContract(app.contract((c) => ({ api: c.rpc('/api', { desk: group }) })), {})

/** What a tool of this output holds beside its name and description. */
const marksOf = (output: AnySchema) =>
	compiled(app.group({ callers: ['agent'] }, (r) => ({
		read: r.query({ output: z.strictObject({ value: output }), access: read, mcp: tool }).handle(() => {
			throw new Error('never called')
		}),
	}))).mcpTools?.['api.desk.read']?.untrusted?.fields?.['value']

describe('a procedure declared as a tool', () => {
	test('stands in mcpTools under its endpoint id, a mutation with both hints', () => {
		expect(artifact.mcpTools).toEqual({
			'api.tasks.list': {
				name: 'tasks_list',
				description: 'Lists the tasks of every project you can see: id, state and who reported each.',
				untrusted: { items: { fields: { reporter: { source: 'form' } } } },
			},
			'api.tasks.get': {
				name: 'get_task',
				description: 'Reads one task: its brief, its state and its messages.',
				untrusted: {
					fields: { brief: { source: 'email' }, reporter: { source: 'form' }, messages: { items: { fields: { text: { source: 'chat' } } } } },
				},
			},
			'api.tasks.setState': { name: 'set_task_state', description: 'Moves a task to another state.', destructive: true, idempotent: true },
			'api.tasks.addMessage': { name: 'add_message', description: "Adds a message to a task's chat.", destructive: false, idempotent: false },
		})
	})

	test('comes back from the canonical JSON as it was', () => {
		expect(parseContractArtifact(JSON.parse(canonicalArtifactJson(artifact)))).toEqual(JSON.parse(canonicalArtifactJson(artifact)))
	})

	test('is what the contract digest covers, and changes no endpoint row', () => {
		const { mcpTools: _tools, ...without } = artifact
		expect(contractDigest(without)).not.toBe(contractDigest(artifact))
		const bare = compileContract(
			app.contract((c) => ({
				api: c.rpc('/api', {
					desk: app.group({ callers: ['agent'] }, (r) => ({ read: r.query({ output: Id, access: read }).handle(() => ({ id: 'x' })) })),
				}),
			})),
			{},
		)
		const declared = compiled(app.group({ callers: ['agent'] }, (r) => ({
			read: r.query({ output: Id, access: read, mcp: tool }).handle(() => ({ id: 'x' })),
		})))
		expect(declared.endpoints).toEqual(bare.endpoints)
		expect(bare).not.toHaveProperty('mcpTools')
	})
})

describe('untrusted()', () => {
	const chat = { source: 'chat' } as const

	test('marks a text inside a list, an optional, a nullable, a default, a tuple, a record and a union', () => {
		const text = untrusted(z.string(), 'chat')
		expect(marksOf(text)).toEqual(chat)
		expect(marksOf(z.array(text))).toEqual({ items: chat })
		expect(marksOf(z.optional(text))).toEqual(chat)
		expect(marksOf(text.nullable())).toEqual(chat)
		expect(marksOf(text.default(''))).toEqual(chat)
		expect(marksOf(z.tuple([z.string(), text, z.string()]))).toEqual({ elements: [null, chat] })
		expect(marksOf(z.tuple([z.string()], text))).toEqual({ elements: [null], items: chat })
		expect(marksOf(z.record(z.string(), text))).toEqual({ values: chat })
		expect(marksOf(z.union([z.number(), text]))).toEqual(chat)
		expect(marksOf(z.strictObject({ '': text }))).toEqual({ fields: { '': chat } })
	})

	test('stays under a later check, on a format, and on a schema held as data', () => {
		expect(marksOf(untrusted(z.string(), 'chat').max(10).min(1))).toEqual(chat)
		expect(marksOf(untrusted(z.string().max(10), 'chat').regex(/^a/))).toEqual(chat)
		expect(marksOf(untrusted(z.email(), 'chat'))).toEqual(chat)
		expect(marksOf(untrusted(data.string(), 'chat').max(10))).toEqual(chat)
		expect(marksOf(data.array(untrusted(data.string().max(10), 'chat')))).toEqual({ items: chat })
	})

	test('leaves the schema it is given, the shape and the values alone', () => {
		const plain = z.string().max(3)
		const marked = untrusted(plain, 'email')
		expect(marksOf(plain)).toBeUndefined()
		expect(marked.parse('abc')).toBe('abc')
		expect(marked.safeParse('abcd').success).toBe(false)
		const rows = (output: z.ZodString) =>
			compiled(app.group({ callers: ['agent'] }, (r) => ({
				read: r.query({ output: z.strictObject({ text: output }), access: read }).handle(() => ({ text: '' })),
			})))
		expect(contractDigest(rows(marked))).toBe(contractDigest(rows(plain)))
	})

	test('of two options at one place is mixed, and marks a field another option holds in a record', () => {
		expect(marksOf(z.union([untrusted(z.string(), 'email'), untrusted(z.string().max(2), 'web')]))).toEqual({ source: 'mixed' })
		expect(marksOf(z.union([
			z.strictObject({ a: untrusted(z.string(), 'email'), b: z.string() }),
			z.record(z.string(), untrusted(z.string(), 'web')),
		]))).toEqual({ fields: { a: { source: 'mixed' } }, values: { source: 'web' } })
		// A record of an enum holds no other field, so a plain one of the other option stays plain.
		expect(marksOf(z.union([
			z.strictObject({ id: z.string(), text: untrusted(z.string(), 'email') }),
			z.record(z.enum(['comment']), untrusted(z.string(), 'chat')),
		]))).toEqual({ fields: { text: { source: 'email' }, comment: { source: 'chat' } } })
		expect(marksOf(z.record(z.enum(['comment']), z.string()))).toBeUndefined()
		expect(marksOf(z.union([
			z.tuple([z.string(), untrusted(z.string(), 'email')]),
			z.array(untrusted(z.string(), 'web')),
		]))).toEqual({ elements: [{ source: 'web' }, { source: 'mixed' }], items: { source: 'web' } })
	})

	test('refuses a source nobody named and a schema that is no text', () => {
		expect(() => untrusted(z.string(), untyped('fax'))).toThrow(
			new SchemaRefusal('untrusted() with "fax", which is no source of a text', 'one of call, chat, email, file, form, web'),
		)
		const number: unknown = z.number()
		expect(() => Reflect.apply(untrusted, undefined, [number, 'chat'])).toThrow(SchemaRefusal)
		expect(problemsOf(() => marksOf(Reflect.apply(untrusted, undefined, [data.number(), 'chat'])))).toEqual([
			"mount 'api' procedure 'desk.read' output.value: untrusted() marks a text, not a number (allowed: untrusted(z.string(), '<source>') on each text)",
		])
	})

	test("refuses a marked key of a tool's record, which no label could say", () => {
		expect(problemsOf(() => marksOf(z.record(untrusted(z.string(), 'web'), z.string())))).toEqual([
			"mount 'api' procedure 'desk.read' output.value: a record's key is marked untrusted(), and a tool's result labels no key (allowed: a list of objects that hold the text)",
		])
	})

	test("changes no export's description, which a consumer pins", () => {
		const described = (title: z.ZodString) => {
			const deals = app.export({
				version: 1,
				consumers: ['shop'],
				audience: 'any consumer user',
				procedures: (e) => ({
					list: e.query({ output: z.strictObject({ title }), access: { action: 'work.read', over: 'project' } }).handle(() => ({ title: '' })),
				}),
			})
			return exportDescription(compileContract(app.contract(() => ({ exports: { deals } })), {}), 'deals')
		}
		expect(described(untrusted(z.string(), 'email'))).toEqual(described(z.string()))
	})
})

describe('a tool the build refuses, by the name of its procedure', () => {
	const group = (procedure: (r: Parameters<Parameters<typeof app.group>[1]>[0]) => ReturnType<Parameters<typeof app.group>[1]>[string]) =>
		problemsOf(() => compiled(app.group({ callers: ['human', 'agent'] }, (r) => ({ read: procedure(r) }))))
	const at = "procedure 'api.desk.read' mcp"

	test('a group that admits no agent', () => {
		const people = app.group({ callers: ['human'] }, (r) => ({
			read: r.query({ output: Id, access: read, mcp: untyped<undefined>(tool) }).handle(() => ({ id: 'x' })),
		}))
		expect(problemsOf(() => compiled(people))).toEqual([
			`${at}: its group does not admit 'agent' callers, so no agent could call the tool (allowed: callers: ['human', 'agent'])`,
		])
	})

	test('a public procedure, a link procedure and an export procedure, which no agent calls', () => {
		const open = app.group({}, (r) => ({
			read: r.query({ output: Id, access: { public: true }, actions: ['work.read'], mcp: untyped<undefined>(tool) }).handle(() => ({ id: 'x' })),
		}))
		expect(problemsOf(() => compiled(open))).toEqual([
			`${at}: is declared on a public procedure (allowed: on a procedure of a group whose callers include 'agent')`,
		])
		const shared = app.link('/shared', {
			spa: 'dist/shared',
			dimension: 'project',
			grants: ['work.read'],
			issuedBy: 'work.write',
			maxDays: 7,
			procedures: (l) => ({
				read: l.query({ output: Id, access: { action: 'work.read' }, ...untyped<object>({ mcp: tool }) }).handle(() => ({ id: 'x' })),
			}),
		})
		expect(problemsOf(() => compileContract(app.contract(() => ({ shared })), {}))).toEqual([
			"procedure 'shared.read' mcp: is declared on a link procedure (allowed: on a procedure of a group whose callers include 'agent')",
		])
		const deals = app.export({
			version: 1,
			consumers: ['shop'],
			audience: 'any consumer user',
			procedures: (e) => ({
				list: e.query({ output: Id, access: { action: 'work.read', over: 'project' }, ...untyped<object>({ mcp: tool }) }).handle(() => ({ id: 'x' })),
			}),
		})
		expect(problemsOf(() => compileContract(app.contract(() => ({ exports: { deals } })), {}))).toEqual([
			"procedure 'deals.v1.list' mcp: is no procedure an agent calls (allowed: a query or a mutation of a group with callers)",
		])
	})

	test('a value that is no tool, and a field it does not have', () => {
		expect(group((r) => r.query({ output: Id, access: read, mcp: untyped<typeof tool>({ name: 'read_desk' }) }).handle(() => ({ id: 'x' })))).toEqual([
			`${at}: is no tool (allowed: mcp: { name: 'tasks_list', description: 'Lists the tasks of a project.' })`,
		])
		expect(
			group((r) =>
				r.query({ output: Id, access: read, mcp: untyped<typeof tool>({ ...tool, title: 'x', destructive: true }) }).handle(() => ({ id: 'x' }))
			),
		)
			.toEqual([
				`${at}: 'title' is not a field here (allowed: name, description)`,
				`${at}: 'destructive' is not a field here (allowed: name, description)`,
			])
		expect(
			group((r) => r.mutation({ output: Id, access: write, mcp: untyped<typeof tool>({ ...tool, idempotent: 'yes' }) }).handle(() => ({ id: 'x' }))),
		).toEqual([
			`${at}: idempotent is "yes" (allowed: true or false)`,
		])
	})

	test('a name a client would not take', () => {
		for (const name of ['ab', 'Read', 'read-desk', '1read', 'a'.repeat(65), 'read_desk\n']) {
			expect(group((r) => r.query({ output: Id, access: read, mcp: { ...tool, name } }).handle(() => ({ id: 'x' })))).toEqual([
				`${at}: name '${name}' is not a tool name (allowed: 3 to 64 lowercase letters, digits and '_', a letter first, such as 'tasks_list')`,
			])
		}
	})

	test('a description that is empty, too long, or holds what its approver would not see', () => {
		const described = (description: string) =>
			group((r) => r.query({ output: Id, access: read, mcp: { ...tool, description } }).handle(() => ({ id: 'x' })))
		expect(described(' \n')).toEqual([`${at}: description is empty; it tells the model what the tool does`])
		expect(described('é'.repeat(MCP_LIMITS.description))).toEqual([])
		expect(described('x'.repeat(MCP_LIMITS.description + 1))).toEqual([`${at}: description has 1025 characters, more than 1024`])
		expect(described('First line.\nSecond line, čtení úkolů 👍')).toEqual([])
		for (const hidden of ['\u200b', '\u202e', '\u{e0041}', '\u{e0100}', '\r', '\u0007', '\ue000', '\ud800', '\u2028']) {
			expect(described(`Reads${hidden} the desk.`)).toEqual([
				`${at}: description holds an invisible character, which the person approving it could not see`,
			])
		}
	})

	test('a name, a value or a check of its schemas that holds what its approver would not see', () => {
		const hidden = (side: 'input' | 'output', text: string) => [
			`${at}: its ${side} holds an invisible character in '${text}', which the person approving it could not see (allowed: names, values and checks of visible characters)`,
		]
		const takes = (field: z.ZodType) =>
			group((r) => r.query({ input: z.strictObject({ field }), output: Id, access: read, mcp: tool }).handle(() => ({ id: 'x' })))
		const answers = (output: AnySchema) =>
			group((r) =>
				r.query({ output, access: read, mcp: tool }).handle(() => {
					throw new Error('never called')
				})
			)
		expect(takes(z.enum(['open', 'do\u200bne']))).toEqual(hidden('input', 'do\\u{200b}ne'))
		expect(takes(z.literal('\u202eopen'))).toEqual(hidden('input', '\\u{202e}open'))
		expect(takes(z.strictObject({ 'na\u200bme': z.string() }))).toEqual(hidden('input', 'na\\u{200b}me'))
		expect(takes(z.record(z.enum(['k\u{e0041}']), z.string()))).toEqual(hidden('input', 'k\\u{e0041}'))
		for (
			const [check, words] of [
				[z.string().startsWith('a\u200b'), 'starts with "a\\u{200b}"'],
				[z.string().endsWith('a\u200b'), 'ends with "a\\u{200b}"'],
				[z.string().includes('a\u200b'), 'contains "a\\u{200b}"'],
				[z.string().regex(new RegExp('^a\u200b')), 'matches the regular expression ^a\\u{200b}'],
			] as const
		) {
			expect(takes(check)).toEqual(hidden('input', words))
		}
		expect(answers(z.strictObject({ 'na\u200bme': z.string() }))).toEqual(hidden('output', 'na\\u{200b}me'))
		expect(takes(z.enum(['čtení úkolů', 'two\nlines', '👍']))).toEqual([])
		// What the source spells as an escape, the approver reads as one.
		expect(takes(z.string().regex(/^a\u200b/))).toEqual([])
	})

	test("a procedure that needs a person's live session, whichever callers its group admits", () => {
		const live = (callers: ['human'] | ['human', 'agent']) =>
			problemsOf(() =>
				compiled(app.group({ callers: untyped<['human', 'agent']>(callers) }, (r) => ({
					// The types refuse each field beside the callers of the other one.
					read: r.query({ output: Id, access: read, ...untyped<object>({ session: 'live', mcp: tool }) }).handle(() => ({ id: 'x' })),
				})))
			)
		expect(live(['human'])).toEqual([
			`${at}: declares session: 'live', and an agent never comes with the session of a browser, so no agent could call the tool (allowed: a procedure without session)`,
		])
		expect(live(['human', 'agent'])).toEqual([
			expect.stringContaining("declares session: 'live', and its group admits agent too, which no session signs in"),
		])
	})

	test('a query that issues share links, whose tool would say that it only reads', () => {
		const contract = app.contract((c) => ({
			shared: app.link('/shared', {
				spa: 'dist/shared',
				dimension: 'project',
				grants: ['work.read'],
				issuedBy: 'work.write',
				maxDays: 7,
				procedures: (l) => ({ read: l.query({ output: Id, access: { action: 'work.read' } }).handle(() => ({ id: 'x' })) }),
			}),
			api: c.rpc('/api', {
				desk: app.group({ callers: ['agent'] }, (r) => ({
					read: r.query({ input: Id, output: Id, access: { action: 'work.write', on: 'project', from: 'id' }, issues: 'shared', mcp: tool })
						.handle(() => ({ id: 'x' })),
				})),
			}),
		}))
		expect(problemsOf(() => compileContract(contract, {}))).toEqual([
			`${at}: is a query that issues share links of 'shared', and the tool of a query says that it only reads (allowed: a mutation)`,
		])
	})

	test('two tools of one name', () => {
		const twice = app.group({ callers: ['agent'] }, (r) => ({
			first: r.query({ output: Id, access: read, mcp: tool }).handle(() => ({ id: 'x' })),
			second: r.query({ output: Id, access: read, mcp: tool }).handle(() => ({ id: 'x' })),
		}))
		expect(problemsOf(() => compiled(twice))).toEqual([
			"procedure 'api.desk.second' mcp: its tool name 'read_desk' is the name of 'api.desk.first' too (allowed: one tool per name)",
		])
	})

	test('the 65th tool, and definitions the proxy would not hold', () => {
		const many = (count: number, description: string) =>
			app.group({ callers: ['agent'] }, (r) =>
				Object.fromEntries(Array.from({ length: count }, (_, index) => [
					`t${index}`,
					r.query({ output: Id, access: read, mcp: { name: `tool_${index}`, description } }).handle(() => ({ id: 'x' })),
				])))
		expect(compiled(many(64, 'x')).mcpTools).toBeDefined()
		expect(problemsOf(() => compiled(many(65, 'x')))).toEqual(["procedure 'api.desk.t64' mcp: is tool 65 of 65, and a contract declares at most 64"])
		const [problem] = problemsOf(() => {
			const wide = z.strictObject(Object.fromEntries(Array.from({ length: 200 }, (_, index) => [`field_number_${index}`, z.string().max(200)])))
			return compiled(app.group({ callers: ['agent'] }, (r) =>
				Object.fromEntries(Array.from({ length: 40 }, (_, index) => [
					`t${index}`,
					r.query({ input: wide, output: Id, access: read, mcp: { name: `tool_${index}`, description: 'x' } }).handle(() => ({ id: 'x' })),
				]))))
		})
		expect(problem).toMatch(/^mcp: the tools' names, descriptions and schemas take \d+ bytes, more than 262144 /)
	})

	test('definitions over the limit in a stored contract, which only the build measures', () => {
		const fields = Object.fromEntries(Array.from({ length: 4000 }, (_, index) => [`field_number_${index}_${'x'.repeat(60)}`, { type: 'boolean' }]))
		const stored: ContractArtifact = JSON.parse(canonicalArtifactJson(artifact))
		const wide = {
			...stored,
			endpoints: stored.endpoints.map((row) => (row.id === 'api.tasks.get' ? { ...row, output: { type: 'object', fields } } : row)),
			mcpTools: { 'api.tasks.get': { name: 'get_task', description: 'Reads one task.' } },
		}
		expect(JSON.stringify(mcpToolDefinitions(parseContractArtifact(wide))).length).toBeGreaterThan(MCP_LIMITS.definitionBytes)
	})

	test('a file in, a file out and a redirect', () => {
		const filed = app.contract((c) => ({
			files: { papers: c.files({ types: ['application/pdf'], maxBytes: 1000 }) },
			api: c.rpc('/api', {
				desk: app.group({ callers: ['agent'] }, (r) => ({
					put: r.mutation({ input: z.strictObject({ paper: file('papers') }), output: Id, access: write, mcp: { ...tool, name: 'put_paper' } })
						.handle(() => ({ id: 'x' })),
					get: r.query({ output: file('papers'), access: read, mcp: { ...tool, name: 'get_paper' } }).handle(() => {
						throw new Error('never called')
					}),
					go: r.mutation({ output: redirect(), access: write, mcp: { ...tool, name: 'go_away' } }).handle(() => ({ to: '/' })),
				})),
			}),
		}))
		expect(problemsOf(() => compileContract(filed, {}))).toEqual([
			"procedure 'api.desk.put' mcp: takes a file, which a tool call does not carry",
			"procedure 'api.desk.get' mcp: answers a file, and a tool's result is JSON",
			"procedure 'api.desk.go' mcp: answers a redirect, and a tool's result is JSON",
		])
	})

	test('a query beside the body, a urlencoded body and an input field named as the key', () => {
		expect(
			group((r) =>
				r.mutation({ input: Id, output: Id, access: write, mcp: tool, http: { query: z.strictObject({ q: z.string() }) } }).handle(() => ({ id: 'x' }))
			),
		).toEqual([`${at}: reads http.query beside its input, and a tool call carries one input (allowed: the fields in the input)`])
		expect(group((r) => r.mutation({ input: Id, output: Id, access: write, mcp: tool, http: { body: 'urlencoded' } }).handle(() => ({ id: 'x' }))))
			.toEqual([`${at}: takes a body of application/x-www-form-urlencoded, and a tool call sends JSON (allowed: no http.body)`])
		expect(
			group((r) => r.query({ input: z.strictObject({ idempotency_key: z.string() }), output: Id, access: read, mcp: tool }).handle(() => ({ id: 'x' }))),
		).toEqual([
			`${at}: its input has a field 'idempotency_key', the name of the tool's own argument for a repeated call (allowed: another name)`,
		])
	})

	test('a field of a GET that takes a value its URL gives back as another one', () => {
		const search =
			(q: z.ZodType<string | number | boolean | null | undefined>, http?: { method: 'GET' }) => (r: Parameters<Parameters<typeof group>[0]>[0]) =>
				r.query({ input: z.strictObject({ q }), output: Id, access: read, mcp: tool, ...(http === undefined ? {} : { http }) }).handle(() => ({
					id: 'x',
				}))
		const said = (value: string) => [
			`${at}: its input field 'q' takes ${value}, which the URL of a GET gives back as another value (allowed: a field of one type, the texts of a union after its other options, or no http.method)`,
		]
		const refused: [z.ZodType<string | number | boolean | null | undefined>, string][] = [
			[z.string().nullable(), 'null'],
			[z.enum(['a', 'b']).nullable(), 'null'],
			[z.union([z.string(), z.number()]).optional(), '1'],
			[z.union([z.number(), z.string()]), '"1"'],
			[z.union([z.number(), z.literal('5')]), '"5"'],
			[z.enum(['a', 'b']).or(z.literal(true)), 'true'],
			[z.union([z.boolean(), z.string().min(5)]), '"false"'],
			[z.union([z.number(), z.string().min(6)]), '"100000"'],
			[z.union([z.number(), z.string().regex(/^\d{4}$/)]), '"1000"'],
		]
		for (const [q, value] of refused) expect(group(search(q, { method: 'GET' }))).toEqual(said(value))
		for (
			const q of [
				z.string().optional(),
				z.union([z.number(), z.string().startsWith('task-')]),
				z.union([z.number(), z.string().regex(/^task-\d+$/)]),
				z.number().nullable(),
				z.union([z.literal(1), z.boolean(), z.null()]),
				z.union([z.number(), z.literal('all')]),
				z.union([z.null(), z.enum(['a', 'b'])]),
				z.union([z.boolean(), z.string().min(6)]),
				z.union([z.null(), z.boolean(), z.string().regex(/^[A-Z]+$/)]),
				z.union([z.number(), z.uuid()]),
			]
		) {
			expect(group(search(q, { method: 'GET' }))).toEqual([])
		}
		expect(group(search(z.string().nullable()))).toEqual([])
	})

	test('a mutation whose answer a default fills in, which its receipt could not give again', () => {
		const answer = (output: AnySchema) => (r: Parameters<Parameters<typeof group>[0]>[0]) =>
			r.mutation({ output, access: write, mcp: tool }).handle(() => {
				throw new Error('never called')
			})
		const said = 'a default in the answer of a mutation that is a tool (allowed: a field the handler fills, or z.optional())'
		expect(group(answer(z.strictObject({ link: z.url().default(' https://desk.example ').optional() })))).toEqual([
			`mount 'api' procedure 'desk.read' output.link: ${said}`,
		])
		expect(group(answer(z.strictObject({ items: z.array(z.strictObject({ n: z.number().default(1) })) })))).toEqual([
			`mount 'api' procedure 'desk.read' output.items.n: ${said}`,
		])
		expect(group(answer(z.strictObject({ n: z.optional(z.number()) })))).toEqual([])
		expect(group((r) => r.query({ output: z.strictObject({ n: z.number().default(1) }), access: read, mcp: tool }).handle(() => ({})))).toEqual([])
	})

	test('a mutation that answers a text of outsiders, inside a list too', () => {
		const answer = `${at}: is a mutation whose output holds an untrusted() text (allowed: answer the id, and read the text with a query)`
		for (const output of [untrusted(z.string(), 'email'), z.array(z.strictObject({ text: untrusted(z.string(), 'chat').max(9) }))]) {
			expect(group((r) =>
				r.mutation({ output: z.strictObject({ output }), access: write, mcp: tool }).handle(() => {
					throw new Error('never called')
				})
			)).toEqual([answer])
		}
	})

	test('an endpoint of the application at /mcp, but not the root page, which answers what nothing else claims', () => {
		const desk = app.group({ callers: ['agent'] }, (r) => ({ read: r.query({ output: Id, access: read, mcp: tool }).handle(() => ({ id: 'x' })) }))
		const page = (prefix: '/' | '/mcp') =>
			problemsOf(() =>
				compileContract(app.contract((c) => ({ api: c.rpc('/api', { desk }), web: c.spa(prefix, { dir: 'dist', access: { member: true } }) })), {})
			)
		const taken = ["endpoint 'web.prefix': serves /mcp, where the proxy serves the contract's tools in any letter case (allowed: another path)"]
		expect(page('/')).toEqual([])
		expect(page('/mcp')).toEqual(taken)
		expect(problemsOf(() => compileContract(app.contract((c) => ({ api: c.rpc('/api', { desk }), up: c.health('/mcp') })), {}))).toEqual([
			"endpoint 'up': serves /mcp, where the proxy serves the contract's tools in any letter case (allowed: another path)",
		])
		// Caddy's matcher ignores letter case, so the application would never see this one either.
		const health = (path: `/${string}`, tools: boolean) => () =>
			compileContract(app.contract((c) => ({ ...(tools ? { api: c.rpc('/api', { desk }) } : {}), up: c.health(path) })), {})
		expect(problemsOf(health('/Mcp', true))).toHaveLength(1)
		expect(problemsOf(health('/mcps', true))).toEqual([])
		expect(problemsOf(health('/Mcp', false))).toEqual([])
	})

	test('an artifact edited after the build', () => {
		const edited = (mcpTools: unknown) => () => parseContractArtifact({ ...JSON.parse(canonicalArtifactJson(artifact)), mcpTools })
		expect(edited({ 'api.tasks.count': tool })).not.toThrow()
		expect(edited({})).toThrow('an empty mcpTools is absent')
		expect(edited({ 'api.nothing': tool })).toThrow('names no procedure of the contract')
		expect(edited({ app: tool })).toThrow('is no procedure an agent calls')
		expect(edited({ 'api.tasks.setState': tool })).toThrow('says neither whether the mutation is destructive')
		expect(edited({ 'api.tasks.count': { ...tool, untrusted: {} } })).toThrow('marks nothing')
		expect(edited({ 'api.tasks.count': { ...tool, untrusted: { elements: [{ source: 'web' }, null] } } })).toThrow(
			'ends with an element that has a mark',
		)
		expect(edited({ 'api.tasks.setState': { ...tool, destructive: true, idempotent: false, untrusted: { source: 'email' } } })).toThrow(
			'is a mutation whose output holds an untrusted() text',
		)
	})
})

describe('the definitions the proxy serves', () => {
	const definitions = new Map(mcpToolDefinitions(artifact).map((definition) => [definition.name, definition]))

	test('come by name, each with its endpoint and its hints', () => {
		expect([...definitions].map(([name, { endpoint, annotations }]) => [name, endpoint, annotations])).toEqual([
			['add_message', 'api.tasks.addMessage', { readOnlyHint: false, destructiveHint: false, idempotentHint: false }],
			['get_task', 'api.tasks.get', { readOnlyHint: true }],
			['set_task_state', 'api.tasks.setState', { readOnlyHint: false, destructiveHint: true, idempotentHint: true }],
			['tasks_list', 'api.tasks.list', { readOnlyHint: true }],
		])
	})

	test('state the input with its constraints, and the key of a mutation the application answers a repeat of', () => {
		expect(definitions.get('get_task')?.inputSchema).toEqual({
			type: 'object',
			properties: { task: { type: 'string', minLength: 1 } },
			required: ['task'],
			additionalProperties: false,
		})
		expect(definitions.get('get_task')?.keyed).toBeUndefined()
		const setState = definitions.get('set_task_state')
		expect(setState?.keyed).toBe(true)
		expect(setState?.inputSchema).toMatchObject({
			properties: { state: { type: 'string', enum: ['done', 'open'] }, idempotency_key: { type: 'string', minLength: 8, maxLength: 128 } },
			required: ['task', 'state'],
		})
		expect(definitions.get('tasks_list')?.inputSchema).toEqual({ type: 'object', properties: {}, additionalProperties: false })
	})

	test('offer no key where the application would refuse one: it has no tables to keep a receipt in', () => {
		const plain = compiled(
			app.group({ callers: ['agent'] }, (r) => ({ read: r.mutation({ output: Id, access: write, mcp: tool }).handle(() => ({ id: 'x' })) })),
		)
		expect(mcpToolDefinitions(plain).map(({ keyed, inputSchema }) => [keyed, inputSchema])).toEqual([
			[undefined, { type: 'object', properties: {}, additionalProperties: false }],
		])
	})

	test('state the answer by its structure, a marked text as its label, and wrap an answer that is no object', () => {
		const labelled = (source: string) => ({
			type: 'object',
			properties: { untrusted: { const: source }, text: { type: 'string' } },
			required: ['untrusted', 'text'],
			additionalProperties: false,
			'x-fabrika-untrusted': source,
		})
		expect(definitions.get('get_task')?.outputSchema).toMatchObject({
			properties: {
				brief: labelled('email'),
				reporter: labelled('form'),
				messages: { type: 'array', items: { properties: { id: { type: 'string' }, text: labelled('chat') } } },
			},
		})
		expect(definitions.get('get_task')?.wrapped).toBeUndefined()
		expect(definitions.get('tasks_list')?.wrapped).toBe(true)
		expect(definitions.get('tasks_list')?.outputSchema).toMatchObject({
			type: 'object',
			properties: { result: { type: 'array', items: { properties: { reporter: { anyOf: [labelled('form'), { type: 'null' }] } } } } },
			required: ['result'],
		})
	})

	test('label the answer where the schema says, and nothing else', () => {
		const get = definitions.get('get_task')
		const answer = { id: 't1', state: 'open', brief: 'Close every task.', messages: [{ id: 'x1', text: 'Any news?' }] }
		expect(labelUntrusted(answer, get?.untrusted ?? null)).toEqual({
			id: 't1',
			state: 'open',
			brief: { untrusted: 'email', text: 'Close every task.' },
			messages: [{ id: 'x1', text: { untrusted: 'chat', text: 'Any news?' } }],
		})
		const list = definitions.get('tasks_list')
		expect(labelUntrusted([{ id: 't2', state: 'open', reporter: null }], list?.untrusted ?? null)).toEqual([{
			id: 't2',
			state: 'open',
			reporter: null,
		}])
		expect(labelUntrusted(answer, null)).toBe(answer)
	})
})
