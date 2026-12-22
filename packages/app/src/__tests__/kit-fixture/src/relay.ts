// A relay in front of another HTTP API (ADR-0100): a step checks the caller's bearer against the application's data,
// another records what it forwarded, and the handler forwards the request upstream with a key the client never holds.
// Not mounted by `fabrika.contract.ts`, so the readers of that contract see none; `contract-relay.test.ts` mounts it.

import { z } from 'zod/v4'
import { app } from './app-kit'

export const Bearer = z.strictObject({ token: z.string(), method: z.string(), path: z.string() })
export const Grant = z.strictObject({ allowed: z.boolean(), key: z.nullable(z.string()) })
export const Forwarded = z.strictObject({ path: z.string(), status: z.int() })
export const Recorded = z.strictObject({ ok: z.boolean() })

export const authorize = app.step({ input: Bearer, output: Grant }).handle(({ input, ctx }) => {
	ctx.app('crm.read')
	return { allowed: input.token !== '' && input.method !== 'DELETE', key: input.token === '' ? null : 'upstream-key' }
})

export const record = app.step({ input: Forwarded, output: Recorded, limits: { timeoutMs: 20_000 } }).handle(({ ctx }) => {
	ctx.app('crm.write')
	return { ok: true }
})

export const upstream = app.relay('/upstream', {
	methods: ['PUT', 'GET', 'DELETE'],
	actions: ['crm.read', 'crm.write'],
	steps: { authorize, record },
	limits: { maxBytes: 67_108_864, timeoutMs: 120_000 },
	egress: ['https://api.example.com'],
}).handle(async ({ request, ctx }) => {
	const url = new URL(request.url)
	const grant = await ctx.run.authorize({ token: request.headers.get('authorization') ?? '', method: request.method, path: url.pathname })
	if (!grant.allowed || grant.key === null) {
		return new Response(null, { status: 403 })
	}
	const answer = await fetch(`https://api.example.com/${url.pathname.slice(1)}${url.search}`, {
		method: request.method,
		headers: { authorization: `Bearer ${grant.key}` },
		body: request.body,
		redirect: 'manual',
		signal: ctx.signal,
	})
	await ctx.run.record({ path: url.pathname, status: answer.status })
	return answer
})

// A relay that accepts identity tokens of an external OIDC issuer: it checks one with ctx.verify before any step runs.
export const gate = app.relay('/gate', {
	methods: ['POST'],
	actions: ['crm.read'],
	steps: { authorize },
	issuers: { ci: { issuer: 'https://token.ci.example', jwks: 'https://token.ci.example/.well-known/jwks' } },
}).handle(async ({ request, ctx }) => {
	const verdict = await ctx.verify.ci(request.headers.get('authorization')?.replace(/^Bearer /, '') ?? '', { audience: 'https://gate.example' })
	if (!verdict.ok) {
		return new Response(verdict.reason, { status: verdict.reason === 'unavailable' ? 503 : 401 })
	}
	const subject = verdict.claims['sub']
	const grant = await ctx.run.authorize({ token: typeof subject === 'string' ? subject : '', method: request.method, path: '/gate' })
	return new Response(null, { status: grant.allowed ? 204 : 403 })
})
