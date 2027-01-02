// What a stored file's first bytes must be for its declared type, the name it records, and the disposition a download
// carries.

import { inlineFileTypes } from '@fabrika/proxy-core/headers'
import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { bytesAreOfType, SNIFF_BYTES, SNIFFABLE_TYPES } from '../files/sniff'
import { cleanName } from '../files/streams'
import { contentDisposition, FileDownload, fileResponse } from '../files/treatment'
import { sampleFile } from '../testing/sample-file'

const bytes = (...values: number[]) => new Uint8Array(values)
const text = (value: string) => new TextEncoder().encode(value)

describe('sniffing', () => {
	test('each binary type is recognised by its signature only', () => {
		expect(bytesAreOfType('image/png', bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))).toBe(true)
		expect(bytesAreOfType('image/png', bytes(0x89, 0x50, 0x4e, 0x47))).toBe(false)
		expect(bytesAreOfType('image/jpeg', bytes(0xff, 0xd8, 0xff, 0xe0))).toBe(true)
		expect(bytesAreOfType('image/gif', text('GIF89a...'))).toBe(true)
		expect(bytesAreOfType('image/webp', text('RIFF\u0000\u0000\u0000\u0000WEBPVP8 '))).toBe(true)
		expect(bytesAreOfType('image/webp', text('RIFF\u0000\u0000\u0000\u0000WAVEfmt '))).toBe(false)
		expect(bytesAreOfType('application/pdf', text('%PDF-1.7'))).toBe(true)
		expect(bytesAreOfType('application/zip', bytes(0x50, 0x4b, 0x03, 0x04))).toBe(true)
		expect(bytesAreOfType('application/vnd.openxmlformats-officedocument.wordprocessingml.document', bytes(0x50, 0x4b, 0x03, 0x04))).toBe(true)
		expect(bytesAreOfType('image/jpeg', bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))).toBe(false)
	})

	test('a text type takes UTF-8 without NUL bytes and without a binary signature', () => {
		expect(bytesAreOfType('text/plain', text('hello, světe'))).toBe(true)
		expect(bytesAreOfType('text/plain', new Uint8Array(0))).toBe(true)
		// A character cut in half by the sniff window is still text.
		expect(bytesAreOfType('text/plain', text('ě').subarray(0, 1))).toBe(true)
		expect(bytesAreOfType('text/plain', bytes(0x68, 0x00, 0x69))).toBe(false)
		expect(bytesAreOfType('text/plain', bytes(0xff, 0xfe, 0x41))).toBe(false)
		expect(bytesAreOfType('text/csv', text('%PDF-1.7'))).toBe(false)
		expect(bytesAreOfType('image/svg+xml', text('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBe(true)
	})

	test('an XML type takes text whose first character, after a byte order mark and white space, is <', () => {
		for (const type of ['application/xml', 'text/xml', 'application/rss+xml', 'application/atom+xml']) {
			expect(SNIFFABLE_TYPES).toContain(type)
			expect(bytesAreOfType(type, text('<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"/>'))).toBe(true)
			expect(bytesAreOfType(type, text('\uFEFF\r\n  <urlset/>'))).toBe(true)
			expect(bytesAreOfType(type, text('{"items": []}'))).toBe(false)
			expect(bytesAreOfType(type, text(''))).toBe(false)
			expect(bytesAreOfType(type, bytes(0x3c, 0x00, 0x61))).toBe(false)
			expect(bytesAreOfType(type, text('%PDF-1.7 <x/>'))).toBe(false)
		}
	})

	test('a type the framework cannot verify never matches', () => {
		expect(SNIFFABLE_TYPES).not.toContain('text/html')
		expect(SNIFFABLE_TYPES).not.toContain('application/xhtml+xml')
		expect(bytesAreOfType('text/html', text('<html>'))).toBe(false)
		expect(bytesAreOfType('application/xhtml+xml', text('<html xmlns="http://www.w3.org/1999/xhtml"/>'))).toBe(false)
		expect(bytesAreOfType('video/mp4', bytes(0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70))).toBe(false)
		expect(SNIFFABLE_TYPES).not.toContain('application/octet-stream')
		expect(bytesAreOfType('application/octet-stream', text('anything'))).toBe(false)
	})
})

/** The types of one real file of each, made for these tests. */
const SAMPLES: Readonly<Record<string, readonly string[]>> = {
	'clip.mp4': ['video/mp4', 'audio/mp4', 'audio/x-m4a'],
	// A fragmented file: its major brand is iso5, and mp41 is a compatible one.
	'frag.mp4': ['video/mp4', 'audio/mp4', 'audio/x-m4a'],
	'clip.mov': ['video/quicktime'],
	'clip.webm': ['video/webm'],
	// Matroska, which shares WebM's signature.
	'clip.mkv': [],
	'sound.m4a': ['audio/mp4', 'audio/x-m4a'],
	'bare.mp3': ['audio/mpeg'],
	'tagged.mp3': ['audio/mpeg'],
	'sound.wav': ['audio/wav', 'audio/x-wav'],
	'dot.heic': ['image/heic'],
	// The first 512 bytes of a Word 97 document, which is all that is read; Word and Excel files begin alike.
	'legacy-office.bin': ['application/msword', 'application/vnd.ms-excel'],
}

const u32 = (value: number): number[] => [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]
const ascii = (value: string): number[] => [...text(value)]
/** A leading `ftyp` box; `size` is the box's own unless given. */
const ftyp = (brands: readonly string[], size = 12 + brands.length * 4): Uint8Array =>
	bytes(...u32(size), ...ascii('ftyp'), ...ascii(brands[0] ?? ''), ...u32(0), ...brands.slice(1).flatMap(ascii), ...u32(8), ...ascii('mdat'))

describe('sniffing video, audio, HEIC and legacy Office', () => {
	test.each(Object.entries(SAMPLES))('%s is of its types and of no other', async (name, types) => {
		const file = await Bun.file(join(import.meta.dir, 'file-samples', name)).bytes()
		const head = file.subarray(0, SNIFF_BYTES)
		expect(SNIFFABLE_TYPES.filter((type) => bytesAreOfType(type, head))).toEqual([...types])
	})

	test('the bytes the testing kits write are of the type they stand for', () => {
		for (const type of SNIFFABLE_TYPES) {
			expect([type, bytesAreOfType(type, sampleFile('sample', [type]).bytes.subarray(0, SNIFF_BYTES))]).toEqual([type, true])
		}
	})

	test('an ISO media file is of the types its brands name', () => {
		const typesOf = (brands: readonly string[], size?: number) => SNIFFABLE_TYPES.filter((type) => bytesAreOfType(type, ftyp(brands, size)))
		// The brands do not say whether the file has a picture: a recorder writes a sound under the same ones.
		const either = ['video/mp4', 'audio/mp4', 'audio/x-m4a']
		for (const brand of ['isom', 'iso2', 'mp41', 'mp42', 'avc1', 'M4V ']) expect([brand, typesOf([brand])]).toEqual([brand, either])
		expect(typesOf(['mp42', 'M4A ', 'isom'])).toEqual(either)
		// A major brand of a sound is never a video.
		expect(typesOf(['M4B ', 'isom', 'mp42'])).toEqual(['audio/mp4', 'audio/x-m4a'])
		expect(typesOf(['qt  ', 'mp42'])).toEqual(['video/quicktime'])
		expect(typesOf(['heix', 'mif1', 'isom'])).toEqual(['image/heic'])
		expect(typesOf(['mif1', 'heic'])).toEqual(['image/heic'])
		// A still image of the same family in another coding, a 3GPP file with no MP4 brand, and an unknown brand.
		for (const brands of [['mif1', 'avif', 'miaf'], ['avif', 'mif1'], ['3gp4'], ['zzzz']]) expect([brands, typesOf(brands)]).toEqual([brands, []])
		// Brands past the box's own end are the next box's bytes.
		expect(typesOf(['zzzz', 'mp42'], 16)).toEqual([])
		expect(typesOf(['isom'], 0)).toEqual([])
	})

	test('a program, a page and an empty file are none of them', () => {
		const media = SNIFFABLE_TYPES.filter((type) => /^(video|audio)\/|heic|msword|ms-excel/.test(type))
		expect(media).toHaveLength(11)
		const program = bytes(0x4d, 0x5a, 0x90, 0x00, 0x03, 0, 0, 0, 0x04, 0, 0, 0, 0xff, 0xff, 0, 0)
		for (const head of [program, text('<html><script>alert(1)</script>'), new Uint8Array(0), bytes(0xff), bytes(0xd0, 0xcf, 0x11, 0xe0)]) {
			expect(media.filter((type) => bytesAreOfType(type, head))).toEqual([])
		}
	})

	test('an MP3 begins with a tag or a layer III frame, never with a look-alike', () => {
		const mp3 = (...head: number[]) => bytesAreOfType('audio/mpeg', bytes(...head))
		expect(mp3(0xff, 0xfb, 0x90, 0x00)).toBe(true)
		// MPEG-2 and MPEG-2.5, with and without a checksum.
		for (const version of [0xf3, 0xf2, 0xe3, 0xfa]) expect([version, mp3(0xff, version, 0x90, 0x00)]).toEqual([version, true])
		// Layers I and II, AAC in ADTS (layer bits 00), a reserved version, bitrate and sample rate, and a UTF-16 mark.
		for (const head of [[0xff, 0xff, 0x90, 0], [0xff, 0xfd, 0x90, 0], [0xff, 0xf1, 0x50, 0x80], [0xff, 0xeb, 0x90, 0], [0xff, 0xfb, 0xf0, 0]]) {
			expect([head, mp3(...head)]).toEqual([head, false])
		}
		expect([mp3(0xff, 0xfb, 0x9c, 0), mp3(0xff, 0xfe, 0x41, 0), mp3(0xff, 0xfb)]).toEqual([false, false, false])
		expect(bytesAreOfType('audio/mpeg', text('ID3,name,size\n1,2,3\n'))).toBe(false)
	})

	test('a text that begins like one of them stays text', () => {
		for (const start of ['ID3,name,size\n', 'RIFF raff WAVE', '....ftypisom', 'webm\n']) {
			expect([start, bytesAreOfType('text/csv', text(start))]).toEqual([start, true])
		}
	})
})

describe('the disposition of a download', () => {
	test('only the inert images are inline; SVG and HTML are attachments', () => {
		for (const type of ['image/png', 'image/jpeg', 'image/gif', 'image/webp']) {
			expect(contentDisposition(type, null)).toBe('inline')
		}
		for (const type of ['image/svg+xml', 'text/html', 'application/pdf', 'text/plain', 'application/octet-stream']) {
			expect(contentDisposition(type, null)).toBe('attachment')
		}
		for (const type of ['image/heic', 'video/mp4', 'video/quicktime', 'video/webm', 'audio/mp4', 'audio/mpeg', 'audio/wav', 'application/msword']) {
			expect(contentDisposition(type, null)).toBe('attachment')
			expect(contentDisposition(type, null, inlineFileTypes('inline-file'))).toBe('attachment')
		}
	})

	test('an XML document is an attachment on a plain file row and inline only on a row of an inline kind', () => {
		const shown = inlineFileTypes('inline-file')
		for (const type of ['application/xml', 'text/xml', 'application/rss+xml', 'application/atom+xml']) {
			expect(contentDisposition(type, 'feed.xml')).toBe("attachment; filename*=UTF-8''feed.xml")
			expect(contentDisposition(type, 'feed.xml', inlineFileTypes('file'))).toBe("attachment; filename*=UTF-8''feed.xml")
			expect(contentDisposition(type, 'feed.xml', shown)).toBe("inline; filename*=UTF-8''feed.xml")
		}
		expect(contentDisposition('image/png', null, shown)).toBe('inline')
		// Script a browser runs, or a page it renders, is never shown, whatever the row says.
		for (const type of ['image/svg+xml', 'text/html', 'application/xhtml+xml', 'text/javascript', 'application/pdf', 'text/plain']) {
			expect(contentDisposition(type, null, shown)).toBe('attachment')
		}
	})

	test('an inline answer keeps the sandbox CSP and nosniff of every download', () => {
		const response = fileResponse(
			new FileDownload({ body: new Blob(['<rss/>']).stream(), size: 6, contentType: 'application/rss+xml', name: 'feed.xml' }),
			inlineFileTypes('inline-file'),
		)
		expect(response.headers.get('Content-Disposition')).toBe("inline; filename*=UTF-8''feed.xml")
		expect(response.headers.get('Content-Type')).toBe('application/rss+xml')
		expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff')
		expect(response.headers.get('Content-Security-Policy')).toBe("sandbox; default-src 'none'")
		expect(response.headers.get('Cache-Control')).toBe('private, no-store')
	})

	test('a file name cannot end the header or add a parameter', () => {
		expect(contentDisposition('application/pdf', 'a"; filename=evil.html\r\nX: y')).toBe(
			"attachment; filename*=UTF-8''a%22%3B%20filename%3Devil.html%0D%0AX%3A%20y",
		)
		expect(contentDisposition('application/pdf', "zpráva (1)'s.pdf")).toBe("attachment; filename*=UTF-8''zpr%C3%A1va%20%281%29%27s.pdf")
	})
})

describe('the file name a stored file records', () => {
	test('is cut at 255 code points, never inside a character', () => {
		const emoji = '\u{1F600}'
		expect(cleanName(`${'a'.repeat(254)}${emoji}`)).toBe(`${'a'.repeat(254)}${emoji}`)
		expect(cleanName(`${'a'.repeat(255)}${emoji}`)).toBe('a'.repeat(255))
		expect(cleanName(`${'a'.repeat(254)}${emoji}`)?.includes('\uFFFD')).toBe(false)
	})

	test('loses its control characters, and an empty name is none', () => {
		expect(cleanName('a\r\nb.pdf')).toBe('ab.pdf')
		expect(cleanName('  ')).toBeNull()
		expect(cleanName('')).toBeNull()
	})
})
