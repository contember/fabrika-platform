import { IAM_APP } from '../admin/router'
import { type AppPresentation } from '../app-presentation'
import { openMailSignIns, sessionAllowed, sessionUsable } from '../auth'
import { type Catalog } from '../catalog'
import type { SignedInSessionRow } from '../db'
import { escapeHtml, utc } from '../html'
import type { AuditEventInput } from '../repositories/audit'
import { unixNow } from '../repositories/sql'
import type { Services } from '../services'
import type { CurrentLogin } from './sessions'

/** The most sign-ins the page lists: this one, then the ones last visited. */
export const ACCOUNT_SIGN_INS_SHOWN = 50

const DAY_SECONDS = 24 * 60 * 60

/**
 * What a form of the section did: `none` for a form of another section, `sign_in_ended` for an id that is no live sign-in of
 * the person's, `self` where the browser that asked is signed out too.
 */
export type SignInsEnded = 'none' | 'self' | 'signed_out' | 'signed_out_elsewhere' | 'sign_in_ended'

/**
 * End the sign-ins a form of the section names: one by id, all but this browser's, or all. Ending one ends its app sessions
 * and OAuth grants with it (ADR-0022). Ending the others or all ends the sign-in mails still open too, so one that somebody
 * else can read opens nothing afterwards.
 */
export async function endOwnSignIns(services: Services, login: CurrentLogin, form: URLSearchParams, requestId: string): Promise<SignInsEnded> {
	const { sessions } = services.repositories
	const { principal, session: current } = login
	const record = (event: Pick<AuditEventInput, 'action' | 'resourceType' | 'resourceId' | 'metadata'>): AuditEventInput => ({
		requestId,
		principalId: principal.id,
		principalLabel: principal.id,
		app: IAM_APP,
		...event,
	})
	const all = (scope: 'all' | 'others') =>
		record({ action: 'iam.session.revoke_all', resourceType: 'principal', resourceId: principal.id, metadata: { reason: 'owner', scope } })
	switch (form.get('sign_out')) {
		case 'all':
			await sessions.revokeSessionsForPrincipal(principal.id, all('all'), [await openMailSignIns(services, principal)])
			return 'self'
		case 'others':
			await sessions.revokeOtherSessions(principal.id, current.id, all('others'), [await openMailSignIns(services, principal)])
			return 'signed_out_elsewhere'
	}
	const id = form.get('session')
	if (id === null) return 'none'
	// Said the same of another person's sign-in, of an app session, of no session at all and of one that ended and is gone.
	if (!await sessions.isOwnSignIn(id, principal.id)) return 'sign_in_ended'
	const ended = await sessions.revokeSessionById(
		id,
		record({ action: 'iam.session.revoke', resourceType: 'session', resourceId: id, metadata: { principalId: principal.id, reason: 'owner' } }),
	)
	return id === current.id ? 'self' : ended ? 'signed_out' : 'sign_in_ended'
}

