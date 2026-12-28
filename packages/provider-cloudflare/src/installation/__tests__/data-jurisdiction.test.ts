import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DataJurisdictionInForce } from '../../data-jurisdiction'
import { installationDataJurisdiction } from '../data-jurisdiction'
import { parseInitArgs, rerunCommand } from '../init-options'
import { materializePlatformScaffold, scaffoldPlatformRepo } from '../scaffold'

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

	const isNew = { setting, newInstallation: true }
	const exists = { setting, newInstallation: false }

	test('a new installation gets the file unless it is declined, and an existing one only when asked', async () => {
		const fresh = await temporary()
		// Prepared with a pin alone, the repository still holds no installation.
		await writeFile(join(fresh, 'fabrika.ref'), 'main\n')
		expect(await materializePlatformScaffold(fresh, 'acme', isNew)).toEqual(setting)
		expect(installationDataJurisdiction({ GITHUB_WORKSPACE: fresh })).toEqual(setting)

		const declined = await temporary()
		expect(await materializePlatformScaffold(declined, 'acme', { ...isNew, chosen: 'none' })).toBeUndefined()
		expect(await materializePlatformScaffold(declined, 'acme', exists)).toBeUndefined()
		expect(existsSync(join(declined, FILE))).toBe(false)
		expect(await materializePlatformScaffold(declined, 'acme', { ...exists, chosen: 'eu' })).toEqual(setting)
		expect(existsSync(join(declined, FILE))).toBe(true)
	})

	test('keeps what an existing file states, and refuses a choice against it before writing anything', async () => {
		const edited = '{"jurisdiction":"eu","exceptions":[]}'
		const dir = await temporary(edited)
		for (const statement of [isNew, exists, { ...exists, chosen: 'eu' as const }]) {
			expect(await materializePlatformScaffold(dir, 'acme', statement)).toEqual({ jurisdiction: 'eu', exceptions: [] })
			expect(await readFile(join(dir, FILE), 'utf8')).toBe(edited)
		}
		await expect(materializePlatformScaffold(dir, 'acme', { ...exists, chosen: 'none' })).rejects.toThrow('already states `eu`')
		const ended = await temporary('{"jurisdiction":null}')
		await expect(materializePlatformScaffold(ended, 'acme', { ...exists, chosen: 'eu' })).rejects.toThrow('already states `null`')
		expect(existsSync(join(ended, 'README.md'))).toBe(false)
	})

	test('a push of the file runs the workflow', async () => {
		const dir = await temporary()
		await materializePlatformScaffold(dir, 'acme', isNew)
		expect(await readFile(join(dir, '.github/workflows/platform.yml'), 'utf8')).toContain(`paths: ['fabrika.ref', '${FILE}', `)
	})

	test('a last day against the one an existing file gives is refused, and the same one is not', async () => {
		const dir = await temporary(JSON.stringify(setting))
		await expect(materializePlatformScaffold(dir, 'acme', { ...exists, exceptionsUntil: '2100-01-01' })).rejects.toThrow('write 2100-01-01 there')
		expect(await materializePlatformScaffold(dir, 'acme', { ...exists, exceptionsUntil: '2099-06-30' })).toEqual(setting)
	})
})

