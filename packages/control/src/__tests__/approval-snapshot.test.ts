import {
	canonicalArtifactJson,
	canonicalizeArtifact,
	canonicalJson,
	type ContractArtifact,
	contractDigest,
	type SchemaShape,
	sha256Hex,
} from '@fabrika/auth-core'
import { describe, expect, test } from 'bun:test'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import { PACKED_ENCODING } from '../approval/packed-contract'
import {
	type AccessSnapshot,
	approvedProviderAccess,
	approvedSnapshot,
	EMPTY_SNAPSHOT,
	parseSnapshot,
	serializePublished,
	serializeSnapshot,
	snapshotDigest,
	STORED_SNAPSHOT_BYTES,
} from '../approval/snapshot'

const MIGRATIONS = [{ name: '20260101000000_init.sql', checksum: 'a'.repeat(64) }]

/** A snapshot an application without a contract published before those were refused: its gates and IAM schema. */
const ARTIFACT_PUBLICATION = JSON.stringify({
	version: 1,
	contract: null,
	migrations: MIGRATIONS,
	checker: '0.0.1',
	artifact: {
		gates: { rules: [{ path: '/*', kind: 'human' }] },
		schema: { scopes: [], actions: [{ action: 'notes.read' }], roles: { reader: { name: 'Reader', permissions: ['notes.read'] } } },
	},
})

const published = (snapshotJson: string | null) => ({
	app_id: 'notes',
	env: 'prod',
	published_run_id: snapshotJson === null ? null : 'run-1',
	published_snapshot_json: snapshotJson,
	generation: 4,
})

describe('a stored snapshot after applications without a contract are refused', () => {
	test('a publication that holds artifact access approves nothing: it reads as the empty baseline', () => {
		const active = approvedSnapshot(published(ARTIFACT_PUBLICATION))
		expect(active).toEqual({ runId: null, generation: 4, snapshot: EMPTY_SNAPSHOT })
		expect(approvedProviderAccess(published(ARTIFACT_PUBLICATION))).toEqual({})
	})

	test('the empty unpublished baseline stays valid', () => {
		expect(approvedSnapshot(published(null))).toEqual({ runId: null, generation: 4, snapshot: EMPTY_SNAPSHOT })
		expect(approvedProviderAccess(published(null))).toEqual({})
	})

	test("a run's stored snapshot parses with its artifact access dropped", () => {
		expect(parseSnapshot(ARTIFACT_PUBLICATION)).toEqual({ version: 1, contract: null, migrations: MIGRATIONS, checker: '0.0.1' })
	})

	test('a publication whose e-mail wording IAM no longer sends stays readable, with the digest it was approved under', () => {
		const contract: ContractArtifact = { ...notesArtifact, mail: { reset: { en: { subject: 'Reset', text: 'See other.example ({{actionUrl}})' } } } }
		const active = approvedSnapshot(published(JSON.stringify({ version: 1, contract, migrations: MIGRATIONS, checker: '0.0.1' })))
		expect(active.snapshot.contract).toEqual(contract)
		expect(snapshotDigest(active.snapshot)).toBe(snapshotDigest({ version: 1, contract, migrations: MIGRATIONS, checker: '0.0.1' }))
	})

	test('a contract publication stored with `artifact: null` stays approved, with the same digest it was approved under', () => {
		const stored = JSON.stringify({ version: 1, contract: notesArtifact, migrations: MIGRATIONS, checker: '0.0.1', artifact: null })
		const active = approvedSnapshot(published(stored))
		expect(active.runId).toBe('run-1')
		expect(active.snapshot.contract).toEqual(notesArtifact)
		expect(approvedProviderAccess(published(stored)).access?.contract).toEqual(notesArtifact)
		// The digest formula from before: the trailing `null` was the artifact access of a contract snapshot.
		const before = `sha256:${sha256Hex(`${canonicalArtifactJson(notesArtifact)}\n${canonicalJson(MIGRATIONS)}\nnull`)}`
		expect(snapshotDigest(active.snapshot)).toBe(before)
	})

	test('a snapshot is stored without the artifact key', () => {
		expect(JSON.parse(serializeSnapshot(EMPTY_SNAPSHOT))).toEqual({ version: 1, contract: null, migrations: [], checker: '' })
	})
})

