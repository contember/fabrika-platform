import { z } from 'zod/v4'
import { app } from '../app-wide-fixture/src/app-kit'

const Ids = z.strictObject({ ids: z.array(z.string()) })
const Id = z.strictObject({ id: z.string() })

export const admin = app.group({ callers: ['human'] }, (r) => ({
	positions: r.query({ output: Ids, access: { action: 'positions.manage', app: true }, sql: 'read' })
		.handle(async ({ ctx }) => ({
			ids: (await ctx.sql(Id)`select p.id from positions p where ${
				// mistake: positions.manage writes positions and does not read them, so no fragment reads the table with it
				ctx.sql.scope(ctx.app, 'positions', { alias: 'p' })}`).map((row) => row.id),
		})),
}))
