import { NotFoundError } from '@fabrika/app'
import { file } from '@fabrika/app/contract'
import { z } from 'zod/v4'
import { app } from '../app-kit'

const Item = z.strictObject({ id: z.string().min(1) })
const Info = z.strictObject({ name: z.nullable(z.string()), type: z.string(), size: z.int(), opaque: z.optional(z.literal(true)) })

/** The file of a column that may be empty, or the 404 a missing row answers. */
function held<F>(value: F | null): F {
	if (value === null) {
		throw new NotFoundError('Not found')
	}
	return value
}

export const media = app.group({ callers: ['human'] }, (r) => ({
	add: r.mutation({
		input: z.strictObject({
			workspaceId: z.string().min(1),
			recording: z.optional(file('recordings')),
			original: z.optional(file('originals')),
			clip: z.optional(file('clips')),
		}),
		output: z.strictObject({ id: z.string() }),
		access: { action: 'media.write', in: 'workspace', from: 'workspaceId' },
	}).handle(async ({ input, ctx }) => {
		const { id } = await ctx.db.target.media.insert({
			recording: input.recording ?? null,
			original: input.original ?? null,
			clip: input.clip ?? null,
		})
		return { id }
	}),
	recording: r.query({ input: Item, output: file('recordings'), access: { action: 'media.read', on: 'item', from: 'id' } })
		.handle(async ({ ctx }) => held((await ctx.db.target.get()).recording)),
	original: r.query({ input: Item, output: file('originals'), access: { action: 'media.read', on: 'item', from: 'id' } })
		.handle(async ({ ctx }) => held((await ctx.db.target.get()).original)),
	clip: r.query({ input: Item, output: file('clips'), access: { action: 'media.read', on: 'item', from: 'id' } })
		.handle(async ({ ctx }) => held((await ctx.db.target.get()).clip)),
	// A mutation that answers a file, as a download that writes an audit row does: a POST, which has no ranges.
	take: r.mutation({ input: Item, output: file('recordings'), access: { action: 'media.read', on: 'item', from: 'id' } })
		.handle(async ({ ctx }) => held((await ctx.db.target.get()).recording)),
	detach: r.mutation({ input: Item, output: z.strictObject({}), access: { action: 'media.write', on: 'item', from: 'id' } })
		.handle(async ({ ctx }) => {
			const { version } = await ctx.db.target.getForUpdate()
			await ctx.db.target.update({ recording: null }, { expectVersion: version })
			return {}
		}),
	info: r.query({
		input: Item,
		output: z.strictObject({ recording: z.nullable(Info), original: z.nullable(Info) }),
		access: { action: 'media.read', on: 'item', from: 'id' },
	}).handle(async ({ ctx }) => {
		const row = await ctx.db.target.get()
		return { recording: row.recording, original: row.original }
	}),
}))
