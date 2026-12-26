import { OAUTH_CLI_CLIENT_ID, type PermissionEntry, type PrincipalType } from '@fabrika/auth-core'
import { credentialsRefusal, type KeyChange, type KeyIssuer, type KeyReach } from '../credentials-gate'
import { agentActor, type AuditEventInput, auditLabelOf, type RequestClient } from '../db'
import { type RequestContext } from '../env'
import { type Services } from '../services'
import { type Administration } from './user-admin'

/**
 * Context every admin handler receives: the resolved admin caller (already gated on its administration), the
 * request, parsed URL, and the verified app id for audit labeling.
 */
export interface AdminContext {
	services: Services
	request: Request
	url: URL
	/**
	 * The resolved admin caller (already gated on its administration). `label` is null for a label-less key; `session`
	 * is true only for a signed-in session's console token, never for a `px_` key. `grant` names the command-line
	 * client's `admin` device grant the call came through, which every record of it names as its actor.
	 */
	admin: { id: string; type: PrincipalType; label: string | null; permissions: PermissionEntry[]; session: boolean; grant?: string }
	/** The installation, or the people of some applications (ADR-0058); every user-admin rule reads it. */
	administration: Administration
	/** IAM's own app id — the audience the admin was resolved against; used for audit labeling. */
	app: string
	/** Correlation id supplied by the proxy/edge or generated at IAM. */
	requestId: string
	/** Where the request came from (`src/client-address.ts`), which every record of it names. */
	client: RequestClient
	ctx: RequestContext
}

/** Structural domain failure shared by REST adapters and the RPC dispatcher. */
export class AdminUseCaseError extends Error {
	readonly httpStatus: number
	readonly type: string

	constructor(httpStatus: number, message: string, type?: string) {
		super(message)
		this.name = 'AdminUseCaseError'
		this.httpStatus = httpStatus
		this.type = type ?? (httpStatus === 400
			? 'bad_request'
			: httpStatus === 404
			? 'not_found'
			: httpStatus === 409
			? 'conflict'
			: httpStatus === 403
			? 'forbidden'
			: 'error')
	}
}

/** Refuse with `status`; `type` names a refusal a caller must tell apart from others of the same status. */
export function fail(status: number, message: string, type?: string): never {
	throw new AdminUseCaseError(status, message, type)
}

/**
 * The record of a change the admin made. A use case hands it to the repository that makes the change, which writes it
 * in the change's own transaction, so a committed change always has its row and a failed write fails the change.
 */
export function adminEvent(
	c: AdminContext,
	event: { action: string; resourceType: string; resourceId?: string | null; diff?: unknown; metadata?: unknown },
): AuditEventInput {
	return {
		requestId: c.requestId,
		client: c.client,
		principalId: c.admin.id,
		principalLabel: auditLabelOf(c.admin),
		app: c.app,
		action: event.action,
		resourceType: event.resourceType,
		resourceId: event.resourceId ?? null,
		diff: event.diff,
		metadata: event.metadata,
		...adminActor(c.admin),
	}
}

/** The actor of a record made through the command-line client's `admin` device grant: the grant, as an agent's is. */
export function adminActor(admin: { grant?: string }): Pick<AuditEventInput, 'actorId' | 'actorLabel'> {
	return agentActor(admin.grant === undefined ? null : { grant: admin.grant, label: OAUTH_CLI_CLIENT_ID })
}

/** The admin as a key's issuer: a person only in a signed-in session's console token, never behind a key. */
export function adminIssuer(c: AdminContext): KeyIssuer {
	return { id: c.admin.id, person: c.admin.session && c.admin.type === 'user' }
}

/** Refuse (403) a change of what keys hold that the admin may not make under the `credentials` mode of where it acts (ADR-0083 §8). */
export async function requireCredentialsMode(c: AdminContext, reach: readonly KeyReach[], change: KeyChange = 'issue'): Promise<void> {
	const refusal = await credentialsRefusal(c.services, adminIssuer(c), reach, change)
	if (refusal !== null) fail(403, refusal)
}
