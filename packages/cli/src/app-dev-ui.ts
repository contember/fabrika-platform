// What `fabrika app dev` shows a person: the caller picker page, one mail a job or the stand-in IAM sent, and the toolbar script it injects
// into every SPA page. All are self-contained (no font, no CDN) and take their colors from `--fd-*` custom properties, light and dark.
// Every value here comes from the seed, the vocabulary or the request, so the page escapes it and the script only ever
// sets `textContent` and `href`.

import type { DevMail, SentInvitation } from '@fabrika/app/testing'
import type { Locale, RenderedMessage } from '@fabrika/auth-core'

/** A label beside a caller: a role it holds (with the scope value it holds it in), or that it is external. */
export interface Badge {
	readonly text: string
	readonly tone: 'role' | 'external'
}

/** Who the browser is now, as the picker's header and the toolbar's pill name it. */
export interface CurrentView {
	readonly name: string
	readonly badges: readonly Badge[]
}

export interface PersonaView {
	readonly name: string
	readonly description: string | null
	readonly email: string
	readonly badges: readonly Badge[]
	readonly href: string
	readonly current: boolean
}

/** A role of the vocabulary: chosen with one link when it is app-wide, or with a scope value of its dimension. */
export interface RoleView {
	readonly role: string
	/** The role's declared label; null when people read its key. */
	readonly label: string | null
	readonly grants: readonly string[]
	readonly external: boolean
	readonly choose:
		| { readonly kind: 'app'; readonly href: string }
		| {
			readonly kind: 'member'
			readonly action: string
			readonly next: string
			readonly dimension: string
			readonly values: readonly { readonly value: string; readonly label: string }[]
		}
}

export interface LinkView {
	readonly title: string
	readonly description: string | null
	readonly href: string
}

/** An invitation's state, or how a job's message ended: `sent` when the transport accepted it. */
export type MailStatus = SentInvitation['status'] | 'sent' | 'not_sent' | 'unknown'

/** A link a row offers: accept an invitation, continue as its invitee, open a message. */
export interface MailAction {
	readonly label: string
	readonly href: string
}

export interface MailView {
	readonly to: string
	/** The subject the addressee reads: an invitation's in the language IAM writes it in. */
	readonly subject: string
	/** The language the subject is written in when it is not the page's (an invitation's `mailLocale`); otherwise `null`. */
	readonly subjectLocale: Locale | null
	/** One more line of what it is: an invitation's role, scope value and language; `null` for a job's message. */
	readonly note: string | null
	/** When it was sent, in ms: an invitation's latest send, or a job's handoff. */
	readonly at: number
	/** The key the job passed; `null` for an invitation. */
	readonly key: string | null
	readonly status: MailStatus
	/** The transport's refusal code (`provider_rejected`) when it did not accept; otherwise `null`. */
	readonly answer: string | null
	/** The row's links, the main one first: the toolbar offers that one only. */
	readonly actions: readonly MailAction[]
}

/** A request the application sent to the dev outbox. */
export interface OutboxView {
	readonly to: string
	readonly subject: string
	readonly href: string
}

export const MAX_MAIL_ROWS = 200

/** Newest first, at most `MAX_MAIL_ROWS`. On equal times, the row given later comes first. */
export function newestMail(rows: readonly MailView[]): MailView[] {
	return rows.map((row, index) => ({ row, index }))
		.sort((left, right) => right.row.at - left.row.at || right.index - left.index)
		.slice(0, MAX_MAIL_ROWS)
		.map(({ row }) => row)
}

export interface DevView {
	readonly locale: Locale
	/** The application's display name, or its id. */
	readonly title: string
	readonly current: CurrentView | null
	readonly personas: readonly PersonaView[]
	readonly roles: readonly RoleView[]
	readonly anonymousHref: string
	readonly links: readonly LinkView[]
	readonly mail: readonly MailView[]
	readonly outbox: readonly OutboxView[]
	readonly pickerHref: string
}

interface Strings {
	readonly preview: string
	readonly choose: string
	readonly lede: string
	readonly now: string
	readonly nobody: string
	readonly personas: string
	readonly noPersonas: string
	readonly another: string
	readonly appWide: string
	readonly inScope: (dimension: string) => string
	readonly external: string
	readonly use: string
	readonly scopePlaceholder: (dimension: string) => string
	readonly anonymous: string
	readonly anonymousText: string
	readonly anonymousButton: string
	readonly links: string
	readonly linksText: string
	readonly openLink: string
	readonly mail: string
	readonly mailText: string
	readonly noMail: string
	readonly invitation: (role: string, scope: string) => string
	readonly accept: string
	readonly continueAs: string
	readonly openMessage: string
	readonly status: Readonly<Record<MailStatus, string>>
	readonly to: string
	readonly subject: string
	readonly key: string
	readonly transportKey: string
	readonly sentAt: string
	readonly language: string
	readonly state: string
	readonly answer: string
	readonly fromName: string
	readonly replyTo: string
	readonly text: string
	readonly html: string
	readonly noHtml: string
	readonly outbox: string
	readonly outboxText: string
	readonly noOutbox: string
	readonly picker: string
	readonly close: string
	readonly back: string
}

