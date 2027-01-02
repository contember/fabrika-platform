// The parser of a `ContractArtifact` read back as JSON (the build's own output, a file Control stored). Every
// object is strict and every field required, so a value that is not exactly an artifact is refused, not coerced.

import {
	AGENT_CALLER,
	AGENT_SCOPE_KINDS,
	ANY_ORIGIN_KINDS,
	type ArrayShape,
	type AttachmentShape,
	BUILTIN_ROLE_KEYS,
	canonicalJson,
	clientCertificateProblem,
	type ColumnTestArtifact,
	type ConditionArtifact,
	CONTRACT_FORMAT,
	type ContractArtifact,
	CROSS_ORIGIN_KINDS,
	dimensionValuesProblem,
	displayNameProblem,
	type EndpointRow,
	FILE_RESPONSE_KINDS,
	fileKindsIn,
	isAnyOfList,
	isOwnWorkloadName,
	isRelayPath,
	JOB_MAILERS,
	JOB_SITE_PREFIX,
	LIVE_PREFIX,
	LOCALES,
	mailTemplateFormProblems,
	MAX_ANY_OF,
	MAX_CACHE_AGE_SECONDS,
	MAX_SERVICES,
	mayRequireLiveSession,
	type MessageKind,
	type NumberShape,
	type OutputShape,
	parseEgressEntry,
	PLATFORM_PATH_PREFIX,
	PUBLIC_EGRESS,
	type RecordShape,
	RELAY_CONTENT_TYPE,
	RELAY_ISSUER_ALGORITHMS,
	RELAY_MAX_BYTES,
	RELAY_METHODS,
	relayIssuerUrlProblem,
	type RelayMountArtifact,
	relaySite,
	type RowsTestArtifact,
	type SchemaShape,
	serviceProblem,
	SHARED_SHAPES_ENCODING,
	SIGN_OUT_REACHES,
	type StringShape,
	type TablePolicyArtifact,
	terminalIdentifyProblem,
	type TupleShape,
	type UntrustedMarks,
} from '@fabrika/auth-core'
import { inlineFileTypes, WORKER_BLOB_SOURCE } from '@fabrika/proxy-core/headers'
import { z } from 'zod/v4'
import { UNTRUSTED_SOURCE } from '../schema/untrusted-mark'
import { consentActionProblems } from './consent-actions'
import {
	ALTCHA_LIMITS,
	altchaSolvable,
	CHALLENGE_ACTION,
	CHALLENGE_PREFIX,
	challengePath,
	challengeRowId,
	JOB_LIMITS,
	joinPath,
	liveRows,
	PROCEDURE_LIMITS,
	PUSH_INBOX_LIMITS,
	PUSH_INBOX_PATH,
	PUSH_INBOX_ROW_ID,
	PUSH_PREFIX,
	PUSH_SUBSCRIPTION_LIMITS,
	PUSH_SUBSCRIPTION_PATH,
	PUSH_SUBSCRIPTION_ROW_ID,
	PUSH_WORKER_PATH,
	PUSH_WORKER_ROW_ID,
	RELAY_ISSUER_LIMITS,
	RELAY_LIMITS,
	RELAY_STEP_NAME,
	showsPeople,
} from './defaults'
import { mcpToolProblems } from './mcp-tools'
import { relationActionProblems } from './relation-actions'
import { roomProblems } from './rooms'
import { signOutProblems } from './sign-outs'
import { TOKEN_MAX_DAYS } from './token'
import { webhookSchemeSchema } from './webhook-scheme'

const name = z.string().min(1)
const nullableName = name.nullable()
const names = z.array(name)
const record = <T extends z.core.$ZodType>(value: T) => z.record(z.string().min(1), value)
/** A contract's actions are exact: IAM treats `*` as a pattern, which would widen every grant naming it. */
const action = name.refine((value) => !value.includes('*'), 'an action is exact; * is not an action')
const actions = z.array(action)
/** A file's object key starts with its kind: the framework keeps its own objects in the files bucket under this prefix. */
export const RESERVED_FILE_KIND_PREFIX = '__fabrika'
const fileKindName = name.refine(
	(kind) => !kind.startsWith(RESERVED_FILE_KIND_PREFIX),
	`a file kind name the framework reserves (${RESERVED_FILE_KIND_PREFIX}*)`,
)
/** IAM's own role keys win over an application role of the same key at resolution. */
const roleKey = name.refine((key) => !BUILTIN_ROLE_KEYS.includes(key), 'a built-in IAM role key is not a contract role name')

/** The marks of a tool's output. A tree without a source below it marks nothing, so it is refused. */
const untrustedMarksSchema: z.ZodType<UntrustedMarks> = z.lazy(() =>
	z.strictObject({
		source: z.enum({ ...UNTRUSTED_SOURCE, mixed: 'mixed' }).optional(),
		fields: z.record(z.string(), untrustedMarksSchema).refine((fields) => Object.keys(fields).length > 0, 'an empty fields is absent').optional(),
		elements: z.array(untrustedMarksSchema.nullable()).min(1).optional(),
		items: untrustedMarksSchema.optional(),
		values: untrustedMarksSchema.optional(),
	}).refine((marks) => Object.keys(marks).length > 0, 'marks nothing')
		// What follows the last marked element is unmarked already, unless `items` marks it.
		.refine((marks) => marks.items !== undefined || marks.elements?.at(-1) !== null, 'elements ends with an element that has a mark')
)

/**
 * The parser of a schema shape. Plain (`shared` null): every constraint present, null when unset, as `canonicalShape`
 * writes it. Shared, as `encodeArtifact` writes it: a null constraint is absent, and `{ type: 'shared', index }` is the
 * shape `shared[index]`, the same object wherever it is referenced. `shared` holds only the shapes parsed before, so a
 * reference reaches back only, and no shape contains itself.
 */
