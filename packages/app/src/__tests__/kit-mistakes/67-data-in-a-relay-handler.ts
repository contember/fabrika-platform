import { app } from '../kit-fixture/src/app-kit'
import { authorize } from '../kit-fixture/src/relay'

export const relay = app.relay('/upstream', { methods: ['GET'], actions: ['crm.read'], steps: { authorize } }).handle(async ({ ctx }) => {
	// mistake: the handler runs outside any transaction; a step reads the data
	await ctx.db.app('crm.read').companies.list()
	return new Response(null)
})
