// Amazon SES's API v2 `SendEmail` (https://docs.aws.amazon.com/ses/latest/APIReference-V2/API_SendEmail.html), a
// `Simple` message, built from AWS's documentation in November 2026 and checked only against a stubbed `fetch` (backlog
// 300). It has no idempotency key; a 200 means SES took the message, which it may still not send (a recipient on the
// account's suppression list is accepted and dropped). Every request is signed with Signature Version 4 by
// `@fabrika/aws-signing`, the AWS provider's own signer (ADR-0081): no AWS SDK.
//
// Credentials, `FABRIKA_EMAIL_SES_CREDENTIALS`:
// - `task-role`: the ECS task role, read from the container credentials endpoint that ECS names in
//   `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`, refreshed before they expire. No key is stored anywhere. The variable is
//   read at the first send, not when the transport is configured, because an installer checks the configuration on the
//   operator's machine, where no task runs.
// - `keys`: an access key pair of an IAM user, for an installation outside AWS (`FABRIKA_EMAIL_SES_ACCESS_KEY_ID`,
//   `FABRIKA_EMAIL_SES_SECRET_ACCESS_KEY`).
//
// UNVERIFIED: how SES carries an error's type (read from `x-amzn-ErrorType`, then the body's `__type` or `code`), which
// error a spent daily quota answers (taken to be `LimitExceededException`), and how large a request SES takes beyond its
// documented 40 MB message; none was checked against an account.

import {
	type AwsCredentialSource,
	CONTAINER_CREDENTIALS_VARIABLE,
	containerCredentials,
	isContainerCredentialsPath,
	type SigningCredentials,
	signRequest,
} from '@fabrika/aws-signing'
import { z } from 'zod'
import { type EmailProvider, parseProviderVariables } from './config.js'
import { base64Of } from './content.js'
import { EmailDeliveryError, type EmailMessage, type EmailSenderCapabilities, oneClickUnsubscribeHeaders } from './email.js'
import { type HttpEmailRequest, HttpEmailSender, type HttpEmailSenderOptions, isChannelName, isCredential, optionalVariable } from './http-sender.js'
import type { ProviderResponse } from './http.js'

/** The service a SES request is signed for. */
const SES_SIGNING_SERVICE = 'ses'
const SEND_EMAIL_PATH = '/v2/email/outbound-emails'
/** An AWS region as it appears in an endpoint and a credential scope: `eu-central-1`. */
const REGION_PATTERN = /^[a-z]{2}(?:-[a-z]+)+-\d$/
/** An access key id: AWS writes upper-case letters and digits, 16 or more. */
const ACCESS_KEY_ID_PATTERN = /^[A-Z0-9]{16,128}$/
/**
 * SES takes 40 MB per message once base64-encoded, attachments included. 24 MiB of files is about 33.6 MB in base64,
 * which leaves some 6 MB for the bodies and the headers.
 */
const SES_MAX_ATTACHMENT_BYTES = 24 * 1024 * 1024
/** SES bounds a header's name and value together at 996 characters; `List-Unsubscribe` is 16 of them. */
const MAX_UNSUBSCRIBE_HEADER_VALUE = 996 - 'List-Unsubscribe'.length
/** The most bytes of a display name one RFC 2047 encoded word carries: 60 characters of base64, 72 with its frame. */
const ENCODED_WORD_BYTES = 45

const sesSuccessSchema = z.object({ MessageId: z.string() })
const sesErrorBodySchema = z.object({ __type: z.string().optional(), code: z.string().optional() })

/** Refusals that say the account or the sender may not send now: a person fixes them, a repeat does not. */
const SENDER_NOT_ALLOWED: ReadonlySet<string> = new Set([
	'AccountSuspendedException',
	'SendingPausedException',
	'MailFromDomainNotVerifiedException',
])

export type SesCredentials =
	| { readonly kind: 'keys'; readonly accessKeyId: string; readonly secretAccessKey: string }
	/** Credentials read per send from a source that refreshes them: the ECS task role's, or a test's. */
	| { readonly kind: 'source'; readonly source: AwsCredentialSource }

export interface SesEmailSenderOptions extends HttpEmailSenderOptions {
	/** The region of the SES identity the sender address belongs to. */
	readonly region: string
	readonly credentials: SesCredentials
	/** The configuration set every message names (its event destinations, its suppression settings); none by default. */
	readonly configurationSet?: string
	/** The configuration set a `broadcast` message names instead. Without one the sender sends no broadcast. */
	readonly broadcastConfigurationSet?: string
	/** The signing time; tests fix it. */
	readonly now?: () => Date
}