describe('what init commits of the file', () => {
	const setting: DataJurisdictionInForce = { jurisdiction: 'eu', exceptions: [] }

	/** A checkout of an existing repository with one commit, its remote a bare repository beside it; `pushes` lets a push through. */
	async function existing(files: Readonly<Record<string, string>>) {
		const dir = await temporary()
		const git = async (...args: string[]): Promise<string> => {
			const child = Bun.spawn(['git', '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, stdout: 'pipe', stderr: 'pipe' })
			const text = await new Response(child.stdout).text()
			if (await child.exited !== 0) throw new Error(`git ${args.join(' ')} failed`)
			return text
		}
		await git('init', '-q')
		for (const [name, content] of Object.entries(files)) await writeFile(join(dir, name), content)
		await git('add', '.')
		await git('commit', '-q', '--allow-empty', '-m', 'first')
		const remote = await temporary()
		await git('init', '-q', '--bare', remote)
		await git('remote', 'add', 'origin', remote)
		await git('push', '-q', '-u', 'origin', 'HEAD')
		const state = { pushes: true }
		const scaffold = () =>
			scaffoldPlatformRepo({ repo: 'acme/fabrika-platform', account: 'acme', dir, dataJurisdiction: { setting, newInstallation: true } }, {
				hasGhCli: async () => true,
				repositoryExists: async () => true,
				run: async ({ args }) => {
					if (args[0] === 'push' && !state.pushes) throw new Error('the push failed')
					await git(...args)
				},
				probe: async ({ args }) => git(...args).then(() => 0, () => 1),
				capture: ({ args }) => git(...args),
				protect: async () => ({ applied: true, command: '' }),
				probeProtection: async () => ({ applied: true, command: '' }),
			})
		return { dir, git, scaffold, state }
	}

	test('a file this run wrote, or one an interrupted run left untracked', async () => {
		const written = await existing({})
		await written.scaffold()
		expect(await written.git('show', `HEAD:${FILE}`)).toContain('"eu"')
		const left = await existing({})
		await writeFile(join(left.dir, FILE), '{"jurisdiction":"eu"}')
		await left.scaffold()
		expect(await left.git('show', `HEAD:${FILE}`)).toBe('{"jurisdiction":"eu"}')
	})

	test('never an edit the operator has not committed', async () => {
		const { dir, git, scaffold } = await existing({ [FILE]: '{"jurisdiction":"eu"}' })
		await writeFile(join(dir, FILE), '{"jurisdiction":null}')
		await scaffold()
		expect(await git('show', `HEAD:${FILE}`)).toBe('{"jurisdiction":"eu"}')
		expect(await readFile(join(dir, FILE), 'utf8')).toBe('{"jurisdiction":null}')
		expect(await git('show', 'HEAD:README.md')).toContain('data-jurisdiction.json')
	})
	test('a file an earlier run staged and could not commit', async () => {
		const { dir, git, scaffold } = await existing({})
		await writeFile(join(dir, FILE), '{"jurisdiction":"eu"}')
		await git('add', FILE)
		await scaffold()
		expect(await git('show', `HEAD:${FILE}`)).toBe('{"jurisdiction":"eu"}')
	})

	test('nothing the operator has staged and not committed', async () => {
		const { dir, git, scaffold } = await existing({ [FILE]: '{"jurisdiction":"eu"}', 'notes.txt': 'first' })
		await writeFile(join(dir, FILE), '{"jurisdiction":null}')
		await writeFile(join(dir, 'notes.txt'), 'second')
		await git('add', FILE, 'notes.txt')
		await scaffold()
		expect(await git('show', 'HEAD:README.md')).toContain('data-jurisdiction.json')
		expect(await git('show', `HEAD:${FILE}`)).toBe('{"jurisdiction":"eu"}')
		expect((await git('diff', '--cached', '--name-only')).trim().split('\n')).toEqual([FILE, 'notes.txt'])
		const head = await git('rev-parse', 'HEAD')
		await scaffold()
		expect(await git('rev-parse', 'HEAD')).toBe(head)
	})
	test('a deletion that is not committed stops init before it writes anything', async () => {
		const { dir, git, scaffold } = await existing({ [FILE]: '{"jurisdiction":"eu"}' })
		await git('rm', '-q', FILE)
		await expect(scaffold()).rejects.toThrow('the deletion is not committed')
		expect(existsSync(join(dir, 'README.md'))).toBe(false)
	})

	test('a commit whose push failed stops the next run, which names it and pushes nothing', async () => {
		const { dir, git, scaffold, state } = await existing({})
		state.pushes = false
		await expect(scaffold()).rejects.toThrow('the push failed')
		state.pushes = true
		await expect(scaffold()).rejects.toThrow(/refresh fabrika platform scaffold[^]*git -C .* push`/)
		expect((await git('log', '--format=%s', 'HEAD', '--not', '--remotes')).trim()).toContain('refresh fabrika platform scaffold')
		await git('push', '-q')
		await scaffold()
		expect(await readFile(join(dir, FILE), 'utf8')).toContain('"eu"')
	})
})
