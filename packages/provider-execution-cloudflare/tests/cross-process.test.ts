import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { parse } from '../src/schemas'
import { access, attempt, checkInput, fixture } from './harness'

test('a separate process cannot reclaim an unresolved lane through a higher fence', async () => {
	const directory = await mkdtemp(join(import.meta.dir, '.custody-fixture-'))
	const filename = join(directory, 'custody.sqlite')
	const database = new Database(filename)
	try {
		const f = await fixture(database)
		f.sdk.lostResponse = true
		f.sdk.destroyError = true
		await expect(f.first.runtime.dispatch(f.handle, await checkInput(), access())).rejects.toMatchObject({ category: 'transport' })
		const child = Bun.spawn({
			cmd: [
				process.execPath,
				join(import.meta.dir, 'cross-process-worker.ts'),
				filename,
				JSON.stringify(f.config),
				JSON.stringify({ ...attempt(), projectId: f.currentAttempt.projectId, fence: 1000 }),
			],
			env: {},
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
		})
		const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
		expect(stderr).toBe('')
		expect(exitCode).toBe(0)
		expect(parse(z.object({ admitted: z.boolean() }).strict(), JSON.parse(stdout))).toEqual({ admitted: false })
		expect((await f.first.runtime.inspect(f.handle, access().signal)).state).toBe('unknown')
	} finally {
		database.close()
		await rm(directory, { recursive: true, force: true })
	}
})
