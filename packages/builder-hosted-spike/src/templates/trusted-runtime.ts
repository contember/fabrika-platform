import { type DataServiceOptions, type FrontdoorOptions, integrationSchema, operatorPolicySchema } from '@fabrika/data-core'
import { z } from 'zod'
import type { ZeropsCandidateIdentity } from '../../../provider-zerops/src/candidate-verifier'
import type { ZeropsProxyArtifactBinding } from '../../../provider-zerops/src/proxy-artifact-inspector'
import { parseZeropsCompiledCandidateProbe, type ZeropsCompiledCandidateProbe } from '../../../provider-zerops/src/trusted-startup'
import type { RepositoryFile } from './contracts'
import { trustedCandidateProbeFile } from './trusted-candidate-probe'

export const integrationSecretNameSchema = z.string().regex(/^FABRIKA_INTEGRATION_[A-Z][A-Z0-9_]{0,95}$/)
export const trustedIntegrationPlanSchema = integrationSchema.omit({ headers: true }).extend({
	headerBindings: z.array(
		z.object({
			name: integrationSchema.shape.headers.element.shape.name.refine(name => {
				const lower = name.toLowerCase()
				return !lower.startsWith('x-fabrika-') && !lower.startsWith('x-forwarded-') && !lower.startsWith('proxy-')
					&& !['set-cookie', 'content-type', 'accept-encoding', 'te', 'trailer', 'upgrade'].includes(lower)
			}),
			secretName: integrationSecretNameSchema,
		}).strict(),
	).max(32).refine(bindings => new Set(bindings.map(binding => binding.name.toLowerCase())).size === bindings.length),
}).strict()
export const trustedIntegrationPlansSchema = z.array(trustedIntegrationPlanSchema).max(64)
	.refine(plans => new Set(plans.map(plan => plan.id)).size === plans.length)
export type TrustedIntegrationPlan = z.infer<typeof trustedIntegrationPlanSchema>

export interface TrustedRuntimeConfiguration {
	mode: 'bootstrap' | 'full'
	binding: DataServiceOptions['binding']
	definition: DataServiceOptions['definition']
	operatorPolicy: DataServiceOptions['operatorPolicy']
	routes: FrontdoorOptions['routes']
	issuer: string
	audience: string
	allowedOrigins: readonly string[]
	dataEndpoint: string
	generatedOrigin: string
	privateCandidateHost: string | null
	candidatePlacement: Omit<ZeropsCandidateIdentity, 'sourceIdentity' | 'sourceDescriptorSha256' | 'trustedVersionId' | 'generatedVersionId'> | null
	dataIamRegistrationId: string
	integrationPlans: readonly TrustedIntegrationPlan[]
	proxyArtifactBinding?: ZeropsProxyArtifactBinding
	candidateProbe?: ZeropsCompiledCandidateProbe | null
}

