// A Cloudflare application that keeps its data in Postgres through Hyperdrive (ADR-0065), in Control: the snapshot read
// records `storage: 'postgres'` from the static read of the root `fabrika.config.ts` and classifies the migrations in
// Postgres' dialect; an environment without it keeps its snapshot and digest byte for byte. The approval states where
// the data lives and that its backups are the cluster operator's, a data change on a protected environment waits for a
// person as on Zerops, and the deploy takes no backup of its own (ADR-0065 §10).

import type { AccessChangeDto } from '@fabrika/control-contract'
import { uuidv7 } from '@fabrika/platform'
import type { ControlProvider, ProviderDeployInput, ProviderDeployOutcome } from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import { ControlApiError } from '../api/domain'
import { completeApprovalUseCase } from '../approval/api'
import { classifyAccess } from '../approval/diff'
import { planCommitReader } from '../approval/plans/read'
import { parseClassification, type StoredClassification } from '../approval/publish'
import { readAccessSnapshot, type SnapshotReadOptions, SnapshotRefused } from '../approval/read'
import { type AccessSnapshot, approvedAccess, EMPTY_SNAPSHOT, parseSnapshot, serializeSnapshot, snapshotDigest } from '../approval/snapshot'
import type { ControlRepositories } from '../db'
import { executeDeploy, type RunDeps } from '../run-lifecycle'
import { VaultSecretResolver } from '../secret-resolver'
import { memoryCommits } from './helpers/commits'
import { createHarness } from './helpers/harness'
import { kitFiles, NOTES_MIGRATION } from './helpers/kit-contract'
import { makeFakeLock } from './helpers/lock'
import { mapRunLogs } from './helpers/run-logs'

const COMMIT = 'c'.repeat(40)
const ORIGIN = 'https://control.example.test'
const CLOUDFLARE = "import { defineApp } from '@fabrika/provider-cloudflare'\n"
const SQLITE_CONFIG = `${CLOUDFLARE}export default defineApp({ id: 'notes' })\n`
const POSTGRES_CONFIG = `${CLOUDFLARE}export default defineApp({ id: 'notes', database: { kind: 'postgres', provisioningSecret: 'NOTES_DB' } })\n`

const migrationFiles = (...migrations: readonly { name: string; sql: string }[]): Record<string, string> =>
	Object.fromEntries(migrations.map((migration) => [`db/migrations/${migration.name}`, migration.sql]))

const commitOf = (config: string | null, migrations = [NOTES_MIGRATION]): Record<string, string> => ({
	...kitFiles(),
	...migrationFiles(...migrations),
	...(config === null ? {} : { 'fabrika.config.ts': config }),
})

async function snapshotOf(files: Record<string, string>, options: SnapshotReadOptions = { dialect: 'sqlite' }): Promise<AccessSnapshot> {
	const commit = await memoryCommits(files).open({ repoUrl: 'github.com/acme/notes', commitSha: COMMIT, signal: new AbortController().signal })
	return readAccessSnapshot(commit, '', 'notes', options)
}

/** SQLite's table options: the object's SQLite admits them, Postgres refuses them. */
const STRICT_MIGRATION = { name: '20261012100000_kv.sql', sql: 'CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT) STRICT;\n' }

const DATA_LOSS_MIGRATION = { name: '20261117120000_drop_audit.sql', sql: 'DROP TABLE audit;\n' }

