// JSON compared by value: two objects that differ only in key order, or in a key whose value is `undefined`, compare
// equal, as the API server's own comparison of a write with what it stores does.

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** `value` as JSON with every object's keys sorted and `undefined` entries left out. */
export function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
	if (isRecord(value)) {
		const entries = Object.entries(value).filter(([, entry]) => entry !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(',')}}`
	}
	return JSON.stringify(value) ?? 'null'
}
