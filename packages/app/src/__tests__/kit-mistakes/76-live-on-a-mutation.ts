import { ById } from '../kit-fixture/src/schemas'
import { app, ofLetter } from './live-app'

export const letters = app.group({ callers: ['human'] }, (r) => ({
	// mistake: only a query answers a page that waits for changes
	touch: r.mutation({ input: ById, output: ById, access: ofLetter, live: { reads: ['letters'] } })
		.handle(({ ctx }) => ({ id: ctx.target.value })),
}))
