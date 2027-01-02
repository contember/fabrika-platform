// The type of an upload, read from its first bytes. The request's `Content-Type` only says what the client claims;
// a file is stored only when its bytes are that type. A collection may admit only the types listed here, because
// the framework cannot verify any other.

import { INLINE_DOCUMENT_TYPES } from '@fabrika/proxy-core/headers'

/** How many leading bytes an upload is judged by. */
export const SNIFF_BYTES = 512

interface Signature {
	readonly types: readonly string[]
	matches(head: Uint8Array): boolean
}

function bytesAt(head: Uint8Array, offset: number, expected: readonly number[]): boolean {
	return head.byteLength >= offset + expected.length && expected.every((byte, index) => head[offset + index] === byte)
}

function asciiAt(head: Uint8Array, offset: number, text: string): boolean {
	return bytesAt(head, offset, [...text].map((char) => char.charCodeAt(0)))
}

const ZIP = [0x50, 0x4b, 0x03, 0x04]

/** The ZIP-based types: a ZIP archive, and an Office Open XML document, which is one. */
export const ZIP_TYPES: readonly string[] = [
	'application/zip',
	'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
	'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
	'application/vnd.openxmlformats-officedocument.presentationml.presentation',
]

/** Legacy Office documents share one container (OLE2), whose signature cannot tell them apart. */
const LEGACY_OFFICE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]

/** The brands of an ISO base media file, major first: what its leading `ftyp` box says a reader needs. */
function fileBrands(head: Uint8Array): readonly string[] {
	// The box is a list of four-byte brands, so the upper half of its size is zero.
	if (!bytesAt(head, 0, [0, 0]) || !asciiAt(head, 4, 'ftyp')) {
		return []
	}
	const size = new DataView(head.buffer, head.byteOffset, head.byteLength).getUint16(2)
	const brands: string[] = []
	// The minor version sits between the major brand and the compatible ones.
	for (let offset = 8; offset + 4 <= Math.min(size, head.byteLength); offset += offset === 8 ? 8 : 4) {
		brands.push(String.fromCharCode(...head.subarray(offset, offset + 4)))
	}
	return brands
}

const QUICKTIME_BRAND = 'qt  '
const MP4_AUDIO_BRANDS: readonly string[] = ['M4A ', 'M4B ']
const MP4_BRANDS: readonly string[] = ['isom', 'iso2', 'mp41', 'mp42', 'avc1', 'M4V ']
const HEIC_BRANDS: readonly string[] = ['heic', 'heix']
/** Any still image of the format; one coded otherwise than HEIC (AVIF) names it too. */
const HEIF_BRAND = 'mif1'

/** An MP4 file that may hold video: an MP4 brand, major or compatible, in a file whose major brand names no other type. */
function isMp4Video(head: Uint8Array): boolean {
	const brands = fileBrands(head)
	const [major = ''] = brands
	const other = major === QUICKTIME_BRAND || major === HEIF_BRAND || MP4_AUDIO_BRANDS.includes(major) || HEIC_BRANDS.includes(major)
	return !other && brands.some((brand) => MP4_BRANDS.includes(brand))
}

function isHeic(head: Uint8Array): boolean {
	const brands = fileBrands(head)
	const [major = ''] = brands
	return HEIC_BRANDS.includes(major) || (major === HEIF_BRAND && brands.some((brand) => HEIC_BRANDS.includes(brand)))
}

/** An EBML file whose document type is `webm`; Matroska shares the signature and names itself `matroska`. */
function isWebm(head: Uint8Array): boolean {
	if (!bytesAt(head, 0, [0x1a, 0x45, 0xdf, 0xa3])) {
		return false
	}
	for (let offset = 4; offset + 2 < head.byteLength; offset++) {
		if (head[offset] === 0x42 && head[offset + 1] === 0x82) {
			// The value's length is a variable-size integer: its leading zero bits say how many bytes it takes.
			const lengthBytes = Math.clz32(head[offset + 2] ?? 0) - 23
			return asciiAt(head, offset + 2 + lengthBytes, 'webm')
		}
	}
	return false
}

/** An ID3v2 tag's header: a version, then a size of four 7-bit bytes. Text that begins with `ID3` has no version. */
function hasId3Tag(head: Uint8Array): boolean {
	const version = head[3] ?? 0
	return asciiAt(head, 0, 'ID3') && head.byteLength >= 10 && version >= 2 && version <= 4 && head.subarray(6, 10).every((byte) => byte < 0x80)
}

/** An MPEG audio frame's header, layer III: the sync bits, and no value the format reserves. */
function hasMp3Frame(head: Uint8Array): boolean {
	const [sync = 0, version = 0, rates = 0] = head
	return head.byteLength >= 4 && sync === 0xff && (version & 0xe0) === 0xe0 && (version & 0x18) !== 0x08 && (version & 0x06) === 0x02
		&& (rates & 0xf0) !== 0xf0 && (rates & 0xf0) !== 0 && (rates & 0x0c) !== 0x0c
}

