// The test kit's stand-in for IAM's membership writes: each operation answers under IAM's rules for the caller's grants
// and spends one delegation grant. A role it assigns or revokes is live: the directory and its own checks read it.

import { defineContract } from '@fabrika/app/contract'
import {
	type ContractArtifact,
	DELEGATION_GRANT_TTL_SECONDS,
	MAX_INVITATION_EMAIL_LENGTH,
	MAX_LINK_CHAIN_LENGTH,
	MAX_MEMBERSHIP_SCOPE_PART_LENGTH,
	type MembershipCaller,
	type MemberTarget,
	type PermissionEntry,
	type Scope,
} from '@fabrika/auth-core'
import { afterEach, describe, expect, setSystemTime, test } from 'bun:test'
import { z } from 'zod/v4'
import { compileContract } from '../contract/compile'
import type { LabelledTestCaller, LinkTestCaller, TestCaller } from '../testing/caller'
import { managerGrants } from '../testing/endpoint-access'
import { credentialCallers, type JobCredential, kitMembership, type MintedToken, type TestMembership } from '../testing/membership'
import { contract } from './fixtures/multi-tenant/fabrika.contract'
import { tables } from './fixtures/multi-tenant/src/db/tables'

const artifact = compileContract(contract, tables)
const ACME: Scope = { type: 'workspace', value: 'acme' }
const OTHER: Scope = { type: 'workspace', value: 'other' }
const NOTE: Scope = { type: 'note', value: 'n-1' }

const entry = (action: string, scope: Scope | null = null): PermissionEntry => ({ action, scope, source: 'grant' })
const roleEntries = (role: 'owner' | 'editor', scope: Scope): PermissionEntry[] =>
	(artifact.roles[role]?.grants ?? []).map((action) => entry(action, scope))

const APP = 'notes@test'

type Held = { readonly caller: TestCaller; readonly memberships: readonly TestMembership[] }

/** The kit's callers of `APP`, each with its `px_` key, its permissions and its membership roles. */
function callersOf(callers: readonly Held[], tokens: ReadonlyMap<string, MintedToken> = new Map()) {
	const keys = new Map(callers.flatMap(({ caller }) => (caller.key === null ? [] : [[caller.key, caller] as const])))
	return credentialCallers(APP, keys, tokens, () => callers)
}

function person(id: string, perms: readonly PermissionEntry[], kind: LabelledTestCaller['kind'] = 'human'): LabelledTestCaller {
	const email = kind === 'human' ? `${id}@notes.test` : null
	return {
		kind,
		app: null,
		link: null,
		terminal: null,
		id,
		label: `${id}@notes.test`,
		email,
		affiliation: 'internal',
		disabled: false,
		lastSignInAt: null,
		perms,
		key: `px_${id}`,
		cookie: null,
	}
}

const holder: LinkTestCaller = {
	kind: 'link',
	app: null,
	link: { mount: 'shared', chain: [NOTE, ACME] },
	terminal: null,
	id: 'link-1',
	label: null,
	email: null,
	affiliation: 'internal',
	disabled: false,
	lastSignInAt: null,
	perms: [entry('notes.read', NOTE)],
	key: 'px_holder',
	cookie: null,
}

const owner = person('owner', roleEntries('owner', ACME))
const editor = person('editor', roleEntries('editor', ACME))
const manager = person('manager', [entry('notes.admin', ACME), ...roleEntries('editor', ACME)])
const starter = person('starter', [entry('workspaces.create')])
const scopedStarter = person('scoped-starter', [entry('workspaces.create', ACME)])
const script = person('script', [entry('workspaces.create')], 'machine')
const sharer = person('sharer', [entry('notes.share', ACME)])
const outsider = person('outsider', roleEntries('owner', OTHER))
const coOwner = person('co-owner', roleEntries('owner', ACME))
const connector = person('connector', [entry('notes.share', ACME), entry('notes.read', ACME), entry('notes.admin', ACME)], 'app')

const standIn = (extra: readonly Held[] = [], tokens: ReadonlyMap<string, MintedToken> = new Map()) =>
	kitMembership(
		artifact,
		callersOf([
			...extra,
			{ caller: owner, memberships: [{ role: 'owner', scope: ACME }] },
			{ caller: editor, memberships: [{ role: 'editor', scope: ACME }] },
			{ caller: manager, memberships: [{ role: 'editor', scope: ACME }] },
			{ caller: starter, memberships: [] },
			{ caller: scopedStarter, memberships: [] },
			{ caller: script, memberships: [] },
			{ caller: sharer, memberships: [] },
			{ caller: outsider, memberships: [{ role: 'owner', scope: OTHER }] },
			{ caller: holder, memberships: [] },
			{ caller: connector, memberships: [] },
		], tokens),
	)

const as = (caller: TestCaller, requestId = 'req-1'): MembershipCaller => ({ app: APP, credential: caller.key, requestId })

/** A grant the proxy would obtain for `endpoint`, or the refusal's reason. */
async function delegation(membership: ReturnType<typeof standIn>, caller: TestCaller, endpoint: string, requestId = 'req-1'): Promise<string> {
	const granted = await membership.rpc.requestDelegation({ ...as(caller, requestId), endpoint })
	return granted.ok ? granted.grant : granted.reason
}

describe('the stand-in issues a delegation grant as IAM does', () => {
	test('a disabled principal is refused as IAM refuses it, and its directory entry says disabled', async () => {
		const disabledOwner = { ...person('disabled-owner', roleEntries('owner', ACME)), disabled: true }
		const membership = standIn([{ caller: disabledOwner, memberships: [{ role: 'owner', scope: ACME }] }])
		expect(await delegation(membership, disabledOwner, 'api.members.invite')).toBe('disabled')
		const listed = await membership.rpc.listMembers({ ...as(owner), scope: ACME })
		expect(listed.ok && listed.members.find((member) => member.principalId === 'disabled-owner')?.disabled).toBe(true)
	})

	test('to a person who holds the endpoint action somewhere, for an endpoint that spends one', async () => {
		const membership = standIn()
		expect(await delegation(membership, owner, 'api.members.invite')).toStartWith('grant_')
		expect(await delegation(membership, editor, 'api.members.invite')).toBe('not_allowed')
		expect(await delegation(membership, script, 'api.workspaces.create')).toBe('not_allowed')
		expect(await delegation(membership, owner, 'api.notes.get')).toBe('invalid_request')
	})

	test('a grant is spent once, by its own caller and request, and a mismatched attempt spends it too', async () => {
		const membership = standIn()
		const invite = { scope: ACME, role: 'editor', member: { email: 'ann@example.test' } }
		const grant = await delegation(membership, owner, 'api.members.invite')
		expect(await membership.rpc.assignMember({ ...as(owner, 'req-2'), delegation: grant, ...invite })).toMatchObject({ reason: 'invalid_delegation' })
		expect(await membership.rpc.assignMember({ ...as(owner), delegation: grant, ...invite })).toMatchObject({ reason: 'invalid_delegation' })
		const fresh = await delegation(membership, owner, 'api.members.invite')
		expect(await membership.rpc.assignMember({ ...as(owner), delegation: fresh, ...invite })).toMatchObject({ ok: true })
		expect(await membership.rpc.assignMember({ ...as(owner), delegation: fresh, ...invite })).toMatchObject({ reason: 'invalid_delegation' })
	})
})

