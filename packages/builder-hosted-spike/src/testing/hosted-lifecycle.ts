import type { AuthContext, IamDataAuthorityRpc } from '@fabrika/auth'
import { HttpIamRpc } from '@fabrika/auth'
import { type DataAuthoritySnapshot, uuidv7 } from '@fabrika/auth-core'
import type { JsonObject, Query } from '@fabrika/data-contract'
import {
	canonicalJson,
	createDataHttp,
	createGeneratedRuntimeHttp,
	type DataService,
	type GeneratedRuntime,
	type IntegrationHttpTransport,
	type OutboxDispatcher,
} from '@fabrika/data-core'
import type { HttpService, SqlDatabase } from '@fabrika/platform'
import type { ExecutionAccess, ExecutionHandle, ExecutionInput } from '@fabrika/provider-contract'
import { Database } from 'bun:sqlite'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import {
	defaultDeliveryAutomationRules,
	type DeliveryPullRequestEvidenceDto,
	deliverySourceOperationRequestSha256,
	type DeliverySourceOperationStatusDto,
} from '../../../control-contract/src/index'
import { createHarness } from '../../../control/src/__tests__/helpers/harness'
import { allowAllAuth } from '../../../control/src/__tests__/helpers/iam'
import {
	createDeliveryPublication,
	createDeliveryPullRequest,
	decideDeliveryAutomation,
	type DeliveryWorkflowContext,
	getDeliveryDecision,
	getDeliverySourceOperation,
	mergeDeliveryPullRequest,
	publishDeliveryRevision,
	recordDeliveryApproval,
	revalidateDecision,
} from '../../../control/src/api/delivery-workflow'
import { toAppDto } from '../../../control/src/api/registry/apps'
import { triggerDeployUseCase } from '../../../control/src/api/runs'
import { deliveryRegistrationIdentity } from '../../../control/src/delivery-registration'
import { enrollTrustedHostedDeliveryBinding } from '../../../control/src/hosted-delivery-binding'
import { createConnectedRevisionProvisioner } from '../../../control/src/revision-source-provisioning'
import { type SourceConnectionPort, unavailableSourceConnection } from '../../../control/src/source-connection-port'
import { InvocationDeadline } from '../../../data-core/src/generated-runtime'
import { createHarness as createIamHarness, TestSqlDatabase } from '../../../iam/src/__tests__/helpers/harness'
import { createIamDataAuthorityRpc } from '../../../iam/src/data-authority'
import { createIamDataAuthorityInspectionRpc, createIamDataAuthorityProvisioningRpc } from '../../../iam/src/data-authority-provisioning'
import type { Env as IamEnv } from '../../../iam/src/env'
import { createIamRpc } from '../../../iam/src/rpc'
import type {
	NativeCandidateRegistrationSnapshot,
	NativeCandidateRuntimeProbe,
	NativeKernelBinding,
	NativeProbeInput,
} from '../../../provider-cloudflare/src/runtime-rollout-native'
import { ControlledExecution, testAuth } from '../consumer/test-harness'
import { BuilderExecutionRuntime } from '../execution-coordinator'
import { HostedTrustedCompiler } from '../hosted-compiler'
import { HostedBuilderLifecycle } from '../hosted-lifecycle'
import {
	type HostedCandidate,
	type HostedDeliveryCapability,
	type HostedDeliveryConnector,
	type HostedPreviewInput,
	type HostedPreviewPort,
} from '../hosted-lifecycle-contracts'
import { BuilderError } from '../model'
import { executionHandleSchema, sha256 } from '../persistence/contracts'
import { MemoryBlobs, SqliteTestDatabase } from '../persistence/test-harness'
import { BuilderService } from '../service'
import { trustedCompilerFixture } from '../trusted-compiler.test'
import { type AccessTokenFixture, createAccessTokenFixture } from './access-tokens'

