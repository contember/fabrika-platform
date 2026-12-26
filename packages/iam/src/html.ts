/** Escape a value for HTML text and a quoted attribute. Every value a page or an e-mail inserts passes through it. */
export function escapeHtml(value: string): string {
	return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;')
}

/** A Unix time as `YYYY-MM-DD HH:MM UTC`: one form in every language, and no clock of the reader's to guess. */
export function utc(seconds: number): string {
	return `${new Date(seconds * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`
}
