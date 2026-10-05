import { uuidv7 } from '@fabrika/auth-core'
import type { SqlDatabase } from '@fabrika/platform'
import { DEFAULT_OAUTH_ADMISSION, type OAuthAdmissionLimits } from '../oauth-config'
import { serializeConsentSnapshot } from '../oauth-consent'
import { unixNow } from './sql'

export interface OAuthRequestRow {
	id: string
	browser_hash: string
	csrf_hash: string
	request_json: string
	session_id: string | null
	consent_json: string | null
	expires_at: number
	claim_id: string | null
}

export interface OAuthGrantRow {
	id: string
	principal_id: string
	session_id: string
	client_id: string
	app: string
	resource: string
	scopes: string
	permissions: string
	delegation_targets: string
	created_at: number
	expires_at: number
	revoked_at: number | null
}

export interface OAuthCodeRow {
	token_hash: string
	grant_id: string
	redirect_uri: string
	challenge: string
	expires_at: number
	claim_id: string | null
}

export interface OAuthRefreshRow {
	token_hash: string
	family_id: string
	expires_at: number
	claim_id: string | null
	grant_id: string
	revoked_at: number | null
}

export interface DelegationOperationRecord {
	id: string
	principal_id: string
	source_app: string
	target_app: string
	resource: string
	provenance: string
	permissions: string
	targets: string
	grant_ids: string
	source_permissions: string | null
	source_authority: string | null
	source_kind: string | null
	source_id: string | null
	coordinate_digest: string | null
	created_at: number
	expires_at: number
}

export interface DelegationRefreshRecord extends DelegationOperationRecord {
	jti: string
	mint_provenance: string
	mint_expires_at: number
}

export class OAuthRepository {
	constructor(private readonly db: SqlDatabase) {}

	async startRequest(
		input: Omit<OAuthRequestRow, 'claim_id' | 'session_id' | 'consent_json'>,
		admission: { clientHash: string | null; limits: OAuthAdmissionLimits } = { clientHash: null, limits: DEFAULT_OAUTH_ADMISSION },
	): Promise<boolean> {
		const now = unixNow()
		// The shared row lock precedes the count statement, so Postgres takes a fresh snapshot after waiting.
		const results = await this.db.batch<{ id: string }>([
			this.db.prepare('UPDATE oauth_admission_lock SET witness = ? WHERE id = 1').bind(uuidv7()),
			this.db.prepare('DELETE FROM oauth_requests WHERE claim_id IS NOT NULL OR expires_at <= ?').bind(now),
			this.db.prepare(`INSERT INTO oauth_requests (id, browser_hash, csrf_hash, request_json, expires_at, client_hash)
				SELECT ?, ?, ?, ?, ?, ? FROM oauth_admission_lock WHERE id = 1
				AND (SELECT COUNT(*) FROM oauth_requests) < ?
				AND (SELECT COUNT(*) FROM oauth_requests WHERE browser_hash = ?) < ?
				AND (? = 1 OR (SELECT COUNT(*) FROM oauth_requests WHERE client_hash = ?) < ?)
				RETURNING id`).bind(
				input.id,
				input.browser_hash,
				input.csrf_hash,
				input.request_json,
				input.expires_at,
				admission.clientHash,
				admission.limits.deploymentPendingLimit,
				input.browser_hash,
				admission.limits.browserPendingLimit,
				admission.clientHash === null ? 1 : 0,
				admission.clientHash,
				admission.limits.clientPendingLimit,
			),
		])
		return results.at(-1)?.results.length === 1
	}

	request(id: string): Promise<OAuthRequestRow | null> {
		return this.db.prepare('SELECT * FROM oauth_requests WHERE id = ? AND claim_id IS NULL AND expires_at > ?')
			.bind(id, unixNow()).first<OAuthRequestRow>()
	}

	async bindConsent(id: string, browserHash: string, sessionId: string, grant: OAuthGrantRow): Promise<boolean> {
		const snapshot = serializeConsentSnapshot(grant)
		return await this.db.prepare(`UPDATE oauth_requests SET session_id = ?, consent_json = COALESCE(consent_json, ?) WHERE id = ? AND browser_hash = ?
			AND claim_id IS NULL AND expires_at > ? AND (session_id IS NULL OR session_id = ?)
			AND (consent_json IS NULL OR consent_json = ?) RETURNING id`)
			.bind(sessionId, snapshot, id, browserHash, unixNow(), sessionId, snapshot).first<{ id: string }>() !== null
	}