export class LocalCheckExecution extends ControlledExecution {
	private readonly artifacts = new Map<string, Uint8Array>()
	override async dispatch(handle: ExecutionHandle, input: ExecutionInput, access: ExecutionAccess): Promise<void> {
		await access.assertCurrent()
		if (input.kind !== 'check') throw new Error('Expected check')
		const reference = executionHandleSchema.parse(handle).payload.reference
		const resource = this.resources.get(reference)
		if (!resource) throw new Error('Check metadata missing')
		const directory = await mkdtemp('/tmp/opencode/hosted-check-')
		try {
			for (const file of input.files) {
				const path = join(directory, file.path)
				await mkdir(dirname(path), { recursive: true })
				await writeFile(path, file.content)
			}
			const check = Bun.spawn([process.execPath, 'test', 'src/app.test.ts'], { cwd: directory, env: {}, stdout: 'pipe', stderr: 'pipe' })
			const [exit, output, errors] = await Promise.all([check.exited, new Response(check.stdout).text(), new Response(check.stderr).text()])
			if (exit !== 0) throw new Error(`Check failed: ${output}${errors}`)
			const build = await Bun.build({ entrypoints: [join(directory, 'src/server.ts')], target: 'bun' })
			if (!build.success || !build.outputs[0]) throw new Error('Check build failed')
			const artifact = new Uint8Array(await build.outputs[0].arrayBuffer())
			this.artifacts.set(reference, artifact)
			this.dispatches++
			resource.observation = {
				state: 'succeeded',
				health: null,
				failure: null,
				artifact: {
					digest: sha256(artifact),
					bytes: artifact.byteLength,
					executionProvider: this.id,
					format: 'bun-server-js-v1',
					revisionDigest: resource.attempt.revisionDigest,
					recipeDigest: input.recipeDigest,
				},
			}
		} finally {
			await rm(directory, { recursive: true, force: true })
		}
	}
	override async readArtifact(handle?: ExecutionHandle): Promise<Uint8Array> {
		if (!handle) throw new Error('Check handle missing')
		const artifact = this.artifacts.get(executionHandleSchema.parse(handle).payload.reference)
		if (!artifact) throw new Error('Artifact missing')
		return artifact
	}
}

interface TrustedRuntimeModule {
	createTrustedRuntime(
		database: SqlDatabase,
		iam: HttpIamRpc,
		authority: IamDataAuthorityRpc,
		key: string,
		cursorKey: CryptoKey,
		runtime: GeneratedRuntime,
		secrets?: (name: string) => string | undefined,
		http?: IntegrationHttpTransport,
	): Promise<{
		service: DataService
		data: Pick<DataService, 'execute'>
		frontdoor: { fetch(request: Request): Promise<Response> }
		dispatcher: OutboxDispatcher
		dispatchPending(): Promise<void>
		candidateRuntime(options: {
			identity: NativeProbeInput
			kernel: NativeKernelBinding
			inspectRegistration(signal: AbortSignal): Promise<NativeCandidateRegistrationSnapshot>
			sourceJwt(signal: AbortSignal): Promise<string>
			health: { path: string; actionId: string; input: JsonObject; query: Query }
		}): Promise<NativeCandidateRuntimeProbe>
	}>
}
function trustedModule(value: unknown): value is TrustedRuntimeModule {
	return typeof value === 'object' && value !== null && 'createTrustedRuntime' in value && typeof value.createTrustedRuntime === 'function'
}

