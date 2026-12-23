// ADR-0062: which reader reads an application, by the framework release its `bun.lock` pins, and the one line that
// refuses a release outside the window. The artifact formats: each parsed by its own schema and upcast.

import { CONTRACT_FORMAT } from '@fabrika/auth-core'
import { CHECKER_VERSION } from '@fabrika/check/contract'
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import { parseStoredArtifact } from '../approval/formats'
import { readAccessSnapshot } from '../approval/read'
import {
	FrameworkReleaseRefused,
	frameworkStanding,
	MIGRATION_GUIDE,
	parseRelease,
	PLATFORM_WINDOW,
	readerFor,
	type ReaderWindow,
	windowFloor,
	type WindowReader,
} from '../approval/readers'
import { frameworkLockfile, memoryCommits } from './helpers/commits'
import { healthOnly } from './helpers/contracts'

const reader = (minor: string, checker: string): WindowReader => ({
	minor,
	load: async () => ({ checker, inputs: () => ({ paths: [], phase: 0 }), read: () => ({ ok: false, problems: 1 }) }),
})

/** A platform on 0.9.0 that bundles the 0.7 reader and, past the window's rule, not the 0.8 one. */
const WINDOW: ReaderWindow = { platform: '0.9.0', readers: [reader('0.9', '0.9.0'), reader('0.7', '0.7.4')] }

const refusal = async (release: string, window?: ReaderWindow): Promise<string> => {
	try {
		await readerFor(release, window)
	} catch (error) {
		if (error instanceof FrameworkReleaseRefused) return error.message
		throw error
	}
	throw new Error(`${release} was not refused`)
}

describe('where a pinned release stands in the window', () => {
	/** Listed out of order: neither the floor nor a standing may read a position. */
	const window: ReaderWindow = {
		platform: '0.10.3-dev.12',
		readers: [reader('0.9', '0.9.1'), reader('0.7', '0.7.4'), reader('0.10', '0.10.3'), reader('0.8', '0.8.0')],
	}
	const alone: ReaderWindow = { platform: '0.10.3', readers: [reader('0.10', '0.10.3')] }

	const cases: readonly [string, ReaderWindow, ReturnType<typeof frameworkStanding>][] = [
		['0.10.3-dev.12', window, 'current'],
		['0.10.0', window, 'current'],
		// The window compares without the prerelease, so a later one of the platform's own version is served.
		['0.10.3-dev.200', window, 'current'],
		['0.10.3', window, 'current'],
		['0.10.4', window, 'refused'],
		['0.10.4-dev.1', window, 'refused'],
		['0.11.0', window, 'refused'],
		['1.0.0', window, 'refused'],
		['0.9.7', window, 'behind'],
		['0.8.0-next.1', window, 'behind'],
		['0.7.0', window, 'floor'],
		['0.7.0-dev.3', window, 'floor'],
		['0.6.9', window, 'refused'],
		['workspace:*', window, 'refused'],
		['', window, 'refused'],
		// The window skips 0.8, which lies between two minors it reads.
		['0.8.1', WINDOW, 'refused'],
		['0.7.4', WINDOW, 'floor'],
		['0.10.1', alone, 'current'],
		['0.9.0', alone, 'refused'],
	]

	test('is what each release answers, and `refused` exactly where readerFor refuses', async () => {
		for (const [release, against, standing] of cases) {
			expect({ release, standing: frameworkStanding(release, against) }).toEqual({ release, standing })
			const refused = await readerFor(release, against).then(() => false, (error: unknown) => error instanceof FrameworkReleaseRefused)
			expect({ release, refused }).toEqual({ release, refused: standing === 'refused' })
		}
	})

	test('takes the floor by comparison, and names every minor of the real window', () => {
		expect(windowFloor(window)).toBe('0.7')
		expect(windowFloor(alone)).toBe('0.10')
		expect(windowFloor()).toBe('0.4')
		expect(PLATFORM_WINDOW.readers.map(({ minor }) => frameworkStanding(`${minor}.0`))).toEqual([
			'current',
			'behind',
			'behind',
			'behind',
			'behind',
			'floor',
		])
	})
})

