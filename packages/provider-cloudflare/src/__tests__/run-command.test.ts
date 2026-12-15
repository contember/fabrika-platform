import { describe, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultCloudflareCollaborators } from '../collaborators'

describe('defaultCloudflareCollaborators.runCommand', () => {
	test('passes output on while the child runs, and still returns the whole of it', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'run-command-'))
		const mark = join(dir, 'seen')
		const seen: string[] = []
		try {
			const result = await defaultCloudflareCollaborators.runCommand({
				command: 'sh',
				// The child exits only once its first line was passed on, so a runner that buffers until exit fails here.
				args: ['-c', 'echo first; echo warn >&2; while [ ! -e "$MARK" ]; do sleep 0.02; done; echo last'],
				cwd: dir,
				env: { MARK: mark },
				onOutput: (stream, text) => {
					seen.push(`${stream}:${text}`)
					if (stream === 'stdout' && text.includes('first')) void writeFile(mark, '')
				},
				signal: AbortSignal.timeout(10_000),
			})
			expect(result).toEqual({ exitCode: 0, stdout: 'first\nlast\n', stderr: 'warn\n' })
			expect(seen.filter((piece) => piece.startsWith('stdout:')).join('').replaceAll('stdout:', '')).toBe('first\nlast\n')
			expect(seen).toContain('stderr:warn\n')
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})
	test('stops the child when passing its output on fails, and fails with that error once it has exited', async () => {
		let pid = 0
		const run = defaultCloudflareCollaborators.runCommand({
			command: 'sh',
			// `exec` makes the sleep the child itself, under the pid it prints.
			args: ['-c', 'echo $$; exec sleep 30'],
			cwd: tmpdir(),
			onOutput: (_stream, text) => {
				pid = Number.parseInt(text, 10)
				throw new Error('the log is gone')
			},
			signal: AbortSignal.timeout(20_000),
		})
		await expect(run).rejects.toThrow('the log is gone')
		expect(pid).toBeGreaterThan(0)
		expect(() => process.kill(pid, 0)).toThrow()
	})
})