function shapeSchemaOf(shared: readonly SchemaShape[] | null): z.ZodType<SchemaShape> {
	const absentIsNull = shared !== null
	const nonNegative = orNull(z.int().nonnegative(), absentIsNull)
	const text = orNull(z.string(), absentIsNull)
	const bound = orNull(z.number(), absentIsNull)
	const stringShape = z.strictObject({
		type: z.literal('string'),
		format: orNull(z.enum(['uuid', 'email', 'url', 'datetime', 'date', 'time', 'duration']), absentIsNull),
		minLength: nonNegative,
		maxLength: nonNegative,
		pattern: text,
		startsWith: text,
		endsWith: text,
		includes: text,
	}) satisfies z.ZodType<StringShape>
	const numberShape = z.strictObject({
		type: z.literal('number'),
		int: z.boolean(),
		min: bound,
		exclusiveMin: z.boolean(),
		max: bound,
		exclusiveMax: z.boolean(),
		multipleOf: orNull(z.number().positive(), absentIsNull),
	}) satisfies z.ZodType<NumberShape>
	const forms = () =>
		[
			stringShape,
			numberShape,
			z.strictObject({ type: z.enum(['boolean', 'null']) }),
			z.strictObject({ type: z.literal('literal'), value: z.union([z.string(), z.number(), z.boolean(), z.null()]) }),
			z.strictObject({ type: z.literal('enum'), values: z.array(z.string()) }),
			z.strictObject({ type: z.literal('array'), items: shape, minItems: nonNegative, maxItems: nonNegative }) satisfies z.ZodType<ArrayShape>,
			z.strictObject({ type: z.literal('tuple'), items: z.array(shape), rest: orNull(shape, absentIsNull) }) satisfies z.ZodType<TupleShape>,
			z.strictObject({ type: z.literal('record'), key: shape, value: shape }) satisfies z.ZodType<RecordShape>,
			z.strictObject({ type: z.literal('object'), fields: z.record(z.string(), shape) }),
			z.strictObject({ type: z.literal('optional'), inner: shape }),
			z.strictObject({ type: z.literal('nullable'), inner: shape }),
			z.strictObject({ type: z.literal('union'), options: z.array(shape) }),
			z.strictObject({ type: z.literal('token'), purpose: name }),
			z.strictObject({ type: z.literal('file'), kind: z.string().min(1) }),
		] as const
	// Dispatched on `type`: one form per node, never a trial of each.
	const shape: z.ZodType<SchemaShape> = shared === null
		? z.lazy(() => z.discriminatedUnion('type', forms()))
		: z.lazy(() =>
			z.discriminatedUnion('type', [...forms(), z.strictObject({ type: z.literal('shared'), index: z.int().nonnegative() })]).transform(
				(written, context): SchemaShape => {
					if (written.type !== 'shared') return written
					const target = shared[written.index]
					if (target === undefined) {
						context.addIssue({ code: 'custom', message: `shape ${written.index} is not written before it is referenced` })
						return z.NEVER
					}
					return target
				},
			)
		)
	return shape
}

/** A constraint that is null when unset; absent stands for null where `absentIsNull`. */
function orNull<T extends z.ZodType>(schema: T, absentIsNull: boolean): z.ZodType<z.output<T> | null, z.input<T> | null | undefined> {
	return absentIsNull ? schema.nullable().default(null) : schema.nullable()
}

/** A `SchemaShape` read back as JSON. */
export const schemaShapeSchema: z.ZodType<SchemaShape> = shapeSchemaOf(null)

/** What a procedure answers: a schema shape, or an attachment's file. */
function outputShapeSchemaOf(shape: z.ZodType<SchemaShape>): z.ZodType<OutputShape> {
	const attachmentShape: z.ZodType<AttachmentShape> = z.strictObject({
		type: z.literal('attachment'),
		format: z.enum(['csv', 'xlsx']),
		filename: name,
		maxBytes: z.int().positive(),
		maxRows: z.int().positive(),
		columns: z.array(z.strictObject({ name: z.string(), shape })).min(1),
	})
	const redirectShape = z.strictObject({ type: z.literal('redirect'), origins: z.array(z.string().startsWith('https://')) })
	return z.union([shape, attachmentShape, redirectShape])
}

export const outputShapeSchema: z.ZodType<OutputShape> = outputShapeSchemaOf(schemaShapeSchema)

const caller = z.union([z.enum(['human', 'machine', 'agent', 'link']), z.templateLiteral(['app:', z.string().min(1)])])
const rpcCaller = z.enum(['human', 'machine', 'agent'])
/** The kinds an agent's grant can reach at all: its widest scope's (ADR-0090 §2). */
const AGENT_ROW_KINDS: readonly string[] = AGENT_SCOPE_KINDS.write

const accessForm = z.discriminatedUnion('form', [
	z.strictObject({ form: z.literal('over'), dimension: name }),
	z.strictObject({ form: z.literal('in'), dimension: name, from: name }),
	z.strictObject({ form: z.literal('on'), dimension: name, from: nullableName }),
	z.strictObject({ form: z.literal('creates'), dimension: name }),
	z.strictObject({ form: z.literal('app') }),
])

const capabilityForm = z.discriminatedUnion('form', [
	z.strictObject({ form: z.literal('over'), dimension: name }),
	z.strictObject({ form: z.literal('in'), dimension: name, from: name }),
	z.strictObject({ form: z.literal('on'), dimension: name, from: name }),
])

const requirement = z.discriminatedUnion('kind', [
	z.strictObject({ kind: z.literal('member') }),
	z.strictObject({ kind: z.literal('action'), action, access: accessForm }),
	z.strictObject({
		kind: z.literal('anyOf'),
		actions: z.tuple([action, action], action).refine(isAnyOfList, `two to ${MAX_ANY_OF} distinct actions, sorted`),
		access: z.strictObject({ form: z.literal('app') }),
	}),
	z.strictObject({
		kind: z.literal('capabilities'),
		capabilities: record(z.strictObject({ action, access: capabilityForm })).refine(
			(capabilities) => Object.keys(capabilities).length >= 2,
			'several capabilities are at least two',
		),
	}),
])

const endpointCacheSchema = z.union([
	z.literal('immutable'),
	z.strictObject({ maxAgeSeconds: z.int().min(1).max(MAX_CACHE_AGE_SECONDS) }),
])

const RELAY_PATH_RULE = `a relay serves <prefix>/* below a literal prefix of its own, outside ${PLATFORM_PATH_PREFIX}`

/** A content type of every row but a relay's, which alone admits any media type (ADR-0100). */
const contentType = name.refine((type) => type !== RELAY_CONTENT_TYPE, 'only a relay row admits any media type')

function rowBaseOf(shape: z.ZodType<SchemaShape>, output: z.ZodType<OutputShape>) {
	return {
		id: name,
		source: z.strictObject({ kind: z.enum(['mount', 'export', 'files', 'push']), name }),
		// `PUT`, `PATCH` and `DELETE` are a relay row's only.
		method: z.enum(['GET', 'POST']),
		path: z.string().startsWith('/'),
		admission: z.strictObject({ contentTypes: z.tuple([contentType], contentType), maxBytes: z.int().positive().nullable() }).nullable(),
		input: shape.nullable(),
		output: output.nullable(),
		response: z.enum(['file', 'inline-file']).optional(),
	}
}

