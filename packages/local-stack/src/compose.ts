import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { localComposeEnv, readRecordedPortBase, refuseMovedBase } from './ports'
import { COMPOSE_FILE, REPO_ROOT, STATE_DIR } from './prepare'
import { COMPOSE_PROJECT } from './project'

export { COMPOSE_PROJECT, composeProjectName } from './project'

export const BROWSER_COMPOSE_FILE = `${import.meta.dir}/../compose.browser.yaml`
/**
 * The browser stack's seeded Operations source, which `compose.browser.yaml` interpolates into Notes. Read by every
 * browser compose call, so a later recreate of Notes (following a deploy) keeps reporting there.
 */
export const BROWSER_COMPOSE_ENV = 'browser-compose.env'

export interface ComposeOptions {
	browser?: boolean
	showOutput?: boolean
	env?: Record<string, string>
	/** Another project than this checkout's: only a reset's `down` of the project it moves away from. */
	project?: string
}

const composeCommand = (args: string[], browser: boolean, project: string = COMPOSE_PROJECT): string[] => [
	'docker',
	'compose',
	'--project-name',
	project,
	'--file',
	COMPOSE_FILE,
	...(browser ? ['--file', BROWSER_COMPOSE_FILE, ...browserEnvFile()] : []),
	...args,
]

function browserEnvFile(): string[] {
	const path = resolve(STATE_DIR, BROWSER_COMPOSE_ENV)
	return existsSync(path) ? ['--env-file', path] : []
}

/**
 * The environment of a compose call: `compose.yaml` interpolates this checkout's ports (`ports.ts`). Only `down` may run
 * on a base other than the recorded one, which a reset does before it moves the stack.
 */
export function composeEnv(args: readonly string[], extra: Record<string, string> = {}): Record<string, string | undefined> {
	if (args[0] !== 'down') refuseMovedBase(readRecordedPortBase())
	return { ...process.env, ...localComposeEnv(), ...extra }
}

export async function compose(args: string[], options: ComposeOptions = {}): Promise<void> {
	const showOutput = options.showOutput ?? true
	const child = Bun.spawn(composeCommand(args, options.browser ?? false, options.project), {
		cwd: REPO_ROOT,
		env: composeEnv(args, options.env),
		stdout: showOutput ? 'inherit' : 'ignore',
		stderr: showOutput ? 'inherit' : 'ignore',
		stdin: 'ignore',
	})
	const exitCode = await child.exited
	if (exitCode !== 0) {
		throw new Error(`docker compose failed with exit code ${exitCode}`)
	}
}

export async function composeOutput(args: string[], options: Pick<ComposeOptions, 'browser'> = {}): Promise<string> {
	const child = Bun.spawn(composeCommand(args, options.browser ?? false), {
		cwd: REPO_ROOT,
		env: composeEnv(args),
		stdout: 'pipe',
		stderr: 'ignore',
		stdin: 'ignore',
	})
	const [output, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited])
	if (exitCode !== 0) {
		throw new Error('docker compose inspection command failed')
	}
	return output
}