describe('the stand-in creates a scope for a global holder of the creating action only', () => {
	test('a global grant creates a new value with the creator role; a grant in one value is not_allowed', async () => {
		const membership = standIn()
		const created = await membership.rpc.createScope({
			...as(starter),
			delegation: await delegation(membership, starter, 'api.workspaces.create'),
			dimension: 'workspace',
		})
		expect(created).toMatchObject({ ok: true, scope: { type: 'workspace' }, role: 'owner' })
		const refused = await membership.rpc.createScope({
			...as(scopedStarter),
			delegation: await delegation(membership, scopedStarter, 'api.workspaces.create'),
			dimension: 'workspace',
		})
		expect(refused).toEqual({ ok: false, reason: 'not_allowed' })
		expect(membership.asked.map((write) => `${write.operation} ${write.principalId}`)).toEqual(['createScope starter'])
	})
})

describe('the stand-in assigns and revokes under members.manage, assignableBy and the role ceiling', () => {
	const assign = async (
		membership: ReturnType<typeof standIn>,
		caller: TestCaller,
		scope: Scope,
		role: string,
		member: MemberTarget = { email: 'ann@example.test' },
	) => membership.rpc.assignMember({ ...as(caller), delegation: await delegation(membership, caller, 'api.members.invite'), scope, role, member })

	test('an owner invites an address, which changes no directory, and assigns a known person, who is listed from then on', async () => {
		const membership = standIn()
		expect(await assign(membership, owner, ACME, 'editor')).toMatchObject({ ok: true, invited: { role: 'editor' } })
		expect(await assign(membership, owner, ACME, 'owner', { principalId: 'starter' })).toMatchObject({
			ok: true,
			assigned: { principalId: 'starter', role: 'owner' },
		})
		expect(await assign(membership, owner, ACME, 'editor', { principalId: 'nobody' })).toEqual({ ok: false, reason: 'not_found' })
		const listed = await membership.rpc.listMembers({ ...as(owner), scope: ACME })
		expect(listed.ok ? listed.members.map((member) => member.principalId).sort() : listed.reason).toEqual(['editor', 'manager', 'owner', 'starter'])
		expect(membership.permsOf(starter)).toEqual([entry('workspaces.create'), ...roleEntries('owner', ACME)])
	})

	test('an external person is assigned only a role the contract declares external, as IAM does', async () => {
		const partner: LabelledTestCaller = { ...person('partner', []), affiliation: 'external' }
		const membership = standIn([{ caller: partner, memberships: [] }])
		expect(await assign(membership, owner, ACME, 'editor', { principalId: 'partner' })).toMatchObject({ ok: false, reason: 'invalid_request' })
	})

	test('an assigner needs every action of the role but one held through a relation only, which nobody could hold to assign it', async () => {
		const editorVia = (action: string): ContractArtifact => ({
			...artifact,
			actions: { ...artifact.actions, 'notes.private': 'Read the own drafts', 'notes.audit': 'Audit' },
			relationActions: ['notes.private'],
			relations: { author: { dimension: 'note' } },
			roles: {
				...artifact.roles,
				editor: { grants: artifact.roles['editor']?.grants ?? [], member: { scope: 'workspace', assignableBy: ['owner'] }, via: { author: [action] } },
			},
		})
		const callers = callersOf([
			{ caller: owner, memberships: [{ role: 'owner', scope: ACME }] },
			{ caller: starter, memberships: [] },
		])
		const assigning = (action: string) => assign(kitMembership(editorVia(action), callers), owner, ACME, 'editor', { principalId: 'starter' })
		expect(await assigning('notes.private')).toMatchObject({ ok: true, assigned: { principalId: 'starter', role: 'editor' } })
		expect(await assigning('notes.audit')).toEqual({ ok: false, reason: 'not_allowed' })
	})

	test('members.manage counts in the value itself; a holder of it without an assigning role is not_allowed', async () => {
		const membership = standIn()
		expect(await assign(membership, owner, OTHER, 'editor')).toEqual({ ok: false, reason: 'not_allowed' })
		expect(await assign(membership, manager, ACME, 'editor')).toEqual({ ok: false, reason: 'not_allowed' })
		expect(await assign(membership, owner, ACME, 'starter')).toMatchObject({ reason: 'invalid_request' })
	})

	test('a revoke needs the authority to assign each role it removes; an unknown invitation is not_found', async () => {
		const membership = standIn()
		const revoke = async (caller: TestCaller, member: { principalId: string } | { invitationId: string }) =>
			membership.rpc.revokeMember({ ...as(caller), delegation: await delegation(membership, caller, 'api.members.remove'), scope: ACME, member })
		expect(await revoke(manager, { principalId: 'editor' })).toEqual({ ok: false, reason: 'not_allowed' })
		expect(await revoke(owner, { principalId: 'editor' })).toEqual({ ok: true })
		expect(await revoke(manager, { principalId: 'editor' })).toEqual({ ok: true })
		expect(await revoke(owner, { invitationId: 'invitation-unknown' })).toEqual({ ok: false, reason: 'not_found' })
		const invited = await assign(membership, owner, ACME, 'editor')
		const invitationId = invited.ok && 'invited' in invited ? invited.invited.invitationId : ''
		expect(await revoke(owner, { invitationId })).toEqual({ ok: true })
	})
})

