// What the suites of signing in by mail (ADR-0102) share: an installation with one application, people of every kind, a
// transport that keeps what it was given, and browsers that hold their cookies as a real one does.

import { AUTH_HANDOFF_CHALLENGE_PARAM, AUTH_HANDOFF_STATE_PARAM } from '@fabrika/auth-core'
import type { EmailDeliveryResult, EmailMessage, EmailSender } from '@fabrika/email'
import { type SqlDatabase, type SqlQueryResult, type SqlRunResult, type SqlStatement, uuidv7 } from '@fabrika/platform'
import { afterAll, beforeAll } from 'bun:test'
import { handleAuth } from '../../auth/routes'
import type { DataKeyring } from '../../data-key'
import { createIamRepositories, type PrincipalRow, type SqlDialect } from '../../db'
import type { EmailSignInConfig } from '../../email-sign-in-config'
import type { RequestContext } from '../../env'
import { exchangeAuthCode } from '../../handoff'
import { pkceChallenge, randomToken } from '../../oidc'
import type { Services } from '../../services'
import { mintToken } from '../../tokens'
import { generateTotpSecret, totpCode, totpStep } from '../../totp'
import { createHarness, makeServicesFor, type MakeServicesOptions, TEST_SIGNING_ENV, TestSqlDatabase } from './harness'
import { createPostgres, hasPostgres, type PostgresFixture, skipReason } from './postgres'

export const ISSUER = 'https://iam.example.test'
export const APP = 'notes'
export const APP_ORIGIN = 'https://notes.example.test'
export const RETURN_URL = `${APP_ORIGIN}/orders/12?tab=files`

export const DEVICE_COOKIE = '__Host-fabrika_device'

/** Every statement that reached the database, in order, so a test can compare what two requests did. */
export class RecordingDatabase implements SqlDatabase {
	readonly statements: string[] = []

	constructor(private readonly inner: SqlDatabase) {}

	prepare(sql: string): SqlStatement {
		return new RecordingStatement(this, sql, this.inner.prepare(sql))
	}

	batch<T = Record<string, unknown>>(statements: SqlStatement[]): Promise<SqlQueryResult<T>[]> {
		return this.inner.batch<T>(statements.map((statement) => {
			if (!(statement instanceof RecordingStatement)) throw new Error('a statement of another database')
			this.statements.push(statement.sql)
			return statement.inner
		}))
	}
}

class RecordingStatement implements SqlStatement {
	constructor(private readonly db: RecordingDatabase, readonly sql: string, readonly inner: SqlStatement) {}

	bind(...values: unknown[]): SqlStatement {
		return new RecordingStatement(this.db, this.sql, this.inner.bind(...values))
	}

	first<T = Record<string, unknown>>(): Promise<T | null> {
		this.db.statements.push(this.sql)
		return this.inner.first<T>()
	}

	all<T = Record<string, unknown>>(): Promise<SqlQueryResult<T>> {
		this.db.statements.push(this.sql)
		return this.inner.all<T>()
	}

	run(): Promise<SqlRunResult> {
		this.db.statements.push(this.sql)
		return this.inner.run()
	}
}

export interface MailEngine {
	readonly name: string
	readonly skip: boolean
	readonly open: () => { readonly db: SqlDatabase; readonly dialect: SqlDialect }
}

/** Both engines for `file`, with one Postgres schema over a pool of eight, so the races are real there. */
export function mailEngines(file: string): readonly MailEngine[] {
	let postgres: PostgresFixture | null = null
	if (!hasPostgres) console.warn(`${file}: the Postgres half ${skipReason}`)
	beforeAll(async () => {
		if (hasPostgres) postgres = await createPostgres('iam_mail_sign_in', { max: 8 })
	})
	afterAll(async () => {
		await postgres?.close()
	})
	return [
		{ name: 'SQLite', skip: false, open: () => ({ db: new TestSqlDatabase(createHarness().sqlite), dialect: 'sqlite' }) },
		{
			name: 'Postgres',
			skip: !hasPostgres,
			open: () => {
				if (postgres === null) throw new Error('postgres')
				return { db: postgres.db, dialect: 'postgres' }
			},
		},
	]
}

export class Outbox implements EmailSender {
	readonly capabilities = { idempotent: true, confirmation: 'sync', maxBatch: 1 } satisfies EmailSender['capabilities']
	readonly messages: EmailMessage[] = []
	/** Awaited by each send, so a test can hold the transport or fail it. */
	before: () => Promise<void> = () => Promise.resolve()

	async send(message: EmailMessage): Promise<EmailDeliveryResult> {
		await this.before()
		this.messages.push(message)
		return { status: 'accepted', provider: 'test', messageId: `message-${this.messages.length}` }
	}

