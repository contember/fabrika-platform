import { parseInspectDataAuthorityEnrollmentInput, uuidv7 } from '@fabrika/auth-core'
import type { DataDefinition } from '@fabrika/data-contract'
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { deliveryModelRevisionSha256 } from '../../control-contract/src/index'
import { initializeControlRuntimeAllocationFixture } from '../../control/src/__tests__/helpers/runtime-allocation'
import { parseZeropsProxyArtifactBinding } from '../../provider-zerops/src/proxy-artifact-inspector'
import { parseZeropsTrustedEnvironmentContract } from '../../provider-zerops/src/trusted-environment'
import { boundStarterFiles, type BuilderBinding } from './bindings'
import { hostedBuilderConfigurationSchema } from './consumer/hosted-config'
import { HostedTrustedCompiler } from './hosted-compiler'
import { revisionDigest, sha256 } from './persistence/contracts'
import { sqliteHarness } from './persistence/test-harness'
import type { TrustedIntegrationPlan } from './templates/trusted-runtime'
import { createZeropsCompilerAuthority } from './testing/zerops-compiler-authority'
import { TrustedCompiler, type TrustedCompilerRegistration, type TrustedDeployment } from './trusted-compiler'

export async function trustedCompilerFixture(provider: 'cloudflare' | 'zerops' = 'cloudflare', domain = 'Equipment') {
	const h = sqliteHarness()
	h.sqlite.exec(readFileSync(`${import.meta.dir}/persistence/migrations/0003_project_bindings.sql`, 'utf8'))
	const entityId = uuidv7()
	const fieldId = uuidv7()
	const definition: DataDefinition = {
		formatVersion: 1,
		schemaRevisionId: uuidv7(),
		kernelVersion: 1,
		entities: [{
			id: entityId,
			name: domain,
			fields: [{ id: fieldId, name: 'name', scalar: { type: 'enum', values: ['equipment?', 'training'] }, nullable: false }],
			unique: [],
			indexes: [],
		}],
		relations: [],
		workflows: [],
		actions: [{
			id: uuidv7(),
			name: 'list',
			permission: 'records.read',
			mode: 'read',
			input: [],
			transitionIds: [],
			integrationIds: [],
			access: [{ entityId, operations: ['read'], readFields: [fieldId], writeFields: [], filterFields: [], orderFields: [], where: { all: [] } }],
		}],
	}
	const binding: BuilderBinding = {
		id: uuidv7(),
		organizationId: 'test-organization',
		repository: { owner: 'test-owner', name: 'equipment', baseBranch: 'main', connectionId: 'source-connection' },
		application: { appId: 'equipment', environment: 'preview' },
		sourceBindingId: uuidv7(),
		executionTarget: { provider: 'test-execution', version: 1, payload: { preset: 'test' } },
		dataRegistrationId: 'operator-data-registration',
		dataConstraintsDigest: sha256('operator ceiling'),
	}
	const plan = { summary: `${domain} application`, decisions: ['Native trusted data service'], acceptance: ['Read the custom model'] }
	const files = boundStarterFiles(domain, 'An arbitrary business model.', definition)
	const project = await h.store.createBoundProject(
		{ bindingId: binding.id, name: domain, brief: 'Business model.', plan, definition, idempotencyKey: `create-${domain}` },
		binding,
		'employee',
		files,
	)
	const revision = await h.store.revision(project.currentRevision)
	const zeropsAuthority = provider === 'zerops' ? await createZeropsCompilerAuthority(binding, revision) : undefined
	const common = {
		mode: 'bootstrap',
		publicHost: 'equipment.example.com',
		iamIssuer: 'https://iam.example.com',
		iamAudience: 'equipment',
		iamRegistrationId: 'iam-registered-data',
		credentialRefs: { dataIamKey: 'vault/data-iam-key', iamRpcKey: 'vault/rpc-key', cursorKey: 'vault/cursor-key' },
		operatorPolicy: { owner: 'actor', scopes: null, entityAccess: definition.actions.flatMap(action => action.access) },
		routes: [],
	} satisfies Partial<TrustedDeployment>
	let deployment: TrustedDeployment
	if (provider === 'cloudflare') deployment = { ...common, provider, iamWorker: 'propustka-worker' }
	else {
		if (!zeropsAuthority) throw new Error('Zerops fixture authority unavailable')
		deployment = {
			...common,
			provider,
			trustedProjectId: zeropsAuthority.trustedProjectId,
			executionProjectId: zeropsAuthority.executionProjectId,
			databaseCredentialRef: 'vault/database',
			proxyArtifactBinding: zeropsAuthority.proxyArtifactBinding,
		}
	}
	const source = zeropsAuthority?.source ?? (provider === 'cloudflare'
		? {
			provider,
			installationId: 1,
			owner: binding.repository.owner,
			repository: binding.repository.name,
			ref: 'refs/heads/proposal',
			baseRef: 'refs/heads/main',
		}
		: {
			provider,
			installationId: 1,
			owner: binding.repository.owner,
			repository: binding.repository.name,
			ref: 'refs/heads/proposal',
			baseRef: 'refs/heads/main',
			connectionId: binding.repository.connectionId,
		})
	const registration: TrustedCompilerRegistration = {
		projectId: project.id,
		allowedActors: ['employee'],
		binding,
		source,
		registration: zeropsAuthority?.registration
			?? { appId: binding.application.appId, env: binding.application.environment, provider, sha256: sha256('registered target') },
		deployment,
	}
	const compiler = new TrustedCompiler({
		store: h.store,
		organizationId: binding.organizationId,
		registrations: [registration],
		resolveZeropsAllocation: zeropsAuthority?.resolveZeropsAllocation,
		proxyArtifactBindings: zeropsAuthority?.proxyArtifactBindings,
	})
	const input = {
		sourceBindingId: binding.sourceBindingId,
		source,
		registration: registration.registration,
		revisionId: revision.id,
		revisionDigest: revision.digest,
		modelFiles: revision.files,
		signal: new AbortController().signal,
	}
	return {
		...h,
		compiler,
		input,
		registration,
		project,
		revision,
		definition,
		zeropsAuthority,
		async close() {
			await zeropsAuthority?.close()
			h.sqlite.close()
		},
	}
}

