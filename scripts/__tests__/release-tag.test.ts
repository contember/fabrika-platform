import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { githubRepository, parseTagRequest, tagRelease } from '../release'

const git = (cwd: string, ...args: string[]): string => {
	const result = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' })
	if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed\n${result.stderr.toString()}`)
	return result.stdout.toString().trim()
}

let root: string
let origin: string
let repository: string
let commit: string

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), 'fabrika-tag-test-'))
	origin = join(root, 'origin.git')
	repository = join(root, 'repository')
	git(root, 'init', '--quiet', '--bare', origin)
	git(root, 'init', '--quiet', '--initial-branch=main', repository)
	git(repository, 'config', 'user.name', 'Fixture')
	git(repository, 'config', 'user.email', 'fixture@example.com')
	git(repository, 'config', 'commit.gpgsign', 'false')
	git(repository, 'config', 'tag.gpgsign', 'false')
	git(repository, 'remote', 'add', 'origin', origin)
	await mkdir(join(repository, 'packages', 'app'), { recursive: true })
	await writeFile(join(repository, 'packages', 'app', 'package.json'), '{ "name": "@fabrika/app", "version": "0.4.6" }\n')
	git(repository, 'add', 'packages')
	git(repository, 'commit', '--quiet', '--message', 'chore: release v0.4.6')
	commit = git(repository, 'rev-parse', 'HEAD')
	git(repository, 'push', '--quiet', 'origin', 'main')
})

afterEach(async () => {
	await rm(root, { recursive: true, force: true })
})

interface CiRun {
	readonly id: number
	readonly status: string
	readonly conclusion: string | null
	readonly event?: string
	readonly head_sha?: string
}

const answer = (...runs: readonly CiRun[]) => (): Promise<string> =>
	Promise.resolve(
		JSON.stringify({ workflow_runs: runs.map((run) => ({ event: 'push', head_sha: commit, html_url: `https://ci/${run.id}`, ...run })) }),
	)

const passed: CiRun = { id: 7, status: 'completed', conclusion: 'success' }
const tags = (): string => git(origin, 'for-each-ref', '--format=%(refname)', 'refs/tags')
const request = () => ({ repository, tag: 'v0.4.6', commit: 'main' })

describe('a release tag', () => {
	test('names the commit whose CI passed, and is pushed', async () => {
		await tagRelease(request(), answer(passed))
		expect(tags()).toBe('refs/tags/v0.4.6')
		expect(git(origin, 'cat-file', '-t', 'v0.4.6')).toBe('tag')
		expect(git(origin, 'rev-parse', 'v0.4.6^{commit}')).toBe(commit)
	})

	test('takes no other tag along, whatever push.followTags says', async () => {
		git(repository, 'config', 'push.followTags', 'true')
		git(repository, 'tag', '--annotate', 'v0.4.5', '--message', 'v0.4.5')
		await tagRelease(request(), answer(passed))
		expect(tags()).toBe('refs/tags/v0.4.6')
	})

	test('is refused when the source has another version, before CI is asked', async () => {
		await expect(tagRelease({ ...request(), tag: 'v0.4.7' }, answer(passed))).rejects.toThrow('v0.4.7 does not match the source version 0.4.6')
		expect(tags()).toBe('')
	})

	test('is removed again when the push fails, so a re-run starts clean', async () => {
		git(repository, 'remote', 'set-url', 'origin', join(root, 'missing.git'))
		await expect(tagRelease(request(), answer(passed))).rejects.toThrow('git push')
		expect(git(repository, 'tag', '--list')).toBe('')
		git(repository, 'remote', 'set-url', 'origin', origin)
		await tagRelease(request(), answer(passed))
		expect(tags()).toBe('refs/tags/v0.4.6')
	})

	test('is refused, here and on origin, while CI of the commit is not green', async () => {
		const refused: readonly (readonly [readonly CiRun[], string])[] = [
			[[], 'CI has no push run'],
			[[{ ...passed, event: 'pull_request' }], 'CI has no push run'],
			[[{ ...passed, head_sha: '0'.repeat(40) }], 'CI has no push run'],
			[[{ id: 7, status: 'in_progress', conclusion: null }], 'has not finished: https://ci/7'],
			[[{ id: 7, status: 'completed', conclusion: 'cancelled' }], 'ended cancelled'],
			[[passed, { id: 8, status: 'completed', conclusion: 'failure' }], 'ended failure: https://ci/8'],
		]
		for (const [runs, message] of refused) await expect(tagRelease(request(), answer(...runs))).rejects.toThrow(message)
		expect(tags()).toBe('')
		expect(git(repository, 'tag', '--list')).toBe('')
	})
})

test("CI is read in origin's own repository", () => {
	for (
		const url of [
			'git@github.com:owner/name.git',
			'https://github.com/owner/name.git',
			'https://github.com/owner/name',
			'ssh://git@github.com/owner/name',
		]
	) {
		expect(githubRepository(url), url).toBe('owner/name')
	}
	for (const url of ['/srv/origin.git', 'https://example.com/owner/name', 'https://github.com.example.com/owner/name']) {
		expect(() => githubRepository(url), url).toThrow('origin is not a GitHub repository')
	}
})

test('the tag command takes a release tag and at most one commit, HEAD by default', () => {
	expect(parseTagRequest(['--tag=v0.4.6'], '/repository')).toEqual({ repository: '/repository', tag: 'v0.4.6', commit: 'HEAD' })
	expect(parseTagRequest(['--tag=v0.4.6', 'hotfix/v0.4.6'], '/repository').commit).toBe('hotfix/v0.4.6')
	expect(() => parseTagRequest([], '/repository')).toThrow('Usage: bun run release:tag')
	expect(() => parseTagRequest(['--tag=v0.4.6', 'one', 'two'], '/repository')).toThrow('Usage: bun run release:tag')
	expect(() => parseTagRequest(['--tag=0.4.6'], '/repository')).toThrow('Invalid release tag')
	expect(() => parseTagRequest(['--tag=v0.4.6', '--force'], '/repository')).toThrow('Unknown option: --force')
})
