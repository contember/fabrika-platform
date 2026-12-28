import { AGENT_CLIENT_ID, agentGrantScopeTokens, OAUTH_CLI_CLIENT_ID, parseOAuthScopes } from '@fabrika/auth-core'
import {
	isOAuthDeviceGrantLifetime,
	OAUTH_DEVICE_CODE_GRANT_TYPE,
	type OAuthDeviceAuthorizationRequest,
	type OAuthDeviceAuthorizationResponse,
	type OAuthDeviceGrantLifetime,
	type OAuthResourceDto,
	type OAuthTokenRequest,
	resolveOAuthScopeToken,
} from '@fabrika/iam-contract'
import { uuidv7 } from '@fabrika/platform'
import { agentActionsDeclared, agentScopeDeclared, applicationResource, requestedAgentGrant } from './agent-resource'
import type { Env } from './env'
import { parseJsonOrNull } from './json'
import {
	type EstablishedClient,
	grantAuthority,
	grantRecord,
	mintForGrant,
	namedRecord,
	type OAuthTokenOutcome,
	revokeReplayed,
	servesClient,
	storedResourceList,
} from './oauth'
import type { OAuthConfig } from './oauth-config'
import type { OAuthDeviceAuthorizationRow, OAuthGrantRow } from './repositories/oauth'
import { unixNow } from './repositories/sql'
import { generateToken, hashToken } from './secret'
import type { Services } from './services'

type SigningEnv = Pick<Env, 'FABRIKA_IAM_SIGNING_KEYS' | 'ENVIRONMENT'>

export const OAUTH_DEVICE_PATH = '/oauth/device'
/**
 * RFC 8628 §3.2 `expires_in` per client. An agent's code reaches the person as a notification on another screen, so it
 * gets thirty minutes; the CLI's person is at the terminal, and its grants (deploy included) take no passkey, so five.
 */
export const OAUTH_DEVICE_ATTEMPT_TTL_SECONDS: Readonly<Record<typeof OAUTH_CLI_CLIENT_ID | typeof AGENT_CLIENT_ID, number>> = {
	[OAUTH_CLI_CLIENT_ID]: 300,
	[AGENT_CLIENT_ID]: 1800,
}
export const OAUTH_DEVICE_POLL_INTERVAL_SECONDS = 5

/** RFC 8628 §6.1: twenty consonants, eight of them (about 34 bits), typed without ambiguity. */
const USER_CODE_ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ'
const USER_CODE_LENGTH = 8

const START_WINDOW_SECONDS = 600
/** Starts per client address in a window, only where the composition names one (`client-address.ts`). */
const STARTS_PER_ADDRESS = 30
/**
 * Starts per client in a window. With one device client it is installation-wide, and on a composition that names no
 * client address it is the only bound, so it bounds the attempt rows a flood writes (each expires in at most thirty minutes)
 * rather than a person: keeping it full takes a sustained flood, and a full bucket refuses for one minute only.
 */
const STARTS_PER_CLIENT = 10_000
const CLIENT_BLOCK_SECONDS = 60

/**
 * RFC 8628 §5.1: code entries a signed-in person may make in a window, right or wrong, counted before the lookup so a
 * burst cannot test more codes than this. Looking a code up and deciding it are two entries.
 */
const CODE_ENTRY_WINDOW_SECONDS = 600
const CODE_ENTRIES_PER_PRINCIPAL = 20

export type DeviceStartOutcome =
	| { ok: true; body: OAuthDeviceAuthorizationResponse }
	| { ok: false; error: 'unauthorized_client' | 'invalid_target' | 'invalid_scope' | 'temporarily_unavailable' }

/** The user code as a person types it: upper case, without the separator or spaces. Null when it cannot be one. */
export function normalizeUserCode(raw: string): string | null {
	if (raw.length > 32) return null
	const code = raw.toUpperCase().replaceAll(/[\s-]/g, '')
	return code.length === USER_CODE_LENGTH && [...code].every((letter) => USER_CODE_ALPHABET.includes(letter)) ? code : null
}

export function formatUserCode(code: string): string {
	return `${code.slice(0, 4)}-${code.slice(4)}`
}

