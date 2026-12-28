import { appSchemaSchema } from '@fabrika/auth'
import {
	type AppDelegationDef,
	type AppLinkMountDef,
	type DeclaredAction,
	declaredActions,
	type DimensionValue,
	type DimensionValueSource,
	LOCALES,
	type RoleDef,
	SCHEMA_BEFORE_PUBLISH_PARAMETER,
} from '@fabrika/auth-core'

import {
	type AppDto,
	type AppInput,
	type AppSchemaActionDto,
	type AppSchemaDto,
	type ListRolesInput,
	type PutAppSchemaResponse,
	type ReturnOriginsDto,
	type RoleDto,
	type SetReturnOriginsRequest,
} from '@fabrika/iam-contract'
import { z } from 'zod'
import { parsePresentation } from '../app-presentation'
import { normalizeOrigin } from '../handoff'
import type { AppActionRow, DirectHolds, RelationOnlyRemoval } from '../repositories/app-schema'
import type { AuditEventInput } from '../repositories/audit'
import { BUILTIN_ROLES } from '../roles'
import { parseStoredPermissions, parseStoredValueList, parseStoredValueSource } from '../stored-permissions'
import { type AdminContext, adminEvent, fail, requireCredentialsMode } from './context'
import { dbRoleToDef, knownApps } from './grant-support'
import { error, json, readJson } from './http'

/** The app ids a grant can be scoped to — the apps that have registered a vocabulary — with their display names. */
export async function listAppsUseCase(c: AdminContext): Promise<{ items: AppDto[] }> {
	const external = new Set((await c.services.repositories.oauthRegistry.listExternalApps()).map((row) => row.app))
	const items = await Promise.all((await knownApps(c)).map(async (id): Promise<AppDto> => {
		const { displayName } = parsePresentation(await c.services.repositories.appSchema.getPresentation(id))
		return { id, displayName, installation: c.services.config.platformAudiences.has(id), externalApplication: external.has(id) }
	}))
	return { items }
}

/**
 * The roles available to grant for an app: the built-ins (cross-app, e.g. `admin`)
 * plus the app's DB roles (origin 'app' + 'custom'). Without an app, only built-ins are
 * listed. Built-ins win on a key collision so an app cannot shadow the cross-app `admin`.
 */
export async function listRolesUseCase(c: AdminContext, input: ListRolesInput): Promise<{ items: RoleDto[] }> {
	const items: RoleDto[] = []
	const appParam = input.app ?? null
	const app = appParam !== null && (await knownApps(c)).includes(appParam) ? appParam : null
	const builtinKeys = new Set(Object.keys(BUILTIN_ROLES))
	if (app !== null) {
		for (const row of await c.services.repositories.appSchema.listRoles(app)) {
			if (builtinKeys.has(row.role_key)) {
				continue // a built-in shadows any same-key DB row in the grantable list
			}
			items.push({
				key: row.role_key,
				...dbRoleToDef(row),
				origin: row.origin,
			})
		}
	}
	for (const [key, role] of Object.entries(BUILTIN_ROLES)) {
		items.push({
			key,
			name: role.name,
			...(role.description ? { description: role.description } : {}),
			permissions: role.permissions,
			origin: 'builtin',
		})
	}
	return { items }
}

