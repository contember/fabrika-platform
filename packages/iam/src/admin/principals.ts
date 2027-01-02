import {
	type AccountReachDto,
	type AccountsDto,
	type AccountsInput,
	type CursorList,
	ERASE_AFTER_DISABLED_SECONDS,
	IAM_FEATURES,
	type InviteRequest,
	type ListPrincipalsInput,
	MAX_REACH_INVITATIONS,
	type MeDto,
	type OpenInvitationDto,
	type PrincipalDetail,
	type PrincipalGrantDto,
	type PrincipalIdInput,
	type PrincipalListItem,
	type PromotePrincipalInput,
	type UpdatePrincipalInput,
} from '@fabrika/iam-contract'
import { registeredLanding } from '../app-presentation'
import { openMailSignIns } from '../auth'
import { issuedKeysReach } from '../credentials-gate'
import { prefetchedRepositories, type PrincipalRow, principalStatus } from '../db'
import { normalizeEmailIdentity } from '../email-identity'
import { unixNow } from '../repositories/sql'
import { type AuthorityServices, reachesCrossAppAuthority, resolvePermissionsAt } from '../resolve'
import { parseStoredVia } from '../stored-permissions'
import { heldReach } from './api-keys'
import { grantableRoles } from './app-schema'
import { type AdminContext, adminEvent, fail, requireCredentialsMode } from './context'
import { emailSignInState, requireEmailSignInFor } from './email-sign-in'
import { approvalRequestOf, grantAuthorLabels, rolePermissions, toGrantDtos } from './grant-support'
import { cursorOf, normalizeLimit } from './pagination'
import { managesApp, managesPrincipal, requireActableTarget, requireInvitableMailbox } from './user-admin'

function toPrincipalListItem(row: PrincipalRow): PrincipalListItem {
	return {
		id: row.id,
		type: row.type,
		label: row.label,
		email: row.email,
		externalId: row.external_id,
		status: principalStatus(row),
		affiliation: row.affiliation,
		createdAt: row.created_at,
	}
}

export function me(c: AdminContext): MeDto {
	const me: MeDto = {
		id: c.admin.id,
		type: c.admin.type,
		label: c.admin.label ?? c.admin.id,
		permissions: c.admin.permissions,
		features: IAM_FEATURES,
	}
	return me
}

export async function listPrincipalsUseCase(c: AdminContext, input: ListPrincipalsInput): Promise<CursorList<PrincipalListItem>> {
	const limit = normalizeLimit(input.limit)
	const rows = await c.services.repositories.principals.listPrincipals({
		...(input.type !== undefined ? { type: input.type } : {}),
		...(input.status !== undefined ? { status: input.status } : {}),
		...(input.q ? { q: input.q } : {}),
		...(input.email === undefined ? {} : { email: input.email }),
		...(input.before ? { before: input.before } : {}),
		limit,
	})
	const items = rows.map(toPrincipalListItem)
	return { items, nextCursor: cursorOf(items, limit, (item) => item.id) }
}

export async function getPrincipalUseCase(c: AdminContext, input: PrincipalIdInput): Promise<PrincipalDetail> {
	return (await principalOrNull(c, input.principalId)) ?? fail(404, 'principal not found')
}