describe('the snapshot of a Cloudflare application on Postgres', () => {
	test('records the storage, and classifies the migrations in Postgres', async () => {
		const snapshot = await snapshotOf(commitOf(POSTGRES_CONFIG))
		expect(snapshot.storage).toBe('postgres')
		expect(approvedAccess(snapshot)?.storage).toBe('postgres')
		// The secret's name travels with it, outside the digest: it names where the deploy reads a credential, not access.
		expect(snapshot.provisioningSecret).toBe('NOTES_DB')
		expect(approvedAccess(snapshot)?.provisioningSecret).toBe('NOTES_DB')
		expect(parseSnapshot(serializeSnapshot(snapshot)).provisioningSecret).toBe('NOTES_DB')
		const { provisioningSecret: _name, ...unnamed } = snapshot
		expect(snapshotDigest(snapshot)).toBe(snapshotDigest(unnamed))
		expect(parseSnapshot(serializeSnapshot(snapshot)).storage).toBe('postgres')
		await expect(snapshotOf(commitOf(POSTGRES_CONFIG, [NOTES_MIGRATION, STRICT_MIGRATION]))).rejects.toEqual(
			new SnapshotRefused('migrations-refused', 1),
		)
		// The object's SQLite admits the same file.
		expect((await snapshotOf(commitOf(SQLITE_CONFIG, [NOTES_MIGRATION, STRICT_MIGRATION]))).migrations).toHaveLength(2)
	})

	test('an application without a database keeps its snapshot and digest byte for byte, config or none', async () => {
		const none = await snapshotOf(commitOf(null))
		for (const config of [SQLITE_CONFIG, `${CLOUDFLARE}export default defineApp(load())\n`]) {
			const read = await snapshotOf(commitOf(config))
			expect(read).not.toHaveProperty('storage')
			expect(serializeSnapshot(read)).toBe(serializeSnapshot(none))
			expect(snapshotDigest(read)).toBe(snapshotDigest(none))
		}
		expect(snapshotDigest(await snapshotOf(commitOf(POSTGRES_CONFIG)))).not.toBe(snapshotDigest(none))
	})

	test('a provider whose default is Postgres reads no storage, whatever the config says', async () => {
		const files = commitOf(POSTGRES_CONFIG)
		expect(await snapshotOf(files, { dialect: 'postgres' })).not.toHaveProperty('storage')
		expect(await snapshotOf(files, {})).not.toHaveProperty('storage')
	})

	test('a database the static read cannot settle refuses the read with a code, never the text', async () => {
		const unreadable = `${CLOUDFLARE}export default defineApp({ id: 'notes', database: { kind: 'postgres', provisioningSecret: process.env.X } })\n`
		await expect(snapshotOf(commitOf(unreadable))).rejects.toEqual(new SnapshotRefused('config-unreadable'))
	})
})

describe("the provisioning secret's name", () => {
	const named = (name: string) =>
		`${CLOUDFLARE}export default defineApp({ id: 'notes', database: { kind: 'postgres', provisioningSecret: '${name}' } })\n`
	// Each would be published and then fail `parseSnapshot` on every later path: the next deploy's baseline, the proxy
	// table, the IAM reconcile.
	const REFUSED = ['db-url', 'notes_db', 'FABRIKA_DB', `N${'A'.repeat(128)}`]

	test('a name the stored snapshot could not parse back is refused by the read, with a code', async () => {
		for (const name of REFUSED) {
			await expect(snapshotOf(commitOf(named(name)))).rejects.toEqual(new SnapshotRefused('config-unreadable'))
		}
		// The longest name the snapshot parses is read, and reads back.
		const longest = await snapshotOf(commitOf(named(`N${'A'.repeat(127)}`)))
		expect(parseSnapshot(serializeSnapshot(longest)).provisioningSecret).toBe(`N${'A'.repeat(127)}`)
	})

	test('a lowercase or an over-long name fails the run before anything is published or deployed', async () => {
		for (const name of ['db-url', `N${'A'.repeat(128)}`]) {
			const w = await world(commitOf(named(name)))
			const { runId, status, classification } = await deploy(w)
			expect(status).toBe('failed')
			expect(classification).toBeNull()
			expect((await w.db.runs.getRun(runId))?.snapshot_json).toBeNull()
			expect((await w.db.registry.getAppEnv('notes', 'prod'))?.published_snapshot_json).toBeNull()
			expect(w.deploys).toEqual([])
			const logs = [...w.logs.values()].join('\n')
			expect(logs).toContain('snapshot refused (config-unreadable, 1 problem)')
			expect(logs).not.toContain(name)
		}
	})
})

const facts = (changes: readonly AccessChangeDto[]) => changes.map(({ effect, line, review, rule }) => ({ effect, line, review, rule }))

