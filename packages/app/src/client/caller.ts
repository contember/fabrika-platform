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
	#questions = 0
	/** What the latest question was answered with, `undefined` while nobody answered it. */
	#answer: string | null | undefined
	/** Whom a document named last, whoever was refused since. */
	#last: string | undefined
	#waiting: (() => void)[] = []

	/** The person whose page it is as far as a document named them. */
	get holder(): string | undefined {
		return this.#person ?? undefined
	}

	/**
	 * Whether what `person` asked for while they held the page may still reach them: `here` where the page is theirs, `gone`
	 * where it is nobody's since, `never` where another person held it since or nobody knows who asked, and `null` while
	 * that is open.
	 */
	reaches(person: string | undefined): 'here' | 'gone' | 'never' | null {
		if (person === undefined || person !== this.#last) return 'never'
		if (this.#answer === undefined) return null
		if (this.#answer === null) return 'gone'
		return this.#answer === person ? 'here' : 'never'
	}

	/** Waits for the next answer to whose page it is. */
	answered(): Promise<void> {
		return new Promise((resolve) => this.#waiting.push(resolve))
	}

	/** An answer of the application named another person, whom no document named yet. */
	another(): void {
		this.#last = undefined
		this.#told()
	}

	/** The page holds nothing and begins to read. What it is given is the document that says for whom, as in `asks`. */
	begins(): (caller: PageCaller | null | undefined) => void {
		const wipes = ++this.#wipes
		this.#person = undefined
		const learned = this.#asked()
		return (caller) => {
			if (wipes !== this.#wipes) return
			this.#person = nameOf(caller)
			learned(this.#person)
		}
	}

	/** Asks whose the page is by now, with the document, `null` for a refusal or `undefined` for no answer. */
	asks(): (caller: PageCaller | null | undefined) => WhosePage {
		const wipes = this.#wipes
		const learned = this.#asked()
		return (caller) => {
			const person = nameOf(caller)
			if (person === undefined || wipes !== this.#wipes) return null
			// Whom nobody admitted read nothing. Whom nobody knows may have been anybody.
			const another = person !== this.#person && this.#person !== null
			learned(person, another)
			if (another) return 'another'
			if (person === this.#person) return 'same'
			this.#person = person
			return 'signed in'
		}
	}

	/** With `again` the page is emptied for this answer, and the question stays open for the read that follows. */
	#asked(): (person: string | null | undefined, again?: boolean) => void {
		const question = ++this.#questions
		this.#answer = undefined
		return (person, again = false) => {
			if (typeof person === 'string') this.#last = person
			// An older question says nothing of who came since.
			if (question === this.#questions && !again) this.#answer = person
			this.#told()
		}
	}

	#told(): void {
		const waiting = this.#waiting
		this.#waiting = []
		for (const resolve of waiting) resolve()
	}
}

const nameOf = (caller: PageCaller | null | undefined): string | null | undefined => caller ? JSON.stringify([caller.email, caller.label]) : caller

/** The caller document as the framework answers it; throws on any other value. */
export function parsePageCaller(value: unknown): PageCaller {
	return PageCallerSchema.parse(value)
}
