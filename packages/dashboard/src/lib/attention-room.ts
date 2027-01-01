// How many rows "Needs attention" had last time: the room its next opening keeps free while the list is being read, so
// the applications under it do not move once it arrives.

const STORAGE_KEY = 'fabrika:overview-attention-rows'

/** Rows the list shows before it offers the rest. */
export const ATTENTION_ROWS = 8
/** Room for a quiet installation's next few items. */
const LEAST_ROWS = 3

export function attentionRoom(): number {
	try {
		const stored = Number(localStorage.getItem(STORAGE_KEY) ?? LEAST_ROWS)
		return Number.isInteger(stored) ? Math.min(ATTENTION_ROWS, Math.max(LEAST_ROWS, stored)) : LEAST_ROWS
	} catch {
		// Storage may be refused; the room is a guess anyway.
		return LEAST_ROWS
	}
}

export function rememberAttentionRows(rows: number): void {
	try {
		localStorage.setItem(STORAGE_KEY, String(rows))
	} catch {
		// As above.
	}
}
