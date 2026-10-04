import { ExecutionContractError } from '@fabrika/provider-contract'
import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import { z } from 'zod'
import { decodeBase64, encodeBase64 } from './encoding'

export const SWARM_VM_PROVIDER_ID = 'swarmvm-execution'
export const BROKER_PROTOCOL = 1
export const CHUNK_BYTES = 12000
export const MAX_SOURCE_BYTES = 256000
export const MAX_ARTIFACT_BYTES = 1000000
export const TRANSPORT_BYTES = 65536
export const SOURCE_PATHS = Object.freeze(['src/app.ts', 'src/server.ts', 'src/app.test.ts', '.fabrika/intent/brief.md'])
export const CHECK_COMMAND = 'bun test src/app.test.ts && bun build src/server.ts --target=bun --outfile=/out/server.js'
export const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/)
export const uuidSchema = z.uuid().regex(/^[a-f0-9-]+$/)
export const imageSchema = z.string().max(512).regex(/^[a-z0-9./:_-]+@sha256:[a-f0-9]{64}$/)
export const recipeSchema = z.strictObject({
	image: imageSchema,
	command: z.literal(CHECK_COMMAND),
	network: z.literal('none'),
	uidContract: z.literal('non-root'),
	memory: z.enum(['128m', '256m', '512m']),
	cpus: z.enum(['0.5', '1', '2']),
	pids: z.number().int().min(16).max(128),
	format: z.literal(1),
})
const pathSchema = z.string().max(256).refine((path) => SOURCE_PATHS.includes(path))
export const checkSchema = z.strictObject({
	kind: z.literal('check'),
	recipe: recipeSchema,
	recipeDigest: sha256Schema,
	files: z.array(z.strictObject({
		path: pathSchema,
		content: z.string().refine((content) => {
			const bytes = new TextEncoder().encode(content)
			return !content.includes('\0') && bytes.length <= MAX_SOURCE_BYTES && new TextDecoder('utf-8', { fatal: true }).decode(bytes) === content
		}),
	})).length(4).refine((files) =>
		new Set(files.map((file) => file.path)).size === 4
		&& files.reduce((size, file) => size + new TextEncoder().encode(file.content).length, 0) <= MAX_SOURCE_BYTES
	),
	timeoutMs: z.number().int().min(1000).max(300000),
})
export type CheckInput = z.infer<typeof checkSchema>
export const swarmVmTargetSchema = z.strictObject({ poolBindingReference: uuidSchema })
export const swarmVmHandleSchema = z.strictObject({ reference: uuidSchema })
export type SwarmVmTarget = z.infer<typeof swarmVmTargetSchema>
export type SwarmVmHandle = z.infer<typeof swarmVmHandleSchema>
const absolutePath = z.string().max(256).regex(/^\/[A-Za-z0-9_./-]+$/).refine((path) => posix.normalize(path) === path && path !== '/')
export const swarmVmConfigSchema = z.strictObject({
	installationId: uuidSchema,
	poolBindingReference: uuidSchema,
	apiOrigin: z.string().max(2048).refine((value) => {
		try {
			const url = new URL(value)
			return ['http:', 'https:'].includes(url.protocol) && url.origin === value
		} catch {
			return false
		}
	}),
	apiToken: z.string().min(1).max(4096).regex(/^[\x21-\x7e]+$/),
	encryptionKey: z.instanceof(Uint8Array).refine((key) => key.length === 32).transform((key) => new Uint8Array(key)),
	brokerPath: absolutePath.refine((path) => path.startsWith('/opt/fabrika/')),
	brokerSha256: sha256Schema,
	brokerProtocol: z.literal(1),
	recipe: recipeSchema,
	recipeDigest: sha256Schema,
	leaseTtlSeconds: z.number().int().min(60).max(3600).default(600),
})
export type SwarmVmConfigInput = z.input<typeof swarmVmConfigSchema>
export type SwarmVmConfig = z.infer<typeof swarmVmConfigSchema>
export function hash(value: string | Uint8Array): string {
	return createHash('sha256').update(value).digest('hex')
}
export function parse<T>(schema: z.ZodType<T>, value: unknown): T {
	try {
		const result = schema.safeParse(value)
		if (result.success) return result.data
	} catch {}
	throw new ExecutionContractError('invalid-input')
}
export function parseJson(value: string): unknown {
	try {
		return JSON.parse(value)
	} catch {
		throw new ExecutionContractError('provider-refused')
	}
}
export function strictText(bytes: Uint8Array): string {
	try {
		return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
	} catch {
		throw new ExecutionContractError('invalid-input')
	}
}
const fileManifestSchema = z.strictObject({ path: pathSchema, bytes: z.number().int().min(0).max(MAX_SOURCE_BYTES), digest: sha256Schema })
export const manifestSchema = z.array(fileManifestSchema).length(4).refine((files) =>
	files.every((file, index) => file.path === SOURCE_PATHS[index])
	&& files.reduce((size, file) => size + file.bytes, 0) <= MAX_SOURCE_BYTES
)
const bindingSchema = z.strictObject({
	jobId: uuidSchema,
	sourceId: uuidSchema,
	inputHash: sha256Schema,
	sourceDigest: sha256Schema,
	recipeDigest: sha256Schema,
})
export type BrokerBinding = z.infer<typeof bindingSchema>
export const beginSchema = bindingSchema.extend({
	action: z.literal('begin'),
	files: manifestSchema,
	timeoutMs: z.number().int().min(1000).max(300000),
})
export const brokerRequestSchema = z.discriminatedUnion('action', [
	beginSchema,
	bindingSchema.extend({
		action: z.literal('putchunk'),
		fileIndex: z.number().int().min(0).max(3),
		chunkIndex: z.number().int().min(0).max(21),
		chunkDigest: sha256Schema,
		data: z.string().max(CHUNK_BYTES * 4 / 3),
	}),
	bindingSchema.extend({ action: z.literal('run') }),
	bindingSchema.extend({ action: z.literal('status') }),
	bindingSchema.extend({ action: z.literal('artifact'), offset: z.number().int().min(0).max(MAX_ARTIFACT_BYTES) }),
	bindingSchema.extend({ action: z.literal('terminate') }),
])
export type BrokerRequest = z.infer<typeof brokerRequestSchema>
export const brokerReceiptSchema = bindingSchema.extend({
	protocol: z.literal(1),
	action: z.enum(['begin', 'putchunk', 'run', 'status', 'artifact', 'terminate']),
	requestDigest: sha256Schema,
	brokerSha256: sha256Schema,
	image: imageSchema,
	uid: z.literal(2023),
	platformCredentialsAbsent: z.literal(true),
	state: z.enum(['ready', 'running', 'completed', 'unknown', 'terminated']),
	workloadClosed: z.boolean(),
	exitCode: z.number().int().min(0).max(255).nullable(),
	artifact: z.strictObject({ digest: sha256Schema, bytes: z.number().int().min(1).max(MAX_ARTIFACT_BYTES) }).nullable(),
	data: z.string().max(CHUNK_BYTES * 4 / 3).nullable(),
	offset: z.number().int().min(0).max(MAX_ARTIFACT_BYTES).nullable(),
}).superRefine((receipt, context) => {
	const completed = receipt.state === 'completed'
	const closed = completed || receipt.state === 'ready' || receipt.state === 'terminated'
	const terminal = completed
		? receipt.exitCode !== null && (receipt.exitCode === 0 ? receipt.artifact !== null : receipt.artifact === null)
		: receipt.exitCode === null && receipt.artifact === null
	const fragment = receipt.action === 'artifact'
		? completed && receipt.exitCode === 0 && receipt.data !== null && receipt.offset !== null
		: receipt.data === null && receipt.offset === null
	const action = receipt.action === 'begin' || receipt.action === 'putchunk'
		? receipt.state === 'ready'
		: receipt.action === 'terminate'
		? receipt.state === 'terminated' || receipt.state === 'unknown'
		: receipt.state !== 'terminated'
	if (receipt.workloadClosed !== closed || !terminal || !fragment || !action) {
		context.addIssue({ code: 'custom', message: 'Inconsistent broker receipt' })
	}
})
export type BrokerReceipt = z.infer<typeof brokerReceiptSchema>
export function beginRequest(reference: string, inputHash: string, input: CheckInput): z.infer<typeof beginSchema> {
	const files = SOURCE_PATHS.map((path) => {
		const file = input.files.find((file) => file.path === path)
		if (!file) throw new ExecutionContractError('invalid-input')
		const bytes = new TextEncoder().encode(file.content)
		return { path, bytes: bytes.length, digest: hash(bytes) }
	})
	return parse(beginSchema, {
		action: 'begin',
		jobId: reference,
		sourceId: reference,
		inputHash,
		sourceDigest: hash(JSON.stringify(files)),
		recipeDigest: input.recipeDigest,
		files,
		timeoutMs: input.timeoutMs,
	})
}
export function binding(begin: z.infer<typeof beginSchema>): BrokerBinding {
	return parse(bindingSchema, {
		jobId: begin.jobId,
		sourceId: begin.sourceId,
		inputHash: begin.inputHash,
		sourceDigest: begin.sourceDigest,
		recipeDigest: begin.recipeDigest,
	})
}
export function sourceChunks(begin: z.infer<typeof beginSchema>, input: CheckInput): BrokerRequest[] {
	const requests: BrokerRequest[] = []
	for (const [fileIndex, manifest] of begin.files.entries()) {
		const file = input.files.find((file) => file.path === manifest.path)
		if (!file) throw new ExecutionContractError('invalid-input')
		const bytes = new TextEncoder().encode(file.content)
		for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) {
			const chunk = bytes.slice(offset, offset + CHUNK_BYTES)
			requests.push(
				parse(brokerRequestSchema, {
					...binding(begin),
					action: 'putchunk',
					fileIndex,
					chunkIndex: offset / CHUNK_BYTES,
					chunkDigest: hash(chunk),
					data: encodeBase64(chunk),
				}),
			)
		}
	}
	return requests
}
export function brokerCommand(path: string, request: BrokerRequest): string[] {
	const command = [path, encodeBase64(new TextEncoder().encode(JSON.stringify(parse(brokerRequestSchema, request))))]
	if (new TextEncoder().encode(JSON.stringify({ command, timeoutSeconds: 600 })).length > TRANSPORT_BYTES) {
		throw new ExecutionContractError('invalid-input')
	}
	return command
}
export function validateReceipt(
	value: unknown,
	request: BrokerRequest,
	config: Pick<SwarmVmConfig, 'brokerSha256' | 'recipe' | 'recipeDigest'>,
): BrokerReceipt {
	const receipt = parse(brokerReceiptSchema, value)
	const keys: (keyof BrokerBinding)[] = ['jobId', 'sourceId', 'inputHash', 'sourceDigest', 'recipeDigest']
	for (const key of keys) {
		if (receipt[key] !== request[key]) throw new ExecutionContractError('ownership-mismatch')
	}
	if (
		receipt.action !== request.action || receipt.requestDigest !== hash(JSON.stringify(request)) || receipt.brokerSha256 !== config.brokerSha256
		|| receipt.image !== config.recipe.image || receipt.recipeDigest !== config.recipeDigest
	) throw new ExecutionContractError('incompatible')
	if (request.action === 'artifact' && receipt.offset !== request.offset) throw new ExecutionContractError('ownership-mismatch')
	return receipt
}
export function decodeChunk(data: string): Uint8Array<ArrayBuffer> {
	try {
		const bytes = decodeBase64(data)
		if (bytes.length <= CHUNK_BYTES) return bytes
	} catch {}
	throw new ExecutionContractError('invalid-input')
}