export class SesEmailSender extends HttpEmailSender {
	readonly capabilities: EmailSenderCapabilities
	readonly #region: string
	readonly #origin: string
	readonly #credentials: SesCredentials
	readonly #configurationSet: string | undefined
	readonly #broadcastConfigurationSet: string | undefined
	readonly #now: () => Date

	constructor(options: SesEmailSenderOptions) {
		if (!REGION_PATTERN.test(options.region)) throw new EmailDeliveryError('SES region is invalid', { code: 'invalid_configuration' })
		if (options.credentials.kind === 'keys') {
			if (!ACCESS_KEY_ID_PATTERN.test(options.credentials.accessKeyId) || !isCredential(options.credentials.secretAccessKey)) {
				throw new EmailDeliveryError('SES access key is invalid', { code: 'invalid_configuration' })
			}
		}
		for (const set of [options.configurationSet, options.broadcastConfigurationSet]) {
			if (set !== undefined && !isChannelName(set)) throw new EmailDeliveryError('SES configuration set is invalid', { code: 'invalid_configuration' })
		}
		super({ label: 'SES', provider: 'ses' }, options)
		this.#region = options.region
		this.#origin = `https://email.${options.region}.amazonaws.com`
		this.#credentials = options.credentials
		this.#configurationSet = options.configurationSet
		this.#broadcastConfigurationSet = options.broadcastConfigurationSet
		this.#now = options.now ?? (() => new Date())
		this.capabilities = {
			idempotent: false,
			confirmation: 'sync',
			maxBatch: 1,
			listUnsubscribe: true,
			maxAttachmentBytes: SES_MAX_ATTACHMENT_BYTES,
			// SES has no channel of its own for broadcast mail; a configuration set of its own keeps its reputation and
			// its events apart, so one is needed to send it.
			...(options.broadcastConfigurationSet === undefined ? {} : { broadcast: true }),
		}
	}

