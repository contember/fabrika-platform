import { app } from './app-kit'

export const seen: { boxes: string[] } = { boxes: [] }

/** Reads across every mailbox: it runs without a person, so a job alone holds the action by itself. */
export const sync = app.cron('*/5 * * * *', { actions: ['mail.read'] }).handle(async ({ ctx }) => {
	seen.boxes = (await ctx.db.over(ctx.within('mail.read', 'mailbox')).mailboxes.list()).items.map((row) => row.id).sort()
})
