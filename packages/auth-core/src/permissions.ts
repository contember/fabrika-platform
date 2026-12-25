import type { KeyGrant } from './rpc'
import { type PermissionEntry, RELATION_INSIDE_SCOPE_TYPE, RELATION_SCOPE_TYPE, type Scope } from './types'

/**
 * Wildcard action matching. The pattern is one of:
 *  - '*'        — matches every action
 *  - 'prefix.*' — matches the `prefix` namespace and anything nested under it
 *                 (e.g. 'project.*' matches 'project.read' and 'project.settings.update',
 *                  but NOT 'projects.read' — the boundary is the dot)
 *  - exact      — matches only that exact action string
 *
 * Examples:
 *   matchAction('*', 'x.y')                          === true
 *   matchAction('project.*', 'project.read')         === true
 *   matchAction('project.*', 'project.settings.update') === true
 *   matchAction('project.read', 'project.read')      === true
 *   matchAction('project.read', 'project.write')     === false
 *   matchAction('project.*', 'projects.read')        === false
 */
export function matchAction(pattern: string, action: string): boolean {
	if (pattern === '*') {
		return true
	}
	if (pattern.endsWith('.*')) {
		// Drop the trailing '*' (keep the dot) so 'project.*' yields 'project.' —
		// the action must start with that prefix, which enforces the dot boundary.
		const prefix = pattern.slice(0, -1)
		return action.startsWith(prefix)
	}
	return pattern === action
}

/**
 * `entries` with each identical action, scope and source once, the first kept in order: how IAM resolves a principal's
 * permissions, so two roles granting one action at one scope put one entry into the token.
 */
export function uniquePermissions(entries: readonly PermissionEntry[]): PermissionEntry[] {
	const seen = new Set<string>()
	return entries.filter((entry) => {
		const key = JSON.stringify([entry.action, entry.scope?.type ?? null, entry.scope?.value ?? null, entry.source])
		if (seen.has(key)) {
			return false
		}
		seen.add(key)
		return true
	})
}

/**
 * Does `entries` grant `action` at the given scope? Mirrors `can()` semantics exactly:
 *  - scope === undefined → scope-less: ONLY entries with scope === null satisfy (global perms only).
 *  - scope === <Scope>   → entries with scope === null OR an entry scoped to the SAME
 *                          (type, value) pair satisfy.
 *
 * Within the satisfying entries, the entry's `action` is matched against the requested
 * `action` using `matchAction` (so a wildcard entry like 'project.*' grants 'project.read').
 */
export function permits(entries: PermissionEntry[], action: string, scope?: Scope): boolean {
	for (const entry of entries) {
		const scopeOk = entry.scope === null
			|| (scope !== undefined && entry.scope.type === scope.type && entry.scope.value === scope.value)
		if (scopeOk && matchAction(entry.action, action)) {
			return true
		}
	}
	return false
}

/** Whether a permission entry's scope is a relation's: held where a row names the principal, not by a grant of the action. */
export function isRelationScope(scope: Scope | null): boolean {
	return scope !== null && (scope.type === RELATION_SCOPE_TYPE || scope.type === RELATION_INSIDE_SCOPE_TYPE)
}

/**
 * The actions among `relationActions` that `entries` hold other than through a relation, a pattern covering one included.
 * Such an action is held through a relation only (`relationActions` of the contract), so nobody but a job holds one so.
 */
export function directRelationActions(entries: readonly PermissionEntry[], relationActions: readonly string[]): string[] {
	return relationActions.filter((action) => entries.some((entry) => !isRelationScope(entry.scope) && matchAction(entry.action, action)))
}

/**
 * `entries` without any direct hold of `relationActions`: an exact entry of one is dropped, and a pattern that covers one
 * becomes the other actions of `catalog` it covers. The same array when nothing holds one directly.
 */
export function withoutDirectRelationActions(
	entries: PermissionEntry[],
	relationActions: readonly string[],
	catalog: readonly string[],
): PermissionEntry[] {
	if (directRelationActions(entries, relationActions).length === 0) {
		return entries
	}
	return uniquePermissions(entries.flatMap((entry) => isRelationScope(entry.scope) ? [entry] : entryWithout(entry, relationActions, catalog)))
}

/** `entry` when it covers none of `actions`; else, for a pattern, the other actions of `catalog` it covers. */
function entryWithout(entry: PermissionEntry, actions: readonly string[], catalog: readonly string[]): PermissionEntry[] {
	if (!actions.some((action) => matchAction(entry.action, action))) return [entry]
	return catalog.filter((action) => action !== entry.action && matchAction(entry.action, action) && !actions.includes(action))
		.map((action): PermissionEntry => ({ ...entry, action }))
}

