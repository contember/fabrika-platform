// The part of a deploy's approved IAM schema that only narrows what the running version's schema grants.
// Control writes it before anything publishes the new version, so a narrowing IAM refuses stops the deploy while the old
// version still serves; the whole schema, widenings included, follows once the version is live (`applyApprovedSchema`).

import { appSchemaSchema } from '@fabrika/auth'
import {
	actionLists,
	type AppLinkMountDef,
	type AppSchema,
	type AppScopeDef,
	type AppWorkloadDef,
	type DeclaredAction,
	declaredActions,
	type RoleDef,
} from '@fabrika/auth-core'

/**
 * `none`: the new schema narrows nothing the ahead write may take away. `narrowing`: the running schema with those
 * removals applied. `inexpressible`: they do not form a schema IAM accepts on their own, so they reach IAM with the whole
 * schema after the publish, as before.
 */
export type Narrowing =
	| { readonly kind: 'none' }
	| { readonly kind: 'narrowing'; readonly schema: AppSchema }
	| { readonly kind: 'inexpressible' }

/**
 * `before` with what `after` takes away from roles and actions, and nothing added: a role, a role's action or relation,
 * its assigners and external flag, a workload's action, a creator role, a lookup, a directory, a shorter link lifetime,
 * and every action nothing kept still names. A field `after` changes rather than removes keeps `before`'s value, as
 * anything the comparison cannot show to narrow counts as a widening.
 *
 * Every workload, link mount, delegation, member declaration and terminal page of `before` stays, whatever `after` says,
 * and so does which job reads the changes of people's access (`memberChanges`): IAM revokes a dropped mount's links,
 * which no later write restores, and serves nothing under a declaration it does not hold, so a deploy that fails after
 * this write would leave the running version without them. Each of them grants only actions the roles and keys carry, or
 * tells the application of its own people, so the window until the whole write is the one before this change. The keys of a
 * workload and of the membership transport IAM takes away with the whole schema only (`beforePublish`).
 *
 * An action `after` holds through a relation only (ADR-0103) stays as `before` has it for the same reason: declaring it
 * so takes it out of stored grants and custom policies for good. The version being published refuses such a grant itself.
 *
 * An action `after` asks an agent's grant to name (ADR-0109) is marked here already, so no agent reaches the new version
 * with a grant that never named it. The mark takes nothing out of a grant, and the schema of a later deploy takes it off.
 */
export function narrowingOf(before: AppSchema, after: AppSchema): Narrowing {
	// A kept delegation that creates values of a dimension needs its creator role.
	const created = new Set(
		Object.values(before.delegations ?? {}).filter((delegation) => delegation.purpose === 'creates').map((delegation) => delegation.dimension),
	)
	const scopes = before.scopes.map((scope) =>
		narrowScope(scope, after.scopes.find((candidate) => candidate.type === scope.type) ?? { type: scope.type }, created)
	)
	const creators = new Set(scopes.flatMap((scope) => (scope.creator === undefined ? [] : [scope.creator])))
	const roles: Record<string, RoleDef> = {}
	for (const [key, role] of Object.entries(before.roles)) {
		const next = Object.hasOwn(after.roles, key) ? after.roles[key] : undefined
		// A removed role a kept creator still names stays, holding nothing; it stays external, as IAM refuses an internal
		// role an external principal holds.
		const held = next ?? (creators.has(key) ? emptied(role) : undefined)
		if (held !== undefined) roles[key] = narrowRole(role, held)
	}
	const links = before.links === undefined ? undefined : Object.fromEntries(
		Object.entries(before.links).map(([mount, link]) => {
			const next = after.links !== undefined && Object.hasOwn(after.links, mount) ? after.links[mount] : undefined
			return [mount, next === undefined ? link : { ...link, maxDays: Math.min(link.maxDays, next.maxDays) }]
		}),
	)
	const workloads = before.workloads?.map((workload) => narrowWorkload(workload, after.workloads ?? [], links ?? {}))

	// An action stays while the new schema declares it, or while something kept from the running one still names it.
	const next = new Map(declaredActions(after).map((action) => [action.action, action]))
	const named = new Set(next.keys())
	const keep = (action: string | undefined): void => {
		if (action !== undefined) named.add(action)
	}
	for (const link of Object.values(links ?? {})) {
		keep(link.issuedBy)
		link.grants.forEach(keep)
	}
	for (const delegation of Object.values(before.delegations ?? {})) keep(delegation.action)
	for (const workload of workloads ?? []) workload.actions.forEach(keep)
	for (const scope of scopes) {
		keep(scope.members?.manage)
		keep(scope.members?.list)
		keep(scope.valueSource?.action)
	}
	keep(before.members?.manage)
	keep(before.members?.list)
	keep(before.members?.signOut)

	const actions = declaredActions(before).filter(({ action }) => named.has(action))
		.map((action): DeclaredAction => (next.get(action.action)?.consent === undefined ? action : { ...action, consent: 'explicit' }))

	const { relationActions: _held, consentActions: _asked, ...rest } = before
	const narrowed: AppSchema = {
		...rest,
		scopes,
		...actionLists(actions),
		roles,
		...(links === undefined ? {} : { links }),
		...(workloads === undefined ? {} : { workloads }),
	}
	if (before.directory !== undefined && after.directory === undefined) delete narrowed.directory
	if (canonicalJson(narrowed) === canonicalJson(before)) return { kind: 'none' }
	return appSchemaSchema.safeParse(narrowed).success ? { kind: 'narrowing', schema: narrowed } : { kind: 'inexpressible' }
}

