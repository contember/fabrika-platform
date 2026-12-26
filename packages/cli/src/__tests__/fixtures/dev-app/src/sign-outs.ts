import { z } from 'zod/v4'
import { app } from './app-kit'

export const me = app.group({ callers: ['human'] }, (r) => ({
	signOut: r.mutation({
		session: 'live',
		signsOut: 'self',
		output: z.strictObject({ state: z.string(), session: z.string() }),
		access: { member: true },
	})
		.handle(async ({ ctx }) => ({ state: (await ctx.signOuts.start()).state, session: ctx.session.id })),
}))

/** Declared for the contract: the dev server's IAM answers at once, so nothing is left to finish. */
export const finish = app.cron('* * * * *', { actions: ['cards.read'], signsOut: 'finish' }).handle(() => {})
