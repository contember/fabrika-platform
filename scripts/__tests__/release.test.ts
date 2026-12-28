import { describe, expect, test } from 'bun:test'
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { readAppAgentSkill, renderAgentsFile } from '../../packages/app/src/agent-skill'
import { OBJECT_JURISDICTION_SINCE } from '../../packages/provider-cloudflare/src/jurisdiction-gate'
import { LIVE_SINCE } from '../../packages/provider-cloudflare/src/live-gate'
import { POSTGRES_DATABASE_SINCE, STORAGE_FIELD_SINCE } from '../../packages/provider-cloudflare/src/postgres-gate'
import { SERVICES_SINCE } from '../../packages/provider-cloudflare/src/service-gate'
import {
	assertBumpForward,
	assertLiveGate,
	assertMigrationBookmarkGate,
	assertObjectJurisdictionGate,
	assertPackedImports,
	assertPostgresGate,
	assertServicesGate,
	assertStandaloneCheckout,
	assertStorageFieldGate,
	assertTagMatchesSource,
	assertTagReachesFloors,
	awaitRegistryTag,
	bumpedDecision,
	bumpedManifest,
	entryImportSmoke,
	exampleAgentsFile,
	LIVE_CLASS_MARKERS,
	LOCAL_INSTALL_FILE,
	LOCAL_TARBALL_DIRECTORY,
	localInstallBlock,
	localVersion,
	MIGRATING_BOOT_MARKERS,
	missingMigratingBoot,
	OBJECT_JURISDICTION_GATE_MARKERS,
	OBJECT_JURISDICTION_MARKERS,
	packageGraph,
	packageInfo,
	packedFiles,
	parseOptions,
	parseReleaseManifest,
	POSTGRES_RUNTIME_MARKERS,
	publishCommand,
	readPackages,
	REGISTRY_BACKOFF_MS,
	REGISTRY_DEADLINE_MS,
	type RegistryWaitDeps,
	releaseDistTag,
	rewriteExamplePins,
	rewriteLockfileExamplePins,
	SERVICE_CLASS_MARKERS,
	type SourceReader,
	stagedAppSkill,
	STORAGE_FIELD_MARKERS,
	unifiedDiff,
} from '../release'

interface Clock {
	readonly slept: number[]
	readonly reported: string[]
	readonly deps: (lookup: (name: string) => Promise<string | undefined>) => RegistryWaitDeps
}

const clock = (): Clock => {
	const slept: number[] = []
	const reported: string[] = []
	let current = 0
	return {
		slept,
		reported,
		deps: (lookup) => ({
			lookup,
			sleep: async (ms) => {
				slept.push(ms)
				current += ms
			},
			now: () => current,
			report: (message) => {
				reported.push(message)
			},
		}),
	}
}

const NAMES = ['@fabrika/app', '@fabrika/cli', '@fabrika/engine']

describe('registry dist-tag wait', () => {
	test('spends nothing when every package is already replicated', async () => {
		const time = clock()
		const looked: string[] = []

		await awaitRegistryTag(
			NAMES,
			'latest',
			'0.0.26',
			time.deps(async (name) => {
				looked.push(name)
				return '0.0.26'
			}),
		)

		expect(looked).toEqual(NAMES)
		expect(time.slept).toEqual([])
		expect(time.reported).toEqual([])
	})

	test('accepts a dist-tag that has already moved past this release', async () => {
		const time = clock()

		await awaitRegistryTag(['@fabrika/app'], 'latest', '0.0.26', time.deps(async () => '0.0.27'))

		expect(time.slept).toEqual([])
	})

	test('backs off, names only the packages still missing, and re-looks-up nothing else', async () => {
		const time = clock()
		const looked: string[] = []
		let round = 0
		const lookup = async (name: string): Promise<string | undefined> => {
			looked.push(`${round}:${name}`)
			if (name === '@fabrika/app') return '0.0.26'
			if (name === '@fabrika/cli') return round >= 1 ? '0.0.26' : '0.0.25'
			return round >= 3 ? '0.0.26' : undefined
		}
		const deps = time.deps(lookup)

		await awaitRegistryTag(NAMES, 'latest', '0.0.26', {
			...deps,
			sleep: async (ms) => {
				round++
				await deps.sleep(ms)
			},
		})

		// Round 0 asks about all three; every later round asks only about what was still behind.
		expect(looked).toEqual([
			'0:@fabrika/app',
			'0:@fabrika/cli',
			'0:@fabrika/engine',
			'1:@fabrika/cli',
			'1:@fabrika/engine',
			'2:@fabrika/engine',
			'3:@fabrika/engine',
		])
		expect(time.slept).toEqual([5_000, 10_000, 20_000])
		expect(time.reported).toEqual([
			'npm dist-tag latest is not at 0.0.26 yet for 2 package(s); retrying in 5s: @fabrika/cli: 0.0.25, @fabrika/engine: (missing)',
			'npm dist-tag latest is not at 0.0.26 yet for 1 package(s); retrying in 10s: @fabrika/engine: (missing)',
			'npm dist-tag latest is not at 0.0.26 yet for 1 package(s); retrying in 20s: @fabrika/engine: (missing)',
		])
	})

	test('keeps waiting through a failing lookup and says so, instead of ending the wait on one registry error', async () => {
		const time = clock()
		let round = 0
		const deps = time.deps(async () => {
			if (round < 2) throw new Error(`npm view failed (1)\nnpm error code E500\nnpm error 500 Internal Server Error`)
			return '0.0.26'
		})

		await awaitRegistryTag(['@fabrika/app'], 'latest', '0.0.26', {
			...deps,
			sleep: async (ms) => {
				round++
				await deps.sleep(ms)
			},
		})

		expect(time.slept).toEqual([5_000, 10_000])
		expect(time.reported).toEqual([
			'npm dist-tag latest is not at 0.0.26 yet for 1 package(s); retrying in 5s: @fabrika/app: (lookup failed: npm view failed (1))',
			'npm dist-tag latest is not at 0.0.26 yet for 1 package(s); retrying in 10s: @fabrika/app: (lookup failed: npm view failed (1))',
		])
	})

	test('reports the reason when a lookup never stops failing, rather than a bare missing', async () => {
		const time = clock()

		await expect(awaitRegistryTag(['@fabrika/app'], 'latest', '0.0.26', time.deps(() => Promise.reject(new Error('ECONNRESET')))))
			.rejects.toThrow('@fabrika/app: expected npm dist-tag latest at 0.0.26 or newer, received (lookup failed: ECONNRESET)')
	})

	test('gives up at the ten-minute deadline with one line per package, as before', async () => {
		const time = clock()

		await expect(
			awaitRegistryTag(
				['@fabrika/app', '@fabrika/cli'],
				'latest',
				'0.0.26',
				time.deps(async (name) => name === '@fabrika/cli' ? '0.0.25' : undefined),
			),
		).rejects.toThrow(
			'@fabrika/app: expected npm dist-tag latest at 0.0.26 or newer, received (missing)\n@fabrika/cli: expected npm dist-tag latest at 0.0.26 or newer, received 0.0.25',
		)

		expect(time.slept.slice(0, 5)).toEqual([...REGISTRY_BACKOFF_MS, 30_000])
		expect(time.slept.reduce((total, ms) => total + ms, 0)).toBeLessThanOrEqual(REGISTRY_DEADLINE_MS)
		expect(time.slept.reduce((total, ms) => total + ms, 0)).toBeGreaterThan(REGISTRY_DEADLINE_MS - 30_000)
	})
})

