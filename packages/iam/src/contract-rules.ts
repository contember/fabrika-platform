import type { AppSchemaRepository } from './repositories/app-schema'
import { relationOnlyMessage } from './repositories/ordinary-actions'
import type { PrincipalRow } from './repositories/principals'
import { ADMIN_ROLE_KEY, BUILTIN_ROLES } from './roles'
import { parseStoredPermissions } from './stored-permissions'

// ADR-0022 rule 6: what IAM refuses to write, on every write path. A CONTRACT application (its schema
// carried `contract: true`) lists exact actions; any other app keeps the pattern rule of policies and grants. An action
// its schema holds through a relation only (ADR-0103) is written nowhere: a role gives it through `via`.

type ContractSchema = Pick<AppSchemaRepository, 'isContractApp' | 'getRole' | 'listRelationActions'>

/** Why these actions may not be written for `app`, or null: one is held through a relation only. The same words on every write path. */
export async function relationActionsProblem(
	appSchema: Pick<AppSchemaRepository, 'listRelationActions'>,
	app: string,
	actions: readonly string[],
): Promise<string | null> {
	if (actions.length === 0) return null
	const relationActions = new Set(await appSchema.listRelationActions(app))
	const held = actions.find((action) => relationActions.has(action))
	return held === undefined ? null : relationOnlyMessage(held)
}

/** The first wildcard among `patterns`, or undefined. */
function firstWildcard(patterns: readonly string[]): string | undefined {
	return patterns.find((pattern) => pattern.includes('*'))
}

/** Why these action patterns may not be written for `app`, or null. */
export async function contractPatternsProblem(appSchema: ContractSchema, app: string, patterns: readonly string[]): Promise<string | null> {
	if (!(await appSchema.isContractApp(app))) {
		return null
	}
	const wildcard = firstWildcard(patterns)
	return wildcard === undefined
		? await relationActionsProblem(appSchema, app, patterns)
		: `a contract application lists exact actions, not the wildcard: ${wildcard}`
}

/**
 * Why this grant may not be written at `app`, or null. A membership role is granted only in a value of its
 * own scope dimension, never globally. For a contract application a grant also carries no wildcard and no action held
 * through a relation only, inline or through its role. The one exception is the built-in `admin` given to a person
 * (`toPerson`), which resolves there to the declared actions (`listContractAdminActions`); a key's never does, so it never
 * grows with the catalog. A cross-app grant (`app` null) is not checked: it never reaches an application token.
 */
export async function contractGrantProblem(
	appSchema: ContractSchema,
	app: string | null,
	grant: { roleKey: string | null; permissions: readonly string[] | null; scopeType: string | null },
	toPerson: boolean,
): Promise<string | null> {
	if (app === null) {
		return null
	}
	const role = grant.roleKey === null || Object.hasOwn(BUILTIN_ROLES, grant.roleKey) ? null : await appSchema.getRole(app, grant.roleKey)
	if (role !== null && role.member_scope !== null && grant.scopeType !== role.member_scope) {
		return `membership role '${role.role_key}' is granted only in a value of scope '${role.member_scope}'`
	}
	if (!(await appSchema.isContractApp(app))) {
		return null
	}
	if (grant.roleKey === null) {
		return await contractPatternsProblem(appSchema, app, grant.permissions ?? [])
	}
	if (grant.roleKey === ADMIN_ROLE_KEY) {
		return toPerson ? null : `role '${ADMIN_ROLE_KEY}' is granted only to a person in a contract application: a key lists exact actions`
	}
	const permissions = role === null ? BUILTIN_ROLES[grant.roleKey]?.permissions ?? [] : parseStoredPermissions(role.permissions)
	const wildcard = firstWildcard(permissions)
	return wildcard === undefined
		? await relationActionsProblem(appSchema, app, permissions)
		: `role '${grant.roleKey}' lists the wildcard ${wildcard} and cannot be granted in a contract application`
}

/**
 * Why `principal` may not hold this grant, or null (ADR-0051). An external principal holds only a role of one
 * application that the role's schema declares external: no inline permissions, no cross-app grant, no built-in role and
 * no custom policy. The write carries the same condition (`eligibleGrantSql`); this check names the reason first.
 */
export async function externalGrantProblem(
	appSchema: Pick<AppSchemaRepository, 'getRole'>,
	principal: Pick<PrincipalRow, 'affiliation'>,
	app: string | null,
	grant: { roleKey: string | null },
): Promise<string | null> {
	if (principal.affiliation !== 'external') {
		return null
	}
	if (app === null) {
		return 'an external principal holds no cross-app grant'
	}
	if (grant.roleKey === null) {
		return 'an external principal holds no inline permissions, only a role its application declares external'
	}
	const role = Object.hasOwn(BUILTIN_ROLES, grant.roleKey) ? null : await appSchema.getRole(app, grant.roleKey)
	if (role === null || role.external !== 1) {
		return `an external principal holds only a role its application declares external, and '${grant.roleKey}' is not one`
	}
	return null
}
