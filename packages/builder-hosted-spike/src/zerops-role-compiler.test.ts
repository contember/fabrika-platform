import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { parseZeropsRuntimeRoles, zeropsRuntimeRolesFromAllocation } from '../../provider-zerops/src/runtime-placement'
import { sha256 } from './persistence/contracts'
import { TrustedCompiler } from './trusted-compiler'
import { trustedCompilerFixture } from './trusted-compiler.test'

test('Zerops compiler pins the finalized native allocation and builds the exact isolated role archives', async () => {
	const h = await trustedCompilerFixture('zerops')
	const directory = await mkdtemp('/tmp/opencode/fabrika-zerops-roles-')
	try {
		if (!h.zeropsAuthority) throw new Error('Zerops compiler authority missing')
		const allocation = await h.zeropsAuthority.resolveZeropsAllocation(h.registration.binding, h.revision, h.input.signal)
		const roles = zeropsRuntimeRolesFromAllocation(allocation)
		const compiled = await h.compiler.compile(h.input)
		const files = [...compiled.compiledFiles, ...h.revision.files]
		await symlink(join(import.meta.dir, '../node_modules'), join(directory, 'node_modules'))
		for (const file of files) {
			const path = join(directory, file.path)
			await mkdir(dirname(path), { recursive: true })
			await writeFile(path, file.content)
		}
		await writeFile(
			join(directory, 'native-witness.ts'),
			`import config from './fabrika.config'
import { assertZeropsRuntimeRoleManifest, compileFabrikaManifest, createZeropsArtifactSourceDescriptor,
 finalizeZeropsRuntimePlacement, parseZeropsRuntimeAllocationReceipt, planZeropsRuntimePlacement } from '@fabrika/provider-zerops'
const allocation = parseZeropsRuntimeAllocationReceipt(JSON.parse(${JSON.stringify(JSON.stringify(allocation))}))
const descriptor = await createZeropsArtifactSourceDescriptor(await Bun.file('zerops.yaml').text())
const binding = finalizeZeropsRuntimePlacement(allocation, { commitSha: '${'a'.repeat(40)}', sourceDescriptorSha256: descriptor.sha256 })
const manifest = compileFabrikaManifest(config, '${h.registration.binding.application.environment}', descriptor, binding)
assertZeropsRuntimeRoleManifest(manifest, binding.runtimeRoles)
const plan = planZeropsRuntimePlacement(manifest, binding)
console.log(JSON.stringify({ roles: plan.runtimeRoles, transport: plan.transport, services: plan.services, allocation: plan.allocation }))
`,
		)
		const witness = Bun.spawn([process.execPath, 'native-witness.ts'], { cwd: directory, env: {}, stdout: 'pipe', stderr: 'pipe' })
		const [exit, output, errors] = await Promise.all([witness.exited, new Response(witness.stdout).text(), new Response(witness.stderr).text()])
		expect(exit, errors).toBe(0)
		const result = z.object({
			roles: z.unknown().transform(parseZeropsRuntimeRoles),
			transport: z.object({
				dataUrl: z.string(),
				generatedUrl: z.string(),
				generatedProtocol: z.literal('generated-runtime-http'),
			}),
			services: z.object({ trusted: z.object({ httpPort: z.literal(8080) }), generated: z.object({ httpPort: z.literal(8080) }) }),
		}).parse(JSON.parse(output))
		expect(result.roles).toEqual(roles)
		expect(result.transport.dataUrl).toBe(`${allocation.dataOrigin}/data`)
		expect(result.transport.generatedUrl).toBe(allocation.generatedOrigin)
		const metadata = files.find(file => file.path === '.fabrika/companion-services.json')
		if (!metadata) throw new Error('Role archive metadata missing')
		const archives = z.object({
			companionServiceRoles: z.array(z.object({
				role: z.enum(['trusted', 'generated']),
				hostname: z.string(),
				entrypoint: z.string(),
				packageIdentity: z.string(),
				files: z.array(z.object({ path: z.string(), sha256: z.string() })),
			})),
		}).parse(JSON.parse(metadata.content))
		for (const archive of archives.companionServiceRoles) {
			expect(archive.hostname).toBe(roles[archive.role])
			const archiveDirectory = join(directory, archive.role)
			await mkdir(archiveDirectory)
			for (const expected of archive.files) {
				const file = files.find(file => file.path === expected.path)
				if (!file) throw new Error('Archive source missing')
				expect(sha256(file.content)).toBe(expected.sha256)
				const path = join(archiveDirectory, file.path)
				await mkdir(dirname(path), { recursive: true })
				await writeFile(path, file.content)
			}
			const manifest = z.object({ name: z.string() }).parse(await Bun.file(join(archiveDirectory, 'package.json')).json())
			expect(manifest.name).toBe(archive.packageIdentity)
			const build = Bun.spawn([process.execPath, '.fabrika/build.ts', archive.role], { cwd: archiveDirectory, env: {}, stdout: 'pipe', stderr: 'pipe' })
			const [buildExit, buildOutput, buildErrors] = await Promise.all([
				build.exited,
				new Response(build.stdout).text(),
				new Response(build.stderr).text(),
			])
			expect(buildExit, `${buildOutput}${buildErrors}`).toBe(0)
			const bundle = await Bun.file(join(archiveDirectory, archive.entrypoint)).text()
			expect(bundle).toContain('8080')
			if (archive.role === 'generated') {
				expect(archive.files.every(file => !file.path.includes('trusted') && !file.path.includes('candidate-probe'))).toBe(true)
				for (const value of ['FABRIKA_DATABASE_URL', 'FABRIKA_IAM_RPC_KEY', 'mountCandidateProbe']) expect(bundle).not.toContain(value)
			} else {
				expect(archive.files.every(file => !file.path.startsWith('src/') && !file.path.includes('generated'))).toBe(true)
			}
		}
	} finally {
		await h.close()
		await rm(directory, { recursive: true, force: true })
	}
}, 60_000)

test('Zerops compilation refuses missing or retargeted allocation receipts before emitting provider source', async () => {
	const h = await trustedCompilerFixture('zerops')
	try {
		const options = { store: h.store, organizationId: h.registration.binding.organizationId, registrations: [h.registration] }
		await expect(new TrustedCompiler(options).compile(h.input)).rejects.toThrow('allocation receipt unavailable')
		if (!h.zeropsAuthority) throw new Error('Zerops compiler authority missing')
		const allocation = await h.zeropsAuthority.resolveZeropsAllocation(h.registration.binding, h.revision, h.input.signal)
		const compiler = new TrustedCompiler({
			...options,
			resolveZeropsAllocation: async () => ({
				...allocation,
				request: { ...allocation.request, roles: { ...allocation.request.roles, revisionId: 'another-revision' } },
			}),
		})
		await expect(compiler.compile(h.input)).rejects.toThrow('allocation receipt mismatch')
	} finally {
		await h.close()
	}
})
