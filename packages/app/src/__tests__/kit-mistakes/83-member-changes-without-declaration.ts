import { app } from '../kit-fixture/src/app-kit'

export const offboard = app.cron('0 3 * * *', { actions: ['crm.read'] })
	.handle(async ({ ctx }) => {
		// mistake: a job learns who lost access only when it declares memberChanges: true
		await ctx.memberChanges.pending()
	})