const STRINGS: Readonly<Record<Locale, Strings>> = {
	en: {
		preview: 'Development preview',
		choose: 'Choose who you are',
		lede: 'Each choice is a caller of the stand-in IAM. The data lives in a throwaway schema and is gone when app dev stops.',
		now: 'You are',
		nobody: 'Nobody (anonymous)',
		personas: 'Personas',
		noPersonas: 'The seed made no personas. Return them from dev/seed.ts.',
		another: 'Another role',
		appWide: 'app-wide',
		inScope: (dimension) => `in one ${dimension}`,
		external: 'external',
		use: 'Use',
		scopePlaceholder: (dimension) => `${dimension} value`,
		anonymous: 'Anonymous',
		anonymousText: 'A page that needs a sign-in brings you back here.',
		anonymousButton: 'Continue anonymously',
		links: 'Link pages',
		linksText: 'Each opens as the holder of a link the application issued.',
		openLink: 'Open as link holder',
		mail: 'Mail',
		mailText: "The invitations the stand-in IAM would have e-mailed, and the mail the application's jobs sent.",
		noMail: 'Nothing has been sent yet.',
		invitation: (role, scope) => `Invitation: ${role} in ${scope}`,
		accept: 'Accept invitation',
		continueAs: 'Continue as this person',
		openMessage: 'Open the message',
		status: {
			open: 'waiting',
			accepted: 'accepted',
			cancelled: 'cancelled',
			expired: 'expired',
			sent: 'sent',
			not_sent: 'not sent',
			unknown: 'may have been sent',
		},
		to: 'To',
		subject: 'Subject',
		key: 'Key',
		transportKey: 'Transport key',
		sentAt: 'Sent',
		language: 'Language',
		state: 'State',
		answer: 'Transport answer',
		fromName: 'From name',
		replyTo: 'Reply to',
		text: 'Text',
		html: 'HTML',
		noHtml: 'The message has no HTML part.',
		outbox: 'Dev outbox',
		outboxText: 'The requests the application sent to the dev outbox, newest first.',
		noOutbox: 'Nothing has reached the dev outbox yet.',
		picker: 'Choose another caller',
		close: 'Close',
		back: 'Back to the picker',
	},
	cs: {
		preview: 'Vývojový náhled',
		choose: 'Vyberte, kdo jste',
		lede: 'Každá volba je volající zástupného IAM. Data leží v dočasném schématu a zmizí, když app dev skončí.',
		now: 'Jste',
		nobody: 'Nikdo (anonymně)',
		personas: 'Persony',
		noPersonas: 'Seed nevytvořil žádné persony. Vraťte je z dev/seed.ts.',
		another: 'Jiná role',
		appWide: 'v celé aplikaci',
		inScope: (dimension) => `v jedné hodnotě ${dimension}`,
		external: 'externí',
		use: 'Použít',
		scopePlaceholder: (dimension) => `hodnota ${dimension}`,
		anonymous: 'Anonymně',
		anonymousText: 'Stránka, která vyžaduje přihlášení, vás vrátí sem.',
		anonymousButton: 'Pokračovat anonymně',
		links: 'Stránky přes odkaz',
		linksText: 'Každá se otevře jako držitel odkazu, který aplikace vydala.',
		openLink: 'Otevřít jako držitel odkazu',
		mail: 'Pošta',
		mailText: 'Pozvánky, které by zástupný IAM odeslal e-mailem, a pošta, kterou odeslaly úlohy aplikace.',
		noMail: 'Zatím nebylo nic odesláno.',
		invitation: (role, scope) => `Pozvánka: ${role} v ${scope}`,
		accept: 'Přijmout pozvánku',
		continueAs: 'Pokračovat jako tato osoba',
		openMessage: 'Otevřít zprávu',
		status: {
			open: 'čeká',
			accepted: 'přijata',
			cancelled: 'zrušena',
			expired: 'vypršela',
			sent: 'odesláno',
			not_sent: 'neodesláno',
			unknown: 'možná odesláno',
		},
		to: 'Komu',
		subject: 'Předmět',
		key: 'Klíč',
		transportKey: 'Klíč transportu',
		sentAt: 'Odesláno',
		language: 'Jazyk',
		state: 'Stav',
		answer: 'Odpověď transportu',
		fromName: 'Jméno odesílatele',
		replyTo: 'Odpovědět na',
		text: 'Text',
		html: 'HTML',
		noHtml: 'Zpráva nemá část HTML.',
		outbox: 'Vývojová schránka',
		outboxText: 'Požadavky, které aplikace poslala do vývojové schránky, od nejnovějšího.',
		noOutbox: 'Do vývojové schránky zatím nic nedorazilo.',
		picker: 'Vybrat jiného volajícího',
		close: 'Zavřít',
		back: 'Zpět na výběr',
	},
	uk: {
		preview: 'Попередній перегляд для розробки',
		choose: 'Виберіть, ким ви є',
		lede:
			'Кожен варіант визначає, від чийого імені ви звертаєтеся до тестового IAM. Дані зберігаються в тимчасовій схемі й зникають, коли app dev завершується.',
		now: 'Ви',
		nobody: 'Ніхто (анонімно)',
		personas: 'Персони',
		noPersonas: 'Seed не створив жодної персони. Поверніть їх із dev/seed.ts.',
		another: 'Інша роль',
		appWide: 'у всьому застосунку',
		inScope: (dimension) => `в одному значенні ${dimension}`,
		external: 'зовнішній',
		use: 'Використати',
		scopePlaceholder: (dimension) => `значення ${dimension}`,
		anonymous: 'Анонімно',
		anonymousText: 'Сторінка, що потребує входу, поверне вас сюди.',
		anonymousButton: 'Продовжити анонімно',
		links: 'Сторінки за посиланням',
		linksText: 'Кожна відкривається від імені власника посилання, яке видав застосунок.',
		openLink: 'Відкрити як власник посилання',
		mail: 'Пошта',
		mailText: 'Запрошення, які тестовий IAM надіслав би електронною поштою, і листи, які надіслали завдання застосунку.',
		noMail: 'Ще нічого не надіслано.',
		invitation: (role, scope) => `Запрошення: ${role} у ${scope}`,
		accept: 'Прийняти запрошення',
		continueAs: 'Продовжити як ця особа',
		openMessage: 'Відкрити лист',
		status: {
			open: 'очікує',
			accepted: 'прийнято',
			cancelled: 'скасовано',
			expired: 'термін минув',
			sent: 'надіслано',
			not_sent: 'не надіслано',
			unknown: 'можливо, надіслано',
		},
		to: 'Кому',
		subject: 'Тема',
		key: 'Ключ',
		transportKey: 'Ключ транспорту',
		sentAt: 'Надіслано',
		language: 'Мова',
		state: 'Стан',
		answer: 'Відповідь транспорту',
		fromName: 'Ім’я відправника',
		replyTo: 'Адреса для відповіді',
		text: 'Текст',
		html: 'HTML',
		noHtml: 'Лист не має частини HTML.',
		outbox: 'Скринька розробки',
		outboxText: 'Запити, які застосунок надіслав до скриньки розробки, від найновішого.',
		noOutbox: 'До скриньки розробки ще нічого не надійшло.',
		picker: 'Вибрати інший варіант',
		close: 'Закрити',
		back: 'Назад до вибору',
	},
}