/** An endpoint row whose schemas `shape` parses. */
function endpointRowOf(shape: z.ZodType<SchemaShape>): z.ZodType<EndpointRow> {
	const output = outputShapeSchemaOf(shape)
	const rowBase = rowBaseOf(shape, output)
	return z.union([
		// The framework's own rows; `superRefine` holds them to the one form `liveRows` writes.
		z.strictObject({
			...rowBase,
			source: z.strictObject({ kind: z.literal('live'), name }),
			kind: z.enum(['live', 'mutation']),
			callers: z.tuple([caller], caller),
			requirement,
		}),
		z.strictObject({
			...rowBase,
			kind: z.enum(['query', 'mutation', 'spa', 'upload', 'download']),
			callers: z.tuple([caller], caller),
			requirement,
			crossOrigin: z.literal('environment').optional(),
			session: z.literal('live').optional(),
		}).refine(
			(row) => row.session === undefined || (row.source.kind === 'mount' && mayRequireLiveSession(row)),
			"only a mount's query or mutation whose one caller is 'human', called from its own origin, requires a live session",
		),
		z.strictObject({
			...rowBase,
			kind: z.enum(['health', 'form', 'webhook', 'link-spa']),
			callers: z.tuple([]),
			requirement: z.null(),
			crossOrigin: z.enum(['environment', 'any']).optional(),
			authorization: z.literal('forward').optional(),
		}).refine((row) => row.authorization === undefined || row.kind === 'webhook', "only a webhook forwards the request's Authorization"),
		// A public procedure is a mount's procedure anyone calls: it admits a body and answers its output.
		z.strictObject({
			...rowBase,
			kind: z.literal('public'),
			source: z.strictObject({ kind: z.literal('mount'), name }),
			output,
			callers: z.tuple([]),
			requirement: z.null(),
			crossOrigin: z.enum(['environment', 'any']).optional(),
			cache: endpointCacheSchema.optional(),
		}).refine((row) => row.cache === undefined || row.method === 'GET', 'only a GET answer is cached'),
		// The framework's own GET that issues the ALTCHA challenge of the public procedure its source names: no body, no schemas.
		z.strictObject({
			...rowBase,
			kind: z.literal('public'),
			source: z.strictObject({ kind: z.literal('challenge'), name }),
			method: z.literal('GET'),
			admission: z.null(),
			input: z.null(),
			output: z.null(),
			callers: z.tuple([]),
			requirement: z.null(),
			crossOrigin: z.enum(['environment', 'any']).optional(),
		}),
		// A public SPA is a fixed static row: GET only, no body, no schemas.
		z.strictObject({
			...rowBase,
			kind: z.literal('public-spa'),
			method: z.literal('GET'),
			admission: z.null(),
			input: z.null(),
			output: z.null(),
			callers: z.tuple([]),
			requirement: z.null(),
		}),
		// A relay's row (ADR-0100): one method below its prefix, any media type up to its bound, its own Authorization forwarded.
		z.strictObject({
			...rowBase,
			kind: z.literal('relay'),
			source: z.strictObject({ kind: z.literal('mount'), name }),
			method: z.enum(RELAY_METHODS),
			path: z.string().refine(isRelayPath, RELAY_PATH_RULE),
			admission: z.strictObject({ contentTypes: z.tuple([z.literal(RELAY_CONTENT_TYPE)]), maxBytes: z.int().positive().max(RELAY_MAX_BYTES) }),
			input: z.null(),
			output: z.null(),
			callers: z.tuple([]),
			requirement: z.null(),
			authorization: z.literal('forward'),
		}),
	]).refine(
		// Only a procedure answers a stored file, and exactly when its output is one.
		(row) => (row.response !== undefined) === (row.output?.type === 'file') && (row.response === undefined || FILE_RESPONSE_KINDS.includes(row.kind)),
		'only a procedure whose output is a file answers a stored file',
	).refine(
		// Only an RPC procedure, a public procedure and a form open to another origin, and only the anonymous two to any (ADR-0022).
		(row) =>
			!('crossOrigin' in row) || row.crossOrigin === undefined
			|| (CROSS_ORIGIN_KINDS.includes(row.kind) && (row.crossOrigin !== 'any' || ANY_ORIGIN_KINDS.includes(row.kind))),
		'this endpoint kind cannot be called cross-origin',
	)
}

const scopeBinding = z.discriminatedUnion('kind', [
	z.strictObject({ kind: z.literal('app') }),
	z.strictObject({ kind: z.literal('dimension'), dimension: name }),
])

/** A form's rate, per minute, as the releases that declared forms (up to 0.5) bounded it. */
const formRate = z.int().positive().max(10_000)
const applicationVariable = z.string().regex(/^[A-Z][A-Z0-9_]*$/)
const bucket = z.int().positive().max(PROCEDURE_LIMITS.maxPerMinute).nullable()
const challenge = z.strictObject({ provider: z.literal('turnstile'), secret: applicationVariable, siteKey: applicationVariable.optional() })
const challengeActionSchema = z.string().regex(CHALLENGE_ACTION)
const procedureChallenge = z.discriminatedUnion('provider', [
	challenge.extend({ action: challengeActionSchema }),
	z.strictObject({
		provider: z.literal('altcha'),
		secret: applicationVariable,
		action: challengeActionSchema,
		cost: z.int().min(ALTCHA_LIMITS.minCost).max(ALTCHA_LIMITS.maxCost),
		maxAgeMs: z.int().min(ALTCHA_LIMITS.minMaxAgeMs).max(ALTCHA_LIMITS.maxMaxAgeMs),
	}).refine((challenge) => altchaSolvable(challenge.cost, challenge.maxAgeMs), 'a slow phone does not solve this challenge in time'),
])

/** An external token issuer of a relay (ADR-0100 "Issuers"), as `buildArtifact` writes it. */
const relayIssuer = z.strictObject({
	issuer: z.string().refine((value) => relayIssuerUrlProblem(value, 'issuer') === null, "an issuer is an 'https:' URL"),
	jwks: z.string().refine((value) => relayIssuerUrlProblem(value, 'jwks') === null, "an issuer's keys are at an 'https:' URL"),
	algorithms: z.array(z.enum(RELAY_ISSUER_ALGORITHMS)).nonempty().refine(
		(algorithms) => new Set(algorithms).size === algorithms.length,
		'an issuer names each algorithm once',
	),
	maxAgeMs: z.int().positive().max(RELAY_ISSUER_LIMITS.maxMaxAgeMs),
	keysUnavailable: z.literal('refuse').optional(),
})

