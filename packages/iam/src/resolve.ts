import {
	directRelationActions,
	isReservedScopeType,
	matchAction,
	type PermissionEntry,
	type PermissionSource,
	type PrincipalAffiliation,
	RELATION_SCOPE_TYPE,
	relationInsideScope,
	type RoleDef,
	type RoleSource,
	type Scope,
	uniquePermissions,
} from '@fabrika/auth-core'
import type { AuditEventInput, AuthorityRepositories, GrantRow, PrincipalRow, RequestClient, RoleRow } from './db'
import { normalizeEmailIdentity } from './email-identity'
import { logWarn } from './log'
import { ADMIN_ROLE_KEY, makeRoleSource } from './roles'
import type { Config } from './services'
import { parseStoredPermissions, parseStoredVia } from './stored-permissions'

// ── Pure resolution (no I/O) — testable with in-memory rows ───────────────────

/**
 * The explicit grants already fetched as rows, plus the bootstrap decision.
 * `computePermissions` is pure over this, so the union/dedup logic is
 * unit-testable without D1.
 */
export interface ResolutionInputs {
	/** The calling app — passed to `RoleSource.getRole`; null = cross-app. */
	app: string | null
	/** Active, non-expired explicit grants for this principal. */
	grants: GrantRow[]
	/** True when the user's email is in IAM_BOOTSTRAP_ADMINS (false for services). */
	isBootstrapAdmin: boolean
	/**
	 * An `external` principal's grant counts only when it names a role of `app` declared external (ADR-0051): no inline,
	 * cross-app or built-in grant, and no bootstrap `admin`.
	 */
	affiliation: PrincipalAffiliation
	/**
	 * A contract application holds exact actions of its approved catalog: a pattern (a stored `*` or `prefix.*`)
	 * contributes nothing there, so nothing tracks the catalog beyond its approved revision. The built-in `admin` holds
	 * `contractAdmin` there instead, or nothing without it.
	 */
	exactActions?: boolean
	/**
	 * At a contract application, what an internal user's grant of the built-in `admin` at that application holds: its
	 * declared actions but those of its public procedures. Absent, such a grant contributes nothing.
	 */
	contractAdmin?: readonly string[]
	/**
	 * The application's actions held through a relation only (ADR-0103): an entry of one counts only with a relation's
	 * scope, whatever grants it. Absent, the application declares none.
	 */
	relationActions?: readonly string[]
}

/**
 * Reconstruct the flat scope coordinate from a row's `scope_type`/`scope_value`. Both
 * are NULL together (= global, `scope: null`) by the migration's both-or-neither
 * CHECK; a half-set pair can't exist, but we guard on `scope_type` to stay total.
 */
function rowScope(scopeType: string | null, scopeValue: string | null): Scope | null {
	return scopeType === null || scopeValue === null ? null : { type: scopeType, value: scopeValue }
}

/**
 * A principal's resolved permissions and how long they hold. `supports` keeps, per identical action-and-scope entry,
 * the latest expiry among the grants behind it (`null` = no deadline), so a credential can be capped by the authority
 * it carries (`authorityDeadline`).
 */
export interface ResolvedAuthority {
	permissions: PermissionEntry[]
	supports: readonly HeldEntry[]
}

/** One `(action, scope)` a principal holds and until when; `null` is no deadline. */
export interface HeldEntry {
	action: string
	scope: Scope | null
	until: number | null
}

/** The `~relin` scope of `relation` inside `scope`, or null when a name holds the `:` the entry's value cannot carry. */
function insideScope(relation: string, scope: Scope): Scope | null {
	if (relation.includes(':') || scope.type.includes(':')) {
		return null
	}
	return relationInsideScope({ relation, dimension: scope.type, node: scope.value })
}

/**
 * Union the permission sources, expanding role keys into permission patterns via the
 * (app-aware) role source and adding inline grant patterns directly, then dedupe.
 * Wildcards (`*`, `prefix.*`) stay as patterns in the entries — they are NOT
 * pre-expanded; `permits()` in core matches them. A grant whose role key no longer
 * resolves contributes zero permissions (fail-closed).
 *
 * Resolution is PURE: `roles` is built up front from the app's loaded DB rows, so no
 * I/O happens here. Dedup key is `action|scope|source` — the same permission from two
 * sources is kept separately so the admin UI can explain *why* a permission is held;
 * `can()` / `scopedTo()` ignore `source` anyway.
 */