export const stringsOf = (locale: Locale): Strings => STRINGS[locale]

const timeOf = (locale: Locale, at: number): string => new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle: 'medium' }).format(at)

/** The palette: neutral greys and one accent, redefined for a dark color scheme. */
const TOKENS = `
	--fd-bg: #f6f6f4;
	--fd-surface: #ffffff;
	--fd-surface-2: #f1f1ee;
	--fd-border: #e2e2dd;
	--fd-border-strong: #cdcdc6;
	--fd-text: #1d1d1b;
	--fd-muted: #686862;
	--fd-accent: #3f51b5;
	--fd-accent-soft: #e9ebf8;
	--fd-on-accent: #ffffff;
	--fd-ring: rgba(63, 81, 181, 0.35);
	--fd-warn: #8a5a00;
	--fd-warn-soft: #fbf0db;
	--fd-shadow: 0 1px 2px rgba(20, 20, 18, 0.06), 0 8px 24px rgba(20, 20, 18, 0.1);
	--fd-font: system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
	--fd-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
`
const DARK_TOKENS = `
	--fd-bg: #131312;
	--fd-surface: #1c1c1b;
	--fd-surface-2: #252524;
	--fd-border: #2f2f2d;
	--fd-border-strong: #42423f;
	--fd-text: #ecece8;
	--fd-muted: #a2a29b;
	--fd-accent: #93a0f2;
	--fd-accent-soft: rgba(147, 160, 242, 0.14);
	--fd-on-accent: #131312;
	--fd-ring: rgba(147, 160, 242, 0.4);
	--fd-warn: #e9bb66;
	--fd-warn-soft: rgba(233, 187, 102, 0.13);
	--fd-shadow: 0 1px 2px rgba(0, 0, 0, 0.4), 0 8px 28px rgba(0, 0, 0, 0.45);
`

