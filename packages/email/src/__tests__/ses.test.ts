import { signRequest } from '@fabrika/aws-signing'
import { describe, expect, test } from 'bun:test'
import { emailSenderFromEnv } from '../config.js'
import { EmailDeliveryError, type EmailDeliveryErrorCode, type EmailFetch } from '../email.js'
import { builtinEmailProviders } from '../providers.js'
import { createSesEmailProvider, sesEmailProvider, SesEmailSender, sesMailbox } from '../ses.js'

const signal = new AbortController().signal
const from = { address: 'auth@example.test' }
const ACCESS_KEY_ID = 'AKIAIOSFODNN7EXAMPLE'
const SECRET = 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY'
const AT = new Date('2026-11-30T09:15:00Z')
const SEND_URL = 'https://email.eu-central-1.amazonaws.com/v2/email/outbound-emails'
const message = { to: 'ada@example.test', subject: 'Welcome', text: 'Your account is ready.', idempotencyKey: 'welcome/user-1' }
const keys = { kind: 'keys', accessKeyId: ACCESS_KEY_ID, secretAccessKey: SECRET } as const

async function caught(promise: Promise<unknown>): Promise<EmailDeliveryError> {
	const error = await promise.then(() => undefined, (reason: unknown) => reason)
	if (!(error instanceof EmailDeliveryError)) throw new Error('Expected EmailDeliveryError')
	return error
}

function capturing(response: (request: Request) => Response): { fetch: EmailFetch; requests: Request[] } {
	const requests: Request[] = []
	return {
		requests,
		fetch: async (input, init) => {
			const request = new Request(input, init)
			requests.push(request.clone())
			return response(request)
		},
	}
}

const accepted = (): Response => Response.json({ MessageId: '0107019a-ses-1' })

function refused(status: number, type: string, where: 'header' | 'body' = 'header'): Response {
	const text = `private detail of ${type}`
	return where === 'header'
		? Response.json({ message: text }, { status, headers: { 'x-amzn-ErrorType': `${type}:http://internal.amazon.com/coral/` } })
		: Response.json({ __type: `com.amazonaws.ses#${type}`, message: text }, { status })
}

function sender(fetch: EmailFetch, options: Partial<ConstructorParameters<typeof SesEmailSender>[0]> = {}): SesEmailSender {
	return new SesEmailSender({ region: 'eu-central-1', credentials: keys, from, fetch, now: () => AT, ...options })
}

function only(requests: readonly Request[]): Request {
	const [request] = requests
	if (request === undefined || requests.length !== 1) throw new Error('Expected one request')
	return request
}