export async function trustedIntegrationFixture(provider: 'cloudflare' | 'zerops' = 'cloudflare') {
	const h = await trustedCompilerFixture(provider)
	const action = h.definition.actions[0]
	const access = action?.access[0]
	if (!action || !access) throw new Error('Fixture action missing')
	const integration: TrustedIntegrationPlan = {
		id: uuidv7(),
		targetId: uuidv7(),
		url: 'https://integration.example.com/notify?target=equipment',
		method: 'POST',
		headerBindings: [{ name: 'Authorization', secretName: 'FABRIKA_INTEGRATION_NOTIFY' }],
		maxPayloadBytes: 1024,
		timeoutMs: 1000,
		maxAttempts: 3,
		maxAgeSeconds: 600,
	}
	const definition: DataDefinition = {
		...h.definition,
		schemaRevisionId: uuidv7(),
		actions: [{
			...action,
			mode: 'write',
			permission: 'records.write',
			integrationIds: [integration.id],
			access: [{ ...access, operations: ['read', 'create'], writeFields: access.readFields }],
		}],
	}
	const entity = definition.entities[0]
	const field = entity?.fields[0]
	if (!entity || !field) throw new Error('Fixture entity missing')
	const revision = await h.store.applyChanges(
		h.project.id,
		h.revision.id,
		[{
			path: 'src/server.ts',
			content: `import type { GeneratedDataClient } from '@fabrika/data-core'
export default { async fetch(request: Request, data: GeneratedDataClient): Promise<Response> {
	const result = await data.mutate({ idempotencyKey: crypto.randomUUID(),
		steps: new URL(request.url).pathname === '/effect-only' ? [] : [{ type: 'create', key: 'equipment', entityId: ${
				JSON.stringify(entity.id)
			}, values: [{ fieldId: ${JSON.stringify(field.id)}, value: 'equipment?' }], links: [] }],
		effects: [{ integrationId: ${JSON.stringify(integration.id)}, payload: { message: 'Ready' } }] })
	return Response.json(result)
} }
`,
		}],
		h.revision.plan,
		'employee',
		definition,
	)
	const registration: TrustedCompilerRegistration = {
		...h.registration,
		integrations: [integration],
		deployment: {
			...h.registration.deployment,
			mode: 'full',
			operatorPolicy: {
				...h.registration.deployment.operatorPolicy,
				entityAccess: definition.actions.flatMap(action => action.access),
				integrationIds: [integration.id],
			},
			routes: [{ path: '/', method: 'POST', actionId: action.id }, { path: '/effect-only', method: 'POST', actionId: action.id }],
		},
	}
	await h.zeropsAuthority?.allocateRevision(revision)
	const compiler = new TrustedCompiler({
		store: h.store,
		organizationId: h.registration.binding.organizationId,
		registrations: [registration],
		resolveZeropsAllocation: h.zeropsAuthority?.resolveZeropsAllocation,
		proxyArtifactBindings: h.zeropsAuthority?.proxyArtifactBindings,
	})
	return {
		...h,
		definition,
		revision,
		registration,
		compiler,
		integration,
		input: { ...h.input, revisionId: revision.id, revisionDigest: revision.digest, modelFiles: revision.files },
	}
}