describe('the stand-in issues a share link for a holder of issuedBy and every granted action on the chain', () => {
	const issue = (membership: ReturnType<typeof standIn>, caller: TestCaller, chain: Scope[] = [NOTE, ACME], days = 7) =>
		membership.rpc.issueLink({ ...as(caller), mount: 'shared', chain, days })

	test('an owner issues; a holder of notes.share without notes.read, a link holder and a bad chain or expiry do not', async () => {
		const membership = standIn()
		expect(await issue(membership, owner)).toMatchObject({ ok: true, key: expect.stringMatching(/^px_/) })
		expect(await issue(membership, sharer)).toEqual({ ok: false, reason: 'not_allowed' })
		expect(await issue(membership, holder)).toEqual({ ok: false, reason: 'not_allowed' })
		expect(await issue(membership, owner, [NOTE])).toMatchObject({ reason: 'invalid_request' })
		expect(await issue(membership, owner, [ACME])).toMatchObject({ reason: 'invalid_request' })
		expect(await issue(membership, owner, [NOTE, ACME], 31)).toMatchObject({ reason: 'invalid_request' })
	})

	test('its issuer or a members.manage holder on its chain revokes it; another caller and an unknown id do not', async () => {
		const membership = standIn()
		const issued = await issue(membership, editor)
		const id = issued.ok ? issued.id : ''
		expect(await membership.rpc.revokeLink({ ...as(outsider), id })).toEqual({ ok: false, reason: 'not_allowed' })
		expect(await membership.rpc.revokeLink({ ...as(owner), id })).toEqual({ ok: true })
		expect(await membership.rpc.revokeLink({ ...as(editor), id: 'link-unknown' })).toEqual({ ok: false, reason: 'not_found' })
	})
})

describe("a job's link operations, under its own workload key or token", () => {
	const at = Math.floor(Date.now() / 1000)
	const sharing = { id: 'job-share', actions: ['notes.read', 'notes.share'], issues: 'shared', finishesSignOuts: false, memberChanges: false }
	const silent = { id: 'job-silent', actions: ['notes.read', 'notes.share'], issues: null, finishesSignOuts: false, memberChanges: false }
	const jobs = new Map<string, JobCredential>([
		['px_job_share', { job: sharing, expiresAt: null }],
		['token-share', { job: sharing, expiresAt: at + 60 }],
		['token-spent', { job: sharing, expiresAt: at }],
		['px_job_silent', { job: silent, expiresAt: null }],
	])
	const membership = () =>
		kitMembership(artifact, credentialCallers(APP, new Map([[editor.key ?? '', editor]]), new Map(), () => [{ caller: editor, memberships: [] }], jobs))
	const asJob = (credential: string): MembershipCaller => ({ app: APP, credential, requestId: 'req-1' })

	test('a job that declares issues issues for any object of the mount, by its key or a live token', async () => {
		const stand = membership()
		expect(await stand.rpc.issueLink({ ...asJob('px_job_share'), mount: 'shared', chain: [NOTE, ACME], days: 3 })).toMatchObject({ ok: true })
		expect(await stand.rpc.issueLink({ ...asJob('token-share'), mount: 'shared', chain: [NOTE, ACME], days: 3 })).toMatchObject({ ok: true })
		expect(stand.asked.map((write) => write.principalId)).toEqual(['job-share', 'job-share'])
	})

	test('a spent token, a job without issues, and every other membership call are refused as IAM refuses them', async () => {
		const stand = membership()
		expect(await stand.rpc.issueLink({ ...asJob('token-spent'), mount: 'shared', chain: [NOTE, ACME], days: 3 })).toEqual({
			ok: false,
			reason: 'invalid_token',
		})
		expect(await stand.rpc.issueLink({ ...asJob('px_job_silent'), mount: 'shared', chain: [NOTE, ACME], days: 3 })).toEqual({
			ok: false,
			reason: 'not_allowed',
		})
		expect(await stand.rpc.listMembers({ ...asJob('px_job_share'), scope: ACME })).toEqual({ ok: false, reason: 'invalid_token' })
	})

	test('only the job that declares memberChanges hears whose access stands where, page by page', async () => {
		const reader = { id: 'job-offboard', actions: ['notes.read'], issues: null, finishesSignOuts: false, memberChanges: true }
		const visitor = { ...person('visitor', []), lastSignInAt: at }
		const people = [
			{ caller: owner, memberships: [{ role: 'owner', scope: ACME }] },
			{ caller: editor, memberships: [{ role: 'editor', scope: ACME }] },
			{ caller: visitor, memberships: [] },
			// Never held a grant and never signed in: the application hears nothing about it.
			{ caller: person('stranger', []), memberships: [] },
			{ caller: person('bot', [entry('notes.read')], 'machine'), memberships: [] },
		]
		const keys = new Map([[editor.key ?? '', editor]])
		const stand = kitMembership(
			artifact,
			credentialCallers(APP, keys, new Map(), () => people, new Map([...jobs, ['px_job_offboard', { job: reader, expiresAt: null }]])),
		)
		const asked = (credential: string, page: { after?: string; limit?: number } = {}) =>
			stand.rpc.memberChanges({ ...asJob(credential), since: null, ...page })
		expect(await asked('px_job_silent')).toEqual({ ok: false, reason: 'not_allowed' })
		expect(await asked(editor.key ?? '')).toEqual({ ok: false, reason: 'invalid_token' })
		expect(await asked('px_job_offboard', { limit: 0 })).toMatchObject({ ok: false, reason: 'invalid_request' })
		stand.setDisabled(owner, true)
		stand.revokeAll(editor)
		const first = await asked('px_job_offboard', { limit: 2 })
		expect(first).toMatchObject({
			ok: true,
			changes: [{ principalId: 'editor', state: 'no_access', changedAt: expect.any(Number) }, { principalId: 'owner', state: 'disabled' }],
			next: 'owner',
		})
		expect(await asked('px_job_offboard', { after: 'owner', limit: 2 })).toMatchObject({
			changes: [{ principalId: 'visitor', state: 'no_access', changedAt: null }],
			next: null,
		})
		stand.erase(editor)
		expect(await asked('px_job_offboard', { limit: 1 })).toMatchObject({ changes: [{ principalId: 'editor', state: 'erased' }] })
	})

	test('a job revokes only a link it issued', async () => {
		const stand = membership()
		const own = await stand.rpc.issueLink({ ...asJob('px_job_share'), mount: 'shared', chain: [NOTE, ACME], days: 3 })
		const theirs = await stand.rpc.issueLink({ ...as(editor), mount: 'shared', chain: [NOTE, ACME], days: 3 })
		expect(await stand.rpc.revokeLink({ ...asJob('px_job_share'), id: theirs.ok ? theirs.id : '' })).toEqual({ ok: false, reason: 'not_allowed' })
		expect(await stand.rpc.revokeLink({ ...asJob('token-share'), id: own.ok ? own.id : '' })).toEqual({ ok: true })
	})
})