describe('SesEmailSender', () => {
	test('sends a Simple message to the regional SendEmail, signed over the exact body it sends', async () => {
		const { fetch, requests } = capturing(accepted)
		const named = sender(fetch, { from: { address: 'auth@example.test', name: 'Fabrika' } })

		await expect(named.send({ ...message, html: '<p>Ready.</p>', replyTo: 'help@example.test' }, signal)).resolves.toEqual({
			status: 'accepted',
			provider: 'ses',
			messageId: '0107019a-ses-1',
		})
		const request = only(requests)
		expect([request.method, request.url, request.redirect]).toEqual(['POST', SEND_URL, 'manual'])
		const text = await request.text()
		expect(JSON.parse(text)).toEqual({
			FromEmailAddress: 'Fabrika <auth@example.test>',
			Destination: { ToAddresses: ['ada@example.test'] },
			ReplyToAddresses: ['help@example.test'],
			Content: {
				Simple: {
					Subject: { Data: 'Welcome', Charset: 'UTF-8' },
					Body: { Text: { Data: 'Your account is ready.', Charset: 'UTF-8' }, Html: { Data: '<p>Ready.</p>', Charset: 'UTF-8' } },
				},
			},
		})
		// The signature is the one the signer gives for the request as sent: the body the transport serialized, this time.
		const expected = await signRequest(
			{ method: 'POST', origin: 'https://email.eu-central-1.amazonaws.com', path: '/v2/email/outbound-emails', body: text },
			{ accessKeyId: ACCESS_KEY_ID, secretAccessKey: SECRET },
			{ region: 'eu-central-1', service: 'ses' },
			AT,
		)
		expect(request.headers.get('authorization')).toBe(expected.headers.authorization)
		expect(request.headers.get('authorization')).toStartWith(`AWS4-HMAC-SHA256 Credential=${ACCESS_KEY_ID}/20261130/eu-central-1/ses/aws4_request`)
		expect(request.headers.get('x-amz-date')).toBe('20261130T091500Z')
		expect(request.headers.get('x-amz-security-token')).toBeNull()
		expect(request.headers.get('content-type')).toBe('application/json')
	})

	test('writes the one-click unsubscribe as headers, attachments as base64, and the configuration set', async () => {
		const { fetch, requests } = capturing(accepted)
		await sender(fetch, { configurationSet: 'fabrika-transactional' }).send({
			...message,
			fromName: 'Billing',
			unsubscribeUrl: 'https://app.example.test/u?t=1',
			attachments: [{ filename: 'invoice.pdf', contentType: 'application/pdf', content: new Uint8Array([37, 80, 68, 70]) }],
		}, signal)
		expect(await only(requests).json()).toMatchObject({
			FromEmailAddress: 'Billing <auth@example.test>',
			ConfigurationSetName: 'fabrika-transactional',
			Content: {
				Simple: {
					Headers: [
						{ Name: 'List-Unsubscribe', Value: '<https://app.example.test/u?t=1>' },
						{ Name: 'List-Unsubscribe-Post', Value: 'List-Unsubscribe=One-Click' },
					],
					Attachments: [{
						FileName: 'invoice.pdf',
						ContentType: 'application/pdf',
						ContentDisposition: 'ATTACHMENT',
						ContentTransferEncoding: 'BASE64',
						RawContent: 'JVBERg==',
					}],
				},
			},
		})
	})

	test('a broadcast goes through its own configuration set, and without one it is refused before any request', async () => {
		const broadcast = { ...message, unsubscribeUrl: 'https://app.example.test/u?t=1', broadcast: true }
		const plain = capturing(accepted)
		const transactional = sender(plain.fetch, { configurationSet: 'fabrika-transactional' })
		expect(transactional.capabilities.broadcast).toBeUndefined()
		expect((await caught(transactional.send(broadcast, signal))).code).toBe('invalid_message')
		expect(plain.requests).toHaveLength(0)

		const both = capturing(accepted)
		const withBroadcast = sender(both.fetch, { configurationSet: 'fabrika-transactional', broadcastConfigurationSet: 'fabrika-broadcast' })
		expect(withBroadcast.capabilities).toEqual({
			idempotent: false,
			confirmation: 'sync',
			maxBatch: 1,
			listUnsubscribe: true,
			maxAttachmentBytes: 24 * 1024 * 1024,
			broadcast: true,
		})
		await withBroadcast.send(broadcast, signal)
		await withBroadcast.send(message, signal)
		const sets = await Promise.all(both.requests.map(async (request) => (await request.json()).ConfigurationSetName))
		expect(sets).toEqual(['fabrika-broadcast', 'fabrika-transactional'])
	})

	test("an unsubscribe URL past SES's header bound is refused before the request", async () => {
		const { fetch, requests } = capturing(accepted)
		const url = (length: number): string => {
			const prefix = 'https://app.example.test/u?t='
			return prefix + 'a'.repeat(length - prefix.length)
		}
		const error = await caught(sender(fetch).send({ ...message, unsubscribeUrl: url(979) }, signal))
		expect([error.code, error.message]).toEqual(['invalid_message', 'Email unsubscribe URL is invalid'])
		expect(requests).toHaveLength(0)
		await sender(fetch).send({ ...message, unsubscribeUrl: url(978) }, signal)
		expect(requests).toHaveLength(1)
	})

	test('a display name outside ASCII is sent as encoded words; one with a special is quoted', () => {
		expect(sesMailbox('a@example.test', undefined)).toBe('a@example.test')
		expect(sesMailbox('a@example.test', 'Fabrika, s.r.o.')).toBe('"Fabrika, s.r.o." <a@example.test>')
		expect(sesMailbox('a@example.test', 'Účtárna')).toBe('=?UTF-8?B?w5rEjXTDoXJuYQ==?= <a@example.test>')
		// A long name is split between characters into words of at most 45 bytes, each decoding on its own.
		const long = 'Žluťoučký kůň úpěl ďábelské ódy'.repeat(3)
		const [words] = sesMailbox('a@example.test', long).split(' <')
		const parts = (words ?? '').split(' ')
		expect(parts.length).toBeGreaterThan(1)
		const decoded = parts.map((part) => {
			const base64 = /^=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=$/.exec(part)?.[1] ?? ''
			const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))
			expect(bytes.byteLength).toBeLessThanOrEqual(45)
			return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
		})
		expect(decoded.join('')).toBe(long)
	})

	test('a refusal is classified by its type, from the header or the body, and its text stays out', async () => {
		const cases: [number, string, 'header' | 'body', EmailDeliveryErrorCode][] = [
			[400, 'MessageRejected', 'header', 'provider_rejected'],
			[400, 'BadRequestException', 'body', 'provider_rejected'],
			[400, 'AccountSuspendedException', 'header', 'provider_unauthorized'],
			[400, 'SendingPausedException', 'body', 'provider_unauthorized'],
			[400, 'MailFromDomainNotVerifiedException', 'header', 'provider_unauthorized'],
			[400, 'LimitExceededException', 'header', 'quota_exceeded'],
			[400, 'ThrottlingException', 'header', 'rate_limited'],
			[403, 'AccessDeniedException', 'header', 'provider_unauthorized'],
			[403, 'ExpiredTokenException', 'body', 'provider_unauthorized'],
			[404, 'NotFoundException', 'header', 'provider_rejected'],
			[429, 'TooManyRequestsException', 'header', 'rate_limited'],
			[500, 'InternalFailure', 'body', 'provider_unavailable'],
			[503, 'ServiceUnavailable', 'header', 'provider_unavailable'],
		]
		for (const [status, type, where, expected] of cases) {
			const error = await caught(sender(capturing(() => refused(status, type, where)).fetch).send(message, signal))
			expect([type, error.code, error.httpStatus]).toEqual([type, expected, status])
			expect(error.message).not.toContain('private detail')
			expect(error.message).not.toContain(SECRET)
		}
		// A type of another form is not repeated; the status decides.
		const odd = await caught(sender(capturing(() => refused(400, 'Bad type with spaces')).fetch).send(message, signal))
		expect([odd.code, odd.message]).toEqual(['provider_rejected', 'SES rejected the request (400)'])
	})

	test('a 200 without a MessageId is no success', async () => {
		for (const body of [{}, { MessageId: '' }, { MessageId: 42 }]) {
			expect((await caught(sender(capturing(() => Response.json(body)).fetch).send(message, signal))).code).toBe('malformed_response')
		}
	})
})