/** The mounts, whose relay steps' schemas `shape` parses. */
const mountOf = (shape: z.ZodType<SchemaShape>) =>
	z.discriminatedUnion('kind', [
		z.strictObject({ kind: z.literal('rpc'), prefix: name, callers: z.array(rpcCaller), compatibility: z.literal('backward').optional() }),
		z.strictObject({
			kind: z.literal('link'),
			prefix: name,
			spa: name,
			dimension: name,
			grants: actions,
			issuedBy: action,
			maxDays: z.int().positive(),
		}),
		z.strictObject({ kind: z.literal('spa'), prefix: name, dir: name, public: z.array(applicationVariable).nonempty().optional() }),
		z.strictObject({ kind: z.literal('health'), path: name }),
		z.strictObject({
			kind: z.literal('form'),
			path: name,
			appendTo: name,
			rate: z.strictObject({ perClient: formRate.optional(), perForm: formRate.optional(), bytesPerHour: z.int().positive().optional() }).optional(),
			honeypot: name.optional(),
			challenge: challenge.optional(),
			then: name.optional(),
			files: z.record(name, z.strictObject({ collection: name, required: z.boolean() })).optional(),
		}),
		z.strictObject({
			kind: z.literal('webhook'),
			path: name,
			scheme: webhookSchemeSchema,
			boundTo: scopeBinding,
			actions,
			timeoutMs: z.int().positive().max(PROCEDURE_LIMITS.maxTimeoutMs),
		}),
		z.strictObject({
			kind: z.literal('relay'),
			prefix: z.string().refine((prefix) => isRelayPath(joinPath(prefix, '*')), RELAY_PATH_RULE),
			methods: z.array(z.enum(RELAY_METHODS)).nonempty().refine((methods) => new Set(methods).size === methods.length, 'a relay names each method once'),
			timeoutMs: z.int().positive().max(RELAY_LIMITS.maxTimeoutMs),
			steps: z.record(
				z.string().regex(RELAY_STEP_NAME),
				z.strictObject({ input: shape, output: shape, timeoutMs: z.int().positive().max(RELAY_LIMITS.step.maxTimeoutMs) })
					.refine((step) => step.input.type === 'object', "a step's input is an object")
					.refine(
						(step) => [step.input, step.output].every((schema) => fileKindsIn(schema).length === 0 && !holdsToken(schema)),
						"a step's input and output hold no file and no signed token",
					),
			).refine((steps) => Object.keys(steps).length > 0, 'a relay has at least one step'),
			issuers: z.record(z.string().regex(RELAY_STEP_NAME), relayIssuer)
				.refine(
					(issuers) => Object.keys(issuers).length > 0 && Object.keys(issuers).length <= RELAY_ISSUER_LIMITS.maxIssuers,
					`a relay that declares issuers names 1 to ${RELAY_ISSUER_LIMITS.maxIssuers}`,
				)
				.optional(),
		}),
	])

const cspSource = z.strictObject({ origin: name, purpose: name })

/** One action as its text (every release's form), or several distinct ones as a list of at least two. */
const tableAction = z.union([
	action,
	z.array(action).min(2).refine((list) => new Set(list).size === list.length, 'a table operation names each action once'),
])

const literal = z.union([z.string(), z.number().finite(), z.boolean()])
const ordered = z.union([literal, z.strictObject({ now: z.literal(true) })])

/** Exactly one operator per column test, as the policy parse reads it. */
const columnTest: z.ZodType<ColumnTestArtifact> = z.strictObject({
	eq: literal.optional(),
	notEq: literal.optional(),
	in: z.array(literal).nonempty().optional(),
	notIn: z.array(literal).nonempty().optional(),
	isNull: z.boolean().optional(),
	lt: ordered.optional(),
	lte: ordered.optional(),
	gt: ordered.optional(),
	gte: ordered.optional(),
}).refine((test) => Object.values(test).filter((value) => value !== undefined).length === 1, 'a column test states exactly one operator')

/** `some` or `none` of one table's rows: a condition of its own, or the test at the end of a path. */
const rowsTest: z.ZodType<RowsTestArtifact> = z.lazy(() =>
	z.union([
		z.strictObject({ some: z.record(name, condition).refine((rows) => Object.keys(rows).length === 1, 'some names exactly one table') }),
		z.strictObject({ none: z.record(name, condition).refine((rows) => Object.keys(rows).length === 1, 'none names exactly one table') }),
	])
)

const condition: z.ZodType<ConditionArtifact> = z.lazy(() =>
	z.union([
		z.strictObject({ allOf: z.array(condition).nonempty() }),
		z.strictObject({ anyOf: z.array(condition).nonempty() }),
		z.strictObject({ not: condition }),
		rowsTest,
		z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*){0,3}$/), z.union([columnTest, rowsTest])).refine(
			(tests) =>
				Object.keys(tests).length > 0 && !('allOf' in tests) && !('anyOf' in tests) && !('not' in tests) && !('some' in tests)
				&& !('none' in tests),
			'a condition tests at least one column',
		),
	])
)

const tablePolicy: z.ZodType<TablePolicyArtifact> = z.strictObject({
	scope: z.discriminatedUnion('mode', [
		z.strictObject({
			mode: z.literal('dimension'),
			dimension: name,
			key: name,
			container: z.strictObject({ dimension: name, column: name }).nullable(),
		}),
		z.strictObject({ mode: z.literal('child'), parent: name, key: name, column: name, inherit: names }),
		z.strictObject({ mode: z.literal('inbox'), form: name }),
		z.strictObject({ mode: z.literal('reference'), reason: name }),
		z.strictObject({ mode: z.literal('app'), reason: name, key: name }),
	]),
	actions: z.strictObject({
		read: tableAction,
		insert: tableAction.nullable(),
		update: tableAction.nullable(),
		delete: tableAction.nullable(),
		appRead: z.array(action).nonempty().optional(),
		appCount: z.array(action).nonempty().optional(),
	}),
	insert: names,
	update: names,
	version: nullableName,
	createdBy: nullableName,
	columns: record(z.strictObject({ read: tableAction.optional(), write: tableAction.optional() })),
	files: z.record(name, name).optional(),
	view: z.literal(true).optional(),
	confers: record(z.strictObject({
		principal: name,
		node: name,
		expires: nullableName,
		when: condition.optional(),
		assign: z.strictObject({ maxDays: z.int().positive().nullable(), self: z.boolean() }).nullable(),
	})).optional(),
	when: z.record(action, condition).optional(),
	relationWhen: record(z.record(action, condition)).optional(),
	reveals: record(z.strictObject({
		to: name,
		actions: z.array(action).nonempty(),
		when: condition.optional(),
		assign: z.strictObject({ self: z.boolean() }).optional(),
	})).optional(),
	readThrough: z.record(name, name).optional(),
	writeThrough: z.record(name, z.array(action).nonempty()).optional(),
	memberReveals: record(z.strictObject({
		to: name,
		actions: z.array(action).nonempty(),
		when: condition.optional(),
		assign: z.strictObject({ self: z.boolean() }).optional(),
	})).optional(),
	access: record(
		z.strictObject({ view: name, row: name, principal: nullableName, member: nullableName }).refine(
			(access) => access.principal !== null || access.member !== null,
			'an access view binds the principal, a member node or both (ADR-0076)',
		),
	).optional(),
	live: z.strictObject({
		key: nullableName,
		nodes: z.array(z.strictObject({ dimension: name, column: name })),
		person: nullableName,
		version: z.strictObject({ column: name, unless: names.nonempty() }).nullable(),
		streams: z.array(z.strictObject({
			name,
			when: condition.nullable(),
			columns: names,
			kind: z.enum(['rows', 'published', 'columns']),
			readers: z.strictObject({ view: name, row: name, principal: name }).nullable(),
		})),
		access: z.array(z.strictObject({
			person: name,
			through: z.strictObject({ table: name, key: name, column: name }).nullable(),
			when: condition.nullable(),
			columns: names,
			tells: names.nonempty().optional(),
			expires: nullableName,
		})).nonempty().optional(),
	}).refine((live) => live.streams.length > 0 || live.access !== undefined, 'a table that tells nobody of a change has no live').optional(),
})

