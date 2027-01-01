// User administration (ADR-0058): who may manage the people of applications without administering IAM, and where that
// authority stops. Every rule here applies only to a caller without `iam.admin`.

import { IAM_APP_ID, type IamAdministrationScope, iamAdministrationScope } from '@fabrika/iam-contract'
import { type GrantRow, type PrincipalRow } from '../db'
import { normalizeEmailIdentity } from '../email-identity'
import { unixNow } from '../repositories/sql'
import type { Services } from '../services'
import { type AdminContext, fail } from './context'
import type { ResolvedAdmin } from './router'

/** What the caller administers: the installation, or the people of some applications (`null` = every application). */
export type Administration = IamAdministrationScope

/**
 * The caller's administration, or null when it holds none. A user administrator is a person signed in to the console,
 * as for `appPeople`: a `px_` key administers only with `iam.admin`.
 */
export function administrationOf(admin: Pick<ResolvedAdmin, 'permissions' | 'type' | 'audience' | 'session'>): Administration | null {
	const administration = iamAdministrationScope(admin.permissions)
	if (administration?.kind !== 'users') return administration
	return admin.type === 'user' && admin.audience !== IAM_APP_ID && admin.session ? administration : null
}

/** True when `administration` may write a grant at `app`: never cross-app, never an installation app, only in scope. */
export function managesApp(services: Pick<Services, 'config'>, administration: Administration, app: string | null): boolean {
	if (administration.kind === 'installation') return true
	if (app === null || services.config.platformAudiences.has(app)) return false
	return administration.apps === null || administration.apps.includes(app)
}

/** Refuse a grant write at `app` that the caller's administration does not reach. */
export function requireManagedApp(c: AdminContext, app: string | null): void {
	if (managesApp(c.services, c.administration, app)) return
	if (app === null) return fail(403, 'a user administrator grants at one application, never across applications')
	if (c.services.config.platformAudiences.has(app)) {
		return fail(403, `'${app}' is one of the installation's own apps; only an installation administrator grants there`)
	}
	return fail(403, `'${app}' is outside the applications you administer`)
}

/** Refuse a user administrator a grant write on a service principal: an API key's grants are edited like the rest of `apiKeys.*`. */
export function requireGrantablePrincipal(c: AdminContext, principal: Pick<PrincipalRow, 'type'>): void {
	if (c.administration.kind === 'installation' || principal.type !== 'service') return
	return fail(403, "an API key's grants are changed only by an installation administrator")
}

/**
 * Refuse to act on `principal` unless the caller could have made every grant it holds. That keeps an installation
 * administrator, a deployer, a console admin, a bootstrap mailbox and every other user administrator out of reach.
 */
export async function requireActableTarget(c: AdminContext, principal: PrincipalRow): Promise<void> {
	// An installation administrator, and a service, are decided without the principal's grants.
	const judged = c.administration.kind !== 'installation' && principal.type === 'user'
	if (!managesPrincipal(c, principal, judged ? await c.services.repositories.grants.getActiveGrants(principal.id) : [])) {
		return fail(403, 'this person holds access outside the applications you administer; only an installation administrator acts on them')
	}
}

/**
 * Refuse a user administrator an invitation for a mailbox in `IAM_BOOTSTRAP_ADMINS`. The row it would create decides how
 * that installation administrator signs in, and `requireActableTarget` keeps the row out of the caller's reach afterwards.
 */
export function requireInvitableMailbox(c: AdminContext, mailbox: string): void {
	if (c.administration.kind === 'installation' || !c.services.config.bootstrapAdmins.has(mailbox)) return
	return fail(403, "this mailbox is one of the installation's bootstrap administrators; only an installation administrator invites it")
}

/** The same rule serves UI capabilities and the write guard. `grants` are all the principal holds; an expired one counts for nothing. */
export function managesPrincipal(c: AdminContext, principal: PrincipalRow, grants: readonly GrantRow[]): boolean {
	if (c.administration.kind === 'installation') return true
	if (principal.type !== 'user') return false
	if (principal.email !== null && c.services.config.bootstrapAdmins.has(normalizeEmailIdentity(principal.email))) return false
	const now = unixNow()
	return grants.every((grant) => (grant.expires_at !== null && grant.expires_at <= now) || managesApp(c.services, c.administration, grant.app))
}
