// The installation's OpenTofu module, run by OpenTofu itself with a mock Google provider: formatted, valid, and planned
// against `tofu/installation/tests/`, whose expected coordinates are those `readGcpCoordinates` reads. No project is
// reached. Needs a tofu binary: FABRIKA_TEST_TOFU_BIN names it, at the version `tofu/.opentofu-version` pins
// (`bun run --filter @fabrika/provider-gcp tofu:check`). `tofu init` fetches the provider the lock file pins.

import { afterAll, describe, expect, test } from 'bun:test'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import { COORDINATES } from '../../__tests__/helpers/coordinates'
import { GCP_COORDINATES_VERSION, parseGcpCoordinates } from '../../installation/coordinates'

const TOFU = process.env['FABRIKA_TEST_TOFU_BIN'] ?? ''
const TOFU_DIR = resolve(import.meta.dir, '../../../tofu')
const MODULE = join(TOFU_DIR, 'installation')

if (TOFU === '') {
	console.info('tofu.live.test.ts: skipped; set FABRIKA_TEST_TOFU_BIN to a tofu binary (tofu/.opentofu-version) to run it')
}

const run = async (args: readonly string[], cwd: string): Promise<{ readonly code: number; readonly output: string }> => {
	const child = Bun.spawn([TOFU, ...args], { cwd, stdout: 'pipe', stderr: 'pipe', env: { ...process.env, TF_IN_AUTOMATION: '1', NO_COLOR: '1' } })
	const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
	return { code, output: `${stdout}${stderr}` }
}

const succeed = async (args: readonly string[], cwd: string): Promise<string> => {
	const { code, output } = await run(args, cwd)
	if (code !== 0) throw new Error(output)
	return output
}

const scratch: string[] = []

afterAll(async () => {
	await Promise.all(scratch.map((path) => rm(path, { recursive: true, force: true })))
})

describe.skipIf(TOFU === '')('the OpenTofu installation module', () => {
	test('runs the pinned OpenTofu', async () => {
		const pinned = (await readFile(join(TOFU_DIR, '.opentofu-version'), 'utf8')).trim()
		expect((await succeed(['version'], TOFU_DIR)).split('\n')[0]).toBe(`OpenTofu v${pinned}`)
	})

	test('is formatted', async () => {
		await succeed(['fmt', '-check', '-recursive', '-diff'], TOFU_DIR)
	})

	test('plans what Control and the builds need, and nothing open', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'fabrika-tofu-gcp-'))
		scratch.push(dir)
		await cp(MODULE, dir, { recursive: true, filter: (source) => relative(MODULE, source).split(sep)[0] !== '.terraform' })
		const envelope = { provider: 'gcp', version: GCP_COORDINATES_VERSION, payload: COORDINATES }
		expect(parseGcpCoordinates(envelope)).toEqual(COORDINATES)
		await writeFile(join(dir, 'expected.json'), JSON.stringify(envelope))
		await succeed(['init', '-backend=false', '-input=false', '-lockfile=readonly'], dir)
		await succeed(['validate'], dir)
		expect(await succeed(['test'], dir)).toContain('12 passed, 0 failed')
	}, 600_000)
})
