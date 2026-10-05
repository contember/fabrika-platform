import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
	parseZeropsTrustedEnvironment,
	parseZeropsTrustedEnvironmentContract,
	type ZeropsTrustedEnvironment,
} from '../../../provider-zerops/src/trusted-environment'
import type { RepositoryFile } from '../templates/contracts'

export async function materializeEmittedZeropsListener(input: {
	readonly compiledFiles: readonly RepositoryFile[]
	readonly modelFiles: readonly RepositoryFile[]
}) {
	const metadata = input.compiledFiles.find(file => file.path === '.fabrika/placement.json')
	if (!metadata) throw new Error('Compiled trusted placement unavailable')
	const raw: unknown = JSON.parse(metadata.content)
	if (typeof raw !== 'object' || raw === null || !('trustedEnvironment' in raw)) throw new Error('Compiled trusted environment unavailable')
	const contract = parseZeropsTrustedEnvironmentContract(raw.trustedEnvironment)
	const directory = await mkdtemp('/tmp/opencode/zerops-trusted-listener-')
	try {
		await symlink(join(import.meta.dir, '../../node_modules'), join(directory, 'node_modules'))
		for (const file of [...input.compiledFiles, ...input.modelFiles]) {
			const path = join(directory, file.path)
			await mkdir(dirname(path), { recursive: true })
			await writeFile(path, file.content)
		}
	} catch (error) {
		await rm(directory, { recursive: true, force: true })
		throw error
	}
	return {
		directory,
		entrypoint: join(directory, '.fabrika/runtime/trusted-entry.ts'),
		contract,
		async run(input: { readonly source: string; readonly environment: ZeropsTrustedEnvironment }) {
			const environment = parseZeropsTrustedEnvironment(input.environment)
			if (
				environment.contract.mode !== contract.mode
				|| JSON.stringify([...environment.contract.requiredSecrets].sort()) !== JSON.stringify([...contract.requiredSecrets].sort())
			) {
				throw new Error('Child environment does not match compiled trusted custody')
			}
			const witness = join(directory, 'listener-witness.ts')
			await writeFile(witness, input.source)
			const child = Bun.spawn([process.execPath, witness], { cwd: directory, env: environment.credentials, stdout: 'pipe', stderr: 'pipe' })
			const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
			const { FABRIKA_DATABASE_URL: databaseOrigin } = environment.credentials
			const databaseUrl = new URL(databaseOrigin ?? '')
			const secrets = [...Object.values(environment.credentials), decodeURIComponent(databaseUrl.password)].filter(secret => secret.length > 0)
			function sanitize(text: string) {
				for (const secret of secrets) text = text.replaceAll(secret, '[private credential]')
				return text
			}
			return { exitCode, stdout: sanitize(stdout), stderr: sanitize(stderr) }
		},
		async close() {
			await rm(directory, { recursive: true, force: true })
		},
	}
}
