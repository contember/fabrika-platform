// An application's wording of IAM's e-mails: per message and language, a subject, a plain-text body and optionally an
// HTML body, with `{{name}}` placeholders from a closed set. IAM fills them, escapes every value and puts in the action
// link; without an HTML body it builds the HTML part itself. The HTML body is a closed subset (`mailHtmlTokens`): text
// structure only, and a link only to `{{actionUrl}}`, `{{appUrl}}` or a `mailto:` address. The words hold to the same
// addresses, and the action link stands on its own in them. A `signIn` template is a subject and an introduction: IAM writes
// the link, the code and what to know about them itself. The contract build, the static reader and IAM's renderer apply
// `mailTemplateProblems`; what reads a published contract, IAM's schema parser included, `mailTemplateFormProblems`.

import type { Locale } from './locale'

export const MESSAGE_KINDS = ['invitation', 'enrollment', 'reset', 'signIn'] as const

export type MessageKind = (typeof MESSAGE_KINDS)[number]

/**
 * The placeholders each message fills. `companyLabel` and `message` are empty until an invitation carries them.
 * `appUrl` is the application's address, its first registered return origin: IAM sends a template that names it only
 * while one is registered, and its own wording otherwise.
 */
export const MAIL_PLACEHOLDERS = {
	invitation: ['displayName', 'recipient', 'inviterLabel', 'companyLabel', 'message', 'actionUrl', 'appUrl', 'expiry'],
	enrollment: ['displayName', 'recipient', 'actionUrl', 'appUrl', 'expiry'],
	reset: ['displayName', 'recipient', 'actionUrl', 'appUrl', 'expiry'],
	/** The introduction before IAM's own block with the link and the code (ADR-0102). */
	signIn: ['displayName'],
} as const satisfies { readonly [K in MessageKind]: readonly string[] }

export type MailPlaceholder<K extends MessageKind> = (typeof MAIL_PLACEHOLDERS)[K][number]

/** One message in one language: the subject line, the plain-text body and, optionally, the HTML body. */
export interface MailTemplate {
	readonly subject: string
	/** The body; of a `signIn` message only what stands before IAM's block. */
	readonly text: string
	/** A body in the closed HTML subset of `mailHtmlTokens`; absent, IAM builds the HTML part from `text`. A `signIn` message takes none. */
	readonly html?: string
}

/** The contract's `mail`: the templates it declares, by message and language. A missing one is IAM's default. */
export type MailTemplates = { readonly [K in MessageKind]?: { readonly [L in Locale]?: MailTemplate } }

export const MAX_MAIL_SUBJECT_LENGTH = 200
export const MAX_MAIL_TEXT_BYTES = 8 * 1024
export const MAX_MAIL_HTML_BYTES = 16 * 1024
/** The longest introduction of a `signIn` message, in code points: the link and the code stand below it. */
export const MAX_SIGN_IN_INTRODUCTION_LENGTH = 1_000

const PLACEHOLDER = /\{\{([^{}]*)\}\}/g

export function isMessageKind(value: string): value is MessageKind {
	return MESSAGE_KINDS.some((kind) => kind === value)
}

/**
 * Why IAM does not send `template` as the `kind` message, one line each; empty when it does: its form, and the
 * addresses its words name. IAM's renderer falls back to IAM's own wording for one that has a problem.
 */
export function mailTemplateProblems(kind: MessageKind, template: MailTemplate): string[] {
	const parsed = template.html === undefined ? null : mailHtmlTokens(template.html)
	const text = markedWords(template.text)
	const html = parsed !== null && parsed.ok ? htmlWords(parsed.tokens) : ''
	return [
		...mailTemplateFormProblems(kind, template),
		...foreignAddressProblems('the subject', markedWords(template.subject)),
		...actionLinkProblems('the text', text),
		...foreignAddressProblems('the text', text),
		...actionLinkProblems('the HTML', html),
		...foreignAddressProblems('the HTML', html),
	]
}

/**
 * The part of the rule that every release has held a template to. A published contract is read by it alone: a wording
 * that IAM no longer sends must not make the contract unreadable, nor refuse an unchanged application's next deploy.
 */
