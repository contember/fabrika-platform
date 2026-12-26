import type { MemberAccess } from '@fabrika/auth-core'
import type { SqlDatabase } from '@fabrika/platform'
import type { SqlChange } from './audit'
import { queryStatement, type SqlQuery, unixNow } from './sql'

/**
 * A grant row `g` that gives its person something at its application now, as `computeAuthority` counts them there: a role
 * the application has (a membership role only in a value of its own dimension, an external person's only of a role
 * declared external), or an internal person's built-in `admin` or inline actions. `g` joins its principal `p` and, left,
 * its role row `r`. Binds the time.
 */
const COUNTED_GRANT = `(g.expires_at IS NULL OR g.expires_at > ?) AND (
	(r.role_key IS NOT NULL AND (r.member_scope IS NULL OR r.member_scope = g.scope_type) AND (p.affiliation = 'internal' OR r.external = 1))
	OR (p.affiliation = 'internal' AND (g.role_key = 'admin' OR g.permissions IS NOT NULL)))`

/** What an access change is about: grants, or a person at every application that knows them. */
export type AccessChangeTarget =
	/**
	 * The grants about to be removed, or whose role is about to be withdrawn: a condition on the grant row `g`, and on its
	 * role row `r`. `return`: grants that do not count and are about to, their role being declared again.
	 */
	| { readonly grants: SqlQuery; readonly return?: true }
	/** The person about to be disabled, enabled or erased, while `when` holds: the condition on the principal `p` the change itself tests. */
	| { readonly person: string; readonly when: SqlQuery }
	/** The person about to be given a grant at `app` that keeps an older creation time, by which no reader would find it. */
	| { readonly person: string; readonly givenAt: string }

/**
 * THE ONE WRITER of `app_access_changes`: every statement that removes a grant, withdraws or declares a role, gives a
 * grant an older creation time, or disables, enables or erases a person runs this one BEFORE it, in the same transaction,
 * since this one reads what that one changes. `access-writers.test.ts` fails for a write of `grants`, `roles` or
 * `principals` without it.
 *
 * It records, for each application the target names a person of, the time the access changed: now, or for removed grants
 * that no longer counted (an expired one), the time they stopped. The recorded time only grows, so a slow clock hides no change
 * behind one already read.
 *
 * On Postgres every transaction takes its locks in one order, so no two of them wait for each other: the principal's row,
 * the application's schema revision, these rows by application and person, then everything else.
 */
export function accessChange(target: AccessChangeTarget, now: number = unixNow()): SqlChange {
	const changed = 'givenAt' in target
		? { sql: `SELECT ?, p.id, ? FROM principals p WHERE p.id = ? AND p.type = 'user'`, binds: [target.givenAt, now, target.person] }
		: 'grants' in target
		? {
			sql: `SELECT g.app, g.principal_id, ${
				target.return === true ? '?' : `MAX(CASE WHEN ${COUNTED_GRANT} THEN ? WHEN g.expires_at <= ? THEN g.expires_at ELSE g.created_at END)`
			}
				FROM grants g
				JOIN principals p ON p.id = g.principal_id
				LEFT JOIN roles r ON r.app = g.app AND r.role_key = g.role_key
				WHERE g.app IS NOT NULL AND p.type = 'user' AND ${target.grants.sql}
				GROUP BY g.app, g.principal_id
				ORDER BY g.app, g.principal_id`,
			binds: [...(target.return === true ? [now] : [now, now, now]), ...target.grants.binds],
		}
		: {
			sql: `SELECT known.app, p.id, ?
				FROM (
					SELECT app FROM grants WHERE principal_id = ? AND app IS NOT NULL
					UNION SELECT app FROM app_sign_ins WHERE principal_id = ?
					UNION SELECT app FROM app_access_changes WHERE principal_id = ?
				) known
				JOIN principals p ON p.id = ?
				WHERE p.type = 'user' AND ${target.when.sql}
				ORDER BY known.app`,
			binds: [now, target.person, target.person, target.person, target.person, ...target.when.binds],
		}
	return {
		sql: `INSERT INTO app_access_changes (app, principal_id, changed_at) ${changed.sql}
			ON CONFLICT (app, principal_id) DO UPDATE SET changed_at = excluded.changed_at
				WHERE excluded.changed_at > app_access_changes.changed_at
			RETURNING app`,
		binds: changed.binds,
	}
}

interface AccessRow {
	principal_id: string
	/** NULL once the principal is erased. */
	type: string | null
	disabled_at: number | null
	changed_at: number | null
	/** When the oldest of its grants that count at the application was given, or NULL when none does. */
	held_since: number | null
	/** When the last of its grants at the application stopped counting, or NULL when it holds no grant row there. */
	stopped_at: number | null
}