describe('the approval of an environment on Postgres', () => {
	test('a first publication says, in one neutral line, where the data lives and whose backups there are', async () => {
		const candidate = await snapshotOf(commitOf(POSTGRES_CONFIG))
		const lines = facts(classifyAccess(EMPTY_SNAPSHOT, candidate).changes.filter((change) => change.rule === 'application.database'))
		expect(lines).toEqual([{
			effect: 'neutral',
			line:
				"The application keeps its data in Postgres through Hyperdrive, not in its Durable Object's SQLite: the platform takes no backup before it, because the environment's Postgres is its operator's, who keeps its backups, and Control serves no data operation of it",
			review: undefined,
			rule: 'application.database',
		}])
		// Neither a later deploy on Postgres nor an environment on its SQLite gets the line.
		expect(classifyAccess(candidate, candidate).changes).toEqual([])
		const sqlite = await snapshotOf(commitOf(SQLITE_CONFIG))
		expect(classifyAccess(EMPTY_SNAPSHOT, sqlite).changes.filter((change) => change.rule === 'application.database')).toEqual([])
		// No data moves between two stores: a change back is refused before anything classifies, and no line describes one.
		expect(classifyAccess(candidate, sqlite).changes.filter((change) => change.rule === 'application.database')).toEqual([])
	})

	test("a data change is a closer-review line that names the operator's backups; on SQLite it does not", async () => {
		const lineOf = async (config: string): Promise<string[]> => {
			const before = await snapshotOf(commitOf(config))
			const after = await snapshotOf(commitOf(config, [NOTES_MIGRATION, DATA_LOSS_MIGRATION]))
			return classifyAccess(before, after).changes.filter((change) => change.rule === 'migration.deletes-data').map((change) => change.line)
		}
		expect(await lineOf(POSTGRES_CONFIG)).toEqual([
			"Migration `20261117120000_drop_audit.sql` deletes data: drops table `audit` with every row; the platform takes no backup before it, because the environment's Postgres is its operator's, who keeps its backups",
		])
		expect(await lineOf(SQLITE_CONFIG)).toEqual(['Migration `20261117120000_drop_audit.sql` deletes data: drops table `audit` with every row'])
	})
})

interface World {
	readonly db: ControlRepositories
	readonly logs: Map<string, string>
	files: Record<string, string>
	readonly deploys: ProviderDeployInput[]
	/** What the provider answers the next deploys, in order; it succeeds once they are used up. */
	readonly outcomes: ProviderDeployOutcome[]
}

const ENVELOPE = JSON.stringify({ provider: 'harbor', version: 1, payload: {} })

/** A provider on the object's SQLite by default, with data operations at every release but none on Postgres, as Cloudflare's. */
function provider(w: World): ControlProvider {
	return {
		id: 'harbor',
		normalizeRegistration: (input) => input,
		applicationRoot: () => '',
		applicationDialect: 'sqlite',
		resolveSource: () => Promise.resolve({ commitSha: COMMIT }),
		opsChannel: (access) => access.storage !== 'postgres',
		dataOperations: (access) => access.storage !== 'postgres',
		environmentRemains: () => Promise.resolve('the Worker'),
		deploy: async (input) => {
			w.deploys.push(input)
			await input.events.externalId(`harbor-${w.deploys.length}`)
			return w.outcomes.shift() ?? { state: 'succeeded' }
		},
	}
}

function deps(w: World): RunDeps {
	return {
		repositories: w.db,
		provider: provider(w),
		secrets: new VaultSecretResolver({}),
		lock: makeFakeLock(w.db),
		queue: { send: () => Promise.resolve() },
		logs: mapRunLogs(w.logs),
		commits: { ...memoryCommits(), open: (input) => memoryCommits(w.files).open(input) },
	}
}

async function world(files: Record<string, string>): Promise<World> {
	const { db } = createHarness()
	await db.registry.createApp({ id: 'notes', repoUrl: 'github.com/acme/notes' })
	// `prod` is protected from its creation; neither environment has a domain, so no barrier is installed.
	await db.registry.upsertAppEnv({
		appId: 'notes',
		env: 'prod',
		domain: null,
		namespaceId: null,
		provider: 'harbor',
		providerTargetJson: ENVELOPE,
		providerArtifactJson: ENVELOPE,
	})
	return { db, logs: new Map(), files, deploys: [], outcomes: [] }
}

async function deploy(
	w: World,
	runDeps: RunDeps = deps(w),
): Promise<{ readonly runId: string; readonly status: string; readonly classification: StoredClassification | null }> {
	const runId = uuidv7()
	await w.db.runs.createRun({ id: runId, appId: 'notes', env: 'prod', ref: 'refs/heads/main', trigger: 'manual', actor: 'user:test' })
	const { status } = await executeDeploy(runDeps, { runId })
	const stored = (await w.db.runs.getRun(runId))?.classification_json ?? null
	return { runId, status, classification: stored === null ? null : parseClassification(stored) }
}

