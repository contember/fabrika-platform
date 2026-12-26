// An application's MCP tools (ADR-0109): what a contract may declare, and the one derivation of the definitions the
// proxy serves at `/mcp` from it. The build measures them, the proxy lists them, and neither reads a schema of its own.

import type { ContractArtifact, EndpointRow, McpToolArtifact, OutputShape, SchemaShape, StringShape, UntrustedMarks } from './contract'

/** Where the proxy serves an application's tools: this path exactly, on the application's own host. */
export const MCP_PATH = '/mcp'

export const MCP_LIMITS = {
	/** The most tools one application declares. */
	tools: 64,
	/** The longest description of one tool, in characters. */
	description: 1024,
	/** The most the definitions of all tools take as UTF-8 JSON: the proxy holds them for every application it serves. */
	definitionBytes: 256 * 1024,
} as const

/** A tool's name: what the common MCP clients accept, and one spelling of each word. */
export const MCP_TOOL_NAME = /^[a-z][a-z0-9_]{2,63}$/

/**
 * Text an approver would not see or would see in another order: control, format (zero-width, bidirectional, tag) and
 * private-use characters, variation selectors and unpaired surrogates. A line break stays.
 */
const INVISIBLE = /(?!\n)[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Default_Ignorable_Code_Point}\u2028\u2029]/u

/** Why `description` is no tool description, or `null`: a model reads it, so the approver must see all of it. */
export function mcpDescriptionProblem(description: string): string | null {
	if (description.trim() === '') return 'is empty; it tells the model what the tool does'
	const length = [...description].length
	if (length > MCP_LIMITS.description) return `has ${length} characters, more than ${MCP_LIMITS.description}`
	return INVISIBLE.test(description) ? 'holds an invisible character, which the person approving it could not see' : null
}

/**
 * The first text of a tool's schemas an approver could not see all of, or `null`: a field's name, a value, or the words of
 * a check, with its invisible characters as escapes. The application writes each of them and a model reads them like the
 * description.
 */
export function mcpHiddenText(definition: McpToolDefinition): { readonly side: 'input' | 'output'; readonly text: string } | null {
	const input = hiddenText(definition.inputSchema)
	if (input !== null) return { side: 'input', text: input }
	const output = hiddenText(definition.outputSchema)
	return output === null ? null : { side: 'output', text: output }
}

function hiddenText(json: unknown): string | null {
	if (typeof json === 'string') return INVISIBLE.test(json) ? withoutHidden(json) : null
	if (typeof json !== 'object' || json === null) return null
	for (const [name, value] of Object.entries(json)) {
		const hidden = hiddenText(name) ?? hiddenText(value)
		if (hidden !== null) return hidden
	}
	return null
}

/** `text` with each invisible character as its escape, so a message shows where it stands. */
function withoutHidden(text: string): string {
	return [...text].map((char) => (INVISIBLE.test(char) ? `\\u{${(char.codePointAt(0) ?? 0).toString(16)}}` : char)).join('')
}

/** The field a tool of a mutation takes beside its input: sent as `Idempotency-Key`, never to the procedure's input. */
export const MCP_KEY_FIELD = 'idempotency_key'
export const MCP_KEY_LENGTH = { min: 8, max: 128 } as const
const MCP_KEY = /^[A-Za-z0-9._~:-]{8,128}$/

/** Whether `value` is a key a tool call may carry. */
export function isMcpKey(value: unknown): value is string {
	return typeof value === 'string' && MCP_KEY.test(value)
}

/** The keyword of a labelled text in a tool's output schema; its value is where the text came from. */
export const UNTRUSTED_KEYWORD = 'x-fabrika-untrusted'

/** A JSON Schema (draft 2020-12), as plain JSON. */
export interface JsonSchema {
	readonly [keyword: string]: unknown
}

/** One tool as the proxy lists and runs it. */
export interface McpToolDefinition {
	readonly name: string
	readonly description: string
	/** The endpoint a call becomes an ordinary request to. */
	readonly endpoint: string
	readonly inputSchema: JsonSchema
	readonly outputSchema: JsonSchema
	readonly annotations: McpToolAnnotations
	/** The endpoint answers a repeated request from its receipt (ADR-0078), so the tool takes `idempotency_key`. */
	readonly keyed?: true
	/** The endpoint answers no JSON object, so the tool's result is `{ result: <the answer> }`. */
	readonly wrapped?: true
	readonly untrusted?: UntrustedMarks
}

/** The hints of the MCP specification. A client may show them; none of them decides anything. */
export interface McpToolAnnotations {
	readonly readOnlyHint: boolean
	readonly destructiveHint?: boolean
	readonly idempotentHint?: boolean
}

