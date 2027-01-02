// An application's own people, administered by the application's own administrator: a person
// holding the application's `members.manage` globally there grants and revokes the application's global roles through
// IAM's administration API, without being an installation admin. Every change writes its audit row under the
// application, in the change's own transaction. This is authorization, never an enforcement decision (ADR-0022).

import { MAX_APP_MEMBERS_PAGE, normalizeEmailIdentity, type PermissionEntry, permits } from '@fabrika/auth-core'
import type {
	AdministeredAppDto,
	AppInput,
	AppPeopleDto,
	AppPeopleInput,
	ChangeAppRoleRequest,
	ChangeAppRoleResponse,
	GrantAppRoleRequest,
	GrantAppRoleResponse,
	RevokeAppRoleRequest,
	RevokeAppRoleResponse,
	RoleHoldersDto,
} from '@fabrika/iam-contract'
import type { IamAppContext } from '../app'
import { contractGrantProblem } from '../contract-rules'
import {
	type AppMembersRow,
	type AppSchemaRepository,
	type AuditEventInput,
	auditLabelOf,
	type DelegatedAuthority,
	ExternalGrantError,
	prefetchedRepositories,
	type PrincipalRow,
	principalStatus,
	type RequestClient,
	type RoleRow,
} from '../db'
import { appMemberPage } from '../membership'
import { unixNow } from '../repositories/sql'
import { authorityDeadline, type AuthorityServices, type HeldEntry, reachesCrossAppAuthority, resolveAuthorityAt } from '../resolve'
import { BUILTIN_ROLES } from '../roles'
import type { Services } from '../services'
import { delegatedActions, parseStoredPermissions } from '../stored-permissions'
import { recordAdminAccess } from './access'
import { fail } from './context'
import { grantsWait, requestGrantChange } from './grant-requests'
import { IAM_APP, type ResolvedAdmin } from './router'
import { administrationOf, managesApp } from './user-admin'

/** The person administering, as the console's token names it. */
interface PeopleAdministrator {
	readonly services: Services
	readonly principal: PrincipalRow
	readonly requestId: string
	readonly client: RequestClient
	readonly resolved: ResolvedAdmin
}

/**
 * An application the administrator holds `members.manage` of, globally, with its permissions there, and the authority
 * a change writes under: the administrator's grant revision and the app's schema revision, read before the check.
 */
interface AdministeredApp {
	readonly app: string
	readonly people: AppMembersRow
	readonly permissions: PermissionEntry[]
	readonly supports: readonly HeldEntry[]
	readonly authority: DelegatedAuthority
}

/**
 * The person behind the request. Only a person administers an application's people, and only through a signed-in
 * session: a `px_` key is refused, presented directly or exchanged by the proxy for a console token, because a key's own
 * grants narrow what it carries and these checks resolve the person's.
 */
async function administrator(ctx: IamAppContext): Promise<PeopleAdministrator> {
	const admin = ctx.admin
	if (admin === null) return fail(401, 'missing_token')
	if (admin.type !== 'user' || admin.audience === IAM_APP || !admin.session) {
		return fail(403, 'an application administrator is a person signed in to the console')
	}
	const principal = await ctx.services.repositories.principals.getPrincipalById(admin.id)
	if (principal === null || principalStatus(principal) === 'disabled') return fail(403, 'not_allowed')
	return { services: ctx.services, principal, requestId: ctx.requestId, client: ctx.client, resolved: admin }
}

/** What `administeredApp` reads for `app`, or for every application that declares its people (null): one batch on D1. */
async function peopleReads({ services, principal }: PeopleAdministrator, app: string | null): Promise<AuthorityServices> {
	const snapshot = await services.repositories.mintReads.forAppPeople(principal.id, app, (at) => reachesCrossAppAuthority(services.config, at))
	return { repositories: prefetchedRepositories(snapshot, services.repositories), config: services.config }
}