describe('the stand-in keeps the last creator, as IAM does', () => {
	const revoke = async (membership: ReturnType<typeof standIn>, caller: TestCaller, principalId: string) =>
		membership.rpc.revokeMember({
			...as(caller),
			delegation: await delegation(membership, caller, 'api.members.remove'),
			scope: ACME,
			member: { principalId },
		})

	test("the only owner's own revoke is last_creator", async () => {
		expect(await revoke(standIn(), owner, 'owner')).toEqual({ ok: false, reason: 'last_creator' })
	})

	test('with another owner one revoke passes, and the next one of the remaining owner is last_creator', async () => {
		const membership = standIn([{ caller: coOwner, memberships: [{ role: 'owner', scope: ACME }] }])
		expect(await revoke(membership, owner, 'co-owner')).toEqual({ ok: true })
		expect(await revoke(membership, owner, 'owner')).toEqual({ ok: false, reason: 'last_creator' })
	})

	test('an owner it revoked holds none of the role, so it is granted no delegation to assign, as IAM reads the live grants', async () => {
		const membership = standIn([{ caller: coOwner, memberships: [{ role: 'owner', scope: ACME }] }])
		expect(await revoke(membership, owner, 'co-owner')).toEqual({ ok: true })
		expect(membership.permsOf(coOwner)).toEqual([])
		expect(await delegation(membership, coOwner, 'api.members.invite')).toBe('not_allowed')
		const listed = await membership.rpc.listMembers({ ...as(owner), scope: ACME })
		expect(listed.ok ? listed.members.map((member) => member.principalId) : listed.reason).not.toContain('co-owner')
	})

	test("a creator's own revoke in the value it just created is last_creator, and the directory lists the creator", async () => {
		const founder = person('founder', ['workspaces.create', 'notes.read', 'notes.write', 'notes.share', 'notes.admin'].map((action) => entry(action)))
		const membership = standIn([{ caller: founder, memberships: [] }])
		const created = await membership.rpc.createScope({
			...as(founder),
			delegation: await delegation(membership, founder, 'api.workspaces.create'),
			dimension: 'workspace',
		})
		const scope = created.ok ? created.scope : ACME
		expect(created).toMatchObject({ ok: true, role: 'owner' })
		const revoked = await membership.rpc.revokeMember({
			...as(founder),
			delegation: await delegation(membership, founder, 'api.members.remove'),
			scope,
			member: { principalId: 'founder' },
		})
		expect(revoked).toEqual({ ok: false, reason: 'last_creator' })
		const listed = await membership.rpc.listMembers({ ...as(founder), scope })
		expect(listed.ok ? listed.members.map((member) => [member.principalId, member.roles]) : listed.reason).toEqual([['founder', ['owner']]])
	})

	test('an owner it assigned counts as another holder, and the directory shows the assigned owner in place of the revoked one', async () => {
		const membership = standIn()
		const assigned = await membership.rpc.assignMember({
			...as(owner),
			delegation: await delegation(membership, owner, 'api.members.invite'),
			scope: ACME,
			role: 'owner',
			member: { principalId: 'starter' },
		})
		expect(assigned).toMatchObject({ ok: true })
		expect(await revoke(membership, owner, 'owner')).toEqual({ ok: true })
		expect(await membership.rpc.listMembers({ ...as(owner), scope: ACME })).toEqual({ ok: false, reason: 'not_allowed' })
		const listed = await membership.rpc.listMembers({ ...as(editor), scope: ACME })
		expect(listed.ok ? listed.members.map((member) => member.principalId).sort() : listed.reason).toEqual(['editor', 'manager', 'starter'])
	})
})

describe("the stand-in applies IAM's input bounds", () => {
	const longest = 'v'.repeat(MAX_MEMBERSHIP_SCOPE_PART_LENGTH)

	test('a scope type or value is 1 to the maximum characters', async () => {
		const membership = standIn()
		const list = (scope: Scope) => membership.rpc.listMembers({ ...as(owner), scope })
		expect(await list({ type: 'workspace', value: '' })).toMatchObject({ reason: 'invalid_request' })
		expect(await list({ type: 'workspace', value: `${longest}v` })).toMatchObject({ reason: 'invalid_request' })
		expect(await list({ type: 'workspace', value: longest })).toEqual({ ok: false, reason: 'not_allowed' })
		const assigned = await membership.rpc.assignMember({
			...as(owner),
			delegation: await delegation(membership, owner, 'api.members.invite'),
			scope: { type: 'workspace', value: '' },
			role: 'editor',
			member: { email: 'ann@example.test' },
		})
		expect(assigned).toMatchObject({ reason: 'invalid_request' })
	})

	test('a link chain names at most the maximum values, each one in bounds', async () => {
		const membership = standIn()
		const issue = (chain: Scope[]) => membership.rpc.issueLink({ ...as(owner), mount: 'shared', chain, days: 1 })
		expect(await issue([{ type: 'note', value: '' }, ACME])).toMatchObject({ reason: 'invalid_request' })
		const tooLong = Array.from({ length: MAX_LINK_CHAIN_LENGTH + 1 }, () => NOTE)
		expect(await issue(tooLong)).toEqual({ ok: false, reason: 'invalid_request', message: `a link chain names 1 to ${MAX_LINK_CHAIN_LENGTH} values` })
	})

	test('an invited address is normalized and at most the maximum length', async () => {
		const membership = standIn()
		const invite = async (email: string) =>
			membership.rpc.assignMember({
				...as(owner),
				delegation: await delegation(membership, owner, 'api.members.invite'),
				scope: ACME,
				role: 'editor',
				member: { email },
			})
		const local = 'a'.repeat(MAX_INVITATION_EMAIL_LENGTH - '@example.test'.length)
		expect(await invite(`${local}a@example.test`)).toMatchObject({ reason: 'invalid_request' })
		expect(await invite(` Ann@Example.TEST `)).toMatchObject({ ok: true })
		const [write] = membership.asked
		expect(write?.operation === 'assignMember' ? write.member : null).toEqual({ email: 'ann@example.test' })
		expect(await invite(`${local}@example.test`)).toMatchObject({ ok: true })
	})

	test('a lookup of an empty or too long principal id finds no member', async () => {
		const blank = person('', roleEntries('editor', ACME))
		const membership = standIn([{ caller: blank, memberships: [{ role: 'editor', scope: ACME }] }])
		const find = (principalId: string) => membership.rpc.findMember({ ...as(owner), scope: ACME, principalId, action: 'notes.read' })
		expect(await find('')).toEqual({ ok: true, member: null })
		expect(await find(`${longest}v`)).toEqual({ ok: true, member: null })
		expect(await find('editor')).toMatchObject({ ok: true, member: { principalId: 'editor' } })
	})
})