describe('the SES provider', () => {
	const keyEnv = {
		FABRIKA_EMAIL_SES_REGION: 'eu-central-1',
		FABRIKA_EMAIL_SES_CREDENTIALS: 'keys',
		FABRIKA_EMAIL_SES_ACCESS_KEY_ID: ACCESS_KEY_ID,
		FABRIKA_EMAIL_SES_SECRET_ACCESS_KEY: SECRET,
	}

	test('is a built-in provider with its variables', () => {
		expect(builtinEmailProviders.ses).toBe(sesEmailProvider)
		expect(sesEmailProvider.variables.map((variable) => [variable.name, variable.secret, variable.required])).toEqual([
			['FABRIKA_EMAIL_SES_REGION', false, true],
			['FABRIKA_EMAIL_SES_CREDENTIALS', false, true],
			['FABRIKA_EMAIL_SES_ACCESS_KEY_ID', true, false],
			['FABRIKA_EMAIL_SES_SECRET_ACCESS_KEY', true, false],
			['FABRIKA_EMAIL_SES_CONFIGURATION_SET', false, false],
			['FABRIKA_EMAIL_SES_BROADCAST_CONFIGURATION_SET', false, false],
		])
	})

	test('keys: sends with the key pair from the variables', async () => {
		const { fetch, requests } = capturing(accepted)
		const built = emailSenderFromEnv({ FABRIKA_EMAIL_PROVIDER: 'ses', FABRIKA_EMAIL_FROM: 'auth@example.test', ...keyEnv }, builtinEmailProviders, {
			fetch,
		})
		expect(built).toBeInstanceOf(SesEmailSender)
		await built?.send(message, signal)
		expect(only(requests).headers.get('authorization')).toContain(`Credential=${ACCESS_KEY_ID}/`)
	})

	test('refuses a mode and keys that disagree, or a bad region, naming the variable and never its value', () => {
		const create = (env: Record<string, string | undefined>) => (): unknown => sesEmailProvider.create({ from, env })
		const cases: [Record<string, string | undefined>, string][] = [
			[{ ...keyEnv, FABRIKA_EMAIL_SES_SECRET_ACCESS_KEY: undefined }, 'FABRIKA_EMAIL_SES_SECRET_ACCESS_KEY is missing or invalid'],
			[{ ...keyEnv, FABRIKA_EMAIL_SES_CREDENTIALS: 'task-role' }, 'FABRIKA_EMAIL_SES_ACCESS_KEY_ID is missing or invalid'],
			[{ ...keyEnv, FABRIKA_EMAIL_SES_CREDENTIALS: 'profile' }, 'FABRIKA_EMAIL_SES_CREDENTIALS is missing or invalid'],
			[{ ...keyEnv, FABRIKA_EMAIL_SES_REGION: 'Frankfurt' }, 'FABRIKA_EMAIL_SES_REGION is missing or invalid'],
			[{ ...keyEnv, FABRIKA_EMAIL_SES_ACCESS_KEY_ID: 'not a key id' }, 'FABRIKA_EMAIL_SES_ACCESS_KEY_ID is missing or invalid'],
			[{ ...keyEnv, FABRIKA_EMAIL_SES_CONFIGURATION_SET: 'a b' }, 'FABRIKA_EMAIL_SES_CONFIGURATION_SET is missing or invalid'],
		]
		for (const [env, refusal] of cases) {
			expect(create(env)).toThrow(refusal)
			expect(create(env)).not.toThrow(SECRET)
		}
	})

	describe('task-role', () => {
		const CREDENTIALS_ORIGIN = 'http://credentials.test'
		const PATH = '/v2/credentials/0f1e2d3c-task'
		const roleEnv = { FABRIKA_EMAIL_SES_REGION: 'eu-central-1', FABRIKA_EMAIL_SES_CREDENTIALS: 'task-role' }
		const roleSet = {
			AccessKeyId: 'ASIAROLEEXAMPLE00001',
			SecretAccessKey: 'role-secret-not-to-be-quoted',
			Token: 'role-session-token-not-to-be-quoted',
			Expiration: '2999-01-01T00:00:00Z',
		}

		function fakeAws(credentials: () => Response): { fetch: EmailFetch; requests: Request[] } {
			return capturing((request) => (request.url.startsWith(CREDENTIALS_ORIGIN) ? credentials() : accepted()))
		}

		test("signs with the task role's credentials, its session token included, read once and kept", async () => {
			const aws = fakeAws(() => Response.json(roleSet))
			const provider = createSesEmailProvider({
				processVariable: (name) => (name === 'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI' ? PATH : undefined),
				credentialsOrigin: CREDENTIALS_ORIGIN,
			})
			const ses = provider.create({ from, env: roleEnv, fetch: aws.fetch })
			await ses.send(message, signal)
			await ses.send({ ...message, idempotencyKey: 'welcome/user-2' }, signal)

			expect(aws.requests.map((request) => request.url)).toEqual([`${CREDENTIALS_ORIGIN}${PATH}`, SEND_URL, SEND_URL])
			expect(aws.requests[0]?.redirect).toBe('manual')
			const sent = aws.requests[1]
			expect(sent?.headers.get('authorization')).toContain('Credential=ASIAROLEEXAMPLE00001/')
			expect(sent?.headers.get('x-amz-security-token')).toBe(roleSet.Token)
		})

		test('configures without the ECS variable, and every send then fails unsent, naming neither path nor key', async () => {
			const aws = fakeAws(() => Response.json(roleSet))
			const provider = createSesEmailProvider({ processVariable: () => undefined, credentialsOrigin: CREDENTIALS_ORIGIN })
			const ses = provider.create({ from, env: roleEnv, fetch: aws.fetch })
			const error = await caught(ses.send(message, signal))
			expect([error.code, error.outcome, error.retryable, error.message]).toEqual([
				'provider_unauthorized',
				'not_sent',
				false,
				'SES credentials could not be read',
			])
			expect(aws.requests).toHaveLength(0)
		})

		test('a path of another form is never fetched', async () => {
			for (const path of ['//evil.test/x', '/v2/../../etc', 'http://evil.test/creds']) {
				const aws = fakeAws(() => Response.json(roleSet))
				const provider = createSesEmailProvider({ processVariable: () => path, credentialsOrigin: CREDENTIALS_ORIGIN })
				expect((await caught(provider.create({ from, env: roleEnv, fetch: aws.fetch }).send(message, signal))).code).toBe('provider_unauthorized')
				expect(aws.requests).toHaveLength(0)
			}
		})

		test('an endpoint that refuses or answers no credentials sends nothing to SES and quotes nothing', async () => {
			for (const answer of [() => new Response('denied', { status: 500 }), () => Response.json({ AccessKeyId: 'x' })]) {
				const aws = fakeAws(answer)
				const provider = createSesEmailProvider({ processVariable: () => PATH, credentialsOrigin: CREDENTIALS_ORIGIN })
				const error = await caught(provider.create({ from, env: roleEnv, fetch: aws.fetch }).send(message, signal))
				expect(error.code).toBe('provider_unauthorized')
				expect(error.message).not.toContain(PATH)
				expect(aws.requests.map((request) => request.url)).toEqual([`${CREDENTIALS_ORIGIN}${PATH}`])
			}
		})
	})
})
