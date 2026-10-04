import { describe, expect, test } from 'bun:test'
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { createDockerExecutionProvider, runDockerProcess } from '../src'
import { access, checkInput, fixture, recipe } from './harness'

const { FABRIKA_DOCKER_OFFLINE_TESTS } = process.env
const enabled = FABRIKA_DOCKER_OFFLINE_TESTS === '1'
let available = false
if (enabled) {
	try {
		const result = await runDockerProcess({
			argv: ['docker', '--host', 'unix:///var/run/docker.sock', 'image', 'inspect', recipe.image],
			env: { PATH: '/usr/bin:/bin', HOME: '/var/empty' },
			timeoutMs: 10_000,
			signal: new AbortController().signal,
		})
		available = result.exitCode === 0
	} catch {
		available = false
	}
}
if (!enabled || !available) {
	console.info(
		'Docker offline test skipped: enable FABRIKA_DOCKER_OFFLINE_TESTS=1 with the approved image already loaded on unix:///var/run/docker.sock.',
	)
}

describe.skipIf(!enabled || !available)('real preloaded local Docker offline check', () => {
	test('requests starter checks/build complete with non-root offline credential-free read-only isolation, then owned cleanup', async () => {
		if (!(await readFile('/proc/self/cgroup', 'utf8')).includes('/leases.slice/')) {
			throw new Error('Live Docker verification requires an enforcing cpu-lease')
		}
		const f = await fixture()
		const provider = createDockerExecutionProvider({ database: f.db, config: f.config })
		let failure: unknown = null
		try {
			const template = await readFile(join(import.meta.dir, '../../builder-hosted-spike/src/template.ts'), 'utf8')
			const files = [...template.matchAll(/path: '(src\/(?:app\.ts|server\.ts|app\.test\.ts))',\s*content: `([^`]+)`/g)]
				.map((match) => {
					const path = match[1]
					const content = match[2]
					if (!path || !content) throw new Error('Missing starter source')
					return { path, content }
				})
			expect(files).toHaveLength(3)
			const tests = files.find((file) => file.path === 'src/app.test.ts')
			if (!tests) throw new Error('Missing starter checks')
			tests.content += `
import { writeFile, statfs } from 'node:fs/promises'
test('offline non-root read-only credential-free bounded sandbox', async () => {
  expect(process.getuid()).toBeGreaterThan(0)
  expect(process.env.AWS_SECRET_ACCESS_KEY).toBeUndefined()
  expect(process.env.FABRIKA_BUILDER_S3_SECRET_ACCESS_KEY).toBeUndefined()
  expect(process.env.FABRIKA_BUILDER_DATABASE_URL).toBeUndefined()
  await expect(fetch('http://1.1.1.1', { signal: AbortSignal.timeout(100) })).rejects.toThrow()
  await expect(writeFile('/app/src/app.ts', 'changed')).rejects.toThrow()
  await expect(writeFile('/root-write', 'changed')).rejects.toThrow()
  const tmp = await statfs('/tmp')
  expect(tmp.blocks * tmp.bsize).toBeLessThanOrEqual(32 * 1024 * 1024)
})
`
			files.push({ path: '.fabrika/intent/brief.md', content: 'Track team requests.' })
			await provider.runtime.dispatch(f.handle, { ...checkInput(), files, timeoutMs: 60_000 }, access())
			const observation = await provider.runtime.inspect(f.handle, access().signal)
			expect(observation.state).toBe('succeeded')
			expect(observation.artifact?.bytes).toBeGreaterThan(0)
			expect(await provider.runtime.readArtifact(f.handle, access().signal)).toHaveLength(observation.artifact?.bytes ?? 0)
			expect(await provider.runtime.stop(f.handle, access())).toBe('confirmed')
			expect((await provider.runtime.inspect(f.handle, access().signal)).state).toBe('stopped')
		} catch (error) {
			failure = error
		}
		const stopped = await provider.runtime.stop(f.handle, access())
		f.sqlite.close()
		if (stopped !== 'confirmed') throw new Error('Live test cleanup unresolved; retain custody and files for operator inspection')
		await rm(f.root, { recursive: true, force: true })
		if (failure !== null) throw failure
	}, 90_000)
})