test('Builder Zerops configuration preserves a Control colon namespace through the reserved readonly compiler lookup', async () => {
	const h = await trustedCompilerFixture()
	let custody: Awaited<ReturnType<typeof initializeControlRuntimeAllocationFixture>> | undefined
	try {
		custody = await initializeControlRuntimeAllocationFixture({
			binding: h.registration.binding,
			revision: h.revision,
			proxyArtifactBinding: {
				namespaceId: 'apps:preview',
				projectId: 'trustedproject'.padEnd(22, '0'),
				proxyServiceId: 'proxyservice'.padEnd(22, '0'),
				proxyHostname: 'proxy',
			},
		})
		const allocated = custody
		const { projectId: _projectId, ...template } = h.registration
		const operator = {
			organizationId: h.registration.binding.organizationId,
			controlApp: 'control',
			controlResource: 'https://control.example.com/api/automation/rpc',
			registrations: [{
				...template,
				source: custody.hosted.source,
				registration: custody.hosted.registration,
				deployment: {
					mode: 'full',
					provider: 'zerops',
					publicHost: h.registration.deployment.publicHost,
					iamIssuer: h.registration.deployment.iamIssuer,
					iamAudience: h.registration.binding.application.appId,
					iamRegistrationId: h.registration.deployment.iamRegistrationId,
					credentialRefs: h.registration.deployment.credentialRefs,
					operatorPolicy: h.registration.deployment.operatorPolicy,
					routes: h.registration.deployment.routes,
					trustedProjectId: custody.template.trustedProjectId,
					executionProjectId: custody.template.executionProjectId,
					databaseCredentialRef: 'vault/database',
					proxyArtifactBinding: custody.proxyArtifactBinding,
				},
			}],
		}
		const configured = hostedBuilderConfigurationSchema.parse(operator)
		const registration = configured.registrations[0]
		if (registration?.deployment.provider !== 'zerops') throw new Error('Configured Zerops registration missing')
		expect(registration.deployment.proxyArtifactBinding.namespaceId).toBe('apps:preview')
		for (const namespaceId of ['', ':apps', 'apps preview', 'a'.repeat(129)]) {
			expect(() =>
				hostedBuilderConfigurationSchema.parse({
					...operator,
					registrations: [{
						...registration,
						deployment: { ...registration.deployment, proxyArtifactBinding: { ...allocated.proxyArtifactBinding, namespaceId } },
					}],
				})
			).toThrow()
		}
		const options = {
			store: h.store,
			organizationId: configured.organizationId,
			registrations: configured.registrations,
			proxyArtifactBindings: allocated.allocations,
			resolveZeropsAllocation: (binding: BuilderBinding, revision: Pick<typeof h.revision, 'id' | 'digest'>, signal: AbortSignal) =>
				allocated.allocations.read({
					bindingId: binding.id,
					operationId: allocated.input.operationId,
					revisionId: revision.id,
					revisionDigest: revision.digest,
				}, signal),
		}
		const compiler = new HostedTrustedCompiler(options)
		const selected = await compiler.registration(h.project.id, h.revision.id)
		const request = { ...h.input, source: selected.source, registration: selected.registration }
		const effects = allocated.native.calls.filter(call => call.method !== 'GET').length
		const compiled = await compiler.compileEvidence(request)
		const metadata = compiled.compiledFiles.find(file => file.path === '.fabrika/placement.json')
		if (!metadata) throw new Error('Compiled placement missing')
		const raw: unknown = JSON.parse(metadata.content)
		if (typeof raw !== 'object' || raw === null || !('proxyArtifactBinding' in raw)) throw new Error('Compiled proxy binding missing')
		expect(parseZeropsProxyArtifactBinding(raw.proxyArtifactBinding)).toEqual(allocated.proxyArtifactBinding)
		const changed = new HostedTrustedCompiler({
			...options,
			registrations: [{
				...registration,
				deployment: {
					...registration.deployment,
					proxyArtifactBinding: { ...allocated.proxyArtifactBinding, namespaceId: 'appspreview' },
				},
			}],
		})
		await expect(changed.compileEvidence(request)).rejects.toThrow('proxy artifact binding not found')
		expect(allocated.native.calls.filter(call => call.method !== 'GET').length).toBe(effects)
	} finally {
		await custody?.close()
		await h.close()
	}
})