async function principalOrNull(c: AdminContext, id: string): Promise<PrincipalDetail | null> {
	const { config, repositories } = c.services
	const passwordEnabled = config.authentication.password.enabled
	// Read together, whether the principal exists or not; `authority` is one batch on D1 over every application below.
	const [authority, grants, lastSignIns, latestAction, account] = await Promise.all([
		repositories.mintReads.forPrincipalEverywhere(id, [c.app, ...config.platformAudiences], (app) => reachesCrossAppAuthority(config, app)),
		repositories.grants.listGrantsFor([id]),
		repositories.sessions.lastAppSignIns(id),
		repositories.passwords.latestAction(id),
		passwordEnabled ? repositories.passwords.getAccount(id) : null,
	])
	const reads: AuthorityServices = { repositories: prefetchedRepositories(authority, repositories), config }
	const row = await reads.repositories.principals.getPrincipalById(id)
	if (!row) {
		return null
	}

	const permissions = row.disabled_at === null ? await resolvePermissionsAt(reads, row, c.app) : []
	const now = unixNow()
	const canManage = managesPrincipal(c, row, grants.filter((grant) => grant.expires_at === null || grant.expires_at > now))
	const apps = new Set([...grants.flatMap((grant) => grant.app === null ? [] : [grant.app]), ...lastSignIns.map((login) => login.app)])
	if (grants.some((grant) => grant.app === null) || (bootstrapMailbox(c, row) && row.affiliation === 'internal')) {
		for (const app of c.services.config.platformAudiences) apps.add(app)
	}
	const access = await Promise.all(
		[...apps].sort().map(async (app) => ({
			app,
			permissions: row.disabled_at === null ? await resolvePermissionsAt(reads, row, app) : [],
			lastSignInAt: lastSignIns.find((login) => login.app === app)?.signed_in_at ?? null,
		})),
	)
	const roles = new Map(
		await Promise.all(
			[...new Set(grants.map((grant) => grant.app))].map(async (app) =>
				[app, grantableRoles(app === null ? [] : await reads.repositories.appSchema.listRoles(app))] as const
			),
		),
	)
	const authors = grantAuthorLabels(grants)
	const grantDetails: PrincipalGrantDto[] = (await toGrantDtos(grants, c.services)).map((grant) => {
		const role = roles.get(grant.app)?.find((role) => role.key === grant.roleKey)
		return {
			...grant,
			roleName: role?.name ?? null,
			rolePermissions: role?.permissions ?? [],
			...(role?.via === undefined ? {} : { roleVia: role.via }),
			grantedByLabel: grant.grantedBy === null ? null : authors.get(grant.grantedBy) ?? grant.grantedBy,
			canManage: (c.administration.kind === 'installation' || row.type === 'user') && managesApp(c.services, c.administration, grant.app),
		}
	})
	const passwordAccount = row.type === 'user' ? account : null

	const detail: PrincipalDetail = {
		...toPrincipalListItem(row),
		bootstrapMailbox: bootstrapMailbox(c, row),
		grants: grantDetails,
		permissions,
		access,
		management: {
			account: canManage,
			passwordLinks: canManage && (c.services.email !== null || c.administration.kind === 'installation'),
			audit: c.administration.kind === 'installation',
		},
		activatedAt: row.activated_at,
		disabledAt: row.disabled_at,
		authentication: {
			oidc: {
				state: !c.services.config.authentication.oidc.enabled
					? 'unavailable'
					: row.type === 'user' && row.external_id !== null
					? 'linked'
					: 'unlinked',
			},
			password: {
				delivery: c.services.email === null ? 'manual' : 'email',
				latestAction: latestAction === null ? null : {
					purpose: latestAction.purpose,
					createdAt: latestAction.created_at,
					expiresAt: latestAction.expires_at,
					closedAt: latestAction.consumed_at,
				},
				state: !c.services.config.authentication.password.enabled
					? 'unavailable'
					: row.type !== 'user'
					? 'disabled'
					: passwordAccount?.state ?? 'disabled',
			},
			email: { state: emailSignInState(c.services, row), permitted: row.email_sign_in_at !== null },
		},
	}
	return detail
}

export async function invitePrincipalUseCase(c: AdminContext, input: InviteRequest): Promise<PrincipalListItem> {
	const email = input.email.trim()
	if (email === '') return fail(400, 'email required')
	const normalizedEmail = normalizeEmailIdentity(email)
	requireInvitableMailbox(c, normalizedEmail)
	// The repositories normalize the address themselves, and twice is not the same as once (`isNormalizedMailbox`).
	const existing = await c.services.repositories.passwords.lookupActionUser(email)
	if (existing.status !== 'missing') {
		return fail(409, 'a user with this email already exists')
	}
	const affiliation = input.affiliation ?? 'internal'
	const emailSignIn = input.emailSignIn === true
	if (emailSignIn) requireEmailSignInFor(c, affiliation)
	let principal: PrincipalRow
	try {
		// The mailbox is what identifies the human; the spelling the admin typed survives as the label.
		principal = await c.services.repositories.principals.inviteUser(
			email,
			email,
			(principalId) =>
				adminEvent(c, {
					action: 'iam.principal.invite',
					resourceType: 'principal',
					resourceId: principalId,
					metadata: { affiliation, ...(emailSignIn ? { emailSignIn } : {}), ...approvalRequestOf(input) },
				}),
			affiliation,
			emailSignIn,
		)
	} catch (cause) {
		if ((await c.services.repositories.passwords.lookupActionUser(email)).status !== 'missing') {
			return fail(409, 'a user with this email already exists')
		}
		throw cause
	}
	return toPrincipalListItem(principal)
}

