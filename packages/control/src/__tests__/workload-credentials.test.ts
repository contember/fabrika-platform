// The workload keys of an application environment (ADR-0022 "Principal kinds"): reconciled from the approved contract,
// one per job and webhook, sealed in the vault, rotated before IAM stops honouring them, and forgotten with the
// workload.

import { type ContractArtifact, MAX_KEY_LIFETIME_SECONDS, workloadKeyVariable } from '@fabrika/auth-core'
import { SqlDeployLocks } from '@fabrika/platform'
import { describe, expect, test } from 'bun:test'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import { acquireLease } from '../lease'
import { Vault } from '../vault'
import {
	type CredentialKind,
	declaredWorkloads,
	VaultWorkloadCredentials,
	WORKLOAD_KEY_ROTATE_BELOW_SECONDS,
	type WorkloadKeyIssuer,
	workloadKeyPurpose,
} from '../workload-credentials'
import { createHarness, queryRows } from './helpers/harness'

const KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(5)))
/** The notes contract with its jobs and webhook, and no import. */
const workloadsOnly: ContractArtifact = { ...notesArtifact, imports: {} }
const T0 = 1_800_000_000

/**
 * IAM's issuance as `workloads.issueKey` does it: keys are numbered, and an issuance that keeps key k revokes every key
 * numbered below k and every key issued on top of one numbered below k; one that keeps nothing revokes nothing. A
 * workload is its application and its kind and name, as IAM keys it.
 */
class RecordingIssuer implements WorkloadKeyIssuer {
	readonly issued: { app: string; kind: string; name: string; expiresAt: number; keep: string | null }[] = []
	readonly revoked: { app: string; kind: string; name: string; through: string }[] = []
	/** Live credential id → its workload. */
	readonly valid = new Map<string, string>()
	/** Every credential id → its number and its parent's. */
	readonly numbers = new Map<string, { readonly seq: number; readonly parent: number | null }>()
	failRevoke = false

	issue(input: { app: string; kind: CredentialKind; name: string; expiresAt: number; keep: string | null }) {
		this.issued.push({ ...input })
		const workload = `${input.app}/${input.kind}:${input.name}`
		const credentialId = `${input.kind}:${input.name}:${this.issued.length}`
		const kept = input.keep === null ? undefined : this.numbers.get(input.keep)
		if (kept !== undefined) {
			for (const [id, of] of [...this.valid]) {
				const number = this.numbers.get(id)
				if (of !== workload || id === input.keep || number === undefined) continue
				if (number.seq < kept.seq || (number.parent !== null && number.parent < kept.seq)) this.valid.delete(id)
			}
		}
		this.numbers.set(credentialId, { seq: this.issued.length, parent: kept?.seq ?? null })
		this.valid.set(credentialId, workload)
		return Promise.resolve({ key: `px_${input.kind}_${input.name}_${this.issued.length}`, credentialId, expiresAt: input.expiresAt })
	}

	revoke(input: { app: string; kind: CredentialKind; name: string; through: string }) {
		if (this.failRevoke) return Promise.reject(new Error('IAM could not be asked'))
		this.revoked.push({ ...input })
		const bound = this.numbers.get(input.through)
		for (const [id, of] of [...this.valid]) {
			const number = this.numbers.get(id)
			if (of === `${input.app}/${input.kind}:${input.name}` && bound !== undefined && number !== undefined && number.seq <= bound.seq) {
				this.valid.delete(id)
			}
		}
		return Promise.resolve()
	}
}