describe('release channels', () => {
	test('a release publishes under latest, a named channel under its own dist-tag, every other prerelease under next', () => {
		expect(releaseDistTag('0.9.0')).toBe('latest')
		expect(releaseDistTag('0.9.0+build.1')).toBe('latest')
		expect(releaseDistTag('0.9.0-cloudflare.1')).toBe('cloudflare')
		expect(releaseDistTag('0.9.0-cloudflare')).toBe('cloudflare')
		expect(releaseDistTag('0.9.0-alpha.1')).toBe('alpha')
		expect(releaseDistTag('0.9.0-alpha1.2')).toBe('next')
		expect(releaseDistTag('0.9.0-cloudflare-x.1')).toBe('next')
		expect(releaseDistTag('0.9.0-dev.4')).toBe('next')
		expect(releaseDistTag('0.9.0-beta.1')).toBe('next')
		expect(releaseDistTag('0.9.0-rc.cloudflare.1')).toBe('next')
		expect(releaseDistTag('0.0.0-ci.0')).toBe('next')
		expect(() => releaseDistTag('v0.9.0')).toThrow('invalid SemVer')
	})

	test("publish names the dist-tag of a prerelease and leaves a release on npm's default", () => {
		expect(publishCommand('a.tgz', '0.9.0', false)).toEqual(['npm', 'publish', 'a.tgz', '--access', 'public', '--ignore-scripts', '--provenance'])
		expect(publishCommand('a.tgz', '0.9.0-cloudflare.1', true)).toEqual([
			'npm',
			'publish',
			'a.tgz',
			'--access',
			'public',
			'--ignore-scripts',
			'--tag',
			'cloudflare',
			'--dry-run',
		])
		expect(publishCommand('a.tgz', '0.9.0-dev.4', false)).toEqual([
			'npm',
			'publish',
			'a.tgz',
			'--access',
			'public',
			'--ignore-scripts',
			'--tag',
			'next',
			'--provenance',
		])
	})

	test('the example mirror follows latest only: release.yml skips it for every prerelease, a channel included', async () => {
		const workflow = await readFile(join(import.meta.dir, '..', '..', '.github', 'workflows', 'release.yml'), 'utf8')
		const mirror = workflow.slice(workflow.indexOf('\n  example-mirror:'))
		expect(mirror).toContain("if: ${{ !contains(github.ref_name, '-') }}")
	})
})

describe('command line', () => {
	test('takes a checkout path for example-pin', async () => {
		const options = await parseOptions(['example-pin', './checkout', '--tag=v1.2.3'])

		expect(options.positional).toEqual(['./checkout'])
		expect(options.version).toBe('1.2.3')
	})

	test('refuses a stray word on a command that publishes, so a typo cannot become a release', async () => {
		await expect(parseOptions(['publish', 'oops', '--tag=v1.2.3'])).rejects.toThrow('Unknown option: oops')
		await expect(parseOptions(['registry-smoke', 'oops', '--tag=v1.2.3'])).rejects.toThrow('Unknown option: oops')
		await expect(parseOptions(['example-pin', '--nope', '--tag=v1.2.3'])).rejects.toThrow('Unknown option: --nope')
	})

	test('takes --local for pack only, and with no tag, since a local pack derives its version', async () => {
		await expect(parseOptions(['publish', '--local', '--tag=v1.2.3'])).rejects.toThrow('Unknown option: --local')
		await expect(parseOptions(['smoke', '--local', '--tag=v1.2.3'])).rejects.toThrow('Unknown option: --local')
		await expect(parseOptions(['pack', '--local', '--tag=v1.2.3'])).rejects.toThrow('pack --local derives its version and takes no --tag')
	})

	test('takes the version a bump sets only from --tag, never from the environment or the checked-out tag', async () => {
		await expect(parseOptions(['bump'])).rejects.toThrow('bump needs the next release: --tag=v1.2.3')
		expect((await parseOptions(['bump', '--tag=v0.4.3'])).version).toBe('0.4.3')
	})
})

describe('the live gate (ADR-0105)', () => {
	const tree = (files: Readonly<Record<string, string>>): SourceReader => async (path) => files[path] ?? null
	const holding = (markers: typeof LIVE_CLASS_MARKERS): SourceReader =>
		tree(Object.fromEntries(markers.map(({ path }) => [path, markers.filter((marker) => marker.path === path).map(({ text }) => text).join('\n')])))
	const gate = LIVE_SINCE
	const assert = (version: string, source: SourceReader, gateSource: SourceReader | null = null) =>
		assertLiveGate({ tag: `v${version}`, version, gate, source, gateSource })

	test("this checkout's framework source exports the hub's class from both entries", async () => {
		const root = join(import.meta.dir, '..', '..')
		const checkout: SourceReader = async (path) => {
			const file = Bun.file(join(root, path))
			return (await file.exists()) ? await file.text() : null
		}
		await expect(assert(gate, checkout)).resolves.toBeUndefined()
	})

	test('a release at or above the gate without one of them is refused; one below needs none', async () => {
		for (const dropped of LIVE_CLASS_MARKERS) {
			const partial = holding(LIVE_CLASS_MARKERS.filter((marker) => marker !== dropped))
			await expect(assert(gate, partial)).rejects.toThrow(`${dropped.path}: ${dropped.text}`)
		}
		await expect(assert('1.0.0', holding(LIVE_CLASS_MARKERS))).resolves.toBeUndefined()
		await expect(assert('0.9.0-dev.115', holding([]))).resolves.toBeUndefined()
	})

	test('a gate that names a release already tagged without them is refused', async () => {
		await expect(assert('0.9.0-dev.115', holding(LIVE_CLASS_MARKERS), holding([]))).rejects.toThrow(
			`the live gate ${gate} names a release already tagged without the live connections' class`,
		)
	})
})

