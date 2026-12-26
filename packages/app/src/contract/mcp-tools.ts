// The MCP tools of a contract (ADR-0109): every rule an artifact's `mcpTools` keeps, in one list the build and the
// artifact parser both read. A rule here is one the proxy could not make good at a call. The size of the derived
// definitions is the build's alone: a derivation that grows must not make a stored contract unreadable.

import {
	AGENT_CALLER,
	compileEndpointTable,
	type ContractArtifact,
	type EndpointRow,
	MCP_KEY_FIELD,
	MCP_LIMITS,
	MCP_PATH,
	MCP_TOOL_NAME,
	mcpDescriptionProblem,
	mcpHiddenText,
	type McpToolArtifact,
	mcpToolDefinitions,
	planEndpoint,
} from '@fabrika/auth-core'
import { misreadScalar } from './url-scalar'

/** One tool of the contract and why the proxy could not serve it. */
export interface McpToolProblem {
	readonly where: string
	readonly problem: string
}

/** Every problem of the artifact's `mcpTools`; none when it declares none. */
export function mcpToolProblems(artifact: ContractArtifact): McpToolProblem[] {
	const tools = Object.entries(artifact.mcpTools ?? {})
	if (tools.length === 0) {
		return []
	}
	const problems: McpToolProblem[] = []
	const names = new Map<string, string>()
	for (const [id, tool] of tools) {
		const where = `procedure '${id}' mcp`
		const other = names.get(tool.name)
		if (other !== undefined) {
			problems.push({ where, problem: `its tool name '${tool.name}' is the name of '${other}' too (allowed: one tool per name)` })
		}
		names.set(tool.name, id)
		const row = artifact.endpoints.find((endpoint) => endpoint.id === id)
		const found = row === undefined ? ['names no procedure of the contract'] : [...toolProblems(tool, row), ...wireProblems(tool, row, artifact)]
		problems.push(...found.map((problem) => ({ where, problem })))
	}
	const over = tools[MCP_LIMITS.tools]
	if (over !== undefined) {
		problems.push({
			where: `procedure '${over[0]}' mcp`,
			problem: `is tool ${MCP_LIMITS.tools + 1} of ${tools.length}, and a contract declares at most ${MCP_LIMITS.tools}`,
		})
	}
	const taken = takesMcpPath(artifact)
	if (taken !== null) {
		problems.push({
			where: `endpoint '${taken.id}'`,
			problem: `serves ${MCP_PATH}, where the proxy serves the contract's tools in any letter case (allowed: another path)`,
		})
	}
	if (problems.length === 0) {
		for (const definition of mcpToolDefinitions(artifact)) {
			const hidden = mcpHiddenText(definition)
			if (hidden !== null) {
				problems.push({
					where: `procedure '${definition.endpoint}' mcp`,
					problem:
						`its ${hidden.side} holds an invisible character in '${hidden.text}', which the person approving it could not see (allowed: names, values and checks of visible characters)`,
				})
			}
		}
	}
	return problems
}

/** Why the proxy would not hold the definitions of the artifact's tools, or `null`. For the build alone. */
export function mcpSizeProblem(artifact: ContractArtifact): McpToolProblem | null {
	const bytes = new TextEncoder().encode(JSON.stringify(mcpToolDefinitions(artifact))).length
	return bytes <= MCP_LIMITS.definitionBytes ? null : {
		where: 'mcp',
		problem:
			`the tools' names, descriptions and schemas take ${bytes} bytes, more than ${MCP_LIMITS.definitionBytes} (allowed: fewer tools, or smaller schemas)`,
	}
}

/** What the declaration itself may say of this procedure. */
function toolProblems(tool: McpToolArtifact, row: EndpointRow): string[] {
	const problems: string[] = []
	if (!MCP_TOOL_NAME.test(tool.name)) {
		problems.push(`name '${tool.name}' is not a tool name (allowed: 3 to 64 lowercase letters, digits and '_', a letter first, such as 'tasks_list')`)
	}
	const description = mcpDescriptionProblem(tool.description)
	if (description !== null) {
		problems.push(`description ${description}`)
	}
	const hints = [tool.destructive, tool.idempotent]
	if (row.kind === 'mutation' ? hints.includes(undefined) : hints.some((hint) => hint !== undefined)) {
		problems.push(
			row.kind === 'mutation'
				? 'says neither whether the mutation is destructive nor whether it is idempotent'
				: 'declares destructive or idempotent, which only a mutation has: a query changes nothing',
		)
	}
	return problems
}

