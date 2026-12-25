import { ById } from '../kit-fixture/src/schemas'
import { app, ofLetter } from './live-app'

export const letters = app.group({ callers: ['human'] }, (r) => ({
	get: r.query({ input: ById, output: ById, access: ofLetter }).handle(async ({ ctx }) => {
		// mistake: a query writes nothing, so it takes no access away and closes no connection
		ctx.live.close('someone')
		return { id: ctx.target.value }
	}),
}))