describe('the stand-in resolves a credential as IAM does', () => {
	test('a credential presented for another application is invalid_token', async () => {
		const membership = standIn()
		const asked = await membership.rpc.requestDelegation({ ...as(owner), app: 'other@test', endpoint: 'api.members.invite' })
		expect(asked).toEqual({ ok: false, reason: 'invalid_token' })
	})

	test("another application's connector manages no member, lists none and issues no link", async () => {
		const membership = standIn()
		expect(await membership.rpc.requestDelegation({ ...as(connector), endpoint: 'api.members.invite' })).toEqual({ ok: false, reason: 'invalid_token' })
		expect(await membership.rpc.listMembers({ ...as(connector), scope: ACME })).toEqual({ ok: false, reason: 'invalid_token' })
		expect(await membership.rpc.issueLink({ ...as(connector), mount: 'shared', chain: [NOTE, ACME], days: 1 })).toEqual({
			ok: false,
			reason: 'invalid_token',
		})
	})

	test('a token counts until its exp, and not at it', () => {
		const at = Math.floor(Date.now() / 1000)
		const tokens = new Map<string, MintedToken>([['live', { caller: owner, expiresAt: at + 60 }], ['spent', { caller: owner, expiresAt: at }]])
		const callers = callersOf([], tokens)
		expect(callers.byCredential(APP, 'live')).toBe(owner)
		expect(callers.byCredential(APP, 'spent')).toBeUndefined()
		expect(callers.byCredential('other@test', 'live')).toBeUndefined()
	})
})

describe("an agent's token is held as IAM holds it (ADR-0090)", () => {
	const until = Math.floor(Date.now() / 1000) + 3600
	const agent = (caller: TestCaller, entries: readonly PermissionEntry[], mode: 'read' | 'write'): MintedToken => ({
		caller,
		expiresAt: until,
		agent: { entries, mode },
	})
	const tokens = new Map<string, MintedToken>([
		['agent-read', agent(owner, roleEntries('owner', ACME), 'read')],
		['agent-write', agent(owner, roleEntries('owner', ACME), 'write')],
		// Narrowed to another workspace: the owner's entries at ACME are dropped.
		['agent-elsewhere', agent(owner, [], 'write')],
		// The token names the owner's entries, but the person now holds the editor's only.
		['agent-stale', agent(editor, roleEntries('owner', ACME), 'write')],
	])
	const asToken = (credential: string): MembershipCaller => ({ app: APP, credential, requestId: 'req-1' })

	test("it reads with its own entries that the person still holds, and writes only under a 'write' grant", async () => {
		const membership = standIn([], tokens)
		expect((await membership.rpc.listMembers({ ...asToken('agent-read'), scope: ACME })).ok).toBe(true)
		expect(await membership.rpc.listMembers({ ...asToken('agent-elsewhere'), scope: ACME })).toEqual({ ok: false, reason: 'not_allowed' })
		expect((await membership.rpc.listMembers({ ...as(owner), scope: ACME })).ok).toBe(true)
		const invite = (credential: string) => membership.rpc.requestDelegation({ ...asToken(credential), endpoint: 'api.members.invite' })
		expect(await invite('agent-read')).toEqual({ ok: false, reason: 'not_allowed' })
		expect(await invite('agent-write')).toEqual(expect.objectContaining({ ok: true }))
		expect(await invite('agent-elsewhere')).toEqual({ ok: false, reason: 'not_allowed' })
		expect(await invite('agent-stale')).toEqual({ ok: false, reason: 'not_allowed' })
		expect((await membership.rpc.listMembers({ ...asToken('agent-stale'), scope: ACME })).ok).toBe(true)
	})

	test("a person signed in at a terminal: the agent is held to the person's own permissions, not the terminal's ceiling", async () => {
		// The ceiling admits nothing; IAM's exchange resolves the person and carries no terminal.
		const atDesk: LabelledTestCaller = { ...owner, terminal: { id: 'front-desk', label: 'Front desk', ceiling: [], perms: [] } }
		const membership = standIn(
			[{ caller: atDesk, memberships: [{ role: 'owner', scope: ACME }] }],
			new Map([['agent-desk', agent(atDesk, roleEntries('owner', ACME), 'read')]]),
		)
		expect((await membership.rpc.listMembers({ ...asToken('agent-desk'), scope: ACME })).ok).toBe(true)
	})

	test("it revokes the person's link only where it could issue one", async () => {
		const membership = standIn([], tokens)
		const issued = await membership.rpc.issueLink({ ...as(owner), mount: 'shared', chain: [NOTE, ACME], days: 1 })
		if (!issued.ok) throw new Error('the owner issues a link of the note')
		expect(await membership.rpc.revokeLink({ ...asToken('agent-elsewhere'), id: issued.id })).toEqual({ ok: false, reason: 'not_allowed' })
		expect(await membership.rpc.revokeLink({ ...asToken('agent-read'), id: issued.id })).toEqual({ ok: false, reason: 'not_allowed' })
		expect(await membership.rpc.revokeLink({ ...asToken('agent-write'), id: issued.id })).toEqual({ ok: true })
	})
})

describe('a delegation grant expires at its expiresAt, as IAM consumes it', () => {
	afterEach(() => {
		setSystemTime()
	})

	test('a grant spent one second before it passes; one spent at it is invalid_delegation', async () => {
		const start = new Date('2026-10-13T12:00:00Z')
		const revokeAt = async (offset: number) => {
			setSystemTime(start)
			const membership = standIn()
			const grant = await delegation(membership, owner, 'api.members.remove')
			setSystemTime(new Date(start.getTime() + offset * 1000))
			return membership.rpc.revokeMember({ ...as(owner), delegation: grant, scope: ACME, member: { principalId: 'editor' } })
		}
		expect(await revokeAt(DELEGATION_GRANT_TTL_SECONDS - 1)).toEqual({ ok: true })
		expect(await revokeAt(DELEGATION_GRANT_TTL_SECONDS)).toEqual({ ok: false, reason: 'invalid_delegation' })
	})
})

