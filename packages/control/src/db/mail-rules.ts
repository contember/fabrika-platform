import type { SqlDatabase } from '@fabrika/platform'
import type { LeaseFence } from '../lease'

export type MailRuleAction = 'pass' | 'hold' | 'drop'

export interface MailRuleRow {
	id: string
	/** `*` or `<app>@<env>`. */
	scope: string
	/** `*` or a lowercase recipient domain. */
	domain: string
	action: MailRuleAction
	created_at: number
	updated_at: number
}

export interface MailRuleInput {
	/** The id a new rule gets; an existing rule of the same scope and domain keeps its own. */
	id: string
	scope: string
	domain: string
	action: MailRuleAction
}

/** The lease a write holds only under (`changingMailRules`). */
export interface HeldLease {
	readonly key: string
	readonly fence: LeaseFence
}

const LEASE_HELD = 'EXISTS (SELECT 1 FROM deploy_locks WHERE lock_key = ? AND holder = ? AND expires_at > ?)'
const INSERT_HELD = `INSERT INTO mail_rules (id, scope, domain, action, created_at, updated_at)
	SELECT ?, ?, ?, ?, CAST(? AS BIGINT), CAST(? AS BIGINT) WHERE ${LEASE_HELD}`

export class MailRuleRepository {
	constructor(private readonly d1: SqlDatabase) {}

	async list(): Promise<MailRuleRow[]> {
		const { results } = await this.d1.prepare('SELECT * FROM mail_rules ORDER BY scope, domain').all<MailRuleRow>()
		return results
	}

	/** Sets the action of the rule of `scope` and `domain`, creating it when there is none. `null`: `held` is lost. */
	async upsert(input: MailRuleInput, now: number, held: HeldLease): Promise<MailRuleRow | null> {
		const [row] = await this.write(
			held,
			`${INSERT_HELD} ON CONFLICT (scope, domain) DO UPDATE SET action = excluded.action, updated_at = excluded.updated_at RETURNING *`,
			[input.id, input.scope, input.domain, input.action, now, now],
		)
		return row ?? null
	}

	/** As `upsert`, only while the rule still says `expected` (`null`: there is none). `false`: it says something else, or `held` is lost. */
	async replace(input: MailRuleInput, expected: MailRuleAction | null, now: number, held: HeldLease): Promise<boolean> {
		const rows = expected === null
			? await this.write(held, `${INSERT_HELD} ON CONFLICT (scope, domain) DO NOTHING RETURNING *`, [
				input.id,
				input.scope,
				input.domain,
				input.action,
				now,
				now,
			])
			: await this.write(
				held,
				`UPDATE mail_rules SET action = ?, updated_at = ? WHERE scope = ? AND domain = ? AND action = ? AND ${LEASE_HELD} RETURNING *`,
				[input.action, now, input.scope, input.domain, expected],
			)
		return rows.length > 0
	}

	/** Whether a rule was removed; with `expected`, only while it still says so. */
	async remove(id: string, held: HeldLease, expected?: MailRuleAction): Promise<boolean> {
		const rows = expected === undefined
			? await this.write(held, `DELETE FROM mail_rules WHERE id = ? AND ${LEASE_HELD} RETURNING *`, [id])
			: await this.write(held, `DELETE FROM mail_rules WHERE id = ? AND action = ? AND ${LEASE_HELD} RETURNING *`, [id, expected])
		return rows.length > 0
	}

	/** One write under the lease over every rule, whose row it locks first: an EXISTS alone races takeover on Postgres. */
	private async write({ key, fence }: HeldLease, sql: string, binds: readonly (string | number)[]): Promise<MailRuleRow[]> {
		const lease = [key, fence.holder, fence.nowMs]
		const results = await this.d1.batch<MailRuleRow>([
			this.d1.prepare('UPDATE deploy_locks SET holder = holder WHERE lock_key = ? AND holder = ? AND expires_at > ?').bind(...lease),
			this.d1.prepare(sql).bind(...binds, ...lease),
		])
		return results[1]?.results ?? []
	}

	/**
	 * The most specific rule for a message of `scope` to `domain`: the exact scope before `*`, and within a scope the
	 * exact domain before `*`. `null`: no rule, so the message passes.
	 */
	async resolve(scope: string, domain: string): Promise<MailRuleRow | null> {
		return await this.d1
			.prepare(
				`SELECT * FROM mail_rules WHERE scope IN (?, '*') AND domain IN (?, '*')
				ORDER BY CASE WHEN scope = '*' THEN 1 ELSE 0 END, CASE WHEN domain = '*' THEN 1 ELSE 0 END
				LIMIT 1`,
			)
			.bind(scope, domain)
			.first<MailRuleRow>()
	}
}
