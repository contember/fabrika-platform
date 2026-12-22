// The archive an installation's images are built from is git's own, of this repository's commit.

import { describe, expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { releaseArchive } from '../release-archive'

const ROOT = fileURLToPath(new URL('../../../..', import.meta.url))

describe("the release's archive", () => {
	const signal = new AbortController().signal

	test('is the commit at its root, with the one file beside it', async () => {
		const git = Bun.spawnSync(['git', '-C', ROOT, 'rev-parse', 'HEAD'])
		const text = '{"apps":[]}\nsecond line: with a colon\n'
		const archive = await releaseArchive(ROOT)(git.stdout.toString().trim(), { name: 'beside.json', text }, signal)
		const files = await new Bun.Archive(archive).files()
		// With the commit's line endings, where the machine's git has `core.autocrlf` too.
		expect(await files.get('packages/proxy/Dockerfile')?.text()).toMatch(/^[^\r]+$/)
		expect(await files.get('beside.json')?.text()).toBe(text)
	})

	test('of a commit the checkout lacks is an error that says so', async () => {
		await expect(releaseArchive(ROOT)('f'.repeat(40), null, signal)).rejects.toThrow('the checkout needs that commit')
	})
})