/** The application, when it declares its people and the administrator holds its `members.manage` globally there. */
async function administeredApp(admin: PeopleAdministrator, reads: AuthorityServices, app: string): Promise<AdministeredApp | null> {
	const schemaRevision = await reads.repositories.appSchema.getSchemaRevision(app)
	const people = await reads.repositories.appSchema.getAppMembers(app)
	if (people === null) return null
	const live = await resolveAuthorityAt(reads, admin.principal, app)
	const permissions = live.permissions
	const authority = { administratorId: admin.principal.id, app, grantRevision: admin.principal.grant_revision, schemaRevision }
	return permits(permissions, people.manage) ? { app, people, permissions, supports: live.supports, authority } : null
}

/** A delegated change that wrote nothing because the authority its check read changed meanwhile. */
async function refuseIfStale(admin: PeopleAdministrator, administered: AdministeredApp): Promise<void> {
	if (!(await admin.services.repositories.grants.delegatedAuthorityHolds(administered.authority))) {
		fail(409, 'your authority over the application changed meanwhile; try again')
	}
}

/** One answer for an unknown application and one the caller does not administer, so neither is told apart. */
async function requireAdministered(admin: PeopleAdministrator, app: string): Promise<AdministeredApp> {
	return (await administeredApp(admin, await peopleReads(admin, app), app)) ?? fail(404, 'no application whose people you administer')
}

/**
 * The application's global roles the administrator may give and take: declared by the application (never a custom
 * policy or a built-in), not a membership role, and granting nothing the administrator lacks globally there, but the
 * actions held through a relation only, which the role alone gives nobody (`delegatedActions`).
 */
async function grantableRoles(
	administered: AdministeredApp,
	appSchema: Pick<AppSchemaRepository, 'listRoles' | 'listRelationActions'>,
): Promise<RoleRow[]> {
	const roles = await appSchema.listRoles(administered.app)
	const relationActions = await appSchema.listRelationActions(administered.app)
	return roles.filter((role) =>
		role.origin === 'app' && role.member_scope === null && !Object.hasOwn(BUILTIN_ROLES, role.role_key)
		&& delegatedActions(role, relationActions).every((action) => permits(administered.permissions, action))
	)
}

/**
 * The names of the roles the administrator sees people hold but cannot give: what the application declares beside
 * `giveable`, and the built-ins. A custom policy is an IAM administrator's, so it stays a key here.
 */
function otherRoles(rows: readonly RoleRow[], giveable: ReadonlySet<string>): NonNullable<AdministeredAppDto['otherRoles']> {
	const declared = rows.filter((role) => role.origin === 'app' && !giveable.has(role.role_key) && !Object.hasOwn(BUILTIN_ROLES, role.role_key))
	return [
		...declared.map((role) => ({
			key: role.role_key,
			name: role.name,
			...(role.description === null ? {} : { description: role.description }),
			scope: role.member_scope,
		})),
		...Object.entries(BUILTIN_ROLES).map(([key, role]) => ({ key, name: role.name, scope: null })),
	]
}

/** The role a change names, read live: a change that waits for approval has no revision guard at its write. */
async function grantableRole(admin: PeopleAdministrator, administered: AdministeredApp, roleKey: string): Promise<RoleRow> {
	const role = (await grantableRoles(administered, admin.services.repositories.appSchema)).find((candidate) => candidate.role_key === roleKey)
	if (role === undefined) {
		return fail(403, `'${roleKey}' is not a global role of the application whose every action you hold`)
	}
	return role
}

/** The record of a change the administrator made, filed under the application. A user's audit label is its id. */
function peopleEvent(
	admin: PeopleAdministrator,
	app: string,
	event: { action: string; resourceId: string; metadata: unknown; diff?: unknown; resourceType?: string },
): AuditEventInput {
	return {
		requestId: admin.requestId,
		client: admin.client,
		principalId: admin.principal.id,
		principalLabel: auditLabelOf(admin.principal),
		app,
		resourceType: 'grant',
		...event,
	}
}