const PICKER_CSS = `
:root {${TOKENS}	color-scheme: light dark;
}
@media (prefers-color-scheme: dark) {
	:root {${DARK_TOKENS}	}
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--fd-bg); color: var(--fd-text); font: 15px/1.5 var(--fd-font); -webkit-font-smoothing: antialiased; }
a { color: inherit; }
.bar { border-bottom: 1px solid var(--fd-border); background: var(--fd-surface); }
.bar-inner, main { max-width: 960px; margin: 0 auto; padding-left: 16px; padding-right: 16px; }
.bar-inner { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 52px; flex-wrap: wrap; padding-top: 8px; padding-bottom: 8px; }
.brand { display: inline-flex; align-items: center; gap: 8px; font-size: 13px; font-weight: 600; letter-spacing: 0.01em; }
.dot { width: 8px; height: 8px; border-radius: 50%; background: var(--fd-accent); flex: none; }
.brand .tag { color: var(--fd-muted); font-weight: 500; }
.now { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 13px; color: var(--fd-muted); }
.now strong { color: var(--fd-text); font-weight: 600; }
main { padding-top: 40px; padding-bottom: 72px; }
h1 { margin: 0; font-size: 28px; line-height: 1.2; font-weight: 650; letter-spacing: -0.01em; }
.lede { margin: 8px 0 0; color: var(--fd-muted); max-width: 640px; }
section { margin-top: 40px; }
h2 { margin: 0 0 4px; font-size: 13px; font-weight: 600; letter-spacing: 0.06em; text-transform: uppercase; color: var(--fd-muted); }
.hint { margin: 0 0 14px; font-size: 14px; color: var(--fd-muted); }
h2 + .grid, h2 + .rows { margin-top: 14px; }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(250px, 1fr)); gap: 12px; }
.card { display: flex; flex-direction: column; gap: 4px; padding: 16px; border: 1px solid var(--fd-border); border-radius: 12px; background: var(--fd-surface); color: inherit; text-decoration: none; transition: border-color 0.15s, box-shadow 0.15s; }
.card:hover { border-color: var(--fd-border-strong); }
.card[aria-current='true'] { border-color: var(--fd-accent); box-shadow: inset 0 0 0 1px var(--fd-accent); }
.card .name { font-weight: 600; font-size: 16px; }
.card .email { font-size: 13px; color: var(--fd-muted); overflow-wrap: anywhere; }
.card .desc { margin-top: 4px; font-size: 14px; }
.card .cta { margin-top: 10px; font-size: 13px; font-weight: 600; color: var(--fd-accent); }
.badges { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
.badge { display: inline-flex; align-items: center; height: 22px; padding: 0 9px; border-radius: 999px; font-size: 12px; font-weight: 500; background: var(--fd-surface-2); color: var(--fd-muted); border: 1px solid var(--fd-border); white-space: nowrap; }
.badge.role { background: var(--fd-accent-soft); color: var(--fd-accent); border-color: transparent; }
.badge.external { background: var(--fd-warn-soft); color: var(--fd-warn); border-color: transparent; }
.rows { border: 1px solid var(--fd-border); border-radius: 12px; background: var(--fd-surface); overflow: hidden; }
.row { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; padding: 12px 16px; margin: 0; }
.row + .row { border-top: 1px solid var(--fd-border); }
.row .role { font-weight: 600; min-width: 96px; }
.row .meta { flex: 1 1 220px; display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-size: 13px; color: var(--fd-muted); }
.row .meta .grants { font-family: var(--fd-mono); font-size: 12px; overflow-wrap: anywhere; }
.row .control { display: flex; gap: 8px; align-items: center; }
.row .meta.stack { flex-direction: column; align-items: flex-start; gap: 2px; }
.actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 24px; }
.subject { font-weight: 600; color: var(--fd-text); font-size: 15px; }
.to { font-size: 13px; color: var(--fd-muted); overflow-wrap: anywhere; }
input { font: inherit; font-size: 14px; height: 34px; padding: 0 10px; width: 200px; border: 1px solid var(--fd-border-strong); border-radius: 8px; background: var(--fd-bg); color: var(--fd-text); }
input::placeholder { color: var(--fd-muted); }
.button { display: inline-flex; align-items: center; justify-content: center; height: 34px; padding: 0 14px; border-radius: 8px; border: 1px solid var(--fd-accent); background: var(--fd-accent); color: var(--fd-on-accent); font: inherit; font-size: 14px; font-weight: 600; text-decoration: none; cursor: pointer; white-space: nowrap; }
.button.quiet { background: transparent; color: var(--fd-text); border-color: var(--fd-border-strong); }
.button.quiet:hover { background: var(--fd-surface-2); }
.empty { padding: 16px; border: 1px dashed var(--fd-border-strong); border-radius: 12px; color: var(--fd-muted); font-size: 14px; }
.mono { font-family: var(--fd-mono); font-size: 12px; overflow-wrap: anywhere; }
.fields { display: grid; grid-template-columns: max-content 1fr; gap: 6px 16px; margin: 24px 0 0; padding: 16px; border: 1px solid var(--fd-border); border-radius: 12px; background: var(--fd-surface); font-size: 14px; }
.fields dt { color: var(--fd-muted); }
.fields dd { margin: 0; overflow-wrap: anywhere; }
pre.text { margin: 14px 0 0; padding: 16px; border: 1px solid var(--fd-border); border-radius: 12px; background: var(--fd-surface); font: 13px/1.5 var(--fd-mono); white-space: pre-wrap; overflow-wrap: anywhere; }
iframe.mail-html { display: block; width: 100%; min-height: 420px; margin-top: 14px; border: 1px solid var(--fd-border-strong); border-radius: 12px; background: #ffffff; }
a:focus-visible, button:focus-visible, input:focus-visible { outline: none; box-shadow: 0 0 0 3px var(--fd-ring); border-color: var(--fd-accent); }
@media (max-width: 560px) {
	main { padding-top: 28px; }
	h1 { font-size: 24px; }
	.row .control { flex: 1 1 100%; }
	.row .control input { flex: 1; width: auto; min-width: 0; }
	.fields { grid-template-columns: 1fr; }
}
`

const escapeHtml = (text: string): string =>
	text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;')

const badges = (list: readonly Badge[]): string =>
	list.length === 0
		? ''
		: `<div class="badges">${list.map((badge) => `<span class="badge ${badge.tone}">${escapeHtml(badge.text)}</span>`).join('')}</div>`

/** The `lang` attribute of text written in `locale` on a page in another language; none when they agree. */
const langOf = (page: Locale, locale: Locale | null): string => (locale === null || locale === page ? '' : ` lang="${locale}"`)

