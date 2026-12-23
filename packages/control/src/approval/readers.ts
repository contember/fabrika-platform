// The contract readers of this platform's window (ADR-0062). An application is read by the reader of the framework
// release its `bun.lock` pins: this release's own reader for its own minor, and for every older minor of the window
// the newest patch of `@fabrika/check`, bundled as an exact npm alias, so Control fetches no code at run time. An older
// reader is imported only when an application pins its minor, so a cold start of Control evaluates none of them.

import {
	accessTables,
	CHECKER_VERSION,
	ContractError,
	contractReaderRequest,
	ContractSourceError,
	readContractSources,
} from '@fabrika/check/contract'
import type { FrameworkStanding } from '@fabrika/control-contract'
import type { SnapshotContract } from './formats'

/** The package whose locked version is the application's framework release: every contract imports it. */
export const FRAMEWORK_PACKAGE = '@fabrika/app'

/** Where an application finds what changed between two framework releases. */
export const MIGRATION_GUIDE = 'https://github.com/contember/fabrika-platform/blob/main/docs/reference/framework-migrations.md'

/** A release as npm publishes it. Only these characters ever reach a run log or a generated build command. */
const RELEASE = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/

export type ReaderOutcome =
	| {
		readonly ok: true
		readonly contract: SnapshotContract
		/** The application's access tables, lowercased, which the migration classifier keeps stored code from writing. */
		readonly accessTables: readonly string[]
	}
	/** The reader refused the contract; only the number of problems leaves it, never the checkout's text. */
	| { readonly ok: false; readonly problems: number }

/**
 * What a reader asks for next. `phase` grows as discovery moves to another graph (this release reads the contract's,
 * then the tables'); the snapshot read bounds the rounds of each phase on its own.
 */
export interface ReaderInputs {
	readonly paths: readonly string[]
	readonly phase: number
}

/** An older release's `contractReaderInputs`, which discovers every graph at once: one phase. */
export const onePhase = (inputs: (files: ReadonlyMap<string, string>, exists: (path: string) => boolean) => string[]): ContractReader['inputs'] =>
(
	files,
	exists,
) => ({ paths: inputs(files, exists), phase: 0 })

/** One release's static reader. Any error it throws besides a refusal is unexpected and may quote the checkout. */
export interface ContractReader {
	/** The `@fabrika/check` release of the reader, which a snapshot records as its `checker`. */
	readonly checker: string
	/** The paths the reader needs that `files` does not hold yet (`contractReaderInputs` of its release), and its phase. */
	inputs(files: ReadonlyMap<string, string>, exists: (path: string) => boolean): ReaderInputs
	/** `exists` names every path at the commit, so an import is resolved against what is there, read or not. */
	read(files: ReadonlyMap<string, string>, exists: (path: string) => boolean): ReaderOutcome
}

const currentReader: ContractReader = {
	checker: CHECKER_VERSION,
	inputs: contractReaderRequest,
	read(files, exists) {
		try {
			// A contract that owns its database is read without `src/db/tables.ts` (ADR-0098).
			const { artifact, tables } = readContractSources(files, exists)
			return { ok: true, contract: { contract: artifact }, accessTables: tables === null ? [] : accessTables(tables) }
		} catch (error) {
			if (error instanceof ContractSourceError) return { ok: false, problems: error.findings.length }
			if (error instanceof ContractError) return { ok: false, problems: error.problems.length }
			throw error
		}
	},
}

export interface Release {
	readonly text: string
	readonly major: number
	readonly minor: number
	readonly patch: number
}

export function parseRelease(text: string): Release | null {
	const match = RELEASE.exec(text)
	if (match === null) return null
	return { text, major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) }
}

function requireRelease(text: string): Release {
	const release = parseRelease(text)
	if (release === null) throw new Error(`\`${text}\` is not a release version`)
	return release
}

const minorOf = (release: Release): string => `${release.major}.${release.minor}`

export const compareReleases = (a: Release, b: Release): number => a.major - b.major || a.minor - b.minor || a.patch - b.patch

/**
 * Semver precedence including the prerelease, which `compareReleases` ignores: `0.9.0-dev.11` < `0.9.0-dev.12` <
 * `0.9.0`. A floor that only some prereleases of its version meet must be compared with this.
 */
export function comparePrecedence(a: Release, b: Release): number {
	const core = compareReleases(a, b)
	if (core !== 0) return core
	const left = prereleaseOf(a.text)
	const right = prereleaseOf(b.text)
	if (left.length === 0 || right.length === 0) return right.length - left.length
	for (let index = 0; index < Math.min(left.length, right.length); index++) {
		const order = compareIdentifier(left[index] ?? '', right[index] ?? '')
		if (order !== 0) return order
	}
	return left.length - right.length
}

function prereleaseOf(text: string): readonly string[] {
	const dash = text.indexOf('-')
	return dash === -1 ? [] : text.slice(dash + 1).split('.')
}