async function approve(w: World, runId: string, classification: StoredClassification | null): Promise<void> {
	if (classification === null) throw new Error(`run ${runId} was not classified`)
	await completeApprovalUseCase({
		repositories: w.db,
		auth: {
			ok: true,
			principal: { id: 'p-ada', type: 'user', label: 'ada@example.test' },
			can: () => true,
			scopedTo: () => null,
			audit: () => Promise.resolve(),
		},
		queue: { send: () => Promise.resolve() },
		lock: makeFakeLock(w.db),
		request: new Request(`${ORIGIN}/api/rpc`, { method: 'POST', headers: { Origin: ORIGIN, 'Sec-Fetch-Site': 'same-origin' } }),
	}, { runId, decision: 'approve', candidateDigest: classification.candidateDigest, baselineDigest: classification.baselineDigest })
}

/** Deploys the world's commit to `prod`, approving it where it parks; answers how the run ended. */
async function approvedDeploy(w: World, runDeps: RunDeps = deps(w)): Promise<string> {
	const first = await deploy(w, runDeps)
	if (first.status !== 'awaiting_approval') return first.status
	await approve(w, first.runId, first.classification)
	return (await executeDeploy(runDeps, { runId: first.runId })).status
}

/** `approvedDeploy` of a commit whose deploy succeeds. */
async function publish(w: World): Promise<void> {
	expect(await approvedDeploy(w)).toBe('succeeded')
}

const publishedStorage = async (w: World): Promise<string | undefined> => {
	const row = await w.db.registry.getAppEnv('notes', 'prod')
	if (row?.published_snapshot_json == null) throw new Error('nothing is published')
	return parseSnapshot(row.published_snapshot_json).storage
}