async function setup() {
	const harness = createHarness()
	const { registry, workloadCredentials } = harness.repositories
	await registry.createApp({ id: 'notes', repoUrl: 'github.com/acme/notes' })
	await registry.upsertAppEnv({
		appId: 'notes',
		env: 'prod',
		namespaceId: null,
		provider: 'test',
		providerTargetJson: '{}',
		providerArtifactJson: '{}',
	})
	const vault = await Vault.create(harness.d1, KEY)
	const issuer = new RecordingIssuer()
	const clock = { now: T0 }
	const credentials = new VaultWorkloadCredentials(workloadCredentials, () => Promise.resolve(vault), issuer, () => clock.now)
	const locks = new SqlDeployLocks(harness.d1)
	const lease = await acquireLease(locks, 'notes:prod')
	if (lease === null) throw new Error('the environment lease is free')
	const fence = () => lease.fence()
	return {
		harness,
		issuer,
		clock,
		credentials,
		vault,
		locks,
		lease,
		fence,
		held: { fence, signal: lease.signal },
		additive: { additive: true, fence, signal: lease.signal },
	}
}

describe('VaultWorkloadCredentials', () => {
	test('issues one key per job and webhook of the approved contract, for its <app>@<env>, at the longest lifetime', async () => {
		const { issuer, credentials, held } = await setup()
		const handed = await credentials.reconcile('notes', 'prod', workloadsOnly, held)
		expect(handed.variables).toEqual({
			FABRIKA_JOB_PURGE_DELETED_KEY: 'px_job_purgeDeleted_1',
			FABRIKA_WEBHOOK_GITHUB_KEY: 'px_webhook_github_2',
		})
		expect(handed.slots).toEqual([
			{ kind: 'job', name: 'purgeDeleted', variables: ['FABRIKA_JOB_PURGE_DELETED_KEY'] },
			{ kind: 'webhook', name: 'github', variables: ['FABRIKA_WEBHOOK_GITHUB_KEY'] },
		])
		expect(issuer.issued).toEqual([
			{ app: 'notes@prod', kind: 'job', name: 'purgeDeleted', expiresAt: T0 + MAX_KEY_LIFETIME_SECONDS, keep: null },
			{ app: 'notes@prod', kind: 'webhook', name: 'github', expiresAt: T0 + MAX_KEY_LIFETIME_SECONDS, keep: null },
		])
	})

	test('answers the recorded key while it is fresh, and rotates it once less than half its lifetime is left', async () => {
		const { harness, issuer, clock, credentials, held } = await setup()
		const first = (await credentials.reconcile('notes', 'prod', workloadsOnly, held)).variables
		clock.now = T0 + MAX_KEY_LIFETIME_SECONDS - WORKLOAD_KEY_ROTATE_BELOW_SECONDS - 1
		expect((await credentials.reconcile('notes', 'prod', workloadsOnly, held)).variables).toEqual(first)
		expect(issuer.issued).toHaveLength(2)
		clock.now += 2
		const rotated = (await credentials.reconcile('notes', 'prod', workloadsOnly, held)).variables
		expect(rotated['FABRIKA_JOB_PURGE_DELETED_KEY']).toBe('px_job_purgeDeleted_3')
		expect(issuer.issued).toHaveLength(4)
		// The rotated keys replaced their vault rows: two rows, one per workload.
		expect(queryRows(harness.sqlite, 'SELECT label FROM vault ORDER BY label').map((row) => row['label'])).toEqual([
			'platform:workload-key:notes@prod:job:purgeDeleted',
			'platform:workload-key:notes@prod:webhook:github',
		])
	})

	test('a rotation whose record fails keeps the active key valid, and the rotation that keeps its retry revokes the orphan', async () => {
		const { harness, issuer, clock, vault, held } = await setup()
		const records = harness.repositories.workloadCredentials
		let failNextPut = false
		const flaky = new VaultWorkloadCredentials(
			{
				list: (appId, env) => records.list(appId, env),
				drop: (row, fence, at) => records.drop(row, fence, at),
				listRevocations: (of) => records.listRevocations(of),
				deleteRevocation: (revocation) => records.deleteRevocation(revocation),
				markHandedBy: (appId, env, kind, name, credentialId, run) => records.markHandedBy(appId, env, kind, name, credentialId, run),
				confirm: (appId, env, kind, name, credentialId) => records.confirm(appId, env, kind, name, credentialId),
				referencesVaultRow: (ref) => records.referencesVaultRow(ref),
				put: (row, replaces, fence) => {
					if (failNextPut) {
						failNextPut = false
						return Promise.reject(new Error('the database went away'))
					}
					return records.put(row, replaces, fence)
				},
			},
			() => Promise.resolve(vault),
			issuer,
			() => clock.now,
		)
		const first = (await flaky.reconcile('notes', 'prod', workloadsOnly, held)).variables
		const active = 'job:purgeDeleted:1'
		clock.now = T0 + MAX_KEY_LIFETIME_SECONDS
		failNextPut = true
		await expect(flaky.reconcile('notes', 'prod', workloadsOnly, held)).rejects.toThrow('the database went away')
		// B (job 3) was issued and not recorded; A is still the active key, and still valid.
		expect(issuer.valid.has(active)).toBe(true)
		expect(issuer.valid.has('job:purgeDeleted:3')).toBe(true)
		const retried = (await flaky.reconcile('notes', 'prod', workloadsOnly, held)).variables
		expect(issuer.issued.map((entry) => entry.keep)).toEqual([null, null, active, active, 'webhook:github:2'])
		expect(issuer.valid.has(active)).toBe(true)
		expect(retried['FABRIKA_JOB_PURGE_DELETED_KEY']).not.toBe(first['FABRIKA_JOB_PURGE_DELETED_KEY'])
		// The orphan was issued on top of A, like the recorded retry: only the issuance that keeps the retry revokes it.
		clock.now += MAX_KEY_LIFETIME_SECONDS
		await flaky.reconcile('notes', 'prod', workloadsOnly, held)
		expect(issuer.valid.has('job:purgeDeleted:3')).toBe(false)
		expect(issuer.valid.has(active)).toBe(false)
		// The failed attempt left no vault row behind: one per workload.
		expect(queryRows(harness.sqlite, 'SELECT label FROM vault')).toHaveLength(2)
	})

	test('a writer that lost the lease records nothing: its key and vault copy are orphans, and the record stands', async () => {
		const { harness, issuer, clock, credentials, held, lease } = await setup()
		await credentials.reconcile('notes', 'prod', workloadsOnly, held)
		const before = queryRows(harness.sqlite, 'SELECT kind, credential_id FROM app_env_workload_credentials ORDER BY kind')
		clock.now = T0 + MAX_KEY_LIFETIME_SECONDS
		const stale = { fence: () => ({ holder: 'a holder that lost the lease', nowMs: Date.now() }), signal: lease.signal }
		await expect(credentials.reconcile('notes', 'prod', workloadsOnly, stale)).rejects.toThrow('was replaced while it was issued')
		expect(issuer.issued).toHaveLength(3)
		expect(queryRows(harness.sqlite, 'SELECT kind, credential_id FROM app_env_workload_credentials ORDER BY kind')).toEqual(before)
		expect(queryRows(harness.sqlite, 'SELECT label FROM vault')).toHaveLength(2)
	})

	test('stores only vault refs, and the vault only ciphertext', async () => {
		const { harness, credentials, held } = await setup()
		const keys = (await credentials.reconcile('notes', 'prod', workloadsOnly, held)).variables
		const stored = JSON.stringify([
			...queryRows(harness.sqlite, 'SELECT * FROM app_env_workload_credentials'),
			...queryRows(harness.sqlite, 'SELECT * FROM vault'),
		])
		for (const key of Object.values(keys)) {
			expect(stored).not.toContain(key)
		}
	})

	test('keeps the record of a workload the contract no longer declares until a deploy without it succeeds', async () => {
		const { harness, issuer, credentials, held, fence } = await setup()
		await credentials.reconcile('notes', 'prod', workloadsOnly, held)
		const withoutJobs: ContractArtifact = { ...workloadsOnly, jobs: {} }
		const handed = await credentials.reconcile('notes', 'prod', withoutJobs, held)
		expect(Object.keys(handed.variables)).toEqual(['FABRIKA_WEBHOOK_GITHUB_KEY'])
		// The running version may still read the job's key until this deploy's provider succeeds.
		expect(queryRows(harness.sqlite, 'SELECT name FROM app_env_workload_credentials ORDER BY name')).toHaveLength(2)
		await credentials.retire('notes', 'prod', handed.slots, fence)
		expect(queryRows(harness.sqlite, 'SELECT name FROM app_env_workload_credentials')).toEqual([{ name: 'github' }])
		expect(queryRows(harness.sqlite, 'SELECT label FROM vault').map((row) => row['label'])).toEqual([
			'platform:workload-key:notes@prod:webhook:github',
		])
		const none = await credentials.reconcile('notes', 'prod', null, held)
		expect(none).toEqual({ variables: {}, expiresAt: null, slots: [] })
		await credentials.retire('notes', 'prod', none.slots, fence)
		expect(queryRows(harness.sqlite, 'SELECT * FROM app_env_workload_credentials')).toEqual([])
		expect(queryRows(harness.sqlite, 'SELECT * FROM vault')).toEqual([])
		expect(issuer.issued).toHaveLength(2)
		// A job's key is IAM's to revoke, once the reconciled schema no longer declares the job.
		expect(issuer.revoked).toEqual([])
	})

	test('a retire that lost the lease drops nothing', async () => {
		const { harness, credentials, held } = await setup()
		await credentials.reconcile('notes', 'prod', workloadsOnly, held)
		const stale = () => ({ holder: 'a holder that lost the lease', nowMs: Date.now() })
		await expect(credentials.retire('notes', 'prod', [], stale)).rejects.toThrow('the lease was lost')
		expect(queryRows(harness.sqlite, 'SELECT name FROM app_env_workload_credentials')).toHaveLength(2)
		expect(queryRows(harness.sqlite, 'SELECT label FROM vault')).toHaveLength(2)
	})

	test('the sweep deletes an old vault copy no record names, under its environment lease, and keeps the recorded ones and a fresh one', async () => {
		const { harness, credentials, vault, locks, lease, held } = await setup()
		await credentials.reconcile('notes', 'prod', workloadsOnly, held)
		const purpose = workloadKeyPurpose('notes', 'prod', 'job', 'gone')
		await vault.putSecret(purpose.scope, purpose.label, 'px_orphan')
		const sealedAt = Math.floor(Date.now() / 1000)
		// A run holds the environment: its issuance may be on its way to recording the copy.
		expect(await credentials.sweepOrphanedCopies(sealedAt + 60, locks)).toBe(0)
		await lease.release()
		expect(await credentials.sweepOrphanedCopies(sealedAt - 60, locks)).toBe(0)
		expect(await credentials.sweepOrphanedCopies(sealedAt + 60, locks)).toBe(1)
		expect(queryRows(harness.sqlite, 'SELECT label FROM vault ORDER BY label').map((row) => row['label'])).toEqual([
			'platform:workload-key:notes@prod:job:purgeDeleted',
			'platform:workload-key:notes@prod:webhook:github',
		])
	})

	test('the sweep leases the environment a label names even with a colon in its name, and skips a label that names two', async () => {
		const { harness, credentials, vault, locks, lease } = await setup()
		await harness.repositories.registry.upsertAppEnv({
			appId: 'notes',
			env: 'prod:blue',
			namespaceId: null,
			provider: 'test',
			providerTargetJson: '{}',
			providerArtifactJson: '{}',
		})
		await lease.release()
		const blue = await acquireLease(locks, 'notes:prod:blue')
		if (blue === null) throw new Error('the environment lease is free')
		const orphan = workloadKeyPurpose('notes', 'prod:blue', 'job', 'gone')
		await vault.putSecret(orphan.scope, orphan.label, 'px_orphan')
		// `notes@prod:job:job:x` reads as the job `job:x` of `prod` and as the job `x` of `prod:job`.
		const ambiguous = workloadKeyPurpose('notes', 'prod:job', 'job', 'x')
		await vault.putSecret(ambiguous.scope, ambiguous.label, 'px_ambiguous')
		const after = Math.floor(Date.now() / 1000) + 60
		// A run holds `notes:prod:blue`, not `notes:prod`: the copy may be on its way to a record.
		expect(await credentials.sweepOrphanedCopies(after, locks)).toBe(0)
		await blue.release()
		expect(await credentials.sweepOrphanedCopies(after, locks)).toBe(1)
		expect(queryRows(harness.sqlite, 'SELECT label FROM vault').map((row) => row['label'])).toEqual([ambiguous.label])
	})
})