function narrowRole(role: RoleDef, next: RoleDef): RoleDef {
	const via: Record<string, string[]> = {}
	for (const [relation, actions] of Object.entries(role.via ?? {})) {
		const kept = intersect(actions, next.via !== undefined && Object.hasOwn(next.via, relation) ? next.via[relation] ?? [] : [])
		if (kept.length > 0) via[relation] = kept
	}
	const assignableBy = role.member?.assignableBy === undefined ? undefined : intersect(role.member.assignableBy, next.member?.assignableBy ?? [])
	return {
		name: role.name,
		...(role.description === undefined ? {} : { description: role.description }),
		permissions: intersect(role.permissions, next.permissions),
		...(role.member === undefined ? {} : { member: { scope: role.member.scope, ...(assignableBy === undefined ? {} : { assignableBy }) } }),
		...(role.external === true && next.external === true ? { external: true } : {}),
		...(role.via === undefined ? {} : { via }),
	}
}

/** `role` holding no action, as the new schema would declare it if it kept the role for its name alone. */
function emptied(role: RoleDef): RoleDef {
	const held: RoleDef = { name: role.name, permissions: [] }
	if (role.external === true) held.external = true
	return held
}

/**
 * A workload `after` still declares keeps the actions both name; one whose actions all change keeps its own. A job that
 * issues links of a kept mount keeps the mount's `issuedBy` and grants, which IAM requires it to hold.
 */
function narrowWorkload(
	workload: AppWorkloadDef,
	after: readonly AppWorkloadDef[],
	links: Readonly<Record<string, AppLinkMountDef>>,
): AppWorkloadDef {
	const next = after.find((candidate) => candidate.kind === workload.kind && candidate.name === workload.name)
	const mount = workload.issues !== undefined && Object.hasOwn(links, workload.issues) ? links[workload.issues] : undefined
	const issuing = mount === undefined ? [] : [mount.issuedBy, ...mount.grants]
	const kept = next === undefined ? [] : intersect(workload.actions, next.actions)
	if (kept.length === 0) return workload
	return { ...workload, actions: workload.actions.filter((action) => kept.includes(action) || issuing.includes(action)) }
}

function narrowScope(scope: AppScopeDef, next: AppScopeDef, created: ReadonlySet<string>): AppScopeDef {
	const narrowed: AppScopeDef = { ...scope }
	if (next.creator === undefined && !created.has(scope.type)) delete narrowed.creator
	const lookups = intersect(scope.lookups ?? [], next.lookups ?? [])
	if (lookups.length === 0) delete narrowed.lookups
	else if (scope.lookups !== undefined) narrowed.lookups = lookups
	if (scope.directory !== undefined && next.directory === undefined) delete narrowed.directory
	return narrowed
}

const intersect = (values: readonly string[], kept: readonly string[]): string[] => values.filter((value) => kept.includes(value))

/** JSON with object keys sorted, so two schemas built in a different key order compare equal. */
function canonicalJson(value: unknown): string {
	return JSON.stringify(value, (_key, entry: unknown) => {
		if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return entry
		return Object.fromEntries(Object.entries(entry).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
	})
}
