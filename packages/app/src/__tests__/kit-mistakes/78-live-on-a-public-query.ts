import { ById } from '../kit-fixture/src/schemas'
import { app } from './live-app'

export const visitors = app.group({}, (r) => ({
	// mistake: nobody who calls a public procedure holds a live connection
	get: r.query({ input: ById, output: ById, access: { public: true }, live: false }).handle(({ input }) => ({ id: input.id })),
}))
