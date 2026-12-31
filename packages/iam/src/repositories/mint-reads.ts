import { IAM_APP_ID } from '@fabrika/iam-contract'
import type { SqlDatabase } from '@fabrika/platform'
import {
	type AppSchemaRepository,
	type ContractAdminActionRow,
	contractAdminActionsOf,
	contractAdminActionsQuery,
	type LinkMountRow,
	relationActionsOf,
	type RoleRow,
	terminalIdentifyPathOf,
} from './app-schema'
import type { SqlDialect } from './audit'
import { activeCredentialQuery, type CredentialGrantRow, type CredentialRepository, type CredentialRow } from './credentials'
import { activeGrantsQuery, type GrantRepository, type GrantRow } from './grants'
import type { PrincipalRepository, PrincipalRow } from './principals'
import { activeSessionQuery, type SessionRow, type SignedInSessionRow } from './sessions'
import { boundKey, queryStatement, type SqlQuery, unixNow } from './sql'
import { type TerminalAsserter, type TerminalAsserterRow, type TerminalRepository, type TerminalRow, toAsserter } from './terminals'
import { type AppWorkloadRow, declarationOf, type WorkloadDeclaration, type WorkloadPrincipalRow, type WorkloadRepository } from './workloads'

/**
 * The reads a mint's decision rests on: a principal's authority at one application (`resolveAuthorityAt`), the
 * delegation checks of a credential's issuer, a credential's own grants and a terminal's. `IamRepositories` is one; a
 * mint's prefetched reads (`prefetchedRepositories`) are another.
 */
export interface AuthorityRepositories {
	readonly principals: Pick<PrincipalRepository, 'getPrincipalById'>
	readonly grants: Pick<GrantRepository, 'getActiveGrantsForApp'>
	readonly appSchema: Pick<
		AppSchemaRepository,
		'listRoles' | 'isContractApp' | 'listContractAdminActions' | 'listRelationActions' | 'getLinkMount' | 'getTerminalIdentifyPath'
	>
	readonly workloads: Pick<WorkloadRepository, 'getByPrincipal' | 'declaration'>
	readonly credentials: Pick<CredentialRepository, 'getCredentialGrants'>
	readonly terminals: Pick<TerminalRepository, 'getById' | 'getAsserter'>
}

/**
 * What one batch read for a mint, each under the key it answers for. A read keyed on a row of the same batch (a
 * credential's principal or issuer, a session's principal or terminal) is filed under that row's value: those columns
 * never change once written, and the token hash names one row.
 */
export class MintSnapshot {
	readonly principals = new Map<string, PrincipalRow | null>()
	readonly workloads = new Map<string, WorkloadPrincipalRow | null>()
	readonly declarations = new Map<string, WorkloadDeclaration | null>()
	readonly grants = new Map<string, GrantRow[]>()
	readonly roles = new Map<string, RoleRow[]>()
	readonly contractApps = new Map<string, boolean>()
	readonly contractAdminActions = new Map<string, string[]>()
	readonly relationActions = new Map<string, string[]>()
	readonly credentialGrants = new Map<string, CredentialGrantRow[]>()
	readonly linkMounts = new Map<string, LinkMountRow | null>()
	readonly terminals = new Map<string, TerminalRow | null>()
	readonly asserters = new Map<string, TerminalAsserter | null>()
	readonly identifyPaths = new Map<string, string | null>()
}

/** A `px_` key's batch: the credential while it is valid, and what its mint may read. */
export interface KeyMintReads {
	credential: CredentialRow | null
	snapshot: MintSnapshot
}

/** A session cookie's batch: the session while it is valid, and what its mint may read. */
export interface SessionMintReads {
	session: SignedInSessionRow | null
	/** The session's row VALID OR NOT, for the refusal's `auth_log` row alone: nothing may authorize from it. */
	stored: SessionRow | null
	snapshot: MintSnapshot
}

/** Whether cross-app grants count at an application (`reachesCrossAppAuthority`). */
export type CrossAppAt = (app: string) => boolean

