// Signing in with an e-mailed link or code, as an administrator sees and gives it (ADR-0102). The method's switches are the
// installation's configuration, which no procedure changes; what an administrator decides is who may use it.

/** The method as IAM applies it now. */
export interface EmailSignInPolicyDto {
	/** Whether the installation enables the method at all. */
	enabled: boolean
	/** Whom it serves: external people only, or people of the organization too. */
	audience: 'external' | 'everyone'
	/** Days a session lasts after the person's last visit. */
	sessionDays: number
	/** How many people it reaches; null for a user administrator, who learns nothing of people outside its applications. */
	people: EmailSignInReach | null
}

export interface EmailSignInReach {
	/** People, not disabled, who may sign in this way while the method is on. */
	permitted: number
	/** External people, not disabled, without the permission: the ones `enableExternals` gives it to. */
	externalsWithout: number
}

/** One person's state: `external_only` for a person of the organization where the method serves external people alone. */
export type EmailSignInState = 'unavailable' | 'external_only' | 'disabled' | 'enabled'

export interface EnableExternalsRequest {
	/** `externalsWithout` as the administrator confirmed it. IAM refuses with 409 `count_changed` when it is not that many any more. */
	expected: number
}

export interface EnabledExternalsResponse {
	enabled: number
}

/** The link went to the person's own mailbox; no administrator sees it. */
export interface SignInLinkDelivery {
	email: string
	expiresAt: number
}