function page(view: Pick<DevView, 'locale' | 'title' | 'current'>, heading: string, body: string, headingLocale: Locale | null = null): string {
	const text = stringsOf(view.locale)
	const now = view.current === null
		? `<span>${escapeHtml(text.now)}:</span> <strong>${escapeHtml(text.nobody)}</strong>`
		: `<span>${escapeHtml(text.now)}:</span> <strong>${escapeHtml(view.current.name)}</strong>${
			view.current.badges.map((badge) => `<span class="badge ${badge.tone}">${escapeHtml(badge.text)}</span>`).join('')
		}`
	return `<!doctype html>
<html lang="${view.locale}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(view.title)} · ${escapeHtml(text.preview)}</title>
<style>${PICKER_CSS}</style>
</head>
<body>
<header class="bar"><div class="bar-inner"><span class="brand"><span class="dot"></span>fabrika app dev <span class="tag">${
		escapeHtml(text.preview)
	}</span></span><span class="now">${now}</span></div></header>
<main>
<h1${langOf(view.locale, headingLocale)}>${escapeHtml(heading)}</h1>
${body}
</main>
</body>
</html>
`
}

function personaCard(persona: PersonaView): string {
	return `<a class="card" href="${escapeHtml(persona.href)}" aria-current="${persona.current ? 'true' : 'false'}"><span class="name">${
		escapeHtml(persona.name)
	}</span><span class="email">${escapeHtml(persona.email)}</span>${
		persona.description === null ? '' : `<span class="desc">${escapeHtml(persona.description)}</span>`
	}${badges(persona.badges)}</a>`
}

function roleRow(role: RoleView, text: Strings): string {
	const meta = [
		`${role.label === null ? '' : `${role.role} · `}${role.choose.kind === 'app' ? text.appWide : text.inScope(role.choose.dimension)}`,
		...(role.external ? [`<span class="badge external">${escapeHtml(text.external)}</span>`] : []),
	]
	const describe = `<span class="role">${escapeHtml(role.label ?? role.role)}</span><span class="meta"><span>${escapeHtml(meta[0] ?? '')}</span>${
		meta.slice(1).join('')
	}<span class="grants">${escapeHtml(role.grants.join(', '))}</span></span>`
	if (role.choose.kind === 'app') {
		return `<div class="row">${describe}<span class="control"><a class="button quiet" href="${escapeHtml(role.choose.href)}">${
			escapeHtml(text.use)
		}</a></span></div>`
	}
	const list = `values-${role.role.replaceAll(/[^A-Za-z0-9_-]/g, '_')}`
	const options = role.choose.values.map((value) => `<option value="${escapeHtml(value.value)}">${escapeHtml(value.label)}</option>`).join('')
	return `<form class="row" method="get" action="${
		escapeHtml(role.choose.action)
	}">${describe}<span class="control"><input type="hidden" name="role" value="${escapeHtml(role.role)}"><input type="hidden" name="next" value="${
		escapeHtml(role.choose.next)
	}"><input name="scope" required maxlength="200" list="${list}" aria-label="${
		escapeHtml(text.scopePlaceholder(role.choose.dimension))
	}" placeholder="${
		escapeHtml(text.scopePlaceholder(role.choose.dimension))
	}"><datalist id="${list}">${options}</datalist><button class="button quiet" type="submit">${escapeHtml(text.use)}</button></span></form>`
}

const actionButton = (action: MailAction | null): string =>
	action === null ? '' : `<span class="control"><a class="button quiet" href="${escapeHtml(action.href)}">${escapeHtml(action.label)}</a></span>`

function mailRows(mail: readonly MailView[], text: Strings, locale: Locale): string {
	if (mail.length === 0) return `<div class="empty">${escapeHtml(text.noMail)}</div>`
	return `<div class="rows">${
		mail.map((item) => {
			const when = [...(item.key === null ? [] : [item.key]), timeOf(locale, item.at)].join(' · ')
			return `<div class="row"><span class="meta stack"><span class="subject"${langOf(locale, item.subjectLocale)}>${escapeHtml(item.subject)}</span>${
				item.note === null ? '' : `<span class="to">${escapeHtml(item.note)}</span>`
			}<span class="to">${escapeHtml(text.to)}: ${escapeHtml(item.to)}</span><span class="to">${escapeHtml(when)}</span></span><span class="badge">${
				escapeHtml(text.status[item.status])
			}</span>${item.answer === null ? '' : `<span class="mono">${escapeHtml(item.answer)}</span>`}${item.actions.map(actionButton).join('')}</div>`
		}).join('')
	}</div>`
}

function outboxRows(outbox: readonly OutboxView[], text: Strings): string {
	return `<div class="rows">${
		outbox.map((item) =>
			`<div class="row"><span class="meta stack"><span class="subject">${escapeHtml(item.subject)}</span><span class="to">${escapeHtml(text.to)}: ${
				escapeHtml(item.to)
			}</span></span>${actionButton({ label: text.openMessage, href: item.href })}</div>`
		).join('')
	}</div>`
}

