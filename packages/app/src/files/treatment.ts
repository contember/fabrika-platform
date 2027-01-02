// The file treatment (ADR-0022 rule 2): the header policy a download carries instead of the application's. Only
// the inert images, and on a row of an inline kind the XML documents, are shown inline; every other type, SVG and HTML
// included, is an attachment, and nothing a download contains can run as this origin. The proxy applies the same
// definition, from `@fabrika/proxy-core/headers`.

import type { ObjectRange } from '@fabrika/platform'
import { applyFileTreatment, FILE_TREATMENT, fileDisposition, INLINE_FILE_TYPES, withResponseHeaders } from '@fabrika/proxy-core/headers'
import { HttpError, toErrorResponse } from '../errors'

/** A file the download endpoint answers. `ContractRuntime` turns it into the response, with the file treatment. */
export class FileDownload {
	readonly body: ReadableStream<Uint8Array>
	readonly size: number
	/** The type recorded at upload, which its bytes were checked against; never a type a request sent. */
	readonly contentType: string
	readonly name: string | null
	/** On a kind that answers byte ranges: the file's entity tag, and the part `body` holds (`null`: the whole file). */
	readonly ranges: { readonly tag: string | null; readonly part: ObjectRange | null } | null

	constructor(file: {
		readonly body: ReadableStream<Uint8Array>
		readonly size: number
		readonly contentType: string
		readonly name: string | null
		readonly ranges?: { readonly tag: string | null; readonly part: ObjectRange | null }
	}) {
		this.body = file.body
		this.size = file.size
		this.contentType = file.contentType
		this.name = file.name
		this.ranges = file.ranges ?? null
	}
}

/** `filename*` per RFC 8187: percent-encoded UTF-8, so no name can end the header or add a parameter. */
function filenameParameter(name: string): string {
	const encoded = encodeURIComponent(name).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
	return `; filename*=UTF-8''${encoded}`
}

/** `inline` is the row's `inlineFileTypes`. */
export function contentDisposition(contentType: string, name: string | null, inline: readonly string[] = INLINE_FILE_TYPES): string {
	return `${fileDisposition(contentType, inline)}${name === null ? '' : filenameParameter(name)}`
}

export function fileResponse(file: FileDownload, inline: readonly string[]): Response {
	const { size, ranges } = file
	const part = ranges?.part ?? null
	const headers = new Headers({
		'Content-Type': file.contentType,
		'Content-Length': String(part?.length ?? size),
		'Content-Disposition': contentDisposition(file.contentType, file.name, inline),
		// A kind that declares no ranges answers a Range request with the whole file, which is always a valid answer.
		'Accept-Ranges': ranges === null ? 'none' : 'bytes',
	})
	if (ranges !== null && ranges.tag !== null) {
		headers.set('ETag', ranges.tag)
	}
	if (part !== null) {
		headers.set('Content-Range', `bytes ${part.offset}-${part.offset + part.length - 1}/${size}`)
	}
	applyFileTreatment(headers, FILE_TREATMENT, inline)
	return new Response(file.body, { status: part === null ? 200 : 206, headers })
}

/** The answer to a range the file does not have: its size, so the client asks again. Only a caller who may read the file gets it. */
export function rangeNotSatisfiable(size: number): Response {
	const response = toErrorResponse(new HttpError(416, 'range_not_satisfiable', `The file has ${size} bytes, and none of them in this range`))
	return withResponseHeaders(response, (headers) => {
		headers.set('Accept-Ranges', 'bytes')
		headers.set('Content-Range', `bytes */${size}`)
	})
}

/** An error of a download endpoint, with the file treatment in place of the header policy. */
export function withFileTreatment(response: Response, inline: readonly string[]): Response {
	return withResponseHeaders(response, (headers) => applyFileTreatment(headers, FILE_TREATMENT, inline))
}