describe('the services gate (ADR-0097)', () => {
	const tree = (files: Readonly<Record<string, string>>): SourceReader => async (path) => files[path] ?? null
	const withClasses = tree(Object.fromEntries(SERVICE_CLASS_MARKERS.map((marker) => [marker.path, `// …\n${marker.text}\n`])))
	const withoutClasses = tree({ 'packages/app/src/cloudflare/names.ts': "export const CLOUDFLARE_FILES_BINDING = 'FABRIKA_FILES'\n" })
	const gate = SERVICES_SINCE
	const assert = (version: string, source: SourceReader, gateSource: SourceReader | null = null) =>
		assertServicesGate({ tag: `v${version}`, version, gate, source, gateSource })

	test("this checkout's framework source exports the service's classes", async () => {
		const root = join(import.meta.dir, '..', '..')
		const checkout: SourceReader = async (path) => {
			const file = Bun.file(join(root, path))
			return (await file.exists()) ? await file.text() : null
		}
		await expect(assert(gate, checkout)).resolves.toBeUndefined()
	})

	test('a release at or above the gate without the classes is refused; one below needs none', async () => {
		for (const version of [gate, '0.9.0', '1.0.0']) {
			await expect(assert(version, withoutClasses)).rejects.toThrow(
				`v${version} is at or above the services gate ${gate}, but its framework source lacks the private service's classes`,
			)
			await expect(assert(version, withClasses)).resolves.toBeUndefined()
		}
		await expect(assert('0.9.0-dev.90', withoutClasses)).resolves.toBeUndefined()
	})

	test('a gate that names a release already tagged without the classes is refused', async () => {
		await expect(assert('0.9.0-dev.90', withClasses, withoutClasses)).rejects.toThrow(
			`the services gate ${gate} names a release already tagged without the private service's classes`,
		)
		await expect(assert('0.9.0-dev.90', withClasses, withClasses)).resolves.toBeUndefined()
	})
})

describe('the object jurisdiction gate (ADR-0113)', () => {
	const gate = OBJECT_JURISDICTION_SINCE
	const assert = (version: string, source: SourceReader, gateSource: SourceReader | null = null) =>
		assertObjectJurisdictionGate({ tag: `v${version}`, version, gate, source, gateSource })
	const holding = (markers: typeof OBJECT_JURISDICTION_MARKERS): SourceReader => async (path) =>
		markers.filter((marker) => marker.path === path).map(({ text }) => text).join('\n') || null

	test("this checkout's framework keeps its objects in the jurisdiction, and a release at the gate without it is refused", async () => {
		const root = join(import.meta.dir, '..', '..')
		await expect(assert(gate, (path) => Bun.file(join(root, path)).text())).resolves.toBeUndefined()
		for (const missing of OBJECT_JURISDICTION_MARKERS) {
			const without: SourceReader = async (path) => (await Bun.file(join(root, path)).text()).replaceAll(missing.text, '')
			await expect(assert(gate, without)).rejects.toThrow(`is at or above the object jurisdiction gate ${gate}`)
			await expect(assert('0.9.0-dev.112', without)).resolves.toBeUndefined()
		}
	})

	test('a later release needs all of it, and the tag of the gate what it held then', async () => {
		const now = holding(OBJECT_JURISDICTION_MARKERS)
		await expect(assert('0.9.0-dev.116', now, holding(OBJECT_JURISDICTION_GATE_MARKERS))).resolves.toBeUndefined()
		await expect(assert('0.9.0-dev.116', holding(OBJECT_JURISDICTION_GATE_MARKERS), holding(OBJECT_JURISDICTION_GATE_MARKERS))).rejects.toThrow(
			`is at or above the object jurisdiction gate ${gate}`,
		)
		for (const missing of OBJECT_JURISDICTION_GATE_MARKERS) {
			await expect(assert('0.9.0-dev.116', now, holding(OBJECT_JURISDICTION_GATE_MARKERS.filter((marker) => marker !== missing)))).rejects.toThrow(
				`the object jurisdiction gate ${gate} names a release already tagged without the objects of a jurisdiction`,
			)
		}
	})
})

describe('the Postgres gate (ADR-0065 §10)', () => {
	const tree = (files: Readonly<Record<string, string>>): SourceReader => async (path) => files[path] ?? null
	const withRuntime = tree(Object.fromEntries(POSTGRES_RUNTIME_MARKERS.map((marker) => [marker.path, `// …\n${marker.text}\n`])))
	const withoutRuntime = tree({ 'packages/app/package.json': '{ "name": "@fabrika/app" }\n' })
	const gate = POSTGRES_DATABASE_SINCE
	const assert = (version: string, source: SourceReader, gateSource: SourceReader | null = null) =>
		assertPostgresGate({ tag: `v${version}`, version, gate, source, gateSource })

	test('passes the validation of the release this checkout ships next: the gate, until the source version is past it', async () => {
		const root = join(import.meta.dir, '..', '..')
		const checkout: SourceReader = async (path) => {
			const file = Bun.file(join(root, path))
			return (await file.exists()) ? await file.text() : null
		}
		const version = z.object({ version: z.string() }).parse(JSON.parse(await readFile(join(root, 'packages', 'app', 'package.json'), 'utf8'))).version
		// Until the bump the source carries the version of the last release, which this source is not (`release:bump` moves it).
		await expect(Bun.semver.order(version, gate) < 0 ? assert(gate, checkout) : assert(version, checkout, checkout)).resolves.toBeUndefined()
	})

	test('a release at or above the gate without the runtime is refused; one below needs none', async () => {
		for (const version of [gate, '0.9.0', '1.0.0']) {
			const gateSource = version === gate ? null : withRuntime
			await expect(assert(version, withoutRuntime, gateSource)).rejects.toThrow(
				`v${version} is at or above the Postgres gate ${gate}, but its framework source lacks the Postgres runtime on Cloudflare`,
			)
			await expect(assert(version, withRuntime, gateSource)).resolves.toBeUndefined()
		}
		await expect(assert('0.9.0-dev.111', withoutRuntime)).resolves.toBeUndefined()
	})

	test('a source that drops one marker lacks the runtime', async () => {
		for (const dropped of POSTGRES_RUNTIME_MARKERS) {
			const partial = tree(
				Object.fromEntries(POSTGRES_RUNTIME_MARKERS.filter((marker) => marker !== dropped).map((marker) => [marker.path, marker.text])),
			)
			await expect(assert(gate, partial)).rejects.toThrow(`${dropped.path}: ${dropped.text}`)
		}
	})

	test('a gate that names a release already tagged without the runtime is refused, so a version check cannot let it through', async () => {
		await expect(assert('0.9.0-dev.111', withoutRuntime, withoutRuntime)).rejects.toThrow(
			`the Postgres gate ${gate} names a release already tagged without the Postgres runtime on Cloudflare`,
		)
		await expect(assert('0.9.0-dev.111', withoutRuntime, withRuntime)).resolves.toBeUndefined()
	})

	test('a release below the gate that already holds the runtime, or a part of it, is refused', async () => {
		for (const version of ['0.9.0-dev.111', '0.9.0-dev.112']) {
			for (const markers of [POSTGRES_RUNTIME_MARKERS, POSTGRES_RUNTIME_MARKERS.slice(0, 1)]) {
				const early = tree(Object.fromEntries(markers.map((marker) => [marker.path, marker.text])))
				await expect(assert(version, early)).rejects.toThrow(
					`v${version} is below the Postgres gate ${gate}, but its framework source already holds the Postgres runtime on Cloudflare`,
				)
			}
		}
	})

	test('a release above the gate refuses an untagged gate, as the storage field gate does', async () => {
		for (const version of ['0.9.0', '1.0.0']) {
			await expect(assert(version, withRuntime, null)).rejects.toThrow(`v${version} is above the Postgres gate ${gate}, but no release is tagged at it`)
		}
		await expect(assert(gate, withRuntime, null)).resolves.toBeUndefined()
	})
})

