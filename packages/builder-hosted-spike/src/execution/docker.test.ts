import { describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { sqliteHarness } from '../persistence/test-harness'
import { DockerExecutionHost } from './host'

const { FABRIKA_BUILDER_EXECUTION_TESTS } = process.env
if (FABRIKA_BUILDER_EXECUTION_TESTS !== '1') {
	console.info('Builder Docker tests skipped: FABRIKA_BUILDER_EXECUTION_TESTS=1 cpu-lease run -n 2 -- bun test src/execution/docker.test.ts')
}

describe.skipIf(FABRIKA_BUILDER_EXECUTION_TESTS !== '1')('real credential-free offline Docker execution', () => {
	test('generated checks cannot reach a network, receive platform credentials, or write the source mount', async () => {
		if (!(await readFile('/proc/self/cgroup', 'utf8')).includes('/leases.slice/')) throw new Error('Real Docker tests require an enforcing cpu-lease')
		const root = await mkdtemp('/tmp/opencode/builder-execution-')
		const fixture = sqliteHarness()
		try {
			const project = await fixture.store.createProject('Requests', 'Track requests.', {
				summary: 'Requests.',
				decisions: [],
				acceptance: ['Requests persist.'],
			}, 'creator')
			const revision = await fixture.store.applyChanges(
				project.id,
				project.currentRevision,
				[{
					path: 'src/app.test.ts',
					content: `import { expect, test } from 'bun:test'
import { writeFile } from 'node:fs/promises'
test('offline, credential-free and read-only source', async () => {
  expect(process.env.FABRIKA_BUILDER_DATABASE_URL).toBeUndefined()
  expect(process.env.FABRIKA_BUILDER_S3_SECRET_ACCESS_KEY).toBeUndefined()
  expect(process.env.AWS_SECRET_ACCESS_KEY).toBeUndefined()
  await expect(fetch('http://1.1.1.1', { signal: AbortSignal.timeout(100) })).rejects.toThrow()
  await expect(writeFile('/app/src/app.ts', 'changed')).rejects.toThrow()
})`,
				}],
				{ summary: 'Requests.', decisions: [], acceptance: ['Requests persist.'] },
				'creator',
			)
			const operation = await fixture.store.accept({
				projectId: project.id,
				revisionId: revision.id,
				kind: 'check',
				actor: 'creator',
				idempotencyKey: 'offline',
			})
			const claim = await fixture.store.claim(operation.id, Bun.randomUUIDv7(), 30_000)
			if (!claim) throw new Error('Expected claim')
			const host = new DockerExecutionHost({
				dataRoot: root,
				hostDataRoot: root,
				dockerHost: 'unix:///var/run/docker.sock',
				uid: process.getuid?.() ?? 1000,
				gid: process.getgid?.() ?? 1000,
				forwarderContainer: 'unused-check-forwarder',
				networkPrefix: 'builder-test',
				checkTimeoutMs: 60_000,
				publicOriginTemplate: 'https://{projectId}-{environment}.example.test',
			})
			const artifact = await host.check(claim, revision, AbortSignal.timeout(60_000))
			expect(artifact?.byteLength).toBeGreaterThan(0)
			expect((await host.containers()).includes(claim.container)).toBe(false)
			expect(await Bun.file(join(root, 'checks', claim.container, 'output', 'server.js')).exists()).toBe(false)
		} finally {
			fixture.sqlite.close()
			await rm(root, { recursive: true, force: true })
		}
	}, 90_000)
})