function generateUserCode(): string {
	let code = ''
	while (code.length < USER_CODE_LENGTH) {
		for (const byte of crypto.getRandomValues(new Uint8Array(USER_CODE_LENGTH))) {
			// 240 is the largest multiple of 20 below 256, so every letter is equally likely.
			if (byte < 240 && code.length < USER_CODE_LENGTH) code += USER_CODE_ALPHABET.charAt(byte % USER_CODE_ALPHABET.length)
		}
	}
	return code
}

export function userCodeHash(code: string): Promise<string> {
	return hashToken(`oauth-device-user-code:${code}`)
}

/**
 * Count one use of the bucket `key`, which admits `allowed` uses per window, and answer whether it is spent. Decided from
 * the counting statement's own `RETURNING`, so a concurrent burst cannot pass it.
 */
async function spentBucket(services: Services, key: string, allowed: number, blockSeconds: number): Promise<boolean> {
	const throttle = await services.repositories.passwords.recordLoginFailure({
		loginKeyHash: await hashToken(key),
		windowSeconds: START_WINDOW_SECONDS,
		// The row blocks on the use that reaches `maxAttempts`, so the allowed uses are one fewer.
		maxAttempts: allowed + 1,
		blockSeconds,
	})
	return throttle.blocked_until !== null && throttle.blocked_until > unixNow()
}

/** The resources a device request names, when the server serves every one of them for one app. */
function requestedResources(config: OAuthConfig, uris: readonly string[]): OAuthResourceDto[] | null {
	const resources: OAuthResourceDto[] = []
	for (const uri of uris) {
		const resource = config.resources.find((entry) => entry.resource === uri && servesClient(entry, 'cli'))
		const first = resources[0]
		if (resource === undefined || (first !== undefined && resource.app !== first.app)) return null
		resources.push(resource)
	}
	return resources
}

const UNAUTHORIZED_CLIENT: DeviceStartOutcome = { ok: false, error: 'unauthorized_client' }

/** What a device start records: the app, its resources, the scope tokens and the agent's label. */
type DeviceRequestTarget = { app: string; resources: string[]; scopes: string[]; agentLabel: string | null }

/** The CLI client's request: configured resources of one app it is served, each holding every requested scope. */
function cliRequestTarget(config: OAuthConfig, request: OAuthDeviceAuthorizationRequest): DeviceRequestTarget | DeviceStartOutcome {
	const resources = requestedResources(config, request.resources)
	const app = resources?.[0]?.app
	if (resources === null || app === undefined) return { ok: false, error: 'invalid_target' }
	if (
		request.scope.length === 0
		|| !resources.every((resource) => request.scope.every((token) => resolveOAuthScopeToken(token, resource) !== null))
	) {
		return { ok: false, error: 'invalid_scope' }
	}
	return { app, resources: request.resources, scopes: request.scope, agentLabel: null }
}

/**
 * The agent client's request (ADR-0090 §1–§2): exactly one application environment and one scope, `read` when it names
 * none, narrowed only to a dimension and cut only to actions the environment declares.
 */
async function agentRequestTarget(services: Services, request: OAuthDeviceAuthorizationRequest): Promise<DeviceRequestTarget | DeviceStartOutcome> {
	const [uri] = request.resources
	const resource = uri === undefined || request.resources.length !== 1 ? null : await applicationResource(services, uri)
	if (resource === null) return { ok: false, error: 'invalid_target' }
	const requested = requestedAgentGrant(request.scope)
	if (
		requested === null || !await agentScopeDeclared(services, resource.app, requested.scope)
		|| !await agentActionsDeclared(services, resource.app, requested.actions)
	) {
		return { ok: false, error: 'invalid_scope' }
	}
	return { app: resource.app, resources: [resource.resource], scopes: agentGrantScopeTokens(requested), agentLabel: request.agent_label ?? null }
}

