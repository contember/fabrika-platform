// ADR-0083: a person links their GitHub account through a source connection's App user authorization. The state is
// one-use, bound to the console session that started it, and carries PKCE; Control writes only an account it proved to
// IAM, and only a person in the console starts, completes or removes a link, or stores an App's client secret.

import { RpcError } from '@fabrika/app'
import type { AuthContext } from '@fabrika/auth'
import { permits } from '@fabrika/auth-core'
import { GITHUB_ACCOUNT_CALLBACK_PATH } from '@fabrika/control-contract'
import { GitHubUserAuthorizationError, pkceChallenge } from '@fabrika/github-app'
import { GITHUB_ACCOUNT_LINKED_ELSEWHERE_ERROR, GITHUB_ACCOUNT_NOT_A_PERSON_ERROR, type GitHubAccountDto } from '@fabrika/iam-contract'
import { describe, expect, test } from 'bun:test'
import { ControlApiError } from '../api/domain'
import type { ControlRepositories } from '../db'
import {
	completeGitHubAccountLinkUseCase,
	getGitHubAccountUseCase,
	type GitHubAccountContext,
	type GitHubAccountLinks,
	type GitHubUserAuthorization,
	LINK_STATE_TTL_SECONDS,
	setGitHubUserAuthorizationUseCase,
	startGitHubAccountLinkUseCase,
	unlinkGitHubAccountUseCase,
} from '../github/accounts'
import type { SourceConnectionPort } from '../github/connections/port'
import { Vault } from '../vault'
import { createHarness, harnessDatabase } from './helpers/harness'
import { testVaultKey } from './helpers/vault'

const ORIGIN = 'https://console.example.test'
const CONNECTION = 'connection-1'
const CLIENT_ID = 'Iv23liExampleClient'
const SECRET = 'f'.repeat(40)

interface World {
	readonly db: ControlRepositories
	readonly vault: Vault
	readonly links: Map<string, GitHubAccountDto>
	readonly github: FakeGitHub
	now: number
}

interface FakeGitHub extends GitHubUserAuthorization {
	readonly exchanged: { clientId: string; clientSecret: string; code: string; redirectUri: string; codeVerifier: string }[]
	readonly revoked: string[]
	user: { id: number; login: string; type: string }
	exchangeFails?: GitHubUserAuthorizationError
}

function fakeGitHub(): FakeGitHub {
	const fake: FakeGitHub = {
		exchanged: [],
		revoked: [],
		user: { id: 4242, login: 'ada-gh', type: 'User' },
		exchange: (input) => {
			fake.exchanged.push({ ...input })
			return fake.exchangeFails === undefined ? Promise.resolve('gho_token') : Promise.reject(fake.exchangeFails)
		},
		readUser: () => Promise.resolve(fake.user),
		revoke: (input) => {
			fake.revoked.push(input.token)
			return Promise.resolve()
		},
	}
	return fake
}

async function world(): Promise<World> {
	const clock = { now: 1_800_000_000 }
	const { db, sqlite } = createHarness(() => clock.now)
	sqlite.exec(`INSERT INTO github_source_connections_keyed (
		connection_id, app_id, app_slug, app_html_url, app_owner, app_owner_type, app_name, app_public, app_events_json, app_checks,
		check_runs, app_credential_ref, webhook_url, webhook_secret_ref, installation_id, installation_account_login,
		installation_selection, verified_repositories_json, requested_repositories_json, connected_by, connected_at, verified_at, version
	) VALUES ('${CONNECTION}', '123', 'acme-fabrika', 'https://github.com/apps/acme-fabrika', 'acme', 'Organization', 'Acme', 0, '["push"]',
		0, 'off', 'vault:app', '${ORIGIN}/webhooks/github/${CONNECTION}', 'vault:hook', 7, 'acme', 'all', '[]', '[]', 'p-admin', 1, 1, 1)`)
	const w: World = {
		db,
		vault: await Vault.create(harnessDatabase(db), testVaultKey()),
		links: new Map(),
		github: fakeGitHub(),
		get now() {
			return clock.now
		},
		set now(value: number) {
			clock.now = value
		},
	}
	return w
}

function links(w: World): GitHubAccountLinks {
	return {
		link: (input) => {
			for (const [principal, held] of w.links) {
				if (principal !== input.principalId && held.githubUserId === input.githubUserId) {
					return Promise.reject(
						new RpcError({ httpStatus: 409, type: GITHUB_ACCOUNT_LINKED_ELSEWHERE_ERROR, message: 'linked to another person' }),
					)
				}
			}
			const account = { ...input, linkedAt: w.now }
			w.links.set(input.principalId, account)
			return Promise.resolve(account)
		},
		unlink: (principalId) => {
			w.links.delete(principalId)
			return Promise.resolve()
		},
		of: (principalId) => Promise.resolve(w.links.get(principalId) ?? null),
	}
}

