/**
 * The mechanics of a sidecar repository: ensure `<owner>/<name>` exists on GitHub, materialize the
 * files the CLI owns, commit and push. Idempotent, and the same on every provider:
 *   - repo absent  → create a fresh local checkout, commit the scaffold, `gh repo create … --source --push`,
 *   - repo present → clone it (if not already local), refresh the CLI-owned files, commit + push on drift.
 *
 * WHAT the files are is the provider's answer, not this module's — `materialize` writes them and `files`
 * lists everything the scaffold ever stages. Scaffold commits carry `[skip ci]`, so a push here cannot
 * deploy anything before `init` has written the GitHub Environment the pipeline reads.
 *
 * A freshly created repository is protected before anything else is written to it. An EXISTING one is
 * only PROBED, never PUT to: its protection is whatever its operator chose, and a blind PUT would replace
 * stricter rules with ours. Either way the outcome is reported, so an unprotected sidecar is never silent.
 */

import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { ghRepoExists, hasGhCli } from './gh'
import { detail, ok, step } from './log'
import { probeSidecarBranchProtection, type ProtectionOutcome, protectSidecarBranch } from './protection'
import { capture, probe, run, type ShellStep } from './shell'

export const INITIAL_SCAFFOLD_COMMIT_MESSAGE = 'chore: initial fabrika platform scaffold [skip ci]'
export const REFRESH_SCAFFOLD_COMMIT_MESSAGE = 'chore: refresh fabrika platform scaffold [skip ci]'

export interface SidecarScaffoldInput {
	/** The sidecar repository, e.g. `contember/fabrika-zerops-test`. */
	readonly repo: string
	/** Local directory to check the repository out into. */
	readonly dir: string
	/** Every path the scaffold stages — CLI-owned files plus any operator-owned, write-once pin. */
	readonly files: readonly string[]
	/** Write the scaffold into an existing directory. Called for a fresh creation and for a refresh alike. */
	materialize(dir: string): Promise<void>
}

/** Result of scaffolding: the local checkout dir + whether the repository was freshly created. */
export interface SidecarScaffoldResult {
	readonly dir: string
	readonly created: boolean
	/** Applied for a repository this run created, probed read-only for one that already existed. */
	readonly branchProtection?: ProtectionOutcome
}

/** The child processes and GitHub calls the scaffold drives. Replaced wholesale in tests. */
export interface SidecarScaffoldEffects {
	hasGhCli(): Promise<boolean>
	repositoryExists(repo: string): Promise<boolean>
	run(step: ShellStep): Promise<void>
	probe(step: ShellStep): Promise<number>
	capture(step: ShellStep): Promise<string>
	protect(repo: string): Promise<ProtectionOutcome>
	probeProtection(repo: string): Promise<ProtectionOutcome>
}

const defaultScaffoldEffects: SidecarScaffoldEffects = {
	hasGhCli,
	repositoryExists: ghRepoExists,
	run,
	probe,
	capture,
	protect: (repo) => protectSidecarBranch(repo),
	probeProtection: (repo) => probeSidecarBranchProtection(repo),
}

/** True when a scaffold file has staged changes to commit (`git diff --cached --quiet` exits 1 on drift). */
async function hasStagedChanges(effects: SidecarScaffoldEffects, { dir, files }: SidecarScaffoldInput): Promise<boolean> {
	return (await effects.probe({ command: 'git', args: ['diff', '--cached', '--quiet', '--', ...files], cwd: dir })) !== 0
}

/**
 * Stop while the checkout holds commits GitHub lacks, such as one whose push failed: `init` would report what they state and
 * start a deploy without them. They may be the operator's own, so they are named and never pushed from here.
 */
async function assertPushed(effects: SidecarScaffoldEffects, { repo, dir }: SidecarScaffoldInput): Promise<void> {
	const unpushed = await effects.capture({ command: 'git', args: ['log', '--format=%h %s', 'HEAD', '--not', '--remotes'], cwd: dir })
	const commits = unpushed.split('\n').filter((line) => line !== '')
	if (commits.length === 0) return
	throw new Error(
		`${dir} holds commits that ${repo} on GitHub does not have:\n${commits.map((commit) => `  ${commit}`).join('\n')}\n`
			+ `A deploy would run without them. Push them with \`git -C ${dir} push\`, then run init again.`,
	)
}

/**
 * Ensure the sidecar repository exists and carries the current scaffold. Returns the local checkout.
 * Requires `gh` authenticated with rights to create/administer the repository.
 */
export async function scaffoldSidecarRepository(
	input: SidecarScaffoldInput,
	effects: SidecarScaffoldEffects = defaultScaffoldEffects,
): Promise<SidecarScaffoldResult> {
	step(`Scaffold the sidecar repository (${input.repo})`)
	if (!(await effects.hasGhCli())) {
		throw new Error('`gh` (GitHub CLI) is required — install it and run `gh auth login`.')
	}
	return (await effects.repositoryExists(input.repo)) ? updateExisting(input, effects) : createFresh(input, effects)
}

/** Repository already exists: clone if needed, refresh CLI-owned files, commit + push on drift. */
async function updateExisting(input: SidecarScaffoldInput, effects: SidecarScaffoldEffects): Promise<SidecarScaffoldResult> {
	const { repo, dir } = input
	if (!existsSync(resolve(dir, '.git'))) {
		detail(`Cloning ${repo} → ${dir}`)
		await effects.run({ command: 'gh', args: ['repo', 'clone', repo, dir], cwd: process.cwd() })
	} else {
		detail(`Reusing existing checkout at ${dir}`)
	}
	await input.materialize(dir)
	await effects.run({ command: 'git', args: ['add', ...input.files], cwd: dir })
	if (!(await hasStagedChanges(effects, input))) {
		await assertPushed(effects, input)
		ok('Sidecar repository already up to date (no scaffold drift).')
		return { dir, created: false, branchProtection: await effects.probeProtection(repo) }
	}
	// Limited to the scaffold's files: whatever else the operator has staged stays staged.
	await effects.run({ command: 'git', args: ['commit', '-m', REFRESH_SCAFFOLD_COMMIT_MESSAGE, '--', ...input.files], cwd: dir })
	await effects.run({ command: 'git', args: ['push'], cwd: dir })
	ok('Sidecar repository scaffold updated + pushed.')
	return { dir, created: false, branchProtection: await effects.probeProtection(repo) }
}

/** Repository does not exist: build a local checkout, commit the scaffold, create + push in one `gh` call. */
async function createFresh(input: SidecarScaffoldInput, effects: SidecarScaffoldEffects): Promise<SidecarScaffoldResult> {
	const { repo, dir } = input
	if (existsSync(resolve(dir, '.git'))) {
		throw new Error(`${dir} is already a git repo but ${repo} does not exist on GitHub — resolve the mismatch by hand.`)
	}
	detail(`Creating a fresh checkout at ${dir}`)
	await effects.run({ command: 'git', args: ['init', '-b', 'main', dir], cwd: process.cwd() })
	await input.materialize(dir)
	await effects.run({ command: 'git', args: ['add', ...input.files], cwd: dir })
	await effects.run({ command: 'git', args: ['commit', '-m', INITIAL_SCAFFOLD_COMMIT_MESSAGE], cwd: dir })
	detail(`Creating ${repo} (private) and pushing`)
	await effects.run({
		command: 'gh',
		args: ['repo', 'create', repo, '--private', '--source', dir, '--remote', 'origin', '--push'],
		cwd: process.cwd(),
	})
	ok(`Sidecar repository ${repo} created + pushed.`)
	return { dir, created: true, branchProtection: await effects.protect(repo) }
}
