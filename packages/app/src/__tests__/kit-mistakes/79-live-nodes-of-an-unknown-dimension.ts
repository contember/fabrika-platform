import { ById } from '../kit-fixture/src/schemas'
import { app, ofLetter } from './live-app'

export const letters = app.group({ callers: ['human'] }, (r) => ({
	get: r.query({ input: ById, output: ById, access: ofLetter }).handle(({ ctx }) => {
		// mistake: ctx.live.nodes takes a dimension of the vocabulary
		ctx.live.nodes('parcel', [ctx.target.value])
		return { id: ctx.target.value }
	}),
}))
