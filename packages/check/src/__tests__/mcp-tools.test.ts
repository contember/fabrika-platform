// MCP tools and `untrusted()` texts read from source (ADR-0109): the reader reads the forms the evaluated module holds
// (`differential.test.ts` compares the fixture), and refuses every other one where it stands.

import { ContractError } from '@fabrika/app/contract'
import { describe, expect, test } from 'bun:test'
import { ContractSourceError, readContractSource } from '../contract'

const contractOf = (output: string, mcp = "{ name: 'read_desk', description: 'Reads the desk.' }") =>
	`import { defineApp, defineVocabulary } from '@fabrika/app/contract'
import { untrusted, z } from '@fabrika/app/schema'
import { z as zod } from 'zod/v4'

const vocabulary = defineVocabulary({ app: 'desk', dimensions: {}, actions: { 'work.read': 'Read' }, roles: { member: { grants: ['work.read'] } } })
const app = defineApp(vocabulary)
const Chat = untrusted(z.string(), 'chat')
export const Zod = zod.string()

const desk = app.group({ callers: ['agent'] }, (r) => ({
	read: r.query({ output: z.strictObject({ text: ${output} }), access: { action: 'work.read', app: true }, mcp: ${mcp} }).handle(() => ({ text: '' })),
}))

export const contract = app.contract((c) => ({ api: c.rpc('/api', { desk }) }))
`

const read = (source: string) => readContractSource(new Map([['fabrika.contract.ts', source]]), {})

/** The first refusal: a finding's position and words, or the build's problem. */
const refusal = (source: string): string => {
	try {
		read(source)
	} catch (error) {
		if (error instanceof ContractSourceError) {
			return error.findings.map((finding) => `${finding.column} ${finding.message} (${finding.allowed})`)[0] ?? ''
		}
		if (error instanceof ContractError) return error.problems[0] ?? ''
		throw error
	}
	return 'accepted'
}

const marks = (output: string) => read(contractOf(output)).mcpTools?.['api.desk.read']?.untrusted

describe('untrusted() in source', () => {
	test('is read around a schema, on a const and its later checks, on a zod schema and inside a list', () => {
		const chat = { fields: { text: { source: 'chat' as const } } }
		expect(marks("untrusted(z.string().max(10), 'chat')")).toEqual(chat)
		expect(marks('Chat')).toEqual(chat)
		expect(marks('Chat.max(10)')).toEqual(chat)
		expect(marks("untrusted(Zod, 'chat')")).toEqual(chat)
		expect(marks("z.optional(untrusted(z.email(), 'chat'))")).toEqual(chat)
		expect(marks('z.array(z.nullable(Chat))')).toEqual({ fields: { text: { items: { source: 'chat' } } } })
		expect(marks('z.string()')).toBeUndefined()
	})

	test('is refused in any other form, where it stands', () => {
		const one = "(untrusted(z.string().max(200), 'email'))"
		expect(refusal(contractOf("untrusted(z.string(), 'chat').max(10)"))).toBe(`49 untrusted used other than as one call ${one}`)
		expect(refusal(contractOf('untrusted'))).toBe("49 'untrusted' used as a value (untrusted.<builder>(…) calls only)")
		expect(refusal(contractOf("z.string().untrusted('chat')"))).toStartWith("49 'untrusted' is not in the supported schema subset")
		expect(refusal(contractOf("untrusted('chat')"))).toBe(
			"49 untrusted used other than as one call with a text schema and its source (untrusted(z.string(), 'email'))",
		)
		expect(refusal(contractOf("untrusted(z.number(), 'chat')"))).toBe(
			"49 untrusted() marks a text, not a number (untrusted(z.string(), '<source>') on each text)",
		)
		expect(refusal(contractOf("untrusted(z.string(), 'fax')"))).toBe(
			"49 'fax' is no source of an untrusted text (one of call, chat, email, file, form, web)",
		)
		expect(refusal(contractOf('untrusted(z.string())'))).toStartWith('49 untrusted()')
	})
})

describe('mcp in source', () => {
	test('is read as written and checked by the build, as the evaluated contract is', () => {
		expect(read(contractOf('z.string()')).mcpTools).toEqual({ 'api.desk.read': { name: 'read_desk', description: 'Reads the desk.' } })
		expect(refusal(contractOf('z.string()', "{ name: 'read desk', description: 'x' }"))).toStartWith("procedure 'api.desk.read' mcp: name 'read desk'")
		expect(refusal(contractOf('z.string()', "'read_desk'"))).toStartWith("procedure 'api.desk.read' mcp: is no tool")
		expect(refusal(contractOf('z.string()', "{ name: 'read_desk', description: 'x', idempotent: true }"))).toBe(
			"procedure 'api.desk.read' mcp: 'idempotent' is not a field here (allowed: name, description)",
		)
	})

	test('is refused on a procedure of defineContract', () => {
		const older = `import { defineContract } from '@fabrika/app/contract'
import { z } from 'zod/v4'

export const contract = defineContract(
	{ app: 'desk', dimensions: {}, actions: { 'work.read': 'Read' }, roles: { member: { grants: ['work.read'] } } },
	(c) => ({
		api: c.rpc('/api', { callers: ['agent'] }, {
			read: c.query({
				output: z.strictObject({ id: z.string() }),
				access: { action: 'work.read', app: true },
				mcp: { name: 'read_desk', description: 'Reads the desk.' },
			}),
		}),
	}),
)
`
		expect(refusal(older)).toBe(
			"procedure 'api.read': 'mcp' is not an option of c.query and c.mutation (allowed: input, output, access, actions, admission, limits, http, session)",
		)
	})
})
