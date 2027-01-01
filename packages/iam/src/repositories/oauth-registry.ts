import type { OAuthClientProvider, OAuthIdentityRole } from '@fabrika/iam-contract'
import type { SqlDatabase, SqlStatement } from '@fabrika/platform'
import type { AppPresentationRow, AppSchemaRepository, RoleRow } from './app-schema'
import { type AuditEventInput, AuditWriter, type SqlChange } from './audit'
import { unixNow } from './sql'

/** An external application (ADR-0089): an app id with no deploy target and its identity resource. */
export interface ExternalAppRow {
	app: string
	resource: string
	created_at: number
	updated_at: number
}

/** A registered OAuth client. `redirect_uris` is a JSON array; `external_app` is null for an MCP authoring client. */
export interface OAuthClientRow {
	client_id: string
	label: OAuthClientProvider
	redirect_uris: string
	metadata_url: string | null
	external_app: string | null
	created_at: number
	updated_at: number
}

/** A client as a write stores it; the caller has checked it. */
export interface OAuthClientWrite {
	clientId: string
	redirectUris: readonly string[]
	metadataUrl: string | null
}

/** An external application as `externalApps.put` replaces it: the record, its name, its roles and its clients. */
export interface ExternalAppWrite {
	app: string
	displayName: string | null
	resource: string
	/** Empty: no roles, and no vocabulary. */
	roles: readonly OAuthIdentityRole[]
	clients: readonly OAuthClientWrite[]
}

/** The records of a change: the change's own, and the one of each client whose grants it revokes. */
export interface RegistryEvents {
	change: AuditEventInput
	/** The record of one bulk revocation of the application's grants, written only when it revoked any. */
	revocation: (reason: ExternalAppRevocation) => AuditEventInput
}

/** Why a change of an external application revokes grants: a client it no longer lists, a new resource, or its removal. */
export type ExternalAppRevocation = 'client_removed' | 'resource_changed' | 'application_removed'

/** Another external application holds the resource: a concurrent write took it after the caller's check. */
export class ExternalAppResourceTaken extends Error {
	constructor(readonly app: string) {
		super(`the resource is the external application ${app}'s`)
		this.name = 'ExternalAppResourceTaken'
	}
}

/** A registered client, with its external application's resource and roles when it is bound to one. */
export interface RegistryClientLookup {
	client: OAuthClientRow
	resource: string | null
	roles: RoleRow[]
}

/** An external application with everything its registration says. */
export interface ExternalAppDetails {
	row: ExternalAppRow
	roles: RoleRow[]
	presentation: AppPresentationRow | null
	clients: OAuthClientRow[]
}

/** A row of the batch behind `listExternalAppDetails`, tagged with the statement it came from. */
type ExternalAppPart =
	| (ExternalAppRow & { part: 'app' })
	| (RoleRow & { part: 'role' })
	| (AppPresentationRow & { part: 'presentation' })
	| (OAuthClientRow & { part: 'client' })

/** An MCP authoring client as a write stores it. */
export type AuthoringClientWrite = OAuthClientWrite & { label: OAuthClientProvider }

/**
 * The OAuth client registry and the external applications it binds clients to (ADR-0089). Every change writes its record
 * in its own transaction, and an external application's vocabulary in the same one, through the schema reconcile.
 */
export class OAuthRegistryRepository {
	constructor(
		private readonly db: SqlDatabase,
		private readonly writer: AuditWriter,
		private readonly appSchema: AppSchemaRepository,
	) {}

	/** The registry's answer for one client id, with its application's resource and roles when it is bound to one. */
	async lookupClient(clientId: string): Promise<RegistryClientLookup | null> {
		const row = await this.db
			.prepare(`SELECT c.client_id, c.label, c.redirect_uris, c.metadata_url, c.external_app, c.created_at, c.updated_at, e.resource
				FROM oauth_clients c
				LEFT JOIN external_apps e ON e.app = c.external_app
				WHERE c.client_id = ?`)
			.bind(clientId)
			.first<OAuthClientRow & { resource: string | null }>()
		if (row === null) return null
		const { resource, ...client } = row
		const roles = client.external_app === null ? [] : await this.appSchema.listRolesByOrigin(client.external_app, 'app')
		return { client, resource, roles }
	}