test('Zerops checked placement requires the exact reserved Control proxy binding and declares only consumed private secrets', async () => {
	const h = await trustedCompilerFixture('zerops')
	try {
		const authority = h.zeropsAuthority, deployment = h.registration.deployment
		if (!authority || deployment.provider !== 'zerops') throw new Error('Zerops fixture authority missing')
		const options = {
			store: h.store,
			organizationId: h.registration.binding.organizationId,
			resolveZeropsAllocation: authority.resolveZeropsAllocation,
			registrations: [h.registration],
		}
		await expect(new TrustedCompiler(options).compile(h.input)).rejects.toThrow('proxy artifact binding reader unavailable')
		for (
			const proxyArtifactBinding of [
				{ ...deployment.proxyArtifactBinding, namespaceId: 'foreign-namespace' },
				{ ...deployment.proxyArtifactBinding, proxyHostname: 'foreignproxy' },
				{ ...deployment.proxyArtifactBinding, proxyServiceId: 'foreignproxy'.padEnd(22, '0') },
			]
		) {
			const compiler = new TrustedCompiler({
				...options,
				proxyArtifactBindings: authority.proxyArtifactBindings,
				registrations: [{ ...h.registration, deployment: { ...deployment, proxyArtifactBinding } }],
			})
			await expect(compiler.compile(h.input)).rejects.toThrow('proxy artifact binding not found')
		}
		const compiler = new TrustedCompiler({
			...options,
			proxyArtifactBindings: authority.proxyArtifactBindings,
			registrations: [{ ...h.registration, deployment: { ...deployment, mode: 'full' } }],
		})
		const compiled = await compiler.compile(h.input)
		const metadata = compiled.compiledFiles.find(file => file.path === '.fabrika/placement.json')
		if (!metadata) throw new Error('Checked placement missing')
		const raw: unknown = JSON.parse(metadata.content)
		if (typeof raw !== 'object' || raw === null || !('proxyArtifactBinding' in raw) || !('trustedEnvironment' in raw)) {
			throw new Error('Checked proxy custody missing')
		}
		expect(parseZeropsProxyArtifactBinding(raw.proxyArtifactBinding)).toEqual(authority.proxyArtifactBinding)
		const contract = parseZeropsTrustedEnvironmentContract(raw.trustedEnvironment)
		expect(contract.mode).toBe('full')
		expect(contract.requiredSecrets).toEqual([
			'FABRIKA_DATABASE_URL',
			'FABRIKA_CURSOR_KEY',
			'FABRIKA_IAM_RPC_KEY',
			'FABRIKA_DATA_IAM_KEY',
			'FABRIKA_CANDIDATE_PROBE_KEY',
			'FABRIKA_DATA_INSPECTION_KEY',
			'FABRIKA_PROBE_SOURCE_KEY',
		])
	} finally {
		await h.close()
	}
})

