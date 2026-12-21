// Cloudflare Email Service through a Worker's `send_email` binding (https://developers.cloudflare.com/email-service/),
// built from its documentation in December 2026. Only a Cloudflare composition registers it, and only while the Worker
// holds the binding: the platform's Workers then send without an API token. Every other runtime keeps the REST adapter
// (`cloudflare.ts`). The binding takes no idempotency key and no signal; it answers `{ messageId }` or throws an `Error`
// carrying an `E_*` code, and a malformed argument throws a `TypeError` without one.

import { z } from 'zod'
import type { EmailProvider, EmailProviderRegistry, EmailSenderIdentity } from './config.js'
import { base64Of } from './content.js'
import {
	EmailDeliveryError,
	type EmailDeliveryErrorCode,
	type EmailDeliveryResult,
	type EmailMessage,
	type EmailSender,
	type EmailSenderCapabilities,
	oneClickUnsubscribeHeaders,
} from './email.js'
import {
	isValidEmailSenderIdentity,
	validateEmailAttachments,
	validateEmailBodies,
	validateEmailBroadcast,
	validateEmailMessage,
} from './validation.js'

/** `FABRIKA_EMAIL_PROVIDER` of a Cloudflare composition that sends through the binding. */
export const CLOUDFLARE_BINDING_EMAIL_PROVIDER = 'cloudflare-binding'

/** The Worker binding's name; outside the `FABRIKA_EMAIL_*` family, which holds string variables only. */
export const SEND_EMAIL_BINDING = 'FABRIKA_EMAIL'

/** The message the binding takes, in the fields this sender writes. */
export interface SendEmailBuilder {
	readonly from: string | { readonly email: string; readonly name: string }
	readonly to: string
	readonly subject: string
	readonly text: string
	readonly html?: string
	readonly replyTo?: string
	readonly headers?: Readonly<Record<string, string>>
	readonly attachments?: readonly {
		readonly content: string
		readonly filename: string
		readonly type: string
		readonly disposition: 'attachment'
	}[]
}

/** The slice of Cloudflare's `send_email` binding this sender calls, so the package needs no Workers types. */
export interface SendEmailBinding {
	send(message: SendEmailBuilder): Promise<unknown>
}

const LABEL = 'Cloudflare Email Service'
/** The binding bounds a header's value at 2,048 bytes; the URL travels inside `<…>`. */
const MAX_HEADER_VALUE_BYTES = 2048
/** 25 MiB per message, attachments base64-encoded (4/3): (25 MiB − 1 MiB for the bodies and headers) × 3/4 = 18 MiB. */
const BINDING_MAX_ATTACHMENT_BYTES = 18 * 1024 * 1024
/** An `E_*` code is the binding's own vocabulary, so the refusal may name it; anything else stays out. */
const ERROR_CODE_PATTERN = /^E_[A-Z0-9_]{1,64}$/

const resultSchema = z.object({ messageId: z.string().min(1) })
const codedErrorSchema = z.object({ code: z.string() })

export interface CloudflareBindingEmailSenderOptions {
	readonly binding: SendEmailBinding
	readonly from: EmailSenderIdentity
}

export class CloudflareBindingEmailSender implements EmailSender {
	readonly capabilities: EmailSenderCapabilities = {
		idempotent: false,
		confirmation: 'sync',
		maxBatch: 1,
		listUnsubscribe: true,
		maxAttachmentBytes: BINDING_MAX_ATTACHMENT_BYTES,
		// Cloudflare Email Service takes transactional mail only, so it sends no broadcast.
	}
	readonly #binding: SendEmailBinding
	readonly #from: EmailSenderIdentity

	constructor(options: CloudflareBindingEmailSenderOptions) {
		if (!isValidEmailSenderIdentity(options.from)) {
			throw new EmailDeliveryError(`${LABEL} sender is invalid`, { code: 'invalid_configuration' })
		}
		this.#binding = options.binding
		this.#from = options.from
	}

	async send(message: EmailMessage, signal: AbortSignal): Promise<EmailDeliveryResult> {
		validateEmailMessage(message)
		if (message.unsubscribeUrl !== undefined && new TextEncoder().encode(`<${message.unsubscribeUrl}>`).byteLength > MAX_HEADER_VALUE_BYTES) {
			throw new EmailDeliveryError('Email unsubscribe URL is invalid', { code: 'invalid_message' })
		}
		validateEmailAttachments(message, this.capabilities, LABEL)
		validateEmailBodies(message, this.capabilities, LABEL)
		validateEmailBroadcast(message, this.capabilities, LABEL)
		if (signal.aborted) throw aborted()

		const builder = this.#builder(message)
		const answer = await untilAborted(() => this.#binding.send(builder), signal)
		const messageId = resultSchema.safeParse(answer).data?.messageId
		if (messageId === undefined) throw new EmailDeliveryError(`${LABEL} returned an invalid success response`, { code: 'malformed_response' })
		return { status: 'accepted', provider: CLOUDFLARE_BINDING_EMAIL_PROVIDER, messageId }
	}

	#builder(message: EmailMessage): SendEmailBuilder {
		const name = message.fromName ?? this.#from.name
		const attachments = message.attachments ?? []
		return {
			from: name === undefined ? this.#from.address : { email: this.#from.address, name },
			to: message.to,
			subject: message.subject,
			text: message.text,
			...(message.html === undefined ? {} : { html: message.html }),
			...(message.replyTo === undefined ? {} : { replyTo: message.replyTo }),
			...(message.unsubscribeUrl === undefined ? {} : { headers: oneClickUnsubscribeHeaders(message.unsubscribeUrl) }),
			...(attachments.length === 0 ? {} : {
				attachments: attachments.map((attachment) => ({
					content: base64Of(attachment.content),
					filename: attachment.filename,
					type: attachment.contentType,
					disposition: 'attachment',
				})),
			}),
		}
	}
}

