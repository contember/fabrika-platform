import type {
	ExecutionAccess,
	ExecutionAttempt,
	ExecutionHandle,
	ExecutionInput,
	ExecutionInventoryScope,
	ExecutionObservation,
	ExecutionProvider,
} from '@fabrika/provider-contract'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { executionHandleSchema, sha256 } from '../src/persistence/contracts'

interface Resource {
	attempt: ExecutionAttempt
	observation: ExecutionObservation
	bytes: Uint8Array | null
	inputDigest: string | null
}

export class ConnectedExecution implements ExecutionProvider {
	readonly id = 'acceptance-execution'
	readonly resources = new Map<string, Resource>()
	readonly inputs: ExecutionInput[] = []
	dispatches = 0
	loseNextObservation = false

	private resource(handle: ExecutionHandle): Resource {
		const parsed = executionHandleSchema.parse(handle)
		const resource = this.resources.get(parsed.payload.reference)
		if (parsed.provider !== this.id || !resource) throw new Error('Unknown execution resource')
		return resource
	}
	async prepare(input: { attempt: ExecutionAttempt }): Promise<ExecutionHandle> {
		const reference = input.attempt.attemptId
		if (!this.resources.has(reference)) {
			this.resources.set(reference, {
				attempt: input.attempt,
				observation: { state: 'prepared', health: null, artifact: null, failure: null },
				bytes: null,
				inputDigest: null,
			})
		}
		return { provider: this.id, version: 1, payload: { reference } }
	}
	async dispatch(handle: ExecutionHandle, input: ExecutionInput, access: ExecutionAccess): Promise<void> {
		await access.assertCurrent()
		const resource = this.resource(handle)
		if (input.kind !== 'check' || resource.observation.state !== 'prepared') throw new Error('Execution dispatch rejected')
		const digest = sha256(JSON.stringify(input))
		if (resource.inputDigest !== null && resource.inputDigest !== digest) throw new Error('Check input changed')
		resource.inputDigest = digest
		this.inputs.push(input)
		this.dispatches++
		const workspace = await mkdtemp('/tmp/opencode/fabrika-connected-check-')
		try {
			await symlink(join(import.meta.dir, '../node_modules'), join(workspace, 'node_modules'))
			for (const file of input.files) {
				const path = join(workspace, file.path)
				await mkdir(dirname(path), { recursive: true })
				await writeFile(path, file.content)
			}
			const tests = input.files.filter(file => file.path.endsWith('.test.ts')).map(file => `./${file.path}`)
			if (!tests.length) throw new Error('Check source has no executable tests')
			const child = Bun.spawn([process.execPath, 'test', ...tests], { cwd: workspace, env: {}, stdout: 'pipe', stderr: 'pipe' })
			const [exit] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
			if (exit !== 0) throw new Error('Application tests failed')
			const transpiler = new Bun.Transpiler({ loader: 'ts', target: 'bun' })
			for (const file of input.files.filter(file => file.path.endsWith('.ts'))) transpiler.transformSync(file.content)
			const server = input.files.find(file => file.path === 'src/server.ts')
			if (!server) throw new Error('Server missing')
			resource.bytes = new TextEncoder().encode(transpiler.transformSync(server.content))
			resource.observation = {
				state: 'succeeded',
				health: null,
				failure: null,
				artifact: {
					digest: sha256(resource.bytes),
					revisionDigest: resource.attempt.revisionDigest,
					recipeDigest: input.recipeDigest,
					executionProvider: this.id,
					format: 'bun-server-js-v1',
					bytes: resource.bytes.byteLength,
				},
			}
		} catch {
			resource.observation = { state: 'failed', health: null, artifact: null, failure: { category: 'command-failed', resolution: 'none' } }
		} finally {
			await rm(workspace, { recursive: true, force: true })
		}
	}
	async inspect(handle: ExecutionHandle): Promise<ExecutionObservation> {
		if (this.loseNextObservation) {
			this.loseNextObservation = false
			throw new Error('Execution transport disconnected after dispatch')
		}
		return this.resource(handle).observation
	}
	async readArtifact(handle: ExecutionHandle): Promise<Uint8Array> {
		const bytes = this.resource(handle).bytes
		if (!bytes) throw new Error('Artifact missing')
		return bytes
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
		throw new Error('Generated application forwarding belongs to the trusted lifecycle fixture')
	}
	async inventory(scope: ExecutionInventoryScope) {
		return {
			items: [...this.resources.entries()].filter(([, resource]) => resource.attempt.installationId === scope.installationId).map((
				[reference, resource],
			) => ({
				handle: { provider: this.id, version: 1, payload: { reference } },
				attempt: resource.attempt,
				observation: resource.observation,
			})),
			next: null,
		}
	}
}
