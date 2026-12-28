// A tool on a group no agent calls: the tool would answer nobody.
import { app } from '../kit-fixture/src/app-kit'
import { ById, Deal } from '../kit-fixture/src/schemas'

export const deals = app.group({ callers: ['human'] }, (r) => ({
	get: r.query({
		input: ById,
		output: Deal,
		access: { action: 'crm.read', on: 'deal', from: 'id' },
		// mistake:
		mcp: { name: 'get_deal', description: 'Reads one deal.' },
	})
		.handle(async ({ ctx }) => ctx.db.target.get()),
}))
