import type { AppMemberItem, MemberItem } from '@fabrika/auth-core'
import { describe, expect, test } from 'bun:test'
import { buildAuthContext } from '../client'
import { createIamMembership, IamMembership, type IamMembershipBinding } from '../membership'
import { DecodedIamMembership, HttpIamRpc, IamTransportError } from '../rpc-http'

// The SDK half of the membership operations requests and decides nothing: it forwards the caller's own
// token and the app id it was built with, and hands back IAM's answer. Over HTTP a decided refusal is a
// result and a body that breaks the contract is a transport fault.

const caller = { credential: 'proxy-token', requestId: 'req-1' }
const scope = { type: 'workspace', value: 'w1' }

function http(body: unknown): { rpc: HttpIamRpc; calls: { url: string; body: unknown }[] } {
	const calls: { url: string; body: unknown }[] = []
	const rpc = new HttpIamRpc({
		origin: 'http://iam:3000',
		key: 'transport-key-0123456789abcdef',
		fetch: (url, init) => {
			calls.push({ url, body: JSON.parse(String(init.body)) })
			return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }))
		},
	})
	return { rpc, calls }
}

const asked = { id: 'request-1', principalId: 'p1', requestedBy: 'p2', requestedAt: 5 }

describe('IamMembership', () => {
	test('forwards the app id, the caller token and the request id, and names no actor', async () => {
		const { rpc, calls } = http({ ok: true, assigned: { principalId: 'p1', role: 'editor' } })
		const membership = new IamMembership(rpc, 'notes@prod')
		expect(await membership.assignMember(caller, 'grant', scope, 'editor', { principalId: 'p1' })).toEqual({
			ok: true,
			assigned: { principalId: 'p1', role: 'editor' },
		})
		expect(calls).toEqual([{
			url: 'http://iam:3000/rpc/assignMember',
			body: {
				app: 'notes@prod',
				credential: 'proxy-token',
				requestId: 'req-1',
				delegation: 'grant',
				scope,
				role: 'editor',
				member: { principalId: 'p1' },
			},
		}])
	})

	test('createIamMembership needs an app id and a binding', () => {
		const { rpc } = http({})
		expect(() => createIamMembership({ IAM: rpc })).toThrow('app id is required')
		expect(() => createIamMembership({ FABRIKA_IAM_APP_ID: 'notes@prod' })).toThrow('IAM binding is missing')
		expect(createIamMembership({ IAM: rpc, FABRIKA_IAM_APP_ID: 'notes@prod' })).toBeInstanceOf(IamMembership)
	})

	test('a binding passes straight through', async () => {
		const answered: IamMembershipBinding = {
			requestDelegation: (input) => Promise.resolve({ ok: true, grant: `g-${input.endpoint}`, expiresAt: 1 }),
			createScope: () => Promise.resolve({ ok: true, scope, role: 'owner' }),
			assignMember: () => Promise.resolve({ ok: false, reason: 'not_allowed' }),
			revokeMember: () => Promise.resolve({ ok: false, reason: 'last_creator' }),
			listMembers: () => Promise.resolve({ ok: true, members: [], invitations: [] }),
			listAppMembers: (input) => Promise.resolve({ ok: true, members: [], next: input.after ?? null }),
			findMember: (input) =>
				Promise.resolve({ ok: true, member: { principalId: input.principalId, label: null, disabled: false, affiliation: 'internal' } }),
			issueLink: () => Promise.resolve({ ok: true, key: 'px_k', id: 'c1', expiresAt: 2 }),
			revokeLink: () => Promise.resolve({ ok: true }),
			memberChanges: (input) => Promise.resolve({ ok: true, now: 5, changes: [], next: input.after ?? null }),
		}
		const membership = new IamMembership(answered, 'notes@prod')
		// A transport from before the sign-outs still serves everything else, and says that it has none.
		expect(membership.signsOut).toBe(false)
		await expect(membership.signOut(caller, asked)).rejects.toThrow('signs nobody out')
		expect(await membership.requestDelegation(caller, 'api.invite')).toEqual({ ok: true, grant: 'g-api.invite', expiresAt: 1 })
		expect(await membership.createScope(caller, 'g', 'workspace')).toEqual({ ok: true, scope, role: 'owner' })
		expect(await membership.revokeMember(caller, 'g', scope, { principalId: 'p1' })).toEqual({ ok: false, reason: 'last_creator' })
		expect(await membership.issueLink(caller, 'shared', [scope], 3)).toEqual({ ok: true, key: 'px_k', id: 'c1', expiresAt: 2 })
		expect(await membership.listAppMembers(caller, 'p9')).toEqual({ ok: true, members: [], next: 'p9' })
		expect(await membership.findMember(caller, scope, 'p2', 'notes.read')).toEqual({
			ok: true,
			member: { principalId: 'p2', label: null, disabled: false, affiliation: 'internal' },
		})
		expect(await membership.memberChanges(caller, null, 'p9')).toEqual({ ok: true, now: 5, changes: [], next: 'p9' })
		const { memberChanges: _, ...older } = answered
		await expect(new IamMembership(older, 'notes@prod').memberChanges(caller, null)).rejects.toThrow('has no memberChanges')
	})
})

