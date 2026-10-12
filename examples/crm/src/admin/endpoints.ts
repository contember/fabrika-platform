// The operator's view across every org: the stage history the trigger records and each org's pipeline. Both read past
// the caller's scopes on purpose, so each declares that reach.

import { fromRow } from '@fabrika/app'
import { z } from 'zod/v4'
import { app } from '../app-kit'
import { Next, Page, Stage } from '../schemas'

const StageChange = z.strictObject({
	id: z.uuid(),
	dealId: z.uuid(),
	orgId: z.string(),
	fromStage: Stage,
	toStage: Stage,
	changedAt: z.iso.datetime(),
})
const StageChangePage = z.strictObject({ items: z.array(StageChange), next: Next })
const OrgStage = z.strictObject({ orgId: z.string(), stage: Stage, count: z.int(), value: z.int() })
const Pipelines = z.strictObject({ rows: z.array(OrgStage) })

export const admin = app.group({ callers: ['human'] }, (r) => ({
	stageChanges: r.query({
		input: Page,
		output: StageChangePage,
		access: { action: 'crm.audit', over: 'org' },
		unscoped: { deal_stage_changes: 'read' },
	})
		.handle(async ({ input, ctx }) => {
			const page = await ctx.db.unscoped.deal_stage_changes.list({ orderBy: [['changed_at', 'desc']], after: input.after })
			return { items: page.items.map((row) => fromRow(StageChange, row)), next: page.next }
		}),
	pipelines: r.query({ output: Pipelines, access: { action: 'crm.audit', over: 'org' }, sql: 'read', unscoped: { deals: 'read' } })
		.handle(async ({ ctx }) => ({
			rows: await ctx.sql(OrgStage)`
				select org_id, stage, count(*)::int as count, coalesce(sum(value), 0)::int as value
				from deals
				group by org_id, stage
				order by org_id, stage`,
		})),
}))
