import type { FinishedSignOut } from '@fabrika/app/implement'
import { app } from './app-kit'

/** What the jobs saw, for a test to read: the job's answers of one run, and an id a test makes it ask for. */
export const followed: { answers: FinishedSignOut[]; ask: string | null; inTransaction: string | null; offered: boolean | null } = {
	answers: [],
	ask: null,
	inTransaction: null,
	offered: null,
}

/** Asks IAM again for every request it did not answer, and records what became of it. */
export const follow = app.cron('* * * * *', { actions: ['people.read', 'people.follow'], signsOut: 'finish' }).handle(async ({ ctx }) => {
	followed.answers = followed.ask === null ? [] : [await ctx.signOuts.finish(followed.ask)]
	const { inTransaction } = followed
	if (inTransaction !== null) followed.answers.push(await ctx.transaction(() => ctx.signOuts.finish(inTransaction)))
	const { items } = await ctx.db.app('people.read').departures.list({ where: [['state', '=', 'pending']], orderBy: [['id', 'asc']] })
	for (const departure of items) {
		const answer = await ctx.signOuts.finish(departure.request_id)
		followed.answers.push(answer)
		if (answer.state === 'pending') continue
		await ctx.transaction(async (tx) => {
			await tx.db.app('people.follow').departures.update(departure.id, {
				state: answer.state,
				confirmed_at: answer.state === 'confirmed' ? answer.confirmedAt : null,
			})
		})
	}
})

/** Declares no sign-out, so its context has none. */
export const idle = app.cron('0 3 * * *', { actions: ['people.read'] }).handle(({ ctx }) => {
	followed.offered = 'signOuts' in ctx
})
