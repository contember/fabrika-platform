/**
 * Did the login this browser opened moments ago come back? Every new login also sets a short-lived marker beside the
 * login cookie. A sign-in page asked for while the marker is present and the login cookie is ABSENT means the browser
 * accepted the login and then sent it nowhere: something between the browser and IAM drops it, or the browser blocks
 * this site's cookies. Without this check that browser signs in, is sent to the page it asked for, is sent back to sign
 * in, and loops with no word of why (an AWS platform proxy built without IAM's session owner stripped the cookie on
 * IAM's own route, and the device page looped exactly so).
 *
 * The marker carries no credential and proves nothing; it only changes which page an already refused request sees.
 * Its name is outside the proxy's stripped `__Host-px_` prefix on purpose, like the known-device cookie, so the hop that
 * drops the login cookie lets the marker through. A login cookie that arrives but no longer resolves (revoked, expired)
 * is not this case: the browser did send it.
 */
import { SESSION_COOKIE } from '@fabrika/auth-core'
import { unixNow } from '../repositories/sql'
import { clearCookie, readCookie, serializeCookie } from './cookies'

export const LOGIN_ARRIVAL_COOKIE = '__Host-fabrika_login_issued'

/** Long enough for the redirects that follow a login, short enough that a later sign-out never meets it. */
export const LOGIN_ARRIVAL_TTL_SECONDS = 120

/**
 * The marker a new login sets. Beside a login cookie that ends with the browser it ends with the browser too, or the next
 * person to open it within two minutes would be told that a login was lost; it then carries when the login was opened,
 * because no `Max-Age` ends it while the browser stays open.
 */
export function loginArrivalCookie(endsWithBrowser: boolean): string {
	const attributes = { httpOnly: true, secure: true, sameSite: 'Lax', path: '/' } as const
	return endsWithBrowser
		? serializeCookie(LOGIN_ARRIVAL_COOKIE, `at.${unixNow()}`, attributes)
		: serializeCookie(LOGIN_ARRIVAL_COOKIE, '1', { ...attributes, maxAge: LOGIN_ARRIVAL_TTL_SECONDS })
}

/** Clears the marker: wherever the login cookie is cleared on purpose, and once the lost login has been reported. */
export function endingLoginArrivalCookie(): string {
	return clearCookie(LOGIN_ARRIVAL_COOKIE, { path: '/' })
}

/** True when the browser carries the marker of a new login and no login cookie at all. */
export function loginCookieLost(request: Request): boolean {
	const cookies = request.headers.get('Cookie')
	const marker = readCookie(cookies, LOGIN_ARRIVAL_COOKIE)
	if (marker === null || readCookie(cookies, SESSION_COOKIE) !== null) return false
	return !marker.startsWith('at.') || Number(marker.slice(3)) > unixNow() - LOGIN_ARRIVAL_TTL_SECONDS
}