/** Each read of a mint's batch, by the tag its statement selects as `mint_read`, and the row it reads. */
interface MintRowTypes {
	credential: CredentialRow
	credential_grant: CredentialGrantRow
	link_mount: LinkMountRow
	principal: PrincipalRow
	principal_grant: GrantRow
	principal_workload: WorkloadPrincipalRow
	principal_declaration: AppWorkloadRow
	issuer: PrincipalRow
	issuer_grant: GrantRow
	issuer_iam_grant: GrantRow
	issuer_workload: WorkloadPrincipalRow
	issuer_job: AppWorkloadRow
	session: SignedInSessionRow
	stored_session: SessionRow
	terminal: TerminalRow
	asserter: TerminalAsserterRow
	identify: { identify: string }
	terminal_principal: PrincipalRow
	terminal_grant: GrantRow
	role: RoleRow
	contract: { app: string }
	admin_action: ContractAdminActionRow
	iam_role: RoleRow
	iam_contract: { app: string }
}

type MintTag = keyof MintRowTypes

/** A row of a mint's batch; its tag says which read it belongs to, so the batch's statements may each read another table. */
type MintRow = { [K in MintTag]: MintRowTypes[K] & { readonly mint_read: K } }[MintTag]

/**
 * Every read a mint, or the admission of an administrator's token, may need, in ONE batch: on D1 one round trip, where
 * reads one after another cost one each. A read that depends on another's row is keyed on the mint's input through a
 * subquery, so the batch carries it whether the decision looks at it or not; each is a key or an application lookup. D1
 * runs a batch as one transaction, so every row comes from one state of the database.
 *
 * On Postgres the port sends a batch's statements one by one, so a batch saves nothing there and its speculative reads
 * only add statements: it reads the credential or session alone and answers an empty snapshot, so the decision reads
 * what it needs as it goes.
 */
export class MintReadRepository {
	constructor(
		protected readonly db: SqlDatabase,
		protected readonly dialect: SqlDialect = 'sqlite',
	) {}

	/**
	 * A key's mint (`mintFromKey`): the credential, its grants and link mount; its principal, the principal's grants at
	 * `app`, workload and workload declaration; its issuer, the issuer's grants at `app` and at IAM, workload and job
	 * declaration at `app`; and the roles and contract mark of `app` and IAM, with `app`'s contract admin actions.
	 */
	async forKey(tokenHash: string, app: string, crossAppAt: CrossAppAt): Promise<KeyMintReads> {
		const now = unixNow()
		if (this.dialect === 'postgres') {
			return { credential: await queryStatement(this.db, activeCredentialQuery(tokenHash, now)).first<CredentialRow>(), snapshot: new MintSnapshot() }
		}
		const column = (name: string): SqlQuery => ({ sql: `SELECT ${name} FROM credentials WHERE token_hash = ?`, binds: [tokenHash] })
		const principal = column('principal_id')
		const issuer = column('issued_by')
		const rows = await this.read({ sql: 'SELECT 1 FROM credentials WHERE token_hash = ?', binds: [tokenHash] }, [
			tagged('credential', activeCredentialQuery(tokenHash, now)),
			tagged('credential_grant', { sql: `SELECT * FROM credential_grants WHERE credential_id = (${column('id').sql})`, binds: [tokenHash] }),
			tagged('link_mount', { sql: `SELECT * FROM app_link_mounts WHERE app = ? AND mount = (${column('link_mount').sql})`, binds: [app, tokenHash] }),
			tagged('principal', principalQuery(principal)),
			tagged('principal_grant', activeGrantsQuery(principal, app, crossAppAt(app), now)),
			tagged('principal_workload', workloadQuery('*', principal)),
			tagged('principal_declaration', declarationQuery(boundKey(app), workloadQuery('kind', principal), workloadQuery('name', principal))),
			tagged('issuer', principalQuery(issuer)),
			tagged('issuer_grant', activeGrantsQuery(issuer, app, crossAppAt(app), now)),
			tagged('issuer_iam_grant', activeGrantsQuery(issuer, IAM_APP_ID, crossAppAt(IAM_APP_ID), now)),
			tagged('issuer_workload', workloadQuery('*', issuer)),
			tagged('issuer_job', declarationQuery(boundKey(app), boundKey('job'), workloadQuery('name', issuer))),
			...appQueries(app),
			tagged('iam_role', rolesQuery(IAM_APP_ID)),
			tagged('iam_contract', contractQuery(IAM_APP_ID)),
		])

		const snapshot = new MintSnapshot()
		const credential = rows.find((row) => row.mint_read === 'credential') ?? null
		if (credential === null) {
			return { credential: null, snapshot }
		}
		snapshot.credentialGrants.set(credential.id, rows.filter((row) => row.mint_read === 'credential_grant'))
		if (credential.link_mount !== null) {
			snapshot.linkMounts.set(mountKey(app, credential.link_mount), rows.find((row) => row.mint_read === 'link_mount') ?? null)
		}
		if (credential.principal_id !== null) {
			const principalId = credential.principal_id
			const workload = rows.find((row) => row.mint_read === 'principal_workload') ?? null
			snapshot.principals.set(principalId, rows.find((row) => row.mint_read === 'principal') ?? null)
			snapshot.grants.set(grantsKey(principalId, app, crossAppAt(app)), rows.filter((row) => row.mint_read === 'principal_grant'))
			snapshot.workloads.set(principalId, workload)
			if (workload !== null) {
				const declaration = rows.find((row) => row.mint_read === 'principal_declaration') ?? null
				snapshot.declarations.set(declarationKey(app, workload.kind, workload.name), declarationOf(declaration))
			}
		}
		if (credential.issued_by !== null) {
			const issuerId = credential.issued_by
			const workload = rows.find((row) => row.mint_read === 'issuer_workload') ?? null
			snapshot.principals.set(issuerId, rows.find((row) => row.mint_read === 'issuer') ?? null)
			snapshot.grants.set(grantsKey(issuerId, app, crossAppAt(app)), rows.filter((row) => row.mint_read === 'issuer_grant'))
			snapshot.grants.set(grantsKey(issuerId, IAM_APP_ID, crossAppAt(IAM_APP_ID)), rows.filter((row) => row.mint_read === 'issuer_iam_grant'))
			snapshot.workloads.set(issuerId, workload)
			if (workload !== null) {
				const job = rows.find((row) => row.mint_read === 'issuer_job') ?? null
				snapshot.declarations.set(declarationKey(app, 'job', workload.name), declarationOf(job))
			}
		}
		fileApp(snapshot, app, rows)
		snapshot.roles.set(IAM_APP_ID, rows.filter((row) => row.mint_read === 'iam_role'))
		snapshot.contractApps.set(IAM_APP_ID, rows.some((row) => row.mint_read === 'iam_contract'))
		return { credential, snapshot }
	}

