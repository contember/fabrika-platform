import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import ts from 'typescript-platform'
import { z } from 'zod'
import { type AppAgentSkill, readAppAgentSkill, renderAgentsFile } from '../packages/app/src/agent-skill'
import { PUBLISH_FLOORS } from '../packages/control/src/approval/floors'
import { OBJECT_JURISDICTION_SINCE } from '../packages/provider-cloudflare/src/jurisdiction-gate'
import { LIVE_SINCE } from '../packages/provider-cloudflare/src/live-gate'
import { MIGRATION_BOOKMARK_SINCE } from '../packages/provider-cloudflare/src/migration-bookmark-gate'
import { POSTGRES_DATABASE_SINCE, STORAGE_FIELD_SINCE } from '../packages/provider-cloudflare/src/postgres-gate'
import { SERVICES_SINCE } from '../packages/provider-cloudflare/src/service-gate'
import { checkConsumerDeclarations, declarationManifest, emitDeclarations, shipsDeclarations, tsconfigTypes } from './declarations'
import { type GitHubRepository, gitHubRepository, passedPullRequestRun, ranWholeCi } from './tested-tree'

const ROOT = resolve(import.meta.dir, '..')
type DependencyField = 'dependencies' | 'optionalDependencies' | 'peerDependencies'

const DEPENDENCY_FIELDS: readonly DependencyField[] = ['dependencies', 'optionalDependencies', 'peerDependencies']
const PACKED_DEPENDENCY_FIELDS: readonly (DependencyField | 'devDependencies')[] = [...DEPENDENCY_FIELDS, 'devDependencies']
const EXPECTED_PUBLIC_PACKAGES = [
	'@fabrika/annotations',
	'@fabrika/app',
	'@fabrika/auth',
	'@fabrika/auth-core',
	'@fabrika/aws-signing',
	'@fabrika/builder',
	'@fabrika/canvas-kernel',
	'@fabrika/check',
	'@fabrika/cli',
	'@fabrika/control-contract',
	'@fabrika/daemon-kit',
	'@fabrika/db',
	'@fabrika/email',
	'@fabrika/github-app',
	'@fabrika/iam',
	'@fabrika/iam-contract',
	'@fabrika/installation-init',
	'@fabrika/jwks',
	'@fabrika/operations-contract',
	'@fabrika/platform',
	'@fabrika/platform-node',
	'@fabrika/provider-cloudflare',
	'@fabrika/provider-contract',
	'@fabrika/provider-zerops',
	'@fabrika/proxy-core',
	'@fabrika/ui',
	'agent-canvas',
]
/** Public packages published under a name they had before they moved into this repository. */
const UNSCOPED_PUBLIC_PACKAGES: ReadonlySet<string> = new Set(['agent-canvas'])
/** Public packages that ship only a command, so the consumer smoke runs it instead of importing a main entry. */
const COMMAND_ONLY_PACKAGES: ReadonlySet<string> = new Set(['agent-canvas'])
/**
 * Public packages whose main entry is a Worker module (`cloudflare:workers`), which Bun cannot load: the consumer smoke
 * loads the named runtime-neutral entry instead.
 */