/** RFC 8628 §3.1–3.2: record an attempt for the CLI or the agent client and answer its codes. */
export async function startDeviceAuthorization(
	services: Services,
	config: OAuthConfig,
	request: OAuthDeviceAuthorizationRequest,
	clientAddress: string | null,
): Promise<DeviceStartOutcome> {
	if (request.client_id !== OAUTH_CLI_CLIENT_ID && request.client_id !== AGENT_CLIENT_ID) return UNAUTHORIZED_CLIENT
	// The address bucket before the target, which the agent client resolves from the database, so a flood of refused
	// targets is throttled too; and before the client bucket, so a start it refuses does not count against every client.
	if (clientAddress !== null && await spentBucket(services, `oauth-device-start:address:${clientAddress}`, STARTS_PER_ADDRESS, START_WINDOW_SECONDS)) {
		return { ok: false, error: 'temporarily_unavailable' }
	}
	const target = request.client_id === OAUTH_CLI_CLIENT_ID ? cliRequestTarget(config, request) : await agentRequestTarget(services, request)
	if ('ok' in target) return target
	if (await spentBucket(services, `oauth-device-start:client:${request.client_id}`, STARTS_PER_CLIENT, CLIENT_BLOCK_SECONDS)) {
		return { ok: false, error: 'temporarily_unavailable' }
	}
	const now = unixNow()
	const ttl = OAUTH_DEVICE_ATTEMPT_TTL_SECONDS[request.client_id]
	// A collision of either code with a live attempt is improbable; drawing again settles it.
	for (let attempt = 0; attempt < 3; attempt++) {
		const deviceCode = generateToken()
		const userCode = generateUserCode()
		const started = await services.repositories.oauth.startDeviceAuthorization({
			device_code_hash: await hashToken(deviceCode),
			user_code_hash: await userCodeHash(userCode),
			client_id: request.client_id,
			app: target.app,
			resources: JSON.stringify(target.resources),
			scopes: JSON.stringify(target.scopes),
			agent_label: target.agentLabel,
			requested_lifetime_seconds: request.lifetime ?? null,
			interval_seconds: OAUTH_DEVICE_POLL_INTERVAL_SECONDS,
			created_at: now,
			expires_at: now + ttl,
		})
		if (!started) continue
		const verificationUri = `${services.config.issuer}${OAUTH_DEVICE_PATH}`
		return {
			ok: true,
			body: {
				device_code: deviceCode,
				user_code: formatUserCode(userCode),
				verification_uri: verificationUri,
				verification_uri_complete: `${verificationUri}?${new URLSearchParams({ user_code: formatUserCode(userCode) })}`,
				expires_in: ttl,
				interval: OAUTH_DEVICE_POLL_INTERVAL_SECONDS,
			},
		}
	}
	throw new Error('could not draw unused device codes')
}

export type CodeEntry =
	| { kind: 'found'; attempt: OAuthDeviceAuthorizationRow; userCode: string }
	| { kind: 'unknown' }
	| { kind: 'throttled' }

/**
 * The pending attempt a signed-in person's code names. Every entry counts against that person before the lookup, and
 * once the budget is spent even a right code is refused until the block ends (RFC 8628 §5.1).
 */
export async function enterUserCode(services: Services, principalId: string, raw: string): Promise<CodeEntry> {
	const throttle = await services.repositories.passwords.recordLoginFailure({
		loginKeyHash: await hashToken(`oauth-device-code:principal:${principalId}`),
		windowSeconds: CODE_ENTRY_WINDOW_SECONDS,
		maxAttempts: CODE_ENTRIES_PER_PRINCIPAL + 1,
		blockSeconds: CODE_ENTRY_WINDOW_SECONDS,
	})
	const now = unixNow()
	if (throttle.blocked_until !== null && throttle.blocked_until > now) return { kind: 'throttled' }
	const userCode = normalizeUserCode(raw)
	const attempt = userCode === null ? null : await services.repositories.oauth.pendingDeviceAuthorization(await userCodeHash(userCode), now)
	return attempt !== null && userCode !== null ? { kind: 'found', attempt, userCode } : { kind: 'unknown' }
}

/** What the attempt asked for, as stored. */
export interface AttemptRequest {
	scopes: string[]
	resources: string[]
	/** The lifetime the client asked for, uncapped; null when it named none. */
	lifetime: OAuthDeviceGrantLifetime | null
}

/** The attempt's stored scope tokens, resources and requested lifetime, or null when any of them does not parse. */
export function attemptRequest(attempt: OAuthDeviceAuthorizationRow): AttemptRequest | null {
	const scopes = parseOAuthScopes(parseJsonOrNull(attempt.scopes))
	const resources = storedResourceList(attempt.resources)
	const requested = attempt.requested_lifetime_seconds
	const lifetime = requested === null ? null : isOAuthDeviceGrantLifetime(requested) ? requested : undefined
	return scopes === null || resources === null || lifetime === undefined ? null : { scopes, resources, lifetime }
}

