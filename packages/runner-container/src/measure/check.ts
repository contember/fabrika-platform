// check.ts <dir with main.sqlite> <taken.json>: every row of an unpacked export against the function that made it,
// and that it ends exactly at the bookmark: nothing missing before it, nothing after it.
import { Database } from 'bun:sqlite'
import { EVENT_BYTES, FILL_BYTES, fold, HOT_ROWS, KEPT, text } from './rows'
const [dir] = process.argv.slice(2)
const taken: any = {}
const problems: string[] = []
const bad = (what: string) => {
	if (problems.length < 20) problems.push(what)
}
const db = new Database(`${dir}/main.sqlite`)
const one = (q: string) => db.query<any, []>(q).get()
const integrity = db.query<any, []>('PRAGMA integrity_check').all().map(r => r.integrity_check).join('; ')
const foreign = db.query('PRAGMA foreign_key_check').all().length
const counter = one('SELECT * FROM counter')
const { before, after } = taken
if (before) {
	if (counter.n < before.n) bad(`missing: counter ${counter.n} below ${before.n}`)
	if (counter.n > after.n) bad(`extra: counter ${counter.n} above ${after.n}`)
	if (counter.n === before.n && counter.acc !== before.acc) bad('checksum differs from the object')
	if (counter.fills !== before.fills) bad('fills differ')
}
let fills = 0
for (const row of db.query<any, []>('SELECT id, payload FROM fill ORDER BY id').iterate()) {
	fills++
	if (row.id !== fills || row.payload !== text(fills, FILL_BYTES)) bad(`fill ${row.id}`)
}
if (fills !== counter.fills) bad(`fill rows ${fills}, counter ${counter.fills}`)
let n = 0, acc = 0
const ats = new Map<number, number>()
for (const row of db.query<any, []>('SELECT * FROM events ORDER BY seq').iterate()) {
	n++
	if (row.seq !== n || row.payload !== text(-n, EVENT_BYTES)) bad(`event ${row.seq}`)
	acc = fold(acc, row.seq, row.at, row.sync_ms)
	ats.set(row.seq, row.at)
}
if (n !== counter.n || acc !== counter.acc) bad(`events ${n}/${acc}, counter ${counter.n}/${counter.acc}`)
const recent = db.query<any, []>('SELECT * FROM recent ORDER BY seq').all()
if (recent.length !== Math.min(n, KEPT)) bad(`recent ${recent.length}`)
recent.forEach((r, i) => {
	if (r.seq !== n - recent.length + i + 1 || r.at !== ats.get(r.seq)) bad(`recent ${r.seq}`)
})
const hot = db.query<any, []>('SELECT * FROM hot').all()
if (hot.length !== Math.min(n, HOT_ROWS)) bad(`hot ${hot.length}`)
for (const h of hot) {
	const newest = n - ((n - h.id) % HOT_ROWS + HOT_ROWS) % HOT_ROWS
	if (h.seq !== newest || h.payload !== text(h.seq, 500)) bad(`hot ${h.id}`)
}
console.log(
	JSON.stringify({
		ok: problems.length === 0 && integrity === 'ok' && foreign === 0,
		integrity,
		foreign,
		counter,
		before: before?.n,
		after: after?.n,
		fills,
		events: n,
		recent: recent.length,
		hot: hot.length,
		big: one('SELECT count(*) c FROM big').c,
		problems,
	}),
)