	async consent(input: {
		requestId: string
		browserHash: string
		csrfHash: string
		grant: OAuthGrantRow
		codeHash: string
		redirectUri: string
		challenge: string
	}): Promise<boolean> {
		const claim = uuidv7()
		const now = unixNow()
		const grant = input.grant
		const result = await this.db.batch<{ token_hash: string }>([
			this.db.prepare(`UPDATE oauth_requests SET claim_id = ? WHERE id = ? AND browser_hash = ? AND csrf_hash = ?
				AND claim_id IS NULL AND expires_at > ? AND session_id = ? AND consent_json = ? AND EXISTS (SELECT 1 FROM sessions WHERE id = ? AND principal_id = ?
				AND app IS NULL AND revoked_at IS NULL AND expires_at >= ?)`).bind(
				claim,
				input.requestId,
				input.browserHash,
				input.csrfHash,
				now,
				grant.session_id,
				serializeConsentSnapshot(grant),
				grant.session_id,
				grant.principal_id,
				grant.expires_at,
			),
			this.db.prepare(`INSERT INTO oauth_grants
				(id, principal_id, session_id, client_id, app, resource, scopes, permissions, delegation_targets, created_at, expires_at)
				SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM oauth_requests WHERE claim_id = ?`).bind(
				grant.id,
				grant.principal_id,
				grant.session_id,
				grant.client_id,
				grant.app,
				grant.resource,
				grant.scopes,
				grant.permissions,
				grant.delegation_targets,
				now,
				grant.expires_at,
				claim,
			),
			this.db.prepare(`INSERT INTO oauth_codes (token_hash, grant_id, redirect_uri, challenge, expires_at)
				SELECT ?, ?, ?, ?, ? FROM oauth_requests WHERE claim_id = ? RETURNING token_hash`)
				.bind(input.codeHash, grant.id, input.redirectUri, input.challenge, Math.min(now + 120, grant.expires_at), claim),
		])
		return result.at(-1)?.results.length === 1
	}

	async denyRequest(id: string, browserHash: string, csrfHash: string): Promise<boolean> {
		return await this.db.prepare(`UPDATE oauth_requests SET claim_id = ?
			WHERE id = ? AND browser_hash = ? AND csrf_hash = ? AND claim_id IS NULL AND expires_at > ? RETURNING id`)
			.bind(uuidv7(), id, browserHash, csrfHash, unixNow()).first<{ id: string }>() !== null
	}

	code(hash: string): Promise<OAuthCodeRow | null> {
		return this.db.prepare('SELECT * FROM oauth_codes WHERE token_hash = ?').bind(hash).first<OAuthCodeRow>()
	}

	async consumeInvalidCode(hash: string): Promise<void> {
		await this.db.prepare('UPDATE oauth_codes SET claim_id = ? WHERE token_hash = ? AND claim_id IS NULL').bind(uuidv7(), hash).run()
	}

	grant(id: string): Promise<OAuthGrantRow | null> {
		return this.db.prepare('SELECT * FROM oauth_grants WHERE id = ?').bind(id).first<OAuthGrantRow>()
	}

	async redeem(codeHash: string, grantId: string, refreshHash: string | null, expiresAt: number): Promise<boolean> {
		const claim = uuidv7()
		const family = uuidv7()
		const now = unixNow()
		const result = await this.db.batch<{ token_hash: string }>([
			this.db.prepare(`UPDATE oauth_codes SET claim_id = ? WHERE token_hash = ? AND grant_id = ?
				AND claim_id IS NULL AND expires_at > ? AND EXISTS (SELECT 1 FROM oauth_grants g JOIN sessions s ON s.id = g.session_id
				WHERE g.id = ? AND g.revoked_at IS NULL AND g.expires_at > ? AND s.revoked_at IS NULL AND s.expires_at > ?)`)
				.bind(claim, codeHash, grantId, now, grantId, now, now),
			...(refreshHash === null ? [] : [
				this.db.prepare(`INSERT INTO oauth_families (id, grant_id) SELECT ?, grant_id FROM oauth_codes WHERE claim_id = ?`)
					.bind(family, claim),
				this.db.prepare(`INSERT INTO oauth_refresh_tokens (token_hash, family_id, expires_at)
					SELECT ?, ?, ? FROM oauth_codes WHERE claim_id = ?`).bind(refreshHash, family, expiresAt, claim),
			]),
			this.db.prepare('UPDATE oauth_codes SET claim_id = ? WHERE claim_id = ? RETURNING token_hash').bind(claim, claim),
		])
		return result.at(-1)?.results.length === 1
	}

	refresh(hash: string): Promise<OAuthRefreshRow | null> {
		return this.db.prepare(`SELECT t.*, f.grant_id, f.revoked_at FROM oauth_refresh_tokens t
			JOIN oauth_families f ON f.id = t.family_id WHERE t.token_hash = ?`).bind(hash).first<OAuthRefreshRow>()
	}

