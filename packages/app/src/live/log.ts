// The changes a hub remembers for a page that comes back (ADR-0105): at most `LIVE_LIMITS.changes` of them, with at most
// `LIVE_LIMITS.changedTopics` and one change more, for at most `LIVE_LIMITS.changesMs`. That bounds what one frame may make
// it read. A change is topics only. A page never sees its cursor as it is (`LiveKeys.hide`).

import { LIVE_LIMITS } from './protocol'

export interface LoggedChange {
	readonly cursor: string
	/** When the hub heard of it. */
	readonly at: number
	/** `LiveChange.at`: when whoever told it knew whom it is for. */
	readonly knownAt: number
	readonly topics: readonly string[]
}

export interface ChangeLog {
	/** Names this memory. Another one means that changes may have been missed. */
	readonly epoch: string
	/** The newest cursor; a new log has one before any change. */
	head(): string
	/** Remembers a change unless all its `ids` are known already, a change told twice; `null` then. */
	append(ids: readonly string[], topics: readonly string[], knownAt: number, at: number): LoggedChange | null
	/** What came after `cursor`, oldest first; `null` when the log no longer reaches back to it. */
	after(cursor: string, now: number): readonly LoggedChange[] | null
	/** Everything later than this is remembered. */
	reach(now: number): number
	/** When this memory began. It says nothing of how much there was to remember since, as `reach` does. */
	readonly startedAt: number
	/** What came at or after `at`, oldest first; later than `reach`, that is all of it. */
	since(at: number): readonly LoggedChange[]
	/**
	 * Remembers that the application ended all connections of `principal`, or everybody's for `null`, at `at`, for as long as
	 * what was decided or read before may still be presented.
	 */
	end(principal: string | null, at: number, now: number): void
	/** When that was last, of just these; `null` for never, or too long ago to matter. */
	endedAt(principal: string | null): number | null
}

/** 16 random bytes, base64url: a cursor, a connection's id, an epoch. */
export function randomId(): string {
	return Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('base64url')
}

/** The log of a hub that lives as long as its process. */
export class MemoryChangeLog implements ChangeLog {
	readonly epoch = randomId()
	readonly #changes: (LoggedChange & { readonly ids: readonly string[] })[] = []
	/** The last change told by each id: forgotten with it, and no sooner. */
	readonly #ids = new Map<string, LoggedChange>()
	readonly #ends = new Map<string | null, number>()
	/** How many topics the changes hold together. */
	#topics = 0
	/** The change before the oldest one kept: a page that saw it missed nothing. */
	#before: { readonly cursor: string; readonly at: number }

	constructor(readonly startedAt: number) {
		this.#before = { cursor: randomId(), at: startedAt }
	}

	head(): string {
		return this.#changes.at(-1)?.cursor ?? this.#before.cursor
	}