describe('the storage field gate, one release below the Postgres gate (ADR-0065 §10)', () => {
	type Marker = (typeof STORAGE_FIELD_MARKERS)[number]
	// A source tree that holds exactly `markers`; two markers share a text in different files.
	const tree = (markers: readonly Marker[]): SourceReader => async (path) => {
		const lines = markers.filter((marker) => marker.path === path).map((marker) => marker.text)
		return lines.length === 0 ? null : `// …\n${lines.join('\n')}\n`
	}
	const withField = tree(STORAGE_FIELD_MARKERS)
	const withoutField = tree([])
	const assert = (
		version: string,
		source: SourceReader,
		gateSource: SourceReader | null = null,
		gate = STORAGE_FIELD_SINCE,
		postgresGate = POSTGRES_DATABASE_SINCE,
	) => assertStorageFieldGate({ tag: `v${version}`, version, gate, postgresGate, source, gateSource })

	test('the constants put the storage field strictly below the Postgres gate', () => {
		expect(Bun.semver.order(STORAGE_FIELD_SINCE, POSTGRES_DATABASE_SINCE)).toBe(-1)
	})

	test("this checkout's source reads the storage field", async () => {
		const root = join(import.meta.dir, '..', '..')
		const checkout: SourceReader = async (path) => {
			const file = Bun.file(join(root, path))
			return (await file.exists()) ? await file.text() : null
		}
		await expect(assert(STORAGE_FIELD_SINCE, checkout)).resolves.toBeUndefined()
	})

	test("the Postgres release whose predecessor, the storage field gate's tag, lacks the field is refused", async () => {
		await expect(assert(POSTGRES_DATABASE_SINCE, withField, withoutField)).rejects.toThrow(
			`the storage field gate ${STORAGE_FIELD_SINCE} names a release already tagged without the reading of the storage field`,
		)
		await expect(assert(POSTGRES_DATABASE_SINCE, withField, withField)).resolves.toBeUndefined()
	})

	test('a release above the gate refuses an untagged gate, whose rollback target would be an older release', async () => {
		await expect(assert(POSTGRES_DATABASE_SINCE, withField, null)).rejects.toThrow(
			`v${POSTGRES_DATABASE_SINCE} is above the storage field gate ${STORAGE_FIELD_SINCE}, but no release is tagged at it`,
		)
		await expect(assert(STORAGE_FIELD_SINCE, withField, null)).resolves.toBeUndefined()
	})

	test('a gate at or above the Postgres gate is refused, whatever the sources hold', async () => {
		for (const gate of [POSTGRES_DATABASE_SINCE, '0.9.0', '1.0.0']) {
			await expect(assert(POSTGRES_DATABASE_SINCE, withField, withField, gate)).rejects.toThrow(
				`the storage field gate ${gate} is not below the Postgres gate ${POSTGRES_DATABASE_SINCE}`,
			)
		}
	})

	test('a release at or above the gate without one marker is refused; one below needs none', async () => {
		for (const dropped of STORAGE_FIELD_MARKERS) {
			const partial = tree(STORAGE_FIELD_MARKERS.filter((marker) => marker !== dropped))
			await expect(assert(STORAGE_FIELD_SINCE, partial)).rejects.toThrow(`${dropped.path}: ${dropped.text}`)
		}
		await expect(assert('0.9.0-dev.110', withoutField)).resolves.toBeUndefined()
	})
})

describe('the migration bookmark gate (ADR-0069 Rollout)', () => {
	/** A source tree holding exactly `files`. */
	const tree = (files: Readonly<Record<string, string>>): SourceReader => async (path) => files[path] ?? null
	const withBoot = tree(Object.fromEntries(MIGRATING_BOOT_MARKERS.map((marker) => [marker.path, `// …\n${marker.text}\n`])))
	const withoutBoot = tree({ 'packages/app/src/cloudflare/names.ts': "export const CLOUDFLARE_FILES_BINDING = 'FABRIKA_FILES'\n" })
	const gate = '0.9.0-dev.49'
	const assert = (version: string, source: SourceReader, gateSource: SourceReader | null = null) =>
		assertMigrationBookmarkGate({ tag: `v${version}`, version, gate, source, gateSource })

	test("this checkout's framework source holds the migrating boot", async () => {
		const root = join(import.meta.dir, '..', '..')
		const checkout: SourceReader = async (path) => {
			const file = Bun.file(join(root, path))
			return (await file.exists()) ? await file.text() : null
		}
		expect(await missingMigratingBoot(checkout)).toEqual([])
	})

	test('a release at or above the gate whose source lacks the boot is refused', async () => {
		for (const version of [gate, '0.9.0-dev.50', '0.9.0', '1.0.0']) {
			await expect(assert(version, withoutBoot)).rejects.toThrow(
				`v${version} is at or above the migration bookmark gate ${gate}, but its framework source lacks the migrating boot`,
			)
			await expect(assert(version, withBoot)).resolves.toBeUndefined()
		}
	})

	test('a source that drops one marker lacks the boot', async () => {
		for (const dropped of MIGRATING_BOOT_MARKERS) {
			const partial = tree(Object.fromEntries(MIGRATING_BOOT_MARKERS.filter((marker) => marker !== dropped).map((marker) => [marker.path, marker.text])))
			expect(await missingMigratingBoot(partial)).toEqual([`${dropped.path}: ${dropped.text}`])
		}
	})

	test('a release below the gate needs no boot', async () => {
		for (const version of ['0.9.0-dev.48', '0.9.0-cloudflare.3', '0.8.12']) {
			await expect(assert(version, withoutBoot)).resolves.toBeUndefined()
		}
	})

	test('a gate that names a release already tagged without the boot is refused, from any release', async () => {
		for (const version of ['0.9.0-dev.48', '0.9.0-dev.50']) {
			await expect(assert(version, withBoot, withoutBoot)).rejects.toThrow(
				`the migration bookmark gate ${gate} names a release already tagged without the migrating boot`,
			)
			await expect(assert(version, withBoot, withBoot)).resolves.toBeUndefined()
		}
	})
})