/** The picker: the personas, another role, anonymous, the link pages, the mail IAM and the jobs sent, and the dev outbox. */
export function pickerPage(view: DevView): string {
	const text = stringsOf(view.locale)
	const personas = view.personas.length === 0
		? `<div class="empty">${escapeHtml(text.noPersonas)}</div>`
		: `<div class="grid">${view.personas.map(personaCard).join('')}</div>`
	const links = view.links.length === 0
		? ''
		: `<section aria-labelledby="links"><h2 id="links">${escapeHtml(text.links)}</h2><p class="hint">${
			escapeHtml(text.linksText)
		}</p><div class="grid">${
			view.links.map((link) =>
				`<a class="card" href="${escapeHtml(link.href)}"><span class="name">${escapeHtml(link.title)}</span>${
					link.description === null ? '' : `<span class="desc">${escapeHtml(link.description)}</span>`
				}<span class="cta">${escapeHtml(text.openLink)} →</span></a>`
			).join('')
		}</div></section>`
	const outbox = view.outbox.length === 0
		? ''
		: `<section aria-labelledby="outbox"><h2 id="outbox">${escapeHtml(text.outbox)}</h2><p class="hint">${escapeHtml(text.outboxText)}</p>${
			outboxRows(view.outbox, text)
		}</section>`
	const body = `<p class="lede">${escapeHtml(text.lede)}</p>
<section aria-labelledby="personas"><h2 id="personas">${escapeHtml(text.personas)}</h2>${personas}</section>
<section aria-labelledby="roles"><h2 id="roles">${escapeHtml(text.another)}</h2><div class="rows">${
		view.roles.map((role) => roleRow(role, text)).join('')
	}</div></section>
<section aria-labelledby="anonymous"><h2 id="anonymous">${escapeHtml(text.anonymous)}</h2><p class="hint">${
		escapeHtml(text.anonymousText)
	}</p><a class="button quiet" href="${escapeHtml(view.anonymousHref)}">${escapeHtml(text.anonymousButton)}</a></section>
${links}
<section aria-labelledby="mail"><h2 id="mail">${escapeHtml(text.mail)}</h2><p class="hint">${escapeHtml(text.mailText)}</p>${
		mailRows(view.mail, text, view.locale)
	}</section>
${outbox}`
	return page(view, `${view.title}: ${text.choose.toLowerCase()}`, body)
}

/** A refusal of a dev route, with the way back to the picker. */
export function noticePage(view: Pick<DevView, 'locale' | 'title' | 'current' | 'pickerHref'>, heading: string, message: string): string {
	const text = stringsOf(view.locale)
	return page(
		view,
		heading,
		`<p class="lede">${escapeHtml(message)}</p><p class="actions"><a class="button" href="${escapeHtml(view.pickerHref)}">${
			escapeHtml(text.back)
		}</a></p>`,
	)
}

/**
 * One message: its fields, its text, and its HTML in a frame that runs no script, has no origin and submits nothing. The
 * frame's document inherits the page's policy (`default-src 'none'`), so it loads nothing, and a link in it opens
 * nothing, so what the message offers is a button beside the way back. `messageLocale` is the message's language when it
 * is not the page's.
 */
function messagePage(
	view: Pick<DevView, 'locale' | 'title' | 'current' | 'pickerHref'>,
	subject: string,
	fields: readonly (readonly [string, string | null])[],
	message: { readonly text: string; readonly html: string | null },
	actions: readonly MailAction[] = [],
	messageLocale: Locale | null = null,
): string {
	const text = stringsOf(view.locale)
	const lang = langOf(view.locale, messageLocale)
	const html = message.html === null
		? `<div class="empty">${escapeHtml(text.noHtml)}</div>`
		: `<iframe class="mail-html" sandbox="" referrerpolicy="no-referrer" title="${escapeHtml(text.html)}" srcdoc="${
			escapeHtml(message.html)
		}"></iframe>`
	return page(
		view,
		subject,
		`<p class="actions"><a class="button quiet" href="${escapeHtml(view.pickerHref)}">${escapeHtml(text.back)}</a>${
			actions.map((action) => `<a class="button quiet" href="${escapeHtml(action.href)}">${escapeHtml(action.label)}</a>`).join('')
		}</p>
<dl class="fields">${fields.map(([name, value]) => (value === null ? '' : `<dt>${escapeHtml(name)}</dt><dd>${escapeHtml(value)}</dd>`)).join('')}</dl>
<section aria-labelledby="text"><h2 id="text">${escapeHtml(text.text)}</h2><pre class="text"${lang}>${escapeHtml(message.text)}</pre></section>
<section aria-labelledby="html"><h2 id="html">${escapeHtml(text.html)}</h2>${html}</section>`,
		messageLocale,
	)
}

/** One message a job handed to the mail stand-in. */
export function mailPage(view: Pick<DevView, 'locale' | 'title' | 'current' | 'pickerHref'>, mail: DevMail): string {
	const text = stringsOf(view.locale)
	const status = mail.outcome === 'accepted' ? text.status.sent : text.status[mail.outcome]
	return messagePage(view, mail.subject, [
		[text.to, mail.to],
		[text.subject, mail.subject],
		[text.fromName, mail.fromName],
		[text.replyTo, mail.replyTo],
		[text.key, mail.key],
		[text.transportKey, mail.transportKey],
		[text.answer, mail.answer === 'accepted' ? status : `${status} · ${mail.answer}`],
		[text.sentAt, timeOf(view.locale, Date.parse(mail.at))],
	], mail)
}