test('compiler inspection metadata identifies the configured health read action and refuses ambiguous selection', async () => {
	for (const provider of ['cloudflare', 'zerops'] satisfies ('cloudflare' | 'zerops')[]) {
		const h = await trustedCompilerFixture(provider)
		try {
			const first = h.definition.actions[0]
			if (!first) throw new Error('Read action missing')
			const health = { ...first, id: uuidv7(), name: 'health' }
			const definition = { ...h.definition, schemaRevisionId: uuidv7(), actions: [first, health] }
			const revision = await h.store.applyChanges(h.project.id, h.revision.id, [], h.revision.plan, 'employee', definition)
			await h.zeropsAuthority?.allocateRevision(revision)
			const compileInspection = async (deployment: TrustedDeployment) => {
				const compiler = new TrustedCompiler({
					store: h.store,
					organizationId: h.registration.binding.organizationId,
					registrations: [{ ...h.registration, deployment }],
					resolveZeropsAllocation: h.zeropsAuthority?.resolveZeropsAllocation,
					proxyArtifactBindings: h.zeropsAuthority?.proxyArtifactBindings,
				})
				const output = await compiler.compile({ ...h.input, revisionId: revision.id, revisionDigest: revision.digest, modelFiles: revision.files })
				const metadata = output.compiledFiles.find(file => file.path === '.fabrika/placement.json')
				if (!metadata) throw new Error('Private placement metadata missing')
				const value: unknown = JSON.parse(metadata.content)
				if (typeof value !== 'object' || value === null || !('authorityInspection' in value)) throw new Error('Inspection metadata missing')
				return value.authorityInspection
			}
			const deployment: TrustedDeployment = {
				...h.registration.deployment,
				mode: 'full',
				routes: [{ path: '/health', method: 'GET', actionId: health.id }],
			}
			const inspection = parseInspectDataAuthorityEnrollmentInput(await compileInspection(deployment))
			expect(inspection).not.toBeNull()
			expect(inspection?.target.actionId).toBe(health.id)
			expect(inspection?.target.revisionId).toBe(revision.id)
			expect(inspection?.target.constraintsDigest).toBe(h.registration.binding.dataConstraintsDigest)
			expect(inspection?.dataRegistrationId).toBe(deployment.iamRegistrationId)
			expect(inspection?.publishedSource).toEqual({
				sourceBindingId: h.registration.binding.sourceBindingId,
				registrationSha256: h.registration.registration.sha256,
			})
			expect(inspection?.source).toEqual({ app: h.registration.binding.application.appId, audience: deployment.iamAudience })
			expect(await compileInspection({ ...deployment, routes: [...deployment.routes, { path: '/other', method: 'GET', actionId: first.id }] }))
				.toBeNull()
			expect(await compileInspection({ ...deployment, routes: [] })).toBeNull()
			expect(await compileInspection({ ...deployment, mode: 'bootstrap' })).toBeNull()
		} finally {
			await h.close()
		}
	}
})

