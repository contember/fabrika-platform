import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DataJurisdictionInForce } from '../../data-jurisdiction'
import { installationDataJurisdiction } from '../data-jurisdiction'
import { parseInitArgs, rerunCommand } from '../init-options'
import { materializePlatformScaffold } from '../scaffold'

const FILE = 'data-jurisdiction.json'
const made: string[] = []
const temporary = async (content?: string): Promise<string> => {
	const dir = await mkdtemp(join(tmpdir(), 'fabrika-installation-jurisdiction-'))
	made.push(dir)
	if (content !== undefined) await writeFile(join(dir, FILE), content)
	return dir
}
afterEach(async () => {
	for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true })
})

describe('the file a stage reads', () => {
	test('is the one in the root of the workflow checkout, and none states nothing', async () => {
		expect(installationDataJurisdiction({ GITHUB_WORKSPACE: await temporary('{"jurisdiction":"eu"}') })).toEqual({ jurisdiction: 'eu', exceptions: [] })
		expect(installationDataJurisdiction({ GITHUB_WORKSPACE: await temporary() })).toBeUndefined()
		expect(installationDataJurisdiction({})).toBeUndefined()
	})

	test('stops the stage when it is not valid, or was named and is missing', async () => {
		const dir = await temporary('{"jurisdiction":"mars"}')
		expect(() => installationDataJurisdiction({ GITHUB_WORKSPACE: dir })).toThrow(`${FILE} is not valid`)
		expect(() => installationDataJurisdiction({ FABRIKA_DATA_JURISDICTION_FILE: join(dir, 'missing.json') })).toThrow('ENOENT')
		expect(() => installationDataJurisdiction({ FABRIKA_DATA_JURISDICTION_FILE: FILE })).toThrow('must be an absolute path')
		const dangling = await temporary()
		await symlink(join(dangling, 'missing.json'), join(dangling, FILE))
		expect(() => installationDataJurisdiction({ GITHUB_WORKSPACE: dangling })).toThrow('ENOENT')
	})
})

describe('init --data-jurisdiction', () => {
	const argv = [
		'acme',
		'--console-host=c.example.com',
		'--operations-host=o.example.com',
		'--iam-host=i.example.com',
		'--auth-methods=password',
		'--email-provider=none',
	]
	const env = { CLOUDFLARE_API_TOKEN: 'token' }

	const setting: DataJurisdictionInForce = {
		jurisdiction: 'eu',
		exceptions: [{ resource: 'workers-logs', reason: 'r', by: 'b', until: '2099-06-30' }],
	}

	test('takes a known jurisdiction or none, and a last day, and repeats them in the rerun command', () => {
		const parse = (...more: string[]) => parseInitArgs([...argv, ...more], env, tmpdir())
		expect(parse().dataJurisdiction).toBeUndefined()
		expect(rerunCommand(parse(), 'acc')).not.toContain('jurisdiction')
		expect(rerunCommand(parse('--data-jurisdiction=none'), 'acc')).toContain('--data-jurisdiction=none')
		expect(rerunCommand(parse('--data-jurisdiction=eu', '--jurisdiction-exceptions-until=2099-06-30'), 'acc'))
			.toContain('--data-jurisdiction=eu --jurisdiction-exceptions-until=2099-06-30')
		expect(() => parse('--data-jurisdiction=mars')).toThrow('--data-jurisdiction must be one of eu, none')
		for (const day of ['2020-01-01', '2099-02-30', 'soon']) {
			expect(() => parse(`--jurisdiction-exceptions-until=${day}`)).toThrow('--jurisdiction-exceptions-until must be a day')
		}
		expect(() => parse('--data-jurisdiction=none', '--jurisdiction-exceptions-until=2099-06-30')).toThrow('has no exceptions')
	})

	test('a new repository gets the file unless it is declined, and an existing one only when asked', async () => {
		const fresh = await temporary()
		expect(await materializePlatformScaffold(fresh, 'acme', { setting })).toEqual(setting)
		expect(installationDataJurisdiction({ GITHUB_WORKSPACE: fresh })).toEqual(setting)

		const declined = await temporary()
		expect(await materializePlatformScaffold(declined, 'acme', { chosen: 'none', setting })).toBeUndefined()
		// The repository holds `fabrika.ref` now, so it is an existing installation's.
		expect(await materializePlatformScaffold(declined, 'acme', { setting })).toBeUndefined()
		expect(existsSync(join(declined, FILE))).toBe(false)
		expect(await materializePlatformScaffold(declined, 'acme', { chosen: 'eu', setting })).toEqual(setting)
		expect(existsSync(join(declined, FILE))).toBe(true)
	})

	test('keeps what an existing file states, and refuses a choice against it before writing anything', async () => {
		const edited = '{"jurisdiction":"eu","exceptions":[]}'
		const dir = await temporary(edited)
		for (const statement of [{ setting }, { chosen: 'eu' as const, setting }]) {
			expect(await materializePlatformScaffold(dir, 'acme', statement)).toEqual({ jurisdiction: 'eu', exceptions: [] })
			expect(await readFile(join(dir, FILE), 'utf8')).toBe(edited)
		}
		await expect(materializePlatformScaffold(dir, 'acme', { chosen: 'none', setting })).rejects.toThrow('already states `eu`')
		const ended = await temporary('{"jurisdiction":null}')
		await expect(materializePlatformScaffold(ended, 'acme', { chosen: 'eu', setting })).rejects.toThrow('already states `null`')
		expect(existsSync(join(ended, 'README.md'))).toBe(false)
	})

	test('a push of the file runs the workflow', async () => {
		const dir = await temporary()
		await materializePlatformScaffold(dir, 'acme', { setting })
		expect(await readFile(join(dir, '.github/workflows/platform.yml'), 'utf8')).toContain(`paths: ['fabrika.ref', '${FILE}', `)
	})
})