/** Where the person is signed in: the logins that still work, this browser's first. `action` is the page's own address. */
export async function signInsSection(
	services: Services,
	login: CurrentLogin,
	input: { readonly catalog: Catalog; readonly presentation: AppPresentation; readonly action: string; readonly status: string },
): Promise<{ readonly html: string; readonly count: string }> {
	const { session: current } = login
	const text = input.catalog.pages.signIns
	const now = unixNow()
	const rows = await workingSignIns(services, login, ACCOUNT_SIGN_INS_SHOWN + 1, now)
	const more = rows.length > ACCOUNT_SIGN_INS_SHOWN
	const shown = rows.slice(0, ACCOUNT_SIGN_INS_SHOWN)
	const others = shown.some((row) => row.id !== current.id)
	const signOut = (scope: 'others' | 'all', label: string) =>
		`<form method="post" action="${
			escapeHtml(input.action)
		}"><input type="hidden" name="sign_out" value="${scope}"><button type="submit" class="danger small">${escapeHtml(label)}</button></form>`
	const html = `<section class="card" id="sign-ins" aria-labelledby="sign-ins-title"><div class="card-head"><h2 id="sign-ins-title">${
		escapeHtml(text.title)
	}</h2></div><div class="card-body">${input.status}
		<p>${escapeHtml(text.text)}</p>
		<table class="stack"><thead><tr><th class="grow" scope="col">${escapeHtml(text.device)}</th><th scope="col">${
		escapeHtml(text.signedIn)
	}</th><th scope="col">${escapeHtml(text.lastVisit)}</th><th scope="col"><span class="sr-only">${
		escapeHtml(text.signOut)
	}</span></th></tr></thead><tbody>${
		shown.map((row) => signInRow(row, { text, locale: input.presentation.locale, action: input.action, current: row.id === current.id, now })).join('')
	}</tbody></table>${more ? `<p>${escapeHtml(text.more(ACCOUNT_SIGN_INS_SHOWN))}</p>` : ''}
		${others || more ? signOut('others', text.signOutElsewhere) : ''}${signOut('all', text.signOutEverywhere)}</div></section>`
	return { html, count: more ? `${ACCOUNT_SIGN_INS_SHOWN}+` : String(shown.length) }
}

/** The first `limit` sign-ins that still work. Ones the installation's rules ended since are passed over, not counted. */
async function workingSignIns(services: Services, { principal, session }: CurrentLogin, limit: number, now: number): Promise<SignedInSessionRow[]> {
	const working: SignedInSessionRow[] = []
	for (let offset = 0;; offset += limit) {
		const rows = await services.repositories.sessions.listLiveSignIns(principal.id, session.id, { limit, offset })
		working.push(...rows.filter((row) => sessionUsable(row, services.config, now) && sessionAllowed(row, principal, services.config)))
		if (working.length >= limit || rows.length < limit) return working.slice(0, limit)
	}
}

function signInRow(
	row: SignedInSessionRow,
	input: {
		readonly text: Catalog['pages']['signIns']
		readonly locale: string
		readonly action: string
		readonly current: boolean
		readonly now: number
	},
): string {
	const { text, current } = input
	const device = row.client_label ?? text.unknownDevice
	const country = countryName(row.client_country, input.locale)
	const signedIn = utc(row.created_at)
	return `<tr><td><strong>${escapeHtml(device)}</strong>${current ? ` <span class="count">${escapeHtml(text.thisDevice)}</span>` : ''}${
		country === null ? '' : `<span class="line">${escapeHtml(country)}</span>`
	}</td>
		<td class="when" data-label="${escapeHtml(text.signedIn)}">${signedIn}</td>
		<td class="when" data-label="${escapeHtml(text.lastVisit)}">${escapeHtml(lastVisit(row, input))}</td>
		<td class="act"><form method="post" action="${escapeHtml(input.action)}"><input type="hidden" name="session" value="${
		escapeHtml(row.id)
	}"><button type="submit" class="danger small" aria-label="${escapeHtml(text.signOutLabel(device, signedIn))}">${
		escapeHtml(text.signOut)
	}</button></form></td></tr>`
}

/**
 * The day of the last visit. A sign-in's first day writes none, because the sign-in says it; an older one without a visit is
 * from before visits were recorded, or was never used, and the page does not guess which.
 */
function lastVisit(
	row: SignedInSessionRow,
	input: { readonly text: Catalog['pages']['signIns']; readonly current: boolean; readonly now: number },
): string {
	const { text, now } = input
	const at = input.current ? now : row.last_used_at ?? (now - row.created_at < DAY_SECONDS ? row.created_at : null)
	if (at === null) return text.notRecorded
	const day = (seconds: number) => Math.floor(seconds / DAY_SECONDS)
	return text.visited(Math.max(0, day(now) - day(at)), utc(at).slice(0, 10))
}

function countryName(code: string | null, locale: string): string | null {
	return code === null ? null : new Intl.DisplayNames([locale], { type: 'region', fallback: 'none' }).of(code) ?? null
}
