// The packed form of a stored contract (ADR-0050): when a snapshot takes it, that it reads back to the same bytes
// and digests, and what a damaged or oversized one answers, in Bun and in workerd, the two runtimes Control runs on.

import {
	canonicalArtifactJson,
	canonicalizeArtifact,
	canonicalJson,
	type ContractArtifact,
	contractDigest,
	encodeArtifact,
	encodedArtifactJson,
	type EndpointRow,
	SHARED_SHAPES_ENCODING,
} from '@fabrika/auth-core'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import { z } from 'zod'
import { bundleWorker, serveWorkerd, type WorkerdServer } from '../../../app/src/__tests__/workerd-server'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import { parseStoredArtifact } from '../approval/formats'
import { PACKED_ENCODING, PackedContractUnreadable, UNPACKED_CONTRACT_BYTES } from '../approval/packed-contract'
import {
	type AccessSnapshot,
	approvedSnapshot,
	parseSnapshot,
	serializePublished,
	serializeSnapshot,
	snapshotDigest,
	STORED_SNAPSHOT_BYTES,
	storedSnapshotFits,
} from '../approval/snapshot'

const bytes = (text: string): number => new TextEncoder().encode(text).byteLength

const storedSchema = z.object({ contract: z.object({ encoding: z.string().optional(), data: z.string().optional() }).passthrough() })
const storedContract = (stored: string) => storedSchema.parse(JSON.parse(stored)).contract

const template = notesArtifact.endpoints.find((row) => row.id === 'api.notes.remove')
if (template?.kind !== 'mutation') throw new Error('the fixture has no mutation api.notes.remove')

/** `notes` with `count` more procedures over the same schemas: what grows is what each procedure writes of its own. */
const withProcedures = (count: number): AccessSnapshot => {
	const added = Array.from({ length: count }, (_, index): EndpointRow => ({ ...template, id: `api.p${index}.příkaz`, path: `/api/p${index}.run` }))
	const contract: ContractArtifact = { ...notesArtifact, endpoints: [...notesArtifact.endpoints, ...added] }
	return { version: 1, contract, migrations: [{ name: '20260101000000_init.sql', checksum: 'a'.repeat(64) }], checker: '0.9.0', framework: '0.9.0' }
}

/** What every release stores for a snapshot that fits plain: the contract comes last. */
const plainForm = ({ contract, ...rest }: AccessSnapshot): string => JSON.stringify({ ...rest, contract })

/** What `v0.9.0-dev.116` stores for a snapshot that does not fit plain. */
const sharedForm = ({ contract, ...rest }: AccessSnapshot): string => {
	if (contract === null) throw new Error('no contract')
	return JSON.stringify({ ...rest, contract: encodeArtifact(contract) })
}

/** The most procedures whose snapshot fits the row in `form`. Each adds nearly the same bytes, so the estimate is walked to the edge. */
function mostThatFit(form: (snapshot: AccessSnapshot) => string): number {
	const size = (count: number): number => bytes(form(withProcedures(count)))
	const base = size(0)
	let count = Math.floor((STORED_SNAPSHOT_BYTES - base) / ((size(1000) - base) / 1000))
	while (size(count) > STORED_SNAPSHOT_BYTES) count--
	while (size(count + 1) <= STORED_SNAPSHOT_BYTES) count++
	return count
}

const plainEdge = mostThatFit(plainForm)
const sharedEdge = mostThatFit(sharedForm)
const over = withProcedures(sharedEdge + 1)
const packedOver = storedContract(serializeSnapshot(over))

/** `text` as a packed contract, whatever it holds. */
const packed = (text: string | Uint8Array) => ({ encoding: PACKED_ENCODING, data: gzipSync(text).toString('base64') })
const compressed = Buffer.from(packedOver.data ?? '', 'base64')
const flipped = Uint8Array.from(compressed, (byte, index) => index === Math.floor(compressed.length / 2) ? byte ^ 0xff : byte)

const UNREADABLE: readonly (readonly [string, unknown, string])[] = [
	['a changed byte', { ...packedOver, data: Buffer.from(flipped).toString('base64') }, 'its data is damaged'],
	['a cut end', { ...packedOver, data: compressed.subarray(0, compressed.length - 100).toString('base64') }, 'its data is damaged'],
	['no data', { ...packedOver, data: '' }, 'its data is damaged'],
	['data that is not gzip', { ...packedOver, data: Buffer.from('notes').toString('base64') }, 'its data is damaged'],
	['content that is not JSON', packed('notes'), 'its content is not JSON'],
	['one byte over the ceiling', packed(new Uint8Array(UNPACKED_CONTRACT_BYTES + 1).fill(0x20)), `it holds more than ${UNPACKED_CONTRACT_BYTES} bytes`],
	['another field', { ...packedOver, shapes: [] }, 'it is not a packed contract'],
]