	async client(clientId: string): Promise<OAuthClientRow | null> {
		return this.db.prepare('SELECT * FROM oauth_clients WHERE client_id = ?').bind(clientId).first<OAuthClientRow>()
	}

	async listClients(): Promise<OAuthClientRow[]> {
		return (await this.db.prepare('SELECT * FROM oauth_clients ORDER BY client_id').all<OAuthClientRow>()).results
	}

	async externalApp(app: string): Promise<ExternalAppRow | null> {
		return this.db.prepare('SELECT * FROM external_apps WHERE app = ?').bind(app).first<ExternalAppRow>()
	}

	async externalAppWithResource(resource: string): Promise<ExternalAppRow | null> {
		return this.db.prepare('SELECT * FROM external_apps WHERE resource = ?').bind(resource).first<ExternalAppRow>()
	}

	/** The external application `app`, or every one (null), each with its roles, name and clients: one batch. */
	async listExternalAppDetails(app: string | null): Promise<ExternalAppDetails[]> {
		const named = app === null ? '' : ' WHERE app = ?'
		const ofApps = `IN (SELECT app FROM external_apps${named})`
		const statement = (sql: string): SqlStatement => this.db.prepare(sql).bind(...(app === null ? [] : [app]))
		const results = await this.db.batch<ExternalAppPart>([
			statement(`SELECT 'app' AS part, e.* FROM external_apps e${named} ORDER BY e.app`),
			statement(`SELECT 'role' AS part, r.* FROM roles r WHERE r.app ${ofApps} AND r.origin = 'app' ORDER BY r.role_key`),
			statement(`SELECT 'presentation' AS part, p.* FROM app_presentation p WHERE p.app ${ofApps}`),
			statement(`SELECT 'client' AS part, c.* FROM oauth_clients c WHERE c.external_app ${ofApps} ORDER BY c.client_id`),
		])
		const parts = results.flatMap((result) => result.results)
		return parts.filter((part) => part.part === 'app').map((row) => ({
			row,
			roles: parts.filter((part) => part.part === 'role').filter((role) => role.app === row.app),
			presentation: parts.filter((part) => part.part === 'presentation').find((presentation) => presentation.app === row.app) ?? null,
			clients: parts.filter((part) => part.part === 'client').filter((client) => client.external_app === row.app),
		}))
	}

	/**
	 * What IAM holds under `app` beyond what an external application's reconcile writes (roles granting no action), named
	 * by kind; empty when the id may be adopted as an external application, with every grant of its roles.
	 */
	async foreignVocabulary(app: string): Promise<string[]> {
		// One row with a column per kind: D1 refuses a compound SELECT of more than five terms.
		const columns = FOREIGN_VOCABULARY.map(({ rows }, index) => `CASE WHEN EXISTS (${rows}) THEN 1 ELSE 0 END AS k${index}`)
		const row = await this.db
			.prepare(`SELECT ${columns.join(', ')}`)
			.bind(...FOREIGN_VOCABULARY.map(() => app))
			.first<Record<string, unknown>>()
		return FOREIGN_VOCABULARY.filter((_, index) => Number(row?.[`k${index}`]) === 1).map(({ kind }) => kind).sort()
	}

	/**
	 * Replace an external application: its record, its vocabulary (its roles, each granting no action, or none) and name,
	 * and its clients, with the record of the change, in one transaction. A client it no longer lists is removed and its
	 * grants revoked, and so are the grants for an earlier resource. A client id another writer owns rolls the whole change
	 * back; a resource another application took meanwhile is `ExternalAppResourceTaken`.
	 */
	async putExternalApp(write: ExternalAppWrite, events: RegistryEvents): Promise<void> {
		try {
			await this.db.batch(this.externalAppStatements(write, events))
		} catch (error) {
			// The UNIQUE (resource) violation of a concurrent write; anything else is not this method's to name.
			const holder = await this.externalAppWithResource(write.resource)
			if (holder !== null && holder.app !== write.app) throw new ExternalAppResourceTaken(holder.app)
			throw error
		}
	}

