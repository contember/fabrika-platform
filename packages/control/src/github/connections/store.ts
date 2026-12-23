import {
	GITHUB_SOURCE_CONNECTION_DEFAULT_PAGE_SIZE,
	GITHUB_SOURCE_CONNECTION_MAX_PAGE_SIZE,
	GITHUB_SOURCE_CONNECTION_PAGE_CURSOR_MAX_LENGTH,
	type GitHubCheckRunsState,
	type GitHubInstallationState,
} from '@fabrika/control-contract'
import { type SqlDatabase, uuidv7 } from '@fabrika/platform'
import { type PreparedVaultSecret, vaultRef } from '../../vault'
import {
	canonicalRepositories,
	canTransition,
	decodeAttempt,
	decodeConnection,
	validateConnectionId,
	validateControlOrigin,
	validateGitHubOwner,
	validateNonEmpty,
	validateSafePositive,
	validateSha256,
} from './decoding'
import {
	type BeginGitHubSetupInput,
	type GitHubConnectionAppAccess,
	GitHubConnectionCasError,
	type GitHubSetupAttempt,
	type GitHubSetupAttemptRow,
	type GitHubSetupErrorCode,
	type GitHubSetupPatch,
	type GitHubSetupPhase,
	type GitHubSetupSecretKind,
	type GitHubSourceConnection,
	type GitHubSourceConnectionPage,
	type GitHubSourceConnectionPageInput,
	type GitHubSourceConnectionRow,
	type GitHubWebhookSecretBinding,
	type PublishGitHubConnectionInput,
} from './model'
import {
	githubAppCredentialSecretLabel,
	githubManifestStateSecretLabel,
	githubUserAuthorizationSecretLabel,
	githubWebhookSecretLabel,
} from './secrets'

// Exceeds the bounded App verification and webhook configuration sequence; crash recovery appears after this lease.
const DEFAULT_OPERATION_LEASE_SECONDS = 10 * 60

export class GitHubConnectionStore {
	constructor(
		private readonly db: SqlDatabase,
		private readonly now: () => number = () => Math.floor(Date.now() / 1000),
		private readonly operationLeaseSeconds: number = DEFAULT_OPERATION_LEASE_SECONDS,
	) {
		if (!Number.isSafeInteger(operationLeaseSeconds) || operationLeaseSeconds <= 0 || operationLeaseSeconds > 24 * 60 * 60) {
			throw new Error('invalid GitHub setup operation lease')
		}
	}

	/** Atomically persist an expiring attempt and its encrypted one-use manifest state. */
	async beginAttemptWithManifestState(input: BeginGitHubSetupInput, secret: PreparedVaultSecret): Promise<GitHubSetupAttempt> {
		const id = input.id ?? uuidv7()
		const now = this.now()
		validateSha256(input.stateHash, 'state hash')
		validateNonEmpty(input.initiatedBy, 'principal')
		validateControlOrigin(input.expectedOrigin)
		validateGitHubOwner(input.desiredOwner)
		if (input.desiredOwnerType !== 'Organization' && input.desiredOwnerType !== 'User') throw new Error('invalid GitHub owner type')
		validateNonEmpty(input.desiredAppName, 'desired app name')
		if (!Number.isSafeInteger(input.expiresAt) || input.expiresAt <= now) throw new Error('invalid setup expiry')
		const repositories = canonicalRepositories(input.requestedRepositories)
		if (
			secret.scope !== 'platform' || secret.label !== githubManifestStateSecretLabel(id) || secret.ref !== vaultRef(secret.id)
			|| secret.ciphertext === '' || secret.valueIv === '' || secret.wrappedDek === '' || secret.dekIv === ''
		) throw new Error('invalid GitHub manifest state secret')
		const attempt = this.db.prepare(`INSERT INTO github_source_setup_attempts (
			id, status, phase, version, state_hash, manifest_state_secret_ref, initiated_by, expected_origin, desired_owner,
			desired_owner_type, desired_app_name, desired_public, requested_repositories_json, created_at, updated_at, expires_at
		) SELECT ?, 'active', 'awaiting_manifest_callback', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
		WHERE NOT EXISTS (
			SELECT 1 FROM github_source_connections_keyed WHERE lower(app_owner) = lower(?)
		) RETURNING *`)
			.bind(
				id,
				input.stateHash,
				secret.ref,
				input.initiatedBy,
				input.expectedOrigin,
				input.desiredOwner,
				input.desiredOwnerType,
				input.desiredAppName,
				input.desiredPublic ? 1 : 0,
				JSON.stringify(repositories),
				now,
				now,
				input.expiresAt,
				input.desiredOwner,
			)
		const vaultInsert = this.db.prepare(`INSERT INTO vault (id, scope, label, ciphertext, value_iv, wrapped_dek, dek_iv)
			SELECT ?, ?, ?, ?, ?, ?, ? FROM github_source_setup_attempts
			WHERE id = ? AND version = 1 AND status = 'active' AND phase = 'awaiting_manifest_callback'
				AND state_hash = ? AND manifest_state_secret_ref = ?
			UNION ALL SELECT ?, 'invalid', ?, ?, ?, ?, ? WHERE (
				SELECT COUNT(*) FROM github_source_setup_attempts
				WHERE id = ? AND version = 1 AND status = 'active' AND phase = 'awaiting_manifest_callback'
					AND state_hash = ? AND manifest_state_secret_ref = ?
			) <> 1 RETURNING id`)
			.bind(
				secret.id,
				secret.scope,
				secret.label,
				secret.ciphertext,
				secret.valueIv,
				secret.wrappedDek,
				secret.dekIv,
				id,
				input.stateHash,
				secret.ref,
				secret.id,
				secret.label,
				secret.ciphertext,
				secret.valueIv,
				secret.wrappedDek,
				secret.dekIv,
				id,
				input.stateHash,
				secret.ref,
			)
		try {
			const results = await this.db.batch<GitHubSetupAttemptRow>([attempt, vaultInsert])
			const row = results[0]?.results[0]
			if (results[0]?.results.length !== 1 || results[1]?.results.length !== 1 || row === undefined) throw new Error('invalid result')
			return decodeAttempt(row)
		} catch {
			throw new Error('GitHub source setup could not be started')
		}
	}

