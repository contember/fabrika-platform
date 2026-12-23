// The release an install or an upgrade brings the platform to: the commit of the checkout the command itself runs from.
//
// What a provider renders comes from this code and the images from a commit, and the two have to be one release. So no
// option names a commit: the operator checks out the release's tag and runs the command there. A changed tracked file stops
// the run, because the rendered half would have the change and the images, archived from the commit, would not. So does a
// file git was told not to compare, whose change `git status` would hide. A packaged copy of this module has no commit to
// archive and is refused.

import { realpath } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

export interface CheckedOutRelease {
	/** The checkout's root, which the images' sources are archived from. */
	readonly directory: string
	readonly commitSha: string
	/** The release's tag at that commit, when there is one. */
	readonly tag?: string
}

/** Runs git with `args`; `null` when it failed or could not be started. */
export type GitRunner = (args: readonly string[]) => Promise<string | null>

const COMMIT = /^[0-9a-f]{40}$/
/** The repository's root, from this module's place in it. */
const ROOT = fileURLToPath(new URL('../../../', import.meta.url))

export const runGit: GitRunner = async (args) => {
	try {
		const child = Bun.spawn(['git', ...args], { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' })
		const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited])
		return exitCode === 0 ? stdout.trim() : null
	} catch {
		return null
	}
}

const tagAt = async (git: GitRunner, directory: string): Promise<string | undefined> =>
	(await git(['-C', directory, 'describe', '--tags', '--exact-match', '--match', 'v*', 'HEAD'])) || undefined

/** The release's tag this command runs from, when its commit has one. */
export const checkedOutTag = (git: GitRunner = runGit, root: string = ROOT): Promise<string | undefined> => tagAt(git, root)

/** The release checked out at `root`, this module's own checkout but in a test. `provider` starts each error. */
export async function checkedOutRelease(provider: string, git: GitRunner = runGit, root: string = ROOT): Promise<CheckedOutRelease> {
	const directory = await realpath(root)
	const top = await git(['-C', directory, 'rev-parse', '--show-toplevel'])
	const commitSha = await git(['-C', directory, 'rev-parse', 'HEAD'])
	if (top === null || commitSha === null || !COMMIT.test(commitSha) || (await realpath(top)) !== directory) {
		throw new Error(
			`${provider}: this command builds the platform from its own checkout: run it from a clone of fabrika's repository at the release's tag`,
		)
	}
	const changed = await git(['-C', directory, 'status', '--porcelain', '--untracked-files=no'])
	if (changed !== '') throw new Error(`${provider}: the checkout at ${directory} has changes that no commit holds: check the release's tag out clean`)
	// `H` is a file git compares; `S` one marked skip-worktree, a small letter one marked assume-unchanged.
	const tracked = await git(['-C', directory, 'ls-files', '-v', '-z'])
	if (tracked === null || tracked.split('\0').some((entry) => entry !== '' && !entry.startsWith('H '))) {
		throw new Error(
			`${provider}: the checkout at ${directory} has files git does not compare (skip-worktree or assume-unchanged): use a full, clean clone`,
		)
	}
	const tag = await tagAt(git, directory)
	return { directory, commitSha, ...(tag === undefined ? {} : { tag }) }
}
