import { file } from '@fabrika/app/contract'
import { z } from 'zod/v4'

export const Me = z.strictObject({ id: z.string(), label: z.string() })
export const Readable = z.strictObject({ all: z.boolean(), values: z.array(z.string()) })
/** The values of a dimension, as the console offers them (ADR-0085 §4). */
export const DimensionValues = z.strictObject({ values: z.array(z.strictObject({ value: z.string(), label: z.string().optional() })).max(500) })

export const NewNote = z.strictObject({
	projectId: z.string().min(1),
	title: z.string().min(1).max(200),
	attachment: z.optional(file('attachments')),
})
/** `after` is the `next` of the page before. */
export const NotesPage = z.strictObject({ projectId: z.string().min(1), after: z.string().min(1).optional() })
export const OneNote = z.strictObject({ id: z.string().min(1) })
export const NoteTitle = z.strictObject({ id: z.string().min(1), title: z.string().min(1).max(200), expectVersion: z.int().positive() })
export const Renamed = z.strictObject({ id: z.uuid(), title: z.string(), version: z.int() })
export const Created = z.strictObject({ id: z.uuid() })

const FileInfo = z.strictObject({
	id: z.uuid(),
	name: z.nullable(z.string()),
	type: z.string(),
	size: z.int(),
	status: z.enum(['pending', 'quarantined', 'live', 'rejected']),
})
const Note = z.strictObject({
	id: z.uuid(),
	title: z.string(),
	version: z.int(),
	reviewedAt: z.nullable(z.string()),
	attachment: z.nullable(FileInfo),
})
export const NoteList = z.strictObject({ items: z.array(Note), next: z.nullable(z.string()) })
