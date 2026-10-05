import { z } from 'zod'
import { checkSchema, digestSchema, hash, uuidSchema } from './schemas'

const text = z.string().min(1).max(200)
const json = z.json()
export const workerBuildRequestSchema = z.object({
	reference: uuidSchema,
	projectId: uuidSchema,
	revisionId: uuidSchema,
	revisionDigest: digestSchema,
	compilationDigest: digestSchema,
	compilerReceiptDigest: digestSchema,
	checkReference: uuidSchema,
	checkInput: checkSchema,
	probe: z.object({ inspectionInput: json, enrollment: json, health: json }).strict(),
	configuration: z.object({
		mode: z.literal('full'),
		binding: json,
		definition: json,
		operatorPolicy: json,
		routes: json,
		issuer: text,
		audience: text,
		allowedOrigins: z.array(text).min(1).max(16),
		dataEndpoint: text,
		generatedOrigin: z.literal('https://generated.invalid'),
		privateCandidateHost: z.null(),
		candidatePlacement: z.null(),
		dataIamRegistrationId: text,
		integrationPlans: json,
	}).strict(),
}).strict().refine(value => new TextEncoder().encode(JSON.stringify(value)).byteLength <= 1_000_000)
export type WorkerBuildRequest = z.infer<typeof workerBuildRequestSchema>

export const workerBuildModuleSchema = z.enum(['trusted', 'generated', 'proxy', 'bootstrap'])
export const workerBuildModules: readonly z.infer<typeof workerBuildModuleSchema>[] = ['trusted', 'generated', 'proxy', 'bootstrap']
export const workerBuildOutputSchema = z.object({
	role: workerBuildModuleSchema,
	source: z.string().min(1).max(10_000_000),
	digest: digestSchema,
}).strict()
const workerBuildReceiptBaseSchema = z.object({
	reference: uuidSchema,
	requestDigest: digestSchema,
	brokerSourceDigest: digestSchema,
	catalogDigest: digestSchema,
	bunVersion: z.literal('1.3.14'),
	modules: z.array(workerBuildOutputSchema).length(4),
}).strict()
export const workerBuildReceiptSchema = workerBuildReceiptBaseSchema.refine(value => new Set(value.modules.map(module => module.role)).size === 4)
export type WorkerBuildReceipt = z.infer<typeof workerBuildReceiptSchema>
export const workerBuildResultSchema = workerBuildReceiptBaseSchema.omit({ modules: true }).extend({
	modules: z.array(workerBuildOutputSchema.omit({ source: true }).extend({ key: z.string().min(1).max(512) })).length(4),
}).strict().refine(value => new Set(value.modules.map(module => module.role)).size === 4)
export type WorkerBuildResult = z.infer<typeof workerBuildResultSchema>
export const workerBuildInspectionSchema = z.discriminatedUnion('state', [
	z.object({ state: z.literal('ready'), result: workerBuildResultSchema }).strict(),
	z.object({ state: z.enum(['not-found', 'pending', 'unknown', 'withdrawn']), result: z.null() }).strict(),
])
export type WorkerBuildInspection = z.infer<typeof workerBuildInspectionSchema>

export interface PrivateWorkerBuildClient {
	checkedSource(reference: string, signal: AbortSignal): Promise<z.infer<typeof checkSchema>>
	prepare(request: WorkerBuildRequest, signal: AbortSignal): Promise<WorkerBuildInspection>
	inspect(reference: string, signal: AbortSignal): Promise<WorkerBuildInspection>
}

export interface PrivateWorkerBuildBinding {
	readCheckedSource(key: string, reference: string): Promise<unknown>
	prepareWorkerBuild(key: string, request: WorkerBuildRequest): Promise<unknown>
	inspectWorkerBuild(key: string, reference: string): Promise<unknown>
}

export function createPrivateWorkerBuildClient(binding: PrivateWorkerBuildBinding, key: string): PrivateWorkerBuildClient {
	return {
		async checkedSource(reference, signal) {
			signal.throwIfAborted()
			return checkSchema.parse(await binding.readCheckedSource(key, uuidSchema.parse(reference)))
		},
		async prepare(request, signal) {
			signal.throwIfAborted()
			return workerBuildInspectionSchema.parse(await binding.prepareWorkerBuild(key, workerBuildRequestSchema.parse(request)))
		},
		async inspect(reference, signal) {
			signal.throwIfAborted()
			return workerBuildInspectionSchema.parse(await binding.inspectWorkerBuild(key, uuidSchema.parse(reference)))
		},
	}
}

export function workerBuildKey(installationId: string, reference: string, role: string): string {
	return `execution-cloudflare/${installationId}/worker-build/${reference}/${role}.js`
}

export async function workerBuildDigest(request: WorkerBuildRequest): Promise<string> {
	return hash(JSON.stringify(workerBuildRequestSchema.parse(request)))
}