	async getAttempt(id: string): Promise<GitHubSetupAttempt | null> {
		const row = await this.db.prepare('SELECT * FROM github_source_setup_attempts WHERE id = ?').bind(id).first<GitHubSetupAttemptRow>()
		return row === null ? null : decodeAttempt(row)
	}

	async getConnectionById(connectionId: string): Promise<GitHubSourceConnection | null> {
		validateConnectionId(connectionId)
		const row = await this.db.prepare('SELECT * FROM github_source_connections_keyed WHERE connection_id = ?')
			.bind(connectionId)
			.first<GitHubSourceConnectionRow>()
		return row === null ? null : decodeConnection(row)
	}

	async getConnectionByOwner(owner: string): Promise<GitHubSourceConnection | null> {
		validateGitHubOwner(owner)
		const row = await this.db.prepare(
			`SELECT * FROM github_source_connections_keyed WHERE lower(app_owner) = lower(?) LIMIT 1`,
		).bind(owner).first<GitHubSourceConnectionRow>()
		return row === null ? null : decodeConnection(row)
	}

	async getConnectionByBinding(connectionId: string, installationId: number): Promise<GitHubSourceConnection | null> {
		validateConnectionId(connectionId)
		validateSafePositive(installationId, 'installation id')
		const row = await this.db.prepare(
			'SELECT * FROM github_source_connections_keyed WHERE connection_id = ? AND installation_id = ?',
		).bind(connectionId, installationId).first<GitHubSourceConnectionRow>()
		return row === null ? null : decodeConnection(row)
	}

	async listConnections(input: GitHubSourceConnectionPageInput = {}): Promise<GitHubSourceConnectionPage> {
		const limit = input.limit ?? GITHUB_SOURCE_CONNECTION_DEFAULT_PAGE_SIZE
		if (!Number.isSafeInteger(limit) || limit < 1 || limit > GITHUB_SOURCE_CONNECTION_MAX_PAGE_SIZE) {
			throw new Error('invalid GitHub source connection page size')
		}
		if (
			input.cursor !== undefined
			&& (input.cursor.length === 0 || input.cursor.length > GITHUB_SOURCE_CONNECTION_PAGE_CURSOR_MAX_LENGTH)
		) throw new Error('invalid GitHub source connection cursor')
		const statement = input.cursor === undefined
			? this.db.prepare('SELECT * FROM github_source_connections_keyed ORDER BY connection_id LIMIT ?').bind(limit + 1)
			: this.db.prepare('SELECT * FROM github_source_connections_keyed WHERE connection_id > ? ORDER BY connection_id LIMIT ?')
				.bind(input.cursor, limit + 1)
		const { results } = await statement.all<GitHubSourceConnectionRow>()
		const pageRows = results.slice(0, limit)
		const items: GitHubSourceConnection[] = []
		const unreadable: string[] = []
		for (const row of pageRows) {
			try {
				items.push(decodeConnection(row))
			} catch (error) {
				console.warn(`GitHub connection ${row.connection_id}: stored state unreadable (${error instanceof Error ? error.message : 'unknown'})`)
				unreadable.push(row.connection_id)
			}
		}
		return {
			items,
			unreadable,
			nextCursor: results.length > limit ? pageRows[pageRows.length - 1]?.connection_id ?? null : null,
		}
	}

	async getWorkflowAttempt(): Promise<GitHubSetupAttempt | null> {
		await this.reapExpiredAttempt()
		const row = await this.db.prepare(
			`SELECT * FROM github_source_setup_attempts
			WHERE status IN ('active','repair_required') ORDER BY updated_at DESC LIMIT 1`,
		).first<GitHubSetupAttemptRow>()
		return row === null ? null : decodeAttempt(row)
	}

	async getWebhookSecretBindingByConnectionId(connectionId: string): Promise<GitHubWebhookSecretBinding | null> {
		const connection = await this.getConnectionById(connectionId)
		if (connection !== null) {
			return { connectionId: connection.connectionId, webhookSecretRef: connection.webhookSecretRef }
		}
		const attempt = await this.getAttempt(connectionId)
		if (
			attempt === null || !['active', 'repair_required'].includes(attempt.status)
			|| attempt.webhookSecretRef === null
			|| !['webhook_configured', 'installation_required'].includes(attempt.phase)
		) return null
		return { connectionId: attempt.id, webhookSecretRef: attempt.webhookSecretRef }
	}

	/** Convert an expired phase lease into a safe resumable or terminal state. */
	async reapExpiredAttempt(): Promise<GitHubSetupAttempt | null> {
		const now = this.now()
		const row = await this.db.prepare(`SELECT * FROM github_source_setup_attempts
			WHERE status = 'active' AND phase <> 'installation_required' AND expires_at <= ?
			ORDER BY updated_at ASC LIMIT 1`).bind(now).first<GitHubSetupAttemptRow>()
		if (row === null) return null
		const attempt = decodeAttempt(row)
		if (attempt.phase === 'awaiting_manifest_callback' && attempt.manifestStateSecretRef !== null) {
			return await this.expireManifestCallback(attempt, now)
		}
		if (attempt.appCredentialRef === null) {
			return await this.markExpired(attempt, now, 'failed', 'callback_expired')
		}
		return await this.markExpired(attempt, now, 'repair_required', errorForExpiredPhase(attempt.phase))
	}

	/** Consume the manifest state for the callback of the principal that started the attempt. */
	claimCallback(stateHash: string, principalId: string): Promise<GitHubSetupAttempt | null> {
		return this.claimManifestState(stateHash, { principalId })
	}

	/**
	 * Consume the manifest state for a callback without a console session: a browser that came through a handoff link.
	 * Accepted only for an attempt an administrator minted a link for; the one-use state is the browser's proof.
	 */
	claimHandedOffCallback(stateHash: string): Promise<GitHubSetupAttempt | null> {
		return this.claimManifestState(stateHash, 'handoff')
	}