describe('the source version', () => {
	test('a release tag must name the version the source carries, so a checkout of the tag knows its own release', () => {
		expect(() => assertTagMatchesSource('v0.4.3', '0.4.3', '0.4.3')).not.toThrow()
		expect(() => assertTagMatchesSource('v0.4.3', '0.4.3', '0.0.4')).toThrow(
			'v0.4.3 does not match the source version 0.0.4. Run `bun run release:bump --tag=v0.4.3`',
		)
	})

	test('a release tag may not sort below a publish floor of its source, which enforces that floor', () => {
		const floors = ['0.9.0-dev.13', '0.9.0-dev.14']
		expect(() => assertTagReachesFloors('v0.9.0-dev.14', '0.9.0-dev.14', floors)).not.toThrow()
		expect(() => assertTagReachesFloors('v0.9.0', '0.9.0', floors)).not.toThrow()
		expect(() => assertTagReachesFloors('v0.9.0-dev.13', '0.9.0-dev.13', floors)).toThrow(
			'v0.9.0-dev.13 sorts below the publish floor 0.9.0-dev.14 of its own source',
		)
		// A channel prerelease sorts below `dev`, so it sorts below both floors.
		expect(() => assertTagReachesFloors('v0.9.0-cloudflare.3', '0.9.0-cloudflare.3', floors)).toThrow(
			'sorts below the publish floors 0.9.0-dev.13, 0.9.0-dev.14 of its own source, which enforces them',
		)
	})

	test('a bump rewrites only the top-level version line of a manifest', () => {
		const manifest = '{\n\t"name": "@fabrika/x",\n\t"version": "0.0.4",\n\t"dependencies": {\n\t\t"version": "0.0.4"\n\t}\n}\n'
		expect(bumpedManifest(manifest, '0.4.3')).toBe(manifest.replace('\t"version": "0.0.4",', '\t"version": "0.4.3",'))
		const unversioned = '{\n\t"name": "@fabrika/private",\n\t"private": true\n}\n'
		expect(bumpedManifest(unversioned, '0.4.3')).toBe(unversioned)
	})

	test("a bump pins a builder decision's @fabrika entries exactly and leaves everything else", () => {
		const decision = 'id: x\nnpm: ["@fabrika/app@^0.0.4", "@fabrika/db@0.0.4", "zod@^3.25.76"]\nnotes: "@fabrika/app@^0.0.4"\n'
		expect(bumpedDecision(decision, '0.4.3')).toBe(
			'id: x\nnpm: ["@fabrika/app@0.4.3", "@fabrika/db@0.4.3", "zod@^3.25.76"]\nnotes: "@fabrika/app@^0.0.4"\n',
		)
	})

	test('a bump only moves forward, so it cannot re-set a version npm already has', () => {
		expect(() => assertBumpForward('0.0.4', '0.4.3')).not.toThrow()
		expect(() => assertBumpForward('0.4.3', '0.4.3')).toThrow('bump must move forward: the source is already 0.4.3')
		expect(() => assertBumpForward('0.4.3', '0.4.2')).toThrow('is not a next release')
	})

	test('a bump may switch a prerelease to another channel, which SemVer may order lower, but never moves back within one', () => {
		expect(Bun.semver.order('0.9.0-cloudflare.1', '0.9.0-dev.4')).toBe(-1)
		expect(() => assertBumpForward('0.9.0-dev.4', '0.9.0-cloudflare.1')).not.toThrow()
		expect(() => assertBumpForward('0.9.0-cloudflare.1', '0.9.0-cloudflare.2')).not.toThrow()
		expect(() => assertBumpForward('0.9.0-cloudflare.2', '0.9.0-cloudflare.2')).toThrow('bump must move forward')
		expect(() => assertBumpForward('0.9.0-cloudflare.2', '0.9.0-cloudflare.1')).toThrow('bump must move forward')
		expect(() => assertBumpForward('0.9.0-cloudflare.2', '0.9.0-alpha.1')).not.toThrow()
		expect(() => assertBumpForward('0.9.0-cloudflare.2', '0.9.1-dev.0')).not.toThrow()
		// `dev` and `beta` share `next`, so beta.1 would move `next` back.
		expect(() => assertBumpForward('0.9.0-dev.4', '0.9.0-beta.1')).toThrow('bump must move forward')
		// A switch keeps the release: no channel goes back to an older one, nor to a prerelease of a published release.
		expect(() => assertBumpForward('0.9.0-dev.4', '0.8.9-cloudflare.1')).toThrow('bump must move forward')
		expect(() => assertBumpForward('0.9.0', '0.9.0-cloudflare.1')).toThrow('bump must move forward')
		expect(() => assertBumpForward('0.9.0-cloudflare.3', '0.9.0')).not.toThrow()
	})
})

