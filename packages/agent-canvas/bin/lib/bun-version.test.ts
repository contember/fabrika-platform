import { afterAll, expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { bunVersionWarning } from './bun-version.ts'
import { daemonReporter } from './daemon-lifecycle.ts'

const CLI = resolve(import.meta.dir, '..', 'agent-canvas.ts')
const root = mkdtempSync(join(tmpdir(), 'agent-canvas-bun-version-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

test.each(['1.3.14', '1.4.4', '1.4.5'])('Bun %s gets one line that names the risk and the version that fixes it', (version) => {
	const warning = bunVersionWarning(version)
	expect(warning).toContain(`Bun ${version} is older than 1.5.0`)
	expect(warning).toContain('stale directory listing')
	expect(warning).not.toContain('\n')
})

test.each(['1.5.0', '1.5.1', '1.10.0', '2.0.0'])('Bun %s gets no warning', (version) => {
	expect(bunVersionWarning(version)).toBeNull()
})

test.each([['1.4.5', 1], ['1.5.0', 0]])('a command on Bun %s that starts the daemon twice prints the warning %d times', (version, times) => {
	const printed = spyOn(console, 'error').mockImplementation(() => {})
	try {
		const report = daemonReporter(version)
		for (let start = 0; start < 2; start++) {
			report({ type: 'starting', command: [] })
			report({ type: 'started', pid: 1 })
		}
		const lines = printed.mock.calls.map(([line]) => String(line))
		expect(lines.filter((line) => line === 'Daemon started.')).toHaveLength(2)
		expect(lines.filter((line) => line.includes('stale directory listing'))).toHaveLength(times)
	} finally {
		printed.mockRestore()
	}
})

test('starting the daemon warns once on an older Bun, says nothing of it on a fixed one, and goes on either way', async () => {
	const probe = Bun.serve({ port: 0, hostname: 'localhost', fetch: () => new Response(null) })
	const port = String(probe.port)
	await probe.stop(true)
	for (const dir of ['home', 'tmp', 'run']) mkdirSync(join(root, dir), { mode: 0o700 })
	const env = {
		...process.env,
		HOME: join(root, 'home'),
		TMPDIR: join(root, 'tmp'),
		XDG_RUNTIME_DIR: join(root, 'run'),
		CANVAS_PORT: port,
	}
	const cli = async (...args: string[]) => {
		const child = Bun.spawn([process.execPath, CLI, ...args], { env, cwd: root, stdout: 'pipe', stderr: 'pipe' })
		const [stderr, exitCode] = await Promise.all([new Response(child.stderr).text(), child.exited])
		return { exitCode, stderr }
	}
	const older = Bun.semver.order(Bun.version, '1.5.0') < 0
	try {
		const started = await cli('daemon', 'start')
		expect(started.exitCode).toBe(0)
		expect(started.stderr).toContain('Daemon started.')
		expect(started.stderr.split('\n').filter((line) => line.includes('stale directory listing'))).toHaveLength(older ? 1 : 0)
		// The daemon runs already: nothing starts, so nothing is said again.
		expect((await cli('daemon', 'start')).stderr).not.toContain('stale directory listing')
	} finally {
		expect((await cli('daemon', 'stop')).exitCode).toBe(0)
	}
}, 30_000)