export function computePermissions(inputs: ResolutionInputs, roles: RoleSource): PermissionEntry[] {
	return computeAuthority(inputs, roles).permissions
}

/** `computePermissions`, plus each entry's latest supporting expiry. */
export function computeAuthority(inputs: ResolutionInputs, roles: RoleSource): ResolvedAuthority {
	const entries: PermissionEntry[] = []
	const supports = new Map<string, HeldEntry>()

	const add = (action: string, scope: Scope | null, source: PermissionSource, until: number | null): void => {
		if (inputs.exactActions === true && action.includes('*')) {
			return
		}
		// Whatever row names it, `admin` included: an action held through a relation only is held by no grant (ADR-0103).
		if (directRelationActions([{ action, scope, source }], inputs.relationActions ?? []).length > 0) {
			return
		}
		const scopeKey = scope === null ? '' : `${scope.type}:${scope.value}`
		const held = supports.get(`${action} ${scopeKey}`)
		if (held === undefined) {
			supports.set(`${action} ${scopeKey}`, { action, scope, until })
		} else if (held.until !== null) {
			held.until = until === null ? null : Math.max(held.until, until)
		}
		entries.push({ action, scope, source })
	}

	const external = inputs.affiliation === 'external'
	const expandRole = (roleKey: string, scope: Scope | null, source: PermissionSource, until: number | null): void => {
		const role = roles.getRole(inputs.app, roleKey)
		if (!role) {
			// Dangling role key — resolves to zero permissions (fail-closed).
			return
		}
		if (external && role.external !== true) {
			// An external principal's grant of a role not declared external (a grant older than a narrowing).
			return
		}
		if (role.member !== undefined && scope?.type !== role.member.scope) {
			// A membership role outside a value of its own dimension (a grant older than the declaration).
			return
		}
		for (const permission of role.permissions) {
			add(permission, scope, source, until)
		}
		// A global grant holds a relation anywhere (`~rel`); a grant at a node holds it only inside that node (`~relin`),
		// never `~rel`, which would hold it at nodes outside the grant. An external principal holds no relation (ADR-0051).
		if (external || role.external === true) {
			return
		}
		for (const [relation, actions] of Object.entries(role.via ?? {})) {
			const held = scope === null ? { type: RELATION_SCOPE_TYPE, value: relation } : insideScope(relation, scope)
			for (const action of held === null ? [] : actions) {
				add(action, held, source, until)
			}
		}
	}

	// 1. Explicit grants — EITHER a named role OR an inline action-pattern set.
	for (const grant of inputs.grants) {
		const scope = rowScope(grant.scope_type, grant.scope_value)
		if (external && (grant.app === null || grant.role_key === null)) {
			continue
		}
		if (scope !== null && isReservedScopeType(scope.type)) {
			// A row stored before `~` was reserved: IAM alone derives a `~` entry, so the row grants nothing.
			continue
		}
		if (grant.role_key === ADMIN_ROLE_KEY && grant.app === inputs.app && inputs.contractAdmin !== undefined && !external) {
			for (const action of inputs.contractAdmin) {
				add(action, scope, 'grant', grant.expires_at)
			}
		} else if (grant.role_key !== null) {
			expandRole(grant.role_key, scope, 'grant', grant.expires_at)
		} else if (grant.permissions !== null) {
			for (const pattern of parseStoredPermissions(grant.permissions)) {
				add(pattern, scope, 'grant', grant.expires_at)
			}
		}
	}

	// 2. Bootstrap admins (users only) — the built-in global `admin` role, source
	// 'bootstrap'. `admin` is a cross-app built-in, so it resolves even at app=null.
	if (inputs.isBootstrapAdmin && !external) {
		expandRole('admin', null, 'bootstrap', null)
	}

	return { permissions: uniquePermissions(entries), supports: [...supports.values()] }
}

/**
 * The earliest time at which some entry of `carried` loses all its support in `authority`, or `null` when none ever
 * does. An entry is supported by every held entry that covers it under `permits` semantics (a global entry covers a
 * scoped one, a pattern the actions it matches); an entry nothing supports gives the deadline `now`, which no caller
 * meets because it carries only what `authority` holds.
 */