describe('a local pack', () => {
	test('of a release source is a prerelease of it, named after the commit', () => {
		expect(localVersion('0.3.3', 'abc1234')).toBe('0.3.3-local.gabc1234')
	})

	test('refuses a commit that is no object name, and a source with build metadata or a malformed identifier', () => {
		expect(() => localVersion('0.3.3', 'HEAD')).toThrow('is not a git object name')
		expect(() => localVersion('0.3.3+build.1', 'abc1234')).toThrow('is not a release or a prerelease')
		expect(() => localVersion('0.3.3-dev.01', 'abc1234')).toThrow('is not a release or a prerelease')
	})

	test('of a prerelease source keeps its identifiers and sorts between it and the next prerelease', async () => {
		const version = localVersion('0.9.0-dev.33', 'abc1234')
		expect(version).toBe('0.9.0-dev.33.local.gabc1234')
		expect(Bun.semver.order(version, '0.9.0-dev.33')).toBe(1)
		expect(Bun.semver.order(version, '0.9.0-dev.34')).toBe(-1)
		expect(Bun.semver.satisfies(version, '>=0.9.0-dev.33 <0.9.0')).toBe(true)
		expect((await parseOptions(['validate', `--tag=v${version}`])).version).toBe(version)
	})

	test('is a version the release tag parser accepts, an all-digit commit with a leading zero included', async () => {
		const version = localVersion('0.3.3', '0123456')
		expect(version).toBe('0.3.3-local.g0123456')
		expect((await parseOptions(['validate', `--tag=v${version}`])).version).toBe(version)
	})

	test('installs from vendor/: every package a direct dependency and an override', () => {
		const packages = [
			{ name: '@fabrika/app', filename: 'fabrika-app-0.3.3-local.gabc1234.tgz', dependencies: [], integrity: 'sha512-AAAA' },
			{ name: '@fabrika/db', filename: 'fabrika-db-0.3.3-local.gabc1234.tgz', dependencies: ['@fabrika/app'], integrity: 'sha512-BBBB' },
		]
		const tarballs = {
			'@fabrika/app': 'file:vendor/fabrika-app-0.3.3-local.gabc1234.tgz',
			'@fabrika/db': 'file:vendor/fabrika-db-0.3.3-local.gabc1234.tgz',
		}
		expect(localInstallBlock(packages)).toEqual({ dependencies: tarballs, overrides: tarballs })
	})

	test("leaves the skill's example pins at the published version npm has, and names the pack in SKILL.md", () => {
		const files = [
			{ path: 'SKILL.md', text: '---\nname: fabrika-app\nversion: 0.0.4\ndescription: rules\n---\n' },
			{ path: 'references/app-setup.md', text: '\t\t"@fabrika/app": "^0.0.4",\n' },
		]
		expect(stagedAppSkill(files, '0.3.3-local.gabc1234', '0.3.3')).toEqual([
			{ path: 'SKILL.md', text: '---\nname: fabrika-app\nversion: 0.3.3-local.gabc1234\ndescription: rules\n---\n' },
			{ path: 'references/app-setup.md', text: '\t\t"@fabrika/app": "0.3.3",\n' },
		])
	})
})

const ROOT = join(import.meta.dir, '..', '..')
const runPackWitness = process.env['FABRIKA_TEST_RELEASE_PACK'] === '1'
if (!runPackWitness) {
	console.warn('release.test.ts: the local pack witness skipped: set FABRIKA_TEST_RELEASE_PACK=1 to pack, install and check (needs npm and minutes)')
}

