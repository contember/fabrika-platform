import type { AuthContext, VerifiedAuthContext } from '@fabrika/auth'
import { uuidv7 } from '@fabrika/auth-core'
import type { DataDefinition } from '@fabrika/data-contract'
import type {
	ExecutionAccess,
	ExecutionAttempt,
	ExecutionHandle,
	ExecutionInput,
	ExecutionObservation,
	ExecutionProvider,
} from '@fabrika/provider-contract'
import { z } from 'zod'
import type { BuilderBinding } from '../bindings'
import { BuilderExecutionRuntime } from '../execution-coordinator'
import { executionHandleSchema, sha256 } from '../persistence/contracts'
import { MemoryBlobs, sqliteHarness } from '../persistence/test-harness'
import { BuilderService } from '../service'

export const testPlan = { summary: 'Test application', decisions: ['Use bounded source'], acceptance: ['Run tests'] }

export function testBinding(appId = 'consumer-test-application'): BuilderBinding {
	return {
		id: uuidv7(),
		organizationId: 'consumer-test-organization',
		repository: { owner: 'test-owner', name: appId, baseBranch: 'main', connectionId: 'test-connection-not-connected' },
		application: { appId, environment: 'staging' },
		sourceBindingId: 'test-source-binding',
		executionTarget: { provider: 'consumer-test-execution', version: 1, payload: { preset: 'test' } },
		dataRegistrationId: 'test-registration-not-provisioned',
		dataConstraintsDigest: sha256('test operator constraints'),
	}
}

export function testDefinition(name = 'Item'): DataDefinition {
	const entityId = uuidv7()
	const fieldId = uuidv7()
	return {
		formatVersion: 1,
		schemaRevisionId: uuidv7(),
		kernelVersion: 1,
		entities: [{
			id: entityId,
			name,
			fields: [{ id: fieldId, name: 'title', scalar: { type: 'text', maxLength: 200 }, nullable: false }],
			unique: [],
			indexes: [],
		}],
		relations: [],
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
		workflows: [],
	}
}

export function testAuth(kind: 'oauth' | 'session' = 'oauth', projects: string[] | null = null): VerifiedAuthContext {
	return {
		ok: true,
		principal: { id: 'test-actor', type: 'user', label: 'Test person' },
		authentication: kind === 'session'
			? { kind: 'session', sessionId: 'test-session' }
			: { kind: 'oauth', clientId: 'test-client', grantId: 'test-grant', scopes: ['builder'], downstream: [] },
		delegationTargets: null,
		canDelegateTo: () => false,
		can: (_action, scope) => projects === null || (scope?.type === 'project' && projects.includes(scope.value)),
		scopedTo: (_action, dimension) => dimension === 'project' ? projects : [],
		audit: async () => {},
	}
}

interface Resource {
	attempt: ExecutionAttempt
	observation: ExecutionObservation
}

export class ControlledExecution implements ExecutionProvider {
	readonly id = 'consumer-test-execution'
	readonly content = new TextEncoder().encode('export default { fetch: () => new Response("checked") }')
	readonly resources = new Map<string, Resource>()
	dispatches = 0
	failChecks = false
	private releaseDispatch = () => {}
	private admittedDispatch = () => {}
	readonly admitted = new Promise<void>((resolve) => {
		this.admittedDispatch = resolve
	})
	private readonly allowed = new Promise<void>((resolve) => {
		this.releaseDispatch = resolve
	})

	release(): void {
		this.releaseDispatch()
	}

	private resource(handle: ExecutionHandle): Resource {
		const parsed = executionHandleSchema.parse(handle)
		const resource = this.resources.get(parsed.payload.reference)
		if (parsed.provider !== this.id || !resource) throw new Error('Unknown test resource')
		return resource
	}

	async prepare(input: { attempt: ExecutionAttempt }): Promise<ExecutionHandle> {
		const reference = input.attempt.attemptId
		if (!this.resources.has(reference)) {
			this.resources.set(reference, {
				attempt: input.attempt,
				observation: { state: 'prepared', health: null, artifact: null, failure: null },
			})
		}
		return { provider: this.id, version: 1, payload: { reference } }
	}

	async dispatch(handle: ExecutionHandle, input: ExecutionInput, access: ExecutionAccess): Promise<void> {
		await access.assertCurrent()
		const resource = this.resource(handle)
		if (input.kind !== 'check' || resource.observation.state !== 'prepared') throw new Error('Unexpected test dispatch')
		this.dispatches++
		resource.observation = { ...resource.observation, state: 'running' }
		this.admittedDispatch()
		await this.allowed
		await access.assertCurrent()
		resource.observation = {
			state: this.failChecks ? 'failed' : 'succeeded',
			health: null,
			failure: null,
			artifact: this.failChecks ? null : {
				digest: sha256(this.content),
				revisionDigest: resource.attempt.revisionDigest,
				recipeDigest: input.recipeDigest,
				executionProvider: this.id,
				format: 'bun-server-js-v1',
				bytes: this.content.byteLength,
			},
		}
	}

	async inspect(handle: ExecutionHandle): Promise<ExecutionObservation> {
		return this.resource(handle).observation
	}
	async readArtifact(): Promise<Uint8Array> {
		return this.content
	}
	async renew(_handle: ExecutionHandle, access: ExecutionAccess): Promise<'not-required'> {
		await access.assertCurrent()
		return 'not-required'
	}
	async stop(handle: ExecutionHandle, access: ExecutionAccess): Promise<'confirmed'> {
		await access.assertCurrent()
		const resource = this.resource(handle)
		resource.observation = { ...resource.observation, state: 'stopped' }
		return 'confirmed'
	}
	async forward(): Promise<Response> {
		throw new Error('Preview unavailable')
	}
	async inventory() {
		return { items: [], next: null }
	}
}

export function consumerHarness(origin = 'http://builder.example.test', bindings: readonly BuilderBinding[] = []) {
	const harness = sqliteHarness()
	const blobs = new MemoryBlobs()
	const execution = new ControlledExecution()
	const runtime = new BuilderExecutionRuntime({
		store: harness.store,
		blobs,
		execution,
		installationId: uuidv7(),
		target: { provider: execution.id, version: 1, payload: { preset: 'test' } },
	})
	const service = new BuilderService(harness.store, runtime, { bindings }, origin)
	return { ...harness, blobs, execution, runtime, service }
}

export async function testProject(service: BuilderService, auth: AuthContext = testAuth()) {
	if (!auth.principal) throw new Error('Expected fixture principal')
	const project = await service.store.createProject('Test project', 'Historical team-request fixture', testPlan, auth.principal.id)
	return service.get(auth, project.id)
}

export const publicJobSchema = z.object({
	id: z.string().uuid(),
	projectId: z.string().uuid(),
	revisionId: z.string().uuid(),
	status: z.enum(['queued', 'running', 'passed', 'failed', 'cancelled']),
	log: z.string(),
	createdAt: z.string(),
	finishedAt: z.string().nullable(),
})