export function authorityDeadline(authority: Pick<ResolvedAuthority, 'supports'>, carried: readonly PermissionEntry[], now: number): number | null {
	let deadline: number | null = null
	for (const entry of carried) {
		let latest: number | null | undefined
		for (const held of authority.supports) {
			const scopeOk = held.scope === null || (entry.scope !== null && held.scope.type === entry.scope.type && held.scope.value === entry.scope.value)
			if (!scopeOk || !matchAction(held.action, entry.action)) {
				continue
			}
			if (held.until === null || latest === null) {
				latest = null
			} else {
				latest = latest === undefined ? held.until : Math.max(latest, held.until)
			}
		}
		const until = latest === undefined ? now : latest
		if (until !== null && (deadline === null || until < deadline)) {
			deadline = until
		}
	}
	return deadline
}

// ── Principal resolution (the 3-step claim-then-lazy flow) ────────────────────

export type ResolveUserResult =
	| { ok: true; principal: PrincipalRow }
	| { ok: false; reason: 'disabled' | 'unknown_principal' | 'external_principal' }

/**
 * The narrow principal capability that user resolution needs. Keeping the contract local makes the
 * 3-step flow unit-testable with an in-memory store. `PrincipalRepository` satisfies it structurally.
 */
export interface UserPrincipalStore {
	getUserByExternalId(sub: string): Promise<PrincipalRow | null>
	getUserByEmail(email: string): Promise<PrincipalRow | null>
	/** Returns the `sign_in_revision` the refresh left. */
	refreshUserLabel(id: string, email: string, audit?: AuditEventInput, passwordStaysFrom?: string | null): Promise<number>
	disableEmailSignIn(person: Pick<PrincipalRow, 'id' | 'email'>, audit?: AuditEventInput): Promise<void>
	claimInvitedUser(id: string, sub: string, label: string, audit?: AuditEventInput): Promise<PrincipalRow | null>
	createUser(sub: string, email: string, audit?: (principalId: string) => AuditEventInput): Promise<PrincipalRow>
}

/** Why signing in by mail ended without an administrator: the identity provider named a mailbox IAM could not give the person. */
export const MAILBOX_MOVE_REFUSED = 'mailbox_move_refused'

/** The record of a change a login made to its own principal: by the principal, about it, with no email in it. */
function loginEvent(
	requestId: string,
	client: RequestClient,
	principalId: string,
	action: string,
	metadata?: Record<string, unknown>,
): AuditEventInput {
	return {
		requestId,
		client,
		principalId,
		principalLabel: principalId,
		app: 'propustka',
		action,
		resourceType: 'principal',
		resourceId: principalId,
		...(metadata === undefined ? {} : { metadata }),
	}
}

/**
 * Resolve (or claim/create) a user principal from a verified identity-login JWT.
 * Ordered: (1) by `sub`; (2) claim an invited row matched on the IdP-verified
 * `email`; (3) lazy-create. Matching uses ONLY the verified token email — never a
 * self-asserted value. A disabled match returns `disabled` (403). An email that
 * already belongs to a *different* claimed sub is a conflict → `unknown_principal`
 * (fail-closed; the unique-email index forbids a second user, so we never insert).
 *
 * The mailbox, not the spelling, is what matches: the store normalizes on both sides, so an invite
 * for `Bob@Example.com` is claimed by an IdP that says `bob@example.com` instead of lazy-creating a
 * second principal and stranding every grant on the first.
 *
 * Every write records itself in its own transaction, under the login's `requestId` and `client`: a creation, a claim, a
 * refresh of the mailbox the IdP now reports, and the end of signing in by mail when another principal holds that mailbox.
 * The refresh ends the person's other ways in (`mailboxMoveChanges`). An administrator `bootstrapAdmins` names by both
 * addresses keeps the password, the way in while the IdP is down.
 */
