// The membership transport key of an application environment (ADR-0022 rule 6): issued while the approved contract has
// a membership or share-link operation, sealed in the vault, rotated before IAM stops honouring it, recorded under the
// environment's lease only in place of the key it replaces, and forgotten once a version without the need deployed.

import { type ContractArtifact, directoryReach, MAX_KEY_LIFETIME_SECONDS } from '@fabrika/auth-core'
import { SqlDeployLocks } from '@fabrika/platform'
import { describe, expect, test } from 'bun:test'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import { acquireLease } from '../lease'
import {
	MEMBERSHIP_KEY_ROTATE_BELOW_SECONDS,
	type MembershipKeyIssuer,
	needsMembershipTransport,
	VaultMembershipTransport,
} from '../membership-transport'
import { Vault } from '../vault'
import { createHarness, queryRows } from './helpers/harness'

const VAULT_KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(5)))
const T0 = 1_800_000_000

/**
 * IAM's issuance as `membershipKeys.issue` does it: keys are numbered, and an issuance that keeps key k deletes every key
 * numbered below k and every key issued on top of one numbered below k; one that keeps nothing deletes nothing.
 */
class RecordingIssuer implements MembershipKeyIssuer {
	readonly issued: { app: string; expiresAt: number; keep: string | null }[] = []
	readonly valid = new Set<string>()
	readonly numbers = new Map<string, { readonly seq: number; readonly parent: number | null }>()
	/** Each issuance waits for this before it answers: a test holds two issuers that read the same record here. */
	gate: Promise<void> = Promise.resolve()

	async issue(input: { app: string; expiresAt: number; keep: string | null }) {
		await this.gate
		this.issued.push({ ...input })
		const id = `key-${this.issued.length}`
		const kept = input.keep === null ? undefined : this.numbers.get(input.keep)
		if (kept !== undefined) {
			for (const live of [...this.valid]) {
				const number = this.numbers.get(live)
				if (live === input.keep || number === undefined) continue
				if (number.seq < kept.seq || (number.parent !== null && number.parent < kept.seq)) this.valid.delete(live)
			}
		}
		this.numbers.set(id, { seq: this.issued.length, parent: kept?.seq ?? null })
		this.valid.add(id)
		return { key: `px_membership_${this.issued.length}`, id, expiresAt: input.expiresAt }
	}
}

async function setup() {
	const harness = createHarness()
	const { registry, membershipKeys } = harness.repositories
	await registry.createApp({ id: 'notes', repoUrl: 'github.com/acme/notes' })
	await registry.upsertAppEnv({
		appId: 'notes',
		env: 'prod',
		namespaceId: null,
		provider: 'test',
		providerTargetJson: '{}',
		providerArtifactJson: '{}',
	})
	const vault = await Vault.create(harness.d1, VAULT_KEY)
	const issuer = new RecordingIssuer()
	const clock = { now: T0 }
	const transport = new VaultMembershipTransport(membershipKeys, () => Promise.resolve(vault), issuer, () => clock.now)
	const locks = new SqlDeployLocks(harness.d1)
	const lease = await acquireLease(locks, 'notes:prod')
	if (lease === null) throw new Error('the environment lease is free')
	const fence = () => lease.fence()
	return { harness, vault, issuer, clock, transport, lease, fence, held: { fence } }
}