export function trustedRuntimeFiles(input: TrustedRuntimeConfiguration, provider: 'cloudflare' | 'zerops'): RepositoryFile[] {
	const config = {
		...input,
		operatorPolicy: operatorPolicySchema.parse(input.operatorPolicy),
		integrationPlans: trustedIntegrationPlansSchema.parse(input.integrationPlans),
		candidateProbe: input.candidateProbe ? parseZeropsCompiledCandidateProbe(input.candidateProbe) : null,
	}
	return [
		{
			path: '.fabrika/runtime/config.ts',
			content: `${
				provider === 'zerops' ? "import type { ZeropsCompiledCandidateProbe } from '@fabrika/provider-zerops/trusted-startup'\n" : ''
			}import { validateDataDefinition } from '@fabrika/data-core'
import type { DataServiceOptions, FrontdoorOptions, TrustedIntegration } from '@fabrika/data-core'
export interface IntegrationPlan extends Omit<TrustedIntegration, 'headers'> { headerBindings: { name: string; secretName: string }[] }
const definitionInput: unknown = JSON.parse(${JSON.stringify(JSON.stringify(config.definition))})
export const definition = validateDataDefinition(definitionInput)
export const binding: DataServiceOptions['binding'] = ${JSON.stringify(config.binding)}
export const operatorPolicy: DataServiceOptions['operatorPolicy'] = ${JSON.stringify(config.operatorPolicy)}
export const routes: FrontdoorOptions['routes'] = ${JSON.stringify(config.routes)}
export const mode: 'bootstrap' | 'full' = ${JSON.stringify(config.mode)}
export const issuer: string = ${JSON.stringify(config.issuer)}
export const audience: string = ${JSON.stringify(config.audience)}
export const allowedOrigins: string[] = ${JSON.stringify(config.allowedOrigins)}
export const dataEndpoint: string = ${JSON.stringify(config.dataEndpoint)}
export const generatedOrigin: string = ${JSON.stringify(config.generatedOrigin)}
export const privateCandidateHost: string | null = ${JSON.stringify(config.privateCandidateHost)}
export const candidatePlacement = ${JSON.stringify(config.candidatePlacement)}
export const dataIamRegistrationId: string = ${JSON.stringify(config.dataIamRegistrationId)}
export const integrationPlans: readonly IntegrationPlan[] = ${JSON.stringify(config.integrationPlans)}
${
				provider === 'zerops'
					? `export const proxyArtifactBinding = ${JSON.stringify(config.proxyArtifactBinding ?? null)}
export const candidateProbe: ZeropsCompiledCandidateProbe | null = ${JSON.stringify(config.candidateProbe)}
`
					: ''
			}\
`,
		},
		{
			path: '.fabrika/runtime/trusted.ts',
			content: `import { TokenVerifier } from '@fabrika/auth'
import type { IamRpc, IamDataAuthorityRpc } from '@fabrika/auth'
import type { SqlDatabase } from '@fabrika/platform'
import { DataService, createIamDataAuthorizer, createTrustedFrontdoor, integrationSchema${
				config.mode === 'full' ? ', OutboxDispatcher' : ''
			} } from '@fabrika/data-core'
import type { GeneratedRuntime, IntegrationHttpTransport } from '@fabrika/data-core'
${
				config.mode === 'full'
					? "import { stableIdSchema } from '@fabrika/data-contract'\n"
					: ''
			}${
				config.mode === 'full'
					? "import { createCandidateDataHealth, createTrustedCandidateRuntimeProbe, type CandidateProbeOptions } from './candidate-probe'\n"
					: ''
			}import { binding, definition, operatorPolicy, routes, issuer, audience, allowedOrigins, dataIamRegistrationId, integrationPlans, mode } from './config'

export type IntegrationSecretReader = (name: string) => string | undefined
export function createIntegrationSecretReader(environment: object): IntegrationSecretReader {
	return name => {
		if (!/^FABRIKA_INTEGRATION_[A-Z][A-Z0-9_]{0,95}$/.test(name) || !Object.hasOwn(environment, name)) return undefined
		const value: unknown = Reflect.get(environment, name)
		return typeof value === 'string' ? value : undefined
	}
}
export async function createTrustedRuntime(database: SqlDatabase, iam: IamRpc, authority: IamDataAuthorityRpc, key: string, cursorKey: CryptoKey, runtime: GeneratedRuntime, readIntegrationSecret: IntegrationSecretReader = () => undefined, httpTransport?: IntegrationHttpTransport) {
	const integrations = integrationPlans.map(plan => {
		try {
			const { headerBindings, ...configuration } = plan
			return integrationSchema.parse({ ...configuration, headers: headerBindings.map(header => {
				const value = readIntegrationSecret(header.secretName)
				if (!value) throw new Error()
				return { name: header.name, value }
			}) })
		} catch { throw new Error('Integration configuration unavailable') }
	})
	const authorizer = createIamDataAuthorizer(authority, { registrationId: dataIamRegistrationId, secret: key })
	const service = new DataService({ database, binding, definition, operatorPolicy, cursorKey,
		authorizer, integrations })
	await service.initializeCustody()
	const verifier = new TokenVerifier(iam, issuer, audience)
	const sourceVerifier = { async verify(token: string) { const result = await verifier.verify(token); if (!result.ok && result.reason === 'unavailable') throw new Error('Authority unavailable'); return result.ok ? result.claims : null } }
	const frontdoor = mode === 'full' ? createTrustedFrontdoor({ definition, routes, sourceApp: binding.appId,
		sourceAudience: audience, allowedOrigins, dataService: service, runtime,
		verifier: sourceVerifier,
	}) : { async fetch(_request: Request) { return new Response('{"code":"forbidden"}', { status: 403 }) } }
${
				config.mode === 'full'
					? `	const dispatcher = new OutboxDispatcher({ database, binding, definition, operatorPolicy, authorizer, integrations, httpTransport })
	async function scanPending(): Promise<void> {
		const { results } = await database.prepare("SELECT id FROM data_outbox_events WHERE dataset_id = ? AND revision_id = ? AND status = 'pending' AND expires_at > ? AND cancel_requested = 0 ORDER BY id LIMIT 32")
			.bind(binding.datasetId, binding.revisionId, Math.floor(Date.now() / 1000)).all<unknown>()
		for (const row of results) {
			if (typeof row !== 'object' || row === null || Array.isArray(row) || !Object.hasOwn(row, 'id') || Object.keys(row).length !== 1) throw new Error('Outbox unavailable')
			const id = stableIdSchema.parse(Reflect.get(row, 'id'))
			try { await dispatcher.dispatch(id) } catch {}
		}
	}
	let activeScan: Promise<void> | undefined
	function dispatchPending(): Promise<void> {
		if (!activeScan) activeScan = scanPending().finally(() => { activeScan = undefined })
		return activeScan
	}
	const dataHealth = createCandidateDataHealth(service)
	return { service, frontdoor, dispatcher, dispatchPending, data: { execute: dataHealth.execute },
		candidateRuntime: (options: CandidateProbeOptions) => createTrustedCandidateRuntimeProbe(service, runtime, sourceVerifier, options, dataHealth) }`
					: '\treturn { service, frontdoor, dispatcher: null }'
			}
}
`,
		},
		{
			path: '.fabrika/runtime/generated.ts',
			content: `import application from '../../src/server'
import { createGeneratedRuntimeHandler, createGeneratedDataClient } from '@fabrika/data-core'
import type { GeneratedDataTransport, GeneratedDataClient, GeneratedRuntimeInput } from '@fabrika/data-core'
const handler: { fetch(request: Request, data: GeneratedDataClient, input: GeneratedRuntimeInput['action']): Promise<Response> | Response } = application
export function generatedHandler(transport: GeneratedDataTransport) {
	return createGeneratedRuntimeHandler({ async invoke(input) {
		const data = createGeneratedDataClient({ invocationId: input.invocation.id, capability: input.invocation.capability, transport })
		return handler.fetch(input.request, data, input.action)
	} })
}
`,
		},
		provider === 'cloudflare' ? cloudflareEntry(config.mode) : bunEntry(config.mode),
		provider === 'cloudflare' ? cloudflareGeneratedEntry() : bunGeneratedEntry(),
		...(provider === 'zerops' && config.mode === 'full' ? [bunDispatchLoop()] : []),
		...(provider === 'zerops' && config.mode === 'full' ? [bunTrustedStartup()] : []),
		...(config.mode === 'full' ? [trustedCandidateProbeFile(provider)] : []),
	]
}