	protected async request(message: EmailMessage): Promise<HttpEmailRequest> {
		if (message.unsubscribeUrl !== undefined && `<${message.unsubscribeUrl}>`.length > MAX_UNSUBSCRIBE_HEADER_VALUE) {
			throw new EmailDeliveryError('Email unsubscribe URL is invalid', { code: 'invalid_message' })
		}
		const configurationSet = message.broadcast === true ? this.#broadcastConfigurationSet : this.#configurationSet
		const attachments = message.attachments ?? []
		const content = (data: string) => ({ Data: data, Charset: 'UTF-8' })
		const body = {
			FromEmailAddress: sesMailbox(this.from.address, message.fromName ?? this.from.name),
			Destination: { ToAddresses: [message.to] },
			...(message.replyTo === undefined ? {} : { ReplyToAddresses: [message.replyTo] }),
			Content: {
				Simple: {
					Subject: content(message.subject),
					Body: { Text: content(message.text), ...(message.html === undefined ? {} : { Html: content(message.html) }) },
					...(message.unsubscribeUrl === undefined
						? {}
						: { Headers: Object.entries(oneClickUnsubscribeHeaders(message.unsubscribeUrl)).map(([Name, Value]) => ({ Name, Value })) }),
					...(attachments.length === 0
						? {}
						: {
							Attachments: attachments.map((attachment) => ({
								FileName: attachment.filename,
								ContentType: attachment.contentType,
								ContentDisposition: 'ATTACHMENT',
								ContentTransferEncoding: 'BASE64',
								RawContent: base64Of(attachment.content),
							})),
						}),
				},
			},
			...(configurationSet === undefined ? {} : { ConfigurationSetName: configurationSet }),
		}
		// The signature covers the body's digest, so it signs exactly the text the transport sends: the same object,
		// serialized the same way.
		const credentials = await this.#currentCredentials()
		let signed: Awaited<ReturnType<typeof signRequest>>
		try {
			signed = await signRequest(
				{ method: 'POST', origin: this.#origin, path: SEND_EMAIL_PATH, body: JSON.stringify(body) },
				credentials,
				{ region: this.#region, service: SES_SIGNING_SERVICE },
				this.#now(),
			)
		} catch {
			// The configuration was checked, so only credentials from the source can fail the signer: an id of another form.
			throw new EmailDeliveryError('SES credentials cannot sign the request', { code: 'provider_unauthorized' })
		}
		return { url: signed.url, headers: signed.headers, body }
	}

	async #currentCredentials(): Promise<SigningCredentials> {
		const credentials = this.#credentials
		if (credentials.kind === 'keys') return { accessKeyId: credentials.accessKeyId, secretAccessKey: credentials.secretAccessKey }
		try {
			const current = await credentials.source.current()
			return {
				accessKeyId: current.accessKeyId,
				secretAccessKey: current.secretAccessKey,
				...(current.sessionToken === undefined ? {} : { sessionToken: current.sessionToken }),
			}
		} catch {
			// Nothing of the source's failure is forwarded. The message did not leave, and a repeat may find the role again;
			// the contract has no retryable code for a missing credential, so a person requeues it.
			throw new EmailDeliveryError('SES credentials could not be read', { code: 'provider_unauthorized' })
		}
	}

	protected messageId(response: ProviderResponse): string | undefined {
		return sesSuccessSchema.safeParse(response.body).data?.MessageId
	}

	protected override refusal(response: ProviderResponse): EmailDeliveryError | undefined {
		const status = response.status
		const type = sesErrorType(response)
		if (type === undefined) return undefined
		if (status === 400 && SENDER_NOT_ALLOWED.has(type)) {
			return new EmailDeliveryError(`SES refused the sender or the account (${type})`, { code: 'provider_unauthorized', httpStatus: status })
		}
		if (status === 400 && type === 'LimitExceededException') {
			return new EmailDeliveryError('SES sending quota is exhausted', { code: 'quota_exceeded', httpStatus: status })
		}
		if (status === 400 && (type === 'ThrottlingException' || type === 'Throttling')) {
			return new EmailDeliveryError('SES rate limit exceeded', { code: 'rate_limited', httpStatus: status })
		}
		return undefined
	}
}

/** An error type in the form AWS writes one, the only form a message repeats. */
const ERROR_TYPE = /^[A-Za-z][A-Za-z0-9_.]{0,127}$/

/**
 * The refusal's type: `x-amzn-ErrorType` as REST-JSON services send it (`MessageRejected:http://…`), else the body's
 * `__type` or `code`, its namespace (`…#`) dropped. Undefined in any other form.
 */
function sesErrorType(response: ProviderResponse): string | undefined {
	const parsed = sesErrorBodySchema.safeParse(response.body).data
	const raw = response.headers.get('x-amzn-errortype') ?? parsed?.__type ?? parsed?.code
	if (raw === undefined) return undefined
	const type = raw.split(':')[0]?.split('#').pop()
	return type !== undefined && ERROR_TYPE.test(type) ? type : undefined
}

/**
 * The sender as SES takes it: the address alone, or `Name <address>`. SES asks for a name outside ASCII as RFC 2047
 * encoded words; an ASCII name with a special is a quoted string, which validation keeps quotable.
 */
export function sesMailbox(address: string, name: string | undefined): string {
	if (name === undefined) return address
	if (/^[\x20-\x7e]*$/.test(name)) return /[()[\]:;@,.]/.test(name) ? `"${name}" <${address}>` : `${name} <${address}>`
	return `${encodedWords(name)} <${address}>`
}

/** `=?UTF-8?B?…?=` words of at most `ENCODED_WORD_BYTES` bytes each, split between characters, joined by a space. */
function encodedWords(value: string): string {
	const encoder = new TextEncoder()
	const words: string[] = []
	const word = (bytes: readonly number[]): string => `=?UTF-8?B?${base64Of(new Uint8Array(bytes))}?=`
	let chunk: number[] = []
	for (const character of value) {
		const bytes = encoder.encode(character)
		if (chunk.length + bytes.byteLength > ENCODED_WORD_BYTES) {
			words.push(word(chunk))
			chunk = []
		}
		chunk.push(...bytes)
	}
	if (chunk.length > 0) words.push(word(chunk))
	return words.join(' ')
}

const credentialsModeSchema = z.enum(['task-role', 'keys'])
const sesVariablesSchema = z
	.object({
		FABRIKA_EMAIL_SES_REGION: z.string().regex(REGION_PATTERN),
		FABRIKA_EMAIL_SES_CREDENTIALS: credentialsModeSchema,
		FABRIKA_EMAIL_SES_ACCESS_KEY_ID: optionalVariable((value) => ACCESS_KEY_ID_PATTERN.test(value)),
		FABRIKA_EMAIL_SES_SECRET_ACCESS_KEY: optionalVariable(isCredential),
		FABRIKA_EMAIL_SES_CONFIGURATION_SET: optionalVariable(isChannelName),
		FABRIKA_EMAIL_SES_BROADCAST_CONFIGURATION_SET: optionalVariable(isChannelName),
	})
	.superRefine((variables, context) => {
		const keys = ['FABRIKA_EMAIL_SES_ACCESS_KEY_ID', 'FABRIKA_EMAIL_SES_SECRET_ACCESS_KEY'] as const
		for (const name of keys) {
			const present = variables[name] !== undefined
			// `keys` needs both; `task-role` takes neither, so a stored key never outlives a move to the role.
			if (present !== (variables.FABRIKA_EMAIL_SES_CREDENTIALS === 'keys')) context.addIssue({ code: z.ZodIssueCode.custom, path: [name] })
		}
	})

export interface SesEmailProviderOptions {
	/** Reads a variable of the process, where ECS names the task role's endpoint; `process.env` by default. */
	readonly processVariable?: (name: string) => string | undefined
	/** The container credentials endpoint's origin; ECS's link-local address by default. Tests point it elsewhere. */
	readonly credentialsOrigin?: string
}

/** The SES provider, with the process's variables and the credentials endpoint a test may replace. */
export function createSesEmailProvider(options: SesEmailProviderOptions = {}): EmailProvider {
	const processVariable = options.processVariable ?? readProcessVariable
	return {
		variables: [
			{ name: 'FABRIKA_EMAIL_SES_REGION', secret: false, required: true },
			{ name: 'FABRIKA_EMAIL_SES_CREDENTIALS', secret: false, required: true },
			{ name: 'FABRIKA_EMAIL_SES_ACCESS_KEY_ID', secret: true, required: false },
			{ name: 'FABRIKA_EMAIL_SES_SECRET_ACCESS_KEY', secret: true, required: false },
			{ name: 'FABRIKA_EMAIL_SES_CONFIGURATION_SET', secret: false, required: false },
			{ name: 'FABRIKA_EMAIL_SES_BROADCAST_CONFIGURATION_SET', secret: false, required: false },
		],
		create({ from, env, fetch }) {
			const variables = parseProviderVariables(sesVariablesSchema, env)
			const accessKeyId = variables.FABRIKA_EMAIL_SES_ACCESS_KEY_ID
			const secretAccessKey = variables.FABRIKA_EMAIL_SES_SECRET_ACCESS_KEY
			const credentials: SesCredentials = accessKeyId !== undefined && secretAccessKey !== undefined
				? { kind: 'keys', accessKeyId, secretAccessKey }
				: { kind: 'source', source: taskRoleCredentials(processVariable, { origin: options.credentialsOrigin, fetch }) }
			return new SesEmailSender({
				region: variables.FABRIKA_EMAIL_SES_REGION,
				credentials,
				configurationSet: variables.FABRIKA_EMAIL_SES_CONFIGURATION_SET,
				broadcastConfigurationSet: variables.FABRIKA_EMAIL_SES_BROADCAST_CONFIGURATION_SET,
				from,
				fetch,
			})
		},
	}
}

export const sesEmailProvider: EmailProvider = createSesEmailProvider()

/**
 * The ECS task role's credentials, the endpoint looked up at the first send and its source kept from then on. Without
 * the variable (no task role, or not on ECS) every send fails, and nothing names the path, which is a credential's
 * address.
 */
function taskRoleCredentials(
	processVariable: (name: string) => string | undefined,
	options: { readonly origin: string | undefined; readonly fetch: SesEmailSenderOptions['fetch'] },
): AwsCredentialSource {
	let source: AwsCredentialSource | undefined
	return {
		current() {
			if (source === undefined) {
				const path = processVariable(CONTAINER_CREDENTIALS_VARIABLE)
				if (path === undefined || !isContainerCredentialsPath(path)) {
					return Promise.reject(new Error(`${CONTAINER_CREDENTIALS_VARIABLE} is missing or invalid`))
				}
				const fetch = options.fetch
				source = containerCredentials(path, {
					...(options.origin === undefined ? {} : { origin: options.origin }),
					...(fetch === undefined ? {} : { fetch: (input: string, init: RequestInit) => fetch(input, init) }),
				})
			}
			return source.current()
		},
	}
}

/** A variable of the process, on a runtime that has one; a Worker has no task role. */
function readProcessVariable(name: string): string | undefined {
	const value = typeof process === 'undefined' ? undefined : process.env[name]
	return value === '' ? undefined : value
}
