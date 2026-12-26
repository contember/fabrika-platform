import { SESSION_COOKIE } from '@fabrika/auth-core'
import { unusedDatabase } from '@fabrika/platform/testing'
import { describe, expect, spyOn, test } from 'bun:test'
import { decodeProtectedHeader } from 'jose'
import { createIamApp } from '../app'
import { KNOWN_DEVICE_COOKIE } from '../auth/known-device'
import { OIDC_COOKIE } from '../auth/oidc-flight'
import { handleAuth } from '../auth/routes'
import { SECOND_FACTOR_MAX_ATTEMPTS } from '../auth/second-factor'
import { SECOND_FACTOR_COOKIE } from '../auth/second-factor-challenge'
import { issueSession } from '../auth/sessions'
import { dataKeyId, DataKeyring, parseDataKeys } from '../data-key'
import type { Env } from '../env'
import { BUN_PASSWORD_HASHING } from '../node/password-hashing'
import { type IdTokenVerification, OidcClient } from '../oidc'
import type { PasswordHasher, StoredPasswordHash } from '../password-crypto'
import { sealedValueOf } from '../repositories/second-factors'
import { rewrapSecondFactors } from '../second-factor-keys'
import { hashToken } from '../secret'
import type { Services } from '../services'
import { base32, generateTotpSecret, recoveryCodeHash, totpCode, totpStep } from '../totp'
import { createHarness, type Harness, seedGrant, seedUser, TEST_SIGNING_ENV, TEST_SIGNING_KEYS } from './helpers/harness'

const ISSUER = 'https://iam.example.com'
const PASSWORD = 'a valid long password'
const exec = { waitUntil() {} }

class PlainHasher implements PasswordHasher {
	async hash(password: string): Promise<StoredPasswordHash> {
		return { algorithm: 'test', parameters: '{}', salt: 'salt', passwordHash: `hash:${password}` }
	}

	async verify(password: string, stored: StoredPasswordHash) {
		return { valid: stored.passwordHash === `hash:${password}`, needsRehash: false }
	}
}

function randomDataKey(): Uint8Array<ArrayBuffer> {
	return crypto.getRandomValues(new Uint8Array(new ArrayBuffer(32)))
}

function keyBase64(key: Uint8Array<ArrayBuffer>): string {
	return btoa(String.fromCharCode(...key))
}

interface Fixture {
	h: Harness
	services: Services
	/** The raw keys of `FABRIKA_IAM_DATA_KEY`, the one that seals first. */
	keys: readonly Uint8Array<ArrayBuffer>[]
	keyring: DataKeyring
	send(request: Request): Promise<Response>
	/** A user with a password who holds `admin` at the installation. */
	admin(email: string): Promise<string>
	/** Enrol `principalId` directly, as the enrolment's two steps do: a known secret, confirmed, with `codes`. */
	enrol(principalId: string, codes?: readonly string[]): Promise<Uint8Array<ArrayBuffer>>
	login(email: string): Promise<Response>
	submitCode(challenge: string, code: string): Promise<Response>
	auditActions(): string[]
	authLog(): { decision: string; reason: string | null; principal_id: string | null }[]
}

/** The provider of the `oidc` fixture, without the network: it always names the principal `admin('admin@example.com')` made. */
class AdminOidc extends OidcClient {
	constructor() {
		super(
			{
				issuer: 'https://idp.test',
				clientId: 'x',
				clientSecret: 'y',
				redirectUri: `${ISSUER}/auth/callback`,
				scopes: '',
				requireVerifiedEmail: true,
				requiredClaims: new Map(),
			},
			{
				metadata: {
					issuer: 'https://idp.test',
					authorizationEndpoint: 'https://idp.test/authorize',
					tokenEndpoint: 'https://idp.test/token',
					jwksUri: 'https://idp.test/jwks',
				},
			},
		)
	}
	override async exchangeCode(): Promise<string | null> {
		return 'id-token'
	}
	override async verifyIdToken(): Promise<IdTokenVerification> {
		return { ok: true, identity: { sub: 'sub-admin@example.com', email: 'admin@example.com' } }
	}
}

