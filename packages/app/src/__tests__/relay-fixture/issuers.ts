// A relay (ADR-0100 "Issuers") that accepts a CI provider's identity token: its handler verifies the caller's bearer
// with `ctx.verify.<issuer>` and answers the verdict. Over the relay fixture's vocabulary, tables and migrations.

import { z } from 'zod/v4'
import { app } from './app'

export const CI_ISSUER = 'https://token.ci.example'
export const CI_JWKS = 'https://token.ci.example/.well-known/jwks'
export const EDGE_ISSUER = 'https://edge.example/oidc'
export const EDGE_JWKS = 'https://keys.edge.example/jwks.json'
export const AUDIENCE = 'https://deploys.example'

// Answers whether a step's ctx holds `verify`, which only the relay's handler gets.
const probe = app.step({ input: z.strictObject({}), output: z.strictObject({ verify: z.boolean() }) }).handle(({ ctx }) => ({
	verify: 'verify' in ctx,
}))

export const deploys = app.relay('/deploys', {
	methods: ['POST'],
	actions: ['gate.write'],
	steps: { probe },
	issuers: {
		ci: { issuer: CI_ISSUER, jwks: CI_JWKS },
		edge: { issuer: EDGE_ISSUER, jwks: EDGE_JWKS, algorithms: ['ES256'], maxAgeMs: 60_000, keysUnavailable: 'refuse' },
	},
}).handle(async ({ request, ctx }) => {
	const url = new URL(request.url)
	if (url.pathname === '/deploys/probe') {
		return Response.json(await ctx.run.probe({}))
	}
	const token = (request.headers.get('authorization') ?? '').replace(/^Bearer /, '')
	const audience = url.searchParams.get('audience') ?? AUDIENCE
	const verdict = url.pathname === '/deploys/edge'
		? await ctx.verify.edge(token, { audience })
		: await ctx.verify.ci(token, { audience })
	return Response.json(verdict)
})

export const issuersContract = app.contract((c) => ({ deploys, health: c.health('/healthz') }))
