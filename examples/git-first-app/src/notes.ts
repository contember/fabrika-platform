import { randomUUIDv7, type SQL } from 'bun'

export interface NoteInput {
	title: string
	body: string
}

export interface Note extends NoteInput {
	id: string
	owner_id: string
}

export function parseNoteInput(value: unknown): NoteInput | null {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
	if (Object.keys(value).some(key => key !== 'title' && key !== 'body')) return null
	if (!('title' in value) || typeof value.title !== 'string' || !('body' in value) || typeof value.body !== 'string') return null
	const title = value.title.trim()
	if (!title || title.length > 200 || value.body.length > 10_000) return null
	return { title, body: value.body }
}

function parseNotes(rows: unknown): Note[] {
	if (!Array.isArray(rows)) throw new Error('Invalid notes result')
	return rows.map((row: unknown): Note => {
		if (
			typeof row !== 'object' || row === null || !('id' in row) || typeof row.id !== 'string'
			|| !('owner_id' in row) || typeof row.owner_id !== 'string'
			|| !('title' in row) || typeof row.title !== 'string' || !('body' in row) || typeof row.body !== 'string'
		) {
			throw new Error('Invalid note row')
		}
		return { id: row.id, owner_id: row.owner_id, title: row.title, body: row.body }
	})
}

export class Notes {
	constructor(private readonly sql: SQL) {}

	async list(owner: string): Promise<Note[]> {
		return parseNotes(await this.sql`SELECT id, owner_id, title, body FROM notes WHERE owner_id = ${owner} ORDER BY id DESC LIMIT 100`)
	}

	async get(owner: string, id: string): Promise<Note | null> {
		const rows = parseNotes(await this.sql`SELECT id, owner_id, title, body FROM notes WHERE owner_id = ${owner} AND id = ${id}`)
		return rows[0] ?? null
	}

	async create(owner: string, input: NoteInput): Promise<Note> {
		const rows = parseNotes(
			await this.sql`
			INSERT INTO notes (id, owner_id, title, body) VALUES (${randomUUIDv7()}, ${owner}, ${input.title}, ${input.body})
			RETURNING id, owner_id, title, body
		`,
		)
		const note = rows[0]
		if (!note) throw new Error('Note insert returned no row')
		return note
	}

	async update(owner: string, id: string, input: NoteInput): Promise<Note | null> {
		const rows = parseNotes(
			await this.sql`
			UPDATE notes SET title = ${input.title}, body = ${input.body} WHERE owner_id = ${owner} AND id = ${id}
			RETURNING id, owner_id, title, body
		`,
		)
		return rows[0] ?? null
	}

	async remove(owner: string, id: string): Promise<boolean> {
		const rows = parseNotes(await this.sql`DELETE FROM notes WHERE owner_id = ${owner} AND id = ${id} RETURNING id, owner_id, title, body`)
		return rows.length === 1
	}
}