describe('needsMembershipTransport', () => {
	test("is the contract's delegated endpoints and share-link mounts", () => {
		expect(needsMembershipTransport(notesArtifact)).toBe(true)
		const withoutLinks: ContractArtifact = {
			...notesArtifact,
			mounts: Object.fromEntries(Object.entries(notesArtifact.mounts).filter(([, mount]) => mount.kind !== 'link')),
		}
		expect(needsMembershipTransport(withoutLinks)).toBe(true)
		const plain: ContractArtifact = { ...withoutLinks, endpoints: withoutLinks.endpoints.filter((row) => row.requirement?.kind !== 'action') }
		expect(needsMembershipTransport(plain)).toBe(false)
		expect(needsMembershipTransport(null)).toBe(false)
		// The identifications at a terminal travel on the same transport (ADR-0067).
		expect(needsMembershipTransport({ ...plain, terminal: { identify: '/identify' } })).toBe(true)
	})

	test('an endpoint on or in a dimension with members, or below one, needs it for its member directory; a list over one does not', () => {
		/** The artifact with the directory reach `buildArtifact` records for its endpoints. */
		const recorded = (artifact: ContractArtifact): ContractArtifact => {
			const directories = Object.fromEntries(
				artifact.endpoints.flatMap((row) => {
					const reach = directoryReach(artifact.dimensions, row)
					return reach === null ? [] : [[row.id, reach]]
				}),
			)
			return { ...artifact, directories }
		}
		const reads = notesArtifact.endpoints.flatMap((row) => (row.id === 'api.notes.list' && row.requirement !== null ? [row] : []))
		const listing: ContractArtifact = {
			...notesArtifact,
			mounts: {},
			endpoints: reads.map((row) => ({
				...row,
				requirement: { kind: 'action', action: 'notes.read', access: { form: 'in', dimension: 'workspace', from: 'workspaceId' } },
			})),
		}
		expect(needsMembershipTransport(recorded(listing))).toBe(true)
		expect(needsMembershipTransport(recorded({ ...listing, endpoints: reads }))).toBe(false)
		// An endpoint on an object below the dimension looks a member up in its directory, whatever its action.
		const below: ContractArtifact = {
			...listing,
			endpoints: reads.map((row) => ({
				...row,
				requirement: { kind: 'action', action: 'notes.write', access: { form: 'on', dimension: 'note', from: 'id' } },
			})),
		}
		expect(needsMembershipTransport(recorded(below))).toBe(true)
		// The reach is what the approved artifact records: one that records none reads no directory.
		expect(needsMembershipTransport({ ...below, directories: {} })).toBe(false)
	})
})

