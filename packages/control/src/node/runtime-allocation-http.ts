import type { HttpService } from '@fabrika/platform'
import type { ZeropsRuntimeAllocationReceipt, ZeropsRuntimeVersionAssignment } from '@fabrika/provider-zerops'
import { HttpZeropsRuntimeAllocationInventoryClient } from '@fabrika/source-zerops/recorded-allocation-transport'
import { z, ZodError } from 'zod'
import { readBoundedBody } from '../../../data-core/src/data-http'
import { ControlApiError, fail } from '../api/domain'
import type { Env } from '../env'
import { parseHostedDeliveryBindingsConfig } from '../hosted-delivery-binding'
import { parsePublishedDeploymentCallers } from '../published-deployment-transport'
import {
	RUNTIME_PREVIEW_PATH,
	RUNTIME_PROXY_ARTIFACT_BINDING_PATH,
	runtimeAllocationLookupSchema,
	runtimeAllocationRequestSchema,
	runtimePreviewCandidateSchema,
	runtimePreviewInspectionSchema,
	runtimePreviewRequestSchema,
	runtimeProxyArtifactBindingLookupSchema,
	runtimeVersionAssignmentLookupSchema,
} from '../runtime-preview-contract'
import type { RuntimePreviewPort, RuntimeVersionAssignmentLookup } from '../runtime-preview-contract'
import { zeropsControlApi } from './provider'
import { createControlRuntimeAllocations } from './runtime-allocations'
import { zeropsRuntimeNamespaceConfig } from './zerops-runtime-registry'
import { parseZeropsNativeRuntimeSelectionBridges } from './zerops-runtime-selection-native'