/** The names of the actions one mark stands on. */
const markedActions = actions.nonempty().refine((list) => list.every((entry, index) => index === 0 || (list[index - 1] ?? '') < entry), {
	message: 'lists distinct actions, sorted',
})

/** A contract artifact whose schemas `shape` parses. */
function artifactSchemaOf(shape: z.ZodType<SchemaShape>): z.ZodType<ContractArtifact> {
	return z.strictObject({
		format: z.literal(CONTRACT_FORMAT),
		app: name,
		dimensions: record(z.strictObject({
			in: nullableName,
			creator: nullableName,
			members: z.strictObject({ manage: action, list: action }).nullable(),
			directory: z.literal('labels').optional(),
			values: z.array(z.strictObject({ value: z.string(), label: z.string().optional() }))
				.refine((values) => dimensionValuesProblem(values) === null, { message: 'is not a list of values (dimensionValuesProblem)' })
				.optional(),
			valuesFrom: z.string().min(1).optional(),
		})),
		actions: z.record(action, z.string()),
		relationActions: markedActions.optional(),
		consentActions: markedActions.optional(),
		roles: z.record(
			roleKey,
			z.strictObject({
				grants: actions,
				member: z.strictObject({ scope: name, assignableBy: z.array(roleKey) }).nullable(),
				external: z.literal(true).optional(),
				via: record(actions.nonempty()).optional(),
			}).refine((role) => role.external !== true || role.member !== null, {
				path: ['external'],
				message: 'only a membership role admits external principals',
			}).refine((role) => role.via === undefined || role.external !== true, {
				path: ['via'],
				message: 'a relation holds actions through an internal role only, never an external one',
			}),
		),
		relations: record(z.strictObject({ dimension: name })).optional(),
		mounts: record(mountOf(shape)),
		files: record(z.strictObject({
			owner: name,
			read: action,
			write: action,
			delete: action,
			maxBytes: z.int().positive(),
			types: names,
			maxPerOwner: z.int().positive().nullable(),
			link: z.union([z.boolean(), z.array(name).nonempty()]),
			scan: z.literal(true).optional(),
		})),
		fileKinds: z.record(
			fileKindName,
			z.strictObject({ types: names, maxBytes: z.int().positive(), scan: z.literal(true).optional(), inline: z.literal(true).optional() }).refine(
				(kind) => kind.inline === undefined || kind.types.every((type) => inlineFileTypes('inline-file').includes(type)),
				'an inline kind admits only inert images and XML documents',
			),
		).optional(),
		jobs: record(z.strictObject({
			schedule: name,
			actions,
			scope: scopeBinding,
			timeoutMs: z.int().positive().max(JOB_LIMITS.maxTimeoutMs),
			retries: z.int().nonnegative(),
		})),
		exports: record(z.strictObject({ version: z.int().positive(), consumers: names, audience: name })),
		imports: record(z.strictObject({
			app: name,
			export: name,
			version: z.int().positive(),
			digest: name,
			procedures: names,
			usedBy: names,
			timeoutMs: z.int().positive().nullable(),
		})),
		services: record(z.strictObject({
			image: z.string(),
			port: z.int(),
			vcpu: z.number().nullable(),
			memoryMib: z.int().nullable(),
			maxInstances: z.int(),
			egress: z.array(z.string()),
		})).superRefine((services, context) => {
			if (Object.keys(services).length > MAX_SERVICES) {
				context.addIssue({ code: 'custom', message: `at most ${MAX_SERVICES} service` })
			}
			for (const [name, service] of Object.entries(services)) {
				const problem = serviceProblem(name, service)
				if (problem !== null) context.addIssue({ code: 'custom', path: [name], message: problem })
			}
		}).optional(),
		csp: z.strictObject({
			connectSrc: z.array(cspSource),
			imgSrc: z.array(cspSource),
			frameAncestors: z.array(cspSource),
			scriptSrc: z.array(cspSource).nonempty().optional(),
			frameSrc: z.array(cspSource).nonempty().optional(),
			styleSrc: z.array(cspSource).nonempty().optional(),
			fontSrc: z.array(cspSource).nonempty().optional(),
			workerSrc: z.tuple([z.strictObject({ origin: z.literal(WORKER_BLOB_SOURCE), purpose: z.string().min(1) })]).optional(),
			camera: z.strictObject({ purpose: z.string().min(1) }).optional(),
			wasm: z.strictObject({ purpose: z.string().min(1) }).optional(),
		}),
		tables: record(tablePolicy),
		endpoints: z.array(endpointRowOf(shape)).superRefine((rows, context) => {
			for (const [index, row] of rows.entries()) {
				if (row.source.kind !== 'export' && row.callers.some((caller) => caller.startsWith('app:'))) {
					context.addIssue({ code: 'custom', path: [index, 'callers'], message: 'an app:<id> caller reaches only an export row' })
				}
				if (row.source.kind === 'export' && row.requirement?.kind !== 'action') {
					context.addIssue({ code: 'custom', path: [index, 'requirement'], message: 'an export row requires an action' })
				}
				if (row.source.kind === 'export' && row.requirement?.kind === 'action' && row.requirement.access.form === 'app') {
					context.addIssue({ code: 'custom', path: [index, 'requirement'], message: 'an export row reads in one dimension, never app-wide' })
				}
			}
		}),
		reservedPrefixes: names,
		declared: record(z.strictObject({
			sql: z.enum(['read', 'write']).nullable(),
			unscoped: record(z.enum(['read', 'write'])),
			connect: names,
			issues: nullableName,
			then: name.optional(),
			mailer: z.enum(JOB_MAILERS).optional(),
			actions: actions.nonempty().optional(),
			kicks: z.array(name).nonempty().optional(),
			binds: name.optional(),
			signs: z.array(name).nonempty().optional(),
			egress: z.union([z.array(z.string().refine((origin) => parseEgressEntry(origin).ok)).nonempty(), z.literal(PUBLIC_EGRESS)]).optional(),
			services: z.array(name).nonempty().optional(),
			signsOut: z.enum(SIGN_OUT_REACHES).optional(),
			clientCertificates: record(z.strictObject({ cert: name, key: name, passphrase: name.optional(), ca: name.optional() }))
				.refine((certificates) => Object.keys(certificates).length > 0, 'an empty clientCertificates is absent')
				.optional(),
		})).superRefine((declared, context) => {
			for (const [site, reach] of Object.entries(declared)) {
				for (const [origin, variables] of Object.entries(reach.clientCertificates ?? {})) {
					const problem = clientCertificateProblem(reach.egress, origin, variables)
					if (problem !== null) context.addIssue({ code: 'custom', path: [site, 'clientCertificates', origin], message: problem })
				}
				if (reach.egress === PUBLIC_EGRESS && !site.startsWith(JOB_SITE_PREFIX)) {
					context.addIssue({ code: 'custom', path: [site, 'egress'], message: "egress: 'public' belongs to a cron job, keyed by job:<name>" })
				}
				if (reach.actions !== undefined && reach.services !== undefined) {
					context.addIssue({ code: 'custom', path: [site, 'services'], message: 'a public procedure calls no service' })
				}
				if (reach.actions !== undefined && !isOwnWorkloadName('public', site)) {
					context.addIssue({ code: 'custom', path: [site, 'actions'], message: 'workload actions belong to a public procedure, keyed by its endpoint id' })
				}
			}
		}).optional(),
		directories: record(z.strictObject({ dimension: name, lists: z.boolean() })).optional(),
		locale: z.enum(LOCALES).optional(),
		displayName: z.string().refine((value) => displayNameProblem(value) === null, 'not a display name').optional(),
		mail: z.strictObject({
			invitation: mailLocales('invitation'),
			enrollment: mailLocales('enrollment'),
			reset: mailLocales('reset'),
			signIn: mailLocales('signIn'),
		}).partial()
			.optional(),
		members: z.strictObject({ manage: action, list: action, signOut: action.optional() }).optional(),
		directory: z.literal('labels').optional(),
		terminal: z.strictObject({ identify: z.string().refine((path) => terminalIdentifyProblem(path) === null, 'not an identification path') })
			.optional(),
		notifications: z.literal(true).optional(),
		realtime: z.literal(true).optional(),
		rooms: record(z.strictObject({
			on: name,
			action,
			state: shape,
			expires: record(z.int()).optional(),
			showToExternal: z.literal('active').optional(),
		})).refine((rooms) => Object.keys(rooms).length > 0, 'rooms that are none are absent').optional(),
		online: z.strictObject({ action }).optional(),
		database: z.literal('owned').optional(),
		procedures: record(z.strictObject({
			rate: z.strictObject({
				perClient: bucket,
				perCaller: bucket,
				perEndpoint: bucket,
				bytesPerHour: z.int().positive().max(PROCEDURE_LIMITS.maxBytesPerHour).nullable(),
			}),
			challenge: procedureChallenge.nullable(),
			timeoutMs: z.int().positive().max(PROCEDURE_LIMITS.maxTimeoutMs),
			query: shape.optional(),
			changesStateOnGet: z.literal(true).optional(),
		})).optional(),
		tokens: record(z.strictObject({ claims: shape, maxDays: z.int().positive().max(TOKEN_MAX_DAYS) })).optional(),
		mcpTools: record(z.strictObject({
			name: z.string(),
			description: z.string(),
			destructive: z.boolean().optional(),
			idempotent: z.boolean().optional(),
			untrusted: untrustedMarksSchema.optional(),
		})).refine((tools) => Object.keys(tools).length > 0, 'an empty mcpTools is absent').optional(),
	}).superRefine((artifact, context) => {
		for (const { where, problem } of mcpToolProblems(artifact)) {
			context.addIssue({ code: 'custom', path: ['mcpTools'], message: `${where}: ${problem}` })
		}
		for (const { where, problem } of relationActionProblems(artifact)) {
			context.addIssue({ code: 'custom', path: ['relationActions'], message: `${where}: ${problem}` })
		}
		for (const { where, problem } of consentActionProblems(artifact)) {
			context.addIssue({ code: 'custom', path: ['consentActions'], message: `${where}: ${problem}` })
		}
		for (const { where, problem } of signOutProblems(artifact)) {
			context.addIssue({ code: 'custom', path: ['declared'], message: `${where} ${problem}` })
		}
		for (const row of artifact.endpoints) {
			if (row.callers.some((caller) => caller === AGENT_CALLER)) {
				const mount = row.source.kind === 'mount' ? artifact.mounts[row.source.name] : undefined
				if (mount?.kind !== 'rpc' || !mount.callers.some((caller) => caller === AGENT_CALLER) || !AGENT_ROW_KINDS.includes(row.kind)) {
					context.addIssue({
						code: 'custom',
						path: ['endpoints', artifact.endpoints.indexOf(row), 'callers'],
						message: 'an agent caller reaches only a procedure of an RPC mount that lists agent (ADR-0090)',
					})
				}
			}
			// A row answering a file of an inline kind shows it, every other row that answers a file downloads it.
			if (row.output?.type === 'file' && (row.response === 'inline-file') !== (artifact.fileKinds?.[row.output.kind]?.inline === true)) {
				context.addIssue({ code: 'custom', path: ['endpoints'], message: `'${row.id}' is inline-file exactly when its file kind is inline` })
			}
			// Only the application writes a file of an inline kind: an uploaded document could render as a page.
			const inline = row.input === null ? undefined : fileKindsIn(row.input).find((kind) => artifact.fileKinds?.[kind]?.inline === true)
			if (inline !== undefined) {
				context.addIssue({
					code: 'custom',
					path: ['endpoints', artifact.endpoints.indexOf(row)],
					message: `'${row.id}' takes a file of the inline kind '${inline}', which only the application writes`,
				})
			}
			if (row.kind === 'public' && row.source.kind !== 'challenge' && artifact.declared?.[row.id]?.actions === undefined) {
				context.addIssue({ code: 'custom', path: ['declared', row.id], message: 'a public procedure declares its workload actions' })
			}
			if (row.kind === 'relay' && artifact.mounts[row.source.name]?.kind !== 'relay') {
				context.addIssue({
					code: 'custom',
					path: ['endpoints', artifact.endpoints.indexOf(row)],
					message: `'${row.id}' is a relay row of no relay mount`,
				})
			}
		}
		for (const [name, mount] of Object.entries(artifact.mounts)) {
			if (mount.kind === 'relay') relayIssues(artifact, name, mount, (message, path) => context.addIssue({ code: 'custom', path, message }))
		}
		// Every ALTCHA challenge has exactly its own issuer, under its action, from the procedure's origins, with its own buckets.
		const rows = new Map(artifact.endpoints.map((row) => [row.id, row]))
		const issuers = artifact.endpoints.filter((row) => row.source.kind === 'challenge')
		for (const [id, rules] of Object.entries(artifact.procedures ?? {})) {
			if (rules.challenge?.provider !== 'altcha') continue
			const issuer = rows.get(challengeRowId(id))
			const procedure = rows.get(id)
			if (
				issuer === undefined || procedure === undefined || issuer.source.kind !== 'challenge' || issuer.source.name !== id
				|| issuer.path !== challengePath(rules.challenge.action) || issuer.crossOrigin !== procedure.crossOrigin
				|| artifact.procedures?.[issuer.id]?.challenge !== null
			) {
				context.addIssue({ code: 'custom', path: ['procedures', id, 'challenge'], message: 'an ALTCHA challenge has its own issuer row' })
			}
		}
		for (const issuer of issuers) {
			if (issuer.id !== challengeRowId(issuer.source.name) || artifact.procedures?.[issuer.source.name]?.challenge?.provider !== 'altcha') {
				context.addIssue({ code: 'custom', path: ['endpoints'], message: `'${issuer.id}' issues the challenge of no ALTCHA procedure` })
			}
		}
		if (issuers.length > 0 && !artifact.reservedPrefixes.includes(CHALLENGE_PREFIX)) {
			context.addIssue({ code: 'custom', path: ['reservedPrefixes'], message: `an issuer row reserves ${CHALLENGE_PREFIX}` })
		}
		// The push rows are the framework's, exactly as the build writes them, and exist exactly when notifications are declared.
		const pushRows = artifact.endpoints.filter((row) => row.source.kind === 'push')
		for (const row of pushRows) {
			if (!isPushWorkerRow(row) && !PUSH_POST_ROWS.some((expected) => isPushPostRow(row, expected))) {
				context.addIssue({ code: 'custom', path: ['endpoints'], message: `'${row.id}' is no push row the framework writes` })
			}
		}
		const pushIds = new Set(pushRows.map((row) => row.id))
		const complete = pushRows.length === 1 + PUSH_POST_ROWS.length && pushIds.has(PUSH_WORKER_ROW_ID)
			&& PUSH_POST_ROWS.every((expected) => pushIds.has(expected.id))
		if ((artifact.notifications === true) !== complete || (pushRows.length > 0 && !complete)) {
			context.addIssue({
				code: 'custom',
				path: ['notifications'],
				message: 'declared notifications have exactly the service worker, subscription and inbox rows',
			})
		}
		for (const expected of PUSH_POST_ROWS) {
			const rules = artifact.procedures?.[expected.id]
			if (rules === undefined && !pushIds.has(expected.id)) continue
			const rate = rules?.rate
			if (
				rate?.perClient !== null || rate.perCaller !== expected.perCaller || rate.perEndpoint !== null || rate.bytesPerHour !== null
				|| rules?.challenge !== null || rules.timeoutMs !== PROCEDURE_LIMITS.timeoutMs || rules.query !== undefined
				|| rules.changesStateOnGet !== undefined
			) {
				context.addIssue({ code: 'custom', path: ['procedures', expected.id], message: `'${expected.id}' has the framework's own rules, beside its row` })
			}
		}
		if (pushRows.length > 0 && !artifact.reservedPrefixes.includes(PUSH_PREFIX)) {
			context.addIssue({ code: 'custom', path: ['reservedPrefixes'], message: `a push row reserves ${PUSH_PREFIX}` })
		}
		const live = artifact.endpoints.filter((row) => row.source.kind === 'live').sort((a, b) => (a.id < b.id ? -1 : 1))
		if (canonicalJson(live) !== canonicalJson(artifact.realtime === true ? liveRows(artifact) : [])) {
			context.addIssue({
				code: 'custom',
				path: ['realtime'],
				message: "declared realtime has exactly the live connection's rows, as the framework writes them",
			})
		}
		for (const [where, problem] of roomProblems(artifact)) context.addIssue({ code: 'custom', path: ['rooms'], message: `${where}: ${problem}` })
		if (artifact.realtime !== true) {
			if (showsPeople(artifact)) context.addIssue({ code: 'custom', path: ['rooms'], message: 'only a contract with realtime has rooms or online' })
			for (const [table, policy] of Object.entries(artifact.tables)) {
				if (policy.live === undefined) continue
				context.addIssue({ code: 'custom', path: ['tables', table, 'live'], message: 'only a contract with realtime tells of a change' })
			}
		}
		if (artifact.realtime === true && !artifact.reservedPrefixes.includes(LIVE_PREFIX)) {
			context.addIssue({ code: 'custom', path: ['reservedPrefixes'], message: `realtime reserves ${LIVE_PREFIX}` })
		}
		// A declared service is called by a site, and a site calls only a declared service (ADR-0097).
		const called = new Set(Object.values(artifact.declared ?? {}).flatMap((reach) => reach.services ?? []))
		for (const name of called) {
			if (artifact.services?.[name] === undefined) {
				context.addIssue({ code: 'custom', path: ['declared'], message: `a site calls '${name}', which is no service of the contract` })
			}
		}
		for (const name of Object.keys(artifact.services ?? {})) {
			if (!called.has(name)) context.addIssue({ code: 'custom', path: ['services', name], message: 'a service no site calls' })
		}
		if ((artifact.csp.workerSrc !== undefined) !== issuers.length > 0) {
			context.addIssue({ code: 'custom', path: ['csp', 'workerSrc'], message: 'workerSrc admits the workers of an ALTCHA challenge, and only those' })
		}
	})
}

