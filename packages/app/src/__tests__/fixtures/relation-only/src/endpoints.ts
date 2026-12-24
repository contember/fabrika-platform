// Every access form a relation reaches: `over`, `in`, `on` and `capabilities`, and an insert under `on`.

import { app } from './app-kit'
import { ById, Created, Draft, Held, Ids } from './schemas'

export const mail = app.group({ callers: ['human', 'machine'] }, (r) => ({
	boxes: r.query({ output: Ids, access: { action: 'mail.read', over: 'mailbox' } })
		.handle(async ({ ctx }) => ({ ids: (await ctx.db.within.mailboxes.list()).items.map((row) => row.id).sort() })),
	inProject: r.query({ input: ById, output: Ids, access: { action: 'mail.read', in: 'project', from: 'id' } })
		.handle(async ({ ctx }) => ({ ids: (await ctx.db.target.mailboxes.list()).items.map((row) => row.id).sort() })),
	messages: r.query({ input: ById, output: Ids, access: { action: 'mail.read', on: 'mailbox', from: 'id' } })
		.handle(async ({ ctx }) => ({ ids: (await ctx.db.target.messages.list()).items.map((row) => row.subject).sort() })),
	draft: r.mutation({ input: Draft, output: Created, access: { action: 'mail.write', on: 'mailbox', from: 'id' } })
		.handle(async ({ input, ctx }) => ({ id: (await ctx.db.target.messages.insert({ subject: input.subject })).id })),
	dashboard: r.query({
		output: Ids,
		access: { capabilities: { mine: { action: 'mail.read', over: 'mailbox' }, work: { action: 'work.read', over: 'project' } } },
	})
		.handle(async ({ ctx }) => ({ ids: (await ctx.db.over(ctx.capabilities.mine).mailboxes.list()).items.map((row) => row.id).sort() })),
	held: r.query({ output: Held, access: { member: true } })
		.handle(({ ctx }) => ({
			held: [
				...(ctx.holds('work.read') ? ['work.read'] : []),
				...(ctx.holds('mail.read') ? ['mail.read'] : []),
				...(ctx.holds('mail.write') ? ['mail.write'] : []),
			],
		})),
}))
