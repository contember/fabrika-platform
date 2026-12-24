// The three ways a sign-out starts: a person ends their own sessions, a manager another person's, and a handler that
// fails after it asked.

import { app } from './app-kit'
import { Nothing, Person, Started, Whoami } from './schemas'

export const account = app.group({ callers: ['human'] }, (r) => ({
	whoami: r.query({ output: Whoami, access: { member: true } }).handle(({ ctx }) => ({ id: ctx.principal.id })),
	signOutEverywhere: r.mutation({ session: 'live', signsOut: 'self', output: Started, access: { action: 'account.use', app: true } })
		.handle(async ({ ctx }) => {
			const started = await ctx.signOuts.start()
			await ctx.db.app.departures.insert({
				request_id: started.requestId,
				person_id: ctx.principal.id,
				state: started.state,
				confirmed_at: started.state === 'confirmed' ? started.confirmedAt : null,
			})
			return { requestId: started.requestId, confirmedAt: started.state === 'confirmed' ? started.confirmedAt : null }
		}),
	fail: r.mutation({ session: 'live', signsOut: 'self', output: Nothing, access: { action: 'account.use', app: true } })
		.handle(async ({ ctx }) => {
			await ctx.signOuts.start()
			throw new Error('the handler fails after it asked')
		}),
}))

/** What an agent a person let in may ask, for as long as they are signed in. */
export const assistant = app.group({ callers: ['agent'] }, (r) => ({
	whoami: r.query({ output: Whoami, access: { action: 'people.read', app: true } }).handle(({ ctx }) => ({ id: ctx.principal.id })),
}))

export const people = app.group({ callers: ['human'] }, (r) => ({
	signOut: r.mutation({
		session: 'live',
		signsOut: 'members',
		input: Person,
		output: Started,
		access: { action: 'people.manage', app: true },
	}).handle(async ({ input, ctx }) => {
		const started = await ctx.signOuts.start({ principalId: input.personId })
		await ctx.db.app.departures.insert({
			request_id: started.requestId,
			person_id: input.personId,
			state: started.state,
			confirmed_at: started.state === 'confirmed' ? started.confirmedAt : null,
		})
		return { requestId: started.requestId, confirmedAt: started.state === 'confirmed' ? started.confirmedAt : null }
	}),
}))