/**
 * The e-mail the stand-in IAM would have sent for an invitation, as IAM writes it: in the language it chose
 * (`mailLocale`), from the application's template of that language or IAM's own wording. The page around it speaks the
 * application's language; only the message is the invitee's. `actions` are what its row offers (accept it, continue as
 * its invitee).
 */
export function invitationMailPage(
	view: Pick<DevView, 'locale' | 'title' | 'current' | 'pickerHref'>,
	invitation: SentInvitation,
	mail: RenderedMessage,
	actions: readonly MailAction[] = [],
): string {
	const text = stringsOf(view.locale)
	return messagePage(
		view,
		mail.subject,
		[
			[text.to, invitation.email],
			[text.subject, mail.subject],
			[text.language, invitation.mailLocale],
			[text.state, text.status[invitation.status]],
			[text.sentAt, timeOf(view.locale, invitation.sentAt * 1000)],
		],
		mail,
		actions,
		invitation.mailLocale,
	)
}

/** What the toolbar renders: its labels and the view, with every caller already put into words. */
export function toolbarState(view: DevView): unknown {
	const text = stringsOf(view.locale)
	const detail = (list: readonly Badge[]) => list.map((badge) => badge.text).join(', ')
	return {
		labels: {
			now: text.now,
			personas: text.personas,
			links: text.links,
			mail: text.mail,
			noMail: text.noMail,
			outbox: text.outbox,
			picker: text.picker,
			close: text.close,
			preview: text.preview,
		},
		title: view.title,
		current: view.current === null ? { name: text.nobody, detail: '' } : { name: view.current.name, detail: detail(view.current.badges) },
		personas: view.personas.map((persona) => ({ name: persona.name, detail: detail(persona.badges), href: persona.href, current: persona.current })),
		links: view.links.map((link) => ({ title: link.title, detail: link.description ?? '', href: link.href })),
		mail: view.mail.map((item) => ({
			subject: item.subject,
			detail: [...(item.note === null ? [] : [item.note]), `${text.to}: ${item.to}`, text.status[item.status]].join(' · '),
			action: item.actions[0] ?? null,
		})),
		outbox: view.outbox.map((item) => ({
			subject: item.subject,
			detail: `${text.to}: ${item.to}`,
			action: { label: text.openMessage, href: item.href },
		})),
		picker: view.pickerHref,
	}
}

const TOOLBAR_CSS = `
:host { all: initial; }
.fd { position: fixed; right: 16px; bottom: 16px; z-index: 2147483647; font: 13px/1.4 var(--fd-font); color: var(--fd-text); text-align: left; }
.pill { display: inline-flex; align-items: center; gap: 8px; max-width: min(360px, calc(100vw - 32px)); height: 36px; padding: 0 14px 0 12px; border-radius: 999px; border: 1px solid var(--fd-border); background: var(--fd-surface); color: var(--fd-text); box-shadow: var(--fd-shadow); font: inherit; cursor: pointer; }
.pill:hover { border-color: var(--fd-border-strong); }
.dot { width: 8px; height: 8px; border-radius: 50%; background: var(--fd-accent); flex: none; }
.who { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.what { color: var(--fd-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.panel { position: absolute; right: 0; bottom: 46px; width: 340px; max-width: calc(100vw - 32px); max-height: min(72vh, 600px); overflow: auto; background: var(--fd-surface); border: 1px solid var(--fd-border); border-radius: 14px; box-shadow: var(--fd-shadow); }
.panel[hidden] { display: none; }
.head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 12px 12px 12px 16px; border-bottom: 1px solid var(--fd-border); }
.head .title { font-weight: 600; font-size: 14px; }
.head .tag { display: block; font-size: 12px; color: var(--fd-muted); }
.close { width: 28px; height: 28px; border-radius: 8px; border: 1px solid transparent; background: transparent; color: var(--fd-muted); font: inherit; font-size: 18px; line-height: 1; cursor: pointer; }
.close:hover { background: var(--fd-surface-2); color: var(--fd-text); }
.section { padding: 10px 8px; }
.section + .section { border-top: 1px solid var(--fd-border); }
.label { padding: 2px 8px 6px; font-size: 11px; font-weight: 600; letter-spacing: 0.06em; text-transform: uppercase; color: var(--fd-muted); }
.item { display: flex; flex-direction: column; gap: 1px; padding: 8px; border-radius: 8px; color: var(--fd-text); text-decoration: none; }
a.item:hover { background: var(--fd-surface-2); }
.item[aria-current='true'] { background: var(--fd-accent-soft); }
.item .name { font-weight: 600; }
.item[aria-current='true'] .name { color: var(--fd-accent); }
.item .sub { font-size: 12px; color: var(--fd-muted); overflow-wrap: anywhere; }
.item .act { margin-top: 4px; font-size: 12px; font-weight: 600; color: var(--fd-accent); }
.empty { padding: 4px 8px 6px; color: var(--fd-muted); }
.more { display: block; margin-top: 2px; padding: 8px; border-radius: 8px; color: var(--fd-accent); font-weight: 600; text-decoration: none; }
.more:hover { background: var(--fd-surface-2); }
a:focus-visible, button:focus-visible { outline: none; box-shadow: 0 0 0 3px var(--fd-ring); }
`