/** Numeric identifiers compare as numbers and sort before alphanumeric ones, which compare in ASCII order. */
function compareIdentifier(a: string, b: string): number {
	const numeric = /^\d+$/
	const aNumeric = numeric.test(a)
	const bNumeric = numeric.test(b)
	if (aNumeric && bNumeric) return Number(a) - Number(b)
	if (aNumeric !== bNumeric) return aNumeric ? -1 : 1
	return a < b ? -1 : a > b ? 1 : 0
}

/** A reader of the window by the minor it reads, loaded when an application pins that minor. */
export interface WindowReader {
	/** `<major>.<minor>`, as in the npm alias of the reader's release. */
	readonly minor: string
	load(): Promise<ContractReader>
}

/** A framework window: the platform's own release and the reader of each minor it deploys. */
export interface ReaderWindow {
	readonly platform: string
	readonly readers: readonly WindowReader[]
}

/** This platform's window: its own minor and every older one it bundles a reader for. */
export const PLATFORM_WINDOW: ReaderWindow = {
	platform: CHECKER_VERSION,
	readers: [
		{ minor: minorOf(requireRelease(CHECKER_VERSION)), load: async () => currentReader },
		{ minor: '0.8', load: async () => (await import('./older-readers/check-0.8')).reader },
		{ minor: '0.7', load: async () => (await import('./older-readers/check-0.7')).reader },
		{ minor: '0.6', load: async () => (await import('./older-readers/check-0.6')).reader },
		{ minor: '0.5', load: async () => (await import('./older-readers/check-0.5')).reader },
		{ minor: '0.4', load: async () => (await import('./older-readers/check-0.4')).reader },
	],
}

/** The application pins a framework release this platform does not deploy, or pins none it can read. One line. */
export class FrameworkReleaseRefused extends Error {
	override readonly name = 'FrameworkReleaseRefused'
}

/** The oldest release of the oldest minor `window` deploys; the platform's own where the window reads nothing. */
function oldestRelease(window: ReaderWindow): Release {
	const oldest = window.readers.map((candidate) => requireRelease(`${candidate.minor}.0`)).sort(compareReleases)[0]
	return oldest ?? requireRelease(window.platform)
}

/** The oldest framework minor `window` deploys, `<major>.<minor>`. */
export const windowFloor = (window: ReaderWindow = PLATFORM_WINDOW): string => minorOf(oldestRelease(window))

type WindowPlace =
	| { readonly kind: 'read'; readonly release: Release; readonly reader: WindowReader }
	| { readonly kind: 'unparsable' }
	| { readonly kind: 'newer' | 'outside'; readonly release: Release }

/** Where `pinned` stands against `window`: the one judgment of `readerFor` and `frameworkStanding`. */
function placeInWindow(pinned: string, window: ReaderWindow): WindowPlace {
	const release = parseRelease(pinned)
	if (release === null) return { kind: 'unparsable' }
	if (compareReleases(release, requireRelease(window.platform)) > 0) return { kind: 'newer', release }
	const reader = window.readers.find((candidate) => candidate.minor === minorOf(release))
	return reader === undefined ? { kind: 'outside', release } : { kind: 'read', release, reader }
}

/**
 * What a list says of a pinned release: `refused` exactly where `readerFor` refuses it. A window of one minor calls
 * that minor `current`, not `floor`: the application can raise its pin no further.
 */
export function frameworkStanding(pinned: string, window: ReaderWindow = PLATFORM_WINDOW): FrameworkStanding {
	const place = placeInWindow(pinned, window)
	if (place.kind !== 'read') return 'refused'
	if (place.reader.minor === minorOf(requireRelease(window.platform))) return 'current'
	return place.reader.minor === windowFloor(window) ? 'floor' : 'behind'
}

/**
 * The reader of the window for the framework release `pinned`: the one of its minor. A release older than every minor
 * of the window is refused with the oldest one it deploys and the migration guide; a release newer than the platform
 * is refused, because the platform is upgraded first.
 */
export async function readerFor(pinned: string, window: ReaderWindow = PLATFORM_WINDOW): Promise<ContractReader> {
	const place = placeInWindow(pinned, window)
	switch (place.kind) {
		case 'read':
			return place.reader.load()
		case 'unparsable':
			throw new FrameworkReleaseRefused(`bun.lock resolves ${FRAMEWORK_PACKAGE} to no release version`)
		case 'newer':
			throw new FrameworkReleaseRefused(
				`the application pins ${FRAMEWORK_PACKAGE} ${place.release.text}, newer than this platform's ${window.platform}; upgrade the platform first`,
			)
		case 'outside':
			throw new FrameworkReleaseRefused(
				`the application pins ${FRAMEWORK_PACKAGE} ${place.release.text}, outside this platform's window; the oldest release it deploys is ${
					oldestRelease(window).text
				}. Raise the pin as ${MIGRATION_GUIDE} describes`,
			)
	}
}