	/**
	 * A session's mint (`mintToken`): the session, valid and as stored; its principal and the principal's grants at
	 * `app`; its terminal, the terminal's asserter entry for `app`, the terminal principal and its grants at `app`; and
	 * `app`'s identification page, roles, contract mark and contract admin actions.
	 */
	async forSession(tokenHash: string, app: string, crossAppAt: CrossAppAt): Promise<SessionMintReads> {
		const now = unixNow()
		if (this.dialect === 'postgres') {
			const session = await queryStatement(this.db, activeSessionQuery(tokenHash, now)).first<SignedInSessionRow>()
			const stored = session === null ? await this.db.prepare('SELECT * FROM sessions WHERE token_hash = ?').bind(tokenHash).first<SessionRow>() : null
			return { session, stored, snapshot: new MintSnapshot() }
		}
		const column = (name: string): SqlQuery => ({ sql: `SELECT ${name} FROM sessions WHERE token_hash = ?`, binds: [tokenHash] })
		const principal = column('principal_id')
		const terminal = column('terminal_id')
		const rows = await this.read({ sql: 'SELECT 1 FROM sessions WHERE token_hash = ?', binds: [tokenHash] }, [
			tagged('session', activeSessionQuery(tokenHash, now)),
			tagged('stored_session', { sql: 'SELECT * FROM sessions WHERE token_hash = ?', binds: [tokenHash] }),
			tagged('principal', principalQuery(principal)),
			tagged('principal_grant', activeGrantsQuery(principal, app, crossAppAt(app), now)),
			tagged('terminal', { sql: `SELECT * FROM terminals WHERE principal_id = (${terminal.sql})`, binds: terminal.binds }),
			tagged('asserter', {
				sql: `SELECT terminal_id, app, ceiling FROM terminal_asserters WHERE terminal_id = (${terminal.sql}) AND app = ?`,
				binds: [...terminal.binds, app],
			}),
			tagged('identify', { sql: 'SELECT identify FROM app_terminals WHERE app = ?', binds: [app] }),
			tagged('terminal_principal', principalQuery(terminal)),
			tagged('terminal_grant', activeGrantsQuery(terminal, app, crossAppAt(app), now)),
			...appQueries(app),
		])

		const snapshot = new MintSnapshot()
		const stored = rows.find((row) => row.mint_read === 'stored_session') ?? null
		const session = rows.find((row) => row.mint_read === 'session') ?? null
		if (session === null) {
			return { session: null, stored, snapshot }
		}
		snapshot.principals.set(session.principal_id, rows.find((row) => row.mint_read === 'principal') ?? null)
		snapshot.grants.set(grantsKey(session.principal_id, app, crossAppAt(app)), rows.filter((row) => row.mint_read === 'principal_grant'))
		if (session.terminal_id !== null) {
			const terminalId = session.terminal_id
			const asserter = rows.find((row) => row.mint_read === 'asserter') ?? null
			snapshot.terminals.set(terminalId, rows.find((row) => row.mint_read === 'terminal') ?? null)
			snapshot.asserters.set(asserterKey(terminalId, app), asserter === null ? null : toAsserter(asserter))
			snapshot.principals.set(terminalId, rows.find((row) => row.mint_read === 'terminal_principal') ?? null)
			snapshot.grants.set(grantsKey(terminalId, app, crossAppAt(app)), rows.filter((row) => row.mint_read === 'terminal_grant'))
		}
		snapshot.identifyPaths.set(app, terminalIdentifyPathOf(rows.find((row) => row.mint_read === 'identify') ?? null))
		fileApp(snapshot, app, rows)
		return { session, stored, snapshot }
	}

