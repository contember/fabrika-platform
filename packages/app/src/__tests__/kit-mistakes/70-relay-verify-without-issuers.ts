import { app } from '../kit-fixture/src/app-kit'
import { authorize } from '../kit-fixture/src/relay'

export const relay = app.relay('/upstream', { methods: ['GET'], actions: ['crm.read'], steps: { authorize } }).handle(async ({ request, ctx }) => {
	// mistake: a relay verifies a token only of an issuer it declares
	await ctx.verify.ci(request.headers.get('authorization') ?? '', { audience: 'https://upstream.example' })
	return new Response(null)
})
