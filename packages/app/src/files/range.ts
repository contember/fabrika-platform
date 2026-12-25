// A `Range` request (RFC 9110 §14) for a stored file of a `ranges: true` kind: which bytes the answer holds. One `bytes`
// range is served; anything else a client may send is answered with the whole file, which a server may always do.

import type { ObjectRange } from '@fabrika/platform'

/** What a request asks of a file: all of it, a run of its bytes, or bytes it does not have (416). */
export type AskedBytes =
	| { readonly kind: 'whole' }
	| { readonly kind: 'range'; readonly range: ObjectRange }
	| { readonly kind: 'unsatisfiable' }

const WHOLE: AskedBytes = { kind: 'whole' }
const UNSATISFIABLE: AskedBytes = { kind: 'unsatisfiable' }

/** A file's strong entity tag: the SHA-256 of its bytes. `null` for a migrated file that recorded none. */
export function entityTag(sha256: string | null): string | null {
	return sha256 === null ? null : `"${sha256}"`
}

/**
 * The bytes `headers` ask of a file of `size` bytes. An `If-Range` that is not the file's own entity tag asks for all of
 * it: the client holds a part of other bytes. A date never matches, since no answer carries one.
 */
export function askedBytes(headers: Headers, size: number, tag: string | null): AskedBytes {
	const header = headers.get('Range')
	const condition = headers.get('If-Range')
	// An empty file has no byte to answer in part, and its whole is what any range of it holds.
	if (header === null || size === 0 || (condition !== null && condition !== tag)) {
		return WHOLE
	}
	const [, set] = /^bytes=(.*)$/i.exec(header) ?? []
	const specs = (set ?? '').split(',').map((spec) => spec.trim()).filter((spec) => spec !== '')
	const [spec = ''] = specs
	const [, first, last] = /^(\d*)-(\d*)$/.exec(spec) ?? []
	if (specs.length !== 1 || first === undefined || last === undefined || (first === '' && last === '')) {
		return WHOLE
	}
	if (first === '') {
		const length = Math.min(Number(last), size)
		return length === 0 ? UNSATISFIABLE : { kind: 'range', range: { offset: size - length, length } }
	}
	const offset = Number(first)
	const end = last === '' ? size - 1 : Number(last)
	if (end < offset) {
		return last === '' ? UNSATISFIABLE : WHOLE
	}
	return offset >= size ? UNSATISFIABLE : { kind: 'range', range: { offset, length: Math.min(end, size - 1) - offset + 1 } }
}
