import { app } from '../kit-fixture/src/app-kit'
import { authorize } from '../kit-fixture/src/relay'

export const relay = app.relay('/upstream', { methods: ['GET'], actions: ['crm.read'], steps: { authorize } }).handle(async ({ request, ctx }) => {
	// mistake: a step takes its input schema's object, never the raw header
	await ctx.run.authorize(request.headers.get('authorization') ?? '')
	return new Response(null)
})
