import { app } from '../kit-fixture/src/app-kit'
import { authorize } from '../kit-fixture/src/relay'

export const relay = app.relay('/upstream', {
	methods: ['GET'],
	actions: ['crm.read'],
	steps: { authorize },
	issuers: { ci: { issuer: 'https://token.ci.example', jwks: 'https://token.ci.example/.well-known/jwks' } },
}).handle(async ({ request, ctx }) => {
	// mistake: a token is checked against the one audience the relay expects, named at the call
	await ctx.verify.ci(request.headers.get('authorization') ?? '', {})
	return new Response(null)
})
