// The synthetic rows, a function of their key alone, so an export is checked row by row without asking the object.
const mulberry = (seed: number) => () => {
	seed = (seed + 0x6d2b79f5) | 0
	let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
	return (t ^ (t >>> 14)) >>> 0
}
const pick = mulberry(4824)
const WORDS = Array.from(
	{ length: 1024 },
	() => Array.from({ length: 4 + (pick() % 6) }, () => String.fromCharCode(97 + (pick() % 26))).join('') + ' ',
)
export const text = (seed: number, length: number): string => {
	const next = mulberry(seed)
	let out = ''
	while (out.length < length) out += WORDS[next() & 1023]
	return out.slice(0, length)
}
export const FILL_BYTES = 20_000
export const EVENT_BYTES = 2_300
export const HOT_ROWS = 1000
export const KEPT = 5000
export const fold = (acc: number, seq: number, at: number, syncMs: number): number => (acc * 31 + seq + at + syncMs) % 1_000_000_007
export const MIGRATIONS = [{
	bundle: 'app',
	migrations: [{
		name: '0001_probe.sql',
		sql: `CREATE TABLE fill (id INTEGER PRIMARY KEY, payload TEXT NOT NULL) STRICT;
CREATE TABLE events (seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, sync_ms INTEGER NOT NULL, client INTEGER NOT NULL, payload TEXT NOT NULL) STRICT;
CREATE TABLE recent (seq INTEGER PRIMARY KEY, at INTEGER NOT NULL) STRICT;
CREATE TABLE hot (id INTEGER PRIMARY KEY, seq INTEGER NOT NULL, payload TEXT NOT NULL) STRICT;
CREATE TABLE big (id INTEGER PRIMARY KEY, payload TEXT NOT NULL) STRICT;
CREATE TABLE counter (id INTEGER PRIMARY KEY, n INTEGER NOT NULL, acc INTEGER NOT NULL, fills INTEGER NOT NULL, written INTEGER NOT NULL) STRICT;
`,
	}],
}]