export function createRuntimeAllocationHttp(options: {
	readonly allocations: () => Promise<Awaited<ReturnType<typeof createControlRuntimeAllocations>>>
	readonly hostedBindings: () => string | undefined
	readonly callers: ReturnType<typeof parsePublishedDeploymentCallers>
	readonly forbiddenKeys: readonly string[]
	readonly preview?: () => Promise<RuntimePreviewPort>
	readonly versionAssignments?: {
		read(input: RuntimeVersionAssignmentLookup, signal: AbortSignal): Promise<{
			readonly allocation: ZeropsRuntimeAllocationReceipt
			readonly versionAssignment: ZeropsRuntimeVersionAssignment
		}>
	}
}): HttpService {
	const callers = parsePublishedDeploymentCallers(JSON.stringify(options.callers), options.forbiddenKeys)
	const registrations = callers.map(caller => ({ caller, keyDigest: crypto.subtle.digest('SHA-256', new TextEncoder().encode(caller.key)) }))
	const reply = (result: unknown, status = 200) => Response.json(result, { status, headers: { 'cache-control': 'no-store' } })
	return {
		async fetch(request) {
			try {
				const url = new URL(request.url), path = url.pathname
				if (
					![
						`${RUNTIME_PREVIEW_PATH}allocate`,
						`${RUNTIME_PREVIEW_PATH}inspect-allocation`,
						`${RUNTIME_PREVIEW_PATH}allocation`,
						RUNTIME_PROXY_ARTIFACT_BINDING_PATH,
						`${RUNTIME_PREVIEW_PATH}prepare`,
						`${RUNTIME_PREVIEW_PATH}inspect`,
					].includes(path)
					|| url.search
				) return reply({ error: 'not_found' }, 404)
				if (request.method !== 'POST') return reply({ error: 'method_not_allowed' }, 405)
				const key = /^Bearer (\S+)$/.exec(request.headers.get('authorization') ?? '')?.[1]
				if (key === undefined || key.length < 32 || key.length > 1024) return reply({ error: 'unauthorized' }, 401)
				const supplied = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key)))
				const authorized = []
				for (const registration of registrations) {
					const expected = new Uint8Array(await registration.keyDigest)
					let difference = 0
					for (const [index, byte] of expected.entries()) {
						const suppliedByte = supplied[index]
						if (suppliedByte === undefined) fail(401, 'invalid caller digest')
						difference |= byte ^ suppliedByte
					}
					if (difference === 0) authorized.push(registration.caller)
				}
				if (authorized.length === 0) return reply({ error: 'unauthorized' }, 401)
				if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') fail(400, 'JSON body required')
				const ingressSignal = AbortSignal.any([request.signal, AbortSignal.timeout(5000)])
				const bytes = await readBoundedBody(request.body, 16_384, ingressSignal)
				const body: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
				const previewAction = path === `${RUNTIME_PREVIEW_PATH}prepare` ? 'prepare' : path === `${RUNTIME_PREVIEW_PATH}inspect` ? 'inspect' : null
				const input = previewAction !== null ? runtimePreviewRequestSchema.parse(body) : path === RUNTIME_PROXY_ARTIFACT_BINDING_PATH
					? runtimeProxyArtifactBindingLookupSchema.parse(body)
					: path === `${RUNTIME_PREVIEW_PATH}allocation`
					? z.union([runtimeAllocationLookupSchema, runtimeVersionAssignmentLookupSchema]).parse(body)
					: runtimeAllocationRequestSchema.parse(body)
				const hosted = parseHostedDeliveryBindingsConfig(options.hostedBindings()).find(binding => binding.bindingId === input.bindingId)
				if (
					hosted === undefined || !authorized.some(caller =>
						caller.bindingId === input.bindingId
						&& caller.appId === hosted.registration.appId && caller.env === hosted.registration.env
					)
				) fail(403, 'runtime allocation scope refused')
				const signal = AbortSignal.any([request.signal, AbortSignal.timeout(120_000)])
				if (previewAction !== null) {
					if (options.preview === undefined) fail(503, 'runtime preview composition unavailable')
					const preview = await options.preview()
					const result = await preview[previewAction](runtimePreviewRequestSchema.parse(input), signal)
					return reply({
						result: previewAction === 'prepare' ? runtimePreviewCandidateSchema.parse(result) : runtimePreviewInspectionSchema.parse(result),
					})
				}
				if ('placementAttemptId' in input) {
					if (options.versionAssignments === undefined) fail(503, 'runtime assignment composition unavailable')
					const result = await options.versionAssignments.read(runtimeVersionAssignmentLookupSchema.parse(input), signal)
					const serialized = JSON.stringify({ result })
					if (new TextEncoder().encode(serialized).byteLength > 1_048_576) fail(503, 'runtime allocation response exceeds budget')
					return new Response(serialized, { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })
				}
				const allocations = await options.allocations()
				const result = path === RUNTIME_PROXY_ARTIFACT_BINDING_PATH
					? await allocations.resolveProxyArtifactBinding(runtimeProxyArtifactBindingLookupSchema.parse(input), signal)
					: path === `${RUNTIME_PREVIEW_PATH}allocation`
					? await allocations.read(runtimeAllocationLookupSchema.parse(input), signal)
					: path === `${RUNTIME_PREVIEW_PATH}allocate`
					? await allocations.allocate(runtimeAllocationRequestSchema.parse(input), signal)
					: await allocations.inspect(runtimeAllocationRequestSchema.parse(input), signal)
				const serialized = JSON.stringify({ result })
				if (new TextEncoder().encode(serialized).byteLength > 1_048_576) fail(503, 'runtime allocation response exceeds budget')
				return new Response(serialized, { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })
			} catch (error) {
				if (error instanceof ControlApiError) return reply({ error: error.type }, error.httpStatus)
				return reply(
					{ error: error instanceof ZodError || error instanceof SyntaxError ? 'invalid_input' : 'unavailable' },
					error instanceof ZodError || error instanceof SyntaxError ? 400 : 503,
				)
			}
		},
	}
}

