// Files as values in the approval: a file kind adds no authority of its own, so its lines are neutral; the reach of a
// file is the reach of the column that holds it ("`deals.write` writes `deal_attachments.file` (attachments)"); a file
// output names its kind; a scan removed and a larger kind widen.

import type { ContractArtifact, FileKindArtifact } from '@fabrika/auth-core'
import { readContractSource } from '@fabrika/check/contract'
import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import type { AccessSnapshot } from '../approval/snapshot'
import { snapshotSurface } from '../approval/surface'
import { classifyAccess } from './helpers/access'

const FIXTURE = join(import.meta.dir, '..', '..', '..', 'app', 'src', '__tests__', 'stored-files-fixture')

/** The fixture's contract as Control reads it from a commit: every `.ts` file, by its path in the application. */
const readFixture = (): ContractArtifact => {
	const files = new Map<string, string>()
	for (const entry of readdirSync(FIXTURE, { recursive: true, withFileTypes: true })) {
		const path = join(entry.parentPath, entry.name)
		if (entry.isFile() && entry.name.endsWith('.ts')) files.set(relative(FIXTURE, path), readFileSync(path, 'utf8'))
	}
	return readContractSource(files)
}

const artifact = readFixture()

const snapshot = (contract: ContractArtifact | null): AccessSnapshot => ({ version: 1, contract, migrations: [], checker: '0.0.0' })

const linesOf = (from: ContractArtifact, to: ContractArtifact) =>
	classifyAccess(snapshot(from), snapshot(to)).changes.map((change) => `${change.effect}: ${change.line}`)

describe('files as values in the approval', () => {
	test('a first contract lists each kind, who writes each file column, and the procedures that answer a file', () => {
		const lines = classifyAccess(snapshot(null), snapshot(artifact)).changes.map((change) => `${change.effect}: ${change.line}`)
		expect(lines).toContain('neutral: New file kind `photos`: `image/png`, at most 262144 bytes, served only after a clean scan')
		expect(lines).toContain('neutral: `deals.write` writes `deal_attachments.file` (attachments)')
		expect(lines).toContain('neutral: `catalog.write` writes `products.image` (catalog)')
		expect(lines.find((line) => line.includes('New endpoint `api.attachments.download`'))).toEndWith(
			'answering a stored file of kind `attachments`',
		)
	})

	test('a larger kind, a kind without its scan and a new type widen; a column that stops holding files does not', () => {
		const photos = artifact.fileKinds?.['photos']
		if (photos === undefined) throw new Error('the fixture declares photos')
		const products = artifact.tables['products']
		if (products === undefined) throw new Error('the fixture declares products')
		const changed: ContractArtifact = {
			...artifact,
			fileKinds: { ...artifact.fileKinds, photos: { types: ['image/png', 'image/jpeg'], maxBytes: 524288 } },
			tables: { ...artifact.tables, products: { ...products, files: {} } },
		}
		expect(linesOf(artifact, changed)).toEqual([
			'widens: File kind `photos` admits `image/jpeg`',
			'widens: File kind `photos` size limit changes from 262144 to 524288',
			'widens: File kind `photos` no longer waits for a scan',
			'neutral: Column `products.image` no longer holds files',
		])
	})

	test('a kind that starts to show its files inline widens; one that serves them as downloads again narrows', () => {
		const shown: ContractArtifact = {
			...artifact,
			fileKinds: { ...artifact.fileKinds, catalog: { types: ['image/png'], maxBytes: 262144, inline: true } },
		}
		expect(linesOf(artifact, shown)).toEqual(['widens: File kind `catalog` shows its files inline instead of as downloads'])
		expect(linesOf(shown, artifact)).toEqual(['narrows: File kind `catalog` serves its files as downloads'])
		expect(linesOf({ ...artifact, fileKinds: {} }, shown)).toContain(
			'neutral: New file kind `catalog`: `image/png`, at most 262144 bytes, shown inline',
		)
	})

	test('a kind that opens to any bytes widens, and says what it takes; one that verifies its types again narrows', () => {
		const opened: ContractArtifact = {
			...artifact,
			fileKinds: { ...artifact.fileKinds, catalog: { types: ['application/octet-stream'], maxBytes: 262144, opaque: true } },
		}
		expect(linesOf(artifact, opened)).toEqual([
			'widens: File kind `catalog` admits files of any type, unverified and only downloaded, instead of `image/png`',
		])
		expect(linesOf(opened, artifact)).toEqual(['narrows: File kind `catalog` admits only `image/png` instead of files of any type'])
		expect(linesOf({ ...artifact, fileKinds: {} }, opened)).toContain(
			'neutral: New file kind `catalog`: files of any type, unverified and only downloaded, at most 262144 bytes',
		)
	})

	test('a scan of files of any type says what it does not vouch for', () => {
		const unproven = 'which does not vouch for what an archive or a disk image among them holds'
		const kindOf = (kind: Partial<FileKindArtifact>): ContractArtifact => ({
			...artifact,
			fileKinds: { ...artifact.fileKinds, catalog: { types: ['application/octet-stream'], maxBytes: 262144, opaque: true, ...kind } },
		})
		const scanned = kindOf({ scan: true })
		const verified: ContractArtifact = {
			...artifact,
			fileKinds: { ...artifact.fileKinds, catalog: { types: ['image/png'], maxBytes: 262144, scan: true } },
		}
		expect(linesOf({ ...artifact, fileKinds: {} }, scanned)).toContain(
			`neutral: New file kind \`catalog\`: files of any type, unverified and only downloaded, at most 262144 bytes, served only after a clean scan, ${unproven}`,
		)
		expect(linesOf(kindOf({}), scanned)).toEqual([`narrows: File kind \`catalog\` serves a file only after a clean scan, ${unproven}`])
		expect(linesOf(verified, scanned)).toEqual([
			`widens: File kind \`catalog\` admits files of any type, unverified and only downloaded, instead of \`image/png\`; each is served only after a clean scan, ${unproven}`,
		])
		expect(linesOf(artifact, verified)).toEqual(['narrows: File kind `catalog` serves a file only after a clean scan'])
	})

	test('byte ranges add no reach: each is authorized like the whole file', () => {
		const ranged: ContractArtifact = {
			...artifact,
			fileKinds: { ...artifact.fileKinds, catalog: { types: ['image/png'], maxBytes: 262144, ranges: true } },
		}
		expect(linesOf(artifact, ranged)).toEqual(['neutral: File kind `catalog` answers byte ranges of its files, each authorized like the whole file'])
		expect(linesOf(ranged, artifact)).toEqual(['neutral: File kind `catalog` answers its files only whole'])
		expect(linesOf({ ...artifact, fileKinds: {} }, ranged)).toContain(
			'neutral: New file kind `catalog`: `image/png`, at most 262144 bytes, readable in byte ranges',
		)
	})

	test('the surface notes a file output and the kinds a procedure takes', () => {
		const surface = snapshotSurface(snapshot(artifact))
		expect(surface.find((endpoint) => endpoint.id === 'api.shop.image')?.noteFacts).toContainEqual({
			topic: 'answers-file',
			text: 'answers a stored file of kind `catalog`',
		})
		expect(surface.find((endpoint) => endpoint.id === 'api.attachments.uploadMany')?.noteFacts).toContainEqual({
			topic: 'takes-files',
			text: 'takes files of kind `attachments`',
		})
	})
})
