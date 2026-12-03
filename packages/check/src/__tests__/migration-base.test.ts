// The git reads behind `migration-edited`: a machine without git (a deploy build's Bun image) is no error.

import { expect, test } from 'bun:test'
import { git } from '../migration-base'

test('a git that is not installed answers as a failed command, never an error', async () => {
	const answer = await git('.', ['rev-parse', '--is-inside-work-tree'], undefined, 'fabrika-no-such-git')
	expect(answer).toEqual({ ok: false, stdout: new Uint8Array() })
})