/** The 400 message for a refused vocabulary, naming the envelope field or the role at fault. */
function appSchemaError(issues: readonly z.ZodIssue[]): string {
	// A wrong envelope is the more useful report than the first bad element inside it.
	const issue = issues.find((candidate) => candidate.path.length === 1) ?? issues[0]
	const [field, key] = issue?.path ?? []
	// A cross-reference refusal names its own problem; only a malformed shape gets the generic message.
	if (issue?.code === 'custom' && issue.path.length > 2) return issue.message
	if (field === 'roles') {
		if (typeof key !== 'string') return 'roles must be an object (role_key -> def)'
		return `role '${key}' needs a non-empty name and a permissions array, and a usable key`
	}
	if (field === 'links') {
		return typeof key === 'string'
			? `link mount '${key}' needs a dimension, exact grants, an issuedBy action and maxDays from 1 to 365, and a usable key`
			: 'links must be an object (mount -> def)'
	}
	if (field === 'delegations') {
		return typeof key === 'string'
			? `endpoint '${key}' needs an action, a dimension and a purpose of 'members' or 'creates', and a usable key`
			: 'delegations must be an object (endpoint -> def)'
	}
	if (field === 'workloads') {
		return typeof key === 'number'
			? "each workload needs a kind of 'job', 'webhook', 'public' or 'app', a name and an array of exact actions"
			: 'workloads must be an array'
	}
	if (field === 'members' || field === 'directory') {
		return issue?.code === 'custom' ? issue.message : "members must be { manage, list, signOut? } of exact actions, and directory 'labels'"
	}
	if (field === 'locale') return `locale must be one of ${LOCALES.map((locale) => `'${locale}'`).join(', ')}`
	if (field === 'displayName') return issue?.code === 'custom' ? issue.message : 'displayName must be a string'
	if (field === 'terminal') return issue?.code === 'custom' ? issue.message : "terminal must be { identify: '/path' }"
	if (field === 'relationActions') return 'relationActions must be an array of { action, description? }'
	if (field === 'consentActions') return "consentActions must be an array of { action, description?, held?: 'relation' }"
	if (key === undefined) return 'scopes and actions must be arrays'
	return field === 'scopes'
		? 'each scope needs a non-empty `type` and, when present, a non-empty `label`, `in`, `creator` and `members`'
		: 'each action needs a non-empty `action` and, when present, a non-empty `description`'
}

/** `consent`: the marks of `consentActions` (ADR-0109). */
const needingSchema = z.strictObject({ needs: z.array(z.enum(['consent'])), schema: z.unknown() })

/**
 * Reconcile an app's declared vocabulary (idempotent): upsert its scopes/actions and
 * origin='app' roles, delete app-origin rows absent from the body, and NEVER touch
 * origin='custom' roles. Every role's patterns are validated against the body's own
 * action catalog. The `:app` path segment is the app id this vocabulary belongs to.
 *
 * `?directHolds=keep` leaves stored grants and policies as they are where the schema declares an action they name held
 * through a relation only (ADR-0103): they give nothing, and a deploy that may still return to the schema before it
 * loses nothing. The same body without it takes them away.
 *
 * `{ needs, schema }` is the same write from a caller whose schema an older IAM would store without a part of it: that one
 * finds no schema in the body and answers 400. An IAM that lacks one of the named needs answers 400 too.
 */
