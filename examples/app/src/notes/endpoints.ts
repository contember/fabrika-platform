// The notes of a project: a write that may carry a file, a read of them back, a new title, the download of a note's
// file, and the job that stamps every note it has not reviewed yet. An agent reads and renames them as MCP tools.

import { NotFoundError } from '@fabrika/app'
import { file } from '@fabrika/app/contract'
import { app } from '../app-kit'
import { Created, NewNote, NoteList, NotesPage, NoteTitle, OneNote, Renamed } from '../schemas'

export const notes = app.group({ callers: ['human', 'machine', 'agent'] }, (r) => ({
	create: r.mutation({ input: NewNote, output: Created, access: { action: 'example.write', in: 'project', from: 'projectId' } })
		.handle(async ({ input, ctx }) => {
			const { id } = await ctx.db.target.notes.insert({ title: input.title, attachment: input.attachment ?? null })
			return { id }
		}),
	list: r.query({
		input: NotesPage,
		output: NoteList,
		access: { action: 'example.read', in: 'project', from: 'projectId' },
		mcp: {
			name: 'list_notes',
			description:
				'Lists the notes of one project, oldest first: id, title, version, when each was reviewed, and its file. When `next` is set there are more: call again with it as `after`.',
		},
	})
		.handle(async ({ input, ctx }) => {
			const page = await ctx.db.target.notes.list({ orderBy: [['created_at', 'asc']], after: input.after })
			return {
				items: page.items.map((note) => ({
					id: note.id,
					title: note.title,
					version: note.version,
					reviewedAt: note.reviewed_at,
					attachment: note.attachment,
				})),
				next: page.next,
			}
		}),
	rename: r.mutation({
		input: NoteTitle,
		output: Renamed,
		access: { action: 'example.write', on: 'note', from: 'id' },
		mcp: {
			name: 'rename_note',
			description: 'Gives a note another title. `expectVersion` is the version `list_notes` told: a note changed since is refused.',
		},
	})
		.handle(async ({ input, ctx }) => {
			const { id, version } = await ctx.db.target.update({ title: input.title }, { expectVersion: input.expectVersion })
			return { id, title: input.title, version }
		}),
	attachment: r.query({ input: OneNote, output: file('attachments'), access: { action: 'example.read', on: 'note', from: 'id' } })
		.handle(async ({ ctx }) => {
			const note = await ctx.db.target.get()
			if (note.attachment === null) {
				throw new NotFoundError('the note has no attachment')
			}
			return note.attachment
		}),
}))

export const review = app.cron('0 * * * *', { actions: ['example.read', 'example.write'] })
	.handle(async ({ ctx }) => {
		const all = ctx.db.over(ctx.within('example.read', 'project')).notes
		let after: string | undefined
		do {
			const page = await all.list({ limit: 100, after })
			for (const note of page.items.filter((listed) => listed.reviewed_at === null)) {
				const ref = await ctx.ref('example.write', 'note', note.id)
				await ctx.transaction(async (tx) => {
					const locked = await tx.db.on(ref).getForUpdate()
					if (locked.reviewed_at === null) {
						await tx.db.on(ref).update({ reviewed_at: new Date().toISOString() }, { expectVersion: locked.version })
					}
				})
			}
			after = page.next ?? undefined
		} while (after !== undefined)
	})