/** The definitions of every tool the contract declares, by name; none for a contract without one. */
export function mcpToolDefinitions(artifact: ContractArtifact): McpToolDefinition[] {
	const rows = new Map(artifact.endpoints.map((row) => [row.id, row]))
	return Object.entries(artifact.mcpTools ?? {})
		.flatMap(([id, tool]) => {
			const row = rows.get(id)
			return row === undefined ? [] : [definitionOf(artifact, row, tool)]
		})
		.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

function definitionOf(artifact: ContractArtifact, row: EndpointRow, tool: McpToolArtifact): McpToolDefinition {
	const output = jsonOutput(row.output)
	const marks = tool.untrusted ?? null
	const keyed = answersFromReceipt(artifact, row)
	const answer = outputSchema(output, marks)
	const wrapped = output.type !== 'object'
	return {
		name: tool.name,
		description: tool.description,
		endpoint: row.id,
		inputSchema: toolInput(row.input, keyed),
		outputSchema: wrapped ? objectSchema({ result: answer }, maybeAbsent(output) ? [] : ['result']) : answer,
		annotations: row.kind === 'query'
			? { readOnlyHint: true }
			: { readOnlyHint: false, destructiveHint: tool.destructive !== false, idempotentHint: tool.idempotent === true },
		...(keyed ? { keyed: true } : {}),
		...(wrapped ? { wrapped: true } : {}),
		...(marks === null ? {} : { untrusted: marks }),
	}
}

/** The build refuses a tool whose endpoint answers a file or a redirect, so every other output is a schema. */
function jsonOutput(output: OutputShape | null): SchemaShape {
	return output === null || output.type === 'attachment' || output.type === 'redirect' || output.type === 'file' ? { type: 'null' } : output
}

/**
 * Whether the framework answers a repeated request of this endpoint from its receipt (ADR-0078): a mutation of an
 * application with tables, which keep the receipt too, that creates no scope. Any other one refuses the key. An answer the
 * receipt could not give again is no reason to offer it either.
 */
function answersFromReceipt(artifact: ContractArtifact, row: EndpointRow): boolean {
	const creates = row.requirement?.kind === 'action' && row.requirement.access.form === 'creates'
	return row.kind === 'mutation' && !creates && Object.keys(artifact.tables).length > 0 && isReplayable(jsonOutput(row.output))
}

/**
 * Whether each answer of `shape` reads back from its JSON as it was. An array's element left out is stored as `null`, which
 * its own schema refuses. A URL is trimmed where it is read, and the JSON of an answer may fit an option of a union that the
 * answer itself did not.
 */
function isReplayable(shape: SchemaShape, inUnion = false): boolean {
	const inside = (inner: SchemaShape) => isReplayable(inner, inUnion)
	switch (shape.type) {
		case 'string':
			return !(inUnion && shape.format === 'url')
		case 'array':
			return !maybeAbsent(shape.items) && inside(shape.items)
		case 'tuple':
			return [...shape.items, ...(shape.rest === null ? [] : [shape.rest])].every((item) => !maybeAbsent(item) && inside(item))
		case 'record':
			return inside(shape.key) && inside(shape.value)
		case 'object':
			return Object.values(shape.fields).every(inside)
		case 'optional':
		case 'nullable':
			return inside(shape.inner)
		case 'union':
			return shape.options.every((option) => isReplayable(option, true))
		default:
			return true
	}
}

// ── Marks ───────────────────────────────────────────────────────────────────────────────────────

function ownMarks(fields: UntrustedMarks['fields'], name: string): UntrustedMarks | null {
	return fields !== undefined && Object.hasOwn(fields, name) ? fields[name] ?? null : null
}

/** The marks of an object's field: its own, or those of every field. */
function fieldMarks(marks: UntrustedMarks | null, name: string): UntrustedMarks | null {
	return ownMarks(marks?.fields, name) ?? marks?.values ?? null
}

/** The marks of an array's element: a tuple's by its position, or those of every element after them. */
export function elementMarks(marks: UntrustedMarks | null, position: number): UntrustedMarks | null {
	const elements = marks?.elements ?? []
	return (position < elements.length ? elements[position] : marks?.items) ?? null
}

/** `value`, a JSON answer, with each marked text as `{ untrusted: <label>, text }`. */
export function labelUntrusted(value: unknown, marks: UntrustedMarks | null): unknown {
	if (marks === null) return value
	if (typeof value === 'string') return marks.source === undefined ? value : { untrusted: marks.source, text: value }
	if (Array.isArray(value)) return value.map((item, position) => labelUntrusted(item, elementMarks(marks, position)))
	if (typeof value !== 'object' || value === null) return value
	return Object.fromEntries(Object.entries(value).map(([name, field]) => [name, labelUntrusted(field, fieldMarks(marks, name))]))
}

// ── JSON Schema ─────────────────────────────────────────────────────────────────────────────────

/** What the model fills in: the procedure's input, and the key where the endpoint answers a repeat from its receipt. */
function toolInput(input: SchemaShape | null, keyed: boolean): JsonSchema {
	const schema = input === null ? objectSchema({}, []) : inputSchema(input)
	if (!keyed) return schema
	const properties = schema['properties']
	return {
		...schema,
		properties: {
			...(typeof properties === 'object' && properties !== null ? properties : {}),
			[MCP_KEY_FIELD]: {
				type: 'string',
				minLength: MCP_KEY_LENGTH.min,
				maxLength: MCP_KEY_LENGTH.max,
				pattern: MCP_KEY.source,
				description:
					'Repeat a call that got no answer with the same key and the same input: it runs once, and the repeat returns the first answer. Use a new key for every new call.',
			},
		},
	}
}

function objectSchema(properties: Readonly<Record<string, JsonSchema>>, required: readonly string[]): JsonSchema {
	return { type: 'object', properties, ...(required.length === 0 ? {} : { required }), additionalProperties: false }
}

/** An input with the constraints that guide the model. The application checks the input itself, by the same shape. */
function inputSchema(shape: SchemaShape): JsonSchema {
	return schemaOf(shape, null, { text: inputText, constrained: true })
}

/**
 * An answer by its structure alone. The application has checked every constraint already, and a client that checks them again
 * reads some differently: it counts a string's length in other units, and knows other URLs.
 */
function outputSchema(shape: SchemaShape, marks: UntrustedMarks | null): JsonSchema {
	return schemaOf(shape, marks, { text: () => ({ type: 'string' }), constrained: false })
}

interface Side {
	readonly text: (shape: StringShape) => JsonSchema
	readonly constrained: boolean
}

function schemaOf(shape: SchemaShape, marks: UntrustedMarks | null, side: Side): JsonSchema {
	switch (shape.type) {
		case 'string':
			return labelled(side.text(shape), marks)
		case 'enum':
			// JSON Schema has no empty enum and no repeated value.
			return shape.values.length === 0 ? NOTHING : labelled({ type: 'string', enum: [...new Set(shape.values)] }, marks)
		case 'literal': {
			if (shape.value === null) return { type: 'null' }
			const literal = { type: typeof shape.value, const: shape.value }
			return typeof shape.value === 'string' ? labelled(literal, marks) : literal
		}
		case 'token':
			return { type: 'string' }
		case 'number':
			return {
				type: shape.int ? 'integer' : 'number',
				...(!side.constrained || shape.min === null ? {} : { [shape.exclusiveMin ? 'exclusiveMinimum' : 'minimum']: shape.min }),
				...(!side.constrained || shape.max === null ? {} : { [shape.exclusiveMax ? 'exclusiveMaximum' : 'maximum']: shape.max }),
				...(!side.constrained || shape.multipleOf === null ? {} : stepOf(shape.multipleOf)),
			}
		case 'boolean':
		case 'null':
			return { type: shape.type }
		case 'array':
			return {
				type: 'array',
				items: elementSchema([], shape.items, marks, side) ?? {},
				...(!side.constrained || shape.minItems === null ? {} : { minItems: shape.minItems }),
				...(!side.constrained || shape.maxItems === null ? {} : { maxItems: shape.maxItems }),
			}
		case 'tuple': {
			const items = elementSchema(shape.items, shape.rest, marks, side)
			return {
				type: 'array',
				...(items === null ? {} : { items }),
				...(!side.constrained ? {} : { minItems: shape.items.map(maybeAbsent).lastIndexOf(false) + 1 }),
				...(!side.constrained || shape.rest !== null ? {} : { maxItems: shape.items.length }),
			}
		}
		case 'record': {
			// A field another option of a union marks by its name is marked here too.
			const named = Object.keys(marks?.fields ?? {}).map((name): [string, JsonSchema] => [name, schemaOf(shape.value, fieldMarks(marks, name), side)])
			// A record of an enum holds every one of its values.
			const required = side.constrained && shape.key.type === 'enum' && !maybeAbsent(shape.value) ? { required: [...new Set(shape.key.values)] } : {}
			return {
				type: 'object',
				...(named.length === 0 ? {} : { properties: Object.fromEntries(named) }),
				...(side.constrained ? { propertyNames: schemaOf(shape.key, null, side) } : {}),
				...required,
				additionalProperties: schemaOf(shape.value, marks?.values ?? null, side),
			}
		}
		case 'object': {
			const properties = Object.entries(shape.fields).map((
				[name, field],
			): [string, JsonSchema] => [name, schemaOf(field, fieldMarks(marks, name), side)])
			const required = Object.entries(shape.fields).filter(([, field]) => !maybeAbsent(field)).map(([name]) => name)
			return objectSchema(Object.fromEntries(properties), required)
		}
		case 'optional':
			return schemaOf(shape.inner, marks, side)
		case 'nullable':
			return anyOf([schemaOf(shape.inner, marks, side), { type: 'null' }])
		case 'union':
			return anyOf(shape.options.map((option) => schemaOf(option, marks, side)))
		case 'file':
			// The build refuses a tool whose endpoint takes or answers a file.
			return NOTHING
	}
}

/**
 * Any element of an array that begins with `first` and goes on with `rest`, or `null` for the empty tuple. It is one schema
 * for every position, `items`, because only that keyword reads alike in every draft; so where a union with a tuple marks a
 * position of its own, the schema admits each label the array may hold. An element left out is `null` in JSON.
 */
function elementSchema(first: readonly SchemaShape[], rest: SchemaShape | null, marks: UntrustedMarks | null, side: Side): JsonSchema | null {
	const positions = rest === null ? first.length : Math.max(first.length, marks?.elements?.length ?? 0) + 1
	const schemas = new Map<string, JsonSchema>()
	const add = (schema: JsonSchema) => schemas.set(JSON.stringify(schema), schema)
	for (let position = 0; position < positions; position += 1) {
		const shape = first[position] ?? rest
		if (shape === null) continue
		add(schemaOf(shape, elementMarks(marks, position), side))
		if (!side.constrained && maybeAbsent(shape)) add({ type: 'null' })
	}
	return schemas.size === 0 ? null : anyOf([...schemas.values()])
}

/** Whether a value of `shape` may be left out, as the application parses it: `z.string().optional().nullable()` may be too. */
function maybeAbsent(shape: SchemaShape): boolean {
	switch (shape.type) {
		case 'optional':
			return true
		case 'nullable':
			return maybeAbsent(shape.inner)
		case 'union':
			return shape.options.some(maybeAbsent)
		default:
			return false
	}
}

/** The schema no value fits. */
const NOTHING: JsonSchema = { not: {} }

function anyOf(schemas: readonly JsonSchema[]): JsonSchema {
	const [first = NOTHING, ...rest] = schemas
	return rest.length === 0 ? first : { anyOf: schemas }
}

/** A client divides as floating point, where 0.29 is no multiple of 0.01; only a whole step reads alike. */
function stepOf(step: number): JsonSchema {
	return Number.isInteger(step) ? { multipleOf: step } : { description: `a multiple of ${step}` }
}

/** A text's schema as `labelUntrusted` answers it. */
function labelled(text: JsonSchema, marks: UntrustedMarks | null): JsonSchema {
	if (marks?.source === undefined) return text
	return { ...objectSchema({ untrusted: { const: marks.source }, text }, ['untrusted', 'text']), [UNTRUSTED_KEYWORD]: marks.source }
}

/** Each format in words. */
const FORMATS: Readonly<Record<NonNullable<StringShape['format']>, string>> = {
	uuid: 'a UUID',
	email: 'an e-mail address',
	url: 'an absolute URL',
	datetime: 'an ISO 8601 date and time in UTC',
	date: 'an ISO 8601 date',
	time: 'an ISO 8601 time without an offset',
	duration: 'an ISO 8601 duration',
}

/** An example where a person would write the format in another way. */
const EXAMPLES: Partial<typeof FORMATS> = {
	datetime: '2026-01-31T12:30:00Z',
	date: '2026-01-31',
	time: '12:30:00',
	duration: 'PT1H30M',
}

/**
 * A text of an input. JSON Schema reads its formats and patterns by rules of its own and counts characters where the
 * application counts UTF-16 units, so a client that checked them would refuse values the application takes, and a model has no
 * way around its client. The schema checks what no reading refuses wrongly and says the rest in words; the application checks
 * all of it, and names the field it refused.
 */
function inputText(shape: StringShape): JsonSchema {
	const { format, minLength, maxLength, pattern, startsWith, endsWith, includes } = shape
	const rules = [
		minLength === null || minLength < 2 ? null : `at least ${minLength} characters`,
		pattern === null ? null : `matches the regular expression ${pattern}`,
		startsWith === null ? null : `starts with ${JSON.stringify(startsWith)}`,
		endsWith === null ? null : `ends with ${JSON.stringify(endsWith)}`,
		includes === null ? null : `contains ${JSON.stringify(includes)}`,
	].filter((rule) => rule !== null)
	// Beside another rule the example could break it.
	const example = format === null || rules.length > 0 || maxLength !== null ? undefined : EXAMPLES[format]
	const words = [...(format === null ? [] : [example === undefined ? FORMATS[format] : `${FORMATS[format]}, such as ${example}`]), ...rules]
	return {
		type: 'string',
		...(minLength === null || minLength < 1 ? {} : { minLength: 1 }),
		...(maxLength === null ? {} : { maxLength }),
		...(words.length === 0 ? {} : { description: words.join('; ') }),
	}
}
