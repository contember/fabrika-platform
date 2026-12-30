/**
 * Why a browser-facing auth request is refused. The page words it in the request's language; a refusal of a handoff
 * names the address it refused, because that is what an operator can act on.
 */
export type AuthFailure =
	| { readonly kind: 'no_return_address' }
	| { readonly kind: 'no_handoff_proof' }
	| { readonly kind: 'unregistered_origin'; readonly origin: string }
	| { readonly kind: 'password_disabled' }
	| { readonly kind: 'oidc_disabled' }
	| { readonly kind: 'cross_origin' }
	| { readonly kind: 'malformed_form' }
	| { readonly kind: 'login_unavailable' }
	/** A login this browser opened moments ago did not come back with it (`login-arrival.ts`). */
	| { readonly kind: 'login_not_received' }
	| { readonly kind: 'logout_unavailable' }
	| { readonly kind: 'oidc_invalid_state' }
	/** The provider sent the person back without a sign-in: they cancelled, or it refused them. */
	| { readonly kind: 'oidc_provider_refused' }
	/** The provider does not answer, or says that it cannot now. */
	| { readonly kind: 'oidc_provider_unavailable' }
	| { readonly kind: 'oidc_exchange_failed' }
	| { readonly kind: 'oidc_invalid_id_token' }
	| { readonly kind: 'not_admitted' }
	/** The browser holds no login of a principal that may enrol a terminal. */
	| { readonly kind: 'terminal_enrolment_not_allowed' }
	| { readonly kind: 'terminal_enrolment_unavailable' }
	/** A terminal identification completed by another browser, twice, too late, or after its login ended. */
	| { readonly kind: 'terminal_completion_refused' }
	/** The challenge cookie of a sign-in waiting for its second factor is missing, forged or older than its five minutes. */
	| { readonly kind: 'second_factor_expired' }
	/** The person was signed out everywhere, or lost the method, while a sign-in by mail was on its way (ADR-0102). */
	| { readonly kind: 'email_sign_in_ended' }
	/** The browser holds no login of a principal that may enrol an authenticator. */
	| { readonly kind: 'second_factor_not_allowed' }
	| { readonly kind: 'second_factor_unavailable' }
	/** A refusal of the principal resolution; `reason` is its fixed code, never what the caller sent. */
	| { readonly kind: 'login_refused'; readonly reason: string }