export async function listAdministeredApps(ctx: IamAppContext): Promise<{ items: AdministeredAppDto[] }> {
	const admin = await administrator(ctx)
	const items: AdministeredAppDto[] = []
	const [declaring, reads] = await Promise.all([admin.services.repositories.appSchema.listAppMembers(), peopleReads(admin, null)])
	for (const row of declaring) {
		const administered = await administeredApp(admin, reads, row.app)
		if (administered === null) continue
		const { appSchema } = reads.repositories
		const presentation = await appSchema.getPresentation(row.app)
		const grantable = await grantableRoles(administered, appSchema)
		const giveable = new Set(grantable.map((role) => role.role_key))
		items.push({
			app: row.app,
			displayName: presentation?.display_name ?? null,
			roles: grantable.map((role) => ({
				key: role.role_key,
				name: role.name,
				...(role.description === null ? {} : { description: role.description }),
				permissions: parseStoredPermissions(role.permissions),
			})),
			otherRoles: otherRoles(await appSchema.listRoles(row.app), giveable),
		})
	}
	return { items }
}

export async function listAppPeople(ctx: IamAppContext, input: AppPeopleInput): Promise<AppPeopleDto> {
	const admin = await administrator(ctx)
	const administered = await requireAdministered(admin, input.app)
	const page = await appMemberPage(admin.services, administered.app, administered.people, true, input.after ?? null, MAX_APP_MEMBERS_PAGE)
	return { app: administered.app, ...page }
}

/**
 * How many hold each role of the application, in one read, recorded once per call. An IAM administration answers at an
 * application it manages (`managesApp`), whose every grant it already reads; `adminRpcAuth` recorded that call. Anyone
 * else must administer the application's people, as for `appPeople.list`; without an administration it is recorded
 * here, after the check.
 */
export async function listRoleHolders(ctx: IamAppContext, input: AppInput): Promise<RoleHoldersDto> {
	const { membership } = ctx.services.repositories
	const administration = ctx.admin === null ? null : administrationOf(ctx.admin)
	if (administration !== null && managesApp(ctx.services, administration, input.app)) {
		return { app: input.app, roles: await membership.countAppRoleHolders(input.app) }
	}
	const admin = await administrator(ctx)
	const administered = await requireAdministered(admin, input.app)
	if (administration === null) {
		await recordAdminAccess(admin.services, admin.resolved, admin, { method: 'POST', route: '/admin/rpc', procedure: 'appPeople.holders' })
	}
	return { app: administered.app, roles: await membership.countAppRoleHolders(administered.app) }
}