export async function resolveUserPrincipal(
	db: UserPrincipalStore,
	sub: string,
	email: string,
	requestId: string,
	client: RequestClient,
	bootstrapAdmins: ReadonlySet<string> = new Set(),
): Promise<ResolveUserResult> {
	const mailbox = normalizeEmailIdentity(email)
	// 1. By sub — a returning user. Refresh mailbox/label if the token's email changed.
	const bySub = await db.getUserByExternalId(sub)
	if (bySub) {
		if (bySub.affiliation === 'external') {
			return { ok: false, reason: 'external_principal' }
		}
		if (bySub.disabled_at !== null) {
			return { ok: false, reason: 'disabled' }
		}
		if (bySub.email !== mailbox || bySub.label !== email) {
			try {
				const mailboxMoved = bySub.email !== mailbox
				const passwordStaysFrom = bootstrapAdmins.has(mailbox) && bySub.email !== null && bootstrapAdmins.has(bySub.email) ? bySub.email : null
				const signInRevision = await db.refreshUserLabel(
					bySub.id,
					email,
					loginEvent(requestId, client, bySub.id, 'iam.principal.refresh', { mailboxMoved }),
					passwordStaysFrom,
				)
				return { ok: true, principal: { ...bySub, email: mailbox, label: email, sign_in_revision: signInRevision } }
			} catch (err) {
				// Nobody holds the new mailbox, so the move itself failed. It also ends what the old mailbox opened by e-mail
				// (ADR-0102), so this login must not go on without it.
				const holder = await db.getUserByEmail(mailbox)
				if (holder === null) throw err
				// Non-fatal: the new token email may collide with another principal's
				// unique-email row. This user is already a known principal by sub, so a
				// cosmetic label refresh must never lock them out — keep serving the
				// existing identity (its current email/label) and skip the refresh.
				if (holder.id !== bySub.id) {
					// The IdP no longer vouches for the mailbox they keep, so what it opened by e-mail ends as with a move, or this
					// login fails.
					await db.disableEmailSignIn(
						bySub,
						loginEvent(requestId, client, bySub.id, 'iam.email_sign_in.disable', { cause: MAILBOX_MOVE_REFUSED }),
					)
				}
				logWarn(`refreshUserLabel skipped for principal ${bySub.id} (its new mailbox collides with another principal)`, err)
				return { ok: true, principal: bySub }
			}
		}
		return { ok: true, principal: bySub }
	}

	// 2. Match the verified email.
	const byEmail = await db.getUserByEmail(email)
	if (byEmail) {
		if (byEmail.affiliation === 'external') {
			// An external person authenticates by password only; an IdP presenting the address claims nothing (ADR-0051).
			return { ok: false, reason: 'external_principal' }
		}
		if (byEmail.external_id === null) {
			// An invited row — claim it.
			if (byEmail.disabled_at !== null) {
				// An invited-but-disabled principal — treat as not allowed.
				return { ok: false, reason: 'disabled' }
			}
			const claimed = await db.claimInvitedUser(byEmail.id, sub, email, loginEvent(requestId, client, byEmail.id, 'iam.principal.claim'))
			if (claimed) {
				return { ok: true, principal: claimed }
			}
			// Lost the claim race — re-read by sub (the winner bound the same sub).
			const reread = await db.getUserByExternalId(sub)
			if (reread) {
				if (reread.disabled_at !== null) {
					return { ok: false, reason: 'disabled' }
				}
				return { ok: true, principal: reread }
			}
		}
		// The email belongs to a row already claimed by a DIFFERENT sub (step 1 didn't
		// match this sub). The unique-email index forbids a second user — fail closed.
		// Narrow window per spec (email reassigned before first login); mitigate with
		// invite expiry later (out of scope v1).
		return { ok: false, reason: 'unknown_principal' }
	}

	// 3. Lazy-create, zero grants — unprivileged until granted or matched.
	try {
		const created = await db.createUser(sub, email, (principalId) => loginEvent(requestId, client, principalId, 'iam.principal.create'))
		return { ok: true, principal: created }
	} catch (err) {
		// Lazy-create race: two concurrent first logins for the same brand-new sub both
		// miss steps 1 & 2, then both INSERT. The second hits the partial unique index
		// (idx_principals_uq_external / idx_principals_uq_email) and D1 throws. Recover
		// exactly like the step-2 claim race: re-read by sub and serve the winner
		// (honoring its disabled_at). If the re-read still finds nothing, fail closed.
		const reread = await db.getUserByExternalId(sub)
		if (reread) {
			if (reread.disabled_at !== null) {
				return { ok: false, reason: 'disabled' }
			}
			return { ok: true, principal: reread }
		}
		logWarn(`createUser failed and no row found on re-read for sub '${sub}'`, err)
		return { ok: false, reason: 'unknown_principal' }
	}
}

// ── Full resolution wiring (grants ∪ bootstrap) ───────────────────────────────