/**
 * A relay mount has exactly its rows, as `buildArtifact` writes them: one per method, `<mount>.<method>` at
 * `<prefix>/*`, each with one body bound; and its site `<mount>.relay`, its workload, holds its actions and declares
 * nothing but its egress.
 */
function relayIssues(
	artifact: ContractArtifact,
	name: string,
	mount: RelayMountArtifact,
	issue: (message: string, path: PropertyKey[]) => void,
): void {
	const rows = artifact.endpoints.filter((row) => row.source.kind === 'mount' && row.source.name === name)
	const path = joinPath(mount.prefix, '*')
	const expected = new Map(mount.methods.map((method) => [`${name}.${method.toLowerCase()}`, method]))
	const exact = rows.length === expected.size && new Set(rows.map((row) => row.id)).size === expected.size
		&& rows.every((row) => row.kind === 'relay' && expected.get(row.id) === row.method && row.path === path)
		&& new Set(rows.map((row) => row.admission?.maxBytes)).size === 1
	if (!exact) {
		issue(`relay '${name}' has exactly one row per method, '${name}.<method>' at '${path}', each with the same body bound`, ['mounts', name])
	}
	// A method the relay does not declare is refused under its prefix, never served by the root SPA.
	if (!artifact.reservedPrefixes.includes(mount.prefix)) {
		issue(`relay '${name}' reserves its prefix '${mount.prefix}'`, ['reservedPrefixes'])
	}
	for (const [other, otherMount] of Object.entries(artifact.mounts)) {
		const otherPath = 'prefix' in otherMount ? otherMount.prefix : otherMount.path
		const relation = other === name || otherPath === '/' ? null : relayNesting(mount.prefix, otherPath)
		if (relation !== null) issue(`relay '${name}' at '${mount.prefix}' ${relation} mount '${other}' ('${otherPath}')`, ['mounts', name])
	}
	for (const row of artifact.endpoints) {
		const relation = row.kind === 'public' ? relayNesting(mount.prefix, row.path) : null
		if (relation !== null) issue(`relay '${name}' at '${mount.prefix}' ${relation} the public row '${row.id}' ('${row.path}')`, ['mounts', name])
	}
	const site = relaySite(name)
	const reach = artifact.declared?.[site]
	if (!isOwnWorkloadName('public', site) || reach?.actions === undefined) {
		issue(`relay '${name}' declares its workload actions under '${site}'`, ['declared', site])
	} else if (
		reach.sql !== null || Object.keys(reach.unscoped).length > 0 || reach.connect.length > 0 || reach.issues !== null || reach.then !== undefined
		|| reach.mailer !== undefined || reach.kicks !== undefined || reach.binds !== undefined || reach.signs !== undefined || reach.services !== undefined
		|| reach.signsOut !== undefined || reach.egress === PUBLIC_EGRESS
	) {
		issue(`relay '${name}' declares only its actions and its egress`, ['declared', site])
	}
}

