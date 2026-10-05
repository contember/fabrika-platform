import { expect } from 'bun:test'
import { z } from 'zod'
import { providerConfig } from '../../provider-execution-swarmvm/broker/fixtures'
import { containerFixture } from '../../provider-execution-swarmvm/src/__tests__/fixtures'
import { CHECK_RECIPE, RECIPE_DIGEST, sha256 } from './persistence/contracts'

const commandSchema = z.strictObject({ command: z.tuple([z.literal('/opt/fabrika/swarmvm-broker'), z.string()]), timeoutSeconds: z.literal(600) })
const bindingSchema = z.object({
	jobId: z.uuid(),
	sourceId: z.uuid(),
	inputHash: z.string(),
	sourceDigest: z.string(),
	recipeDigest: z.string(),
	action: z.enum(['begin', 'putchunk', 'run', 'status', 'artifact', 'terminate']),
	offset: z.number().optional(),
})

export class SwarmHttpFixture {
	readonly effects: string[] = []
	readonly artifact = new TextEncoder().encode('export default { fetch: () => new Response("checked") };\n')
	readonly lease = 'PRIVATE_LEASE_FROM_SWARM'
	lostRun = false
	deleted = false
	async fetch(url: string, init: RequestInit): Promise<Response> {
		expect(init.redirect).toBe('manual')
		expect(init.credentials).toBe('omit')
		expect(url).not.toContain(providerConfig.apiToken)
		expect(new Headers(init.headers).get('Authorization')).toBe(`Bearer ${providerConfig.apiToken}`)
		const path = new URL(url).pathname
		this.effects.push(`${init.method} ${path}`)
		if (path === '/container/acquire') {
			expect(init.method).toBe('POST')
			expect(JSON.parse(typeof init.body === 'string' ? init.body : '')).toEqual({ start: true, clean: true, leaseTtlSeconds: 600 })
			return Response.json({ ...containerFixture, lease: this.lease })
		}
		if (path === '/container/container-one' && init.method === 'GET') {
			return this.deleted
				? Response.json({ error: { code: 'containerAction', message: '', meta: [{ metadata: { reason: ['container-not-found'] } }] } }, { status: 400 })
				: Response.json(containerFixture)
		}
		expect(new Headers(init.headers).get('X-Swarm-Lease')).toBe(this.lease)
		if (path === '/container/container-one' && init.method === 'DELETE') {
			expect(new URL(url).searchParams.get('wait')).toBe('true')
			this.deleted = true
			return new Response(null, { status: 200 })
		}
		expect(path).toBe('/container/container-one/exec')
		if (typeof init.body !== 'string') throw new Error('Missing exec body')
		expect(new TextEncoder().encode(init.body).length).toBeLessThanOrEqual(65536)
		const command = commandSchema.parse(JSON.parse(init.body))
		const raw: unknown = JSON.parse(Buffer.from(command.command[1], 'base64').toString('utf8'))
		const request = bindingSchema.parse(raw)
		this.effects.push(`broker ${request.action}`)
		expect(JSON.stringify(raw)).not.toContain(providerConfig.apiToken)
		expect(JSON.stringify(raw)).not.toContain(this.lease)
		expect(request.recipeDigest).toBe(RECIPE_DIGEST)
		if (request.action === 'begin') {
			const begin = z.object({ files: z.array(z.object({ path: z.string() })).length(4) }).parse(raw)
			expect(begin.files.map(file => file.path)).toEqual(['src/app.ts', 'src/server.ts', 'src/app.test.ts', '.fabrika/intent/brief.md'])
		}
		if (request.action === 'run' && this.lostRun) throw new Error(`Lost run ${providerConfig.apiToken}`)
		const completed = request.action === 'run' || request.action === 'artifact'
		const receipt = {
			jobId: request.jobId,
			sourceId: request.sourceId,
			inputHash: request.inputHash,
			sourceDigest: request.sourceDigest,
			recipeDigest: request.recipeDigest,
			protocol: 1,
			action: request.action,
			requestDigest: sha256(JSON.stringify(raw)),
			brokerSha256: providerConfig.brokerSha256,
			image: CHECK_RECIPE.image,
			uid: 2023,
			platformCredentialsAbsent: true,
			state: completed ? 'completed' : request.action === 'terminate' ? 'terminated' : request.action === 'status' ? 'unknown' : 'ready',
			workloadClosed: request.action !== 'status',
			exitCode: completed ? 0 : null,
			artifact: completed ? { digest: sha256(this.artifact), bytes: this.artifact.length } : null,
			data: request.action === 'artifact' ? Buffer.from(this.artifact).toString('base64') : null,
			offset: request.action === 'artifact' ? request.offset : null,
		}
		return new Response(
			`${JSON.stringify({ type: 'stdout', data: Buffer.from(JSON.stringify(receipt)).toString('base64') })}\n${
				JSON.stringify({ type: 'exit', exitCode: 0 })
			}\n`,
		)
	}
}
