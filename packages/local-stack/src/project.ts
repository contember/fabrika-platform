import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'

/**
 * Names this checkout's compose project instead of the derived one, for a machine whose tooling expects a name of its
 * own. Recorded at the first prepare like the port base, so the checkout's later commands find the stack without it.
 */
export const COMPOSE_PROJECT_VARIABLE = 'FABRIKA_LOCAL_COMPOSE_PROJECT'
const STATE_DIR = resolve(import.meta.dir, '..', '.state')
const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')
export const COMPOSE_PROJECT_FILE = 'compose-project.env'
const PROJECT_NAME = /^[a-z0-9][a-z0-9_-]*$/

/**
 * The compose project of one checkout: its volumes, networks and containers carry this prefix, so a second worktree's
 * `local:up` starts from its own empty volumes instead of meeting another worktree's credentials. The path hash keeps two
 * checkouts with one directory name apart.
 */
export function composeProjectName(repoRoot: string): string {
	const name = basename(repoRoot).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)
	const hash = createHash('sha256').update(repoRoot).digest('hex').slice(0, 8)
	return `fabrika-local-${name === '' ? 'root' : name}-${hash}`
}

function parseProjectName(text: string, source: string): string {
	if (!PROJECT_NAME.test(text)) {
		throw new Error(`${source}: ${COMPOSE_PROJECT_VARIABLE} must be lowercase letters, digits, '-' and '_', starting with a letter or digit`)
	}
	return text
}

/**
 * The project this checkout's stack was prepared as, or undefined before its first prepare. A stack prepared before the
 * record existed (it has credentials, `iam.env`, but no record) is the derived name.
 */
export function readRecordedComposeProject(stateDir: string = STATE_DIR, repoRoot: string = REPO_ROOT): string | undefined {
	const file = resolve(stateDir, COMPOSE_PROJECT_FILE)
	if (existsSync(file)) {
		const match = new RegExp(`^${COMPOSE_PROJECT_VARIABLE}=(\\S*)\\n?$`).exec(readFileSync(file, 'utf8'))
		if (match === null) throw new Error(`${file} is malformed; explicitly reset the local stack`)
		return parseProjectName(match[1] ?? '', file)
	}
	return existsSync(resolve(stateDir, 'iam.env')) ? composeProjectName(repoRoot) : undefined
}

/** The variable when set, else the project this checkout's stack was prepared as, else the derived name. */
export function resolveComposeProject(env: Record<string, string | undefined>, recorded: string | undefined, repoRoot: string = REPO_ROOT): string {
	const requested = env[COMPOSE_PROJECT_VARIABLE]
	if (requested !== undefined && requested !== '') return parseProjectName(requested, 'environment')
	return recorded ?? composeProjectName(repoRoot)
}

/**
 * A stack keeps the project it was prepared as: its `.state/` credentials match that project's volumes. A reset takes
 * the recorded project down with its volumes and prepares the new one.
 */
export function refuseRenamedProject(recorded: string | undefined, project: string): void {
	if (recorded !== undefined && recorded !== project) {
		throw new Error(
			`this checkout's stack is the compose project ${recorded}, not ${project}; `
				+ `unset ${COMPOSE_PROJECT_VARIABLE}, or reset the stack (local:reset or browser:reset) with the new name to move it`,
		)
	}
}

export const RECORDED_COMPOSE_PROJECT = readRecordedComposeProject()
export const COMPOSE_PROJECT = resolveComposeProject(process.env, RECORDED_COMPOSE_PROJECT)
