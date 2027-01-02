import type { Scope } from '@fabrika/auth-core'
import { ID_SET, idSet, type SqlDatabase, type SqlStatement, uuidv7 } from '@fabrika/platform'

import { type AuditEventInput, auditEventStatement, AuditWriter, type SqlChange } from './audit'
import { batchOfOrdinaryActions } from './ordinary-actions'
import { queryStatement, type SqlQuery, unixNow } from './sql'

/** What a new credential carries: its secret's hash, its binding and its inline grants. */
export interface CreateCredentialInput {
	tokenHash: string
	label?: string | null
	principalId?: string | null
	/** The app the credential mints for. NULL = cross-app; illegal for an anonymous credential. */
	app?: string | null
	issuedBy: string
	expiresAt?: number | null
	grants: { action: string; scopeType?: string | null; scopeValue?: string | null }[]
}

/** A unified credential row (the `credentials` table). Only the secret's hash is stored. */
export interface CredentialRow {
	id: string
	token_hash: string
	label: string | null
	/** Bound principal (live perms), or NULL for an anonymous (frozen inline-grant) credential. */
	principal_id: string | null
	/**
	 * The app this credential may mint for. NULL = cross-app, which is legal ONLY for a
	 * principal-bound credential (its permissions are still resolved per app through `grants`) and is
	 * REFUSED for an anonymous one, whose frozen grants were delegation-checked against exactly one
	 * app at issue time. See `resolveCredential`.
	 */
	app: string | null
	issued_by: string | null
	expires_at: number | null
	revoked_at: number | null
	created_at: number
	/** The link mount of a share link; NULL on every other credential. */
	link_mount: string | null
	/** The dimension of the object the link is bound to, as the mount declared it at issue. */
	link_dimension: string | null
	/** JSON array of the link's containment chain (`{type, value}`, the object first). */
	link_chain: string | null
	/** A workload key's number in its workload's issuance order; NULL on every other credential and on a workload key issued before numbering. */
	workload_seq: number | null
	/** The number of the key a workload key was issued on top of (`keep`); NULL when the issuer named none or an unknown one. */
	workload_parent_seq: number | null
}

/** One inline grant on a credential (the `credential_grants` table). Matched by `permits`. */
export interface CredentialGrantRow {
	credential_id: string
	action: string
	scope_type: string | null
	scope_value: string | null
}

/** The key an approval request issued (`requested_api_keys`): the JWE only the agent that asked can open, never the plaintext. */
export interface RequestedApiKeyRow {
	approval_request_id: string
	principal_id: string
	/** The credential whose secret the JWE holds; null only on a row whose principal had none when migration 0056 ran. */
	credential_id: string | null
	/** `sha256:<hex>` of what was asked, so a repeat that asks for something else is told apart. */
	input_digest: string
	/** Null once Control reported it fetched, or once the key expired or the credential it holds was revoked, rotated or expired. */
	jwe: string | null
	expires_at: number
	created_at: number
}

/** The read behind `CredentialRepository.getActiveCredentialByHash`: the credential while it is valid at `now`. */
export function activeCredentialQuery(tokenHash: string, now: number): SqlQuery {
	return {
		sql: 'SELECT * FROM credentials WHERE token_hash = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)',
		binds: [tokenHash, now],
	}
}

export class CredentialRepository {
	constructor(
		protected readonly db: SqlDatabase,
		protected readonly writer: AuditWriter = new AuditWriter(db, 'sqlite'),
	) {}

	/**
	 * Insert a credential + its inline grant rows (if any) in one batch, with `audit` when given. Only the hash is
	 * stored. `principalId` null = an anonymous (frozen-grant) credential; non-null = principal-bound. Throws
	 * `RelationOnlyActionError`, writing nothing, when its application now holds a granted action through a relation only.
	 */
	async createCredential(input: CreateCredentialInput, audit?: (credentialId: string) => AuditEventInput): Promise<string> {
		const id = uuidv7()
		await batchOfOrdinaryActions(
			this.db,
			this.writer.dialect,
			{ app: input.app, permissions: input.grants.map((grant) => grant.action) },
			[...this.credentialStatements(id, input), ...(audit === undefined ? [] : [auditEventStatement(this.db, audit(id))])],
		)
		return id
	}