	/**
	 * Remove an external application: its clients (their grants revoked), its vocabulary and name, and its record, in one
	 * transaction. False, writing nothing, when there is no such application, a concurrent delete's win included.
	 */
	async deleteExternalApp(app: string, events: RegistryEvents): Promise<boolean> {
		const statements = [
			// Hold the record (a row lock on Postgres), then fail the batch when it is gone, so nothing below runs without it.
			this.db.prepare('UPDATE external_apps SET updated_at = updated_at WHERE app = ?').bind(app),
			this.db
				.prepare(`INSERT INTO external_apps (app, resource, created_at, updated_at) SELECT ?, NULL, 0, 0
					WHERE NOT EXISTS (SELECT 1 FROM external_apps WHERE app = ?)`)
				.bind(`${app}#removed-meanwhile`, app),
			...this.appSchema.reconcileStatements({ app, scopes: [], actions: [], roles: [], presentation: { locale: null, displayName: null } }),
			...this.revocationStatements(
				'(app = ? OR client_id IN (SELECT client_id FROM oauth_clients WHERE external_app = ?))',
				[app, app],
				events.revocation('application_removed'),
			),
			this.db.prepare('DELETE FROM oauth_clients WHERE external_app = ?').bind(app),
			...this.writer.changed([{ sql: 'DELETE FROM external_apps WHERE app = ? RETURNING app', binds: [app] }], events.change).statements,
		]
		try {
			await this.db.batch(statements)
			return true
		} catch (error) {
			if ((await this.externalApp(app)) === null) return false
			throw error
		}
	}

	/** Write an MCP authoring client; null, writing nothing, when the id is a client of an external application. */
	async putAuthoringClient(client: AuthoringClientWrite, audit: AuditEventInput): Promise<OAuthClientRow | null> {
		const [row] = await this.writer.run<OAuthClientRow>([this.authoringClientChange(client)], audit)
		return row ?? null
	}

	/** Remove an MCP authoring client and revoke its grants; false, writing nothing, when it is no authoring client. */
	async deleteAuthoringClient(clientId: string, events: { change: AuditEventInput; revocation: AuditEventInput }): Promise<boolean> {
		const authoring = 'EXISTS (SELECT 1 FROM oauth_clients WHERE client_id = ? AND external_app IS NULL)'
		const revoke = this.writer.changed([{
			sql: `UPDATE oauth_grants SET revoked_at = ? WHERE client_id = ? AND revoked_at IS NULL AND ${authoring} RETURNING id`,
			binds: [unixNow(), clientId, clientId],
		}], events.revocation)
		const remove = this.writer.changed([{
			sql: 'DELETE FROM oauth_clients WHERE client_id = ? AND external_app IS NULL RETURNING client_id',
			binds: [clientId],
		}], events.change)
		const results = await this.db.batch([...revoke.statements, ...remove.statements])
		return remove.rows(results, revoke.statements.length).length > 0
	}

	private externalAppStatements(write: ExternalAppWrite, events: RegistryEvents): SqlStatement[] {
		const now = unixNow()
		const { app } = write
		const record = this.writer.changed([{
			sql: `INSERT INTO external_apps (app, resource, created_at, updated_at) VALUES (?, ?, ?, ?)
				ON CONFLICT (app) DO UPDATE SET resource = excluded.resource, updated_at = excluded.updated_at RETURNING app`,
			binds: [app, write.resource, now, now],
		}], events.change)
		const kept = write.clients.map((client) => client.clientId)
		const statements: SqlStatement[] = [
			...this.appSchema.reconcileStatements({
				app,
				scopes: [],
				actions: [],
				roles: write.roles.map((role) => ({ roleKey: role.key, name: role.name, permissions: [] })),
				presentation: { locale: null, displayName: write.displayName },
			}),
			...record.statements,
			// Decided in the batch, from the rows it replaces, so a concurrent put cannot leave a removed client's grants live.
			...this.revocationStatements(
				`client_id IN (SELECT client_id FROM oauth_clients WHERE external_app = ?${
					kept.length === 0 ? '' : ` AND client_id NOT IN (${placeholders(kept)})`
				})`,
				[app, ...kept],
				events.revocation('client_removed'),
			),
			// A grant names its resource: one for an earlier resource must not come back if the resource does.
			...this.revocationStatements('app = ? AND resource <> ?', [app, write.resource], events.revocation('resource_changed')),
			kept.length === 0
				? this.db.prepare('DELETE FROM oauth_clients WHERE external_app = ?').bind(app)
				: this.db.prepare(`DELETE FROM oauth_clients WHERE external_app = ? AND client_id NOT IN (${placeholders(kept)})`)
					.bind(app, ...kept),
		]
		for (const client of write.clients) {
			statements.push(
				this.db
					.prepare(`INSERT INTO oauth_clients (client_id, label, redirect_uris, metadata_url, external_app, created_at, updated_at)
						VALUES (?, 'external', ?, ?, ?, ?, ?)
						ON CONFLICT (client_id) DO UPDATE SET redirect_uris = excluded.redirect_uris, metadata_url = excluded.metadata_url,
							updated_at = excluded.updated_at
						WHERE oauth_clients.external_app = excluded.external_app`)
					.bind(client.clientId, JSON.stringify(client.redirectUris), client.metadataUrl, app, now, now),
			)
		}
		if (kept.length > 0) {
			// The caller refuses a client id another writer owns first; this NOT NULL violation rolls the change back if one
			// was written in between, so no client is left with the other writer.
			statements.push(
				this.db
					.prepare(`INSERT INTO external_apps (app, resource, created_at, updated_at) SELECT ?, NULL, 0, 0 WHERE EXISTS (
						SELECT 1 FROM oauth_clients WHERE client_id IN (${placeholders(kept)})
							AND (external_app IS NULL OR external_app <> ?))`)
					.bind(`${app}#client-owned-elsewhere`, ...kept, app),
			)
		}
		return statements
	}