describe('VaultWorkloadCredentials, additive for a workspace sandbox', () => {
	test('rotates under the margin keeping the old keys valid for the sandboxes that hold them', async () => {
		const { harness, issuer, clock, credentials, held, additive } = await setup()
		const first = await credentials.reconcile('notes', 'prod', workloadsOnly, held)
		expect(first.expiresAt).toBe(T0 + MAX_KEY_LIFETIME_SECONDS)
		clock.now = T0 + MAX_KEY_LIFETIME_SECONDS - WORKLOAD_KEY_ROTATE_BELOW_SECONDS - 1
		expect(await credentials.reconcile('notes', 'prod', workloadsOnly, additive)).toEqual(first)
		expect(await credentials.reconcile('notes', 'prod', null, additive)).toEqual({ variables: {}, expiresAt: null, slots: [] })
		expect(queryRows(harness.sqlite, 'SELECT name FROM app_env_workload_credentials')).toHaveLength(2)
		expect(issuer.issued).toHaveLength(2)
		expect(issuer.revoked).toEqual([])
		clock.now += 2
		const rotated = await credentials.reconcile('notes', 'prod', workloadsOnly, additive)
		expect(rotated.variables).not.toEqual(first.variables)
		expect(rotated.expiresAt).toBe(clock.now + MAX_KEY_LIFETIME_SECONDS)
		expect(issuer.issued.slice(2).map((entry) => entry.keep)).toEqual(['job:purgeDeleted:1', 'webhook:github:2'])
		expect([...issuer.valid.keys()].sort()).toEqual(['job:purgeDeleted:1', 'job:purgeDeleted:3', 'webhook:github:2', 'webhook:github:4'])
	})
})