describe('a member manager of the generated cases holds the least IAM requires', () => {
	const team = compileContract(
		defineContract({
			app: 'teams',
			dimensions: { team: { members: { manage: 'teams.admin', list: 'teams.read' } } },
			actions: { 'teams.read': 'Read', 'teams.write': 'Write', 'teams.audit': 'Audit', 'teams.admin': 'Manage members' },
			roles: {
				viewer: { grants: ['teams.read'], member: { scope: 'team', assignableBy: ['lead'] } },
				editor: { grants: ['teams.read', 'teams.write'], member: { scope: 'team', assignableBy: ['lead', 'editor'] } },
				auditor: { grants: ['teams.read', 'teams.audit'], member: { scope: 'team', assignableBy: ['lead'] } },
				lead: { grants: ['teams.read', 'teams.write', 'teams.admin'], member: { scope: 'team', assignableBy: ['lead'] } },
			},
		}, (c) => ({
			api: c.rpc('/api', { callers: ['human'] }, {
				invite: c.mutation({
					input: z.strictObject({ teamId: z.string(), role: z.string() }),
					output: z.strictObject({ ok: z.boolean() }),
					access: { action: 'teams.admin', in: 'team', from: 'teamId' },
				}),
			}),
		})),
		{},
	)
	const scope = { type: 'team', value: 't-1' }

	test('the role the input names: one assigning role and its actions, no other role', () => {
		expect(managerGrants(team, 'teams.admin', { teamId: 't-1', role: 'editor' }, scope)).toEqual([
			{ action: 'teams.admin', scope },
			{ action: 'teams.read', scope },
			{ action: 'teams.write', scope },
			{ role: 'editor', scope },
		])
	})

	test('the assigner is the role that adds the fewest actions beyond those held anyway, not the one with fewest grants', () => {
		const shop = compileContract(
			defineContract({
				app: 'shop',
				dimensions: { team: { members: { manage: 'teams.admin', list: 'teams.read' } } },
				actions: { 'teams.read': 'Read', 'teams.write': 'Write', 'teams.audit': 'Audit', 'teams.admin': 'Manage members' },
				roles: {
					editor: { grants: ['teams.read', 'teams.write'], member: { scope: 'team', assignableBy: ['owner', 'auditor'] } },
					owner: { grants: ['teams.read', 'teams.write', 'teams.admin'], member: { scope: 'team', assignableBy: ['owner'] } },
					auditor: { grants: ['teams.audit'], member: { scope: 'team', assignableBy: ['owner'] } },
				},
			}, (c) => ({
				api: c.rpc('/api', { callers: ['human'] }, {
					invite: c.mutation({
						input: z.strictObject({ teamId: z.string(), role: z.string() }),
						output: z.strictObject({ ok: z.boolean() }),
						access: { action: 'teams.admin', in: 'team', from: 'teamId' },
					}),
				}),
			})),
			{},
		)
		expect(managerGrants(shop, 'teams.admin', { teamId: 't-1', role: 'editor' }, scope)).toEqual([
			{ action: 'teams.admin', scope },
			{ action: 'teams.read', scope },
			{ action: 'teams.write', scope },
			{ role: 'owner', scope },
		])
	})

	test('an input that names no role covers every membership role through the one role that assigns them all', () => {
		expect(managerGrants(team, 'teams.admin', { teamId: 't-1' }, scope)).toEqual([
			{ action: 'teams.admin', scope },
			{ action: 'teams.audit', scope },
			{ action: 'teams.read', scope },
			{ action: 'teams.write', scope },
			{ role: 'lead', scope },
		])
	})
})

describe('an application-wide role in assignableBy assigns as IAM counts it: held globally, or in the value', () => {
	const staffed = compileContract(
		defineContract({
			app: 'teams',
			dimensions: { team: { members: { manage: 'teams.admin', list: 'teams.read' } } },
			actions: { 'teams.read': 'Read', 'teams.write': 'Write', 'teams.audit': 'Audit', 'teams.admin': 'Manage members' },
			roles: {
				editor: { grants: ['teams.read', 'teams.write'], member: { scope: 'team', assignableBy: ['lead', 'staff'] } },
				lead: { grants: ['teams.read', 'teams.write', 'teams.audit', 'teams.admin'], member: { scope: 'team', assignableBy: ['lead'] } },
				staff: { grants: ['teams.read', 'teams.write', 'teams.admin'] },
			},
		}, (c) => ({
			api: c.rpc('/api', { callers: ['human'] }, {
				invite: c.mutation({
					input: z.strictObject({ teamId: z.string(), role: z.string() }),
					output: z.strictObject({ ok: z.boolean() }),
					access: { action: 'teams.admin', in: 'team', from: 'teamId' },
				}),
			}),
		})),
		{},
	)
	const T1: Scope = { type: 'team', value: 't-1' }
	const T2: Scope = { type: 'team', value: 't-2' }
	const staffActions = ['teams.read', 'teams.write', 'teams.admin']
	const globalStaff = person('global-staff', staffActions.map((action) => entry(action)))
	const otherStaff = person('other-staff', staffActions.map((action) => entry(action, T2)))
	const membership = kitMembership(
		staffed,
		callersOf([
			{ caller: globalStaff, memberships: [{ role: 'staff', scope: null }] },
			{ caller: otherStaff, memberships: [{ role: 'staff', scope: T2 }] },
		]),
	).rpc
	const assign = async (caller: TestCaller, scope: Scope, role: string) => {
		const granted = await membership.requestDelegation({ ...as(caller), endpoint: 'api.invite' })
		const grant = granted.ok ? granted.grant : granted.reason
		return membership.assignMember({ ...as(caller), delegation: grant, scope, role, member: { email: 'ann@example.test' } })
	}

	test('a global holder assigns in every value, a role assignableBy does not name excepted', async () => {
		expect(await assign(globalStaff, T1, 'editor')).toMatchObject({ ok: true, invited: { role: 'editor' } })
		expect(await assign(globalStaff, T1, 'lead')).toEqual({ ok: false, reason: 'not_allowed' })
	})

	test('a holder in another value assigns there and not here', async () => {
		expect(await assign(otherStaff, T2, 'editor')).toMatchObject({ ok: true })
		expect(await assign(otherStaff, T1, 'editor')).toEqual({ ok: false, reason: 'not_allowed' })
	})

	test('the generated cases hold the application-wide assigner in the value where it adds the fewest actions', () => {
		expect(managerGrants(staffed, 'teams.admin', { teamId: 't-1', role: 'editor' }, T1)).toEqual([
			{ action: 'teams.admin', scope: T1 },
			{ action: 'teams.read', scope: T1 },
			{ action: 'teams.write', scope: T1 },
			{ role: 'staff', scope: T1 },
		])
	})
})