	async rotate(hash: string, nextHash: string, expiresAt: number): Promise<boolean> {
		const claim = uuidv7()
		const now = unixNow()
		// Reuse is checked after the guarded update's lock wait, so Postgres sees a concurrent winner.
		const result = await this.db.batch<{ token_hash: string }>([
			this.db.prepare(`UPDATE oauth_refresh_tokens SET claim_id = ? WHERE token_hash = ? AND claim_id IS NULL AND expires_at > ?
				AND EXISTS (SELECT 1 FROM oauth_families f JOIN oauth_grants g ON g.id = f.grant_id JOIN sessions s ON s.id = g.session_id
				WHERE f.id = oauth_refresh_tokens.family_id AND f.revoked_at IS NULL AND g.revoked_at IS NULL AND g.expires_at > ?
				AND s.revoked_at IS NULL AND s.expires_at > ?)`).bind(claim, hash, now, now, now),
			this.db.prepare(`UPDATE oauth_families SET revoked_at = ? WHERE id IN
				(SELECT family_id FROM oauth_refresh_tokens WHERE token_hash = ? AND claim_id IS NOT NULL AND claim_id <> ?)
				AND revoked_at IS NULL`).bind(now, hash, claim),
			this.db.prepare(`INSERT INTO oauth_refresh_tokens (token_hash, family_id, expires_at)
				SELECT ?, family_id, ? FROM oauth_refresh_tokens WHERE claim_id = ?
				AND EXISTS (SELECT 1 FROM oauth_families WHERE id = oauth_refresh_tokens.family_id AND revoked_at IS NULL)
				RETURNING token_hash`).bind(nextHash, expiresAt, claim),
		])
		return result.at(-1)?.results.length === 1
	}

	async revokeFamily(id: string): Promise<void> {
		await this.db.prepare('UPDATE oauth_families SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').bind(unixNow(), id).run()
	}

	async prune(now: number): Promise<void> {
		await this.db.batch([
			this.db.prepare('DELETE FROM oauth_requests WHERE expires_at <= ?').bind(now),
			this.db.prepare('DELETE FROM oauth_codes WHERE expires_at <= ?').bind(now),
			this.db.prepare('DELETE FROM oauth_refresh_tokens WHERE expires_at <= ?').bind(now),
		])
	}

	async revokeGrant(id: string, owner: string): Promise<boolean> {
		return await this.db.prepare(`UPDATE oauth_grants SET revoked_at = ? WHERE id = ? AND principal_id = ? AND revoked_at IS NULL RETURNING id`)
			.bind(unixNow(), id, owner).first<{ id: string }>() !== null
	}

	async list(owner: string, before: string | null, limit: number): Promise<OAuthGrantRow[]> {
		return (await this.db.prepare(`SELECT * FROM oauth_grants WHERE principal_id = ? ${before === null ? '' : 'AND id < ?'} ORDER BY id DESC LIMIT ?`)
			.bind(owner, ...(before === null ? [] : [before]), limit).all<OAuthGrantRow>()).results
	}

	async claimDelegationOperation(input: {
		id: string
		principalId: string
		sourceApp: string
		targetApp: string
		resource: string
		provenance: string
		permissions: string
		sourcePermissions: string
		sourceAuthority: string
		targets: string
		grantIds: string
		requestId: string
		expiresAt: number
		sourceKind: 'oauth' | 'session' | 'credential'
		sourceId: string
		coordinateDigest: string
	}): Promise<DelegationOperationRecord | null> {
		const row = await this.db.prepare(`INSERT INTO iam_delegations
			(id, principal_id, source_app, target_app, resource, provenance, permissions, targets, grant_ids, request_id, created_at, expires_at,
			 source_kind, source_id, coordinate_digest, source_permissions, source_authority)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT (source_kind, source_id, source_app, request_id) DO UPDATE SET id = iam_delegations.id
			WHERE iam_delegations.coordinate_digest = excluded.coordinate_digest RETURNING *`).bind(
			input.id,
			input.principalId,
			input.sourceApp,
			input.targetApp,
			input.resource,
			input.provenance,
			input.permissions,
			input.targets,
			input.grantIds,
			input.requestId,
			unixNow(),
			input.expiresAt,
			input.sourceKind,
			input.sourceId,
			input.coordinateDigest,
			input.sourcePermissions,
			input.sourceAuthority,
		).first<DelegationOperationRecord>()
		return row
	}

	async recordDelegationMint(input: { jti: string; delegationId: string; provenance: string; grantIds: string; expiresAt: number }): Promise<void> {
		await this.db.prepare(`INSERT INTO iam_delegation_mints (jti, delegation_id, provenance, grant_ids, created_at, expires_at)
			VALUES (?, ?, ?, ?, ?, ?)`).bind(input.jti, input.delegationId, input.provenance, input.grantIds, unixNow(), input.expiresAt).run()
	}

	delegationForRefresh(id: string): Promise<DelegationRefreshRecord | null> {
		return this.db.prepare(`SELECT d.*, m.jti, m.provenance AS mint_provenance, m.expires_at AS mint_expires_at
			FROM iam_delegations d JOIN iam_delegation_mints m ON m.delegation_id = d.id
			WHERE d.id = ? AND m.expires_at > ? AND m.expires_at <= d.expires_at ORDER BY m.created_at, m.jti LIMIT 1`)
			.bind(id, unixNow()).first<DelegationRefreshRecord>()
	}
}