/**
 * How a relay's `prefix` meets another path: the same, under it, above it, or apart (`null`). A relay serves every path
 * under its prefix, so the build and this reader refuse any relation to another mount's path or a public row's.
 */
export function relayNesting(prefix: string, path: string): string | null {
	if (prefix === path) {
		return 'takes the path of'
	}
	if (prefix.startsWith(`${path}/`)) {
		return 'lies under'
	}
	return path.startsWith(`${prefix}/`) ? 'holds' : null
}

/** Whether a schema holds a signed token anywhere: a relay step's schemas never do, as the build refuses one there. */
function holdsToken(shape: SchemaShape): boolean {
	switch (shape.type) {
		case 'token':
			return true
		case 'array':
			return holdsToken(shape.items)
		case 'tuple':
			return shape.items.some(holdsToken) || (shape.rest !== null && holdsToken(shape.rest))
		case 'record':
			return holdsToken(shape.value)
		case 'object':
			return Object.values(shape.fields).some(holdsToken)
		case 'optional':
		case 'nullable':
			return holdsToken(shape.inner)
		case 'union':
			return shape.options.some(holdsToken)
		default:
			return false
	}
}

/** The service worker's row (ADR-0088), field for field as `buildArtifact` writes it. */
function isPushWorkerRow(row: EndpointRow): boolean {
	return row.id === PUSH_WORKER_ROW_ID && row.source.name === 'worker' && row.kind === 'query' && row.method === 'GET'
		&& row.path === PUSH_WORKER_PATH && row.admission === null && row.input === null && row.output === null
		&& row.callers.length === 1 && row.callers[0] === 'human' && row.requirement?.kind === 'member'
		&& row.crossOrigin === undefined && row.response === undefined
}