/** A person; `manages` adds `source.connection.manage`. */
function person(id = 'p-ada', manages = false): AuthContext {
	const grants = manages ? [{ action: 'source.connection.manage', scope: null, source: 'grant' as const }] : []
	return {
		ok: true,
		principal: { id, type: 'user', label: `${id}@example.test` },
		can: (action, scope) => permits(grants, action, scope),
		scopedTo: () => null,
		audit: () => Promise.resolve(),
	}
}

function agent(): AuthContext {
	return { ...person(), oauth: { app: 'vozka', clientId: 'https://agent.example.test/client.json', scopes: ['deploy'], grantId: 'g', tokenId: 't' } }
}

function admitted(bearer: boolean): { readonly request: Request } {
	const headers: Record<string, string> = { 'Sec-Fetch-Site': 'same-origin' }
	if (bearer) headers.Authorization = 'Bearer px_test'
	return { request: new Request(`${ORIGIN}/api/rpc`, { method: 'POST', headers }) }
}

function context(w: World, auth: AuthContext = person(), bearer = auth.oauth !== undefined): GitHubAccountContext {
	return {
		repositories: w.db,
		auth,
		admission: admitted(bearer),
		links: links(w),
		vault: () => Promise.resolve(w.vault),
		consoleOrigin: ORIGIN,
		github: w.github,
		now: () => w.now,
	}
}

function source(clientId: string | undefined = CLIENT_ID): SourceConnectionPort {
	return {
		provider: 'test',
		verifyApp: () =>
			Promise.resolve({
				id: 123,
				slug: 'acme-fabrika',
				htmlUrl: 'https://github.com/apps/acme-fabrika',
				public: false,
				owner: { login: 'acme', type: 'Organization' },
				permissions: { contents: 'read' },
				events: ['push'],
				...(clientId === undefined ? {} : { clientId }),
			}),
		configureWebhook: () => Promise.reject(new Error('unused')),
		verifyInstallations: () => Promise.reject(new Error('unused')),
		readInstallation: () => Promise.reject(new Error('unused')),
		listRepositories: () => Promise.reject(new Error('unused')),
	}
}

async function storeSecret(w: World, secret = SECRET): Promise<void> {
	await setGitHubUserAuthorizationUseCase({
		repositories: w.db,
		auth: person('p-admin', true),
		admission: admitted(false),
		source: source(),
		vault: () => Promise.resolve(w.vault),
	}, { connectionId: CONNECTION, clientSecret: secret })
}

async function refusal(promise: Promise<unknown>): Promise<number> {
	try {
		await promise
	} catch (error) {
		if (error instanceof ControlApiError) return error.httpStatus
		throw error
	}
	throw new Error('expected a refusal')
}

/** The refusal itself, for its message. */
async function refused(promise: Promise<unknown>): Promise<ControlApiError> {
	try {
		await promise
	} catch (error) {
		if (error instanceof ControlApiError) return error
		throw error
	}
	throw new Error('expected a refusal')
}

/** Start a link and read back what GitHub's page was handed. */
async function started(w: World, auth: AuthContext = person()): Promise<{ readonly state: string; readonly url: URL }> {
	const url = new URL((await startGitHubAccountLinkUseCase(context(w, auth))).url)
	return { state: url.searchParams.get('state') ?? '', url }
}