export async function grantAppRole(ctx: IamAppContext, input: GrantAppRoleRequest): Promise<GrantAppRoleResponse> {
	const admin = await administrator(ctx)
	const administered = await requireAdministered(admin, input.app)
	const role = await grantableRole(admin, administered, input.role)
	const { principals, grants, appSchema } = admin.services.repositories
	const target = await principals.getUserByEmail(normalizeEmailIdentity(input.email))
	if (target === null || target.type !== 'user') {
		return fail(404, 'IAM knows no person by that address; an IAM administrator invites people')
	}
	const contract = await contractGrantProblem(appSchema, administered.app, { roleKey: role.role_key, permissions: null, scopeType: null }, false)
	if (contract !== null) return fail(400, contract)
	try {
		const expiresAt = await delegatedDeadline(administered, role, appSchema)
		if (await grantsWait(admin.services, administered.app)) {
			const now = unixNow()
			const holds = (await grants.listGrants(target.id)).some((grant) =>
				grant.app === administered.app && grant.role_key === role.role_key && grant.scope_value === null
				&& (grant.expires_at === null || grant.expires_at > now)
			)
			if (holds) return { principalId: target.id, role: role.role_key, granted: false }
			const pending = await requestGrantChange(admin.services, {
				app: administered.app,
				kind: 'create',
				principalId: target.id,
				grantId: null,
				against: null,
				roleKey: role.role_key,
				permissions: null,
				scopeType: null,
				scopeValues: null,
				grantExpiresAt: expiresAt,
				requestedBy: admin.principal.id,
			}, (requestId, metadata) =>
				peopleEvent(admin, administered.app, {
					action: 'iam.grant.request',
					resourceType: 'grant_request',
					resourceId: requestId,
					metadata: { ...metadata, delegated: true },
				}))
			return { principalId: target.id, role: role.role_key, granted: false, pending }
		}
		const granted = await grants.createDelegatedRoleGrant(
			{ principalId: target.id, roleKey: role.role_key, grantedBy: admin.principal.id, expiresAt },
			administered.authority,
			(grantId) =>
				peopleEvent(admin, administered.app, {
					action: 'iam.grant.create',
					resourceId: grantId,
					metadata: { principalId: target.id, roleKey: role.role_key, scopeType: null, scopeValue: null, delegated: true },
				}),
		)
		if (granted === null) await refuseIfStale(admin, administered)
		return { principalId: target.id, role: role.role_key, granted: granted !== null }
	} catch (cause) {
		if (cause instanceof ExternalGrantError) return fail(409, cause.message)
		throw cause
	}
}

/**
 * One role of a person for another, whole or not at all. It asks for what `appPeople.revoke` of `from` and
 * `appPeople.grant` of `to` ask for, the address IAM grants by included, so it gives nobody more than the two would; and
 * the grant ends no later than it did, so a change never turns a role given for a time into a lasting one.
 */
export async function changeAppRole(ctx: IamAppContext, input: ChangeAppRoleRequest): Promise<ChangeAppRoleResponse> {
	const admin = await administrator(ctx)
	const administered = await requireAdministered(admin, input.app)
	const from = (await grantableRole(admin, administered, input.from)).role_key
	const to = await grantableRole(admin, administered, input.to)
	if (from === to.role_key) return fail(400, 'choose another role than the one the person holds')
	const { principals, grants, appSchema } = admin.services.repositories
	const answer = { principalId: input.principalId, from, to: to.role_key }
	const now = unixNow()
	const active = (await grants.listGrants(input.principalId)).filter((grant) =>
		grant.app === administered.app && grant.scope_type === null && grant.scope_value === null
		&& (grant.expires_at === null || grant.expires_at > now)
	)
	const held = active.find((grant) => grant.role_key === from)
	const holdsNew = active.some((grant) => grant.role_key === to.role_key)
	if (held === undefined) return holdsNew ? { ...answer, changed: false } : fail(409, `the person no longer holds '${from}'; refresh and try again`)
	if (holdsNew) return fail(409, `the person already holds '${to.role_key}' as well; remove '${from}' instead`)
	// `appPeople.grant` reaches a person by address only, so neither does this give a role to anyone it could not.
	const target = await principals.getPrincipalById(input.principalId)
	if (target === null || target.type !== 'user' || target.email === null) {
		return fail(409, 'the person has no address IAM grants a role by; an IAM administrator changes their access')
	}
	const contract = await contractGrantProblem(appSchema, administered.app, { roleKey: to.role_key, permissions: null, scopeType: null }, false)
	if (contract !== null) return fail(400, contract)
	if (!(await grants.isEligibleGrant({ principalId: target.id, app: administered.app, roleKey: to.role_key }))) {
		return fail(409, new ExternalGrantError().message)
	}
	const expiresAt = earlier(held.expires_at, await delegatedDeadline(administered, to, appSchema))
	if (await grantsWait(admin.services, administered.app)) {
		const pending = await requestGrantChange(admin.services, {
			app: administered.app,
			kind: 'update',
			principalId: target.id,
			grantId: held.id,
			against: [held],
			roleKey: to.role_key,
			permissions: null,
			scopeType: null,
			scopeValues: null,
			grantExpiresAt: expiresAt,
			requestedBy: admin.principal.id,
		}, (requestId, metadata) =>
			peopleEvent(admin, administered.app, {
				action: 'iam.grant.request',
				resourceType: 'grant_request',
				resourceId: requestId,
				metadata: { ...metadata, fromRoleKey: from, delegated: true },
			}))
		return { ...answer, changed: false, pending }
	}
	try {
		const changed = await grants.changeDelegatedRole(
			held,
			{ roleKey: to.role_key, expiresAt },
			administered.authority,
			peopleEvent(admin, administered.app, {
				action: 'iam.grant.update',
				resourceId: held.id,
				metadata: { principalId: target.id, app: administered.app, delegated: true },
				diff: {
					before: { roleKey: from, permissions: null, scopeType: null, scopeValue: null, expiresAt: held.expires_at },
					after: { roleKey: to.role_key, permissions: null, scopeType: null, scopeValue: null, expiresAt },
				},
			}),
		)
		if (changed === null) {
			await refuseIfStale(admin, administered)
			return fail(409, 'the access of the person changed meanwhile; refresh and try again')
		}
		return { ...answer, changed: true }
	} catch (cause) {
		if (cause instanceof ExternalGrantError) return fail(409, cause.message)
		throw cause
	}
}