/** The framework's push rows a page or the worker posts JSON to, with their body limit and bucket per caller. */
const PUSH_POST_ROWS = [
	{ id: PUSH_SUBSCRIPTION_ROW_ID, name: 'subscription', path: PUSH_SUBSCRIPTION_PATH, ...PUSH_SUBSCRIPTION_LIMITS },
	{ id: PUSH_INBOX_ROW_ID, name: 'inbox', path: PUSH_INBOX_PATH, maxBytes: PUSH_INBOX_LIMITS.maxBytes, perCaller: PUSH_INBOX_LIMITS.perCaller },
] as const

/** The subscription or the inbox row (ADR-0088), field for field as `buildArtifact` writes it. */
function isPushPostRow(row: EndpointRow, expected: (typeof PUSH_POST_ROWS)[number]): boolean {
	return row.id === expected.id && row.source.name === expected.name && row.kind === 'mutation' && row.method === 'POST'
		&& row.path === expected.path && row.admission?.contentTypes.length === 1 && row.admission.contentTypes[0] === 'application/json'
		&& row.admission.maxBytes === expected.maxBytes && row.input === null && row.output === null
		&& row.callers.length === 1 && row.callers[0] === 'human' && row.requirement?.kind === 'member'
		&& row.crossOrigin === undefined && row.response === undefined
}

export const contractArtifactSchema: z.ZodType<ContractArtifact> = artifactSchemaOf(schemaShapeSchema)

function mailLocales(kind: MessageKind) {
	const template = z.strictObject({ subject: z.string(), text: z.string(), html: z.string().optional() }).superRefine((value, context) => {
		for (const message of mailTemplateFormProblems(kind, value)) context.addIssue({ code: 'custom', message })
	})
	return z.partialRecord(z.enum(LOCALES), template)
}

/** Parses JSON that should be a contract artifact; throws a `ZodError` naming every mismatch. */
export function parseContractArtifact(value: unknown): ContractArtifact {
	return contractArtifactSchema.parse(value)
}

/** Whether a stored artifact is in the shared encoding, which `parseEncodedArtifact` reads, rather than plain. */
export function isEncodedArtifact(value: unknown): boolean {
	return typeof value === 'object' && value !== null && 'encoding' in value
}

const encodedArtifactSchema = z.strictObject({ encoding: z.literal(SHARED_SHAPES_ENCODING), shapes: z.array(z.unknown()), artifact: z.unknown() })

/**
 * Parses an artifact in the shared encoding (`encodeArtifact`): each shared shape over the shapes written before it,
 * then the artifact over all of them. The result is the canonical artifact, its shared shapes one object each; throws a
 * `ZodError` naming every mismatch.
 */
export function parseEncodedArtifact(value: unknown): ContractArtifact {
	const encoded = encodedArtifactSchema.parse(value)
	const shapes: SchemaShape[] = []
	const shape = shapeSchemaOf(shapes)
	for (const written of encoded.shapes) {
		shapes.push(shape.parse(written))
	}
	return artifactSchemaOf(shape).parse(encoded.artifact)
}
