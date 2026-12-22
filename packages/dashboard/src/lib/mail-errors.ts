/**
 * What a relayed message's error code means, in a reader's words. The codes are the delivery classification of
 * `@fabrika/email` (`EMAIL_DELIVERY_ERRORS`), which the relay records as they are, and the relay's own; a code this console does not know
 * yet (a newer relay) is shown as it came.
 */
const MAIL_ERROR_TEXT: Readonly<Record<string, string>> = {
	invalid_configuration: 'Mail is misconfigured',
	invalid_message: 'The message was invalid',
	mail_not_configured: 'No mail provider is set up',
	aborted: 'The attempt was cut off',
	network_error: 'The provider could not be reached',
	request_timeout: 'The provider did not answer in time',
	request_in_progress: 'Another attempt was still running',
	idempotency_conflict: 'The provider had it with other content',
	provider_unauthorized: 'The provider refused the credentials',
	rate_limited: 'Too many messages at once',
	quota_exceeded: "The provider's quota is used up",
	provider_rejected: 'The provider refused it',
	provider_unavailable: 'The provider was unavailable',
	malformed_response: 'The provider answered unreadably',
	// The relay's own code (`MAIL_DISPATCH_INTERRUPTED` in Control): the consumer stopped before it recorded an outcome.
	dispatch_interrupted: 'The attempt stopped before its outcome was recorded',
}

export function mailErrorText(code: string): string {
	return MAIL_ERROR_TEXT[code] ?? code
}
