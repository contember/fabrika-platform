// `bun run --filter @fabrika/provider-azure platform-image:check`: builds the platform services' image as the registry's
// run does, and checks what it holds. CI's `platform-image` job runs it after the AWS one, whose layers it shares;
// nothing is pushed and no registry is logged in to.
//
// - The context is the commit's tracked files (`git archive HEAD`, so a change not yet committed is not in it), as the
//   archive the operator's command uploads is.
// - The recipe is the one the run names (`AZURE_SERVICES_DOCKERFILE`), built by BuildKit for linux/amd64, so its own
//   ignore file decides the context, as it does in the run.
// - As its unprivileged user, the image must read the console Control serves, each service's and the database setup's
//   entry and the database's certificates, and it must run the Bun release `.bun-version` names. The image is removed
//   afterwards.

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { AZURE_SERVICES_DOCKERFILE } from '../../installation/images'
import { AZURE_DATABASE_CA_FILE } from '../../installation/platform-database'

const ROOT = resolve(import.meta.dir, '..', '..', '..', '..', '..')
const TAG = 'fabrika-platform-check:azure'
const REQUIRED_FILES: readonly string[] = [
	'/app/packages/dashboard/dist/index.html',
	'/app/packages/iam/src/node/server.ts',
	'/app/packages/control/src/azure/server.ts',
	'/app/packages/operations/src/node/server.ts',
	'/app/packages/provider-azure/src/installation/database-setup-main.ts',
	AZURE_DATABASE_CA_FILE,
]

/** Runs a command at the repository root with its output shown, and fails on a non-zero exit. */
async function run(command: readonly string[]): Promise<void> {
	const child = Bun.spawn([...command], { cwd: ROOT, stdout: 'inherit', stderr: 'inherit', env: { ...process.env, DOCKER_BUILDKIT: '1' } })
	const code = await child.exited
	if (code !== 0) throw new Error(`${command.slice(0, 2).join(' ')} exited ${code}`)
}

/** What a command in the image prints, or null on a non-zero exit. */
async function inImage(entrypoint: string, ...args: readonly string[]): Promise<string | null> {
	const command = ['docker', 'run', '--rm', '--platform', 'linux/amd64', '--entrypoint', entrypoint, TAG, ...args]
	const child = Bun.spawn(command, { cwd: ROOT, stdout: 'pipe', stderr: 'ignore' })
	const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()])
	return code === 0 ? stdout.trim() : null
}

async function main(): Promise<void> {
	const context = await mkdtemp(join(tmpdir(), 'fabrika-azure-image-'))
	try {
		await run(['sh', '-c', `git archive --format=tar HEAD | tar -x -C '${context}'`])
		if (!await Bun.file(join(context, AZURE_SERVICES_DOCKERFILE)).exists()) throw new Error(`the commit holds no ${AZURE_SERVICES_DOCKERFILE}`)
		await run(['docker', 'build', '--platform', 'linux/amd64', '--file', join(context, AZURE_SERVICES_DOCKERFILE), '--tag', TAG, context])
		for (const file of REQUIRED_FILES) {
			if (await inImage('test', '-r', file) === null) throw new Error(`the services' image holds no ${file} its user reads`)
		}
		const user = await inImage('id', '-un')
		if (user !== 'bun') throw new Error(`the services' image runs as ${user ?? 'an unknown user'}, not bun`)
		const pinned = (await Bun.file(join(context, '.bun-version')).text()).trim()
		const held = await inImage('bun', '--version')
		if (held !== pinned) throw new Error(`the services' image runs Bun ${held ?? 'of an unknown version'}, and .bun-version names ${pinned}`)
		console.info(`platform image: built for linux/amd64; it holds the console, every entry and the database's certificates, on Bun ${held}`)
	} finally {
		await Bun.spawn(['docker', 'image', 'rm', TAG], { stdout: 'ignore', stderr: 'ignore' }).exited
		await rm(context, { recursive: true, force: true })
	}
}

if (import.meta.main) {
	try {
		await main()
	} catch (error) {
		console.error(`platform-image:check failed: ${error instanceof Error ? error.message : String(error)}`)
		process.exit(1)
	}
}
