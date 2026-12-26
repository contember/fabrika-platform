// A one-time value shown only in the session that asked for it: the mutation keeps the session's id, the query compares.
import { NotFoundError } from '@fabrika/app'
import { z } from 'zod/v4'
import { app } from './app-kit'
import { reveals } from './reveals'

const Id = z.strictObject({ id: z.string() })

export const mail = app.group({ callers: ['human'] }, (r) => ({
	reveal: r.mutation({ session: 'live', input: Id, output: Id, access: { action: 'mail.send', app: true } }).handle(({ input, ctx }) => {
		reveals.set(input.id, { person: ctx.principal.id, session: ctx.session.id })
		return { id: input.id }
	}),
	revealed: r.query({ session: 'live', input: Id, output: Id, access: { member: true }, http: { method: 'GET' } }).handle(({ input, ctx }) => {
		if (reveals.get(input.id)?.session !== ctx.session.id) throw new NotFoundError('Not found')
		return { id: input.id }
	}),
	list: r.query({ output: z.strictObject({ sees: z.array(z.string()) }), access: { member: true } })
		// What a handler finds on its context without the declaration, which the types already refuse to read.
		.handle(({ ctx }) => ({ sees: Object.keys(ctx).filter((key) => key === 'session') })),
}))

export const scripts = app.group({ callers: ['human', 'machine'] }, (r) => ({
	count: r.query({ output: z.strictObject({ count: z.int() }), access: { action: 'mail.read', app: true } }).handle(() => ({ count: reveals.size })),
}))