describe('a data-changing migration on a protected environment on Postgres', () => {
	test('waits for a person, then deploys with no backup of the platform and says why', async () => {
		const w = await world(commitOf(POSTGRES_CONFIG))
		await publish(w)
		expect(w.deploys.at(-1)?.environment.access?.storage).toBe('postgres')

		w.files = commitOf(POSTGRES_CONFIG, [NOTES_MIGRATION, DATA_LOSS_MIGRATION])
		const parked = await deploy(w)
		expect(parked.status).toBe('awaiting_approval')
		await approve(w, parked.runId, parked.classification)
		expect((await executeDeploy(deps(w), { runId: parked.runId })).status).toBe('succeeded')
		const deployed = w.deploys.at(-1)
		expect(deployed?.backupBeforeMigrations).toBeUndefined()
		expect([...w.logs.values()].join('\n')).toContain(
			"`20261117120000_drop_audit.sql` may change stored data; the environment's Postgres is its operator's, who keeps its backups: Control takes none before it",
		)
	})

	test('a variable named like the provisioning secret refuses the run before it publishes, naming no value', async () => {
		const w = await world(commitOf(POSTGRES_CONFIG))
		await w.db.registry.upsertAppVar({ appId: 'notes', env: 'prod', name: 'NOTES_DB', value: 'postgres://owner:hunter2@db/notes' })
		const { status, classification } = await deploy(w)
		expect(status).toBe('failed')
		// Refused before classification and publication: no person was asked, and the proxy and IAM serve nothing new.
		expect(classification).toBeNull()
		expect((await w.db.registry.getAppEnv('notes', 'prod'))?.published_snapshot_json).toBeNull()
		expect(w.deploys).toEqual([])
		const logs = [...w.logs.values()].join('\n')
		expect(logs).toContain("environment `prod` has a variable `NOTES_DB`, the name its database's provisioning URL is read from")
		expect(logs).not.toContain('hunter2')
	})

	test('on a published Postgres environment, a variable set since keeps the publication as it was', async () => {
		const w = await world(commitOf(POSTGRES_CONFIG))
		await publish(w)
		const before = await w.db.registry.getAppEnv('notes', 'prod')
		await w.db.registry.upsertAppVar({ appId: 'notes', env: 'prod', name: 'NOTES_DB', value: 'postgres://owner:hunter2@db/notes' })
		w.files = commitOf(POSTGRES_CONFIG, [NOTES_MIGRATION, { name: '20261201000000_tags.sql', sql: 'CREATE TABLE tags (id TEXT PRIMARY KEY);\n' }])
		const { status } = await deploy(w)
		expect(status).toBe('failed')
		const after = await w.db.registry.getAppEnv('notes', 'prod')
		expect(after?.published_snapshot_json).toBe(before?.published_snapshot_json)
		expect(after?.published_run_id).toBe(before?.published_run_id)
		expect(w.deploys).toHaveLength(1)
		expect([...w.logs.values()].join('\n')).not.toContain('hunter2')
	})

	test('a commit that adds Postgres to a published SQLite environment is read statically and refused before it publishes', async () => {
		const w = await world(commitOf(SQLITE_CONFIG))
		await publish(w)
		const before = await w.db.registry.getAppEnv('notes', 'prod')
		expect(before?.published_snapshot_json).not.toBeNull()
		expect(w.deploys).toHaveLength(1)
		expect(w.deploys[0]?.environment.access?.storage).toBeUndefined()

		// The same application, its config now naming Postgres: the static read finds the storage in the commit.
		w.files = commitOf(POSTGRES_CONFIG)
		const { runId, status, classification } = await deploy(w)
		expect(status).toBe('failed')
		expect(classification).toBeNull()
		const stored = (await w.db.runs.getRun(runId))?.snapshot_json ?? null
		expect(stored === null ? null : parseSnapshot(await w.db.runs.document(stored)).storage).toBe('postgres')
		const after = await w.db.registry.getAppEnv('notes', 'prod')
		expect(after?.published_snapshot_json).toBe(before?.published_snapshot_json)
		expect(after?.published_run_id).toBe(before?.published_run_id)
		expect(w.deploys).toHaveLength(1)
		expect([...w.logs.values()].join('\n')).toContain(
			"environment `prod` keeps its data in its provider's default storage, and this commit's snapshot names `postgres` storage: an environment's storage never changes once a run of it deployed",
		)
	})

	test('an environment whose every deploy stopped before it changed anything takes the storage of its next commit, until a run of it deploys', async () => {
		// A platform that cannot read `database` publishes the first commit without a storage, and its build then fails.
		const w = await world(commitOf(SQLITE_CONFIG))
		w.outcomes.push({ state: 'failed', untouched: true })
		expect(await approvedDeploy(w)).toBe('failed')
		expect(await publishedStorage(w)).toBeUndefined()

		// Upgraded, Control reads the same choice: a plan and the deploy take it, and the next deploy may fail too.
		w.files = commitOf(POSTGRES_CONFIG)
		const app = await w.db.registry.getApp('notes')
		const appEnv = await w.db.registry.getAppEnv('notes', 'prod')
		if (app === null || appEnv === null) throw new Error('the world has no prod')
		const read = planCommitReader({ repositories: w.db, provider: provider(w), commits: deps(w).commits ?? memoryCommits() })
		expect((await read(app, appEnv, COMMIT)).storage).toBe('postgres')
		w.outcomes.push({ state: 'failed', untouched: true })
		expect(await approvedDeploy(w)).toBe('failed')
		expect(await publishedStorage(w)).toBe('postgres')
		expect([...w.logs.values()].join('\n')).toContain(
			"environment `prod` changes from its provider's default storage to `postgres` storage, which it may because every deploy of it stopped before it changed anything; what a failed deploy already created for the earlier storage stays at the provider, neither moved nor deleted",
		)

		// Back to the default, as nothing deployed yet, and forward again: this one deploys, and from here on it stays.
		w.files = commitOf(SQLITE_CONFIG)
		w.outcomes.push({ state: 'failed', untouched: true })
		expect(await approvedDeploy(w)).toBe('failed')
		expect(await publishedStorage(w)).toBeUndefined()
		w.files = commitOf(POSTGRES_CONFIG)
		await publish(w)
		expect(w.deploys.at(-1)?.environment.access?.storage).toBe('postgres')
		w.files = commitOf(SQLITE_CONFIG)
		expect(await approvedDeploy(w)).toBe('failed')
		expect(await publishedStorage(w)).toBe('postgres')
		// Refused before the provider was asked: the fifth commit is the only one it never saw.
		expect(w.deploys).toHaveLength(4)
	})

	test('a failed deploy that did not report that it changed nothing keeps the storage: its version may serve', async () => {
		const w = await world(commitOf(SQLITE_CONFIG))
		w.outcomes.push({ state: 'failed' })
		expect(await approvedDeploy(w)).toBe('failed')
		w.files = commitOf(POSTGRES_CONFIG)
		expect(await approvedDeploy(w)).toBe('failed')
		expect(await publishedStorage(w)).toBeUndefined()
		expect(w.deploys).toHaveLength(1)
		expect([...w.logs.values()].join('\n')).toContain('or failed without reporting that it changed nothing')
	})

	test('a suspended environment keeps its storage, though nothing of it deployed', async () => {
		const w = await world(commitOf(POSTGRES_CONFIG))
		w.outcomes.push({ state: 'failed', untouched: true })
		expect(await approvedDeploy(w)).toBe('failed')
		expect(await w.db.registry.setAppEnvSuspension('notes', 'prod', { at: 1, fromMode: null }, null)).not.toBeNull()
		w.files = commitOf(SQLITE_CONFIG)
		expect(await approvedDeploy(w)).toBe('failed')
		expect(await publishedStorage(w)).toBe('postgres')
		expect(w.deploys).toHaveLength(1)
		expect([...w.logs.values()].join('\n')).toContain('a suspended environment keeps its storage; resume it first')
	})

	test('a run whose provider deploy succeeded keeps the storage, though a later step failed the run', async () => {
		const w = await world(commitOf(SQLITE_CONFIG))
		const rejecting: RunDeps = { ...deps(w), iamSchema: { apply: () => Promise.reject(new Error('IAM is down')) } }
		expect(await approvedDeploy(w, rejecting)).toBe('failed')
		// The Worker of that run serves on its object's SQLite and may hold rows.
		expect(w.deploys).toHaveLength(1)
		w.files = commitOf(POSTGRES_CONFIG)
		expect(await approvedDeploy(w)).toBe('failed')
		expect(await publishedStorage(w)).toBeUndefined()
		expect(w.deploys).toHaveLength(1)
	})

	test('the runs of a deleted environment of the same name do not count', async () => {
		const w = await world(commitOf(SQLITE_CONFIG))
		await publish(w)
		const row = await w.db.registry.getAppEnv('notes', 'prod')
		if (row === null) throw new Error('the world has no prod')
		expect(await w.db.runs.mayHaveServed(row)).toBe(true)
		expect(await w.db.runs.mayHaveServed({ ...row, created_at: row.created_at + 3600 })).toBe(false)
		expect(await w.db.runs.mayHaveServed({ ...row, env: 'stage' })).toBe(false)
	})

	test('a plan of a commit that changes the storage is refused in the words the deploy refuses it with', async () => {
		const w = await world(commitOf(SQLITE_CONFIG))
		await publish(w)
		const app = await w.db.registry.getApp('notes')
		const appEnv = await w.db.registry.getAppEnv('notes', 'prod')
		if (app === null || appEnv === null) throw new Error('the world has no prod')
		const read = planCommitReader({ repositories: w.db, provider: provider(w), commits: deps(w).commits ?? memoryCommits() })
		// The published commit itself plans as before.
		expect((await read(app, appEnv, COMMIT)).storage).toBeUndefined()
		w.files = commitOf(POSTGRES_CONFIG)
		const refused = await read(app, appEnv, COMMIT).then(() => null, (error: unknown) => error)
		expect(refused).toBeInstanceOf(ControlApiError)
		expect(refused instanceof ControlApiError ? [refused.httpStatus, refused.message] : null).toEqual([
			409,
			"the commit cannot be planned: environment `prod` keeps its data in its provider's default storage, and this commit's snapshot names `postgres` storage: an environment's storage never changes once a run of it deployed, or failed without reporting that it changed nothing (a platform release that cannot read the commit's storage reads the provider's default; upgrade the platform), so deploy a change of storage to a new environment",
		])
	})

	test('on the SQLite of the same provider, without an installed barrier, the deploy is still refused', async () => {
		const w = await world(commitOf(SQLITE_CONFIG))
		await publish(w)
		w.files = commitOf(SQLITE_CONFIG, [NOTES_MIGRATION, DATA_LOSS_MIGRATION])
		const parked = await deploy(w)
		expect(parked.status).toBe('awaiting_approval')
		await approve(w, parked.runId, parked.classification)
		expect((await executeDeploy(deps(w), { runId: parked.runId })).status).toBe('failed')
		expect([...w.logs.values()].join('\n')).toContain(
			'Control backs up this environment before a migration only once the version running holds the backup barrier',
		)
	})
})
