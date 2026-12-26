// A query that calls itself destructive: whether a tool only reads follows from the procedure's kind.
import { app } from '../kit-fixture/src/app-kit'
import { ById, Deal } from '../kit-fixture/src/schemas'

export const deals = app.group({ callers: ['agent'] }, (r) => ({
	get: r.query({
		input: ById,
		output: Deal,
		access: { action: 'crm.read', on: 'deal', from: 'id' },
		// mistake:
		mcp: { name: 'get_deal', description: 'Reads one deal.', destructive: false },
	})
		.handle(async ({ ctx }) => ctx.db.target.get()),
}))