test('operator integration plans publish only secret names and full-mode trusted dispatch declarations', async () => {
	for (const provider of ['cloudflare', 'zerops'] satisfies ('cloudflare' | 'zerops')[]) {
		const h = await trustedIntegrationFixture(provider)
		try {
			const { compiledFiles } = await h.compiler.compile(h.input)
			const configuration = compiledFiles.find(file => file.path === '.fabrika/runtime/config.ts')?.content ?? ''
			expect(configuration).toContain(h.integration.url)
			expect(configuration).toContain('FABRIKA_INTEGRATION_NOTIFY')
			expect(configuration).not.toContain('"value"')
			const source = compiledFiles.find(file => file.path === '.fabrika/runtime/trusted.ts')?.content ?? ''
			expect(source).toContain('new OutboxDispatcher')
			expect(source).toContain("status = 'pending'")
			expect(source).toContain('LIMIT 32')
			const descriptor = compiledFiles.find(file => file.path === 'fabrika.config.ts')?.content ?? ''
			if (provider === 'cloudflare') {
				expect(descriptor).toContain("crons: ['* * * * *']")
				expect(descriptor).toContain('FABRIKA_INTEGRATION_NOTIFY')
			} else {
				expect(compiledFiles.some(file => file.path.endsWith('dispatch-loop.ts'))).toBe(true)
			}
			const bootstrap = new TrustedCompiler({
				resolveZeropsAllocation: h.zeropsAuthority?.resolveZeropsAllocation,
				proxyArtifactBindings: h.zeropsAuthority?.proxyArtifactBindings,
				store: h.store,
				organizationId: h.registration.binding.organizationId,
				registrations: [{ ...h.registration, deployment: { ...h.registration.deployment, mode: 'bootstrap' } }],
			})
			const prepared = await bootstrap.compile(h.input)
			expect(prepared.compiledFiles.find(file => file.path === 'fabrika.config.ts')?.content ?? '').not.toContain('crons:')
			expect(prepared.compiledFiles.find(file => file.path === '.fabrika/runtime/trusted-entry.ts')?.content ?? '').not.toContain('scheduled(')
			expect(prepared.compiledFiles.find(file => file.path === '.fabrika/runtime/trusted.ts')?.content ?? '').not.toContain('OutboxDispatcher')
			expect(prepared.compiledFiles.some(file => file.path.endsWith('dispatch-loop.ts'))).toBe(false)
		} finally {
			await h.close()
		}
	}
})

test('missing registered integration or operator permission prevents publication', async () => {
	const h = await trustedIntegrationFixture()
	try {
		const missing = new TrustedCompiler({
			store: h.store,
			organizationId: h.registration.binding.organizationId,
			registrations: [{
				...h.registration,
				integrations: [],
				deployment: { ...h.registration.deployment, operatorPolicy: { ...h.registration.deployment.operatorPolicy, integrationIds: [] } },
			}],
		})
		await expect(missing.compile(h.input)).rejects.toThrow('integration is not registered')
		const denied = new TrustedCompiler({
			store: h.store,
			organizationId: h.registration.binding.organizationId,
			registrations: [{
				...h.registration,
				deployment: { ...h.registration.deployment, operatorPolicy: { ...h.registration.deployment.operatorPolicy, integrationIds: [] } },
			}],
		})
		await expect(denied.compile(h.input)).rejects.toThrow('integration is not registered')
	} finally {
		await h.close()
	}
})

test('raw integration credentials and prototype-shaped secret references are rejected without retaining values', async () => {
	const h = await trustedIntegrationFixture()
	try {
		const secret = 'raw-private-credential-must-not-ship'
		for (
			const integration of [
				{ ...h.integration, headers: [{ name: 'Authorization', value: secret }] },
				{ ...h.integration, headerBindings: [{ name: 'Authorization', secretName: 'FABRIKA_INTEGRATION_NOTIFY', value: secret }] },
				{ ...h.integration, headerBindings: [{ name: 'Authorization', secretName: '__proto__' }] },
				{ ...h.integration, headerBindings: [{ name: 'X-Fabrika-Token', secretName: 'FABRIKA_INTEGRATION_NOTIFY' }] },
				{ ...h.integration, headerBindings: [{ name: 'Cookie', secretName: 'FABRIKA_INTEGRATION_NOTIFY' }] },
				{ ...h.integration, url: `https://username:${secret}@integration.example.com/notify` },
			]
		) {
			try {
				new TrustedCompiler({
					store: h.store,
					organizationId: h.registration.binding.organizationId,
					registrations: [{ ...h.registration, integrations: [integration] }],
				})
				throw new Error('Expected invalid registration')
			} catch (error) {
				expect(error).toBeInstanceOf(Error)
				if (!(error instanceof Error)) throw error
				expect(error.message).toBe('Invalid trusted compiler registration')
				expect(error.message).not.toContain(secret)
				expect(error.cause).toBeUndefined()
			}
		}
	} finally {
		await h.close()
	}
})

