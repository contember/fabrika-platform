// Flat scalar parameters: a GET procedure's input and a POST's `query` from the URL, and a native form's urlencoded body.
// Each parameter becomes the value its field's schema reads (`contract/url-scalar.ts`). A name sent twice is refused; an
// unknown name is the strict input's to refuse.

import type { SchemaShape } from '@fabrika/auth-core'
import { scalarOf } from '../contract/url-scalar'
import { BadRequestError, HttpError } from '../errors'

/** The longest URL a procedure reads its parameters from. */
export const MAX_URL_LENGTH = 8192

/** The parameters of `params` as the object `shape`'s fields read them; `shape` is a flat object, or `null` for none. */
export function paramsObject(params: URLSearchParams, shape: SchemaShape | null): Record<string, unknown> {
	const fields = shape?.type === 'object' ? shape.fields : {}
	const read: Record<string, unknown> = {}
	for (const [name, value] of params) {
		if (Object.hasOwn(read, name)) {
			throw new BadRequestError(`the parameter '${name}' is sent twice`)
		}
		const field = Object.hasOwn(fields, name) ? fields[name] : undefined
		read[name] = field === undefined ? value : scalarOf(field, value)
	}
	return read
}

/** The URL's parameters of a request, within `MAX_URL_LENGTH`. */
export function urlParams(request: Request): URLSearchParams {
	if (request.url.length > MAX_URL_LENGTH) {
		throw new HttpError(414, 'url_too_long', `The URL is longer than ${MAX_URL_LENGTH} characters`)
	}
	return new URL(request.url).searchParams
}
