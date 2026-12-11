import { API_KEY_PREFIX, isOwnWorkloadName } from '@fabrika/auth-core'
import type { IssueWorkloadKeyRequest, IssueWorkloadKeyResponse, RevokeWorkloadKeysRequest, RevokeWorkloadKeysResponse } from '@fabrika/iam-contract'
import { uuidv7 } from '@fabrika/platform'
import { principalStatus } from '../db'
import { keyExpiryProblem } from '../issue'
import { unixNow } from '../repositories/sql'
import { revokedByIssuance } from '../repositories/workloads'
import { generateToken, hashToken } from '../secret'
import { type AdminContext, adminEvent, fail, requireCredentialsMode } from './context'

/** An `app` workload is the consuming application of an export, named by its id. */
const APP_ID = /^[a-z0-9][a-z0-9-]{0,63}$/

/**
 * Issue a fresh key for one workload (ADR-0022 "Principal kinds"): a job, a webhook, a public procedure, or the connector
 * of an application that consumes this application's exports. The principal is created on first use; what the key
 * may do is the app's reconciled declaration of the workload, never part of this request. The key the caller recorded
 * as active (`keep`) stays valid, so the version still running keeps working until the caller has recorded the new one.
 * Only keys no record can name any more are revoked (`revokedByIssuance`): a key another issuer issued on top of `keep`
 * may be the one it records, and a late call that names an older `keep` revokes nothing issued since.
 */
const workloadNameRule = {
	job: 'a workload name is a contract name (a letter, then letters, digits or _, at most 64)',
	webhook: 'a workload name is a contract name (a letter, then letters, digits or _, at most 64)',
	public: 'a public procedure is named by its endpoint id (<mount>.<group>.<procedure>, at most 128)',
	app: 'an app workload is named by the consuming application id',
} as const

export async function issueWorkloadKeyUseCase(c: AdminContext, input: IssueWorkloadKeyRequest): Promise<IssueWorkloadKeyResponse> {
	if (input.kind === 'app' ? !APP_ID.test(input.name) : !isOwnWorkloadName(input.kind, input.name)) {
		return fail(400, workloadNameRule[input.kind])
	}
	const expiryProblem = keyExpiryProblem(input.expiresAt, unixNow())
	if (expiryProblem !== null) {
		return fail(400, expiryProblem)
	}
	// Control issues these with the provisioning key, which keeps its rule; any other machine caller meets the mode.
	await requireCredentialsMode(c, [{ app: input.app, scope: null }])
	const { workloads, credentials } = c.services.repositories
	const existing = await workloads.findPrincipal(input.app, input.kind, input.name)
	if (existing !== null && principalStatus(existing) === 'disabled') {
		return fail(409, 'the workload principal is disabled')
	}
	const orphans = existing === null ? [] : revokedByIssuance(await credentials.listCredentialsForPrincipal(existing.id), input.keep)
	const key = `${API_KEY_PREFIX}${generateToken()}`
	const credentialId = uuidv7()
	// The principal on first use, the key, the orphans' revocation and the record are one transaction. The recorded count
	// is the orphans this request saw.
	const principalId = await workloads.issueKey(
		{
			app: input.app,
			kind: input.kind,
			name: input.name,
			credentialId,
			tokenHash: await hashToken(key),
			issuedBy: c.admin.id,
			expiresAt: input.expiresAt,
			keep: input.keep,
		},
		adminEvent(c, {
			action: 'iam.workload.key.issue',
			resourceType: 'principal',
			metadata: { app: input.app, kind: input.kind, name: input.name, expiresAt: input.expiresAt, kept: input.keep, revoked: orphans.length },
		}),
	)
	return { key, credentialId, principalId, expiresAt: input.expiresAt }
}

/**
 * Revoke the live keys of one workload, so a consumer that stopped importing keeps no key at the owner: every one, or
 * with `through`, those issued no later than that key, so a late call cannot revoke a key issued since.
 */
export async function revokeWorkloadKeysUseCase(c: AdminContext, input: RevokeWorkloadKeysRequest): Promise<RevokeWorkloadKeysResponse> {
	const { workloads, credentials, audit } = c.services.repositories
	const principalId = await workloads.findPrincipalId(input.app, input.kind, input.name)
	if (principalId === null) {
		return { revoked: 0 }
	}
	const through = input.through ?? null
	const keys = await credentials.listCredentialsForPrincipal(principalId)
	const bound = through === null ? null : keys.find((row) => row.id === through) ?? null
	const live = keys.filter((row) =>
		row.revoked_at === null && (through === null || (bound !== null && (row.workload_seq ?? 0) <= (bound.workload_seq ?? 0)))
	)
	// Recorded only when this call revoked a key: revoking a workload with none left is not a change.
	const revoked = await audit.writer.run(
		[workloads.revokeKeysChange(principalId, through)],
		adminEvent(c, {
			action: 'iam.workload.key.revoke',
			resourceType: 'principal',
			resourceId: principalId,
			metadata: { app: input.app, kind: input.kind, name: input.name, through, revoked: live.length },
		}),
	)
	return { revoked: revoked.length }
}