	/**
	 * The authority of a principal a verified token names (`resolveAdmin`): the principal as it is now, disabled or not,
	 * its grants at `app`, and `app`'s roles, contract mark and contract admin actions. A missing principal is held as
	 * null, so its refusal reads nothing more. It decides nothing: the caller checks the token before and the row after.
	 */
	async forPrincipal(principalId: string, app: string, crossAppAt: CrossAppAt): Promise<MintSnapshot> {
		const snapshot = new MintSnapshot()
		if (this.dialect === 'postgres') return snapshot
		const principal = boundKey(principalId)
		const rows = await this.read({ sql: 'SELECT 1 FROM principals WHERE id = ?', binds: [principalId] }, [
			tagged('principal', principalQuery(principal)),
			tagged('principal_grant', activeGrantsQuery(principal, app, crossAppAt(app), unixNow())),
			...appQueries(app),
		])
		const row = rows.find((candidate) => candidate.mint_read === 'principal') ?? null
		snapshot.principals.set(principalId, row)
		if (row === null) return snapshot
		snapshot.grants.set(grantsKey(principalId, app, crossAppAt(app)), rows.filter((candidate) => candidate.mint_read === 'principal_grant'))
		fileApp(snapshot, app, rows)
		return snapshot
	}

	/**
	 * Run `reads` in one batch, each only while `anchor`, the input's row, exists: an unknown key or cookie costs an index
	 * lookup per statement and reads no application's rows.
	 */
	private async read(anchor: SqlQuery, reads: readonly TaggedRead[]): Promise<MintRow[]> {
		const statements = reads.map(({ tag, query }) =>
			queryStatement(this.db, {
				sql: `SELECT '${tag}' AS mint_read, q.* FROM (${query.sql}) q WHERE EXISTS (${anchor.sql})`,
				binds: [...query.binds, ...anchor.binds],
			})
		)
		const results = await this.db.batch<MintRow>(statements)
		return results.flatMap((result) => result.results)
	}
}

/**
 * The reads of `live`, answered from `snapshot` where it holds the key asked for. Anything else is read from `live`, so
 * a decision that asks what the batch did not carry is slower, never different.
 */