describe('VaultWorkloadCredentials for public procedures', () => {
	const reach = { sql: null, unscoped: {}, connect: [], issues: null }
	/** The notes contract with one public procedure, `api.stats.cta`, beside its jobs and webhook. */
	const withPublic: ContractArtifact = {
		...workloadsOnly,
		declared: { 'api.notes.list': reach, 'api.stats.cta': { ...reach, actions: ['notes.read'] } },
	}
	const cta = workloadKeyVariable('public', 'api.stats.cta')

	test('issues one key per public procedure, named by its endpoint id, under its own variable', async () => {
		const { issuer, credentials, held } = await setup()
		const keys = (await credentials.reconcile('notes', 'prod', withPublic, held)).variables
		expect(Object.keys(keys).sort()).toEqual(['FABRIKA_JOB_PURGE_DELETED_KEY', 'FABRIKA_WEBHOOK_GITHUB_KEY', cta].sort())
		expect(keys[cta]).toBe('px_public_api.stats.cta_3')
		expect(issuer.issued[2]).toEqual({ app: 'notes@prod', kind: 'public', name: 'api.stats.cta', expiresAt: T0 + MAX_KEY_LIFETIME_SECONDS, keep: null })
	})

	test('rotates the key like a job key, and forgets it once a deploy without the procedure succeeds', async () => {
		const { harness, issuer, clock, credentials, held, fence } = await setup()
		await credentials.reconcile('notes', 'prod', withPublic, held)
		clock.now = T0 + MAX_KEY_LIFETIME_SECONDS - WORKLOAD_KEY_ROTATE_BELOW_SECONDS + 1
		const rotated = (await credentials.reconcile('notes', 'prod', withPublic, held)).variables
		expect(rotated[cta]).toBe('px_public_api.stats.cta_6')
		expect(issuer.issued[5]?.keep).toBe('public:api.stats.cta:3')
		const handed = await credentials.reconcile('notes', 'prod', workloadsOnly, held)
		expect(Object.keys(handed.variables)).not.toContain(cta)
		await credentials.retire('notes', 'prod', handed.slots, fence)
		expect(queryRows(harness.sqlite, "SELECT * FROM app_env_workload_credentials WHERE kind = 'public'")).toEqual([])
		expect(queryRows(harness.sqlite, 'SELECT label FROM vault ORDER BY label').map((row) => row['label'])).toEqual([
			'platform:workload-key:notes@prod:job:purgeDeleted',
			'platform:workload-key:notes@prod:webhook:github',
		])
	})
})

