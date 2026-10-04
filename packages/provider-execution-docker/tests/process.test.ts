import { expect, test } from 'bun:test'
import { captureOutput, runDockerProcess } from '../src'

test('capture drains all chunks after overflow and bounds retained bytes', async () => {
	let drained = 0
	const stream = new ReadableStream<Uint8Array>({
		pull(controller) {
			if (drained === 20) controller.close()
			else {
				drained++
				controller.enqueue(new TextEncoder().encode('0123456789'))
			}
		},
	})
	expect(await captureOutput(stream, 12)).toEqual({ text: '012345678901', overflow: true })
	expect(drained).toBe(20)
})

test('production process port drains stdout/stderr independently and does not inherit secrets', async () => {
	const result = await runDockerProcess({
		argv: [
			process.execPath,
			'-e',
			"if (Object.keys(process.env).some(k => k !== 'PATH' && k !== 'HOME')) process.exit(1); process.stdout.write('a'.repeat(200000)); process.stderr.write('b'.repeat(200000))",
		],
		env: { PATH: '/usr/bin:/bin', HOME: '/var/empty' },
		timeoutMs: 10_000,
		signal: new AbortController().signal,
	})
	expect(result.exitCode).toBe(0)
	expect(result.stdout.text).toHaveLength(65_536)
	expect(result.stderr.text).toHaveLength(65_536)
	expect(result.stdout.overflow).toBe(true)
	expect(result.stderr.overflow).toBe(true)
})

test('an interrupted production command has no completion receipt', async () => {
	await expect(runDockerProcess({
		argv: [process.execPath, '-e', 'setTimeout(() => {}, 30000)'],
		env: { PATH: '/usr/bin:/bin', HOME: '/var/empty' },
		timeoutMs: 30,
		signal: new AbortController().signal,
	})).rejects.toMatchObject({ category: 'transport' })
})