	private async claimManifestState(
		stateHash: string,
		claimant: { readonly principalId: string } | 'handoff',
	): Promise<GitHubSetupAttempt | null> {
		validateSha256(stateHash, 'state hash')
		const now = this.now()
		const claimantClause = claimant === 'handoff' ? 'handoff_token_hash IS NOT NULL' : 'initiated_by = ?'
		const claimantBinds = claimant === 'handoff' ? [] : [claimant.principalId]
		const existing = await this.db.prepare(`SELECT * FROM github_source_setup_attempts
			WHERE state_hash = ? AND ${claimantClause} AND status = 'active'
				AND phase = 'awaiting_manifest_callback' AND expires_at > ?`)
			.bind(stateHash, ...claimantBinds, now)
			.first<GitHubSetupAttemptRow>()
		if (existing === null || existing.manifest_state_secret_ref === null) return null
		const attempt = decodeAttempt(existing)
		const ref = existing.manifest_state_secret_ref
		const vaultId = ref.slice('vault:'.length)
		const label = githubManifestStateSecretLabel(attempt.id)
		const claim = this.db.prepare(`UPDATE github_source_setup_attempts
			SET phase = 'exchange_claimed', state_hash = NULL, version = version + 1, updated_at = ?, expires_at = ?
			WHERE id = ? AND version = ? AND state_hash = ? AND manifest_state_secret_ref = ?
				AND ${claimantClause} AND status = 'active' AND phase = 'awaiting_manifest_callback' AND expires_at > ?
				AND EXISTS (SELECT 1 FROM vault WHERE id = ? AND scope = 'platform' AND label = ?)
			RETURNING *`)
			.bind(now, this.leaseExpiresAt(), attempt.id, attempt.version, stateHash, ref, ...claimantBinds, now, vaultId, label)
		const remove = this.db.prepare(`DELETE FROM vault WHERE id = ? AND scope = 'platform' AND label = ? AND EXISTS (
			SELECT 1 FROM github_source_setup_attempts WHERE id = ? AND version = ? AND status = 'active'
				AND phase = 'exchange_claimed' AND state_hash IS NULL AND manifest_state_secret_ref = ?
		) RETURNING id`).bind(vaultId, label, attempt.id, attempt.version + 1, ref)
		const clear = this.db.prepare(`UPDATE github_source_setup_attempts SET manifest_state_secret_ref = NULL
			WHERE id = ? AND version = ? AND status = 'active' AND phase = 'exchange_claimed'
				AND manifest_state_secret_ref = ? AND NOT EXISTS (
					SELECT 1 FROM vault WHERE id = ? AND scope = 'platform' AND label = ?
				) RETURNING *`).bind(attempt.id, attempt.version + 1, ref, vaultId, label)
		const assertion = this.db.prepare(`INSERT INTO vault (id, scope, label, ciphertext, value_iv, wrapped_dek, dek_iv)
			SELECT 'invalid-manifest-claim', 'invalid', 'invalid', '', '', '', '' WHERE (
				SELECT COUNT(*) FROM github_source_setup_attempts WHERE id = ? AND version = ? AND status = 'active'
					AND phase = 'exchange_claimed' AND state_hash IS NULL AND manifest_state_secret_ref IS NULL
			) <> 1 RETURNING id`).bind(attempt.id, attempt.version + 1)
		try {
			const results = await this.db.batch<GitHubSetupAttemptRow>([claim, remove, clear, assertion])
			const row = results[2]?.results[0]
			if (
				results[0]?.results.length !== 1 || results[1]?.results.length !== 1 || results[2]?.results.length !== 1
				|| results[3]?.results.length !== 0 || row === undefined
			) return null
			return decodeAttempt(row)
		} catch {
			return null
		}
	}