describe('VaultWorkloadCredentials for connectors', () => {
	const importing = (imports: ContractArtifact['imports']): ContractArtifact => ({ ...notesArtifact, jobs: {}, mounts: {}, imports })
	const catalog = notesArtifact.imports['catalog']
	if (catalog === undefined) throw new Error('the notes fixture imports the catalog')

	test('issues one app key per owner at <owner>@<env>, naming the consumer, under each import of that owner', async () => {
		const { harness, issuer, credentials, held } = await setup()
		const handed = await credentials.reconcile(
			'notes',
			'prod',
			importing({ catalog, pricing: { ...catalog, export: 'prices' }, crm: { ...catalog, app: 'crm', export: 'contacts' } }),
			held,
		)
		expect(handed.variables).toEqual({
			FABRIKA_CONNECT_CATALOG_KEY: 'px_app_notes_1',
			FABRIKA_CONNECT_PRICING_KEY: 'px_app_notes_1',
			FABRIKA_CONNECT_CRM_KEY: 'px_app_notes_2',
		})
		expect(handed.slots).toEqual([
			{ kind: 'app', name: 'catalog', variables: ['FABRIKA_CONNECT_CATALOG_KEY', 'FABRIKA_CONNECT_PRICING_KEY'] },
			{ kind: 'app', name: 'crm', variables: ['FABRIKA_CONNECT_CRM_KEY'] },
		])
		expect(issuer.issued.map(({ app, kind, name, keep }) => ({ app, kind, name, keep }))).toEqual([
			{ app: 'catalog@prod', kind: 'app', name: 'notes', keep: null },
			{ app: 'crm@prod', kind: 'app', name: 'notes', keep: null },
		])
		expect(queryRows(harness.sqlite, 'SELECT kind, name FROM app_env_workload_credentials ORDER BY name')).toEqual([
			{ kind: 'app', name: 'catalog' },
			{ kind: 'app', name: 'crm' },
		])
		expect(queryRows(harness.sqlite, 'SELECT label FROM vault ORDER BY label').map((row) => row['label'])).toEqual([
			'platform:workload-key:notes@prod:app:catalog',
			'platform:workload-key:notes@prod:app:crm',
		])
	})

	test('a removed import keeps its key through the deploy, and its success revokes every key of the owner up to the recorded one', async () => {
		const { harness, issuer, clock, credentials, held, fence } = await setup()
		const first = (await credentials.reconcile('notes', 'prod', importing({ catalog }), held)).variables
		expect((await credentials.reconcile('notes', 'prod', importing({ catalog }), held)).variables).toEqual(first)
		expect(issuer.issued).toHaveLength(1)
		// A rotation keeps the recorded key beside the new one; removing the import revokes both once the deploy succeeds.
		clock.now = T0 + MAX_KEY_LIFETIME_SECONDS
		await credentials.reconcile('notes', 'prod', importing({ catalog }), held)
		expect(issuer.valid.size).toBe(2)
		const handed = await credentials.reconcile('notes', 'prod', importing({}), held)
		expect(handed.variables).toEqual({})
		expect(issuer.revoked).toEqual([])
		expect(issuer.valid.size).toBe(2)
		await credentials.retire('notes', 'prod', handed.slots, fence)
		expect(issuer.revoked).toEqual([{ app: 'catalog@prod', kind: 'app', name: 'notes', through: 'app:notes:2' }])
		expect(issuer.valid.size).toBe(0)
		expect(queryRows(harness.sqlite, 'SELECT * FROM app_env_workload_credentials')).toEqual([])
		expect(queryRows(harness.sqlite, 'SELECT * FROM vault')).toEqual([])
	})

	test('a revocation IAM does not confirm stays queued with the record gone, so a re-added import gets a new key the retry leaves live', async () => {
		const { harness, issuer, credentials, held, fence } = await setup()
		await credentials.reconcile('notes', 'prod', importing({ catalog }), held)
		issuer.failRevoke = true
		await expect(credentials.retire('notes', 'prod', [], fence)).rejects.toThrow('IAM did not confirm 1 connector key revocation(s)')
		expect(queryRows(harness.sqlite, 'SELECT * FROM app_env_workload_credentials')).toEqual([])
		expect(queryRows(harness.sqlite, 'SELECT owner, through FROM app_env_workload_key_revocations')).toEqual([{
			owner: 'catalog',
			through: 'app:notes:1',
		}])
		expect(issuer.valid.size).toBe(1)
		// The import comes back before IAM answers: the dropped key is never handed again; a new one is issued.
		const back = await credentials.reconcile('notes', 'prod', importing({ catalog }), held)
		expect(back.variables).toEqual({ FABRIKA_CONNECT_CATALOG_KEY: 'px_app_notes_2' })
		expect(issuer.issued.at(-1)?.keep).toBeNull()
		issuer.failRevoke = false
		expect(await credentials.retryRevocations()).toEqual({ revoked: 1, failed: 0 })
		expect([...issuer.valid.keys()]).toEqual(['app:notes:2'])
		expect(queryRows(harness.sqlite, 'SELECT * FROM app_env_workload_key_revocations')).toEqual([])
	})

	test('a queued revocation outlives the deletion of the consuming environment', async () => {
		const { harness, issuer, credentials, held, fence, lease } = await setup()
		await credentials.reconcile('notes', 'prod', importing({ catalog }), held)
		issuer.failRevoke = true
		await expect(credentials.retire('notes', 'prod', [], fence)).rejects.toThrow('IAM did not confirm 1 connector key revocation(s)')
		await lease.release()
		expect(await harness.repositories.registry.deleteAppEnv('notes', 'prod')).toBe(true)
		issuer.failRevoke = false
		expect(await credentials.retryRevocations()).toEqual({ revoked: 1, failed: 0 })
		expect(issuer.valid.size).toBe(0)
	})

	test("a deploy's success reports only its own environment's revocations, not another one's still queued", async () => {
		const { harness, issuer, credentials, held, fence } = await setup()
		await credentials.reconcile('notes', 'prod', workloadsOnly, held)
		harness.sqlite.run(
			"INSERT INTO app_env_workload_key_revocations (app_id, env, owner, through, created_at) VALUES ('other', 'prod', 'catalog', 'app:other:9', 0)",
		)
		issuer.failRevoke = true
		await credentials.retire('notes', 'prod', [], fence)
		expect(queryRows(harness.sqlite, 'SELECT * FROM app_env_workload_credentials')).toEqual([])
		expect(await credentials.retryRevocations()).toEqual({ revoked: 0, failed: 1 })
	})
})

describe('declaredWorkloads', () => {
	test('refuses two workloads whose keys would travel under one variable', () => {
		const clashing: ContractArtifact = {
			...notesArtifact,
			jobs: { ...notesArtifact.jobs, purge_deleted: { schedule: '0 4 * * *', actions: [], scope: { kind: 'app' }, timeoutMs: 900000, retries: 0 } },
		}
		expect(() => declaredWorkloads(clashing)).toThrow('FABRIKA_JOB_PURGE_DELETED_KEY')
	})
})
