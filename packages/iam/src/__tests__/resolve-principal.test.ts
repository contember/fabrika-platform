import { describe, expect, test } from 'bun:test'
import type { PrincipalRow } from '../db'
import { resolveUserPrincipal, type UserPrincipalStore } from '../resolve'
import { createHarness, NO_CLIENT, seedUser } from './helpers/harness'

// Minimal in-memory stand-in for the store resolveUserPrincipal touches. Keeps the
// test pure (no D1) while exercising the real 3-step claim-then-lazy logic. Declared
// `implements UserPrincipalStore` so it satisfies the contract with no `as` cast.
class FakeStore implements UserPrincipalStore {
	rows: PrincipalRow[] = []

	private user(predicate: (r: PrincipalRow) => boolean): PrincipalRow | null {
		return this.rows.find((r) => r.type === 'user' && predicate(r)) ?? null
	}

	getUserByExternalId(sub: string): Promise<PrincipalRow | null> {
		return Promise.resolve(this.user((r) => r.external_id === sub))
	}

	getUserByEmail(email: string): Promise<PrincipalRow | null> {
		return Promise.resolve(this.user((r) => r.email === email))
	}

	refreshUserLabel(id: string, email: string): Promise<number> {
		const row = this.rows.find((r) => r.id === id)
		if (row === undefined) return Promise.reject(new Error('no such principal'))
		row.email = email
		row.label = email
		return Promise.resolve(row.sign_in_revision)
	}

	readonly mailSignInsEnded: string[] = []

	disableEmailSignIn(person: Pick<PrincipalRow, 'id'>): Promise<void> {
		this.mailSignInsEnded.push(person.id)
		return Promise.resolve()
	}

	claimInvitedUser(id: string, sub: string, email: string): Promise<PrincipalRow | null> {
		const row = this.rows.find((r) => r.id === id && r.external_id === null)
		if (!row) {
			return Promise.resolve(null)
		}
		row.external_id = sub
		row.label = email
		row.activated_at = 0
		return Promise.resolve(row)
	}

	createUser(sub: string, email: string): Promise<PrincipalRow> {
		const row: PrincipalRow = {
			id: `u-${sub}`,
			type: 'user',
			external_id: sub,
			email,
			label: email,
			disabled_at: null,
			activated_at: 0,
			created_at: 0,
			affiliation: 'internal',
			grant_revision: 0,
			sign_in_revision: 0,
			locale: null,
			email_sign_in_at: null,
		}
		this.rows.push(row)
		return Promise.resolve(row)
	}
}

const invited = (email: string): PrincipalRow => ({
	id: `inv-${email}`,
	type: 'user',
	external_id: null,
	email,
	label: email,
	disabled_at: null,
	activated_at: null,
	created_at: 0,
	affiliation: 'internal',
	grant_revision: 0,
	sign_in_revision: 0,
	locale: null,
	email_sign_in_at: null,
})

