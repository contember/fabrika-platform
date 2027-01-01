import { sha256Hex } from '@fabrika/auth-core'
import type { BlobStore } from '@fabrika/platform'

const DOCUMENT_REFERENCE = /^sha256:([0-9a-f]{64})$/

/** The object of a run document: content-addressed, so a run that stores the same text names the same object. */
function documentKey(hex: string): string {
	return `access/${hex}.json`
}

/**
 * Copies of documents by the SHA-256 of their text, which never changes. It decides nothing about access: only
 * `RunDocuments.read` asks it, for a digest a row named, and a row reaches a caller after its authorization check. What
 * it answers is checked against the digest, so a wrong copy counts as none.
 */
export interface RunDocumentCache {
	get(hex: string): Promise<string | null>
	put(hex: string, text: string): Promise<void>
}

/** The objects that hold what a D1 row cannot: a run's snapshot and classification, a pull request check's result. */
export class RunDocuments {
	constructor(private readonly objects: BlobStore, private readonly cache: RunDocumentCache | null = null) {}

	/** Write the text's object and answer the reference its row stores: the object first, so a row never names a missing one. */
	async store(text: string): Promise<string> {
		const hex = sha256Hex(text)
		await this.objects.put(documentKey(hex), text)
		return `sha256:${hex}`
	}

	async read(hex: string): Promise<string> {
		const cached = await this.cache?.get(hex) ?? null
		if (cached !== null && sha256Hex(cached) === hex) return cached
		const object = await this.objects.get(documentKey(hex))
		if (object === null) throw new Error(`the access document ${hex} is missing from its store`)
		const text = await object.text()
		if (sha256Hex(text) !== hex) throw new Error(`the access document ${hex} does not match its digest`)
		await this.cache?.put(hex, text)
		return text
	}
}

/** The text a row's access document column holds, from its object when the row names one. */
export async function readAccessDocument(documents: RunDocuments | null, stored: string): Promise<string> {
	const hex = DOCUMENT_REFERENCE.exec(stored)?.[1]
	if (hex === undefined) return stored
	if (documents === null) throw new Error('a row names a document object, and this Control has no store for one')
	return documents.read(hex)
}
