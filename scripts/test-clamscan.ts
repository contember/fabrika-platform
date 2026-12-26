// `bun run test:clamscan`: the file scan's suites against a real ClamAV. It refreshes the image's signatures in a volume of
// its own, because a scan refuses signatures older than three days, runs `clamscan` from the image as the suites' binary,
// and removes both at the end. It needs docker and FABRIKA_TEST_POSTGRES_URL; a skipped test fails (`test-live.ts`).

import { chmod, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dir, '..')
/** The release line the local stack's application image copies its signatures from. */
const IMAGE = 'clamav/clamav:1.4'
const SUITES = ['packages/app/src/__tests__/clamscan.test.ts', 'packages/app/src/__tests__/file-scan.test.ts']

const run = async (command: readonly string[], env: Record<string, string> = {}): Promise<number> =>
	await Bun.spawn([...command], { cwd: ROOT, env: { ...process.env, ...env }, stdout: 'inherit', stderr: 'inherit' }).exited

const directory = await mkdtemp(join(tmpdir(), 'fabrika-clamscan-bin-'))
const volume = `fabrika-clamscan-${process.pid}`
try {
	// A mirror may refuse the refresh. The image's own signatures may still be young enough, and the scan decides that.
	if (await run(['docker', 'run', '--rm', '--volume', `${volume}:/var/lib/clamav`, IMAGE, 'freshclam']) !== 0) {
		console.warn("test:clamscan: the signatures could not be refreshed; running with the image's own")
	}
	const clamscan = join(directory, 'clamscan')
	// The suites keep every batch and signature directory in the system's temporary directory, at the same path inside.
	// It is mounted writable: a clamscan that cannot make its own temporary directory reports every file OK.
	await Bun.write(
		clamscan,
		`#!/bin/sh\nexec docker run --rm --network none --volume ${volume}:/var/lib/clamav:ro --volume '${tmpdir()}:${tmpdir()}' --entrypoint clamscan ${IMAGE} "$@"\n`,
	)
	await chmod(clamscan, 0o755)
	process.exitCode = await run([process.execPath, 'scripts/test-live.ts', ...SUITES], { FABRIKA_TEST_CLAMSCAN_BIN: clamscan })
} finally {
	await run(['docker', 'volume', 'rm', '--force', volume])
	await rm(directory, { recursive: true, force: true })
}
