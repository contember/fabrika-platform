import { app } from '../kit-fixture/src/app-kit'
import { ById } from '../kit-fixture/src/schemas'

export const deals = app.group({ callers: ['human'] }, (r) => ({
	get: r.query({ input: ById, output: ById, access: { action: 'crm.read', on: 'deal', from: 'id' } })
		.handle(async ({ ctx }) => {
			// mistake: a query writes nothing, so it takes no access away
			ctx.live.close('someone')
			return { id: ctx.target.value }
		}),
}))