/** S8: a grant ends no later than the administrator's own grants of `manage` and of every action giving the role takes. */
async function delegatedDeadline(
	administered: AdministeredApp,
	role: RoleRow,
	appSchema: Pick<AppSchemaRepository, 'listRelationActions'>,
): Promise<number | null> {
	const carried = [administered.people.manage, ...delegatedActions(role, await appSchema.listRelationActions(administered.app))].map(
		(action): PermissionEntry => ({ action, scope: null, source: 'grant' }),
	)
	return authorityDeadline(administered, carried, unixNow())
}

/** The earlier of two ends; null is none. */
const earlier = (one: number | null, other: number | null): number | null => one === null ? other : other === null ? one : Math.min(one, other)

export async function revokeAppRole(ctx: IamAppContext, input: RevokeAppRoleRequest): Promise<RevokeAppRoleResponse> {
	const admin = await administrator(ctx)
	const administered = await requireAdministered(admin, input.app)
	const role = await grantableRole(admin, administered, input.role)
	const { grants } = admin.services.repositories
	const held = (await grants.listGrants(input.principalId)).find((grant) =>
		grant.app === administered.app && grant.role_key === role.role_key && grant.scope_type === null && grant.scope_value === null
	)
	if (held === undefined) return { revoked: false }
	if (await grantsWait(admin.services, administered.app)) {
		const pending = await requestGrantChange(admin.services, {
			app: administered.app,
			kind: 'revoke',
			principalId: input.principalId,
			grantId: held.id,
			against: [held],
			roleKey: role.role_key,
			permissions: null,
			scopeType: null,
			scopeValues: null,
			grantExpiresAt: held.expires_at,
			requestedBy: admin.principal.id,
		}, (requestId, metadata) =>
			peopleEvent(admin, administered.app, {
				action: 'iam.grant.request',
				resourceType: 'grant_request',
				resourceId: requestId,
				metadata: { ...metadata, delegated: true },
			}))
		return { revoked: false, pending }
	}
	const revoked = await grants.deleteDelegatedGrant(
		held,
		administered.authority,
		peopleEvent(admin, administered.app, {
			action: 'iam.grant.revoke',
			resourceId: held.id,
			metadata: { principalId: input.principalId, roleKey: role.role_key, scopeType: null, scopeValue: null, delegated: true },
		}),
	)
	if (!revoked) await refuseIfStale(admin, administered)
	return { revoked }
}
