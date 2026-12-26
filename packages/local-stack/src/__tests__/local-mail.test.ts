// The composition's mail transport, without Docker: Control holds the `directory` set, Notes (which declares no
// mailer) gets none, IAM holds the same set and Control's private origin, so it sends through the relay, an application
// reaches the relay on Control's public host, the local registry accepts the set, and it writes where the suites read.
// A suite finds a message by its mailbox, its time and, for an application's, its transport key.

import { IAM_PROXY_SECRET_VARIABLE } from '@fabrika/auth-core'
import { readEmailTransportConfig } from '@fabrika/email'
import type { CapturedEmail } from '@fabrika/email/directory'
import { PLATFORM_MAIL_CAPABILITIES } from '@fabrika/email/platform'
import { createRuntime } from '@fabrika/iam/node/runtime'
import { describe, expect, test } from 'bun:test'
import { relative, resolve } from 'node:path'
import { z } from 'zod'
import { LOCAL_EMAIL_PROVIDERS, MAIL_DIRECTORY, newestMatching } from '../mail-capture'
import { readComposeFile } from './compose-file'

const WORKSPACE = resolve(import.meta.dir, '..', '..', '..', '..')
const MAIL_VARIABLES = ['FABRIKA_EMAIL_PROVIDER', 'FABRIKA_EMAIL_FROM', 'FABRIKA_EMAIL_DIRECTORY']

const Environment = z.record(z.string(), z.unknown())
const Compose = z.object({
	services: z.object({
		iam: z.object({ environment: Environment }),
		control: z.object({ environment: Environment }),
		notes: z.object({ environment: Environment, networks: z.array(z.string()) }),
		'platform-proxy-auth': z.object({ networks: z.record(z.string(), z.object({ aliases: z.array(z.string()).optional() })) }),
	}),
})

const compose = Compose.parse(Bun.YAML.parse(await readComposeFile('compose.yaml')))
const mailOf = (environment: Readonly<Record<string, unknown>>): Record<string, string> =>
	Object.fromEntries(
		Object.entries(environment).flatMap(([name, value]) => (name.startsWith('FABRIKA_EMAIL_') && typeof value === 'string' ? [[name, value]] : [])),
	)

describe("the composition's mail transport", () => {
	test('Control holds the directory set; Notes, which declares no mailer, has none', () => {
		const control = mailOf(compose.services.control.environment)
		expect(Object.keys(control).sort()).toEqual([...MAIL_VARIABLES].sort())
		expect(control['FABRIKA_EMAIL_PROVIDER']).toBe('directory')
		expect(mailOf(compose.services.notes.environment)).toEqual({})
	})

	test("IAM holds Control's set and Control's private origin, so its mail goes through the relay", () => {
		const iam = compose.services.iam.environment
		expect(mailOf(iam)).toEqual(mailOf(compose.services.control.environment))
		expect(iam['FABRIKA_CONTROL_URL']).toBe(`http://control:${compose.services.control.environment['PORT']}`)
	})

	test("an application reaches the relay on Control's public host, which the platform proxy answers on the application's network", () => {
		const domain = compose.services.control.environment['FABRIKA_CONTROL_DOMAIN']
		if (typeof domain !== 'string') throw new Error('compose.yaml names no FABRIKA_CONTROL_DOMAIN')
		const proxy = compose.services['platform-proxy-auth'].networks
		const reached = compose.services.notes.networks.filter((network) => proxy[network]?.aliases?.includes(new URL(domain).hostname))
		expect(reached).toEqual(['iam-public'])
	})

	test("IAM's composition boots with that environment and picks the relay's sender", async () => {
		const strings = Object.fromEntries(
			// Docker Compose fills `${NAME:-default}` from the shell; here nothing sets it.
			Object.entries(compose.services.iam.environment).flatMap(([name, value]) =>
				typeof value === 'string' ? [[name, value.replaceAll(/\$\{\w+:-([^}]*)\}/g, '$1')]] : []
			),
		)
		const runtime = await createRuntime({
			...strings,
			FABRIKA_IAM_DATABASE_URL: 'postgres://postgres:postgres@127.0.0.1:1/iam',
			FABRIKA_IAM_RPC_KEY: 'rpc-key-with-at-least-thirty-two-characters',
			// `prepare` writes it beside the RPC key in `.state/iam.env`; the composition names the client-address header.
			[IAM_PROXY_SECRET_VARIABLE]: 'iam-proxy-secret-with-at-least-thirty-two-characters',
		}, { emailProviders: LOCAL_EMAIL_PROVIDERS })
		try {
			expect(runtime.env.PLATFORM_EMAIL_SENDER?.capabilities).toBe(PLATFORM_MAIL_CAPABILITIES)
		} finally {
			await runtime.shutdown()
		}
	})

	test('the local registry accepts the set, and it captures where the suites read, as the containers mount the workspace', () => {
		const variables = mailOf(compose.services.control.environment)
		expect(readEmailTransportConfig(variables, LOCAL_EMAIL_PROVIDERS)).toMatchObject({ kind: 'provider', provider: 'directory' })
		expect(variables['FABRIKA_EMAIL_DIRECTORY']).toBe(`/workspace/${relative(WORKSPACE, MAIL_DIRECTORY)}`)
	})
})

describe('newestMatching', () => {
	const captured = (to: string, capturedAt: number, idempotencyKey: string): CapturedEmail => ({
		messageId: `${idempotencyKey}-id`,
		idempotencyKey,
		to,
		subject: 'Hello',
		text: 'Hello',
		capturedAt,
	})
	const emails = [
		captured('ada@example.test', 100, 'iam-invitation-1'),
		captured('ada@example.test', 200, 'fabrika:0123:receipt-1'),
		captured('bob@example.test', 300, 'iam-reset-1'),
		captured('ada@example.test', 400, 'iam-invitation-2'),
	]

	test('answers the newest message to the mailbox since the time, from either sender without a key', () => {
		expect(newestMatching(emails, { to: 'ada@example.test', since: 0 })?.idempotencyKey).toBe('iam-invitation-2')
		expect(newestMatching(emails, { to: 'ada@example.test', since: 401 })).toBeUndefined()
		expect(newestMatching(emails, { to: 'bob@example.test', since: 300 })?.idempotencyKey).toBe('iam-reset-1')
	})

	test('with a key, only the message sent under it', () => {
		expect(newestMatching(emails, { to: 'ada@example.test', since: 0, idempotencyKey: 'fabrika:0123:receipt-1' })?.capturedAt).toBe(200)
		expect(newestMatching(emails, { to: 'ada@example.test', since: 201, idempotencyKey: 'fabrika:0123:receipt-1' })).toBeUndefined()
		expect(newestMatching(emails, { to: 'bob@example.test', since: 0, idempotencyKey: 'fabrika:0123:receipt-1' })).toBeUndefined()
	})
})