function cloudflareGeneratedEntry(): RepositoryFile {
	return {
		path: '.fabrika/runtime/generated-entry.ts',
		content: `import { generatedHandler } from './generated'
import type { GeneratedDataTransport } from '@fabrika/data-core'
export default { async fetch(request: Request, env: { DATA: GeneratedDataTransport; FABRIKA_VERSION: { id: string; tag: string; timestamp: string } }) {
	if (typeof env.FABRIKA_VERSION?.id !== 'string' || !env.FABRIKA_VERSION.id
		|| !/^[a-f0-9]{64}$/.test(env.FABRIKA_VERSION.tag)) return new Response(null, { status: 503 })
	const response = await generatedHandler(env.DATA).fetch(request)
	const headers = new Headers(response.headers)
	headers.set('x-fabrika-generated-version', env.FABRIKA_VERSION.id)
	headers.set('x-fabrika-generated-digest', env.FABRIKA_VERSION.tag)
	return new Response(response.body, { status: response.status, headers })
} }
`,
	}
}

function cloudflareEntry(mode: TrustedRuntimeConfiguration['mode']): RepositoryFile {
	return {
		path: '.fabrika/runtime/trusted-entry.ts',
		content: `import { WorkerEntrypoint } from 'cloudflare:workers'
import type { SqlDatabase } from '@fabrika/platform'
import type { IamRpc, IamDataAuthorityRpc } from '@fabrika/auth'
import type { DataRequest, DataResult } from '@fabrika/data-contract'
import { createGeneratedDataEntrypoint, createGeneratedRuntimeService } from '@fabrika/data-core'
import type { GeneratedFetcher } from '@fabrika/data-core'
import { createIntegrationSecretReader, createTrustedRuntime } from './trusted'
${
			mode === 'full'
				? `import type { CandidateProbeOptions } from './candidate-probe'
import { NATIVE_CANDIDATE_PROBE_PATH, createNativeCandidateProbeHandler, nativeProbeInput } from '@fabrika/provider-cloudflare/runtime-rollout-native'
import type { NativeProbeInput } from '@fabrika/provider-cloudflare/runtime-rollout-native'
`
				: ''
		}interface Env { DB: ${
			mode === 'full' ? 'D1Database' : 'SqlDatabase'
		}; IAM: IamRpc; IAM_DATA_AUTHORITY: IamDataAuthorityRpc; GENERATED: GeneratedFetcher; FABRIKA_DATA_IAM_KEY: string; FABRIKA_CURSOR_KEY: string${
			mode === 'full'
				? '; FABRIKA_CANDIDATE_PROBE_KEY: string; FABRIKA_DATABASE_ID: string; FABRIKA_VERSION: { id: string; tag: string; timestamp: string }'
				: ''
		} }
${
			mode === 'full'
				? `const candidateIdentities = new WeakMap<Env, NativeProbeInput>()
function generatedRuntime(env: Env) {
	return createGeneratedRuntimeService({ async fetch(request) {
		const response = await env.GENERATED.fetch(request)
		const identity = candidateIdentities.get(env)
		if (identity && (response.headers.get('x-fabrika-generated-version') !== identity.generated.version
			|| response.headers.get('x-fabrika-generated-digest') !== identity.generated.digest)) throw new Error('Generated version unavailable')
		return response
	} })
}`
				: ''
		}
const services = new WeakMap<Env, ReturnType<typeof createTrustedRuntime>>()
function service(env: Env) {
	let cached = services.get(env)
	if (!cached) {
		cached = crypto.subtle.importKey('raw', new TextEncoder().encode(env.FABRIKA_CURSOR_KEY), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
			.then(cursorKey => createTrustedRuntime(env.DB, env.IAM, env.IAM_DATA_AUTHORITY, env.FABRIKA_DATA_IAM_KEY, cursorKey, ${
			mode === 'full' ? 'generatedRuntime(env)' : 'createGeneratedRuntimeService(env.GENERATED)'
		}, createIntegrationSecretReader(env)))
		services.set(env, cached)
	}
	return cached
}
${
			mode === 'full'
				? `export async function candidateRuntime(env: Env, options: CandidateProbeOptions) {
	const identity = nativeProbeInput(options.identity)
	if (identity.datasetId !== env.FABRIKA_DATABASE_ID) throw new Error('Physical database unavailable')
	if (env.FABRIKA_VERSION?.id !== identity.trusted.version || env.FABRIKA_VERSION.tag !== identity.trusted.digest) throw new Error('Trusted version unavailable')
	candidateIdentities.set(env, identity)
	return (await service(env)).candidateRuntime(options)
}
const candidateProbes = new WeakMap<Env, ReturnType<typeof createNativeCandidateProbeHandler>>()
export async function mountCandidateProbe(env: Env, options: CandidateProbeOptions) {
	if (candidateProbes.has(env)) throw new Error('Candidate probe unavailable')
	const runtime = await candidateRuntime(env, options)
	if (candidateProbes.has(env)) throw new Error('Candidate probe unavailable')
	candidateProbes.set(env, createNativeCandidateProbeHandler({ key: env.FABRIKA_CANDIDATE_PROBE_KEY,
		identity: options.identity, kernel: options.kernel, database: env.DB, runtime }))
}
`
				: ''
		}export class Data extends WorkerEntrypoint<Env> {
	async execute(request: DataRequest): Promise<DataResult> { return createGeneratedDataEntrypoint((await service(this.env)).${
			mode === 'full' ? 'data' : 'service'
		}).execute(request) }
}
export default { async fetch(request: Request, env: Env) {
	${
			mode === 'full'
				? `if (new URL(request.url).pathname === NATIVE_CANDIDATE_PROBE_PATH) {
		const probe = candidateProbes.get(env)
		return probe ? probe.fetch(request) : new Response(null, { status: 404 })
	}`
				: ''
		}
	try { return await (await service(env)).frontdoor.fetch(request) } catch { return new Response('{"code":"unavailable"}', { status: 503 }) }
}${
			mode === 'full'
				? `, scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext) {
	ctx.waitUntil(service(env).then(trusted => trusted.dispatchPending()).catch(() => {}))
}`
				: ''
		} }
`,
	}
}