describe('VaultMembershipTransport', () => {
	test('issues one key for <app>@<env> at the longest lifetime, and answers it while it is fresh', async () => {
		const { issuer, clock, transport, held } = await setup()
		expect((await transport.reconcile('notes', 'prod', true, held))?.key).toBe('px_membership_1')
		expect(issuer.issued).toEqual([{ app: 'notes@prod', expiresAt: T0 + MAX_KEY_LIFETIME_SECONDS, keep: null }])
		clock.now = T0 + MAX_KEY_LIFETIME_SECONDS - MEMBERSHIP_KEY_ROTATE_BELOW_SECONDS - 1
		expect((await transport.reconcile('notes', 'prod', true, held))?.key).toBe('px_membership_1')
		expect(issuer.issued).toHaveLength(1)
	})

	test('rotates once less than half its lifetime is left, keeping the active key until the new one is recorded', async () => {
		const { harness, issuer, clock, transport, held } = await setup()
		await transport.reconcile('notes', 'prod', true, held)
		clock.now = T0 + MAX_KEY_LIFETIME_SECONDS - MEMBERSHIP_KEY_ROTATE_BELOW_SECONDS + 1
		expect((await transport.reconcile('notes', 'prod', true, held))?.key).toBe('px_membership_2')
		expect(issuer.issued.map((entry) => entry.keep)).toEqual([null, 'key-1'])
		expect(queryRows(harness.sqlite, 'SELECT label FROM vault')).toEqual([{ label: 'platform:membership-key:notes@prod' }])
	})

	test('a rotation whose record fails keeps the active key, and the rotation after its retry deletes the orphan', async () => {
		const { harness, vault, issuer, clock, held } = await setup()
		const records = harness.repositories.membershipKeys
		let failNextPut = false
		const flaky = new VaultMembershipTransport(
			{
				get: (appId, env) => records.get(appId, env),
				drop: (row, fence) => records.drop(row, fence),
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
		await flaky.reconcile('notes', 'prod', true, held)
		clock.now = T0 + MAX_KEY_LIFETIME_SECONDS
		failNextPut = true
		await expect(flaky.reconcile('notes', 'prod', true, held)).rejects.toThrow('the database went away')
		expect([...issuer.valid].sort()).toEqual(['key-1', 'key-2'])
		expect((await flaky.reconcile('notes', 'prod', true, held))?.key).toBe('px_membership_3')
		expect(issuer.issued.map((entry) => entry.keep)).toEqual([null, 'key-1', 'key-1'])
		// The orphan was issued on top of key-1 too, so its issuer may have recorded it: it goes with the rotation that
		// keeps key-3.
		expect([...issuer.valid].sort()).toEqual(['key-1', 'key-2', 'key-3'])
		expect(queryRows(harness.sqlite, 'SELECT label FROM vault')).toHaveLength(1)
		clock.now += MAX_KEY_LIFETIME_SECONDS
		expect((await flaky.reconcile('notes', 'prod', true, held))?.key).toBe('px_membership_4')
		expect([...issuer.valid].sort()).toEqual(['key-3', 'key-4'])
	})

	test('two deploys that read the same record: the second record write is refused, and the recorded key stays valid', async () => {
		const { harness, issuer, clock, transport, held } = await setup()
		await transport.reconcile('notes', 'prod', true, held)
		clock.now = T0 + MAX_KEY_LIFETIME_SECONDS
		let open = () => {}
		issuer.gate = new Promise((resolve) => (open = resolve))
		// Both read key-1 as recorded before either issues, as a deploy and a stalled one do.
		const first = transport.reconcile('notes', 'prod', true, held)
		const second = transport.reconcile('notes', 'prod', true, held)
		await Bun.sleep(10)
		open()
		const outcomes = await Promise.allSettled([first, second])
		expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(['fulfilled', 'rejected'])
		expect(outcomes.flatMap((outcome) => (outcome.status === 'rejected' ? [String(outcome.reason)] : []))).toEqual([
			'Error: the membership transport key was replaced while it was issued, or the lease was lost; the next deploy retries',
		])
		const recorded = await harness.repositories.membershipKeys.get('notes', 'prod')
		expect(recorded === null ? false : issuer.valid.has(recorded.key_id)).toBe(true)
		expect(queryRows(harness.sqlite, 'SELECT label FROM vault')).toHaveLength(1)
	})

	test('a deploy that lost its lease records nothing, and the recorded key stays valid', async () => {
		const { harness, issuer, clock, transport, lease } = await setup()
		await transport.reconcile('notes', 'prod', true, { fence: () => lease.fence() })
		clock.now = T0 + MAX_KEY_LIFETIME_SECONDS
		const before = await harness.repositories.membershipKeys.get('notes', 'prod')
		const stale = { fence: () => ({ holder: 'a lost holder', nowMs: Date.now() }) }
		await expect(transport.reconcile('notes', 'prod', true, stale)).rejects.toThrow('the lease was lost')
		expect(await harness.repositories.membershipKeys.get('notes', 'prod')).toEqual(before)
		expect(issuer.valid.has(before?.key_id ?? '')).toBe(true)
		expect(queryRows(harness.sqlite, 'SELECT label FROM vault')).toHaveLength(1)
	})

	test('stores only a vault ref, and the vault only ciphertext', async () => {
		const { harness, transport, held } = await setup()
		const key = await transport.reconcile('notes', 'prod', true, held)
		const stored = JSON.stringify([
			...queryRows(harness.sqlite, 'SELECT * FROM app_env_membership_keys'),
			...queryRows(harness.sqlite, 'SELECT * FROM vault'),
		])
		expect(stored).not.toContain(String(key))
	})

	test('keeps the record through a deploy that needs none, until its provider succeeded, and issues none without need', async () => {
		const { harness, issuer, transport, held, fence } = await setup()
		await transport.reconcile('notes', 'prod', true, held)
		// The running version may still read the key until the deploy without it goes live.
		expect(await transport.reconcile('notes', 'prod', false, held)).toBeNull()
		expect(queryRows(harness.sqlite, 'SELECT label FROM vault')).toHaveLength(1)
		expect(queryRows(harness.sqlite, 'SELECT key_id FROM app_env_membership_keys')).toEqual([{ key_id: 'key-1' }])
		await transport.retire('notes', 'prod', fence)
		expect(queryRows(harness.sqlite, 'SELECT * FROM app_env_membership_keys')).toEqual([])
		expect(queryRows(harness.sqlite, 'SELECT * FROM vault')).toEqual([])
		await transport.retire('notes', 'prod', fence)
		expect(issuer.issued).toHaveLength(1)
	})

	test('a retire that lost its lease drops nothing', async () => {
		const { harness, transport, held } = await setup()
		await transport.reconcile('notes', 'prod', true, held)
		await expect(transport.retire('notes', 'prod', () => ({ holder: 'a lost holder', nowMs: Date.now() }))).rejects.toThrow('was not dropped')
		expect(queryRows(harness.sqlite, 'SELECT key_id FROM app_env_membership_keys')).toEqual([{ key_id: 'key-1' }])
		expect(queryRows(harness.sqlite, 'SELECT label FROM vault')).toHaveLength(1)
	})
})