/**
 * Load the calling app's DB roles into a `RoleSource` (built-ins layered over them).
 * `app === null` (cross-app, e.g. the provisioning key / a NULL-app token) has no
 * per-app rows to load — only the built-in `admin` applies. Roles are fetched HERE,
 * up front, so `computePermissions` stays pure: its parsed permission arrays are
 * cached in the returned `RoleSource`'s map and never re-read from D1.
 *
 * A cross-app grant's INLINE patterns are unaffected by this: they are carried through
 * `computePermissions` verbatim and matched by `permits()` at request time, never pre-expanded
 * against a catalog. That is why a cross-app grant covers an app registered after the grant was
 * written, and why the admin surface validates such a grant against the UNION of every registered
 * catalog as a typo check rather than as a boundary (see `parseRoleOrInline`).
 */
async function loadRoleSource(repositories: Pick<AuthorityRepositories, 'appSchema'>, app: string | null): Promise<RoleSource> {
	const appRoles: Record<string, RoleDef> = {}
	if (app !== null) {
		for (const row of await repositories.appSchema.listRoles(app)) {
			appRoles[row.role_key] = toRoleDef(row)
		}
	}
	return makeRoleSource(appRoles)
}

/** A `roles` row → core `RoleDef`. `permissions` parses from its JSON-array column. */
function toRoleDef(row: RoleRow): RoleDef {
	return {
		name: row.name,
		...(row.description !== null ? { description: row.description } : {}),
		permissions: parseStoredPermissions(row.permissions),
		...(row.member_scope !== null ? { member: { scope: row.member_scope } } : {}),
		...(row.external === 1 ? { external: true } : {}),
		...(row.via === null ? {} : { via: parseStoredVia(row.via) }),
	}
}

/** What a principal's authority is resolved from: the reads, and which grants count where. */
export interface AuthorityServices {
	readonly repositories: AuthorityRepositories
	readonly config: Pick<Config, 'bootstrapAdmins' | 'platformAudiences'>
}

/**
 * Whether cross-app grants and the bootstrap `admin` reach a token for `app` (ADR-0022 rule 6). Only a
 * platform audience gets them: every application receives its token in cleartext, and a token minted for
 * one application must not carry authority over another, or another environment of itself.
 */
export function reachesCrossAppAuthority(config: Pick<Config, 'platformAudiences'>, app: string): boolean {
	return config.platformAudiences.has(app)
}

/**
 * A principal's permissions AT ONE APP — the question every mint front, the admin views and the
 * delegation checks ask. A platform audience sees the principal's cross-app grants and, for a bootstrap
 * admin, the global `admin`; an application sees only the grants of its own app id. The app's roles are
 * loaded once and passed to the pure `computePermissions`.
 */
export async function resolvePermissionsAt(
	services: AuthorityServices,
	principal: PrincipalRow,
	app: string,
): Promise<PermissionEntry[]> {
	return (await resolveAuthorityAt(services, principal, app)).permissions
}

/** `resolvePermissionsAt`, with each entry's latest supporting expiry, for a mint front that caps its credential. */
export async function resolveAuthorityAt(
	services: AuthorityServices,
	principal: PrincipalRow,
	app: string,
): Promise<ResolvedAuthority> {
	const crossApp = reachesCrossAppAuthority(services.config, app)
	const grants = await services.repositories.grants.getActiveGrantsForApp(principal.id, app, { includeCrossApp: crossApp })
	const isBootstrapAdmin = crossApp && principal.type === 'user' && principal.affiliation === 'internal' && principal.email !== null
		&& services.config.bootstrapAdmins.has(normalizeEmailIdentity(principal.email))
	const roles = await loadRoleSource(services.repositories, app)
	const exactActions = await services.repositories.appSchema.isContractApp(app)
	// Only a person's own grant of `admin` at the application reads the catalog; a key never grows with it.
	const personAdmin = exactActions && principal.type === 'user' && principal.affiliation === 'internal'
		&& grants.some((grant) => grant.role_key === ADMIN_ROLE_KEY && grant.app === app)
	const contractAdmin = personAdmin ? await services.repositories.appSchema.listContractAdminActions(app) : undefined
	const relationActions = exactActions ? await services.repositories.appSchema.listRelationActions(app) : []
	return computeAuthority({ app, grants, isBootstrapAdmin, affiliation: principal.affiliation, exactActions, contractAdmin, relationActions }, roles)
}