const WORKER_MAIN_SMOKE_ENTRIES: ReadonlyMap<string, string> = new Map([['@fabrika/iam', '@fabrika/iam/service']])
const TAG_PATTERN =
	/^v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:(?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*))(?:\.(?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)$/

interface PackageInfo {
	readonly name: string
	readonly directory: string
	readonly manifest: Record<string, unknown>
	readonly dependencies: DependencyMaps
	readonly publishable: boolean
}

interface ReleasePackage {
	readonly name: string
	readonly filename: string
	readonly dependencies: readonly string[]
	/** The sha512 of the tarball's bytes, as npm and bun record it: what `fabrika-check --packed` compares. */
	readonly integrity: string
}

interface ReleaseManifest {
	readonly tag: string
	readonly version: string
	readonly packages: readonly ReleasePackage[]
}

interface Options {
	readonly command: string
	readonly tag: string
	readonly version: string
	/** `pack --local`: the version is derived, not tagged, and the pack also writes the block that installs it. */
	readonly local: boolean
	/** The version the skill's example pins name: the release itself, or for a local pack the last published one. */
	readonly pinnedVersion: string
	readonly artifactsDirectory: string
	readonly dryRun: boolean
	readonly positional: readonly string[]
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

const nonEmptyString = z.string().min(1)
// Zod 3 object/record outputs omit __proto__; entry tuples retain every own JSON key.
const recordEntriesSchema = z.unknown().transform((value, context) => {
	if (!isRecord(value)) {
		context.addIssue({ code: z.ZodIssueCode.invalid_type, expected: 'object', received: z.getParsedType(value) })
		return z.NEVER
	}
	return Object.entries(value)
})
const manifestFieldsSchema = recordEntriesSchema.transform((entries) => Object.fromEntries(entries))
const stringRecordSchema = recordEntriesSchema.pipe(z.array(z.tuple([z.string(), z.string()])))
	.transform((entries) => Object.fromEntries(entries))
const dependencyMapsSchema = z.object({
	dependencies: stringRecordSchema.optional(),
	optionalDependencies: stringRecordSchema.optional(),
	peerDependencies: stringRecordSchema.optional(),
})
type DependencyMaps = z.infer<typeof dependencyMapsSchema>
const packageManifestSchema = z.object({ name: nonEmptyString }).passthrough()
const packageIdentitySchema = packageManifestSchema.extend({ version: nonEmptyString })
const publicManifestSchema = packageIdentitySchema.merge(dependencyMapsSchema).passthrough()
const packedManifestSchema = publicManifestSchema.extend({ devDependencies: stringRecordSchema.optional() })
type ExportTarget = string | null | ExportTarget[] | { [key: string]: ExportTarget }
const exportTargetSchema: z.ZodType<ExportTarget, z.ZodTypeDef, unknown> = z.lazy(() =>
	z.union([
		z.string(),
		z.null(),
		z.array(exportTargetSchema),
		recordEntriesSchema.pipe(z.array(z.tuple([z.string(), exportTargetSchema]))).transform((entries) => Object.fromEntries(entries)),
	])
)
const binTargetsSchema = z.union([z.string(), stringRecordSchema]).optional()
const releaseManifestSchema = z.object({
	tag: nonEmptyString,
	version: nonEmptyString,
	packages: z.array(z.object({
		name: nonEmptyString,
		filename: nonEmptyString,
		dependencies: z.array(z.string()),
		integrity: z.string().startsWith('sha512-'),
	})),
})

const parseJson = (text: string, source: string): unknown => {
	try {
		return JSON.parse(text)
	} catch (error) {
		throw new Error(`${source}: invalid JSON`, { cause: error })
	}
}

export const parsePackageManifest = (text: string, source: string) => {
	const fields = manifestFieldsSchema.parse(parseJson(text, source), { path: [source] })
	return { ...fields, ...packageManifestSchema.parse(fields, { path: [source] }) }
}
export const parsePackedManifest = (text: string, source: string) => {
	const fields = manifestFieldsSchema.parse(parseJson(text, source), { path: [source] })
	return { ...fields, ...packedManifestSchema.parse(fields, { path: [source] }) }
}
export const parseInstalledManifest = (text: string, source: string) => {
	const fields = manifestFieldsSchema.parse(parseJson(text, source), { path: [source] })
	return { ...fields, ...packageIdentitySchema.parse(fields, { path: [source] }) }
}
export const parseReleaseManifest = (text: string, source: string): ReleaseManifest =>
	releaseManifestSchema.parse(parseJson(text, source), { path: [source] })

const dependencyMap = (item: PackageInfo, field: DependencyField): ReadonlyMap<string, string> =>
	new Map(Object.entries(item.dependencies[field] ?? {}))

export const packageInfo = (text: string, directory: string): PackageInfo => {
	const manifestPath = join(directory, 'package.json')
	const manifest = parsePackageManifest(text, manifestPath)
	const name = manifest.name
	const isPrivate = manifest['private'] === true
	const publishConfig = manifest['publishConfig']
	const publishable = isRecord(publishConfig) && publishConfig['access'] === 'public'
	if (!isPrivate && !publishable) throw new Error(`${name}: package must be private or declare publishConfig.access as public`)
	if (isPrivate && publishable) throw new Error(`${name}: private package must not declare public publishing`)
	if (!publishable) return { name, directory, manifest, dependencies: {}, publishable }
	const validated = publicManifestSchema.parse(manifest, { path: [manifestPath] })
	return { name, directory, manifest: { ...manifest, ...validated }, dependencies: validated, publishable }
}

export const readPackages = async (): Promise<readonly PackageInfo[]> => {
	const entries = await readdir(join(ROOT, 'packages'), { withFileTypes: true })
	const packages: PackageInfo[] = []
	for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
		if (!entry.isDirectory()) continue
		const directory = join(ROOT, 'packages', entry.name)
		const manifestPath = join(directory, 'package.json')
		if (!(await Bun.file(manifestPath).exists())) continue
		packages.push(packageInfo(await readFile(manifestPath, 'utf8'), directory))
	}
	return packages
}

export const packageGraph = (
	packages: readonly PackageInfo[],
): { readonly publicPackages: readonly PackageInfo[]; readonly order: readonly PackageInfo[]; readonly sourceVersion: string } => {
	const byName = new Map(packages.map((item) => [item.name, item]))
	if (byName.size !== packages.length) throw new Error('Package names must be unique')
	const publicPackages = packages.filter((item) => item.publishable)
	const publicNames = publicPackages.map((item) => item.name).sort()
	if (JSON.stringify(publicNames) !== JSON.stringify(EXPECTED_PUBLIC_PACKAGES)) {
		throw new Error(`Public package inventory changed; update EXPECTED_PUBLIC_PACKAGES deliberately:\n${publicNames.join('\n')}`)
	}
	const sourceVersions = new Set<string>()
	for (const item of publicPackages) {
		if (!item.name.startsWith('@fabrika/') && !UNSCOPED_PUBLIC_PACKAGES.has(item.name)) {
			throw new Error(`${item.name}: public package must use the @fabrika scope`)
		}
		const sourceVersion = item.manifest['version']
		if (typeof sourceVersion !== 'string') throw new Error(`${item.name}: version must be a non-empty string`)
		if (!TAG_PATTERN.test(`v${sourceVersion}`)) throw new Error(`${item.name}: version must be valid semver`)
		sourceVersions.add(sourceVersion)
		for (const field of DEPENDENCY_FIELDS) {
			for (const [dependency, range] of dependencyMap(item, field)) {
				if (!range.startsWith('workspace:')) continue
				const target = byName.get(dependency)
				if (target === undefined) throw new Error(`${item.name}: ${field}.${dependency} refers to a missing workspace package`)
				if (!target.publishable) {
					throw new Error(`${item.name}: public ${field} must not depend on private package ${dependency}`)
				}
			}
		}
		for (const field of DEPENDENCY_FIELDS) {
			for (const [dependency, range] of dependencyMap(item, field)) {
				if (byName.has(dependency) && !range.startsWith('workspace:')) {
					throw new Error(`${item.name}: local ${field}.${dependency} must use the workspace protocol`)
				}
			}
		}
	}
	const [sourceVersion] = sourceVersions
	if (sourceVersion === undefined || sourceVersions.size !== 1) {
		throw new Error(`Public package source versions must match: ${[...sourceVersions].sort().join(', ')}`)
	}

	const publicByName = new Map(publicPackages.map((item) => [item.name, item]))
	const visiting = new Set<string>()
	const visited = new Set<string>()
	const order: PackageInfo[] = []
	const visit = (item: PackageInfo, path: readonly string[]): void => {
		if (visited.has(item.name)) return
		if (visiting.has(item.name)) throw new Error(`Public package dependency cycle: ${[...path, item.name].join(' -> ')}`)
		visiting.add(item.name)
		for (const field of DEPENDENCY_FIELDS) {
			for (const dependency of dependencyMap(item, field).keys()) {
				const target = publicByName.get(dependency)
				if (target !== undefined) visit(target, [...path, item.name])
			}
		}
		visiting.delete(item.name)
		visited.add(item.name)
		order.push(item)
	}
	for (const item of publicPackages) visit(item, [])
	return { publicPackages, order, sourceVersion }
}

/**
 * A release publishes the version its source carries. An installation runs the git checkout of its tag, not the
 * tarballs, so a version read off `package.json` at runtime (the checker a Zerops build fetches) is only right when the
 * tag names the same one. `bump` sets it before the tag is pushed.
 */
export const assertTagMatchesSource = (tag: string, version: string, sourceVersion: string): void => {
	if (version === sourceVersion) return
	throw new Error(
		`${tag} does not match the source version ${sourceVersion}. Run \`bun run release:bump --tag=${tag}\`, commit and push the result, and tag that commit with \`bun run release:tag\`.`,
	)
}

/** The publish floors of this checkout: the first release whose source enforces what Control publishes from it. */
const PUBLISH_FLOOR_VERSIONS: readonly string[] = PUBLISH_FLOORS.map((floor) => floor.text)

/**
 * A release ships the enforcement its source carries, so its tag may not sort below a publish floor of that source:
 * the floor would leave the release out, and the floor test would then pass a floor no release names. A channel
 * prerelease that SemVer orders below a floor (`0.9.0-cloudflare.1` below `0.9.0-dev.13`) is refused too.
 */
export const assertTagReachesFloors = (tag: string, version: string, floors: readonly string[]): void => {
	const above = floors.filter((floor) => compareVersions(version, floor, 'publish floor') < 0)
	if (above.length === 0) return
	const [noun, them] = above.length === 1 ? ['floor', 'it'] : ['floors', 'them']
	throw new Error(
		`${tag} sorts below the publish ${noun} ${
			above.join(', ')
		} of its own source, which enforces ${them}. Tag the release at or above ${them}, or, for a channel, decide backlog 240 first.`,
	)
}

/**
 * A hotfix is its base release plus some commits, so it enforces no publish floor its base is below. A tag that reaches
 * such a floor would make Control publish the floor's fields for an application pinned to a release that ignores them,
 * which widens access (ADR-0073 §5). The floors are this checkout's, since the base's source predates them.
 */
export const assertHotfixBelowFloors = (from: string, tag: string, floors: readonly string[]): void => {
	const crossed = floors.filter((floor) => compareVersions(from, floor, 'hotfix') < 0 && compareVersions(tag, floor, 'hotfix') >= 0)
	const [floor] = crossed
	if (floor === undefined) return
	throw new Error(
		`v${tag} reaches the publish floor ${floor}, and v${from} is below it: the hotfix would not enforce what Control publishes from ${floor}. Take a version below ${floor}, or move the floor past the hotfix first.`,
	)
}

/**
 * What the framework source holds when it ships the migrating boot (ADR-0069 §3): the version metadata binding the
 * record names, the boot that records a bookmark before it migrates, the ops answer of a failed migration, and the
 * migration of every pending file in one transaction.
 */
export const MIGRATING_BOOT_MARKERS: readonly { readonly path: string; readonly text: string }[] = [
	{ path: 'packages/app/src/cloudflare/names.ts', text: "CLOUDFLARE_VERSION_BINDING = 'FABRIKA_VERSION'" },
	{ path: 'packages/app/src/cloudflare/migration-record.ts', text: 'export async function migratingBoot(' },
	{ path: 'packages/app/src/cloudflare/application.ts', text: 'await migratingBoot(' },
	{ path: 'packages/app/src/cloudflare/ops.ts', text: 'OPS_MIGRATION_FAILED_STATUS)' },
	{ path: 'packages/db/src/sqlite-migrate.ts', text: "exec('PRAGMA foreign_key_check')" },
]

/**
 * What the framework source holds when it ships the private service's classes (ADR-0097): the class name the deploy's
 * `v0002` creates, the module that defines both classes, and the generated entry that exports them.
 */
export const SERVICE_CLASS_MARKERS: readonly { readonly path: string; readonly text: string }[] = [
	{ path: 'packages/app/src/cloudflare/names.ts', text: "CLOUDFLARE_SERVICE_CLASS = 'FabrikaService'" },
	{ path: 'packages/app/src/cloudflare/service.ts', text: 'export function serviceClasses(' },
	{ path: 'packages/app/src/build.ts', text: 'export const { FabrikaService, FabrikaServiceEgress } = serviceClasses(approvedContract)' },
]

/** What the framework source holds when it ships the hub of the live connections on Cloudflare (ADR-0105), in both entries. */
export const LIVE_CLASS_MARKERS: readonly { readonly path: string; readonly text: string }[] = [
	{ path: 'packages/app/src/cloudflare/names.ts', text: "CLOUDFLARE_LIVE_CLASS = 'FabrikaLiveObject'" },
	{ path: 'packages/app/src/cloudflare/live.ts', text: 'export class FabrikaLiveObject' },
	{ path: 'packages/app/src/build.ts', text: "export { FabrikaLiveObject } from '@fabrika/app/cloudflare'" },
	{ path: 'packages/app/src/build.ts', text: "export { FabrikaLiveObject } from '@fabrika/app/cloudflare-postgres'" },
]

/** What the framework source holds when it keeps its Durable Objects in the jurisdiction the platform names (ADR-0113). */
export const OBJECT_JURISDICTION_MARKERS: readonly { readonly path: string; readonly text: string }[] = [
	{ path: 'packages/app/src/cloudflare/bound-object.ts', text: 'inJurisdiction(env, namespace, binding)' },
	{ path: 'packages/app/src/cloudflare/service.ts', text: 'inJurisdiction(' },
	{ path: 'packages/app/src/cloudflare/application.ts', text: 'assertObjectJurisdiction(' },
	{ path: 'packages/app/src/cloudflare/live.ts', text: 'assertObjectJurisdiction(' },
]

/** The same in the source of v0.9.0-dev.114, the gate's own release: the call moved since, and the hub came after it. */
export const OBJECT_JURISDICTION_GATE_MARKERS: typeof OBJECT_JURISDICTION_MARKERS = [
	{ path: 'packages/app/src/cloudflare/worker.ts', text: 'inJurisdiction(env, binding, CLOUDFLARE_APPLICATION_BINDING)' },
	{ path: 'packages/app/src/cloudflare/service.ts', text: 'inJurisdiction(' },
	{ path: 'packages/app/src/cloudflare/application.ts', text: 'assertObjectJurisdiction(' },
]

/**
 * What the framework source holds when it ships the Postgres runtime on Cloudflare (ADR-0065 §10): the published
 * `@fabrika/app/cloudflare-postgres` entry and the job object it exports. From the gate the deploy binds `FABRIKA_DATABASE` instead of running on the object's
 * SQLite, so a release without these would deploy a Worker that ignores its database.
 */
export const POSTGRES_RUNTIME_MARKERS: readonly { readonly path: string; readonly text: string }[] = [
	{ path: 'packages/app/package.json', text: '"./cloudflare-postgres"' },
	{ path: 'packages/app/src/cloudflare-postgres.ts', text: 'export class FabrikaJobObject' },
]

/**
 * What the platform source holds when it reads the storage field (ADR-0065 §10), the first release of the Postgres road:
 * Control's access snapshot and the Cloudflare runner job parse `storage: 'postgres'` and the provisioning secret's name,
 * and Control refuses a candidate whose storage differs from the publication. A platform rolled back from the Postgres
 * gate needs all three to keep the snapshots the gate's release wrote and to deploy nothing onto SQLite.
 */
export const STORAGE_FIELD_MARKERS: readonly { readonly path: string; readonly text: string }[] = [
	{ path: 'packages/control/src/approval/snapshot.ts', text: "storage: z.literal('postgres').optional()" },
	{ path: 'packages/control/src/approval/snapshot.ts', text: 'provisioningSecret: z.string().regex(' },
	{ path: 'packages/control/src/approval/publish.ts', text: 'assertStorageKept(candidate, published' },
	{ path: 'packages/provider-cloudflare/src/runner-protocol.ts', text: "storage: z.literal('postgres').optional()" },
	{ path: 'packages/provider-cloudflare/src/runner-protocol.ts', text: 'provisioningSecret: z.string().regex(' },
]

/** Reads a file of one source tree by its repository path; null when the tree has no such file. */
export type SourceReader = (path: string) => Promise<string | null>

/** The markers a source tree lacks, as `<path>: <text>`. */
const missingMarkers = async (
	markers: readonly { readonly path: string; readonly text: string }[],
	read: SourceReader,
): Promise<readonly string[]> => {
	const missing: string[] = []
	for (const marker of markers) {
		const text = await read(marker.path)
		if (text === null || !text.includes(marker.text)) missing.push(`${marker.path}: ${marker.text}`)
	}
	return missing
}

/** The markers of the migrating boot a source tree lacks, as `<path>: <text>`. */
export const missingMigratingBoot = (read: SourceReader): Promise<readonly string[]> => missingMarkers(MIGRATING_BOOT_MARKERS, read)

/** A framework release gate the platform deploys by, and what a release at or above it must ship. */
interface ReleaseGate {
	readonly name: string
	readonly constant: string
	readonly what: string
	readonly markers: readonly { readonly path: string; readonly text: string }[]
	/** What the gate's own tag holds of it, where the code moved or grew since that release; `markers` by default. */
	readonly gateMarkers?: readonly { readonly path: string; readonly text: string }[]
}

/** The input of a gate check. `gateSource` reads the gate's tag, or is null when no such tag exists or it is the release being validated. */
interface GateInput {
	readonly tag: string
	readonly version: string
	readonly gate: string
	readonly source: SourceReader
	readonly gateSource: SourceReader | null
}

/** A release at or above `gate` must ship what it names, and the gate must not name a release already tagged without it. */
const assertReleaseGate = async ({ name, constant, what, markers, gateMarkers = markers }: ReleaseGate, input: GateInput): Promise<void> => {
	if (compareVersions(input.version, input.gate, name) >= 0) {
		const missing = await missingMarkers(markers, input.source)
		if (missing.length > 0) {
			throw new Error(
				`${input.tag} is at or above the ${name} ${input.gate}, but its framework source lacks ${what}:\n${
					missing.join('\n')
				}\nShip ${what}, or move ${constant} past this release.`,
			)
		}
	}
	if (input.gateSource === null) return
	const missing = await missingMarkers(gateMarkers, input.gateSource)
	if (missing.length > 0) {
		throw new Error(
			`the ${name} ${input.gate} names a release already tagged without ${what}:\n${
				missing.join('\n')
			}\nMove ${constant} to the first release that ships it.`,
		)
	}
}

/**
 * Control migrates a candidate at or above `recordsMigrationBookmark`'s gate without a read-only window, trusting its
 * object to record a bookmark first (ADR-0069 Rollout).
 */
export const assertMigrationBookmarkGate = (input: GateInput): Promise<void> =>
	assertReleaseGate({
		name: 'migration bookmark gate',
		constant: 'MIGRATION_BOOKMARK_SINCE',
		what: 'the migrating boot',
		markers: MIGRATING_BOOT_MARKERS,
	}, input)

/**
 * From `servesServices`' gate the deploy writes the `v0002` that creates `FabrikaService` into every application Worker,
 * so the release must export the class, or its Worker fails to deploy (ADR-0097).
 */
export const assertServicesGate = (input: GateInput): Promise<void> =>
	assertReleaseGate(
		{ name: 'services gate', constant: 'SERVICES_SINCE', what: "the private service's classes", markers: SERVICE_CLASS_MARKERS },
		input,
	)

/** From this gate the deploy trusts a release to open its objects in the jurisdiction, never other ones outside (ADR-0113). */
export const assertObjectJurisdictionGate = (input: GateInput): Promise<void> =>
	assertReleaseGate(
		{
			name: 'object jurisdiction gate',
			constant: 'OBJECT_JURISDICTION_SINCE',
			what: 'the objects of a jurisdiction',
			markers: OBJECT_JURISDICTION_MARKERS,
			gateMarkers: OBJECT_JURISDICTION_GATE_MARKERS,
		},
		input,
	)

/**
 * From `servesLive`' gate the deploy writes the `v0003` that creates `FabrikaLiveObject` into every application Worker,
 * so the release must export the class, or its Worker fails to deploy (ADR-0105).
 */
export const assertLiveGate = (input: GateInput): Promise<void> =>
	assertReleaseGate(
		{ name: 'live gate', constant: 'LIVE_SINCE', what: "the live connections' class", markers: LIVE_CLASS_MARKERS },
		input,
	)

/**
 * From `servesPostgresDatabase`' gate the deploy provisions a Postgres environment and binds its Hyperdrive config, and
 * Control approves Postgres only for a release at or above it, so the release must ship the runtime that reads the
 * binding (review blocker of the Hyperdrive work: a version check that let through a release without the code).
 */
export const assertPostgresGate = async (input: GateInput): Promise<void> => {
	// As the storage field gate: a release above the gate is validated after the gate's release, so its tag missing means
	// the version check would let through releases whose predecessor at the gate was never tagged with the runtime.
	if (input.gateSource === null && compareVersions(input.version, input.gate, 'Postgres gate') > 0) {
		throw new Error(
			`${input.tag} is above the Postgres gate ${input.gate}, but no release is tagged at it.\nTag the Postgres runtime first, or move POSTGRES_DATABASE_SINCE up.`,
		)
	}
	// A release below the gate that holds the runtime writes the storage field one release early: the release before it, a
	// rollback's target, may not read the field yet.
	if (compareVersions(input.version, input.gate, 'Postgres gate') < 0) {
		const missing = await missingMarkers(POSTGRES_RUNTIME_MARKERS, input.source)
		if (missing.length < POSTGRES_RUNTIME_MARKERS.length) {
			throw new Error(
				`${input.tag} is below the Postgres gate ${input.gate}, but its framework source already holds the Postgres runtime on Cloudflare.\nTag this source as v${input.gate}, or move POSTGRES_DATABASE_SINCE to the release that ships it.`,
			)
		}
	}
	await assertReleaseGate(
		{ name: 'Postgres gate', constant: 'POSTGRES_DATABASE_SINCE', what: 'the Postgres runtime on Cloudflare', markers: POSTGRES_RUNTIME_MARKERS },
		input,
	)
}

/**
 * The storage field ships one release before the Postgres gate, so a platform rolled back from the gate's release still
 * parses what it wrote and refuses to move a Postgres environment onto SQLite. `postgresGate` must sort strictly above
 * `input.gate`, and a release above the gate needs its tag (`gateSource` null there means untagged); the rest is a release
 * gate like the others: a release at or above `STORAGE_FIELD_SINCE` reads the field, and so does the gate's tag. Together they hold for every release a rollback from the gate reaches.
 */
export const assertStorageFieldGate = async (input: GateInput & { readonly postgresGate: string }): Promise<void> => {
	if (compareVersions(input.gate, input.postgresGate, 'storage field gate') >= 0) {
		throw new Error(
			`the storage field gate ${input.gate} is not below the Postgres gate ${input.postgresGate}: a platform rolled back from the Postgres release must already read the storage field.\nTag the storage field in an earlier release, and set STORAGE_FIELD_SINCE to it.`,
		)
	}
	// A release above the gate is validated after the gate's release: its tag missing means the rollback target lacks the field.
	if (input.gateSource === null && compareVersions(input.version, input.gate, 'storage field gate') > 0) {
		throw new Error(
			`${input.tag} is above the storage field gate ${input.gate}, but no release is tagged at it.\nTag the storage field first, or move STORAGE_FIELD_SINCE and POSTGRES_DATABASE_SINCE up.`,
		)
	}
	await assertReleaseGate(
		{ name: 'storage field gate', constant: 'STORAGE_FIELD_SINCE', what: 'the reading of the storage field', markers: STORAGE_FIELD_MARKERS },
		input,
	)
}

/** A file of this checkout, or null when it has none. */
const checkoutSource: SourceReader = async (path) => {
	const file = Bun.file(join(ROOT, path))
	return (await file.exists()) ? await file.text() : null
}

/** Whether `command` exits 0, its output discarded. */
const succeeds = async (command: readonly string[]): Promise<boolean> => {
	const process = Bun.spawn([...command], { cwd: ROOT, stdout: 'ignore', stderr: 'ignore', env: processEnv() })
	return (await process.exited) === 0
}

/**
 * The source of the gate's release tag on `origin`, or null when it is not tagged. A release checkout is shallow and
 * carries no other tag, so a tag missing here is fetched by name, one commit deep only into a checkout already shallow.
 */
const gateTagSource = async (gate: string): Promise<SourceReader | null> => {
	const ref = `refs/tags/v${gate}`
	const [listed] = (await run(['git', 'ls-remote', '--tags', 'origin', ref])).stdout.trim().split(/\s+/)
	if (listed === undefined || listed === '') return null
	if (!(await succeeds(['git', 'cat-file', '-e', `${listed}^{commit}`]))) {
		const shallow = (await run(['git', 'rev-parse', '--is-shallow-repository'])).stdout.trim() === 'true'
		await run(['git', 'fetch', '--no-tags', ...(shallow ? ['--depth=1'] : []), 'origin', ref])
	}
	return async (path) => {
		const process = Bun.spawn(['git', 'show', `${listed}:${path}`], { cwd: ROOT, stdout: 'pipe', stderr: 'ignore', env: processEnv() })
		const [exitCode, stdout] = await Promise.all([process.exited, new Response(process.stdout).text()])
		return exitCode === 0 ? stdout : null
	}
}

const run = async (
	command: readonly string[],
	options: { readonly cwd?: string } = {},
): Promise<{ readonly stdout: string; readonly stderr: string }> => {
	const process = Bun.spawn([...command], { cwd: options.cwd ?? ROOT, stdout: 'pipe', stderr: 'pipe', env: processEnv() })
	const [exitCode, stdout, stderr] = await Promise.all([process.exited, new Response(process.stdout).text(), new Response(process.stderr).text()])
	if (exitCode !== 0) throw new Error(`${command.join(' ')} failed (${exitCode})\n${stderr || stdout}`)
	return { stdout, stderr }
}

const processEnv = (): Record<string, string | undefined> => ({ ...process.env, NO_COLOR: '1' })

const resolveTag = async (explicit: string | undefined): Promise<{ readonly tag: string; readonly version: string }> => {
	let tag = explicit ?? process.env['RELEASE_TAG'] ?? process.env['GITHUB_REF_NAME']
	if (tag === undefined || tag === '') {
		try {
			tag = (await run(['git', 'describe', '--tags', '--exact-match', '--match', 'v*'])).stdout.trim()
		} catch {
			throw new Error('Release tag is required. Pass --tag=v1.2.3 or set RELEASE_TAG.')
		}
	}
	return parseReleaseTag(tag)
}

const parseReleaseTag = (tag: string): { readonly tag: string; readonly version: string } => {
	const match = TAG_PATTERN.exec(tag)
	if (match?.[1] === undefined) throw new Error(`Invalid release tag ${JSON.stringify(tag)}; expected v<semver>`)
	return { tag, version: match[1] }
}

const COMMANDS: readonly string[] = ['validate', 'pack', 'smoke', 'publish', 'registry-smoke', 'example-pin', 'bump']

/** The package whose published version the skill's example pins keep naming in a local pack. */
const LOCAL_BASE_PACKAGE = '@fabrika/app'

/**
 * The version of a local pack, named after the commit. It names the minor the checkout's code is, so the checker and the
 * platform see the release it belongs to. npm never has it, so nothing resolves it from the registry by accident. A
 * release source gets a prerelease of itself; a prerelease source (`0.9.0-dev.33`) keeps its identifiers and gains the
 * local ones, so the pack sorts right after its source (before `0.9.0-dev.34`). The `g` keeps an all-digit abbreviation
 * such as `0123456` from being a numeric identifier, which SemVer refuses with a leading zero.
 */
export const localVersion = (source: string, commit: string): string => {
	if (!TAG_PATTERN.test(`v${source}`) || source.includes('+')) {
		throw new Error(`the source version ${JSON.stringify(source)} is not a release or a prerelease`)
	}
	if (!/^[0-9a-f]{7,40}$/.test(commit)) throw new Error(`the commit ${JSON.stringify(commit)} is not a git object name`)
	return `${source}${source.includes('-') ? '.' : '-'}local.g${commit}`
}

/** `pack --local`'s version and the published version the skill's example pins keep naming, which npm has. */
const resolveLocalVersion = async (): Promise<{ readonly version: string; readonly published: string }> => {
	const { sourceVersion } = packageGraph(await readPackages())
	const published = await distTagVersion(LOCAL_BASE_PACKAGE, 'latest')
	if (published === undefined) throw new Error(`${LOCAL_BASE_PACKAGE} has no latest version on npm for the skill's example pins`)
	const commit = (await run(['git', 'rev-parse', '--short', 'HEAD'])).stdout.trim()
	return { version: localVersion(sourceVersion, commit), published }
}

/** The one command that takes a path. Everywhere else a bare word is a typo, and `publish oops` must not publish. */
const POSITIONAL_COMMAND = 'example-pin'

export const parseOptions = async (argv: readonly string[]): Promise<Options> => {
	const command = argv[0] ?? 'validate'
	let tagArgument: string | undefined
	let artifactsDirectory = join(ROOT, '.release')
	let dryRun = false
	let local = false
	const positional: string[] = []
	for (const argument of argv.slice(1)) {
		if (argument.startsWith('--tag=')) tagArgument = argument.slice('--tag='.length)
		else if (argument.startsWith('--artifacts=')) artifactsDirectory = resolve(ROOT, argument.slice('--artifacts='.length))
		else if (argument === '--dry-run') dryRun = true
		else if (argument === '--local' && command === 'pack') local = true
		else if (command === POSITIONAL_COMMAND && !argument.startsWith('-')) positional.push(argument)
		else throw new Error(`Unknown option: ${argument}`)
	}
	if (!COMMANDS.includes(command)) throw new Error(`Unknown release command: ${command}`)
	// A bump names the version it sets; one read off the environment or the checked-out tag would be a guess.
	if (command === 'bump' && tagArgument === undefined) throw new Error('bump needs the next release: --tag=v1.2.3')
	if (local) {
		if (tagArgument !== undefined) throw new Error('pack --local derives its version and takes no --tag')
		const { version, published } = await resolveLocalVersion()
		return { command, tag: `v${version}`, version, local, pinnedVersion: published, artifactsDirectory, dryRun, positional }
	}
	const { tag, version } = await resolveTag(tagArgument)
	return { command, tag, version, local, pinnedVersion: version, artifactsDirectory, dryRun, positional }
}

const internalDependencies = (item: PackageInfo, publicNames: ReadonlySet<string>): readonly string[] => {
	const names = new Set<string>()
	for (const field of DEPENDENCY_FIELDS) {
		for (const name of dependencyMap(item, field).keys()) if (publicNames.has(name)) names.add(name)
	}
	return [...names].sort()
}

export const stagedManifest = (item: PackageInfo, version: string, publicNames: ReadonlySet<string>): Record<string, unknown> => {
	const manifest = structuredClone(item.manifest)
	manifest['version'] = version
	delete manifest['devDependencies']
	for (const field of DEPENDENCY_FIELDS) {
		const dependencies = dependencyMap(item, field)
		if (dependencies.size === 0) continue
		manifest[field] = Object.fromEntries(
			// Exact, because the set is co-versioned: a range would let a sibling resolve a newer patch than the one installed.
			[...dependencies].map(([name, range]) => [name, publicNames.has(name) && range.startsWith('workspace:') ? version : range]),
		)
	}
	return shipsDeclarations(manifest) ? declarationManifest(manifest) : manifest
}

const SKILL_VERSION_LINE = /^(---\n[\s\S]*?\nversion: )\S+(\n[\s\S]*?\n---\n)/

/** An agent skill's `SKILL.md` as a release ships it: its frontmatter `version` is the released version. */
export const stagedSkill = (text: string, version: string): string => {
	if (!SKILL_VERSION_LINE.test(text)) throw new Error('skill/SKILL.md must carry a version in its frontmatter')
	return text.replace(SKILL_VERSION_LINE, `$1${version}$2`)
}

/** The package whose `skill/` ships the application rules, versioned with it. */
const APP_SKILL_PACKAGE = '@fabrika/app'

/**
 * The application skill of `@fabrika/app` as a release ships it: `SKILL.md` names the released version, and every
 * `@fabrika/*` pin of a reference file's examples is exactly `<pinnedVersion>`, so an application copied from it installs
 * the release whose rules it read. A local pack pins the last published version, the newest npm has.
 */
export const stagedAppSkill = (files: readonly { readonly path: string; readonly text: string }[], version: string, pinnedVersion = version) =>
	files.map(({ path, text }) => ({ path, text: path === 'SKILL.md' ? stagedSkill(text, version) : rewriteExamplePins(text, pinnedVersion).text }))

/**
 * Copies `item` into `stagingDirectory` as `pack` packs it: its files, its staged manifest and, for the app, its skill.
 * `pack` then emits the declarations the staged manifest names (`stageDeclarations`).
 */
export const stagePackage = async (
	item: PackageInfo,
	version: string,
	publicNames: ReadonlySet<string>,
	stagingDirectory: string,
	pinnedVersion = version,
): Promise<void> => {
	const includeDist = includesDist(item.manifest)
	await cp(item.directory, stagingDirectory, { recursive: true, filter: (source) => stagesPath(source, includeDist) })
	await writeFile(join(stagingDirectory, 'package.json'), `${JSON.stringify(stagedManifest(item, version, publicNames), null, '\t')}\n`)
	if (item.name !== APP_SKILL_PACKAGE) return
	await writeAppSkill(join(stagingDirectory, 'skill'), version, pinnedVersion)
}

/** Rewrites the application skill in `skillDirectory` as `stagedAppSkill` stages it. */
const writeAppSkill = async (skillDirectory: string, version: string, pinnedVersion: string): Promise<void> => {
	const references = (await readdir(join(skillDirectory, 'references'))).filter((name) => name.endsWith('.md')).map((name) => `references/${name}`)
	const files = await Promise.all(
		['SKILL.md', ...references].map(async (path) => ({ path, text: await readFile(join(skillDirectory, path), 'utf8') })),
	)
	for (const file of stagedAppSkill(files, version, pinnedVersion)) await writeFile(join(skillDirectory, file.path), file.text)
}

const tarballFilename = (name: string, version: string): string => `${name.replace(/^@/, '').replaceAll('/', '-')}-${version}.tgz`

/** Where an application keeps the tarballs of a local pack, relative to its root. */
export const LOCAL_TARBALL_DIRECTORY = 'vendor'

/** The file beside a local pack's tarballs that holds the `dependencies` and `overrides` block installing them. */
export const LOCAL_INSTALL_FILE = 'install.json'

/**
 * The `package.json` block that installs a local pack from `vendor/`: every package as a direct dependency, and as an
 * override, because each packed manifest names its `@fabrika/*` dependencies by a range only the pack satisfies.
 */
export const localInstallBlock = (packages: readonly ReleasePackage[]) => {
	const tarballs = Object.fromEntries(packages.map((item) => [item.name, `file:${LOCAL_TARBALL_DIRECTORY}/${item.filename}`]))
	return { dependencies: tarballs, overrides: tarballs }
}

const tarballIntegrity = async (path: string): Promise<string> => `sha512-${createHash('sha512').update(await readFile(path)).digest('base64')}`

const preparesRelease = (manifest: Record<string, unknown>): boolean => {
	const scripts = manifest['scripts']
	return isRecord(scripts) && typeof scripts['release:prepare'] === 'string'
}

const includesDist = (manifest: Record<string, unknown>): boolean => {
	const files = manifest['files']
	return Array.isArray(files) && files.some((file) => typeof file === 'string' && file.split('/').includes('dist'))
}

/** The staging copy's filter: what `pack` leaves out of a tarball regardless of `files`. */
const stagesPath = (path: string, includeDist: boolean): boolean => {
	const parts = path.split('/')
	return !parts.includes('node_modules') && (includeDist || !parts.includes('dist')) && !parts.includes('__tests__')
		&& !/\.(?:test|spec)\.[^.]+$/.test(path)
}

const filesSchema = z.array(z.string()).optional()
const SCRIPT_FILE = /\.[cm]?[jt]sx?$/

/** Package-relative paths a tarball would carry, read off `files` the way npm applies it. */
export const packedFiles = async (item: PackageInfo): Promise<readonly string[]> => {
	const entries = filesSchema.parse(item.manifest['files'], { path: [item.name, 'files'] }) ?? ['**']
	const toPattern = async (entry: string): Promise<string> => {
		const path = entry.replace(/^\.\//, '')
		if (/[*?[{]/.test(path)) return path
		const isDirectory = await stat(join(item.directory, path)).then((found) => found.isDirectory(), () => false)
		return isDirectory ? `${path}/**` : path
	}
	const includes = await Promise.all(entries.filter((entry) => !entry.startsWith('!')).map(toPattern))
	const excludes = (await Promise.all(entries.filter((entry) => entry.startsWith('!')).map((entry) => toPattern(entry.slice(1)))))
		.map((pattern) => new Bun.Glob(pattern))
	const includeDist = includesDist(item.manifest)
	const found = new Set<string>()
	for (const pattern of includes) {
		for await (const path of new Bun.Glob(pattern).scan({ cwd: item.directory, onlyFiles: true })) {
			if (stagesPath(path, includeDist) && !excludes.some((exclude) => exclude.match(path))) found.add(path)
		}
	}
	return [...found].sort()
}

/** The `@fabrika/*` package `specifier` names, or null for any other specifier. */
const fabrikaPackageOf = (specifier: string): string | null => specifier.startsWith('@fabrika/') ? specifier.split('/').slice(0, 2).join('/') : null

/**
 * The imports of `files` (absolute paths inside `directory`) that a consumer of `item` cannot resolve: one outside the
 * package, or of a `@fabrika/*` package that is not a declared public dependency.
 */
const importViolations = async (item: PackageInfo, publicNames: ReadonlySet<string>, directory: string, files: readonly string[]) => {
	const declared = new Set([...dependencyMap(item, 'dependencies').keys(), ...dependencyMap(item, 'peerDependencies').keys()])
	const violations: string[] = []
	for (const path of files) {
		const file = relative(directory, path)
		for (const { fileName: specifier } of ts.preProcessFile(await readFile(path, 'utf8'), true, true).importedFiles) {
			if (specifier.startsWith('.')) {
				if (relative(directory, resolve(dirname(path), specifier)).startsWith('..')) {
					violations.push(`${file} imports ${specifier}, which is outside the package`)
				}
				continue
			}
			const dependency = fabrikaPackageOf(specifier)
			if (dependency === null || dependency === item.name) continue
			if (!declared.has(dependency)) violations.push(`${file} imports ${specifier}, which is not a declared dependency`)
			else if (!publicNames.has(dependency)) violations.push(`${file} imports ${specifier}, which is a private package`)
		}
	}
	return violations
}

/**
 * Every import a public package ships — type-only ones included, because a consumer's typecheck resolves
 * them too — must name a declared public dependency or stay inside the package.
 */
export const assertPackedImports = async (item: PackageInfo, publicNames: ReadonlySet<string>): Promise<void> => {
	const files = (await packedFiles(item)).filter((file) => SCRIPT_FILE.test(file)).map((file) => join(item.directory, file))
	const violations = await importViolations(item, publicNames, item.directory, files)
	if (violations.length > 0) throw new Error(`${item.name}: packed files import what a consumer cannot resolve:\n  ${violations.join('\n  ')}`)
}

const workspaceManifestSchema = packageManifestSchema.merge(dependencyMapsSchema).extend({ devDependencies: stringRecordSchema.optional() })
	.passthrough()
const workspacesSchema = z.object({ workspaces: z.array(nonEmptyString) }).passthrough()
const WORKSPACE_SOURCE_FILE = /\.(?:[cm]?[jt]sx?|css)$/
const CSS_IMPORT = /@import\s+(?:url\(\s*)?['"]([^'"]+)['"]/g

export interface Workspace {
	readonly name: string
	/** Repository-relative, `''` for the root. */
	readonly directory: string
	/** Every name in `dependencies`, `devDependencies`, `optionalDependencies` and `peerDependencies`. */
	readonly declared: ReadonlySet<string>
}

export const parseWorkspace = (text: string, directory: string): Workspace => {
	const source = join(directory, 'package.json')
	const manifest = workspaceManifestSchema.parse(parsePackageManifest(text, source), { path: [source] })
	const declared = new Set([
		...Object.keys(manifest.dependencies ?? {}),
		...Object.keys(manifest.devDependencies ?? {}),
		...Object.keys(manifest.optionalDependencies ?? {}),
		...Object.keys(manifest.peerDependencies ?? {}),
	])
	return { name: manifest.name, directory, declared }
}

const importedSpecifiers = (path: string, text: string): readonly string[] =>
	path.endsWith('.css')
		? [...text.matchAll(CSS_IMPORT)].flatMap((match) => match[1] ?? [])
		: ts.preProcessFile(text, true, true).importedFiles.map((file) => file.fileName)

/**
 * The `@fabrika/*` imports in `files` (repository-relative) that the workspace owning the file does not declare. A file
 * belongs to the deepest workspace that contains it, or to the root; tests and scripts count, so a devDependency
 * satisfies them.
 */
export const undeclaredWorkspaceImports = (
	root: Workspace,
	workspaces: readonly Workspace[],
	files: readonly { readonly path: string; readonly text: string }[],
): readonly string[] => {
	const byDepth = [...workspaces].sort((left, right) => right.directory.length - left.directory.length)
	const violations: string[] = []
	for (const { path, text } of files) {
		const owner = byDepth.find((workspace) => path.startsWith(`${workspace.directory}/`)) ?? root
		for (const specifier of importedSpecifiers(path, text)) {
			const dependency = fabrikaPackageOf(specifier)
			if (dependency === null || dependency === owner.name || owner.declared.has(dependency)) continue
			violations.push(`${path} imports ${specifier}, which ${owner.name} does not declare`)
		}
	}
	return violations
}

/** Every workspace of the repository declares each `@fabrika/*` package its tracked sources import. */
export const assertWorkspaceImports = async (): Promise<void> => {
	const rootText = await readFile(join(ROOT, 'package.json'), 'utf8')
	const root = parseWorkspace(rootText, '')
	const patterns = workspacesSchema.parse(parsePackageManifest(rootText, 'package.json'), { path: ['package.json'] }).workspaces
	const workspaces: Workspace[] = []
	for (const pattern of patterns) {
		for await (const manifest of new Bun.Glob(`${pattern}/package.json`).scan({ cwd: ROOT, onlyFiles: true })) {
			workspaces.push(parseWorkspace(await readFile(join(ROOT, manifest), 'utf8'), dirname(manifest)))
		}
	}
	// A tracked file deleted in the working tree has nothing to import; an empty list would pass vacuously.
	const tracked = (await run(['git', 'ls-files', '-z'])).stdout.split('\0').filter((path) => WORKSPACE_SOURCE_FILE.test(path))
	const present = (await Promise.all(tracked.map(async (path) => (await Bun.file(join(ROOT, path)).exists()) ? path : null)))
		.filter((path) => path !== null)
	if (workspaces.length === 0 || present.length === 0) throw new Error('No workspace sources found to check for undeclared imports')
	const files = await Promise.all(present.map(async (path) => ({ path, text: await readFile(join(ROOT, path), 'utf8') })))
	const violations = undeclaredWorkspaceImports(root, workspaces, files)
	if (violations.length > 0) throw new Error(`Workspaces import @fabrika/* packages they do not declare:\n  ${violations.join('\n  ')}`)
}

/**
 * Emits the declarations of the TypeScript modules `item` ships into its staging copy, which its staged manifest
 * types its entries by. An inferred type may name a package the source never imports, so the declarations' own
 * imports are held to the rule of `assertPackedImports` too.
 */
export const stageDeclarations = async (item: PackageInfo, publicNames: ReadonlySet<string>, stagingDirectory: string): Promise<void> => {
	if (!shipsDeclarations(item.manifest)) return
	const sources = (await packedFiles(item)).map((file) => join(item.directory, file))
	const declarations = emitDeclarations(item.directory, sources, stagingDirectory)
	const violations = await importViolations(item, publicNames, stagingDirectory, declarations)
	if (violations.length > 0) throw new Error(`${item.name}: declarations import what a consumer cannot resolve:\n  ${violations.join('\n  ')}`)
}

export const collectExportTargets = (value: unknown, source: string, targets: Set<string>): void => {
	visitExportTargets(exportTargetSchema.parse(value, { path: [source] }), source, targets)
}

const visitExportTargets = (value: ExportTarget, source: string, targets: Set<string>): void => {
	if (value === null) return
	if (typeof value === 'string') {
		if (!value.startsWith('./') || value.includes('*') || value.endsWith('/')) {
			throw new Error(`${source}: export target must be a concrete package-relative file`)
		}
		targets.add(value)
		return
	}
	if (Array.isArray(value)) {
		if (value.length === 0) throw new Error(`${source}: export fallback array must not be empty`)
		for (const [index, target] of value.entries()) visitExportTargets(target, `${source}[${index}]`, targets)
		return
	}
	const entries = Object.entries(value)
	if (entries.length === 0) throw new Error(`${source}: export map must not be empty`)
	const subpathKeys = entries.filter(([key]) => key.startsWith('.'))
	if (subpathKeys.length !== 0 && subpathKeys.length !== entries.length) {
		throw new Error(`${source}: export map must not mix subpaths and conditions`)
	}
	for (const [key, target] of entries) {
		if (key === '' || (subpathKeys.length > 0 && key !== '.' && !key.startsWith('./'))) {
			throw new Error(`${source}: invalid export key ${JSON.stringify(key)}`)
		}
		visitExportTargets(target, `${source}.${key}`, targets)
	}
}

export const collectBinTargets = (input: unknown, source: string, targets: Set<string>): void => {
	const value = binTargetsSchema.parse(input, { path: [source] })
	if (value === undefined) return
	if (typeof value === 'string') {
		if (!value.startsWith('./') || value.endsWith('/')) throw new Error(`${source}: bin target must be a package-relative file`)
		targets.add(value)
		return
	}
	if (Object.keys(value).length === 0) throw new Error(`${source}: bin must be a non-empty string or object`)
	for (const [name, target] of Object.entries(value)) {
		if (name === '' || !target.startsWith('./') || target.endsWith('/')) {
			throw new Error(`${source}.${name}: bin target must be a package-relative file`)
		}
		targets.add(target)
	}
}

const assertSafeTarball = async (path: string, expectedName: string, expectedVersion: string): Promise<void> => {
	const { stdout } = await run(['tar', '-tzf', path])
	const entries = stdout.split('\n').filter((entry) => entry !== '')
	const files = new Set(entries)
	const forbidden = entries.find((entry) =>
		entry.includes('/__tests__/') || entry.includes('/node_modules/') || entry.includes('/.git/') || /\/(?:\.env|\.dev\.vars)(?:$|\.)/.test(entry)
		|| entry.endsWith('/.npmrc')
		|| entry.endsWith('.log')
	)
	if (forbidden !== undefined) throw new Error(`${basename(path)} contains forbidden file ${forbidden}`)
	if (!files.has('package/package.json')) throw new Error(`${basename(path)} does not contain package/package.json`)
	const packedManifestText = (await run(['tar', '-xOzf', path, 'package/package.json'])).stdout
	const packedManifest = parsePackedManifest(packedManifestText, `${basename(path)}:package.json`)
	if (packedManifest.name !== expectedName) throw new Error(`${basename(path)} contains the wrong package name`)
	if (packedManifest.version !== expectedVersion) {
		throw new Error(`${basename(path)} contains the wrong package version`)
	}
	for (const field of PACKED_DEPENDENCY_FIELDS) {
		const dependencies = packedManifest[field]
		if (dependencies === undefined) continue
		for (const [name, range] of Object.entries(dependencies)) {
			if (range.includes('workspace:')) throw new Error(`${expectedName}: packed ${field}.${name} contains unresolved workspace protocol`)
		}
	}
	const targets = new Set<string>()
	const exports = packedManifest['exports']
	if (exports === undefined) throw new Error(`${expectedName}: packed manifest must declare exports`)
	collectExportTargets(exports, `${expectedName}.exports`, targets)
	collectBinTargets(packedManifest['bin'], `${expectedName}.bin`, targets)
	for (const target of targets) {
		const entry = `package/${target.slice(2)}`
		if (!files.has(entry)) throw new Error(`${expectedName}: packed target ${target} is missing`)
	}
}

const pack = async (options: Options, order: readonly PackageInfo[]): Promise<ReleaseManifest> => {
	await mkdir(options.artifactsDirectory, { recursive: true })
	const stagingRoot = await mkdtemp(join(tmpdir(), 'fabrika-release-'))
	const publicNames = new Set(order.map((item) => item.name))
	const entries: ReleasePackage[] = []
	try {
		for (const item of order) {
			if (preparesRelease(item.manifest)) await run(['bun', 'run', 'release:prepare'], { cwd: item.directory })
			const stagingDirectory = join(stagingRoot, basename(item.directory))
			await stagePackage(item, options.version, publicNames, stagingDirectory, options.pinnedVersion)
			await stageDeclarations(item, publicNames, stagingDirectory)
			const filename = tarballFilename(item.name, options.version)
			const path = join(options.artifactsDirectory, filename)
			await rm(path, { force: true })
			await run(['npm', 'pack', stagingDirectory, '--json', '--ignore-scripts', '--pack-destination', options.artifactsDirectory])
			if (!(await Bun.file(path).exists())) throw new Error(`${item.name}: npm pack did not create ${filename}`)
			await assertSafeTarball(path, item.name, options.version)
			entries.push({ name: item.name, filename, dependencies: internalDependencies(item, publicNames), integrity: await tarballIntegrity(path) })
			console.info(`packed ${item.name}@${options.version}`)
		}
	} finally {
		await rm(stagingRoot, { recursive: true, force: true })
	}
	const manifest: ReleaseManifest = { tag: options.tag, version: options.version, packages: entries }
	await writeFile(join(options.artifactsDirectory, 'release-manifest.json'), `${JSON.stringify(manifest, null, '\t')}\n`)
	if (options.local) {
		await writeFile(join(options.artifactsDirectory, LOCAL_INSTALL_FILE), `${JSON.stringify(localInstallBlock(entries), null, '\t')}\n`)
	}
	return manifest
}

const readReleaseManifest = async (options: Options): Promise<ReleaseManifest> => {
	const path = join(options.artifactsDirectory, 'release-manifest.json')
	const { tag, version, packages } = parseReleaseManifest(await readFile(path, 'utf8'), path)
	if (tag !== options.tag || version !== options.version) throw new Error(`${path}: release does not match ${options.tag}`)
	for (const item of packages) {
		if (!(await Bun.file(join(options.artifactsDirectory, item.filename)).exists())) throw new Error(`Missing ${item.filename}`)
	}
	return { tag, version, packages }
}

/** Loads every main entry, so a shipped file that imports an unpublished package fails the smoke. */
export const entryImportSmoke = (packageNames: readonly string[]): string =>
	[
		`for (const name of ${JSON.stringify(packageNames)}) {`,
		'\tawait import(name).catch((error) => {',
		'\t\tthrow new Error(`${name}: main entry does not load from its tarball`, { cause: error })',
		'\t})',
		'}',
		'',
	].join('\n')

/** The development dependencies that supply ambient types: what an application installs beside the packages. */
const AMBIENT_TYPE_PACKAGE = /^(?:@types\/|@cloudflare\/workers-types$)/

const installedVersionSchema = z.object({ version: nonEmptyString })
const devDependenciesSchema = z.record(z.string()).optional()

/** Every ambient type package a public package develops against, at the version installed for that package. */
const ambientTypePackages = async (packages: readonly PackageInfo[]): Promise<Record<string, string>> => {
	const versions: Record<string, string> = {}
	for (const item of packages) {
		const devDependencies = devDependenciesSchema.parse(item.manifest['devDependencies'], { path: [item.name, 'devDependencies'] }) ?? {}
		for (const name of Object.keys(devDependencies).filter((name) => AMBIENT_TYPE_PACKAGE.test(name))) {
			const path = Bun.resolveSync(`${name}/package.json`, item.directory)
			const { version } = installedVersionSchema.parse(parseJson(await readFile(path, 'utf8'), path), { path: [path] })
			const chosen = versions[name]
			if (chosen !== undefined && chosen !== version) throw new Error(`${name}: public packages develop against ${chosen} and ${version}`)
			versions[name] = version
		}
	}
	return versions
}

const runConsumerSmoke = async (
	dependencies: Readonly<Record<string, string>>,
	packages: readonly PackageInfo[],
	expectedVersion: string,
	label: string,
): Promise<void> => {
	const consumer = await mkdtemp(join(tmpdir(), 'fabrika-consumer-'))
	try {
		const installs = { ...(await ambientTypePackages(packages)), ...dependencies }
		await writeFile(
			join(consumer, 'package.json'),
			`${JSON.stringify({ name: 'fabrika-release-smoke', private: true, type: 'module', dependencies: installs }, null, '\t')}\n`,
		)
		await writeFile(
			join(consumer, 'smoke.ts'),
			[
				entryImportSmoke(
					Object.keys(dependencies).filter((name) => !COMMAND_ONLY_PACKAGES.has(name)).map((name) => WORKER_MAIN_SMOKE_ENTRIES.get(name) ?? name),
				),
				"const modules = await Promise.all([import('@fabrika/annotations'), import('@fabrika/app'), import('@fabrika/builder'), import('@fabrika/canvas-kernel'), import('@fabrika/daemon-kit'), import('@fabrika/provider-cloudflare'), import('@fabrika/provider-cloudflare/installation'), import('@fabrika/provider-zerops'), import('@fabrika/provider-zerops/installation')])",
				"if (modules.some((module) => Object.keys(module).length === 0)) throw new Error('A public entry point has no exports')",
				"const builder = await import('@fabrika/builder')",
				"if (builder.resolveCatalogRoot() === null || builder.resolveSkillSource() === null) throw new Error('Builder resources are missing')",
				"const builderRoot = new URL('.', import.meta.resolve('@fabrika/builder'))",
				"if (!(await Bun.file(new URL('ui/dist/index.html', builderRoot)).exists())) throw new Error('Builder dashboard is missing')",
				"console.info('public entry points loaded')",
				'',
			].join('\n'),
		)
		await run(['npm', 'install', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: consumer })
		for (const name of Object.keys(dependencies)) {
			const installedPath = join(consumer, 'node_modules', ...name.split('/'), 'package.json')
			const installed = parseInstalledManifest(await readFile(installedPath, 'utf8'), installedPath)
			if (installed.name !== name || installed.version !== expectedVersion) {
				throw new Error(`${name}: isolated consumer installed an unexpected package identity`)
			}
		}
		await run(['bun', 'run', 'smoke.ts'], { cwd: consumer })
		await run([join(consumer, 'node_modules', '.bin', 'fabrika'), '--help'], { cwd: consumer })
		await run([join(consumer, 'node_modules', '.bin', 'fabrika'), 'builder', '--help'], { cwd: consumer })
		for (const name of COMMAND_ONLY_PACKAGES) await run([join(consumer, 'node_modules', '.bin', name), '--help'], { cwd: consumer })
		await checkConsumerDeclarations(
			consumer,
			packages.map((item) => ({ name: item.name, types: tsconfigTypes(item.directory) })),
		)
		console.info(`${label}: the declarations of every typed entry resolve in an isolated consumer`)
		console.info(`${label} passed for ${Object.keys(dependencies).length} packages in an isolated consumer`)
	} finally {
		await rm(consumer, { recursive: true, force: true })
	}
}

const smoke = async (options: Options, expectedOrder: readonly PackageInfo[]): Promise<void> => {
	const manifest = await readReleaseManifest(options)
	const expectedNames = expectedOrder.map((item) => item.name)
	if (JSON.stringify(manifest.packages.map((item) => item.name)) !== JSON.stringify(expectedNames)) {
		throw new Error('Release manifest package order does not match the validated dependency graph')
	}
	const dependencies: Record<string, string> = {}
	for (const item of manifest.packages) dependencies[item.name] = `file:${join(options.artifactsDirectory, item.filename)}`
	await runConsumerSmoke(dependencies, expectedOrder, options.version, 'tarball smoke')
}

export const parseRegistryIntegrity = (text: string, source: string): string => {
	let value: unknown
	try {
		value = JSON.parse(text)
	} catch (error) {
		throw new Error(`${source}: npm returned invalid integrity metadata`, { cause: error })
	}
	const parsed = nonEmptyString.safeParse(value)
	if (!parsed.success) throw new Error(`${source}: npm did not return dist.integrity`)
	return parsed.data
}

export const parseRegistryPackageName = (text: string, source: string): string => nonEmptyString.parse(parseJson(text, source), { path: [source] })

const published = async (name: string, version: string, path: string): Promise<boolean> => {
	const command = ['npm', 'view', `${name}@${version}`, 'dist.integrity', '--json']
	const child = Bun.spawn(command, { cwd: ROOT, stdout: 'pipe', stderr: 'pipe', env: processEnv() })
	const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
	if (exitCode === 0) {
		const registryIntegrity = parseRegistryIntegrity(stdout, `${name}@${version}`)
		if (registryIntegrity !== (await tarballIntegrity(path))) {
			throw new Error(`${name}@${version} already exists with different content; refusing to treat this release as complete`)
		}
		return true
	}
	if (stderr.includes('E404') || stdout.includes('E404')) return false
	throw new Error(`${command.join(' ')} failed (${exitCode})\n${stderr || stdout}`)
}

const packageExists = async (name: string): Promise<boolean> => {
	const command = ['npm', 'view', name, 'name', '--json']
	const child = Bun.spawn(command, { cwd: ROOT, stdout: 'pipe', stderr: 'pipe', env: processEnv() })
	const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
	if (exitCode === 0) return parseRegistryPackageName(stdout, name) === name
	if (stderr.includes('E404') || stdout.includes('E404')) return false
	throw new Error(`${command.join(' ')} failed (${exitCode})\n${stderr || stdout}`)
}

/**
 * The prerelease channels with a dist-tag of their own, each named by the first prerelease identifier of its versions
 * (`0.9.0-cloudflare.1`). A channel is cut from a long-lived `channel/<name>` branch (release-process.md "Release
 * channels"). Adding one is a deliberate edit here.
 */
export const RELEASE_CHANNELS = ['cloudflare', 'alpha'] as const

/** The npm dist-tags a release publishes under: `latest`, a named channel, or `next` for any other prerelease. */
export type ReleaseDistTag = 'latest' | 'next' | (typeof RELEASE_CHANNELS)[number]

const RELEASE_VERSION = /^(\d+\.\d+\.\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

const parseReleaseVersion = (version: string): { readonly core: string; readonly prerelease: string | undefined } => {
	const match = RELEASE_VERSION.exec(version)
	if (match?.[1] === undefined) throw new Error(`invalid SemVer ${JSON.stringify(version)}`)
	return { core: match[1], prerelease: match[2] }
}

const isReleaseChannel = (identifier: string): identifier is (typeof RELEASE_CHANNELS)[number] =>
	RELEASE_CHANNELS.some((channel) => channel === identifier)

/**
 * The dist-tag `version` publishes under, which `publish` writes and `registry-smoke` waits for. A release goes to
 * `latest`; a prerelease whose first identifier is a channel of `RELEASE_CHANNELS` to that channel
 * (`0.9.0-cloudflare.1` to `cloudflare`); every other prerelease (`0.9.0-dev.4`, `0.0.0-ci.0`) to `next`. A prerelease
 * never touches `latest`, so a plain install never resolves one.
 */
export const releaseDistTag = (version: string): ReleaseDistTag => {
	const { prerelease } = parseReleaseVersion(version)
	if (prerelease === undefined) return 'latest'
	const [first = ''] = prerelease.split('.')
	return isReleaseChannel(first) ? first : 'next'
}

const compareVersions = (left: string, right: string, source: string): number => {
	if (!TAG_PATTERN.test(`v${left}`)) throw new Error(`${source}: invalid SemVer ${JSON.stringify(left)}`)
	if (!TAG_PATTERN.test(`v${right}`)) throw new Error(`${source}: invalid SemVer ${JSON.stringify(right)}`)
	return Bun.semver.order(left, right)
}

export const publishCommand = (path: string, version: string, dryRun: boolean): readonly string[] => {
	const command = ['npm', 'publish', path, '--access', 'public', '--ignore-scripts']
	const tag = releaseDistTag(version)
	if (tag !== 'latest') command.push('--tag', tag)
	command.push(dryRun ? '--dry-run' : '--provenance')
	return command
}

const publish = async (options: Options, expectedOrder: readonly PackageInfo[]): Promise<void> => {
	const manifest = await readReleaseManifest(options)
	const expectedNames = expectedOrder.map((item) => item.name)
	if (JSON.stringify(manifest.packages.map((item) => item.name)) !== JSON.stringify(expectedNames)) {
		throw new Error('Release manifest package order does not match the validated dependency graph')
	}
	const alreadyPublished = new Map<string, boolean>()
	if (!options.dryRun) {
		const missing: string[] = []
		for (const item of manifest.packages) if (!(await packageExists(item.name))) missing.push(item.name)
		if (missing.length > 0) {
			throw new Error(
				`Trusted publishing cannot create a package for the first time. Bootstrap these packages through npm's initial-publish process, then configure their trusted publisher for .github/workflows/release.yml:\n${
					missing.join('\n')
				}`,
			)
		}
		for (const item of manifest.packages) {
			const path = join(options.artifactsDirectory, item.filename)
			alreadyPublished.set(item.name, await published(item.name, options.version, path))
		}
		if ([...alreadyPublished.values()].some((value) => !value)) {
			const tag = releaseDistTag(options.version)
			for (const item of manifest.packages) {
				const current = await distTagVersion(item.name, tag)
				if (current !== undefined && compareVersions(current, options.version, `${item.name} dist-tag ${tag}`) > 0) {
					throw new Error(`${item.name}: refusing to publish ${options.version} because npm dist-tag ${tag} already points to newer ${current}`)
				}
			}
		}
	}
	for (const item of manifest.packages) {
		const path = join(options.artifactsDirectory, item.filename)
		if (options.dryRun) {
			await run(publishCommand(path, options.version, true))
			console.info(`publish dry-run passed for ${item.name}@${options.version}`)
			continue
		}
		if (alreadyPublished.get(item.name) === true) {
			console.info(`already published ${item.name}@${options.version}`)
			continue
		}
		try {
			await run(publishCommand(path, options.version, false))
		} catch (error) {
			await Bun.sleep(2_000)
			if (!(await published(item.name, options.version, path))) throw error
		}
		console.info(`published ${item.name}@${options.version}`)
	}
}

const distTagVersion = async (name: string, tag: string): Promise<string | undefined> => {
	const { stdout } = await run(['npm', 'view', name, `dist-tags.${tag}`, '--json'])
	return parseRegistryDistTag(stdout, name, tag)
}

export const parseRegistryDistTag = (text: string, name: string, tag: string): string | undefined => {
	if (text.trim() === '') return undefined
	let value: unknown
	try {
		value = JSON.parse(text)
	} catch (error) {
		throw new Error(`${name}: npm returned invalid ${tag} dist-tag metadata`, { cause: error })
	}
	const parsed = nonEmptyString.nullable().safeParse(value)
	if (!parsed.success) throw new Error(`${name}: npm returned malformed ${tag} dist-tag metadata`)
	return parsed.data ?? undefined
}

/**
 * How long the registry wait sleeps between rounds, the last value repeating.
 *
 * npm's replication, not the publish, is what is being waited on: `@fabrika/control-contract` reached the
 * `latest` dist-tag about five minutes after publish on both v0.0.24 and v0.0.25, where the old fixed
 * 6 x 2 s gave up after twelve seconds and every release needed a manual re-run. On v0.5.1 one package's
 * `latest` lagged its publish by more than ten minutes.
 */
export const REGISTRY_BACKOFF_MS: readonly number[] = [5_000, 10_000, 20_000, 30_000]

/** Total budget for the wait; past it the release job fails rather than holding a runner open. */
export const REGISTRY_DEADLINE_MS = 1_800_000

/** Everything the wait does to the outside world, so a test can assert its schedule without spending it. */
export interface RegistryWaitDeps {
	readonly lookup: (name: string) => Promise<string | undefined>
	readonly sleep: (ms: number) => Promise<void>
	readonly now: () => number
	readonly report: (message: string) => void
}

/** One package the registry has not answered for yet, and what it answered instead. */
interface RegistryMiss {
	readonly name: string
	readonly actual: string | undefined
	readonly reason: string | undefined
}

/** One line of an error, capped: a registry failure goes into a build log, so it must not paste a page into it. */
const shortReason = (error: unknown): string => {
	const [first = ''] = (error instanceof Error ? error.message : 'unknown error').split('\n')
	return first.length > 120 ? `${first.slice(0, 119)}…` : first
}

/** What the registry currently says about a package, in one phrase both the retry line and the failure use. */
const missState = (miss: RegistryMiss): string => miss.actual ?? (miss.reason === undefined ? '(missing)' : `(lookup failed: ${miss.reason})`)

/** Wait until every package's dist-tag is at `version` or newer, naming the ones still missing between rounds. */
export const awaitRegistryTag = async (
	names: readonly string[],
	tag: string,
	version: string,
	deps: RegistryWaitDeps,
): Promise<void> => {
	const deadline = deps.now() + REGISTRY_DEADLINE_MS
	let pending = [...names]
	let missing: RegistryMiss[] = []
	for (let attempt = 0;; attempt++) {
		missing = []
		const remaining: string[] = []
		for (const name of pending) {
			try {
				const actual = await deps.lookup(name)
				if (actual !== undefined && compareVersions(actual, version, `${name} dist-tag ${tag}`) >= 0) continue
				missing.push({ name, actual, reason: undefined })
			} catch (error) {
				// A registry hiccup is not an answer. One 5xx must not end a ten-minute wait, so it counts as
				// "still missing" and the deadline decides.
				missing.push({ name, actual: undefined, reason: shortReason(error) })
			}
			remaining.push(name)
		}
		pending = remaining
		if (missing.length === 0) return
		const wait = REGISTRY_BACKOFF_MS[Math.min(attempt, REGISTRY_BACKOFF_MS.length - 1)] ?? 30_000
		if (deps.now() + wait > deadline) break
		deps.report(
			`npm dist-tag ${tag} is not at ${version} yet for ${missing.length} package(s); retrying in ${wait / 1_000}s: ${
				missing.map((miss) => `${miss.name}: ${missState(miss)}`).join(', ')
			}`,
		)
		await deps.sleep(wait)
	}
	throw new Error(
		missing.map((miss) => `${miss.name}: expected npm dist-tag ${tag} at ${version} or newer, received ${missState(miss)}`).join('\n'),
	)
}

const registrySmoke = async (options: Options, expectedOrder: readonly PackageInfo[]): Promise<void> => {
	const tag = releaseDistTag(options.version)
	await awaitRegistryTag(expectedOrder.map((item) => item.name), tag, options.version, {
		lookup: (name) => distTagVersion(name, tag),
		sleep: (ms) => Bun.sleep(ms),
		now: () => Date.now(),
		report: (message) => console.info(message),
	})
	const dependencies: Record<string, string> = {}
	for (const item of expectedOrder) dependencies[item.name] = options.version
	await runConsumerSmoke(dependencies, expectedOrder, options.version, 'registry smoke')
}

// ── the example repository's pins ───────────────────────────────────────────────

/** A `"@fabrika/x": "<range>"` manifest line. Line-for-line by design, so the rewrite's diff shows only pins. */
const FABRIKA_PIN_LINE = /^(\s*"(?:@fabrika\/[A-Za-z0-9._-]+)"\s*:\s*")([^"]*)("\s*,?)$/

/**
 * Pin every `@fabrika/*` dependency of one manifest to exactly the released version, one line for one line. Exact, so an
 * application installs the release its installation runs and not a later patch.
 */
export const rewriteExamplePins = (text: string, version: string): { readonly text: string; readonly changed: number } => {
	let changed = 0
	const rewritten = text.split('\n').map((line) => {
		const pinned = pinnedLine(line, version)
		if (pinned !== line) changed++
		return pinned
	})
	return { text: rewritten.join('\n'), changed }
}

const pinnedLine = (line: string, version: string): string => {
	const match = FABRIKA_PIN_LINE.exec(line)
	const prefix = match?.[1]
	const range = match?.[2]
	const suffix = match?.[3]
	if (prefix === undefined || range === undefined || suffix === undefined) return line
	// A workspace range means the checkout is a monorepo member; rewriting it would unlink the package.
	if (range.startsWith('workspace:') || range === version) return line
	return `${prefix}${version}${suffix}`
}

const LOCKFILE_EXAMPLE_WORKSPACE = /^ {4}"examples\/[^"]+": \{$/
const LOCKFILE_WORKSPACE_END = /^ {4}\},?$/

/**
 * Pin the `@fabrika/*` ranges that `bun.lock` records for the `examples/*` workspaces. Bun links those packages to the
 * workspace and never rewrites a range it recorded, so without this the lockfile keeps the range of the release that first
 * added the dependency.
 */
export const rewriteLockfileExamplePins = (text: string, version: string): string => {
	let inExample = false
	return text.split('\n').map((line) => {
		if (LOCKFILE_EXAMPLE_WORKSPACE.test(line)) inExample = true
		else if (inExample && LOCKFILE_WORKSPACE_END.test(line)) inExample = false
		return inExample ? pinnedLine(line, version) : line
	}).join('\n')
}

/**
 * Refuse to rewrite a checkout inside this repository.
 *
 * `examples/*` are workspace members whose ranges match the workspace's own version ON PURPOSE, which is how
 * bun links the local packages instead of installing them. Stamping a released range there is silent: the
 * next install fetches those packages from npm and the example stops testing the working tree.
 */
export const assertStandaloneCheckout = (checkout: string, root: string): void => {
	if (checkout !== root && !checkout.startsWith(`${root}/`)) return
	throw new Error(
		`${checkout} is inside this repository. Its package manifests are workspace members whose ranges keep bun linking the local packages; rewriting them to a released range makes the next install fetch from npm instead. Run example-pin against a standalone checkout of the example repository.`,
	)
}

/** A unified diff of a LINE-PRESERVING rewrite, so an operator reviews the change before committing it. */
export const unifiedDiff = (path: string, before: string, after: string, context = 3): string => {
	if (before === after) return ''
	const beforeLines = before.split('\n')
	const afterLines = after.split('\n')
	// The only caller substitutes in place, so an added or removed line means the rewrite is broken, not the diff.
	if (beforeLines.length !== afterLines.length) throw new Error(`${path}: the pin rewrite changed the line count`)
	const changed = beforeLines.flatMap((line, index) => line === afterLines[index] ? [] : [index])
	const hunks: { start: number; end: number }[] = []
	for (const index of changed) {
		const start = Math.max(0, index - context)
		const end = Math.min(beforeLines.length - 1, index + context)
		const last = hunks[hunks.length - 1]
		if (last !== undefined && start <= last.end + 1) last.end = Math.max(last.end, end)
		else hunks.push({ start, end })
	}
	const out = [`--- a/${path}`, `+++ b/${path}`]
	for (const hunk of hunks) {
		const count = hunk.end - hunk.start + 1
		out.push(`@@ -${hunk.start + 1},${count} +${hunk.start + 1},${count} @@`)
		let index = hunk.start
		while (index <= hunk.end) {
			if (beforeLines[index] === afterLines[index]) {
				out.push(` ${beforeLines[index] ?? ''}`)
				index++
				continue
			}
			const run = index
			while (index <= hunk.end && beforeLines[index] !== afterLines[index]) index++
			for (let cursor = run; cursor < index; cursor++) out.push(`-${beforeLines[cursor] ?? ''}`)
			for (let cursor = run; cursor < index; cursor++) out.push(`+${afterLines[cursor] ?? ''}`)
		}
	}
	return out.join('\n')
}

/** Every `package.json` in a checkout, skipping dependencies and anything hidden. */
const findManifests = async (directory: string): Promise<readonly string[]> => {
	const found: string[] = []
	const walk = async (current: string): Promise<void> => {
		const entries = await readdir(current, { withFileTypes: true })
		for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
			if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'dist') continue
			const path = join(current, entry.name)
			if (entry.isDirectory()) await walk(path)
			else if (entry.name === 'package.json') found.push(path)
		}
	}
	await walk(directory)
	return found
}

/**
 * The example repository's `AGENTS.md` for the release `version`: the skill rendered as an application renders it. This
 * repository does not commit the file, so two changes of the skill never conflict on it; the export writes it instead.
 */
export const exampleAgentsFile = (skill: AppAgentSkill, version: string): string => {
	if (skill.version !== version) {
		throw new Error(`the workspace skill is @fabrika/app ${skill.version}, not ${version}: run example-pin from a checkout of the released tag`)
	}
	return renderAgentsFile(skill)
}

const examplePin = async (options: Options): Promise<void> => {
	const argument = options.positional[0]
	if (argument === undefined || options.positional.length > 1) {
		throw new Error('Usage: bun scripts/release.ts example-pin <path-to-example-checkout> [--tag=v1.2.3]')
	}
	const checkout = resolve(process.cwd(), argument)
	assertStandaloneCheckout(checkout, ROOT)
	const manifests = await findManifests(checkout)
	if (manifests.length === 0) throw new Error(`${checkout}: no package.json found`)
	const agents = exampleAgentsFile(readAppAgentSkill(), options.version)
	let changed = 0
	for (const path of manifests) {
		const before = await readFile(path, 'utf8')
		const rewrite = rewriteExamplePins(before, options.version)
		if (rewrite.changed === 0) continue
		await writeFile(path, rewrite.text)
		changed += rewrite.changed
		console.info(unifiedDiff(path.slice(checkout.length + 1), before, rewrite.text))
	}
	await writeFile(join(checkout, 'AGENTS.md'), agents)
	console.info(`rendered AGENTS.md from the skill of @fabrika/app ${options.version}`)
	console.info(
		changed === 0
			? `${manifests.length} manifest(s) already pin ${options.version}`
			: `pinned ${changed} @fabrika/* dependencies to ${options.version}; nothing was committed or pushed`,
	)
}

// ── the source version ──────────────────────────────────────────────────────────

/** The top-level `"version"` line of a tab-indented workspace manifest. Line for line, so nothing else moves. */
const MANIFEST_VERSION_LINE = /^(\t"version": ")([^"]*)(",?)$/m

/** One workspace manifest with its `version` set, or the text unchanged when it declares none. */
export const bumpedManifest = (text: string, version: string): string => text.replace(MANIFEST_VERSION_LINE, `$1${version}$3`)

/** A decision's `npm:` line, whose `@fabrika/*` entries name the range a generated application installs. */
const DECISION_NPM_LINE = /^npm:/
const DECISION_FABRIKA_PIN = /("@fabrika\/[A-Za-z0-9._-]+@)[^"]*"/g

/** The builder's decision with every `@fabrika/*` entry of its `npm:` line pinned to exactly `<version>`. */
export const bumpedDecision = (text: string, version: string): string =>
	text.split('\n').map((line) => DECISION_NPM_LINE.test(line) ? line.replace(DECISION_FABRIKA_PIN, `$1${version}"`) : line).join('\n')

/**
 * Refuse a bump that would not move the source forward: an older tag would republish a version npm already has.
 * Within one dist-tag the version must grow. A prerelease source may switch to another channel's prerelease of the same
 * release or a later one although SemVer orders it lower: `0.9.0-dev.4` to `0.9.0-cloudflare.1`, where `cloudflare`
 * sorts below `dev`. The bump knows only the source, not the target channel's dist-tag: a switch to a version below
 * what that dist-tag already names (`0.9.0-cloudflare.2` to `0.9.0-dev.1` after `dev.4`) passes here, and `publish`
 * refuses it before anything is published. npm also refuses a version it has.
 */
export const assertBumpForward = (sourceVersion: string, version: string): void => {
	if (compareVersions(version, sourceVersion, 'bump') > 0) return
	const source = parseReleaseVersion(sourceVersion)
	const next = parseReleaseVersion(version)
	const switchesChannel = source.prerelease !== undefined && next.prerelease !== undefined
		&& releaseDistTag(sourceVersion) !== releaseDistTag(version)
	if (switchesChannel && compareVersions(next.core, source.core, 'bump') >= 0) return
	throw new Error(`bump must move forward: the source is already ${sourceVersion}, so ${version} is not a next release`)
}

/**
 * Set the version the next tag publishes, in the source: every workspace package that declares one, the
 * examples' `@fabrika/*` ranges (which keep bun linking the workspace), the builder decisions' `npm:` ranges, the application skill,
 * then the examples' ranges in `bun.lock` and `bun install` for the rest of the lockfile. Commits nothing.
 */
const bump = async (options: Options, packages: readonly PackageInfo[], sourceVersion: string): Promise<void> => {
	assertBumpForward(sourceVersion, options.version)
	for (const item of packages) {
		const path = join(item.directory, 'package.json')
		const before = await readFile(path, 'utf8')
		const after = bumpedManifest(before, options.version)
		if (after !== before) await writeFile(path, after)
	}
	for (const path of await findManifests(join(ROOT, 'examples'))) {
		const before = await readFile(path, 'utf8')
		const rewrite = rewriteExamplePins(before, options.version)
		if (rewrite.changed > 0) await writeFile(path, rewrite.text)
	}
	const decisions = join(ROOT, 'packages', 'builder', 'decisions', 'technologies')
	for (const name of (await readdir(decisions)).filter((entry) => entry.endsWith('.md'))) {
		const path = join(decisions, name)
		const before = await readFile(path, 'utf8')
		const after = bumpedDecision(before, options.version)
		if (after !== before) await writeFile(path, after)
	}
	await writeAppSkill(join(ROOT, 'packages', 'app', 'skill'), options.version, options.version)
	const lockfile = join(ROOT, 'bun.lock')
	const lockBefore = await readFile(lockfile, 'utf8')
	const lockAfter = rewriteLockfileExamplePins(lockBefore, options.version)
	if (lockAfter !== lockBefore) await writeFile(lockfile, lockAfter)
	await run(['bun', 'install'])
	console.info(
		`the source is now ${options.version}; review the diff, commit and push it, and run release:tag --tag=${options.tag} once CI of that commit is green`,
	)
}

// ── a hotfix release ────────────────────────────────────────────────────────────

export interface HotfixRequest {
	/** The repository that receives the branch. Its checkout is never touched. */
	readonly repository: string
	readonly from: string
	readonly tag: string
	readonly commits: readonly string[]
	readonly push: boolean
}

/** What the released source does to itself, run inside the hotfix worktree. */
export interface HotfixSteps {
	readonly bump: (worktree: string, tag: string) => Promise<void>
	readonly validate: (worktree: string, tag: string) => Promise<void>
}

const HOTFIX_USAGE = 'Usage: bun run release:hotfix --from=v1.2.3 --tag=v1.2.4 <commit>... [--push]'

export const parseHotfixRequest = (argv: readonly string[], repository: string): HotfixRequest => {
	let from: string | undefined
	let tag: string | undefined
	let push = false
	const commits: string[] = []
	for (const argument of argv) {
		if (argument.startsWith('--from=')) from = argument.slice('--from='.length)
		else if (argument.startsWith('--tag=')) tag = argument.slice('--tag='.length)
		else if (argument === '--push') push = true
		else if (!argument.startsWith('-')) commits.push(argument)
		else throw new Error(`Unknown option: ${argument}`)
	}
	if (from === undefined || tag === undefined || commits.length === 0) throw new Error(HOTFIX_USAGE)
	const source = parseReleaseTag(from)
	const next = parseReleaseTag(tag)
	assertBumpForward(source.version, next.version)
	assertHotfixBelowFloors(source.version, next.version, PUBLISH_FLOOR_VERSIONS)
	return { repository, from: source.tag, tag: next.tag, commits, push }
}

export const hotfixBranch = (tag: string): string => `hotfix/${tag}`

export const hotfixPushCommand = (tag: string): readonly string[] => ['git', 'push', '--no-follow-tags', 'origin', hotfixBranch(tag)]

const refExists = async (repository: string, ref: string): Promise<boolean> => {
	const child = Bun.spawn(['git', 'rev-parse', '--verify', '--quiet', ref], { cwd: repository, stdout: 'ignore', stderr: 'ignore' })
	return (await child.exited) === 0
}

/** The bump and validate of the release being patched: its own `scripts/release.ts`, not this checkout's. */
export const worktreeHotfixSteps: HotfixSteps = {
	bump: async (worktree, tag) => {
		await run(['bun', 'install', '--frozen-lockfile'], { cwd: worktree })
		await run(['bun', 'scripts/release.ts', 'bump', `--tag=${tag}`], { cwd: worktree })
	},
	validate: async (worktree, tag) => {
		await run(['bun', 'scripts/release.ts', 'validate', `--tag=${tag}`], { cwd: worktree })
	},
}

/**
 * Cut the release commit of `tag` from the release `from` plus the given commits, in a temporary worktree: branch
 * `hotfix/<tag>`, cherry-pick, bump, commit `chore: release <tag>`, validate. Any failure removes the branch again,
 * so a re-run starts clean. Pushes only when asked. `tagRelease` tags the commit once its CI is green.
 */
export const hotfix = async (request: HotfixRequest, steps: HotfixSteps): Promise<void> => {
	const { repository, from, tag } = request
	const branch = hotfixBranch(tag)
	const git = (args: readonly string[], cwd = repository) => run(['git', ...args], { cwd })
	if (!(await refExists(repository, `refs/tags/${from}`))) throw new Error(`${from} is not a tag in ${repository}; fetch the tags first`)
	if (await refExists(repository, `refs/tags/${tag}`)) throw new Error(`the tag ${tag} already exists`)
	if (await refExists(repository, `refs/heads/${branch}`)) throw new Error(`the branch ${branch} already exists`)
	const commits: string[] = []
	for (const commit of request.commits) commits.push((await git(['rev-parse', '--verify', '--end-of-options', `${commit}^{commit}`])).stdout.trim())

	const worktree = await mkdtemp(join(tmpdir(), 'fabrika-hotfix-'))
	await git(['worktree', 'add', '-b', branch, worktree, `${from}^{commit}`])
	const removeWorktree = () => git(['worktree', 'remove', '--force', worktree])
	try {
		for (const commit of commits) {
			console.info(`cherry-picking ${commit}`)
			try {
				await git(['cherry-pick', '-x', commit], worktree)
			} catch (error) {
				throw new Error(`${commit} does not apply on ${from}; back-port it onto a branch off ${from} and pass that commit instead`, { cause: error })
			}
		}
		console.info(`bumping the source to ${tag}`)
		await steps.bump(worktree, tag)
		const untracked = (await git(['status', '--porcelain', '--untracked-files=all'], worktree)).stdout.split('\n').filter((line) =>
			line.startsWith('??')
		)
		if (untracked.length > 0) throw new Error(`the bump left untracked files, which a release commit would miss:\n${untracked.join('\n')}`)
		await git(['commit', '--all', '--message', `chore: release ${tag}`], worktree)
		console.info(`validating ${tag}`)
		await steps.validate(worktree, tag)
	} catch (error) {
		await removeWorktree()
		await git(['branch', '--delete', '--force', branch])
		throw error
	}
	await removeWorktree()

	const push = hotfixPushCommand(tag)
	console.info(`${branch} is ${from} plus ${commits.length} commit(s) and the release commit of ${tag}`)
	if (request.push) await run(push, { cwd: repository })
	else console.info(`push it: ${push.join(' ')}`)
	console.info(`once CI of the pushed ${branch} is green, publish it: bun run release:tag --tag=${tag} ${branch}`)
}

// ── a release tag ───────────────────────────────────────────────────────────────

export interface TagRequest {
	readonly repository: string
	readonly tag: string
	/** The release commit: any name git resolves. */
	readonly commit: string
}

const TAG_USAGE = 'Usage: bun run release:tag --tag=v1.2.3 [<commit>]'

export const parseTagRequest = (argv: readonly string[], repository: string): TagRequest => {
	let tag: string | undefined
	const commits: string[] = []
	for (const argument of argv) {
		if (argument.startsWith('--tag=')) tag = argument.slice('--tag='.length)
		else if (!argument.startsWith('-')) commits.push(argument)
		else throw new Error(`Unknown option: ${argument}`)
	}
	if (tag === undefined || commits.length > 1) throw new Error(TAG_USAGE)
	return { repository, tag: parseReleaseTag(tag).tag, commit: commits[0] ?? 'HEAD' }
}

const ciRunsSchema = z.object({
	workflow_runs: z.array(z.object({
		id: z.number(),
		event: z.string(),
		head_sha: z.string(),
		head_branch: z.string().nullable(),
		status: z.string(),
		conclusion: z.string().nullable(),
		html_url: z.string(),
	})),
})

/** `<owner>/<name>` of a GitHub remote's URL, over HTTPS or SSH. */
export const githubRepository = (url: string): string => {
	const name = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(url)?.[1]
	if (name === undefined) throw new Error('origin is not a GitHub repository, so its CI cannot be read')
	return name
}

/** The repository the tag is pushed to: `gh` would pick its own (`GH_REPO`, a fork's parent). */
export const readOrigin = async (repository: string): Promise<GitHubRepository> =>
	gitHubRepository(githubRepository((await run(['git', 'remote', 'get-url', '--push', 'origin'], { cwd: repository })).stdout.trim()))

/**
 * Refuses a commit whose newest push run of CI did not succeed, or skipped jobs that no pull request's run passed on its
 * tree. A re-run keeps its run's id, so the highest id is the newest.
 */
const assertCiPassed = async (origin: GitHubRepository, commit: string, tree: string): Promise<void> => {
	const answer = ciRunsSchema.parse(await origin.read(`actions/workflows/ci.yml/runs?event=push&head_sha=${commit}&per_page=100`))
	const runs = answer.workflow_runs.filter((item) => item.event === 'push' && item.head_sha === commit)
	const [newest] = runs.toSorted((left, right) => right.id - left.id)
	if (newest === undefined) {
		throw new Error(
			`CI has no push run of ${commit}. Tag the newest commit of a push to main, a channel/ or a hotfix/ branch: after a pull request, its merge commit.`,
		)
	}
	if (newest.status !== 'completed') throw new Error(`CI of ${commit} has not finished: ${newest.html_url}`)
	if (newest.conclusion !== 'success') {
		throw new Error(`CI of ${commit} ended ${newest.conclusion ?? 'without a conclusion'}: ${newest.html_url}. Tag it only once a re-run is green.`)
	}
	// Only main's push runs skip jobs, and an older branch's CI may have other jobs than this checkout lists.
	if (newest.head_branch !== 'main') return
	if (await ranWholeCi(origin, newest.id) || await passedPullRequestRun(origin, tree) !== undefined) return
	throw new Error(
		`CI of ${commit} did not run every job, and no pull request's run proves that they passed its tree: ${newest.html_url}. Re-run all its jobs: a re-run skips none.`,
	)
}

/**
 * Tags the release commit and pushes the tag, which starts `release.yml`. Refuses a commit whose source has another
 * version or whose CI is not green. A failed push removes the tag again, so a re-run starts clean.
 */
export const tagRelease = async (request: TagRequest, readRepository: typeof readOrigin): Promise<void> => {
	const { repository, tag } = request
	const git = (args: readonly string[]) => run(['git', ...args], { cwd: repository })
	const commit = (await git(['rev-parse', '--verify', '--end-of-options', `${request.commit}^{commit}`])).stdout.trim()
	const manifest = `${commit}:packages/app/package.json`
	const source = packageIdentitySchema.parse(parseJson((await git(['show', manifest])).stdout, manifest)).version
	assertTagMatchesSource(tag, parseReleaseTag(tag).version, source)
	const tree = (await git(['rev-parse', '--verify', `${commit}^{tree}`])).stdout.trim()
	await assertCiPassed(await readRepository(repository), commit, tree)
	await git(['tag', '--annotate', tag, '--message', tag, commit])
	try {
		await git(['push', '--no-follow-tags', 'origin', `refs/tags/${tag}`])
	} catch (error) {
		await git(['tag', '--delete', tag])
		throw error
	}
	console.info(`pushed ${tag} at ${commit}; .github/workflows/release.yml verifies and publishes it`)
}

const main = async (): Promise<void> => {
	const argv = Bun.argv.slice(2)
	if (argv[0] === 'hotfix') {
		await hotfix(parseHotfixRequest(argv.slice(1), ROOT), worktreeHotfixSteps)
		return
	}
	if (argv[0] === 'tag') {
		await tagRelease(parseTagRequest(argv.slice(1), ROOT), readOrigin)
		return
	}
	const options = await parseOptions(argv)
	const packages = await readPackages()
	const { publicPackages, order, sourceVersion } = packageGraph(packages)
	if (options.command === 'bump') {
		await bump(options, packages, sourceVersion)
		return
	}
	if (options.command === 'validate') {
		assertTagMatchesSource(options.tag, options.version, sourceVersion)
		assertTagReachesFloors(options.tag, options.version, PUBLISH_FLOOR_VERSIONS)
		await assertMigrationBookmarkGate({
			tag: options.tag,
			version: options.version,
			gate: MIGRATION_BOOKMARK_SINCE,
			source: checkoutSource,
			// The release being validated is its own gate's tag: its source is this checkout, which the first rule reads.
			gateSource: options.version === MIGRATION_BOOKMARK_SINCE ? null : await gateTagSource(MIGRATION_BOOKMARK_SINCE),
		})
		await assertServicesGate({
			tag: options.tag,
			version: options.version,
			gate: SERVICES_SINCE,
			source: checkoutSource,
			gateSource: options.version === SERVICES_SINCE ? null : await gateTagSource(SERVICES_SINCE),
		})
		await assertLiveGate({
			tag: options.tag,
			version: options.version,
			gate: LIVE_SINCE,
			source: checkoutSource,
			gateSource: options.version === LIVE_SINCE ? null : await gateTagSource(LIVE_SINCE),
		})
		await assertObjectJurisdictionGate({
			tag: options.tag,
			version: options.version,
			gate: OBJECT_JURISDICTION_SINCE,
			source: checkoutSource,
			gateSource: options.version === OBJECT_JURISDICTION_SINCE ? null : await gateTagSource(OBJECT_JURISDICTION_SINCE),
		})
		await assertStorageFieldGate({
			tag: options.tag,
			version: options.version,
			gate: STORAGE_FIELD_SINCE,
			postgresGate: POSTGRES_DATABASE_SINCE,
			source: checkoutSource,
			gateSource: options.version === STORAGE_FIELD_SINCE ? null : await gateTagSource(STORAGE_FIELD_SINCE),
		})
		await assertPostgresGate({
			tag: options.tag,
			version: options.version,
			gate: POSTGRES_DATABASE_SINCE,
			source: checkoutSource,
			gateSource: options.version === POSTGRES_DATABASE_SINCE ? null : await gateTagSource(POSTGRES_DATABASE_SINCE),
		})
	}
	if (options.command === 'validate' || options.command === 'pack') {
		const publicNames = new Set(publicPackages.map((item) => item.name))
		for (const item of publicPackages) await assertPackedImports(item, publicNames)
		await assertWorkspaceImports()
	}
	console.info(`validated ${publicPackages.length} public packages for ${options.tag}`)
	if (options.command === 'validate') {
		for (const item of order) console.info(item.name)
		return
	}
	if (options.command === 'pack') await pack(options, order)
	else if (options.command === 'smoke') await smoke(options, order)
	else if (options.command === 'publish') await publish(options, order)
	else if (options.command === 'example-pin') await examplePin(options)
	else await registrySmoke(options, order)
}

// Guarded so the tests can import the pure pieces without running a release.
if (import.meta.main) await main()