export function mailTemplateFormProblems(kind: MessageKind, template: MailTemplate): string[] {
	const problems: string[] = []
	const { subject, text } = template
	if (subject.replaceAll(PLACEHOLDER, '').trim() === '') problems.push('the subject has no words of its own: a value may be empty')
	if (Array.from(subject).length > MAX_MAIL_SUBJECT_LENGTH) problems.push(`the subject is longer than ${MAX_MAIL_SUBJECT_LENGTH} characters`)
	if (/\p{Cc}/u.test(subject)) problems.push('the subject is not one line: it contains a line break or a control character')
	if (new TextEncoder().encode(text).length > MAX_MAIL_TEXT_BYTES) problems.push(`the text is longer than ${MAX_MAIL_TEXT_BYTES} bytes`)
	problems.push(...placeholderProblems(kind, 'the subject', subject), ...placeholderProblems(kind, 'the text', text))
	if (kind === 'signIn') return [...problems, ...introductionProblems(template)]
	if (subject.includes('{{actionUrl}}')) problems.push('the subject names {{actionUrl}}: the one-time link belongs in the text, never in a header')
	if (!text.includes('{{actionUrl}}')) problems.push('the text has no {{actionUrl}}: IAM puts the one-time link there')
	if (template.html !== undefined) problems.push(...htmlProblems(kind, template.html))
	return problems
}

/** The form of a `signIn` template: an introduction to the message, which IAM lays out itself. */
function introductionProblems({ text, html }: MailTemplate): string[] {
	const problems: string[] = []
	if (html !== undefined) problems.push('the HTML has no place in this message: IAM lays it out itself')
	if (text.trim() === '') problems.push('the text is empty: it introduces the message')
	if (Array.from(text).length > MAX_SIGN_IN_INTRODUCTION_LENGTH) {
		problems.push(`the text is longer than ${MAX_SIGN_IN_INTRODUCTION_LENGTH} characters: the link and the code stand below it`)
	}
	return problems
}

function htmlProblems(kind: MessageKind, html: string): string[] {
	if (new TextEncoder().encode(html).length > MAX_MAIL_HTML_BYTES) return [`the HTML is longer than ${MAX_MAIL_HTML_BYTES} bytes`]
	const parsed = mailHtmlTokens(html)
	const problems = [...placeholderProblems(kind, 'the HTML', html), ...(parsed.ok ? [] : parsed.problems)]
	if (parsed.ok && !parsed.tokens.some((token) => token.kind === 'open' && token.href === ACTION_URL)) {
		problems.push('the HTML has no <a href="{{actionUrl}}">: IAM puts the one-time link there')
	}
	return problems
}

/** The elements an HTML body may use: text structure, a list, a quote and a link. Nothing loads, runs or submits. */
export const MAIL_HTML_ELEMENTS = [
	'a',
	'b',
	'blockquote',
	'br',
	'div',
	'em',
	'h1',
	'h2',
	'h3',
	'hr',
	'i',
	'li',
	'ol',
	'p',
	'span',
	'strong',
	'u',
	'ul',
] as const

