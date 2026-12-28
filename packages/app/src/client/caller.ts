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
 * Whose the page is now: the `same` person's as before, `another`'s, or somebody's who `signed in` where nobody was; `null`
 * where nobody answered.
 */
export type WhosePage = 'same' | 'another' | 'signed in' | null

/**
 * Whom the caller documents of one page name, so that it learns when its person is another one. The document has no id of
 * a person; their mailbox and name stand for it, so somebody whose name changes is taken for another, and reads anew.
 */
export class PagePerson {
	/** `null` for nobody the proxy admits, `undefined` while no document says whose what the page reads is. */
	#person: string | null | undefined
	#wipes = 0
	/** Whom a document named last, whoever was refused since. */
	#last: string | undefined
	/** How many times the page turned out to be another person's than the one it was before. */
	others = 0

	/** An answer of the application named another person, whom no document named yet. */
	another(): void {
		this.others++
		this.#last = undefined
	}

	/** The page holds nothing and begins to read. What it is given is the document that says for whom, as in `asks`. */
	begins(): (caller: PageCaller | null | undefined) => void {
		const wipes = ++this.#wipes
		this.#person = undefined
		return (caller) => {
			if (wipes !== this.#wipes) return
			this.#person = nameOf(caller)
			this.#named(this.#person)
		}
	}

	/** Counts a person who is not the last one, or with `anybody` also one before whom nobody was named. */
	#named(person: string | null | undefined, anybody = false): void {
		if (typeof person !== 'string' || person === this.#last) return
		if (anybody || this.#last !== undefined) this.others++
		this.#last = person
	}

	/** Asks whose the page is by now, with the document, `null` for a refusal or `undefined` for no answer. */
	asks(): (caller: PageCaller | null | undefined) => WhosePage {
		const wipes = this.#wipes
		return (caller) => {
			const person = nameOf(caller)
			if (person === undefined || wipes !== this.#wipes) return null
			if (person === this.#person) return 'same'
			// Whom nobody admitted read nothing. Whom nobody knows may have been anybody.
			this.#named(person, this.#person === undefined)
			if (this.#person !== null) return 'another'
			this.#person = person
			return 'signed in'
		}
	}
}

const nameOf = (caller: PageCaller | null | undefined): string | null | undefined => caller ? JSON.stringify([caller.email, caller.label]) : caller

/** The caller document as the framework answers it; throws on any other value. */
export function parsePageCaller(value: unknown): PageCaller {
	return PageCallerSchema.parse(value)
}