	/**
	 * The INSERTs of one credential with a caller-generated id and its inline grants, for a batch with its record. A
	 * credential not bound to its issuer (a service key, a standalone key) holds authority of its own, so an external
	 * issuer, whose authority is only its live external roles, writes none (ADR-0051): the guard's NOT NULL violation
	 * rolls the batch back, behind `issueKey`'s refusal. One with inline grants goes into a `commit` that names them.
	 */
	credentialStatements(id: string, input: CreateCredentialInput): SqlStatement[] {
		const independent = (input.principalId ?? null) !== input.issuedBy
		const statements: SqlStatement[] = [
			...(independent
				? [
					this.db
						.prepare(`INSERT INTO contract_apps (app, created_at) SELECT ?, NULL WHERE EXISTS (
							SELECT 1 FROM principals WHERE id = ? AND affiliation = 'external')`)
						.bind(`${input.issuedBy}#external-issuer`, input.issuedBy),
				]
				: []),
			this.db
				.prepare(`INSERT INTO credentials (id, token_hash, label, principal_id, app, issued_by, expires_at, created_at)
					VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
				.bind(
					id,
					input.tokenHash,
					input.label ?? null,
					input.principalId ?? null,
					input.app ?? null,
					input.issuedBy,
					input.expiresAt ?? null,
					unixNow(),
				),
		]
		for (const grant of input.grants) {
			statements.push(
				this.db
					.prepare('INSERT INTO credential_grants (credential_id, action, scope_type, scope_value) VALUES (?, ?, ?, ?)')
					.bind(id, grant.action, grant.scopeType ?? null, grant.scopeValue ?? null),
			)
		}
		return statements
	}

	/**
	 * Insert a share link and its grants only while the app's schema still declares exactly what `checked` says was
	 * authorized: the mount with its dimension, grants, issuing action and lifetime, the chain's containment, and for
	 * a job its actions and the mount it issues — all in one transaction. The first statement locks the mount row with
	 * the one row lock SQLite and Postgres share (D1 runs a batch serially anyway); every reconcile deletes and rewrites
	 * that row, so one already writing makes this wait and then compare against what it committed, and one that comes
	 * later waits for this key. Returns the id, or null when the declaration changed; `audit` is written exactly when
	 * the key is.
	 */
	async createLinkCredential(
		input: {
			tokenHash: string
			label: string
			app: string
			issuedBy: string
			expiresAt: number
			grants: { action: string; scopeType: string; scopeValue: string }[]
			link: { mount: string; chain: Scope[] }
			checked: CheckedLinkDeclaration
		},
		audit?: (credentialId: string) => AuditEventInput,
	): Promise<string | null> {
		const id = uuidv7()
		const dimension = input.link.chain[0]?.type ?? ''
		const declared = declaredLink(input.app, input.link, input.checked)
		const insert: SqlChange = {
			sql: `INSERT INTO credentials (id, token_hash, label, principal_id, app, issued_by, expires_at, created_at, link_mount, link_dimension, link_chain)
				SELECT ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?
				WHERE ${declared.sql}
				RETURNING id`,
			binds: [
				id,
				input.tokenHash,
				input.label,
				input.app,
				input.issuedBy,
				input.expiresAt,
				unixNow(),
				input.link.mount,
				dimension,
				JSON.stringify(input.link.chain),
				...declared.binds,
			],
		}
		const inserted = this.writer.changed([insert], audit?.(id))
		const statements: SqlStatement[] = [
			this.db
				.prepare('UPDATE app_link_mounts SET max_days = max_days WHERE app = ? AND mount = ? AND dimension = ?')
				.bind(input.app, input.link.mount, dimension),
			...inserted.statements,
		]
		for (const grant of input.grants) {
			statements.push(
				this.db
					.prepare(`INSERT INTO credential_grants (credential_id, action, scope_type, scope_value)
						SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM credentials WHERE id = ?)`)
					.bind(id, grant.action, grant.scopeType, grant.scopeValue, id),
			)
		}
		const results = await this.db.batch<{ id: string }>(statements)
		return inserted.rows(results, 1).length > 0 ? id : null
	}

	/**
	 * Look up a credential by the secret's hash, but ONLY while still valid (not revoked, not
	 * expired). An invalid/absent credential returns null. Single-statement so the validity check
	 * and the read can't race a concurrent revoke.
	 */
	async getActiveCredentialByHash(tokenHash: string): Promise<CredentialRow | null> {
		return queryStatement(this.db, activeCredentialQuery(tokenHash, unixNow())).first<CredentialRow>()
	}

	async getCredentialById(id: string): Promise<CredentialRow | null> {
		return this.db.prepare('SELECT * FROM credentials WHERE id = ?').bind(id).first<CredentialRow>()
	}

	async getCredentialGrants(credentialId: string): Promise<CredentialGrantRow[]> {
		const { results } = await this.db
			.prepare('SELECT * FROM credential_grants WHERE credential_id = ?')
			.bind(credentialId)
			.all<CredentialGrantRow>()
		return results
	}

	/** Credentials for a principal (admin list / bulk revoke on disable). */
	async listCredentialsForPrincipal(principalId: string): Promise<CredentialRow[]> {
		const { results } = await this.db
			.prepare('SELECT * FROM credentials WHERE principal_id = ? ORDER BY created_at DESC, id DESC')
			.bind(principalId)
			.all<CredentialRow>()
		return results
	}

	/**
	 * The live keys `issuerId` issued for someone else, share links aside: a key bound to another principal, or an
	 * anonymous one. Each holds no more than its issuer covers (`delegation.ts`).
	 */
	async listLiveIssuedForOthers(issuerId: string): Promise<CredentialRow[]> {
		const { results } = await this.db
			.prepare(`SELECT * FROM credentials
				WHERE issued_by = ? AND link_mount IS NULL AND (principal_id IS NULL OR principal_id <> issued_by)
				AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
				ORDER BY created_at DESC, id DESC`)
			.bind(issuerId, unixNow())
			.all<CredentialRow>()
		return results
	}

	/** The applications of the live share links `issuerId` issued. */
	async listLiveLinkApps(issuerId: string): Promise<string[]> {
		const { results } = await this.db
			.prepare(`SELECT DISTINCT app FROM credentials
				WHERE issued_by = ? AND link_mount IS NOT NULL AND app IS NOT NULL AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
				ORDER BY app`)
			.bind(issuerId, unixNow())
			.all<{ app: string }>()
		return results.map(({ app }) => app)
	}

	/**
	 * The live credential of each of a PAGE of principals, in one statement: an admin list needs each key's expiry, and
	 * one query per row would cost 1+N round trips (SEC-22). Newest first, like `listCredentialsForPrincipal`; rotation
	 * revokes every older key, so the first live row of a principal is its live credential.
	 */
	async listLiveCredentialsFor(principalIds: readonly string[]): Promise<CredentialRow[]> {
		if (principalIds.length === 0) {
			return []
		}
		const { results } = await this.db
			.prepare(`SELECT * FROM credentials WHERE principal_id IN (${ID_SET}) AND revoked_at IS NULL ORDER BY created_at DESC, id DESC`)
			.bind(idSet(principalIds))
			.all<CredentialRow>()
		return results
	}

	/**
	 * Anonymous credentials — the share links (no bound principal). The admin share-links list.
	 *
	 * One page at a time, keyset-ordered by the UUIDv7 id like every other admin list, and REVOKED
	 * rows are excluded unless asked for: the console's default view is "links that still work", and
	 * an installation that has been revoking links for a year should not have to scroll through them.
	 * `app` filters to one app's links — with the credential now bound to an app there is finally
	 * something to filter on (SEC-2).
	 */
	async listAnonymousCredentials(filter: { app?: string; includeRevoked?: boolean; before?: string; limit: number }): Promise<CredentialRow[]> {
		const where: string[] = ['principal_id IS NULL']
		const binds: (string | number)[] = []
		if (filter.app !== undefined) {
			where.push('app = ?')
			binds.push(filter.app)
		}
		if (filter.includeRevoked !== true) {
			where.push('revoked_at IS NULL')
		}
		if (filter.before !== undefined) {
			where.push('id < ?')
			binds.push(filter.before)
		}
		binds.push(filter.limit)
		const { results } = await this.db
			.prepare(`SELECT * FROM credentials WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`)
			.bind(...binds)
			.all<CredentialRow>()
		return results
	}

	/**
	 * Inline grants for a PAGE of credentials, in one statement. The admin lists used to issue one
	 * query per row, so a page cost 1+N round trips against an unbounded N (SEC-22); the page is
	 * bounded, so the `IN` list is too.
	 */
	async getCredentialGrantsFor(credentialIds: readonly string[]): Promise<CredentialGrantRow[]> {
		if (credentialIds.length === 0) {
			return []
		}
		const { results } = await this.db
			.prepare(`SELECT * FROM credential_grants WHERE credential_id IN (${ID_SET})`)
			.bind(idSet(credentialIds))
			.all<CredentialGrantRow>()
		return results
	}

	/**
	 * The INSERT recording the key an approval request issued, for the batch that issues it: its primary key makes a second
	 * issuance under the same request id fail the whole batch.
	 */
	requestedKeyStatement(row: Omit<RequestedApiKeyRow, 'created_at' | 'jwe' | 'credential_id'> & { jwe: string; credential_id: string }): SqlStatement {
		return this.db
			.prepare(`INSERT INTO requested_api_keys (approval_request_id, principal_id, credential_id, input_digest, jwe, expires_at, created_at)
				VALUES (?, ?, ?, ?, ?, ?, ?)`)
			.bind(row.approval_request_id, row.principal_id, row.credential_id, row.input_digest, row.jwe, row.expires_at, unixNow())
	}

	/** The key an approval request issued, or null when it issued none. */
	async getRequestedKey(approvalRequestId: string): Promise<RequestedApiKeyRow | null> {
		return this.db.prepare('SELECT * FROM requested_api_keys WHERE approval_request_id = ?').bind(approvalRequestId).first<RequestedApiKeyRow>()
	}

	/** Drop IAM's copy of the key an approval request issued, once its requester fetched it from Control. */
	async clearRequestedKey(approvalRequestId: string): Promise<boolean> {
		const cleared = await this.db
			.prepare('UPDATE requested_api_keys SET jwe = NULL WHERE approval_request_id = ? AND jwe IS NOT NULL RETURNING approval_request_id')
			.bind(approvalRequestId)
			.all<{ approval_request_id: string }>()
		return cleared.results.length > 0
	}

	/**
	 * Drop IAM's copy of every requested key whose secret no longer authenticates: the key expired, or the credential the
	 * JWE holds is revoked (a revocation or a rotation), expired or gone.
	 */
	async clearDeadRequestedKeys(now: number): Promise<number> {
		const cleared = await this.db
			.prepare(`UPDATE requested_api_keys SET jwe = NULL
				WHERE jwe IS NOT NULL AND (expires_at <= ? OR NOT EXISTS (
					SELECT 1 FROM credentials
					WHERE credentials.id = requested_api_keys.credential_id
						AND credentials.revoked_at IS NULL AND (credentials.expires_at IS NULL OR credentials.expires_at > ?)
				))
				RETURNING approval_request_id`)
			.bind(now, now)
			.all<{ approval_request_id: string }>()
		return cleared.results.length
	}

	/** Revoke a credential by id (idempotent — already-revoked → false). `audit` is written exactly when this call revoked it. */
	async revokeCredential(id: string, audit?: AuditEventInput): Promise<boolean> {
		const revoke: SqlChange = { sql: 'UPDATE credentials SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL RETURNING id', binds: [unixNow(), id] }
		return (await this.writer.run([revoke], audit)).length > 0
	}

	/** Revoke every active credential bound to a principal (key revoke / rotate). Returns the count. */
	async revokeCredentialsForPrincipal(principalId: string): Promise<number> {
		return (await this.writer.run([this.revokeCredentialsForPrincipalChange(principalId)], undefined)).length
	}

	/** `revokeCredentialsForPrincipalChange` as a statement, for a batch whose record does not depend on it. */
	revokeCredentialsForPrincipalStatement(principalId: string): SqlStatement {
		const change = this.revokeCredentialsForPrincipalChange(principalId)
		return this.db.prepare(change.sql).bind(...change.binds)
	}

	/** Revoke every active credential of a principal except `keep`, as a change an audited revocation groups with others. */
	revokeCredentialsForPrincipalChange(principalId: string, keep: readonly string[] = []): SqlChange {
		const kept = keep.map(() => ' AND id <> ?').join('')
		return {
			sql: `UPDATE credentials SET revoked_at = ? WHERE principal_id = ? AND revoked_at IS NULL${kept} RETURNING id`,
			binds: [unixNow(), principalId, ...keep],
		}
	}
}

/** What `issueLink` authorized against: the mount as it read it and, for a job, the job's declaration. */
export interface CheckedLinkDeclaration {
	readonly grants: readonly string[]
	readonly issuedBy: string
	readonly maxDays: number
	readonly job?: { readonly name: string; readonly actions: readonly string[] }
}

/**
 * The condition that the schema still declares `checked`: stored lists compare as the JSON the reconcile writes, and
 * each value of the chain names the dimension the schema contains the previous one in, the last one none.
 */
function declaredLink(app: string, link: { mount: string; chain: Scope[] }, checked: CheckedLinkDeclaration): { sql: string; binds: unknown[] } {
	const terms = [
		'EXISTS (SELECT 1 FROM app_link_mounts WHERE app = ? AND mount = ? AND dimension = ? AND grants = ? AND issued_by = ? AND max_days = ?)',
	]
	const binds: unknown[] = [app, link.mount, link.chain[0]?.type ?? '', JSON.stringify(checked.grants), checked.issuedBy, checked.maxDays]
	for (const [index, scope] of link.chain.entries()) {
		const parent = link.chain[index + 1]
		if (parent === undefined) {
			terms.push('EXISTS (SELECT 1 FROM app_scopes WHERE app = ? AND scope_type = ? AND parent_scope IS NULL)')
			binds.push(app, scope.type)
		} else {
			terms.push('EXISTS (SELECT 1 FROM app_scopes WHERE app = ? AND scope_type = ? AND parent_scope = ?)')
			binds.push(app, scope.type, parent.type)
		}
	}
	if (checked.job !== undefined) {
		terms.push(`EXISTS (SELECT 1 FROM app_workloads WHERE app = ? AND kind = 'job' AND name = ? AND actions = ? AND issues = ?)`)
		binds.push(app, checked.job.name, JSON.stringify(checked.job.actions), link.mount)
	}
	return { sql: terms.join(' AND '), binds }
}
