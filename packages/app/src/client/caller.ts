// The caller document every SPA mount serves at `<prefix>/__fabrika-me.json`: who the page's person is and what the
// token says they hold. A page shows and hides by it; it decides nothing, because every endpoint checks again.

import { z } from 'zod/v4'

const ScopedActions = z.strictObject({ type: z.string(), value: z.string(), actions: z.array(z.string()) })

const PageCallerSchema = z.strictObject({
	label: z.string(),
	email: z.string(),
	actions: z.strictObject({
		/** The actions held as a global grant, so in every value. */
		app: z.array(z.string()),
		/** Each scope value the person holds something in, with those actions; sorted by dimension, then value. */
		scopes: z.array(ScopedActions),
	}),
})

export type PageCaller = z.infer<typeof PageCallerSchema>

/**
 * Whom the caller documents of one page name, so that it learns when its person is another one. The document has no id of
 * a person; their mailbox and name stand for it.
 */
export class PagePerson {
	/** `null` for nobody the proxy admits, `undefined` before the first document. */
	#person: string | null | undefined
	#wipes = 0

	/**
	 * Begins the read of a document; what it is given is the document, `null` for a refusal or `undefined` for no answer. It
	 * answers whether that is another person, or `null` where it cannot tell.
	 */
	reading(): (caller: PageCaller | null | undefined) => boolean | null {
		const wipes = this.#wipes
		return (caller) => {
			if (caller === undefined || wipes !== this.#wipes) return null
			const person = caller === null ? null : JSON.stringify([caller.email, caller.label])
			// Whom nobody admitted read nothing.
			if (typeof this.#person === 'string' && this.#person !== person) return true
			this.#person = person
			return false
		}
	}

	/** The page holds nothing any more, so the next document names whoever reads from now on. */
	wiped(): void {
		this.#wipes++
		this.#person = undefined
	}
}

/** The caller document as the framework answers it; throws on any other value. */
export function parsePageCaller(value: unknown): PageCaller {
	return PageCallerSchema.parse(value)
}
