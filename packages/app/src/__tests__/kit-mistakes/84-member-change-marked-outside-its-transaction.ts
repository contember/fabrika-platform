import { app } from '../kit-fixture/src/app-kit'

export const offboard = app.cron('0 3 * * *', { actions: ['crm.read'], memberChanges: true })
	.handle(async ({ ctx }) => {
		for (const change of await ctx.memberChanges.pending({ limit: 50 })) {
			// mistake: a change is marked handled in the transaction that handled it, by tx.memberChanges.done
			await ctx.memberChanges.done(change)
		}
	})
