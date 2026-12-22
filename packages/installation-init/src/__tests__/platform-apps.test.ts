// What the operator's machine tells a running IAM: the two registrations in their order, no answer told apart from a
// refusal, and the first administrator's report, which logs no enrollment URL.

import { ReconcileSchemaError } from '@fabrika/auth'
import { IAM_APP_ID, IAM_APP_SCHEMA } from '@fabrika/iam-contract'
import { describe, expect, test } from 'bun:test'
import type { EnrollmentOutcome } from '../admin'
import {
	IamUnreachableError,
	type PlatformAppRegistration,
	registerPlatformApp,
	registerPlatformApps,
	reportFirstAdministrator,
} from '../platform-apps'

const KEY = 'px_provisioning-never-logged'
const URL_ONCE = 'https://id.example.com/enroll#token-never-logged'
const UNTIL = new Date(1_800_000_000 * 1000).toISOString()

test('the console is registered with its return origin, then IAM with its own vocabulary, and the key is not logged', async () => {
	const calls: PlatformAppRegistration[] = []
	const lines: string[] = []
	const { signal } = new AbortController()
	const schema = { scopes: [], actions: [], roles: {} }
	await registerPlatformApps({
		provider: 'cloud',
		hosts: { iam: 'id.example.com', control: 'console.example.com' },
		console: { id: 'console', schema },
		provisioningKey: KEY,
		register: (call) => {
			calls.push(call)
			return Promise.resolve()
		},
		signal,
		log: (line) => void lines.push(line),
	})
	const url = 'https://id.example.com'
	expect(calls).toEqual([
		{ url, app: 'console', schema, returnOrigins: ['https://console.example.com'], adminKey: KEY, signal },
		{ url, app: IAM_APP_ID, schema: IAM_APP_SCHEMA, adminKey: KEY, signal },
	])
	expect(lines).toHaveLength(2)
	expect(lines.join('\n')).not.toContain(KEY)
})

test("IAM's answer is a refusal, no answer is unreachable, an abort stays the abort", async () => {
	const call = (url: string, signal: AbortSignal = new AbortController().signal) =>
		registerPlatformApp({ url, app: IAM_APP_ID, schema: IAM_APP_SCHEMA, adminKey: KEY, signal })
	// A front that echoes the request's credential: the refusal keeps the status and loses the key.
	const server = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch: (request) => Response.json({ error: `unauthorized: ${request.headers.get('authorization')}` }, { status: 401 }),
	})
	try {
		const refused = await call(`http://127.0.0.1:${server.port}`).then(() => null, (error: unknown) => error)
		expect(refused).toBeInstanceOf(ReconcileSchemaError)
		expect(refused).toMatchObject({ status: 401 })
		expect(String(refused)).toContain('[provisioning key]')
		expect(String(refused)).not.toContain(KEY)
	} finally {
		await server.stop(true)
	}
	// Nothing listens on port 1: the connection is refused, and the error names the origin, never the key.
	const unreachable = await call('http://127.0.0.1:1').then(() => null, (error: unknown) => error)
	expect(unreachable).toBeInstanceOf(IamUnreachableError)
	expect(String(unreachable)).toContain('IAM at http://127.0.0.1:1 gave no answer')
	expect(String(unreachable)).not.toContain(KEY)
	const aborted = new AbortController()
	aborted.abort()
	const abort = await call('http://127.0.0.1:1', aborted.signal).then(() => null, (error: unknown) => error)
	expect(abort).not.toBeNull()
	expect(abort).not.toBeInstanceOf(IamUnreachableError)
})

describe("the first administrator's report", () => {
	const report = (enrollment: EnrollmentOutcome) => {
		const lines: string[] = []
		const printed: string[] = []
		reportFirstAdministrator(
			{ principalId: 'principal-1', email: 'admin@example.com', principal: 'invited', grant: 'created', enrollment },
			{ provider: 'cloud', log: (line) => void lines.push(line), print: (line) => void printed.push(line) },
		)
		return { text: lines.join('\n'), printed }
	}

	test('prints an issued URL once, says until when it is valid, and never logs it', () => {
		const { text, printed } = report({ state: 'issued', url: URL_ONCE, expiresAt: 1_800_000_000 })
		expect(printed).toEqual([URL_ONCE])
		expect(text).not.toContain(URL_ONCE)
		expect(text).toContain(`valid until ${UNTIL}`)
	})

	test('says what else it found, and prints nothing', () => {
		const outcomes: readonly (readonly [EnrollmentOutcome, string])[] = [
			[
				{ state: 'emailed', email: 'admin@example.com', expiresAt: 1_800_000_000 },
				`cloud: the enrollment was emailed to admin@example.com, valid until ${UNTIL}`,
			],
			[{ state: 'outstanding' }, '--reissue replaces it'],
			[{ state: 'already-set' }, 'a password is already set'],
			[{ state: 'single-sign-on' }, 'sign in with single sign-on as admin@example.com'],
		]
		for (const [enrollment, says] of outcomes) {
			const { text, printed } = report(enrollment)
			expect(text).toContain(says)
			expect(printed).toEqual([])
		}
	})
})