describe('the stand-in answers an invitation as IAM does: the open one again, a resend, a cancel by id', () => {
	const invite = async (membership: ReturnType<typeof standIn>, email = 'ann@example.test', resend?: boolean) => {
		const grant = await delegation(membership, owner, 'api.members.invite')
		const invited = await membership.rpc.assignMember({
			...as(owner),
			delegation: grant,
			scope: ACME,
			role: 'editor',
			member: { email },
			...(resend === undefined ? {} : { invitation: { resend } }),
		})
		if (!invited.ok || !('invited' in invited)) throw new Error('no invitation')
		return invited.invited
	}
	const cancel = async (membership: ReturnType<typeof standIn>, invitationId: string) =>
		membership.rpc.revokeMember({
			...as(owner),
			delegation: await delegation(membership, owner, 'api.members.remove'),
			scope: ACME,
			member: { invitationId },
		})

	afterEach(() => setSystemTime())

	test('a repeat answers the same open invitation and sends nothing; a resend keeps its id, restarts its 7 days and is sent again', async () => {
		const membership = standIn()
		setSystemTime(new Date('2026-10-14T10:00:00Z'))
		const first = await invite(membership)
		const opened = Date.parse('2026-10-14T10:00:00Z') / 1000
		expect(membership.invitations().map((sent) => sent.sentAt)).toEqual([opened])
		setSystemTime(new Date('2026-10-14T12:00:00Z'))
		expect(await invite(membership, 'Ann@Example.test')).toEqual(first)
		expect(membership.invitations().map((sent) => sent.sentAt)).toEqual([opened])
		setSystemTime(new Date('2026-10-15T10:00:00Z'))
		const resent = await invite(membership, 'ann@example.test', true)
		expect(resent).toEqual({ ...first, expiresAt: first.expiresAt + 24 * 60 * 60 })
		expect(await invite(membership)).toEqual(resent)
		expect(membership.invitations().map((sent) => sent.sentAt)).toEqual([opened + 24 * 60 * 60])
	})

	test("an invitation keeps the person's language it names; a resend that names one replaces it, one that names none keeps it", async () => {
		const membership = standIn()
		const assign = async (invitation: { readonly locale?: 'uk' | 'cs'; readonly resend?: boolean }) =>
			membership.rpc.assignMember({
				...as(owner),
				delegation: await delegation(membership, owner, 'api.members.invite'),
				scope: ACME,
				role: 'editor',
				member: { email: 'ann@example.test' },
				invitation,
			})
		await assign({ locale: 'uk' })
		expect(membership.invitations().map((sent) => sent.locale)).toEqual(['uk'])
		await assign({ resend: true })
		expect(membership.invitations().map((sent) => sent.locale)).toEqual(['uk'])
		await assign({ resend: true, locale: 'cs' })
		expect(membership.invitations().map((sent) => sent.locale)).toEqual(['cs'])
		await invite(membership, 'bo@example.test')
		expect(membership.invitations().find((sent) => sent.email === 'bo@example.test')).not.toHaveProperty('locale')
	})

	describe('its e-mail is written in the language IAM would choose', () => {
		const ACCEPT = 'http://localhost:4000/__fabrika/dev/accept?invitation=x'
		const membershipOf = (overrides: Partial<Pick<typeof artifact, 'locale' | 'displayName' | 'mail'>> = {}) =>
			kitMembership(
				{ ...artifact, ...overrides },
				callersOf([{ caller: owner, memberships: [{ role: 'owner', scope: ACME }] }, { caller: coOwner, memberships: [{ role: 'owner', scope: ACME }] }]),
			)
		const assign = async (
			membership: ReturnType<typeof membershipOf>,
			email: string,
			invitation: { readonly locale?: 'uk' | 'cs' | 'en'; readonly message?: string; readonly label?: string; readonly resend?: boolean } = {},
			sender = owner,
		) => {
			const invited = await membership.rpc.assignMember({
				...as(sender),
				delegation: await delegation(membership, sender, 'api.members.invite'),
				scope: ACME,
				role: 'editor',
				member: { email },
				invitation,
			})
			if (!invited.ok || !('invited' in invited)) throw new Error('no invitation')
			return invited.invited.invitationId
		}

		test("the invitation's language beats the application's; without either it is English", async () => {
			const czech = membershipOf({ locale: 'cs', displayName: 'Poznámky' })
			const ukrainian = await assign(czech, 'ann@example.test', { locale: 'uk' })
			const plain = await assign(czech, 'bo@example.test')
			expect(czech.invitations().map((sent) => [sent.email, sent.mailLocale])).toEqual([['ann@example.test', 'uk'], ['bo@example.test', 'cs']])
			expect(czech.invitationMail(ukrainian, ACCEPT)?.subject).toBe('Запрошення до застосунку Poznámky')
			expect(czech.invitationMail(plain, ACCEPT)?.subject).toBe('Pozvánka do aplikace Poznámky')
			const english = membershipOf()
			expect(english.invitationMail(await assign(english, 'ann@example.test'), ACCEPT)?.subject).toBe('You are invited to notes@test')
		})

		test('without a display name it names the application by its environment id, as IAM does', async () => {
			const membership = membershipOf({ mail: { invitation: { en: { subject: 'Join {{displayName}}', text: '{{actionUrl}}' } } } })
			const named = membershipOf({ displayName: 'Notes' })
			expect(membership.invitationMail(await assign(membership, 'ann@example.test'), ACCEPT)?.subject).toBe('Join notes@test')
			expect(named.invitationMail(await assign(named, 'ann@example.test'), ACCEPT)?.subject).toBe('You are invited to Notes')
		})

		test("it names the inviter's message and company, places the link, and says how the addressee accepts", async () => {
			const membership = membershipOf()
			const toStranger = await assign(membership, 'ann@example.test', { locale: 'uk', message: 'Вітаємо', label: 'Acme' })
			const mail = membership.invitationMail(toStranger, ACCEPT)
			expect(mail?.text).toContain(ACCEPT)
			expect(mail?.text).toContain('owner@notes.test пише:')
			expect(mail?.text).toContain('Вітаємо')
			expect(mail?.text).toContain('організація: Acme')
			expect(mail?.text).toContain('тут ще немає облікового запису')
			const toPerson = await assign(membership, 'owner@notes.test')
			expect(membership.invitationMail(toPerson, ACCEPT)?.text).toContain('sign in with this address to accept')
			expect(membership.invitationMail('invitation-unknown', ACCEPT)).toBeUndefined()
		})

		test("the application's template of the e-mail's language is used, IAM's wording for a language without one", async () => {
			const membership = membershipOf({
				locale: 'cs',
				mail: { invitation: { uk: { subject: 'Ласкаво просимо до {{displayName}}', text: 'Посилання: {{actionUrl}}' } } },
			})
			expect(membership.invitationMail(await assign(membership, 'ann@example.test', { locale: 'uk' }), ACCEPT)).toMatchObject({
				subject: 'Ласкаво просимо до notes@test',
				text: `Посилання: ${ACCEPT}`,
			})
			expect(membership.invitationMail(await assign(membership, 'bo@example.test'), ACCEPT)?.subject).toBe('Pozvánka do aplikace notes@test')
		})

		test("a template that names {{appUrl}} is used with the application's address, IAM's wording without one", async () => {
			const membership = membershipOf({
				mail: { invitation: { en: { subject: 'Join {{displayName}}', text: 'Accept: {{actionUrl}}\n\nThen open {{appUrl}}' } } },
			})
			const id = await assign(membership, 'ann@example.test')
			expect(membership.invitationMail(id, ACCEPT, 'http://localhost:4000/')).toMatchObject({
				subject: 'Join notes@test',
				text: `Accept: ${ACCEPT}\n\nThen open http://localhost:4000/`,
			})
			expect(membership.invitationMail(id, ACCEPT)?.subject).toBe('You are invited to notes@test')
		})

		test("an accepted invitation's language is the person's, for the next invitation that names none; a resend may name another", async () => {
			const membership = membershipOf({ locale: 'cs' })
			membership.accept(await assign(membership, 'ann@example.test', { locale: 'uk' }))
			const next = await assign(membership, 'ann@example.test')
			expect(membership.invitations().find((sent) => sent.id === next)?.mailLocale).toBe('uk')
			await assign(membership, 'ann@example.test', { locale: 'en', resend: true })
			expect(membership.invitations().find((sent) => sent.id === next)?.mailLocale).toBe('en')
		})

		test('a resend keeps the message it names none for, and names the member who sent it again, as IAM names its caller', async () => {
			const membership = membershipOf()
			const id = await assign(membership, 'ann@example.test', { message: 'Welcome aboard' })
			expect(membership.invitationMail(id, ACCEPT)?.text).toContain('owner@notes.test writes:')
			await assign(membership, 'ann@example.test', { resend: true }, coOwner)
			const resent = membership.invitationMail(id, ACCEPT)?.text
			expect(resent).toContain('co-owner@notes.test writes:')
			expect(resent).toContain('Welcome aboard')
		})
	})

	test('a cancelled or expired invitation is no longer open: the next one has a new id; a repeated cancel answers the same', async () => {
		const membership = standIn()
		const first = await invite(membership)
		expect(await cancel(membership, first.invitationId)).toEqual({ ok: true })
		expect(await cancel(membership, first.invitationId)).toEqual({ ok: true })
		const second = await invite(membership)
		expect(second.invitationId).not.toBe(first.invitationId)
		setSystemTime(new Date((second.expiresAt + 1) * 1000))
		expect((await invite(membership)).invitationId).not.toBe(second.invitationId)
	})

	test('a seeded invitation and link are cancelled and revoked by id; another scope or a stranger is still refused', async () => {
		const membership = standIn()
		const seeded = membership.seedInvitation(ACME, 'editor', 'bo@example.test')
		expect(await invite(membership, 'bo@example.test')).toMatchObject({ invitationId: seeded })
		expect(await cancel(membership, membership.seedInvitation(OTHER, 'editor', 'bo@example.test'))).toEqual({ ok: false, reason: 'not_found' })
		expect(await cancel(membership, seeded)).toEqual({ ok: true })
		const link = membership.seedLink(sharer.id, 'shared', [NOTE, ACME])
		expect(await membership.rpc.revokeLink({ ...as(editor), id: link })).toEqual({ ok: false, reason: 'not_allowed' })
		expect(await membership.rpc.revokeLink({ ...as(sharer), id: link })).toEqual({ ok: true })
		expect(await membership.rpc.revokeLink({ ...as(sharer), id: 'link-unknown' })).toEqual({ ok: false, reason: 'not_found' })
	})
})