/**
 * RFC 8628 §3.4–3.5: one poll of the token endpoint. An approved attempt is spent for a new grant, bound to the IAM
 * session it was approved under, and answers a token for the requested resource and the grant's first refresh token.
 */
export async function redeemDeviceCode(
	services: Services,
	env: SigningEnv,
	client: EstablishedClient,
	input: Extract<OAuthTokenRequest, { grant_type: typeof OAUTH_DEVICE_CODE_GRANT_TYPE }>,
	requestId: string,
): Promise<OAuthTokenOutcome> {
	if (client.kind === 'managed') return { ok: false, error: 'unauthorized_client' }
	const repository = services.repositories.oauth
	const now = unixNow()
	const hash = await hashToken(input.device_code)
	const attempt = await repository.deviceAuthorization(hash)
	if (attempt === null || attempt.client_id !== input.client_id) return { ok: false, error: 'invalid_grant' }
	if (attempt.status === 'redeemed') {
		// A spent device code presented again may have leaked: revoke what it gave, as for a replayed authorization code.
		if (attempt.grant_id !== null) await revokeReplayed(services, attempt.grant_id, now, requestId, 'device_code_replay')
		return { ok: false, error: 'invalid_grant' }
	}
	if (attempt.expires_at <= now) return { ok: false, error: 'expired_token' }
	if (!await repository.admitDevicePoll(hash, now)) return { ok: false, error: 'slow_down' }
	if (attempt.status === 'denied') return { ok: false, error: 'access_denied' }
	if (attempt.status === 'pending') return { ok: false, error: 'authorization_pending' }
	const request = attemptRequest(attempt)
	const [first] = request?.resources ?? []
	// Checked before the attempt is spent, so a wrong resource does not cost the approval.
	if (
		request === null || first === undefined || !request.resources.includes(input.resource) || attempt.principal_id === null
		|| attempt.session_id === null || attempt.grant_expires_at === null
	) {
		return { ok: false, error: 'invalid_grant' }
	}
	const grant: OAuthGrantRow = {
		id: uuidv7(),
		principal_id: attempt.principal_id,
		session_id: attempt.session_id,
		client_id: attempt.client_id,
		app: attempt.app,
		resource: first,
		resources: JSON.stringify(request.resources),
		scopes: JSON.stringify(request.scopes),
		created_at: now,
		// An approval that ignored the request (an older IAM's page, during a rolling deploy) still ends no later than asked.
		expires_at: request.lifetime === null ? attempt.grant_expires_at : Math.min(attempt.grant_expires_at, now + request.lifetime),
		revoked_at: null,
		agent_label: attempt.agent_label,
		passkey_confirmed_at: attempt.passkey_confirmed_at,
		passkey_credential_id: attempt.passkey_credential_id,
		named_actions: attempt.named_actions,
		withheld_actions: attempt.withheld_actions,
	}
	// The grant's whole authority (session, principal, configuration) is checked before anything is written.
	if (await grantAuthority(services, grant, now, input.resource) === null) return { ok: false, error: 'invalid_grant' }
	const refreshToken = generateToken()
	const claimed = await repository.redeemDeviceAuthorization(hash, grant, await hashToken(refreshToken), {
		requestId,
		principalId: grant.principal_id,
		principalLabel: grant.principal_id,
		app: 'propustka',
		action: 'iam.oauth.grant.create',
		resourceType: 'oauth_grant',
		resourceId: grant.id,
		metadata: {
			...grantRecord(grant),
			resources: request.resources,
			scopes: request.scopes,
			flow: 'device',
			...namedRecord(grant),
			...(grant.passkey_confirmed_at === null ? {} : { passkeyConfirmedAt: grant.passkey_confirmed_at }),
			...(grant.passkey_credential_id === null ? {} : { passkeyCredentialId: grant.passkey_credential_id }),
		},
	}, now)
	if (claimed === null) return { ok: false, error: 'invalid_grant' }
	const access = await mintForGrant(services, env, grant, input.resource, now)
	if (access === null) return { ok: false, error: 'invalid_grant' }
	return { ok: true, body: { ...access, refresh_token: refreshToken } }
}