/** What an application's contract says about consent (ADR-0109 §1): its actions, and those a grant holds only when it names them. */
export interface ConsentRule {
	readonly catalog: readonly string[]
	readonly explicit: readonly string[]
}

/** The rule of an application that asks for no action to be named. */
export const NO_CONSENT: ConsentRule = Object.freeze({ catalog: [], explicit: [] })

/** `entries` as a grant that names no action holds them: without the actions that ask to be named, whatever entry covers one. */
export function withoutUnnamed(entries: readonly PermissionEntry[], { explicit, catalog }: ConsentRule): PermissionEntry[] {
	return explicit.length === 0 ? [...entries] : uniquePermissions(entries.flatMap((entry) => entryWithout(entry, explicit, catalog)))
}

/**
 * The set of scope values `entries` grant `action` on within a single `dimension`
 * (scope type) — the resolution behind `scopedTo()`, shared so the real SDK context and
 * any fake/test context agree exactly:
 *   - `null`      → unrestricted: a matching GLOBAL entry (scope === null) exists, so the
 *                   principal holds the action everywhere (e.g. an admin / app-wide grant);
 *   - non-empty   → exactly the scope values of the matching entries scoped to `dimension`;
 *   - `[]`        → no matching entry: no scoped access at all within `dimension`.
 * A matching global entry short-circuits to `null` (it dominates any scoped entries).
 * Entries scoped to a DIFFERENT dimension are ignored (they say nothing about `dimension`).
 */
export function scopedValues(entries: PermissionEntry[], action: string, dimension: string): string[] | null {
	const values: string[] = []
	const seen = new Set<string>()
	for (const entry of entries) {
		if (!matchAction(entry.action, action)) {
			continue
		}
		if (entry.scope === null) {
			return null
		}
		// A grant in another dimension neither restricts nor widens this one — skip it.
		if (entry.scope.type !== dimension) {
			continue
		}
		if (!seen.has(entry.scope.value)) {
			seen.add(entry.scope.value)
			values.push(entry.scope.value)
		}
	}
	return values
}

/**
 * Validate a role/policy/inline action PATTERN against an app's action `catalog`.
 * The catalog holds concrete action strings the app actually exposes (no wildcards).
 *  - '*'          → always valid (the universal wildcard).
 *  - exact match  → valid iff the catalog contains the pattern verbatim.
 *  - 'prefix.*'   → valid iff some catalog action starts with `prefix.` (i.e. the
 *                   namespace is non-empty), so we never grant a wildcard over nothing.
 *  - otherwise    → invalid.
 */
export function isActionAllowed(pattern: string, catalog: readonly string[]): boolean {
	if (pattern === '*') {
		return true
	}
	if (catalog.includes(pattern)) {
		return true
	}
	if (pattern.endsWith('.*')) {
		// Keep the dot ('prefix.*' -> 'prefix.') so the namespace boundary is enforced and
		// the wildcard only validates when the app exposes at least one action under it.
		const prefix = pattern.slice(0, -1)
		return catalog.some((entry) => entry.startsWith(prefix))
	}
	return false
}

/**
 * Intersect live permissions with a ceiling: an OAuth scope's grants, or a terminal's patterns for an application. The
 * ceiling never adds anything: each result is the narrower action and the narrower scope of one held entry and one
 * ceiling entry that overlap, so a held `*` under a ceiling `a.read` yields `a.read`.
 */
export function narrowPermissions(live: readonly PermissionEntry[], ceiling: readonly KeyGrant[]): PermissionEntry[] {
	const result: PermissionEntry[] = []
	for (const held of live) {
		for (const limit of ceiling) {
			const action = matchAction(limit.action, held.action) ? held.action : matchAction(held.action, limit.action) ? limit.action : null
			const scope = narrowerScope(held.scope, limit.scope ?? null)
			if (action === null || scope === undefined) continue
			result.push({ action, scope, source: held.source })
		}
	}
	return uniquePermissions(result)
}

/**
 * `narrowPermissions` for the ceiling of a grant to a client: an action that asks to be named (`rule`) is held only under a
 * limit that names it, never under a pattern that covers it.
 */
export function narrowToClientGrant(live: readonly PermissionEntry[], ceiling: readonly KeyGrant[], rule: ConsentRule): PermissionEntry[] {
	if (rule.explicit.length === 0) return narrowPermissions(live, ceiling)
	return uniquePermissions(ceiling.flatMap((limit) => {
		const held = narrowPermissions(live, [limit])
		return rule.catalog.includes(limit.action) ? held : withoutUnnamed(held, rule)
	}))
}

/** `null` is global; `undefined` means the two scopes do not overlap. */
function narrowerScope(held: Scope | null, limit: Scope | null): Scope | null | undefined {
	if (held === null) return limit
	if (limit === null) return held
	return held.type === limit.type && held.value === limit.value ? held : undefined
}