/** The binding's answer, or `aborted` once the caller's signal fires: the binding itself cannot be cancelled. */
async function untilAborted(send: () => Promise<unknown>, signal: AbortSignal): Promise<unknown> {
	let onAbort: (() => void) | undefined
	const abortion = new Promise<never>((_resolve, reject) => {
		onAbort = () => reject(aborted())
		signal.addEventListener('abort', onAbort, { once: true })
	})
	try {
		// A binding may throw before it returns a promise (a builder it refuses); that is classified the same way.
		// The call runs a microtask later, so a signal that fired meanwhile sends nothing.
		const sending = Promise.resolve()
			.then(() => (signal.aborted ? Promise.reject(aborted()) : send()))
			.catch((error: unknown) => Promise.reject(refusal(error)))
		return await Promise.race([sending, abortion])
	} finally {
		if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
	}
}

function aborted(): EmailDeliveryError {
	return new EmailDeliveryError(`${LABEL} call was aborted by the caller`, { code: 'aborted' })
}

/** The classification of what the binding threw. Its message may quote an address, so only the code is kept. */
function refusal(error: unknown): EmailDeliveryError {
	if (error instanceof EmailDeliveryError) return error
	const code = error instanceof Error ? codedErrorSchema.safeParse(error).data?.code : undefined
	if (code === undefined) {
		return error instanceof TypeError
			? new EmailDeliveryError(`${LABEL} refused the message as malformed`, { code: 'invalid_message' })
			: new EmailDeliveryError(`${LABEL} failed`, { code: 'provider_unavailable' })
	}
	const named = ERROR_CODE_PATTERN.test(code) ? ` (${code})` : ''
	return new EmailDeliveryError(`${LABEL} refused the message${named}`, { code: deliveryCodeOf(code) })
}

function deliveryCodeOf(code: string): EmailDeliveryErrorCode {
	if (
		code === 'E_VALIDATION_ERROR' || code === 'E_FIELD_MISSING' || code === 'E_CONTENT_TOO_LARGE' || code.startsWith('E_TOO_MANY_')
		|| code.startsWith('E_HEADER_')
	) return 'invalid_message'
	if (code === 'E_SENDER_NOT_VERIFIED' || code === 'E_EMAIL_SENDING_NOT_READY' || code.startsWith('E_SENDER_DOMAIN_')) return 'invalid_configuration'
	if (code.startsWith('E_RECIPIENT_')) return 'provider_rejected'
	if (code === 'E_ACCOUNT_SUSPENDED') return 'provider_unauthorized'
	if (code === 'E_RATE_LIMIT_EXCEEDED') return 'rate_limited'
	if (code === 'E_DAILY_LIMIT_EXCEEDED') return 'quota_exceeded'
	// E_DELIVERY_FAILED, E_INTERNAL_SERVER_ERROR and any code documented later: the message may have been taken.
	return 'provider_unavailable'
}

/** The provider over a Worker's binding. It has no variables of its own beside the sender. */
export function cloudflareBindingEmailProvider(binding: SendEmailBinding): EmailProvider {
	return {
		variables: [],
		create: ({ from }) => new CloudflareBindingEmailSender({ binding, from }),
	}
}

/** What a Cloudflare Worker adds to its registry: the provider while it holds the binding, else nothing. */
export function cloudflareBindingEmailProviders(binding: SendEmailBinding | undefined): EmailProviderRegistry {
	return binding === undefined ? {} : { [CLOUDFLARE_BINDING_EMAIL_PROVIDER]: cloudflareBindingEmailProvider(binding) }
}

/** The binding as a deploy or an installer sees it, before any Worker holds it: it checks the sender and never sends. */
const UNBOUND: SendEmailBinding = {
	send: () => Promise.reject(new EmailDeliveryError(`The Worker holds no ${SEND_EMAIL_BINDING} binding`, { code: 'invalid_configuration' })),
}

/** The provider name a Cloudflare deploy and installer accept, which declares the binding rather than holds it. */
export const declaredCloudflareBindingEmailProviders: EmailProviderRegistry = cloudflareBindingEmailProviders(UNBOUND)