	to(address: string): EmailMessage[] {
		return this.messages.filter((message) => message.to === address)
	}
}

export class PendingWork implements RequestContext {
	private readonly pending: Promise<unknown>[] = []
	readonly waitUntil = (promise: Promise<unknown>): void => {
		this.pending.push(promise)
	}

	async settle(): Promise<void> {
		// Work may add work.
		while (this.pending.length > 0) await Promise.all(this.pending.splice(0))
	}
}

export interface MailWorldOptions extends MakeServicesOptions {
	readonly mail?: Partial<EmailSignInConfig>
}

let clients = 0

export type MailWorld = Awaited<ReturnType<typeof mailWorld>>

export async function mailWorld(engine: MailEngine, options: MailWorldOptions = {}) {
	const { db, dialect } = engine.open()
	const recording = new RecordingDatabase(db)
	const repositories = createIamRepositories(recording, {}, dialect)
	const outbox = new Outbox()
	const { mail, ...rest } = options
	const configure = (overrides: MailWorldOptions = {}): Services =>
		makeServicesFor(repositories, {
			issuer: ISSUER,
			environment: 'stage',
			email: outbox,
			...rest,
			...overrides,
			authentication: {
				oidc: true,
				password: true,
				...rest.authentication,
				...overrides.authentication,
				email: { enabled: true, ...mail, ...overrides.mail },
			},
		})
	const services = configure()
	await repositories.handoff.setReturnOrigins(APP, [APP_ORIGIN])

	const person = async (kind: 'allowed' | 'not-allowed' | 'internal' = 'allowed'): Promise<PrincipalRow & { email: string }> => {
		const id = uuidv7()
		const email = `${kind}-${id}@example.test`
		await db.prepare(
			'INSERT INTO principals (id, type, email, label, activated_at, created_at, affiliation, email_sign_in_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
		)
			.bind(id, 'user', email, `Person ${id}`, 1, 1, kind === 'internal' ? 'internal' : 'external', kind === 'not-allowed' ? null : 1)
			.run()
		const row = await repositories.principals.getPrincipalById(id)
		if (row === null) throw new Error('the person was not stored')
		return { ...row, email }
	}
	const browser = (settings: BrowserSettings = {}) => new Browser(settings.services ?? services, settings)

	return {
		db,
		recording,
		repositories,
		services,
		configure,
		outbox,
		person,
		browser,
		/** One value from the database. */
		value: async (sql: string, ...binds: unknown[]): Promise<unknown> => Object.values(await db.prepare(sql).bind(...binds).first() ?? {})[0] ?? null,
		rows: async (sql: string, ...binds: unknown[]) => (await db.prepare(sql).bind(...binds).all()).results,
		/** The reasons `auth_log` holds for a person, oldest first. */
		reasons: async (principalId: string): Promise<(string | null)[]> =>
			(await db.prepare('SELECT reason FROM auth_log WHERE principal_id = ? ORDER BY id').bind(principalId).all<{ reason: string | null }>())
				.results.map((row) => row.reason),
		/** The logins a person holds, the applications' sessions aside. */
		logins: async (principalId: string): Promise<number> =>
			(await db.prepare('SELECT id FROM sessions WHERE principal_id = ? AND app IS NULL').bind(principalId).all()).results.length,
	}
}

export interface BrowserSettings {
	readonly services?: Services
	readonly userAgent?: string
	/** The address the ingress saw; each browser has its own by default. */
	readonly address?: string | null
	/** The country Cloudflare says a request came from (`request.cf.country`); none elsewhere. */
	readonly country?: string
}

export interface MailedSignIn {
	readonly link: string
	readonly token: string
	readonly code: string
}

/** What a sign-in mail holds. Throws for a mail that is none. */
export function readMail(message: EmailMessage | undefined): MailedSignIn {
	const link = /https:\/\/iam\.example\.test\/auth\/email\/open\S*#token=([A-Za-z0-9_-]{43})/.exec(message?.text ?? '')
	const code = /\b([0-9]{4}) ([0-9]{4})\b/.exec((message?.text ?? '').replace(link?.[0] ?? '', ''))
	if (link === null || code === null) throw new Error(`no link and code in the mail '${message?.subject}'`)
	return { link: link[0], token: link[1] ?? '', code: `${code[1]}${code[2]}` }
}

/** One browser on IAM's host. */
export class Browser {
	readonly cookies = new Map<string, string>()
	readonly work = new PendingWork()
	readonly address: string | null

	constructor(readonly services: Services, private readonly settings: BrowserSettings) {
		clients += 1
		this.address = settings.address === undefined ? `192.0.2.${clients}` : settings.address
	}