export class LocalTrustedPreview implements HostedPreviewPort {
	readonly candidates = new Map<string, HostedCandidate>()
	readonly states = new Map<string, 'healthy' | 'unhealthy' | 'pending'>()
	prepares = 0
	loseResponse = false
	nextState: 'healthy' | 'unhealthy' | 'pending' = 'healthy'
	private readonly resources = new Map<string, { url: string; probe: NativeCandidateRuntimeProbe; close(): Promise<void> }>()
	constructor(
		private readonly workspace: string,
		private readonly enroll: (input: HostedPreviewInput) => Promise<void>,
		private readonly tokens: AccessTokenFixture,
		private readonly healthAuthority: {
			readonly authority: IamDataAuthorityRpc
			readonly dataKey: string
			mint(app: string, permission: string): Promise<string>
		},
	) {}
	async prepare(input: HostedPreviewInput): Promise<HostedCandidate> {
		this.prepares++
		await this.enroll(input)
		const directory = join(this.workspace, input.identity.operationId)
		const cleanup: (() => Promise<void> | void)[] = []
		let retained = false
		try {
			for (const file of [...input.compilation.compiledFiles, ...input.compilation.revision.files]) {
				const path = join(directory, file.path)
				await mkdir(dirname(path), { recursive: true })
				await writeFile(path, file.content)
			}
			await writeFile(
				join(directory, 'trusted-build.ts'),
				`const result = await Bun.build({ entrypoints: ['.fabrika/runtime/trusted.ts'], outdir: 'trusted', naming: 'entry.js', target: 'bun' }); if (!result.success) throw new Error(result.logs.map(log => log.message).join('\\n')); export {}`,
			)
			const build = Bun.spawn([process.execPath, 'trusted-build.ts'], { cwd: directory, env: {}, stdout: 'pipe', stderr: 'pipe' })
			const [exit, output, errors] = await Promise.all([build.exited, new Response(build.stdout).text(), new Response(build.stderr).text()])
			if (exit !== 0) throw new Error(`Trusted fixture build failed: ${output}${errors}`)
			const module: unknown = await import(pathToFileURL(join(directory, 'trusted/entry.js')).href)
			if (!trustedModule(module)) throw new Error('Trusted fixture export missing')
			const definition = input.compilation.revision.definition
			if (!definition) throw new Error('Definition missing')
			const sqlite = new Database(':memory:')
			cleanup.push(() => sqlite.close())
			const migration = input.compilation.compiledFiles.find(file => file.path.endsWith('.sql'))
			if (!migration) throw new Error('Migration missing')
			sqlite.exec('PRAGMA foreign_keys = ON')
			sqlite.exec(migration.content)
			const now = Math.floor(Date.now() / 1000)
			const snapshot: DataAuthoritySnapshot = {
				authorityRef: Buffer.alloc(32, 7).toString('base64url'),
				actorId: 'employee',
				principalType: 'user',
				provenance: { kind: 'session', sessionId: 'preview-session' },
				grantIds: ['data-grant'],
				permissions: definition.actions.map(action => ({ action: action.permission })),
				authorityGeneration: 'a'.repeat(64),
				expiresAt: now + 300,
			}
			const healthTokens = new Set<string>()
			const healthAuthorities = new Set<string>()
			const authority: IamDataAuthorityRpc = {
				establish: async (caller, proof) => {
					if (healthTokens.has(proof.sourceJwt)) {
						const result = await this.healthAuthority.authority.establish(caller, proof)
						if (result.ok) healthAuthorities.add(result.authority.authorityRef)
						return result
					}
					if (
						proof.target.datasetId !== input.identity.datasetId || proof.target.revisionId !== input.identity.revisionId
						|| proof.target.appId !== input.binding.application.appId || proof.target.environment !== input.binding.application.environment
					) {
						throw new Error('Authority target mismatch')
					}
					return { ok: true, authority: snapshot }
				},
				refresh: async (caller, proof) =>
					healthAuthorities.has(proof.authorityRef)
						? this.healthAuthority.authority.refresh(caller, proof)
						: { ok: true, authority: snapshot },
				prepareDispatch: async () => ({ ok: false, code: 'forbidden' }),
			}
			const iam = new HttpIamRpc({
				origin: 'https://iam.example.com',
				key: 'runtime-private-iam-key',
				fetch: async () => Response.json(this.tokens.jwks),
			})
			const cursorKey = await crypto.subtle.importKey('raw', new Uint8Array(32).fill(9), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
			let data: ReturnType<typeof createDataHttp> | null = null
			const dataServer = Bun.serve({
				hostname: '127.0.0.1',
				port: 0,
				fetch: request => data ? data.fetch(request) : new Response(null, { status: 503 }),
			})
			cleanup.push(() => dataServer.stop(true))
			const generatedPath = join(directory, 'generated-fixture.ts')
			await writeFile(
				generatedPath,
				`import { generatedHandler } from './.fabrika/runtime/generated'
import { createGeneratedDataHttpTransport } from '@fabrika/data-core'
const endpoint = process.env.FABRIKA_DATA_ENDPOINT
if (!endpoint || Object.keys(process.env).some(name => name !== 'FABRIKA_DATA_ENDPOINT')) throw new Error('Generated environment custody failure')
const handler = generatedHandler(createGeneratedDataHttpTransport({ endpoint }))
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => handler.fetch(request) })
console.log(server.url.origin)
`,
			)
			const child = Bun.spawn([process.execPath, generatedPath], {
				cwd: directory,
				env: { FABRIKA_DATA_ENDPOINT: `${dataServer.url.origin}/data` },
				stdout: 'pipe',
				stderr: 'pipe',
			})
			cleanup.push(async () => {
				child.kill()
				await child.exited
			})
			const reader = child.stdout.getReader()
			const deadline = new InvocationDeadline(input.signal, 5000)
			const line = await deadline.run(() => reader.read()).finally(() => {
				reader.releaseLock()
				deadline.dispose()
			})
			if (!line.value) throw new Error('Generated fixture did not start')
			const generatedOrigin = new TextDecoder().decode(line.value).trim()
			const trusted = await module.createTrustedRuntime(
				new SqliteTestDatabase(sqlite),
				iam,
				authority,
				this.healthAuthority.dataKey,
				cursorKey,
				createGeneratedRuntimeHttp({ origin: generatedOrigin }),
			)
			data = createDataHttp(trusted.data)
			const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => trusted.frontdoor.fetch(request) })
			cleanup.push(() => server.stop(true))
			const readAction = definition.actions.find(action => action.mode === 'read' && action.input.length === 0)
			const access = readAction?.access.find(access => access.operations.includes('read'))
			if (!readAction || !access) throw new Error('Read-only health action missing')
			const modelDigest = sha256(canonicalJson(definition))
			const registration: NativeProbeInput['registration'] = {
				revision: input.identity.revisionId,
				logicalDatasetId: input.identity.datasetId,
				datasetName: 'test-dataset',
				actionModelDigest: modelDigest,
				bootstrapDigest: 'b'.repeat(64),
				trustedDigest: 'c'.repeat(64),
				generatedDigest: 'd'.repeat(64),
				iamGeneration: 'test-enrollment-generation',
			}
			const probe = await trusted.candidateRuntime({
				identity: {
					operation: input.identity.operationId,
					registration,
					datasetId: input.identity.operationId,
					trusted: { name: 'test-trusted', version: 'test-trusted-version', digest: registration.trustedDigest },
					generated: { name: 'test-generated', version: 'test-generated-version', digest: registration.generatedDigest },
				},
				kernel: {
					datasetId: input.identity.datasetId,
					revisionId: input.identity.revisionId,
					generation: input.identity.revisionDigest,
					executionFence: 1,
					definitionDigest: modelDigest,
				},
				inspectRegistration: async () => ({
					revision: registration.revision,
					datasetId: input.identity.datasetId,
					actionModelDigest: modelDigest,
					iamGeneration: registration.iamGeneration,
					enabled: true,
				}),
				sourceJwt: async () => {
					const token = await this.healthAuthority.mint(input.binding.application.appId, readAction.permission)
					healthTokens.add(token)
					return token
				},
				health: {
					path: '/',
					actionId: readAction.id,
					input: {},
					query: {
						entityId: access.entityId,
						fields: [...access.readFields],
						where: { all: [] },
						orderBy: [],
						relations: [],
						count: false,
						page: { limit: 25, cursor: null },
					},
				},
			})
			const candidate: HostedCandidate = {
				...input.identity,
				reference: uuidv7(),
				url: 'https://preview.example.com/',
				runtime: 'trusted-generated-data-v1',
			}
			this.candidates.set(input.identity.operationId, candidate)
			this.states.set(input.identity.operationId, this.nextState)
			this.resources.set(candidate.reference, {
				url: server.url.origin,
				probe,
				close: async () => {
					for (const close of cleanup.toReversed()) await close()
				},
			})
			retained = true
			if (this.loseResponse) throw new Error('runtime-private-data-key response lost')
			return candidate
		} finally {
			if (!retained) { for (const close of cleanup.toReversed()) await close() }
		}
	}
	async inspect(identity: HostedPreviewInput['identity']): ReturnType<HostedPreviewPort['inspect']> {
		const candidate = this.candidates.get(identity.operationId) ?? null
		const state = this.states.get(identity.operationId) ?? 'unknown'
		if (state !== 'healthy' || !candidate) return { state, candidate }
		try {
			const resource = this.resources.get(candidate.reference)
			if (!resource) throw new Error('Preview missing')
			const signal = AbortSignal.timeout(5000)
			await resource.probe.inspectRegistration(signal)
			const health = await resource.probe.runReadOnlyHealth(crypto.randomUUID(), signal)
			if (
				health.kernel.datasetId !== identity.datasetId || health.proof.datasetId !== identity.operationId
				|| health.proof.operation !== identity.operationId
			) {
				throw new Error('Dataset identity mapping changed')
			}
			return { state: 'healthy', candidate }
		} catch {
			return { state: 'unhealthy', candidate }
		}
	}
	async stop(candidate: HostedCandidate) {
		await this.resources.get(candidate.reference)?.close()
		this.resources.delete(candidate.reference)
	}
	async forward(candidate: HostedCandidate, request: Parameters<HttpService['fetch']>[0]): Promise<Response> {
		const resource = this.resources.get(candidate.reference)
		if (!resource) throw new Error('Preview missing')
		const url = new URL(request.url)
		return fetch(`${resource.url}${url.pathname}${url.search}`, request)
	}
	async close() {
		for (const resource of this.resources.values()) await resource.close()
		this.resources.clear()
	}
}