export function runtimeAllocationConfig(options: {
	readonly env: Env
	readonly source: Record<string, string | undefined>
	readonly sourceDatabase: NonNullable<Parameters<typeof createControlRuntimeAllocations>[0]['sourceDatabase']>
	readonly allocations?: () => Promise<Awaited<ReturnType<typeof createControlRuntimeAllocations>>>
	readonly preview?: () => Promise<RuntimePreviewPort>
	readonly versionAssignments?: Parameters<typeof createRuntimeAllocationHttp>[0]['versionAssignments']
}): HttpService {
	const { env, source } = options
	const origin = source['FABRIKA_CONTROL_ZEROPS_SOURCE_ALLOCATION_INVENTORY_ORIGIN']
	const key = source['FABRIKA_CONTROL_ZEROPS_SOURCE_ALLOCATION_INVENTORY_KEY']
	const text = source['FABRIKA_CONTROL_RUNTIME_PREVIEW_CALLERS']
	if (origin === undefined || key === undefined || text === undefined || source['FABRIKA_CONTROL_ZEROPS_RUNTIME_ALLOCATION_TEMPLATES'] === undefined) {
		throw new Error('incomplete private runtime allocation configuration')
	}
	const forbidden = Object.entries(source).filter(([name, value]) =>
		/(?:KEY|SECRET|TOKEN)$/.test(name)
		&& name !== 'FABRIKA_CONTROL_ZEROPS_SOURCE_ALLOCATION_INVENTORY_KEY' && value !== undefined
	)
		.map(([, value]) => value).filter((value): value is string => value !== undefined)
	for (const name of ['FABRIKA_CONTROL_PUBLISHED_DEPLOYMENT_CALLERS', 'FABRIKA_CONTROL_RUNTIME_PUBLISHED_REGISTRATION_CALLERS']) {
		const group = source[name]
		if (group !== undefined) forbidden.push(...parsePublishedDeploymentCallers(group, []).map(caller => caller.key))
	}
	if (source['FABRIKA_CONTROL_ZEROPS_RUNTIME_PROBE_BRIDGES'] !== undefined) {
		forbidden.push(
			...parseZeropsNativeRuntimeSelectionBridges(
				JSON.parse(source['FABRIKA_CONTROL_ZEROPS_RUNTIME_PROBE_BRIDGES']),
			).flatMap(bridge => [bridge.relayKey, bridge.candidateProbeKey]),
		)
	}
	if (source['FABRIKA_CONTROL_ZEROPS_RUNTIME_SELECTION_CALLERS'] !== undefined) {
		forbidden.push(
			...z.array(z.object({ key: z.string() }).passthrough()).parse(
				JSON.parse(source['FABRIKA_CONTROL_ZEROPS_RUNTIME_SELECTION_CALLERS']),
			).map(caller => caller.key),
		)
	}
	if (forbidden.includes(key)) throw new Error('Source allocation inventory requires a separate credential')
	const callers = parsePublishedDeploymentCallers(text, [...forbidden, key])
	const allocations = options.allocations ?? createRuntimeAllocationProducer(options)
	return createRuntimeAllocationHttp({
		callers,
		forbiddenKeys: [...forbidden, key],
		hostedBindings: () => env.FABRIKA_CONTROL_HOSTED_BINDINGS,
		...(options.preview === undefined ? {} : { preview: options.preview }),
		...(options.versionAssignments === undefined ? {} : { versionAssignments: options.versionAssignments }),
		allocations,
	})
}

export function createRuntimeAllocationProducer(options: {
	readonly env: Env
	readonly source: Record<string, string | undefined>
	readonly sourceDatabase: Parameters<typeof createControlRuntimeAllocations>[0]['sourceDatabase']
}): () => ReturnType<typeof createControlRuntimeAllocations> {
	const origin = options.source['FABRIKA_CONTROL_ZEROPS_SOURCE_ALLOCATION_INVENTORY_ORIGIN']
	const key = options.source['FABRIKA_CONTROL_ZEROPS_SOURCE_ALLOCATION_INVENTORY_KEY']
	if (origin === undefined || key === undefined) throw new Error('Source allocation inventory configuration required')
	const inventory = new HttpZeropsRuntimeAllocationInventoryClient({ baseUrl: origin, readKey: key })
	let allocations: ReturnType<typeof createControlRuntimeAllocations> | undefined
	return () =>
		allocations ??= createControlRuntimeAllocations({
			sql: options.env.DB,
			repositories: options.env.REPOSITORIES,
			sourceDatabase: options.sourceDatabase,
			api: zeropsControlApi(options.source),
			inventory,
			hostedBindings: () => options.env.FABRIKA_CONTROL_HOSTED_BINDINGS,
			templates: () => options.source['FABRIKA_CONTROL_ZEROPS_RUNTIME_ALLOCATION_TEMPLATES'],
			namespaces: () => zeropsRuntimeNamespaceConfig(options.source),
		})
}