describe('a snapshot whose plain form does not fit a row', () => {
	const text: SchemaShape = {
		type: 'string',
		format: null,
		minLength: null,
		maxLength: null,
		pattern: null,
		startsWith: null,
		endsWith: null,
		includes: null,
	}
	const wide: SchemaShape = { type: 'object', fields: Object.fromEntries(Array.from({ length: 6000 }, (_, index) => [`field${index}`, text])) }
	const large: ContractArtifact = {
		...notesArtifact,
		endpoints: notesArtifact.endpoints.map((row) => row.kind === 'query' ? { ...row, output: wide } : row),
	}
	const snapshot: AccessSnapshot = { version: 1, contract: large, migrations: MIGRATIONS, checker: '0.0.1' }

	test('is stored packed, and reads back to the same contract and digests', () => {
		expect(JSON.stringify({ ...snapshot }).length).toBeGreaterThan(STORED_SNAPSHOT_BYTES)
		const stored = serializeSnapshot(snapshot)
		expect(new TextEncoder().encode(stored).length).toBeLessThanOrEqual(STORED_SNAPSHOT_BYTES)
		expect(JSON.parse(stored).contract.encoding).toBe(PACKED_ENCODING)
		const read = parseSnapshot(stored)
		expect(read.contract).toEqual(canonicalizeArtifact(large))
		expect(read.contract === null ? null : contractDigest(read.contract)).toBe(contractDigest(large))
		expect(snapshotDigest(read)).toBe(snapshotDigest(snapshot))
	})

	test('one that fits keeps the plain form an older Control reads', () => {
		const stored = serializeSnapshot({ ...snapshot, contract: notesArtifact })
		expect(JSON.parse(stored).contract).toEqual(notesArtifact)
	})
})

describe('the storage of a snapshot', () => {
	const FRAMEWORK = '0.9.0'
	const base: AccessSnapshot = {
		version: 1,
		contract: notesArtifact,
		migrations: MIGRATIONS,
		databaseCode: [{ kind: 'function', object: 'touch', file: '20260101000000_init.sql', line: 3 }],
		sqlStatements: [{ file: 'src/notes.ts', line: 12, digest: 'b'.repeat(64) }],
		checker: FRAMEWORK,
		framework: FRAMEWORK,
	}
	const postgres: AccessSnapshot = { ...base, storage: 'postgres' }

	test('a snapshot without it keeps the digest it had before the field existed', () => {
		// Pinned from the release before the field: a change here changes the digest every stored approval names.
		expect(snapshotDigest(base)).toBe('sha256:648a13061cf1f7f59d53af74823ac19b9012f5c960bd9a692aae860ba4007ec1')
		expect(snapshotDigest(parseSnapshot(serializeSnapshot(base)))).toBe(snapshotDigest(base))
	})

	test('a snapshot without it is stored and read back without the key', () => {
		expect('storage' in JSON.parse(serializeSnapshot(base))).toBe(false)
		expect('storage' in parseSnapshot(serializeSnapshot(base))).toBe(false)
	})

	test('a snapshot with it reads back with it, and its digest covers it', () => {
		const read = parseSnapshot(serializeSnapshot(postgres))
		expect(read).toEqual(postgres)
		expect(snapshotDigest(read)).toBe(snapshotDigest(postgres))
		expect(snapshotDigest(postgres)).not.toBe(snapshotDigest(base))
	})

	test('the publication keeps it, so the published baseline digests as the approved run did', () => {
		const published = parseSnapshot(serializePublished(postgres))
		expect(published.storage).toBe('postgres')
		expect(snapshotDigest(published)).toBe(snapshotDigest(postgres))
	})

	test('a storage other than postgres is refused', () => {
		const stored = JSON.parse(serializeSnapshot(base))
		expect(() => parseSnapshot(JSON.stringify({ ...stored, storage: 'sqlite' }))).toThrow()
		expect(() => parseSnapshot(JSON.stringify({ ...stored, storage: null }))).toThrow()
	})

	test('the approved access passes it to the provider only when present', () => {
		const stored = (snapshot: AccessSnapshot) => approvedProviderAccess(published(serializePublished(snapshot))).access
		expect(stored(postgres)?.storage).toBe('postgres')
		const sqlite = stored(base)
		expect(sqlite !== undefined && 'storage' in sqlite).toBe(false)
	})

	test('the provisioning secret of a Postgres snapshot reads back and stays out of the digest', () => {
		const named: AccessSnapshot = { ...postgres, provisioningSecret: 'DATABASE_URL' }
		const read = parseSnapshot(serializeSnapshot(named))
		expect(read.provisioningSecret).toBe('DATABASE_URL')
		expect(snapshotDigest(read)).toBe(snapshotDigest(postgres))
		expect(parseSnapshot(serializePublished(named)).provisioningSecret).toBe('DATABASE_URL')
		expect(approvedProviderAccess(published(serializePublished(named))).access?.provisioningSecret).toBe('DATABASE_URL')
		const stored = JSON.parse(serializeSnapshot(base))
		expect(() => parseSnapshot(JSON.stringify({ ...stored, provisioningSecret: 'database url' }))).toThrow()
	})
})