describe("the stand-in refuses an organization's mailbox for an external role (internal_mailbox), as IAM does", () => {
	const partnered = compileContract(
		defineContract({
			app: 'notes',
			dimensions: { workspace: { members: { manage: 'members.manage', list: 'notes.read' } } },
			actions: { 'notes.read': 'Read', 'members.manage': 'Manage members' },
			roles: {
				owner: { grants: ['notes.read', 'members.manage'], member: { scope: 'workspace', assignableBy: ['owner'] } },
				partner: { grants: ['notes.read'], member: { scope: 'workspace', assignableBy: ['owner'] }, external: true },
			},
		}, (c) => ({
			api: c.rpc('/api', { callers: ['human'] }, {
				invite: c.mutation({
					input: z.strictObject({ workspaceId: z.string(), email: z.string() }),
					output: z.strictObject({ ok: z.boolean() }),
					access: { action: 'members.manage', in: 'workspace', from: 'workspaceId' },
				}),
			}),
		})),
		{},
	)
	const admin = person('admin', [entry('notes.read', ACME), entry('members.manage', ACME)])
	const membership = kitMembership(partnered, callersOf([{ caller: admin, memberships: [{ role: 'owner', scope: ACME }] }]), {
		emails: ['Boss@Partner.example'],
		domains: ['acme.example'],
	}).rpc
	const invite = async (role: string, email: string) => {
		const granted = await membership.requestDelegation({ ...as(admin), endpoint: 'api.invite' })
		const grant = granted.ok ? granted.grant : granted.reason
		return membership.assignMember({ ...as(admin), delegation: grant, scope: ACME, role, member: { email } })
	}

	test('a named address or domain is refused for the external role and invited to an internal one', async () => {
		expect(await invite('partner', 'ann@ACME.example')).toEqual({ ok: false, reason: 'internal_mailbox' })
		expect(await invite('partner', 'boss@partner.example')).toEqual({ ok: false, reason: 'internal_mailbox' })
		expect(await invite('partner', 'eve@partner.example')).toMatchObject({ ok: true, invited: { role: 'partner' } })
		expect(await invite('owner', 'ann@acme.example')).toMatchObject({ ok: true, invited: { role: 'owner' } })
	})
})
