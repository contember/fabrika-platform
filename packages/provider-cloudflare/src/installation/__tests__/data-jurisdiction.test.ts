import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

	test('takes a known jurisdiction and repeats it in the rerun command', () => {
		expect(parseInitArgs(argv, env, tmpdir()).dataJurisdiction).toBeUndefined()
		expect(rerunCommand(parseInitArgs([...argv, '--data-jurisdiction=eu'], env, tmpdir()), 'acc')).toContain('--data-jurisdiction=eu')
		expect(() => parseInitArgs([...argv, '--data-jurisdiction=mars'], env, tmpdir())).toThrow('--data-jurisdiction must be one of eu')
	})

	test('writes the file once, keeps the exceptions of an existing one, and refuses to change what it states', async () => {
		const dir = await temporary()
		await materializePlatformScaffold(dir, 'acme')
		expect(existsSync(join(dir, FILE))).toBe(false)
		await materializePlatformScaffold(dir, 'acme', 'eu')
		expect(installationDataJurisdiction({ GITHUB_WORKSPACE: dir })).toEqual({ jurisdiction: 'eu', exceptions: [] })
		const edited = '{"jurisdiction":"eu","exceptions":[{"resource":"workers-logs","reason":"r","by":"b","until":"2027-06-30"}]}'
		await writeFile(join(dir, FILE), edited)
		await materializePlatformScaffold(dir, 'acme', 'eu')
		expect(await readFile(join(dir, FILE), 'utf8')).toBe(edited)
		const ended = await temporary('{"jurisdiction":null}')
		await expect(materializePlatformScaffold(ended, 'acme', 'eu')).rejects.toThrow('already states `null`')
		expect(existsSync(join(ended, 'README.md'))).toBe(false)
	})

	test('a push of the file runs the workflow', async () => {
		const dir = await temporary()
		await materializePlatformScaffold(dir, 'acme')
		expect(await readFile(join(dir, '.github/workflows/platform.yml'), 'utf8')).toContain(`paths: ['fabrika.ref', '${FILE}', `)
	})
})
