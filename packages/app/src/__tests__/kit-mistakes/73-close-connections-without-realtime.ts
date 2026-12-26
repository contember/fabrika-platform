import { app } from '../kit-fixture/src/app-kit'
import { ById } from '../kit-fixture/src/schemas'

export const deals = app.group({ callers: ['human'] }, (r) => ({
	leave: r.mutation({ input: ById, output: ById, access: { action: 'deals.write', on: 'deal', from: 'id' } })
		.handle(async ({ ctx }) => {
			// mistake: a site closes live connections only in a vocabulary that declares realtime
			ctx.live.close('someone')
			return { id: ctx.target.value }
		}),
}))