function bunGeneratedEntry(): RepositoryFile {
	return {
		path: '.fabrika/runtime/generated-entry.ts',
		content: `import { createGeneratedDataHttpTransport } from '@fabrika/data-core'
import { dataEndpoint } from './config'
import { generatedHandler } from './generated'
const handler = generatedHandler(createGeneratedDataHttpTransport({ endpoint: dataEndpoint }))
export default handler
Bun.serve({ hostname: '0.0.0.0', port: 8080, fetch: request => handler.fetch(request) })
`,
	}
}

function bunEntry(mode: TrustedRuntimeConfiguration['mode']): RepositoryFile {
	return {
		path: '.fabrika/runtime/trusted-entry.ts',
		content: `import { HttpIamRpc, HttpIamDataAuthorityRpc } from '@fabrika/auth'
import { PostgresDatabase } from '@fabrika/platform-node'
import { createGeneratedRuntimeHttp, createDataHttp } from '@fabrika/data-core'
import { createIntegrationSecretReader, createTrustedRuntime } from './trusted'
import { issuer, generatedOrigin, privateCandidateHost } from './config'
${
			mode === 'full'
				? `import { startOutboxDispatchLoop } from './dispatch-loop'
import { ZEROPS_CANDIDATE_PROBE_PATH, createZeropsCandidateProbeHandler } from '@fabrika/provider-zerops/candidate-verifier'
import { ZEROPS_PROXY_ARTIFACT_INSPECT_PATH, createZeropsProxyArtifactReadHandler } from '@fabrika/provider-zerops/proxy-artifact-inspector'
import { proxyArtifactBinding } from './config'
import type { CandidateProbeOptions } from './candidate-probe'
import { installedCandidateOptions } from './trusted-startup'
`
				: ''
		}function required(name: string): string { const value = process.env[name]; if (!value) throw new Error('Trusted configuration unavailable'); return value }
const cursorKey = await crypto.subtle.importKey('raw', new TextEncoder().encode(required('FABRIKA_CURSOR_KEY')), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
const iam = new HttpIamRpc({ origin: issuer, key: required('FABRIKA_IAM_RPC_KEY') })
const authority = new HttpIamDataAuthorityRpc({ origin: issuer })
${
			mode === 'full'
				? 'const installedCandidate = await installedCandidateOptions(iam)\n'
				: ''
		}const connection = new Bun.SQL(required('FABRIKA_DATABASE_URL'))
const database = new PostgresDatabase(connection)
const trusted = await createTrustedRuntime(database, iam, authority, required('FABRIKA_DATA_IAM_KEY'), cursorKey, createGeneratedRuntimeHttp({ origin: generatedOrigin }), createIntegrationSecretReader(process.env))
const data = createDataHttp(trusted.${mode === 'full' ? 'data' : 'service'})
${
			mode === 'full'
				? `if (!proxyArtifactBinding || !privateCandidateHost) throw new Error('Registered proxy artifact binding unavailable')
const proxyArtifactRead = createZeropsProxyArtifactReadHandler({ binding: proxyArtifactBinding,
	inspectorHostname: privateCandidateHost.slice(0, -':8080'.length), key: required('FABRIKA_CANDIDATE_PROBE_KEY') })
export async function candidateRuntime(options: CandidateProbeOptions) { return trusted.candidateRuntime(options) }
let candidateProbe: ReturnType<typeof createZeropsCandidateProbeHandler> | undefined
export async function mountCandidateProbe(options: CandidateProbeOptions & { privateProbeHttp: { key: string } }): Promise<void> {
	if (candidateProbe || !privateCandidateHost) throw new Error('Candidate probe unavailable')
	const runtime = await trusted.candidateRuntime(options)
	if (candidateProbe) throw new Error('Candidate probe unavailable')
	candidateProbe = createZeropsCandidateProbeHandler({ ...options, database, runtime })
}
await mountCandidateProbe({ ...installedCandidate, privateProbeHttp: { key: required('FABRIKA_CANDIDATE_PROBE_KEY') } })
`
				: ''
		}
const handler = { fetch(request: Request) {
	const url = new URL(request.url)
	${
			mode === 'full'
				? `if (url.pathname === ZEROPS_PROXY_ARTIFACT_INSPECT_PATH) return proxyArtifactRead(request)
	if (url.pathname === ZEROPS_CANDIDATE_PROBE_PATH) {
		return candidateProbe && url.host === privateCandidateHost ? candidateProbe.fetch(request) : new Response(null, { status: 404 })
	}
	`
				: ''
		}return url.pathname === '/data' ? data.fetch(request) : trusted.frontdoor.fetch(request)
} }
export default handler
const server = Bun.serve({ hostname: '0.0.0.0', port: 8080, fetch: request => handler.fetch(request) })
${mode === 'full' ? 'const stopDispatch = startOutboxDispatchLoop(() => trusted.dispatchPending())\n' : ''}let stopped = false
export async function stop(): Promise<void> {
	if (stopped) return
	stopped = true
	${mode === 'full' ? 'await stopDispatch()\n\t' : ''}await server.stop(true)
	await connection.close()
}
process.once('SIGTERM', () => { void stop().catch(() => {}) })
process.once('SIGINT', () => { void stop().catch(() => {}) })
`,
	}
}