const VOID_ELEMENTS: readonly string[] = ['br', 'hr']
const ACTION_URL = '{{actionUrl}}'
const APP_URL = '{{appUrl}}'
const MAILTO = /^mailto:[^\s"'<>{}&]+$/
const CHARACTER_REFERENCE = /^&(?:[A-Za-z][A-Za-z0-9]{1,31}|#[0-9]{1,7}|#x[0-9A-Fa-f]{1,6});/

/**
 * One piece of an HTML body: literal text (placeholders included, character references as written), an element that
 * opens (with a link's `href`, verbatim), or one that closes. IAM renders the body from these, never from its source.
 */
export type MailHtmlToken =
	| { readonly kind: 'text'; readonly text: string }
	| { readonly kind: 'open'; readonly name: string; readonly href: string | null }
	| { readonly kind: 'close'; readonly name: string }

interface RefusedHtml {
	readonly ok: false
	readonly problems: string[]
}

/**
 * An HTML body read by a small tokenizer that admits only `MAIL_HTML_ELEMENTS`, in lower case, balanced, with no
 * attribute but a link's double-quoted `href` to `{{actionUrl}}`, `{{appUrl}}` or a `mailto:` address, no comment and
 * no `&` that starts no character reference. So no script, style, form, frame, event handler, image, remote resource
 * or `javascript:`/`data:` URL can be written, and a value IAM inserts is text.
 */
export function mailHtmlTokens(html: string): { readonly ok: true; readonly tokens: MailHtmlToken[] } | RefusedHtml {
	const tokens: MailHtmlToken[] = []
	const open: string[] = []
	const refuse = (problem: string): RefusedHtml => ({ ok: false, problems: [problem] })
	let at = 0
	while (at < html.length) {
		const tag = html.indexOf('<', at)
		const end = tag === -1 ? html.length : tag
		if (end > at) {
			const text = html.slice(at, end)
			for (let amp = text.indexOf('&'); amp !== -1; amp = text.indexOf('&', amp + 1)) {
				if (!CHARACTER_REFERENCE.test(text.slice(amp))) return refuse('the HTML has an & that starts no character reference: write &amp;')
			}
			tokens.push({ kind: 'text', text })
		}
		if (tag === -1) break
		if (html.startsWith('<!--', tag)) return refuse('the HTML has a comment: an e-mail body has none')
		const close = html.indexOf('>', tag)
		if (close === -1) return refuse('the HTML has a < that ends no element: write &lt;')
		const source = html.slice(tag + 1, close)
		const closing = /^\/([a-z0-9]+)\s*$/.exec(source)
		if (closing !== null) {
			const name = closing[1] ?? ''
			if (open.at(-1) !== name) return refuse(`the HTML closes </${name}> where ${open.length === 0 ? 'nothing' : `<${open.at(-1)}>`} is open`)
			open.pop()
			tokens.push({ kind: 'close', name })
			at = close + 1
			continue
		}
		const opening = /^([a-z0-9]+)((?:\s+[^\s=]+="[^"]*")*)\s*(\/?)$/.exec(source)
		const name = opening?.[1]
		if (opening === null || name === undefined) {
			return refuse(`the HTML has <${source.slice(0, 40)}>, which is no element of the subset (attributes are double-quoted)`)
		}
		if (!MAIL_HTML_ELEMENTS.some((element) => element === name)) {
			return refuse(
				`the HTML has <${name}>, which an e-mail body may not use (allowed: ${MAIL_HTML_ELEMENTS.map((element) => `<${element}>`).join(', ')})`,
			)
		}
		let href: string | null = null
		for (const [, attribute = '', value = ''] of (opening[2] ?? '').matchAll(/([^\s=]+)="([^"]*)"/g)) {
			if (name !== 'a' || attribute !== 'href' || href !== null) {
				return refuse(`the HTML gives <${name}> the attribute ${attribute.slice(0, 40)}: only a link's href is allowed`)
			}
			if (value !== ACTION_URL && value !== APP_URL && !MAILTO.test(value)) {
				return refuse('the HTML links somewhere else: a link goes only to {{actionUrl}}, {{appUrl}} or a mailto: address')
			}
			href = value
		}
		const isVoid = VOID_ELEMENTS.includes(name)
		if (opening[3] === '/' && !isVoid) return refuse(`the HTML closes <${name}/> in its own tag: write <${name}></${name}>`)
		if (name === 'a' && href === null) return refuse('the HTML has an <a> without href')
		if (name === 'a' && open.includes('a')) return refuse('the HTML has a link inside a link')
		if (!isVoid) open.push(name)
		tokens.push({ kind: 'open', name, href })
		at = close + 1
	}
	if (open.length > 0) return refuse(`the HTML leaves <${open.at(-1)}> open`)
	return { ok: true, tokens }
}

/**
 * What stands in a template's words for the parts it does not spell out, from the private use area: a filled value or a
 * character reference not known; the action link; and what shows nothing, an inline element's tag or an unseen character.
 */
const VALUE = '\ue000'
const LINK = '\ue001'
const NOTHING = '\ue002'
const MARKERS = /[\ue000-\ue002]/g
/** The application's address with the path after it, unless a word or a value runs into it. */
const APP_ADDRESS = /(?<![\p{L}\p{N}}])\{\{appUrl\}\}[\w~%/.-]*/gu

/** The placeholders of the source as written, marked before anything in it is decoded or normalized. */
function markedWords(source: string): string {
	return source.replaceAll(MARKERS, VALUE).replaceAll(ACTION_URL, LINK).replaceAll(APP_ADDRESS, VALUE).replaceAll(PLACEHOLDER, VALUE)
}

/** The link with a space, a tab, a line break or the end of the text on each side. */
const STANDALONE_LINK = /(?<![^ \t\n])\ue001(?=[ \t\n]|\r\n|$)/g

function actionLinkProblems(part: string, words: string): string[] {
	return words.replaceAll(NOTHING, '').replaceAll(STANDALONE_LINK, '').includes(LINK)
		? [`${part} joins {{actionUrl}} to other characters: leave only a space or a line break on each side of it, no bracket and no full stop`]
		: []
}

const INVISIBLE = /(?![\t\n\r])[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu
/** Longer than any mailbox with the punctuation around it; it bounds what `MAILBOX` backtracks over. */
const MAX_MAILBOX_WORD = 400
/** A whole word that is a mailbox, spelled out: a marker may stand only around it. */
const MAILBOX = /^[^\p{L}\p{N}]*(?:mailto:|e-?mail:)?[\p{L}\p{N}._%+-]+@(?:[\p{L}\p{N}-]+\.)+[\p{L}\p{N}-]+[^\p{L}\p{N}/\\]*$/iu
/** What a mail client may turn into a link: a name with a top-level domain, with or without a scheme or a path, or an IPv4 address. */
const HOST = /[^\s.]\.\p{L}[\p{L}\p{M}]|\d{1,3}(?:\.\d{1,3}){3}/u

function foreignAddressProblems(part: string, words: string): string[] {
	const word = foreignAddress(words)
	if (word === undefined) return []
	const shown = word.replaceAll(NOTHING, '').replaceAll(MARKERS, '…').slice(0, 40)
	return [`${part} names an address of its own, ${shown}: write {{appUrl}} or an e-mail address, and a space after each full stop`]
}

/** Whether words with their values already in them name an address: a value may be one, or make one with the words around it. */
export function filledWordsNameAddress(text: string): boolean {
	return foreignAddress(text) !== undefined
}

/** The first of the marked `words` that is an address other than a mailbox. */
function foreignAddress(words: string): string | undefined {
	return words.replaceAll(INVISIBLE, NOTHING).normalize('NFKC').replaceAll('。', '.').split(/[\s,;]+/).find(namesAddress)
}

/** Whether one word is an address, with its values empty or a few letters. */
function namesAddress(word: string): boolean {
	const mailbox = word.length <= MAX_MAILBOX_WORD && MAILBOX.test(word)
	return ['', 'xx'].some((value) => {
		const filled = word.replaceAll(NOTHING, '').replaceAll(MARKERS, value)
		return /[/\\]{2}/.test(filled) || (!mailbox && HOST.test(filled))
	})
}

/** The elements that do not break a line: a reader sees the words on both sides of their tags as one. */
const INLINE_ELEMENTS: readonly string[] = ['a', 'b', 'em', 'i', 'span', 'strong', 'u']

/** The marked words of an HTML body, a line break where an element breaks the line. */
function htmlWords(tokens: readonly MailHtmlToken[]): string {
	return tokens.map((token) => {
		if (token.kind !== 'text') return INLINE_ELEMENTS.includes(token.name) ? NOTHING : '\n'
		return markedWords(token.text).replaceAll(/&(#?)([A-Za-z0-9]+);/g, (_, numeric: string, name: string) => referenced(numeric, name))
	}).join('')
}

const NAMED_REFERENCES: ReadonlyMap<string, string> = new Map([
	['amp', '&'],
	['apos', "'"],
	['bdquo', '„'],
	['bsol', '\\'],
	['colon', ':'],
	['commat', '@'],
	['gt', '>'],
	['hellip', '…'],
	['laquo', '«'],
	['ldquo', '“'],
	['lsquo', '‘'],
	['lt', '<'],
	['mdash', '—'],
	['nbsp', '\u00a0'],
	['ndash', '–'],
	['period', '.'],
	['quot', '"'],
	['raquo', '»'],
	['rdquo', '”'],
	['rsquo', '’'],
	['sbquo', '‚'],
	['sol', '/'],
])

/** The character a reference stands for, or `VALUE` for a name not listed and a number that is no character. */
function referenced(numeric: string, name: string): string {
	if (numeric === '') return NAMED_REFERENCES.get(name) ?? VALUE
	const code = /^x/i.test(name) ? Number.parseInt(name.slice(1), 16) : Number.parseInt(name, 10)
	// HTML reads 0 and 128–159 as characters that are seen, not as the control characters of those numbers.
	return code === 0 || (code >= 0x80 && code <= 0x9f) || code > 0x10ffff ? VALUE : String.fromCodePoint(code).replaceAll(MARKERS, VALUE)
}

function placeholderProblems(kind: MessageKind, part: string, value: string): string[] {
	const allowed: readonly string[] = MAIL_PLACEHOLDERS[kind]
	const problems: string[] = []
	for (const [, name = ''] of value.matchAll(PLACEHOLDER)) {
		if (!allowed.includes(name)) {
			problems.push(
				`${part} names {{${name.slice(0, 40)}}}, which the ${kind} message does not fill (allowed: ${allowed.map((key) => `{{${key}}}`).join(', ')})`,
			)
		}
	}
	if (value.replaceAll(PLACEHOLDER, '').includes('{{')) problems.push(`${part} has a {{ that opens no placeholder`)
	return problems
}

/** `template` with each placeholder replaced by its value; a name without a value becomes empty. */
export function fillMailTemplate(template: string, values: Readonly<Record<string, string>>): string {
	return template.replaceAll(PLACEHOLDER, (_, name: string) => values[name] ?? '')
}
