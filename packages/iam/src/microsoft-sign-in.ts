/**
 * Microsoft's mark on the provider's button, as its branding guidelines draw it
 * (https://learn.microsoft.com/entra/identity-platform/howto-add-branding-in-apps). The colours and measures of the
 * button around it are `.button.microsoft` in `@fabrika/proxy-core/page-style`.
 */

/** The hosts Microsoft's own tenants issue id_tokens under. A customer's branded tenant (`*.ciamlogin.com`) is not one. */
const MICROSOFT_ISSUER_HOSTS: ReadonlySet<string> = new Set([
	'login.microsoftonline.com',
	'login.microsoftonline.us',
	'login.partner.microsoftonline.cn',
	'sts.windows.net',
])

export function isMicrosoftIssuer(issuer: string | undefined): boolean {
	if (issuer === undefined || !URL.canParse(issuer)) return false
	const url = new URL(issuer)
	return url.protocol === 'https:' && MICROSOFT_ISSUER_HOSTS.has(url.host)
}

/**
 * Whether the button is Microsoft's own: the issuer is Microsoft, and the button says so. The guidelines tie the mark to
 * the words "Sign in with Microsoft", so another name, or none, keeps the plain button.
 */
export function showsMicrosoftMark(oidc: { readonly microsoft: boolean; readonly displayName: string | null }): boolean {
	return oidc.microsoft && oidc.displayName === 'Microsoft'
}

/** Inline, so the page's CSP admits it as it is. Decorative: the button's name is its words. */
export const MICROSOFT_MARK = '<svg aria-hidden="true" focusable="false" width="19" height="19" viewBox="0 0 19 19">'
	+ '<path fill="#f25022" d="M0 0h9v9H0z"/><path fill="#7fba00" d="M10 0h9v9h-9z"/>'
	+ '<path fill="#00a4ef" d="M0 10h9v9H0z"/><path fill="#ffb900" d="M10 10h9v9h-9z"/></svg>'