	async renewManifestHandoff(
		id: string,
		expectedVersion: number,
		principalId: string,
		expectedOrigin: string,
		expiresAt: number,
	): Promise<GitHubSetupAttempt | null> {
		const now = this.now()
		if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) throw new Error('invalid manifest handoff expiry')
		// Never shortens: a handoff link minted for a longer stretch keeps working after the administrator opens the page.
		const row = await this.db.prepare(`UPDATE github_source_setup_attempts SET
			expires_at = CASE WHEN expires_at > ? THEN expires_at ELSE ? END, version = version + 1, updated_at = ?
			WHERE id = ? AND version = ? AND initiated_by = ? AND expected_origin = ?
				AND status = 'active' AND phase = 'awaiting_manifest_callback' AND expires_at > ?
				AND manifest_state_secret_ref IS NOT NULL AND EXISTS (
					SELECT 1 FROM vault WHERE id = substr(manifest_state_secret_ref, 7)
						AND scope = 'platform' AND label = ?
				) RETURNING *`)
			.bind(expiresAt, expiresAt, now, id, expectedVersion, principalId, expectedOrigin, now, githubManifestStateSecretLabel(id))
			.first<GitHubSetupAttemptRow>()
		return row === null ? null : decodeAttempt(row)
	}

	/**
	 * Record the hash of a new handoff token, hold the attempt open until `expiresAt`, and replace the one-use manifest
	 * state with a new one in the same batch. A new link thus revokes the one before it and every page already opened
	 * with it, the console's own included: their state no longer claims anything. Only the principal that started the
	 * attempt mints one.
	 */
	async mintHandoff(input: {
		readonly attempt: GitHubSetupAttempt
		readonly principalId: string
		readonly expectedOrigin: string
		readonly tokenHash: string
		readonly stateHash: string
		readonly state: PreparedVaultSecret
		readonly expiresAt: number
	}): Promise<GitHubSetupAttempt | null> {
		const { attempt, state: secret } = input
		validateSha256(input.tokenHash, 'handoff token hash')
		validateSha256(input.stateHash, 'state hash')
		const now = this.now()
		if (!Number.isSafeInteger(input.expiresAt) || input.expiresAt <= now) throw new Error('invalid handoff expiry')
		const label = githubManifestStateSecretLabel(attempt.id)
		if (
			secret.scope !== 'platform' || secret.label !== label || secret.ref !== vaultRef(secret.id)
			|| secret.ciphertext === '' || secret.valueIv === '' || secret.wrappedDek === '' || secret.dekIv === ''
		) throw new Error('invalid GitHub manifest state secret')
		const oldRef = attempt.manifestStateSecretRef
		if (oldRef === null || oldRef === secret.ref) return null
		const rotate = this.db.prepare(`UPDATE github_source_setup_attempts SET
			handoff_token_hash = ?, state_hash = ?, manifest_state_secret_ref = ?, expires_at = ?, version = version + 1, updated_at = ?
			WHERE id = ? AND version = ? AND initiated_by = ? AND expected_origin = ?
				AND status = 'active' AND phase = 'awaiting_manifest_callback' AND expires_at > ?
				AND manifest_state_secret_ref = ?
			RETURNING *`)
			.bind(
				input.tokenHash,
				input.stateHash,
				secret.ref,
				input.expiresAt,
				now,
				attempt.id,
				attempt.version,
				input.principalId,
				input.expectedOrigin,
				now,
				oldRef,
			)
		const removeOld = this.db.prepare(`DELETE FROM vault WHERE id = ? AND scope = 'platform' AND label = ? AND EXISTS (
			SELECT 1 FROM github_source_setup_attempts WHERE id = ? AND version = ? AND manifest_state_secret_ref = ?
		) RETURNING id`).bind(oldRef.slice('vault:'.length), label, attempt.id, attempt.version + 1, secret.ref)
		// The second branch inserts a row the vault's scope CHECK refuses, failing the whole batch when the rotation did
		// not apply, so no orphan secret is written.
		const insertNew = this.db.prepare(`INSERT INTO vault (id, scope, label, ciphertext, value_iv, wrapped_dek, dek_iv)
			SELECT ?, ?, ?, ?, ?, ?, ? FROM github_source_setup_attempts
			WHERE id = ? AND version = ? AND manifest_state_secret_ref = ? AND state_hash = ?
			UNION ALL SELECT ?, 'invalid', ?, ?, ?, ?, ? WHERE (
				SELECT COUNT(*) FROM github_source_setup_attempts
				WHERE id = ? AND version = ? AND manifest_state_secret_ref = ? AND state_hash = ?
			) <> 1 RETURNING id`)
			.bind(
				secret.id,
				secret.scope,
				secret.label,
				secret.ciphertext,
				secret.valueIv,
				secret.wrappedDek,
				secret.dekIv,
				attempt.id,
				attempt.version + 1,
				secret.ref,
				input.stateHash,
				secret.id,
				secret.label,
				secret.ciphertext,
				secret.valueIv,
				secret.wrappedDek,
				secret.dekIv,
				attempt.id,
				attempt.version + 1,
				secret.ref,
				input.stateHash,
			)
		try {
			const results = await this.db.batch<GitHubSetupAttemptRow>([rotate, removeOld, insertNew])
			const row = results[0]?.results[0]
			if (results[0]?.results.length !== 1 || results[2]?.results.length !== 1 || row === undefined) return null
			return decodeAttempt(row)
		} catch {
			return null
		}
	}

	async resumeRepair(id: string, expectedVersion: number): Promise<GitHubSetupAttempt | null> {
		const row = await this.db.prepare(`UPDATE github_source_setup_attempts SET
			status = 'active', last_error_code = NULL, version = version + 1, updated_at = ?, expires_at = ?
			WHERE id = ? AND version = ? AND status = 'repair_required' AND app_credential_ref IS NOT NULL
			RETURNING *`).bind(this.now(), this.leaseExpiresAt(), id, expectedVersion).first<GitHubSetupAttemptRow>()
		return row === null ? null : decodeAttempt(row)
	}

	async checkpoint(
		id: string,
		expectedVersion: number,
		expectedPhase: GitHubSetupPhase,
		nextPhase: GitHubSetupPhase,
		patch: GitHubSetupPatch = {},
	): Promise<GitHubSetupAttempt | null> {
		if (!canTransition(expectedPhase, nextPhase)) throw new Error('invalid GitHub setup transition')
		if (
			nextPhase === 'app_verified'
			&& (
				patch.appId === undefined || !/^[1-9][0-9]*$/.test(patch.appId)
				|| patch.appSlug === undefined || !/^[a-z0-9](?:[a-z0-9-]{0,98}[a-z0-9])?$/.test(patch.appSlug)
				|| patch.appHtmlUrl !== `https://github.com/apps/${patch.appSlug}`
				|| patch.appEvents === undefined || !patch.appEvents.includes('push') || patch.appChecks === undefined
			)
		) throw new Error('App verification checkpoint requires verified App identity')
		const row = await this.db.prepare(`UPDATE github_source_setup_attempts SET
			phase = ?, version = version + 1, updated_at = ?, expires_at = ?,
			app_id = COALESCE(?, app_id), app_slug = COALESCE(?, app_slug), app_html_url = COALESCE(?, app_html_url),
			app_events_json = COALESCE(?, app_events_json), app_checks = COALESCE(?, app_checks),
			last_error_code = COALESCE(?, last_error_code)
			WHERE id = ? AND version = ? AND status = 'active' AND phase = ? RETURNING *`)
			.bind(
				nextPhase,
				this.now(),
				this.leaseExpiresAt(),
				patch.appId ?? null,
				patch.appSlug ?? null,
				patch.appHtmlUrl ?? null,
				patch.appEvents === undefined ? null : JSON.stringify(patch.appEvents),
				patch.appChecks === undefined ? null : patch.appChecks ? 1 : 0,
				patch.lastErrorCode ?? null,
				id,
				expectedVersion,
				expectedPhase,
			)
			.first<GitHubSetupAttemptRow>()
		return row === null ? null : decodeAttempt(row)
	}

	/** Commit ciphertext and the phase/ref checkpoint in one portable database transaction. */
	async storeSecretAndCheckpoint(
		id: string,
		expectedVersion: number,
		expectedPhase: GitHubSetupPhase,
		nextPhase: GitHubSetupPhase,
		kind: GitHubSetupSecretKind,
		secret: PreparedVaultSecret,
	): Promise<GitHubSetupAttempt | null> {
		if (
			!canTransition(expectedPhase, nextPhase) || secret.scope !== 'platform' || secret.label !== expectedSecretLabel(id, kind)
			|| secret.ref !== vaultRef(secret.id) || secret.ciphertext === '' || secret.valueIv === '' || secret.wrappedDek === '' || secret.dekIv === ''
		) {
			throw new Error('invalid GitHub setup secret checkpoint')
		}
		const refColumn = kind === 'app-credential' ? 'app_credential_ref' : 'webhook_secret_ref'
		const update = this.db.prepare(`UPDATE github_source_setup_attempts SET
			phase = ?, ${refColumn} = ?, version = version + 1, updated_at = ?, expires_at = ?
			WHERE id = ? AND version = ? AND status = 'active' AND phase = ? RETURNING *`)
			.bind(nextPhase, secret.ref, this.now(), this.leaseExpiresAt(), id, expectedVersion, expectedPhase)
		const insert = this.db.prepare(`INSERT INTO vault (id, scope, label, ciphertext, value_iv, wrapped_dek, dek_iv)
			SELECT ?, ?, ?, ?, ?, ?, ? FROM github_source_setup_attempts
			WHERE id = ? AND version = ? AND status = 'active' AND phase = ? AND ${refColumn} = ?
			UNION ALL
			SELECT ?, 'invalid', ?, ?, ?, ?, ? WHERE (
				SELECT COUNT(*) FROM github_source_setup_attempts
				WHERE id = ? AND version = ? AND status = 'active' AND phase = ? AND ${refColumn} = ?
			) <> 1
			RETURNING id`)
			.bind(
				secret.id,
				secret.scope,
				secret.label,
				secret.ciphertext,
				secret.valueIv,
				secret.wrappedDek,
				secret.dekIv,
				id,
				expectedVersion + 1,
				nextPhase,
				secret.ref,
				secret.id,
				secret.label,
				secret.ciphertext,
				secret.valueIv,
				secret.wrappedDek,
				secret.dekIv,
				id,
				expectedVersion + 1,
				nextPhase,
				secret.ref,
			)
		const results = await this.db.batch<GitHubSetupAttemptRow>([update, insert]).catch(() => {
			throw new GitHubConnectionCasError()
		})
		const row = results[0]?.results[0]
		if (results[0]?.results.length !== 1 || results[1]?.results.length !== 1 || row === undefined) throw new GitHubConnectionCasError()
		return decodeAttempt(row)
	}

	async markRepairRequired(id: string, expectedVersion: number, errorCode: GitHubSetupErrorCode): Promise<GitHubSetupAttempt | null> {
		return this.markTerminalLike(id, expectedVersion, 'repair_required', errorCode, false)
	}

	async markFailed(id: string, expectedVersion: number, errorCode: GitHubSetupErrorCode): Promise<GitHubSetupAttempt | null> {
		return this.markTerminalLike(id, expectedVersion, 'failed', errorCode, true)
	}

	/**
	 * Fail an attempt whose stored App can never be verified, and drop its key from the vault in the same batch. The
	 * attempt keeps the ref (its phase says a key was stored) to a key that no longer exists, and frees the one setup
	 * slot for a fresh connection.
	 */
	async failWithCredential(attempt: GitHubSetupAttempt, errorCode: GitHubSetupErrorCode): Promise<GitHubSetupAttempt | null> {
		if (attempt.appCredentialRef === null) return null
		const ref = attempt.appCredentialRef
		const now = this.now()
		const fail = this.db.prepare(`UPDATE github_source_setup_attempts SET
			status = 'failed', state_hash = NULL, last_error_code = ?, version = version + 1, updated_at = ?, terminal_at = ?
			WHERE id = ? AND version = ? AND status = 'active' AND phase = 'credential_stored'
				AND app_credential_ref = ? AND webhook_secret_ref IS NULL RETURNING *`)
			.bind(errorCode, now, now, attempt.id, attempt.version, ref)
		const remove = this.db.prepare(`DELETE FROM vault WHERE id = ? AND scope = 'platform' AND label = ? AND EXISTS (
			SELECT 1 FROM github_source_setup_attempts WHERE id = ? AND version = ? AND status = 'failed'
				AND app_credential_ref = ?
		) RETURNING id`).bind(ref.slice('vault:'.length), githubAppCredentialSecretLabel(attempt.id), attempt.id, attempt.version + 1, ref)
		const results = await this.db.batch<GitHubSetupAttemptRow>([fail, remove]).catch(() => null)
		const row = results?.[0]?.results[0]
		return results?.[0]?.results.length === 1 && row !== undefined ? decodeAttempt(row) : null
	}

	async publishConnection(input: PublishGitHubConnectionInput): Promise<GitHubSourceConnection | null> {
		if (!Number.isSafeInteger(input.installationId) || input.installationId <= 0) throw new Error('invalid installation id')
		validateNonEmpty(input.installationAccountLogin, 'installation account')
		const verifiedRepositories = canonicalRepositories(input.verifiedRepositories)
		const attempt = await this.getAttempt(input.attemptId)
		if (
			attempt === null || attempt.version !== input.expectedVersion || attempt.status !== 'active' || attempt.phase !== 'installation_required'
			|| attempt.appId === null || attempt.appSlug === null || attempt.appHtmlUrl === null || attempt.appCredentialRef === null
			|| attempt.webhookSecretRef === null || input.installationAccountLogin.toLowerCase() !== attempt.desiredOwner.toLowerCase()
			|| JSON.stringify(verifiedRepositories) !== JSON.stringify(attempt.requestedRepositories)
			|| input.webhookUrl !== `${attempt.expectedOrigin}/webhooks/github/${encodeURIComponent(attempt.id)}`
		) return null
		const webhookVaultId = attempt.webhookSecretRef.slice('vault:'.length)
		const webhookLabel = githubWebhookSecretLabel(input.attemptId)
		const terminalAt = this.now()
		const attemptUpdate = this.db.prepare(`UPDATE github_source_setup_attempts SET
			status = 'completed', phase = 'connected', state_hash = NULL,
			version = version + 1, updated_at = ?, terminal_at = ?
			WHERE id = ? AND version = ? AND status = 'active' AND phase = 'installation_required'
				AND webhook_secret_ref = ? AND EXISTS (
					SELECT 1 FROM vault WHERE id = ? AND scope = 'platform' AND label = ?
				) RETURNING *`)
			.bind(terminalAt, terminalAt, input.attemptId, input.expectedVersion, attempt.webhookSecretRef, webhookVaultId, webhookLabel)
		// When the attempt did not complete, the sentinel row breaks the `app_credential_ref` CHECK and rolls the batch back.
		const connectionInsert = this.db.prepare(`INSERT INTO github_source_connections_keyed (
			connection_id, app_id, app_slug, app_html_url, app_owner, app_owner_type, app_name, app_public,
			app_events_json, app_checks, check_runs, installation_state,
			app_credential_ref, webhook_url, webhook_secret_ref, installation_id,
			installation_account_login, installation_selection, verified_repositories_json,
			requested_repositories_json, connected_by, connected_at, verified_at, version
		) SELECT id,
			app_id, app_slug, app_html_url, desired_owner, desired_owner_type, desired_app_name, desired_public,
			app_events_json, app_checks, ?, ?,
			app_credential_ref, ?, webhook_secret_ref, ?, ?, ?, ?, requested_repositories_json,
			initiated_by, ?, ?, 1 FROM github_source_setup_attempts
			WHERE id = ? AND version = ? AND status = 'completed' AND phase = 'connected'
				AND app_id IS NOT NULL AND app_slug IS NOT NULL AND app_html_url IS NOT NULL
				AND app_credential_ref IS NOT NULL AND webhook_secret_ref = ?
				AND EXISTS (SELECT 1 FROM vault WHERE id = ? AND scope = 'platform' AND label = ?)
			UNION ALL SELECT
				'invalid', '1', 'invalid', 'https://github.com/apps/invalid', 'invalid', 'Organization', 'invalid', 0,
				'["push"]', 0, 'off', 'active',
				'invalid', 'https://invalid.example/webhooks/github', 'vault:invalid', 1, 'invalid', 'selected', '[]', '[]', 'invalid', 0, 0, 1
			WHERE (
				SELECT COUNT(*) FROM github_source_setup_attempts
				WHERE id = ? AND version = ? AND status = 'completed' AND phase = 'connected'
					AND webhook_secret_ref = ?
					AND EXISTS (SELECT 1 FROM vault WHERE id = ? AND scope = 'platform' AND label = ?)
			) <> 1
			RETURNING *`)
			.bind(
				input.checkRuns,
				input.installationState,
				input.webhookUrl,
				input.installationId,
				input.installationAccountLogin,
				input.installationSelection,
				JSON.stringify(verifiedRepositories),
				this.now(),
				input.verifiedAt,
				input.attemptId,
				input.expectedVersion + 1,
				attempt.webhookSecretRef,
				webhookVaultId,
				webhookLabel,
				input.attemptId,
				input.expectedVersion + 1,
				attempt.webhookSecretRef,
				webhookVaultId,
				webhookLabel,
			)
		const results = await this.db.batch<GitHubSourceConnectionRow>([attemptUpdate, connectionInsert]).catch(() => {
			throw new GitHubConnectionCasError()
		})
		const row = results[1]?.results[0]
		if (results[0]?.results.length !== 1 || results[1]?.results.length !== 1 || row === undefined) throw new GitHubConnectionCasError()
		return decodeConnection(row)
	}

	/**
	 * Record what a reconcile verified of the connection's App and installation; null when the connection is gone. The
	 * installation state changes only at the version the reconcile read before asking GitHub, so any delivery recorded
	 * meanwhile stands, and never from `deleted`. A change it writes is a new version.
	 */
	async recordAppAccess(connectionId: string, access: GitHubConnectionAppAccess): Promise<GitHubSourceConnection | null> {
		if (!access.appEvents.includes('push')) throw new Error('a connection App always subscribes to push')
		const row = await this.db.prepare(`UPDATE github_source_connections_keyed SET
			app_events_json = ?, app_checks = ?, check_runs = ?,
			installation_state = CASE WHEN version = ? AND installation_state <> 'deleted' THEN ? ELSE installation_state END,
			version = CASE WHEN version = ? AND installation_state NOT IN ('deleted', ?) THEN version + 1 ELSE version END
			WHERE connection_id = ? RETURNING *`)
			.bind(
				JSON.stringify(access.appEvents),
				access.appChecks ? 1 : 0,
				access.checkRuns,
				access.installationState.readAtVersion,
				access.installationState.to,
				access.installationState.readAtVersion,
				access.installationState.to,
				connectionId,
			)
			.first<GitHubSourceConnectionRow>()
		return row === null ? null : decodeConnection(row)
	}

	/**
	 * The check state an installation's acceptance implies, written only while the App's events and Checks are still those
	 * it was computed from: a reconcile that recorded another App in between keeps its own state.
	 */
	async recordAcceptedCheckRuns(
		connectionId: string,
		app: Pick<GitHubConnectionAppAccess, 'appEvents' | 'appChecks'>,
		state: GitHubCheckRunsState,
	): Promise<boolean> {
		const row = await this.db.prepare(`UPDATE github_source_connections_keyed SET check_runs = ?
			WHERE connection_id = ? AND app_events_json = ? AND app_checks = ? RETURNING connection_id`)
			.bind(state, connectionId, JSON.stringify(app.appEvents), app.appChecks ? 1 : 0)
			.first<{ connection_id: string }>()
		return row !== null
	}

	/**
	 * What an `installation` delivery said of the connection's installation, only while the connection is still bound to
	 * it. `deleted` is final for the installation; `suspended` never overwrites it, and `active` (an unsuspend) only
	 * lifts a suspension. Every delivery for the bound installation is a new version, also one the row agrees with already: a reconcile that read
	 * GitHub before it loses to it. Answers whether the state changed.
	 */
	async recordInstallationState(connectionId: string, installationId: number, state: GitHubInstallationState): Promise<boolean> {
		const from = state === 'deleted' ? ['active', 'suspended'] : state === 'suspended' ? ['active'] : ['suspended']
		const row = await this.db.prepare(`UPDATE github_source_connections_keyed SET installation_state = ?, version = version + 1
			WHERE connection_id = ? AND installation_id = ? AND installation_state IN (?, ?) RETURNING connection_id`)
			.bind(state, connectionId, installationId, from[0], from[1] ?? from[0])
			.first<{ connection_id: string }>()
		if (row !== null) return true
		await this.db.prepare(`UPDATE github_source_connections_keyed SET version = version + 1
			WHERE connection_id = ? AND installation_id = ? AND installation_state <> 'deleted'`)
			.bind(connectionId, installationId)
			.run()
		return false
	}

	/**
	 * What a check job learned from minting a Checks token: `on` once it succeeds, `awaiting_acceptance` once GitHub
	 * refuses it. Never moves a connection out of `off`, which only a connect or a reconcile decides from the App.
	 */
	async setCheckRuns(connectionId: string, state: 'on' | 'awaiting_acceptance'): Promise<void> {
		await this.db.prepare(`UPDATE github_source_connections_keyed SET check_runs = ?
			WHERE connection_id = ? AND check_runs <> 'off' AND check_runs <> ?`)
			.bind(state, connectionId, state)
			.run()
	}

	private async markTerminalLike(
		id: string,
		expectedVersion: number,
		status: 'repair_required' | 'failed',
		errorCode: GitHubSetupErrorCode,
		terminal: boolean,
	): Promise<GitHubSetupAttempt | null> {
		const now = this.now()
		const row = await this.db.prepare(`UPDATE github_source_setup_attempts SET
			status = ?, state_hash = NULL, last_error_code = ?, version = version + 1,
			updated_at = ?, terminal_at = ?
			WHERE id = ? AND version = ? AND status = 'active'
				AND (? = 'repair_required' OR app_credential_ref IS NULL) RETURNING *`)
			.bind(status, errorCode, now, terminal ? now : null, id, expectedVersion, status)
			.first<GitHubSetupAttemptRow>()
		return row === null ? null : decodeAttempt(row)
	}

	private leaseExpiresAt(): number {
		return this.now() + this.operationLeaseSeconds
	}

	private async markExpired(
		attempt: GitHubSetupAttempt,
		now: number,
		status: 'repair_required' | 'failed',
		errorCode: GitHubSetupErrorCode,
	): Promise<GitHubSetupAttempt | null> {
		const row = await this.db.prepare(`UPDATE github_source_setup_attempts SET
			status = ?, state_hash = NULL, last_error_code = ?, version = version + 1,
			updated_at = ?, terminal_at = ?
			WHERE id = ? AND version = ? AND status = 'active' AND expires_at <= ? RETURNING *`)
			.bind(status, errorCode, now, status === 'failed' ? now : null, attempt.id, attempt.version, now)
			.first<GitHubSetupAttemptRow>()
		return row === null ? null : decodeAttempt(row)
	}

	/**
	 * Fail a setup that still waits for GitHub's manifest callback and remove its encrypted state, so no handoff link,
	 * console page or callback can continue it and a new setup may start. Nothing exists on GitHub yet.
	 */
	cancelAwaitingAttempt(attempt: GitHubSetupAttempt): Promise<GitHubSetupAttempt | null> {
		return this.endManifestCallback(attempt, this.now(), 'cancelled')
	}

	/** The repository URLs of the applications not bound to any connection, which a provider may read through their owner's. */
	async unboundAppRepositories(): Promise<string[]> {
		const rows = await this.db.prepare('SELECT repo_url FROM apps WHERE github_connection_id IS NULL').all<{ repo_url: string }>()
		return rows.results.map((row) => row.repo_url)
	}

	/**
	 * Remove a connection that no application is bound to, in one batch: the connection (its open pull requests and account
	 * link states go with it by cascade), the people's authorizations of its App, its stored App credential, webhook secret
	 * and client secret, and the completed setup attempt that published it. Null when it is gone or an application is
	 * bound to it; then nothing else is removed either. The GitHub App and its installation stay on GitHub. It decodes
	 * nothing, so a connection whose stored record is invalid is removed too.
	 */
	async removeUnboundConnection(connectionId: string): Promise<{ connectionId: string; owner: string } | null> {
		validateConnectionId(connectionId)
		// Everything after the connection's own row is removed only once that row is gone, and never under a setup that is
		// still running with this id (its credential is not a connection's yet).
		const gone = `NOT EXISTS (SELECT 1 FROM github_source_connections_keyed WHERE connection_id = ?)
			AND NOT EXISTS (SELECT 1 FROM github_source_setup_attempts WHERE id = ? AND status IN ('active','repair_required'))`
		const results = await this.db.batch<{ connection_id: string; app_owner: string }>([
			this.db.prepare(`DELETE FROM github_source_connections_keyed WHERE connection_id = ?
				AND NOT EXISTS (SELECT 1 FROM apps WHERE github_connection_id = ?) RETURNING connection_id, app_owner`).bind(connectionId, connectionId),
			this.db.prepare(`DELETE FROM github_user_authorizations WHERE connection_id = ? AND ${gone}`).bind(connectionId, connectionId, connectionId),
			this.db.prepare(`DELETE FROM vault WHERE scope = 'platform' AND label IN (?, ?, ?, ?) AND ${gone}`).bind(
				githubAppCredentialSecretLabel(connectionId),
				githubWebhookSecretLabel(connectionId),
				githubUserAuthorizationSecretLabel(connectionId),
				githubManifestStateSecretLabel(connectionId),
				connectionId,
				connectionId,
			),
			this.db.prepare(`DELETE FROM github_source_setup_attempts WHERE id = ? AND status = 'completed' AND ${gone}`).bind(
				connectionId,
				connectionId,
				connectionId,
			),
		])
		const row = results[0]?.results[0]
		return row === undefined ? null : { connectionId: row.connection_id, owner: row.app_owner }
	}

	/** The account a connection belongs to, read without decoding the rest of its record; null when there is none. */
	async getConnectionOwner(connectionId: string): Promise<string | null> {
		validateConnectionId(connectionId)
		const row = await this.db.prepare('SELECT app_owner FROM github_source_connections_keyed WHERE connection_id = ?')
			.bind(connectionId)
			.first<{ app_owner: string }>()
		return row?.app_owner ?? null
	}

	/**
	 * Discard a setup stuck in `repair_required`, so a dead attempt never holds the one setup slot: fail it as cancelled
	 * and, in the same batch, drop every secret it stored (its App key, webhook secret, manifest state, and the App's
	 * client secret with its account-linking row). Nothing was
	 * published from it; the App it may have created on GitHub stays there for its owner to delete. The attempt keeps its
	 * refs (its phase says what was stored) to secrets that no longer exist, as `failWithCredential` leaves one.
	 */
	async discardRepairAttempt(attempt: GitHubSetupAttempt): Promise<GitHubSetupAttempt | null> {
		const now = this.now()
		const fail = this.db.prepare(`UPDATE github_source_setup_attempts SET
			status = 'failed', state_hash = NULL, last_error_code = 'cancelled', version = version + 1, updated_at = ?, terminal_at = ?
			WHERE id = ? AND version = ? AND status = 'repair_required'
				AND NOT EXISTS (SELECT 1 FROM github_source_connections_keyed WHERE connection_id = ?)
			RETURNING *`).bind(now, now, attempt.id, attempt.version, attempt.id)
		const discarded = `EXISTS (
			SELECT 1 FROM github_source_setup_attempts WHERE id = ? AND version = ? AND status = 'failed' AND last_error_code = 'cancelled'
		)`
		const unlink = this.db.prepare(`DELETE FROM github_user_authorizations WHERE connection_id = ? AND ${discarded}`)
			.bind(attempt.id, attempt.id, attempt.version + 1)
		const labels = [
			githubAppCredentialSecretLabel(attempt.id),
			githubWebhookSecretLabel(attempt.id),
			githubManifestStateSecretLabel(attempt.id),
			githubUserAuthorizationSecretLabel(attempt.id),
		]
		const remove = this.db.prepare(`DELETE FROM vault WHERE scope = 'platform' AND label IN (?, ?, ?, ?) AND ${discarded} RETURNING id`)
			.bind(...labels, attempt.id, attempt.version + 1)
		const results = await this.db.batch<GitHubSetupAttemptRow>([fail, unlink, remove]).catch(() => null)
		const row = results?.[0]?.results[0]
		return results?.[0]?.results.length === 1 && row !== undefined ? decodeAttempt(row) : null
	}

	private expireManifestCallback(attempt: GitHubSetupAttempt, now: number): Promise<GitHubSetupAttempt | null> {
		return this.endManifestCallback(attempt, now, 'callback_expired')
	}

	private async endManifestCallback(
		attempt: GitHubSetupAttempt,
		now: number,
		code: 'callback_expired' | 'cancelled',
	): Promise<GitHubSetupAttempt | null> {
		if (attempt.manifestStateSecretRef === null) return null
		// Expiry ends only an attempt whose time is up; a cancellation ends it at any time.
		const due = code === 'callback_expired' ? 'AND expires_at <= ?' : ''
		const dueBinds = code === 'callback_expired' ? [now] : []
		const ref = attempt.manifestStateSecretRef
		const vaultId = ref.slice('vault:'.length)
		const label = githubManifestStateSecretLabel(attempt.id)
		const expire = this.db.prepare(`UPDATE github_source_setup_attempts SET
			status = 'failed', state_hash = NULL, last_error_code = ?, version = version + 1,
			updated_at = ?, terminal_at = ?
			WHERE id = ? AND version = ? AND status = 'active' AND phase = 'awaiting_manifest_callback'
				${due} AND manifest_state_secret_ref = ?
				AND EXISTS (SELECT 1 FROM vault WHERE id = ? AND scope = 'platform' AND label = ?)
			RETURNING id`).bind(code, now, now, attempt.id, attempt.version, ...dueBinds, ref, vaultId, label)
		const remove = this.db.prepare(`DELETE FROM vault WHERE id = ? AND scope = 'platform' AND label = ? AND EXISTS (
			SELECT 1 FROM github_source_setup_attempts WHERE id = ? AND version = ? AND status = 'failed'
				AND phase = 'awaiting_manifest_callback' AND manifest_state_secret_ref = ?
		) RETURNING id`).bind(vaultId, label, attempt.id, attempt.version + 1, ref)
		const clear = this.db.prepare(`UPDATE github_source_setup_attempts SET manifest_state_secret_ref = NULL
			WHERE id = ? AND version = ? AND status = 'failed' AND phase = 'awaiting_manifest_callback'
				AND manifest_state_secret_ref = ? AND NOT EXISTS (
					SELECT 1 FROM vault WHERE id = ? AND scope = 'platform' AND label = ?
				) RETURNING *`).bind(attempt.id, attempt.version + 1, ref, vaultId, label)
		try {
			const results = await this.db.batch<GitHubSetupAttemptRow>([expire, remove, clear])
			const expired = results[2]?.results[0]
			if (results[0]?.results.length !== 1 || results[1]?.results.length !== 1 || results[2]?.results.length !== 1 || expired === undefined) {
				return await this.endManifestCallbackWithoutResolvableSecret(attempt, now, code, vaultId, label)
			}
			return decodeAttempt(expired)
		} catch {
			return await this.endManifestCallbackWithoutResolvableSecret(attempt, now, code, vaultId, label)
		}
	}

	private async endManifestCallbackWithoutResolvableSecret(
		attempt: GitHubSetupAttempt,
		now: number,
		code: 'callback_expired' | 'cancelled',
		vaultId: string,
		label: string,
	): Promise<GitHubSetupAttempt | null> {
		const due = code === 'callback_expired' ? 'AND expires_at <= ?' : ''
		const dueBinds = code === 'callback_expired' ? [now] : []
		const row = await this.db.prepare(`UPDATE github_source_setup_attempts SET
			status = 'failed', state_hash = NULL, manifest_state_secret_ref = NULL,
			last_error_code = ?, version = version + 1, updated_at = ?, terminal_at = ?
			WHERE id = ? AND version = ? AND status = 'active' AND phase = 'awaiting_manifest_callback'
				${due} AND manifest_state_secret_ref = ? AND NOT EXISTS (
					SELECT 1 FROM vault WHERE id = ? AND scope = 'platform' AND label = ?
				) RETURNING *`)
			.bind(code, now, now, attempt.id, attempt.version, ...dueBinds, attempt.manifestStateSecretRef, vaultId, label)
			.first<GitHubSetupAttemptRow>()
		return row === null ? null : decodeAttempt(row)
	}
}

function expectedSecretLabel(id: string, kind: GitHubSetupSecretKind): string {
	return kind === 'app-credential' ? githubAppCredentialSecretLabel(id) : githubWebhookSecretLabel(id)
}

function errorForExpiredPhase(phase: GitHubSetupPhase): GitHubSetupErrorCode {
	if (phase === 'credential_stored') return 'credential_activation'
	if (phase === 'app_verified') return 'credential_persistence'
	if (phase === 'webhook_secret_stored' || phase === 'webhook_configured') return 'webhook_configuration'
	if (phase === 'installation_required') return 'installation_verification'
	return 'configuration_verification'
}
