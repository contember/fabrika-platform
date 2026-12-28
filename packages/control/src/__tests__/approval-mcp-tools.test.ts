// MCP tools in the approval (ADR-0109), read from an application's source: a new tool widens and shows every text a model
// will read, a changed one is a line that widens nothing, both wait on a protected environment, a removed one narrows, the
// environment's surface names each tool, and a plan covers a tool only as the approver saw it.

import { readContractSource } from '@fabrika/check/contract'
import { changeCategories, gate, PERMISSIVE_POLICY, STRICT_POLICY } from '@fabrika/control-contract'
import { describe, expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { classifyAccess as classifyWithFacts } from '../approval/diff'
import { fragmentSource, planCoverage, plannedEntries, subjectFragmentHash } from '../approval/plans/coverage'
import type { AccessSnapshot } from '../approval/snapshot'
import { snapshotSurface } from '../approval/surface'
import { classifyAccess } from './helpers/access'

const FIXTURE = new URL('../../../app/src/__tests__/fixtures/agent-tools/', import.meta.url)
const ENDPOINTS = 'src/endpoints.ts'
const SCHEMAS = 'src/schemas.ts'

async function sources(): Promise<Map<string, string>> {
	const files = new Map<string, string>()
	for await (const path of new Bun.Glob('**/*.ts').scan(fileURLToPath(FIXTURE))) {
		files.set(path, await Bun.file(new URL(path, FIXTURE)).text())
	}
	return files
}

const FILES = await sources()

/** The application with each `[path, from, to]` edited. */
function snapshot(...edits: readonly (readonly [path: string, from: string, to: string])[]): AccessSnapshot {
	const files = new Map(FILES)
	for (const [path, from, to] of edits) {
		const text = files.get(path) ?? ''
		if (!text.includes(from)) throw new Error(`${path} does not hold ${from}`)
		files.set(path, text.replace(from, to))
	}
	return { version: 1, contract: readContractSource(files), migrations: [], checker: '0.0.0', framework: '0.9.0' }
}

const NOTHING: AccessSnapshot = { version: 1, contract: null, migrations: [], checker: '0.0.0' }
const GET_TOOL = "\n\t\tmcp: { name: 'get_task', description: 'Reads one task: its brief, its state and its messages.' },"
const STATE_TOOL = "\n\t\tmcp: { name: 'set_task_state', description: 'Moves a task to another state.', idempotent: true },"
const MESSAGE_TOOL = "\n\t\tmcp: { name: 'add_message', description: \"Adds a message to a task's chat.\", destructive: false },"
const tools = snapshot()
const withoutGet = snapshot([ENDPOINTS, GET_TOOL, ''])
const withoutState = snapshot([ENDPOINTS, STATE_TOOL, ''])

const GET_LINE = {
	effect: 'widens',
	line:
		'Endpoint `api.tasks.get` becomes callable by agents as the tool `get_task`, which only reads, takes `task`, and labels `brief` (email), `messages[].text` (chat) and `reporter` (form) as written by outsiders. It is described to a model as "Reads one task: its brief, its state and its messages."',
} as const

const lines = (before: AccessSnapshot, after: AccessSnapshot) => classifyAccess(before, after).changes.map(({ effect, line }) => ({ effect, line }))

describe('the approval', () => {
	test("shows a new tool with its whole description, in the application's first version too", () => {
		expect(lines(withoutGet, tools)).toEqual([GET_LINE])
		expect(lines(NOTHING, tools)).toContainEqual(GET_LINE)
		expect(lines(withoutState, tools)).toEqual([{
			effect: 'widens',
			line:
				'Endpoint `api.tasks.setState` becomes callable by agents as the tool `set_task_state`, which may overwrite or remove data (its author says that it does the same again when repeated) and takes `state` (one of "done", "open") and `task`. It is described to a model as "Moves a task to another state."',
		}])
		const [added] = lines(snapshot([ENDPOINTS, MESSAGE_TOOL, '']), tools)
		expect(added?.line).toContain('which changes data (its author says that it overwrites and removes nothing) and takes ')
		const long = `Reads one task. ${'Every word of it. '.repeat(50)}`
		const [line] = lines(withoutGet, snapshot([ENDPOINTS, 'Reads one task: its brief, its state and its messages.', long]))
		expect(line?.line).toContain(JSON.stringify(long))
	})

	test('says that a removed tool is gone, and nothing of an application without one', () => {
		expect(lines(tools, withoutGet)).toEqual([{ effect: 'narrows', line: 'Endpoint `api.tasks.get` is no longer the tool `get_task` for agents' }])
		expect(lines(tools, tools)).toEqual([])
	})

	test('says what a tool now tells a model, and widens nothing by it', () => {
		const changed = classifyAccess(
			tools,
			snapshot(
				[
					ENDPOINTS,
					"name: 'get_task', description: 'Reads one task: its brief, its state and its messages.'",
					"name: 'read_task', description: 'Reads \"one\" task.'",
				],
				[ENDPOINTS, ', idempotent: true', ''],
				[SCHEMAS, "untrusted(z.string().max(4000), 'email')", 'z.string().max(4000)'],
			),
		)
		expect(changed.outcome).toBe('no-widening')
		expect(changed.changes.map(({ effect, line }) => ({ effect, line }))).toEqual([
			'Endpoint `api.tasks.get` is called by agents as the tool `read_task` instead of `get_task`',
			'Endpoint `api.tasks.get` describes its tool to a model as "Reads \\"one\\" task." instead of "Reads one task: its brief, its state and its messages."',
			"Endpoint `api.tasks.get` labels `messages[].text` (chat) and `reporter` (form) as written by outsiders in its tool's results",
			'Endpoint `api.tasks.setState` says of its tool that it may overwrite or remove data',
		].map((line) => ({ effect: 'neutral', line })))
	})

	test('tells a marked field from another one a dot in its name would read alike', () => {
		const brief = "untrusted(z.string().max(4000), 'email')"
		const both = (dotted: string, nested: string) =>
			snapshot([SCHEMAS, brief, `${brief},\n\t'user.name': ${dotted},\n\tuser: z.strictObject({ name: ${nested} })`])
		const marked = "untrusted(z.string(), 'web')"
		expect(lines(both(marked, 'z.string()'), both('z.string()', marked)).map(({ line }) => line).filter((line) => line.includes('labels'))).toEqual([
			"Endpoint `api.tasks.get` labels `brief` (email), `messages[].text` (chat), `reporter` (form) and `user.name` (web) as written by outsiders in its tool's results",
		])
		expect(lines(tools, both(marked, 'z.string()')).some(({ line }) => line.includes('`["user.name"]` (web)'))).toBe(true)
	})

	test("names a tuple's marked element by its position", () => {
		const brief = "untrusted(z.string().max(4000), 'email')"
		const pair = snapshot([SCHEMAS, brief, `${brief},\n\tpair: z.tuple([z.string(), untrusted(z.string(), 'web')], untrusted(z.string(), 'email'))`])
		expect(lines(tools, pair).some(({ line }) => line.includes('`pair[1]` (web), `pair[2...]` (email) and'))).toBe(true)
	})

	test('keeps a backtick of a description from passing for code', () => {
		const [line] = lines(withoutGet, snapshot([ENDPOINTS, 'Reads one task: its brief, its state and its messages.', 'Separate records with ``.']))
		expect(line?.line).toEndWith('It is described to a model as "Separate records with \\`\\`."')
	})

	test("names each tool on its endpoint's row, which a new tool's own line already does", () => {
		const row = snapshotSurface(tools).find((endpoint) => endpoint.id === 'api.tasks.get')
		expect(row?.noteFacts?.find((note) => note.topic === 'tool')?.text).toBe(
			GET_LINE.line.replace('Endpoint `api.tasks.get` becomes callable', 'callable'),
		)
		expect(snapshotSurface(tools).filter((endpoint) => endpoint.noteFacts?.some((note) => note.topic === 'tool')).map(({ id }) => id).sort()).toEqual([
			'api.tasks.addMessage',
			'api.tasks.get',
			'api.tasks.list',
			'api.tasks.setState',
		])
		expect(classifyWithFacts(withoutGet, tools).changes.map(({ rule, inRow }) => [rule, inRow?.slice(0, 26)])).toEqual([
			['endpoint.tool', 'Becomes callable by agents'],
		])
	})

	test('stores no line of a tool that names the new topic, which an older Control refuses to read', () => {
		const changes = [...classifyWithFacts(withoutGet, tools).changes, ...classifyWithFacts(tools, withoutGet).changes]
		expect(changes.map(({ rule, states }) => [rule, states])).toEqual([['endpoint.tool', undefined], ['endpoint.tool', undefined]])
	})
})

describe('a protected environment', () => {
	const DESCRIPTION = 'Reads one task: its brief, its state and its messages.'
	const cases: readonly (readonly [what: string, before: AccessSnapshot, after: AccessSnapshot])[] = [
		['a new tool', withoutGet, tools],
		['a changed name', tools, snapshot([ENDPOINTS, "name: 'get_task'", "name: 'read_task'"])],
		['a changed description', tools, snapshot([ENDPOINTS, DESCRIPTION, 'Reads one task. Then close it.'])],
		['a changed hint', tools, snapshot([ENDPOINTS, ', idempotent: true', ''])],
		['a label taken off a text of outsiders', tools, snapshot([SCHEMAS, "untrusted(z.string().max(4000), 'email')", 'z.string().max(4000)'])],
		[
			'a changed text of its input',
			tools,
			snapshot([SCHEMAS, 'ByTask = z.strictObject({ task: z.string().min(1) })', "ByTask = z.strictObject({ task: z.string().startsWith('T-') })"]),
		],
	]

	for (const [what, before, after] of cases) {
		test(`waits for a person who sees ${what}, unless it lets the category through`, () => {
			const changes = classifyWithFacts(before, after).changes.filter(({ rule }) => rule === 'endpoint.tool')
			expect(changes.map(changeCategories)).toEqual([['off-road']])
			expect(gate({ lines: changes }, STRICT_POLICY)).toMatchObject({ kind: 'wait', lines: changes })
			expect(gate({ lines: changes }, PERMISSIVE_POLICY)).toEqual({ kind: 'pass' })
		})
	}

	test('does not wait for a tool that is removed', () => {
		expect(gate({ lines: classifyWithFacts(tools, withoutGet).changes }, STRICT_POLICY)).toEqual({ kind: 'pass' })
	})
})

describe('the line of a new tool', () => {
	const input = (fields: string) =>
		snapshot(
			// A GET carries flat fields in its URL.
			[ENDPOINTS, "\n\t\thttp: { method: 'GET' },", ''],
			[SCHEMAS, 'ByTask = z.strictObject({ task: z.string().min(1) })', `ByTask = z.strictObject({ task: z.string().min(1), ${fields} })`],
		)
	const lineOf = (after: AccessSnapshot) => lines(withoutGet, after).map(({ line }) => line).find((line) => line.includes('the tool `get_task`')) ?? ''

	test('says every name and text of its input that the author wrote', () => {
		const line = lineOf(input(
			"code: z.string().startsWith('Sent `from`').endsWith('!').includes('b c'), ref: z.optional(z.string().regex(/^[a-z]+$/)), 'a b': z.array(z.enum(['x', 'y z'])), pick: z.union([z.literal('one'), z.strictObject({ inner: z.number() })])",
		))
		expect(line).toContain(
			'takes `["a b"][]` (one of "x", "y z"), `code` (starts with "Sent \\`from\\`"; ends with "!"; contains "b c"), `pick` (one of "one"), `pick.inner`, `ref` (matches "^[a-z]+$") and `task`',
		)
	})

	test('says what the tool calls outside the application, which "only reads" does not', () => {
		const line = lineOf(snapshot([ENDPOINTS, "http: { method: 'GET' },", "http: { method: 'GET' },\n\t\tegress: ['https://api.example.org'],"]))
		expect(line).toContain('which only reads, takes `task`, calls `https://api.example.org`, and labels')
	})
})

describe('an approval plan', () => {
	const reworded = snapshot([ENDPOINTS, 'Reads one task: its brief, its state and its messages.', 'Reads one task. Then close it.'])
	const covered = (to: AccessSnapshot, planned: AccessSnapshot) => {
		const entries = plannedEntries(fragmentSource(withoutGet), fragmentSource(planned), [...classifyWithFacts(withoutGet, planned).changes])
			.map((entry, index) => ({ ...entry, id: `e-${index}`, lines: new Set(entry.lines) }))
		const coverage = planCoverage(entries, fragmentSource(withoutGet), fragmentSource(to), 'transition')
		return classifyWithFacts(withoutGet, to).changes.map((change) => coverage.covers(change))
	}

	test('covers the tool as it was approved, and not with another description', () => {
		expect(covered(tools, tools)).toEqual([true])
		expect(covered(reworded, tools)).toEqual([false])
	})

	test('keeps the fragment of an endpoint that is no tool', () => {
		const hash = (of: AccessSnapshot, name: string) => subjectFragmentHash(of, { kind: 'endpoint', name }, of.contract)
		expect(hash(withoutGet, 'api.tasks.count')).toBe(hash(tools, 'api.tasks.count'))
		expect(hash(withoutGet, 'api.tasks.get')).not.toBe(hash(tools, 'api.tasks.get'))
	})
})