	append(ids: readonly string[], topics: readonly string[], knownAt: number, at: number): LoggedChange | null {
		if (ids.length > 0 && ids.every((id) => this.#ids.has(id))) return null
		const change = { cursor: randomId(), at, knownAt, topics, ids }
		this.#changes.push(change)
		this.#topics += topics.length
		for (const id of ids) this.#ids.set(id, change)
		this.#forget(at)
		return change
	}

	after(cursor: string, now: number): readonly LoggedChange[] | null {
		this.#forget(now)
		if (cursor === this.#before.cursor) return this.#changes
		const index = this.#changes.findIndex((change) => change.cursor === cursor)
		return index === -1 ? null : this.#changes.slice(index + 1)
	}

	reach(now: number): number {
		this.#forget(now)
		return this.#before.at
	}

	since(at: number): readonly LoggedChange[] {
		const first = this.#changes.findIndex((change) => change.at >= at)
		return first === -1 ? [] : this.#changes.slice(first)
	}

	end(principal: string | null, at: number, now: number): void {
		for (const [person, ended] of this.#ends) if (ended < now - LIVE_LIMITS.changesMs) this.#ends.delete(person)
		this.#ends.set(principal, Math.max(at, this.#ends.get(principal) ?? at))
	}

	endedAt(principal: string | null): number | null {
		return this.#ends.get(principal) ?? null
	}

	#forget(now: number): void {
		let drop = 0
		for (const { at, topics } of this.#changes) {
			const newer = this.#topics - topics.length
			if (this.#changes.length - drop <= LIVE_LIMITS.changes && at >= now - LIVE_LIMITS.changesMs && newer < LIVE_LIMITS.changedTopics) break
			this.#topics = newer
			drop++
		}
		for (const dropped of this.#changes.splice(0, drop)) {
			for (const id of dropped.ids) if (this.#ids.get(id) === dropped) this.#ids.delete(id)
			this.#before = { cursor: dropped.cursor, at: dropped.at }
		}
	}
}

/** One statement of a Durable Object's `ctx.storage.sql`, or of any SQLite that answers rows by column name. */
export type RunSql = (sql: string, ...binds: (string | number)[]) => readonly Readonly<Record<string, unknown>>[]

/** Nobody's id, for the end of everybody's connections. */
const EVERYBODY = ''

/** The log of a hub that sleeps between two changes: a Durable Object's own SQLite, which outlives its code and memory. */
export class SqlChangeLog implements ChangeLog {
	readonly epoch: string
	readonly startedAt: number
	readonly #run: RunSql

	constructor(run: RunSql, at: number) {
		this.#run = run
		run(
			`CREATE TABLE IF NOT EXISTS live_log (only INTEGER PRIMARY KEY CHECK (only = 1), epoch TEXT NOT NULL, cursor TEXT NOT NULL, at INTEGER NOT NULL, started_at INTEGER NOT NULL)`,
		)
		// The table of a release before that column.
		if (run(`SELECT name FROM pragma_table_info('live_log') WHERE name = 'started_at'`).length === 0) {
			run('ALTER TABLE live_log ADD COLUMN started_at INTEGER NOT NULL DEFAULT 0')
			run('UPDATE live_log SET started_at = at')
		}
		// `total` counts the topics up to this change, so the bound on them costs no more reads than the one on the changes.
		run(
			`CREATE TABLE IF NOT EXISTS live_changes (seq INTEGER PRIMARY KEY AUTOINCREMENT, cursor TEXT NOT NULL UNIQUE, at INTEGER NOT NULL, topics TEXT NOT NULL, total INTEGER NOT NULL, known_at INTEGER NOT NULL)`,
		)
		// The table of a release before that column.
		if (run(`SELECT name FROM pragma_table_info('live_changes') WHERE name = 'known_at'`).length === 0) {
			run('ALTER TABLE live_changes ADD COLUMN known_at INTEGER NOT NULL DEFAULT 0')
			run('UPDATE live_changes SET known_at = at')
		}
		run(`CREATE TABLE IF NOT EXISTS live_change_ids (id TEXT PRIMARY KEY, seq INTEGER NOT NULL) WITHOUT ROWID`)
		run(`CREATE INDEX IF NOT EXISTS live_change_ids_seq ON live_change_ids (seq)`)
		run(`CREATE TABLE IF NOT EXISTS live_ends (principal TEXT PRIMARY KEY, at INTEGER NOT NULL) WITHOUT ROWID`)
		run(`INSERT INTO live_log (only, epoch, cursor, at, started_at) VALUES (1, ?, ?, ?, ?) ON CONFLICT DO NOTHING`, randomId(), randomId(), at, at)
		const log = this.#log()
		this.epoch = text(log['epoch'])
		this.startedAt = integer(log['started_at'])
	}

	head(): string {
		const newest = this.#run('SELECT cursor FROM live_changes ORDER BY seq DESC LIMIT 1')[0]
		return text((newest ?? this.#log())['cursor'])
	}

	append(ids: readonly string[], topics: readonly string[], knownAt: number, at: number): LoggedChange | null {
		// Every id is looked up: a change told again may arrive together with a new one.
		if (ids.length > 0 && ids.every((id) => this.#run('SELECT seq FROM live_change_ids WHERE id = ?', id).length > 0)) return null
		const change = { cursor: randomId(), at, knownAt, topics }
		const seq = integer(
			this.#run(
				`INSERT INTO live_changes (cursor, at, known_at, topics, total)
				VALUES (?, ?, ?, ?, ? + coalesce((SELECT total FROM live_changes ORDER BY seq DESC LIMIT 1), 0)) RETURNING seq`,
				change.cursor,
				at,
				knownAt,
				topics.join(' '),
				topics.length,
			)[0]?.['seq'],
		)
		// The last change told by an id: it is forgotten with that one, and no sooner.
		for (const id of ids) this.#run('INSERT INTO live_change_ids (id, seq) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET seq = excluded.seq', id, seq)
		this.#forget(at)
		return change
	}

	after(cursor: string, now: number): readonly LoggedChange[] | null {
		this.#forget(now)
		if (cursor === this.#log()['cursor']) return this.#read('SELECT cursor, at, known_at, topics FROM live_changes ORDER BY seq')
		const found = this.#run('SELECT seq FROM live_changes WHERE cursor = ?', cursor)[0]
		return found === undefined
			? null
			: this.#read('SELECT cursor, at, known_at, topics FROM live_changes WHERE seq > ? ORDER BY seq', integer(found['seq']))
	}

	reach(now: number): number {
		this.#forget(now)
		return integer(this.#log()['at'])
	}

	since(at: number): readonly LoggedChange[] {
		// From the newest change back, so it reads what it answers and one row more, not everything that is kept.
		const older = this.#run('SELECT seq FROM live_changes WHERE at < ? ORDER BY seq DESC LIMIT 1', at)[0]
		return this.#read(
			'SELECT cursor, at, known_at, topics FROM live_changes WHERE seq > ? ORDER BY seq',
			older === undefined ? 0 : integer(older['seq']),
		)
	}

	end(principal: string | null, at: number, now: number): void {
		this.#run('DELETE FROM live_ends WHERE at < ?', now - LIVE_LIMITS.changesMs)
		this.#run(
			'INSERT INTO live_ends (principal, at) VALUES (?, ?) ON CONFLICT (principal) DO UPDATE SET at = max(at, excluded.at)',
			principal ?? EVERYBODY,
			at,
		)
	}

	endedAt(principal: string | null): number | null {
		const ended = this.#run('SELECT at FROM live_ends WHERE principal = ?', principal ?? EVERYBODY)[0]
		return ended === undefined ? null : integer(ended['at'])
	}

	/** Looks from the oldest change on, so it reads what it drops and hardly a row more. */
	#forget(now: number): void {
		const newest = this.#run('SELECT seq, total FROM live_changes ORDER BY seq DESC LIMIT 1')[0]
		if (newest === undefined) return
		const end = integer(newest['seq'])
		const kept = this.#run(
			'SELECT seq FROM live_changes WHERE seq > ? AND at >= ? AND total > ? ORDER BY seq LIMIT 1',
			end - LIVE_LIMITS.changes,
			now - LIVE_LIMITS.changesMs,
			integer(newest['total']) - LIVE_LIMITS.changedTopics,
		)[0]
		const dropped = this.#run(
			'SELECT seq, cursor, at FROM live_changes WHERE seq < ? ORDER BY seq DESC LIMIT 1',
			kept === undefined ? end + 1 : integer(kept['seq']),
		)[0]
		if (dropped === undefined) return
		const last = integer(dropped['seq'])
		this.#run('UPDATE live_log SET cursor = ?, at = ?', text(dropped['cursor']), integer(dropped['at']))
		this.#run('DELETE FROM live_change_ids WHERE seq <= ?', last)
		this.#run('DELETE FROM live_changes WHERE seq <= ?', last)
	}

	#read(sql: string, ...binds: number[]): readonly LoggedChange[] {
		return this.#run(sql, ...binds).map((row) => {
			const topics = text(row['topics'])
			return { cursor: text(row['cursor']), at: integer(row['at']), knownAt: integer(row['known_at']), topics: topics === '' ? [] : topics.split(' ') }
		})
	}

	#log(): Readonly<Record<string, unknown>> {
		return this.#run('SELECT epoch, cursor, at, started_at FROM live_log')[0] ?? {}
	}
}

function text(value: unknown): string {
	if (typeof value !== 'string') throw new Error('the change log holds a malformed row')
	return value
}

function integer(value: unknown): number {
	if (typeof value !== 'number') throw new Error('the change log holds a malformed row')
	return value
}
