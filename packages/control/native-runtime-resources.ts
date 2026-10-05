import { D1DatabaseReference, DurableObjectReference, R2BucketReference, ServiceReference } from '@fabrika/provider-cloudflare'
import { z } from 'zod'

const name = (max: number, min = 1) => z.string().min(min).max(max).regex(/^[a-z0-9][a-z0-9-]*$/).refine(value => value.trim() === value)
const inventorySchema = z.object({
	accountId: z.string().length(32).regex(/^[a-f0-9]{32}$/),
	stage: name(63),
	scriptName: name(43),
	builder: z.object({
		name: name(43),
		rolloutDatabase: z.object({ id: z.string().uuid(), name: name(128) }).strict(),
		artifactBucketName: name(63, 3),
	}).strict(),
}).strict()
export type ControlNativeRuntimeResources = z.infer<typeof inventorySchema>

export function controlNativeRuntimeResources(input: {
	readonly inventory: string | undefined
	readonly scopes: string | undefined
	readonly accountId: string | undefined
	readonly stage: string
}): ControlNativeRuntimeResources | null {
	if (input.inventory === undefined && input.scopes === undefined) return null
	if (input.inventory === undefined || input.scopes === undefined) {
		throw new Error('native runtime scopes require their shared Builder resource inventory')
	}
	if (new TextEncoder().encode(input.inventory).byteLength > 16_384) throw new Error('native runtime resource inventory exceeds its byte budget')
	const raw: unknown = JSON.parse(input.inventory), resources = inventorySchema.parse(raw)
	const expectedOwnerName = input.stage === 'local' ? resources.scriptName : `${input.stage}-${resources.scriptName}`
	if (
		resources.accountId !== input.accountId || resources.stage !== input.stage || resources.builder.name !== expectedOwnerName
		|| resources.builder.rolloutDatabase.name !== `${resources.builder.name}-rollout`
		|| resources.builder.artifactBucketName !== `${resources.builder.name}-execution-artifacts`
	) throw new Error('native runtime resource inventory does not match its account, stage or Builder owner')
	return resources
}

export function controlNativeRuntimeResourceBindings(resources: ControlNativeRuntimeResources) {
	return {
		RUNTIME_ROLLOUT_DB: new D1DatabaseReference(resources.builder.rolloutDatabase),
		EXECUTION_ARTIFACTS: new R2BucketReference({ name: resources.builder.artifactBucketName }),
		RUNTIME_PROXY_SELECTIONS: new DurableObjectReference({ scriptName: resources.scriptName, className: 'NativeRuntimeProxySelection' }),
		RUNTIME_PROBE_ROUTING: new DurableObjectReference({ scriptName: resources.scriptName, className: 'NativeRuntimeProbeRouting' }),
		RUNTIME_PUBLISHED_ARTIFACTS: new ServiceReference(resources.scriptName),
	}
}
