import { app } from '../kit-fixture/src/app-kit'
import { ById } from '../kit-fixture/src/schemas'

export const deals = app.group({ callers: ['human'] }, (r) => ({
	// mistake: no page waits for changes in a vocabulary that declares no realtime
	get: r.query({ input: ById, output: ById, access: { action: 'crm.read', on: 'deal', from: 'id' }, live: false })
		.handle(({ ctx }) => ({ id: ctx.target.value })),
}))