export async function putAppSchema(c: AdminContext, app: string): Promise<Response> {
	// No knownApps gate: an app's FIRST schema reconcile is how it REGISTERS itself (this endpoint is
	// admin-gated). After this, `db.listKnownApps()` surfaces the app id across the schema tables.
	const body = await readJson(c.request)
	const needing = needingSchema.safeParse(body)
	const parsed = appSchemaSchema.safeParse(needing.success ? needing.data.schema : body)
	if (!parsed.success) {
		return error(400, appSchemaError(parsed.error.issues))
	}
	const schema = parsed.data
	const query = new URL(c.request.url).searchParams
	const directHolds = query.get('directHolds')
	if (directHolds !== null && directHolds !== 'keep') return error(400, "directHolds must be 'keep' when given")
	// Beside the schema and not in it: an IAM that does not know the flag ignores it.
	const beforePublish = query.get(SCHEMA_BEFORE_PUBLISH_PARAMETER) === '1'
	// A role's holders, keys among them, gain what the role gains at once. Whether this vocabulary widens a key is not
	// judged: a machine caller other than the provisioning key, which every deploy reconciles with, is refused wherever
	// the application's `credentials` mode is not `off` (ADR-0083 §8).
	await requireCredentialsMode(c, [{ app, scope: null }], 'role')
	// An external application's vocabulary is the registry's (ADR-0089): a deploy that reconciled one would hand its id
	// actions an administrator never declared, and the registry's next write would wipe them.
	if ((await c.services.repositories.oauthRegistry.externalApp(app)) !== null) {
		return error(409, `\`${app}\` is an external application; its roles are the OAuth client registry's (externalApps.put)`)
	}
	// A role key an admin already owns as a custom policy is a CONFLICT, not something to overwrite.
	// The rule was one-directional: `createPolicyUseCase` 409s on an existing key so an admin can never
	// clobber an app role, but a deploy silently flipped a custom policy to origin='app' — after which
	// update and delete both 404 and the policy is unmanageable (SEC-3). Refused here, loudly, so the
	// deploy fails with the collision named rather than quietly rewriting somebody's policy.
	const collisions: string[] = []
	for (const row of await c.services.repositories.appSchema.listRoles(app)) {
		if (row.origin === 'custom' && Object.hasOwn(schema.roles, row.role_key)) {
			collisions.push(row.role_key)
		}
	}
	if (collisions.length > 0) {
		return error(
			409,
			`the app declares role ${collisions.map((key) => `'${key}'`).join(', ')}, which already exists as an admin-composed custom policy. `
				+ 'Rename the declared role or delete the policy; a deploy never overwrites one.',
		)
	}
	// A role newly declared a membership role would turn its existing global grants into global
	// membership grants. Resolution ignores such a grant anyway; refusing names the grants to fix.
	const outside: string[] = []
	for (const [roleKey, def] of Object.entries(schema.roles)) {
		if (def.member === undefined) continue
		for (const grant of await c.services.repositories.grants.listRoleGrantsOutsideScope(app, roleKey, def.member.scope)) {
			outside.push(`${grant.id} (role '${roleKey}')`)
		}
	}
	if (outside.length > 0) {
		return error(
			409,
			`the app declares a membership role whose existing grants are not in a value of its scope: ${outside.join(', ')}. `
				+ 'Delete or re-scope those grants first.',
		)
	}
	// An external principal holds only roles declared external (ADR-0051): a schema that narrows a role one holds, or
	// declares an internal role under a key one still holds, is refused with the grants named.
	const externalHeld: string[] = []
	for (const [roleKey, def] of Object.entries(schema.roles)) {
		if (def.external === true) continue
		for (const grant of await c.services.repositories.grants.listExternalHoldersOfRole(app, roleKey)) {
			externalHeld.push(`${grant.id} (role '${roleKey}')`)
		}
	}
	if (externalHeld.length > 0) {
		return error(
			409,
			`the app declares a role that is not external while external principals hold it: ${externalHeld.join(', ')}. `
				+ 'Delete those grants first, or keep the role external.',
		)
	}
	// A direct hold of an action the schema holds through a relation only gives nothing any more. Unless the caller keeps
	// them, each grant and custom policy that names one loses it in the reconcile's own transaction, with its own record.
	const declared = declaredActions(schema)
	const written = ({ action, description, consent }: DeclaredAction) => ({ action, description: description ?? null, consent: consent ?? null })
	const relationActions = declared.filter((action) => action.held === 'relation')
	const consentActions = declared.filter((action) => action.consent === 'explicit').map(({ action }) => action)
	const removals: DirectHolds = directHolds === 'keep' ? 'keep' : {
		holds: () => c.services.repositories.appSchema.listDirectHolds(app, relationActions.map((action) => action.action)),
		event: (hold) => relationOnlyEvent(c, app, hold),
	}
	const signOutJobs = (schema.workloads ?? []).filter((workload) => workload.kind === 'job' && workload.finishesSignOuts === true).map((job) =>
		job.name
	)
	const taken = await c.services.repositories.appSchema.reconcileAppSchema(
		{
			app,
			scopes: schema.scopes.map((s) => ({
				scopeType: s.type,
				label: s.label ?? null,
				parentScope: s.in ?? null,
				creatorRole: s.creator ?? null,
				members: s.members ?? null,
				directory: s.directory ?? null,
				lookups: s.lookups ?? null,
				values: s.values ?? null,
				valueSource: s.valueSource ?? null,
			})),
			actions: declared.filter((action) => action.held === undefined).map(written),
			relationActions: relationActions.map(written),
			roles: Object.entries(schema.roles).map(([roleKey, def]) => ({
				roleKey,
				name: def.name,
				description: def.description ?? null,
				permissions: def.permissions,
				memberScope: def.member?.scope ?? null,
				assignableBy: def.member?.assignableBy ?? null,
				external: def.external === true,
				via: def.via ?? null,
			})),
			contract: schema.contract === true,
			links: Object.entries(schema.links ?? {}).map(([mount, link]) => ({ mount, ...link })),
			delegations: Object.entries(schema.delegations ?? {}).map(([endpoint, delegation]) => ({ endpoint, ...delegation })),
			workloads: schema.workloads ?? [],
			presentation: { locale: schema.locale ?? null, displayName: schema.displayName ?? null },
			mail: Object.entries(schema.mail ?? {}).flatMap(([kind, byLocale]) =>
				Object.entries(byLocale ?? {}).flatMap(([locale, template]) => (template === undefined ? [] : [{ kind, locale, ...template }]))
			),
			members: schema.members === undefined ? null : {
				manage: schema.members.manage,
				list: schema.members.list,
				directory: schema.directory ?? null,
				signOut: schema.members.signOut ?? null,
			},
			terminal: schema.terminal ?? null,
			agentCallers: schema.agentCallers === true,
			beforePublish,
		},
		adminEvent(c, {
			action: 'iam.app.schema.reconcile',
			resourceType: 'app',
			resourceId: app,
			metadata: {
				scopes: schema.scopes.length,
				actions: declared.length - relationActions.length,
				...(relationActions.length === 0 ? {} : { relationActions: relationActions.map((action) => action.action) }),
				...(consentActions.length === 0 ? {} : { consentActions }),
				roles: Object.keys(schema.roles),
				contract: schema.contract === true,
				links: Object.keys(schema.links ?? {}),
				delegations: Object.keys(schema.delegations ?? {}),
				workloads: (schema.workloads ?? []).map((workload) => `${workload.kind}:${workload.name}`),
				locale: schema.locale ?? null,
				displayName: schema.displayName ?? null,
				mail: Object.entries(schema.mail ?? {}).flatMap(([kind, byLocale]) => Object.keys(byLocale ?? {}).map((locale) => `${kind}.${locale}`)),
				members: schema.members ?? null,
				...(signOutJobs.length === 0 ? {} : { signOutJobs }),
				terminal: schema.terminal ?? null,
				agentCallers: schema.agentCallers === true,
				...(beforePublish ? { beforePublish } : {}),
			},
		}),
		removals,
	)
	const answer: PutAppSchemaResponse = {
		...await readAppSchemaDto(c, app),
		...(taken.length === 0
			? {}
			: {
				relationOnlyRemovals: taken.map(({ kind, id, principalId, actions, left }) => ({
					kind,
					id,
					principalId,
					actions: [...actions],
					left: [...left],
				})),
			}),
	}
	return json(answer)
}

