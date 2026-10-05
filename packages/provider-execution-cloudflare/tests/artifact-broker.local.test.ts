import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { workerBuildReceiptSchema, workerBuildRequestSchema } from '../src/artifact-protocol'
import { hash } from '../src/schemas'
import { checkInput } from './harness'

const environment = z.object({ FABRIKA_TEST_CLOUDFLARE_BROKER_IMAGE: z.string().regex(/^sha256:[a-f0-9]{64}$/).optional() }).parse(process.env)
const image = environment.FABRIKA_TEST_CLOUDFLARE_BROKER_IMAGE
const suite = image ? describe : describe.skip
async function docker(args: string[], input?: string) {
	const process = Bun.spawn({
		cmd: ['docker', ...args],
		stdin: input === undefined ? 'ignore' : new TextEncoder().encode(input),
		stdout: 'pipe',
		stderr: 'pipe',
	})
	const [stdout, stderr, code] = await Promise.all([new Response(process.stdout).text(), new Response(process.stderr).text(), process.exited])
	if (code !== 0) throw new Error(`Docker fixture failed: ${stderr}`)
	return (args[0] === 'logs' ? `${stdout}${stderr}` : stdout).trim()
}

export async function artifactBuildFixture(
	serverSource = "import { answer } from './app'; export default { async fetch() { return Response.json({ answer }) } }",
) {
	const input = await checkInput()
	input.files = input.files.map(file => file.path === 'src/server.ts' ? { ...file, content: serverSource } : file)
	const id = '00000000-0000-4000-8000-000000000001'
	return workerBuildRequestSchema.parse({
		reference: crypto.randomUUID(),
		projectId: id,
		revisionId: id,
		revisionDigest: 'a'.repeat(64),
		compilationDigest: 'b'.repeat(64),
		compilerReceiptDigest: 'c'.repeat(64),
		checkReference: id,
		checkInput: input,
		probe: { inspectionInput: {}, enrollment: {}, health: {} },
		configuration: {
			mode: 'full',
			binding: {
				projectId: id,
				appId: 'app',
				environment: 'preview',
				datasetId: id,
				revisionId: id,
				generation: 'a'.repeat(64),
				executionFence: 1,
				constraintsDigest: 'b'.repeat(64),
			},
			definition: { formatVersion: 1, schemaRevisionId: id, kernelVersion: 1, entities: [], relations: [], workflows: [], actions: [] },
			operatorPolicy: { owner: 'actor', scopes: null, entityAccess: [] },
			routes: [],
			issuer: 'https://iam.invalid',
			audience: 'app',
			allowedOrigins: ['https://app.invalid'],
			dataEndpoint: 'https://app.invalid/data',
			generatedOrigin: 'https://generated.invalid',
			privateCandidateHost: null,
			candidatePlacement: null,
			dataIamRegistrationId: 'data-registration',
			integrationPlans: [],
		},
	})
}

export async function dockerBuildFixture(request: Awaited<ReturnType<typeof artifactBuildFixture>>) {
	if (!image) throw new Error('Prebuilt image fixture required')
	const name = `fabrika-worker-build-${crypto.randomUUID()}`
	await docker([
		'run',
		'--detach',
		'--pull=never',
		'--network=none',
		'--memory=256m',
		'--cpus=1',
		'--pids-limit=64',
		'--cap-drop=ALL',
		'--cap-add=SETUID',
		'--cap-add=SETGID',
		'--cap-add=DAC_OVERRIDE',
		'--cap-add=KILL',
		'--name',
		name,
		image,
	])
	try {
		for (let attempt = 0; attempt < 100; attempt++) {
			try {
				await docker(['exec', name, 'bun', '-e', "if ((await fetch('http://127.0.0.1:8080/')).status !== 404) process.exit(1)"])
				break
			} catch {
				if (attempt === 99) throw new Error('Broker startup failed')
				await Bun.sleep(25)
			}
		}
		const body = JSON.stringify(request)
		const client =
			"const body = await new Response(Bun.stdin.stream()).text(); const response = await fetch('http://127.0.0.1:8080/worker-build', {method:'POST',body}); console.log(JSON.stringify({status:response.status,body:await response.text()}))"
		const response = z.object({ status: z.number(), body: z.string() }).parse(JSON.parse(await docker(['exec', '-i', name, 'bun', '-e', client], body)))
		if (response.status !== 200) console.info(await docker(['logs', name]))
		const retry = z.object({ status: z.number(), body: z.string() }).parse(JSON.parse(await docker(['exec', '-i', name, 'bun', '-e', client], body)))
		expect(retry).toEqual(response)
		return response
	} finally {
		await docker(['rm', '--force', name])
	}
}

suite('fixed offline operator catalog Worker builds', () => {
	test('real Container emits native trusted Data, generated bridge, proxy and deny bootstrap modules', async () => {
		const request = await artifactBuildFixture()
		const response = await dockerBuildFixture(request)
		expect(response.status).toBe(200)
		const receipt = workerBuildReceiptSchema.parse(JSON.parse(response.body))
		expect(receipt.requestDigest).toBe(await hash(JSON.stringify(request)))
		for (const module of receipt.modules) {
			expect(module.digest).toBe(await hash(module.source))
			expect(module.source).not.toMatch(/(?:node:|bun:|oblaka-iac|platform-node)/)
		}
		const trusted = receipt.modules.find(module => module.role === 'trusted')?.source
		const generated = receipt.modules.find(module => module.role === 'generated')?.source
		const bootstrap = receipt.modules.find(module => module.role === 'bootstrap')?.source
		expect(trusted).toContain('cloudflare:workers')
		expect(trusted).toContain('mountCandidateProbe')
		expect(trusted).toContain(request.reference)
		expect(trusted).toContain('Data')
		expect(trusted).toContain('IAM_DATA_ENROLLMENT_INSPECTION.inspectEnrollment')
		expect(trusted).not.toContain('IAM_DATA_INSPECTION')
		expect(trusted).not.toContain('.enrollTarget(')
		expect(trusted).not.toContain('.enrollInspectionTarget(')
		expect(generated).toContain('answer')
		expect(generated).not.toContain('FABRIKA_DATA_IAM_KEY')
		expect(generated).not.toContain('DataService')
		expect(bootstrap).toContain('Trusted candidate is not active')
	}, 30_000)

	test('model imports cannot pull a host builtin or trusted catalog into generated execution', async () => {
		for (const imported of ['node:fs', '../trusted.js', '@fabrika/provider-cloudflare', 'cloudflare:workers']) {
			const request = await artifactBuildFixture(
				`import * as forbidden from '${imported}'; export default { fetch() { return Response.json(forbidden) } }`,
			)
			expect((await dockerBuildFixture(request)).status).toBe(503)
		}
	}, 60_000)
})
