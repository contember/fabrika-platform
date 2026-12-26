// A range read over HTTP, shared by the object stores: the header that asks for it, and the check that the answer is
// exactly the range asked for. A store that ignores the header, or cuts the range at the object's end, answers other
// bytes than the caller announces to its own client.

import { assertObjectRange, type ObjectRange } from '@fabrika/platform'

export function rangeHeader(range: ObjectRange): string {
	assertObjectRange(range)
	return `bytes=${range.offset}-${range.offset + range.length - 1}`
}

const CONTENT_RANGE = /^bytes (\d{1,15})-(\d{1,15})\/(\d{1,15})$/

/** The whole object's size, from the `Content-Range` of an answer that is exactly `range`; `null` for any other answer. */
export function rangedObjectSize({ offset, length }: ObjectRange, contentRange: string | null): number | null {
	const [, first, last, size] = CONTENT_RANGE.exec(contentRange ?? '') ?? []
	return Number(first) === offset && Number(last) === offset + length - 1 && Number(last) < Number(size) ? Number(size) : null
}