describe('linking a GitHub account', () => {
	test('a person proves their account: the App, the callback, PKCE and the vault-held secret, then IAM holds the link', async () => {
		const w = await world()
		await storeSecret(w)
		const { state, url } = await started(w)
		expect(url.origin + url.pathname).toBe('https://github.com/login/oauth/authorize')
		expect(url.searchParams.get('client_id')).toBe(CLIENT_ID)
		expect(url.searchParams.get('redirect_uri')).toBe(`${ORIGIN}${GITHUB_ACCOUNT_CALLBACK_PATH}`)
		expect(url.searchParams.get('code_challenge_method')).toBe('S256')

		const linked = await completeGitHubAccountLinkUseCase(context(w), { code: 'one-time', state })
		expect(linked).toEqual({ account: { githubUserId: 4242, login: 'ada-gh', linkedAt: w.now }, available: true })
		const exchanged = w.github.exchanged[0]
		expect(exchanged?.clientSecret).toBe(SECRET)
		expect(exchanged?.redirectUri).toBe(`${ORIGIN}${GITHUB_ACCOUNT_CALLBACK_PATH}`)
		expect(await pkceChallenge(exchanged?.codeVerifier ?? '')).toBe(url.searchParams.get('code_challenge') ?? 'missing')
		expect(w.github.revoked).toEqual(['gho_token'])
		expect(await getGitHubAccountUseCase(context(w))).toEqual(linked)
	})

	test('a state is used once', async () => {
		const w = await world()
		await storeSecret(w)
		const { state } = await started(w)
		await completeGitHubAccountLinkUseCase(context(w), { code: 'one-time', state })
		expect(await refusal(completeGitHubAccountLinkUseCase(context(w), { code: 'one-time', state }))).toBe(409)
		expect(w.github.exchanged).toHaveLength(1)
	})

	test("another person cannot finish someone's link, and the state is spent", async () => {
		const w = await world()
		await storeSecret(w)
		const { state } = await started(w)
		expect(await refusal(completeGitHubAccountLinkUseCase(context(w, person('p-eve')), { code: 'one-time', state }))).toBe(403)
		expect(await refusal(completeGitHubAccountLinkUseCase(context(w), { code: 'one-time', state }))).toBe(409)
		expect(w.github.exchanged).toHaveLength(0)
		expect(w.links.size).toBe(0)
	})

	test('a state past its deadline links nothing', async () => {
		const w = await world()
		await storeSecret(w)
		const { state } = await started(w)
		w.now += LINK_STATE_TTL_SECONDS
		expect(await refusal(completeGitHubAccountLinkUseCase(context(w), { code: 'one-time', state }))).toBe(409)
		expect(w.github.exchanged).toHaveLength(0)
	})

	test('a key, an agent token and a bearer never start, finish or remove a link', async () => {
		const w = await world()
		await storeSecret(w)
		const { state } = await started(w)
		expect(await refusal(startGitHubAccountLinkUseCase(context(w, agent())))).toBe(403)
		expect(await refusal(startGitHubAccountLinkUseCase(context(w, person(), true)))).toBe(403)
		expect(await refusal(completeGitHubAccountLinkUseCase(context(w, person(), true), { code: 'one-time', state }))).toBe(403)
		expect(await refusal(unlinkGitHubAccountUseCase(context(w, agent())))).toBe(403)
		expect(await refusal(getGitHubAccountUseCase(context(w, agent())))).toBe(403)
	})

	test('a bot or organization account is refused, and its token is revoked anyway', async () => {
		const w = await world()
		await storeSecret(w)
		w.github.user = { id: 99, login: 'some-bot', type: 'Bot' }
		const { state } = await started(w)
		expect(await refusal(completeGitHubAccountLinkUseCase(context(w), { code: 'one-time', state }))).toBe(409)
		expect(w.links.size).toBe(0)
		expect(w.github.revoked).toEqual(['gho_token'])
	})

	test("GitHub's refusal of the code is the person's to retry; of the client secret, the administrator's", async () => {
		const w = await world()
		await storeSecret(w)
		w.github.exchangeFails = new GitHubUserAuthorizationError('code_rejected')
		const code = await refused(completeGitHubAccountLinkUseCase(context(w), { code: 'one-time-code', state: (await started(w)).state }))
		expect([code.httpStatus, code.message]).toEqual([409, 'GitHub did not accept the authorization; start the link again'])
		w.github.exchangeFails = new GitHubUserAuthorizationError('client_rejected')
		const client = await refused(completeGitHubAccountLinkUseCase(context(w), { code: 'one-time-code', state: (await started(w)).state }))
		expect([client.httpStatus, client.message]).toEqual([409, "GitHub refused the App's client secret; its administrator stores the current one"])
		for (const refusal of [code, client]) {
			expect(refusal.message).not.toContain(SECRET)
			expect(refusal.message).not.toContain('one-time-code')
		}
		expect(w.github.exchanged.map((exchange) => exchange.clientSecret)).toEqual([SECRET, SECRET])
		w.github.exchangeFails = new GitHubUserAuthorizationError('unavailable')
		expect(await refusal(completeGitHubAccountLinkUseCase(context(w), { code: 'one-time', state: (await started(w)).state }))).toBe(502)
		expect(w.links.size).toBe(0)
	})

	test('an account linked to another person is refused by IAM', async () => {
		const w = await world()
		await storeSecret(w)
		w.links.set('p-bob', { principalId: 'p-bob', githubUserId: 4242, login: 'ada-gh', linkedAt: 1 })
		const { state } = await started(w)
		const refusal = await refused(completeGitHubAccountLinkUseCase(context(w), { code: 'one-time', state }))
		expect([refusal.httpStatus, refusal.message]).toEqual([409, 'this GitHub account is linked to another person; they unlink it first'])
		expect(w.links.get('p-ada')).toBeUndefined()
	})

	test('IAM refusing the person as disabled or no person is told apart from an account linked elsewhere', async () => {
		const w = await world()
		await storeSecret(w)
		const { state } = await started(w)
		const refusingIam: GitHubAccountLinks = {
			...links(w),
			link: () =>
				Promise.reject(
					new RpcError({ httpStatus: 409, type: GITHUB_ACCOUNT_NOT_A_PERSON_ERROR, message: 'only an enabled person links a GitHub account' }),
				),
		}
		const refusal = await refused(completeGitHubAccountLinkUseCase({ ...context(w), links: refusingIam }, { code: 'one-time', state }))
		expect([refusal.httpStatus, refusal.message]).toEqual([403, "your IAM account is disabled or is not a person's, so it links no GitHub account"])
		expect(w.links.size).toBe(0)
	})

	test('unlinking removes the link', async () => {
		const w = await world()
		await storeSecret(w)
		await completeGitHubAccountLinkUseCase(context(w), { code: 'one-time', state: (await started(w)).state })
		expect(await unlinkGitHubAccountUseCase(context(w))).toEqual({ account: null, available: true })
		expect(w.links.size).toBe(0)
	})

	test('maintenance removes started links past their deadline, and keeps the others', async () => {
		const w = await world()
		await storeSecret(w)
		await started(w)
		w.now += 60
		const open = await started(w, person('p-bob'))
		const firstDeadline = w.now - 60 + LINK_STATE_TTL_SECONDS
		expect(await w.db.githubAccounts.deleteExpiredStates(firstDeadline - 1)).toBe(0)
		expect(await w.db.githubAccounts.deleteExpiredStates(firstDeadline)).toBe(1)
		expect((await completeGitHubAccountLinkUseCase(context(w, person('p-bob')), { code: 'one-time', state: open.state })).account).not.toBeNull()
		// Bob's state was consumed and Ada's swept: nothing is left for a later pass.
		expect(await w.db.githubAccounts.deleteExpiredStates(w.now + 10 * LINK_STATE_TTL_SECONDS)).toBe(0)
	})

	test('without a client secret, or without IAM, nothing links', async () => {
		const w = await world()
		expect(await getGitHubAccountUseCase(context(w))).toEqual({ account: null, available: false })
		expect(await refusal(startGitHubAccountLinkUseCase(context(w)))).toBe(409)
		await storeSecret(w)
		const { links: _, ...withoutIam } = context(w)
		expect(await getGitHubAccountUseCase(withoutIam)).toEqual({ account: null, available: false })
		expect(await refusal(startGitHubAccountLinkUseCase(withoutIam))).toBe(503)
	})
})

