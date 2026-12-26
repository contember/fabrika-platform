import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const SCRIPT = resolve(import.meta.dir, '..', 'test-live.ts')

/** Runs the script over one throwaway suite, and any `others`, and answers its exit code and errors. */
async function live(source: string, others: readonly string[] = []): Promise<{ exitCode: number; stderr: string }> {
	const directory = await mkdtemp(join(tmpdir(), 'fabrika-test-live-suite-'))
	try {
		const suite = join(directory, 'suite.test.ts')
		await Bun.write(suite, `import { expect, test } from 'bun:test'\n${source}`)
		const child = Bun.spawn([process.execPath, SCRIPT, suite, ...others.map((name) => join(directory, name))], { stdout: 'ignore', stderr: 'pipe' })
		const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
		return { exitCode, stderr }
	} finally {
		await rm(directory, { recursive: true, force: true })
	}
}

test('a live run passes only when every test ran', async () => {
	expect((await live("test('runs', () => {})")).exitCode).toBe(0)
	expect((await live("test('fails', () => expect(1).toBe(2))")).exitCode).toBe(1)
	const skipped = await live("test('runs', () => {})\ntest.skipIf(true)('has no backend', () => {})")
	expect(skipped.exitCode).toBe(1)
	expect(skipped.stderr).toContain('1 of 2 tests were skipped')
	expect((await live('')).exitCode).toBe(1)
	const renamed = await live("test('runs', () => {})", ['renamed.test.ts'])
	expect(renamed.exitCode).toBe(1)
	expect(renamed.stderr).toContain('renamed.test.ts ran')
})
