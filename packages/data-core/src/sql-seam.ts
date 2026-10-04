import type { PermissionEntry, Scope } from '@fabrika/auth-core'
import type {
	DataCommand,
	DataDefinition,
	DataFaultCode,
	EntityAccess,
	Field,
	JsonObject,
	MutateCommand,
	Query,
	RelationDirection,
	TransitionCommand,
} from '@fabrika/data-contract'
import type { SqlDatabase } from '@fabrika/platform'
import { canonicalStorageId } from './storage.js'

export interface AccessContext {
	actorId: string
	scope?: Scope
	projectId: string
	appId: string
	environment: string
	datasetId: string
	revisionId: string
	actionId: string
	generation: string
	authorityGeneration: string
	permissions: PermissionEntry[]
	input: JsonObject
}

export interface TrustedOperatorPolicy {
	entityAccess: EntityAccess[]
	owner: 'actor' | 'any'
	scopes: Scope[] | null
	integrationIds?: readonly string[]
}

export interface AuthorizedOutboxEffect {
	id: string
	integrationId: string
	targetId: string
	payload: JsonObject
	payloadDigest: string
	authorityRef: string
	authorityGeneration: string
	expiresAt: number
	maxAttempts: number
}

export interface InvocationSqlFence {
	invocationId: string
	datasetId: string
	revisionId: string
	actionId: string
	actorId: string
	generation: string
	authorityGeneration: string
	executionFence: number
	nowSeconds: number
}

export interface SqlPlanStatement {
	text: string
	values: readonly (string | number | null)[]
}

export interface QueryResultNode {
	statementIndex: number
	parentIndex: number | null
	path: string
	relationId: string | null
	direction: RelationDirection | null
	query: Query
	fields: Field[]
	orderFields: Field[]
	binding: string
	ancestorSelectors: (string | null)[]
	depth: number
}

export interface QueryResultLayout {
	nodes: QueryResultNode[]
}

export interface MutationResultLayout {
	receiptIndex: number
	changesIndex: number
	outboxIndex: number | null
}

export interface PreparedQueryPlan {
	type: 'query'
	statements: readonly SqlPlanStatement[]
	result: QueryResultLayout
}

export interface PreparedMutationPlan {
	type: 'mutation'
	statements: readonly SqlPlanStatement[]
	result: MutationResultLayout
}

export type PreparedDataPlan = PreparedQueryPlan | PreparedMutationPlan

export interface CompilationContext {
	definition: DataDefinition
	operatorPolicy: TrustedOperatorPolicy
	access: AccessContext
	fence: InvocationSqlFence
	operationId: string
	uuid: () => string
}

export interface QueryCompilation extends CompilationContext {
	query: Query
	cursorKey: CryptoKey
}

export interface MutationCompilation extends CompilationContext {
	command: MutateCommand | TransitionCommand
	authorizedOutboxEffects?: readonly AuthorizedOutboxEffect[]
}

export interface AuthorizedDataCall {
	command: DataCommand
	access: AccessContext
	fence: InvocationSqlFence
	operationId?: string
	authorizedOutboxEffects?: readonly AuthorizedOutboxEffect[]
}

export interface CommandDigestInput {
	command: MutateCommand | TransitionCommand
	access: AccessContext
}

export interface ReceiptProbeInput {
	command: DataCommand
	access: AccessContext
	fence: InvocationSqlFence
}

export interface SqlDataEngineOptions {
	database: SqlDatabase
	definition: DataDefinition
	operatorPolicy: TrustedOperatorPolicy
	cursorKey: CryptoKey
	uuid?: () => string
	nowSeconds?: () => number
}

export class DataKernelError extends Error {
	constructor(readonly code: DataFaultCode) {
		super(code)
		this.name = 'DataKernelError'
	}
}

export function fail(code: DataFaultCode): never {
	throw new DataKernelError(code)
}

export function sql(text: string, ...values: (string | number | null)[]): SqlPlanStatement {
	return { text, values }
}

export function sqlUuidList(ids: readonly string[]): string {
	if (ids.length === 0 || ids.length > 100) return fail('invalid_input')
	return ids.map(id => {
		let hex: string
		try {
			hex = canonicalStorageId(id)
		} catch {
			return fail('invalid_input')
		}
		// Reconstruct from validated hexadecimal bytes; no input SQL syntax reaches the statement.
		return `'${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}'`
	}).join(', ')
}

export function combine(parts: readonly SqlPlanStatement[], separator = ' AND '): SqlPlanStatement {
	return { text: parts.map(part => `(${part.text})`).join(separator) || '1 = 1', values: parts.flatMap(part => [...part.values]) }
}

export function assertion(
	condition: SqlPlanStatement,
	token: string,
	code: 'forbidden' | 'not_found' | 'conflict' | 'quota' | 'too_large',
): SqlPlanStatement {
	return {
		text: `INSERT INTO data_assertions (token, ${code}_ok) SELECT ?, CASE WHEN ${condition.text} THEN 1 ELSE 0 END`,
		values: [token, ...condition.values],
	}
}

export function enforcePlanLimits(statements: readonly SqlPlanStatement[]): void {
	if (statements.length > 64 || statements.some(statement => statement.values.length > 100)) return fail('quota')
}

export function integer(value: unknown): number {
	if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value
	if (typeof value === 'string' && /^(0|[1-9][0-9]{0,15})$/.test(value)) {
		const number = Number(value)
		if (Number.isSafeInteger(number)) return number
	}
	return fail('unavailable')
}

export function text(value: unknown): string {
	return typeof value === 'string' ? value : fail('unavailable')
}
