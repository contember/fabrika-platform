// The release a command brings the platform to, with git's answers played but in the one test that asks the real git.

import { describe, expect, test } from 'bun:test'
import { realpathSync } from 'node:fs'
import { checkedOutRelease, type GitRunner, runGit } from '../release'

const COMMIT = '0123456789abcdef0123456789abcdef01234567'

describe('the release', () => {
	const ROOT = realpathSync(import.meta.dir)
	const git = (answers: Partial<Record<'top' | 'head' | 'changed' | 'tracked' | 'tag', string | null>>): GitRunner => (args) => {
		const { top = ROOT, head = COMMIT, changed = '', tracked = 'H package.json\0', tag = null } = answers
		const asked = new Map([['rev-parse', args.includes('--show-toplevel') ? top : head], ['status', changed], ['ls-files', tracked], ['describe', tag]])
		return Promise.resolve(asked.get(args[2] ?? '') ?? null)
	}

	test('is the commit of the clean checkout the command runs from, with its tag when it has one', async () => {
		expect(await checkedOutRelease('cloud', git({}), ROOT)).toEqual({ directory: ROOT, commitSha: COMMIT })
		expect(await checkedOutRelease('cloud', git({ tag: 'v1.2.3' }), ROOT)).toEqual({ directory: ROOT, commitSha: COMMIT, tag: 'v1.2.3' })
	})

	test("is this repository's own, with the real git", async () => {
		// Only what a developer's edits would change is answered here; the root and the commit are git's.
		const real: GitRunner = (args) => (args.includes('status') ? Promise.resolve('') : runGit(args))
		const release = await checkedOutRelease('cloud', real)
		expect(await Bun.file(`${release.directory}/packages/installation-init/package.json`).exists()).toBe(true)
		expect(release.commitSha).toBe((await runGit(['-C', import.meta.dir, 'rev-parse', 'HEAD'])) ?? '')
	})

	test('refuses a checkout with files git was told not to compare', async () => {
		for (const tracked of ['H package.json\0S bun.lock\0', 'h package.json\0', null]) {
			await expect(checkedOutRelease('cloud', git({ tracked }), ROOT)).rejects.toThrow('files git does not compare')
		}
	})

	test('refuses a copy that is no checkout of its own, and one with changes', async () => {
		for (const answers of [{ top: null }, { head: null }, { top: realpathSync(`${ROOT}/..`) }]) {
			await expect(checkedOutRelease('cloud', git(answers), ROOT)).rejects.toThrow('cloud: this command builds the platform from its own checkout')
		}
		for (const changed of [' M packages/iam/src/index.ts', null]) {
			await expect(checkedOutRelease('cloud', git({ changed }), ROOT)).rejects.toThrow('has changes that no commit holds')
		}
	})
})