describe('HttpIamRpc — the membership methods', () => {
	test('a decided refusal is a result, an invalid request keeps its message, and an unknown reason is not_allowed', async () => {
		expect(await http({ ok: false, reason: 'invalid_delegation' }).rpc.revokeLink({ app: 'a', credential: 't', requestId: 'r', id: 'c' })).toEqual({
			ok: false,
			reason: 'invalid_delegation',
		})
		expect(
			await http({ ok: false, reason: 'invalid_request', message: 'unknown role' }).rpc.createScope({
				app: 'a',
				credential: 't',
				requestId: 'r',
				delegation: 'g',
				dimension: 'w',
			}),
		)
			.toEqual({ ok: false, reason: 'invalid_request', message: 'unknown role' })
		expect(await http({ ok: false, reason: 'granted_anyway' }).rpc.listMembers({ app: 'a', credential: 't', requestId: 'r', scope })).toEqual({
			ok: false,
			reason: 'not_allowed',
		})
	})

	test('a revoke is acknowledged only by an ok envelope', async () => {
		const base = { app: 'a', credential: 't', requestId: 'r' }
		for (const body of [{}, { revoked: true }, { ok: 'true' }]) {
			await expect(http(body).rpc.revokeMember({ ...base, delegation: 'g', scope, member: { principalId: 'p' } })).rejects.toBeInstanceOf(
				IamTransportError,
			)
			await expect(http(body).rpc.revokeLink({ ...base, id: 'c' })).rejects.toBeInstanceOf(IamTransportError)
			await expect(http(body).rpc.signOut({ ...base, ...asked })).rejects.toBeInstanceOf(IamTransportError)
		}
		await expect(http({ grant: 'g', expiresAt: 1 }).rpc.requestDelegation({ ...base, endpoint: 'e' })).rejects.toBeInstanceOf(IamTransportError)
		await expect(http({ ok: true, key: 'px_k', id: 'c' }).rpc.issueLink({ ...base, mount: 'm', chain: [scope], days: 1 })).rejects.toBeInstanceOf(
			IamTransportError,
		)
	})

	test('a sign-out decodes each of its states, and a state or a time that is none is a transport failure', async () => {
		const base = { app: 'a', credential: 't', requestId: 'r', ...asked }
		const { rpc } = http({ ok: true, state: 'confirmed', confirmedAt: 7 })
		expect(new IamMembership(rpc, 'notes@prod').signsOut).toBe(true)
		expect(await new IamMembership(rpc, 'notes@prod').signOut({ credential: 't', requestId: 'r' }, asked)).toEqual({
			ok: true,
			state: 'confirmed',
			confirmedAt: 7,
		})
		expect(await http({ ok: true, state: 'pending' }).rpc.signOut(base)).toEqual({ ok: true, state: 'pending' })
		for (const reason of ['not_allowed', 'not_a_member', 'expired'] as const) {
			expect(await http({ ok: true, state: 'refused', reason }).rpc.signOut(base)).toEqual({ ok: true, state: 'refused', reason })
		}
		// A refusal of the caller is no decision about the request.
		expect(await http({ ok: false, reason: 'invalid_token' }).rpc.signOut(base)).toEqual({ ok: false, reason: 'invalid_token' })
		for (
			const body of [
				{ ok: true, state: 'confirmed' },
				{ ok: true, state: 'confirmed', confirmedAt: 1.5 },
				{ ok: true, state: 'done', confirmedAt: 7 },
				{ ok: true, state: 'refused', reason: 'no' },
			]
		) {
			await expect(http(body).rpc.signOut(base)).rejects.toBeInstanceOf(IamTransportError)
		}
	})

	test('every success decodes, and a body that breaks the contract throws', async () => {
		const base = { app: 'a', credential: 't', requestId: 'r' }
		expect(await http({ ok: true, grant: 'g', expiresAt: 1 }).rpc.requestDelegation({ ...base, endpoint: 'e' })).toEqual({
			ok: true,
			grant: 'g',
			expiresAt: 1,
		})
		expect(
			await http({ ok: true, invited: { invitationId: 'i', role: 'editor', expiresAt: 3 } }).rpc.assignMember({
				...base,
				delegation: 'g',
				scope,
				role: 'editor',
				member: { email: 'a@b.test' },
			}),
		).toEqual({ ok: true, invited: { invitationId: 'i', role: 'editor', expiresAt: 3 } })
		expect(await http({ ok: true }).rpc.revokeMember({ ...base, delegation: 'g', scope, member: { invitationId: 'i' } })).toEqual({ ok: true })
		expect(await http({ ok: true, key: 'px_k', id: 'c', expiresAt: 4 }).rpc.issueLink({ ...base, mount: 'm', chain: [scope], days: 1 })).toEqual({
			ok: true,
			key: 'px_k',
			id: 'c',
			expiresAt: 4,
		})
		const member: Omit<MemberItem, 'lastSignInAt'> = {
			principalId: 'p',
			label: null,
			email: null,
			roles: ['editor'],
			disabled: false,
			affiliation: 'internal',
		}
		expect(await http({ ok: true, members: [{ ...member, lastSignInAt: 5 }], invitations: [] }).rpc.listMembers({ ...base, scope })).toEqual({
			ok: true,
			members: [{ ...member, lastSignInAt: 5 }],
			invitations: [],
		})
		// An IAM from before the field answers none: the last sign-in is unknown, never a refusal of the whole list.
		expect(await http({ ok: true, members: [member], invitations: [] }).rpc.listMembers({ ...base, scope })).toEqual({
			ok: true,
			members: [{ ...member, lastSignInAt: null }],
			invitations: [],
		})
		await expect(http({ ok: true, members: [{ ...member, lastSignInAt: 'yesterday' }], invitations: [] }).rpc.listMembers({ ...base, scope })).rejects
			.toBeInstanceOf(IamTransportError)
		await expect(http({ ok: true, members: 'everyone' }).rpc.listMembers({ ...base, scope })).rejects.toBeInstanceOf(IamTransportError)
		const person: AppMemberItem = {
			principalId: 'p',
			label: 'Ann',
			email: null,
			lastSignInAt: null,
			roles: [{ role: 'staff', scope: null }, { role: 'partner', scope }],
			disabled: false,
			affiliation: 'internal',
		}
		expect(await http({ ok: true, members: [person], next: 'p' }).rpc.listAppMembers(base)).toEqual({ ok: true, members: [person], next: 'p' })
		await expect(http({ ok: true, members: [person] }).rpc.listAppMembers(base)).rejects.toBeInstanceOf(IamTransportError)
		const change = { principalId: 'p', state: 'no_access', changedAt: 7 }
		const changes = (body: unknown) => new DecodedIamMembership(async () => body).memberChanges({ ...base, since: null })
		expect(await changes({ ok: true, now: 9, changes: [{ ...change, email: 'a@b.test' }], next: null })).toEqual({
			ok: true,
			now: 9,
			changes: [{ principalId: 'p', state: 'no_access', changedAt: 7 }],
			next: null,
		})
		for (
			const broken of [
				{ now: 9, changes: [{ ...change, state: 'gone' }], next: null },
				{ now: 9, changes: [{ ...change, changedAt: '7' }], next: null },
				{ changes: [change], next: null },
				{ now: 9, changes: [change] },
			]
		) await expect(changes({ ok: true, ...broken })).rejects.toBeInstanceOf(IamTransportError)
		await expect(http({ ok: true, scope: 'w1' }).rpc.createScope({ ...base, delegation: 'g', dimension: 'w' })).rejects.toBeInstanceOf(
			IamTransportError,
		)
	})
})

describe('AuthContext of a share-link token', () => {
	test('carries the link mount and chain, and no principal', () => {
		const link = { mount: 'shared', chain: [{ type: 'note', value: 'n1' }, scope] }
		const context = buildAuthContext(
			{
				getJwks: () => Promise.resolve({ keys: [] }),
				listPrincipals: () => Promise.resolve({ ok: true, principals: [] }),
				audit: () => Promise.resolve(),
			},
			'token',
			{ iss: 'https://iam.test', aud: 'notes@prod', sub: 'cred-1', iat: 1, exp: 2, perms: [], label: 'link:shared', link },
			'req',
		)
		expect(context.link).toEqual(link)
		expect(context.principal).toBeNull()
	})
})