export async function updatePrincipalUseCase(c: AdminContext, input: UpdatePrincipalInput): Promise<PrincipalListItem> {
	const { principalId: id, disabled } = input
	const carriedOut = input.approvalRequest === undefined ? {} : { metadata: approvalRequestOf(input) }
	const row = await c.services.repositories.principals.getPrincipalById(id)
	if (!row) {
		return fail(404, 'principal not found')
	}
	await requireActableTarget(c, row)
	// Recorded only when it changes something: disabling a disabled principal is not a change.
	if (disabled) {
		const { principals, audit } = c.services.repositories
		if (row.disabled_at === null) {
			const disabling = audit.writer.changed(
				[await openMailSignIns(c.services, row), principals.disablePrincipalChange(id)],
				adminEvent(c, { action: 'iam.principal.disable', resourceType: 'principal', resourceId: id, ...carriedOut }),
			)
			// The lock first, so the disabling sees every mail opened until then, and none of them signs the person in after it.
			await audit.commit([...principals.lockStatements(id), ...disabling.statements])
		}
	} else {
		// Re-enabling gives back what a key holds, a workload's being what the schema declares at its own environment, and
		// what every key the principal issued for others holds (no more than its issuer covers); disabling narrows and is
		// never judged (ADR-0083 §8).
		if (row.disabled_at !== null) {
			const workload = await c.services.repositories.workloads.getByPrincipal(id)
			if (workload !== null) await requireCredentialsMode(c, [{ app: workload.app, scope: null }], 'enable')
			else if (row.type === 'service') await requireCredentialsMode(c, await heldReach(c, id), 'enable')
			await requireCredentialsMode(c, await issuedKeysReach(c.services, id, { kind: 'all' }), 'enable')
		}
		await c.services.repositories.principals.enablePrincipal(
			id,
			adminEvent(c, { action: 'iam.principal.enable', resourceType: 'principal', resourceId: id, ...carriedOut }),
		)
	}
	const updated = await c.services.repositories.principals.getPrincipalById(id)
	if (!updated) return fail(404, 'principal not found')
	return toPrincipalListItem(updated)
}

/**
 * Make an external user internal (ADR-0051). Its grant rows stay as they are, but what it may reach widens: it may then
 * hold any role, an OIDC login presenting its address may claim it, and a mailbox listed in `IAM_BOOTSTRAP_ADMINS`
 * becomes an installation admin at once. So the promotion revokes every session of the user and spends its pending
 * password actions in the same transaction, and its record says whether the mailbox is a bootstrap admin. There is no
 * demotion.
 */
export async function promotePrincipalUseCase(c: AdminContext, input: PromotePrincipalInput): Promise<PrincipalListItem> {
	const id = input.principalId
	const row = await c.services.repositories.principals.getPrincipalById(id)
	if (!row) {
		return fail(404, 'principal not found')
	}
	const promoted = await c.services.repositories.principals.promoteToInternal(
		id,
		adminEvent(c, {
			action: 'iam.principal.promote',
			resourceType: 'principal',
			resourceId: id,
			metadata: { bootstrapAdmin: bootstrapMailbox(c, row), ...approvalRequestOf(input) },
		}),
	)
	if (!promoted) {
		return fail(409, 'the principal is not external')
	}
	const updated = await c.services.repositories.principals.getPrincipalById(id)
	if (!updated) return fail(404, 'principal not found')
	return toPrincipalListItem(updated)
}

/**
 * Permanently erase a disabled user, an installation administrator's operation. Only a user already disabled can be
 * erased, so erasing is always a second, deliberate step after the account stopped working; a principal the caller
 * acts as, a service, and a mailbox listed in `IAM_BOOTSTRAP_ADMINS` (its next login would recreate it as an
 * installation admin) are refused. What goes and what stays is `PrincipalRepository.erasePrincipal`'s; the record
 * names the erased principal by its id only.
 */