	/** Send a request and leave what it does after its answer running (`work`). */
	async answer(path: string, form?: Record<string, string>, headers: Record<string, string> = {}): Promise<Response> {
		const request = new Request(new URL(path, ISSUER), {
			method: form === undefined ? 'GET' : 'POST',
			headers: {
				'User-Agent': this.settings.userAgent
					?? 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
				...(this.cookies.size === 0 ? {} : { Cookie: [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ') }),
				...(form === undefined ? {} : { Origin: ISSUER, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/x-www-form-urlencoded' }),
				...headers,
			},
			...(form === undefined ? {} : { body: new URLSearchParams(form) }),
		})
		if (this.settings.country !== undefined) Object.defineProperty(request, 'cf', { value: { country: this.settings.country } })
		const response = await handleAuth(request, this.services, TEST_SIGNING_ENV, this.work, this.address)
		for (const header of response.headers.getSetCookie()) {
			const [pair = '', ...attributes] = header.split('; ')
			const name = pair.slice(0, pair.indexOf('='))
			if (attributes.includes('Max-Age=0')) this.cookies.delete(name)
			else this.cookies.set(name, pair.slice(name.length + 1))
		}
		return response
	}

	async send(path: string, form?: Record<string, string>, headers?: Record<string, string>): Promise<Response> {
		const response = await this.answer(path, form, headers)
		await this.work.settle()
		return response
	}

	ask(email: string, fields: Record<string, string> = {}): Promise<Response> {
		return this.send('/auth/email/start', { app: APP, redirect: RETURN_URL, email, ...fields })
	}

	enterCode(email: string, code: string): Promise<Response> {
		return this.send('/auth/email/code', { app: APP, redirect: RETURN_URL, email, code })
	}

	inspect(token: string): Promise<Response> {
		return this.send('/auth/email/inspect', { token })
	}

	open(token: string, fields: Record<string, string> = {}): Promise<Response> {
		return this.send('/auth/email/open', { token, ...fields })
	}

	/**
	 * Enter the application as its proxy does, with the browser's IAM session, and return the application's own. `redeemedBy`
	 * is an IAM whose settings changed between the code and its exchange.
	 */
	async enter(app: string = APP, redeemedBy: Services = this.services): Promise<{ session: string; expiresAt: number; ephemeral: boolean }> {
		const verifier = randomToken(32)
		const query = new URLSearchParams({
			app,
			redirect: RETURN_URL,
			[AUTH_HANDOFF_STATE_PARAM]: randomToken(16),
			[AUTH_HANDOFF_CHALLENGE_PARAM]: await pkceChallenge(verifier),
		})
		const response = await this.send(`/auth/login?${query}`)
		const location = response.headers.get('Location')
		if (response.status !== 302 || location === null) throw new Error(`the sign-in page asked: ${response.status}`)
		const code = new URL(location).searchParams.get('code') ?? ''
		const { result } = await exchangeAuthCode(redeemedBy, { app, code, verifier, requestId: uuidv7() })
		if (!result.ok) throw new Error(`the code was refused: ${result.reason}`)
		return { session: result.session, expiresAt: result.expiresAt, ephemeral: result.ephemeral === true }
	}
}

/** One token for an application's session, as its proxy asks for one, with the visit it records. */
export async function visit(services: Services, session: string, app: string = APP): Promise<boolean> {
	const outcome = await mintToken(services, TEST_SIGNING_ENV, { app, session, requestId: uuidv7() })
	await outcome.visit?.()
	return outcome.result.ok
}

/** Give a person a confirmed second factor, and return its secret. `world` must hold `keyring`. */
export async function confirmSecondFactor(world: MailWorld, keyring: DataKeyring, person: PrincipalRow): Promise<Uint8Array<ArrayBuffer>> {
	const secret = generateTotpSecret()
	const sealed = await keyring.seal(person.id, secret)
	await world.repositories.secondFactors.begin(person.id, sealed)
	await world.repositories.secondFactors.confirm(
		{ principalId: person.id, ciphertext: sealed.ciphertext, step: totpStep(Date.now() / 1000) - 2, recoveryCodeHashes: [] },
		{
			requestId: 'seed',
			principalId: person.id,
			principalLabel: person.id,
			app: 'propustka',
			action: 'iam.second_factor.enrol',
			resourceType: 'principal',
		},
	)
	return secret
}

/** The code of a second factor's secret now, as its app shows it. */
export function secondFactorCode(secret: Uint8Array<ArrayBuffer>): Promise<string> {
	return totpCode(secret, totpStep(Date.now() / 1000))
}

/** The `Set-Cookie` of `name` in a response, attributes included, or null. */
export function setCookie(response: Response, name: string): string | null {
	return response.headers.getSetCookie().find((header) => header.startsWith(`${name}=`)) ?? null
}