const BINARY_SIGNATURES: readonly Signature[] = [
	{ types: ['image/png'], matches: (head) => bytesAt(head, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
	{ types: ['image/jpeg'], matches: (head) => bytesAt(head, 0, [0xff, 0xd8, 0xff]) },
	{ types: ['image/gif'], matches: (head) => asciiAt(head, 0, 'GIF87a') || asciiAt(head, 0, 'GIF89a') },
	{ types: ['image/webp'], matches: (head) => asciiAt(head, 0, 'RIFF') && asciiAt(head, 8, 'WEBP') },
	{ types: ['application/pdf'], matches: (head) => asciiAt(head, 0, '%PDF-') },
	{ types: ['application/gzip'], matches: (head) => bytesAt(head, 0, [0x1f, 0x8b]) },
	{
		// An Office Open XML document is a zip archive; its bytes cannot tell it from any other.
		types: ZIP_TYPES,
		matches: (head) => bytesAt(head, 0, ZIP),
	},
]

/**
 * Video, audio, HEIC and legacy Office. Their headers hold a NUL or a byte UTF-8 has not, so the text rule needs none of
 * them, and it admits exactly what it admitted before they were known.
 */
const MEDIA_SIGNATURES: readonly Signature[] = [
	{ types: ['image/heic'], matches: isHeic },
	{ types: ['video/mp4'], matches: isMp4Video },
	{ types: ['video/quicktime'], matches: (head) => fileBrands(head)[0] === QUICKTIME_BRAND },
	{ types: ['video/webm'], matches: isWebm },
	// Two names of one format: browsers report the `x-` ones for `.m4a` and, in WebKit, for `.wav`.
	// A recorder writes a sound under the brands of a video too, and only the whole file says which it is.
	{ types: ['audio/mp4', 'audio/x-m4a'], matches: (head) => MP4_AUDIO_BRANDS.includes(fileBrands(head)[0] ?? '') || isMp4Video(head) },
	{ types: ['audio/mpeg'], matches: (head) => hasId3Tag(head) || hasMp3Frame(head) },
	{ types: ['audio/wav', 'audio/x-wav'], matches: (head) => asciiAt(head, 0, 'RIFF') && asciiAt(head, 8, 'WAVE') },
	{ types: ['application/msword', 'application/vnd.ms-excel'], matches: (head) => bytesAt(head, 0, LEGACY_OFFICE) },
]

const SIGNATURES: readonly Signature[] = [...BINARY_SIGNATURES, ...MEDIA_SIGNATURES]

/** Types judged as text: UTF-8 without NUL bytes, and no binary signature. SVG is text, and always an attachment. */
const TEXT_TYPES: readonly string[] = ['text/plain', 'text/csv', 'text/markdown', 'application/json', 'image/svg+xml']

/** XML documents (a feed, a sitemap), the ones an inline kind shows: text whose first character, after a BOM and white space, is `<`. */
const XML_TYPES: readonly string[] = INLINE_DOCUMENT_TYPES

export const SNIFFABLE_TYPES: readonly string[] = [...SIGNATURES.flatMap((signature) => signature.types), ...TEXT_TYPES, ...XML_TYPES]

function isText(head: Uint8Array): boolean {
	if (head.includes(0) || BINARY_SIGNATURES.some((signature) => signature.matches(head))) {
		return false
	}
	try {
		// `stream: true` tolerates a character the sniff window cut in half.
		new TextDecoder('utf-8', { fatal: true }).decode(head, { stream: true })
		return true
	} catch {
		return false
	}
}

/** Whether the first bytes of an upload are of `type`; always false for a type the framework cannot verify. */
export function bytesAreOfType(type: string, head: Uint8Array): boolean {
	const signature = SIGNATURES.find((candidate) => candidate.types.includes(type))
	if (signature !== undefined) {
		return signature.matches(head)
	}
	if (XML_TYPES.includes(type)) {
		return isText(head) && startsWithMarkup(head)
	}
	return TEXT_TYPES.includes(type) && isText(head)
}

const UTF8_BOM = [0xef, 0xbb, 0xbf]
const XML_WHITE_SPACE: readonly number[] = [0x20, 0x09, 0x0a, 0x0d]

function startsWithMarkup(head: Uint8Array): boolean {
	let offset = bytesAt(head, 0, UTF8_BOM) ? UTF8_BOM.length : 0
	while (offset < head.byteLength && XML_WHITE_SPACE.includes(head[offset] ?? -1)) offset++
	return head[offset] === 0x3c
}