/**
 * The people of one application and where their access stands, for the job that declares `memberChanges` (ADR-0111). A
 * person of the application is one that holds or held a grant naming it, or signed in to it; nobody else is ever read,
 * and a grant of every application makes no one its person.
 */
export class AccessChangeRepository {
	constructor(private readonly db: SqlDatabase) {}

	/**
	 * One page of the people of `app` by principal id after `after`: everyone for `since` null, else those whose access
	 * changed, or who were given a grant or had one expire, at or after `since`. `next` is the page's last id while more
	 * follow. A key's principal may hold a grant and is no person: it is left out before the page is cut, so no `next` names it.
	 */
	async page(
		input: { app: string; since: number | null; after: string | null; limit: number; now: number },
	): Promise<{ people: MemberAccess[]; next: string | null }> {
		const { app, now, limit } = input
		const people = related(input)
		const { results } = await queryStatement(this.db, {
			sql: `SELECT page.principal_id, p.type, p.disabled_at, c.changed_at,
					(SELECT MIN(g.created_at) FROM grants g LEFT JOIN roles r ON r.app = g.app AND r.role_key = g.role_key
						WHERE g.principal_id = p.id AND g.app = ? AND ${COUNTED_GRANT}) AS held_since,
					(SELECT MAX(CASE WHEN g.expires_at <= ? THEN g.expires_at ELSE g.created_at END)
						FROM grants g WHERE g.principal_id = p.id AND g.app = ?) AS stopped_at
				FROM (
					SELECT person.principal_id FROM (${people.sql}) person LEFT JOIN principals q ON q.id = person.principal_id
					WHERE q.id IS NULL OR q.type = 'user' ORDER BY person.principal_id LIMIT ?
				) page
				LEFT JOIN principals p ON p.id = page.principal_id
				LEFT JOIN app_access_changes c ON c.app = ? AND c.principal_id = page.principal_id
				ORDER BY page.principal_id`,
			binds: [app, now, now, app, ...people.binds, limit + 1, app],
		}).all<AccessRow>()
		const rows = results.slice(0, limit)
		return {
			people: rows.map(accessOf),
			next: results.length > limit ? (rows.at(-1)?.principal_id ?? null) : null,
		}
	}

	/** Delete the rows of people erased before `cutoff`; a living person's row stays, as it may be all that relates them. */
	async pruneErased(cutoff: number): Promise<number> {
		const result = await this.db
			.prepare(`DELETE FROM app_access_changes WHERE changed_at < ?
				AND NOT EXISTS (SELECT 1 FROM principals p WHERE p.id = app_access_changes.principal_id)`)
			.bind(cutoff)
			.run()
		return result.meta.changes ?? 0
	}
}

/** The ids of the people a page reads, unordered and distinct. */
function related({ app, since, after, now }: { app: string; since: number | null; after: string | null; now: number }): SqlQuery {
	const later = after === null ? '' : 'AND principal_id > ?'
	const from = after === null ? [] : [after]
	return since === null
		? {
			sql: `SELECT principal_id FROM grants WHERE app = ? ${later}
				UNION SELECT principal_id FROM app_sign_ins WHERE app = ? ${later}
				UNION SELECT principal_id FROM app_access_changes WHERE app = ? ${later}`,
			binds: [app, ...from, app, ...from, app, ...from],
		}
		: {
			sql: `SELECT principal_id FROM app_access_changes WHERE app = ? AND changed_at >= ? ${later}
				UNION SELECT principal_id FROM grants WHERE app = ? AND created_at >= ? ${later}
				UNION SELECT principal_id FROM grants WHERE app = ? AND expires_at >= ? AND expires_at <= ? ${later}`,
			binds: [app, since, ...from, app, since, ...from, app, since, now, ...from],
		}
}

/**
 * `changedAt` is when the access ended, or when it was given or came back: a role returned an hour after the last one was
 * removed is an hour newer, and one more role of a person that has access is no change. Null for a person that signed in
 * and never held any. It is the same value on every read until the access changes again.
 */
function accessOf(row: AccessRow): MemberAccess {
	const person = { principalId: row.principal_id }
	if (row.type === null) return { ...person, state: 'erased', changedAt: row.changed_at }
	if (row.disabled_at !== null) return { ...person, state: 'disabled', changedAt: row.disabled_at }
	if (row.held_since !== null) return { ...person, state: 'active', changedAt: Math.max(row.held_since, row.changed_at ?? 0) }
	const times = [row.changed_at, row.stopped_at].filter((time) => time !== null)
	return { ...person, state: 'no_access', changedAt: times.length === 0 ? null : Math.max(...times) }
}
