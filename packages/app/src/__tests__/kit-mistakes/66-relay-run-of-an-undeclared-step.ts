import { app } from '../kit-fixture/src/app-kit'
import { authorize } from '../kit-fixture/src/relay'

export const relay = app.relay('/upstream', { methods: ['GET'], actions: ['crm.read'], steps: { authorize } }).handle(async ({ ctx }) => {
	// mistake: the handler runs only the steps its relay declares in steps
	await ctx.run.record({ path: '/', status: 200 })
	return new Response(null)
})