test('compiles two arbitrary immutable SQL model revisions without executing their source', async () => {
	for (const domain of ['Equipment', 'Training']) {
		const h = await trustedCompilerFixture('cloudflare', domain)
		try {
			const evidence = await h.compiler.compileEvidence(h.input)
			expect(evidence.revision.definition).toEqual(h.definition)
			expect(evidence.modelPaths).toEqual(h.revision.files.map(file => file.path).sort())
			const config = evidence.compiledFiles.find(file => file.path === 'fabrika.config.ts')?.content ?? ''
			expect(config).toContain('runtimeRoles')
			expect(config).toContain(h.revision.id.replaceAll('-', ''))
			expect(config).toContain("'Data'")
			const migration = evidence.compiledFiles.find(file => file.path.endsWith('.sql'))?.content ?? ''
			expect(migration).toContain("'equipment?'")
			expect(migration).toContain('data_invocation_custody')
			h.sqlite.exec(migration)
			expect(h.sqlite.query<{ active_revision: string }, []>('SELECT active_revision FROM data_dataset_state').get()?.active_revision).toBe(
				h.revision.id,
			)
			const packageFile = evidence.compiledFiles.find(file => file.path === 'package.json')?.content ?? ''
			expect(packageFile).toContain('"@fabrika/data-core":"0.0.4"')
			expect(evidence.compiledFiles.every(file => !evidence.modelPaths.includes(file.path))).toBe(true)
			const bytes = [...h.revision.files, ...evidence.compiledFiles].reduce((sum, file) => sum + new TextEncoder().encode(file.content).byteLength, 0)
			expect(bytes).toBeLessThanOrEqual(262144)
		} finally {
			await h.close()
		}
	}
})

test('full source, plan and definition tampering cannot use model-only digest evidence', async () => {
	const h = await trustedCompilerFixture()
	try {
		await expect(h.compiler.compile({ ...h.input, revisionDigest: await deliveryModelRevisionSha256(h.input.modelFiles) })).rejects.toThrow()
		for (
			const tampered of [
				{ ...h.revision, plan: { ...h.revision.plan, summary: 'Tampered plan' } },
				{ ...h.revision, definition: { ...h.definition, schemaRevisionId: uuidv7() } },
				{ ...h.revision, files: h.revision.files.map(file => ({ ...file, content: `${file.content}\nchanged` })) },
			]
		) {
			h.sqlite.run('UPDATE builder_revisions SET document = ? WHERE id = ?', [JSON.stringify(tampered), h.revision.id])
			await expect(h.compiler.compile(h.input)).rejects.toThrow('Revision digest mismatch')
		}
	} finally {
		await h.close()
	}
})

test('registered project, actors, app/environment, repo connection and trusted files cannot be retargeted', async () => {
	const h = await trustedCompilerFixture('zerops')
	try {
		for (const path of ['package.json', 'fabrika.config.ts', '.fabrika', 'src', '.github/workflows/publish.yml']) {
			await expect(h.compiler.compile({ ...h.input, modelFiles: [...h.input.modelFiles, { path, content: 'override' }] })).rejects.toThrow()
		}
		await expect(h.compiler.compile({ ...h.input, registration: { ...h.input.registration, env: 'staging' } })).rejects.toThrow('binding mismatch')
		await expect(h.compiler.compile({ ...h.input, source: { ...h.registration.source, ref: 'refs/heads/other' } })).rejects.toThrow('binding mismatch')
		expect(() => new TrustedCompiler({ store: h.store, organizationId: 'other', registrations: [h.registration] })).toThrow()
		const compiler = new TrustedCompiler({
			store: h.store,
			organizationId: h.registration.binding.organizationId,
			registrations: [{ ...h.registration, allowedActors: ['other-actor'] }],
		})
		await expect(compiler.compile(h.input)).rejects.toThrow('binding mismatch')
		const result = await h.compiler.compile(h.input)
		const companions = result.compiledFiles.find(file => file.path.endsWith('companion-services.json'))?.content ?? ''
		if (h.registration.deployment.provider !== 'zerops') throw new Error('Zerops fixture deployment missing')
		expect(companions).toContain(h.registration.deployment.trustedProjectId)
		expect(companions).toContain(h.registration.deployment.executionProjectId)
		expect(companions).toContain('"independentCapabilityRequired":true')
	} finally {
		await h.close()
	}
})

