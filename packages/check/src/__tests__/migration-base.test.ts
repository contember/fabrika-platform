// The git reads behind `migration-edited`: a machine without git (a deploy build's Bun image) is no error, any other
// failure to start git is.

import { afterAll, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { git, readMigrationBaseWith } from '../migration-base'

const MISSING = 'fabrika-no-such-git'
const scratch = await mkdtemp(join(tmpdir(), 'fabrika-check-git-'))
afterAll(() => rm(scratch, { recursive: true, force: true }))

test('a git that is not installed answers as a failed command, never an error', async () => {
	const answer = await git('.', ['rev-parse', '--is-inside-work-tree'], undefined, MISSING)
	expect(answer).toEqual({ ok: false, stdout: new Uint8Array(), missing: true })
})

test('a git that is there but cannot be started is an error, not a tree without git', async () => {
	const notExecutable = join(scratch, 'git')
	await writeFile(notExecutable, '#!/bin/sh\nexit 0\n', { mode: 0o644 })
	await expect(git('.', ['rev-parse', '--is-inside-work-tree'], undefined, notExecutable)).rejects.toMatchObject({ code: 'EACCES' })
})

test('without git, no base asked for is no work tree, and an asked one names the cause', async () => {
	const missing = (args: readonly string[], stdin?: string) => git('.', args, stdin, MISSING)
	expect(await readMigrationBaseWith(missing)).toBeNull()
	expect(await readMigrationBaseWith(missing, 'main')).toEqual({ skipped: 'git is not installed' })
})
