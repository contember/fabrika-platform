import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { renderYaml } from '../compile'
import { compileFabrikaManifest, createZeropsArtifactSourceDescriptor } from '../manifest'
import { readZeropsRuntimeRoleBuilds } from '../runtime-build'
import { finalizeZeropsRuntimePlacement } from '../runtime-placement'
import { ZEROPS_TRUSTED_STARTUP_MANIFEST_PATH } from '../trusted-startup'
import { allocation, config, roles, setups } from './runtime-placement-fixture'

async function buildFixture(trustedFiles: string[], generatedFiles = ['dist/generated']) {
	const descriptor = await createZeropsArtifactSourceDescriptor(renderYaml({
		zerops: setups.map(setup => {
			const role = setup.setup === roles.trusted ? 'trusted' : 'generated'
			return {
				...setup,
				build: {
					...setup.build,
					buildCommands: ['bun install', `bun .fabrika/build.ts ${role}`],
					deployFiles: role === 'trusted' ? trustedFiles : generatedFiles,
				},
				run: { ...setup.run, start: `bun dist/${role}/entry.js` },
			}
		}),
	}))
	const binding = finalizeZeropsRuntimePlacement(allocation, { commitSha: 'a'.repeat(40), sourceDescriptorSha256: descriptor.sha256 })
	const manifest = compileFabrikaManifest(config, 'preview', descriptor, binding)
	const metadata = JSON.stringify({
		version: 1,
		companionServiceRoles: ['trusted', 'generated'].map(role => ({
			role,
			hostname: role === 'trusted' ? roles.trusted : roles.generated,
			projectId: role === 'trusted' ? allocation.request.trustedProjectId : allocation.request.executionProjectId,
			entrypoint: `dist/${role}/entry.js`,
			packageIdentity: `test-${role}`,
			files: ['package.json', '.fabrika/build.ts', '.fabrika/runtime/config.ts', `.fabrika/runtime/${role}-entry.ts`].map(path => ({
				path,
				sha256: createHash('sha256').update(path).digest('hex'),
			})),
		})),
	})
	return { manifest, metadata }
}

test('role build admission reads original descriptors and the exact trusted startup projection', async () => {
	for (const files of [['dist/trusted', 'migrations'], ['dist/trusted', 'migrations', ZEROPS_TRUSTED_STARTUP_MANIFEST_PATH]]) {
		const f = await buildFixture(files)
		const parsed = readZeropsRuntimeRoleBuilds(f.manifest, allocation, f.metadata)
		expect(parsed.trusted.entrypoint).toBe('dist/trusted/entry.js')
		expect(parsed.generated.entrypoint).toBe('dist/generated/entry.js')
		expect(parsed.trusted.files.some(file => file.path === ZEROPS_TRUSTED_STARTUP_MANIFEST_PATH)).toBe(false)
	}
})

test('role build admission rejects broadening or moving the startup manifest into the generated deployment', async () => {
	for (
		const files of [
			['dist/trusted', 'migrations', '.fabrika/other.json'],
			['dist/trusted', 'migrations', ZEROPS_TRUSTED_STARTUP_MANIFEST_PATH, 'extra'],
			['dist/trusted', ZEROPS_TRUSTED_STARTUP_MANIFEST_PATH],
			['dist/trusted', ZEROPS_TRUSTED_STARTUP_MANIFEST_PATH, 'migrations'],
			['dist/trusted', 'migrations', ZEROPS_TRUSTED_STARTUP_MANIFEST_PATH, ZEROPS_TRUSTED_STARTUP_MANIFEST_PATH],
		]
	) {
		const f = await buildFixture(files)
		expect(() => readZeropsRuntimeRoleBuilds(f.manifest, allocation, f.metadata)).toThrow('compiler role entrypoint')
	}
	const f = await buildFixture(['dist/trusted', 'migrations', ZEROPS_TRUSTED_STARTUP_MANIFEST_PATH], [
		'dist/generated',
		ZEROPS_TRUSTED_STARTUP_MANIFEST_PATH,
	])
	expect(() => readZeropsRuntimeRoleBuilds(f.manifest, allocation, f.metadata)).toThrow('compiler role entrypoint')
})