describe('the reader of a framework release', () => {
	test("is the one of the release's minor, any patch of it", async () => {
		expect((await readerFor('0.9.0', WINDOW)).checker).toBe('0.9.0')
		expect((await readerFor('0.9.0-next.2', WINDOW)).checker).toBe('0.9.0')
		expect((await readerFor('0.7.0', WINDOW)).checker).toBe('0.7.4')
		expect((await readerFor('0.7.9', WINDOW)).checker).toBe('0.7.4')
	})

	test("is this platform's own for its own release, and the bundled newest patch for 0.8, 0.7, 0.6, 0.5 and 0.4", async () => {
		expect((await readerFor(CHECKER_VERSION)).checker).toBe(CHECKER_VERSION)
		expect((await readerFor('0.8.0')).checker).toBe('0.8.2')
		expect((await readerFor('0.7.0')).checker).toBe('0.7.0')
		expect((await readerFor('0.6.0')).checker).toBe('0.6.0')
		expect((await readerFor('0.5.1')).checker).toBe('0.5.5')
		expect((await readerFor('0.4.1')).checker).toBe('0.4.8')
	})

	test('each reader of the window loads a release of the minor it is chosen for', async () => {
		for (const { minor, load } of PLATFORM_WINDOW.readers) {
			const release = parseRelease((await load()).checker)
			expect(release === null ? null : `${release.major}.${release.minor}`).toBe(minor)
		}
	})

	test('a refused release loads no reader', async () => {
		const unloadable = (minor: string): WindowReader => ({ minor, load: () => Promise.reject(new Error(`loaded ${minor}`)) })
		const window: ReaderWindow = { platform: '0.9.0', readers: [unloadable('0.9'), unloadable('0.7')] }
		expect(await refusal('0.8.1', window)).toContain('the oldest release it deploys is 0.7.0')
		expect(await refusal('0.9.1', window)).toContain('upgrade the platform first')
	})

	test('an older @fabrika/check is imported only by the reader modules readerFor loads on demand', async () => {
		const src = resolve(import.meta.dir, '..')
		const importers: string[] = []
		const staticLoaders: string[] = []
		for await (const file of new Bun.Glob('**/*.ts').scan(src)) {
			if (file.startsWith('__tests__/')) continue
			const source = readFileSync(join(src, file), 'utf8')
			if (/\bfrom\s*'@fabrika\/check-0\./.test(source)) importers.push(file)
			if (/\bfrom\s*'[./]+(?:approval\/)?older-readers\//.test(source)) staticLoaders.push(file)
		}
		expect(importers.sort()).toEqual(PLATFORM_WINDOW.readers.slice(1).map(({ minor }) => `approval/older-readers/check-${minor}.ts`).sort())
		expect(staticLoaders).toEqual([])
	})

	test('this platform refuses 0.3, below its window of 0.4, 0.5, 0.6, 0.7, 0.8 and its own minor', async () => {
		expect(await refusal('0.3.9')).toContain('the oldest release it deploys is 0.4.0')
	})

	test('a release outside the window is refused with the oldest release the platform deploys and the migration guide', async () => {
		const line =
			`the application pins @fabrika/app 0.6.2, outside this platform's window; the oldest release it deploys is 0.7.0. Raise the pin as ${MIGRATION_GUIDE} describes`
		expect(await refusal('0.6.2', WINDOW)).toBe(line)
		expect(await refusal('0.8.3', WINDOW)).toContain("the application pins @fabrika/app 0.8.3, outside this platform's window")
	})

	test('a release newer than the platform is refused, a newer patch too: the platform is upgraded first', async () => {
		expect(await refusal('0.9.1', WINDOW)).toBe("the application pins @fabrika/app 0.9.1, newer than this platform's 0.9.0; upgrade the platform first")
		expect(await refusal('1.0.0', WINDOW)).toBe("the application pins @fabrika/app 1.0.0, newer than this platform's 0.9.0; upgrade the platform first")
	})
})

describe("the framework release of an application's commit", () => {
	const snapshotOf = async (tree: Record<string, string | null>) =>
		readAccessSnapshot(
			await memoryCommits({ 'fabrika.contract.ts': healthOnly('notes'), ...tree }).open({
				repoUrl: 'github.com/acme/notes',
				commitSha: 'c'.repeat(40),
				signal: new AbortController().signal,
			}),
			'',
			'notes',
		)
	const refused = async (tree: Record<string, string | null>): Promise<string> => {
		try {
			await snapshotOf(tree)
		} catch (error) {
			if (error instanceof FrameworkReleaseRefused) return error.message
			throw error
		}
		throw new Error('the commit was not refused')
	}

	test('is the registry release its bun.lock resolves, which the snapshot records with the reader', async () => {
		const snapshot = await snapshotOf({ 'bun.lock': frameworkLockfile('0.5.3') })
		expect(snapshot.framework).toBe('0.5.3')
		expect(snapshot.checker).toBe('0.5.5')
	})

	test('a commit without a bun.lock at the application root is refused, and another lockfile is named', async () => {
		expect(await refused({ 'bun.lock': null })).toBe(
			'the application root has no bun.lock, which names its @fabrika/app release; commit the bun.lock that `bun install` writes',
		)
		expect(await refused({ 'bun.lock': null, 'bun.lockb': 'binary' })).toBe(
			'the application root has no bun.lock, which names its @fabrika/app release; it has bun.lockb, which Control does not read; run `bun install --save-text-lockfile` and commit bun.lock',
		)
		expect(await refused({ 'bun.lock': null, 'package-lock.json': '{}' })).toContain('it has package-lock.json; an application installs with bun')
	})

	test('a bun.lock that resolves no registry release of @fabrika/app is refused', async () => {
		const workspace = JSON.stringify({ lockfileVersion: 1, packages: { '@fabrika/app': ['@fabrika/app@workspace:packages/app'] } })
		expect(await refused({ 'bun.lock': workspace })).toBe('bun.lock resolves no npm registry release of @fabrika/app')
		expect(await refused({ 'bun.lock': '{}' })).toBe('bun.lock resolves no npm registry release of @fabrika/app')
	})
})

describe('a stored artifact', () => {
	test('of this release keeps its model and has no older artifact', () => {
		expect(parseStoredArtifact(JSON.parse(JSON.stringify(notesArtifact)))).toEqual({ contract: notesArtifact })
	})

	test('without a format is the 0.5 one: kept as read, and upcast to this release', () => {
		// The notes artifact as 0.5 wrote it: a job's timeout as a duration, a webhook without its time limit.
		const { format: _format, jobs, mounts, ...rest } = notesArtifact
		const older = {
			...rest,
			jobs: Object.fromEntries(Object.entries(jobs).map(([name, { timeoutMs: _timeoutMs, ...job }]) => [name, { ...job, timeout: '10m' }])),
			mounts: Object.fromEntries(
				Object.entries(mounts).map(([name, mount]) => {
					if (mount.kind !== 'webhook') return [name, mount]
					const { timeoutMs: _timeoutMs, ...webhook } = mount
					return [name, webhook]
				}),
			),
		}
		const parsed = parseStoredArtifact(JSON.parse(JSON.stringify(older)))
		expect<unknown>(parsed.older).toEqual(older)
		expect(parsed.contract.format).toBe(CONTRACT_FORMAT)
		// A job ran for its timeout, and a webhook handler for the 10 s every 0.5 request had.
		expect(parsed.contract).toEqual(notesArtifact)
	})

	test('a 0.5 job without a timeout ran for 15 minutes', () => {
		const { format: _format, jobs, mounts, ...rest } = notesArtifact
		const older = {
			...rest,
			mounts: Object.fromEntries(Object.entries(mounts).filter(([, mount]) => mount.kind !== 'webhook')),
			endpoints: rest.endpoints.filter((row) => row.kind !== 'webhook'),
			jobs: Object.fromEntries(Object.entries(jobs).map(([name, { timeoutMs: _timeoutMs, ...job }]) => [name, { ...job, timeout: null }])),
		}
		const upcast = parseStoredArtifact(JSON.parse(JSON.stringify(older))).contract
		expect(Object.values(upcast.jobs).map((job) => job.timeoutMs)).toEqual([900_000])
	})

	test('of a format outside the window is refused', () => {
		expect(() => parseStoredArtifact({ ...notesArtifact, format: CONTRACT_FORMAT + 1 })).toThrow()
	})
})