/** `keys` configures `FABRIKA_IAM_DATA_KEY` (one fresh key by default); `h` reuses another fixture's database, as a restart would. */
function fixture(options: { dataKey?: boolean; oidc?: boolean; keys?: readonly Uint8Array<ArrayBuffer>[]; h?: Harness } = {}): Fixture {
	const h = options.h ?? createHarness()
	const keys = options.keys ?? [randomDataKey()]
	const keyring = new DataKeyring(keys)
	const services = h.makeServices({
		issuer: ISSUER,
		environment: 'stage',
		authentication: { oidc: options.oidc === true, password: true },
		oidc: new AdminOidc(),
		passwordHasher: new PlainHasher(),
		dataKey: options.dataKey === false ? null : keyring,
	})
	const hasher = new PlainHasher()
	const send = (request: Request) => handleAuth(request, services, TEST_SIGNING_ENV, exec)
	const form = (path: string, body: Record<string, string>, cookie?: string) => {
		const headers = new Headers({ Origin: ISSUER, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/x-www-form-urlencoded' })
		if (cookie !== undefined) headers.set('Cookie', cookie)
		return new Request(`${ISSUER}${path}`, { method: 'POST', headers, body: new URLSearchParams(body) })
	}
	return {
		h,
		services,
		keys,
		keyring,
		send,
		admin: async (email) => {
			const id = seedUser(h.sqlite, { sub: `sub-${email}`, email })
			seedGrant(h.sqlite, id, 'admin', null)
			await h.repositories.passwords.enableEnrollment(id)
			await h.repositories.passwords.upsertCredential(id, await hasher.hash(PASSWORD))
			return id
		},
		enrol: async (principalId, codes = []) => {
			const secret = generateTotpSecret()
			const sealed = await keyring.seal(principalId, secret)
			expect(await h.repositories.secondFactors.begin(principalId, sealed)).toBe(true)
			const confirmed = await h.repositories.secondFactors.confirm({
				principalId,
				ciphertext: sealed.ciphertext,
				step: totpStep(Date.now() / 1000) - 2,
				recoveryCodeHashes: await Promise.all(codes.map((code) => recoveryCodeHash(principalId, code))),
			}, { requestId: 'seed', principalId, principalLabel: principalId, app: 'propustka', action: 'iam.second_factor.enrol', resourceType: 'principal' })
			expect(confirmed).toBe(true)
			return secret
		},
		login: (email) => send(form('/auth/login', { email, password: PASSWORD })),
		submitCode: (challenge, code) => send(form('/auth/second-factor', { code }, `${SECOND_FACTOR_COOKIE}=${challenge}`)),
		auditActions: () =>
			h.sqlite.query<{ action: string }, []>('SELECT action FROM audit_events ORDER BY created_at, id').all().map((row) => row.action),
		authLog: () =>
			h.sqlite.query<{ decision: string; reason: string | null; principal_id: string | null }, []>(
				'SELECT decision, reason, principal_id FROM auth_log ORDER BY id',
			).all(),
	}
}

function setCookie(response: Response, name: string): string | null {
	const header = response.headers.getSetCookie().find((value) => value.startsWith(`${name}=`))
	return header === undefined ? null : header.slice(name.length + 1).split(';')[0] ?? null
}

function challengeOf(response: Response): string {
	const value = setCookie(response, SECOND_FACTOR_COOKIE)
	if (value === null || value === '') throw new Error('no challenge cookie')
	return value
}

async function currentCode(secret: Uint8Array<ArrayBuffer>): Promise<string> {
	return totpCode(secret, totpStep(Date.now() / 1000))
}

/** A six-digit code that no step the server may accept during this test matches. */
async function wrongCode(secret: Uint8Array<ArrayBuffer>): Promise<string> {
	const now = totpStep(Date.now() / 1000)
	const valid = new Set(await Promise.all([now - 1, now, now + 1, now + 2].map((step) => totpCode(secret, step))))
	for (let candidate = 0;; candidate++) {
		const code = String(candidate).padStart(6, '0')
		if (!valid.has(code)) return code
	}
}

function base32Decode(value: string): Uint8Array<ArrayBuffer> {
	const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
	let bits = 0
	let buffer = 0
	const out: number[] = []
	for (const character of value.replaceAll(' ', '')) {
		buffer = (buffer << 5) | alphabet.indexOf(character)
		bits += 5
		if (bits >= 8) {
			out.push((buffer >>> (bits - 8)) & 0xff)
			bits -= 8
		}
	}
	const bytes = new Uint8Array(new ArrayBuffer(out.length))
	bytes.set(out)
	return bytes
}

describe('TOTP', () => {
	test('matches the RFC 6238 SHA-1 vectors, cut to six digits', async () => {
		const secret = new Uint8Array(new ArrayBuffer(20))
		secret.set(new TextEncoder().encode('12345678901234567890'))
		const vectors: [number, string][] = [[59, '287082'], [1111111109, '081804'], [1111111111, '050471'], [1234567890, '005924'], [2000000000, '279037']]
		for (const [time, code] of vectors) expect(await totpCode(secret, totpStep(time))).toBe(code)
		expect(base32(secret)).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ')
	})
})

describe('the data key', () => {
	test('a sealed secret opens only for its owner and only under its key, and names that key', async () => {
		const key = randomDataKey()
		const keyring = new DataKeyring([key])
		const secret = generateTotpSecret()
		const sealed = await keyring.seal('user-a', secret)
		expect(sealed.keyId).toBe(await dataKeyId(key))
		expect(await keyring.open('user-a', sealed)).toEqual({ value: secret, stale: false })
		await expect(keyring.open('user-b', sealed)).rejects.toThrow()
		await expect(new DataKeyring([randomDataKey()]).open('user-a', sealed)).rejects.toThrow('no configured FABRIKA_IAM_DATA_KEY')
	})

	test('a keyring seals with its first key, opens with any, and re-wraps only the data key under the first', async () => {
		const [a, b] = [randomDataKey(), randomDataKey()]
		const secret = generateTotpSecret()
		const underA = await new DataKeyring([a]).seal('user-a', secret)
		const rotated = new DataKeyring([b, a])

		expect(await rotated.open('user-a', underA)).toEqual({ value: secret, stale: true })
		expect((await rotated.seal('user-a', secret)).keyId).toBe(await dataKeyId(b))

		const underB = await rotated.rewrap('user-a', underA)
		if (underB === null) throw new Error('a value under the old key was not re-wrapped')
		expect(underB.keyId).toBe(await dataKeyId(b))
		expect(underB.ciphertext).toBe(underA.ciphertext)
		expect(underB.valueIv).toBe(underA.valueIv)
		expect(await rotated.rewrap('user-a', underB)).toBeNull()
		expect(await new DataKeyring([b]).open('user-a', underB)).toEqual({ value: secret, stale: false })
		await expect(new DataKeyring([a]).open('user-a', underB)).rejects.toThrow()
		await expect(rotated.rewrap('user-b', underA)).rejects.toThrow()
	})

	test('a value is opened by the key its id names, without trying the others first', async () => {
		const [a, b, c] = [randomDataKey(), randomDataKey(), randomDataKey()]
		const secret = generateTotpSecret()
		const underA = await new DataKeyring([a]).seal('user-a', secret)
		const rotated = new DataKeyring([c, b, a])
		await rotated.activeId()
		const decrypt = spyOn(crypto.subtle, 'decrypt')
		try {
			expect((await rotated.open('user-a', underA)).value).toEqual(secret)
			// One unwrap under A, the key the id names, and the value itself; trying the list in order would be four.
			expect(decrypt).toHaveBeenCalledTimes(2)
		} finally {
			decrypt.mockRestore()
		}
	})

	test('a value is opened by the key that wraps it, whatever key id it carries', async () => {
		const [a, b] = [randomDataKey(), randomDataKey()]
		const secret = generateTotpSecret()
		const underA = await new DataKeyring([a]).seal('user-a', secret)
		const rotated = new DataKeyring([b, a])
		// Sealed before key ids were stored: no id, so every key is tried; stale, because the id is missing.
		expect(await rotated.open('user-a', { ...underA, keyId: null })).toEqual({ value: secret, stale: true })
		expect(await new DataKeyring([a]).open('user-a', { ...underA, keyId: null })).toEqual({ value: secret, stale: true })
		const named = await new DataKeyring([a]).rewrap('user-a', { ...underA, keyId: null })
		expect(named?.keyId).toBe(await dataKeyId(a))
		// An id that names the other key costs one failed try, not the value.
		expect(await rotated.open('user-a', { ...underA, keyId: await dataKeyId(b) })).toEqual({ value: secret, stale: true })
	})

	test('the boot parses a list of distinct 32-byte base64 keys, and unset is no key', async () => {
		const [a, b] = [randomDataKey(), randomDataKey()]
		expect(parseDataKeys(undefined)).toBeNull()
		expect(parseDataKeys('  ')).toBeNull()
		expect(() => parseDataKeys(btoa('short'))).toThrow('32 bytes')
		expect(() => parseDataKeys('not base64 !')).toThrow('base64')
		expect(parseDataKeys(keyBase64(a))?.size).toBe(1)
		const list = parseDataKeys(` ${keyBase64(b)} , ${keyBase64(a)} `)
		expect(list?.size).toBe(2)
		expect(await list?.activeId()).toBe(await dataKeyId(b))
		expect(() => parseDataKeys(`${keyBase64(b)},${btoa('short')}`)).toThrow('FABRIKA_IAM_DATA_KEY entry 2 must be 32 bytes')
		expect(() => parseDataKeys(`${keyBase64(b)},`)).toThrow('entry 2 is empty')
		expect(() => parseDataKeys(`${keyBase64(a)},${keyBase64(a)}`)).toThrow('the same key twice')
	})
})

describe('enrolment', () => {
	test('an administrator enrols an authenticator: the secret is stored sealed, the recovery codes hashed, the enrolment audited', async () => {
		const f = fixture()
		const admin = await f.admin('admin@example.com')
		const cookie = `${SESSION_COOKIE}=${await f.h.signSession(admin, { idpSub: null, authenticationMethod: 'password' })}`
		const request = (step?: string, code?: string) =>
			step === undefined
				? new Request(`${ISSUER}/auth/second-factor/enrol`, { headers: { Cookie: cookie } })
				: new Request(`${ISSUER}/auth/second-factor/enrol`, {
					method: 'POST',
					headers: { Cookie: cookie, Origin: ISSUER, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/x-www-form-urlencoded' },
					body: new URLSearchParams({ step, ...(code === undefined ? {} : { code }) }),
				})

		const intro = await f.send(request())
		expect(intro.status).toBe(200)
		expect(await intro.text()).toContain('Set up an authenticator app')

		const started = await f.send(request('start'))
		expect(started.status).toBe(200)
		const html = await started.text()
		expect(html).toContain('src="data:image/svg+xml;base64,')
		const key = /<code>([A-Z2-7 ]+)<\/code>/.exec(html)?.[1]
		if (key === undefined) throw new Error('no key on the page')
		const secret = base32Decode(key)

		const stored = await f.h.repositories.secondFactors.get(admin)
		if (stored === null) throw new Error('no stored factor')
		expect(stored.confirmed_at).toBeNull()
		expect(JSON.stringify(stored)).not.toContain(key.replaceAll(' ', ''))
		expect((await f.keyring.open(admin, sealedValueOf(stored))).value).toEqual(secret)

		const refused = await f.send(request('confirm', await wrongCode(secret)))
		expect(refused.status).toBe(400)
		expect(await f.h.repositories.secondFactors.isConfirmed(admin)).toBe(false)

		const confirmed = await f.send(request('confirm', await currentCode(secret)))
		expect(confirmed.status).toBe(200)
		const codes = [...(await confirmed.text()).matchAll(/<li><code>([a-z2-7-]+)<\/code><\/li>/g)].map((match) => match[1])
		expect(codes).toHaveLength(10)
		expect(await f.h.repositories.secondFactors.isConfirmed(admin)).toBe(true)
		const hashes = f.h.sqlite.query<{ code_hash: string }, [string]>('SELECT code_hash FROM second_factor_recovery_codes WHERE principal_id = ?').all(
			admin,
		)
		expect(hashes).toHaveLength(10)
		for (const { code_hash } of hashes) expect(codes.some((code) => code !== undefined && code_hash.includes(code.replaceAll('-', '')))).toBe(false)
		expect(f.auditActions()).toEqual(['iam.second_factor.enrol'])

		// A confirmed factor is not replaced by starting again.
		const again = await f.send(request('start'))
		expect(await again.text()).toContain('Two-step sign-in is on')
		expect((await f.keyring.open(admin, sealedValueOf((await f.h.repositories.secondFactors.get(admin)) ?? stored))).value).toEqual(secret)
	})

	test('a person who administers nothing cannot enrol, and without the data key nobody can', async () => {
		const f = fixture()
		const user = seedUser(f.h.sqlite, { sub: 'sub-user', email: 'user@example.com' })
		const userCookie = `${SESSION_COOKIE}=${await f.h.signSession(user, { idpSub: null, authenticationMethod: 'password' })}`
		expect((await f.send(new Request(`${ISSUER}/auth/second-factor/enrol`, { headers: { Cookie: userCookie } }))).status).toBe(403)

		const keyless = fixture({ dataKey: false })
		const admin = await keyless.admin('admin@example.com')
		const adminCookie = `${SESSION_COOKIE}=${await keyless.h.signSession(admin, { idpSub: null, authenticationMethod: 'password' })}`
		const page = await keyless.send(new Request(`${ISSUER}/auth/second-factor/enrol`, { headers: { Cookie: adminCookie } }))
		expect(page.status).toBe(503)
		expect(await page.text()).toContain('cannot store authenticator keys yet')
	})
})

describe('sign-in with a second factor', () => {
	test('an enrolled administrator gets no session until a valid code, which opens the login it held', async () => {
		const f = fixture()
		const admin = await f.admin('admin@example.com')
		const secret = await f.enrol(admin)

		const first = await f.login('admin@example.com')
		expect(first.status).toBe(200)
		expect(await first.text()).toContain('Two-step sign-in')
		expect(setCookie(first, SESSION_COOKIE)).toBeNull()
		expect(setCookie(first, KNOWN_DEVICE_COOKIE)).toBeNull()
		expect(f.authLog()).toEqual([])
		expect(decodeProtectedHeader(challengeOf(first)).alg).toBe('HS256')

		const verified = await f.submitCode(challengeOf(first), await currentCode(secret))
		expect(verified.status).toBe(302)
		expect(setCookie(verified, SESSION_COOKIE)).not.toBeNull()
		expect(decodeProtectedHeader(setCookie(verified, KNOWN_DEVICE_COOKIE) ?? '').alg).toBe('HS256')
		expect(setCookie(verified, SECOND_FACTOR_COOKIE)).toBe('')
		expect(f.authLog()).toEqual([{ decision: 'allow', reason: 'password_login', principal_id: admin }])
	})

	test('a principal disabled while its code was pending gets no session', async () => {
		const f = fixture()
		const admin = await f.admin('admin@example.com')
		const secret = await f.enrol(admin)
		const challenge = challengeOf(await f.login('admin@example.com'))
		expect(await f.h.repositories.principals.disablePrincipal(admin)).toBe(true)

		const late = await f.submitCode(challenge, await currentCode(secret))
		expect(late.status).toBe(400)
		expect(setCookie(late, SESSION_COOKIE)).toBeNull()
		expect(f.authLog()).toEqual([{ decision: 'deny', reason: 'second_factor_expired', principal_id: admin }])
	})

	test('a wrong code is refused and logged, and an accepted code is not accepted twice', async () => {
		const f = fixture()
		const admin = await f.admin('admin@example.com')
		const secret = await f.enrol(admin)
		const challenge = challengeOf(await f.login('admin@example.com'))

		const wrong = await f.submitCode(challenge, await wrongCode(secret))
		expect(wrong.status).toBe(401)
		expect(await wrong.text()).toContain('This code is not valid.')
		expect(setCookie(wrong, SESSION_COOKIE)).toBeNull()
		expect(f.authLog()).toEqual([{ decision: 'deny', reason: 'second_factor_invalid', principal_id: admin }])

		const code = await currentCode(secret)
		expect((await f.submitCode(challenge, code)).status).toBe(302)
		const replay = await f.submitCode(challengeOf(await f.login('admin@example.com')), code)
		expect(replay.status).toBe(401)
		expect(setCookie(replay, SESSION_COOKIE)).toBeNull()
	})

	test(`after ${SECOND_FACTOR_MAX_ATTEMPTS} attempts the account waits, even with a valid code, and the burst is audited once`, async () => {
		const f = fixture()
		const admin = await f.admin('admin@example.com')
		const secret = await f.enrol(admin)
		const challenge = challengeOf(await f.login('admin@example.com'))
		const wrong = await wrongCode(secret)
		for (let attempt = 0; attempt < SECOND_FACTOR_MAX_ATTEMPTS; attempt++) expect((await f.submitCode(challenge, wrong)).status).toBe(401)

		const blocked = await f.submitCode(challenge, await currentCode(secret))
		expect(blocked.status).toBe(429)
		expect(setCookie(blocked, SESSION_COOKIE)).toBeNull()
		expect((await f.submitCode(challenge, wrong)).status).toBe(429)
		expect(f.auditActions().filter((action) => action === 'iam.second_factor.throttle')).toHaveLength(1)
		expect(f.authLog().at(-1)).toEqual({ decision: 'deny', reason: 'second_factor_throttled', principal_id: admin })
	})

	test('while app codes are blocked, a recovery code still signs in and a wrong one is refused as invalid, both logged', async () => {
		const f = fixture()
		const admin = await f.admin('admin@example.com')
		const secret = await f.enrol(admin, ['abcd-efgh-ijkl-mnop', 'qrst-uvwx-yz23-4567'])
		const challenge = challengeOf(await f.login('admin@example.com'))
		const wrong = await wrongCode(secret)
		for (let attempt = 0; attempt < SECOND_FACTOR_MAX_ATTEMPTS; attempt++) expect((await f.submitCode(challenge, wrong)).status).toBe(401)
		const blocked = await f.submitCode(challenge, await currentCode(secret))
		expect(blocked.status).toBe(429)
		expect(await blocked.text()).toContain('A recovery code you have not used works now.')

		const guessed = await f.submitCode(challenge, 'zzzz-zzzz-zzzz-zzzz')
		expect(guessed.status).toBe(401)
		expect(setCookie(guessed, SESSION_COOKIE)).toBeNull()
		expect(f.authLog().at(-1)).toEqual({ decision: 'deny', reason: 'second_factor_invalid', principal_id: admin })

		const recovered = await f.submitCode(challenge, 'qrst-uvwx-yz23-4567')
		expect(recovered.status).toBe(302)
		expect(setCookie(recovered, SESSION_COOKIE)).not.toBeNull()
		expect(f.authLog().at(-1)).toEqual({ decision: 'allow', reason: 'password_login', principal_id: admin })
		expect((await f.h.repositories.secondFactors.status(admin)).recoveryCodesLeft).toBe(1)
	})

	test('a recovery code signs in once, audited, also when the data key is gone', async () => {
		const f = fixture()
		const admin = await f.admin('admin@example.com')
		await f.enrol(admin, ['abcd-efgh-ijkl-mnop', 'qrst-uvwx-yz23-4567'])
		// The installation lost its key: codes from the app cannot be checked, recovery codes still can.
		const keyless = f.h.makeServices({
			issuer: ISSUER,
			environment: 'stage',
			authentication: { oidc: false, password: true },
			passwordHasher: new PlainHasher(),
		})
		const send = (request: Request) => handleAuth(request, keyless, TEST_SIGNING_ENV, exec)
		const post = (path: string, body: Record<string, string>, cookie?: string) =>
			send(
				new Request(`${ISSUER}${path}`, {
					method: 'POST',
					headers: {
						Origin: ISSUER,
						'Sec-Fetch-Site': 'same-origin',
						'Content-Type': 'application/x-www-form-urlencoded',
						...(cookie === undefined ? {} : { Cookie: cookie }),
					},
					body: new URLSearchParams(body),
				}),
			)
		const challenge = challengeOf(await post('/auth/login', { email: 'admin@example.com', password: PASSWORD }))
		const appCode = await post('/auth/second-factor', { code: '123456' }, `${SECOND_FACTOR_COOKIE}=${challenge}`)
		expect(appCode.status).toBe(503)
		expect(await appCode.text()).toContain('Use a recovery code')

		const recovered = await post('/auth/second-factor', { code: 'ABCD EFGH IJKL MNOP' }, `${SECOND_FACTOR_COOKIE}=${challenge}`)
		expect(recovered.status).toBe(302)
		expect(setCookie(recovered, SESSION_COOKIE)).not.toBeNull()
		expect(f.auditActions()).toEqual(['iam.second_factor.enrol', 'iam.second_factor.recovery_code.use'])
		expect((await f.h.repositories.secondFactors.status(admin)).recoveryCodesLeft).toBe(1)

		const again = challengeOf(await post('/auth/login', { email: 'admin@example.com', password: PASSWORD }))
		expect((await post('/auth/second-factor', { code: 'abcd-efgh-ijkl-mnop' }, `${SECOND_FACTOR_COOKIE}=${again}`)).status).toBe(401)
	})

	test('a missing or forged challenge opens nothing', async () => {
		const f = fixture()
		const admin = await f.admin('admin@example.com')
		const secret = await f.enrol(admin)
		const forged = await f.submitCode('not-a-signed-challenge', await currentCode(secret))
		expect(forged.status).toBe(400)
		expect(setCookie(forged, SESSION_COOKIE)).toBeNull()
		expect(f.authLog()).toEqual([{ decision: 'deny', reason: 'second_factor_expired', principal_id: null }])
	})

	test('every OIDC and password login of an enrolled principal waits for the code; one not enrolled does not', async () => {
		const f = fixture()
		const admin = await f.admin('admin@example.com')
		const other = await f.admin('other@example.com')
		await f.enrol(admin)
		const open = (principalId: string, authenticationMethod: 'oidc' | 'password', reason: string) =>
			issueSession(new Request(`${ISSUER}/auth/callback`), f.services, TEST_SIGNING_ENV, exec, {
				client: { ip: null, userAgent: null },
				principalId,
				signInRevision: 0,
				authenticationMethod,
				...(authenticationMethod === 'oidc' ? { idpSub: `idp-${principalId}` } : {}),
				redirect: null,
				reason,
				requestId: `request-${reason}`,
			})
		for (const [method, reason] of [['oidc', 'login'], ['password', 'password_reset'], ['password', 'invitation_enrollment']] as const) {
			const response = await open(admin, method, reason)
			expect(response.status).toBe(200)
			expect(setCookie(response, SESSION_COOKIE)).toBeNull()
			expect(setCookie(response, SECOND_FACTOR_COOKIE)).not.toBeNull()
		}
		expect((await open(other, 'oidc', 'login')).status).toBe(302)
	})
})

describe('a sign-in that waits for its code ends when the account changes', () => {
	const RECOVERY = 'abcd-efgh-ijkl-mnop'
	const record = (principalId: string, action: string) => ({
		requestId: `request-${action}`,
		principalId,
		principalLabel: principalId,
		app: 'propustka',
		action,
		resourceType: 'principal',
		resourceId: principalId,
	})

	/** Each leaves an enabled account that can still sign in, and answers the authenticator it holds then. All within the same second. */
	const changes: Record<string, (f: Fixture, id: string, secret: Uint8Array<ArrayBuffer>) => Promise<Uint8Array<ArrayBuffer>>> = {
		'every sign-in of the account was ended, and none was open': async (f, id, secret) => {
			expect(await f.h.repositories.sessions.revokeSessionsForPrincipal(id)).toBe(0)
			return secret
		},
		'every sign-in of the account was ended': async (f, id, secret) => {
			await f.h.signSession(id, { idpSub: null, authenticationMethod: 'password' })
			expect(await f.h.repositories.sessions.revokeSessionsForPrincipal(id)).toBe(1)
			return secret
		},
		'the password was replaced': async (f, id, secret) => {
			await f.h.repositories.passwords.upsertCredential(id, await new PlainHasher().hash('another long password'))
			return secret
		},
		'the password was reset': async (f, id, secret) => {
			await f.h.repositories.passwords.issueActionToken({
				principalId: id,
				purpose: 'reset',
				tokenHash: 'reset-hash',
				expiresAt: Math.floor(Date.now() / 1000) + 600,
			})
			// Asking for a reset ends nothing; completing it does.
			const completed = await f.h.repositories.passwords.completeAction({
				tokenHash: 'reset-hash',
				purpose: 'reset',
				password: await new PlainHasher().hash(PASSWORD),
			})
			expect(completed?.principalId).toBe(id)
			return secret
		},
		'password sign-in was switched off': async (f, id, secret) => {
			await f.h.repositories.passwords.disableCredential(id)
			return secret
		},
		'the second factor was reset and enrolled again': async (f, id) => {
			expect(await f.h.repositories.secondFactors.reset(id, record(id, 'iam.second_factor.reset'))).toBe(true)
			return f.enrol(id, [RECOVERY])
		},
		'the account was disabled and enabled again': async (f, id, secret) => {
			expect(await f.h.repositories.principals.disablePrincipal(id)).toBe(true)
			expect(await f.h.repositories.principals.enablePrincipal(id)).toBe(true)
			return secret
		},
		'an external account became internal': async (f, id, secret) => {
			expect(await f.h.repositories.principals.promoteToInternal(id)).toBe(true)
			return secret
		},
	}

	async function waiting(method: 'password' | 'oidc', external = false) {
		const f = fixture({ oidc: true })
		const id = await f.admin('admin@example.com')
		if (external) f.h.sqlite.run("UPDATE principals SET affiliation = 'external' WHERE id = ?", [id])
		const secret = await f.enrol(id, [RECOVERY])
		return { f, id, secret, challenge: challengeOf(await open(f, method)) }
	}

	async function open(f: Fixture, method: 'password' | 'oidc'): Promise<Response> {
		if (method === 'password') return f.login('admin@example.com')
		const started = await f.send(new Request(`${ISSUER}/auth/oidc/start`))
		const state = new URL(started.headers.get('location') ?? '').searchParams.get('state')
		return f.send(
			new Request(`${ISSUER}/auth/callback?code=code&state=${state}`, { headers: { Cookie: `${OIDC_COOKIE}=${setCookie(started, OIDC_COOKIE)}` } }),
		)
	}

	for (const method of ['password', 'oidc'] as const) {
		for (const [name, change] of Object.entries(changes)) {
			const external = name.startsWith('an external')
			// OIDC signs no external person in.
			if (external && method === 'oidc') continue
			test(`${method}: ${name}`, async () => {
				const { f, id, secret, challenge } = await waiting(method, external)
				const current = await change(f, id, secret)
				for (const code of [await currentCode(current), RECOVERY]) {
					const late = await f.submitCode(challenge, code)
					expect(late.status).toBe(400)
					expect(setCookie(late, SESSION_COOKIE)).toBeNull()
					expect(f.authLog().at(-1)).toEqual({ decision: 'deny', reason: 'second_factor_expired', principal_id: id })
				}
				// The refusal spent neither code: a sign-in that starts now goes on with the recovery code.
				expect((await f.h.repositories.secondFactors.status(id)).recoveryCodesLeft).toBe(1)
				expect((await f.submitCode(challengeOf(await open(f, 'oidc')), RECOVERY)).status).toBe(302)
			})
		}

		test(`${method}: two sign-ins that wait at once both open, and neither ends the other`, async () => {
			const { f, id, secret, challenge } = await waiting(method)
			const second = challengeOf(await open(f, method))
			// A session ended one by one, a logout and a new sign-in are not the account's.
			await f.h.repositories.sessions.revokeSessionById(
				await f.h.repositories.sessions.createSession({
					tokenHash: 'elsewhere',
					principalId: id,
					authenticationMethod: 'password',
					expiresAt: Math.floor(Date.now() / 1000) + 600,
				}),
			)
			for (const [held, code] of [[challenge, await currentCode(secret)], [second, RECOVERY]] as const) {
				const opened = await f.submitCode(held, code)
				expect(opened.status).toBe(302)
				expect(setCookie(opened, SESSION_COOKIE)).not.toBeNull()
			}
			expect(await f.h.repositories.sessions.countUnrevokedSessions(id)).toBe(2)
		})
	}

	test('a change between the check of the code and the session leaves no session', async () => {
		const { f, id, secret, challenge } = await waiting('password')
		const accept = f.services.repositories.secondFactors.acceptStep.bind(f.services.repositories.secondFactors)
		const accepting = spyOn(f.services.repositories.secondFactors, 'acceptStep').mockImplementation(async (principalId, step) => {
			const accepted = await accept(principalId, step)
			await f.h.repositories.sessions.revokeSessionsForPrincipal(id)
			return accepted
		})
		try {
			const late = await f.submitCode(challenge, await currentCode(secret))
			expect(late.status).toBe(400)
			expect(setCookie(late, SESSION_COOKIE)).toBeNull()
		} finally {
			accepting.mockRestore()
		}
		expect(await f.h.repositories.sessions.countUnrevokedSessions(id)).toBe(0)
		expect(f.authLog()).toEqual([{ decision: 'deny', reason: 'second_factor_expired', principal_id: id }])
	})

	async function completeReset(f: Fixture, id: string): Promise<Response> {
		const token = 'reset-token-of-at-least-32-characters'
		await f.h.repositories.passwords.issueActionToken({
			principalId: id,
			purpose: 'reset',
			tokenHash: await hashToken(token),
			expiresAt: Math.floor(Date.now() / 1000) + 600,
		})
		return f.send(
			new Request(`${ISSUER}/auth/password/reset`, {
				method: 'POST',
				headers: { Origin: ISSUER, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/x-www-form-urlencoded' },
				body: new URLSearchParams({ token, password: 'a new and valid password' }),
			}),
		)
	}

	test('a completed password reset waits for the code and opens', async () => {
		const { f, id, secret } = await waiting('password')
		expect((await f.submitCode(challengeOf(await completeReset(f, id)), await currentCode(secret))).status).toBe(302)
	})

	test('a change right after a password reset completed ends the sign-in that reset opened', async () => {
		const { f, id, secret } = await waiting('password')
		const complete = f.services.repositories.passwords.completeAction.bind(f.services.repositories.passwords)
		const completing = spyOn(f.services.repositories.passwords, 'completeAction').mockImplementation(async (input, audit) => {
			const completed = await complete(input, audit)
			await f.h.repositories.sessions.revokeSessionsForPrincipal(id)
			return completed
		})
		try {
			expect((await f.submitCode(challengeOf(await completeReset(f, id)), await currentCode(secret))).status).toBe(400)
		} finally {
			completing.mockRestore()
		}
	})
})

describe('rotating the data key', () => {
	function storedKeyIds(f: Fixture): (string | null)[] {
		return f.h.sqlite.query<{ key_id: string | null }, []>('SELECT key_id FROM second_factors ORDER BY principal_id').all().map((row) => row.key_id)
	}

	/** A sign-in with the code of the current step plus `ahead`: a step is accepted once, so a second sign-in uses the next. */
	async function signIn(f: Fixture, email: string, secret: Uint8Array<ArrayBuffer>, ahead = 0): Promise<Response> {
		return f.submitCode(challengeOf(await f.login(email)), await totpCode(secret, totpStep(Date.now() / 1000) + ahead))
	}

	test('A to B: an enrolled administrator signs in with the same authenticator throughout, and the old key can go', async () => {
		const [a, b] = [randomDataKey(), randomDataKey()]
		const before = fixture({ keys: [a] })
		const admin = await before.admin('admin@example.com')
		const secret = await before.enrol(admin)
		const sealedUnderA = await before.h.repositories.secondFactors.get(admin)
		expect(storedKeyIds(before)).toEqual([await dataKeyId(a)])

		// The operator sets FABRIKA_IAM_DATA_KEY=B,A: the sign-in opens the secret under A and re-wraps it under B.
		const rotating = fixture({ keys: [b, a], h: before.h })
		const signedIn = await signIn(rotating, 'admin@example.com', secret)
		expect(signedIn.status).toBe(302)
		expect(setCookie(signedIn, SESSION_COOKIE)).not.toBeNull()
		const rewrapped = await rotating.h.repositories.secondFactors.get(admin)
		expect(storedKeyIds(rotating)).toEqual([await dataKeyId(b)])
		expect(rewrapped?.ciphertext).toBe(sealedUnderA?.ciphertext)
		expect(rewrapped?.wrapped_dek).not.toBe(sealedUnderA?.wrapped_dek)
		expect(await rotating.h.repositories.secondFactors.isConfirmed(admin)).toBe(true)

		// Then FABRIKA_IAM_DATA_KEY=B: A is gone, and the authenticator still works. No reset was recorded.
		const after = fixture({ keys: [b], h: before.h })
		expect((await signIn(after, 'admin@example.com', secret, 1)).status).toBe(302)
		expect(after.auditActions()).toEqual(['iam.second_factor.enrol'])
	})

	test('during a rotation a new enrolment is sealed under the first key', async () => {
		const [a, b] = [randomDataKey(), randomDataKey()]
		const f = fixture({ keys: [b, a] })
		const admin = await f.admin('admin@example.com')
		const cookie = `${SESSION_COOKIE}=${await f.h.signSession(admin, { idpSub: null, authenticationMethod: 'password' })}`
		const started = await f.send(
			new Request(`${ISSUER}/auth/second-factor/enrol`, {
				method: 'POST',
				headers: { Cookie: cookie, Origin: ISSUER, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/x-www-form-urlencoded' },
				body: new URLSearchParams({ step: 'start' }),
			}),
		)
		expect(started.status).toBe(200)
		expect(storedKeyIds(f)).toEqual([await dataKeyId(b)])
		const stored = await f.h.repositories.secondFactors.get(admin)
		if (stored === null) throw new Error('no stored factor')
		await expect(new DataKeyring([a]).open(admin, sealedValueOf(stored))).rejects.toThrow()
	})

	test('the maintenance pass re-wraps every secret the first key does not wrap, then logs that the old key can go', async () => {
		const [a, b] = [randomDataKey(), randomDataKey()]
		const before = fixture({ keys: [a] })
		const enrolled: [string, Uint8Array<ArrayBuffer>][] = []
		for (const email of ['one@example.com', 'two@example.com', 'three@example.com']) {
			const id = await before.admin(email)
			enrolled.push([email, await before.enrol(id)])
		}
		// One secret sealed before key ids were stored.
		before.h.sqlite.run('UPDATE second_factors SET key_id = NULL WHERE principal_id = (SELECT MIN(principal_id) FROM second_factors)')

		const rotating = fixture({ keys: [b, a], h: before.h })
		const logged = spyOn(console, 'info').mockImplementation(() => {})
		try {
			expect(await rewrapSecondFactors(rotating.services)).toEqual({ rewrapped: 3, unreadable: 0, remaining: 0 })
			expect(storedKeyIds(rotating)).toEqual(Array(3).fill(await dataKeyId(b)))
			expect(logged.mock.calls.map((call) => String(call[0]))).toEqual([
				'FABRIKA_IAM_DATA_KEY (2 keys): 3 authenticators re-wrapped, 0 not wrapped by the first key; every one is wrapped by the first key, so the other keys can be removed',
			])
			expect(await rewrapSecondFactors(rotating.services)).toEqual({ rewrapped: 0, unreadable: 0, remaining: 0 })

			// With one key and nothing left the pass is silent.
			logged.mockClear()
			const after = fixture({ keys: [b], h: before.h })
			expect(await rewrapSecondFactors(after.services)).toEqual({ rewrapped: 0, unreadable: 0, remaining: 0 })
			expect(logged).not.toHaveBeenCalled()
			for (const [email, secret] of enrolled) expect((await signIn(after, email, secret)).status).toBe(302)
		} finally {
			logged.mockRestore()
		}
	})

	test('a secret no configured key opens stays as it is, counted, and the rest are still re-wrapped', async () => {
		const [a, b, lost] = [randomDataKey(), randomDataKey(), randomDataKey()]
		const before = fixture({ keys: [a] })
		await before.enrol(await before.admin('one@example.com'))
		const orphaned = fixture({ keys: [lost], h: before.h })
		await orphaned.enrol(await orphaned.admin('two@example.com'))

		const rotating = fixture({ keys: [b, a], h: before.h })
		const logged = spyOn(console, 'info').mockImplementation(() => {})
		try {
			expect(await rewrapSecondFactors(rotating.services)).toEqual({ rewrapped: 1, unreadable: 1, remaining: 1 })
			expect(logged.mock.calls.map((call) => String(call[0]))).toEqual([
				'FABRIKA_IAM_DATA_KEY (2 keys): 1 authenticators re-wrapped, 1 not wrapped by the first key, 1 of them opened by no configured key',
			])
		} finally {
			logged.mockRestore()
		}
		expect(storedKeyIds(rotating).sort()).toEqual([await dataKeyId(b), await dataKeyId(lost)].sort())
	})

	test('the pass pages through every row, past the ones no key opens', async () => {
		const [a, b, lost] = [randomDataKey(), randomDataKey(), randomDataKey()]
		const lostKey = fixture({ keys: [lost] })
		const h = lostKey.h
		const readable = fixture({ keys: [a], h })
		for (const email of ['lost-1@example.com', 'lost-2@example.com']) await lostKey.enrol(await lostKey.admin(email))
		for (const email of ['one@example.com', 'two@example.com', 'three@example.com']) await readable.enrol(await readable.admin(email))

		const rotating = fixture({ keys: [b, a], h })
		const logged = spyOn(console, 'info').mockImplementation(() => {})
		try {
			// A page of one row: every row is a page of its own, the unreadable ones included, and none stops the pass.
			expect(await rewrapSecondFactors(rotating.services, 1)).toEqual({ rewrapped: 3, unreadable: 2, remaining: 2 })
		} finally {
			logged.mockRestore()
		}
	})

	test('without a data key the pass does nothing', async () => {
		expect(await rewrapSecondFactors(fixture({ dataKey: false }).services)).toBeNull()
	})
})

describe('operator reset', () => {
	function env(f: Fixture): Env {
		return {
			DB: unusedDatabase,
			REPOSITORIES: f.h.repositories,
			PASSWORD_HASHING: BUN_PASSWORD_HASHING,
			HUMAN_EMAIL_DOMAINS: '[]',
			HUMAN_EMAILS: '[]',
			IAM_BOOTSTRAP_ADMINS: '[]',
			ENVIRONMENT: 'stage',
			OIDC_ENABLED: 'false',
			PASSWORD_ENABLED: 'true',
			ISSUER,
			FABRIKA_IAM_SIGNING_KEYS: TEST_SIGNING_KEYS,
			FABRIKA_IAM_PROVISIONING_KEY: '',
			FABRIKA_IAM_DATA_KEY: f.keys.map(keyBase64).join(','),
		}
	}

	async function rpc(f: Fixture, bearer: string, method: string, input: unknown): Promise<Response> {
		return createIamApp().fetch(
			new Request(`${ISSUER}/admin/rpc`, {
				method: 'POST',
				headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
				body: JSON.stringify({ method, input }),
			}),
			env(f),
			exec,
		)
	}

	test('an installation administrator resets a lost authenticator: audited, and the next sign-in asks for no code', async () => {
		const f = fixture()
		const lost = await f.admin('lost@example.com')
		const operator = await f.admin('operator@example.com')
		await f.enrol(lost, ['abcd-efgh-ijkl-mnop'])
		const bearer = await f.h.adminToken(operator, { issuer: ISSUER })

		const before = await rpc(f, bearer, 'secondFactor.get', { principalId: lost })
		expect(before.status).toBe(200)
		expect(await before.json()).toMatchObject({ result: { recoveryCodesLeft: 1, available: true } })

		const reset = await rpc(f, bearer, 'secondFactor.reset', { principalId: lost })
		expect(reset.status).toBe(200)
		expect(await reset.json()).toEqual({ result: { enrolledAt: null, recoveryCodesLeft: 0, available: true } })
		const record = f.h.sqlite
			.query<{ principal_id: string; resource_id: string }, []>(
				`SELECT principal_id, resource_id FROM audit_events WHERE action = 'iam.second_factor.reset'`,
			)
			.all()
		expect(record).toEqual([{ principal_id: operator, resource_id: lost }])
		expect(f.h.sqlite.query('SELECT 1 FROM second_factor_recovery_codes').all()).toEqual([])

		expect((await f.login('lost@example.com')).status).toBe(302)
	})

	test('only an installation administrator reads or resets one', async () => {
		const f = fixture()
		const lost = await f.admin('lost@example.com')
		await f.enrol(lost)
		const user = seedUser(f.h.sqlite, { sub: 'sub-user', email: 'user@example.com' })
		const bearer = await f.h.adminToken(user, { issuer: ISSUER })
		expect((await rpc(f, bearer, 'secondFactor.reset', { principalId: lost })).status).toBe(403)
		expect(await f.h.repositories.secondFactors.isConfirmed(lost)).toBe(true)
	})
})