const exec = async (
	command: readonly string[],
	cwd: string,
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> => {
	const child = Bun.spawn([...command], { cwd, stdout: 'pipe', stderr: 'pipe', env: { ...process.env, NO_COLOR: '1' } })
	const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
	return { code, stdout, stderr }
}

describe.skipIf(!runPackWitness)('an application outside the repository on a local pack', () => {
	test('installs the set from the written block and passes fabrika-check --packed, and fails it without', async () => {
		const scratch = await mkdtemp(join(tmpdir(), 'fabrika-local-pack-'))
		try {
			const artifacts = join(scratch, 'artifacts')
			const packed = await exec(['bun', 'scripts/release.ts', 'pack', '--local', `--artifacts=${artifacts}`], ROOT)
			expect(packed.stderr).toBe('')
			expect(packed.code).toBe(0)
			const manifestPath = join(artifacts, 'release-manifest.json')
			const manifest = parseReleaseManifest(await readFile(manifestPath, 'utf8'), manifestPath)
			// The source's minor, not the last one npm has: the checker and the platform read the pack as that release.
			const { sourceVersion } = packageGraph(await readPackages())
			const commit = (await exec(['git', 'rev-parse', '--short', 'HEAD'], ROOT)).stdout.trim()
			expect(manifest.version).toBe(localVersion(sourceVersion, commit))
			const block = z.object({ dependencies: z.record(z.string()), overrides: z.record(z.string()) })
				.parse(JSON.parse(await readFile(join(artifacts, LOCAL_INSTALL_FILE), 'utf8')))
			expect(block).toEqual(localInstallBlock(manifest.packages))

			const application = join(scratch, 'notes')
			await mkdir(join(application, LOCAL_TARBALL_DIRECTORY), { recursive: true })
			for (const name of (await readdir(artifacts)).filter((name) => name.endsWith('.tgz'))) {
				await cp(join(artifacts, name), join(application, LOCAL_TARBALL_DIRECTORY, name))
			}
			await writeFile(join(application, 'package.json'), `${JSON.stringify({ name: 'notes', private: true, type: 'module', ...block }, null, '\t')}\n`)
			const installed = await exec(['bun', 'install', '--ignore-scripts'], application)
			expect(installed.code).toBe(0)

			const checker = join(application, 'node_modules', '.bin', 'fabrika-check')
			const accepted = await exec([checker, '--packed', manifestPath, application], application)
			expect({ code: accepted.code, stdout: accepted.stdout }).toEqual({ code: 0, stdout: '' })
			const refused = await exec([checker, application], application)
			expect(refused.code).toBe(1)
			const rules = refused.stdout.split('\n').filter((line) => line !== '').map((line) => line.split(' ')[1])
			// One refusal per @fabrika/* package in each of dependencies and bun.lock, and one for overrides; the unscoped
			// agent-canvas is not a package the platform trusts by name, so only its override is refused.
			const trusted = manifest.packages.filter((item) => item.name.startsWith('@fabrika/'))
			expect(trusted.length).toBeLessThan(manifest.packages.length)
			expect(rules).toEqual(Array.from({ length: trusted.length * 2 + 1 }, () => 'package-replacement'))

			// As app-setup.md installs it: each package the application declares keeps its field, and the overrides stay whole.
			const minimal = join(scratch, 'zerops-minimal')
			await cp(join(application, LOCAL_TARBALL_DIRECTORY), join(minimal, LOCAL_TARBALL_DIRECTORY), { recursive: true })
			const tarballsOf = (names: readonly string[]) => Object.fromEntries(Object.entries(block.dependencies).filter(([name]) => names.includes(name)))
			const dependencies = tarballsOf(['@fabrika/app', '@fabrika/db', '@fabrika/provider-zerops', '@fabrika/proxy-core'])
			const devDependencies = tarballsOf(['@fabrika/cli', '@fabrika/check', '@fabrika/platform'])
			await writeFile(
				join(minimal, 'package.json'),
				`${
					JSON.stringify({ name: 'zerops-minimal', private: true, type: 'module', dependencies, devDependencies, overrides: block.overrides }, null, '\t')
				}\n`,
			)
			expect((await exec(['bun', 'install', '--ignore-scripts'], minimal)).code).toBe(0)
			const minimalChecked = await exec([join(minimal, 'node_modules', '.bin', 'fabrika-check'), '--packed', manifestPath, minimal], minimal)
			expect({ code: minimalChecked.code, stdout: minimalChecked.stdout }).toEqual({ code: 0, stdout: '' })
			const installedNames = (await readdir(join(minimal, 'node_modules', '@fabrika'))).map((name) => `@fabrika/${name}`).sort()
			for (
				const absent of ['@fabrika/builder', '@fabrika/canvas-kernel', '@fabrika/annotations', '@fabrika/daemon-kit', '@fabrika/provider-cloudflare']
			) {
				expect(installedNames).not.toContain(absent)
			}
			console.info(`a Zerops application installs ${installedNames.length} @fabrika packages: ${installedNames.join(' ')}`)
			const builder = await exec([join(minimal, 'node_modules', '.bin', 'fabrika'), 'builder', '--help'], minimal)
			expect({ code: builder.code, stderr: builder.stderr.trim() }).toEqual({
				code: 1,
				stderr: 'fabrika: `fabrika builder` needs @fabrika/builder, which is not installed. Add it: bun add -d @fabrika/builder',
			})
		} finally {
			await rm(scratch, { recursive: true, force: true })
		}
	}, 900_000)
})

const EXAMPLE_MANIFEST = `{
	"name": "@fabrika/example-zerops-app",
	"private": true,
	"dependencies": {
		"@fabrika/app": "^0.0.4",
		"@fabrika/auth-core": "^0.0.4",
		"@sentry/browser": "10.69.0",
		"jose": "^5.9.0"
	},
	"devDependencies": {
		"@fabrika/cli": "0.0.26",
		"typescript": "^5.9.3"
	}
}
`

const LOCKFILE = `{
  "workspaces": {
    "examples/app": {
      "name": "fabrika-example-app",
      "dependencies": {
        "@fabrika/app": "^0.0.4",
        "@fabrika/proxy-core": "0.0.25",
        "jose": "^5.9.0",
      },
    },
    "packages/app": {
      "name": "@fabrika/app",
      "version": "0.0.25",
      "dependencies": {
        "@fabrika/auth": "workspace:*",
        "@fabrika/jwks": "^0.0.4",
      },
    },
  },
}
`

describe('pinning the examples in the lockfile', () => {
	test('pins the fabrika ranges of an examples workspace and nothing outside it', () => {
		const text = rewriteLockfileExamplePins(LOCKFILE, '0.0.26')

		expect(text).toContain('        "@fabrika/app": "0.0.26",')
		expect(text).toContain('        "@fabrika/proxy-core": "0.0.26",')
		expect(text).toContain('        "jose": "^5.9.0",')
		expect(text).toContain('        "@fabrika/auth": "workspace:*",')
		expect(text).toContain('        "@fabrika/jwks": "^0.0.4",')
		expect(text.split('\n')).toHaveLength(LOCKFILE.split('\n').length)
	})

	test('is a no-op the second time', () => {
		const once = rewriteLockfileExamplePins(LOCKFILE, '0.0.26')

		expect(rewriteLockfileExamplePins(once, '0.0.26')).toBe(once)
	})
})

describe('pinning an example checkout to a released version', () => {
	test("renders the example's AGENTS.md from the skill of the release, and refuses a skill of another release", () => {
		const skill = readAppAgentSkill()

		expect(exampleAgentsFile(skill, skill.version)).toBe(renderAgentsFile(skill))
		expect(() => exampleAgentsFile(skill, `${skill.version}9`)).toThrow('run example-pin from a checkout of the released tag')
	})

	test('pins every fabrika dependency exactly and leaves every other dependency alone', () => {
		const rewrite = rewriteExamplePins(EXAMPLE_MANIFEST, '0.0.26')

		expect(rewrite.changed).toBe(2)
		expect(rewrite.text).toContain('"@fabrika/app": "0.0.26",')
		expect(rewrite.text).toContain('"@fabrika/auth-core": "0.0.26",')
		expect(rewrite.text).toContain('"@sentry/browser": "10.69.0",')
		expect(rewrite.text).toContain('"jose": "^5.9.0"')
		expect(rewrite.text.split('\n')).toHaveLength(EXAMPLE_MANIFEST.split('\n').length)
	})

	test('replaces a caret range of the same version, which would resolve a later patch', () => {
		const manifest = '{\n\t"dependencies": {\n\t\t"@fabrika/app": "^0.0.26"\n\t}\n}\n'

		expect(rewriteExamplePins(manifest, '0.0.26')).toEqual({ text: manifest.replace('^0.0.26', '0.0.26'), changed: 1 })
	})

	test('is a no-op the second time, so a re-run produces no diff', () => {
		const once = rewriteExamplePins(EXAMPLE_MANIFEST, '0.0.26')

		expect(rewriteExamplePins(once.text, '0.0.26')).toEqual({ text: once.text, changed: 0 })
		expect(unifiedDiff('package.json', once.text, once.text)).toBe('')
	})

	test('leaves a workspace range alone, so pointing it at a monorepo member cannot unlink it', () => {
		const manifest = '{\n\t"dependencies": {\n\t\t"@fabrika/app": "workspace:*"\n\t}\n}\n'

		expect(rewriteExamplePins(manifest, '0.0.26')).toEqual({ text: manifest, changed: 0 })
	})

	test('refuses a checkout inside this repository, where a pin keeps bun linking the workspace', () => {
		expect(() => assertStandaloneCheckout('/repo/examples/zerops-app', '/repo')).toThrow('is inside this repository')
		expect(() => assertStandaloneCheckout('/repo/examples/zerops-app', '/repo')).toThrow('fetch from npm instead')
		expect(() => assertStandaloneCheckout('/repo', '/repo')).toThrow('is inside this repository')
	})

	test('accepts a standalone checkout, including one whose path merely starts like this repository', () => {
		expect(() => assertStandaloneCheckout('/tmp/fabrika-example-checkout', '/repo')).not.toThrow()
		expect(() => assertStandaloneCheckout('/repo-elsewhere/example', '/repo')).not.toThrow()
	})

	test('prints a unified diff of the pin lines with their surrounding context', () => {
		const rewrite = rewriteExamplePins(EXAMPLE_MANIFEST, '0.0.26')

		expect(unifiedDiff('package.json', EXAMPLE_MANIFEST, rewrite.text)).toBe(
			[
				'--- a/package.json',
				'+++ b/package.json',
				'@@ -2,8 +2,8 @@',
				'\t"name": "@fabrika/example-zerops-app",',
				'\t"private": true,',
				'\t"dependencies": {',
				'-\t\t"@fabrika/app": "^0.0.4",',
				'-\t\t"@fabrika/auth-core": "^0.0.4",',
				'+\t\t"@fabrika/app": "0.0.26",',
				'+\t\t"@fabrika/auth-core": "0.0.26",',
				'\t\t"@sentry/browser": "10.69.0",',
				'\t\t"jose": "^5.9.0"',
				'\t},',
			].map((line, index) => index < 3 || line.startsWith('-') || line.startsWith('+') ? line : ` ${line}`).join('\n'),
		)
	})

	test('refuses to diff a rewrite that added or removed a line, because the caller cannot produce one', () => {
		expect(() => unifiedDiff('package.json', 'a\nb\n', 'a\nb\nc\n')).toThrow('the pin rewrite changed the line count')
	})
})

describe('the tarball smoke loads every public main entry', () => {
	const installPackage = async (consumer: string, name: string, source: string): Promise<void> => {
		const directory = join(consumer, 'node_modules', ...name.split('/'))
		await mkdir(directory, { recursive: true })
		await writeFile(join(directory, 'package.json'), JSON.stringify({ name, type: 'module', exports: { '.': './index.ts' } }))
		await writeFile(join(directory, 'index.ts'), source)
	}

	const runSmoke = async (packageNames: readonly string[], packages: Readonly<Record<string, string>>) => {
		const consumer = await mkdtemp(join(tmpdir(), 'fabrika-entry-smoke-'))
		try {
			for (const [name, source] of Object.entries(packages)) await installPackage(consumer, name, source)
			await writeFile(join(consumer, 'smoke.ts'), entryImportSmoke(packageNames))
			const child = Bun.spawn(['bun', 'run', 'smoke.ts'], { cwd: consumer, stdout: 'pipe', stderr: 'pipe' })
			const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
			return { exitCode, stderr }
		} finally {
			await rm(consumer, { recursive: true, force: true })
		}
	}

	test('passes when every entry resolves, including a type-only one', async () => {
		const result = await runSmoke(['@fabrika/one', '@fabrika/types-only'], {
			'@fabrika/one': 'export const one = 1\n',
			'@fabrika/types-only': 'export type Only = string\n',
		})
		expect(result.exitCode).toBe(0)
	})

	test('fails and names the package whose shipped file imports an unpublished one', async () => {
		const result = await runSmoke(['@fabrika/one', '@fabrika/leaky'], {
			'@fabrika/one': 'export const one = 1\n',
			'@fabrika/leaky': "export { secret } from '@fabrika/private-only'\n",
		})
		expect(result.exitCode).not.toBe(0)
		expect(result.stderr).toContain('@fabrika/leaky: main entry does not load from its tarball')
	})
})

describe('packed files import only what a consumer can resolve', () => {
	const PUBLIC = new Set(['@fabrika/leaky', '@fabrika/declared'])

	const fixture = async (files: Readonly<Record<string, string>>) => {
		const directory = await mkdtemp(join(tmpdir(), 'fabrika-packed-imports-'))
		const manifest = {
			name: '@fabrika/leaky',
			version: '1.0.0',
			publishConfig: { access: 'public' },
			files: ['src', '!src/**/__tests__/**'],
			exports: { '.': './src/index.ts' },
			dependencies: { '@fabrika/declared': 'workspace:*', '@fabrika/private': 'workspace:*' },
		}
		await writeFile(join(directory, 'package.json'), JSON.stringify(manifest))
		for (const [path, source] of Object.entries(files)) {
			await mkdir(join(directory, path, '..'), { recursive: true })
			await writeFile(join(directory, path), source)
		}
		return { directory, item: packageInfo(JSON.stringify(manifest), directory) }
	}

	const check = async (files: Readonly<Record<string, string>>): Promise<unknown> => {
		const { directory, item } = await fixture(files)
		try {
			return await assertPackedImports(item, PUBLIC).then(() => undefined, (error: unknown) => error)
		} finally {
			await rm(directory, { recursive: true, force: true })
		}
	}

	test('accepts declared public dependencies, self-imports and imports inside the package', async () => {
		const error = await check({
			'src/index.ts': "export { a } from './nested/a'\nimport type { D } from '@fabrika/declared/sub'\nimport '@fabrika/leaky/other'\n",
			'src/nested/a.ts': "export const a = 1\nimport '../index'\n",
			'src/__tests__/excluded.test.ts': "import '@fabrika/control'\n",
			'outside.ts': "import '@fabrika/control'\n",
		})
		expect(error).toBeUndefined()
	})

	test('names the file and specifier of every leak, type-only ones included', async () => {
		const error = await check({
			'src/index.ts': "import type { Gates } from '@fabrika/control/gates'\n",
			'src/nested/a.ts': "import { b } from '../../../elsewhere/src/b'\nimport { p } from '@fabrika/private'\n",
		})
		expect(error).toBeInstanceOf(Error)
		const message = error instanceof Error ? error.message : ''
		expect(message).toContain('src/index.ts imports @fabrika/control/gates, which is not a declared dependency')
		expect(message).toContain('src/nested/a.ts imports ../../../elsewhere/src/b, which is outside the package')
		expect(message).toContain('src/nested/a.ts imports @fabrika/private, which is a private package')
	})
})

describe('the IAM package an application runs in its own local stack', () => {
	test('ships its Worker entry, its config builder and both migration sets, and no test', async () => {
		const iam = (await readPackages()).find((item) => item.name === '@fabrika/iam')
		if (iam === undefined) throw new Error('no @fabrika/iam package')
		expect(iam.publishable).toBe(true)
		const files = await packedFiles(iam)
		expect(files).toContain('fabrika.config.ts')
		expect(files).toContain('src/index.ts')
		for (const directory of ['migrations', 'migrations-postgres']) {
			const migrations = (await readdir(join(iam.directory, directory))).filter((name) => name.endsWith('.sql'))
			expect(migrations.length).toBeGreaterThan(0)
			expect(migrations.filter((name) => !files.includes(`${directory}/${name}`))).toEqual([])
		}
		expect(files.filter((file) => file.includes('__tests__') || file.endsWith('.test.ts'))).toEqual([])
	})
})