/**
 * The record of one grant or custom policy that lost the actions its application now holds through a relation only. One
 * event name for all of them, whole or in part, so that one filter lists what the schema took from anybody.
 */
function relationOnlyEvent(c: AdminContext, app: string, hold: RelationOnlyRemoval): AuditEventInput {
	const metadata = { app, reason: 'action_relation_only', actions: hold.actions, permissions: hold.left }
	return adminEvent(c, {
		action: 'iam.grant.revoke',
		...(hold.kind === 'policy'
			? { resourceType: 'policy', resourceId: `${app}/${hold.id}`, metadata: { ...metadata, key: hold.id } }
			: { resourceType: 'grant', resourceId: hold.id, metadata: { ...metadata, principalId: hold.principalId } }),
	})
}

/** Read the app's scopes, actions, and origin='app' roles into a DTO (no auth gate). */
async function readAppSchemaDto(c: AdminContext, app: string): Promise<AppSchemaDto> {
	const scopeRows = await c.services.repositories.appSchema.listAppScopes(app)
	const actionRows = await c.services.repositories.appSchema.listAppActions(app)
	const roleRows = await c.services.repositories.appSchema.listRolesByOrigin(app, 'app')
	const roles: Record<string, RoleDef> = {}
	for (const row of roleRows) {
		roles[row.role_key] = dbRoleToDef(row)
	}
	const links: Record<string, AppLinkMountDef> = {}
	for (const row of await c.services.repositories.appSchema.listLinkMounts(app)) {
		links[row.mount] = { dimension: row.dimension, grants: parseStoredPermissions(row.grants), issuedBy: row.issued_by, maxDays: row.max_days }
	}
	const delegations: Record<string, AppDelegationDef> = {}
	for (const row of await c.services.repositories.appSchema.listDelegatedEndpoints(app)) {
		delegations[row.endpoint] = { action: row.action, dimension: row.dimension, purpose: row.purpose }
	}
	const presentation = parsePresentation(await c.services.repositories.appSchema.getPresentation(app))
	const members = await c.services.repositories.appSchema.getAppMembers(app)
	const identify = await c.services.repositories.appSchema.getTerminalIdentifyPath(app)
	return {
		app,
		scopes: scopeRows.map((r) => ({
			type: r.scope_type,
			...(r.label !== null ? { label: r.label } : {}),
			...(r.parent_scope !== null ? { in: r.parent_scope } : {}),
			...(r.creator_role !== null ? { creator: r.creator_role } : {}),
			...(r.members_manage !== null && r.members_list !== null ? { members: { manage: r.members_manage, list: r.members_list } } : {}),
			...(r.members_directory === 'labels' ? { directory: 'labels' } : {}),
			...(r.members_lookup === null ? {} : { lookups: parseStoredPermissions(r.members_lookup) }),
			...valueListOf(r.value_list),
			...valueSourceOf(r.value_source),
		})),
		actions: actionRows.filter((r) => r.held === null).map(actionOf),
		...(actionRows.some((r) => r.held === 'relation') ? { relationActions: actionRows.filter((r) => r.held === 'relation').map(actionOf) } : {}),
		roles,
		...(Object.keys(links).length > 0 ? { links } : {}),
		...(Object.keys(delegations).length > 0 ? { delegations } : {}),
		...(presentation.locale === null ? {} : { locale: presentation.locale }),
		...(presentation.displayName === null ? {} : { displayName: presentation.displayName }),
		...(members === null ? {} : {
			members: { manage: members.manage, list: members.list, ...(members.sign_out === null ? {} : { signOut: members.sign_out }) },
		}),
		...(members?.directory === 'labels' ? { directory: 'labels' } : {}),
		...(identify === null ? {} : { terminal: { identify } }),
	}
}