/** The toolbar: a pill in the bottom corner, in a shadow root so neither the page's styles nor its layout meet it. */
export function toolbarScript(statePath: string): string {
	const css = `:host {${TOKENS}}\n@media (prefers-color-scheme: dark) { :host {${DARK_TOKENS}} }\n${TOOLBAR_CSS}`
	return `// fabrika app dev: the dev toolbar. Served by app dev only, never by the kit's tests or a deploy.
(() => {
	'use strict'
	if (document.querySelector('fabrika-dev-toolbar') !== null) return
	const CSS = ${JSON.stringify(css)}
	const STATE = ${JSON.stringify(statePath)}

	const node = (tag, className, text) => {
		const element = document.createElement(tag)
		if (className) element.className = className
		if (text !== undefined) element.textContent = text
		return element
	}
	const link = (href, className) => {
		const element = node('a', className)
		element.href = href
		return element
	}
	const section = (label) => {
		const element = node('div', 'section')
		element.append(node('div', 'label', label))
		return element
	}
	const entry = (href, name, sub, current) => {
		const element = href === null ? node('div', 'item') : link(href, 'item')
		element.append(node('span', 'name', name))
		if (sub) element.append(node('span', 'sub', sub))
		if (current) element.setAttribute('aria-current', 'true')
		return element
	}

	const mount = (state) => {
		const host = document.createElement('fabrika-dev-toolbar')
		const root = host.attachShadow({ mode: 'open' })
		const style = document.createElement('style')
		style.textContent = CSS
		const frame = node('div', 'fd')
		const pill = node('button', 'pill')
		pill.type = 'button'
		pill.setAttribute('aria-haspopup', 'true')
		pill.setAttribute('aria-expanded', 'false')
		pill.setAttribute('aria-label', 'fabrika app dev · ' + state.labels.now + ': ' + state.current.name)
		pill.append(node('span', 'dot'), node('span', 'who', state.current.name))
		if (state.current.detail) pill.append(node('span', 'what', state.current.detail))

		const panel = node('div', 'panel')
		panel.hidden = true
		panel.id = 'fabrika-dev-panel'
		panel.setAttribute('role', 'dialog')
		panel.setAttribute('aria-label', 'fabrika app dev')
		pill.setAttribute('aria-controls', panel.id)
		const head = node('div', 'head')
		const heading = node('div')
		heading.append(node('span', 'title', state.title), node('span', 'tag', 'fabrika app dev · ' + state.labels.preview))
		const close = node('button', 'close', '×')
		close.type = 'button'
		close.setAttribute('aria-label', state.labels.close)
		head.append(heading, close)
		panel.append(head)

		const personas = section(state.labels.personas)
		for (const persona of state.personas) personas.append(entry(persona.href, persona.name, persona.detail, persona.current))
		const more = link(state.picker, 'more')
		more.textContent = state.labels.picker + ' →'
		personas.append(more)
		panel.append(personas)

		if (state.links.length > 0) {
			const links = section(state.labels.links)
			for (const item of state.links) links.append(entry(item.href, item.title, item.detail, false))
			panel.append(links)
		}

		const mail = section(state.labels.mail)
		if (state.mail.length === 0) mail.append(node('div', 'empty', state.labels.noMail))
		const message = (item) => {
			const element = entry(item.action === null ? null : item.action.href, item.subject, item.detail, false)
			if (item.action !== null) element.append(node('span', 'act', item.action.label + ' →'))
			return element
		}
		for (const item of state.mail) mail.append(message(item))
		panel.append(mail)

		if (state.outbox.length > 0) {
			const outbox = section(state.labels.outbox)
			for (const item of state.outbox) outbox.append(message(item))
			panel.append(outbox)
		}

		const open = (opened) => {
			panel.hidden = !opened
			pill.setAttribute('aria-expanded', String(opened))
		}
		pill.addEventListener('click', () => open(panel.hidden))
		close.addEventListener('click', () => {
			open(false)
			pill.focus()
		})
		document.addEventListener('keydown', (event) => {
			if (event.key === 'Escape' && !panel.hidden) {
				open(false)
				pill.focus()
			}
		})
		document.addEventListener('pointerdown', (event) => {
			if (!panel.hidden && !event.composedPath().includes(host)) open(false)
		})
		frame.append(panel, pill)
		root.append(style, frame)
		document.documentElement.append(host)
	}

	const start = async () => {
		const next = location.pathname + location.search
		const response = await fetch(STATE + '?next=' + encodeURIComponent(next), { credentials: 'same-origin', headers: { Accept: 'application/json' } })
		if (response.ok) mount(await response.json())
	}
	const run = () => {
		start().catch(() => {})
	}
	if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run)
	else run()
})()
`
}

/** `html` with the toolbar's script tag before its `</body>`, or at its end when it has none. */
export function withToolbar(html: string, scriptPath: string): string {
	const tag = `<script src="${escapeHtml(scriptPath)}" defer></script>`
	const at = html.toLowerCase().lastIndexOf('</body>')
	return at < 0 ? `${html}${tag}` : `${html.slice(0, at)}${tag}${html.slice(at)}`
}