export async function lifecycleHarness(environment = 'preview') {
	const h = await trustedCompilerFixture()
	h.sqlite.exec(readFileSync(join(import.meta.dir, '../persistence/migrations/0004_hosted_lifecycle.sql'), 'utf8'))
	const workspace = await mkdtemp('/tmp/opencode/hosted-lifecycle-')
	await symlink(join(import.meta.dir, '../../node_modules'), join(workspace, 'node_modules'))
	const control = createHarness()
	const repositories = control.repositories
	const binding = {
		...h.registration.binding,
		dataRegistrationId: h.registration.deployment.iamRegistrationId,
		id: uuidv7(),
		sourceBindingId: uuidv7(),
		application: { appId: 'inventory', environment },
		executionTarget: { provider: 'consumer-test-execution', version: 1, payload: { preset: 'test' } },
	}
	const definition = structuredClone(h.definition)
	const action = definition.actions[0]
	if (!action) throw new Error('Action missing')
	const readAction = structuredClone(action)
	action.mode = 'write'
	action.permission = 'records.write'
	action.access = action.access.map(access => ({ ...access, operations: ['read', 'create'], writeFields: access.readFields }))
	readAction.id = uuidv7()
	definition.actions.push(readAction)
	await repositories.registry.createApp({
		id: binding.application.appId,
		repoUrl: `github.com/${binding.repository.owner}/${binding.repository.name}`,
		githubInstallationId: 1,
		ownerPrincipalId: 'employee',
	})
	await repositories.registry.upsertAppEnv({
		appId: binding.application.appId,
		env: environment,
		namespaceId: null,
		provider: 'cloudflare',
		providerTargetJson: '{"provider":"cloudflare","version":1,"payload":{}}',
		providerArtifactJson: '{"provider":"cloudflare","version":1,"payload":{}}',
	})
	const app = await repositories.registry.getApp(binding.application.appId)
	if (!app) throw new Error('Registry app missing')
	await repositories.builderConnections.create(
		{
			version: 1,
			attemptId: binding.sourceBindingId,
			provider: 'cloudflare',
			app: toAppDto(app),
			environment: { env: environment, namespaceId: null, domain: null, publicOrigin: null, triggerRef: null },
		},
		'selection',
		'employee',
	)
	const registration = await deliveryRegistrationIdentity(repositories, binding.application.appId, environment)
	const sourceBinding = { ...h.registration.source, ref: 'refs/heads/fabrika/template' }
	await enrollTrustedHostedDeliveryBinding(repositories, { bindingId: binding.id, registration, source: sourceBinding })
	const rules = {
		...defaultDeliveryAutomationRules(),
		pullRequest: { enabled: true, approvalRequired: true },
		merge: { enabled: true, approvalRequired: false },
		deployments: { [environment]: { enabled: true, approvalRequired: false } },
	}
	await repositories.delivery.setPlatform({
		version: 1,
		revision: 1,
		organization: binding.repository.owner,
		rules,
		updatedAt: Math.floor(Date.now() / 1000),
		updatedBy: 'operator',
	}, null)
	const { projectId: _projectId, ...compilerTemplate } = h.registration
	const blobs = new MemoryBlobs()
	const compiler = new HostedTrustedCompiler({
		blobs,
		store: h.store,
		organizationId: binding.organizationId,
		registrations: [{
			...compilerTemplate,
			binding,
			registration,
			source: sourceBinding,
			deployment: {
				...h.registration.deployment,
				mode: 'full',
				iamAudience: binding.application.appId,
				operatorPolicy: { ...h.registration.deployment.operatorPolicy, entityAccess: action.access },
				routes: [{ path: '/', method: 'POST', actionId: action.id }, { path: '/', method: 'GET', actionId: readAction.id }],
			},
		}],
	})
	let head: string | null = null
	const base = 'b'.repeat(40)
	let pr: DeliveryPullRequestEvidenceDto | null = null
	const receipts = new Map<string, DeliverySourceOperationStatusDto>()
	const counts = { publish: 0, pr: 0, merge: 0, deploy: 0 }
	const faults = { losePublish: false, loseDeploy: false }
	const source: SourceConnectionPort = {
		...unavailableSourceConnection('cloudflare'),
		observations: {
			observe: async request => ({
				source: request.sourceBinding,
				registration: request.registration,
				observedAt: Math.floor(Date.now() / 1000),
				baseCommitSha: base,
				headCommitSha: head,
				currentBaseCommitSha: pr?.mergeCommitSha ?? base,
				requiredChecks: [],
				checks: [],
				pullRequest: pr,
				protection: { baseCommitSha: base, headCommitSha: head, state: 'satisfied' },
			}),
		},
		mutations: {
			publishRevision: async input => {
				counts.publish++
				head = 'a'.repeat(40)
				const result = {
					operationId: input.operationId,
					decisionId: input.decisionId,
					publicationId: input.publicationId,
					actor: input.decision.actor,
					intentSha256: input.intent.publication.intentSha256,
					trustedConfigSha256: input.intent.publication.trustedConfigSha256,
					parentCommitSha: base,
					revision: {
						revisionId: input.intent.publication.revisionId,
						source: input.sourceBinding,
						registration: input.intent.publication.registration,
						baseCommitSha: base,
						commitSha: head,
					},
				}
				receipts.set(input.operationId, {
					operationId: input.operationId,
					source: input.sourceBinding,
					actor: input.decision.actor,
					requestSha256: await deliverySourceOperationRequestSha256(
						{
							kind: 'publish',
							request: { operationId: input.operationId, decisionId: input.decisionId, publicationId: input.publicationId },
							intent: input.intent,
						},
						input.sourceBinding,
						input.decision.actor,
					),
					state: 'completed',
					operation: 'publish',
					result,
				})
				if (faults.losePublish) throw new Error('private-git-secret response lost')
				return result
			},
			createPullRequest: async input => {
				counts.pr++
				pr = { number: 1, baseCommitSha: base, headCommitSha: head ?? '', mergeCommitSha: null }
				return { operationId: input.operationId, revisionId: input.subject.revision.revisionId, pullRequest: pr }
			},
			mergePullRequest: async input => {
				counts.merge++
				pr = { number: 1, baseCommitSha: base, headCommitSha: head ?? '', mergeCommitSha: 'c'.repeat(40) }
				return { operationId: input.operationId, revisionId: input.subject.revision.revisionId, pullRequest: pr }
			},
			status: async input => receipts.get(input.operation.operationId) ?? { ...input.operation, state: 'not-found' },
		},
	}
	const auth: AuthContext = { ...testAuth(), principal: { id: 'employee', type: 'user', label: 'Employee' } }
	const downstream: AuthContext = {
		...allowAllAuth(),
		principal: auth.principal,
		authentication: {
			kind: 'delegation',
			delegationId: 'delegation',
			sourceApp: 'hosted-builder',
			source: { kind: 'oauth', clientId: 'client', grantId: 'grant', scopes: ['builder'], downstream: [] },
			targets: ['delivery.decide', 'source.pull-request.create', 'source.pull-request.merge', 'deploy.trigger'].map(action => ({
				action,
				target: { appId: binding.application.appId, env: environment },
			})),
		},
	}
	const context: DeliveryWorkflowContext = { repositories, auth: downstream, source, compiler, signal: new AbortController().signal }
	const capabilities: HostedDeliveryCapability[] = []
	const blocked = new Set<HostedDeliveryCapability>()
	const connector: HostedDeliveryConnector = {
		connect: async (caller, selected, capability) => {
			if (
				caller.principal?.id !== 'employee' || JSON.stringify(selected) !== JSON.stringify(binding) || blocked.has(capability)
			) throw new BuilderError('Downstream consent required.', 403)
			capabilities.push(capability)
			return {
				actor: { principalId: 'employee', actorId: 'hosted-builder', delegationId: 'delegation' },
				createPublication: input => createDeliveryPublication(context, input),
				decide: input => decideDeliveryAutomation(context, input.subject),
				getDecision: input => getDeliveryDecision(context, input.decisionId),
				publish: input => publishDeliveryRevision(context, input),
				createPullRequest: input => createDeliveryPullRequest(context, input),
				merge: input => mergeDeliveryPullRequest(context, input),
				status: input => getDeliverySourceOperation(context, input.operationId),
				deploy: async input => {
					counts.deploy++
					const result = await triggerDeployUseCase({
						repositories,
						auth: downstream,
						authorizeDelivery: decision => revalidateDecision(context, decision),
						queue: { send: async () => {} },
						logs: { get: async () => null },
						cancel: async () => {},
					}, input)
					if (faults.loseDeploy) throw new Error('private-deploy-secret response lost')
					return result
				},
			}
		},
	}
	const tokens = await createAccessTokenFixture()
	const iamHarness = createIamHarness()
	const provisioner = { registrationId: 'unit-preview-provisioner', secret: 'unit-private-provisioner-secret-32-bytes' }
	const inspector = { registrationId: 'unit-preview-inspector', secret: 'unit-private-inspector-secret-at-least-32-bytes' }
	const healthSource = { app: binding.application.appId, audience: binding.application.appId }
	const enrollmentPermissions = [...new Set(definition.actions.map(action => action.permission))].map(action => ({ action, scope: null }))
	const iamEnv: IamEnv = {
		DB: new TestSqlDatabase(iamHarness.sqlite),
		REPOSITORIES: iamHarness.repositories,
		HUMAN_EMAIL_DOMAINS: '[]',
		HUMAN_EMAILS: '[]',
		IAM_BOOTSTRAP_ADMINS: '[]',
		ADMIN_ORIGINS: '[]',
		ENVIRONMENT: 'preview',
		OIDC_ENABLED: 'false',
		PASSWORD_ENABLED: 'true',
		ISSUER: 'https://iam.example.com',
		FABRIKA_IAM_SIGNING_KEYS: tokens.signingKeys,
		FABRIKA_IAM_PROVISIONING_KEY: 'px_unit-preview-operator-issuance-only',
		DATA_AUTHORITY_CONFIG: JSON.stringify([{
			registrationId: binding.dataRegistrationId,
			secret: 'unit-private-data-authority-secret-at-least-32-bytes',
			appId: binding.application.appId,
			environment,
			sources: [healthSource],
			targets: [],
			integrations: [],
			maxDispatchSeconds: 600,
			maxDispatchAttempts: 3,
		}]),
		DATA_AUTHORITY_PROVISIONING_CONFIG: JSON.stringify([{
			...provisioner,
			dataRegistrationId: binding.dataRegistrationId,
			appId: binding.application.appId,
			environment,
			publishedSource: { sourceBindingId: binding.sourceBindingId, registrationSha256: registration.sha256 },
			constraintsDigest: binding.dataConstraintsDigest,
			sources: [healthSource],
			permissions: enrollmentPermissions,
			inspectionRegistrationIds: [inspector.registrationId],
		}]),
		DATA_AUTHORITY_INSPECTION_CONFIG: JSON.stringify([{
			...inspector,
			targets: [],
			provisioningRegistrationIds: [provisioner.registrationId],
		}]),
	}
	const iamProvisioning = createIamDataAuthorityProvisioningRpc(iamEnv)
	const iamInspection = createIamDataAuthorityInspectionRpc(iamEnv)
	const provisioning = createConnectedRevisionProvisioner({
		repositories,
		storage: repositories.revisionSources,
		compiler,
		caller: provisioner,
		iam: iamProvisioning,
		source: { enrollRevision: async input => ({ version: 1, ...input, ceilingSha256: 'e'.repeat(64) }) },
		hostedBindings: () => JSON.stringify([{ bindingId: binding.id, registration, source: sourceBinding }]),
		dataBindings: () =>
			JSON.stringify([{
				bindingId: binding.id,
				sourceBindingId: binding.sourceBindingId,
				dataRegistrationId: binding.dataRegistrationId,
				constraintsDigest: binding.dataConstraintsDigest,
				permissions: enrollmentPermissions,
				inspectionReaders: [{ inspectionRegistrationId: inspector.registrationId, source: healthSource }],
			}]),
	})
	const healthAudits: Promise<unknown>[] = []
	const healthIam = createIamRpc(iamEnv, {
		waitUntil: task => {
			healthAudits.push(task)
		},
	})
	const healthAuthority = {
		authority: createIamDataAuthorityRpc(iamEnv),
		dataKey: 'unit-private-data-authority-secret-at-least-32-bytes',
		async mint(app: string, permission: string): Promise<string> {
			const issued = await healthIam.issueKey({
				app,
				credential: iamEnv.FABRIKA_IAM_PROVISIONING_KEY,
				requestId: uuidv7(),
				service: { label: 'Sealed preview read health', permissions: [permission], scope: null },
				expiresAt: Math.floor(Date.now() / 1000) + 300,
			})
			if (!issued.ok) throw new Error('Preview source credential unavailable')
			const minted = await healthIam.mintFromKey({ app, key: issued.token, requestId: uuidv7() })
			if (!minted.ok) throw new Error('Preview source token unavailable')
			return minted.token
		},
	}
	const preview = new LocalTrustedPreview(
		workspace,
		async input => {
			const definition = input.compilation.revision.definition
			if (!definition) throw new Error('Definition missing')
			await provisioning.enrollRevision({
				bindingId: input.binding.id,
				revisionId: input.identity.revisionId,
				revisionDigest: input.identity.revisionDigest,
				datasetId: input.identity.datasetId,
				modelDigest: sha256(canonicalJson(definition)),
				revision: input.compilation.revision,
			}, input.signal)
		},
		tokens,
		healthAuthority,
	)
	const execution = new LocalCheckExecution()
	const runtime = new BuilderExecutionRuntime({
		store: h.store,
		blobs,
		execution,
		installationId: uuidv7(),
		target: binding.executionTarget,
	})
	const lifecycle = new HostedBuilderLifecycle({ store: h.store, compiler, preview, delivery: connector })
	const service = new BuilderService(h.store, runtime, { bindings: [binding], lifecycle })
	return {
		...h,
		binding,
		definition,
		auth,
		compiler,
		blobs,
		lifecycle,
		preview,
		service,
		runtime,
		control,
		context,
		capabilities,
		blocked,
		counts,
		faults,
		iam: { env: iamEnv, provisioning: iamProvisioning, inspection: iamInspection, provisioner, inspector },
		approve: (decisionId: string) =>
			recordDeliveryApproval({ ...context, auth: { ...allowAllAuth(), principal: { id: 'reviewer', type: 'user', label: 'Reviewer' } } }, {
				decisionId,
				outcome: 'approved',
			}),
		async token() {
			return previewToken(binding.application.appId, tokens)
		},
		async close() {
			await preview.close()
			await Promise.all(healthAudits)
			control.sqlite.close()
			iamHarness.sqlite.close()
			h.sqlite.close()
			await rm(workspace, { recursive: true, force: true })
		},
	}
}

async function previewToken(appId: string, tokens: AccessTokenFixture): Promise<string> {
	const now = Math.floor(Date.now() / 1000)
	return tokens.sign({
		iss: 'https://iam.example.com',
		app: appId,
		subject: 'employee',
		type: 'user',
		label: 'Employee',
		permissions: [{ action: 'records.*', scope: null, source: 'grant' }],
		issuedAt: now,
		expiresAt: now + 300,
		authentication: { kind: 'session', sessionId: 'preview-session' },
	})
}