describe("storing an App's client secret", () => {
	test('a person who manages source connections stores it; storing it again rotates the same vault row', async () => {
		const w = await world()
		await storeSecret(w)
		const first = await w.db.githubAccounts.getUserAuthorization(CONNECTION)
		await storeSecret(w, 'e'.repeat(40))
		const second = await w.db.githubAccounts.getUserAuthorization(CONNECTION)
		expect(second?.client_id).toBe(CLIENT_ID)
		expect(second?.secret_ref).toBe(first?.secret_ref ?? 'missing')
		await completeGitHubAccountLinkUseCase(context(w), { code: 'one-time', state: (await started(w)).state })
		expect(w.github.exchanged[0]?.clientSecret).toBe('e'.repeat(40))
	})

	test('anyone else, a bearer and a value that is no client secret are refused', async () => {
		const w = await world()
		const call = (auth: AuthContext, bearer: boolean, clientSecret = SECRET) =>
			setGitHubUserAuthorizationUseCase({
				repositories: w.db,
				auth,
				admission: admitted(bearer),
				source: source(),
				vault: () => Promise.resolve(w.vault),
			}, { connectionId: CONNECTION, clientSecret })
		expect(await refusal(call(person('p-ada', false), false))).toBe(403)
		expect(await refusal(call(person('p-admin', true), true))).toBe(403)
		expect(await refusal(call(person('p-admin', true), false, 'not a secret'))).toBe(400)
		expect(await w.db.githubAccounts.getUserAuthorization(CONNECTION)).toBeNull()
	})
})
