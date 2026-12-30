/** How IAM's sign-in page offers the identity provider. Presentation only: neither value says which methods sign in. */
export interface OidcPresentation {
	/** The provider comes first, and the password form waits folded under it. */
	readonly first: boolean
	/** The provider's name on its button ("Microsoft"); null keeps the generic words. */
	readonly displayName: string | null
}

/** Letters, digits and plain punctuation, so every installer's file and command line carries the name unchanged. */
const DISPLAY_NAME = /^[\p{L}\p{N}][\p{L}\p{N} .&+-]{0,39}$/u

/**
 * Read `OIDC_FIRST` and `OIDC_DISPLAY_NAME`; unset or empty keeps the page as it is without them. The provider first with
 * OIDC off is refused: the page would fold the only way in under a button it does not have. `prefix` names the variables
 * as the caller's source spells them.
 */
export function parseOidcPresentation(
	raw: { readonly first: string | undefined; readonly displayName: string | undefined },
	oidcEnabled: boolean,
	prefix: '' | 'FABRIKA_IAM_' = '',
): OidcPresentation {
	const first = (raw.first ?? '').trim()
	if (first !== '' && first !== 'true' && first !== 'false') throw new Error(`${prefix}OIDC_FIRST must be 'true' or 'false'`)
	if (first === 'true' && !oidcEnabled) throw new Error(`${prefix}OIDC_FIRST needs OIDC enabled: remove it, or turn OIDC on`)
	const displayName = (raw.displayName ?? '').trim()
	if (displayName !== '' && !DISPLAY_NAME.test(displayName)) {
		throw new Error(`${prefix}OIDC_DISPLAY_NAME must be 1 to 40 letters, digits, spaces or . & + -, and start with a letter or a digit`)
	}
	return { first: first === 'true', displayName: displayName === '' ? null : displayName }
}