	/** Revoke every live grant `condition` selects, recorded once when any was revoked. */
	private revocationStatements(condition: string, binds: readonly unknown[], audit: AuditEventInput): SqlStatement[] {
		const revoke: SqlChange = {
			sql: `UPDATE oauth_grants SET revoked_at = ? WHERE revoked_at IS NULL AND ${condition} RETURNING id`,
			binds: [unixNow(), ...binds],
		}
		return this.writer.changed([revoke], audit).statements
	}

	private authoringClientChange(client: AuthoringClientWrite): SqlChange {
		const now = unixNow()
		return {
			sql: `INSERT INTO oauth_clients (client_id, label, redirect_uris, metadata_url, external_app, created_at, updated_at)
				VALUES (?, ?, ?, ?, NULL, ?, ?)
				ON CONFLICT (client_id) DO UPDATE SET label = excluded.label, redirect_uris = excluded.redirect_uris,
					metadata_url = excluded.metadata_url, updated_at = excluded.updated_at
				WHERE oauth_clients.external_app IS NULL
				RETURNING *`,
			binds: [client.clientId, client.label, JSON.stringify(client.redirectUris), client.metadataUrl, now, now],
		}
	}
}

/** What IAM may hold under an app id beyond an external application's roles: each kind, and the rows that show it. */
const FOREIGN_VOCABULARY: readonly { kind: string; rows: string }[] = [
	{ kind: 'actions', rows: 'SELECT 1 FROM app_actions WHERE app = ?' },
	{ kind: 'scopes', rows: 'SELECT 1 FROM app_scopes WHERE app = ?' },
	{
		kind: 'roles granting actions',
		rows: `SELECT 1 FROM roles WHERE app = ?
			AND (permissions <> '[]' OR member_scope IS NOT NULL OR assignable_by IS NOT NULL OR external <> 0 OR via IS NOT NULL)`,
	},
	{ kind: 'a contract', rows: 'SELECT 1 FROM contract_apps WHERE app = ?' },
	{ kind: 'link mounts', rows: 'SELECT 1 FROM app_link_mounts WHERE app = ?' },
	{ kind: 'delegated endpoints', rows: 'SELECT 1 FROM app_delegated_endpoints WHERE app = ?' },
	{ kind: 'workloads', rows: 'SELECT 1 FROM app_workloads WHERE app = ?' },
	{ kind: 'people', rows: 'SELECT 1 FROM app_members WHERE app = ?' },
	{ kind: 'a terminal page', rows: 'SELECT 1 FROM app_terminals WHERE app = ?' },
	{ kind: 'e-mail templates', rows: 'SELECT 1 FROM app_mail_templates WHERE app = ?' },
	{ kind: 'return origins', rows: 'SELECT 1 FROM app_return_origins WHERE app = ?' },
	{ kind: 'agent callers', rows: 'SELECT 1 FROM app_agents WHERE app = ?' },
]

function placeholders(values: readonly unknown[]): string {
	return values.map(() => '?').join(', ')
}