/** What keeps a call of the tool from being an ordinary request of an agent to this endpoint, or its answer from being a result. */
function wireProblems(tool: McpToolArtifact, row: EndpointRow, artifact: ContractArtifact): string[] {
	if (row.source.kind !== 'mount' || (row.kind !== 'query' && row.kind !== 'mutation')) {
		return ['is no procedure an agent calls (allowed: a query or a mutation of a group with callers)']
	}
	// Before the callers: such a procedure admits people alone, so advice to admit an agent would end at the next refusal.
	if (row.session === 'live') {
		return [
			"declares session: 'live', and an agent never comes with the session of a browser, so no agent could call the tool (allowed: a procedure without session)",
		]
	}
	if (!row.callers.includes(AGENT_CALLER)) {
		return [`its group does not admit '${AGENT_CALLER}' callers, so no agent could call the tool (allowed: callers: ['human', '${AGENT_CALLER}'])`]
	}
	const problems: string[] = []
	const input = row.input
	if (input !== null && input.type !== 'object') {
		problems.push('its input is not one object (allowed: z.strictObject({ … }))')
	}
	const types = row.admission?.contentTypes ?? ['application/json']
	if (types.includes('multipart/form-data')) {
		problems.push('takes a file, which a tool call does not carry')
	} else if (!types.includes('application/json')) {
		problems.push(`takes a body of ${types.join(', ')}, and a tool call sends JSON (allowed: no http.body)`)
	}
	if (input?.type === 'object' && Object.hasOwn(input.fields, MCP_KEY_FIELD)) {
		problems.push(`its input has a field '${MCP_KEY_FIELD}', the name of the tool's own argument for a repeated call (allowed: another name)`)
	}
	if (row.method === 'GET' && input?.type === 'object') {
		for (const [name, field] of Object.entries(input.fields)) {
			const misread = misreadScalar(field)
			if (misread !== undefined) {
				problems.push(
					`its input field '${name}' takes ${
						JSON.stringify(misread)
					}, which the URL of a GET gives back as another value (allowed: a field of one type, the texts of a union after its other options, or no http.method)`,
				)
			}
		}
	}
	if (artifact.procedures?.[row.id]?.query !== undefined) {
		problems.push('reads http.query beside its input, and a tool call carries one input (allowed: the fields in the input)')
	}
	const issues = artifact.declared?.[row.id]?.issues ?? null
	if (row.kind === 'query' && issues !== null) {
		problems.push(`is a query that issues share links of '${issues}', and the tool of a query says that it only reads (allowed: a mutation)`)
	}
	const output = row.output
	if (output?.type === 'attachment' || output?.type === 'file' || output?.type === 'redirect') {
		problems.push(`answers a ${output.type === 'redirect' ? 'redirect' : 'file'}, and a tool's result is JSON`)
	} else if (row.kind === 'mutation' && tool.untrusted !== undefined) {
		problems.push('is a mutation whose output holds an untrusted() text (allowed: answer the id, and read the text with a query)')
	}
	return problems
}

/** The endpoint that serves the tools' path. The root SPA's `/*` does not count: it answers only what nothing else claims. */
function takesMcpPath(artifact: ContractArtifact): EndpointRow | null {
	const table = compileEndpointTable(artifact)
	for (const method of ['POST', 'GET', 'DELETE', 'PUT', 'PATCH', 'HEAD', 'OPTIONS']) {
		for (const path of MCP_PATH_SPELLINGS) {
			const plan = planEndpoint(table, method, path)
			if (plan.outcome === 'endpoint' && plan.endpoint.path !== '/*') return plan.endpoint
		}
	}
	return null
}

/** The tools' path in every letter case: Caddy's matcher ignores it, so the proxy takes them all. */
const MCP_PATH_SPELLINGS = [...MCP_PATH].reduce<readonly string[]>(
	(starts, letter) => starts.flatMap((start) => [...new Set([letter, letter.toUpperCase()])].map((next) => start + next)),
	[''],
)