function bunDispatchLoop(): RepositoryFile {
	return {
		path: '.fabrika/runtime/dispatch-loop.ts',
		content: `export function startOutboxDispatchLoop(dispatch: () => Promise<void>): () => Promise<void> {
	let stopped = false
	let timer: ReturnType<typeof setTimeout>
	let running: Promise<void> | undefined
	async function tick(): Promise<void> {
		try { await dispatch() } catch {} finally {
			if (!stopped) timer = setTimeout(run, 60_000)
		}
	}
	function run(): void { running = tick() }
	timer = setTimeout(run, 0)
	return async () => { stopped = true; clearTimeout(timer); await running }
}
`,
	}
}

function bunTrustedStartup(): RepositoryFile {
	return {
		path: '.fabrika/runtime/trusted-startup.ts',
		content: `import { HttpIamDataAuthorityInspectionRpc } from '@fabrika/auth'
import type { IamRpc, InspectDataAuthorityEnrollmentInput } from '@fabrika/auth'
import { canonicalJson } from '@fabrika/data-core'
import { parseZeropsCandidateEnrollment } from '@fabrika/provider-zerops/candidate-verifier'
import { decodeZeropsTrustedStartupManifest, ZEROPS_TRUSTED_STARTUP_MANIFEST_PATH, ZEROPS_TRUSTED_STARTUP_MANIFEST_MAX_BYTES } from '@fabrika/provider-zerops/trusted-startup'
import { parseZeropsTrustedEnvironment, zeropsTrustedEnvironmentContract } from '@fabrika/provider-zerops/trusted-environment'
import { audience, binding, candidatePlacement, candidateProbe, definition, integrationPlans, issuer } from './config'
import type { CandidateProbeOptions } from './candidate-probe'

function canonicalInspection(input: InspectDataAuthorityEnrollmentInput): string {
	return canonicalJson({ dataRegistrationId: input.dataRegistrationId, publishedSource: { ...input.publishedSource },
		target: { ...input.target }, source: input.source })
}

async function installedManifest() {
	const file = Bun.file(ZEROPS_TRUSTED_STARTUP_MANIFEST_PATH)
	if (file.size < 1 || file.size > ZEROPS_TRUSTED_STARTUP_MANIFEST_MAX_BYTES) throw new Error('Installed candidate unavailable')
	const reader = file.stream().getReader()
	const decoder = new TextDecoder('utf-8', { fatal: true })
	let text = ''
	let bytes = 0
	try {
		while (true) {
			const next = await reader.read()
			if (next.done) break
			bytes += next.value.byteLength
			if (bytes > ZEROPS_TRUSTED_STARTUP_MANIFEST_MAX_BYTES) throw new Error('Installed candidate unavailable')
			text += decoder.decode(next.value, { stream: true })
		}
		return decodeZeropsTrustedStartupManifest(text + decoder.decode())
	} finally { await reader.cancel(); reader.releaseLock() }
}

export async function installedCandidateOptions(iam: IamRpc): Promise<CandidateProbeOptions> {
	try {
		const installed = await installedManifest()
		const { sourceIdentity: _source, sourceDescriptorSha256: _descriptor, trustedVersionId: _trustedVersion, generatedVersionId: _generatedVersion, ...placement } = installed.candidate
		const definitionBytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalJson(definition)))
		const definitionDigest = Array.from(new Uint8Array(definitionBytes), byte => byte.toString(16).padStart(2, '0')).join('')
		if (!candidatePlacement || !candidateProbe
			|| canonicalJson(placement) !== canonicalJson(candidatePlacement)
			|| canonicalJson({ ...installed.kernel }) !== canonicalJson({ datasetId: binding.datasetId, revisionId: binding.revisionId,
				generation: binding.generation, executionFence: binding.executionFence, definitionDigest })
			|| canonicalInspection(installed.inspection.input) !== canonicalInspection(candidateProbe.inspectionInput)
			|| canonicalJson({ ...installed.health }) !== canonicalJson({ ...candidateProbe.health })
			|| installed.enrollment.constraintsDigest !== binding.constraintsDigest
			|| installed.inspection.input.source.app !== binding.appId || installed.inspection.input.source.audience !== audience
			|| audience !== binding.appId) throw new Error('Installed candidate unavailable')
		const contract = zeropsTrustedEnvironmentContract('full', [...new Set(integrationPlans.flatMap(plan => plan.headerBindings.map(header => header.secretName)))])
		const environment = parseZeropsTrustedEnvironment({ contract,
			credentials: Object.fromEntries(Object.entries(process.env).filter(([name]) => name.startsWith('FABRIKA_'))) })
		function required(name: string): string {
			const value = environment.credentials[name]
			if (!value) throw new Error('Installed candidate authority unavailable')
			return value
		}
		const options: CandidateProbeOptions = {
			candidate: installed.candidate, kernel: installed.kernel, enrollment: installed.enrollment, health: installed.health,
			async inspectEnrollment(signal) {
				signal.throwIfAborted()
				const inspection = new HttpIamDataAuthorityInspectionRpc({ origin: issuer, signal })
				const result = await inspection.inspectEnrollment({ registrationId: installed.inspection.registrationId,
					secret: required('FABRIKA_DATA_INSPECTION_KEY') }, installed.inspection.input)
				if (!result.ok || canonicalJson({ ...result.enrollment.publishedSource }) !== canonicalJson({ ...installed.inspection.input.publishedSource })
					|| canonicalJson(result.enrollment.source) !== canonicalJson(installed.inspection.input.source)) throw new Error('Candidate enrollment unavailable')
				const { publishedSource: _published, source: _source, enrollmentKey: _enrollmentKey, ...current } = result.enrollment
				const enrollment = parseZeropsCandidateEnrollment(current)
				if (canonicalJson({ ...enrollment }) !== canonicalJson({ ...installed.enrollment })) throw new Error('Candidate enrollment unavailable')
				signal.throwIfAborted()
				return enrollment
			},
			async sourceJwt(signal) {
				signal.throwIfAborted()
				const result = await iam.mintFromKey({ app: installed.inspection.input.source.app,
					key: required('FABRIKA_PROBE_SOURCE_KEY'), requestId: crypto.randomUUID() })
				if (!result.ok) throw new Error('Candidate source identity unavailable')
				signal.throwIfAborted()
				return result.token
			},
		}
		await options.inspectEnrollment(AbortSignal.timeout(5_000))
		return options
	} catch { throw new Error('Installed candidate startup unavailable') }
}
`,
	}
}
