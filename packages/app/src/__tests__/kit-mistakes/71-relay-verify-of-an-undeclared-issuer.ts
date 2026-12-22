import { app } from '../kit-fixture/src/app-kit'
import { authorize } from '../kit-fixture/src/relay'

export const relay = app.relay('/upstream', {
	methods: ['GET'],
	actions: ['crm.read'],
	steps: { authorize },
	issuers: { ci: { issuer: 'https://token.ci.example', jwks: 'https://token.ci.example/.well-known/jwks' } },
}).handle(async ({ request, ctx }) => {
	// mistake: ctx.verify holds only the issuers the relay declares
	await ctx.verify.edge(request.headers.get('authorization') ?? '', { audience: 'https://upstream.example' })
	return new Response(null)
})