describe('a snapshot takes the first form that fits its row', () => {
	test.each([
		['the most procedures that fit plain', plainEdge, undefined],
		['one more: the shared encoding', plainEdge + 1, SHARED_SHAPES_ENCODING],
		['the most that fit in the shared encoding', sharedEdge, SHARED_SHAPES_ENCODING],
		['one more: packed', sharedEdge + 1, PACKED_ENCODING],
		['twice as many: packed', sharedEdge * 2, PACKED_ENCODING],
	])('%s, it reads back to the same contract, bytes and digests', (_, count, encoding) => {
		const snapshot = withProcedures(count)
		if (snapshot.contract === null) throw new Error('no contract')
		const stored = serializeSnapshot(snapshot)
		expect(storedContract(stored).encoding).toBe(encoding)
		expect(bytes(stored)).toBeLessThanOrEqual(STORED_SNAPSHOT_BYTES)
		expect(storedSnapshotFits(snapshot)).toBe(true)

		const read = parseSnapshot(stored)
		if (read.contract === null) throw new Error('no contract')
		expect(canonicalArtifactJson(read.contract)).toBe(canonicalArtifactJson(snapshot.contract))
		expect(contractDigest(read.contract)).toBe(contractDigest(snapshot.contract))
		expect(snapshotDigest(read)).toBe(snapshotDigest(snapshot))
		// What was read is stored the same again: a run's snapshot becomes the environment's publication.
		expect(serializePublished(read).length).toBe(serializePublished(snapshot).length)
	})

	test('the packed data is the shared encoding, byte for byte, in a small part of its size', () => {
		if (over.contract === null) throw new Error('no contract')
		const text = encodedArtifactJson(over.contract)
		expect(gunzipSync(compressed).toString('utf8')).toBe(text)
		expect((packedOver.data ?? '').length).toBeLessThan(text.length / 8)
	})

	test('the plain and the shared form are the bytes earlier releases store and read', () => {
		expect(serializeSnapshot(withProcedures(plainEdge))).toBe(plainForm(withProcedures(plainEdge)))
		for (const count of [plainEdge + 1, sharedEdge]) expect(serializeSnapshot(withProcedures(count))).toBe(sharedForm(withProcedures(count)))
	})

	test('a contract whose text is over the unpacked ceiling has no stored form', () => {
		if (over.contract === null) throw new Error('no contract')
		const perProcedure = bytes(encodedArtifactJson(over.contract)) / sharedEdge
		const snapshot = withProcedures(Math.ceil(UNPACKED_CONTRACT_BYTES / perProcedure * 1.1))
		expect(storedSnapshotFits(snapshot)).toBe(false)
		expect(() => serializeSnapshot(snapshot)).toThrow('the access snapshot does not fit its row')
	}, 60_000)
})

describe('the forms a stored contract was written in', () => {
	const { contract } = over
	if (contract === null) throw new Error('no contract')

	test('the plain and the shared form read to the same contract and digests', () => {
		for (const read of [parseSnapshot(plainForm(over)), parseSnapshot(sharedForm(over))]) {
			expect(read.contract === null ? null : canonicalJson(canonicalizeArtifact(read.contract))).toBe(canonicalJson(canonicalizeArtifact(contract)))
			expect(snapshotDigest(read)).toBe(snapshotDigest(over))
		}
	})

	test('an encoding this release does not know is refused, never read as another contract', () => {
		expect(() => parseStoredArtifact({ ...packedOver, encoding: 'another' })).toThrow(`expected \\"${SHARED_SHAPES_ENCODING}\\"`)
	})
})

describe('a packed contract that cannot be read', () => {
	test.each(UNREADABLE)('%s is refused', (_, value, reason) => {
		const stored = JSON.stringify({ ...over, contract: value })
		expect(() => parseSnapshot(stored)).toThrow(new PackedContractUnreadable(reason))
		const row = { app_id: 'notes', env: 'prod', published_run_id: 'run-1', published_snapshot_json: stored, generation: 1 }
		// The environment is never taken for one that published nothing.
		expect(() => approvedSnapshot(row)).toThrow(new PackedContractUnreadable(reason))
	})

	test('decompression stops at the ceiling: a value that would hold a gigabyte is refused without writing it out', () => {
		const member = gzipSync(new Uint8Array(64 * 1024 * 1024))
		const bomb = { encoding: PACKED_ENCODING, data: Buffer.concat(Array.from({ length: 16 }, () => member)).toString('base64') }
		const before = process.memoryUsage().rss
		expect(() => parseStoredArtifact(bomb)).toThrow(`it holds more than ${UNPACKED_CONTRACT_BYTES} bytes`)
		expect(process.memoryUsage().rss - before).toBeLessThan(256 * 1024 * 1024)
	})
})

describe('in workerd', () => {
	const CONFIG = `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
	services = [(name = "main", worker = .main)],
	sockets = [(name = "http", http = (), service = "main")],
);
const main :Workerd.Worker = (
	modules = [(name = "worker.mjs", esModule = embed "worker.mjs")],
	compatibilityDate = "2025-05-25",
	compatibilityFlags = ["nodejs_compat"],
);
`
	let server: WorkerdServer
	beforeAll(async () => {
		server = await serveWorkerd({ 'config.capnp': CONFIG, 'worker.mjs': bundleWorker(join(import.meta.dir, 'fixtures', 'packed-contract-worker.ts')) })
	}, 60_000)
	afterAll(() => server.stop())

	const send = async (contract: unknown): Promise<unknown> => {
		const response = await fetch(`http://${server.host}/`, { method: 'POST', body: JSON.stringify(contract) })
		if (!response.ok) throw new Error(`the Worker answered ${response.status}: ${server.output()}`)
		return response.json()
	}

	test('a contract packed in either runtime reads in the other, to the same digest', async () => {
		if (over.contract === null) throw new Error('no contract')
		const answer = z.object({ digest: z.string(), packed: z.unknown() }).parse(await send(packedOver))
		expect(answer.digest).toBe(contractDigest(over.contract))
		expect(contractDigest(parseStoredArtifact(answer.packed).contract)).toBe(contractDigest(over.contract))
	}, 60_000)

	test.each(UNREADABLE)('%s is refused with the same words', async (_, value, reason) => {
		expect(await send(value)).toEqual({ error: `the stored contract cannot be unpacked: ${reason}` })
	}, 60_000)
})
