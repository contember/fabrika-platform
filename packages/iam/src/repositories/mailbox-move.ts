import type { SqlChange } from './audit'
import { unixNow } from './sql'

/**
 * What a person loses when the identity provider names another mailbox for them, at a sign-in or over SCIM (ADR-0091):
 * their sessions, their pending password actions and, unless `keepsPassword`, their password login. Access and single
 * sign-on stay.
 *
 * Every change tests that the stored mailbox is not `mailbox` yet, so a second writer of the same move ends nothing. In
 * one audited group with the move they come BEFORE it: SQLite runs them in order. Lock the principal row first
 * (`principalLockStatements`).
 */
export function mailboxMoveChanges(principalId: string, mailbox: string, keepsPassword = false): SqlChange[] {
	const now = unixNow()
	const moves = 'EXISTS (SELECT 1 FROM principals WHERE id = ? AND email IS DISTINCT FROM ?)'
	const ends: SqlChange[] = [
		{
			sql: `UPDATE sessions SET revoked_at = ? WHERE principal_id = ? AND revoked_at IS NULL AND ${moves} RETURNING id`,
			binds: [now, principalId, principalId, mailbox],
		},
		{
			sql: `UPDATE password_action_tokens SET consumed_at = ? WHERE principal_id = ? AND consumed_at IS NULL AND ${moves} RETURNING id`,
			binds: [now, principalId, principalId, mailbox],
		},
	]
	if (keepsPassword) return ends
	return [
		...ends,
		{
			sql: `UPDATE password_accounts SET state = 'disabled', updated_at = ?
				WHERE principal_id = ? AND state <> 'disabled' AND ${moves} RETURNING principal_id`,
			binds: [now, principalId, principalId, mailbox],
		},
		{
			sql: `DELETE FROM password_credentials WHERE principal_id = ? AND ${moves} RETURNING principal_id`,
			binds: [principalId, principalId, mailbox],
		},
	]
}