describe('resolveUserPrincipal (3-step claim-then-lazy)', () => {
	test('1. resolves a returning user by sub', async () => {
		const db = new FakeStore()
		db.rows.push({
			id: 'p1',
			type: 'user',
			external_id: 'sub-1',
			email: 'a@x.com',
			label: 'a@x.com',
			disabled_at: null,
			activated_at: 0,
			created_at: 0,
			affiliation: 'internal',
			grant_revision: 0,
			sign_in_revision: 0,
			locale: null,
			email_sign_in_at: null,
		})
		const res = await resolveUserPrincipal(db, 'sub-1', 'a@x.com', 'req-resolve', NO_CLIENT)
		expect(res.ok).toBe(true)
		if (res.ok) {
			expect(res.principal.id).toBe('p1')
		}
	})

	test('1. updates label when the token email changed (identity stays keyed by sub)', async () => {
		const db = new FakeStore()
		db.rows.push({
			id: 'p1',
			type: 'user',
			external_id: 'sub-1',
			email: 'old@x.com',
			label: 'old@x.com',
			disabled_at: null,
			activated_at: 0,
			created_at: 0,
			affiliation: 'internal',
			grant_revision: 0,
			sign_in_revision: 0,
			locale: null,
			email_sign_in_at: null,
		})
		const res = await resolveUserPrincipal(db, 'sub-1', 'new@x.com', 'req-resolve', NO_CLIENT)
		expect(res.ok).toBe(true)
		if (res.ok) {
			expect(res.principal.id).toBe('p1')
			expect(res.principal.label).toBe('new@x.com')
		}
		// Identity is still the same row — grants/audit keyed by id, not email.
		expect(db.rows).toHaveLength(1)
	})

	test('1. a mailbox that cannot move keeps the old one where another principal holds the new one, and fails the login where nobody does', async () => {
		const db = new FakeStore()
		await db.createUser('sub-1', 'old@x.com')
		await db.createUser('sub-2', 'taken@x.com')
		const failure = new Error('the write failed')
		db.refreshUserLabel = () => Promise.reject(failure)
		const collision = await resolveUserPrincipal(db, 'sub-1', 'taken@x.com', 'req-resolve', NO_CLIENT)
		expect(collision.ok && [collision.principal.id, collision.principal.email]).toEqual(['u-sub-1', 'old@x.com'])
		expect(db.mailSignInsEnded).toEqual(['u-sub-1'])
		await expect(resolveUserPrincipal(db, 'sub-1', 'new@x.com', 'req-resolve', NO_CLIENT)).rejects.toBe(failure)
		expect(db.mailSignInsEnded).toHaveLength(1)
		// Another spelling of the same mailbox moves nothing.
		const spelled = await resolveUserPrincipal(db, 'sub-1', 'Old@x.com', 'req-resolve', NO_CLIENT)
		expect(spelled.ok && spelled.principal.label).toBe('old@x.com')
	})

	test('disabled returning user → disabled', async () => {
		const db = new FakeStore()
		db.rows.push({
			id: 'p1',
			type: 'user',
			external_id: 'sub-1',
			email: 'a@x.com',
			label: 'a@x.com',
			disabled_at: 123,
			activated_at: 0,
			created_at: 0,
			affiliation: 'internal',
			grant_revision: 0,
			sign_in_revision: 0,
			locale: null,
			email_sign_in_at: null,
		})
		const res = await resolveUserPrincipal(db, 'sub-1', 'a@x.com', 'req-resolve', NO_CLIENT)
		expect(res).toEqual({ ok: false, reason: 'disabled' })
	})

	test('2. claims an invited row by verified email and binds the sub', async () => {
		const db = new FakeStore()
		db.rows.push(invited('invitee@x.com'))
		const res = await resolveUserPrincipal(db, 'sub-new', 'invitee@x.com', 'req-resolve', NO_CLIENT)
		expect(res.ok).toBe(true)
		if (res.ok) {
			expect(res.principal.external_id).toBe('sub-new')
			expect(res.principal.id).toBe('inv-invitee@x.com') // pre-created id kept → pre-created grants apply
		}
	})

	test('3. lazy-creates when neither sub nor email match', async () => {
		const db = new FakeStore()
		const res = await resolveUserPrincipal(db, 'sub-x', 'fresh@x.com', 'req-resolve', NO_CLIENT)
		expect(res.ok).toBe(true)
		if (res.ok) {
			expect(res.principal.external_id).toBe('sub-x')
			expect(res.principal.email).toBe('fresh@x.com')
		}
		expect(db.rows).toHaveLength(1)
	})

	test('email already claimed by a different sub → unknown_principal (fail closed, no insert)', async () => {
		const db = new FakeStore()
		db.rows.push({
			id: 'p1',
			type: 'user',
			external_id: 'sub-owner',
			email: 'shared@x.com',
			label: 'shared@x.com',
			disabled_at: null,
			activated_at: 0,
			created_at: 0,
			affiliation: 'internal',
			grant_revision: 0,
			sign_in_revision: 0,
			locale: null,
			email_sign_in_at: null,
		})
		const res = await resolveUserPrincipal(db, 'sub-other', 'shared@x.com', 'req-resolve', NO_CLIENT)
		expect(res).toEqual({ ok: false, reason: 'unknown_principal' })
		// No second user was created.
		expect(db.rows).toHaveLength(1)
	})
})

// The step-1 refresh above runs against FakeStore, so its SQL is otherwise untested. These run it
// against the real schema — the guard is `IS DISTINCT FROM`, whose whole job is to treat NULL as
// "different" (SQLite's `IS NOT <expr>` did the same, but does not exist in Postgres).
describe('Db.refreshUserLabel — null-safe change detection', () => {
	test('fills in a NULL email/label (the invited-row case IS DISTINCT FROM exists for)', async () => {
		const h = createHarness()
		h.sqlite.run('INSERT INTO principals (id, type, external_id, email, label, activated_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', [
			'p-null',
			'user',
			'sub-null',
			null,
			'placeholder',
			1_782_896_400,
			1_782_896_400,
		])

		await h.repositories.principals.refreshUserLabel('p-null', 'new@x.com')

		const row = await h.repositories.principals.getPrincipalById('p-null')
		expect(row?.email).toBe('new@x.com')
		expect(row?.label).toBe('new@x.com')
	})

	test('updates a changed email, and is a no-op when already equal', async () => {
		const h = createHarness()
		const id = seedUser(h.sqlite, { sub: 'sub-eq', email: 'old@x.com', label: 'old@x.com' })

		await h.repositories.principals.refreshUserLabel(id, 'new@x.com')
		expect((await h.repositories.principals.getPrincipalById(id))?.email).toBe('new@x.com')

		// Second call matches no rows (the guard is false on both sides) — same visible state.
		await h.repositories.principals.refreshUserLabel(id, 'new@x.com')
		const row = await h.repositories.principals.getPrincipalById(id)
		expect(row?.email).toBe('new@x.com')
		expect(row?.label).toBe('new@x.com')
	})
})