function actionOf(row: AppActionRow): AppSchemaActionDto {
	return {
		action: row.action,
		...(row.description !== null ? { description: row.description } : {}),
		...(row.consent === null ? {} : { consent: row.consent }),
	}
}

/**
 * Replace an app's registered return origins (ADR-0022). Every value is canonicalized before it is
 * stored, so the comparison at issue time is against one spelling and an operator cannot register
 * `https://App.Example.com/` and then wonder why `https://app.example.com` is refused.
 *
 * The app is validated FIRST, so a typo in the app id is reported as a typo in the app id rather than
 * as an origin problem. An EMPTY set is refused as a caller error: it is indistinguishable from an
 * app that never registered, and reaching that state through this endpoint is always a mistake.
 */
export async function setReturnOriginsUseCase(c: AdminContext, input: SetReturnOriginsRequest): Promise<ReturnOriginsDto> {
	if (!(await knownApps(c)).includes(input.app)) {
		return fail(404, 'unknown app')
	}
	if (input.origins.length === 0) {
		return fail(400, 'at least one origin is required')
	}
	const origins: string[] = []
	for (const raw of input.origins) {
		const normalized = normalizeOrigin(raw)
		if (normalized === null) {
			return fail(400, `not an absolute http(s) origin: ${raw}`)
		}
		if (!origins.includes(normalized)) {
			origins.push(normalized)
		}
	}
	await c.services.repositories.handoff.setReturnOrigins(
		input.app,
		origins,
		adminEvent(c, { action: 'iam.app.return-origins.set', resourceType: 'app', resourceId: input.app, metadata: { origins } }),
	)
	return { app: input.app, origins }
}

export async function getAppSchemaUseCase(c: AdminContext, input: AppInput): Promise<AppSchemaDto> {
	const app = input.app
	if (!(await knownApps(c)).includes(app)) {
		return fail(404, 'unknown app')
	}
	return readAppSchemaDto(c, app)
}

/** A scope's value source as the schema answers it: present only when the stored source parses. */
function valueSourceOf(stored: string | null): { valueSource?: DimensionValueSource } {
	const valueSource = parseStoredValueSource(stored)
	return valueSource === null ? {} : { valueSource }
}

/** A scope's listed values as the schema answers them: present only when the stored list parses. */
function valueListOf(stored: string | null): { values?: DimensionValue[] } {
	const values = parseStoredValueList(stored)
	return values === null ? {} : { values }
}