export function prefetchedRepositories(snapshot: MintSnapshot, live: AuthorityRepositories): AuthorityRepositories {
	return {
		principals: {
			getPrincipalById: (id) => answer(snapshot.principals, id, () => live.principals.getPrincipalById(id)),
		},
		grants: {
			getActiveGrantsForApp: (principalId, app, options) =>
				answer(snapshot.grants, grantsKey(principalId, app, options.includeCrossApp), () => live.grants.getActiveGrantsForApp(principalId, app, options)),
		},
		appSchema: {
			listRoles: (app) => answer(snapshot.roles, app, () => live.appSchema.listRoles(app)),
			isContractApp: (app) => answer(snapshot.contractApps, app, () => live.appSchema.isContractApp(app)),
			listContractAdminActions: (app) => answer(snapshot.contractAdminActions, app, () => live.appSchema.listContractAdminActions(app)),
			listRelationActions: (app) => remember(snapshot.relationActions, app, () => live.appSchema.listRelationActions(app)),
			getLinkMount: (app, mount) => answer(snapshot.linkMounts, mountKey(app, mount), () => live.appSchema.getLinkMount(app, mount)),
			getTerminalIdentifyPath: (app) => answer(snapshot.identifyPaths, app, () => live.appSchema.getTerminalIdentifyPath(app)),
		},
		workloads: {
			getByPrincipal: (principalId) => answer(snapshot.workloads, principalId, () => live.workloads.getByPrincipal(principalId)),
			declaration: (app, kind, name) =>
				answer(snapshot.declarations, declarationKey(app, kind, name), () => live.workloads.declaration(app, kind, name)),
		},
		credentials: {
			getCredentialGrants: (credentialId) => answer(snapshot.credentialGrants, credentialId, () => live.credentials.getCredentialGrants(credentialId)),
		},
		terminals: {
			getById: (terminalId) => answer(snapshot.terminals, terminalId, () => live.terminals.getById(terminalId)),
			getAsserter: (terminalId, app) => answer(snapshot.asserters, asserterKey(terminalId, app), () => live.terminals.getAsserter(terminalId, app)),
		},
	}
}

function answer<T extends object | string | boolean | null>(held: ReadonlyMap<string, T>, key: string, live: () => Promise<T>): Promise<T> {
	const value = held.get(key)
	return value === undefined ? live() : Promise.resolve(value)
}

/** `answer`, kept for the mint's next question: its resolution and its signature both ask which actions a relation alone gives. */
async function remember<T extends object>(held: Map<string, T>, key: string, live: () => Promise<T>): Promise<T> {
	const value = await answer(held, key, live)
	held.set(key, value)
	return value
}

/** A read of the batch and the tag its rows carry. The tag is a fixed name, never input. */
interface TaggedRead {
	tag: MintTag
	query: SqlQuery
}

/** `query`, its rows tagged `tag`. */
function tagged(tag: MintTag, query: SqlQuery): TaggedRead {
	return { tag, query }
}

function appQueries(app: string): TaggedRead[] {
	return [
		tagged('role', rolesQuery(app)),
		tagged('contract', contractQuery(app)),
		tagged('admin_action', contractAdminActionsQuery(app)),
	]
}

function fileApp(snapshot: MintSnapshot, app: string, rows: readonly MintRow[]): void {
	snapshot.roles.set(app, rows.filter((row) => row.mint_read === 'role'))
	snapshot.contractApps.set(app, rows.some((row) => row.mint_read === 'contract'))
	const actions = rows.filter((row) => row.mint_read === 'admin_action')
	snapshot.contractAdminActions.set(app, contractAdminActionsOf(actions))
	snapshot.relationActions.set(app, relationActionsOf(actions))
}

function principalQuery(id: SqlQuery): SqlQuery {
	return { sql: `SELECT * FROM principals WHERE id = (${id.sql})`, binds: id.binds }
}

function workloadQuery(columns: string, principal: SqlQuery): SqlQuery {
	return { sql: `SELECT ${columns} FROM workload_principals WHERE principal_id = (${principal.sql})`, binds: principal.binds }
}

function declarationQuery(app: SqlQuery, kind: SqlQuery, name: SqlQuery): SqlQuery {
	return {
		sql: `SELECT * FROM app_workloads WHERE app = (${app.sql}) AND kind = (${kind.sql}) AND name = (${name.sql})`,
		binds: [...app.binds, ...kind.binds, ...name.binds],
	}
}

function rolesQuery(app: string): SqlQuery {
	return { sql: 'SELECT * FROM roles WHERE app = ?', binds: [app] }
}

function contractQuery(app: string): SqlQuery {
	return { sql: 'SELECT app FROM contract_apps WHERE app = ?', binds: [app] }
}

function grantsKey(principalId: string, app: string, includeCrossApp: boolean): string {
	return JSON.stringify([principalId, app, includeCrossApp])
}

function declarationKey(app: string, kind: string, name: string): string {
	return JSON.stringify([app, kind, name])
}

function mountKey(app: string, mount: string): string {
	return JSON.stringify([app, mount])
}

function asserterKey(terminalId: string, app: string): string {
	return JSON.stringify([terminalId, app])
}
