import { ById } from '../kit-fixture/src/schemas'
import { app, ofLetter } from './live-app'

export const letters = app.group({ callers: ['human'] }, (r) => ({
	// mistake: live.reads names the tables of the kit
	get: r.query({ input: ById, output: ById, access: ofLetter, live: { reads: ['parcels'] } })
		.handle(({ ctx }) => ({ id: ctx.target.value })),
}))