export async function erasePrincipalUseCase(c: AdminContext, input: PrincipalIdInput): Promise<{ principalId: string }> {
	const id = input.principalId
	const row = await c.services.repositories.principals.getPrincipalById(id)
	if (!row) {
		return fail(404, 'principal not found')
	}
	if (row.type !== 'user') return fail(409, 'only a user account can be erased')
	if (row.disabled_at === null) return fail(409, 'disable the account before erasing it')
	if (id === c.admin.id) return fail(409, 'you cannot erase your own account')
	await requireActableTarget(c, row)
	if (bootstrapMailbox(c, row)) return fail(409, 'the mailbox is listed in IAM_BOOTSTRAP_ADMINS: remove it there first')
	// The proxies' revocation feed names a subject only from the rows erasure deletes, so erasure waits until every proxy
	// has read the disabling.
	const disabledBefore = Math.floor(Date.now() / 1000) - ERASE_AFTER_DISABLED_SECONDS
	if (row.disabled_at > disabledBefore) {
		return fail(409, `the account can be erased ${ERASE_AFTER_DISABLED_SECONDS / 60} minutes after it was disabled`, 'erase_too_soon')
	}
	const erased = await c.services.repositories.principals.erasePrincipal(
		id,
		disabledBefore,
		adminEvent(c, { action: 'iam.principal.erase', resourceType: 'principal', resourceId: id }),
	)
	if (!erased) {
		return fail(409, 'the account changed meanwhile: it is no longer a disabled user')
	}
	return { principalId: id }
}

/** The accounts of several mailboxes at once: who each is, and what an account of it brings beside its grants. */
export async function accountsUseCase(c: AdminContext, input: AccountsInput): Promise<AccountsDto> {
	const items: AccountsDto['items'] = []
	for (const email of input.emails) {
		// The lookup normalizes the address itself, and twice is not the same as once (`isNormalizedMailbox`).
		const user = await c.services.repositories.passwords.lookupActionUser(email)
		// An unknown mailbox is asked about too: only issued keys, each read on its own, make a known one take longer.
		const id = user.status === 'found' ? user.principal.id : NO_PRINCIPAL
		items.push({ person: await principalOrNull(c, id), reach: await accountReach(c, normalizeEmailIdentity(email), id) })
	}
	const { authentication } = c.services.config
	return {
		items,
		principal: input.principalId === undefined ? null : await principalOrNull(c, input.principalId),
		...(input.mailsFor === undefined ? {} : {
			mails: {
				passwordLinks: authentication.password.enabled && c.services.email !== null,
				landing: await registeredLanding(c.services, input.mailsFor) !== null,
			},
		}),
	}
}

async function accountReach(c: AdminContext, mailbox: string, issuer: string): Promise<AccountReachDto> {
	const reach = await issuedKeysReach(c.services, issuer, { kind: 'all' }, 'active')
	const { enabled, audience } = c.services.config.authentication.email
	const { membership } = c.services.repositories
	const sent = await membership.listOpenInvitationsOf({ invitedBy: issuer }, MAX_REACH_INVITATIONS + 1)
	const received = await membership.listOpenInvitationsOf({ email: mailbox }, MAX_REACH_INVITATIONS + 1)
	const answered = (rows: typeof sent): OpenInvitationDto[] =>
		rows.slice(0, MAX_REACH_INVITATIONS).map((row) => ({
			id: row.id,
			app: row.app,
			roleKey: row.role_key,
			scopeType: row.scope_type,
			scopeValue: row.scope_value,
			email: row.email,
			permissions: row.permissions === null ? null : rolePermissions(row.permissions),
			...(row.via === null ? {} : { via: parseStoredVia(row.via) }),
		}))
	return {
		bootstrap: c.services.config.bootstrapAdmins.has(mailbox),
		issuedKeysAt: [...new Set(reach.map(({ app }) => app))].sort((a, b) => (a ?? '').localeCompare(b ?? '')),
		issuedLinksAt: await c.services.repositories.credentials.listLiveLinkApps(issuer),
		emailSignInFor: !enabled ? [] : audience === 'external' ? ['external'] : ['internal', 'external'],
		invitationsSent: answered(sent),
		invitationsReceived: answered(received),
		moreInvitations: Math.max(sent.length, received.length) > MAX_REACH_INVITATIONS,
	}
}

const NO_PRINCIPAL = 'nobody'

/** Whether the user's mailbox is listed in `IAM_BOOTSTRAP_ADMINS`: internal, it is an installation admin. */
function bootstrapMailbox(c: AdminContext, row: PrincipalRow): boolean {
	return row.type === 'user' && row.email !== null && c.services.config.bootstrapAdmins.has(normalizeEmailIdentity(row.email))
}