test('fresh preview identity changes per revision without rewriting immutable schema identity', async () => {
	const h = await trustedCompilerFixture()
	try {
		const before = await h.compiler.compile(h.input)
		const next = { ...h.revision, id: uuidv7(), parentId: h.revision.id }
		next.digest = revisionDigest(next.files, next.plan, next.definition)
		h.sqlite.run('INSERT INTO builder_revisions (id, project_id, document) VALUES (?, ?, ?)', [next.id, next.projectId, JSON.stringify(next)])
		const after = await h.compiler.compile({ ...h.input, revisionId: next.id })
		const beforePlacement = before.compiledFiles.find(file => file.path === '.fabrika/placement.json')?.content ?? ''
		const afterPlacement = after.compiledFiles.find(file => file.path === '.fabrika/placement.json')?.content ?? ''
		expect(beforePlacement).not.toBe(afterPlacement)
		expect(afterPlacement).toContain(h.definition.schemaRevisionId)
		expect(afterPlacement).toContain(next.id)
		expect(afterPlacement).toContain('requiresOperatorApproval')
	} finally {
		await h.close()
	}
})

test('the per-file content budget includes compiler-owned runtime configuration', async () => {
	const h = await trustedCompilerFixture()
	try {
		const action = h.definition.actions[0]
		if (!action) throw new Error('Fixture action missing')
		const deployment = {
			...h.registration.deployment,
			routes: Array.from({ length: 100 }, (_, index) => ({
				path: `/${index}/${'a'.repeat(1000)}`,
				method: 'GET',
				actionId: action.id,
			} satisfies TrustedDeployment['routes'][number])),
		}
		const compiler = new TrustedCompiler({
			store: h.store,
			organizationId: h.registration.binding.organizationId,
			registrations: [{ ...h.registration, deployment }],
		})
		await expect(compiler.compile(h.input)).rejects.toMatchObject({ status: 413 })
	} finally {
		await h.close()
	}
})

test('the total budget sums all model and trusted UTF-8 contents', async () => {
	const h = await trustedCompilerFixture('zerops')
	try {
		const entity = h.definition.entities[0]
		if (!entity) throw new Error('Fixture entity missing')
		const fields = Array.from({ length: 8 }, (_, index) => ({
			id: uuidv7(),
			name: `field${index}`,
			nullable: false,
			scalar: { type: 'enum', values: Array.from({ length: 128 }, (_, value) => `${value}${'a'.repeat(51)}`) },
		} satisfies DataDefinition['entities'][number]['fields'][number]))
		const definition = { ...h.definition, schemaRevisionId: uuidv7(), entities: [{ ...entity, fields: [...entity.fields, ...fields] }] }
		const files = h.revision.files.map(file => ({ ...file, content: 'a'.repeat(32000) }))
		const revision = await h.store.applyChanges(h.project.id, h.revision.id, files, h.revision.plan, 'employee', definition)
		await h.zeropsAuthority?.allocateRevision(revision)
		await expect(h.compiler.compile({ ...h.input, revisionId: revision.id, modelFiles: revision.files, revisionDigest: revision.digest })).rejects
			.toThrow('Publication source too large')
	} finally {
		await h.close()
	}
})
